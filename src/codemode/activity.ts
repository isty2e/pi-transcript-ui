import type { ToolActivity } from "../activity-counts.ts";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../intent.ts";
import { activityRecords, type ActivityRecord, type MatchedTerminal, type ParentOutcome,
  type SavedActivityPreview, type SavedCodeInvocation } from "./model.ts";
import { ChildRetention, inspectChildResult } from "./retained-json.ts";
import { codeRequest, hasSavedCodeResult, invocationKey, isContinuation, readExecDelivery, readRecordedActivity, readSavedCodeInvocation,
  type DeliveredChild, type LateReplies, type RecordedActivity } from "./saved-invocation.ts";
import { continuationCaption, summarizeActivity, type CodeInvocationSummary } from "./summary.ts";
import type { CompletedInput } from "./activity-body.ts";
import { scriptOutput, type ScriptOutput } from "./output.ts";

// Pi's nested-call recorder drops entries beyond this limit.
export const MAX_RECORDED_ACTIVITY = 256;

type NativeInput = CompletedInput & {readonly matched: MatchedTerminal};
type NativeChild = (record: ActivityRecord) => NativeInput | undefined;

interface Observation {
  readonly parent: string;
  readonly name: string;
  args: unknown;
  readonly cwd: string;
  readonly children: RecordedActivity[];
  readonly continuation: string | null | undefined;
  terminal?: {readonly isError: boolean; readonly result?: Record<string, unknown>};
  scope?: {readonly proof: ScopeFacts | undefined};
}

interface Witness extends Observation {
  readonly nativeInput?: NativeInput;
}

/** One execution in start order. A published native delivery can outlive its first projection. */
export class CodeActivityCapture {
  private readonly calls = new Map<string, Observation>();
  private readonly retention = new ChildRetention<string>(id => {
    const call = this.calls.get(id);
    if (call?.terminal) call.terminal = {isError: call.terminal.isError};
  });
  private delivery?: {content: unknown; details: unknown; isError: boolean};
  private publication?: {message: Record<string, unknown>; nested: unknown};
  private closed = false;
  private valid = true;

  constructor(readonly id: string, private readonly nativeChild?: NativeChild) {}

  get publishedNative(): boolean { return !!this.nativeChild && !!this.publication; }

  start(parent: string, id: string, name: string, args: unknown, cwd: string, parameters?: unknown): boolean {
    if (!this.valid || this.closed || this.calls.size >= MAX_RECORDED_ACTIVITY || id === this.id || this.calls.has(id)) {
      this.revoke(); return false;
    }
    // Borrow a direct request until its result tells us whether it opens another script scope.
    const request = parent === this.id && this.nativeChild ? args : this.retention.request(args);
    // Missing is an ordinary call; null records a veto that a later delivery cannot undo.
    const continuation = isRecord(args) && Object.hasOwn(args, "cell_id") ? invocationKey(request, parameters) ?? null : undefined;
    this.calls.set(id, {parent, name, args: request, cwd, children: [], continuation});
    return true;
  }

  end(parent: string, id: string, name: string, result: unknown, isError: boolean): void {
    if (!this.valid || this.closed) return;
    const call = this.calls.get(id);
    if (!call || call.parent !== parent || call.name !== name || call.terminal) { this.revoke(); return; }

    const native = name === "codemode";
    const direct = parent === this.id && this.nativeChild;
    if (direct && !native && !hasSavedCodeResult(result)) {
      call.args = undefined;
      call.terminal = {isError};
      return;
    }

    // Nested scripts and their descendants still need independent, bounded evidence.
    if (direct) call.args = this.retention.request(call.args);
    const retained = call.args !== undefined ? this.retention.result(id, result) : undefined;
    const observed = retained ?? inspectChildResult(result);
    if (direct || native || hasSavedCodeResult(observed)) {
      const key = call.continuation === undefined ? invocationKey(call.args) : call.continuation;
      call.scope = {proof: observed && key !== null ? observedScope(native, {...observed, isError}, call.children, key) : undefined};
    }
    call.terminal = retained ? {isError, result: retained} : {isError};

    const siblings = this.calls.get(parent)?.children;
    if (siblings) siblings.push({record: {ordinal: siblings.length, id, name, status: isError ? "error" : "ok",
      preview: undefined, error: undefined, cost: undefined, durationMs: undefined}, args: undefined});
  }

  finish(result: unknown, isError: boolean): void {
    this.closed = true;
    for (const call of this.calls.values()) {
      if (!call.terminal) { this.revoke(); return; }
      call.children.length = 0;
    }
    if (this.valid && isRecord(result)) this.delivery = {content: result.content, details: result.details, isError};
  }

  publish(message: Record<string, unknown>): void {
    const delivery = this.delivery;
    if (!delivery || message.content !== delivery.content || message.details !== delivery.details ||
        (message.isError === true) !== delivery.isError || this.publication) {
      this.revoke(); return;
    }
    this.publication = {message, nested: message.nestedCalls};
  }

  revoke(): void {
    this.valid = false;
    this.calls.clear();
    delete this.delivery;
    delete this.publication;
  }

  witnesses(source: Record<string, unknown>, ordered: readonly RecordedActivity[]): ReadonlyMap<string, Witness> | undefined {
    if (!this.valid || this.publication?.message !== source || this.publication.nested !== source.nestedCalls ||
        !this.delivery || this.delivery.content !== source.content || this.delivery.details !== source.details ||
        this.delivery.isError !== (source.isError === true) || this.calls.size !== ordered.length) return undefined;

    const witnesses = new Map<string, Witness>();
    const sequence = this.calls.entries();
    for (const {record, args} of ordered) {
      const seen = sequence.next().value;
      if (!seen) return undefined;
      const [id, call] = seen;
      if (id !== record.id || call.name !== record.name || !call.terminal ||
          (call.terminal.isError ? "error" : "ok") !== record.status) return undefined;

      // The same mounted delivery can be read repeatedly. Only direct tools can borrow its current handles.
      const input = call.parent === this.id && !call.scope ? this.nativeChild?.(record) : undefined;
      if (input && hasSavedCodeResult(input.result)) return undefined;
      const request = input ? input.args : call.args;
      if (args && request !== undefined && !isDeepStrictEqual(args, request)) return undefined;
      witnesses.set(id, input ? {...call, nativeInput: input} : call);
    }
    return witnesses;
  }
}

export interface CodeActivityRow extends RecordedActivity {
  readonly groupingBoundary: boolean;
  readonly input: (CompletedInput & {readonly matched?: MatchedTerminal}) | undefined;
  readonly preview: SavedActivityPreview | undefined;
  readonly code: (CodeInvocationSummary & {readonly identified: boolean}) | undefined;
}

export interface CodeActivityScript {
  readonly id: string;
  readonly name: string;
  readonly callPath: readonly number[];
  readonly after: string;
  readonly input: CompletedInput | undefined;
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

function receipt(native: boolean, source: Record<string, unknown>, direct: readonly RecordedActivity[], late?: LateReplies, key?: string): Receipt | undefined {
  const proof = scopeReceipt(native, source, direct, late, key);
  return proof?.continuation?.unfold === false ? undefined : proof;
}

// A retained continuation can prove its own outcome without authorizing replacement by its children.
function scopeReceipt(native: boolean, source: Record<string, unknown>, direct: readonly RecordedActivity[], late?: LateReplies, key?: string): Receipt | undefined {
  if (source.terminate === true) return undefined;
  if (!native) {
    const delivered = readExecDelivery(source, direct, false, late, key);
    if (!delivered) return undefined;
    const {snapshot} = delivered;
    const stop = key?.startsWith("stop:") === true;
    const continuation = isContinuation(key) ? {
      caption: continuationCaption(snapshot.outcome, stop, snapshot.output),
      unfold: !stop && !snapshot.outcome.isError,
    } : undefined;
    return {outcome: snapshot.outcome, continuation, records: direct.map(node => node.record),
      previews: snapshot.previews, deliveries: delivered.deliveredChildren, ...(snapshot.output ? {output: snapshot.output} : {})};
  }

  const details = source.details;
  if (!isRecord(details) || hasSavedCodeResult(source) || details.opaqueOutputs !== undefined ||
      details.opaqueDeliveryId !== undefined || details.opaqueScope !== undefined || details.deliveryPending !== undefined ||
      !Array.isArray(details.calls) ||
      details.calls.length !== direct.length) return undefined;

  const records = activityRecords(details.calls);
  const expected = new Map(direct.map(node => [node.record.id, node.record]));
  if (!records || !records.every(call => {
    const verified = call.id ? expected.get(call.id) : undefined;
    if (!verified || verified.name !== call.name || verified.status !== call.status) return false;
    expected.delete(verified.id);
    return true;
  })) return undefined;

  return {outcome: {isError: source.isError === true, durationMs: undefined},
    records: direct.map(node => node.record), previews: undefined, deliveries: undefined};
}

function observedScope(native: boolean, result: Record<string, unknown>, children: readonly RecordedActivity[], key: string | undefined): ScopeFacts | undefined {
  try {
    if (!native && key === undefined) return undefined;
    const proof = scopeReceipt(native, result, children, undefined, key);
    return proof && {outcome: proof.outcome, records: proof.records, continuation: proof.continuation};
  } catch { return undefined; }
}

function confirmedScope(proof: ScopeFacts | undefined, direct: readonly Node[]): ScopeFacts | undefined {
  if (!proof || proof.records.length !== direct.length) return undefined;
  const expected = new Map(proof.records.map(record => [record.id, record]));
  return direct.every(({record}) => {
    const witness = expected.get(record.id);
    return witness?.name === record.name && witness.status === record.status;
  }) ? proof : undefined;
}

function makeInventory(root: string, ordered: readonly RecordedActivity[], witnessed: ReadonlyMap<string, Witness> | undefined) {
  const byId = new Map<string, Node>(), roots: Node[] = [];
  let consecutive = true;
  for (const item of ordered) {
    const {id, ordinal} = item.record;
    const observed = witnessed?.get(id);
    const separator = id.lastIndexOf("/");
    const parent = observed?.parent ?? id.slice(0, separator);
    const siblings = parent === root ? roots : byId.get(parent)?.children;
    if (!siblings || id === root) return undefined;
    if (!observed) {
      if (separator < 0 || !/^[1-9]\d*$/.test(id.slice(separator + 1))) return undefined;
      if (id !== parent + "/" + (siblings.length + 1)) consecutive = false;
    }

    const node: Node = {...item, observed, last: ordinal, children: []};
    siblings.push(node);
    byId.set(id, node);
  }
  for (const node of [...byId.values()].reverse()) {
    for (const child of node.children) node.last = Math.max(node.last, child.last);
  }
  return {children: roots, consecutive, witnessed: witnessed !== undefined};
}

function activityTree(id: string, source: Record<string, unknown>, capture?: CodeActivityCapture) {
  const inventory = source.nestedCalls;
  if (!isRecord(inventory) || !Array.isArray(inventory.calls) || inventory.calls.length > MAX_RECORDED_ACTIVITY ||
      typeof inventory.complete !== "boolean") return undefined;
  const recorded = readRecordedActivity(inventory.calls);
  if (!recorded?.length || recorded.some(({record}) => record.status === "running")) return undefined;
  const live = capture?.witnesses(source, recorded);

  // Below the recorder's count limit, omitted arguments can be the only missing data.
  const argumentsOmitted = recorded.length < MAX_RECORDED_ACTIVITY && inventory.calls.some(row =>
    isRecord(row) && row.arguments === undefined && typeof row.argumentsBytes === "number" && row.argumentsBytes > 0);
  if (!inventory.complete && !live && !argumentsOmitted) return undefined;
  return makeInventory(id, recorded, live);
}

interface ScopedChild {
  readonly parent: string;
  readonly delivery: DeliveredChild | undefined;
  readonly scope: boolean;
}

export interface SavedActivity {
  readonly snapshot: SavedCodeInvocation | undefined;
  readonly children: ReadonlyMap<ActivityRecord, ScopedChild>;
}

function nestedReceipt(id: string, source: Record<string, unknown>, late?: LateReplies, key?: string) {
  const tree = activityTree(id, source);
  if (!tree?.consecutive || !tree.children.some(child => child.children.length)) return undefined;
  const root = receipt(false, source, tree.children, late, key);
  return root && {root, children: tree.children};
}

/** Validate the delivery without granting a renderer to any of its descendants. */
export function successfulDelivery(id: string, source: Record<string, unknown>, key: string): boolean {
  const direct = readSavedCodeInvocation(source, undefined, key);
  const outcome = direct ? direct.snapshot.outcome : nestedReceipt(id, source, undefined, key)?.root.outcome;
  return outcome?.isError === false;
}

/** Pi records all levels in one list, but each exec only vouches for its immediate calls. */
export function readSavedActivity(id: string, source: Record<string, unknown>, hasLiveEvidence: boolean, late?: LateReplies, key?: string,
  declarations?: ReadonlyMap<string, unknown>): SavedActivity | undefined {
  const direct = readSavedCodeInvocation(source, late, key);
  const linked = new Map<ActivityRecord, ScopedChild>();
  if (direct) {
    for (const record of direct.snapshot.records ?? [])
      linked.set(record, {parent: id, delivery: direct.deliveredChildren.get(record), scope: false});
    return {snapshot: direct.snapshot, children: linked};
  }

  // A multi-level delivery can confirm renderer inputs, but cannot supply a nested card's single list.
  if (!hasLiveEvidence) return undefined;
  const proof = nestedReceipt(id, source, late, key);
  if (!proof) return undefined;
  const {children, root} = proof;

  function collect(parent: string, nodes: readonly Node[], proof: Receipt): void {
    for (const {record, children} of nodes) {
      const delivery = proof.deliveries?.get(record);
      if (!delivery) continue;
      const result = delivery.result;
      const key = children.length > 0 && record.name !== "codemode" && hasSavedCodeResult(result)
        ? invocationKey(delivery.args, declarations?.get(record.name)) : undefined;
      const scope = key !== undefined && isRecord(result) ? receipt(false, result, children, undefined, key) : undefined;
      linked.set(record, {parent, delivery, scope: scope !== undefined});
      if (scope) collect(record.id, children, scope);
    }
  }
  collect(id, children, root);
  return {snapshot: undefined, children: linked};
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
    if (!delivery || (delivery.args !== undefined && !isDeepStrictEqual(delivery.args, observed.args))) return undefined;
    const rendererResult = {content: result.content, ...(result.details === undefined ? {} : {details: result.details})};
    if (!isDeepStrictEqual(delivery.result, rendererResult)) return undefined;
  }

  return {id: record.id, name: record.name, args: observed.args, cwd: observed.cwd,
    result: {...result, isError: terminal.isError, durationMs: record.durationMs}};
}

interface PlacedRow {readonly row: CodeActivityRow; readonly last: number}
interface PlacedActivity {readonly rows: PlacedRow[]; readonly scripts: CodeActivityScript[]}
interface ScopeDelivery {readonly receipt: Receipt; readonly allowRendererInputs: boolean}
type DescribeChild = (child: RecordedActivity, input: CompletedInput | undefined) => ToolActivity | undefined;
type SavedChild = (record: ActivityRecord, delivery: DeliveredChild | undefined) =>
  (CompletedInput & {readonly matched: MatchedTerminal}) | undefined;

function projectScope(outcome: ParentOutcome, children: readonly Node[], delivery: ScopeDelivery | undefined,
  path: readonly number[], declarations: ReadonlyMap<string, unknown> | undefined, describe?: DescribeChild, savedChild?: SavedChild): PlacedActivity | undefined {
  if (outcome.cell === "terminated" || (outcome.cell && path.length > 0) || children.length === 0) return undefined;
  const rows: PlacedRow[] = [], scripts: CodeActivityScript[] = [];
  for (const [index, node] of children.entries()) {
    const {record, args, observed} = node;
    const delivered = delivery?.receipt.deliveries?.get(record);
    // A sealed exec owns its direct results. A revoked match must not fall back to the provisional capture.
    const input = savedChild ? savedChild(record, delivered)
      : delivery?.allowRendererInputs ? rendererInput(node, delivery.receipt) : undefined;
    const result = input?.result ?? observed?.terminal?.result;
    const native = record.name === "codemode";
    const request = args ?? input?.args ?? observed?.args;
    const savedResult = delivered?.result;
    const deliveredResult = input?.result ?? (isRecord(savedResult) ? {...savedResult, isError: record.status === "error"} : undefined);
    const script = native || observed?.scope !== undefined || hasSavedCodeResult(deliveredResult);
    const key = script ? invocationKey(request, declarations?.get(record.name)) : undefined;
    const admitted = native || (key !== undefined && (observed?.continuation === undefined || observed.continuation === key));
    const candidate = admitted && deliveredResult && (native || hasSavedCodeResult(deliveredResult))
      ? scopeReceipt(native, deliveredResult, node.children, undefined, key) : undefined;
    const cellRequest = !native && !key?.startsWith("program:") &&
      (observed?.continuation !== undefined || isRecord(request) && Object.hasOwn(request, "cell_id"));
    const identified = !cellRequest && (native || observed?.scope !== undefined || hasSavedCodeResult(result) || candidate !== undefined);
    const possibleScript = identified ||
      (!result && ((record.name === "exec" || node.children.length > 0) && codeRequest(request, declarations?.get(record.name)) !== undefined));

    // An observation can establish what ran even when an enclosing delivery omitted its result.
    const witnessed = admitted ? confirmedScope(observed?.scope?.proof, node.children) : undefined;
    const deliveredScope = candidate && (!witnessed ||
      (candidate.outcome.isError === witnessed.outcome.isError && candidate.outcome.cell === witnessed.outcome.cell))
      ? candidate : undefined;
    const known = deliveredScope ?? (cellRequest && deliveredResult ? undefined : witnessed);
    const nestedDelivery = deliveredScope && {receipt: deliveredScope, allowRendererInputs: input !== undefined};
    const preview = delivery?.receipt.previews?.get(record);
    const callPath = [...path, index + 1];
    const descendants = known && known.continuation?.unfold !== false &&
      projectScope(known.outcome, node.children, nestedDelivery, callPath, declarations, describe, native ? undefined : savedChild);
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

    const status = known?.outcome.isError ? "error" :
      possibleScript && !known && record.status === "ok" ? "running" : record.status;
    const kinds = known && describe && new Map(node.children.map(child =>
      [child.record.id, describe(child, nestedDelivery?.allowRendererInputs ? rendererInput(child, nestedDelivery.receipt) : undefined)] as const));
    const availableCode = possibleScript || known?.continuation ? {activity: {
      ...summarizeActivity(known?.records, "settled", undefined, child => child.id ? kinds?.get(child.id) : undefined),
      cell: known?.outcome.cell, receipt: known?.continuation?.caption},
      outcome: known?.outcome, identified} : undefined;
    rows.push({last: node.last, row: {
      record: status === record.status ? record : {...record, status},
      args, input, preview,
      groupingBoundary: (possibleScript || cellRequest || !result) && node.children.length > 0,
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

  constructor(children: readonly Node[], activity: PlacedActivity, previous?: ActivityDisclosures) {
    this.root = previous?.root ?? Symbol();
    const calls = new Set(activity.rows.map(({row}) => row.record.id));
    const scripts = new Set(activity.scripts.map(script => script.id));

    const visit = (nodes: readonly Node[], parent: symbol) => {
      for (const {record: {id, name}, children} of nodes) {
        const candidate = previous?.entries.get(id);
        const prior = candidate?.parent === parent && candidate.name === name ? candidate : undefined;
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

  key(id: string): symbol {
    const entry = this.entries.get(id)!;
    return entry.script ?? entry.key;
  }
}

interface ActivityContext {
  readonly describe?: DescribeChild;
  readonly savedChild?: SavedChild | undefined;
  readonly previous?: ActivityDisclosures | undefined;
  readonly late?: LateReplies | undefined;
  readonly key?: string | undefined;
  readonly declarations?: ReadonlyMap<string, unknown> | undefined;
}

export function readCodeActivity(id: string, native: boolean, source: Record<string, unknown>,
  capture: CodeActivityCapture | undefined, {describe, savedChild, previous, late, key, declarations}: ActivityContext = {}): ActivityRevision | undefined {
  const tree = activityTree(id, source, capture);
  if (!tree || (!tree.consecutive && !previous)) return undefined;
  const {children, consecutive} = tree;
  const proof = receipt(native, source, children, late, key);
  if (!proof) return undefined;

  // A gap can leave identifiable siblings, but cannot establish adjacency or supply a renderer.
  const activity = projectScope(proof.outcome, children, {receipt: proof, allowRendererInputs: consecutive}, [], declarations,
    consecutive ? describe : undefined, consecutive ? savedChild : undefined);
  if (!activity) return undefined;
  const disclosures = new ActivityDisclosures(children, activity, previous);
  const publication = consecutive ? {rows: activity.rows.map(({row}) => row), scripts: activity.scripts,
    disclosures, outcome: proof.outcome, output: proof.output} : undefined;
  return {disclosures, publication, witnessed: tree.witnessed};
}
