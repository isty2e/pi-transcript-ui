import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../intent.ts";
import type { ShellReceipt } from "../shell-session-summary.ts";
import type { BodyPresence } from "../tool-metrics.ts";
import { toolDurationMs } from "../tool-duration.ts";
import { reconcileOutput, scriptOutput, type OutputBlock, type OutputDelivery, type OutputPart,
  type OutputWitness, type ScriptOutput } from "./output.ts";
export { scriptOutput } from "./output.ts";
export type { OutputBlock, ScriptOutput } from "./output.ts";

export type ActivityStatus = "running" | "ok" | "error" | "cancelled";
export interface ActivityRecord {
  readonly ordinal: number;
  readonly name: string;
  readonly status: ActivityStatus;
  readonly id: string | undefined;
  readonly preview: string | undefined;
  readonly durationMs: number | undefined;
  readonly error: string | undefined;
  readonly cost: number | undefined;
}

const evidenceBrand = Symbol("codemode-evidence");
const terminalBrand = Symbol("matched-codemode-terminal");
export type EvidenceHandle = Readonly<{ [evidenceBrand]: true }>;
export function evidenceHandle(): EvidenceHandle { return Object.freeze({ [evidenceBrand]: true as const }); }

export interface MatchedTerminal {
  readonly [terminalBrand]: CodemodeFacts;
  readonly id: string;
  readonly name: string;
  readonly request: EvidenceHandle;
  readonly terminal: EvidenceHandle;
}
export type EvidenceCheck = "match" | "unknown" | "withdrawn";
export type RequestCheck = EvidenceCheck | "unmatched";
export interface ChildPermission {
  readonly request: RequestCheck;
  readonly result: EvidenceCheck | "conflict";
}

export function requestInScope(own: RequestCheck, parent: RequestCheck = "match"): RequestCheck {
  if (own === "withdrawn" || parent === "withdrawn") return "withdrawn";
  if (own === "unmatched" || parent === "unmatched") return "unmatched";
  return own === "match" ? parent : own;
}

export interface ChildScope {
  readonly request: RequestCheck;
  readonly linked: boolean;
}

export function childScope(parent: ChildScope, call: Readonly<Invocation>, record: ActivityRecord,
  check: ChildPermission): ChildScope {
  return {request: check.request, linked: parent.linked && !!call.script && compatibleTerminal(record.status, call.isError)};
}

export function childPermission(own: RequestCheck, parent: ChildScope, linked: boolean,
  result: ChildPermission["result"]): ChildPermission {
  return {request: requestInScope(own, parent.request),
    result: result === "match" && !(parent.linked && linked) ? "unknown" : result};
}

export function memberLost(row: ActivityRecord | undefined, name: string, absenceProvesLoss: boolean): boolean {
  return row ? row.name !== name : absenceProvesLoss;
}

export function compatibleTerminal(status: ActivityStatus, isError: boolean | undefined): boolean {
  return status === "running" || (status !== "ok") === isError;
}

interface Invocation {
  readonly parent: string;
  readonly name: string;
  readonly request: EvidenceHandle;
  terminal?: EvidenceHandle;
  isError?: boolean;
  script?: boolean;
}

export interface ParentOutcome {
  readonly isError: boolean;
  readonly durationMs: number | undefined;
  readonly cell?: "continuing" | "terminated";
}

export interface RetainedChildRequest {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly durationMs: number | undefined;
}

/** Preview content is not the tool's renderer result. The request is admitted separately. */
export interface PreviewContent {
  readonly kind: "saved-preview";
  readonly content: readonly OutputBlock[];
  readonly withEmittedImages?: readonly OutputBlock[];
  readonly retainedRequest?: RetainedChildRequest;
}

export interface SavedActivityPreview extends PreviewContent {
  readonly origin: "record" | "scope" | {readonly index: number; readonly id: string};
  readonly body?: BodyPresence;
  readonly providerFailure?: string;
  readonly shellReceipt?: ShellReceipt;
}

export interface SavedCodeInvocation {
  readonly records: readonly ActivityRecord[] | undefined;
  readonly previews: ReadonlyMap<ActivityRecord, SavedActivityPreview>;
  readonly incomplete: boolean;
  readonly output: ScriptOutput | undefined;
  readonly outcome: ParentOutcome;
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// A field already supplied by an ordinary tool belongs to its data. Code
// envelopes and flags added by the delivery still control access.
function deliveryFlag(details: Record<string, unknown>, key: string, original?: Record<string, unknown>) {
  return details[key] !== undefined && (!original || details.codeMode === true || original.codeMode === true || original[key] === undefined);
}

export function restrictedDelivery(details: Record<string, unknown>, original?: Record<string, unknown>) {
  return deliveryFlag(details, "opaqueOutputs", original) || deliveryFlag(details, "opaqueScope", original) ||
    deliveryFlag(details, "opaqueDeliveryId", original);
}

export function deliveryRestriction(details: Record<string, unknown>, original?: Record<string, unknown>) {
  if (restrictedDelivery(details, original)) return "withdrawn";
  if (deliveryFlag(details, "deliveryPending", original) || deliveryFlag(details, "notification", original)) return "pending";
}

export function protectedDelivery(details: Record<string, unknown>, original?: Record<string, unknown>) {
  return deliveryRestriction(details, original) !== undefined;
}

export function nativeDelivery(details: Record<string, unknown>) {
  return details.codeMode !== true && !protectedDelivery(details);
}

function activityId(id: unknown) { return typeof id === "string" && id ? id : undefined; }

function activityStatus(value: unknown): value is ActivityStatus {
  return value === "running" || value === "ok" || value === "error" || value === "cancelled";
}

export function sameMember(expected: ActivityRecord, candidate: unknown, use: "request" | "outcome" = "outcome"): boolean {
  if (!isRecord(candidate) || activityId(candidate.id) !== expected.id || candidate.name !== expected.name) return false;
  return use === "request" ? activityStatus(candidate.status) : candidate.status === expected.status;
}

export type ActivityMetadata = Pick<ActivityRecord, "durationMs" | "error" | "cost">;

// Optional details cannot invalidate the member or another field.
export function activityMetadata(item: Record<string, unknown>): ActivityMetadata {
  const error = field(item, "error");
  return {error: typeof error === "string" ? error : undefined,
    durationMs: nonnegative(field(item, "durationMs")), cost: nonnegative(field(item, "cost"))};
}

function activityRecordAt(item: unknown, ordinal: number): ActivityRecord | undefined {
  if (!isRecord(item)) return undefined;
  const {name, status, id} = item;
  if (typeof name !== "string" || !name || !activityStatus(status)) return undefined;
  const args = field(item, "args");
  return Object.freeze({ordinal, name, status, id: activityId(id),
    preview: typeof args === "string" ? args : undefined, ...activityMetadata(item)});
}

export function activityRecords(value: unknown): readonly ActivityRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records: ActivityRecord[] = [];
  for (const [ordinal, item] of value.entries()) {
    const record = activityRecordAt(item, ordinal);
    if (!record) return undefined;
    records.push(record);
  }
  return Object.freeze(records);
}

const unreadable = Symbol("unreadable delivery field");

function field(source: Record<string, unknown> | undefined, key: string) {
  try { return source?.[key]; } catch { return unreadable; }
}

// Any confirmed failure excludes a late reply, even if another field throws.
export function lateReplyStatus(source: Record<string, unknown> | undefined, details: Record<string, unknown> | undefined) {
  const status = field(details, "status"), failed = field(source, "isError"), error = field(details, "scriptError");
  if (failed === true || status === "terminated" || error !== unreadable && error !== undefined) return "excluded";
  if (failed !== false || error === unreadable || status !== "result" && status !== "yielded") return "unknown";
  return status;
}

export function readDelivery(source: Record<string, unknown> | undefined) {
  const details = field(source, "details");
  const error = field(source, "isError");
  return {details, content: field(source, "content"), isError: error === unreadable ? undefined : error === true};
}

type DeliveryFields = ReturnType<typeof readDelivery>;

function deliveryCheck(body: boolean | undefined, details: boolean | undefined, error: boolean | undefined): EvidenceCheck {
  if (body === false || details === false || error === false) return "withdrawn";
  return body && details && error ? "match" : "unknown";
}

export function compareDelivery(a: DeliveryFields, b: DeliveryFields): EvidenceCheck {
  const same = (x: unknown, y: unknown) => x === unreadable || y === unreadable ? undefined : Object.is(x, y);
  return deliveryCheck(same(a.content, b.content), same(a.details, b.details),
    a.isError === undefined || b.isError === undefined ? undefined : a.isError === b.isError);
}

// The event wrapper can disappear before Pi records the same delivery.
function deliveryField(value: unknown) {
  if (value === unreadable) return undefined;
  if (value !== null && (typeof value === "object" || typeof value === "function")) {
    const seen = new WeakSet([value]);
    return (candidate: unknown) => seen.has(candidate as object);
  }
  return (candidate: unknown) => Object.is(value, candidate);
}

export function terminalDelivery(source: unknown, isError: boolean) {
  if (!isRecord(source)) return undefined;
  const content = deliveryField(field(source, "content")), details = deliveryField(field(source, "details"));
  return {
    compare(body: unknown, metadata: unknown, failed: boolean | undefined): EvidenceCheck {
      return deliveryCheck(body === unreadable ? undefined : content?.(body),
        metadata === unreadable ? undefined : details?.(metadata), failed === undefined ? undefined : failed === isError);
    },
    matches(candidate: Record<string, unknown>): boolean {
      const sample = readDelivery(candidate);
      return this.compare(sample.content, sample.details, sample.isError) === "match";
    },
  };
}
export type TerminalDelivery = NonNullable<ReturnType<typeof terminalDelivery>>;

type ParentRead =
  | {kind: "unknown" | "protected" | "malformed" | "absent"; delivery: EvidenceCheck}
  | {kind: "list"; delivery: EvidenceCheck; records: readonly ActivityRecord[]; final?: {
      outcome: ParentOutcome | undefined; output: ScriptOutput | undefined; resolved: boolean;
    }};

// Nothing in this read can retire a child or spend an output witness.
// A host getter can deliver a newer result before returning its own value.
export function readParent(result: unknown, partial: boolean, witness?: OutputWitness, terminal?: TerminalDelivery,
  sample?: ReturnType<typeof readDelivery>): ParentRead {
  const source = isRecord(result) ? result : undefined;
  const fields = partial ? undefined : sample ?? readDelivery(source);
  const metadata = fields ? fields.details : field(source, "details");
  const delivery = fields && terminal ? terminal.compare(fields.content, metadata, fields.isError) : "unknown";
  if (metadata === unreadable) return {kind: "unknown", delivery};
  const details = isRecord(metadata) ? metadata : undefined;
  let records: readonly ActivityRecord[] | undefined;
  try {
    if (details && !nativeDelivery(details)) return {kind: "protected", delivery};
    const calls = details?.calls;
    records = activityRecords(calls);
    if (!records) return {kind: calls !== undefined || result !== undefined && !partial ? "malformed" : "absent", delivery};
  } catch { return {kind: "unknown", delivery}; }
  if (!fields) return {kind: "list", records, delivery};

  const outcome = fields.isError === undefined ? undefined :
    Object.freeze({isError: fields.isError, durationMs: toolDurationMs(source, false)});
  const raw = fields.content;
  if (raw !== unreadable) try {
    const content = Array.isArray(raw) ? raw.map(block => isRecord(block) ? Object.freeze({...block}) : block) : raw;
    const output = scriptOutput({content, details: {fullOutputPath: details?.fullOutputPath}},
      !terminal || delivery === "match" ? witness : undefined);
    return {kind: "list", records, delivery, final: {outcome, output, resolved: true}};
  } catch { /* The list is independent of unreadable output. */ }
  return {kind: "list", records, delivery, final: {outcome, output: undefined, resolved: false}};
}

/** Progress slots may be refined; revised final lists can reorder or replace calls. */
export class CodemodeFacts {
  private readonly known = new Map<number, ActivityRecord>();
  private readonly resolved = new Set<string>();
  private readonly invocations = new Map<string, Invocation>();
  private readonly checks = new Map<string, ChildPermission>();
  private evidence: ReadonlyMap<string, Invocation> = this.invocations;
  private readonly ambiguous = new Set<string>();
  private captureClosed = false;
  private sealed = false;
  private invalid = false;
  private current: readonly ActivityRecord[] | undefined;
  private currentById = new Map<string, ActivityRecord>();
  private hidden = new Map<string, ActivityRecord>();
  private readonly slotKeys = new WeakMap<ActivityRecord, symbol>();
  private outputValue: OutputDelivery | undefined;
  private outcomeValue: ParentOutcome | undefined;
  private inventory: {incomplete: boolean} | undefined;
  revision = 0;

  constructor(readonly parentId: string, private readonly release?: (handle: EvidenceHandle) => void) {}

  private forget(id: string): boolean {
    const call = this.invocations.get(id);
    if (!call) return false;
    this.invocations.delete(id);
    this.checks.delete(id);
    this.release?.(call.request);
    if (call.terminal) this.release?.(call.terminal);
    return true;
  }

  private clearInvocations(): void {
    for (const id of this.invocations.keys()) this.forget(id);
  }

  draftList(): CodemodeFacts {
    const next = new CodemodeFacts(this.parentId);
    next.copyList(this, "clone");
    next.invalid = this.invalid;
    next.evidence = this.evidence;
    return next;
  }

  // Transfer the prepared list, never a snapshot of the event stream.
  installList(next: CodemodeFacts): void {
    if (next.invalid) { this.fault(); return; }
    this.copyList(next, "take");
    if (next.sealed) this.ambiguous.clear();
    this.revision++;
  }

  private copyList(from: CodemodeFacts, indexes: "clone" | "take") {
    this.current = from.current;
    this.currentById = indexes === "clone" ? new Map(from.currentById) : from.currentById;
    this.hidden = indexes === "clone" ? new Map(from.hidden) : from.hidden;
    this.inventory = from.inventory;
    this.outputValue = from.outputValue;
    this.outcomeValue = from.outcomeValue;
    this.sealed = from.sealed;
    this.captureClosed ||= from.captureClosed;

    for (const id of from.resolved) this.resolved.add(id);
    this.known.clear();
    for (const [index, record] of from.known) this.known.set(index, record);
    for (const record of from.hidden.values()) this.slotKeys.set(record, from.slotKey(record));
    for (const record of from.currentById.values()) this.slotKeys.set(record, from.slotKey(record));
    for (const record of from.current ?? []) if (!from.realId(record)) this.slotKeys.set(record, from.slotKey(record));
  }

  installChecks(next: CodemodeFacts): void {
    if (next.evidence !== this.invocations) return;
    for (const [id, check] of next.checks) if (this.invocations.has(id)) this.checks.set(id, check);
  }

  invocation(id: string, parent: string, name: string): Readonly<Invocation> | undefined {
    const value = this.evidence.get(id);
    return value?.parent === parent && value.name === name ? value : undefined;
  }

  /** A nested exec can verify flat rows without admitting a single list of nested items. */
  sealSaved(saved: Omit<SavedCodeInvocation, "previews"> | undefined,
    members: Iterable<ActivityRecord>, complete: boolean): void {
    const ids = new Map<string, ActivityRecord>();
    for (const record of members) {
      const id = this.realId(record);
      if (!id) continue;
      this.inheritSlot(record, this.currentById.get(id) ?? this.hidden.get(id));
      ids.set(id, record);
    }
    if (complete) {
      this.hidden.clear();
      for (const id of this.invocations.keys()) if (!ids.has(id)) this.forget(id);
    } else {
      // Unlisted children cannot supply inputs, but a truncated recording
      // cannot end the occurrence or release its handles.
      for (const [id, record] of this.currentById) this.hidden.set(id, record);
      for (const id of ids.keys()) this.hidden.delete(id);
    }

    this.currentById = ids;
    this.inventory = saved && {incomplete: saved.incomplete};
    this.current = saved?.records;
    this.outputValue = reconcileOutput(this.outputValue, saved?.output);
    this.outcomeValue = saved?.outcome;
    this.sealed = this.captureClosed = true;
    this.ambiguous.clear();
    this.revision++;
  }

  get hasHiddenCalls() { return this.hidden.size > 0; }
  member(id: string) { return this.currentById.get(id); }
  requestParent(id: string) { return this.evidence.get(id)?.parent; }
  members() { return this.currentById.entries(); }
  get records(): readonly ActivityRecord[] | undefined { return this.current; }
  get hasChildToolActivity(): boolean {
    return this.current?.some(record => {
      // Pi uses this placeholder only for child tools. It does not establish an execution ID.
      if (record.id === `${this.parentId}/?`) return true;
      const id = this.realId(record);
      if (!id) return false;
      // Saved exec membership is checked against traces. Pi's native model operations have a named path segment.
      if (this.inventory || this.evidence.get(id)?.name === record.name) return true;
      const prefix = this.parentId + "/";
      return id.startsWith(prefix) && /^[1-9]\d*$/.test(id.slice(prefix.length));
    }) ?? false;
  }
  get output(): OutputDelivery | undefined { return this.outputValue; }
  get outcome(): ParentOutcome | undefined { return this.outcomeValue; }
  get hasLiveEvidence(): boolean { return this.invocations.size > 0 || this.outputValue?.partition === "observed"; }
  get available(): boolean { return this.inventory !== undefined || this.current !== undefined; }
  get incomplete(): boolean { return this.inventory?.incomplete ?? false; }
  get faulted(): boolean { return this.invalid; }
  get final(): boolean { return this.sealed; }
  realId(record: ActivityRecord): string | undefined {
    return record.id === `${this.parentId}/?` ? undefined : record.id;
  }

  private inheritSlot(record: ActivityRecord, predecessor: ActivityRecord | undefined): void {
    if (predecessor?.name === record.name) this.slotKeys.set(record, this.slotKey(predecessor));
  }

  slotKey(record: ActivityRecord): symbol {
    let key = this.slotKeys.get(record);
    if (!key) {
      key = Symbol();
      this.slotKeys.set(record, key);
    }
    return key;
  }

  start(id: string, name: string, request: EvidenceHandle, parent = this.parentId): boolean {
    if (this.captureClosed || this.ambiguous.has(id)) return false;
    if (this.invocations.has(id)) {
      this.forget(id); this.ambiguous.add(id); this.revision++;
      return false;
    }
    this.revision++;
    this.invocations.set(id, {parent, name, request});
    return true;
  }

  end(id: string, name: string, terminal: EvidenceHandle | undefined, parent = this.parentId, isError = false, script = false): boolean {
    if (this.captureClosed) return false;
    const invocation = this.invocations.get(id);
    if (!invocation || invocation.parent !== parent || invocation.name !== name || invocation.isError !== undefined) return false;
    if (terminal) invocation.terminal = terminal;
    invocation.isError = isError;
    invocation.script = script;
    this.revision++;
    return true;
  }

  pendingRequest(id: string, name?: string): EvidenceHandle | undefined {
    const invocation = this.invocations.get(id);
    return !this.captureClosed && invocation && (name === undefined || invocation.name === name) && invocation.isError === undefined
      ? invocation.request : undefined;
  }

  closeCapture(): void { this.captureClosed = true; }

  discardExecutionEvidence(): void {
    this.closeCapture(); this.clearInvocations(); this.ambiguous.clear();
    this.revision++;
  }

  private fault(): void {
    this.invalid = true; this.captureClosed = true; this.clearInvocations(); this.ambiguous.clear(); this.known.clear();
    this.current = undefined; this.currentById.clear(); this.hidden.clear(); this.outputValue = undefined; this.outcomeValue = undefined;
    this.revision++;
  }

  observe(result: unknown, isPartial: boolean, witness?: OutputWitness): void {
    this.accept(readParent(result, isPartial, witness), isPartial);
  }

  accept(read: ParentRead, isPartial: boolean): void {
    if (this.invalid || (this.sealed && isPartial) || read.kind === "unknown") return;
    if (read.kind !== "list") {
      if (this.current !== undefined || read.kind !== "absent") this.fault();
      else this.revision++;
      return;
    }
    const {records, final} = read;
    // An unchanged list can be read repeatedly. Placeholder folds do not transfer across revisions.
    const unchanged = this.sealed && records.some(record => !this.realId(record)) && isDeepStrictEqual(records, this.current);
    const ids = new Map<string, ActivityRecord>();
    for (const record of records) {
      const previous = this.sealed ? undefined : this.known.get(record.ordinal);
      const id = this.realId(record), priorId = previous && this.realId(previous);
      if (isPartial && (previous && previous.name !== record.name || id && priorId && id !== priorId) || id && ids.has(id)) {
        this.fault(); return;
      }
      if (id) { ids.set(id, record); this.resolved.add(id); }

      const samePosition = previous && (!priorId || id === priorId) && (isPartial || this.known.size === records.length);
      this.inheritSlot(record, unchanged ? this.current?.[record.ordinal] :
        (id && this.currentById.get(id)) || (samePosition ? previous : undefined));
      if (!this.sealed) this.known.set(record.ordinal, priorId && !id ? previous! : record);
    }
    this.current = records;
    this.currentById = ids;
    if (final) {
      this.closeCapture();
      this.sealed = true;
      this.outputValue = reconcileOutput(this.outputValue, final.output);
      this.outcomeValue = final.outcome;
      this.withdrawMissing(this);
      this.known.clear(); this.ambiguous.clear();
    }
    this.revision++;
  }

  selectedRequest(id: string) { return this.checks.get(id)?.request; }

  selectChild(id: string, permission: ChildPermission): void {
    this.checks.set(id, permission);
  }

  // An unidentified native slot can explain an omission only until Pi
  // has assigned that call its real ID in a direct list.
  losses(complete = true) {
    const unresolved = new Set(this.current?.filter(row => !this.realId(row)).map(row => row.name));
    return (id: string, name: string) => memberLost(this.currentById.get(id), name,
      complete && (this.resolved.has(id) || !unresolved.has(name)));
  }

  withdrawMissing(current: CodemodeFacts, complete = true) {
    const lost = current.losses(complete);
    this.retire(lost, current !== this);
    return lost;
  }

  retire(lost: (id: string, name: string) => boolean, clearSlots = true) {
    for (const [id, call] of this.invocations) if (lost(id, call.name)) this.withdrawChild(id);
    if (!clearSlots) return;
    for (const [position, record] of this.known) {
      const id = this.realId(record);
      if (id && lost(id, record.name)) this.known.delete(position);
    }
    for (const records of [this.currentById, this.hidden]) {
      for (const [id, record] of records) if (lost(id, record.name)) {
        records.delete(id);
        this.revision++;
      }
    }
  }

  restrict(id: string, permission: ChildPermission): void {
    if (permission.request === "withdrawn") this.withdrawChild(id);
    else if (permission.result === "withdrawn") this.withdrawTerminal(id);
  }

  suspended(id: string): boolean {
    const check = this.checks.get(id);
    return !!this.evidence.get(id)?.terminal && (check?.request === "unknown" ||
      check?.request === "match" && check.result === "unknown");
  }

  withdrawTerminal(id: string): void {
    const invocation = this.invocations.get(id);
    if (invocation?.terminal) {
      this.release?.(invocation.terminal);
      delete invocation.terminal;
      this.revision++;
    }
  }

  withdrawChild(id: string): void {
    const children = this.invocations.get(id)?.script;
    if (!this.forget(id)) return;
    this.revision++;
    if (children) for (const [child, call] of this.invocations) if (call.parent === id) this.withdrawChild(child);
  }

  private requestFor(record: ActivityRecord) {
    const id = this.realId(record);
    if (this.invalid || !id || this.currentById.get(id)?.name !== record.name) return undefined;
    const invocation = this.evidence.get(id);
    const check = this.checks.get(id);
    return invocation?.name === record.name && (!check || check.request === "match") ? invocation.request : undefined;
  }

  // A draft checks the live owner's evidence handles, not just the child ID.
  verifiedRequest(record: ActivityRecord, owner: CodemodeFacts = this): EvidenceHandle | undefined {
    const request = this.requestFor(record);
    const live = record.id && owner.invocations.get(record.id);
    return owner === this || live && request === live.request ? request : undefined;
  }

  matched(record: ActivityRecord, owner: CodemodeFacts = this): MatchedTerminal | undefined {
    if (this.invalid || !record.id || this.currentById.get(record.id) !== record) return undefined;
    return this.matchedChild(record, owner);
  }

  private authorized(id: string, name: string) {
    const invocation = this.evidence.get(id);
    const check = this.checks.get(id);
    const record = this.currentById.get(id);
    const compatible = record && compatibleTerminal(record.status, invocation?.isError);
    return !this.invalid && compatible && record.name === name && invocation?.name === name &&
      (!check || check.request === "match" && check.result === "match") ? invocation : undefined;
  }

  private terminalFor(id: string, record: ActivityRecord) {
    if (this.currentById.get(id)?.status !== record.status) return;
    return this.authorized(id, record.name);
  }

  matchedChild(record: ActivityRecord, owner: CodemodeFacts = this): MatchedTerminal | undefined {
    const id = this.realId(record);
    if (!id) return;
    const invocation = this.terminalFor(id, record);
    if (!invocation?.terminal) return;
    if (owner !== this) {
      const live = owner.invocations.get(id);
      if (live?.request !== invocation.request || live.terminal !== invocation.terminal) return;
    }
    return Object.freeze({ [terminalBrand]: owner, id, name: record.name, request: invocation.request, terminal: invocation.terminal });
  }

  owns(terminal: MatchedTerminal, selection: CodemodeFacts = this): boolean {
    const selected = selection.authorized(terminal.id, terminal.name);
    return selected?.request === terminal.request && selected.terminal === terminal.terminal && this.holds(terminal);
  }

  holds(terminal: MatchedTerminal): boolean {
    const invocation = this.invocations.get(terminal.id);
    return terminal[terminalBrand] === this && !!invocation &&
      invocation.request === terminal.request && invocation.terminal === terminal.terminal;
  }

  ownsOutput(output: ScriptOutput | OutputPart): boolean {
    return !this.invalid && this.sealed && (this.outputValue === output ||
      ("segments" in output && this.outputValue?.parts?.[output.ordinal] === output));
  }

  retainedEvidence(): ReadonlySet<EvidenceHandle> {
    const handles = new Set<EvidenceHandle>();
    for (const call of this.invocations.values()) { handles.add(call.request); if (call.terminal) handles.add(call.terminal); }
    return handles;
  }

  dispose(): void {
    this.invalid = true; this.captureClosed = true; this.clearInvocations(); this.ambiguous.clear(); this.known.clear();
    this.current = undefined; this.outputValue = undefined; this.outcomeValue = undefined; this.inventory = undefined;
    this.currentById.clear(); this.hidden.clear();
    this.revision++;
  }
}
