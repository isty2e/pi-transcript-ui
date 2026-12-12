import { Container, Text, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { adjacentRuns, GROUP_BARRIER } from "../adjacent-runs.js";
import { BlockBoundary } from "../block-boundary.js";
import { captionIndent, captionText } from "../caption-text.js";
import { consumeMouse, type DisclosureControls, type DisclosureTarget } from "../navigation.js";
import type { GroupingKey, ToolGroupingRole } from "../grouping-policy.js";
import type { GroupMemberSummary } from "../group-summary.js";
import { failureEmphasisKey, type TranscriptAppearance } from "../transcript-appearance.js";
import type { LineParts } from "../display.js";
import type { NativeToolComponent } from "../wiring.js";
import type { RowTheme } from "../summary-style.js";
import type { PatchRequest } from "../patch-request.js";
import type { ActivityRecord, MatchedTerminal, SavedActivityPreview, ScriptOutput } from "./model.js";
import { outputPartPreview, type OutputPart } from "./output.js";
import type { CompletedBody } from "./native-body.js";
import type { CodemodeParent, CodemodeRuntime, ActivitySummarySource, CodeActivityPublication } from "./pi.js";
import type { CodeActivityRow, CodeActivityScript } from "./activity.js";

export interface ItemDescription {
  readonly groupingRole: ToolGroupingRole;
  readonly member: GroupMemberSummary;
  readonly patchRequest: PatchRequest | undefined;
  line(width: number, expanded: boolean): LineParts;
}
export interface GroupRow extends Component, DisclosureTarget {
  readonly kind: "group";
  readonly revision: number;
  inheritExpansion(other: GroupRow): void;
}
export interface PromotedToolRow extends Component, DisclosureTarget {
  readonly groupingRole: ToolGroupingRole;
  groupMember(): GroupMemberSummary;
  setGroup(group: GroupRow | undefined, first: boolean): void;
}
export interface ItemToolkit extends DisclosureControls {
  row(read: (width: number, format: (parts: LineParts) => string) => string): Component & { readonly text: string; dispose(): void };
  getTheme(): RowTheme;
  readonly appearance: TranscriptAppearance;
  readonly showScriptSections: boolean;
  describe(record: ActivityRecord, source: ActivitySummarySource, parentFinal: boolean, activity?: CodeActivityRow): ItemDescription;
  group(key: GroupingKey, members: () => readonly GroupMemberSummary[], parent: () => DisclosureTarget,
    indent: () => number): GroupRow;
  activityChanged(scope: CodemodeScope): void;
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
  expandActivity(value: boolean): void;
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
  readonly publication: CodeActivityPublication;
  readonly script?: CodeActivityScript;
}

class SectionRow implements Component, DisclosureTarget {
  readonly kind = "item" as const;
  expanded: boolean;
  private headerValue: ReturnType<ItemToolkit["row"]>;
  private live = true;
  private published: { width: number; children: Component[]; heights: number[]; lines: string[] } | undefined;
  private body: CompletedBody | undefined;

  constructor(private readonly scope: CodemodeScope, private role: "source" | "output" | ScriptSection, expanded: boolean) {
    this.expanded = expanded;
    this.headerValue = this.makeHeader();
  }
  private get flat(): ScriptSection | undefined { return typeof this.role === "object" ? this.role : undefined; }
  private get failedScript(): boolean {
    const flat = this.flat;
    return flat !== undefined && (flat.script ? flat.script.failure !== undefined : flat.publication.outcome.isError);
  }
  get scriptId(): string { return this.flat?.script?.id ?? this.scope.original.toolCallId; }
  get scriptName(): string { return this.flat?.script?.name ?? this.scope.original.toolName; }
  rebindScript(section: ScriptSection): void {
    this.role = section;
    this.body?.dispose(); this.body = undefined;
    this.published = undefined;
  }
  private makeHeader() {
    return this.scope.toolkit.row((width, format) => {
      const flat = this.flat, indent = captionIndent(width, flat ? flat.anchor.group ? 2 : 0 : this.scope.headingIndent);
      const failed = this.failedScript;
      const action = failed ? "Script failed" : flat ? "Script details" : this.role === "source" ? "Call" : "Script output";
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
    this.expanded = value; this.body?.setExpanded(value); this.scope.changed();
  }
  get children(): Component[] { return this.live ? this.published?.children ?? [this.headerValue] : []; }
  private scriptBody(flat: ScriptSection): Component[] {
    const {binding} = this.scope;
    if (!binding.ownsPublication(flat.publication)) return [];
    const controls = {setExpanded: (expanded: boolean) => this.setExpanded(expanded), invalidate: () => this.scope.changed()};
    const script = flat.script;
    this.body ??= script && (script.input || script.preview?.content.length)
      ? binding.createActivityBody(script, true, {...controls, inlineOutput: this.scope.inlineToolOutput, status: () => this.unavailable()})
      : binding.createActivityOutput(flat.publication, controls, script);
    this.body?.appearance(binding.runtime.appearance());
    if (script) return [this.body ?? this.unavailable()];
    return this.body ? [this.scope.sourceBody, this.body] : [this.scope.sourceBody];
  }
  private unavailable(): Text {
    return new Text(this.failedScript ? "Script failure details unavailable" : "Script details unavailable", 0, 0);
  }
  prepare(width: number): string[] {
    const flat = this.flat;
    const children: Component[] = [this.headerValue];
    let rendered: (readonly string[])[];
    try {
      if (this.expanded) {
        if (flat) children.push(...this.scriptBody(flat));
        else if (this.role === "source") children.push(this.scope.sourceBody);
      }
      rendered = children.map(child => child.render(width));
    } catch (error) {
      if (!flat) throw error;
      this.body?.dispose();
      this.body = undefined;
      children.splice(1, children.length - 1, this.unavailable());
      rendered = children.map(child => child.render(width));
    }
    this.published = { width, children, heights: rendered.map(lines => lines.length), lines: rendered.flat() };
    return this.published.lines;
  }
  render(width: number): string[] { return !this.live ? [] : this.published?.width === width ? this.published.lines : this.prepare(width); }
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
  invalidate(): void { if (this.live && this.scope.isAttached) this.scope.changed(); }
  suspend(): void { this.body?.suspend(true); this.published = undefined; }
  dispose(): void { this.live = false; this.headerValue.dispose(); this.body?.dispose(); this.body = undefined; this.published = undefined; }
}

class ItemRow implements PromotedToolRow {
  readonly kind = "item" as const;
  private headerValue: ReturnType<ItemToolkit["row"]>;
  group: GroupRow | undefined;
  firstInGroup = false;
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
  private published: { width: number; children: Component[]; lines: string[] } | undefined;

  constructor(readonly scope: CodemodeScope, readonly serial: number, expanded: boolean, public activity?: CodeActivityRow) {
    this.expanded = expanded;
    this.headerValue = this.makeHeader();
  }
  private makeHeader(): ReturnType<ItemToolkit["row"]> {
    const scope = this.scope;
    return scope.toolkit.row((width, format) => {
      const indent = captionIndent(width, (this.activity ? 0 : scope.headingIndent) + (this.group || this.section ? 2 : 0));
      const parts: LineParts = this.description?.line(width - indent, this.expanded)
        ?? { marker: this.expanded ? "▾" : "▸", action: this.outputCaption, rest: this.outputPreview ? ` — ${this.outputPreview}` : "",
          ...(scope.binding.facts.outcome?.isError === true ? {accent: {kind: "failed-summary"}} : {}) };
      return `${" ".repeat(indent)}${format(parts)}`;
    });
  }
  get header(): Component & { readonly text: string } { return this.headerValue; }
  reconfigure(): void { this.headerValue.dispose(); this.headerValue = this.makeHeader(); }
  get label(): string { return this.header.text; }
  get parent(): DisclosureTarget | undefined { return this.group ?? (this.activity ? undefined : this.section ?? this.scope.parentTarget); }
  get groupingRole(): ToolGroupingRole { return this.activity?.groupingBoundary ? GROUP_BARRIER : this.description!.groupingRole; }
  get summary(): GroupMemberSummary { return this.description!.member; }
  groupMember(): GroupMemberSummary { return this.summary; }
  setGroup(group: GroupRow | undefined, first: boolean): void {
    if (this.group === group && this.firstInGroup === first) return;
    this.group = group; this.firstInGroup = first; this.published = undefined;
    this.scope.unpaint();
  }

  updateActivity(activity: CodeActivityRow): void {
    if (this.activity !== activity) { this.body?.dispose(); this.body = undefined; }
    this.activity = activity;
    this.update(activity.record, undefined);
  }

  update(record: ActivityRecord, matched: MatchedTerminal | undefined): void {
    this.published = undefined;
    this.recordedPatchBody = undefined;
    const binding = this.scope.binding;
    const saved = binding.facts.savedPreview(record);
    if (this.matched?.terminal !== matched?.terminal || this.matched?.request !== matched?.request || this.saved !== saved) {
      this.body?.dispose(); this.body = undefined;
    } else if (this.scope.binding.facts.final) this.body?.invalidate();
    this.matched = matched;
    this.saved = saved;
    const source = this.activity ? binding.activitySummarySource(this.activity) : binding.summarySource(record);
    const final = this.activity !== undefined || binding.facts.final;
    this.description = this.scope.toolkit.describe(record, source, final, this.activity);
    const unknown = record.status === "running" && final && !matched;
    const cell = this.activity?.code?.outcome?.cell;
    const status = cell === "continuing" ? "yielded" : cell ?? (unknown && this.activity ? "unknown" : record.status);
    this.metadata = new Text([
      record.preview === undefined ? undefined : `Arguments preview: ${record.preview}`,
      `Status: ${status}`, record.error,
      unknown && !this.activity ? "Completion: unknown (parent finished without a terminal child observation)." : undefined,
      record.durationMs === undefined ? undefined : `Recorded duration: ${record.durationMs} ms`,
      record.cost === undefined ? undefined : `Cost: $${record.cost}`,
      "Detailed result unavailable for this recorded activity.",
    ].filter(value => value !== undefined).map(value => stripTerminalSequences(value!)).join("\n"), 0, 0);
  }

  acceptsPart(part: OutputPart): boolean {
    return !!this.output && "disclosureKey" in this.output && this.output.disclosureKey === part.disclosureKey;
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
    this.expanded = value; this.body?.setExpanded(value);
    if (value) this.group?.setExpanded(true);
    if (value) this.section?.setExpanded(true);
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
  private ensureBody(evidence: MatchedTerminal | SavedActivityPreview | ScriptOutput | OutputPart): CompletedBody {
    return this.body ??= this.scope.binding.createBody(evidence, this.expanded, {
      setExpanded: value => this.setExpanded(value), invalidate: () => this.scope.changed(),
      inlineOutput: this.scope.inlineToolOutput, preview: this.saved, status: () => this.metadata,
      savedRequestFallback: this.savedRequestFallback,
    });
  }
  prepareCompleted(): void {
    if (this.matched) this.ensureBody(this.matched);
    else if (this.activity?.input) this.ensureActivityBody();
  }
  private ensureActivityBody(): CompletedBody | undefined {
    const activity = this.activity;
    if (!activity?.input && !activity?.preview) return undefined;
    return this.body ??= this.scope.binding.createActivityBody(activity, this.expanded, {
      setExpanded: value => this.setExpanded(value), invalidate: () => this.scope.changed(),
      inlineOutput: this.scope.inlineToolOutput, status: () => this.metadata,
      savedRequestFallback: this.savedRequestFallback,
    });
  }
  retryFailedBody(): void {
    if (!this.body?.degraded) return;
    this.body.dispose();
    this.body = undefined; this.published = undefined; this.recordedPatchBody = undefined;
  }
  get children(): Component[] {
    return !this.live ? [] : this.published?.children ?? [this.header];
  }
  prepare(width: number): string[] {
    if (!this.live) return [];
    const content = this.content();
    const children = [this.header, ...(content ? [content] : [])];
    this.published = { width, children, lines: children.flatMap(child => child.render(width)) };
    return this.published.lines;
  }
  render(width: number): string[] { return this.published?.width === width ? this.published.lines : this.prepare(width); }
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

type FlatRole = "call" | "script";

// A verified inventory has unique IDs. Only carry choices, never controls or renderer inputs.
class FlatFolds {
  private readonly choices = new Map<string, {role: FlatRole; name: string; expanded: boolean}>();

  constructor(readonly entryId: string, calls: readonly ItemRow[], sections: Iterable<readonly SectionRow[]>) {
    for (const row of calls) {
      const {id, name} = row.activity!.record;
      this.choices.set(id, {role: "call", name, expanded: row.expanded});
    }
    for (const group of sections) for (const section of group) {
      this.choices.set(section.scriptId, {role: "script", name: section.scriptName, expanded: section.expanded});
    }
  }

  get(role: FlatRole, id: string, name: string): boolean | undefined {
    const choice = this.choices.get(id);
    return choice?.role === role && choice.name === name ? choice.expanded : undefined;
  }
}

interface Frame { width: number; revision: number; state: string; children: Component[]; lines: string[]; heights: number[] }

export class CodemodeScope implements Component, CodemodeProjection {
  private revision = 0;
  private frame: Frame | undefined;
  private parentFrame: { width: number; lines: string[] } | undefined;
  private parentNodes: Component[] | undefined;
  private sourceRow: SectionRow | undefined;
  private sourceSlot: Component | undefined;
  private sourceBodyLines: { width: number; lines: readonly string[] } | undefined;
  private rows = new Map<symbol, ItemRow>();
  private promoted: ItemRow[] = [];
  private scriptSections = new Map<ItemRow, SectionRow[]>();
  private activitySource: CodeActivityPublication | undefined;
  private hiddenFolds: FlatFolds | undefined;
  private prepareRetained = false;
  private readonly activityBoundary = new BlockBoundary(() => this.toolkit.appearance.layout.blockSpacing);
  private rowSerial = 0;
  private outputRow: ItemRow | undefined;
  private outputSection: SectionRow | undefined;
  private outputRows: ItemRow[] = [];
  private ordered: ItemRow[] = [];
  private groups = new Map<string, GroupRow>();
  private readonly groupMembers = new Map<string, readonly ItemRow[]>();
  private fault = false;
  private admitted = false;
  private attached = true;
  private wasNative = false;
  private model;
  private dataRevision = -1;
  readonly sourceBody: Component & { readonly children: Component[] };

  constructor(readonly binding: CodemodeParent, public parentTarget: DisclosureTarget, public toolkit: ItemToolkit,
    private parentVisible: () => boolean) {
    this.model = binding.facts;
    binding.onChange = (initialExpansion) => {
      this.frame = undefined; this.parentFrame = undefined; this.parentNodes = undefined;
      this.sourceBodyLines = undefined; this.sourceSlot = undefined; this.dataRevision = -1;
      if (binding.facts.faulted) this.releaseRows();
      else if (this.items) {
        try { this.sync(initialExpansion); }
        catch { this.fault = true; this.releaseRows(); }
      }
      this.toolkit.activityChanged(this);
      this.changed();
    };
    binding.onSettled = () => {
      if (binding.runtime.requested() === "flat") {
        this.prepareRetained = true;
        this.toolkit.activityChanged(this);
      } else {
        this.prepareDetailBodies();
      }
    };
    const scope = this;
    this.sourceBody = {
      get children() { const source = scope.sourceSlot ?? binding.source(); return source ? [source] : []; },
      render: width => {
        this.sourceSlot = binding.source();
        if (!this.sourceSlot) throw new Error("Codemode source unavailable");
        if (this.sourceBodyLines?.width !== width) this.sourceBodyLines = { width, lines: this.sourceSlot.render(width) };
        return this.sourceBodyLines.lines;
      },
      invalidate: () => this.changed(),
      handleMouse: event => this.current(event.width)
        ? this.sourceSlot?.handleMouse?.(event) : (this.toolkit.requestRender(), consumeMouse(event)),
    };
  }
  get original(): NativeToolComponent { return this.binding.parent; }
  get hasPromotedActivity(): boolean { return this.activitySource !== undefined; }
  get hasDetailState(): boolean {
    return !!this.activitySource || !!this.hiddenFolds || this.rows.size > 0 || !!this.sourceRow || !!this.outputRow || !!this.outputSection;
  }
  get hasNestedToolActivity(): boolean { return this.binding.facts.hasChildToolActivity && this.items; }
  get isAttached(): boolean { return this.attached; }
  get headingIndent(): number { return this.parentTarget.parent ? 4 : 2; }
  get outputCount(): number { return this.binding.facts.output?.parts?.length ?? 0; }
  get formattedOutput(): boolean { return this.binding.facts.output?.partition === "formatted"; }
  readonly inlineToolOutput = () => this.toolkit.appearance.layout.toolOutputSpacing === "inline";

  private layoutState(): string {
    let appearance = "unavailable";
    if (this.attached) try {
      const value = this.binding.runtime.appearance();
      appearance = `${value.showImages}:${value.imageWidthCells}:${value.outputPad}`;
    } catch { /* A missing host resolves to original rendering. */ }
    const { preset, toolRows, layout } = this.toolkit.appearance;
    const style = `${preset}:${toolRows.style}:${toolRows.captionFormat}:${failureEmphasisKey(toolRows.failureEmphasis)}:${layout.blockSpacing}:${layout.toolOutputSpacing}`;
    if (this.activitySource) return `activity:${appearance}:${style}:${
      this.promoted.map(row => row.group ? `${row.group.revision}:${row.group.expanded}` : "-").join(",")}`;
    return `${this.binding.runtime.requested()}:${this.headingIndent}:${this.parentVisible()}:${this.parentTarget.expanded}:${this.sourceRow?.expanded}:${this.outputSection?.expanded}:${appearance}:${style}:${[...this.groups.values()].map(group => group.expanded).join(",")}`;
  }
  get items(): boolean {
    if (this.binding.runtime.requested() === "native") { this.wasNative = true; return false; }
    if (this.wasNative) {
      this.wasNative = false; this.fault = false;
      for (const row of this.rows.values()) row.retryFailedBody();
    }
    if (!this.attached || this.fault) return false;
    let supported = false;
    try { supported = this.binding.supported(); } catch { /* Refuse only this parent. */ }
    if (this.binding.facts.faulted || (this.admitted && !supported)) {
      this.fault = true; this.releaseRows(); this.frame = undefined; return false;
    }
    const available = this.binding.facts.available && supported;
    this.admitted ||= available;
    return available && (this.toolkit.showScriptSections || this.binding.facts.hasChildToolActivity);
  }
  reattach(target: DisclosureTarget, toolkit: ItemToolkit, visible: () => boolean): void {
    const sectionVisibilityChanged = this.toolkit.showScriptSections !== toolkit.showScriptSections;
    this.parentTarget = target; this.toolkit = toolkit; this.parentVisible = visible; this.attached = true;
    if (this.binding.runtime.requested() === "native") this.wasNative = true;
    for (const row of this.rows.values()) { row.suspend(false); row.reconfigure(); }
    for (const row of this.promoted) { row.suspend(false); row.reconfigure(); }
    if (this.activitySource && sectionVisibilityChanged && this.binding.runtime.requested() === "flat")
      this.addScriptSections(this.activitySource, true);
    for (const sections of this.scriptSections.values()) for (const section of sections) section.reconfigure();
    this.outputRow?.suspend(false); this.outputRow?.reconfigure();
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
    if (!frame || frame.width !== width || frame.revision !== this.revision) return false;
    const visible = this.promotedChildren();
    return frame.children.length === visible.length && frame.children.every((child, index) => child === visible[index]);
  }

  private prepareDetailBodies(): void {
    if (!this.items || !this.binding.facts.final) return;
    try {
      this.sync();
      // Give the selected renderer a chance to settle before the user opens a row.
      for (const row of this.ordered) row.prepareCompleted();
    } catch {
      this.fault = true; this.releaseRows(); this.frame = undefined; this.changed();
    }
  }

  publishActivity(admitted: boolean): readonly PromotedToolRow[] | undefined {
    let activity: CodeActivityPublication | undefined;
    if (admitted && this.attached && !this.fault) {
      try { activity = this.binding.activityPublication(); }
      catch { /* An unrecognized receipt retains the existing card. */ }
    }

    const folds = activity && this.hiddenFolds?.entryId === activity.entryId ? this.hiddenFolds : undefined;
    if (admitted) this.hiddenFolds = undefined;
    if (activity !== this.activitySource) {
      const prior = this.promoted;
      if (!admitted && this.activitySource) {
        this.hiddenFolds = new FlatFolds(this.activitySource.entryId, prior, this.scriptSections.values());
      }

      const sameEntry = activity !== undefined && activity.entryId === this.activitySource?.entryId;
      const reusable = sameEntry
        ? new Map(prior.map(row => [row.activity!.record.id, row])) : undefined;
      this.promoted = [];
      this.activitySource = activity;
      if (activity) try {
        for (const fact of activity.rows) {
          const {id, name} = fact.record;
          const existing = reusable?.get(id);
          const row = existing?.activity?.record.name === name ? existing
            : new ItemRow(this, this.rowSerial++, folds?.get("call", id, name) ?? this.original.expanded, fact);
          this.promoted.push(row);
          row.updateActivity(fact);
          row.prepareCompleted();
        }
      } catch { this.releasePromoted(); }
      const survivors = new Set(this.promoted);
      for (const row of prior) if (!survivors.has(row)) row.dispose();
      if (this.activitySource) this.addScriptSections(this.activitySource, sameEntry, folds);
      else this.releaseScriptSections();
      this.unpaint();
    }
    if (this.prepareRetained) {
      this.prepareRetained = false;
      if (!this.activitySource) this.prepareDetailBodies();
    }
    return this.activitySource ? this.promoted : undefined;
  }

  private releasePromoted(): void {
    this.releaseScriptSections();
    for (const row of this.promoted) row.dispose();
    this.promoted = [];
    this.activitySource = undefined;
  }

  private addScriptSections(publication: CodeActivityPublication, sameEntry: boolean, folds?: FlatFolds): void {
    if (!this.toolkit.showScriptSections) {
      this.releaseScriptSections();
      return;
    }

    const reusable = new Map<string, SectionRow>();
    if (sameEntry) {
      for (const sections of this.scriptSections.values()) for (const section of sections) reusable.set(section.scriptId, section);
      this.scriptSections.clear();
    } else this.releaseScriptSections();

    const anchors = new Map(this.promoted.map(row => [row.activity!.record.id, row]));
    const append = (anchor: ItemRow, script?: CodeActivityScript) => {
      const id = script?.id ?? this.original.toolCallId, name = script?.name ?? this.original.toolName;
      const source = {anchor, publication, ...(script ? {script} : {})};
      const candidate = reusable.get(id);
      const previous = candidate?.scriptName === name ? candidate : undefined;
      if (previous) { previous.rebindScript(source); reusable.delete(id); }
      const section = previous ?? new SectionRow(this, source, folds?.get("script", id, name) ?? this.original.expanded);
      const existing = this.scriptSections.get(anchor);
      if (existing) existing.push(section);
      else this.scriptSections.set(anchor, [section]);
    };
    for (const script of publication.scripts) {
      const anchor = anchors.get(script.after);
      if (anchor) append(anchor, script);
    }
    const last = this.promoted.at(-1);
    if (last) append(last);
    for (const section of reusable.values()) section.dispose();
  }

  private releaseScriptSections(): void {
    for (const sections of this.scriptSections.values()) for (const section of sections) section.dispose();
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
    if (this.outputRow) children.push(this.outputRow);
    if (this.outputSection) {
      children.push(this.outputSection);
      if (this.outputSection.expanded) children.push(...this.outputRows);
    }
    return children;
  }

  private sync(initialExpansion = this.binding.runtime.initiallyExpanded()): void {
    const facts = this.binding.facts;
    if (this.model !== facts) { this.releaseRows(); this.model = facts; this.dataRevision = -1; }
    if (this.toolkit.showScriptSections) this.sourceRow ??= new SectionRow(this, "source", initialExpansion);
    else { this.sourceRow?.dispose(); this.sourceRow = undefined; }
    if (this.dataRevision === facts.revision) return;
    this.dataRevision = facts.revision;
    const prior = this.rows, next = facts.final ? new Map<symbol, ItemRow>() : new Map(prior);
    this.ordered = (facts.records ?? []).map(record => {
      const key = facts.disclosureKey(record);
      const row = prior.get(key) ?? new ItemRow(this, this.rowSerial++, initialExpansion);
      next.set(key, row);
      row.update(record, facts.matched(record));
      return row;
    });
    if (facts.final) {
      for (const [key, row] of prior) if (!next.has(key)) row.dispose();
    }
    this.rows = next;

    const previous = new Map(this.ordered.map(row => [row, row.group]));
    this.groupMembers.clear();
    for (const row of this.ordered) row.group = undefined;

    for (const { key, members } of adjacentRuns(this.ordered, row => row.description!.groupingRole)) {
      if (members.length < 2) continue;
      const runKey = `${members[0]!.serial}:${key}`;
      this.groupMembers.set(runKey, members);
      let group = this.groups.get(runKey);
      if (!group) {
        group = this.toolkit.group(key, () => (this.groupMembers.get(runKey) ?? []).map(row => row.summary),
          () => this.parentTarget, () => this.headingIndent);
        if (members.some(row => row.expanded && (previous.get(row)?.expanded ?? true))) group.setExpanded(true);
        this.groups.set(runKey, group);
      }
      for (const row of members) {
        const prior = previous.get(row);
        if (prior) group.inheritExpansion(prior);
        row.group = group;
      }
    }
    if (facts.output && this.toolkit.showScriptSections) {
      const output = facts.output;
      if (output.parts && output.parts.length > 1) {
        this.outputRow?.dispose(); this.outputRow = undefined;
        this.outputSection ??= new SectionRow(this, "output", initialExpansion);
        let texts = 0, images = 0;
        for (const row of this.outputRows.slice(output.parts.length)) row.dispose();
        this.outputRows = output.parts.map(part => {
          let row = this.outputRows[part.ordinal];
          if (row && !row.acceptsPart(part)) { row.dispose(); row = undefined; }
          row ??= new ItemRow(this, this.rowSerial++, initialExpansion);
          if (part.kind === "text") texts++;
          if (part.kind === "image") images++;
          const captions = { text: `Text ${texts}`, return: "Return value", console: "Console output",
            image: `Image ${images}`, additional: "Additional output" };
          row.section = this.outputSection;
          const caption = part.kind === "formatted" ? `Output ${part.printedIndex}/${part.printedTotal}` : captions[part.kind];
          row.updateOutput(part, caption, outputPartPreview(output, part));
          return row;
        });
      } else {
        this.outputSection?.dispose(); this.outputSection = undefined;
        for (const row of this.outputRows) row.dispose();
        this.outputRows = [];
        this.outputRow ??= new ItemRow(this, this.rowSerial++, initialExpansion);
        this.outputRow.updateOutput(output.parts?.[0] ?? output);
      }
    } else {
      this.outputRow?.dispose(); this.outputRow = undefined;
      this.outputSection?.dispose(); this.outputSection = undefined;
      for (const row of this.outputRows) row.dispose();
      this.outputRows = [];
    }
  }

  prepare(width: number): boolean {
    if (this.activitySource) {
      if (!this.current(width)) {
        this.sourceBodyLines = undefined; this.sourceSlot = undefined;
        this.paint(width, this.promotedChildren());
      }
      return true;
    }
    if (!this.items) return false;
    if (this.current(width)) return true;
    try {
      this.sync();
      this.binding.runtime.admit(this.binding.facts);
      const appearance = this.binding.runtime.appearance();
      const parent = this.original as NativeToolComponent & { setOutputPad(value: number): void; setShowImages(value: boolean): void; setImageWidthCells(value: number): void };
      if (Reflect.get(parent, "outputPad") !== appearance.outputPad) parent.setOutputPad(appearance.outputPad);
      if (Reflect.get(parent, "showImages") !== appearance.showImages) parent.setShowImages(appearance.showImages);
      if (Reflect.get(parent, "imageWidthCells") !== appearance.imageWidthCells) parent.setImageWidthCells(appearance.imageWidthCells);
      this.parentFrame = undefined; this.parentNodes = undefined; this.sourceBodyLines = undefined; this.sourceSlot = undefined;
      this.paint(width, [this.original, ...this.detailChildren()]);
      if (!this.items) { this.frame = undefined; return false; }
      return true;
    } catch {
      this.fault = true; this.releaseRows(); this.frame = undefined; this.changed(); return false;
    }
  }
  private paint(width: number, children: Component[]): void {
    const revision = this.revision, state = this.layoutState();
    const rendered = children.map(child => child instanceof ItemRow || child instanceof SectionRow ? child.prepare(width) : child.render(width));
    this.frame = { width, revision, state, children, lines: rendered.flat(), heights: rendered.map(lines => lines.length) };
  }
  get children(): Component[] { return this.frame?.children ?? [this.original]; }
  render(width: number): readonly string[] {
    if (!this.attached) return [];
    if (this.binding.runtime.requested() === "flat") {
      this.toolkit.readOrder();
      if (!this.current(width) && !this.prepare(width)) return this.original.render(width);
    } else if (!this.frame || this.frame.width !== width) this.prepare(width);
    return this.frame?.lines ?? this.original.render(width);
  }
  targets(): readonly DisclosureTarget[] {
    if (this.activitySource) return this.promotedChildren().flatMap<DisclosureTarget>(child =>
      child === this.activityBoundary ? [] : [child as DisclosureTarget & Component]);
    if (this.binding.runtime.requested() === "flat" && this.items) {
      try { this.sync(); return this.detailChildren(); }
      catch { this.fault = true; this.releaseRows(); }
    }
    if (!this.items || !this.frame || !this.parentVisible() || !this.parentTarget.expanded) return [];
    return this.frame.children.flatMap<DisclosureTarget>(child => {
      if (child instanceof ItemRow || child instanceof SectionRow) return [child];
      const group = [...this.groups.values()].find(group => group === child);
      return group ? [group] : [];
    });
  }
  setExpanded(value: boolean): void {
    if (!this.attached) return;
    this.original.setExpanded(value);
    this.sourceRow?.setExpanded(value);
    for (const row of this.rows.values()) row.setExpanded(value);
    this.outputRow?.setExpanded(value);
    this.outputSection?.setExpanded(value);
    for (const row of this.outputRows) row.setExpanded(value);
  }
  expandActivity(value: boolean): void {
    for (const row of this.promoted) row.setExpanded(value);
    for (const sections of this.scriptSections.values()) for (const section of sections) section.setExpanded(value);
  }
  setOutputPad(value: number): void {
    if (!this.attached) return;
    const parent = this.original as NativeToolComponent & { setOutputPad(value: number): void };
    parent.setOutputPad(value);
    for (const row of this.rows.values()) row.setOutputPad(value);
    for (const row of this.promoted) row.setOutputPad(value);
    this.outputRow?.setOutputPad(value);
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
    this.original.invalidate();
    for (const row of this.rows.values()) row.invalidate();
    for (const row of this.promoted) row.invalidate();
    this.outputRow?.invalidate();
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
    this.outputRow?.suspend(true);
    this.outputSection?.suspend();
    for (const row of this.outputRows) row.suspend(true);
  }
  private releaseRows(): void {
    this.sourceRow?.dispose(); this.sourceRow = undefined;
    this.outputSection?.dispose(); this.outputSection = undefined;
    for (const row of this.outputRows) row.dispose();
    this.outputRows = [];
    this.sourceSlot = undefined; this.sourceBodyLines = undefined;
    for (const row of this.rows.values()) row.dispose();
    this.outputRow?.dispose(); this.rows.clear(); this.groups.clear(); this.groupMembers.clear(); this.outputRow = undefined; this.ordered = [];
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
