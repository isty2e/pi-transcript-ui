import { homedir } from "node:os";
import type { Component } from "@earendil-works/pi-tui";
import { normalizeIntent, type IntentPolicy } from "../intent.ts";
import { BlockBoundary } from "../block-boundary.ts";
import type { GroupingKey } from "../grouping-policy.ts";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits, type LineParts } from "../display.ts";
import type { CommandTarget, CompactShell } from "../command-preview.ts";
import { captionIndent, captionWidth, fitStyledCaption, paintCaption } from "../caption-text.ts";
import { styleLine, type RowTheme } from "../summary-style.ts";
import { callContract, describeToolSchema, createNativeSummaryReader, toolSummaryLine, type SummaryPathBase, type ToolSummary } from "../tool-summary.ts";
import { consumeMouse, type DisclosureControls, type DisclosureTarget } from "../navigation.ts";
import type { GroupRow, ItemToolkit, CodemodeProjection, PromotedToolRow } from "../codemode/view.ts";
import { createCommandColorizer } from "../shell-colors.ts";
import { nativeScript } from "../schema-capability.ts";
import { nativeInvocation, type CodeInvocationSummary } from "../codemode/summary.ts";
import type { CodemodeParent } from "../codemode/pi.ts";
import type { CallHistory } from "./calls.ts";
import { progress, type ToolPhase, type Reports } from "../tool-phase.ts";
import { type TranscriptAppearance } from "../transcript-appearance.ts";
import { captureTool, type NativeToolComponent } from "./native-tool.ts";
import { bindSurface, detail, disclosure, guard, stack } from "./pointer/target.ts";
import { reportSafely, attemptCleanup, combineCleanup, type CleanupOutcome, type CleanupIncomplete } from "./hooks.ts";

export interface RowOptions {
  getTheme(): RowTheme;
  requestRender(): void;
  outputPad?(): number | undefined;
  displayLimits?: Readonly<Partial<DisplayLimits>>;
  missingShell?: CompactShell | undefined;
  calls?: CallHistory;
  intentPolicy?: IntentPolicy;
  resolveIntent?(toolCallId: string): string | undefined;
}

function cardReports(tool: NativeToolComponent): Reports {
  const reply = tool.result;
  if (reply && !tool.isPartial) {
    if (reply.role !== "toolResult" && reply.isError !== false && !tool.executionStarted &&
        reply.details === undefined && reply.structuredContent === undefined && reply.durationMs === undefined) return {};
    return {ending: reply.isError === true ? "error" : reply.isError === false ? "ok" : "unknown"};
  }
  if (tool.executionStarted || reply && tool.isPartial) return {activity: "running"};
  return tool.argsComplete ? {activity: "pending"} : {};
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
  childEpoch = 0;
  get label(): string { return this.text; }
  protected open = false;
  constructor(read: (width: number) => readonly string[],
    private readonly controls: DisclosureControls, layout: SummaryLayout,
    private readonly getParent?: () => DisclosureTarget) {
    super(read, layout);
    bindSurface(this, () => disclosure(this, this, controls, this.displayed));
  }
  private displayed = false;
  override render(width: number) {
    this.displayed = this.expanded;
    return super.render(width);
  }
  get parent(): DisclosureTarget | undefined { return this.getParent?.(); }
  get expanded(): boolean { return this.open; }
  setExpanded(value: boolean): void {
    if (this.open !== value) this.revision++;
    this.initialize(value); this.controls.requestRender();
  }
  override invalidate(): void { super.invalidate(); this.revision++; }
  initialize(expanded: boolean): void {
    if (this.open && !expanded) this.childEpoch++;
    this.open = expanded;
  }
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
  readonly target: DisclosureTarget & { selectionKey: symbol; controlEpoch: number; childEpoch: number };
  readonly group: ToolGroup | null;
  setGroup(group: ToolGroup | null): void;
  setCode(code: CodemodeParent): void;
  setProjection(projection: CodemodeProjection): void;
  groupMember(): ToolSummary;
  release(): CleanupOutcome;
};
export type ToolCopy = { readonly source: NativeToolComponent; readonly group: ToolGroup | null;
  readonly selectionKey: symbol; readonly controlEpoch: number; readonly childEpoch: number; readonly inherit?: (() => void) | undefined };
export type DecorationAttempt = { kind: "decorated"; binding: ToolDecoration } |
  { kind: "native"; error: unknown } | { kind: "cleanup-incomplete"; error: unknown; cleanup: CleanupIncomplete };

interface ToolRowContext {
  controls: DisclosureControls;
  options: RowOptions;
  parameters: unknown;
  appearance(): TranscriptAppearance;
  copied(copy: NativeToolComponent, prior: ToolCopy): void;
  onUpdate(): void;
  onCodeChange(): void;
  onFailure(error: unknown, cleanup: CleanupOutcome): void;
}

export function decorateTool(tool: NativeToolComponent, context: ToolRowContext): DecorationAttempt {
  const { controls, options, parameters, appearance, copied, onUpdate, onFailure } = context;
  let group: ToolGroup | null = null;
  let binding: ToolDecoration | undefined;
  const toolName = tool.toolName;
  const { readOrder } = controls;
  const native = captureTool(tool);
  const { body, inlineBody } = native;
  let projection: CodemodeProjection | undefined;
  let codeParent: CodemodeParent | undefined;
  const summarize = createNativeSummaryReader();
  let commandTarget: CommandTarget | undefined;
  let summaryRevision = 0;
  let schema = parameters;
  let contract = callContract(toolName, schema);
  let roles = describeToolSchema(schema);
  const observation = () => options.calls?.observation(tool);
  const readCall = () => {
    const call = observation();
    const independent = !call && !options.calls?.hasClaimant(tool);
    const current = call ? call.parameters : independent ? parameters : null;
    if (current !== schema) {
      schema = current;
      contract = callContract(toolName, schema);
      roles = describeToolSchema(schema);
      summaryRevision++;
    }
    const reports = call?.reports ?? (independent ? cardReports(tool) : {});
    const {phase} = progress(reports);
    const standalone = independent && Boolean(reports.activity || reports.ending);
    const request = call?.request ?? (standalone ? {args: tool.args, complete: true, source: "recorded" as const} : undefined);
    const result = call?.result ?? (independent && (reports.ending || reports.activity === "running") ? tool.result : undefined);
    const script = nativeScript(toolName, schema, request?.args, request?.complete === true, contract.script);
    return {call, request, result, phase, reports, script};
  };
  const currentSummary = () => {
    const {call, request, result, phase, reports, script} = readCall();
    const {mutation, read, patchParser} = roles;
    const patch = request?.complete ? patchParser?.(request.args) : undefined;
    let code: CodeInvocationSummary | undefined;
    if (!mutation && !read && !patch) {
      if (script || codeParent && !codeParent.native) code = codeParent?.summary(phase, call);
      if (!code && script) code = nativeInvocation({toolName, parameters: schema, args: request?.args, result, phase});
    }

    const summary = summarize({toolName, request, provisional: call?.provisional,
      result, lifecycle: {kind: "native", phase, reports}, parameters: schema, contract, capabilities: {mutation, read, patch},
      code, previousTarget: commandTarget, missingShell: options.missingShell,
      pathBase: tool.executionStarted && (read || mutation || toolName === "read") ? livePathBase(tool.cwd) : undefined}, summaryRevision);
    commandTarget = native.active && summary.display?.target.kind === "command" ? summary.display.target : undefined;
    return summary;
  };
  const dirtySummary = () => {
    if (!native.active) return;
    summaryRevision++;
    row.invalidate(); group?.invalidate();
  };
  const codeChanged = () => {
    dirtySummary();
    if (!native.active) return;
    try { context.onCodeChange(); }
    catch (error) { onFailure(error, release()); return; }
    if (!projection) reportSafely(options.requestRender);
  };
  let lastLabel = "";
  let fitted: {key: readonly unknown[]; parts: LineParts}[] = [];
  const row = createSummaryRow((width, format) => {
    if (!native.active) return lastLabel;
    const indent = " ".repeat(captionIndent(width, group && group.members.length > 1 ? 2 : 0));
    const limits = options.displayLimits ?? DEFAULT_DISPLAY_LIMITS;
    const toolRow = {...appearance().toolRows, expanded: tool.expanded};
    const policy = options.intentPolicy;
    const intent = options.calls ? policy?.enabled ? normalizeIntent(observation()?.purpose, policy.maxLength) : undefined
      : options.resolveIntent?.(tool.toolCallId);
    const before = summaryRevision;
    const summary = currentSummary();
    const layout = {limits, toolRow, width: width - indent.length};
    // The command target is stable across refits, but a mutable result may
    // change verdict or duration without an invalidation from Pi.
    const key = [before, summary.display?.target, summary.status, summary.phase, summary.durationMs,
      summary.bodyAvailable, summary.reportedSuccess, intent, layout.width, limits.commandMaxWidth,
      limits.intentMaxWidth, limits.commandPreview, limits.toolDuration,
      toolRow.expanded, toolRow.style, toolRow.captionFormat, toolRow.failureEmphasis];
    const cached = fitted.find(entry => entry.key.every((value, i) => value === key[i]));
    if (cached) return lastLabel = indent + format(cached.parts);

    const parts = toolSummaryLine(summary, {intent, layout});
    if (before === summaryRevision && summary.display?.target.kind === "command" && !summary.shell) {
      fitted.unshift({key, parts});
      if (fitted.length > 2) fitted.pop();
    }
    return lastLabel = indent + format(parts);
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
    selectionKey: Symbol(), controlEpoch: 0, childEpoch: 0,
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

  let painted: {width: number; expanded: boolean; pad: number | undefined; spacing: string; rows: Component[]; heights: number[]} | undefined;
  const paint = (width: number, rows: Component[]) => {
    const pad = options.outputPad?.(), spacing = appearance().layout.blockSpacing;
    const expanded = target.expanded;
    const rendered = rows.map(child => child.render(width));
    painted = {width, expanded, pad, spacing, rows, heights: rendered.map(lines => lines.length)};
    return rendered.flat();
  };
  const render: NativeToolComponent["render"] = function (width) {
    readOrder();
    return projection?.items ? projection.parentLines(width, () => paint(width, displayedChildren()))
      : paint(width, projectedChildren());
  };
  const mouse: NonNullable<Component["handleMouse"]> = (event) => {
    readOrder();
    const frame = painted;
    const children = projectedChildren();
    if (!native.active || !frame || frame.width !== event.width || frame.pad !== options.outputPad?.() ||
        frame.spacing !== appearance().layout.blockSpacing || projection?.items && !projection.current(event.width)) {
      options.requestRender();
      return consumeMouse(event);
    }
    let offset = 0;
    for (const [index, child] of frame.rows.entries()) {
      if (child !== children[index]) {
        options.requestRender();
        return consumeMouse(event);
      }
      const height = frame.heights[index]!;
      if (event.y >= offset && event.y < offset + height) {
        if (child === body || child === inlineBody) return child.handleMouse?.({ ...event, y: event.y - offset, height });
        if (child === boundary) return undefined;
        return controls.disclose(event, child === group ? group : target);
      }
      offset += height;
    }
    return undefined;
  };

  const unbind = bindSurface(tool, (width, _height, capture) => {
    const frame = painted;
    if (!frame || frame.width !== width) return () => undefined;
    const heading = target.parent;
    const rows = stack(frame.rows, frame.heights, (child, _index, height) => {
      if (child === row) return disclosure(row, target, controls, frame.expanded);
      const inner = capture.component(child, width, height);
      if (child === body || child === inlineBody) return detail(target, inner, controls);
      return child === group ? guard(inner, () => target.parent === heading, true) : inner;
    });
    return guard(rows, () => native.active, true);
  });

  function detachCode(): void {
    if (codeParent?.onSummaryChange !== codeChanged) return;
    codeParent.onSummaryChange = () => {};
    delete codeParent.nativeScriptSelected;
  }

  function release(): CleanupOutcome {
    unbind();
    detachCode();
    commandTarget = undefined;
    options.calls?.release(tool);
    return combineCleanup([native.release(), attemptCleanup("command colorizer", () => row.dispose())]);
  }

  try {
    native.install({
      children: displayedChildren, render, handleMouse: mouse, dirty: dirtySummary,
      copied: copy => copied(copy, {source: tool, group, selectionKey: target.selectionKey,
        controlEpoch: target.controlEpoch, childEpoch: target.childEpoch, inherit: options.calls?.copyWitness(tool, copy)}),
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
          if (!expanded) target.childEpoch++;
          projection?.changed();
          if (expanded && group && group.members.length > 1) group.setExpanded(true);
        } catch (error) { onFailure(error, release()); }
      },
    });
  } catch (error) {
    const cleanup = release();
    return cleanup.kind === "complete" ? { kind: "native", error } : { kind: "cleanup-incomplete", error, cleanup };
  }
  let enclosure: ToolGroup | undefined;
  binding = { get expanded() { return tool.expanded; }, groupMember: currentSummary,
    toolName, target, get group() { return group; },
    setGroup(next) {
      const parent = next?.hadHeader ? next : undefined;
      if (enclosure !== parent) target.controlEpoch++;
      enclosure = parent;
      group = next;
      dirtySummary();
    },
    setCode(next) {
      if (codeParent === next) return;
      detachCode();
      codeParent = next;
      next.onSummaryChange = codeChanged;
      next.nativeScriptSelected = () => readCall().script;

      // In Original, Pi can copy the parent but not its live evidence or independent detail controls.
      native.retainWhile(() => Boolean(codeParent?.hasLiveEvidence || projection?.hasDetailState));
      dirtySummary();
    },
    setProjection(next) { projection = next; dirtySummary(); },
    release };
  return { kind: "decorated", binding };
}
