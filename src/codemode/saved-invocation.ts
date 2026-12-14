import { isRecord } from "../intent.ts";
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

export function codeRequest(args: unknown): string | undefined {
  return isRecord(args) && typeof args.code === "string" ? args.code : undefined;
}

export function isExecCodeRequest(name: string, args: unknown): boolean {
  return name === "exec" && codeRequest(args) !== undefined;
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

/** Read a delivered result format, not a tool name or a provider identity. */
export function readSavedCodeInvocation(source: Record<string, unknown>): SavedInvocationRead | undefined {
  const nested = source.nestedCalls;
  if (nested !== undefined && (!isRecord(nested) || typeof nested.complete !== "boolean" || !Array.isArray(nested.calls))) return undefined;
  const rows = nested && readRecordedActivity(nested.calls as unknown[]);
  if (nested && !rows) return undefined;
  return readExecDelivery(source, rows, nested?.complete === false);
}

export function readExecDelivery(source: Record<string, unknown>, direct: readonly RecordedActivity[] | undefined,
  incomplete = false, limit = Infinity): SavedInvocationRead | undefined {
  const details = source.details;
  if (!isRecord(details) || details.codeMode !== true || details.calls !== undefined ||
      (details.status !== "result" && details.status !== "yielded" && details.status !== "terminated") ||
      [details.opaqueOutputs, details.opaqueDeliveryId, details.opaqueScope, details.deliveryPending,
        details.notification, details.droppedTraceCount].some(value => value !== undefined)) return undefined;
  const content = deliveredBlocks(source.content);
  if (!content) return undefined;
  const leadingInformationBlocks = leadingInformation(details, content);
  if (leadingInformationBlocks === undefined) return undefined;

  const byId = new Map((direct ?? []).map(row => [row.record.id, row]));

  const previews = new Map<ActivityRecord, SavedActivityPreview>();
  const deliveredChildren = new Map<ActivityRecord, DeliveredChild>();
  const traces: unknown = details.traces;
  if (traces !== undefined && (!Array.isArray(traces) || traces.length > limit)) return undefined;
  const seenTraceIds = new Set<string>(), claimedImages = new Set<number>();
  const outputImages = content.filter(block => block.type === "image");
  for (const trace of traces ?? []) {
    if (!isRecord(trace) || typeof trace.id !== "string" || !trace.id || seenTraceIds.has(trace.id) ||
        typeof trace.name !== "string" || !trace.name || !Array.isArray(trace.nativeCallIds) ||
        trace.nativeCallIds.length !== 1 || typeof trace.nativeCallIds[0] !== "string") return undefined;
    seenTraceIds.add(trace.id);
    const row = byId.get(trace.nativeCallIds[0]);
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

    const preview: OutputBlock[] = [];
    if (trace.name !== record.name) preview.push({type: "text", text: "Reported as: " + trace.name});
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

    const retainedRequest = args && Object.freeze({id: record.id, name: record.name, args,
      isError: record.status === "error", durationMs: record.durationMs});
    previews.set(record, Object.freeze({kind: "saved-preview", ordinal: record.ordinal,
      ...(withEmittedImages ? {withEmittedImages} : {}),
      content: Object.freeze(preview.map(block => Object.freeze(block))), ...(retainedRequest ? {retainedRequest} : {})}));
    // The renderer must not widen delivery or replace text that exists only in the saved preview.
    if (trace.result !== undefined && referenceCount === 0 &&
        (error === undefined || delivered.some(block => block.type === "text" && block.text === error))) {
      deliveredChildren.set(record, {args, result: trace.result});
    }
  }

  if (previews.size !== byId.size) return undefined;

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
