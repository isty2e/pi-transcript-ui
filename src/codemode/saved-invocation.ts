import { isRecord } from "../intent.js";
import { toolDurationMs } from "../tool-duration.js";
import type { ActivityRecord, SavedActivityPreview, SavedCodeInvocation } from "./model.js";
import type { OutputBlock } from "./output.js";

interface DeliveredChild {
  readonly args: unknown;
  readonly result: unknown;
}
export interface SavedInvocationRead {
  readonly snapshot: SavedCodeInvocation;
  readonly deliveredChildren: ReadonlyMap<ActivityRecord, DeliveredChild>;
}

export function codeRequest(args: unknown): string | undefined {
  return isRecord(args) && typeof args.code === "string" ? args.code : undefined;
}

export function hasSavedCodeResult(result: unknown): boolean {
  return isRecord(result) && isRecord(result.details) && result.details.codeMode === true;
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

function imageReferences(value: unknown, savedCount: number, outputImageCount: number, claimed: Set<number>): number | undefined {
  if (value === undefined) return 0;
  if (!Array.isArray(value)) return undefined;
  let prior = -1;
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.contentIndex !== "number" || !Number.isSafeInteger(entry.contentIndex) ||
        entry.contentIndex <= prior || entry.contentIndex >= savedCount + value.length ||
        typeof entry.imageIndex !== "number" || !Number.isSafeInteger(entry.imageIndex) ||
        entry.imageIndex < 0 || entry.imageIndex >= outputImageCount || claimed.has(entry.imageIndex)) return undefined;
    prior = entry.contentIndex;
    claimed.add(entry.imageIndex);
  }
  return value.length;
}

/** Read a delivered result format, not a tool name or a provider identity. */
export function readSavedCodeInvocation(source: Record<string, unknown>): SavedInvocationRead | undefined {
  const details = source.details;
  if (!isRecord(details) || details.codeMode !== true || details.calls !== undefined ||
      (details.status !== "result" && details.status !== "yielded" && details.status !== "terminated") ||
      [details.opaqueOutputs, details.opaqueDeliveryId, details.opaqueScope, details.deliveryPending,
        details.notification, details.droppedTraceCount].some(value => value !== undefined)) return undefined;
  const content = deliveredBlocks(source.content);
  if (!content) return undefined;
  const leadingInformationBlocks = leadingInformation(details, content);
  if (leadingInformationBlocks === undefined) return undefined;

  const nested = source.nestedCalls;
  if (nested !== undefined && (!isRecord(nested) || typeof nested.complete !== "boolean" || !Array.isArray(nested.calls))) return undefined;
  const rows = nested?.calls as unknown[] | undefined;
  const records: ActivityRecord[] = [], byId = new Map<string, ActivityRecord>();
  const requests = new Map<ActivityRecord, Record<string, unknown>>();
  for (const row of rows ?? []) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id || byId.has(row.id) ||
        typeof row.name !== "string" || !row.name ||
        (row.status !== "ok" && row.status !== "error" && row.status !== "unfinished")) return undefined;
    const record: ActivityRecord = Object.freeze({
      ordinal: records.length, name: row.name, id: row.id,
      status: row.status === "unfinished" ? "running" : row.status,
      durationMs: row.status === "unfinished" ? undefined : toolDurationMs(row, false),
      preview: undefined, error: typeof row.error === "string" ? row.error : undefined, cost: undefined,
    });
    records.push(record);
    byId.set(row.id, record);
    if (row.arguments !== undefined) {
      if (!isRecord(row.arguments)) return undefined;
      requests.set(record, row.arguments);
    }
  }

  const previews = new Map<ActivityRecord, SavedActivityPreview>();
  const deliveredChildren = new Map<ActivityRecord, DeliveredChild>();
  const traces: unknown = details.traces;
  if (traces !== undefined && !Array.isArray(traces)) return undefined;
  const seenTraceIds = new Set<string>(), claimedImages = new Set<number>();
  const outputImageCount = content.filter(block => block.type === "image").length;
  for (const trace of traces ?? []) {
    if (!isRecord(trace) || typeof trace.id !== "string" || !trace.id || seenTraceIds.has(trace.id) ||
        typeof trace.name !== "string" || !trace.name || !Array.isArray(trace.nativeCallIds) ||
        trace.nativeCallIds.length !== 1 || typeof trace.nativeCallIds[0] !== "string") return undefined;
    seenTraceIds.add(trace.id);
    const record = byId.get(trace.nativeCallIds[0]);
    if (!record || previews.has(record) ||
        !((trace.status === "done" && record.status === "ok") || (trace.status === "error" && record.status === "error"))) return undefined;

    const delivered = trace.result === undefined ? [] : isRecord(trace.result) ? deliveredBlocks(trace.result.content) : undefined;
    if (!delivered || (trace.error !== undefined && typeof trace.error !== "string") ||
        (trace.result === undefined && trace.emittedImages !== undefined)) return undefined;
    const referenceCount = imageReferences(trace.emittedImages, delivered.length, outputImageCount, claimedImages);
    if (referenceCount === undefined) return undefined;
    const preview: OutputBlock[] = [{type: "text", text: "Saved preview"}];
    if (trace.name !== record.name) preview.push({type: "text", text: "Reported as: " + trace.name});
    if (!requests.has(record) && trace.input !== undefined) {
      const serialized = JSON.stringify(trace.input);
      if (serialized === undefined || serialized.length > 128 * 1024) return undefined;
      preview.push({type: "text", text: "Reported input: " + serialized});
    }
    const error = trace.error ?? record.error;
    if (error !== undefined) preview.push({type: "text", text: error});
    preview.push(...delivered);
    if (referenceCount > 0) preview.push({type: "text", text: referenceCount === 1
      ? "Image shown in Script output." : referenceCount + " images shown in Script output."});
    previews.set(record, Object.freeze({kind: "saved-preview", ordinal: record.ordinal,
      content: Object.freeze(preview.map(block => Object.freeze(block)))}));
    // The renderer must not widen delivery or replace text that exists only in the saved preview.
    if (trace.result !== undefined && referenceCount === 0 &&
        (error === undefined || delivered.some(block => block.type === "text" && block.text === error))) {
      deliveredChildren.set(record, {args: requests.get(record), result: trace.result});
    }
  }

  // Pi records all descendants; only a trace proves membership in the script's activity list.
  if (previews.size !== records.length) return undefined;

  return {deliveredChildren, snapshot: Object.freeze({
    records: nested === undefined ? undefined : Object.freeze(records),
    previews, incomplete: nested?.complete === false,
    output: Object.freeze({content, fullOutputPath: undefined, leadingInformationBlocks}),
    outcome: Object.freeze({isError: source.isError === true || details.scriptError !== undefined,
      durationMs: toolDurationMs(source, false),
      ...(details.status === "yielded" ? {cell: "continuing" as const}
        : details.status === "terminated" ? {cell: "terminated" as const} : {})}),
  })};
}
