import { isDeepStrictEqual } from "node:util";
import { pollOutput } from "../shell-session-summary.ts";
import { isRecord } from "../intent.ts";
import { activeControls, inspectControls, type Control } from "../control-options.ts";
import { controlObject, effectiveOptions } from "../schema-capability.ts";
import { toolDurationMs } from "../tool-duration.ts";
import type { ActivityRecord, SavedActivityPreview, SavedCodeInvocation } from "./model.ts";
import type { OutputBlock } from "./output.ts";

export interface DeliveredChild {
  readonly args: unknown;
  readonly result: unknown;
}
export interface SavedInvocationRead {
  readonly snapshot: SavedCodeInvocation;
  readonly deliveredChildren: ReadonlyMap<ActivityRecord, DeliveredChild>;
}
export interface RecordedActivity {
  readonly record: ActivityRecord & {readonly id: string};
  readonly args: Record<string, unknown> | undefined;
}

export function codeRequest(args: unknown, parameters?: unknown): string | undefined {
  if (!isRecord(args) || typeof args.code !== "string") return undefined;
  if (args.cell_id === undefined) return args.code;
  if (args.cell_id !== null) return undefined;
  try {
    return controlObject(parameters) && effectiveOptions(parameters, args).cell_id === undefined ? args.code : undefined;
  } catch { return undefined; }
}

const controls = new Map<string, Control>([
  ["cell_id", "string"], ["terminate", "boolean"], ["max_tokens", "number"], ["yield_time_ms", "number"],
]);

/** Compared only within one named call on the active branch, never across cells. */
export function invocationKey(args: unknown, parameters?: unknown): string | undefined {
  const code = codeRequest(args, parameters);
  if (code !== undefined) return "program:" + code;
  if (!isRecord(args) || !Object.hasOwn(args, "cell_id") || typeof args.cell_id !== "string" || !args.cell_id) return undefined;

  try {
    // A missing declaration allows a historical candidate, not a contradictory declaration.
    if (parameters !== undefined && !controlObject(parameters)) return undefined;
    const values = parameters ? effectiveOptions(parameters, args) : args;
    if (parameters?.required?.some(key => !Object.hasOwn(values, key) || values[key] === undefined)) return undefined;

    const active = activeControls(parameters && inspectControls(parameters), values, controls);
    if (!active || !active.cell_id) return undefined;
    return (active.terminate === true ? "stop:" : "resume:") + active.cell_id;
  } catch { return undefined; }
}

export function isContinuation(key: string | undefined): boolean {
  return key !== undefined && !key.startsWith("program:");
}

export function matchesCell(key: string | undefined, details: unknown): details is Record<string, unknown> & {cellId: string} {
  if (!isRecord(details) || typeof details.cellId !== "string" || !details.cellId ||
      Object.hasOwn(details, "cell_id") && details.cell_id !== details.cellId) return false;
  return !isContinuation(key) || key === "resume:" + details.cellId || key === "stop:" + details.cellId;
}

export function hasSavedCodeResult(result: unknown): boolean {
  // Pi also delivers ordinary tools' live results here. Their metadata can be opaque.
  try {
    const details = isRecord(result) ? result.details : undefined;
    return isRecord(details) && details.codeMode === true;
  } catch { return false; }
}

function deliveredBlocks(value: unknown): readonly OutputBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const blocks: OutputBlock[] = [];
  for (const block of value) {
    if (!isRecord(block)) return undefined;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push(Object.freeze({type: "text", text: block.text}));
    } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      blocks.push(Object.freeze({type: "image", data: block.data, mimeType: block.mimeType,
        ...(block.detail === undefined ? {} : {detail: block.detail})}));
    } else return undefined;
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

export function readRecordedActivity(rows: readonly unknown[]): readonly RecordedActivity[] | undefined {
  const activities: RecordedActivity[] = [], ids = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id || ids.has(row.id) ||
        typeof row.name !== "string" || !row.name ||
        (row.status !== "ok" && row.status !== "error" && row.status !== "unfinished") ||
        (row.arguments !== undefined && !isRecord(row.arguments))) return undefined;
    const record = Object.freeze({
      ordinal: activities.length, name: row.name, id: row.id,
      status: row.status === "unfinished" ? "running" : row.status,
      durationMs: row.status === "unfinished" ? undefined : toolDurationMs(row, false),
      preview: undefined, error: typeof row.error === "string" ? row.error : undefined, cost: undefined,
    } satisfies ActivityRecord);
    activities.push({record, args: row.arguments});
    ids.add(row.id);
  }
  return activities;
}

function retainedRequestFor({record, args}: RecordedActivity) {
  return args && Object.freeze({id: record.id, name: record.name, args,
    isError: record.status === "error", durationMs: record.durationMs});
}

export interface LateReply {
  readonly child: string;
  readonly cellId: string;
  readonly traceId: string;
  readonly trace: Record<string, unknown>;
}
export type LateReplies = ReadonlyMap<string, LateReply>;

export function agrees(left: LateReply, right: LateReply): boolean {
  const a = left.trace, b = right.trace;
  return left.traceId === right.traceId && a.name === b.name && a.status === b.status && a.error === b.error &&
    isDeepStrictEqual(a.input, b.input) && isDeepStrictEqual(a.emittedImages, b.emittedImages) &&
    (isRecord(a.result) && isRecord(b.result)
      ? Boolean(a.result.isError) === Boolean(b.result.isError) && isDeepStrictEqual(a.result.content, b.result.content)
      : a.result === b.result);
}

function reportedName(record: ActivityRecord, name: string): OutputBlock[] {
  return name === record.name ? [] : [{type: "text", text: "Reported as: " + name}];
}

function latePreview(row: RecordedActivity, cellId: unknown, late: LateReplies | undefined,
  pendingTraces: ReadonlyMap<string, Record<string, unknown>> | undefined) {
  const {record, args} = row;
  const reply = late?.get(record.id);
  if (!reply || !args || reply.cellId !== cellId) return;
  const {trace} = reply;
  const pending = pendingTraces?.get(reply.traceId);
  if (!pending || trace.id !== reply.traceId || !Array.isArray(trace.nativeCallIds) ||
      trace.nativeCallIds.length !== 1 || trace.nativeCallIds[0] !== record.id || pending.name !== trace.name ||
      !(trace.name === record.name || trace.name === "web__run" && record.name === "web_run") ||
      !isDeepStrictEqual(pending.input, args) || !isDeepStrictEqual(trace.input, args) ||
      trace.status !== (record.status === "error" ? "error" : "done") ||
      (trace.emittedImages !== undefined && (!Array.isArray(trace.emittedImages) || trace.emittedImages.length)) ||
      (trace.error !== undefined && typeof trace.error !== "string")) return;

  const blocks = trace.result === undefined ? [] : isRecord(trace.result) ? deliveredBlocks(trace.result.content) : undefined;
  if (!blocks || (record.status === "ok" && (trace.error !== undefined || isRecord(trace.result) && trace.result.isError))) return;
  const error = trace.error ?? record.error;
  if (!blocks.length && !error) return;
  const content: OutputBlock[] = [{type: "text", text: "Saved preview"}, ...reportedName(record, trace.name)];
  if (error) content.push({type: "text", text: error});
  return Object.freeze(content.concat(blocks));
}

/** Read the delivered format; a tool name alone never identifies a code invocation. */
export function readSavedCodeInvocation(source: Record<string, unknown>, late?: LateReplies, key?: string): SavedInvocationRead | undefined {
  const nested = source.nestedCalls;
  if (nested !== undefined && (!isRecord(nested) || typeof nested.complete !== "boolean" || !Array.isArray(nested.calls))) return undefined;
  const rows = nested && readRecordedActivity(nested.calls as unknown[]);
  if (nested && !rows) return undefined;
  return readExecDelivery(source, rows, nested?.complete === false, late, key);
}

export function readExecDelivery(source: Record<string, unknown>, direct: readonly RecordedActivity[] | undefined,
  incomplete = false, late?: LateReplies, key?: string): SavedInvocationRead | undefined {
  const details = source.details;
  if (!isRecord(details) || details.codeMode !== true || details.calls !== undefined ||
      (details.status !== "result" && details.status !== "yielded" && details.status !== "terminated") ||
      [details.opaqueOutputs, details.opaqueDeliveryId, details.opaqueScope, details.deliveryPending,
        details.notification].some(value => value !== undefined)) return undefined;
  if (!matchesCell(key, details)) return undefined;
  const continuation = isContinuation(key);
  const {droppedTraceCount: dropped = 0} = details;
  if (typeof dropped !== "number" || !Number.isSafeInteger(dropped) || dropped < 0) return undefined;
  const content = deliveredBlocks(source.content);
  if (!content) return undefined;
  const leadingInformationBlocks = leadingInformation(details, content);
  if (leadingInformationBlocks === undefined) return undefined;

  // A continuation may repeat traces, never another delivery's local inventory.
  const parent = source.toolCallId;
  if (continuation && typeof parent === "string" && direct?.some(({record}) =>
      !record.id.startsWith(parent + "/") || record.id.lastIndexOf("/") !== parent.length)) return undefined;
  const byId = new Map((direct ?? []).map(row => [row.record.id, row]));

  const previews = new Map<ActivityRecord, SavedActivityPreview>();
  const deliveredChildren = new Map<ActivityRecord, DeliveredChild>();
  const traces: unknown = details.traces;
  if (traces !== undefined && !Array.isArray(traces)) return undefined;
  const seenTraceIds = new Set<string>(), claimedImages = new Set<number>();
  const outputImages = content.filter(block => block.type === "image");
  let pending = 0;
  const pendingTraces = late && new Map<string, Record<string, unknown>>();
  for (const trace of traces ?? []) {
    if (!isRecord(trace) || typeof trace.id !== "string" || !trace.id || seenTraceIds.has(trace.id) ||
        typeof trace.name !== "string" || !trace.name || !Array.isArray(trace.nativeCallIds)) return undefined;
    seenTraceIds.add(trace.id);
    if (trace.status === "running" && details.status === "yielded" && trace.nativeCallIds.length === 0) {
      pending++;
      pendingTraces?.set(trace.id, trace);
      continue;
    }
    if ((trace.status !== "done" && trace.status !== "error") || trace.nativeCallIds.length !== 1 ||
        typeof trace.nativeCallIds[0] !== "string" || !trace.nativeCallIds[0]) return undefined;
    const row = byId.get(trace.nativeCallIds[0]);
    // Wait traces cover the cell; Pi's inventory covers this delivery only.
    if (!row && continuation) continue;
    if (!row) return undefined;
    const {record, args} = row;
    if (previews.has(record) ||
        !((trace.status === "done" && record.status === "ok") || (trace.status === "error" && record.status === "error"))) return undefined;

    const delivered = trace.result === undefined ? [] : isRecord(trace.result) ? deliveredBlocks(trace.result.content) : undefined;
    if (!delivered || (trace.error !== undefined && typeof trace.error !== "string") ||
        (trace.result === undefined && trace.emittedImages !== undefined)) return undefined;
    const inline = inlinePreview(trace.emittedImages, delivered, outputImages, claimedImages);
    if (!inline) return undefined;
    const referenceCount = inline.length - delivered.length;

    const preview = reportedName(record, trace.name);
    if (args === undefined && trace.input !== undefined) {
      const serialized = JSON.stringify(trace.input);
      if (serialized === undefined || serialized.length > 128 * 1024) return undefined;
      const text = formatReportedInput(serialized).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g,
        c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
      preview.push({type: "text", text});
    }
    const error = trace.error ?? record.error;
    if (error !== undefined) preview.push({type: "text", text: error});
    if (preview.length || inline.length) preview.unshift({type: "text", text: "Saved preview"});

    const withEmittedImages = referenceCount ? Object.freeze(preview.concat(inline)) : undefined;
    preview.push(...delivered);
    if (referenceCount > 0) preview.push({type: "text", text: referenceCount === 1
      ? "Image shown in Script output." : referenceCount + " images shown in Script output."});

    const retainedRequest = retainedRequestFor(row);
    const received = record.status === "ok" && trace.name === record.name &&
      trace.error === undefined && !trace.preview && args && (Object.hasOwn(args, "session_id") || Object.hasOwn(args, "sessionId")) &&
      isDeepStrictEqual(trace.input, args) && isRecord(trace.result) && !trace.result.isError
      ? pollOutput(trace.result.details, args) : undefined;
    previews.set(record, Object.freeze({kind: "saved-preview", ordinal: record.ordinal,
      ...(received === undefined ? {} : {pollOutput: received}),
      ...(withEmittedImages ? {withEmittedImages} : {}),
      content: Object.freeze(preview.map(block => Object.freeze(block))), ...(retainedRequest ? {retainedRequest} : {})}));
    // The renderer must not widen delivery or replace text that exists only in the saved preview.
    if (trace.result !== undefined && referenceCount === 0 &&
        (error === undefined || delivered.some(block => block.type === "text" && block.text === error))) {
      deliveredChildren.set(record, {args, result: trace.result});
    }
  }

  if (previews.size !== byId.size) {
    if (incomplete || !isRecord(source.nestedCalls) || source.nestedCalls.complete !== true ||
        byId.size - previews.size > dropped + pending) return undefined;
    for (const row of byId.values()) {
      const {record} = row;
      if (previews.has(record)) continue;
      if (record.status === "running" || typeof source.toolCallId !== "string" ||
          record.id.lastIndexOf("/") !== source.toolCallId.length || !record.id.startsWith(source.toolCallId + "/")) return undefined;
      const retainedRequest = retainedRequestFor(row);
      previews.set(record, {kind: "saved-preview", ordinal: record.ordinal,
        content: latePreview(row, details.cellId, late, pendingTraces) ??
          [{type: "text", text: record.error ?? "Detailed result unavailable for this recorded activity."}],
        ...(retainedRequest ? {retainedRequest} : {})});
    }
  }

  return {deliveredChildren, snapshot: Object.freeze({
    records: direct && Object.freeze(direct.map(row => row.record)),
    previews, incomplete,
    output: Object.freeze({content, fullOutputPath: undefined, leadingInformationBlocks}),
    outcome: Object.freeze({isError: source.isError === true || details.scriptError !== undefined,
      durationMs: toolDurationMs(source, false),
      ...(details.status === "yielded" ? {cell: "continuing" as const}
        : details.status === "terminated" ? {cell: "terminated" as const} : {})}),
  })};
}
