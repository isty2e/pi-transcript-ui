import { isDeepStrictEqual } from "node:util";
import { inspectTraceResult, retainJson, RETAINED_CHILD_BYTES } from "./retained-json.ts";
import { savedShellReceipt } from "../shell-session-summary.ts";
import { isRecord } from "../intent.ts";
import { activeControls, type Control } from "../control-options.ts";
import { declarationControls } from "../tool-declarations.ts";
import { controlObject, effectiveOptions } from "../schema-capability.ts";
import type { BodyPresence } from "../tool-metrics.ts";
import { readToolDuration } from "../tool-duration.ts";
import { deliveryRestriction, restrictedDelivery, childPermission, type ChildScope, type ChildPermission, type RequestCheck, type EvidenceCheck,
  type ActivityRecord, type SavedActivityPreview, type SavedCodeInvocation } from "./model.ts";
import type { OutputBlock } from "./output.ts";

export interface DeliveredChild {
  readonly unreadable?: boolean;
  readonly conflict?: boolean;
  readonly result: unknown;
}
export interface SavedInvocationRead {
  readonly traces: readonly NonNullable<ReturnType<typeof traceClaim>>[];
  readonly gap?: {
    readonly cellId: unknown;
    readonly pending: ReadonlyMap<string, Record<string, unknown>>;
    readonly missing: readonly RecordedActivity[];
  };
  readonly snapshot: SavedCodeInvocation;
  readonly deliveredChildren: ReadonlyMap<ActivityRecord, DeliveredChild>;
  readonly direct: readonly RecordedActivity[] | undefined;
}
export interface RecordedActivity {
  readonly argumentIssue?: "invalid" | "unreadable";
  readonly omittedBytes?: number | undefined;
  readonly record: ActivityRecord & {readonly id: string};
  readonly args: Record<string, unknown> | undefined;
}

export function requestDeleted(row: Omit<RecordedActivity, "record">) {
  return row.args === undefined && row.omittedBytes === undefined && !row.argumentIssue;
}

// An accounted omission can preserve an independent request, never replace one already recorded.
export function checkRequest(start: {requiresArguments?: boolean}, delivery: Pick<RecordedActivity, "args" | "omittedBytes" | "argumentIssue">,
  captured: unknown, bounded: boolean): RequestCheck {
  if (delivery.argumentIssue === "unreadable") return "unknown";
  if (delivery.argumentIssue === "invalid") return "unmatched";
  if (delivery.args === undefined) {
    if (requestDeleted(delivery)) return "withdrawn";
    return start.requiresArguments ? "unmatched" : "match";
  }
  try {
    const args = bounded ? retainJson(delivery.args, {bytes: RETAINED_CHILD_BYTES}) : delivery.args;
    if (!args) return "unknown";
    return isDeepStrictEqual(args, captured) ? "match" : "unmatched";
  } catch { return "unknown"; }
}

// The trace copy preserves unreadable fields as own undefined entries. Neither
// they nor a clipping marker can hide a change in another field.
function clippedObject(value: Record<string, unknown>) {
  return value.trace_truncated === true || value.trace_truncated === undefined && Object.hasOwn(value, "trace_truncated");
}

function compareTraceValue(current: unknown, live: unknown): EvidenceCheck {
  if (Object.is(current, live)) return "match";
  if (!current || typeof current !== "object" || !live || typeof live !== "object" ||
      Array.isArray(current) !== Array.isArray(live)) return "withdrawn";
  const clipped = isRecord(current) && clippedObject(current);
  const missing = Object.keys(live).some(key => !Object.hasOwn(current, key));
  if (missing && !clipped) return "withdrawn";
  let incomplete = missing;
  for (const key of Object.keys(current)) {
    const field = Reflect.get(current, key);
    if (field === undefined) { incomplete = true; continue; }
    if (clipped && key === "trace_truncated") {
      if (current.codeMode === true || !isRecord(live) || live.trace_truncated !== true) incomplete = true;
      continue;
    }
    if (!Object.hasOwn(live, key)) return "withdrawn";
    const check = compareTraceValue(field, Reflect.get(live, key));
    if (check === "withdrawn") return check;
    if (check === "unknown") incomplete = true;
  }
  return incomplete ? "unknown" : "match";
}

const resultFields = ["content", "details", "structuredContent"];

export function checkResult(delivery: DeliveredChild | undefined, observed: Record<string, unknown>): ChildPermission["result"] {
  if (!delivery) return "withdrawn";
  const value = inspectTraceResult(delivery.result);
  if (!value) return "unknown";
  const clipped = clippedObject(value);
  let incomplete = clipped || !!delivery.unreadable;
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) incomplete = true;
    else if (!resultFields.includes(key) && !(clipped && key === "trace_truncated")) return "withdrawn";
  }
  for (const key of resultFields) {
    let current = value[key];
    const original = observed[key];
    if (current === undefined && (clipped || Object.hasOwn(value, key))) continue;
    if (key === "content" && delivery.unreadable) {
      if (!Array.isArray(current)) continue;
      current = current.map(block => deliveredBlock(block) ? block : undefined);
    }
    if (key === "details" && isRecord(current)) {
      const prior = isRecord(original) ? original : undefined;
      const restriction = deliveryRestriction(current, prior);
      if (restriction) {
        if (restriction === "withdrawn") return "withdrawn";
        incomplete = true;
        continue;
      }
    }
    if (key === "structuredContent" && current === undefined && repeatsContent(observed.content, original)) continue;
    const check = compareTraceValue(current, original);
    if (check === "withdrawn") return check;
    if (check === "unknown") incomplete = true;
  }
  if (incomplete) return "unknown";
  return delivery.conflict ? "conflict" : "match";
}

// An isolated trace can disprove a result but cannot authorize a body.
export type SavedProof =
  | {readonly proof: "scope" | "trace"; readonly delivery: DeliveredChild | undefined}
  | {readonly proof: "unknown"};

export function savedPermission(source: SavedProof, held: Record<string, unknown> | undefined,
  own: RequestCheck, parent: ChildScope): ChildPermission {
  const value = held && source.proof !== "unknown" ? checkResult(source.delivery, held) : "unknown";
  return childPermission(own, parent, source.proof === "scope", value);
}

// Pi's read result repeats the text or the image and its note. Only an exact
// duplicate can disappear from a trace without narrowing what was delivered.
function repeatsContent(content: unknown, report: unknown): boolean {
  if (!Array.isArray(content)) return false;
  const [note, image] = content;
  if (note?.type !== "text" || typeof note.text !== "string") return false;
  if (content.length === 1) return report === note.text;
  return content.length === 2 && image?.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string" &&
    isDeepStrictEqual(report, {type: "image", data: image.data, mimeType: image.mimeType, note: note.text});
}

const programControls = new Map<string, Control>([["code", "string"]]);

function codeRequest(args: unknown, parameters?: unknown): string | undefined {
  if (!isRecord(args) || typeof args.code !== "string") return undefined;
  if (parameters !== undefined && !controlObject(parameters)) return undefined;
  const values = parameters ? effectiveOptions(parameters, args) : args;
  const fields = parameters && declarationControls(parameters);
  if (Object.hasOwn(values, "cell_id") ||
      parameters?.required?.some(key => !fields?.has(key) || !Object.hasOwn(values, key) || values[key] === undefined)) return undefined;

  // Open program interfaces can carry extra data. Only declared options can select another mode.
  const options = fields ? Object.fromEntries(Object.entries(values).filter(([key]) => fields.has(key))) : values;
  const active = activeControls(fields, options, programControls);
  return typeof active?.code === "string" ? active.code : undefined;
}

const controls = new Map<string, Control>([
  ["cell_id", "string"], ["terminate", "boolean"], ["max_tokens", "number"], ["yield_time_ms", "number"],
]);

/** Compared only within one named call on the active branch, never across cells. */
export function readInvocationKey(args: unknown, parameters?: unknown): string | undefined {
  const code = codeRequest(args, parameters);
  if (code !== undefined) return "program:" + code;
  if (!isRecord(args) || !Object.hasOwn(args, "cell_id") || typeof args.cell_id !== "string" || !args.cell_id) return undefined;

  // A missing declaration allows a historical candidate, not a contradictory declaration.
  if (parameters !== undefined && !controlObject(parameters)) return undefined;
  const values = parameters ? effectiveOptions(parameters, args) : args;
  if (parameters?.required?.some(key => !Object.hasOwn(values, key) || values[key] === undefined)) return undefined;

  const active = activeControls(parameters && declarationControls(parameters), values, controls);
  if (!active || !active.cell_id) return undefined;
  return (active.terminate === true ? "stop:" : "resume:") + active.cell_id;
}

// A failed request read can only rule roles out. Do not invoke a failed
// accessor again or infer that a missing declaration granted a role.
export function possibleInvocation(args: Record<string, unknown> | undefined, parameters: unknown, cell: string) {
  let start = true, wait = true;
  try {
    if (parameters != null) {
      if (!controlObject(parameters)) return {start: false, wait: false};
      const fields = declarationControls(parameters);
      start = !!fields.get("code")?.scalar("string");
      wait = !!fields.get("cell_id")?.scalar("string");
    }
    if (args) {
      const code = Object.getOwnPropertyDescriptor(args, "code");
      const target = Object.getOwnPropertyDescriptor(args, "cell_id");
      // A declaration can strip an optional null, but not a named cell or a supplied program.
      start &&= !!code && (!("value" in code) || typeof code.value === "string") &&
        (!target || !("value" in target) || target.value == null);
      wait &&= !!target && (!("value" in target) || target.value === cell) &&
        (!code || !("value" in code) || code.value == null) && Object.getOwnPropertyDescriptor(args, "terminate")?.value !== true;
    }
  } catch { /* Keep both roles that could not be excluded. */ }
  return {start, wait};
}

export function invocationKey(args: unknown, parameters?: unknown): string | undefined {
  try { return readInvocationKey(args, parameters); } catch { return undefined; }
}

export function isContinuation(key: string | undefined): boolean {
  return key !== undefined && !key.startsWith("program:");
}

export function agreesWithCell(details: Record<string, unknown>, cellId: string) {
  return !Object.hasOwn(details, "cell_id") || details.cell_id === cellId;
}

export function matchesCell(key: string | undefined, details: unknown): details is Record<string, unknown> & {cellId: string} {
  if (!isRecord(details) || typeof details.cellId !== "string" || !details.cellId ||
      !agreesWithCell(details, details.cellId)) return false;
  return !isContinuation(key) || key === "resume:" + details.cellId || key === "stop:" + details.cellId;
}

// A missing result marker rules out a Code receipt only in an intact record.
export function savedCodeMetadata(details: unknown) {
  if (details === undefined) return;
  if (!isRecord(details)) return null;
  const marker = details.codeMode;
  if (marker === true) return details;
  return marker === undefined && clippedObject(details) ? null : undefined;
}

export function hasSavedCodeResult(result: unknown): boolean {
  // Pi also delivers ordinary tools’ live results here. Their metadata can be opaque.
  try { return isRecord(result) && !!savedCodeMetadata(result.details); } catch { return false; }
}

function deliveredBlock(block: unknown): OutputBlock | undefined {
  if (!isRecord(block)) return;
  if (block.type === "text" && typeof block.text === "string") return Object.freeze({type: "text", text: block.text});
  if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
    return Object.freeze({type: "image", data: block.data, mimeType: block.mimeType,
      ...(block.detail === undefined ? {} : {detail: block.detail})});
  }
}

function deliveredBlocks(value: unknown): readonly OutputBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const blocks: OutputBlock[] = [];
  for (const item of value) {
    const block = deliveredBlock(item);
    if (!block) return;
    blocks.push(block);
  }
  return Object.freeze(blocks);
}

function nonemptyText(block: OutputBlock | undefined): boolean {
  return block?.type === "text" && typeof block.text === "string" && block.text !== "";
}

function leadingInformation(details: Record<string, unknown>, blocks: readonly OutputBlock[]): 0 | 1 | 2 | undefined {
  const {status, statusPrefix, cellId, scriptError, nestedFailureSummary} = details;
  if (typeof statusPrefix !== "boolean" || typeof cellId !== "string" || !cellId ||
      (scriptError !== undefined && (typeof scriptError !== "string" || !scriptError || status !== "result")) ||
      (nestedFailureSummary !== undefined && nestedFailureSummary !== true)) return undefined;

  const needsStatus = status === "yielded" || status === "terminated" || scriptError !== undefined;
  if (needsStatus && !statusPrefix) return undefined;
  if (statusPrefix && !nonemptyText(blocks[0])) return undefined;

  // A successful result only has a status prefix when the delivery is otherwise empty.
  if (statusPrefix && !needsStatus) {
    if (nestedFailureSummary || blocks.slice(1).some(block => block.type !== "text" || block.text !== "")) return undefined;
    return 1;
  }

  if (nestedFailureSummary && !nonemptyText(blocks[statusPrefix ? 1 : 0])) return undefined;
  if (!statusPrefix && !blocks.some(block => block.type === "image" || nonemptyText(block))) return undefined;
  return statusPrefix ? (nestedFailureSummary ? 2 : 1) : (nestedFailureSummary ? 1 : 0);
}

function inlinePreview(value: unknown, saved: readonly OutputBlock[], images: readonly OutputBlock[],
  claimed: Set<number>): readonly OutputBlock[] | undefined {
  if (value === undefined) return saved;
  if (!Array.isArray(value)) return undefined;
  if (!value.length) return saved;

  // Child positions count all blocks; parent ordinals count only image occurrences.
  const blocks: OutputBlock[] = [];
  let next = 0;
  for (const [inserted, entry] of value.entries()) {
    if (!isRecord(entry) || typeof entry.contentIndex !== "number" || !Number.isSafeInteger(entry.contentIndex) ||
        entry.contentIndex < blocks.length || entry.contentIndex > saved.length + inserted ||
        typeof entry.imageIndex !== "number" || !Number.isSafeInteger(entry.imageIndex) ||
        entry.imageIndex < 0 || entry.imageIndex >= images.length || claimed.has(entry.imageIndex)) return undefined;
    while (blocks.length < entry.contentIndex) blocks.push(saved[next++]!);
    blocks.push(images[entry.imageIndex]!);
    claimed.add(entry.imageIndex);
  }
  return blocks.concat(saved.slice(next));
}

function formatReportedInput(serialized: string): string {
  const compact = "Reported input: " + serialized;
  if (!serialized.includes("\\n")) return compact;

  // Work from the bounded snapshot, not a second read of the producer's input.
  const input: unknown = JSON.parse(serialized);
  const multiline = (value: unknown): value is string => typeof value === "string" && value.includes("\n");
  const lines = (value: string) => "│ " + value.replace(/\r?\n/g, "\n│ ");

  if (multiline(input)) return "Reported input:\n" + lines(input);
  if (!isRecord(input) || !Object.values(input).some(multiline)) return compact;

  return "Reported input:\n" + Object.entries(input).map(([name, value]) =>
    JSON.stringify(name) + (multiline(value) ? ":\n" + lines(value) : ": " + JSON.stringify(value))).join("\n");
}

// At the recorder limit an incomplete list can also have lost entire calls.
export const MAX_RECORDED_ACTIVITY = 256;

export function recordedArguments(row: Record<string, unknown>, complete: unknown): Omit<RecordedActivity, "record"> {
  try {
    if (Object.hasOwn(row, "arguments")) {
      const args = row.arguments;
      // Pi records a submission before validating it. An invalid request
      // cannot supply arguments, but the call and its siblings still exist.
      return isRecord(args) ? {args} : {args: undefined, argumentIssue: "invalid"};
    }
    const size = row.argumentsBytes;
    return {args: undefined, omittedBytes: complete === false && typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : undefined};
  } catch { return {args: undefined, argumentIssue: "unreadable"}; }
}

function recordedList(nested: unknown) {
  if (!isRecord(nested)) return;
  const {complete, calls} = nested;
  if (typeof complete === "boolean" && Array.isArray(calls)) return {complete, calls};
}

function recordedMember(row: unknown) {
  if (!isRecord(row)) return;
  const {id, name, status} = row;
  if (typeof id !== "string" || !id || typeof name !== "string" || !name ||
      (status !== "ok" && status !== "error" && status !== "unfinished")) return;
  return {row, id, name, status} as const;
}

// A newly recorded row can withdraw a request, not authorize a new address.
// Verify the inventory keys without decoding every sibling's payload.
export function unaddressedRequest(nested: unknown, id: string, name: string) {
  if (nested === undefined) return "absent";
  const list = recordedList(nested);
  if (!list) return "blocked";
  const ids = new Set<string>();
  let added: ReturnType<typeof recordedMember>;
  for (const row of list.calls) {
    const member = recordedMember(row);
    if (!member || ids.has(member.id)) return "blocked";
    ids.add(member.id);
    if (member.id === id) added = member;
  }
  if (!added) return "absent";
  return added.name === name && requestDeleted(recordedArguments(added.row, list.complete)) ? "withdrawn" : "blocked";
}

// A local handoff must use the position selected during discovery.
export function recordedAt(value: unknown, ordinal: number, complete: unknown,
  check?: {use: "request" | "outcome"; expected: Pick<ActivityRecord, "id" | "name" | "status">; preview?: boolean}): RecordedActivity | undefined {
  const member = recordedMember(value);
  if (!member) return;
  const {row, id, name, status} = member;
  const state = status === "unfinished" ? "running" : status;
  const expected = check?.expected;
  if (expected && (id !== expected.id || name !== expected.name || check.use === "outcome" && state !== expected.status)) return;
  const request = recordedArguments(row, complete);
  let error;
  try { if (!check || check.preview) error = row.error; } catch { /* Display-only diagnostic. */ }
  const duration = check && !check.preview || state === "running" ? undefined : readToolDuration(row);
  const record = Object.freeze({
    ordinal, name, id, status: state, durationMs: duration ?? undefined,
    preview: undefined, error: typeof error === "string" ? error : undefined, cost: undefined,
  } satisfies ActivityRecord);
  return {record, ...request};
}

export function readRecordedInventory(nested: unknown) {
  const list = recordedList(nested);
  if (!list) return;
  const {complete, calls: rows} = list;
  let omissions = 0, explained = rows.length < MAX_RECORDED_ACTIVITY;
  const activities: RecordedActivity[] = [], byId = new Map<string, RecordedActivity>();
  for (const row of rows) {
    if (!isRecord(row)) return undefined;
    const request = recordedAt(row, activities.length, complete);
    if (!request || byId.has(request.record.id)) return undefined;
    if (request.record.status === "running") explained = false;
    if (request.omittedBytes !== undefined) omissions++;
    else if ((request.args === undefined && request.argumentIssue !== "invalid") || row.argumentsBytes !== undefined) explained = false;
    activities.push(request);
    byId.set(request.record.id, request);
  }
  return {activities, byId, complete, membershipKnown: complete || explained && omissions > 0};
}

function linkedShellReceipt({record, args, omittedBytes}: RecordedActivity, trace: Record<string, unknown>, serialized: string | undefined, result: unknown) {
  const {input, preview} = trace;
  if (trace.name !== record.name || !isRecord(result) || (preview !== undefined && typeof preview !== "boolean")) return undefined;

  // On failure the trace can still hold the last update. A matching live
  // terminal result is checked separately; replay needs a final error report.
  const isError = record.status === "error";
  if (isError) {
    if (result.isError !== true) return undefined;
  } else if (trace.error !== undefined || record.error !== undefined ||
      (result.isError !== undefined && result.isError !== false)) return undefined;

  if (args === undefined) {
    if (omittedBytes === undefined) return undefined;
    if (input !== undefined && (serialized === undefined || Buffer.byteLength(serialized) !== omittedBytes)) return undefined;
  } else if (input !== undefined && !isDeepStrictEqual(input, args)) return undefined;

  return savedShellReceipt({details: result.details, structuredContent: result.structuredContent, isError},
    record.name, {args, reported: input, preview: preview === true});
}

export function retainedRequestFor({record, args}: RecordedActivity) {
  const retained = args && retainJson(args, {bytes: RETAINED_CHILD_BYTES});
  return isRecord(retained) ? Object.freeze({id: record.id, name: record.name, args: retained, durationMs: record.durationMs}) : undefined;
}

export type EarlierTrace = (id: string) => Record<string, unknown> | undefined;

export interface LateReply {
  readonly child: string;
  readonly cellId: string;
  readonly traceId: string;
  readonly trace: Record<string, unknown>;
  readonly repeatedError?: boolean;
}
export type LateReplies = ReadonlyMap<string, LateReply>;

// A repetition can constrain the outcome without becoming the source of
// the preview. Only the original source may have proven continuity.
export function mergeLateReplies(left: LateReply, right: LateReply): LateReply | undefined {
  const a = left.trace, b = right.trace;
  try {
    if (left.traceId !== right.traceId || a.name !== b.name || a.status !== b.status || a.error !== b.error ||
        !isDeepStrictEqual(a.input, b.input) || !isDeepStrictEqual(a.emittedImages, b.emittedImages)) return;
    const first = a.result, next = b.result;
    if (!isRecord(first) || !isRecord(next)) return first === next ? left : undefined;
    if (!isDeepStrictEqual(first.content, next.content)) return;
    const prior = left.repeatedError ?? first.isError, current = right.repeatedError ?? next.isError;
    if (current === undefined) return left;
    if (typeof current !== "boolean" || prior !== undefined && prior !== current) return;
    return prior === undefined ? {...left, repeatedError: current} : left;
  } catch { return; }
}

function reportedName(record: ActivityRecord, name: string): OutputBlock[] {
  return name === record.name ? [] : [{type: "text", text: "Reported as: " + name}];
}

/** Waits can fill missing previews, never replace a local delivery or authorize a renderer. */
export function withLateReplies(delivery: SavedInvocationRead, late: LateReplies | undefined): SavedInvocationRead {
  const {gap, snapshot} = delivery;
  if (!late || !gap) return delivery;
  const previews = new Map(snapshot.previews);
  for (const row of gap.missing) {
    try {
      const content = latePreview(row, gap.cellId, late, gap.pending);
      if (content) previews.set(row.record, {...previews.get(row.record)!, origin: "scope", content});
    } catch { /* This late reply cannot be verified. */ }
  }
  return {...delivery, snapshot: {...snapshot, previews}};
}

function latePreview(row: RecordedActivity, cellId: unknown, late: LateReplies | undefined,
  pendingTraces: ReadonlyMap<string, Record<string, unknown>> | undefined) {
  const {record, args} = row;
  const reply = late?.get(record.id);
  if (!reply || !args || reply.cellId !== cellId) return;
  const {trace} = reply;
  const pending = pendingTraces?.get(reply.traceId);
  const claim = traceClaim(trace);
  const earlier = traceClaim(pending);
  if (!earlier?.pending || earlier.id !== reply.traceId || earlier.child && earlier.child !== record.id ||
      !claim || claim.id !== reply.traceId || earlier.name !== claim.name ||
      !(claim.name === record.name || claim.name === "web__run" && record.name === "web_run") ||
      !isDeepStrictEqual(earlier.trace.input, args) || !isDeepStrictEqual(trace.input, args) ||
      claim.status === "error" && record.status === "ok") return;
  const payload = tracePayload(claim, record);
  if (!payload || payload.conflict || payload.unreadable || payload.emittedImages?.length) return;
  const {error, delivered} = payload;
  if (!delivered.length && !error) return;
  const content: OutputBlock[] = [{type: "text", text: "Saved preview"}, ...reportedName(record, claim.name)];
  if (error) content.push({type: "text", text: error});
  return Object.freeze(content.concat(delivered));
}

export interface TraceAddress {readonly id: string; readonly child: string | undefined}
export type UncheckedTraces = "all" | readonly TraceAddress[];

function traceAddress(value: Record<string, unknown>): TraceAddress | undefined {
  const {id, nativeCallIds} = value;
  if (typeof id !== "string" || !id || !Array.isArray(nativeCallIds)) return;
  const child: unknown = nativeCallIds[0];
  if (nativeCallIds.length && (nativeCallIds.length !== 1 || typeof child !== "string" || !child)) return;
  return {id, child: typeof child === "string" ? child : undefined};
}

// Once the delivery metadata is inconclusive, only use visible addresses
// to exclude unrelated traces. Never inspect a protected trace list.
export function possibleTraceAddresses(details: Record<string, unknown> | undefined): UncheckedTraces {
  try {
    if (!details || deliveryRestriction(details)) return "all";
    const {traces} = details;
    if (Array.isArray(traces)) {
      const known: TraceAddress[] = [];
      for (const value of traces) {
        const address = isRecord(value) && traceAddress(value);
        if (!address) return "all";
        known.push(address);
      }
      return known;
    }
  } catch { /* No reliable bound. */ }
  return "all";
}

export function traceClaim(value: unknown) {
  if (!isRecord(value)) return;
  const address = traceAddress(value);
  return address && readClaim(value, address);
}

function readClaim(value: Record<string, unknown>, {id, child}: TraceAddress) {
  const {name, status} = value;
  if (typeof name !== "string" || !name) return;
  const pending = status === "running" || status === "blocked";
  if (!pending && status !== "done" && status !== "error") return;
  let observed: ReturnType<typeof traceContents> | undefined;
  return {id, name, trace: value, child, pending, status,
    get contents() { return observed ??= traceContents(value); }};
}

function tracePresentation(trace: Record<string, unknown>) {
  try {
    const {emittedImages, error} = trace;
    if ((error === undefined || typeof error === "string") && (emittedImages === undefined || Array.isArray(emittedImages)))
      return {emittedImages, error};
  } catch { /* The value can still prove a replacement. */ }
}

function traceContents(trace: Record<string, unknown>) {
  const presentation = tracePresentation(trace);
  let result: unknown, delivered: readonly OutputBlock[] | undefined, unreadable = false;
  let body: BodyPresence = "unknown";
  try {
    result = trace.result;
    if (result === undefined) {
      unreadable = trace.trace_truncated === true;
      if (!unreadable) body = "absent";
      delivered = [];
    } else if (isRecord(result)) {
      delivered = deliveredBlocks(result.content);
      if (delivered) body = "present";
      if (result.trace_truncated === true) unreadable = true;
    }
  } catch { unreadable = true; delivered = []; }
  let flag;
  try { flag = isRecord(result) ? result.isError : undefined; } catch { flag = null; }
  return {result, delivered: delivered ?? [], body, unreadable: unreadable || !delivered, presentation, flag};
}

function traceValue(claim: NonNullable<ReturnType<typeof traceClaim>>, record: ActivityRecord) {
  if (claim.pending || !claim.child || claim.child !== record.id) return;
  const {result, unreadable, flag} = claim.contents;
  const conflict = record.status === "running" || flag !== undefined && flag !== (record.status === "error");
  const delivery = unreadable || result !== undefined ? {result, unreadable, conflict} : undefined;
  return {delivery, conflict, contents: claim.contents};
}

/** A trace can supply display blocks without authorizing the live result. */
export function tracePayload(claim: NonNullable<ReturnType<typeof traceClaim>>, record: ActivityRecord) {
  const value = traceValue(claim, record);
  if (!value?.contents.presentation) return;
  const {result, delivered, body, unreadable, presentation: {error: failure, emittedImages}} = value.contents;
  if (result === undefined && emittedImages !== undefined) return;
  const providerFailure = claim.status === "error" && record.status === "ok" ? failure || "Script call failed." : undefined;
  const error = providerFailure ? record.error : failure ?? record.error;
  return {delivery: value.delivery, error, body, delivered, emittedImages, result, unreadable, conflict: value.conflict, providerFailure};
}

export function prohibitsAccess(source: Record<string, unknown>) {
  return source.terminate === true || isRecord(source.details) && restrictedDelivery(source.details);
}

// A rejected receipt ends the association. A damaged trace index cannot prove which results are gone.
export function execEnvelope(source: Record<string, unknown>, key?: string) {
  const envelope = readEnvelope(source, key);
  return envelope && "unchecked" in envelope ? undefined : envelope;
}

export type TraceClaim = NonNullable<ReturnType<typeof traceClaim>>;

function readEnvelope(source: Record<string, unknown>, key?: string) {
  const receipt = scriptReceipt(source, key, true);
  if (!receipt) return receipt;
  const {traces, droppedTraceCount: dropped = 0} = receipt.details;
  const claims: TraceClaim[] = [];
  if (traces !== undefined && !Array.isArray(traces)) return {unchecked: "all" as const, claims};
  const seen = new Set<string>();
  const unchecked: TraceAddress[] = [];
  for (const value of traces ?? []) {
    const address = isRecord(value) && traceAddress(value);
    if (!address) return {unchecked: "all" as const, claims};
    if (!seen.has(address.id)) {
      seen.add(address.id);
      try {
        const claim = readClaim(value, address);
        if (claim) { claims.push(claim); continue; }
      } catch { /* Keep the known address below. */ }
    }
    unchecked.push(address);
  }
  if (typeof dropped !== "number" || !Number.isSafeInteger(dropped) || dropped < 0) return {unchecked, claims};
  // Only a known address can isolate a bad trace from its siblings.
  if (unchecked.length) return {unchecked, claims, receipt};
  return {...receipt, source, key, dropped, claims};
}

// A rejected projection can still prove a replacement. A disputed address or
// a malformed payload cannot, even if a different claim for that ID is usable.
export function independentTraces(envelope: NonNullable<ReturnType<typeof execEnvelope>>,
  member: (id: string) => ActivityRecord | undefined) {
  const seen = new Set<string>();
  const deliveries = new Map<string, {record: ActivityRecord; proof: "trace"; delivery: DeliveredChild | undefined}>();
  for (const claim of envelope.claims) {
    const {child} = claim;
    if (!child) continue;
    if (seen.has(child)) { deliveries.delete(child); continue; }
    seen.add(child);
    const record = member(child);
    if (!record) continue;
    const value = traceValue(claim, record);
    if (value) deliveries.set(child, {record, proof: "trace", delivery: value.delivery});
  }
  return deliveries;
}

export function savedRecording(source: Record<string, unknown>, key?: string) {
  let envelope, partial: {unchecked: UncheckedTraces; claims: TraceClaim[]; receipt?: ReturnType<typeof scriptReceipt>} | undefined;
  try {
    const read = readEnvelope(source, key);
    if (read === null) return null;
    if (read?.unchecked) partial = read;
    else envelope = read;
  } catch { partial = {unchecked: "all", claims: []}; }
  try {
    const nested = source.nestedCalls;
    const inventory = readRecordedInventory(nested);
    return {inventory, envelope, damaged: nested !== undefined && !inventory, partial};
  } catch { return {inventory: undefined, envelope, damaged: true, partial}; }
}

/** Read the delivered format; a tool name alone never identifies a code invocation. */
export function readSavedCodeInvocation(source: Record<string, unknown>, late?: LateReplies, key?: string, summaryParent?: string,
  recording = savedRecording(source, key), previous?: EarlierTrace): SavedInvocationRead | undefined {
  if (!recording?.envelope || recording.damaged) return undefined;
  const {inventory} = recording;
  const rows = inventory?.activities;
  if (rows && summaryParent) {
    const ids = new Set(rows.map(row => row.record.id));
    if (rows.some(({record: {id}}) => id.includes("/") && ids.has(id.slice(0, id.lastIndexOf("/"))))) return undefined;
  }
  const verified = summaryParent && inventory?.membershipKnown &&
    rows?.every(({record}, i) => record.id === summaryParent + "/" + (i + 1)) ? summaryParent : undefined;
  const incomplete = inventory?.complete === false && !verified;
  return readExecDelivery(recording.envelope, rows, incomplete, late, verified, previous);
}

// null ends the association; undefined withholds this use without proving loss.
export function scriptReceipt(source: Record<string, unknown>, key?: string, inspect = false) {
  if (source.terminate === true) return null;
  const details = source.details;
  if (!isRecord(details) || details.codeMode !== true) return null;
  const restriction = deliveryRestriction(details);
  if (restriction === "withdrawn") return null;
  if (restriction || !inspect && details.trace_truncated === true) return;
  const status = details.status;
  if (details.calls !== undefined || (status !== "result" && status !== "yielded" && status !== "terminated") ||
      !matchesCell(key, details)) return details.trace_truncated === true ? undefined : null;
  const duration = readToolDuration(source);
  return {details, outcome: {isError: source.isError === true || details.scriptError !== undefined,
    durationMs: duration ?? undefined,
    ...(status === "yielded" ? {cell: "continuing" as const}
      : status === "terminated" ? {cell: "terminated" as const} : {})}};
}

export function savedOutput(source: Record<string, unknown>, details: Record<string, unknown>) {
  const content = deliveredBlocks(source.content);
  if (!content) return;
  const leadingInformationBlocks = leadingInformation(details, content);
  if (leadingInformationBlocks !== undefined) return Object.freeze({content, fullOutputPath: undefined, leadingInformationBlocks});
}

export function tracePreview(row: RecordedActivity, claim: NonNullable<ReturnType<typeof traceClaim>>, traceIndex: number,
  outputImages: readonly OutputBlock[], claimedImages: Set<number>) {
  const {name, trace} = claim;
  const {record, args} = row;
  const payload = tracePayload(claim, record);
  if (!payload) return;
  const {error, delivered, result, unreadable, body, delivery} = payload;
  const inline = inlinePreview(payload.emittedImages, delivered, outputImages, claimedImages);
  if (!inline) return undefined;
  const referenceCount = inline.length - delivered.length;

  const preview = reportedName(record, name);
  let serialized: string | undefined;
  if (!row.argumentIssue && args === undefined && trace.input !== undefined) {
    const hidden = record.name === "write_stdin" ||
      isRecord(trace.input) && ("session_id" in trace.input || "sessionId" in trace.input);
    if (!hidden || row.omittedBytes !== undefined && isRecord(trace.input) && Object.hasOwn(trace.input, "cmd")) {
      try { serialized = JSON.stringify(trace.input); } catch { /* No printable input. */ }
    }
    if (!hidden && serialized !== undefined && serialized.length <= 128 * 1024) {
      const text = formatReportedInput(serialized).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g,
        c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
      preview.push({type: "text", text});
    }
  }
  if (error !== undefined) preview.push({type: "text", text: error});
  if (preview.length || inline.length) preview.unshift({type: "text", text: "Saved preview"});

  const withEmittedImages = referenceCount ? Object.freeze(preview.concat(inline)) : undefined;
  preview.push(...delivered);
  if (referenceCount > 0) preview.push({type: "text", text: referenceCount === 1
    ? "Image shown in Script output." : referenceCount + " images shown in Script output."});

  const retainedRequest = retainedRequestFor(row);
  let shellReceipt;
  try { if (!unreadable && !payload.conflict && !row.argumentIssue) shellReceipt = linkedShellReceipt(row, trace, serialized, result); }
  catch { /* No shell receipt. */ }
  const saved: SavedActivityPreview = Object.freeze({kind: "saved-preview", body,
    origin: referenceCount ? "scope" : {index: traceIndex, id: claim.id},
    ...(payload.providerFailure ? {providerFailure: payload.providerFailure} : {}),
    ...(shellReceipt ? {shellReceipt} : {}),
    ...(withEmittedImages ? {withEmittedImages} : {}),
    content: Object.freeze(preview.map(block => Object.freeze(block))), ...(retainedRequest ? {retainedRequest} : {})});
  return {preview: saved, delivery: !referenceCount ? delivery : undefined, conflict: payload.conflict};
}

export function recordedPreview(row: RecordedActivity): SavedActivityPreview {
  const retainedRequest = retainedRequestFor(row);
  return {kind: "saved-preview", origin: "record",
    content: [{type: "text", text: row.record.error ?? "Detailed result unavailable for this recorded activity."}],
    ...(retainedRequest ? {retainedRequest} : {})};
}

export function readExecDelivery(envelope: NonNullable<ReturnType<typeof execEnvelope>>, direct: readonly RecordedActivity[] | undefined,
  incomplete = false, late?: LateReplies, summaryParent?: string, previous?: EarlierTrace): SavedInvocationRead | undefined {
  const {source, key, details, outcome, dropped, claims} = envelope;
  const continuation = isContinuation(key);
  if (details.trace_truncated === true) return;
  const output = savedOutput(source, details);
  if (!output) return;

  // A continuation may repeat traces, never another delivery's local inventory.
  const parent = source.toolCallId;
  if (continuation && typeof parent === "string" && direct?.some(({record}) =>
      !record.id.startsWith(parent + "/") || record.id.lastIndexOf("/") !== parent.length)) return undefined;
  const byId = new Map((direct ?? []).map(row => [row.record.id, row]));

  const previews = new Map<ActivityRecord, SavedActivityPreview>();
  const deliveredChildren = new Map<ActivityRecord, DeliveredChild>();
  const claimedImages = new Set<number>();
  const outputImages = output.content.filter(block => block.type === "image");
  const pending = new Map<string, Record<string, unknown>>(), missing: RecordedActivity[] = [];
  const named = new Set<string>();
  for (const [traceIndex, claim] of claims.entries()) {
    const {id, trace, child} = claim;
    if (child) {
      if (named.has(child)) return;
      named.add(child);
    }
    if (claim.pending) {
      pending.set(id, trace);
      continue;
    }
    if (!child) {
      // Admission itself depends on an earlier delivery remaining unique.
      if (continuation && isDeepStrictEqual(previous?.(id), trace)) continue;
      return;
    }
    const row = byId.get(child);
    // Wait traces cover the cell; Pi's inventory covers this delivery only.
    if (!row && continuation) continue;
    if (!row) return;
    const selected = tracePreview(row, claim, traceIndex, outputImages, claimedImages);
    if (!selected || dropped && selected.conflict) return;
    previews.set(row.record, selected.preview);
    if (selected.delivery) deliveredChildren.set(row.record, selected.delivery);
  }

  if (previews.size !== byId.size) {
    const owner = summaryParent ?? (typeof parent === "string" ? parent : undefined);
    if (!owner || incomplete) return undefined;
    const gaps = direct!.filter(row => !previews.has(row.record));
    const unclaimed = gaps.filter(row => !named.has(row.record.id));
    const pendingGap = claims.some(claim => claim.pending && !claim.child);
    if (unclaimed.length && !dropped && !pendingGap) return undefined;
    const expired = !continuation && details.status === "result" && unclaimed.length <= dropped && !pendingGap;
    for (const row of gaps) {
      const {record} = row;
      if (record.status === "running" || record.id.lastIndexOf("/") !== owner.length || !record.id.startsWith(owner + "/")) return undefined;
      missing.push(row);
      previews.set(record, {...recordedPreview(row), body: expired && !named.has(record.id) ? "absent" : "unknown"});
    }
  }

  const snapshot = Object.freeze({
    records: direct && Object.freeze(direct.map(row => row.record)),
    previews, incomplete,
    output,
    outcome: Object.freeze(outcome),
  });
  const gap = missing.length && pending.size ? {cellId: details.cellId, pending, missing} : undefined;
  return withLateReplies({direct, deliveredChildren, snapshot, traces: claims, ...(gap ? {gap} : {})}, late);
}
