import { homedir } from "node:os";
import type { Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import type { RequestDeclaration } from "../schema-capability.ts";
import { BlockBoundary } from "../block-boundary.ts";
import type { FileCapabilities } from "../classify.ts";
import type { GroupingKey } from "../grouping-policy.ts";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits, type LineParts } from "../display.ts";
import type { CommandTarget, CompactShell } from "../command-preview.ts";
import { captionIndent, captionWidth, fitStyledCaption, paintCaption } from "../caption-text.ts";
import { styleLine, type RowTheme } from "../summary-style.ts";
import { createNativeSummaryReader, toolSummaryLine, type SummaryPathBase, type ToolSummary } from "../tool-summary.ts";
import { consumeMouse, type DisclosureControls, type DisclosureTarget } from "../navigation.ts";
import type { GroupRow, ItemToolkit, CodemodeProjection, PromotedToolRow } from "../codemode/view.ts";
import { createCommandColorizer } from "../shell-colors.ts";
import { codemodeSummary, type CodeInvocationSummary } from "../codemode/summary.ts";
import type { CodemodeParent } from "../codemode/pi.ts";
import { toolDurationMs } from "../tool-duration.ts";
import { toolPhase, type ToolPhase } from "../tool-phase.ts";
import { failureEmphasisKey, type TranscriptAppearance } from "../transcript-appearance.ts";
import { captureTool, type NativeToolComponent } from "./native-tool.ts";
import { reportSafely, attemptCleanup, combineCleanup, type CleanupOutcome, type CleanupIncomplete } from "./hooks.ts";

export interface RowOptions {
  getTheme(): RowTheme;
  requestRender(): void;
  outputPad?(): number | undefined;
  displayLimits?: Readonly<Partial<DisplayLimits>>;
  missingShell?: CompactShell | undefined;
  resolveIntent?(toolCallId: string): string | undefined;
}

function phaseFor(tool: NativeToolComponent): ToolPhase {
  return toolPhase({ hasResult: Boolean(tool.result), isPartial: tool.isPartial, executionStarted: tool.executionStarted === true });
}

export function livePathBase(cwd: string | undefined): SummaryPathBase {
  return { cwd, home: homedir() };
}

type SummaryLayout = Pick<RowOptions, "displayLimits" | "outputPad">;

class SummaryLines implements Component {
  private fitted: { width: number; text: readonly string[]; lines: string[] }[] = [];
  constructor(private readonly read: (width: number) => readonly string[], private readonly layout: SummaryLayout) {}
  private fit(width: number): string[] {
    if (!width) return [""];
    const text = this.read(width);
    const cached = this.fitted.find(entry => entry.width === width && entry.text.length === text.length &&
      entry.text.every((line, i) => line === text[i]));
    if (cached) return cached.lines;
    const lines = text.map(line => fitStyledCaption(line.replace(/[\r\n\t]/g, " "), width));
    this.fitted.unshift({ width, text, lines });
    this.fitted.length = Math.min(this.fitted.length, 2);
    return lines;
  }
  get text(): string { return this.fit(captionWidth(undefined, this.layout.displayLimits?.rowMaxWidth))[0] ?? ""; }
  render(width: number): string[] {
    return paintCaption(width, this.layout.outputPad?.(),
      columns => this.fit(captionWidth(columns, this.layout.displayLimits?.rowMaxWidth)));
  }
  invalidate(): void { this.fitted = []; }
}

export function createSummaryRow(read: Parameters<ItemToolkit["row"]>[0], options: SummaryLayout & Pick<RowOptions, "getTheme">): ReturnType<ItemToolkit["row"]> {
  let colorizer: ReturnType<typeof createCommandColorizer> | undefined;
  let active = true;
  const format = (parts: LineParts): string => {
    if (parts.accent?.kind === "failed-summary" || !parts.command) colorizer?.clear();
    return styleLine(options.getTheme(), parts, (command, text, theme) =>
      active ? (colorizer ??= createCommandColorizer()).format(command, text, theme) : text);
  };
  const row = new SummaryLines(width => [read(width, format)], options);
  return Object.assign(row, { dispose(): void { active = false; row.invalidate(); colorizer?.clear(); colorizer = undefined; } });
}

export class DisclosureGroup extends SummaryLines implements GroupRow {
  readonly kind = "group" as const;
  revision = 0;
  get label(): string { return this.text; }
  protected open = false;
  constructor(read: (width: number) => readonly string[],
    private readonly controls: DisclosureControls, layout: SummaryLayout,
    private readonly getParent?: () => DisclosureTarget) { super(read, layout); }
  get parent(): DisclosureTarget | undefined { return this.getParent?.(); }
  get expanded(): boolean { return this.open; }
  setExpanded(value: boolean): void {
    if (this.open !== value) this.revision++;
    this.open = value; this.controls.requestRender();
  }
  override invalidate(): void { super.invalidate(); this.revision++; }
  inheritExpansion(other: GroupRow): void { if (other instanceof DisclosureGroup) this.open ||= other.open; }
  handleMouse(event: Parameters<NonNullable<Component["handleMouse"]>>[0]) { return this.controls.disclose(event, this); }
}

export type GroupMember = ToolDecoration | PromotedToolRow;
export class ToolGroup extends DisclosureGroup {
  readonly members: GroupMember[] = [];
  // Removal can shrink the list before the next order reconciliation.
  hadHeader = false;
  addMember(tool: GroupMember): void {
    this.members.push(tool);
    if (this.members.length > 1) this.hadHeader = true;
    this.invalidate();
  }
  inheritMemberExpansion(): void {
    if (this.members.length > 1) this.open = true;
  }
  resetMembers(): void { this.members.length = 0; this.hadHeader = false; this.invalidate(); }
  removeMember(tool: GroupMember): void {
    const index = this.members.indexOf(tool);
    if (index >= 0) this.members.splice(index, 1);
    this.invalidate();
  }
  constructor(readonly key: GroupingKey,
    read: (members: readonly GroupMember[], expanded: boolean, width: number) => readonly string[],
    controls: DisclosureControls, layout: SummaryLayout) {
    super(width => { controls.readOrder(); return read(this.members, this.expanded, width); }, controls, layout);
  }
}

export type ToolDecoration = {
  readonly expanded: boolean;
  readonly toolName: string;
  readonly target: DisclosureTarget & { selectionKey: symbol };
  readonly group: ToolGroup | null;
  setGroup(group: ToolGroup | null): void;
  setCode(code: CodemodeParent): void;
  setProjection(projection: CodemodeProjection): void;
  groupMember(): ToolSummary;
  release(): CleanupOutcome;
};
export type ToolCopy = { readonly source: NativeToolComponent; readonly group: ToolGroup | null; readonly selectionKey: symbol };
export type DecorationAttempt = { kind: "decorated"; binding: ToolDecoration } |
  { kind: "native"; error: unknown } | { kind: "cleanup-incomplete"; error: unknown; cleanup: CleanupIncomplete };

interface ToolRowContext {
  controls: DisclosureControls;
  options: RowOptions;
  capabilities: FileCapabilities;
  parameters: unknown;
  family: RequestDeclaration["kind"] | undefined;
  appearance(): TranscriptAppearance;
  copied(copy: NativeToolComponent, prior: ToolCopy): void;
  onUpdate(): void;
  onCodeChange(): void;
  onFailure(error: unknown, cleanup: CleanupOutcome): void;
}

export function decorateTool(tool: NativeToolComponent, context: ToolRowContext): DecorationAttempt {
  const { controls, options, capabilities, parameters, appearance, copied, onUpdate, onFailure } = context;
  let group: ToolGroup | null = null;
  let binding: ToolDecoration | undefined;
  const toolName = tool.toolName;
  const { readOrder } = controls;
  const native = captureTool(tool);
  const { body, inlineBody } = native;
  let projection: CodemodeProjection | undefined;
  let codeParent: CodemodeParent | undefined;
  const readCode = (phase: ToolPhase): CodeInvocationSummary | undefined => {
    if (capabilities.mutation || capabilities.read || capabilities.patch) return undefined;
    if (codeParent) return codeParent.summary(phase);
    const activity = toolName === "codemode" ? codemodeSummary({ toolName, args: tool.args, result: tool.result, phase }) : undefined;
    return activity ? { activity, outcome: undefined } : undefined;
  };

  const summarize = createNativeSummaryReader();
  const {family} = context;
  let commandTarget: CommandTarget | undefined;
  const currentSummary = (phase = phaseFor(tool), code = readCode(phase)) => {
    const executionObserved = tool.executionStarted === true;
    // Replayed calls have a toolResult instead of live flags. An interrupted stream can have an error without either.
    const argsFinal = executionObserved || tool.argsComplete === true || tool.result?.role === "toolResult";
    // A streaming value can still grow or gain a conflicting mode. A recorded prefix has complete fields instead.
    const awaitingRequest = !argsFinal && tool.result?.isError !== false && (family === "session" || family === "web") &&
      !capabilities.read && !capabilities.mutation && !capabilities.patch;
    const summary = summarize({toolName, request: awaitingRequest ? undefined
      : {args: tool.args, complete: true, source: executionObserved ? "live" : "recorded"},
      result: tool.result, lifecycle: {kind: "native", phase}, parameters, capabilities, code, previousTarget: commandTarget,
      missingShell: argsFinal ? options.missingShell : undefined,
      // Pi's restored and pending cards also carry the viewing directory.
      pathBase: executionObserved && (capabilities.read || capabilities.mutation || toolName === "read")
        ? livePathBase(tool.cwd) : undefined}, summaryRevision);
    commandTarget = native.active && summary.display?.target.kind === "command" ? summary.display.target : undefined;
    return summary;
  };
  let summaryRevision = 0;
  let summaries: { revision: number; width: number; intent: string | undefined; phase: ToolPhase;
    code: CodeInvocationSummary | undefined; limits: string; home: string | undefined; parts: LineParts; isError: boolean;
    command: string | undefined; durationMs: number | undefined }[] = [];
  const dirtySummary = () => {
    if (!native.active) return;
    summaryRevision++; summaries = [];
    row.invalidate(); group?.invalidate();
  };
  const codeChanged = () => {
    dirtySummary();
    if (!native.active) return;
    try { context.onCodeChange(); }
    catch (error) { onFailure(error, release()); return; }
    if (!projection) reportSafely(options.requestRender);
  };
  const row = createSummaryRow((width, format) => {
    const revision = summaryRevision;
    const indent = " ".repeat(captionIndent(width, group && group.members.length > 1 ? 2 : 0));
    const contentWidth = width - indent.length;
    const limits = options.displayLimits ?? DEFAULT_DISPLAY_LIMITS;
    const toolRow = { ...appearance().toolRows, expanded: tool.expanded };
    const limitsKey = `${limits.rowMaxWidth}:${limits.commandMaxWidth}:${limits.intentMaxWidth}:${limits.commandPreview}:${limits.toolDuration}:${toolRow.style}:${toolRow.captionFormat}:${failureEmphasisKey(toolRow.failureEmphasis)}:${toolRow.expanded}`;
    const home = process.env["HOME"];
    const intent = options.resolveIntent?.(tool.toolCallId);
    const nativePhase = phaseFor(tool);
    const code = readCode(nativePhase);
    const phase = code?.activity.phase ?? nativePhase;
    const outcome = code?.outcome;
    const commandValue = tool.toolName === "bash" && isRecord(tool.args) ? tool.args.command : undefined;
    const command = typeof commandValue === "string" ? commandValue : undefined;
    const cacheable = (code !== undefined && codeParent !== undefined) ||
      (command !== undefined && !capabilities.mutation && !capabilities.read && !capabilities.patch);
    const isError = outcome?.isError ?? tool.result?.isError === true;
    const durationMs = outcome?.durationMs ?? toolDurationMs(tool.result, nativePhase !== "settled");
    let cachedSummary = cacheable ? summaries.find(entry => entry.revision === revision && entry.width === contentWidth &&
      entry.intent === intent && entry.phase === phase && entry.code === code &&
      entry.limits === limitsKey && entry.home === home && entry.command === command && entry.isError === isError && entry.durationMs === durationMs) : undefined;
    if (!cachedSummary) {
      const layout = { limits, toolRow, width: contentWidth };
      const summary = currentSummary(nativePhase, code);
      const parts = toolSummaryLine(summary, { intent, layout });
      cachedSummary = { revision, width: contentWidth, intent, phase, code, limits: limitsKey, home, parts,
        isError: summary.status === "error", command, durationMs };
      if (cacheable && native.active) { summaries.unshift(cachedSummary); summaries.length = Math.min(summaries.length, 2); }
      else summaries = [];
    }
    return `${indent}${format(cachedSummary.parts)}`;
  }, options);

  const boundary = new BlockBoundary(() => appearance().layout.blockSpacing);
  const projectedChildren = (): Component[] => {
    const current = group;
    const grouped = current !== null && current.members.length > 1;
    const first = !grouped || current.members[0] === binding;
    const {layout} = appearance();
    const rows: Component[] = grouped && first ? [current] : [];
    if (!grouped || current.expanded) {
      rows.push(row);
      if (!projection?.items && tool.expanded) rows.push(layout.toolOutputSpacing === "inline" ? inlineBody : body);
    }
    return boundary.before(first ? "start" : "continuation", rows);
  };
  const target: ToolDecoration["target"] = {
    selectionKey: Symbol(),
    kind: "item",
    get label() { return row.text; },
    get expanded() { return tool.expanded; },
    get parent() { return group && group.members.length > 1 ? group : undefined; },
    setExpanded(expanded) {
      readOrder();
      if (native.active && !projection?.hasPromotedActivity) tool.setExpanded(expanded);
    },
  };
  const displayedChildren = () => projection?.items ? projection.parentChildren(projectedChildren) : projectedChildren();

  // A group can replace a painted tool header before Pi draws the new block.
  const blockHeader = (rows: Component[]) => rows[0] === boundary ? rows[1] : undefined;
  let paintedHeader: Component | undefined;
  const paint = (width: number, rows: Component[]) => {
    const lines = rows.flatMap(child => child.render(width));
    paintedHeader = blockHeader(rows);
    return lines;
  };
  const render: NativeToolComponent["render"] = function (width) {
    readOrder();
    return projection?.items ? projection.parentLines(width, () => paint(width, displayedChildren()))
      : paint(width, projectedChildren());
  };
  const mouse: NonNullable<Component["handleMouse"]> = (event) => {
    if (projection?.items && !projection.current(event.width)) { options.requestRender(); return consumeMouse(event); }
    const children = projectedChildren();
    if (event.type === "press" && blockHeader(children) !== paintedHeader) {
      options.requestRender();
      return consumeMouse(event);
    }
    let offset = 0;
    for (const child of children) {
      const height = child.render(event.width).length;
      if (event.y >= offset && event.y < offset + height) {
        if (child === body || child === inlineBody) return child.handleMouse?.({ ...event, y: event.y - offset, height });
        if (child === boundary) return undefined;
        return controls.disclose(event, child === group ? group : target);
      }
      offset += height;
    }
    return undefined;
  };

  function release(): CleanupOutcome {
    if (codeParent?.onSummaryChange === codeChanged) codeParent.onSummaryChange = () => {};
    commandTarget = undefined;
    summaries = [];
    return combineCleanup([native.release(), attemptCleanup("command colorizer", () => row.dispose())]);
  }

  try {
    native.install({
      children: displayedChildren, render, handleMouse: mouse, dirty: dirtySummary,
      copied: copy => copied(copy, { source: tool, group, selectionKey: target.selectionKey }),
      invalidated: () => projection?.changed(),
      displayChanged() {
        try { onUpdate(); projection?.changed(); }
        catch (error) { onFailure(error, release()); }
      },
      dataChanged() {
        dirtySummary();
        try {
          onUpdate();
          if (projection) projection.observe();
          else codeParent?.observe();
        }
        catch (error) { onFailure(error, release()); }
      },
      expanded(expanded, outermost) {
        try {
          if (outermost) readOrder();
          projection?.changed();
          projection?.expandActivity(expanded);
          if (expanded && group && group.members.length > 1) group.setExpanded(true);
        } catch (error) { onFailure(error, release()); }
      },
    });
  } catch (error) {
    const cleanup = release();
    return cleanup.kind === "complete" ? { kind: "native", error } : { kind: "cleanup-incomplete", error, cleanup };
  }
  binding = { get expanded() { return tool.expanded; }, groupMember: currentSummary,
    toolName, target, get group() { return group; }, setGroup(next) { group = next; dirtySummary(); },
    setCode(next) {
      if (codeParent === next) return;
      if (codeParent?.onSummaryChange === codeChanged) codeParent.onSummaryChange = () => {};
      codeParent = next;
      next.onSummaryChange = codeChanged;

      // In Original, Pi can copy the parent but not its live evidence or independent detail controls.
      native.retainWhile(() => Boolean(codeParent?.hasLiveEvidence || projection?.hasDetailState));
      dirtySummary();
    },
    setProjection(next) { projection = next; dirtySummary(); },
    release };
  return { kind: "decorated", binding };
}
