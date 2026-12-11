import { homedir } from "node:os";
import * as Pi from "@earendil-works/pi-coding-agent";
import { isRecord } from "./intent.js";
import { Box, Container, Markdown, stripTerminalSequences, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, GROUP_BRIDGE, stepAdjacentRun, type GroupingRole } from "./adjacent-runs.js";
import { BlockBoundary, hasBlockGap } from "./block-boundary.js";
import { recognizedToolOperation, type FileCapabilities } from "./classify.js";
import { relatedGroupingPolicy, type GroupingKey, type GroupingPolicy, type ToolGroupingRole } from "./grouping-policy.js";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits, type LineParts } from "./display.js";
import { captionIndent, captionWidth, paintCaption } from "./caption-text.js";
import { styleGroup, styleLine, type RowTheme } from "./summary-style.js";
import { createNativeSummaryReader, describeToolSchema, interpretToolSummary, toolSummaryLine, type SummaryPathBase } from "./tool-summary.js";
import { consumeMouse, disclosureMouse, type DisclosureControls, type DisclosureTarget } from "./navigation.js";
import type { PatchRequest } from "./patch-request.js";
import type { GroupMemberSummary } from "./group-summary.js";
import type { CodemodePresentation, CodemodeScope, GroupRow, ItemToolkit, CodemodeProjection, PromotedToolRow } from "./codemode/view.js";
import { createCommandColorizer } from "./shell-colors.js";
import { codemodeSummary, type CodeInvocationSummary } from "./codemode/summary.js";
import { recordMountedParent, type CodemodeParent } from "./codemode/pi.js";
import { toolDurationMs } from "./tool-duration.js";
import { toolPhase, type ToolPhase } from "./tool-phase.js";
import { addMessageGutter, leadingShellZones, messageGutter, omitUserPadding, userMessageBackground, type MessageRole } from "./message-appearance.js";
import { inlineNativeToolBody } from "./native-tool-body.js";
import { failureEmphasisKey, resolveAppearance, type AppearancePreset, type TranscriptAppearance } from "./transcript-appearance.js";
import { boltMessageRendering, type BoltLiveLines } from "./bolt-message-render.js";
import { BoltAssistantSpacing, assistantSpacing, spaceThinking } from "./assistant-spacing.js";
import { shellSessionSummary } from "./shell-session-summary.js";

/** Structural boundary for the actual Pi instance, not a locally imported class. */
export interface NativeToolComponent extends Component {
  children: Component[];
  toolName: string;
  toolCallId: string;
  args: unknown;
  cwd?: string;
  toolDefinition?: { parameters?: unknown };
  result?: { content?: unknown; isError?: boolean; details?: unknown; durationMs?: unknown };
  expanded: boolean;
  isPartial: boolean;
  readonly executionStarted?: boolean;
  updateDisplay(): void;
  setExpanded(expanded: boolean): void;
  updateArgs(args: unknown): void;
  updateResult(result: unknown, isPartial?: boolean): void;
  addChild(child: Component): void;
  removeChild(child: Component): void;
  clear(): void;
}
interface ChatContainer extends Component {
  children: Component[];
  addChild(child: Component): void;
  removeChild(child: Component): void;
  clear(): void;
}

function isTool(value: Component): value is NativeToolComponent {
  const c = value as Partial<NativeToolComponent>;
  return typeof c.toolName === "string" && typeof c.toolCallId === "string" &&
    typeof c.expanded === "boolean" && typeof c.isPartial === "boolean" &&
    typeof c.setExpanded === "function" && typeof c.updateDisplay === "function" &&
    typeof c.updateArgs === "function" && typeof c.updateResult === "function" &&
    typeof c.addChild === "function" && typeof c.removeChild === "function" && typeof c.clear === "function";
}

function phaseFor(tool: NativeToolComponent): ToolPhase {
  return toolPhase({ hasResult: Boolean(tool.result), isPartial: tool.isPartial, executionStarted: tool.executionStarted === true });
}

function livePathBase(cwd: string | undefined): SummaryPathBase {
  return { cwd, home: homedir() };
}

interface NativeAssistantComponent extends Component {
  updateContent(...args: unknown[]): unknown;
  isStreaming: boolean;
  hasToolCalls: boolean;
  children: Component[];
  contentContainer: Component & { children: Component[] };
}

type BoundaryRole = typeof GROUP_BARRIER | typeof GROUP_BRIDGE;
const toolPrototype = Pi.ToolExecutionComponent?.prototype;
const nativeCompact: unknown = toolPrototype && Reflect.get(toolPrototype, "compact");
const nativeToolCopy: unknown = toolPrototype && Reflect.get(toolPrototype, "compactedCopy");
const isToolCompacted: unknown = toolPrototype && Reflect.get(toolPrototype, "isCompacted");
const assistantPrototype = Pi.AssistantMessageComponent?.prototype;
const userPrototype = Pi.UserMessageComponent?.prototype;
// These references detect later prototype changes, not wrappers installed before this module loads.
const assistantRender = assistantPrototype?.render;
const assistantMouse = assistantPrototype?.handleMouse;
const userRender = userPrototype?.render;
const containerRender = Container.prototype.render;
const containerMouse = Container.prototype.handleMouse;
const markdownRender = Markdown.prototype.render;
const boxRender = Box.prototype.render;

function isAssistant(component: Component): component is NativeAssistantComponent {
  if (!assistantPrototype || Reflect.getPrototypeOf(component) !== assistantPrototype) return false;
  const value = component as Partial<NativeAssistantComponent>;
  return typeof value.updateContent === "function" &&
    typeof value.isStreaming === "boolean" && typeof value.hasToolCalls === "boolean";
}

function assistantGroupingRole(component: Component, ownsAppearance = false, prior: BoundaryRole = GROUP_BARRIER): BoundaryRole {
  if (!isAssistant(component) || component.isStreaming || !component.hasToolCalls) return GROUP_BARRIER;
  if ((!ownsAppearance && component.render !== assistantRender) || Container.prototype.render !== containerRender)
    return GROUP_BARRIER;
  // In Pi-Bolt the content getter thaws the message. Only reuse proof from this reply or its native compacted copy.
  if (boltMessageRendering?.isCompacted.call(component)) return prior;
  const content = component.contentContainer;
  const children = component.children;
  return content && Reflect.getPrototypeOf(content) === Container.prototype && content.render === containerRender &&
    Array.isArray(children) && children.length === 1 && children[0] === content &&
    Array.isArray(content.children) && content.children.length === 0
    ? GROUP_BRIDGE : GROUP_BARRIER;
}
type SummaryLayout = Pick<PresentationOptions, "displayLimits" | "outputPad">;

class SummaryLines implements Component {
  private fitted: { width: number; text: readonly string[]; lines: string[] }[] = [];
  constructor(private readonly read: (width: number) => readonly string[], private readonly layout: SummaryLayout) {}
  private fit(width: number): string[] {
    if (!width) return [""];
    const text = this.read(width);
    const cached = this.fitted.find(entry => entry.width === width && entry.text.length === text.length &&
      entry.text.every((line, i) => line === text[i]));
    if (cached) return cached.lines;
    const lines = text.map(line => truncateToWidth(line.replace(/[\r\n\t]/g, " "), width));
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

function createSummaryRow(read: Parameters<ItemToolkit["row"]>[0], options: SummaryLayout & Pick<PresentationOptions, "getTheme">): ReturnType<ItemToolkit["row"]> {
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

class DisclosureGroup extends SummaryLines implements GroupRow {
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

type GroupMember = ToolDecoration | PromotedToolRow;
class ToolGroup extends DisclosureGroup {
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

export interface PresentationOptions {
  getTheme(): RowTheme;
  requestRender(): void;
  outputPad?(): number | undefined;
  grouping?: GroupingPolicy;
  appearance?: TranscriptAppearance;
  displayLimits?: Readonly<Partial<DisplayLimits>>;
  showCodeSections?: boolean;
  resolveIntent?(toolCallId: string): string | undefined;
  resolveParameters?(toolName: string): unknown;
  codemode?: CodemodePresentation;
  onUnsupported?(toolName: string, error: unknown): void;
  onCleanupIncomplete?(source: CleanupSource, failure: CleanupIncomplete): void;
}
export interface PresentationAttachment {
  (): void;
  replace(options: PresentationOptions): PresentationAttachment;
  targets(): readonly DisclosureTarget[];
  setAppearance(appearance: TranscriptAppearance): void;
}

interface CleanupFailure { readonly slot: string; readonly error: unknown }
interface CleanupIncomplete { readonly kind: "cleanup-incomplete"; readonly failures: readonly CleanupFailure[] }
type CleanupOutcome = { readonly kind: "complete" } | CleanupIncomplete;
type CleanupSource = { readonly kind: "tool"; readonly toolName: string } | { readonly kind: "attachment" };
const COMPLETE: CleanupOutcome = { kind: "complete" };

function cleanupOutcome(failures: readonly CleanupFailure[]): CleanupOutcome {
  return failures.length ? { kind: "cleanup-incomplete", failures } : COMPLETE;
}

function combineCleanup(outcomes: Iterable<CleanupOutcome>): CleanupOutcome {
  const failures: CleanupFailure[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "cleanup-incomplete") for (const failure of outcome.failures) failures.push(failure);
  }
  return cleanupOutcome(failures);
}

function attemptCleanup(slot: string, action: () => CleanupOutcome | void): CleanupOutcome {
  try { return action() ?? COMPLETE; }
  catch (error) { return cleanupOutcome([{ slot, error }]); }
}

function reportSafely(report: () => void): void {
  try { report(); } catch { /* A diagnostic cannot interrupt Pi's caller. */ }
}

function sameDescriptor(current: PropertyDescriptor | undefined, expected: PropertyDescriptor): boolean {
  if (!current || current.configurable !== expected.configurable || current.enumerable !== expected.enumerable ||
    ("value" in current) !== ("value" in expected)) return false;
  return "value" in expected ? current.value === expected.value && current.writable === expected.writable
    : current.get === expected.get && current.set === expected.set;
}

function restoreDescriptor(target: Component, key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else if (!Reflect.deleteProperty(target, key)) throw new TypeError(`Cannot remove presentation property: ${key}`);
}

function restoreIfOwned(target: Component, key: string, expected: PropertyDescriptor, restore: () => void): CleanupOutcome {
  return attemptCleanup(key, () => {
    if (sameDescriptor(Object.getOwnPropertyDescriptor(target, key), expected)) restore();
  });
}

function propertyDescriptor(target: Component, key: string): PropertyDescriptor | undefined {
  let owner: object | null = target;
  while (owner) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) return descriptor;
    owner = Object.getPrototypeOf(owner);
  }
  return undefined;
}

interface MessageAppearanceBinding {
  ownsRender(): boolean;
  release(): CleanupOutcome;
}

function stylesUserCard({preset, layout}: TranscriptAppearance): boolean {
  return preset !== "pi" || layout.userMessageBackground !== "theme" || layout.userMessagePadding !== "padded";
}

function hasNativeUserPadding(component: Component): boolean {
  if (!(component instanceof Container) || component.children.length !== 1) return false;
  const child = component.children[0]!;
  const prototype = Reflect.getPrototypeOf(child);
  return (prototype === Markdown.prototype && child.render === markdownRender ||
    prototype === Box.prototype && child.render === boxRender) && Reflect.get(child, "paddingY") === 1;
}

function bindMessageAppearance(component: Component, role: MessageRole, appearance: () => TranscriptAppearance,
    getTheme: PresentationOptions["getTheme"], spacing: BoltAssistantSpacing,
    onFailure: (failure: CleanupOutcome) => void): MessageAppearanceBinding | undefined {
  const prototype = role === "user" ? userPrototype : assistantPrototype;
  const render = role === "user" ? userRender : assistantRender;
  const mouse = role === "user" ? containerMouse : assistantMouse;
  if (!prototype || !render || !mouse || Reflect.getPrototypeOf(component) !== prototype ||
      component.render !== render || component.handleMouse !== mouse ||
      !Object.isExtensible(component) || Object.hasOwn(component, "render") || Object.hasOwn(component, "handleMouse")) return undefined;

  const assistant = role === "assistant" && component instanceof Container ? component : undefined;
  const bolt = assistant ? boltMessageRendering : undefined;
  const hasNativeLiveRender = () => !bolt || Reflect.get(component, "renderLive") === bolt.renderLive;
  if (!hasNativeLiveRender()) return undefined;

  let active = true;
  const compatible = () => active && prototype.render === render && prototype.handleMouse === mouse &&
    Container.prototype.render === containerRender && Container.prototype.handleMouse === containerMouse &&
    component.render === paint && component.handleMouse === handleMouse && hasNativeLiveRender();
  const gutter = (width: number) => {
    const padding = (component as Component & { outputPad?: unknown }).outputPad;
    return typeof padding === "number" ? messageGutter(appearance().preset, role, width, padding) : undefined;
  };

  let painted: { width: number; height: number; columns: number; nativeHeight: number; top: number; gaps: readonly number[] } | undefined;
  const paintRows = (native: readonly string[], width: number, layout: ReturnType<typeof gutter>,
    facts?: ReturnType<typeof assistantSpacing>): string[] | undefined => {
    const {userMessageBackground: background, userMessagePadding, blockSpacing} = appearance().layout;
    const gaps = facts?.beforeThinking ?? [];
    let top = hasBlockGap(blockSpacing) ? 0 : facts?.leading ?? 0;
    let lines = spaceThinking(native, gaps);
    if (top) {
      const padded = lines ?? native;
      const content = padded.slice(top);
      content[0] = leadingShellZones(padded[0]!) + content[0]!;
      lines = content;
    }

    if (role === "user") {
      if (userMessagePadding === "flush" && hasNativeUserPadding(component)) {
        const unpadded = omitUserPadding(native);
        if (unpadded) { lines = unpadded; top = 1; }
      }
      if (layout || background !== "theme") {
        const theme = getTheme();
        lines = addMessageGutter(lines ?? native, layout, {
          width, native: userMessageBackground(theme, "theme"), color: userMessageBackground(theme, background),
        });
      }
    } else if (layout && (lines ?? native).length) {
      lines = addMessageGutter(lines ?? native, layout);
    }

    painted = {width, height: (lines ?? native).length, columns: layout?.columns ?? 0, nativeHeight: native.length, top, gaps};
    return lines;
  };

  let frame: { source: BoltLiveLines; revision: number; marker: string | undefined; compact: boolean; width: number; styled: BoltLiveLines } | undefined;
  const live = bolt && assistant && function (this: Component, width: number): BoltLiveLines | undefined {
    if (this !== component || !compatible()) {
      frame = undefined;
      painted = undefined;
      return undefined;
    }
    const layout = gutter(width);
    const innerWidth = width - (layout?.columns ?? 0);
    const source = bolt.renderLive.call(component, innerWidth);
    const compact = !hasBlockGap(appearance().layout.blockSpacing);
    if (frame?.source === source && frame.revision === source.revision &&
        frame.marker === layout?.marker && frame.compact === compact && frame.width === width)
      return frame.styled;

    const rows = paintRows(source.lines, width, layout, spacing.fromLive(assistant, innerWidth, source));
    let styled = source;
    if (rows) {
      const projected = new bolt.Lines();
      projected.lines = rows;
      styled = projected;
    }
    frame = { source, revision: source.revision, marker: layout?.marker, compact, width, styled };
    return styled;
  };
  const paint: Component["render"] = function (this: Component, width) {
    if (live) {
      const result = live.call(this, width);
      return result ? result.lines : Reflect.apply(active ? prototype.render : render, this, [width]);
    }
    if (this !== component || !compatible()) {
      painted = undefined;
      return Reflect.apply(active ? prototype.render : render, this, [width]);
    }
    const layout = gutter(width);
    const innerWidth = width - (layout?.columns ?? 0);
    const lines = Reflect.apply(render, this, [innerWidth]);
    return paintRows(lines, width, layout, assistant ? assistantSpacing(assistant, innerWidth, lines) : undefined) ?? lines;
  };
  const handleMouse: typeof containerMouse = function (this: Component, event) {
    if (this !== component || !compatible()) return (active ? prototype.handleMouse : mouse)?.call(this, event);
    const layout = painted;
    if (!layout) return mouse.call(this, event);
    if (layout.width !== event.width || layout.height !== event.height) return undefined;
    if (event.x < layout.columns) return undefined;

    let y = event.y + layout.top;
    for (const before of layout.gaps) {
      if (y < before) break;
      if (y === before) return undefined;
      y--;
    }
    return mouse.call(this, {...event, x: event.x - layout.columns, width: event.width - layout.columns, y, height: layout.nativeHeight});
  };
  const ownRender = { value: paint, writable: true, configurable: true, enumerable: false };
  const ownMouse = { value: handleMouse, writable: true, configurable: true, enumerable: false };
  const release = () => {
    active = false;
    frame = undefined;
    painted = undefined;
    return combineCleanup([
      restoreIfOwned(component, "handleMouse", ownMouse, () => restoreDescriptor(component, "handleMouse", undefined)),
      restoreIfOwned(component, "render", ownRender, () => restoreDescriptor(component, "render", undefined)),
      attemptCleanup("message repaint", () => boltMessageRendering?.notify(component)),
    ]);
  };
  try {
    if (live && bolt) {
      bolt.markLive(paint, live);
      bolt.markReports?.({ prototype: { render: paint } });
    }
    Object.defineProperties(component, { render: ownRender, handleMouse: ownMouse });
    boltMessageRendering?.notify(component);
    return { ownsRender: compatible, release };
  } catch (error) {
    onFailure(release());
    throw error;
  }
}

interface NativeChildrenAccess {
  readonly enumerable: boolean;
  read(): Component[];
  write(children: Component[]): void;
  restoreIfOwned(get: () => Component[], set: (children: Component[]) => void): CleanupOutcome;
}

function captureNativeChildren(tool: NativeToolComponent): NativeChildrenAccess {
  const own = Object.getOwnPropertyDescriptor(tool, "children");
  let read: () => Component[];
  let write: (children: Component[]) => void;
  let restore: () => void;
  let enumerable: boolean;

  if (own) {
    if (!("value" in own) || !own.configurable || !own.writable || !Array.isArray(own.value)) {
      throw new TypeError("Unsupported tool children descriptor");
    }
    let children: Component[] = own.value;
    enumerable = own.enumerable ?? false;
    read = () => children;
    write = next => { children = next; };
    restore = () => Object.defineProperty(tool, "children", { ...own, value: children });
  } else {
    const inherited = propertyDescriptor(tool, "children");
    if (!inherited?.get || !inherited.set) throw new TypeError("Unsupported tool children descriptor");
    const get = inherited.get, set = inherited.set;
    read = () => get.call(tool) as Component[];
    if (!Array.isArray(read())) throw new TypeError("Unsupported native children collection");
    enumerable = inherited.enumerable ?? false;
    write = children => { set.call(tool, children); };
    restore = () => restoreDescriptor(tool, "children", undefined);
  }

  return {
    enumerable, read, write,
    restoreIfOwned(get, set) {
      return restoreIfOwned(tool, "children", { configurable: true, enumerable, get, set }, restore);
    },
  };
}

type ToolDecoration = {
  readonly expanded: boolean;
  readonly toolName: string;
  readonly target: DisclosureTarget & { selectionKey: symbol };
  readonly group: ToolGroup | null;
  setGroup(group: ToolGroup | null): void;
  setCode(code: CodemodeParent): void;
  setProjection(projection: CodemodeProjection): void;
  groupMember(): GroupMemberSummary;
  release(): CleanupOutcome;
};
type ToolCopy = { readonly source: NativeToolComponent; readonly group: ToolGroup | null; readonly selectionKey: symbol };
type DecorationAttempt = { kind: "decorated"; binding: ToolDecoration } |
  { kind: "native"; error: unknown } | { kind: "cleanup-incomplete"; error: unknown; cleanup: CleanupIncomplete };

/** Scoped native-tree access leaves Pi's state, definition, shell and lifecycle authoritative. */
function decorateTool(tool: NativeToolComponent, controls: DisclosureControls, options: PresentationOptions, capabilities: FileCapabilities,
  appearance: () => TranscriptAppearance,
  copies: WeakMap<Component, ToolCopy>, onUpdate: (() => void) | undefined,
  onFailure: (error: unknown, cleanup: CleanupOutcome) => void, parameters?: unknown): DecorationAttempt {
  let group: ToolGroup | null = null;
  let binding: ToolDecoration | undefined;
  const toolName = tool.toolName;
  const { readOrder } = controls;
  const children = captureNativeChildren(tool);
  const methodKeys = ["render", "invalidate", "updateDisplay", "updateArgs", "updateResult", "handleMouse", "setExpanded", "addChild", "removeChild", "clear"] as const;
  if (!Object.isExtensible(tool) || methodKeys.some((key) => {
    const descriptor = propertyDescriptor(tool, key);
    return descriptor ? !("value" in descriptor) || descriptor.writable !== true ||
      (typeof descriptor.value !== "function" && !(key === "handleMouse" && descriptor.value === undefined))
      : key !== "handleMouse";
  })) throw new Error("Unsupported non-writable tool component; native rendering retained");
  let nativeDepth = 0;
  let active = true;
  const native = <T>(fn: () => T): T => {
    nativeDepth++;
    try { return fn(); } finally { nativeDepth--; }
  };
  const originalRender = tool.render;
  const originalInvalidate = tool.invalidate;
  const originalUpdate = tool.updateDisplay;
  const originalArgs = tool.updateArgs;
  const originalResult = tool.updateResult;
  const originalMouse = tool.handleMouse;
  const originalExpanded = tool.setExpanded;
  const originalAdd = tool.addChild;
  const originalRemove = tool.removeChild;
  const originalClear = tool.clear;
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of methodKeys) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(tool, key));
  }
  let projection: CodemodeProjection | undefined;
  let codeParent: CodemodeParent | undefined;
  const readCode = (phase: ToolPhase): CodeInvocationSummary | undefined => {
    if (capabilities.mutation || capabilities.read || capabilities.patch) return undefined;
    if (codeParent) return codeParent.summary(phase);
    const activity = toolName === "codemode" ? codemodeSummary({ toolName, args: tool.args, result: tool.result, phase }) : undefined;
    return activity ? { activity, outcome: undefined } : undefined;
  };
  const summarize = createNativeSummaryReader();
  const currentSummary = (phase = phaseFor(tool), code = readCode(phase)) => {
    const executionObserved = tool.executionStarted === true;
    return summarize({toolName, request: {args: tool.args, complete: true, source: executionObserved ? "live" : "recorded"},
      result: tool.result, lifecycle: {kind: "native", phase}, parameters, capabilities, code,
      // Pi's restored and pending cards also carry the viewing directory.
      pathBase: executionObserved && (capabilities.read || capabilities.mutation || toolName === "read")
        ? livePathBase(tool.cwd) : undefined});
  };
  let summaryRevision = 0;
  let summaries: { revision: number; width: number; intent: string | undefined; phase: ToolPhase;
    code: CodeInvocationSummary | undefined; limits: string; home: string | undefined; parts: LineParts; isError: boolean;
    command: string | undefined; durationMs: number | undefined }[] = [];
  const dirtySummary = () => {
    if (!active) return;
    summaryRevision++; summaries = [];
    row.invalidate(); group?.invalidate();
  };
  const codeChanged = () => {
    dirtySummary();
    if (active && !projection) reportSafely(options.requestRender);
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
      if (cacheable) { summaries.unshift(cachedSummary); summaries.length = Math.min(summaries.length, 2); }
      else summaries = [];
    }
    return `${indent}${format(cachedSummary.parts)}`;
  }, options);
  // Items mode paints the live call slot only through its separate Call row.
  const body: Component & { readonly children: Component[] } = {
    get children() { return children.read(); },
    render: (width) => native(() => originalRender.call(tool, width)),
    invalidate: () => native(() => originalInvalidate.call(tool)),
    handleMouse: (event) => native(() => originalMouse?.call(tool, event)),
  };
  const inlineBody = inlineNativeToolBody(tool, body);
  const nativeTool = Reflect.getPrototypeOf(tool) === toolPrototype;
  const observeCompaction = () => {
    if (nativeTool && typeof isToolCompacted === "function" && isToolCompacted.call(tool)) inlineBody.onCompact();
  };
  observeCompaction();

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
      if (active && !projection?.hasPromotedActivity) tool.setExpanded(expanded);
    },
  };
  const childrenGet = () => nativeDepth > 0 || !active ? children.read()
    : projection?.items ? projection.parentChildren(projectedChildren) : projectedChildren();
  const childrenSet = (next: Component[]) => children.write(next);
  // A group can replace a painted tool header before Pi draws the new block.
  const blockHeader = (rows: Component[]) => rows[0] === boundary ? rows[1] : undefined;
  let paintedHeader: Component | undefined;
  const paint = (width: number, rows: Component[]) => {
    const lines = rows.flatMap(child => child.render(width));
    paintedHeader = blockHeader(rows);
    return lines;
  };
  const render: NativeToolComponent["render"] = function (width) {
    if (!active || nativeDepth > 0) return native(() => originalRender.call(tool, width));
    readOrder();
    return projection?.items ? projection.parentLines(width, () => paint(width, childrenGet()))
      : paint(width, projectedChildren());
  };
  const update = () => {
    dirtySummary();
    native(() => originalUpdate.call(tool));
    if (active && nativeDepth === 0) {
      try { onUpdate?.(); projection?.changed(); }
      catch (error) { onFailure(error, release()); }
    }
  };
  const invalidate = () => { dirtySummary(); native(() => originalInvalidate.call(tool)); if (active) projection?.changed(); };
  const changedData = () => {
    if (!active) return;
    dirtySummary();
    try {
      onUpdate?.();
      if (projection) projection.observe();
      else codeParent?.observe();
    }
    catch (error) { onFailure(error, release()); }
  };
  const updateArgs: NativeToolComponent["updateArgs"] = args => { dirtySummary(); native(() => originalArgs.call(tool, args)); changedData(); };
  const updateResult: NativeToolComponent["updateResult"] = (result, partial) => { dirtySummary(); native(() => originalResult.call(tool, result, partial)); changedData(); };
  const mouse: NonNullable<Component["handleMouse"]> = (event) => {
    if (!active || nativeDepth > 0) return native(() => originalMouse?.call(tool, event));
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
  const setExpanded = (expanded: boolean) => {
    native(() => originalExpanded.call(tool, expanded));
    if (!active) return;
    try {
      if (nativeDepth === 0) readOrder();
      projection?.changed();
      projection?.expandActivity(expanded);
      if (expanded && group && group.members.length > 1) group.setExpanded(true);
    } catch (error) { onFailure(error, release()); }
  };
  const add = (child: Component) => native(() => originalAdd.call(tool, child));
  const remove = (child: Component) => native(() => originalRemove.call(tool, child));
  const clear = () => {
    native(() => originalClear.call(tool));
    observeCompaction();
  };
  const replacements = { render, invalidate, updateDisplay: update, updateArgs, updateResult, handleMouse: mouse, setExpanded, addChild: add, removeChild: remove, clear };
  const installed = new Map<string, PropertyDescriptor>();
  function release(): CleanupOutcome {
    active = false;
    if (codeParent?.onSummaryChange === codeChanged) codeParent.onSummaryChange = () => {};
    summaries = []; row.invalidate();
    const outcomes = [attemptCleanup("command colorizer", () => row.dispose())];
    for (const [key, expected] of installed) {
      outcomes.push(restoreIfOwned(tool, key, expected, () => restoreDescriptor(tool, key, descriptors.get(key))));
    }
    outcomes.push(children.restoreIfOwned(childrenGet, childrenSet));
    return combineCleanup(outcomes);
  }

  try {
    Object.defineProperty(tool, "children", { configurable: true, enumerable: children.enumerable, get: childrenGet, set: childrenSet });
    for (const key of methodKeys) {
      const expected = { ...(descriptors.get(key) ?? { configurable: true, enumerable: false, writable: true }), value: replacements[key] };
      installed.set(key, expected);
      Object.defineProperty(tool, key, expected);
    }

    // Pi-Bolt copies enumerable fields. Instance hooks stay local; only a native copy can carry disclosure forward.
    if (typeof nativeToolCopy === "function" && nativeTool &&
        !Object.hasOwn(tool, "compactedCopy") && Reflect.get(tool, "compactedCopy") === nativeToolCopy) {
      const compactedCopy = function (this: NativeToolComponent) {
        const copy: NativeToolComponent = nativeToolCopy.call(this);
        if (active && this === tool && copy !== tool) {
          // An existing enumerable instance method must survive without our wrapper.
          for (const [key, hook] of installed) {
            if (hook.enumerable && Object.getOwnPropertyDescriptor(copy, key)?.value === hook.value)
              restoreDescriptor(copy, key, descriptors.get(key));
          }
          copies.set(copy, { source: tool, group, selectionKey: target.selectionKey });
        }
        return copy;
      };
      const expected = { configurable: true, enumerable: false, writable: true, value: compactedCopy };
      installed.set("compactedCopy", expected);
      Object.defineProperty(tool, "compactedCopy", expected);
    }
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
      if (installed.has("compactedCopy") && typeof nativeCompact === "function" &&
          !Object.hasOwn(tool, "compact") && Reflect.get(tool, "compact") === nativeCompact) {
        const compact = function (this: NativeToolComponent): boolean {
          if (active && this === tool && (codeParent?.facts.hasLiveEvidence || projection?.hasDetailState)) return false;
          return nativeCompact.call(this);
        };
        const expected = { configurable: true, enumerable: false, writable: true, value: compact };
        installed.set("compact", expected);
        Object.defineProperty(tool, "compact", expected);
      }

      dirtySummary();
    },
    setProjection(next) { projection = next; dirtySummary(); },
    release };
  return { kind: "decorated", binding };
}

export class UnsupportedTranscriptContainerError extends Error {
  constructor() {
    super("Unsupported Pi transcript container; native tools left unchanged");
    this.name = "UnsupportedTranscriptContainerError";
  }
}

interface AssistantPresentationHandoff {
  readonly chat: ChatContainer;
  readonly bridges: WeakSet<Component>;
  readonly spacing: BoltAssistantSpacing;
}

interface AssistantObservation {
  readonly update: NativeAssistantComponent["updateContent"];
  role: BoundaryRole;
}

/** Attach to the actual chat container without owning the editor or footer. */
export function attachTranscriptPresentation(root: unknown, options: PresentationOptions): PresentationAttachment {
  return bindTranscriptPresentation(root, options);
}

function bindTranscriptPresentation(root: unknown, options: PresentationOptions, handoff?: AssistantPresentationHandoff): PresentationAttachment {
  const children = isRecord(root) ? root.children : undefined;
  const document = (Array.isArray(children) ? children[0] : undefined) as Partial<ChatContainer> | undefined;
  // Pi 0.85.1 puts header, resource notices and chat inside its document.
  // A directly supplied chat container remains supported by the adapter API.
  const sections = isRecord(document) ? document.children : undefined;
  if (!Array.isArray(sections)) throw new UnsupportedTranscriptContainerError();
  for (const section of sections) if (!isRecord(section)) throw new UnsupportedTranscriptContainerError();
  const nested = sections.length === 3 && sections.every((section) =>
    !isTool(section) && Array.isArray((section as Partial<ChatContainer>).children) &&
    typeof (section as Partial<ChatContainer>).addChild === "function" &&
    typeof (section as Partial<ChatContainer>).clear === "function");
  const chat = (nested ? sections[2] : document) as Partial<ChatContainer> | undefined;
  if (!chat || !Array.isArray(chat.children) || typeof chat.addChild !== "function" ||
    typeof chat.removeChild !== "function" || typeof chat.clear !== "function") {
    throw new UnsupportedTranscriptContainerError();
  }
  const container = chat as ChatContainer;
  const renderDescriptor = propertyDescriptor(container, "render");
  const canWrapDraw = Boolean(Object.isExtensible(container) && renderDescriptor &&
    "value" in renderDescriptor && renderDescriptor.writable && typeof renderDescriptor.value === "function");
  const releases = new Map<Component, () => CleanupOutcome>();
  const declined = new WeakSet<Component>();
  const decorations = new Map<NativeToolComponent, ToolDecoration>();
  const toolCopies = new WeakMap<Component, ToolCopy>();
  const groupingRoles = new Map<NativeToolComponent, ToolGroupingRole>();
  const assistantObservations = new Map<Component, AssistantObservation>();
  const pendingAssistantBridges = handoff?.chat === container ? handoff.bridges : new WeakSet<Component>();
  const spacing = handoff?.chat === container ? handoff.spacing : new BoltAssistantSpacing();
  const messageLooks = new Map<Component, MessageAppearanceBinding>();
  let appearance = options.appearance ?? resolveAppearance();
  const parameters = new Map<NativeToolComponent, unknown>();
  const scopes = new Map<NativeToolComponent, CodemodeScope>();
  const promotedSlots = new Map<NativeToolComponent, readonly PromotedToolRow[]>();
  const promotedGroups = new Map<PromotedToolRow, ToolGroup | null>();
  const retainedCode = new Set<NativeToolComponent>();
  const wantsActivity = () => canWrapDraw && options.codemode?.runtime.requested() === "flat";
  const showsActivity = () => wantsActivity() && publishesOnDraw();
  let activityFrame = 0, paintedActivityFrame = -1;
  // Keep the stable array returned by Pi-Bolt, not a second copy of the document.
  let paintedChat: { width: number; lines: readonly string[]; relocated: boolean } | undefined;
  const changedFrame = () => { if (showsActivity()) activityFrame++; };
  const sources = new Map<Component, NativeToolComponent>();
  const {select: selectGroup, headings}: GroupingPolicy = options.grouping ?? relatedGroupingPolicy();
  const sourceOf = (child: Component): Component => sources.get(child) ?? child;
  const sourceChildren = () => container.children.map(sourceOf);
  const renderGroup = (key: GroupingKey, members: readonly GroupMemberSummary[], expanded: boolean, width: number, indent = 0) => {
    const columns = captionIndent(width, indent);
    const lines = styleGroup(options.getTheme(), { members, expanded, heading: headings?.get(key),
      width: width - columns, appearance: appearance.preset, toolRows: appearance.toolRows, limits: options.displayLimits });
    const padding = " ".repeat(columns);
    return columns ? lines.map(line => padding + line) : lines;
  };

  let run: ToolGroup | null = null;
  const newGroup = (key: GroupingKey) => new ToolGroup(key,
    (members, expanded, width) => renderGroup(key, members.map(member => member.groupMember()), expanded, width),
    controls, options);
  const advanceGroup = (role: GroupingRole<GroupingKey>, start = newGroup): ToolGroup | null => {
    const step = stepAdjacentRun(run?.key, role);
    if (step.kind === "start") run = start(step.key);
    else if (step.kind === "end") run = null;
    return run;
  };
  const readAssistantRole = (child: Component): BoundaryRole => {
    const observation = assistantObservations.get(child);
    if (!observation) return GROUP_BARRIER;
    const prior = Reflect.get(child, "updateContent") === observation.update ? observation.role : GROUP_BARRIER;
    observation.role = assistantGroupingRole(child, messageLooks.get(child)?.ownsRender(), prior);
    return observation.role;
  };
  let active = true;
  let structureDirty = true;
  let orderPending = false;
  let activityDirty = true;
  let publishedActivityRevision: number | undefined;
  let drawing = false;
  let observedChildren: Component[] = [];
  const originalAdd = container.addChild;
  const originalRemove = container.removeChild;
  const originalClear = container.clear;
  const originalRender = container.render;
  const originalMouse = container.handleMouse;
  const mouseDescriptor = propertyDescriptor(container, "handleMouse");
  const originalDescriptors = new Map(["addChild", "replaceMountedChild", "removeChild", "clear", "render", "handleMouse"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(container, key)]));
  const controls: DisclosureControls = {
    readOrder: () => readPendingOrder(),
    requestRender: options.requestRender,
    disclose: disclosureMouse(targets, options.requestRender),
  };
  const toolkit: ItemToolkit = {
    ...controls,
    row: read => createSummaryRow(read, options),
    getTheme: () => options.getTheme(),
    get appearance() { return appearance; },
    showScriptSections: options.showCodeSections === true,
    activityChanged(scope) {
      if (showsActivity() || scope.hasNestedToolActivity !== retainedCode.has(scope.original)) activityDirty = true;
    },
    describe(record, {input, request, parameters: schema}, parentFinal, activity) {
      const args = request?.args;
      const result = activity?.code
        ? input && record.status !== "running" ? {...input.result, isError: record.status === "error"} : undefined
        : input?.result;
      const {mutation, read, patchParser} = describeToolSchema(schema);
      const patch = request?.complete ? patchParser?.(args) : undefined;
      const caps: FileCapabilities = { mutation, read, patch };
      const nativeCode = !mutation && !read && !patch ? codemodeSummary({toolName: record.name, args, result,
        phase: record.status === "running" && !parentFinal && !result ? "running" : "settled"}) : undefined;
      const summary = interpretToolSummary({toolName: record.name, request, result, parameters: schema, capabilities: caps,
        code: activity?.code ?? (nativeCode ? {activity: nativeCode, outcome: undefined} : undefined), recordedDurationMs: record.durationMs,
        pathBase: input && (read || mutation || record.name === "read") ? livePathBase(input.cwd) : undefined,
        lifecycle: {kind: "activity", status: record.status, parentFinal}, preview: record.preview,
        declaredAction: mutation?.action ?? (read ? "Read" : patchParser ? "Patch" : undefined)});
      const groupingRole = selectGroup(record.name, activity?.code?.identified === false ? undefined : summary.knownOperation);
      return { groupingRole, member: summary, patchRequest: patch, line(width, expanded) {
        const layout = { limits: options.displayLimits ?? DEFAULT_DISPLAY_LIMITS, toolRow: { ...appearance.toolRows, expanded }, width };
        const id = input?.id ?? record.id;
        const intent = id ? options.resolveIntent?.(id) : undefined;
        return toolSummaryLine(summary, { intent, layout });
      } };
    },
    group(key, members, parent, indent) {
      const header: DisclosureGroup = new DisclosureGroup(width => renderGroup(key, members(), header.expanded, width, indent()),
        controls, options, parent);
      return header;
    },
  };
  const reportUnsupported = (name: string, error: unknown) => reportSafely(() => options.onUnsupported?.(name, error));
  const reportCleanup = (source: CleanupSource, outcome: CleanupOutcome) => {
    if (outcome.kind === "cleanup-incomplete") reportSafely(() => options.onCleanupIncomplete?.(source, outcome));
  };
  const observeMessageAppearance = (child: Component) => {
    if (messageLooks.has(child)) return;
    try {
      const role = isAssistant(child) ? "assistant"
        : stylesUserCard(appearance) && userPrototype && Reflect.getPrototypeOf(child) === userPrototype ? "user" : undefined;
      if (!role) return;
      const binding = bindMessageAppearance(child, role, () => appearance, options.getTheme, spacing,
        failure => reportCleanup({ kind: "attachment" }, failure));
      if (binding) messageLooks.set(child, binding);
    } catch (error) {
      reportUnsupported("message appearance", error);
    }
  };
  const releaseMessageAppearance = (child: Component): CleanupOutcome => {
    const binding = messageLooks.get(child);
    messageLooks.delete(child);
    return binding?.release() ?? COMPLETE;
  };
  const unpublishTool = (child: NativeToolComponent, binding: ToolDecoration): CleanupOutcome => {
    if (decorations.get(child) !== binding) return COMPLETE;
    structureDirty = true;
    releases.delete(child);
    decorations.delete(child);
    groupingRoles.delete(child);
    parameters.delete(child);
    if (promotedSlots.delete(child)) scopes.get(child)?.suspend();
    retainedCode.delete(child);
    return attemptCleanup("group membership", () => binding.group?.removeMember(binding));
  };
  const releaseChild = (child: Component): CleanupOutcome => {
    const appearance = releaseMessageAppearance(child);
    const release = releases.get(child);
    if (!release) return appearance;
    structureDirty = true;
    releases.delete(child);
    try { return combineCleanup([appearance, release()]); }
    catch (error) { return combineCleanup([appearance, cleanupOutcome([{ slot: "component release", error }])]); }
  };
  const observe = (child: Component): void => {
    if (!active || releases.has(child) || declined.has(child)) return;
    const priorAssistantRole = pendingAssistantBridges.delete(child) ? GROUP_BRIDGE : GROUP_BARRIER;
    if (!isTool(child)) {
      observeMessageAppearance(child);
      if (isAssistant(child)) {
        const original = child.updateContent;
        const descriptor = Object.getOwnPropertyDescriptor(child, "updateContent");
        let observing = true;
        const update: typeof original = function (this: NativeAssistantComponent, ...args) {
          if (!active || !observing) return original.apply(this, args);
          const previous = assistantObservations.get(child)?.role;
          const result = original.apply(this, args);
          try {
            if (active && observing && previous !== readAssistantRole(child)) reconcile();
          } catch (error) {
            declined.add(child);
            const cleanup = combineCleanup([releaseChild(child), attemptCleanup("group reconciliation", reconcileGroups)]);
            if (cleanup.kind === "complete") reportUnsupported("assistant", error);
            else reportCleanup({ kind: "attachment" }, cleanup);
          }
          return result;
        };
        // Pi-Bolt's native compaction copies enumerable fields, not instance bindings.
        const expected = { ...(descriptor ?? { configurable: true, enumerable: !boltMessageRendering, writable: true }), value: update };
        const bolt = boltMessageRendering;
        const compactedCopy = bolt && !Object.hasOwn(child, "compactedCopy") &&
          Reflect.get(child, "compactedCopy") === bolt.compactedCopy ? {
            configurable: true, enumerable: false, writable: true,
            value: function (this: Component) {
              const copy = bolt.compactedCopy.call(this);
              if (this === child && observing && active && child.updateContent === update) {
                try {
                  if (isAssistant(copy) && bolt.isCompacted.call(copy)) {
                    spacing.followCopy(child, copy);
                    if (bolt.isCompacted.call(child) && readAssistantRole(child) === GROUP_BRIDGE) pendingAssistantBridges.add(copy);
                  }
                } catch (error) { reportUnsupported("assistant compaction", error); }
              }
              return copy;
            },
          } : undefined;
        const release = () => {
          observing = false;
          assistantObservations.delete(child);
          return combineCleanup([
            restoreIfOwned(child, "updateContent", expected, () => restoreDescriptor(child, "updateContent", descriptor)),
            ...(compactedCopy ? [restoreIfOwned(child, "compactedCopy", compactedCopy,
              () => restoreDescriptor(child, "compactedCopy", undefined))] : []),
          ]);
        };
        try {
          Object.defineProperty(child, "updateContent", expected);
          if (compactedCopy) Object.defineProperty(child, "compactedCopy", compactedCopy);
          assistantObservations.set(child, { update, role: assistantGroupingRole(child, messageLooks.get(child)?.ownsRender(), priorAssistantRole) });
          releases.set(child, release);
        } catch (error) {
          declined.add(child);
          const cleanup = release();
          if (cleanup.kind === "complete") reportUnsupported("assistant", error);
          else reportCleanup({ kind: "attachment" }, cleanup);
        }
      }
      return;
    }
    let capability: FileCapabilities = { mutation: undefined, read: undefined };
    let parsePatch: ReturnType<typeof describeToolSchema>["patchParser"];
    try {
      const schema = options.resolveParameters?.(child.toolName) ?? child.toolDefinition?.parameters;
      parameters.set(child, schema);
      const {mutation, read, patchParser} = describeToolSchema(schema);
      parsePatch = patchParser;
      capability = { mutation, read, get patch() { return parsePatch?.(child.args); } };
    } catch {
      // Opaque definitions retain native fallback.
    }
    let codeBinding: CodemodeParent | undefined;
    const readGroupingRole = () => {
      const operation = recognizedToolOperation(child.toolName, capability);
      const shellLaunch = operation === undefined && child.toolName === "exec_command" &&
        shellSessionSummary({toolName: child.toolName, parameters: parameters.get(child), args: child.args, isPartial: true})?.action === "Run";
      return selectGroup(child.toolName, operation ?? (codeBinding?.isCodeInvocation ? "script" : shellLaunch ? "run" : undefined));
    };
    const refresh = () => {
      const previous = groupingRoles.get(child);
      if (!active || previous === undefined) return;
      const next = readGroupingRole();
      if (previous === next) return;
      groupingRoles.set(child, next);
      reconcile();
    };
    const name = child.toolName;
    let decorated: ToolDecoration | undefined;
    const attachCodeScope = () => {
      if (!decorated || !options.codemode) return;
      const binding = decorated, parent = options.codemode.runtime.bind(child);
      if (!parent) return;
      codeBinding = parent;
      binding.setCode(parent);
      if (!canWrapDraw || scopes.has(child)) return;
      const scope = options.codemode.attach(parent, binding.target, toolkit,
        () => !binding.group || binding.group.members.length < 2 || binding.group.expanded);
      scopes.set(child, scope); sources.set(scope, child); binding.setProjection(scope);
      activityDirty = true;
    };
    const failed = (error: unknown, cleanup: CleanupOutcome) => {
      declined.add(child);
      parameters.delete(child);
      parsePatch = undefined;
      const published = decorated !== undefined && decorations.get(child) === decorated;
      const outcomes = [cleanup, decorated ? unpublishTool(child, decorated) : COMPLETE];
      if (published) outcomes.push(attemptCleanup("group reconciliation", reconcileGroups));
      const outcome = combineCleanup(outcomes);
      if (outcome.kind === "complete") reportUnsupported(name, error);
      else reportCleanup({ kind: "tool", toolName: name }, outcome);
    };
    let attempt: DecorationAttempt;
    try {
      attempt = decorateTool(child, controls, options, capability, () => appearance, toolCopies, () => {
        attachCodeScope();
        if (parsePatch || codeBinding || name === "exec_command") refresh();
      }, failed, parameters.get(child));
    }
    catch (error) {
      declined.add(child);
      parameters.delete(child);
      reportUnsupported(name, error);
      return;
    }
    if (attempt.kind !== "decorated") {
      failed(attempt.error, attempt.kind === "native" ? COMPLETE : attempt.cleanup);
      return;
    }
    const binding = attempt.binding;
    decorated = binding;
    try {
      decorations.set(child, binding);
      attachCodeScope();
      groupingRoles.set(child, readGroupingRole());
      releases.set(child, () => {
        parsePatch = undefined;
        return combineCleanup([binding.release(), unpublishTool(child, binding)]);
      });
    } catch (error) { failed(error, binding.release()); }
  };
  const observeSafely = (child: Component) => {
    try { observe(child); }
    catch (error) {
      declined.add(child);
      parameters.delete(child as NativeToolComponent);
      const cleanup = releaseChild(child);
      if (cleanup.kind === "complete") reportUnsupported("component", error);
      else reportCleanup({ kind: "attachment" }, cleanup);
    }
  };
  const presentedRole = (child: NativeToolComponent): ToolGroupingRole => {
    const role = groupingRoles.get(child) ?? GROUP_BARRIER;
    const execution = role === "execution" || typeof role === "string" && role.startsWith("operation:execution:");
    return retainedCode.has(child) && (showsActivity() || execution) ? GROUP_BARRIER : role;
  };
  const appendGroup = (child: Component) => {
    if (!isTool(child)) { advanceGroup(readAssistantRole(child)); return; }
    const binding = decorations.get(child);
    if (!binding) { advanceGroup(GROUP_BARRIER); return; }

    const group = advanceGroup(presentedRole(child));
    binding.setGroup(group);
    if (group) {
      group.addMember(binding);
      if (group.members.length === 2) {
        const first = group.members[0]!;
        if ("groupingRole" in first) first.setGroup(group, true);
        if (group.members.some(member => member.expanded)) group.inheritMemberExpansion();
      }
    }
  };
  const reconcileGroups = (current = sourceChildren(), published = new Set(observedChildren.map(sourceOf))) => {
    const available = new Set<GroupMember>();
    const previous = new Map<GroupMember, ToolGroup | null>();
    for (const [tool, binding] of decorations) {
      previous.set(binding, binding.group);
      if (published.has(tool)) available.add(binding);
    }
    for (const [row, group] of promotedGroups) { previous.set(row, group); available.add(row); }
    const visibleExpanded = new Set([...available].filter(member => {
      const group = previous.get(member);
      return member.expanded && (!group?.hadHeader || group.expanded);
    }));
    const oldGroups = new Set(previous.values());
    const oldFolded = new Set([...oldGroups].filter(group => group?.hadHeader && !group.expanded));
    for (const group of oldGroups) group?.resetMembers();
    const used = new Set<ToolGroup>();
    const visibleMemberGroups = new Set<ToolGroup>();
    const inheritedFold = new Set<ToolGroup>();
    const expandedNewMembers = new Set<ToolGroup>();
    run = null;
    const include = (member: GroupMember, role: ToolGroupingRole): ToolGroup | null => {
      const old = previous.get(member);
      const group = advanceGroup(role, key => {
        const next = old && !used.has(old) && old.key === key ? old : newGroup(key);
        used.add(next);
        return next;
      });
      if (group && old) group.inheritExpansion(old);
      if (group) {
        group.addMember(member);
        if (visibleExpanded.has(member)) visibleMemberGroups.add(group);
        if (old && oldFolded.has(old)) inheritedFold.add(group);
        if (!available.has(member) && member.expanded) expandedNewMembers.add(group);
      }
      return group;
    };
    promotedGroups.clear();
    for (const child of current) {
      const binding = isTool(child) ? decorations.get(child) : undefined;
      if (!binding || !isTool(child)) { advanceGroup(readAssistantRole(child)); continue; }
      const contribution = promotedSlots.get(child);
      if (contribution) {
        binding.setGroup(null);
        for (const row of contribution) promotedGroups.set(row, include(row, row.groupingRole));
      } else {
        binding.setGroup(include(binding, presentedRole(child)));
      }
    }
    for (const [row, group] of promotedGroups) {
      const visibleGroup = group && group.members.length > 1 ? group : undefined;
      row.setGroup(visibleGroup, visibleGroup?.members[0] === row);
    }
    for (const group of expandedNewMembers) if (!inheritedFold.has(group)) group.inheritMemberExpansion();
    for (const group of visibleMemberGroups) group.inheritMemberExpansion();
    changedFrame();
  };
  const reconcile = () => {
    structureDirty = true;
    if (!publishesOnDraw()) project();
    options.requestRender();
  };
  const replaceScopeSlot = (index: number, expected: Component, replacement: Component): void => {
    const children = container.children;
    if (children[index] !== expected) { structureDirty = true; return; }
    if (expected !== replacement) children[index] = replacement;
    if (observedChildren[index] === expected) observedChildren[index] = replacement;
  };
  const emptySuffix: readonly Component[] = [];
  const unpublishedSuffix = (children: readonly Component[]): readonly Component[] | null => {
    const offset = observedChildren.length;
    if (structureDirty || children.length < offset) return null;

    const suffix = children.length === offset ? emptySuffix : children.slice(offset);
    // Catch both a repeated native card and a projected slot for that same card.
    const added = suffix.length ? new Set(suffix.map(sourceOf)) : undefined;
    if (added && added.size !== suffix.length) return null;
    for (let index = 0; index < offset; index++) {
      const child = children[index]!;
      if (child !== observedChildren[index] || added?.has(sourceOf(child))) return null;
    }
    return suffix;
  };
  let reconciling = false;
  const activityPending = () => options.codemode !== undefined && (activityDirty ||
    (showsActivity() ? publishedActivityRevision !== options.codemode.runtime.activityRevision : promotedSlots.size > 0));
  const readPendingOrder = (): void => {
    // A direct child read or disclosure action can precede the next chat draw.
    if (!drawing && (orderPending || structureDirty || activityPending())) project();
  };
  const publishActivity = () => {
    activityDirty = false;
    publishedActivityRevision = options.codemode?.runtime.activityRevision;
    let changed = false;
    const admitted = showsActivity();
    for (const [child, scope] of scopes) {
      const rows = scope.publishActivity(admitted);
      if (rows !== promotedSlots.get(child)) {
        changed = true;
        if (rows) promotedSlots.set(child, rows);
        else promotedSlots.delete(child);
      }
      const boundary = rows === undefined && scope.hasNestedToolActivity;
      if (boundary !== retainedCode.has(child)) {
        changed = true;
        if (boundary) retainedCode.add(child);
        else retainedCode.delete(child);
      }
    }
    return changed;
  };
  const project = () => {
    if (!active || reconciling) return;
    // A viewport can start inside a group. Reconcile against Pi's complete order, even on lazy hosts.
    const children = container.children, suffix = unpublishedSuffix(children);
    const code = options.codemode;
    reconciling = true;
    orderPending = false;
    try {
      if (suffix) {
        const mounted: NativeToolComponent[] = [];
        for (const slot of suffix) {
          const child = sourceOf(slot);
          observeSafely(child);
          toolCopies.delete(child);
          if (code && isTool(child)) mounted.push(child);
          observedChildren.push(slot);
        }
        if (mounted.length) code?.runtime.appendMounts(mounted);
        else code?.runtime.publishPendingSaved();
        const activityChanged = activityPending() && publishActivity();
        if (activityChanged) {
          const previouslyMounted = new Set(observedChildren.slice(0, observedChildren.length - suffix.length).map(sourceOf));
          reconcileGroups(sourceChildren(), previouslyMounted);
        } else {
          for (const slot of suffix) appendGroup(sourceOf(slot));
          if (suffix.length) changedFrame();
        }
        return;
      }

      const published = new Set(observedChildren.map(sourceOf));
      observedChildren = children.slice();
      const current = observedChildren.map(sourceOf), present = new Set(current);
      for (const child of [...releases.keys(), ...messageLooks.keys()]) {
        if (!present.has(child)) reportCleanup({ kind: "attachment" }, releaseChild(child));
      }
      // This rebuild accounts for retired rows. A second rebuild would discard the first click on the new frame.
      structureDirty = false;
      for (const child of current) {
        observeSafely(child);
        const prior = toolCopies.get(child);
        if (!prior) continue;
        toolCopies.delete(child);
        // A copy mounted alongside its source is a separate row, not a replacement.
        if (present.has(prior.source) || !published.has(prior.source) || published.has(child) || !isTool(child)) continue;
        const binding = decorations.get(child);
        if (!binding) continue;
        binding.target.selectionKey = prior.selectionKey;
        binding.setGroup(prior.group);
        published.delete(prior.source);
        published.add(child);
      }
      for (const [parent, scope] of scopes) if (!present.has(parent) || !decorations.has(parent)) {
        const index = container.children.indexOf(scope);
        if (index >= 0) replaceScopeSlot(index, scope, parent);
        scopes.delete(parent); sources.delete(scope);
        promotedSlots.delete(parent);
        retainedCode.delete(parent);
      }
      if (code) {
        const mounted = current.filter(isTool);
        code.prune(new Set(mounted.filter(parent => decorations.has(parent))));
        code.runtime.observeMounts(mounted);
      }
      if (showsActivity() || activityPending()) publishActivity();
      reconcileGroups(current, published);
    } catch (error) {
      structureDirty = true;
      throw error;
    } finally { reconciling = false; }
  };
  const unproject = () => {
    if (!sources.size) return;
    const children = container.children;
    for (let index = 0; index < children.length; index++) {
      const source = sources.get(children[index]!);
      if (source) children[index] = source;
    }
  };
  const clearDecorations = () => {
    const outcomes: CleanupOutcome[] = [];
    for (const child of [...releases.keys(), ...messageLooks.keys()])
      outcomes.push(attemptCleanup("component release", () => releaseChild(child)));
    run = null;
    return combineCleanup(outcomes);
  };
  const add = function (this: ChatContainer, child: Component): void {
    originalAdd.call(this, child);
    didMount(child);
  };
  // Bulk disclosure can address a newly mounted row before the next frame.
  const didMount = (child: Component) => {
    if (!active) return;
    orderPending = true;
    observeSafely(child);
    if (!publishesOnDraw()) project();
  };
  const remove = function (this: ChatContainer, child: Component): void {
    if (!active) { originalRemove.call(this, child); return; }
    const scope = isTool(child) ? scopes.get(child) : undefined;
    originalRemove.call(this, scope && container.children.includes(scope) ? scope : child);
    const binding = decorations.get(child as NativeToolComponent);
    const source: CleanupSource = binding ? { kind: "tool", toolName: binding.toolName } : { kind: "attachment" };
    const cleanup = releaseChild(child);
    const reconciled = attemptCleanup("transcript reconciliation", project);
    reportCleanup(source, combineCleanup([cleanup, reconciled]));
    try { options.requestRender(); }
    catch { /* A failed redraw does not mean restoration failed. */ }
  };
  const clear = function (this: ChatContainer): void {
    if (!active) { originalClear.call(this); return; }
    paintedChat = undefined;
    const cleanup = combineCleanup([attemptCleanup("projected slots", unproject), clearDecorations()]);
    try { originalClear.call(this); }
    finally {
      const reconciled = attemptCleanup("transcript reconciliation", project);
      reportCleanup({ kind: "attachment" }, combineCleanup([cleanup, reconciled]));
    }
  };
  const publishesOnDraw = (): boolean => canWrapDraw && Object.getOwnPropertyDescriptor(container, "render")?.value === render;
  const layout = function (this: ChatContainer, width: number) {
    project();
    const wasDrawing = drawing;
    drawing = true;
    try {
      // New metadata can admit an unchanged parent without changing its group.
      if (active && scopes.size) {
        const children = container.children;
        for (let index = 0; index < children.length; index++) {
          const value = children[index]!, source = sources.get(value) ?? value as NativeToolComponent;
          const scope = scopes.get(source);
          if (scope) replaceScopeSlot(index, value, scope.prepare(width) ? scope : source);
        }
      }
      const frame = activityFrame;
      return { frame, lines: originalRender.call(this, width) };
    } finally {
      drawing = wasDrawing;
    }
  };
  const render = function (this: ChatContainer, width: number): readonly string[] {
    const { frame, lines } = layout.call(this, width);
    paintedActivityFrame = frame;
    if (active && installedChat.has("replaceMountedChild")) paintedChat = { width, lines, relocated: false };
    return lines;
  };
  const mouse: NonNullable<ChatContainer["handleMouse"]> = function (this: ChatContainer, event) {
    // Pi hit-tests the last layout. A click can reach it after an idle copy but before the requested redraw.
    const paint = paintedChat;
    if (active && paint?.relocated) {
      const { width, lines } = paint;
      const current = width === event.width ? layout.call(this, width) : undefined;
      if (paint !== paintedChat || !current || current.lines.length !== lines.length || current.lines.some((line, i) => line !== lines[i])) {
        options.requestRender();
        return consumeMouse(event);
      }
      paintedActivityFrame = current.frame;
      paint.relocated = false;
    }
    if (active && showsActivity()) {
      project();
      if (paintedActivityFrame !== activityFrame) { options.requestRender(); return consumeMouse(event); }
    }
    return originalMouse?.call(this, event);
  };
  const installedChat = new Map<string, PropertyDescriptor>();
  const restoreChatMethods = () => {
    const outcomes: CleanupOutcome[] = [];
    for (const [key, expected] of installedChat) {
      outcomes.push(restoreIfOwned(container, key, expected, () => restoreDescriptor(container, key, originalDescriptors.get(key))));
    }
    return combineCleanup(outcomes);
  };
  let releaseMountReader: (() => void) | undefined;
  const release = () => {
    if (!active) return COMPLETE;
    active = false;
    observedChildren = [];
    paintedChat = undefined;
    promotedSlots.clear(); promotedGroups.clear(); retainedCode.clear();
    const cleanup = combineCleanup([
      attemptCleanup("Code mount reader", () => releaseMountReader?.()),
      attemptCleanup("projected slots", unproject),
      attemptCleanup("Code presentation", () => options.codemode?.suspend()),
      clearDecorations(),
      restoreChatMethods(),
    ]);
    reportCleanup({ kind: "attachment" }, cleanup);
    return cleanup;
  };
  try {
    releaseMountReader = options.codemode?.runtime.observeCurrentMounts((ids, accepts) => {
      const mounted = new Map<string, NativeToolComponent | null>();
      if (active) for (const physical of container.children) {
        const source = sourceOf(physical);
        const id = (source as Partial<NativeToolComponent>).toolCallId;
        if (typeof id === "string" && ids.has(id) && isTool(source) && (!accepts || accepts(source)))
          recordMountedParent(mounted, source);
      }
      return mounted;
    }, () => reconciling || publishesOnDraw());
    const replace = propertyDescriptor(container, "replaceMountedChild");
    const originalReplace: unknown = replace?.value;
    const replaceHook = typeof nativeToolCopy === "function" && replace?.writable && typeof originalReplace === "function"
      ? [["replaceMountedChild", function (this: ChatContainer, index: number, child: Component) {
        originalReplace.call(this, index, child);
        if (paintedChat) paintedChat.relocated = true;
        didMount(child);
      }] as const] : [];
    const mouseHook = (wantsActivity() || replaceHook.length > 0) && mouseDescriptor && "value" in mouseDescriptor && mouseDescriptor.writable &&
      typeof originalMouse === "function" ? [["handleMouse", mouse] as const] : [];
    for (const [key, replacement] of [["addChild", add], ["removeChild", remove], ["clear", clear],
      ...(canWrapDraw ? [["render", render] as const] : []), ...replaceHook, ...mouseHook] as const) {
      const expected = { ...(originalDescriptors.get(key) ?? { configurable: true, enumerable: true, writable: true }), value: replacement };
      installedChat.set(key, expected);
      Object.defineProperty(container, key, expected);
    }
    project();
  } catch (error) {
    release();
    throw error;
  }

  function targets(): readonly DisclosureTarget[] {
    if (!active) return [];
    project();
    const visible: DisclosureTarget[] = [];
    const groups = new Set<DisclosureTarget>();
    for (const child of sourceChildren()) {
      const scope = isTool(child) ? scopes.get(child) : undefined;
      if (scope?.hasPromotedActivity) {
        for (const target of scope.targets()) {
          if (target.kind === "group") {
            if (groups.has(target)) continue;
            groups.add(target);
          }
          visible.push(target);
        }
        continue;
      }
      const target = isTool(child) ? decorations.get(child)?.target : undefined;
      if (!target) continue;
      const parent = target.parent;
      if (parent && !groups.has(parent)) { groups.add(parent); visible.push(parent); }
      if (!parent || parent.expanded) { visible.push(target); visible.push(...scope?.targets() ?? []); }
    }
    return visible;
  }

  return Object.assign(() => { release(); }, {
    replace(next: PresentationOptions): PresentationAttachment {
      if (!active) throw new Error("Cannot replace a detached transcript presentation");
      const bridges = new WeakSet<Component>();
      // Only carry observations for instances still in this chat into the synchronous successor.
      for (const child of container.children) {
        const observation = assistantObservations.get(child);
        if (pendingAssistantBridges.has(child) ||
            observation?.role === GROUP_BRIDGE && Reflect.get(child, "updateContent") === observation.update)
          bridges.add(child);
      }
      const cleanup = release();
      return bindTranscriptPresentation(root, next, cleanup.kind === "complete" ? { chat: container, bridges, spacing } : undefined);
    },
    setAppearance(next: TranscriptAppearance): void {
      const before = appearance.layout, after = next.layout;
      const messagesChanged = next.preset !== appearance.preset || before.userMessageBackground !== after.userMessageBackground ||
        before.userMessagePadding !== after.userMessagePadding || before.blockSpacing !== after.blockSpacing;
      if (!active || !messagesChanged && before.toolOutputSpacing === after.toolOutputSpacing && next.toolRows.style === appearance.toolRows.style &&
        next.toolRows.captionFormat === appearance.toolRows.captionFormat &&
        failureEmphasisKey(next.toolRows.failureEmphasis) === failureEmphasisKey(appearance.toolRows.failureEmphasis)) return;
      appearance = next;
      if (messagesChanged) {
        for (const child of sourceChildren()) {
          if (!messageLooks.has(child)) observeMessageAppearance(child);
          else if (!stylesUserCard(next) && !isAssistant(child))
            reportCleanup({ kind: "attachment" }, releaseMessageAppearance(child));
          else boltMessageRendering?.notify(child);
        }
      }
      changedFrame();
      options.requestRender();
    },
    targets,
  });
}
