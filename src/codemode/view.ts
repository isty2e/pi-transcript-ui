import { Container, Text, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { adjacentRuns, transferHeaders, GROUP_BARRIER } from "../adjacent-runs.ts";
import { BlockBoundary } from "../block-boundary.ts";
import { captionIndent, captionText } from "../caption-text.ts";
import { consumeMouse, type DisclosureControls, type DisclosureTarget } from "../navigation.ts";
import { bindSurface, detail, disclosure, guard, stack } from "../transcript/pointer/target.ts";
import type { GroupingKey, ToolGroupingRole } from "../grouping-policy.ts";
import type { GroupMemberSummary } from "../group-summary.ts";
import { failureEmphasisKey, type TranscriptAppearance } from "../transcript-appearance.ts";
import { toolSummaryLine, type ToolSummary } from "../tool-summary.ts";
import type { DisplayLimits, DisplayTarget, LineParts } from "../display.ts";
import { setNativeOutputPad, syncNativeAppearance, type NativeToolComponent } from "../transcript/native-tool.ts";
import type { RowTheme } from "../summary-style.ts";
import type { PatchRequest } from "../patch-request.ts";
import type { ActivityRecord, MatchedTerminal, SavedActivityPreview, ScriptOutput } from "./model.ts";
import { outputPartPreview, type OutputPart } from "./output.ts";
import type { CompletedBody } from "./activity-body.ts";
import type { ToolBodyControls } from "./native-body.ts";
import type { CodemodeParent, CodemodeRuntime, ActivitySummarySource } from "./pi.ts";
import type { CodeActivity, CodeActivityRow, CodeActivityScript } from "./activity.ts";

export interface ItemDescription {
  readonly groupingRole: ToolGroupingRole;
  readonly member: ToolSummary;
  readonly patchRequest: PatchRequest | undefined;
  readonly intent: string | undefined;
}
export interface GroupRow extends Component, DisclosureTarget {
  readonly kind: "group";
  readonly revision: number;
  initialize(expanded: boolean): void;
}
export interface PromotedToolRow extends Component, DisclosureTarget {
  readonly foldKey: symbol;
  readonly groupingRole: ToolGroupingRole;
  groupMember(): GroupMemberSummary;
  setGroup(group: GroupRow | undefined, first: boolean): void;
}
export interface ItemToolkit extends DisclosureControls {
  row(read: (width: number, format: (parts: LineParts) => string) => string): Component & { readonly text: string; dispose(): void };
  getTheme(): RowTheme;
  readonly appearance: TranscriptAppearance;
  readonly showScriptSections: boolean;
  readonly limits: Readonly<Partial<DisplayLimits>>;
  describe(record: ActivityRecord, source: ActivitySummarySource, parentFinal: boolean, activity?: CodeActivityRow,
    previousTarget?: DisplayTarget): ItemDescription;
  group(key: GroupingKey, members: () => readonly GroupMemberSummary[], parent: () => DisclosureTarget,
    indent: () => number): GroupRow;
  activityChanged(scope: CodemodeScope): void;
  placementFailed(): void;
}
export interface CodemodeProjection {
  readonly items: boolean;
  readonly hasPromotedActivity: boolean;
  readonly hasDetailState: boolean;
  parentLines(width: number, read: () => string[]): string[];
  parentChildren(read: () => Component[]): Component[];
  current(width: number): boolean;
  observe(): void;
  changed(): void;
}

function requestedPatchBody(request: PatchRequest, theme: RowTheme): Text {
  const lines = [theme.bold("Requested patch")];
  for (const target of request.targets) {
    const action = target.kind === "add" ? "Add" : target.kind === "delete" ? "Delete" : "Update";
    const destination = target.kind === "update" && target.moveTo !== undefined ? ` → ${target.moveTo}` : "";
    lines.push(theme.bold(action + " " + target.path + destination));
    if (target.kind === "delete") continue;
    for (const line of target.lines) {
      const plain = stripTerminalSequences(line).replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "");
      lines.push(plain.startsWith("+") ? theme.fg("toolDiffAdded", plain)
        : plain.startsWith("-") ? theme.fg("toolDiffRemoved", plain) : plain);
    }
  }
  return new Text(lines.join("\n"), 0, 0);
}

interface ScriptSection {
  readonly anchor: ItemRow;
  readonly publication: CodeActivity;
  readonly key: symbol;
  readonly script?: CodeActivityScript;
}

interface DetailFrame {
  expanded: boolean;
  width: number;
  children: Component[];
  heights: number[];
  lines: string[];
}

function bindDetail(row: DisclosureTarget & Component, scope: CodemodeScope,
  paint: () => DetailFrame | undefined, live: () => boolean) {
  bindSurface(row, (width, _height, capture) => {
    const frame = paint();
    if (!frame || frame.width !== width) return () => undefined;
    return guard(stack(frame.children, frame.heights, (child, i, height) =>
      i === 0 ? disclosure(child, row, scope.toolkit, frame.expanded) : detail(row, capture.component(child, width, height))),
    () => live() && scope.isAttached);
  });
}

class SectionRow implements Component, DisclosureTarget {
  readonly kind = "item" as const;
  expanded: boolean;
  private headerValue: ReturnType<ItemToolkit["row"]>;
  private live = true;
  private published: DetailFrame | undefined;
  private body: CompletedBody | undefined;

  constructor(private readonly scope: CodemodeScope, private role: "source" | "output" | ScriptSection, expanded: boolean) {
    this.expanded = expanded;
    this.headerValue = this.makeHeader();
    bindDetail(this, scope, () => this.published, () => this.live);
  }
  childEpoch = 0;
  get controlEpoch() { return this.flat?.anchor.controlEpoch ?? 0; }
  private unavailableScript = false;
  private get flat(): ScriptSection | undefined { return typeof this.role === "object" ? this.role : undefined; }
  private get failedScript(): boolean {
    const flat = this.flat;
    return flat !== undefined && (flat.script ? flat.script.failure !== undefined : flat.publication.outcome.isError);
  }
  get scriptKey(): symbol { return this.flat!.key; }
  rebindScript(section: ScriptSection): void {
    this.unavailableScript = false;
    this.role = section;
    this.body?.dispose(); this.body = undefined;
    this.published = undefined;
  }
  private makeHeader() {
    return this.scope.toolkit.row((width, format) => {
      const flat = this.flat, indent = captionIndent(width, flat ? flat.anchor.group ? 2 : 0 : this.scope.headingIndent);
      const failed = this.failedScript;
      const action = failed ? "Script failed" : flat && !flat.script && this.scope.binding.continuation
        ? this.scope.binding.receiptCaption : flat ? "Script details" : this.role === "source" ? "Call" : "Script output";
      const script = flat?.script;
      const rest = this.role === "output" ? ` (${this.scope.outputCount} ${this.scope.formattedOutput ? "sections" : "items"})`
        : script ? ` — ${captionText(script.name).trim()} (call ${script.callPath.join(".")})` : "";
      return " ".repeat(indent) + format({ marker: this.expanded ? "▾" : "▸", action, rest,
        ...(failed ? {accent: {kind: "failed-summary"}} : {}) });
    });
  }
  reconfigure(): void { this.headerValue.dispose(); this.headerValue = this.makeHeader(); this.body?.suspend(false); }
  get label(): string { return this.headerValue.text; }
  get parent(): DisclosureTarget | undefined { return this.flat ? this.flat.anchor.group : this.scope.parentTarget; }
  setExpanded(value: boolean): void {
    if (this.flat) this.scope.toolkit.readOrder();
    if (!this.live || !this.scope.isAttached) return;
    if (this.expanded && !value) this.childEpoch++;
    this.expanded = value; this.body?.setExpanded(value); this.scope.changed();
  }
  get children(): Component[] { return this.live ? this.published?.children ?? [this.headerValue] : []; }
  private scriptBody(flat: ScriptSection): Component[] {
    const {binding} = this.scope;
    if (!binding.ownsPublication(flat.publication)) return [];
    const controls = {setExpanded: (expanded: boolean) => this.setExpanded(expanded), invalidate: () => this.scope.changed()};
    const script = flat.script;
    this.body ??= script && (script.input || script.preview?.content.length)
      ? binding.createActivityBody(() => script, true, {...controls, showScriptSections: true,
        previewFailed: () => this.failedScript, inlineOutput: this.scope.inlineToolOutput, status: () => this.unavailable()})
      : binding.createActivityOutput(flat.publication, controls, script);
    this.body?.appearance(binding.runtime.appearance());
    if (script) return [this.body ?? this.unavailable()];
    return this.body ? [this.scope.sourceBody, this.body] : [this.scope.sourceBody];
  }
  private unavailable(): Text {
    return new Text(this.failedScript ? "Script failure details unavailable" : "Script details unavailable", 0, 0);
  }
  prepare(width: number, commit = true): string[] {
    const flat = this.flat, expanded = this.expanded;
    const children: Component[] = [this.headerValue];
    let rendered: (readonly string[])[];
    try {
      if (this.expanded) {
        if (flat) children.push(...(this.unavailableScript ? [this.unavailable()] : this.scriptBody(flat)));
        else if (this.role === "source") children.push(this.scope.sourceBody);
      }
      rendered = children.map(child => child.render(width));
    } catch (error) {
      if (!flat?.script) throw error;
      this.unavailableScript = true;
      this.body?.dispose();
      this.body = undefined;
      children.splice(1, children.length - 1, this.unavailable());
      rendered = children.map(child => child.render(width));
    }
    const lines = rendered.flat();
    if (commit) this.published = { expanded, width, children, heights: rendered.map(part => part.length), lines };
    return lines;
  }
  render(width: number): string[] {
    if (!this.live || !this.scope.isAttached) return [];
    if (this.published?.width === width && this.scope.current(width)) return this.published.lines;
    try { return this.prepare(width, false); }
    catch { this.scope.displayFailed(); return []; }
  }
  handleMouse(event: Parameters<NonNullable<Component["handleMouse"]>>[0]) {
    if (this.flat) this.scope.toolkit.readOrder();
    if (!this.live || !this.scope.isAttached) return consumeMouse(event);
    if (!this.scope.pointerCurrent(event.width) || !this.scope.children.includes(this)) {
      this.scope.toolkit.requestRender(); return consumeMouse(event);
    }
    if (event.y === 0) return this.scope.toolkit.disclose(event, this);
    let offset = 1;
    for (const [index, child] of (this.published?.children.slice(1) ?? []).entries()) {
      const height = this.published!.heights[index + 1]!;
      if (event.y < offset + height) return child.handleMouse?.({...event, y: event.y - offset, height});
      offset += height;
    }
    return undefined;
  }
  invalidate(): void {
    if (!this.live || !this.scope.isAttached) return;
    this.published = undefined;
    this.body?.invalidate();
    this.scope.changed();
  }
  suspend(): void { this.body?.suspend(true); this.published = undefined; }
  dispose(): void { this.live = false; this.headerValue.dispose(); this.body?.dispose(); this.body = undefined; this.published = undefined; }
}

class ItemRow implements PromotedToolRow {
  readonly kind = "item" as const;
  private headerValue: ReturnType<ItemToolkit["row"]>;
  group: GroupRow | undefined;
  firstInGroup = false;
  controlEpoch = 0;
  childEpoch = 0;
  section: SectionRow | undefined;
  expanded: boolean;
  description: ItemDescription | undefined;
  private body: CompletedBody | undefined;
  private matched: MatchedTerminal | undefined;
  private saved: SavedActivityPreview | undefined;
  private recordedPatchBody: Container | undefined;
  private metadata: Text | undefined;
  private output: ScriptOutput | OutputPart | undefined;
  private outputCaption = "Script output";
  private outputPreview = "";
  private live = true;
  private published: DetailFrame | undefined;

  constructor(readonly scope: CodemodeScope, readonly serial: number, expanded: boolean, public activity?: CodeActivityRow, readonly foldKey = Symbol()) {
    this.expanded = expanded;
    this.headerValue = this.makeHeader();
    bindDetail(this, scope, () => this.published, () => this.live);
  }
  private makeHeader(): ReturnType<ItemToolkit["row"]> {
    const scope = this.scope;
    return scope.toolkit.row((width, format) => {
      const indent = captionIndent(width, (this.activity ? 0 : scope.headingIndent) + (this.group || this.section ? 2 : 0));
      const parts: LineParts = this.description ? toolSummaryLine(this.description.member, {
        intent: this.description.intent,
        layout: {limits: scope.toolkit.limits, toolRow: {...scope.toolkit.appearance.toolRows, expanded: this.expanded}, width: width - indent},
      }) : { marker: this.expanded ? "▾" : "▸", action: this.outputCaption, rest: this.outputPreview ? ` — ${this.outputPreview}` : "",
          ...(scope.binding.facts.outcome?.isError === true ? {accent: {kind: "failed-summary"}} : {}) };
      return `${" ".repeat(indent)}${format(parts)}`;
    });
  }
  get header(): Component & { readonly text: string } { return this.headerValue; }
  reconfigure(sectionVisibilityChanged = false): void {
    this.headerValue.dispose(); this.headerValue = this.makeHeader();
    this.published = undefined;
    // A flat row can outlive the profile that supplied its summary.
    if (this.activity && this.scope.binding.runtime.requested() === "flat") this.describe(this.activity.record, true);
    if (sectionVisibilityChanged && this.saved?.withEmittedImages) {
      this.body?.dispose(); this.body = undefined;
    }
  }
  get label(): string { return this.header.text; }
  get parent(): DisclosureTarget | undefined { return this.group ?? (this.activity ? undefined : this.section ?? this.scope.parentTarget); }
  get groupingRole(): ToolGroupingRole { return this.activity?.groupingBoundary ? GROUP_BARRIER : this.description!.groupingRole; }
  get summary(): GroupMemberSummary { return this.description!.member; }
  groupMember(): GroupMemberSummary { return this.summary; }
  setGroup(group: GroupRow | undefined, first: boolean): void {
    if (this.group === group && this.firstInGroup === first) return;
    if (this.group !== group) this.controlEpoch++;
    this.group = group; this.firstInGroup = first; this.published = undefined;
    this.scope.unpaint();
  }

  updateActivity(activity: CodeActivityRow): void {
    if (this.activity !== activity && !activity.input?.matched) { this.body?.dispose(); this.body = undefined; }
    this.activity = activity;
    this.update(activity.record, activity.input?.matched);
  }

  update(record: ActivityRecord, matched: MatchedTerminal | undefined): void {
    this.published = undefined;
    this.recordedPatchBody = undefined;
    const binding = this.scope.binding;
    const saved = this.activity ? this.activity.preview : binding.facts.savedPreview(record);
    const changedInput = this.matched?.terminal !== matched?.terminal || this.matched?.request !== matched?.request;
    const refreshFallback = this.saved !== saved && (!matched || this.body?.degraded);
    if (changedInput || refreshFallback) {
      this.body?.dispose(); this.body = undefined;
    } else if (this.scope.binding.facts.final) this.body?.invalidate();
    this.matched = matched;
    this.saved = saved;
    const final = this.activity !== undefined || binding.facts.final;
    this.describe(record, final);
  }

  private describe(record: ActivityRecord, final: boolean): void {
    const {binding, toolkit} = this.scope;
    const source = this.activity ? binding.activitySummarySource(this.activity) : binding.summarySource(record);
    const wasFailed = this.previewFailed;
    this.description = toolkit.describe(record, source, final, this.activity, this.description?.member.display?.target);
    if (this.saved && wasFailed !== this.previewFailed && (this.body?.degraded || !(this.matched || this.activity?.input))) {
      this.body?.dispose(); this.body = undefined;
    }

    const unknown = record.status === "running" && final && !this.matched;
    const cell = this.activity?.code?.outcome?.cell;
    const recorded = this.previewFailed ? "error" : unknown && this.activity ? "unknown" : record.status;
    const status = cell === "continuing" ? "yielded" : cell ?? recorded;
    this.metadata = new Text([
      this.description.member.preview === undefined ? undefined : `Arguments preview: ${this.description.member.preview}`,
      `Status: ${status}`, record.error,
      unknown && !this.activity ? "Completion: unknown (parent finished without a terminal child observation)." : undefined,
      record.durationMs === undefined ? undefined : `Recorded duration: ${record.durationMs} ms`,
      record.cost === undefined ? undefined : `Cost: $${record.cost}`,
      "Detailed result unavailable for this recorded activity.",
    ].filter(value => value !== undefined).map(value => stripTerminalSequences(value!)).join("\n"), 0, 0);
  }

  updateOutput(output: ScriptOutput | OutputPart, caption = "Script output", preview = ""): void {
    this.published = undefined;
    if (this.output !== output) { this.body?.dispose(); this.body = undefined; }
    const plain = stripTerminalSequences(preview).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
    this.output = output; this.outputCaption = caption; this.outputPreview = visibleWidth(plain) > 0 ? plain : "";
  }
  setExpanded(value: boolean): void {
    if (this.activity) this.scope.toolkit.readOrder();
    if (!this.live || !this.scope.isAttached) return;
    if (this.expanded && !value) this.childEpoch++;
    this.expanded = value; this.body?.setExpanded(value);
    if (value && this.group && !this.group.expanded) this.group.setExpanded(true);
    if (value && this.section && !this.section.expanded) this.section.setExpanded(true);
    this.scope.changed();
  }
  private content(): Component | undefined {
    if (!this.expanded) return undefined;
    const evidence = this.matched ?? this.saved ?? this.output;
    const detail = this.activity ? this.ensureActivityBody() ?? this.metadata : evidence ? this.ensureBody(evidence) : this.metadata;
    this.body?.appearance(this.scope.binding.runtime.appearance());
    if (this.matched || this.saved || this.activity?.input || this.activity?.preview || !this.description?.patchRequest) return detail;
    if (!this.recordedPatchBody) {
      this.recordedPatchBody = new Container();
      const request = this.savedRequestFallback();
      if (request) this.recordedPatchBody.addChild(request);
      if (detail) this.recordedPatchBody.addChild(detail);
    }
    return this.recordedPatchBody;
  }
  private readonly savedRequestFallback = () => {
    const patch = this.description?.patchRequest;
    return patch && requestedPatchBody(patch, this.scope.toolkit.getTheme());
  };
  private get previewFailed(): boolean { return this.description?.member.status === "error"; }
  private bodyControls(): ToolBodyControls {
    return {
      showScriptSections: this.scope.toolkit.showScriptSections,
      setExpanded: value => this.setExpanded(value), invalidate: () => this.scope.changed(),
      inlineOutput: this.scope.inlineToolOutput, status: () => this.metadata,
      previewFailed: () => this.previewFailed, savedRequestFallback: this.savedRequestFallback,
    };
  }
  private ensureBody(evidence: MatchedTerminal | SavedActivityPreview | ScriptOutput | OutputPart): CompletedBody {
    return this.body ??= this.scope.binding.createBody(evidence, this.expanded, this.bodyControls());
  }
  private ensureActivityBody(): CompletedBody | undefined {
    const activity = this.activity;
    if (!activity?.input && !activity?.preview) return undefined;
    return this.body ??= this.scope.binding.createActivityBody(() => this.activity, this.expanded, this.bodyControls());
  }
  get children(): Component[] {
    return !this.live ? [] : this.published?.children ?? [this.header];
  }
  prepare(width: number, commit = true): string[] {
    if (!this.live) return [];
    const content = this.content();
    const children = [this.header, ...(content ? [content] : [])], expanded = this.expanded;
    const rendered = children.map(child => child.render(width));
    const lines = rendered.flat();
    if (commit) this.published = {expanded, width, children, heights: rendered.map(part => part.length), lines};
    return lines;
  }
  render(width: number): string[] {
    if (!this.live || !this.scope.isAttached) return [];
    return this.published?.width === width && this.scope.current(width) ? this.published.lines : this.prepare(width, false);
  }
  handleMouse(event: Parameters<NonNullable<Component["handleMouse"]>>[0]) {
    if (this.activity) this.scope.toolkit.readOrder();
    if (!this.live || !this.scope.isAttached) return consumeMouse(event);
    if (!this.scope.pointerCurrent(event.width) || !this.scope.children.includes(this)) {
      this.scope.toolkit.requestRender(); return consumeMouse(event);
    }
    if (event.y === 0) return this.scope.toolkit.disclose(event, this);
    return this.published?.children[1]?.handleMouse?.({ ...event, y: event.y - 1, height: Math.max(0, event.height - 1) });
  }
  invalidate(): void {
    if (!this.live || !this.scope.isAttached) return;
    this.published = undefined;
    this.recordedPatchBody = undefined;
    this.body?.invalidate(); this.scope.changed();
  }
  setOutputPad(value: number): void {
    if (this.body && this.scope.binding.runtime.mode()) this.body.appearance({ ...this.scope.binding.runtime.appearance(), outputPad: value });
  }
  suspend(value: boolean): void { this.body?.suspend(value); }
  dispose(): void {
    this.live = false; this.headerValue.dispose(); this.body?.dispose();
    this.body = undefined; this.metadata = undefined; this.published = undefined;
    this.group = undefined;
    this.recordedPatchBody = undefined;
    this.matched = undefined; this.saved = undefined;
    this.output = undefined; this.description = undefined;
  }
}

interface Frame { width: number; revision: number; state: string; geometry: string; children: Component[]; lines: string[]; heights: number[] }

export class CodemodeScope implements Component, CodemodeProjection {
  private revision = 0;
  private frame: Frame | undefined;
  private parentFrame: { width: number; lines: string[] } | undefined;
  private parentNodes: Component[] | undefined;
  private sourceRow: SectionRow | undefined;
  private hiddenSource: boolean | undefined;
  private hiddenOutput: {key: symbol; header: boolean | undefined; parts: boolean[]} | undefined;
  private sourceSlot: Component | undefined;
  private sourceBodyLines: { width: number; lines: readonly string[] } | undefined;
  private rows = new Map<symbol, ItemRow>();
  private promoted: ItemRow[] = [];
  private scriptSections = new Map<ItemRow, SectionRow[]>();
  private activitySource: CodeActivity | undefined;
  private hiddenFolds: Map<symbol, boolean> | undefined;
  private readonly scriptFolds = new WeakMap<symbol, boolean>();
  private readonly activityBoundary = new BlockBoundary(() => this.toolkit.appearance.layout.blockSpacing);
  private rowSerial = 0;
  private outputKey: symbol | undefined;
  private outputSection: SectionRow | undefined;
  private outputRows: ItemRow[] = [];
  private ordered: ItemRow[] = [];
  private groups = new Map<GroupRow, GroupingKey>();
  private readonly groupMembers = new Map<GroupRow, readonly ItemRow[]>();
  private fault = false;
  private admitted = false;
  private attached = true;
  private model;
  private dataRevision = -1;
  readonly sourceBody: Component & { readonly children: Component[] };

  constructor(readonly binding: CodemodeParent, public parentTarget: DisclosureTarget, public toolkit: ItemToolkit,
    private parentVisible: () => boolean) {
    this.model = binding.facts;
    binding.onChange = (initialExpansion) => {
      this.frame = undefined; this.parentFrame = undefined; this.parentNodes = undefined;
      this.sourceBodyLines = undefined; this.sourceSlot = undefined; this.dataRevision = -1;
      if (this.model !== binding.facts) {
        this.releaseRows();
        this.fault = false;
        this.model = binding.facts;
        this.admitted = false;
      }
      if (binding.facts.faulted) this.releaseRows();
      else if (this.items) {
        try { this.sync(initialExpansion); }
        catch { this.fault = true; this.releaseRows(); }
      }
      this.toolkit.activityChanged(this);
      this.changed();
    };
    binding.onSettled = () => this.toolkit.activityChanged(this);
    const scope = this;
    this.sourceBody = {
      get children() { const source = scope.sourceSlot ?? binding.source(); return source ? [source] : []; },
      render: width => {
        this.sourceSlot = binding.source(true);
        if (!this.sourceSlot) throw new Error("Codemode source unavailable");
        if (this.sourceBodyLines?.width !== width) this.sourceBodyLines = { width, lines: this.sourceSlot.render(width) };
        return this.sourceBodyLines.lines;
      },
      invalidate: () => this.changed(),
      handleMouse: event => this.current(event.width)
        ? this.sourceSlot?.handleMouse?.(event) : (this.toolkit.requestRender(), consumeMouse(event)),
    };
    bindSurface(this.sourceBody, (width, height, capture) => {
      const source = this.sourceSlot;
      if (!source) return () => undefined;
      return guard(capture.component(source, width, height), () => this.attached && this.sourceSlot === source);
    });
    bindSurface(this, (width, height, capture) => {
      const frame = this.frame;
      if (!frame || frame.width !== width) return capture.component(this.original, width, height);
      const rows = stack(frame.children, frame.heights, (child, _index, h) => capture.component(child, width, h));
      return guard(rows, () => this.attached && !this.fault);
    });
  }
  get original(): NativeToolComponent { return this.binding.parent; }
  get hasPromotedActivity(): boolean { return this.activitySource !== undefined; }
  get hasDetailState(): boolean {
    return !!this.activitySource || !!this.hiddenFolds || this.rows.size > 0 || !!this.sourceRow || this.outputRows.length > 0 ||
      this.hiddenSource !== undefined || !!this.hiddenOutput;
  }
  get hasNestedToolActivity(): boolean { return this.binding.facts.hasChildToolActivity && this.items; }
  get isAttached(): boolean { return this.attached; }
  get headingIndent(): number { return this.parentTarget.parent ? 4 : 2; }
  get outputCount(): number { return this.binding.facts.output?.parts?.length ?? 0; }
  get formattedOutput(): boolean { return this.binding.facts.output?.partition === "formatted"; }
  readonly inlineToolOutput = () => this.toolkit.appearance.layout.toolOutputSpacing === "inline";

  private layoutState(geometryOnly = false): string {
    let appearance = "unavailable";
    if (this.attached) try {
      const value = this.binding.runtime.appearance();
      appearance = `${value.showImages}:${value.imageWidthCells}:${value.outputPad}`;
    } catch { /* A missing host resolves to original rendering. */ }
    const { preset, toolRows, layout } = this.toolkit.appearance;
    const style = `${preset}:${toolRows.style}:${toolRows.captionFormat}:${failureEmphasisKey(toolRows.failureEmphasis)}:${layout.blockSpacing}:${layout.toolOutputSpacing}`;
    if (this.activitySource) return `activity:${appearance}:${style}:${
      this.promoted.map(row => row.group ? `${geometryOnly ? "" : row.group.revision}:${row.group.expanded}` : "-").join(",")}`;
    return `${this.binding.runtime.requested()}:${this.headingIndent}:${this.parentVisible()}:${this.parentTarget.expanded}:${this.sourceRow?.expanded}:${this.outputSection?.expanded}:${appearance}:${style}:${[...this.groups.keys()].map(group => group.expanded).join(",")}`;
  }
  get items(): boolean {
    if (this.binding.runtime.requested() === "native") return false;
    if (!this.attached || this.fault || this.binding.historyUnavailable) return false;
    let supported = false;
    try { supported = this.binding.supported(); } catch { /* Refuse only this parent. */ }
    if (this.binding.facts.faulted || (this.admitted && !supported)) {
      this.fault = true; this.releaseRows(); this.frame = undefined; return false;
    }
    const available = this.binding.facts.available && supported;
    this.admitted ||= available;
    return available && (this.toolkit.showScriptSections || this.binding.facts.hasChildToolActivity || this.binding.continuation);
  }
  reattach(target: DisclosureTarget, toolkit: ItemToolkit, visible: () => boolean): void {
    const sectionVisibilityChanged = this.toolkit.showScriptSections !== toolkit.showScriptSections;
    this.parentTarget = target; this.toolkit = toolkit; this.parentVisible = visible; this.attached = true;
    for (const row of this.rows.values()) { row.suspend(false); row.reconfigure(sectionVisibilityChanged); }
    for (const row of this.promoted) { row.suspend(false); row.reconfigure(sectionVisibilityChanged); }
    if (this.activitySource && sectionVisibilityChanged && this.binding.runtime.requested() === "flat")
      this.addScriptSections(this.activitySource);
    for (const sections of this.scriptSections.values()) for (const section of sections) section.reconfigure();
    for (const row of this.outputRows) { row.suspend(false); row.reconfigure(); }
    this.outputSection?.reconfigure();
    this.sourceRow?.reconfigure();
    this.groups.clear(); this.dataRevision = -1; this.changed();
  }
  changed(): void { this.revision++; if (this.attached) this.toolkit.requestRender(); }
  unpaint(): void { this.revision++; }
  observe(): void { try { this.binding.observe(); } catch { this.fault = true; this.releaseRows(); this.changed(); } }
  parentLines(width: number, read: () => string[]): string[] {
    if (this.parentFrame?.width !== width) this.parentFrame = { width, lines: read() };
    return this.parentFrame.lines;
  }
  parentChildren(read: () => Component[]): Component[] { return this.parentNodes ??= read(); }
  current(width: number): boolean { return this.frame?.width === width && this.frame.revision === this.revision && this.frame.state === this.layoutState(); }
  pointerCurrent(width: number): boolean {
    if (!this.activitySource) return this.current(width);
    const frame = this.frame;
    if (!frame || frame.width !== width || frame.revision !== this.revision || frame.geometry !== this.layoutState(true)) return false;
    const visible = this.promotedChildren();
    return frame.children.length === visible.length && frame.children.every((child, index) => child === visible[index]);
  }

  publishActivity(admitted: boolean): readonly PromotedToolRow[] | undefined {
    let activity: CodeActivity | undefined;
    if (admitted && this.attached && !this.fault) {
      try { activity = this.binding.activityPublication(); }
      catch { /* An unrecognized receipt retains the existing card. */ }
    }

    const folds = this.hiddenFolds;
    if (activity || !this.binding.tracksActivity) this.hiddenFolds = undefined;
    if (activity !== this.activitySource) {
      const prior = this.promoted, keys = this.activitySource?.disclosures;
      const reusable = new Map<symbol, ItemRow>();
      if (keys) for (const row of prior) reusable.set(keys.key(row.activity!.record.id), row);
      if (!activity && keys && this.binding.tracksActivity) {
        this.hiddenFolds = new Map();
        for (const [key, row] of reusable) this.hiddenFolds.set(key, row.expanded);
      }

      this.promoted = [];
      this.activitySource = activity;
      if (activity) try {
        for (const fact of activity.rows) {
          const key = activity.disclosures.key(fact.record.id);
          const row = reusable.get(key) ?? new ItemRow(this, this.rowSerial++, folds?.get(key) ?? this.binding.runtime.initiallyExpanded(), fact, key);
          this.promoted.push(row);
          row.updateActivity(fact);
        }
      } catch { this.releasePromoted(); }
      const survivors = new Set(this.promoted);
      for (const row of prior) if (!survivors.has(row)) row.dispose();
      if (this.activitySource) this.addScriptSections(this.activitySource);
      else this.releaseScriptSections();
      this.unpaint();
    }
    return this.activitySource ? this.promoted : undefined;
  }

  private releasePromoted(): void {
    this.releaseScriptSections();
    for (const row of this.promoted) row.dispose();
    this.promoted = [];
    this.activitySource = undefined;
  }

  private addScriptSections(publication: CodeActivity): void {
    if (!this.toolkit.showScriptSections) {
      this.releaseScriptSections();
      return;
    }

    const reusable = new Map<symbol, SectionRow>();
    for (const sections of this.scriptSections.values()) for (const section of sections) reusable.set(section.scriptKey, section);
    this.scriptSections.clear();

    const anchors = new Map(this.promoted.map(row => [row.activity!.record.id, row]));
    const append = (anchor: ItemRow, script?: CodeActivityScript) => {
      const key = script ? publication.disclosures.key(script.id) : publication.disclosures.root;
      const source = {anchor, publication, key, ...(script ? {script} : {})};
      const previous = reusable.get(key);
      if (previous) { previous.rebindScript(source); reusable.delete(key); }
      const section = previous ?? new SectionRow(this, source, this.scriptFolds.get(key) ?? this.binding.runtime.initiallyExpanded());
      const existing = this.scriptSections.get(anchor);
      if (existing) existing.push(section);
      else this.scriptSections.set(anchor, [section]);
    };
    for (const script of publication.scripts) {
      const anchor = anchors.get(script.after);
      if (anchor) append(anchor, script);
    }
    const last = this.promoted.at(-1);
    if (last && (!this.binding.continuation || this.binding.hasNewOutput)) append(last);
    for (const section of reusable.values()) section.dispose();
  }

  private releaseScriptSections(): void {
    // Only the choice follows a surviving disclosure. Hidden controls and bodies are retired.
    for (const sections of this.scriptSections.values()) for (const section of sections) {
      this.scriptFolds.set(section.scriptKey, section.expanded);
      section.dispose();
    }
    this.scriptSections.clear();
  }

  private promotedChildren(): Component[] {
    return this.promoted.flatMap<Component>(row => {
      const scripts = this.scriptSections.get(row) ?? [];
      const content = [row, ...scripts];
      if (!row.group) return this.activityBoundary.before("start", content);
      const heading: Component[] = row.firstInGroup ? [row.group] : [];
      return this.activityBoundary.before(row.firstInGroup ? "start" : "continuation",
        [...heading, ...(row.group.expanded ? content : [])]);
    });
  }

  private detailChildren(): (ItemRow | SectionRow | GroupRow)[] {
    if (!this.parentVisible() || !this.parentTarget.expanded) return [];
    const children: (ItemRow | SectionRow | GroupRow)[] = this.sourceRow ? [this.sourceRow] : [];
    const seen = new Set<GroupRow>();
    for (const row of this.ordered) {
      if (row.group && !seen.has(row.group)) { children.push(row.group); seen.add(row.group); }
      if (!row.group || row.group.expanded) children.push(row);
    }
    if (this.outputSection) children.push(this.outputSection);
    if (!this.outputSection || this.outputSection.expanded) children.push(...this.outputRows);
    return children;
  }

  private sync(initialExpansion = this.binding.runtime.initiallyExpanded()): void {
    const facts = this.binding.facts;
    if (this.toolkit.showScriptSections) {
      this.sourceRow ??= new SectionRow(this, "source", this.hiddenSource ?? initialExpansion);
      this.hiddenSource = undefined;
    } else if (this.sourceRow) {
      this.hiddenSource = this.sourceRow.expanded;
      this.sourceRow.dispose();
      this.sourceRow = undefined;
    }
    if (this.dataRevision === facts.revision) return;
    this.dataRevision = facts.revision;
    const priorRows = new Set(this.ordered);
    const prior = this.rows, next = facts.final ? new Map<symbol, ItemRow>() : new Map(prior);
    this.ordered = (facts.records ?? []).map(record => {
      const key = facts.slotKey(record);
      const row = prior.get(key) ?? new ItemRow(this, this.rowSerial++, initialExpansion);
      next.set(key, row);
      row.update(record, facts.matched(record));
      return row;
    });
    if (facts.final) {
      for (const [key, row] of prior) if (!next.has(key)) row.dispose();
    }
    this.rows = next;

    const previous = new Map<ItemRow, GroupRow | null>();
    for (const row of this.ordered) {
      if (priorRows.has(row)) previous.set(row, row.group ?? null);
      row.group = undefined;
    }
    const runs = [...adjacentRuns(this.ordered, row => row.description!.groupingRole)].filter(run => run.members.length > 1);
    const choices = transferHeaders(runs, previous);
    const groups = new Map<GroupRow, GroupingKey>();
    this.groupMembers.clear();
    for (const [index, {key, members}] of runs.entries()) {
      const {expanded, predecessor} = choices[index]!;
      const group: GroupRow = predecessor && this.groups.get(predecessor) === key ? predecessor :
        this.toolkit.group(key, () => (this.groupMembers.get(group) ?? []).map(row => row.summary),
          () => this.parentTarget, () => this.headingIndent);
      group.initialize(expanded);
      groups.set(group, key);
      this.groupMembers.set(group, members);
      for (const row of members) row.group = group;
    }
    for (const [row, old] of previous) if (old !== (row.group ?? null)) row.controlEpoch++;
    this.groups = groups;
    this.syncOutput(initialExpansion);
  }

  private syncOutput(initialExpansion: boolean): void {
    const {facts, continuation} = this.binding;
    const output = this.toolkit.showScriptSections || (continuation &&
      (!facts.hasChildToolActivity || this.binding.stopRequested || facts.outcome?.isError || facts.outcome?.cell === "terminated"))
      ? facts.output : undefined;
    if (this.hiddenOutput?.key !== facts.output?.disclosureKey) this.hiddenOutput = undefined;
    if (this.outputKey !== output?.disclosureKey) {
      if (this.outputKey && this.outputKey === facts.output?.disclosureKey) {
        this.hiddenOutput = {key: this.outputKey, header: this.outputSection?.expanded, parts: this.outputRows.map(row => row.expanded)};
      }
      this.outputSection?.dispose(); this.outputSection = undefined;
      for (const row of this.outputRows) row.dispose();
      this.outputRows = [];
      this.outputKey = output?.disclosureKey;
    }

    if (!output) return;
    const folds = this.hiddenOutput;
    this.hiddenOutput = undefined;
    const rowAt = (ordinal: number) => this.outputRows[ordinal] ??=
      new ItemRow(this, this.rowSerial++, folds?.parts[ordinal] ?? initialExpansion);
    if (!output.parts || output.parts.length <= 1) {
      rowAt(0).updateOutput(output.parts?.[0] ?? output);
      return;
    }

    this.outputSection ??= new SectionRow(this, "output", folds?.header ?? initialExpansion);
    let texts = 0, images = 0;
    for (const part of output.parts) {
      const row = rowAt(part.ordinal);
      if (part.kind === "text") texts++;
      if (part.kind === "image") images++;
      const captions = { text: `Text ${texts}`, return: "Return value", console: "Console output",
        image: `Image ${images}`, additional: "Additional output" };
      row.section = this.outputSection;
      const caption = part.kind === "formatted" ? `Output ${part.printedIndex}/${part.printedTotal}` : captions[part.kind];
      row.updateOutput(part, caption, outputPartPreview(output, part));
    }
  }

  displayFailed() {
    if (!this.attached || this.fault) return;
    this.fault = true;
    this.frame = undefined;
    this.releaseRows();
    this.toolkit.placementFailed();
    this.changed();
  }
  prepare(width: number): boolean {
    try {
      if (this.fault) return false;
      if (this.activitySource) {
        if (!this.current(width)) {
          this.sourceBodyLines = undefined; this.sourceSlot = undefined;
          this.paint(width, this.promotedChildren());
        }
        return true;
      }
      if (!this.items) return false;
      if (this.current(width)) return true;
      this.sync();
      this.binding.runtime.admit(this.binding.facts);
      syncNativeAppearance(this.original, this.binding.runtime.appearance());
      this.parentFrame = undefined; this.parentNodes = undefined; this.sourceBodyLines = undefined; this.sourceSlot = undefined;
      this.paint(width, [this.original, ...this.detailChildren()]);
      if (!this.items) { this.frame = undefined; return false; }
      return true;
    } catch {
      this.displayFailed();
      return false;
    }
  }
  private paint(width: number, children: Component[]): void {
    // A deferred host update can invalidate the frame. Resolve it before sampling the revision.
    if (this.original.argsPending && children.some(child => child instanceof SectionRow && child.expanded))
      this.binding.source(true);
    const revision = this.revision, state = this.layoutState(), geometry = this.activitySource ? this.layoutState(true) : state;
    const rendered = children.map(child => child instanceof ItemRow || child instanceof SectionRow ? child.prepare(width) : child.render(width));
    this.frame = { width, revision, state, geometry, children, lines: rendered.flat(), heights: rendered.map(lines => lines.length) };
  }
  get children(): Component[] { return this.frame?.children ?? [this.original]; }
  render(width: number): readonly string[] {
    if (!this.attached) return [];
    this.toolkit.readOrder();
    if (!this.current(width) && !this.prepare(width)) return this.original.render(width);
    return this.frame?.lines ?? this.original.render(width);
  }
  targets(): readonly DisclosureTarget[] {
    if (this.activitySource) return this.promotedChildren().flatMap<DisclosureTarget>(child =>
      child === this.activityBoundary ? [] : [child as DisclosureTarget & Component]);
    if (!this.items) return [];
    try { this.sync(); return this.detailChildren(); }
    catch { this.fault = true; this.releaseRows(); return []; }
  }
  setExpanded(value: boolean): void {
    if (!this.attached) return;
    this.original.setExpanded(value);
    if (this.activitySource) {
      for (const row of this.promoted) row.setExpanded(value);
      for (const sections of this.scriptSections.values()) for (const section of sections) section.setExpanded(value);
    } else if (this.items) {
      this.sync();
      this.sourceRow?.setExpanded(value);
      for (const row of this.ordered) row.setExpanded(value);
      this.outputSection?.setExpanded(value);
      for (const row of this.outputRows) row.setExpanded(value);
    }
  }
  setOutputPad(value: number): void {
    if (!this.attached) return;
    setNativeOutputPad(this.original, value);
    for (const row of this.rows.values()) row.setOutputPad(value);
    for (const row of this.promoted) row.setOutputPad(value);
    for (const row of this.outputRows) row.setOutputPad(value);
    this.changed();
  }
  handleMouse(event: Parameters<NonNullable<Component["handleMouse"]>>[0]) {
    if (!this.attached) return consumeMouse(event);
    if (this.binding.runtime.requested() === "flat") this.toolkit.readOrder();
    if (!this.pointerCurrent(event.width)) { this.toolkit.requestRender(); return consumeMouse(event); }
    let offset = 0;
    for (const [index, child] of this.frame!.children.entries()) {
      const height = this.frame!.heights[index]!;
      if (event.y >= offset && event.y < offset + height) return child.handleMouse?.({ ...event, y: event.y - offset, height });
      offset += height;
    }
    return undefined;
  }
  invalidate(): void {
    if (!this.attached) return;
    this.frame = undefined;
    this.sourceBodyLines = undefined;
    this.original.invalidate();
    this.sourceRow?.invalidate();
    this.outputSection?.invalidate();
    for (const row of this.rows.values()) row.invalidate();
    for (const row of this.promoted) row.invalidate();
    for (const sections of this.scriptSections.values()) for (const section of sections) section.invalidate();
    for (const row of this.outputRows) row.invalidate();
    this.changed();
  }
  suspend(): void {
    this.attached = false; this.frame = undefined; this.parentFrame = undefined; this.parentNodes = undefined;
    this.sourceBodyLines = undefined; this.sourceSlot = undefined;
    this.sourceRow?.suspend();
    for (const row of this.rows.values()) row.suspend(true);
    for (const row of this.promoted) { row.suspend(true); row.setGroup(undefined, false); }
    for (const sections of this.scriptSections.values()) for (const section of sections) section.suspend();
    this.outputSection?.suspend();
    for (const row of this.outputRows) row.suspend(true);
  }
  private releaseRows(): void {
    this.hiddenSource = undefined; this.hiddenOutput = undefined;
    this.sourceRow?.dispose(); this.sourceRow = undefined;
    this.outputSection?.dispose(); this.outputSection = undefined;
    for (const row of this.outputRows) row.dispose();
    this.outputRows = []; this.outputKey = undefined;
    this.sourceSlot = undefined; this.sourceBodyLines = undefined;
    for (const row of this.rows.values()) row.dispose();
    this.rows.clear(); this.groups.clear(); this.groupMembers.clear(); this.ordered = [];
  }
  dispose(): void {
    this.suspend(); this.releasePromoted(); this.releaseRows();
    this.binding.onChange = this.binding.onSettled = () => {};
  }
}

export class CodemodePresentation {
  private readonly scopes = new Map<NativeToolComponent, CodemodeScope>();
  constructor(readonly runtime: CodemodeRuntime) {}
  attach(binding: CodemodeParent, target: DisclosureTarget, toolkit: ItemToolkit, visible: () => boolean): CodemodeScope {
    const parent = binding.parent;
    let scope = this.scopes.get(parent);
    if (scope) scope.reattach(target, toolkit, visible);
    else {
      scope = new CodemodeScope(binding, target, toolkit, visible);
      this.scopes.set(parent, scope);
    }
    return scope;
  }
  prune(parents: ReadonlySet<NativeToolComponent>): void {
    for (const [parent, scope] of this.scopes) if (!parents.has(parent)) { scope.dispose(); this.scopes.delete(parent); }
    this.runtime.retainParents(parents);
  }
  suspend(): void { for (const scope of this.scopes.values()) scope.suspend(); }
  dispose(): void { this.prune(new Set()); }
}
