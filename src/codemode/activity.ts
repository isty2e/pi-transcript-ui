import { homedir } from "node:os";
import { isRecord } from "../intent.ts";
import { parametersAt, type DeclarationMatch } from "../tool-declarations.ts";
import { fixedScript, nativeScript } from "../schema-capability.ts";
import { readDelivery, terminalDelivery, activityRecords, nativeDelivery, protectedDelivery, compatibleTerminal, memberLost, requestInScope,
  sameMember, type TerminalDelivery, type EvidenceCheck, type CodemodeFacts, type ActivityRecord, type MatchedTerminal, type ParentOutcome,
  type ChildPermission, type RequestCheck, type SavedActivityPreview, type SavedCodeInvocation } from "./model.ts";
import { captureSubmission, type SubmittedRequest, type ReportedResult } from "../tool-summary.ts";
import { ChildRetention, inspectChildResult } from "./retained-json.ts";
import { checkRequest, checkResult, hasSavedCodeResult, invocationKey, isContinuation, MAX_RECORDED_ACTIVITY, recordedAt,
  recordedPreview, retainedRequestFor, traceClaim, tracePayload, tracePreview, independentTraces, execEnvelope, readExecDelivery,
  readRecordedInventory, unaddressedRequest, readSavedCodeInvocation, savedRecording, scriptReceipt, prohibitsAccess, withLateReplies,
  type DeliveredChild, type EarlierTrace, type LateReplies, type RecordedActivity, type SavedInvocationRead, type SavedProof } from "./saved-invocation.ts";
import { captureReport, continuationCaption } from "./summary.ts";
import type { CompletedInput } from "./activity-body.ts";
import { scriptOutput, type ScriptOutput } from "./output.ts";

export { MAX_RECORDED_ACTIVITY };

type NativeInput = CompletedInput & {readonly matched: MatchedTerminal};
type NativeChild = (record: ActivityRecord) => NativeInput | undefined;

export interface ChildStart {
  requiresArguments?: boolean;
  readonly submission: SubmittedRequest;
  readonly key: string | undefined;
  readonly cell: boolean;
}

export function childStart(name: string, args: unknown, cwd: string, parameters: unknown): ChildStart {
  const request = {args, complete: true, source: "live" as const};
  const submission = captureSubmission({toolName: name, parameters, request, pathBase: {cwd, home: homedir()}});
  const cell = isRecord(args) && Object.hasOwn(args, "cell_id");
  const key = cell || isRecord(args) && Object.hasOwn(args, "code") ? invocationKey(args, parameters) : undefined;
  return {submission, key, cell};
}

export function rememberArguments(start: ChildStart, row: RecordedActivity | undefined, check: RequestCheck,
  stage?: (write: () => void) => void) {
  if (!start.requiresArguments && row && (row.args || row.argumentIssue === "invalid") &&
      (check === "match" || check === "unmatched")) stage?.(() => { start.requiresArguments = true; });
}

interface LiveRequest {
  readonly start: ChildStart;
  readonly args: unknown;
}

// A readable row can contradict the request even when its status changed.
export function nativePermission(record: Pick<ActivityRecord, "name">, row: RecordedActivity | undefined,
  request: LiveRequest, isError: boolean | undefined, membership: "known" | "partial" | "unknown", direct = true): ChildPermission {
  let checked: RequestCheck;
  if (row) checked = row.record.name === record.name ? checkRequest(request.start, row, request.args, !direct) : "unknown";
  else if (membership === "unknown") checked = "unknown";
  else if (!request.start.requiresArguments) checked = "match";
  else checked = membership === "known" ? "withdrawn" : "unknown";
  const conflict = row && !compatibleTerminal(row.record.status, isError);
  return {request: checked, result: conflict ? "conflict" : "match"};
}

type NativeAddress = Pick<ActivityRecord, "ordinal" | "id" | "name" | "status">;
export type NativeRecorder = NonNullable<ReturnType<typeof readRecordedInventory>> | "absent";
type ChildCheck = boolean | {loss: "request" | "member"; id: string; direct: boolean};
type ActivityLoss = {loss: "activity"; recorder: NativeRecorder | undefined; child?: ChildCheck};
export type NativeHandoff = ChildCheck | ActivityLoss;

const unreadableRecorder = Symbol("unreadable recorder");

export function readNestedCalls(source: Record<string, unknown> | undefined) {
  try { return source?.nestedCalls; }
  catch { return unreadableRecorder; }
}

// A miss can establish loss, never a new address for this handoff.
export function directSlot(details: unknown, slot: ActivityRecord, owner: CodemodeFacts, use: "request" | "outcome" = "outcome") {
  if (!isRecord(details) || !nativeDelivery(details)) return false;
  const rows = details.calls;
  if (!Array.isArray(rows)) return false;
  const candidate = rows[slot.ordinal], id = owner.realId(slot);
  if (isRecord(candidate) && sameMember(slot, candidate, id ? use : "outcome")) return candidate;
  if (!id) return false;
  const records = activityRecords(rows);
  if (!records) return false;
  const seen = new Set<string>();
  for (const record of records) {
    if (!record.id) return false;
    if (!owner.realId(record)) continue;
    if (seen.has(record.id) || record.id === slot.id && record.name === slot.name) return false;
    seen.add(record.id);
  }
  return "removed";
}

export function recheckDirect(details: unknown, slot: ActivityRecord, owner: CodemodeFacts, use: "request" | "outcome" = "outcome"): ChildCheck {
  if (!slot.id) return false;
  const current = directSlot(details, slot, owner, use);
  return current === "removed" ? {loss: "member", id: slot.id, direct: true} : !!current;
}

function requestAt(nested: unknown, address: NativeAddress | undefined) {
  if (nested === undefined) return "absent";
  if (!isRecord(nested)) return;
  const {calls, complete} = nested;
  if (!Array.isArray(calls) || typeof complete !== "boolean") return;
  const at = address && recordedAt(calls[address.ordinal], address.ordinal, complete, {use: "request", expected: address});
  return at ?? readRecordedInventory({calls, complete});
}

export function recheckNativeRequest(nested: unknown, address: NativeAddress | undefined,
  id: string, name: string, request: LiveRequest, isError: boolean, direct: boolean, use: "request" | "outcome",
  replacement?: NativeRecorder): ChildCheck {
  if (!address && direct && !replacement && !request.start.requiresArguments) {
    const observed = unaddressedRequest(nested, id, name);
    return observed === "withdrawn" ? {loss: "request", id, direct} : observed === "absent" && !request.start.requiresArguments;
  }
  const current = replacement ?? requestAt(nested, address);
  if (!current) return false;
  const row = current === "absent" ? undefined : "byId" in current ? current.byId.get(id) : current;
  const complete = current === "absent" || "byId" in current && current.membershipKnown;
  if (!direct && memberLost(row?.record, name, complete)) return {loss: "member", id, direct};
  const permission = nativePermission({name}, row, request, isError, complete ? "known" : "partial", direct);
  if (permission.request === "withdrawn") return {loss: "request", id, direct};
  if (permission.request !== "match") return false;
  if (!address) return !row;
  if (!row || row.record.ordinal !== address.ordinal) return false;
  return use === "request" || row.record.status === address.status && permission.result === "match";
}

interface Observation {
  readonly ordinal: number;
  readonly parent: string;
  readonly name: string;
  readonly parameters: unknown;
  args: unknown;
  withdrawn?: boolean;
  retired?: true;
  readonly cwd: string;
  readonly children: RecordedActivity[];
  start: ChildStart | undefined;
  readonly local: boolean;
  readonly cell: boolean;
  terminal?: {readonly isError: boolean; readonly result?: Record<string, unknown>; readonly report?: ReportedResult};
  scope?: {readonly proof: ScopeFacts | undefined; receipt?: Receipt};
}

export type LostMember = (id: string, name: string, direct: boolean) => boolean;

interface RequestChecks {
  readonly selected?: CodemodeFacts;
  readonly native?: NativeChild;
  readonly publication?: EvidenceCheck;
  readonly stage?: ((write: () => void) => void) | undefined;
  readonly current?: () => boolean;
}

interface Witness extends Observation {
  readonly check?: RequestCheck;
  readonly nativeInput?: NativeInput;
}

/** One execution in start order. A published native delivery can outlive its first projection. */
export class CodeActivityCapture {
  private readonly calls = new Map<string, Observation>();
  private readonly retention = new ChildRetention<string>(id => {
    const call = this.calls.get(id);
    if (call?.terminal) call.terminal = {isError: call.terminal.isError};
    if (call?.scope) delete call.scope.receipt;
  });
  private delivery: TerminalDelivery | undefined;
  private publication?: {message: Record<string, unknown>; nested: unknown};
  private closed = false;
  private valid = true;

  constructor(readonly id: string, private readonly nativeChild?: NativeChild,
    private readonly withdrawChild?: (id: string) => void) {}

  get terminal() { return this.delivery; }
  get publishedNative(): boolean { return !!this.nativeChild && !!this.publication; }

  ownsLocal(input: CompletedInput): boolean {
    const call = this.calls.get(input.id);
    return !!call?.local && !call.withdrawn && call.start === input.start &&
      !!call.terminal?.report && call.terminal.report === input.report;
  }

  start(parent: string, id: string, name: string, args: unknown, cwd: string, parameters?: unknown, captured?: ChildStart): boolean {
    if (!this.valid || this.closed || this.calls.size >= MAX_RECORDED_ACTIVITY || id === this.id || this.calls.has(id)) {
      this.revoke(); return false;
    }
    // The runtime already owns direct native children and every saved-exec child.
    const local = !captured;
    const request = local ? this.retention.request(args) : args;
    const start = captured ?? (local && request ? childStart(name, request, cwd, parameters) : undefined);
    const cell = start?.cell ?? (isRecord(args) && Object.hasOwn(args, "cell_id"));
    this.calls.set(id, {ordinal: this.calls.size, parent, name, parameters, args: request, cwd, children: [], start, local, cell});
    return true;
  }

  end(parent: string, id: string, name: string, result: unknown, isError: boolean, nativeResult?: Record<string, unknown>): void {
    if (!this.valid || this.closed) return;
    const call = this.calls.get(id);
    if (!call || call.parent !== parent || call.name !== name || call.terminal) { this.revoke(); return; }

    const native = name === "codemode";
    const script = native || hasSavedCodeResult(nativeResult ?? result);
    const retained = call.args === undefined ? undefined : call.local ? this.retention.result(id, result)
      : script && nativeResult ? this.retention.scope(id, nativeResult) : undefined;
    if (script) {
      const observed = retained ?? inspectChildResult(nativeResult ?? result);
      const key = call.start?.key;
      const receipt = observed && (!call.cell || key !== undefined)
        ? observedScope(native, {...observed, isError}, call.children, key, id) : undefined;
      const proof = receipt && {outcome: receipt.outcome, records: receipt.records, continuation: receipt.continuation};
      call.scope = {proof, ...(retained && receipt ? {receipt} : {})};
    }
    call.terminal = call.local && retained ? {isError, result: retained,
      report: captureReport(name, {...retained, isError}, call.start?.submission.replies)} : {isError};

    const siblings = this.calls.get(parent)?.children;
    if (siblings) siblings.push({record: {ordinal: siblings.length, id, name, status: isError ? "error" : "ok",
      preview: undefined, error: undefined, cost: undefined, durationMs: undefined}, args: undefined});
  }

  finish(result: unknown, isError: boolean): TerminalDelivery | undefined {
    const delivery = terminalDelivery(result, isError);
    this.closed = true;
    for (const call of this.calls.values()) {
      if (!call.terminal) { this.revoke(); return delivery; }
      call.children.length = 0;
    }
    if (this.valid) this.delivery = delivery;
    return delivery;
  }

  publish(message: Record<string, unknown>): void {
    const delivery = this.delivery;
    if (!delivery?.matches(message) || this.publication) {
      this.revoke(); return;
    }
    try {
      this.publication = {message, nested: message.nestedCalls};
    } catch { this.revoke(); }
  }

  retire(lost: LostMember) {
    const removed = new Set<string>();
    for (const [id, call] of this.calls) {
      if (!removed.has(call.parent) && !lost(id, call.name, call.parent === this.id)) continue;
      removed.add(id);
      call.retired = true;
      this.withdraw(id, call);
    }
  }

  withdrawRequest(id: string) {
    const call = this.calls.get(id);
    if (!call || call.withdrawn) return;
    const scope = call.scope;
    this.withdraw(id, call);
    if (scope) for (const [childId, child] of this.calls) {
      if (!child.withdrawn && this.calls.get(child.parent)?.withdrawn)
        this.withdraw(childId, child);
    }
  }

  private withdraw(id: string, call: Observation) {
    call.withdrawn = true;
    call.args = call.start = undefined;
    delete call.scope;
    if (call.terminal) call.terminal = {isError: call.terminal.isError};
    this.withdrawChild?.(id);
  }

  revoke(): void {
    this.valid = false;
    this.calls.clear();
    this.delivery = undefined;
    delete this.publication;
  }

  checkPublication(source: Record<string, unknown>, nested: unknown, verifiedInventory: boolean, delivery: EvidenceCheck): EvidenceCheck {
    const published = this.publication;
    if (!published) return "unknown";
    if (published.message !== source || delivery === "withdrawn") return "withdrawn";
    if (nested !== published.nested) return nested === undefined || verifiedInventory ? "withdrawn" : "unknown";
    return delivery;
  }

  recheckPublication(source: Record<string, unknown>, nested: unknown, sample: ReturnType<typeof readDelivery>) {
    const delivery = this.delivery?.compare(sample.content, sample.details, sample.isError) ?? "unknown";
    const unchanged = this.publication?.message === source && this.publication.nested === nested;
    let inventory;
    if (!unchanged || delivery === "withdrawn") {
      try { inventory = readRecordedInventory(nested); }
      catch { inventory = undefined; }
    }
    const publication = this.checkPublication(source, nested, !!inventory, delivery);
    if (publication === "withdrawn") return {loss: "activity", recorder: nested === undefined ? "absent" : inventory} as const;
    // An unreadable terminal alone does not invalidate the direct request.
    return unchanged ? publication : "blocked";
  }

  private published(source: Record<string, unknown>) {
    return this.valid && this.publication?.message === source && this.publication.nested === source.nestedCalls &&
      this.delivery?.matches(source);
  }

  // The recorder lists descendants in start order. Pi's native list includes
  // only the direct members and can put them in a different order.
  permitsNative(source: Record<string, unknown>, id: string, facts: CodemodeFacts, use: "request" | "outcome"): NativeHandoff {
    const sample = readDelivery(source);
    const nested = readNestedCalls(source);
    const publication = this.recheckPublication(source, nested, sample);
    if (publication !== "match") return typeof publication === "object" ? publication : false;
    if (source.terminate === true) return false;
    let current = id;
    let permitted = true;
    while (current !== this.id) {
      const call = this.calls.get(current);
      if (!call?.start || !call.terminal) return false;
      const direct = call.parent === this.id;
      if (direct) {
        const slot = facts.member(current);
        if (!slot) return false;
        const member = recheckDirect(sample.details, slot, facts, use);
        if (typeof member !== "boolean") return member;
        permitted &&= member;
      }
      const address = {ordinal: call.ordinal, id: current, name: call.name, status: call.terminal.isError ? "error" : "ok"} as const;
      const check = recheckNativeRequest(nested, address, current, call.name,
        {start: call.start, args: call.args}, call.terminal.isError, direct, use);
      if (typeof check !== "boolean") return check;
      permitted &&= check;
      current = call.parent;
    }
    return permitted;
  }

  // Apply withdrawals even when order or scope prevents Flat placement.
  reconcileRequests(source: Record<string, unknown>, inventory: NonNullable<ReturnType<typeof readRecordedInventory>>,
    checks: RequestChecks): ReadonlyMap<string, Witness> | undefined {
    const publication = checks.publication ?? (this.published(source) ? "match" : "withdrawn");
    if (publication === "withdrawn") return;

    // Joining the whole sequence is necessary for Flat placement, not for
    // recognizing redaction of one child. Visit parents before dependents.
    let aligned = publication === "match" && this.calls.size === inventory.activities.length;
    const witnesses = new Map<string, Witness>();
    for (const [id, call] of this.calls) {
      const item = inventory.byId.get(id);
      if (!item || item.record.name !== call.name) {
        aligned = false;
        continue;
      }
      const {record} = item;
      if (call.ordinal !== record.ordinal || !call.terminal ||
          (call.terminal.isError ? "error" : "ok") !== record.status) aligned = false;

      const direct = call.parent === this.id && this.nativeChild;
      const selected = (!this.nativeChild || direct) && checks.selected;
      const own = call.withdrawn ? "withdrawn" : selected ? selected.selectedRequest(id) ?? "unknown"
        : call.start ? checkRequest(call.start, item, call.args, !direct) : "unknown";
      const check = requestInScope(own, witnesses.get(call.parent)?.check);
      if (checks.current && !checks.current()) return;
      if (check === "withdrawn") this.withdrawRequest(id);
      else if (!selected && call.start && publication === "match") rememberArguments(call.start, item, own, checks.stage);
      const input = aligned && check === "match" && direct && (!call.scope || call.scope.receipt)
        ? (checks.native ?? direct)(record) : undefined;
      witnesses.set(id, check !== "match" ? {...call, check} : input ? {...call, nativeInput: input} : call);
    }
    return aligned ? witnesses : undefined;
  }
}

export interface CodeActivityRow extends RecordedActivity {
  readonly groupingBoundary: boolean;
  readonly input: (CompletedInput & {readonly matched?: MatchedTerminal}) | undefined;
  readonly preview: SavedActivityPreview | undefined;
  readonly code: {
    readonly outcome: ParentOutcome | undefined;
    readonly identified: boolean;
    readonly receipt: string | undefined;
    readonly members: readonly (RecordedActivity & Pick<CodeActivityRow, "input" | "preview">)[] | undefined;
  } | undefined;
}

export interface CodeActivityScript {
  readonly id: string;
  readonly name: string;
  readonly callPath: readonly number[];
  readonly after: string;
  readonly input: CodeActivityRow["input"];
  readonly preview: SavedActivityPreview | undefined;
  readonly failure: {readonly output: ScriptOutput | undefined; readonly error: string | undefined} | undefined;
}

export interface CodeActivity {
  readonly rows: readonly CodeActivityRow[];
  readonly scripts: readonly CodeActivityScript[];
  readonly disclosures: ActivityDisclosures;
  readonly outcome: ParentOutcome;
  readonly output: ScriptOutput | undefined;
}

export interface ActivityRevision {
  readonly witnessed: boolean;
  readonly disclosures: ActivityDisclosures;
  readonly publication: CodeActivity | undefined;
}

interface Node extends RecordedActivity {
  readonly retired: boolean;
  readonly children: Node[];
  readonly observed: Witness | undefined;
  last: number;
}

interface ScopeFacts {
  readonly outcome: ParentOutcome;
  readonly continuation?: {readonly caption: string; readonly unfold: boolean} | undefined;
  readonly records: readonly RecordedActivity["record"][];
}

interface Receipt extends ScopeFacts {
  readonly previews: ReadonlyMap<ActivityRecord, SavedActivityPreview> | undefined;
  /** Undefined only for a native scope, whose renderer can use matched live events. */
  readonly deliveries: ReadonlyMap<ActivityRecord, DeliveredChild> | undefined;
  readonly output?: ScriptOutput;
}

type SelectedNative = Pick<CodemodeFacts, "records" | "outcome">;

function execScope(envelope: ReturnType<typeof execEnvelope>, direct: readonly RecordedActivity[], summaryParent?: string, late?: LateReplies) {
  if (!envelope) return;
  const delivery = readExecDelivery(envelope, direct, false, late, summaryParent);
  return delivery && execReceipt(delivery, envelope.key);
}

// A retained continuation can prove its own outcome without authorizing replacement by its children.
function scopeReceipt(native: boolean, source: Record<string, unknown>, direct: readonly RecordedActivity[], late?: LateReplies, key?: string,
  summaryParent?: string, selected?: SelectedNative): Receipt | undefined {
  if (!native) return execScope(execEnvelope(source, key), direct, summaryParent, late);
  try { if (source.terminate === true) return undefined; }
  catch { return undefined; }

  if (selected) {
    if (!selected.records || !selected.outcome) return;
    return nativeReceipt(selected.records, selected.outcome.isError, direct);
  }
  const details = source.details;
  if (!isRecord(details) || !nativeDelivery(details)) return;
  const records = activityRecords(details.calls);
  return records && nativeReceipt(records, source.isError === true, direct);
}

function nativeReceipt(records: readonly ActivityRecord[], isError: boolean, direct: readonly RecordedActivity[]): Receipt | undefined {
  if (records.length !== direct.length) return;
  const expected = new Map(direct.map(node => [node.record.id, node.record]));
  if (!records.every(call => {
    const verified = call.id ? expected.get(call.id) : undefined;
    if (!verified || !sameMember(verified, call)) return false;
    expected.delete(verified.id);
    return true;
  })) return undefined;

  return {outcome: {isError, durationMs: undefined},
    records: direct.map(node => node.record), previews: undefined, deliveries: undefined};
}

function continuationState(key: string | undefined, outcome: ParentOutcome) {
  if (!isContinuation(key)) return;
  const stop = key?.startsWith("stop:") === true;
  return {stop, unfold: !stop && !outcome.isError};
}

function execReceipt(delivered: SavedInvocationRead, key: string | undefined): Receipt {
  const {snapshot} = delivered;
  const state = continuationState(key, snapshot.outcome);
  const continuation = state ? {
    caption: continuationCaption(snapshot.outcome, state.stop, snapshot.output),
    unfold: state.unfold,
  } : undefined;
  return {outcome: snapshot.outcome, continuation, records: delivered.direct?.map(node => node.record) ?? [],
    previews: snapshot.previews, deliveries: delivered.deliveredChildren, ...(snapshot.output ? {output: snapshot.output} : {})};
}

function observedScope(native: boolean, result: Record<string, unknown>, children: readonly RecordedActivity[], key: string | undefined, id: string): Receipt | undefined {
  try {
    if (!native && key === undefined) return undefined;
    return scopeReceipt(native, result, children, undefined, key, id);
  } catch { return undefined; }
}

// The delivery was decoded in completion order. The recorder supplies the
// current start-order records. Readdress only after checking the same members.
function confirmedScope(scope: Observation["scope"], direct: readonly Node[]) {
  const proof = scope?.proof;
  if (!proof || proof.records.length !== direct.length) return undefined;
  const expected = new Map(proof.records.map(record => [record.id, record]));
  const previews = new Map<ActivityRecord, SavedActivityPreview>();
  const deliveries = new Map<ActivityRecord, DeliveredChild>();
  for (const {record, retired} of direct) {
    const prior = expected.get(record.id);
    if (!prior || !sameMember(prior, record)) return undefined;
    // The enclosing result still contains the old occurrence’s preview.
    if (retired) continue;
    const preview = scope.receipt?.previews?.get(prior);
    const result = scope.receipt?.deliveries?.get(prior);
    if (preview) previews.set(record, preview);
    if (result) deliveries.set(record, result);
  }
  const receipt = scope.receipt && {...scope.receipt, records: direct.map(node => node.record),
    previews: scope.receipt.previews && previews, deliveries: scope.receipt.deliveries && deliveries};
  return {proof, receipt};
}

function makeInventory(root: string, ordered: readonly RecordedActivity[], witnessed: ReadonlyMap<string, Witness> | undefined) {
  const byId = new Map<string, Node>(), roots: Node[] = [];
  let consecutive = true;
  for (const item of ordered) {
    const {id, ordinal} = item.record;
    const position = witnessed?.get(id);
    const separator = id.lastIndexOf("/");
    const parent = position?.parent ?? id.slice(0, separator);
    const siblings = parent === root ? roots : byId.get(parent)?.children;
    if (!siblings || id === root) return undefined;
    if (!position) {
      if (separator < 0 || !/^[1-9]\d*$/.test(id.slice(separator + 1))) return undefined;
      if (id !== parent + "/" + (siblings.length + 1)) consecutive = false;
    }

    const observed = position?.check && position.check !== "match" ? undefined : position;
    const node: Node = {...item, observed, retired: !!position?.retired, last: ordinal, children: []};
    siblings.push(node);
    byId.set(id, node);
  }
  for (const node of [...byId.values()].reverse()) {
    for (const child of node.children) node.last = Math.max(node.last, child.last);
  }
  return {children: roots, consecutive, witnessed: witnessed !== undefined};
}

function activityTree(id: string, inventory: ReturnType<typeof readRecordedInventory>, live?: ReadonlyMap<string, Witness>) {
  if (!inventory) return undefined;
  const recorded = inventory.activities;
  if (!recorded.length || recorded.length > MAX_RECORDED_ACTIVITY ||
      recorded.some(({record}) => record.status === "running")) return undefined;
  if (!inventory.membershipKnown && !live) return undefined;
  return makeInventory(id, recorded, live);
}

export interface DeliveryAddress {
  readonly parent: DeliveryAddress | undefined;
  readonly record: ActivityRecord;
  readonly origin: SavedActivityPreview["origin"] | undefined;
  readonly scopeKey?: string | undefined;
}

function decisiveScript(record: ActivityRecord, result: Record<string, unknown>) {
  return record.status === "ok" || isRecord(result.details) && result.details.scriptError !== undefined;
}

function savedScopeKey(request: RecordedActivity, result: unknown, declarations: DeclarationMatch) {
  return request.record.name !== "codemode" && hasSavedCodeResult(result)
    ? invocationKey(request.args, parametersAt(declarations, request.record.name)) : undefined;
}

// Reuse the admitted path, not its payload. A moved position needs another
// discovery pass; it is not evidence that the former result was withdrawn.
export function recheckSavedPath(message: Record<string, unknown>, root: Record<string, unknown>,
  address: DeliveryAddress, declarations: DeclarationMatch, preview: boolean,
  permitsScope: (request: RecordedActivity) => boolean) {
  const nested = message.nestedCalls;
  if (!isRecord(nested)) return;
  const {calls: positions, complete} = nested;
  if (!Array.isArray(positions)) return;
  const calls: readonly unknown[] = positions;

  function locate(position: DeliveryAddress): {
    request: RecordedActivity; delivery: DeliveredChild | undefined; preview?: SavedActivityPreview;
  } | undefined {
    const {record, origin, parent} = position;
    let details = root;
    if (parent) {
      const scope = locate(parent);
      const result = scope?.delivery?.result;
      if (!scope || scope.delivery?.unreadable || !isRecord(result) || !parent.scopeKey ||
          !decisiveScript(parent.record, result) || savedScopeKey(scope.request, result, declarations) !== parent.scopeKey ||
          !permitsScope(scope.request)) return;
      const receipt = scriptReceipt(result, parent.scopeKey);
      if (!receipt || continuationState(parent.scopeKey, receipt.outcome)?.unfold === false) return;
      details = receipt.details;
    }
    const request = recordedAt(calls[record.ordinal], record.ordinal, complete, {use: "outcome", expected: record,
      preview: preview && position === address});
    if (!request) return;
    if (origin === "record" && preview && position === address)
      return {request, delivery: undefined, preview: recordedPreview(request)};
    if (!origin || typeof origin !== "object") return;
    const traces = details.traces;
    if (!Array.isArray(traces)) return;
    const claim = traceClaim(traces[origin.index]);
    if (!claim || claim.id !== origin.id || claim.child !== record.id) return;
    if (preview && position === address) {
      const selected = tracePreview(request, claim, origin.index, [], new Set());
      if (selected) return {request, delivery: selected.delivery, preview: selected.preview};
      return;
    }
    const payload = tracePayload(claim, record);
    if (payload && !payload.emittedImages?.length && (!payload.conflict || position === address))
      return {request, delivery: payload.delivery};
  }
  const observed = locate(address);
  if (!observed) return;
  const {request, delivery} = observed;
  const evidence: SavedProof = address.origin === "record" ? {proof: "unknown"} : {proof: "scope", delivery};
  const retained = observed.preview ? observed.preview.retainedRequest : retainedRequestFor(request);
  return {request: checkedRequest(request, retained), evidence, preview: observed.preview};
}

// Absence and a failed copy have different effects on a previously verified request.
function checkedRequest(request: RecordedActivity, retained: SavedActivityPreview["retainedRequest"]): RecordedActivity {
  if (!request.args) return request;
  return retained ? {...request, args: retained.args} : {...request, args: undefined, argumentIssue: "unreadable"};
}

interface ScopedChild {
  readonly evidence: SavedProof;
  readonly parent: string;
  readonly request: RecordedActivity;
  readonly scope: Receipt | undefined;
  readonly scopeKey?: string | undefined;
}

export interface SavedActivity {
  readonly inventory: ReturnType<typeof readRecordedInventory>;
  readonly receipt: Receipt;
  readonly snapshot: SavedCodeInvocation | undefined;
  readonly children: ReadonlyMap<ActivityRecord, ScopedChild>;
  readonly addresses: ReadonlyMap<string, DeliveryAddress>;
}

// A failed display projection does not erase evidence of a lost link.
export function inspectSavedRoot(id: string, source: Record<string, unknown>, key: string,
  recording = savedRecording(source, key), previous?: EarlierTrace) {
  if (!recording) return null;
  let root;
  try { root = readSavedRoot(id, source, key, recording, previous); }
  catch { root = undefined; }
  return {recording, root};
}

export function readSavedRoot(id: string, source: Record<string, unknown>, key: string, recording = savedRecording(source, key),
  previous?: EarlierTrace) {
  if (!recording?.envelope || recording.damaged) return undefined;
  const {inventory} = recording;
  const direct = readSavedCodeInvocation(source, undefined, key, id, recording, previous);
  if (direct) return {inventory, key, delivery: direct, children: undefined};
  const tree = activityTree(id, inventory);
  if (!tree?.consecutive || !tree.children.some(child => child.children.length)) return null;
  const delivery = readExecDelivery(recording.envelope, tree.children, false, undefined, id, previous);
  return delivery ? {inventory, key, delivery, children: tree.children} : null;
}

export type SavedRoot = NonNullable<ReturnType<typeof readSavedRoot>>;
export type SavedInspection = NonNullable<ReturnType<typeof inspectSavedRoot>>;

type Inventory = SavedActivity["inventory"];
type PartialTraces = ReturnType<typeof independentTraces>;

// Walk recorder membership even where the trace path stops. Only a chain of
// complete scopes authorizes use; isolated traces can still prove replacement.
function savedChildren(id: string, inventory: Inventory, declarations: DeclarationMatch,
  nodes: readonly Node[] | undefined, source: {receipt: Receipt} | {recording: SavedInspection["recording"]; owner: CodemodeFacts}) {
  const children = new Map<ActivityRecord, ScopedChild>();
  const addresses = new Map<string, DeliveryAddress>();
  const root = "receipt" in source ? source.receipt : undefined;
  const member = (id: string) => inventory ? inventory.byId.get(id)?.record : "owner" in source ? source.owner.member(id) : undefined;
  const envelope = "recording" in source ? source.recording.envelope : undefined;
  const isolated = envelope && independentTraces(envelope, member);

  function visit(parent: string, request: RecordedActivity, nested: readonly Node[] | undefined,
    receipt: Receipt | undefined, partial?: PartialTraces, prohibited = false): void {
    const {record} = request;
    const preview = receipt?.previews?.get(record);
    const linked = receipt?.deliveries?.get(record);
    const trace = partial?.get(record.id);
    const evidence: SavedProof = prohibited ? {proof: "trace", delivery: undefined}
      : linked || preview?.body === "absent" || preview?.withEmittedImages ? {proof: "scope", delivery: linked}
      : trace ?? {proof: "unknown"};
    const result = (linked ?? trace?.delivery)?.result;
    let scopeKey: string | undefined, scope: Receipt | undefined, traces: PartialTraces | undefined;
    if (nested?.length && isRecord(result)) {
      try {
        scopeKey = savedScopeKey(request, result, declarations);
        prohibited ||= prohibitsAccess(result);
        const inner = !prohibited && execEnvelope(result, scopeKey);
        if (inner) {
          if (linked && !linked.unreadable && !linked.conflict && scopeKey !== undefined && decisiveScript(record, result)) {
            const receipt = execScope(inner, nested, record.id);
            if (receipt?.continuation?.unfold !== false) scope = receipt;
          }
          if (!scope) traces = independentTraces(inner, member);
        }
      } catch { /* The child inventory remains independent of this receipt. */ }
    }
    addresses.set(record.id, {record, origin: preview?.origin, parent: addresses.get(parent), scopeKey});
    const retained = preview ? preview.retainedRequest : retainedRequestFor(request);
    children.set(record, {parent, request: checkedRequest(request, retained), evidence, scope, scopeKey});
    if (nested) for (const child of nested) visit(record.id, child, child.children, scope, traces, prohibited);
  }

  if (nodes) for (const node of nodes) visit(id, node, node.children, root, isolated);
  else for (const row of inventory?.activities ?? []) visit(id, row, undefined, root, isolated);
  return {children, addresses};
}

export function incompleteChildren(owner: CodemodeFacts, inspection: SavedInspection, declarations: DeclarationMatch) {
  const {inventory} = inspection.recording;
  // The previous membership can address a loss, never supply today's arguments.
  const rows = inventory?.activities ?? Array.from(owner.members(), ([id, record]): RecordedActivity => ({
    record: {...record, id}, args: undefined, argumentIssue: "unreadable",
  }));
  const nodes = makeInventory(owner.parentId, rows, undefined)?.children;
  return savedChildren(owner.parentId, inventory, declarations, nodes, {recording: inspection.recording, owner}).children;
}

export function readSavedActivity(id: string, observed: SavedRoot, hasLiveEvidence: boolean, late?: LateReplies,
  declarations?: DeclarationMatch): SavedActivity | undefined {
  const {inventory, key, children} = observed;
  const delivery = withLateReplies(observed.delivery, late);
  const receipt = execReceipt(delivery, key);
  if (children && receipt.continuation?.unfold === false) return;
  const links = savedChildren(id, inventory, declarations, children, {receipt});
  const identified = children?.every(node => !node.children.length || links.children.get(node.record)?.scope ||
    fixedScript(node.record.name, parametersAt(declarations, node.record.name))) ?? true;
  const snapshot = identified ? delivery.snapshot : undefined;
  return snapshot || hasLiveEvidence ? {inventory, receipt, snapshot, ...links} : undefined;
}

function rendererInput(node: Node, proof: Receipt): CodeActivityRow["input"] {
  const {observed, record} = node;
  const terminal = observed?.terminal;
  if (!observed || !terminal) return undefined;
  const deliveries = proof.deliveries;
  if (observed.nativeInput) {
    const input = observed.nativeInput;
    return !deliveries && isRecord(input.args) && input.result.isError === terminal.isError ? input : undefined;
  }

  const result = terminal.result;
  if (!result || !isRecord(observed.args)) return undefined;
  if (deliveries) {
    const delivery = deliveries.get(record);
    if (!delivery) return undefined;
    if (checkResult(delivery, result) !== "match") return undefined;
  }

  return {id: record.id, name: record.name, args: observed.args, cwd: observed.cwd, parameters: observed.parameters,
    start: observed.start, report: terminal.report,
    result: {content: result.content, details: result.details, structuredContent: result.structuredContent,
      isError: terminal.isError, durationMs: record.durationMs}};
}

interface PlacedRow {readonly row: CodeActivityRow; readonly last: number}
interface PlacedActivity {readonly rows: PlacedRow[]; readonly scripts: CodeActivityScript[]}
interface ScopeDelivery {readonly receipt: Receipt; readonly allowRendererInputs: boolean}
type SavedChild = (record: ActivityRecord, delivery: DeliveredChild | undefined) =>
  (CompletedInput & {readonly matched: MatchedTerminal}) | undefined;

function projectScope(outcome: ParentOutcome, children: readonly Node[], delivery: ScopeDelivery | undefined,
  path: readonly number[], declarations: DeclarationMatch, savedChild?: SavedChild, savedActivity?: SavedActivity): PlacedActivity | undefined {
  if (outcome.cell === "terminated" || (outcome.cell && path.length > 0) || children.length === 0) return undefined;
  const link = savedChild;
  const rows: PlacedRow[] = [], scripts: CodeActivityScript[] = [];
  for (const [index, node] of children.entries()) {
    const {record, args, observed} = node;
    const delivered = delivery?.receipt.deliveries?.get(record);
    // A sealed exec owns its direct results. A revoked match must not fall back to the provisional capture.
    const input = link ? link(record, delivered)
      : delivery?.allowRendererInputs ? rendererInput(node, delivery.receipt) : undefined;
    const result = input?.result ?? observed?.terminal?.result;
    const native = record.name === "codemode";
    const request = args ?? input?.args ?? observed?.args;
    const savedResult = delivered?.result;
    const script = native || observed?.scope !== undefined || hasSavedCodeResult(savedResult ?? input?.result);
    const deliveredResult: Record<string, unknown> | undefined = script ? input?.result ?? (isRecord(savedResult) && !delivered?.unreadable
      ? savedResult : undefined) : undefined;
    const saved = parametersAt(declarations, record.name);
    const live = input ? input.parameters : observed?.parameters;
    const parameters = saved === undefined ? live : saved;
    const start = input?.start ?? observed?.start;
    const candidateKey = script ? args !== undefined ? invocationKey(args, parameters) : start?.key : undefined;
    // Neither witness can authorize a request rejected by the other.
    const independent = live !== undefined && live !== parameters;
    const key = candidateKey !== undefined && independent && start?.key !== candidateKey ? undefined : candidateKey;
    const fixed = fixedScript(record.name, parameters) && (!independent || fixedScript(record.name, live));
    const admitted = native ? nativeScript(record.name, parameters, request, true, fixed)
      : fixed && request === undefined || (key !== undefined && (!(observed?.cell || start?.cell) || start?.key === key));
    const linked = savedActivity?.children.get(record);
    const details = deliveredResult?.details;
    const blocked = deliveredResult && (deliveredResult.terminate === true || isRecord(details) &&
      (protectedDelivery(details) || details.trace_truncated === true));
    const checked = admitted && !blocked ? confirmedScope(observed?.scope, node.children) : undefined;
    const witnessed = checked?.proof;
    const decisive = native || !deliveredResult || decisiveScript(record, deliveredResult);
    const candidate = !admitted || blocked || !decisive ? undefined
      : linked?.scope && linked.scopeKey === key ? linked.scope
      : input && observed?.scope ? checked?.receipt
      : deliveredResult && (native || hasSavedCodeResult(deliveredResult))
        ? scopeReceipt(native, deliveredResult, node.children, undefined, key, record.id) : undefined;
    const cellRequest = !native && !key?.startsWith("program:") &&
      (observed?.cell || start?.cell || isRecord(request) && Object.hasOwn(request, "cell_id"));
    const reported: ParentOutcome | undefined = !native && admitted && decisive && deliveredResult
      ? candidate?.outcome ?? scriptReceipt(deliveredResult, key)?.outcome : undefined;
    const identified = native ? admitted : !cellRequest && (fixed || key?.startsWith("program:") === true &&
      (observed?.scope !== undefined || hasSavedCodeResult(result) || reported !== undefined));

    // An observation can establish what ran even when an enclosing delivery omitted its result.
    const deliveredScope = candidate && (!witnessed ||
      (candidate.outcome.isError === witnessed.outcome.isError && candidate.outcome.cell === witnessed.outcome.cell))
      ? candidate : undefined;
    const contrary = reported && witnessed && (reported.cell !== witnessed.outcome.cell ||
      reported.isError && !witnessed.outcome.isError);
    const known = deliveredScope ?? (contrary || cellRequest && deliveredResult ? undefined : witnessed);
    const nestedDelivery = deliveredScope && {receipt: deliveredScope, allowRendererInputs: input !== undefined};
    const preview = delivery?.receipt.previews?.get(record);
    const callPath = [...path, index + 1];
    const descendants = !preview?.providerFailure && known && known.continuation?.unfold !== false &&
      projectScope(known.outcome, node.children, nestedDelivery, callPath, declarations, native ? undefined : link, savedActivity);
    if (known && descendants) {
      rows.push(...descendants.rows);
      scripts.push(...descendants.scripts);
      const failure = known.outcome.isError
        ? {output: deliveredScope?.output ?? (input && deliveredScope ? scriptOutput(input.result) : undefined), error: record.error}
        : undefined;
      if (input || preview || failure) scripts.push({
        id: record.id, name: record.name, callPath, after: descendants.rows.at(-1)!.row.record.id, input, preview, failure,
      });
      continue;
    }

    const members = known && !linked?.scope ? node.children.map(child => ({
      record: child.record, args: child.args, preview: nestedDelivery?.receipt.previews?.get(child.record),
      input: nestedDelivery?.allowRendererInputs ? rendererInput(child, nestedDelivery.receipt) : undefined,
    })) : undefined;
    const availableCode = identified || known?.continuation ? {
      members, receipt: known?.continuation?.caption, outcome: known?.outcome ?? reported, identified,
    } : undefined;
    rows.push({last: node.last, row: {
      record,
      args, input, preview,
      groupingBoundary: node.children.length > 0,
      code: availableCode,
    }});
  }

  // A retained row occupies the span of its unpromoted descendants. Transparent scopes do not occupy a row.
  rows.sort((left, right) => left.row.record.ordinal - right.row.record.ordinal);
  for (let index = 1; index < rows.length; index++) {
    if (rows[index - 1]!.last >= rows[index]!.row.record.ordinal) return undefined;
  }
  return {rows, scripts};
}

// Compare adjacent verified inventories, independently of renderer evidence or the last painted rows.
class ActivityDisclosures {
  readonly root: symbol;
  private readonly entries = new Map<string, {name: string; parent: symbol; key: symbol; call: boolean; script?: symbol}>();
  private readonly retired = new Set<symbol>();

  constructor(children: readonly Node[], activity: PlacedActivity, previous?: ActivityDisclosures) {
    this.root = previous?.root ?? Symbol();
    const calls = new Set(activity.rows.map(({row}) => row.record.id));
    const scripts = new Set(activity.scripts.map(script => script.id));

    const visit = (nodes: readonly Node[], parent: symbol) => {
      for (const {record: {id, name}, children} of nodes) {
        const candidate = previous?.entries.get(id);
        const prior = candidate?.parent === parent && candidate.name === name && !previous?.retired.has(candidate.key) ? candidate : undefined;
        const call = calls.has(id);
        const key = prior?.call === call ? prior.key : Symbol();

        // The enclosing scope can survive even if its optional Script details disappear.
        const script = scripts.has(id) ? prior?.script ?? Symbol() : undefined;
        this.entries.set(id, {name, parent, key, call, ...(script ? {script} : {})});
        if (!call) visit(children, key);
      }
    };
    visit(children, this.root);
  }

  retire(lost: LostMember, retire: (key: symbol) => void) {
    for (const [id, entry] of this.entries) {
      if (!this.retired.has(entry.parent) && !lost(id, entry.name, entry.parent === this.root)) continue;
      this.retired.add(entry.key);
      retire(entry.key);
      if (entry.script) retire(entry.script);
    }
  }

  key(id: string): symbol {
    const entry = this.entries.get(id)!;
    return entry.script ?? entry.key;
  }
}

interface ActivityContext {
  readonly saved?: SavedActivity | undefined;
  readonly selectedNative?: SelectedNative;
  readonly inventory: ReturnType<typeof readRecordedInventory>;
  readonly witnesses: ReadonlyMap<string, Witness> | undefined;
  readonly savedChild?: SavedChild | undefined;
  readonly previous?: ActivityDisclosures | undefined;
  readonly late?: LateReplies | undefined;
  readonly key?: string | undefined;
  readonly declarations: DeclarationMatch;
}

export function projectActivity(id: string, native: boolean, source: Record<string, unknown>, context: ActivityContext): ActivityRevision | undefined {
  const {savedChild, previous, late, key, declarations, saved, inventory, witnesses} = context;
  const tree = activityTree(id, inventory, witnesses);
  if (!tree || (!tree.consecutive && !previous)) return undefined;
  const {children, consecutive} = tree;
  const proof = saved?.receipt ?? scopeReceipt(native, source, children, late, key, consecutive ? id : undefined, context.selectedNative);
  if (!proof || proof.continuation?.unfold === false || saved && (proof.records.length !== children.length ||
      children.some((node, i) => node.record !== proof.records[i]))) return undefined;

  // A gap can leave identifiable siblings, but cannot establish adjacency or supply a renderer.
  const activity = projectScope(proof.outcome, children, {receipt: proof, allowRendererInputs: consecutive}, [], declarations,
    consecutive ? savedChild : undefined, saved);
  if (!activity) return undefined;
  const disclosures = new ActivityDisclosures(children, activity, previous);
  const publication = consecutive ? {rows: activity.rows.map(({row}) => row), scripts: activity.scripts,
    disclosures, outcome: proof.outcome, output: proof.output} : undefined;
  return {disclosures, publication, witnessed: tree.witnessed};
}
