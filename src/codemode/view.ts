import { Text, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { adjacentRuns, transferHeaders, GROUP_BARRIER } from "../adjacent-runs.ts";
import { BlockBoundary } from "../block-boundary.ts";
import { captionIndent, captionText } from "../caption-text.ts";
import { headingContribution, sameContribution } from "../group-summary.ts";
import { consumeMouse, disclosurePath, ownsDisclosure, orderedExpansion, DisclosureClock, MemberChoice,
  type ExpansionCommand, type DisclosureControls, type DisclosureTarget } from "../navigation.ts";
import { bindSurface, detail, detailGuard, disclosure, guard, stack } from "../transcript/pointer/target.ts";
import type { GroupingKey, GroupingPolicy, ToolGroupingRole } from "../grouping-policy.ts";
import { CallBatch } from "../transcript/observation.ts";
import type { LayoutPlan, SummaryView } from "../transcript/rows.ts";
import { failureEmphasisKey, type TranscriptAppearance } from "../transcript-appearance.ts";
import { toolSummaryLine, type FileTarget } from "../tool-summary.ts";
import type { DisplayLimits, LineParts } from "../display.ts";
import { setNativeOutputPad, syncNativeAppearance, type NativeToolComponent } from "../transcript/native-tool.ts";
import type { RowTheme } from "../summary-style.ts";
import type { ActivityMetadata, ScriptOutput } from "./model.ts";
import { outputPartPreview, type OutputPart } from "./output.ts";
import type { CompletedBody } from "./activity-body.ts";
import { continuationCaption, hasNewOutput } from "./summary.ts";
import type { ToolBodyControls } from "./native-body.ts";
import type { CodemodeParent, CodemodeRuntime, ChildPresentation, ActivityPresentation, PromotedChild, ScriptPresentation } from "./pi.ts";

export interface GroupRow extends Component, DisclosureTarget {
  readonly kind: "group";
  lastClose: number;
  foldOrder: number;
  reveal(order: number): void;
  readonly revision: number;
  readonly selectionKey: symbol;
  readonly childEpoch: number;
  initialize(expanded: boolean, prior?: GroupRow): void;
}
export interface PromotedToolRow extends Component, DisclosureTarget {
  summaryFor(view: SummaryView, plan?: LayoutPlan): ChildPresentation["summary"] | undefined;
  readonly choice: MemberChoice;
  readonly foldKey: symbol;
  readonly groupingRole: ToolGroupingRole;
  readonly source: NativeToolComponent;
  setGroup(group: GroupRow | undefined, first: boolean): void;
}
export interface ItemToolkit extends DisclosureControls {
  readSummary(source: NativeToolComponent): SummaryView | undefined;
  measuring(): boolean;
  checkReceiver(source: NativeToolComponent): boolean;
  mountedReceiver(source: NativeToolComponent): boolean;
  row(read: (width: number, format: (parts: LineParts) => string, plan?: LayoutPlan) => string): Component & {
    readonly text: string; menuLabel(plan: LayoutPlan): string; dispose(): void;
  };
  getTheme(): RowTheme;
  readonly appearance: TranscriptAppearance;
  readonly showScriptSections: boolean;
  readonly limits: Readonly<Partial<DisplayLimits>>;
  readonly selectGroup: GroupingPolicy["select"];
  group(key: GroupingKey, source: NativeToolComponent, members: () => readonly PromotedToolRow[], parent: () => DisclosureTarget,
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
  observe(input: "args" | "result"): void;
  parentOpened(): void;
  displayChanged(): void;
  changed(): void;
}

// Pi applies one pair of style codes per role. Check the wrappers without
// restyling the entire patch or treating a color change as a change of hit map.
function requestStyle(toolkit: ItemToolkit): string | null {
  try {
    const theme = toolkit.getTheme();
    return JSON.stringify([theme.bold("Requested changes"), theme.fg("toolDiffAdded", "+"), theme.fg("toolDiffRemoved", "-")]);
  } catch { return null; }
}

function requestedChanges(targets: readonly FileTarget[], theme: RowTheme): Text {
  const lines = [theme.bold("Requested changes")];
  for (const target of targets) {
    const action = target.kind === "add" ? "Add" : target.kind === "delete" ? "Delete" : "Update";
    const destination = target.kind === "update" && target.moveTo !== undefined ? ` → ${target.moveTo}` : "";
    lines.push(theme.bold(action + " " + target.path + destination));
    if (target.kind === "delete") continue;
    for (const line of target.lines ?? []) {
      const plain = stripTerminalSequences(line).replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "");
      lines.push(plain.startsWith("+") ? theme.fg("toolDiffAdded", plain)
        : plain.startsWith("-") ? theme.fg("toolDiffRemoved", plain) : plain);
    }
  }
  return new Text(lines.join("\n"), 0, 0);
}

export interface ScriptSection {
  readonly anchor: ItemRow;
  readonly publication: ActivityPresentation;
  readonly key: symbol;
  readonly script?: ScriptPresentation;
}

interface DetailFrame {
  request?: Component;
  expanded: boolean;
  width: number;
  children: Component[];
  heights: number[];
  lines: string[];
}

type RowMouse = Parameters<NonNullable<Component["handleMouse"]>>[0];

function forwardMouse(frame: Pick<DetailFrame, "children" | "heights">, event: RowMouse) {
  let offset = 0;
  for (const [index, child] of frame.children.entries()) {
    const height = frame.heights[index]!;
    if (event.y >= offset && event.y < offset + height) return child.handleMouse?.({...event, y: event.y - offset, height});
    offset += height;
  }
}

function detailMouse(scope: CodemodeScope, row: SectionRow | ItemRow, frame: DetailFrame | undefined, event: RowMouse) {
  if (!scope.pointerCurrent(event.width) || !scope.children.includes(row)) {
    scope.toolkit.requestRender(); return consumeMouse(event);
  }
  if (event.y === 0) return scope.toolkit.disclose(event, row, frame?.expanded);
  if (frame) return forwardMouse(frame, event);
}

interface DetailPaint { retry: boolean; requestKey?: string | null }

function appendPart(frame: DetailFrame, part: Component, lines: readonly string[] = part.render(frame.width)) {
  frame.children.push(part);
  frame.heights.push(lines.length);
  for (const line of lines) frame.lines.push(line);
}

function detailFrame(width: number, expanded: boolean, header: Component) {
  const frame: DetailFrame = {width, expanded, children: [], heights: [], lines: []};
  appendPart(frame, header);
  return frame;
}

function publishDetail(paint: DetailPaint, row: SectionRow | ItemRow, frame: DetailFrame,
  body: CompletedBody | undefined, requested: boolean): DetailFrame {
  if (frame.expanded && (!body?.needsFallback || body.withheld)) {
    const shown = body && frame.children.includes(body) && !body.withheld;
    // A missing body ends the press, not its renderer's lifetime. Only an
    // attempted handoff needs another try on the next independent draw.
    if (body && !shown) row.childEpoch++;
    if (!shown && (requested || body?.withheld)) paint.retry = true;
  }
  return frame;
}

function permitsAssignment(scope: CodemodeScope, target: DisclosureTarget, command: ExpansionCommand, id: string | undefined) {
  const path = command.scope === "self" ? disclosurePath(target) : undefined;
  return scope.isAttached && scope.binding.permitsDisclosure(id) && (!path || ownsDisclosure(target, path)) &&
    scope.toolkit.mountedReceiver(scope.original) && scope.isAttached;
}

function bodyPointer(scope: CodemodeScope, target: DisclosureTarget) {
  return {target, hit(eligible: () => boolean) {
    const guard = detailGuard(target);
    const hit = scope.toolkit.hitDisclosure(guard.path, eligible);
    return !!hit?.expanded && hit.childEpoch === guard.epoch && guard.current();
  }};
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
  selectionKey = Symbol();
  expanded: boolean;
  private headerValue: ReturnType<ItemToolkit["row"]>;
  private disposed = false;
  private get live() { return !this.disposed && (!this.flat || this.scope.binding.accepts(this.flat.key)); }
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
    return this.scope.toolkit.row((width, format, plan) => {
      const menu = plan?.menu;
      const flat = menu?.scripts.get(this) ?? this.flat;
      const indent = captionIndent(width, flat ? (menu ? menu.parent(flat.anchor) : flat.anchor.group) ? 2 : 0 : this.scope.indent(plan));
      const failed = flat && (flat.script ? !!flat.script.failure : flat.publication.outcome.isError);
      const code = menu?.code.get(this.scope);
      const receipt = code ? code.receipt : this.scope.binding.continuation ? this.scope.binding.receiptCaption : undefined;
      const action = failed ? "Script failed" : flat && !flat.script && receipt
        ? receipt : flat ? "Script details" : this.role === "source" ? "Call" : "Script output";
      const script = flat?.script;
      const rest = this.role === "output" ? ` (${code?.count ?? this.scope.outputCount} ${(code?.formatted ?? this.scope.formattedOutput) ? "sections" : "items"})`
        : script ? ` — ${captionText(script.name).trim()} (call ${script.callPath.join(".")})` : "";
      return " ".repeat(indent) + format({ marker: this.expanded ? "▾" : "▸", action, rest,
        ...(failed ? {accent: {kind: "failed-summary"}} : {}) });
    });
  }
  reconfigure(): void { this.headerValue.dispose(); this.headerValue = this.makeHeader(); this.body?.suspend(false); }
  menuLabel(plan: LayoutPlan) { return this.headerValue.menuLabel(plan); }
  get label(): string { return this.headerValue.text; }
  get parent(): DisclosureTarget | undefined { return this.flat ? this.flat.anchor.group : this.scope.parentTarget; }
  readonly choice = new MemberChoice();
  get retained() { return !!this.body || !!this.published || this.choice.latest > 0; }
  get lastClose() { return this.choice.lastClose; }
  reveal(order: number) { this.setExpanded.forward(true, {order, scope: "self"}); }
  readonly setExpanded: ReturnType<typeof orderedExpansion> = orderedExpansion(() => this.scope.toolkit.clock, this.choice,
    () => !this.flat || this.scope.toolkit.checkReceiver(this.scope.original), (value, command) => {
    if (!this.live || !this.scope.isAttached) return;
    if (!value) this.choice.lastClose = command.order;
    this.choice.complete(command, false);
    if (this.expanded && !value) this.childEpoch++;
    if (this.expanded !== value) this.scope.toolkit.onDisclosure();
    this.expanded = value; this.body?.setExpanded(value); this.scope.changed();
  }, command => this.live && permitsAssignment(this.scope, this, command, this.flat?.script?.id));
  get children(): Component[] { return this.live ? this.published?.children ?? [this.headerValue] : []; }
  private scriptBody(flat: ScriptSection) {
    const {binding} = this.scope;
    if (!binding.ownsPublication(flat.publication)) return;
    const controls = {setExpanded: (expanded: boolean) => this.setExpanded(expanded), invalidate: () => this.scope.changed()};
    const script = flat.script;
    this.body ??= script?.body
      ? binding.createBody(flat.key, script.body, true, {...controls, showScriptSections: true,
        ...bodyPointer(this.scope, this),
        previewFailed: () => this.failedScript, inlineOutput: this.scope.inlineToolOutput})
      : binding.createActivityOutput(flat.publication, controls, script);
    this.body?.appearance(binding.appearance!);
    return this.body;
  }
  private unavailable(): Text {
    return new Text(this.failedScript ? "Script failure details unavailable" : "Script details unavailable", 0, 0);
  }
  prepare(width: number, paint?: DetailPaint): string[] {
    const flat = this.flat, expanded = this.expanded;
    const frame = detailFrame(width, expanded, this.headerValue);
    if (expanded && this.role === "source") appendPart(frame, this.scope.sourceBody);
    if (expanded && flat && this.scope.binding.ownsPublication(flat.publication)) {
      if (!flat.script) appendPart(frame, this.scope.sourceBody);
      try {
        if (this.unavailableScript) appendPart(frame, this.unavailable());
        else {
          const content = this.scriptBody(flat);
          const supplied = this.scope.renderBody(width, content);
          if (flat.script && (!content || content.needsFallback)) appendPart(frame, this.unavailable());
          else if (content && supplied) appendPart(frame, content, supplied);
        }
      } catch (error) {
        if (!flat.script) throw error;
        this.unavailableScript = true;
        this.body?.dispose();
        this.body = undefined;
        appendPart(frame, this.unavailable());
      }
    }
    if (paint) this.published = publishDetail(paint, this, frame, this.body, !!flat?.script?.body && !this.unavailableScript);
    return frame.lines;
  }
  render(width: number): string[] {
    if (!this.live || !this.scope.isAttached) return [];
    const frame = this.published;
    if (frame?.width === width && this.scope.current(width)) return frame.lines;
    try { return this.prepare(width); }
    catch { this.scope.displayFailed(); return []; }
  }
  handleMouse(event: RowMouse) {
    if (!this.live || !this.scope.isAttached) return consumeMouse(event);
    return detailMouse(this.scope, this, this.published, event);
  }
  invalidate(): void {
    if (!this.live || !this.scope.isAttached) return;
    this.published = undefined;
    this.body?.invalidate();
    this.scope.changed();
  }
  suspend(): void { this.body?.suspend(true); this.published = undefined; }
  dispose(): void { this.disposed = true; this.headerValue.dispose(); this.body?.dispose(); this.body = undefined; this.published = undefined; }
}

type RecordNote = {part: Text; field: keyof ActivityMetadata | undefined};

function recordNotes({record, summary}: ChildPresentation): RecordNote[] {
  const {error, cost, durationMs} = record;
  const status = record.status === "running" && summary.phase === "settled" ? "unknown" : record.status;
  const label = summary.operation === "script" || summary.code || summary.session ? "Recorded tool status: " : "Status: ";
  const notes: RecordNote[] = [];
  const add = (line: string, field?: keyof ActivityMetadata) => notes.push({part: new Text(stripTerminalSequences(line), 0, 0), field});
  add(label + status);
  if (error !== undefined) add(error, "error");
  if (status === "unknown") add("Completion: unknown");
  if (status !== "running" && durationMs !== undefined) add("Recorded duration: " + durationMs + " ms", "durationMs");
  if (cost !== undefined) add("Cost: $" + cost, "cost");
  add("Detailed result unavailable for this recorded activity.");
  return notes;
}

function verified(note: RecordNote, child: ChildPresentation, current: ActivityMetadata | undefined) {
  return current && (!note.field || current[note.field] === child.record[note.field]);
}

class ItemRow implements PromotedToolRow {
  readonly kind = "item" as const;
  selectionKey = Symbol();
  private headerValue: ReturnType<ItemToolkit["row"]>;
  group: GroupRow | undefined;
  firstInGroup = false;
  controlEpoch = 0;
  childEpoch = 0;
  section: SectionRow | undefined;
  expanded: boolean;
  private child: ChildPresentation | PromotedChild | undefined;
  get retained() { return !!this.body || !!this.published || this.choice.latest > 0; }
  get activity() { return this.child && "groupingBoundary" in this.child ? this.child : undefined; }
  private body: CompletedBody | undefined;
  private argumentsPreview: Text | undefined;
  private metadata: RecordNote[] | undefined;
  private providerFailure: Text | undefined;
  private currentMetadata(child: ChildPresentation) {
    return this.detailCurrent ? this.scope.binding.recordedMetadata(child) : undefined;
  }
  private permitsNote(kind: "provider" | "preview") {
    return this.detailCurrent && !!this.child && this.scope.binding.permitsNote(this.child, kind);
  }
  private output: ScriptOutput | OutputPart | undefined;
  private outputCaption = "Script output";
  private outputPreview = "";
  private disposed = false;
  private get live() { return !this.disposed && (!this.child || this.scope.binding.accepts(this.child.key)); }
  private get detailCurrent() {
    return this.live && this.scope.modelCurrent && (!this.child?.withExecution || this.scope.binding.ownsExecution);
  }
  private published: DetailFrame | undefined;

  constructor(readonly scope: CodemodeScope, readonly serial: number, expanded: boolean, readonly foldKey = Symbol()) {
    this.expanded = expanded;
    this.headerValue = this.makeHeader();
    bindDetail(this, scope, () => this.published, () => this.live);
  }
  private makeHeader(): ReturnType<ItemToolkit["row"]> {
    const scope = this.scope;
    return scope.toolkit.row((width, format, plan) => {
      const menu = plan?.menu;
      const child = menu?.children.get(this) ?? this.child;
      const view = plan ? "layout" : child && scope.toolkit.readSummary(this.source);
      const summary = view && this.summaryFor(view, plan);
      if (!this.live || child && !summary) return "Tool";
      const parent = menu ? menu.parent(this) : this.parent;
      const nested = parent && parent !== scope.parentTarget;
      const indent = captionIndent(width, (child && "groupingBoundary" in child ? 0 : scope.indent(plan)) + (nested ? 2 : 0));
      const {caption, preview} = menu?.outputs.get(this) ?? {caption: this.outputCaption, preview: this.outputPreview};
      const parts: LineParts = summary ? toolSummaryLine(summary, {
        layout: {limits: scope.toolkit.limits, toolRow: {...scope.toolkit.appearance.toolRows, expanded: this.expanded}, width: width - indent},
      }) : { marker: this.expanded ? "▾" : "▸", action: caption, rest: preview ? ` — ${preview}` : "",
          ...((menu?.code.get(scope)?.failed ?? scope.binding.current?.outcome?.isError) ? {accent: {kind: "failed-summary"}} : {}) };
      return `${" ".repeat(indent)}${format(parts)}`;
    });
  }
  get header(): Component & { readonly text: string } { return this.headerValue; }
  reconfigure(sectionVisibilityChanged = false): void {
    this.headerValue.dispose(); this.headerValue = this.makeHeader();
    this.published = undefined;
    if (sectionVisibilityChanged && this.child?.linkedImages) {
      this.body?.dispose(); this.body = undefined;
    }
  }
  menuLabel(plan: LayoutPlan) { return this.headerValue.menuLabel(plan); }
  get label(): string { return this.header.text; }
  get parent(): DisclosureTarget | undefined { return this.group ?? (this.activity ? undefined : this.section ?? this.scope.parentTarget); }
  get groupingRole(): ToolGroupingRole {
    const {toolName, operation} = this.child!.summary;
    return this.activity?.groupingBoundary ? GROUP_BARRIER : this.scope.toolkit.selectGroup(toolName, operation);
  }
  get source() { return this.scope.original; }
  get summary() { return this.child!.summary; }
  summaryFor(view: SummaryView, plan?: LayoutPlan) {
    if (view === "layout") return (plan?.menu?.children.get(this) ?? this.child)?.summary;
    return this.child && this.scope.binding.contribution(this.child.key, !!this.activity);
  }
  setGroup(group: GroupRow | undefined, first: boolean): void {
    if (this.group === group && this.firstInGroup === first) return;
    if (this.group?.selectionKey !== group?.selectionKey) this.controlEpoch++;
    this.group?.invalidate();
    this.group = group; this.firstInGroup = first; this.published = undefined;
    this.scope.unpaint();
  }

  private keepsBody(child: ChildPresentation) {
    return this.child?.body === child.body && this.child?.summary.status === child.summary.status;
  }
  checkHeading(summary: ChildPresentation["summary"] | undefined) {
    const before = this.child?.summary;
    if (!this.group || before === summary) return;
    if (!before || !summary || !sameContribution(headingContribution(before), headingContribution(summary))) this.group.invalidate();
  }
  prepareUpdate(child: ChildPresentation) {
    const {summary} = child;
    return () => {
      this.checkHeading(summary);
      this.published = undefined;
      if (!this.keepsBody(child)) {
        this.body?.dispose(); this.body = undefined;
        this.childEpoch++;
      }
      this.child = child;
      this.argumentsPreview = undefined;
      this.metadata = undefined;
      this.providerFailure = child.providerFailure ? new Text("Provider error: " + stripTerminalSequences(child.providerFailure), 0, 0) : undefined;
    };
  }

  prepareOutput(output: ScriptOutput | OutputPart, section: SectionRow | undefined, plan?: LayoutPlan,
    caption = "Script output", text = "") {
    const plain = stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
    const preview = visibleWidth(plain) > 0 ? plain : "";
    plan?.menu?.outputs.set(this, {caption, preview});
    plan?.menu?.parents.set(this, section ?? this.scope.parentTarget);
    return () => {
      this.published = undefined;
      if (this.output !== output) { this.body?.dispose(); this.body = undefined; }
      this.section = section;
      this.output = output; this.outputCaption = caption; this.outputPreview = preview;
    };
  }
  readonly choice = new MemberChoice();
  readonly setExpanded: ReturnType<typeof orderedExpansion> = orderedExpansion(() => this.scope.toolkit.clock, this.choice,
    () => this.scope.toolkit.checkReceiver(this.scope.original), (value, command) => {
    if (!this.live || !this.scope.isAttached) return;
    if (this.expanded && !value) this.childEpoch++;
    if (this.expanded !== value) this.scope.toolkit.onDisclosure();
    this.expanded = value; this.body?.setExpanded(value);
    if (this.live && this.scope.isAttached) {
      this.choice.complete(command, this.expanded);
      this.choice.resolve(this.expanded, this.group ?? this.section);
    }
    this.scope.changed();
  }, command => this.live && permitsAssignment(this.scope, this, command, this.child?.id));
  private content(): CompletedBody | undefined {
    const {binding} = this.scope;
    if (this.child?.body) this.body ??= binding.createBody(this.child.key, this.child.body, this.expanded, this.bodyControls());
    else if (this.output) this.body ??= binding.createOutput(this.output, this.expanded, this.bodyControls());
    this.body?.appearance(binding.appearance!);
    if (!this.detailCurrent) return;
    return this.body;
  }
  private get requestTargets() {
    return this.detailCurrent && this.child?.patch ? this.child.summary.targets : undefined;
  }
  private savedRequestFallback(embedded = false) {
    const targets = this.requestTargets;
    if (!targets || !this.child || !this.scope.binding.permitsPatch(this.child, embedded)) return;
    return requestedChanges(targets, this.scope.toolkit.getTheme());
  }
  private get previewFailed(): boolean { return this.detailCurrent && this.child?.summary.status === "error"; }
  private bodyControls(): ToolBodyControls {
    return {
      showScriptSections: this.scope.toolkit.showScriptSections,
      ...bodyPointer(this.scope, this),
      setExpanded: value => this.setExpanded(value), invalidate: () => this.scope.changed(),
      inlineOutput: this.scope.inlineToolOutput, previewFailed: () => this.previewFailed,
      hasRequest: () => !!this.requestTargets, savedRequestFallback: () => this.savedRequestFallback(true),
    };
  }
  get children(): Component[] {
    if (!this.live) return [];
    return this.detailCurrent && this.published ? this.published.children : [this.header];
  }
  private appendFallback(frame: DetailFrame, paint?: DetailPaint) {
    const child = this.child;
    if (!child || !this.detailCurrent) return;
    const request = this.savedRequestFallback();
    if (request) {
      frame.request = request;
      appendPart(frame, request);
    } else if (paint && this.requestTargets) paint.retry = true;
    if (child.summary.preview !== undefined) {
      if (this.permitsNote("preview"))
        appendPart(frame, this.argumentsPreview ??= new Text("Arguments preview: " + stripTerminalSequences(child.summary.preview), 0, 0));
      else if (paint) paint.retry = true;
    }
    const notes = this.metadata ??= recordNotes(child);
    const current = this.currentMetadata(child);
    for (const note of notes) {
      if (verified(note, child, current)) appendPart(frame, note.part);
      else if (paint) paint.retry = true;
    }
  }
  prepare(width: number, paint?: DetailPaint): string[] {
    if (!this.live) return [];
    const expanded = this.expanded;
    const frame = detailFrame(width, expanded, this.header);
    if (expanded && this.providerFailure) {
      if (this.permitsNote("provider")) appendPart(frame, this.providerFailure);
      else if (paint) paint.retry = true;
    }

    if (expanded && this.detailCurrent) {
      const content = this.child?.suspended ? undefined : this.content();
      const supplied = this.scope.renderBody(width, content);
      const shown = content && supplied && !content.needsFallback;
      if (shown) appendPart(frame, content, supplied);
      else this.appendFallback(frame, paint);

      if (paint && this.child && this.requestTargets) {
        const embedded = shown && content.usesRequestFallback;
        if (embedded && this.scope.binding.needsPatchCheck(this.child)) paint.requestKey = null;
        else if ((frame.request || embedded) && paint.requestKey === undefined) paint.requestKey = requestStyle(this.scope.toolkit);
      }
    }
    if (paint) this.published = publishDetail(paint, this, frame, this.body, !!this.child?.body && !this.child.suspended);
    return frame.lines;
  }
  render(width: number): string[] {
    if (!this.live || !this.scope.isAttached) return [];
    const frame = this.published;
    return frame?.width === width && this.scope.paintCurrent(width) ? frame.lines : this.prepare(width);
  }
  handleMouse(event: RowMouse) {
    if (!this.live || !this.scope.isAttached) return consumeMouse(event);
    return detailMouse(this.scope, this, this.published, event);
  }
  invalidate(): void {
    if (!this.live || !this.scope.isAttached) return;
    this.published = undefined;
    this.body?.invalidate(); this.scope.changed();
  }
  setOutputPad(value: number): void {
    if (this.body && this.scope.binding.appearance) this.body.appearance({ ...this.scope.binding.appearance!, outputPad: value });
  }
  suspend(value: boolean): void {
    if (value && this.published) {
      this.published = undefined;
      this.childEpoch++;
    }
    this.body?.suspend(value);
  }
  dispose(): void {
    this.disposed = true; this.headerValue.dispose(); this.body?.dispose();
    this.body = undefined; this.metadata = undefined; this.argumentsPreview = undefined; this.published = undefined;
    this.group = undefined;
    this.output = undefined; this.child = undefined;
  }
}

interface Frame extends DetailPaint { width: number; revision: number; state: string; geometry: string; children: Component[]; lines: string[]; heights: number[] }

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
  private activitySource: ActivityPresentation | undefined;
  private hiddenFolds: Map<symbol, {expanded: boolean; choice: MemberChoice}> | undefined;
  private readonly itemFolds = new WeakMap<symbol, {expanded: boolean; choice: MemberChoice}>();
  private readonly scriptFolds = new WeakMap<symbol, boolean>();
  private readonly activityBoundary = new BlockBoundary(() => this.toolkit.appearance.layout.blockSpacing);
  private rowSerial = 0;
  private outputKey: symbol | undefined;
  private outputSection: SectionRow | undefined;
  private outputRows: ItemRow[] = [];
  private ordered: ItemRow[] = [];
  private groups = new Map<GroupRow, GroupingKey>();
  private groupMembers = new Map<GroupRow, readonly ItemRow[]>();
  private fault = false;
  private attached = true;
  private model;
  private synced: CodemodeParent["current"];
  readonly sourceBody: Component & { readonly children: Component[] };

  constructor(readonly binding: CodemodeParent, public parentTarget: DisclosureTarget, public toolkit: ItemToolkit,
    private parentVisible: () => boolean) {
    this.model = binding.facts;
    this.listen();
    const scope = this;
    this.sourceBody = {
      get children() { const source = scope.sourceSlot ?? binding.callComponent; return source ? [source] : []; },
      render: width => {
        const source = binding.materializeCall();
        if (!source) throw new Error("Codemode source unavailable");
        if (this.toolkit.measuring()) return source.render(width);
        this.sourceSlot = source;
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
  private listen(): void {
    const {binding} = this;
    binding.onChange = () => {
      this.frame = undefined; this.parentFrame = undefined; this.parentNodes = undefined;
      this.sourceBodyLines = undefined; this.sourceSlot = undefined;
      if (this.synced !== binding.current) this.synced = undefined;
      if (this.model !== binding.facts) {
        this.releaseRows();
        this.fault = false;
        this.model = binding.facts;
      }
      if (binding.facts.faulted) this.releaseRows();
      else if (binding.current?.final) {
        const keys = new Set(binding.current.children?.map(child => child.key));
        for (const [key, row] of this.rows) if (!keys.has(key)) {
          this.retireItem(key, row);
          this.rows.delete(key);
        }
      }
      this.toolkit.activityChanged(this);
      if (binding.runtime.observingMounts) this.unpaint();
      else this.changed();
    };
    binding.onSettled = () => this.toolkit.activityChanged(this);
  }

  get original(): NativeToolComponent { return this.binding.parent; }
  get hasPromotedActivity(): boolean { return this.activitySource !== undefined; }
  get hasDetailState(): boolean {
    if (this.activitySource || this.promoted.length || this.hiddenFolds || this.binding.facts.hasHiddenCalls ||
        this.hiddenSource !== undefined || this.hiddenOutput) return true;
    if (this.sourceRow?.retained || this.outputSection?.retained || this.outputRows.some(row => row.retained)) return true;
    for (const row of this.rows.values()) if (row.retained || row.group?.foldOrder) return true;
    return false;
  }
  hasNestedToolActivity(batch: CallBatch): boolean {
    return this.binding.publication(batch)?.hasChildToolActivity === true && this.supportsItems(batch);
  }
  get isAttached(): boolean { return this.attached; }
  get modelCurrent(): boolean { return this.model === this.binding.facts; }
  get headingIndent(): number { return this.indent(); }
  indent(plan?: LayoutPlan): number {
    return (plan?.menu ? plan.menu.parent(this.parentTarget) : this.parentTarget.parent) ? 4 : 2;
  }
  get outputCount(): number { return this.binding.current?.output?.parts?.length ?? 0; }
  get formattedOutput(): boolean { return this.binding.current?.output?.partition === "formatted"; }
  readonly inlineToolOutput = () => this.toolkit.appearance.layout.toolOutputSpacing === "inline";

  private layoutState(geometryOnly = false): string {
    const value = this.binding.appearance;
    const appearance = value ? [this.binding.revision, value.showImages, value.imageWidthCells, value.outputPad].join(":") : "unavailable";
    const { preset, toolRows, layout } = this.toolkit.appearance;
    const style = `${preset}:${toolRows.style}:${toolRows.captionFormat}:${failureEmphasisKey(toolRows.failureEmphasis)}:${layout.blockSpacing}:${layout.toolOutputSpacing}`;
    if (this.activitySource) return `activity:${appearance}:${style}:${
      this.promoted.map(row => row.group ? `${geometryOnly ? "" : row.group.revision}:${row.group.expanded}` : "-").join(",")}`;
    return `${this.binding.layout}:${this.headingIndent}:${this.parentVisible()}:${this.parentTarget.expanded}:${this.sourceRow?.expanded}:${this.outputSection?.expanded}:${appearance}:${style}:${[...this.groups.keys()].map(group => group.expanded).join(",")}`;
  }
  get items(): boolean { return this.supportsItems(); }
  private supportsItems(batch?: CallBatch): boolean {
    if ((batch?.code.get(this.binding)?.host.layout ?? this.binding.layout) === "native") return false;
    if (!this.attached || this.fault || this.binding.historyUnavailable) return false;
    const facts = batch ? this.binding.publication(batch) : this.binding.current;
    return !!facts?.available && this.binding.supported(batch) &&
      (this.toolkit.showScriptSections || facts.hasChildToolActivity || facts.continuation);
  }
  reattach(target: DisclosureTarget, toolkit: ItemToolkit, visible: () => boolean): void {
    const sectionVisibilityChanged = this.toolkit.showScriptSections !== toolkit.showScriptSections;
    this.parentTarget = target; this.toolkit = toolkit; this.parentVisible = visible; this.attached = true;
    for (const row of this.rows.values()) { row.suspend(false); row.reconfigure(sectionVisibilityChanged); }
    for (const row of this.promoted) { row.suspend(false); row.reconfigure(sectionVisibilityChanged); }
    if (this.activitySource && sectionVisibilityChanged && this.binding.layout === "flat") {
      const batch = new CallBatch(() => this.attached);
      this.planScripts(batch, this.activitySource, this.promoted);
      batch.publish();
    }
    for (const sections of this.scriptSections.values()) for (const section of sections) section.reconfigure();
    for (const row of this.outputRows) { row.suspend(false); row.reconfigure(); }
    this.outputSection?.reconfigure();
    this.sourceRow?.reconfigure();
    this.groups.clear(); this.synced = undefined; this.changed();
  }
  changed(): void { this.revision++; if (this.attached) this.toolkit.requestRender(); }
  displayChanged(): void { this.unpaint(); }
  unpaint(): void { this.revision++; }
  observe(input: "args" | "result"): void {
    try { this.binding.observe(input); } catch { this.fault = true; this.releaseRows(); this.changed(); }
  }
  parentLines(width: number, read: () => string[]): string[] {
    if (this.toolkit.measuring()) return read();
    if (this.parentFrame?.width !== width) this.parentFrame = { width, lines: read() };
    return this.parentFrame.lines;
  }
  parentChildren(read: () => Component[]): Component[] { return this.toolkit.measuring() ? read() : this.parentNodes ??= read(); }
  current(width: number): boolean { return this.frame?.width === width && this.frame.revision === this.revision && this.frame.state === this.layoutState(); }

  renderBody(width: number, content: CompletedBody | undefined) {
    if (!content) return;
    const measuring = this.toolkit.measuring();
    // A width-sensitive renderer can change its handler without changing its lines.
    if (measuring && this.frame) this.frame.retry = true;
    const lines = content.render(width, measuring);
    return content.withheld ? undefined : lines;
  }

  paintCurrent(width: number): boolean {
    const frame = this.frame;
    if (frame?.requestKey === undefined) return this.current(width);
    return frame.width === width && frame.requestKey !== null && frame.requestKey === requestStyle(this.toolkit) &&
      this.frame === frame && this.current(width);
  }
  private reusable(width: number): boolean {
    return !!this.frame && !this.frame.retry && this.paintCurrent(width);
  }

  pointerCurrent(width: number): boolean {
    if (!this.activitySource) return this.current(width);
    const frame = this.frame;
    if (!frame || frame.width !== width || frame.revision !== this.revision || frame.geometry !== this.layoutState(true)) return false;
    const visible = this.promotedChildren();
    return frame.children.length === visible.length && frame.children.every((child, index) => child === visible[index]);
  }

  private projectedActivity(admitted: boolean, batch: CallBatch): ActivityPresentation | undefined {
    if (!admitted || !this.attached || this.fault) return;
    try { return this.binding.activityPublication(batch); }
    catch { return; }
  }

  // Only a change to the promoted order or grouping roles requires regrouping.
  samePlacement(admitted: boolean, batch: CallBatch): boolean {
    const before = this.activitySource?.rows, after = this.projectedActivity(admitted, batch)?.rows;
    if (before === after) return true;
    return !!before && !!after && before.length === after.length && before.every((row, index) => {
      const next = after[index]!;
      return row.key === next.key && row.groupingBoundary === next.groupingBoundary &&
        row.summary.toolName === next.summary.toolName && row.summary.operation === next.summary.operation;
    });
  }

  private role(child: ChildPresentation | PromotedChild) {
    return "groupingBoundary" in child && child.groupingBoundary ? GROUP_BARRIER :
      this.toolkit.selectGroup(child.summary.toolName, child.summary.operation);
  }

  planPlacement(admitted: boolean, batch: CallBatch, layout: LayoutPlan) {
    const child = this.original;
    const facts = this.binding.publication(batch);
    if (layout.menu) layout.menu.code.set(this, {
      count: facts?.output?.parts?.length ?? 0, formatted: facts?.output?.partition === "formatted", failed: facts?.outcome?.isError === true,
      receipt: facts?.continuation ? continuationCaption(facts.outcome, facts.stopRequested, facts.output) : undefined,
    });
    if (this.model !== this.binding.facts) {
      this.releaseRows();
      this.model = this.binding.facts;
      this.fault = false;
      this.synced = undefined;
    }
    const activity = this.projectedActivity(admitted, batch);
    if (!activity) {
      if (this.hasNestedToolActivity(batch)) layout.retained.add(child);
      if (this.parentTarget.expanded || this.hasDetailState) layout.details.set(child, this.planItems(batch));
    }
    // A failed read interrupts input, but does not replace live child renderers.
    if (!activity && admitted && this.binding.historyUnavailable && this.promoted.length) {
      if (this.activitySource) batch.stage(() => {
        this.activitySource = undefined;
        for (const row of this.promoted) { row.suspend(true); row.setGroup(undefined, false); }
        this.releaseScriptSections();
        this.unpaint();
      });
      return;
    }
    if (activity === this.activitySource && (activity || !this.promoted.length)) {
      if (activity) {
        layout.promoted.set(child, this.promoted);
        for (const [anchor, sections] of this.scriptSections) layout.sections.set(anchor, sections);
      }
      return;
    }

    const initial = activity ? this.binding.initialFold(batch) : this.binding.initiallyExpanded;
    const prior = this.promoted;
    const reusable = new Map(prior.map(row => [row.foldKey, row]));
    const hidden = !activity && this.binding.tracksActivity
      ? new Map(prior.map(row => [row.foldKey, {expanded: row.expanded, choice: row.choice}])) : undefined;
    let serial = this.rowSerial;
    const promoted = (activity?.rows ?? []).map(fact => {
      const key = fact.key;
      const saved = this.hiddenFolds?.get(key);
      const row = reusable.get(key) ?? new ItemRow(this, serial++, saved?.expanded ?? initial, key);
      if (saved) {
        row.choice.merge(saved.choice);
        row.choice.lastClose = Math.max(saved.choice.lastClose, row.choice.lastClose);
      }
      layout.roles.set(row, this.role(fact));
      layout.menu?.children.set(row, fact);
      if (!this.activitySource && prior.length) batch.stage(() => row.suspend(false));
      batch.stage(row.prepareUpdate(fact));
      reusable.delete(key);
      return row;
    });
    const scripts = this.planScripts(batch, activity, promoted, initial);
    if (activity) {
      layout.promoted.set(child, promoted);
      for (const [anchor, sections] of scripts) layout.sections.set(anchor, sections);
    }
    batch.stage(() => {
      this.hiddenFolds = hidden;
      this.rowSerial = serial;
      this.activitySource = activity;
      this.promoted = promoted;
      for (const row of reusable.values()) row.dispose();
      this.unpaint();
    });
  }

  private releasePromoted(): void {
    this.releaseScriptSections();
    for (const row of this.promoted) row.dispose();
    this.promoted = [];
    this.activitySource = undefined;
  }

  private planScripts(batch: CallBatch, publication: ActivityPresentation | undefined, rows: ItemRow[], initial = this.binding.initiallyExpanded) {
    const sections = new Map<ItemRow, SectionRow[]>();
    const reusable = new Map<symbol, SectionRow>();
    for (const group of this.scriptSections.values()) for (const section of group) reusable.set(section.scriptKey, section);
    if (publication && this.toolkit.showScriptSections) {
      const anchors = new Map(publication.rows.map((fact, index) => [fact.id, rows[index]!]));
      const append = (anchor: ItemRow, script?: ScriptPresentation) => {
        const key = script ? publication.disclosures.key(script.id) : publication.disclosures.root;
        const source = {anchor, publication, key, ...(script ? {script} : {})};
        const previous = reusable.get(key);
        if (previous) {
          batch.stage(() => previous.rebindScript(source));
          reusable.delete(key);
        }
        const section = previous ?? new SectionRow(this, source, this.scriptFolds.get(key) ?? initial);
        batch.layout?.menu?.scripts.set(section, source);
        const existing = sections.get(anchor);
        if (existing) existing.push(section);
        else sections.set(anchor, [section]);
      };
      for (const script of publication.scripts) {
        const anchor = anchors.get(script.after);
        if (anchor) append(anchor, script);
      }
      const last = rows.at(-1);
      const facts = this.binding.publication(batch);
      if (last && (!facts?.continuation || hasNewOutput(facts.output))) append(last);
    }
    batch.stage(() => {
      for (const section of reusable.values()) {
        this.scriptFolds.set(section.scriptKey, section.expanded);
        section.dispose();
      }
      this.scriptSections = sections;
    });
    return sections;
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

  private detailChildren() {
    if (!this.parentVisible() || !this.parentTarget.expanded) return [];
    return this.itemTargets(this.sourceRow, this.ordered, this.outputSection, this.outputRows);
  }

  private itemTargets(source: SectionRow | undefined, ordered: ItemRow[], output: SectionRow | undefined, rows: ItemRow[],
    parent = (row: ItemRow) => row.group, visible = (group: GroupRow) => group.expanded): (ItemRow | SectionRow | GroupRow)[] {
    const children: (ItemRow | SectionRow | GroupRow)[] = source ? [source] : [];
    let last: GroupRow | undefined;
    for (const row of ordered) {
      const group = parent(row);
      if (group && group !== last) children.push(group);
      if (!group || visible(group)) children.push(row);
      last = group;
    }
    if (output) children.push(output);
    if (!output || output.expanded) children.push(...rows);
    return children;
  }

  private retireItem(key: symbol, row: ItemRow) {
    if (this.binding.accepts(key)) this.itemFolds.set(key, {expanded: row.expanded, choice: row.choice});
    row.dispose();
  }

  // The rows and menu positions become visible together at installation.
  private planItems(batch: CallBatch) {
    const facts = this.binding.publication(batch);
    if (!facts || !this.supportsItems(batch)) return [];
    const showSource = this.toolkit.showScriptSections;
    if (this.synced === facts && !!this.sourceRow === showSource) return this.itemTargets(this.sourceRow, this.ordered, this.outputSection, this.outputRows);
    const initial = this.binding.initialFold(batch);
    const source = showSource ? this.sourceRow ?? new SectionRow(this, "source", this.hiddenSource ?? initial) : undefined;
    const prior = this.rows;
    const next = facts.final ? new Map<symbol, ItemRow>() : new Map(prior);
    const previous = new Map<ItemRow, GroupRow | null>();
    const roles = new Map<ItemRow, ToolGroupingRole>();
    let serial = this.rowSerial;
    const ordered = (facts.children ?? []).map(child => {
      const survivor = prior.get(child.key);
      const saved = !survivor ? this.itemFolds.get(child.key) : undefined;
      const row = survivor ?? new ItemRow(this, serial++, saved?.expanded ?? initial);
      if (saved) {
        row.choice.merge(saved.choice);
        row.choice.lastClose = saved.choice.lastClose;
      }
      next.set(child.key, row);
      if (survivor) previous.set(row, row.group ?? null);
      roles.set(row, this.role(child));
      batch.layout?.menu?.children.set(row, child);
      batch.stage(row.prepareUpdate(child));
      return row;
    });
    const runs = [...adjacentRuns(ordered, row => roles.get(row)!)];
    const choices = transferHeaders(runs, previous);
    const groups = new Map<GroupRow, GroupingKey>();
    const groupMembers = new Map<GroupRow, readonly ItemRow[]>();
    const headers = new Map<ItemRow, GroupRow>();
    const open = new Set<GroupRow>();
    for (const [index, {key, members}] of runs.entries()) {
      const {expanded, predecessor, lastClose, foldOrder} = choices[index]!;
      if (members.length < 2) {
        batch.stage(() => { members[0]!.choice.lastClose = lastClose; });
        continue;
      }
      const prior = predecessor && this.groups.get(predecessor) === key ? predecessor : undefined;
      const group: GroupRow = prior ??
        this.toolkit.group(key, this.original, () => this.groupMembers.get(group) ?? [],
          () => this.parentTarget, () => this.headingIndent);
      if (expanded) open.add(group);
      groups.set(group, key);
      groupMembers.set(group, members);
      batch.layout?.menu?.nested.set(group, {members, expanded});
      for (const row of members) headers.set(row, group);
      batch.stage(() => {
        group.initialize(expanded, prior);
        group.lastClose = lastClose;
        group.foldOrder = foldOrder;
      });
    }
    if (batch.layout?.menu) for (const row of ordered) batch.layout.menu.parents.set(row, headers.get(row) ?? this.parentTarget);
    const output = this.planOutput(batch, initial, serial);
    batch.stage(() => {
      if (!source && this.sourceRow) { this.hiddenSource = this.sourceRow.expanded; this.sourceRow.dispose(); }
      if (source) this.hiddenSource = undefined;
      this.sourceRow = source;
      if (facts.final) for (const [key, row] of prior) if (!next.has(key)) this.retireItem(key, row);
      for (const row of ordered) {
        const header = headers.get(row);
        if (row.group?.selectionKey !== header?.selectionKey) row.controlEpoch++;
        row.choice.lastClose = Math.max(row.choice.lastClose, row.group?.lastClose ?? 0);
        row.group = header;
        row.choice.pending = 0;
      }
      this.synced = facts;
      this.rows = next;
      this.ordered = ordered;
      this.groups = groups;
      this.groupMembers = groupMembers;
    });
    return this.itemTargets(source, ordered, output.section, output.rows, row => headers.get(row), header => open.has(header));
  }

  private planOutput(batch: CallBatch, initial: boolean, serial: number) {
    const facts = this.binding.publication(batch)!;
    const output = this.toolkit.showScriptSections || (facts.continuation &&
      (!facts.hasChildToolActivity || facts.stopRequested || facts.outcome?.isError || facts.outcome?.cell === "terminated"))
      ? facts.output : undefined;
    const same = this.outputKey === output?.disclosureKey;
    let folds = this.hiddenOutput?.key === facts.output?.disclosureKey ? this.hiddenOutput : undefined;
    if (!same && this.outputKey && this.outputKey === facts.output?.disclosureKey)
      folds = {key: this.outputKey, header: this.outputSection?.expanded, parts: this.outputRows.map(row => row.expanded)};
    const rows: ItemRow[] = [];
    let section: SectionRow | undefined;
    if (output) {
      if (output.parts && output.parts.length > 1) {
        section = same && this.outputSection || new SectionRow(this, "output", folds?.header ?? initial);
      }
      let texts = 0, images = 0;
      for (const part of output.parts?.length ? output.parts : [output]) {
        const ordinal = rows.length;
        const row = same && this.outputRows[ordinal] || new ItemRow(this, serial++, folds?.parts[ordinal] ?? initial);
        rows.push(row);
        let caption: string | undefined, preview: string | undefined;
        if (section && "kind" in part) {
          if (part.kind === "text") texts++;
          if (part.kind === "image") images++;
          const captions = { text: "Text " + texts, return: "Return value", console: "Console output",
            image: "Image " + images, additional: "Additional output" };
          caption = part.kind === "formatted" ? "Output " + part.printedIndex + "/" + part.printedTotal : captions[part.kind];
          preview = outputPartPreview(output, part);
        }
        batch.stage(row.prepareOutput(part, section, batch.layout, caption, preview));
      }
    }
    batch.stage(() => {
      if (!same) {
        this.outputSection?.dispose();
        for (const row of this.outputRows) row.dispose();
      }
      this.rowSerial = serial;
      this.outputKey = output?.disclosureKey;
      this.outputRows = rows;
      this.outputSection = section;
      this.hiddenOutput = output ? undefined : folds;
    });
    return {section, rows};
  }

  parentOpened(): void {
    if (this.binding.layout !== "items") return;
    try { if (this.items) this.sync(); }
    catch { this.displayFailed(); }
  }
  private sync(): void {
    if (this.synced === this.binding.current && !!this.sourceRow === this.toolkit.showScriptSections) return;
    const batch = new CallBatch(() => this.attached);
    this.planItems(batch);
    batch.publish();
  }

  displayFailed() {
    if (!this.attached || this.fault) return;
    this.fault = true;
    this.frame = undefined;
    this.releaseRows();
    this.toolkit.placementFailed();
    this.changed();
  }
  private prepare(width: number): readonly string[] | undefined {
    try {
      if (this.fault) return;
      if (this.activitySource) return this.paint(width, this.promotedChildren());
      if (!this.items) return;
      if (!this.toolkit.measuring()) {
        if (this.parentTarget.expanded || this.hasDetailState) this.sync();
        this.binding.runtime.admit(this.binding.facts);
        this.parentFrame = undefined; this.parentNodes = undefined;
      }
      syncNativeAppearance(this.original, this.binding.appearance!);
      const lines = this.paint(width, [this.original, ...this.detailChildren()]);
      if (this.items) return lines;
      this.frame = undefined;
    } catch { this.displayFailed(); }
  }
  private paint(width: number, children: Component[]): readonly string[] {
    if (this.toolkit.measuring()) return children.flatMap(child => child.render(width));
    this.sourceBodyLines = undefined; this.sourceSlot = undefined;
    // A deferred host update can invalidate the frame. Resolve it before sampling the revision.
    if (this.binding.deferredCall && children.some(child => child instanceof SectionRow && child.expanded))
      this.binding.materializeCall();
    const revision = this.revision, state = this.layoutState(), geometry = this.activitySource ? this.layoutState(true) : state;
    const paint: DetailPaint = {retry: false};
    const rendered = children.map(child => child instanceof ItemRow || child instanceof SectionRow ? child.prepare(width, paint) : child.render(width));
    this.frame = { ...paint, width, revision, state, geometry, children, lines: rendered.flat(), heights: rendered.map(lines => lines.length) };
    return this.frame.lines;
  }
  renderedLayout(lines: readonly string[]) {
    if (this.frame?.lines === lines) return this.activitySource ? "flat" : "items";
    return undefined;
  }
  get children(): Component[] { return this.frame?.children ?? [this.original]; }
  render(width: number): readonly string[] {
    if (!this.attached) return [];
    this.toolkit.readOrder();
    if (this.reusable(width)) return this.frame!.lines;
    return this.prepare(width) ?? this.original.render(width);
  }
  targets(): readonly DisclosureTarget[] {
    if (this.activitySource) return this.promotedChildren().flatMap<DisclosureTarget>(child =>
      child === this.activityBoundary ? [] : [child as DisclosureTarget & Component]);
    if (!this.items || !this.parentTarget.expanded || !this.parentVisible()) return [];
    try { this.sync(); return this.detailChildren(); }
    catch { this.fault = true; this.releaseRows(); return []; }
  }
  setExpanded(value: boolean, command: ExpansionCommand, selected: () => boolean, assign: () => void): void {
    if (!this.attached) return;
    if (!this.activitySource && this.items) this.sync();
    const recipients = this.activitySource ? [...this.promoted, ...Array.from(this.scriptSections.values()).flat()]
      : this.items ? [this.sourceRow, ...this.ordered, this.outputSection, ...this.outputRows] : [];
    assign();
    for (const recipient of recipients) {
      if (!this.attached || !selected()) break;
      recipient?.setExpanded.forward(value, command);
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
  handleMouse(event: RowMouse) {
    if (!this.attached) return consumeMouse(event);
    if (!this.pointerCurrent(event.width)) { this.toolkit.requestRender(); return consumeMouse(event); }
    return forwardMouse(this.frame!, event);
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
  readonly clock = new DisclosureClock();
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
  retire(parent: NativeToolComponent): void {
    const scope = this.scopes.get(parent);
    if (!scope) return;
    this.scopes.delete(parent);
    scope.dispose();
  }
  prune(parents: ReadonlySet<NativeToolComponent>): void {
    for (const parent of this.scopes.keys()) if (!parents.has(parent)) this.retire(parent);
    this.runtime.retainParents(parents);
  }
  suspend(): void { for (const scope of this.scopes.values()) scope.suspend(); }
  dispose(): void { this.prune(new Set()); }
}
