import { homedir } from "node:os";
import * as Pi from "@earendil-works/pi-coding-agent";
import { isRecord } from "./intent.js";
import { Container, Spacer, stripTerminalSequences, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, GROUP_BRIDGE, stepAdjacentRun, type GroupingRole } from "./adjacent-runs.js";
import { recognizedToolOperation, type FileCapabilities } from "./classify.js";
import { relatedGroupingPolicy, type GroupingKey, type GroupingPolicy, type ToolGroupingRole } from "./grouping-policy.js";
import { changeText, failureText, joinLine, DEFAULT_DISPLAY_LIMITS, type DisplayLimits, type LineParts, type CommandSpan } from "./display.js";
import { createNativeSummaryReader, interpretToolSummary, toolSummaryLine, type ReadPathBase } from "./tool-summary.js";
import { intentFromArgs } from "./intent.js";
import type { DisclosureTarget } from "./navigation.js";
import { fileReadFor } from "./read-body.js";
import { fileMutationFor } from "./file-mutation.js";
import { createPatchRequestParser, type PatchRequest } from "./patch-request.js";
import { groupView, type GroupMemberSummary } from "./group-summary.js";
import type { CodemodePresentation, CodemodeScope, GroupRow, ItemToolkit, CodemodeProjection } from "./codemode/view.js";
import { createCommandColorizer } from "./shell-colors.js";
import { codemodeSummary, type CodeInvocationSummary } from "./codemode/summary.js";
import type { CodemodeParent } from "./codemode/pi.js";
import { toolDurationMs } from "./tool-duration.js";
import { toolPhase, type ToolPhase } from "./tool-phase.js";
import { addMessageGutter, messageGutter, type MessageRole } from "./message-appearance.js";
import { resolveAppearance, type AppearancePreset, type ToolRowAppearance, type TranscriptAppearance } from "./transcript-appearance.js";
import { boltMessageRendering, type BoltLiveLines } from "./bolt-message-render.js";
import type { Theme } from "@earendil-works/pi-coding-agent";

export interface RowTheme {
  getFgAnsi?: Theme["getFgAnsi"];
  getBgAnsi?: Theme["getBgAnsi"];
  bold(text: string): string;
  fg(style: "error" | "success" | "toolDiffAdded" | "toolDiffRemoved" | "thinkingText", text: string): string;
}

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

function liveReadBase(cwd: string | undefined): ReadPathBase {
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
const assistantPrototype = Pi.AssistantMessageComponent?.prototype;
const userPrototype = Pi.UserMessageComponent?.prototype;
// These references detect later prototype changes, not wrappers installed before this module loads.
const assistantRender = assistantPrototype?.render;
const assistantMouse = assistantPrototype?.handleMouse;
const userRender = userPrototype?.render;
const containerRender = Container.prototype.render;
const containerMouse = Container.prototype.handleMouse;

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
export function styleLine(theme: RowTheme, parts: LineParts,
  colorCommand?: (command: CommandSpan, text: string, theme: RowTheme) => string): string {
  const accent = parts.accent;
  const error = accent?.kind === "failed-summary";
  let rest = parts.intent ? parts.rest.slice(0, parts.intent.offset) : parts.rest;
  if (parts.change && !error) {
    const { offset } = parts.change;
    const original = ` ${changeText(parts.change)}`;
    rest = rest.slice(0, offset) + ` ${changeText(parts.change, (kind, text) => theme.fg(kind, text))}` + rest.slice(offset + original.length);
  }
  if (parts.failure && !error) {
    const { count, offset } = parts.failure;
    const text = failureText(count);
    rest = rest.slice(0, offset) + theme.fg("error", text) + rest.slice(offset + text.length);
  }
  if (accent?.kind === "failure-indicator" && accent.label) {
    const {offset, length} = accent.label;
    rest = rest.slice(0, offset) + theme.fg("error", rest.slice(offset, offset + length)) + rest.slice(offset + length);
  }
  if (parts.command && colorCommand && !error) {
    const { offset, length } = parts.command;
    rest = rest.slice(0, offset) + colorCommand(parts.command, rest.slice(offset, offset + length), theme) + rest.slice(offset + length);
  }
  const markerColor = accent?.kind === "success-marker" ? "success" : accent?.kind === "failure-indicator" ? "error" : undefined;
  const marker = markerColor && parts.marker ? theme.fg(markerColor, parts.marker) : parts.marker;
  const line = joinLine({marker, action: parts.action ? theme.bold(parts.action) : "", rest});
  const prefix = error ? theme.fg("error", line) : line;
  if (!parts.intent) return prefix;
  const { offset, length } = parts.intent;
  const purpose = theme.fg("thinkingText", stripTerminalSequences(parts.rest.slice(offset, offset + length)));
  const ending = parts.rest.slice(offset + length);
  return prefix + purpose + (error && ending ? theme.fg("error", ending) : ending);
}

class SummaryLines implements Component {
  private fitted: { width: number; text: readonly string[]; lines: string[] }[] = [];
  constructor(private readonly read: (width: number) => readonly string[], private readonly maxWidth = DEFAULT_DISPLAY_LIMITS.rowMaxWidth) {}
  private fit(width: number): string[] {
    const text = this.read(width);
    const cached = this.fitted.find(entry => entry.width === width && entry.text.length === text.length &&
      entry.text.every((line, i) => line === text[i]));
    if (cached) return cached.lines;
    const lines = text.map(line => truncateToWidth(line.replace(/[\r\n\t]/g, " "), width));
    this.fitted.unshift({ width, text, lines });
    this.fitted.length = Math.min(this.fitted.length, 2);
    return lines;
  }
  get text(): string { return this.fit(this.maxWidth)[0] ?? ""; }
  render(width: number): string[] {
    const available = Math.max(0, Math.min(width, this.maxWidth));
    return this.fit(available).slice();
  }
  invalidate(): void { this.fitted = []; }
}

function createSummaryRow(read: Parameters<ItemToolkit["row"]>[0], getTheme: () => RowTheme, maxWidth?: number): ReturnType<ItemToolkit["row"]> {
  let colorizer: ReturnType<typeof createCommandColorizer> | undefined;
  let active = true;
  const format = (parts: LineParts): string => {
    if (parts.accent?.kind === "failed-summary" || !parts.command) colorizer?.clear();
    return styleLine(getTheme(), parts, (command, text, theme) =>
      active ? (colorizer ??= createCommandColorizer()).format(command, text, theme) : text);
  };
  const row = new SummaryLines(width => [read(width, format)], maxWidth);
  return Object.assign(row, { dispose(): void { active = false; row.invalidate(); colorizer?.clear(); colorizer = undefined; } });
}

class DisclosureGroup extends SummaryLines implements GroupRow {
  readonly kind = "group" as const;
  get label(): string { return this.text; }
  protected open = false;
  constructor(read: (width: number) => readonly string[],
    private readonly redraw: () => void, maxWidth?: number, private readonly getParent?: () => DisclosureTarget) { super(read, maxWidth); }
  get parent(): DisclosureTarget | undefined { return this.getParent?.(); }
  get expanded(): boolean { return this.open; }
  setExpanded(value: boolean): void { this.open = value; this.redraw(); }
  inheritExpansion(other: GroupRow): void { if (other instanceof DisclosureGroup) this.open ||= other.open; }
  handleMouse(event: Parameters<NonNullable<Component["handleMouse"]>>[0]) {
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type === "click") { this.setExpanded(!this.expanded); return { handled: true }; }
    return undefined;
  }
}

class ToolGroup extends DisclosureGroup {
  readonly members: NativeToolComponent[] = [];
  addMember(tool: NativeToolComponent): void {
    this.members.push(tool);
    this.invalidate();
  }
  inheritMemberExpansion(): void {
    if (this.members.length > 1) this.open = true;
  }
  resetMembers(): void { this.members.length = 0; this.invalidate(); }
  removeMember(tool: NativeToolComponent): void {
    const index = this.members.indexOf(tool);
    if (index >= 0) this.members.splice(index, 1);
    this.invalidate();
  }
  constructor(readonly key: GroupingKey,
    read: (members: readonly NativeToolComponent[], expanded: boolean, width: number) => readonly string[],
    requestRender: () => void, maxWidth: number | undefined) {
    super(width => read(this.members, this.expanded, width), requestRender, maxWidth);
  }
}

export interface PresentationOptions {
  getTheme(): RowTheme;
  requestRender(): void;
  grouping?: GroupingPolicy;
  appearance?: TranscriptAppearance;
  displayLimits?: Readonly<Partial<DisplayLimits>>;
  resolveIntent?(toolCallId: string, args: unknown): string | undefined;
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

function attemptCleanup(slot: string, action: () => void): CleanupOutcome {
  try { action(); return COMPLETE; }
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

function bindMessageAppearance(component: Component, role: MessageRole, appearance: () => AppearancePreset,
    getTheme: PresentationOptions["getTheme"], onFailure: (failure: CleanupOutcome) => void): MessageAppearanceBinding | undefined {
  const prototype = role === "user" ? userPrototype : assistantPrototype;
  const render = role === "user" ? userRender : assistantRender;
  const mouse = role === "user" ? containerMouse : assistantMouse;
  if (!prototype || !render || !mouse || Reflect.getPrototypeOf(component) !== prototype ||
      component.render !== render || component.handleMouse !== mouse ||
      !Object.isExtensible(component) || Object.hasOwn(component, "render") || Object.hasOwn(component, "handleMouse")) return undefined;

  const bolt = role === "assistant" ? boltMessageRendering : undefined;
  const hasNativeLiveRender = () => !bolt || Reflect.get(component, "renderLive") === bolt.renderLive;
  if (!hasNativeLiveRender()) return undefined;

  let active = true;
  const compatible = () => active && prototype.render === render && prototype.handleMouse === mouse &&
    Container.prototype.render === containerRender && Container.prototype.handleMouse === containerMouse &&
    component.render === paint && component.handleMouse === handleMouse && hasNativeLiveRender();
  const gutter = (width: number) => {
    const padding = (component as Component & { outputPad?: unknown }).outputPad;
    return typeof padding === "number" ? messageGutter(appearance(), role, width, padding) : undefined;
  };

  let frame: { source: BoltLiveLines; revision: number; marker: string; width: number; styled: BoltLiveLines } | undefined;
  const live = bolt && function (this: Component, width: number): BoltLiveLines | undefined {
    if (this !== component || !compatible()) {
      frame = undefined;
      return undefined;
    }
    const layout = gutter(width);
    const source = bolt.renderLive.call(component, width - (layout?.columns ?? 0));
    if (!layout || source.lines.length === 0) {
      frame = undefined;
      return source;
    }
    if (frame?.source === source && frame.revision === source.revision && frame.marker === layout.marker && frame.width === width)
      return frame.styled;

    const styled = new bolt.Lines();
    styled.lines = addMessageGutter(source.lines, layout);
    frame = { source, revision: source.revision, marker: layout.marker, width, styled };
    return styled;
  };
  const paint: Component["render"] = function (this: Component, width) {
    if (live) {
      const result = live.call(this, width);
      return result ? result.lines : Reflect.apply(active ? prototype.render : render, this, [width]);
    }
    const layout = compatible() ? gutter(width) : undefined;
    if (!layout) return Reflect.apply(active ? prototype.render : render, this, [width]);
    const background = role === "user" ? getTheme().getBgAnsi?.("userMessageBg") : undefined;
    return addMessageGutter(Reflect.apply(render, this, [width - layout.columns]), layout, background);
  };
  const handleMouse: typeof containerMouse = function (this: Component, event) {
    const layout = compatible() ? gutter(event.width) : undefined;
    if (!layout) return (active ? prototype.handleMouse : mouse)?.call(this, event);
    if (event.x < layout.columns) return undefined;
    return mouse.call(this, { ...event, x: event.x - layout.columns, width: event.width - layout.columns });
  };
  const ownRender = { value: paint, writable: true, configurable: true, enumerable: false };
  const ownMouse = { value: handleMouse, writable: true, configurable: true, enumerable: false };
  const release = () => {
    active = false;
    frame = undefined;
    return combineCleanup([
      restoreIfOwned(component, "handleMouse", ownMouse, () => restoreDescriptor(component, "handleMouse", undefined)),
      restoreIfOwned(component, "render", ownRender, () => restoreDescriptor(component, "render", undefined)),
      attemptCleanup("message repaint", () => boltMessageRendering?.notify(component)),
    ]);
  };
  try {
    if (live) bolt?.markLive(paint, live);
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
  readonly toolName: string;
  target: DisclosureTarget;
  readonly group: ToolGroup | null;
  setGroup(group: ToolGroup | null): void;
  setCode(code: CodemodeParent): void;
  setProjection(projection: CodemodeProjection): void;
  groupMember(): GroupMemberSummary;
  release(): CleanupOutcome;
};
type DecorationAttempt = { kind: "decorated"; binding: ToolDecoration } |
  { kind: "native"; error: unknown } | { kind: "cleanup-incomplete"; error: unknown; cleanup: CleanupIncomplete };

/** Scoped native-tree access leaves Pi's state, definition, shell and lifecycle authoritative. */
function decorateTool(tool: NativeToolComponent, initialGroup: ToolGroup | null, options: PresentationOptions, capabilities: FileCapabilities,
  toolRowAppearance: () => ToolRowAppearance,
  onUpdate: (() => void) | undefined,
  onFailure: (error: unknown, cleanup: CleanupOutcome) => void, parameters?: unknown): DecorationAttempt {
  let group = initialGroup;
  const toolName = tool.toolName;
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
      readBase: executionObserved && (capabilities.read || toolName === "read") ? liveReadBase(tool.cwd) : undefined});
  };
  let summaryRevision = 0;
  let summaries: { revision: number; width: number | undefined; intent: string | undefined; phase: ToolPhase;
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
    const indent = group && group.members.length > 1 ? "  " : "";
    const contentWidth = width === undefined ? undefined : Math.max(0, width - indent.length);
    const limits = options.displayLimits ?? DEFAULT_DISPLAY_LIMITS;
    const toolRow = { ...toolRowAppearance(), expanded: tool.expanded };
    const limitsKey = `${limits.rowMaxWidth}:${limits.commandMaxWidth}:${limits.intentMaxWidth}:${limits.commandPreview}:${limits.toolDuration}:${toolRow.style}:${toolRow.failureEmphasis}:${toolRow.expanded}`;
    const home = process.env["HOME"];
    const intent = options.resolveIntent ? options.resolveIntent(tool.toolCallId, tool.args) : intentFromArgs(tool.args);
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
      const layout = { limits, toolRow, ...(contentWidth === undefined ? {} : { width: contentWidth }) };
      const summary = currentSummary(nativePhase, code);
      const parts = toolSummaryLine(summary, { intent, layout });
      cachedSummary = { revision, width: contentWidth, intent, phase, code, limits: limitsKey, home, parts,
        isError: summary.status === "error", command, durationMs };
      if (cacheable) { summaries.unshift(cachedSummary); summaries.length = Math.min(summaries.length, 2); }
      else summaries = [];
    }
    return `${indent}${format(cachedSummary.parts)}`;
  }, options.getTheme, options.displayLimits?.rowMaxWidth);
  // Items mode paints the live call slot only through its separate Call row.
  const body: Component & { readonly children: Component[] } = {
    get children() { return children.read(); },
    render: (width) => native(() => originalRender.call(tool, width)),
    invalidate: () => native(() => originalInvalidate.call(tool)),
  };
  const spacer = new Spacer(1);
  const projectedChildren = (): Component[] => {
    const current = group;
    const grouped = current !== null && current.members.length > 1;
    const first = !grouped || current.members[0] === tool;
    const header: Component[] = first ? [spacer, ...(grouped ? [current] : [])] : [];
    if (grouped && !current.expanded) return header;
    return [...header, row, ...(!projection?.items && tool.expanded ? [body] : [])];
  };
  const target: DisclosureTarget = {
    kind: "item",
    get label() { return row.text; },
    get expanded() { return tool.expanded; },
    get parent() { return group && group.members.length > 1 ? group : undefined; },
    setExpanded(expanded) { if (active) tool.setExpanded(expanded); },
  };
  const childrenGet = () => nativeDepth > 0 || !active ? children.read()
    : projection?.items ? projection.parentChildren(projectedChildren) : projectedChildren();
  const childrenSet = (next: Component[]) => children.write(next);
  const render: NativeToolComponent["render"] = function (width) {
    if (!active || nativeDepth > 0) return native(() => originalRender.call(tool, width));
    return projection?.items ? projection.parentLines(width, () => childrenGet().flatMap(child => child.render(width)))
      : projectedChildren().flatMap((child) => child.render(width));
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
    if (projection?.items && !projection.current(event.width)) { options.requestRender(); return { handled: true }; }
    const children = projectedChildren();
    let offset = 0;
    for (const child of children) {
      const height = child.render(event.width).length;
      if (event.y >= offset && event.y < offset + height) {
        if (child === body) return native(() => originalMouse?.call(tool, { ...event, y: event.y - offset, height }));
        if (child === spacer) return undefined;
        if (event.type === "press" && event.button === "left") return { handled: true };
        if (event.type === "click" && event.button === "left") {
          const selected = child === group ? group : target;
          selected.setExpanded(!selected.expanded);
          options.requestRender();
          return { handled: true };
        }
      }
      offset += height;
    }
    return undefined;
  };
  const setExpanded = (expanded: boolean) => {
    native(() => originalExpanded.call(tool, expanded));
    if (active) projection?.changed();
    if (active && expanded && group && group.members.length > 1) {
      try { group.setExpanded(true); }
      catch (error) { onFailure(error, release()); }
    }
  };
  const add = (child: Component) => native(() => originalAdd.call(tool, child));
  const remove = (child: Component) => native(() => originalRemove.call(tool, child));
  const clear = () => native(() => originalClear.call(tool));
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
      const expected = { ...(descriptors.get(key) ?? { configurable: true, enumerable: true, writable: true }), value: replacements[key] };
      installed.set(key, expected);
      Object.defineProperty(tool, key, expected);
    }
  } catch (error) {
    const cleanup = release();
    return cleanup.kind === "complete" ? { kind: "native", error } : { kind: "cleanup-incomplete", error, cleanup };
  }
  return { kind: "decorated", binding: { toolName, target, get group() { return group; }, setGroup(next) { group = next; dirtySummary(); },
    setCode(next) {
      if (codeParent === next) return;
      if (codeParent?.onSummaryChange === codeChanged) codeParent.onSummaryChange = () => {};
      codeParent = next;
      next.onSummaryChange = codeChanged;
      dirtySummary();
    },
    setProjection(next) { projection = next; dirtySummary(); },
    groupMember: currentSummary,
    release } };
}

export class UnsupportedTranscriptContainerError extends Error {
  constructor() {
    super("Unsupported Pi transcript container; native tools left unchanged");
    this.name = "UnsupportedTranscriptContainerError";
  }
}

interface AssistantBridgeHandoff {
  readonly chat: ChatContainer;
  readonly bridges: WeakSet<Component>;
}

interface AssistantObservation {
  readonly update: NativeAssistantComponent["updateContent"];
  role: BoundaryRole;
}

/** Attach to the actual chat container without owning the editor or footer. */
export function attachTranscriptPresentation(root: unknown, options: PresentationOptions): PresentationAttachment {
  return bindTranscriptPresentation(root, options);
}

function bindTranscriptPresentation(root: unknown, options: PresentationOptions, handoff?: AssistantBridgeHandoff): PresentationAttachment {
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
  const canProject = Boolean(options.codemode && Object.isExtensible(container) && renderDescriptor &&
    "value" in renderDescriptor && renderDescriptor.writable && typeof renderDescriptor.value === "function");
  const releases = new Map<Component, () => CleanupOutcome>();
  const declined = new WeakSet<Component>();
  const decorations = new Map<NativeToolComponent, ToolDecoration>();
  const groupingRoles = new Map<NativeToolComponent, ToolGroupingRole>();
  const assistantObservations = new Map<Component, AssistantObservation>();
  const pendingAssistantBridges = handoff?.chat === container ? handoff.bridges : new WeakSet<Component>();
  const messageLooks = new Map<Component, MessageAppearanceBinding>();
  let appearance = options.appearance ?? resolveAppearance();
  const parameters = new Map<NativeToolComponent, unknown>();
  const scopes = new Map<NativeToolComponent, CodemodeScope>();
  const sources = new Map<Component, NativeToolComponent>();
  const childParameters = new Map<string, unknown>();
  const {select: selectGroup, headings}: GroupingPolicy = options.grouping ?? relatedGroupingPolicy();
  const sourceChildren = () => container.children.map(child => sources.get(child) ?? child);
  const renderGroup = (key: GroupingKey, members: readonly GroupMemberSummary[], expanded: boolean, width: number, indent = 0) => {
    const view = groupView({ key, members, expanded, heading: headings?.get(key), width: Math.max(0, width - indent),
      appearance: appearance.preset, limits: options.displayLimits });
    const theme = options.getTheme();
    const padding = " ".repeat(indent);
    const title = styleLine(theme, view.title);
    if (appearance.preset === "claude") {
      const foreground = theme.getFgAnsi?.("thinkingText") ?? "";
      // Resume the subdued foreground after a highlighted failure or change count.
      return [padding + theme.fg("thinkingText", title.replace(/\x1b\[(?:22;)?39m/g, reset => reset + foreground))];
    }
    return [padding + title, ...view.preview.map(line => padding + line)];
  };

  let run: ToolGroup | null = null;
  const newGroup = (key: GroupingKey) => new ToolGroup(key,
    (members, expanded, width) => renderGroup(key, members.map(tool => decorations.get(tool)!.groupMember()), expanded, width),
    options.requestRender, options.displayLimits?.rowMaxWidth);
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
  let observedChildren: Component[] = [];
  const originalAdd = container.addChild;
  const originalRemove = container.removeChild;
  const originalClear = container.clear;
  const originalRender = container.render;
  const originalDescriptors = new Map(["addChild", "removeChild", "clear", "render"].map((key) => [key, Object.getOwnPropertyDescriptor(container, key)]));
  const toolkit: ItemToolkit = {
    row: read => createSummaryRow(read, options.getTheme, options.displayLimits?.rowMaxWidth),
    getTheme: () => options.getTheme(),
    get appearance() { return appearance; },
    requestRender: options.requestRender,
    describe(record, matched, source, parentFinal) {
      const input = matched ? options.codemode?.runtime.input(matched) : undefined;
      if (source?.kind !== "history" && !childParameters.has(record.name)) childParameters.set(record.name, options.resolveParameters?.(record.name));
      const schema = source?.kind === "history" ? source.parameters : childParameters.get(record.name);
      const request = input ? {args: input.args, complete: true, source: "live" as const} : source?.request;
      const args = request?.args, result = input?.result;
      const mutation = fileMutationFor(schema), read = fileReadFor(schema);
      const patchParser = !mutation && !read ? createPatchRequestParser(schema) : undefined;
      const patch = request?.complete ? patchParser?.(args) : undefined;
      const caps: FileCapabilities = { mutation, read, patch };
      const nativeCode = !mutation && !read && !patch ? codemodeSummary({toolName: record.name, args, result,
        phase: record.status === "running" && !parentFinal && !result ? "running" : "settled"}) : undefined;
      const summary = interpretToolSummary({toolName: record.name, request, result, parameters: schema, capabilities: caps,
        code: nativeCode ? {activity: nativeCode, outcome: undefined} : undefined, recordedDurationMs: record.durationMs,
        readBase: input && (read || record.name === "read") ? liveReadBase(input.cwd) : undefined,
        lifecycle: {kind: "activity", status: record.status, parentFinal}, preview: record.preview,
        declaredAction: mutation?.action ?? (read ? "Read" : patchParser ? "Patch" : undefined)});
      const groupingRole = selectGroup(record.name, summary.knownOperation);
      return { groupingRole, member: summary, patchRequest: patch, line(width, expanded) {
        const layout = { limits: options.displayLimits ?? DEFAULT_DISPLAY_LIMITS, toolRow: { ...appearance.toolRows, expanded },
          ...(width === undefined ? {} : { width }) };
        const id = input?.id ?? record.id;
        const intent = options.resolveIntent ? id ? options.resolveIntent(id, args) : undefined : intentFromArgs(args);
        return toolSummaryLine(summary, { intent, layout });
      } };
    },
    group(key, members, parent, indent) {
      const header: DisclosureGroup = new DisclosureGroup(width => renderGroup(key, members(), header.expanded, width, indent()),
        options.requestRender, options.displayLimits?.rowMaxWidth, parent);
      return header;
    },
  };
  const reportUnsupported = (name: string, error: unknown) => reportSafely(() => options.onUnsupported?.(name, error));
  const reportCleanup = (source: CleanupSource, outcome: CleanupOutcome) => {
    if (outcome.kind === "cleanup-incomplete") reportSafely(() => options.onCleanupIncomplete?.(source, outcome));
  };
  const observeMessageAppearance = (child: Component) => {
    if (appearance.preset === "pi" || messageLooks.has(child)) return;
    try {
      const role = isAssistant(child) ? "assistant"
        : userPrototype && Reflect.getPrototypeOf(child) === userPrototype ? "user" : undefined;
      if (!role) return;
      const binding = bindMessageAppearance(child, role, () => appearance.preset, options.getTheme,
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
    return attemptCleanup("group membership", () => binding.group?.removeMember(child));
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
  const observe = (child: Component, initiallyMounted: boolean): void => {
    if (!active || releases.has(child) || declined.has(child)) return;
    const priorAssistantRole = pendingAssistantBridges.delete(child) ? GROUP_BRIDGE : GROUP_BARRIER;
    if (!isTool(child)) {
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
                  if (bolt.isCompacted.call(child) && readAssistantRole(child) === GROUP_BRIDGE &&
                      isAssistant(copy) && bolt.isCompacted.call(copy)) pendingAssistantBridges.add(copy);
                } catch (error) { reportUnsupported("assistant group bridge", error); }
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
          assistantObservations.set(child, { update, role: assistantGroupingRole(child, false, priorAssistantRole) });
          releases.set(child, release);
        } catch (error) {
          declined.add(child);
          const cleanup = release();
          if (cleanup.kind === "complete") reportUnsupported("assistant", error);
          else reportCleanup({ kind: "attachment" }, cleanup);
        }
      }
      observeMessageAppearance(child);
      advanceGroup(readAssistantRole(child));
      return;
    }
    let capability: FileCapabilities = { mutation: undefined, read: undefined };
    let parsePatch: ReturnType<typeof createPatchRequestParser>;
    try {
      const schema = options.resolveParameters?.(child.toolName) ?? child.toolDefinition?.parameters;
      parameters.set(child, schema);
      const mutation = fileMutationFor(schema), read = fileReadFor(schema);
      parsePatch = !mutation && !read ? createPatchRequestParser(schema) : undefined;
      capability = { mutation, read, get patch() { return parsePatch?.(child.args); } };
    } catch {
      // Opaque definitions retain native fallback.
    }
    const readGroupingRole = () => selectGroup(child.toolName, recognizedToolOperation(child.toolName, capability));
    const refresh = () => {
      const previous = groupingRoles.get(child);
      if (!active || previous === undefined) return;
      const next = readGroupingRole();
      if (previous === next) return;
      groupingRoles.set(child, next);
      reconcile();
    };
    const groupingRole = readGroupingRole();
    const group = advanceGroup(groupingRole);
    const name = child.toolName;
    let decorated: ToolDecoration | undefined;
    const attachCodeScope = () => {
      if (!decorated || !options.codemode) return;
      const binding = decorated, parent = options.codemode.runtime.bind(child);
      if (!parent) return;
      binding.setCode(parent);
      if (!canProject || scopes.has(child)) return;
      const scope = options.codemode.attach(parent, binding.target, toolkit,
        () => !binding.group || binding.group.members.length < 2 || binding.group.expanded);
      scopes.set(child, scope); sources.set(scope, child); binding.setProjection(scope);
    };
    const failed = (error: unknown, cleanup: CleanupOutcome) => {
      declined.add(child);
      parameters.delete(child);
      advanceGroup(GROUP_BARRIER);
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
      attempt = decorateTool(child, group, options, capability, () => appearance.toolRows, () => {
        if (parsePatch) refresh();
        attachCodeScope();
      }, failed, parameters.get(child));
    }
    catch (error) {
      declined.add(child);
      parameters.delete(child);
      advanceGroup(GROUP_BARRIER);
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
      groupingRoles.set(child, groupingRole);
      if (group) {
        group.addMember(child);
        const size = group.members.length;
        if (size === 2 ? group.members.some(member => member.expanded) : initiallyMounted && size > 2 && child.expanded) {
          group.inheritMemberExpansion();
        }
      }
      attachCodeScope();
      releases.set(child, () => {
        parsePatch = undefined;
        return combineCleanup([binding.release(), unpublishTool(child, binding)]);
      });
    } catch (error) { failed(error, binding.release()); }
  };
  const observeSafely = (child: Component, initiallyMounted = false) => {
    try { observe(child, initiallyMounted); }
    catch (error) {
      declined.add(child);
      parameters.delete(child as NativeToolComponent);
      advanceGroup(GROUP_BARRIER);
      const cleanup = releaseChild(child);
      if (cleanup.kind === "complete") reportUnsupported("component", error);
      else reportCleanup({ kind: "attachment" }, cleanup);
    }
  };
  const reconcileGroups = () => {
    const visibleExpanded = new Set([...decorations].filter(([tool, { group }]) =>
      tool.expanded && (!group || group.members.length < 2 || group.expanded)).map(([tool]) => tool));
    const previous = new Map([...decorations].map(([tool, binding]) => [tool, binding.group]));
    const oldGroups = new Set(previous.values());
    for (const group of oldGroups) group?.resetMembers();
    const used = new Set<ToolGroup>();
    const visibleMemberGroups = new Set<ToolGroup>();
    run = null;
    for (const child of sourceChildren()) {
      const binding = isTool(child) ? decorations.get(child) : undefined;
      if (!binding || !isTool(child)) {
        advanceGroup(readAssistantRole(child));
        continue;
      }
      const old = previous.get(child);
      const group = advanceGroup(groupingRoles.get(child) ?? GROUP_BARRIER, key => {
        const next = old && !used.has(old) && old.key === key ? old : newGroup(key);
        used.add(next);
        return next;
      });
      if (group && old) group.inheritExpansion(old);
      binding.setGroup(group);
      if (group) {
        group.addMember(child);
        if (visibleExpanded.has(child)) visibleMemberGroups.add(group);
      }
    }
    for (const group of visibleMemberGroups) group.inheritMemberExpansion();
  };
  const reconcile = () => { reconcileGroups(); options.requestRender(); };
  // Native entries can splice the actual array without calling our add/remove hooks.
  const sameChildSequence = (): boolean => {
    const children = container.children;
    if (children.length !== observedChildren.length) return false;
    for (let index = 0; index < children.length; index++) if (children[index] !== observedChildren[index]) return false;
    return true;
  };
  const replaceScopeSlot = (index: number, expected: Component, replacement: Component): void => {
    const children = container.children;
    if (children[index] !== expected) { structureDirty = true; return; }
    if (expected !== replacement) children[index] = replacement;
    if (observedChildren[index] === expected) observedChildren[index] = replacement;
  };
  let reconciling = false;
  const project = () => {
    if (!active || reconciling || !options.codemode) return;
    if (!structureDirty && sameChildSequence()) return;
    reconciling = true;
    structureDirty = false;
    try {
      observedChildren = container.children.slice();
      const current = observedChildren.map(child => sources.get(child) ?? child), present = new Set(current);
      for (const child of [...releases.keys(), ...messageLooks.keys()]) {
        if (!present.has(child)) reportCleanup({ kind: "attachment" }, releaseChild(child));
      }
      for (const child of current) observeSafely(child);
      const mounted = current.filter(isTool);
      const parents = new Set(mounted);
      for (const [parent, scope] of scopes) if (!parents.has(parent) || !decorations.has(parent)) {
        const index = container.children.indexOf(scope);
        if (index >= 0) replaceScopeSlot(index, scope, parent);
        scopes.delete(parent); sources.delete(scope);
      }
      options.codemode.prune(new Set([...parents].filter(parent => decorations.has(parent))));
      options.codemode.runtime.observeMounts(mounted);
      reconcileGroups();
      for (let index = 0; index < container.children.length; index++) {
        const value = container.children[index]!, parent = sources.get(value) ?? (isTool(value) ? value : undefined);
        const scope = parent && scopes.get(parent);
        if (scope) replaceScopeSlot(index, value, scope.items ? scope : parent!);
      }
    } catch (error) {
      structureDirty = true;
      throw error;
    } finally { reconciling = false; }
  };
  const unproject = () => {
    for (let index = 0; index < container.children.length; index++) {
      const source = sources.get(container.children[index]!);
      if (source) container.children[index] = source;
    }
  };
  const clearDecorations = () => {
    const outcomes: CleanupOutcome[] = [];
    for (const child of [...releases.keys(), ...messageLooks.keys()]) outcomes.push(releaseChild(child));
    run = null;
    return combineCleanup(outcomes);
  };
  const add = function (this: ChatContainer, child: Component): void {
    originalAdd.call(this, child);
    if (active) { observeSafely(child); project(); }
  };
  const remove = function (this: ChatContainer, child: Component): void {
    const scope = isTool(child) ? scopes.get(child) : undefined;
    originalRemove.call(this, scope && this.children.includes(scope) ? scope : child);
    if (!active) return;
    const binding = decorations.get(child as NativeToolComponent);
    const source: CleanupSource = binding ? { kind: "tool", toolName: binding.toolName } : { kind: "attachment" };
    const cleanup = releaseChild(child);
    const reconciled = attemptCleanup("transcript reconciliation", reconcileGroups);
    project();
    reportCleanup(source, combineCleanup([cleanup, reconciled]));
    try { options.requestRender(); }
    catch { /* A failed redraw does not mean restoration failed. */ }
  };
  const clear = function (this: ChatContainer): void {
    unproject();
    const cleanup = active ? clearDecorations() : COMPLETE;
    try { originalClear.call(this); }
    finally { project(); reportCleanup({ kind: "attachment" }, cleanup); }
  };
  const render = function (this: ChatContainer, width: number): readonly string[] {
    project();
    // New metadata can admit an unchanged parent; keep view preparation outside the membership cache.
    if (active && scopes.size) for (let index = 0; index < this.children.length; index++) {
      const value = this.children[index]!, source = sources.get(value) ?? value as NativeToolComponent;
      const scope = scopes.get(source);
      if (scope) replaceScopeSlot(index, value, scope.items && scope.prepare(width) ? scope : source);
    }
    return originalRender.call(this, width);
  };
  const installedChat = new Map<string, PropertyDescriptor>();
  const restoreChatMethods = () => {
    const outcomes: CleanupOutcome[] = [];
    for (const [key, expected] of installedChat) {
      outcomes.push(restoreIfOwned(container, key, expected, () => restoreDescriptor(container, key, originalDescriptors.get(key))));
    }
    return combineCleanup(outcomes);
  };
  try {
    for (const child of sourceChildren()) observeSafely(child, true);
    for (const [key, replacement] of [["addChild", add], ["removeChild", remove], ["clear", clear], ...(canProject ? [["render", render] as const] : [])] as const) {
      const expected = { ...(originalDescriptors.get(key) ?? { configurable: true, enumerable: true, writable: true }), value: replacement };
      installedChat.set(key, expected);
      Object.defineProperty(container, key, expected);
    }
    project();
  } catch (error) {
    active = false;
    observedChildren = [];
    unproject(); options.codemode?.suspend();
    reportCleanup({ kind: "attachment" }, combineCleanup([clearDecorations(), restoreChatMethods()]));
    throw error;
  }
  const release = () => {
    if (!active) return COMPLETE;
    active = false;
    observedChildren = [];
    unproject(); options.codemode?.suspend();
    const cleanup = combineCleanup([clearDecorations(), restoreChatMethods()]);
    reportCleanup({ kind: "attachment" }, cleanup);
    return cleanup;
  };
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
      return bindTranscriptPresentation(root, next, cleanup.kind === "complete" ? { chat: container, bridges } : undefined);
    },
    setAppearance(next: TranscriptAppearance): void {
      const messagesChanged = next.preset !== appearance.preset;
      if (!active || !messagesChanged && next.toolRows.style === appearance.toolRows.style &&
        next.toolRows.failureEmphasis === appearance.toolRows.failureEmphasis) return;
      appearance = next;
      if (messagesChanged) {
        if (next.preset === "pi") {
          for (const child of messageLooks.keys()) reportCleanup({ kind: "attachment" }, releaseMessageAppearance(child));
        } else {
          for (const child of sourceChildren()) {
            if (messageLooks.has(child)) boltMessageRendering?.notify(child);
            else observeMessageAppearance(child);
          }
        }
      }
      options.requestRender();
    },
    targets: (): readonly DisclosureTarget[] => {
      const visible: DisclosureTarget[] = [];
      const groups = new Set<DisclosureTarget>();
      for (const child of sourceChildren()) {
        const target = isTool(child) ? decorations.get(child)?.target : undefined;
        if (!target) continue;
        const parent = target.parent;
        if (parent && !groups.has(parent)) { groups.add(parent); visible.push(parent); }
        if (!parent || parent.expanded) { visible.push(target); visible.push(...(isTool(child) ? scopes.get(child)?.targets() ?? [] : [])); }
      }
      return visible;
    },
  });
}
