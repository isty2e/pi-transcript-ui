import type { CallBatch } from "./observation.ts";
import { homedir } from "node:os";
import type { Component } from "@earendil-works/pi-tui";
import { normalizeIntent, type IntentPolicy } from "../intent.ts";
import { BlockBoundary } from "../block-boundary.ts";
import { headingContribution, type HeadingContribution } from "../group-summary.ts";
import type { GroupingKey } from "../grouping-policy.ts";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits, type LineParts } from "../display.ts";
import type { CompactShell } from "../command-preview.ts";
import { captionIndent, captionText, captionWidth, fitStyledCaption, paintCaption } from "../caption-text.ts";
import { styleLine, type RowTheme } from "../summary-style.ts";
import { callContract, callDeclaration, CallIngress, toolSummaryLine, type SummaryPathBase, type ToolSummary } from "../tool-summary.ts";
import { consumeMouse, orderedExpansion, MemberChoice, type ExpansionCommand, type DisclosureControls, type DisclosureTarget, type Labels, type LabelWindow } from "../navigation.ts";
import type { GroupRow, ItemToolkit, CodemodeProjection, PromotedToolRow, ScriptSection } from "../codemode/view.ts";
import { createCommandColorizer } from "../shell-colors.ts";
import { nativeResult } from "../codemode/summary.ts";
import type { CodemodeParent } from "../codemode/pi.ts";
import { captureResult, cardSource, type CallHistory, type CallObservation, type CallPass } from "./calls.ts";
import { progress, reportedEnding, type Reports } from "../tool-phase.ts";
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
}

function cardReports(tool: NativeToolComponent, reply: NativeToolComponent["result"], started: boolean | undefined): Reports {
  if (reply && !tool.isPartial) {
    if (reply.role !== "toolResult" && reply.isError !== false && !started &&
        reply.details === undefined && reply.structuredContent === undefined && reply.durationMs === undefined) return {};
    return {ending: reportedEnding(reply.isError) ?? "unknown"};
  }
  if (started || reply) return {activity: "running"};
  return tool.argsComplete ? {activity: "pending"} : {};
}

interface SummaryPlan {
  readonly operation: ToolSummary["operation"];
  readonly native: boolean;
  readonly parent: CodemodeParent | undefined;
  finish(): PreparedCall;
}

// Within one observation, cards for the same definition share its interpretation.
// Pi may mutate that very object between observations.
export class CallContracts {
  readonly summaries = new WeakMap<CallObservation, SummaryPlan>();
  private home: string | undefined;

  pathBase(cwd: string | undefined) {
    return livePathBase(cwd, this.home ??= homedir());
  }
  private readonly bySchema = new Map<unknown, {
    shared: ReturnType<typeof callDeclaration>;
    contracts: Map<string, ReturnType<typeof callContract>>;
  }>();

  read(name: string, schema: unknown, mounted: boolean) {
    let declaration = this.bySchema.get(schema);
    if (!declaration) {
      let parameters = schema;
      if (mounted) {
        try { parameters = structuredClone(schema); }
        catch { parameters = null; }
      }
      declaration = {shared: callDeclaration(parameters), contracts: new Map()};
      this.bySchema.set(schema, declaration);
    }
    const {shared, contracts} = declaration;
    let contract = contracts.get(name);
    if (!contract) {
      contract = callContract(name, shared);
      contracts.set(name, contract);
    }
    return {parameters: shared.schema.source, contract};
  }
}

export function livePathBase(cwd: string | undefined, home = homedir()): SummaryPathBase {
  return {cwd, home};
}

type SummaryLayout = Pick<RowOptions, "displayLimits" | "outputPad">;

class SummaryLines implements Component {
  private fitted: { width: number; text: readonly string[]; lines: string[] } | undefined;
  constructor(private readonly read: (width: number, plan?: LayoutPlan) => readonly string[], private readonly layout: SummaryLayout,
    protected readonly measuring?: () => boolean, private readonly discard?: () => void) {}
  private fit(width: number, plan?: LayoutPlan): string[] {
    if (!width) return [""];
    const text = this.read(width, plan);
    const cached = this.fitted;
    if (cached?.width === width && cached.text.length === text.length &&
        cached.text.every((line, i) => line === text[i])) return cached.lines;
    const lines = text.map(line => fitStyledCaption(line.replace(/[\r\n\t]/g, " "), width));
    if (!plan && !this.measuring?.()) this.fitted = {width, text, lines};
    return lines;
  }
  menuLabel(plan?: LayoutPlan): string { return this.fit(captionWidth(undefined, this.layout.displayLimits?.rowMaxWidth), plan)[0] ?? ""; }
  get text(): string { return this.menuLabel(); }
  render(width: number): string[] {
    return paintCaption(width, this.layout.outputPad?.(),
      columns => this.fit(captionWidth(columns, this.layout.displayLimits?.rowMaxWidth)));
  }
  invalidate(): void { this.fitted = undefined; this.discard?.(); }
}

export function createSummaryRow(read: Parameters<ItemToolkit["row"]>[0],
  options: SummaryLayout & Pick<RowOptions, "getTheme">, measuring: () => boolean): ReturnType<ItemToolkit["row"]> {
  let colorizer: ReturnType<typeof createCommandColorizer> | undefined;
  let active = true;
  const format = (parts: LineParts): string => {
    if (parts.accent?.kind === "failed-summary" || !parts.command) colorizer?.clear();
    return styleLine(options.getTheme(), parts, (command, text, theme) => {
      if (!active) return text;
      const colors = colorizer ??= createCommandColorizer();
      return colors.format(command, text, theme);
    });
  };
  const row = new SummaryLines((width, plan) => [active ? read(width, format, plan) : ""], options, measuring, () => colorizer?.clear());
  return Object.assign(row, { dispose() { active = false; row.invalidate(); } });
}

export class DisclosureGroup extends SummaryLines implements GroupRow {
  readonly kind = "group" as const;
  selectionKey = Symbol();
  revision = 0;
  childEpoch = 0;
  get label(): string { return this.text; }
  protected open = false;
  lastClose = 0;
  foldOrder = 0;
  constructor(read: (width: number, plan?: LayoutPlan) => readonly string[],
    protected readonly controls: DisclosureControls, layout: SummaryLayout,
    private readonly getParent?: () => DisclosureTarget, measuring?: () => boolean, discard?: () => void) {
    super(read, layout, measuring, discard);
    bindSurface(this, () => disclosure(this, this, controls, this.displayed));
  }
  displayed = false;
  override render(width: number) {
    if (!this.measuring?.()) this.displayed = this.expanded;
    return super.render(width);
  }
  get parent(): DisclosureTarget | undefined { return this.getParent?.(); }
  get expanded(): boolean { return this.open; }
  setExpanded(value: boolean): void {
    this.applyFold(value, this.controls.clock.issue().order);
  }
  reveal(order: number) {
    if (order > this.lastClose && order > this.foldOrder) this.applyFold(true, order);
  }
  private applyFold(value: boolean, order: number) {
    this.foldOrder = order;
    if (!value) this.lastClose = order;
    if (this.open !== value || !value) this.controls.onDisclosure();
    if (this.open !== value) this.revision++;
    this.initialize(value); this.controls.requestRender();
  }
  override invalidate(): void { super.invalidate(); this.revision++; }
  initialize(expanded: boolean, prior?: GroupRow): void {
    if (prior && prior !== this) {
      this.selectionKey = prior.selectionKey;
      this.childEpoch = prior.childEpoch;
      this.open = prior.expanded;
      this.lastClose = prior.lastClose;
      this.foldOrder = prior.foldOrder;
    }
    if (this.open && !expanded) this.childEpoch++;
    this.open = expanded;
  }
  handleMouse(event: Parameters<NonNullable<Component["handleMouse"]>>[0]) { return this.controls.disclose(event, this, this.displayed); }
}

export type GroupMember = ToolDecoration | PromotedToolRow;
export type SummaryView = "layout" | "current";
export function selectHeading(members: readonly GroupMember[], view: SummaryView | undefined, plan?: LayoutPlan) {
  if (!view) return;
  const facts: HeadingContribution[] = [];
  for (const member of members) {
    const summary = member.summaryFor(view, plan);
    if (!summary) return;
    facts.push(headingContribution(summary));
  }
  return facts;
}

export class ToolGroup extends DisclosureGroup {
  readonly members: GroupMember[] = [];
  private selection: readonly HeadingContribution[] | undefined;
  get header(): ToolGroup | undefined { return this.members.length > 1 ? this : undefined; }
  installMembers(members: readonly GroupMember[], mode: "append" | "replace"): void {
    if (mode === "replace") {
      if (this.members.length === members.length && members.every((member, i) => this.members[i] === member)) return;
      this.members.length = 0;
    }
    for (const member of members) this.members.push(member);
    this.invalidate();
  }
  constructor(readonly key: GroupingKey,
    read: (members: readonly HeadingContribution[], expanded: boolean, width: number) => readonly string[],
    controls: DisclosureControls, layout: SummaryLayout, measuring: () => boolean, discard: () => void,
    private readonly prepare: (group: ToolGroup) => SummaryView | undefined) {
    super((width, plan) => {
      const span = plan?.headers.get(this);
      const members = span ? span.prefix ? [...span.prefix, ...span.members] : span.members : this.members;
      const facts = plan ? selectHeading(members, "layout", plan) : this.select();
      return facts ? read(facts, span?.expanded ?? this.expanded, width) : ["Tool calls"];
    }, controls, layout, undefined, measuring, discard);
  }
  private select() {
    // Resolve before walking a held run: publication can change its members.
    const view = this.prepare(this);
    if (!view) return;
    const pinned = this.measuring?.();
    if (!pinned) {
      if (view === "layout" && this.selection) return this.selection;
      for (const member of this.members) {
        if ("target" in member ? member.group !== this : member.parent !== this) return;
      }
    }
    const facts = selectHeading(this.members, view);
    if (!facts) return;
    if (!pinned && view === "layout") this.selection = facts;
    return facts;
  }
  override invalidate() { this.selection = undefined; super.invalidate(); }
}

type Placement = Pick<ToolSummary, "operation" | "code">;
type PlannedCall = (Placement | PreparedCall) & {expanded: boolean};

// A menu may need a whole run for one heading, including members outside its window.
export class MenuLabels {
  targets: readonly DisclosureTarget[] | undefined;
  private readonly pending = new Map<DisclosureTarget, () => void>();
  readonly parents = new Map<DisclosureTarget, DisclosureTarget | undefined>();
  readonly nested = new Map<GroupRow, {members: readonly PromotedToolRow[]; expanded: boolean}>();
  readonly children = new Map<PromotedToolRow, import("../codemode/pi.ts").ChildPresentation>();
  readonly outputs = new Map<PromotedToolRow, {caption: string; preview: string}>();
  readonly scripts = new Map<DisclosureTarget, ScriptSection>();
  readonly code = new Map<CodemodeProjection, {count: number; formatted: boolean; failed: boolean; receipt: string | undefined}>();
  readonly parent = (target: DisclosureTarget) => this.parents.has(target) ? this.parents.get(target) : target.parent;

  constructor(private readonly choose: LabelWindow) {}

  defer(target: DisclosureTarget, read: () => void) { this.pending.set(target, read); }

  supply(targets: readonly DisclosureTarget[], batch: CallBatch, layout: LayoutPlan) {
    this.targets = targets;
    const finish = (target: DisclosureTarget) => {
      const read = this.pending.get(target);
      if (!read) return;
      this.pending.delete(target);
      read();
    };
    for (const target of this.choose(targets)) {
      if (!batch.current()) return;
      if (target instanceof ToolGroup) {
        const span = layout.headers.get(target);
        const contributing = span?.prefix ? [span.prefix, span.members] : [span?.members ?? target.members];
        for (const members of contributing) for (const member of members) {
          if (!batch.current()) return;
          if ("target" in member) finish(member.target);
        }
      } else finish(target);
    }
    if (this.choose.current) batch.require(this.choose.current);
    if (!batch.current()) return;
    try {
      this.choose.prepare?.(target => {
        if (!batch.current()) return "";
        if (!("menuLabel" in target) || typeof target.menuLabel !== "function") throw new Error("Missing menu formatter");
        return target.menuLabel(layout);
      }, this.parent);
    } catch { batch.require(() => false); }
  }
}

export interface PreparedCall {
  readonly occurrence: symbol | undefined;
  readonly summary: ToolSummary;
  readonly intent: string | undefined;
}

export interface LayoutPlan {
  menu?: MenuLabels;
  readonly calls: Map<ToolDecoration, PlannedCall>;
  readonly groups: Map<GroupMember, ToolGroup | null>;
  readonly headers: Map<ToolGroup, {members: readonly GroupMember[]; prefix: readonly GroupMember[] | undefined; expanded: boolean}>;
  readonly roles: Map<PromotedToolRow, import("../grouping-policy.ts").ToolGroupingRole>;
  readonly promoted: Map<Component, readonly PromotedToolRow[]>;
  readonly retained: Set<Component>;
  readonly details: Map<Component, readonly DisclosureTarget[]>;
  readonly sections: Map<PromotedToolRow, readonly DisclosureTarget[]>;
}

export function emptyLayoutPlan(): LayoutPlan {
  return {calls: new Map(), groups: new Map(), headers: new Map(), roles: new Map(), promoted: new Map(), retained: new Set(), details: new Map(), sections: new Map()};
}

export type ToolDecoration = {
  readonly choice: MemberChoice;
  readonly published: boolean;
  assign(value: boolean, command: ExpansionCommand): void;
  readonly installed: PreparedCall | undefined;
  readonly placement: Placement | undefined;
  readonly summaryPending: boolean;
  isActive(): boolean;
  observe(history: CallPass | undefined, contracts: CallContracts, batch: CallBatch,
    labels: Labels | MenuLabels): {parent: CodemodeParent; finish(): void} | undefined;
  readonly code: CodemodeParent | undefined;
  readonly expanded: boolean;
  readonly toolName: string;
  readonly target: DisclosureTarget & { menuLabel(plan: LayoutPlan): string; selectionKey: symbol; controlEpoch: number; childEpoch: number };
  readonly group: ToolGroup | null;
  setGroup(group: ToolGroup | null, published?: boolean): void;
  setCode(code: CodemodeParent): void;
  setProjection(projection: CodemodeProjection): void;
  readonly source: NativeToolComponent;
  summaryFor(view: SummaryView, plan?: LayoutPlan): PreparedCall | undefined;
  release(): CleanupOutcome;
};
export type ToolCopy = { readonly choice: MemberChoice; readonly published: boolean; readonly source: NativeToolComponent; readonly group: ToolGroup | null;
  readonly selectionKey: symbol; readonly controlEpoch: number; readonly childEpoch: number; readonly inherit?: (() => void) | undefined };
export type DecorationAttempt = {kind: "cancelled"} | { kind: "decorated"; binding: ToolDecoration } |
  { kind: "native"; error: unknown } | { kind: "cleanup-incomplete"; error: unknown; cleanup: CleanupIncomplete };

interface ToolRowContext {
  acquiring(): boolean;
  controls: DisclosureControls;
  options: RowOptions;
  appearance(): TranscriptAppearance;
  copied(copy: NativeToolComponent, prior: ToolCopy): void;
  plan(): LayoutPlan | undefined;
  measuring(): boolean;
  readSummary(source: NativeToolComponent): SummaryView | undefined;
  checkReceiver(source: NativeToolComponent): boolean;
  changing(): () => void;
  invalidated(): void;
  onUpdate(data: boolean): void;
  onCodeChange(): void;
  onFailure(error: unknown, cleanup: CleanupOutcome): void;
}

export function decorateTool(tool: NativeToolComponent, context: ToolRowContext): DecorationAttempt {
  const { controls, options, appearance, copied, onUpdate, onFailure } = context;
  const choice = new MemberChoice();
  let published = false;
  let group: ToolGroup | null = null;
  let binding: ToolDecoration | undefined;
  const toolName = tool.toolName;
  const { readOrder } = controls;
  const native = captureTool(tool);
  const { body, inlineBody } = native;
  let projection: CodemodeProjection | undefined;
  let codeParent: CodemodeParent | undefined;
  const ingress = new CallIngress();
  let installed: PreparedCall | undefined;
  let pendingPlacement: Placement | undefined;
  let observedExpansion = tool.expanded;
  if (!context.acquiring()) return {kind: "cancelled"};
  const planned = () => binding && context.plan()?.calls.get(binding);
  const expanded = () => planned()?.expanded ?? observedExpansion;
  function observeExpansion() {
    observedExpansion = tool.expanded;
    const entry = planned();
    if (entry) entry.expanded = observedExpansion;
  }
  function selected(view: SummaryView | undefined, candidate?: PlannedCall) {
    if (candidate) return "summary" in candidate ? candidate : undefined;
    if (!view) return;
    if (view === "current") return installed;
    const entry = planned();
    if (entry) return "summary" in entry ? entry : undefined;
    return pendingPlacement && native.isActive() ? undefined : installed;
  }
  const parent = () => binding && context.plan()?.groups.has(binding) ? context.plan()!.groups.get(binding)! : group;

  const updateRetention = () => native.preserve(() => Boolean(codeParent?.hasLiveEvidence || projection?.hasDetailState));

  function changesPlacement(before: Placement | undefined, next: Placement) {
    return !!before && (before.operation !== next.operation ||
      !codeParent && !!before.code?.calls?.total !== !!next.code?.calls?.total);
  }

  function install(next: Placement | PreparedCall, expansion: boolean, changed: boolean) {
    observedExpansion = expansion;
    if ("summary" in next) {
      pendingPlacement = undefined;
      if (installed?.summary === next.summary && installed.intent === next.intent && installed.occurrence === next.occurrence) return;
      installed = next;
    } else {
      pendingPlacement = next;
      if (!changed) return;
      ingress.discardSummary();
      installed = undefined;
    }
    discardLabel();
  }

  function observe(history: CallPass | undefined, contracts: CallContracts, batch: CallBatch,
    labels: Labels | MenuLabels) {
    const match = history?.match(tool);
    const independent = !match && !history?.hasClaimant(tool);
    if (!batch.current()) return;
    let schema = match ? match.parameters : null;
    if (independent) {
      try { schema = tool.toolDefinition?.parameters; }
      catch { schema = null; }
    }
    const submitted = match?.submitted;
    const source = independent ? cardSource(tool) : match?.record;
    const expansion = tool.expanded;
    const draft = batch.layout;
    let next: Placement | PreparedCall, changed: boolean;
    function supply(value: Placement | PreparedCall) {
      next = value;
      const before = pendingPlacement ?? installed?.summary;
      changed = changesPlacement(before, "summary" in value ? value.summary : value);
      if (changed) batch.regroup = true;
      // A verified copy can inherit membership before it has any placement.
      if (!before || changed || !binding!.published || observedExpansion !== expansion ||
          labels instanceof MenuLabels)
        draft?.calls.set(binding!, {...value, expanded: expansion});
    }
    const declaration = submitted ? undefined : contracts.read(toolName, schema, independent);
    const start = () => plan(match?.read(), independent, declaration, contracts, batch);
    ingress.bind(source, declaration?.contract, batch);
    batch.stage(() => install(next, tool.expanded, changed));
    if (codeParent) batch.after(updateRetention);
    if (!batch.current()) return;
    const demand = !codeParent && (match || independent) ? labels : "all";
    if (demand !== "all") {
      const fixed = submitted ? !submitted.facts.native && submitted.facts.operation : declaration?.contract.fixedOperation;
      if (fixed) return place(demand, fixed, start);
    }
    const ready = start();
    if (!batch.current()) return;
    if (demand !== "all" && !ready.native) return place(demand, ready.operation, () => ready);

    // Only the parents whose summaries depend on Code must wait for mount discovery.
    if (ready.parent) return {parent: ready.parent, finish: () => finish(ready)};
    finish(ready);

    function place(demand: "none" | MenuLabels, operation: ToolSummary["operation"], read: () => SummaryPlan): undefined {
      supply({operation, code: undefined});
      if (demand !== "none") demand.defer(target, () => finish(read()));
    }

    function finish(plan: SummaryPlan) {
      if (!batch.current()) return;
      supply(plan.finish());
    }
  }

  function plan(call: CallObservation | undefined, independent: boolean,
    declaration: ReturnType<CallContracts["read"]> | undefined, contracts: CallContracts, batch: CallBatch): SummaryPlan {
    const shared = call && !codeParent ? contracts.summaries.get(call) : undefined;
    if (shared) {
      batch.stage(() => ingress.release());
      return shared;
    }
    const source = independent ? tool.result : undefined;
    const reply = source && captureResult(source, "immediate");
    const started = independent && tool.executionStarted;
    const reports = call?.reports ?? (independent ? cardReports(tool, reply, started) : {});
    const state = progress(reports);
    const {phase} = state;
    const standalone = independent && Boolean(reports.activity || reports.ending);
    const request = call?.request ?? (standalone ? {args: tool.args, complete: true, source: "recorded" as const} : undefined);
    const result = call?.result ?? (independent && (reports.ending || reports.activity === "running") ? reply : undefined);
    const pending = ingress.prepare({toolName, request, provisional: call?.provisional, result,
      lifecycle: {kind: "native", ...state}, ...(declaration ?? {parameters: undefined}), missingShell: options.missingShell,
      pathBase: call?.pathBase ?? (started ? contracts.pathBase(tool.cwd) : undefined)}, batch);
    if (batch.current()) codeParent?.selectNative(pending.native, batch);
    const parent = !pending.file && (pending.native || !codeParent?.native) ? codeParent : undefined;
    let completed: PreparedCall | undefined;
    const summaryPlan = {operation: pending.operation, native: pending.native, parent, finish() {
      if (completed) return completed;
      const code = parent?.summary(phase, batch) ?? (!pending.file && pending.native
        ? nativeResult(result, phase, pending.resultError) : undefined);
      const summary = pending.finish(code);
      const policy = options.intentPolicy;
      const intent = policy?.enabled ? normalizeIntent(call?.purpose, policy.maxLength) : undefined;
      return completed = {occurrence: call?.occurrence, summary, intent};
    }};
    if (call && !codeParent) contracts.summaries.set(call, summaryPlan);
    return summaryPlan;
  }

  function discardLabel() {
    label = caption = undefined;
    lastLabel = "";
    dirtySummary();
  }
  const dirtySummary = () => {
    if (!native.isActive()) return;
    row.invalidate(); group?.invalidate();
  };
  const codeChanged = () => {
    dirtySummary();
    if (!native.isActive()) return;
    try { updateRetention(); context.onCodeChange(); }
    catch (error) { onFailure(error, release()); return; }
    if (!projection) reportSafely(controls.requestRender);
  };
  type Fit = {key: readonly unknown[]; parts: LineParts};
  let label: Fit | undefined, caption: Fit | undefined;
  let naming = false, lastLabel = "";
  const row = createSummaryRow((width, format, plan) => {
    const view = !plan && binding && native.isActive() ? context.readSummary(tool) : "layout";
    const candidate = plan && binding && plan.calls.get(binding);
    const call = selected(view, candidate);
    if (!call) return captionText(toolName).trim() || "Tool";
    const grouped = plan?.menu ? plan.menu.parent(target) : parent()?.header;
    const indent = " ".repeat(captionIndent(width, grouped ? 2 : 0));
    const limits = options.displayLimits ?? DEFAULT_DISPLAY_LIMITS;
    const {summary, intent} = call;
    const toolRow = {...appearance().toolRows, expanded: candidate?.expanded ?? expanded()};
    const layout = {limits, toolRow, width: width - indent.length};
    const key = [summary, intent, layout.width, limits.commandMaxWidth, limits.rowMaxWidth,
      limits.intentMaxWidth, limits.commandPreview, limits.toolDuration,
      toolRow.expanded, toolRow.style, toolRow.captionFormat, toolRow.failureEmphasis];
    const fitted = naming || plan ? label : caption;
    const parts = fitted?.key.every((value, i) => value === key[i]) ? fitted.parts : toolSummaryLine(summary, {intent, layout});
    if (!plan && !context.measuring() && !pendingPlacement && installed === call) {
      if (naming) label = {key, parts}; else caption = {key, parts};
    }
    const text = indent + format(parts);
    if (!plan && !context.measuring() && !pendingPlacement && installed === call) lastLabel = text;
    return text;
  }, options, context.measuring);

  const boundary = new BlockBoundary(() => appearance().layout.blockSpacing);
  const projectedChildren = (): Component[] => {
    const current = parent()?.header;
    const first = !current || current.members[0] === binding;
    const {layout} = appearance();
    const rows: Component[] = current && first ? [current] : [];
    if (!current || current.expanded) {
      rows.push(row);
      if (!projection?.items && expanded()) rows.push(layout.toolOutputSpacing === "inline" ? inlineBody : body);
    }
    return boundary.before(first ? "start" : "continuation", rows);
  };
  const target: ToolDecoration["target"] = {
    selectionKey: Symbol(), controlEpoch: 0, childEpoch: 0,
    kind: "item",
    menuLabel: plan => row.menuLabel(plan),
    get label() {
      if (!native.isActive()) return lastLabel;
      naming = true;
      try { return row.text; } finally { naming = false; }
    },
    get expanded() { return expanded(); },
    get parent() { return parent()?.header; },
    setExpanded: orderedExpansion(() => controls.clock, choice, () => context.checkReceiver(tool), (expanded, command) => {
      if (native.isActive() && !projection?.hasPromotedActivity) native.expand(expanded, command);
    }),
  };
  const displayedChildren = () => projection?.items ? projection.parentChildren(projectedChildren) : projectedChildren();

  let painted: {width: number; expanded: boolean; pad: number | undefined; spacing: string; rows: Component[]; heights: number[]} | undefined;
  const paint = (width: number, rows: Component[]) => {
    const pad = options.outputPad?.(), spacing = appearance().layout.blockSpacing;
    const expanded = target.expanded;
    const rendered = rows.length ? rows.map(child => child.render(width)) : undefined;
    if (!context.measuring()) painted = {width, expanded, pad, spacing, rows, heights: rendered?.map(lines => lines.length) ?? []};
    return rendered?.flat() ?? [];
  };
  const render: NativeToolComponent["render"] = function (width) {
    readOrder();
    return projection?.items ? projection.parentLines(width, () => paint(width, displayedChildren()))
      : paint(width, projectedChildren());
  };
  const mouse: NonNullable<Component["handleMouse"]> = (event) => {
    readOrder("none");
    const frame = painted;
    const children = projectedChildren();
    if (!native.isActive() || !frame || frame.width !== event.width || frame.pad !== options.outputPad?.() ||
        frame.spacing !== appearance().layout.blockSpacing || projection?.items && !projection.current(event.width)) {
      controls.requestRender();
      return consumeMouse(event);
    }
    let offset = 0;
    for (const [index, child] of frame.rows.entries()) {
      if (child !== children[index]) {
        controls.requestRender();
        return consumeMouse(event);
      }
      const height = frame.heights[index]!;
      if (event.y >= offset && event.y < offset + height) {
        if (child === body || child === inlineBody) return child.handleMouse?.({ ...event, y: event.y - offset, height });
        if (child === boundary) return undefined;
        return controls.disclose(event, child === group ? group : target, child === group ? group.displayed : frame.expanded);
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
    return guard(rows, native.isActive, true);
  });

  function detachCode(): void {
    if (codeParent?.onSummaryChange !== codeChanged) return;
    codeParent.onSummaryChange = () => {};
  }

  function release(): CleanupOutcome {
    unbind();
    detachCode();
    ingress.release();
    group?.invalidate();
    label = caption = undefined;
    return combineCleanup([native.release(), attemptCleanup("command colorizer", () => row.dispose())]);
  }

  try {
    native.install({
      children() { readOrder(); return displayedChildren(); }, render, handleMouse: mouse,
      dirty() {
        context.invalidated();
        dirtySummary();
      },
      copied: copy => copied(copy, {source: tool, group, choice, published, selectionKey: target.selectionKey,
        controlEpoch: target.controlEpoch, childEpoch: target.childEpoch, inherit: options.calls?.copyWitness(tool, copy)}),
      invalidated: () => projection?.changed(),
      displayChanged() {
        try { onUpdate(false); projection?.displayChanged(); }
        catch (error) { onFailure(error, release()); }
      },
      changing(input) {
        const observe = input !== "progress" && (codeParent?.input(input) ?? true);
        const finish = context.changing();
        return completed => {
          finish();
          if (!completed) return;
          dirtySummary();
          try {
            onUpdate(true);
            if (!observe) return;
            if (projection) projection.observe(input);
            else codeParent?.observe(input);
          }
          catch (error) { onFailure(error, release()); }
        };
      },
      expansion: () => controls.clock.issue(),
      accepts: command => choice.accepts(command),
      expanded(outermost, command) {
        const previous = observedExpansion;
        observeExpansion();
        if (!observedExpansion && choice.accepts(command)) choice.parentClose = command.order;
        choice.complete(command, observedExpansion);
        if (outermost || previous !== observedExpansion) controls.onDisclosure(outermost);
        try {
          // Pi can replace the Call component on expansion without changing the result.
          codeParent?.readCall();
          if (outermost) readOrder("none");
          if (!observedExpansion) target.childEpoch++;
          else if (!previous) projection?.parentOpened();
          projection?.changed();
          if (native.isActive() && published) choice.resolve(observedExpansion, group?.header);
        } catch (error) { onFailure(error, release()); }
      },
    });
  } catch (error) {
    const cleanup = release();
    return cleanup.kind === "complete" ? { kind: "native", error } : { kind: "cleanup-incomplete", error, cleanup };
  }
  let enclosure: ToolGroup | undefined;
  binding = { get expanded() { return expanded(); },
    choice, get published() { return published; },
    assign: native.expand,
    get placement() {
      const entry = planned();
      if (entry) return "summary" in entry ? entry.summary : entry;
      return pendingPlacement ?? installed?.summary;
    },
    isActive: native.isActive,
    get installed() { return installed; }, observe,
    get summaryPending() { return !!pendingPlacement && native.isActive(); },
    get code() { return codeParent; },
    source: tool,
    summaryFor(view, plan) {
      return selected(view, plan?.calls.get(this));
    },
    toolName, target, get group() { return parent(); },
    setGroup(next, visible = true) {
      const parent = next?.header;
      if (published === visible && group === next && enclosure === parent) return;
      published = visible;
      if (enclosure !== parent) target.controlEpoch++;
      enclosure = parent;
      if (group !== next) group?.invalidate();
      group = next;
      dirtySummary();
    },
    setCode(next) {
      if (codeParent === next) return;
      detachCode();
      codeParent = next;
      next.onSummaryChange = codeChanged;
      next.missingShell = options.missingShell;

      // In Original, Pi can copy the parent but not its live evidence or independent detail controls.
      updateRetention();
      dirtySummary();
    },
    setProjection(next) { projection = next; updateRetention(); dirtySummary(); },
    release };
  return { kind: "decorated", binding };
}
