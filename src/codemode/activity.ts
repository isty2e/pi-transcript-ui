import type { ToolActivity } from "../activity-counts.js";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../intent.js";
import { activityRecords, type ActivityRecord, type ParentOutcome, type SavedActivityPreview } from "./model.js";
import { retainJson, RETAINED_CHILD_BYTES } from "./retained-json.js";
import { codeRequest, hasSavedCodeResult, isExecCodeRequest, readExecDelivery, readRecordedActivity, type RecordedActivity } from "./saved-invocation.js";
import { summarizeActivity, type CodeInvocationSummary } from "./summary.js";
import type { CompletedInput } from "./activity-body.js";
import type { ScriptOutput } from "./output.js";

// Pi's nested-call recorder drops entries beyond this limit.
export const MAX_RECORDED_ACTIVITY = 256;

interface Observation {
  readonly parent: string;
  readonly name: string;
  readonly args: unknown;
  readonly cwd: string;
  readonly children: RecordedActivity[];
  terminal?: {readonly isError: boolean; readonly result: Record<string, unknown> | undefined};
  scope?: {readonly proof: Receipt | undefined};
}

/** Mutable only while one model-issued call owns the nested events. */
export class CodeActivityCapture {
  private readonly calls = new Map<string, Observation>();
  private readonly budget = {bytes: RETAINED_CHILD_BYTES};
  private delivery?: {content: unknown; details: unknown; isError: boolean};
  private publication?: {message: Record<string, unknown>; nested: unknown};
  private closed = false;
  private valid = true;

  constructor(readonly id: string) {}

  start(parent: string, id: string, name: string, args: unknown, cwd: string): boolean {
    if (!this.valid || this.closed || this.calls.size >= MAX_RECORDED_ACTIVITY || id === this.id || this.calls.has(id)) {
      this.revoke(); return false;
    }
    this.calls.set(id, {parent, name, args: retainJson(args, this.budget), cwd, children: []});
    return true;
  }

  end(parent: string, id: string, name: string, result: unknown, isError: boolean): void {
    if (!this.valid || this.closed) return;
    const call = this.calls.get(id);
    if (!call || call.parent !== parent || call.name !== name || call.terminal) { this.revoke(); return; }
    try {
      if (isRecord(result) && (name === "codemode" || hasSavedCodeResult(result))) {
        const native = name === "codemode";
        const proof = receipt(native, {...result, isError}, call.children);
        // Keep the terminal scope proof even when its renderer input exceeds the payload budget.
        call.scope = {proof: proof && {outcome: proof.outcome, records: proof.records,
          previews: undefined, deliveries: native ? undefined : new Map()}};
      }
    } catch { /* Unreadable scope evidence must not affect the tool. */ }
    const retained = retainJson(result, this.budget);
    call.terminal = {isError, result: isRecord(retained) ? retained : undefined};
    const siblings = this.calls.get(parent)?.children;
    if (siblings) siblings.push({record: {ordinal: siblings.length, id, name, status: isError ? "error" : "ok",
      preview: undefined, error: undefined, cost: undefined, durationMs: undefined}, args: undefined});
  }

  finish(result: unknown, isError: boolean): void {
    this.closed = true;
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

  witnesses(source: Record<string, unknown>, ordered: readonly RecordedActivity[]): ReadonlyMap<string, Observation> | undefined {
    if (!this.valid || this.publication?.message !== source || this.publication.nested !== source.nestedCalls ||
        !this.delivery || this.delivery.content !== source.content || this.delivery.details !== source.details ||
        this.delivery.isError !== (source.isError === true) || this.calls.size !== ordered.length) return undefined;

    const sequence = this.calls.entries();
    for (const {record, args} of ordered) {
      const seen = sequence.next().value;
      if (!seen) return undefined;
      const [id, call] = seen;
      if (id !== record.id || call.name !== record.name || !call.terminal ||
          (call.terminal.isError ? "error" : "ok") !== record.status ||
          (args && call.args !== undefined && !isDeepStrictEqual(args, call.args))) return undefined;
    }
    return this.calls;
  }
}

export interface CodeActivityRow extends RecordedActivity {
  readonly groupingBoundary: boolean;
  readonly input: CompletedInput | undefined;
  readonly preview: SavedActivityPreview | undefined;
  readonly code: (CodeInvocationSummary & {readonly identified: boolean}) | undefined;
}

export interface CodeActivityScript {
  readonly id: string;
  readonly after: string;
  readonly input: CompletedInput | undefined;
  readonly preview: SavedActivityPreview | undefined;
}

export interface CodeActivity {
  readonly rows: readonly CodeActivityRow[];
  readonly scripts: readonly CodeActivityScript[];
  readonly output: ScriptOutput | undefined;
}

interface Node extends RecordedActivity {
  readonly children: Node[];
  readonly observed: Observation | undefined;
  last: number;
}

interface Receipt {
  readonly outcome: ParentOutcome;
  readonly records: readonly RecordedActivity["record"][];
  readonly previews: ReadonlyMap<ActivityRecord, SavedActivityPreview> | undefined;
  /** Undefined only for a native scope, whose renderer can use matched live events. */
  readonly deliveries: ReadonlyMap<ActivityRecord, {readonly args: unknown; readonly result: unknown}> | undefined;
  readonly output?: ScriptOutput;
}

function receipt(native: boolean, source: Record<string, unknown>, direct: readonly RecordedActivity[]): Receipt | undefined {
  if (source.terminate === true) return undefined;
  if (!native) {
    const delivered = readExecDelivery(source, direct, false, MAX_RECORDED_ACTIVITY);
    if (!delivered) return undefined;
    const {snapshot} = delivered;
    return {outcome: snapshot.outcome, records: direct.map(node => node.record),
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

function confirmedScope(proof: Receipt | undefined, direct: readonly Node[]): Receipt | undefined {
  if (!proof || proof.records.length !== direct.length) return undefined;
  const expected = new Map(proof.records.map(record => [record.id, record]));
  return direct.every(({record}) => {
    const witness = expected.get(record.id);
    return witness?.name === record.name && witness.status === record.status;
  }) ? proof : undefined;
}

function makeInventory(root: string, ordered: readonly RecordedActivity[], witnessed: ReadonlyMap<string, Observation> | undefined) {
  const byId = new Map<string, Node>(), roots: Node[] = [], nextIndex = new Map<string, number>();
  for (const item of ordered) {
    const {id, ordinal} = item.record;
    const observed = witnessed?.get(id);
    const separator = id.lastIndexOf("/");
    const parent = observed?.parent ?? id.slice(0, separator);
    if (!observed) {
      const next = (nextIndex.get(parent) ?? 0) + 1;
      if (separator < 0 || id !== parent + "/" + next) return undefined;
      nextIndex.set(parent, next);
    }

    const siblings = parent === root ? roots : byId.get(parent)?.children;
    if (!siblings || id === root) return undefined;
    const node: Node = {...item, observed, last: ordinal, children: []};
    siblings.push(node);
    byId.set(id, node);
  }
  for (const node of [...byId.values()].reverse()) {
    for (const child of node.children) node.last = Math.max(node.last, child.last);
  }
  return roots;
}

function rendererInput(node: Node, proof: Receipt): CompletedInput | undefined {
  const {observed, record} = node;
  const terminal = observed?.terminal, result = terminal?.result;
  if (!observed || !isRecord(observed.args) || !terminal || !result) return undefined;
  const deliveries = proof.deliveries;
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
type DescribeChild = (child: RecordedActivity, input: CompletedInput | undefined) => ToolActivity | undefined;

function projectScope(proof: Receipt, children: readonly Node[], bodies: boolean, describe?: DescribeChild): PlacedActivity | undefined {
  if (proof.outcome.isError || proof.outcome.cell || children.length === 0) return undefined;
  const rows: PlacedRow[] = [], scripts: CodeActivityScript[] = [];
  for (const node of children) {
    const {record, args, observed} = node;
    const terminal = observed?.terminal, result = terminal?.result;
    const input = bodies ? rendererInput(node, proof) : undefined;
    const native = record.name === "codemode";
    const request = args ?? observed?.args;
    const identified = native || observed?.scope !== undefined || hasSavedCodeResult(result);
    const possibleScript = identified ||
      (!result && (isExecCodeRequest(record.name, request) || node.children.length > 0 && codeRequest(request) !== undefined));
    const known = identified && result ? receipt(native, {...result, isError: terminal?.isError}, node.children)
      : confirmedScope(observed?.scope?.proof, node.children);
    const preview = bodies ? proof.previews?.get(record) : undefined;
    const descendants = known && projectScope(known, node.children, input !== undefined, describe);
    if (descendants) {
      rows.push(...descendants.rows);
      scripts.push(...descendants.scripts);
      if (input || preview) scripts.push({id: record.id, after: descendants.rows.at(-1)!.row.record.id, input, preview});
      continue;
    }

    const status = known?.outcome.isError ? "error" :
      possibleScript && !known && record.status === "ok" ? "running" : record.status;
    const kinds = known && describe && new Map(node.children.map(child =>
      [child.record.id, describe(child, input ? rendererInput(child, known) : undefined)] as const));
    const availableCode = possibleScript ? {activity: {
      ...summarizeActivity(known?.records, "settled", undefined, child => child.id ? kinds?.get(child.id) : undefined),
      cell: known?.outcome.cell},
      outcome: known?.outcome, identified} : undefined;
    rows.push({last: node.last, row: {
      record: status === record.status ? record : {...record, status},
      args, input, preview,
      groupingBoundary: (possibleScript || !result) && node.children.length > 0,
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

export function readCodeActivity(id: string, native: boolean, source: Record<string, unknown>,
  capture: CodeActivityCapture | undefined, describe?: DescribeChild): CodeActivity | undefined {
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

  const children = makeInventory(id, recorded, live);
  const proof = children && receipt(native, source, children);
  const activity = proof && projectScope(proof, children, true, describe);
  if (!activity) return undefined;
  return {rows: activity.rows.map(({row}) => row), scripts: activity.scripts,
    output: proof?.output};
}
