import { isDeepStrictEqual, types } from "node:util";
import { savedShellReceipt } from "../shell-session-summary.ts";
import { isRecord } from "../intent.ts";
import { activeControls, inspectControls, type Control } from "../control-options.ts";
import { controlObject, effectiveOptions } from "../schema-capability.ts";
import { toolDurationMs } from "../tool-duration.ts";
import type { ActivityRecord, SavedActivityPreview, SavedCodeInvocation } from "./model.ts";
import type { OutputBlock } from "./output.ts";

export interface DeliveredChild {
  readonly omittedBytes?: number | undefined;
  readonly args: unknown;
  readonly result: unknown;
}
export interface SavedInvocationRead {
  readonly snapshot: SavedCodeInvocation;
  readonly deliveredChildren: ReadonlyMap<ActivityRecord, DeliveredChild>;
}
export interface RecordedActivity {
  readonly omittedBytes?: number | undefined;
  readonly record: ActivityRecord & {readonly id: string};
  readonly args: Record<string, unknown> | undefined;
}

// An accounted omission can preserve an independent request, never replace one already recorded.
export function confirmsRequest(start: {recorded?: boolean}, delivery: Pick<DeliveredChild, "args" | "omittedBytes">,
  matches: (args: unknown) => boolean): boolean {
  if (delivery.args === undefined) return delivery.omittedBytes !== undefined && !start.recorded;
  if (!matches(delivery.args)) return false;
  start.recorded = true;
  return true;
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

export function confirmsResult(delivered: unknown, observed: Record<string, unknown>): boolean {
  const {content, details, structuredContent} = observed;
  const duplicate = isRecord(delivered) && delivered.structuredContent === undefined && repeatsContent(content, structuredContent);
  return isDeepStrictEqual(delivered, {content, ...(details === undefined ? {} : {details}),
    ...(structuredContent === undefined || duplicate ? {} : {structuredContent})});
}

const programControls = new Map<string, Control>([["code", "string"]]);

export function codeRequest(args: unknown, parameters?: unknown): string | undefined {
  try {
    if (!isRecord(args) || typeof args.code !== "string") return undefined;
    if (parameters !== undefined && !controlObject(parameters)) return undefined;
    const values = parameters ? effectiveOptions(parameters, args) : args;
    const fields = parameters && inspectControls(parameters);
    if (Object.hasOwn(values, "cell_id") ||
        parameters?.required?.some(key => !fields?.has(key) || !Object.hasOwn(values, key) || values[key] === undefined)) return undefined;

    // Open program interfaces can carry extra data. Only declared options can select another mode.
    const options = fields ? Object.fromEntries(Object.entries(values).filter(([key]) => fields.has(key))) : values;
    const active = activeControls(fields, options, programControls);
    return typeof active?.code === "string" ? active.code : undefined;
  } catch { return undefined; }
}

const controls = new Map<string, Control>([
  ["cell_id", "string"], ["terminate", "boolean"], ["max_tokens", "number"], ["yield_time_ms", "number"],
]);

/** Compared only within one named call on the active branch, never across cells. */
export function invocationKey(args: unknown, parameters?: unknown): string | undefined {
  const code = codeRequest(args, parameters);
  if (code !== undefined) return "program:" + code;
  try {
    if (!isRecord(args) || !Object.hasOwn(args, "cell_id") || typeof args.cell_id !== "string" || !args.cell_id) return undefined;

    // A missing declaration allows a historical candidate, not a contradictory declaration.
    if (parameters !== undefined && !controlObject(parameters)) return undefined;
    const values = parameters ? effectiveOptions(parameters, args) : args;
    if (parameters?.required?.some(key => !Object.hasOwn(values, key) || values[key] === undefined)) return undefined;

    const active = activeControls(parameters && inspectControls(parameters), values, controls);
    if (!active || !active.cell_id) return undefined;
    return (active.terminate === true ? "stop:" : "resume:") + active.cell_id;
  } catch { return undefined; }
}

// A branch recheck binds the declaration again. Between rechecks Pi can
// replace the mounted arguments or change them in place.
export function bindSavedRequest(args: unknown, parameters: unknown, key: string) {
  try {
    if (!isRecord(args) || invocationKey(args, parameters) !== key) return undefined;
    const matches = savedRequestMatcher(args, parameters, key);
    return (current: unknown) => {
      try { return isRecord(current) && matches(current); }
      catch { return false; }
    };
  } catch { return undefined; }
}

function savedRequestMatcher(args: Record<string, unknown>, parameters: unknown, key: string) {
  // Continuations must keep all their controls, even when the cell ID still matches.
  if (isContinuation(key)) {
    const controls = {...args}, size = Object.keys(controls).length;
    return (current: Record<string, unknown>) => {
      const names = Object.keys(current);
      return names.length === size && names.every(name => Object.hasOwn(controls, name) && controls[name] === current[name]);
    };
  }

  if (!isRecord(parameters) || !isRecord(parameters.properties))
    return (current: Record<string, unknown>) => invocationKey(current, parameters) === key;

  // Only declared fields and the reserved cell selector affect codeRequest.
  // Keep no opaque extra payloads. A changed input can still name the same program.
  const names = Object.keys(parameters.properties);
  if (!names.includes("cell_id")) names.push("cell_id");
  function snapshot(input: Record<string, unknown>) {
    const fields = names.map(name => Object.getOwnPropertyDescriptor(input, name));
    return fields.some(field => field && (!field.enumerable || !("value" in field))) ? undefined : fields;
  }

  let prior = types.isProxy(args) ? undefined : snapshot(args);
  return (current: Record<string, unknown>) => {
    // A proxy's property reads can disagree with its descriptors.
    if (types.isProxy(current)) return invocationKey(current, parameters) === key;
    // Even an extra field can make the full request unreadable through a getter.
    if (prior?.every((field, i) => {
      const now = Object.getOwnPropertyDescriptor(current, names[i]!);
      if (!field || !now) return field === now;
      return now.enumerable && "value" in now && field.value === now.value;
    }) && Object.keys(current).every(name => !Object.getOwnPropertyDescriptor(current, name)?.get)) return true;

    if (invocationKey(current, parameters) !== key) return false;
    prior = snapshot(current);
    return true;
  };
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

// At the recorder limit an incomplete list can also have lost entire calls.
export const MAX_RECORDED_ACTIVITY = 256;

export function readRecordedInventory(nested: unknown) {
  if (!isRecord(nested) || typeof nested.complete !== "boolean" || !Array.isArray(nested.calls)) return undefined;
  const rows: unknown[] = nested.calls;
  let omissions = 0, explained = rows.length < MAX_RECORDED_ACTIVITY;
  const activities: RecordedActivity[] = [], ids = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id || ids.has(row.id) ||
        typeof row.name !== "string" || !row.name ||
        (row.status !== "ok" && row.status !== "error" && row.status !== "unfinished") ||
        (row.arguments !== undefined && !isRecord(row.arguments))) return undefined;
    if (row.status === "unfinished") explained = false;
    const omittedBytes = !nested.complete && row.arguments === undefined && typeof row.argumentsBytes === "number" &&
      Number.isSafeInteger(row.argumentsBytes) && row.argumentsBytes > 0 ? row.argumentsBytes : undefined;
    if (omittedBytes !== undefined) omissions++;
    else if (row.arguments === undefined || row.argumentsBytes !== undefined) explained = false;

    const record = Object.freeze({
      ordinal: activities.length, name: row.name, id: row.id,
      status: row.status === "unfinished" ? "running" : row.status,
      durationMs: row.status === "unfinished" ? undefined : toolDurationMs(row, false),
      preview: undefined, error: typeof row.error === "string" ? row.error : undefined, cost: undefined,
    } satisfies ActivityRecord);
    activities.push({record, args: row.arguments, omittedBytes});
    ids.add(row.id);
  }
  return {activities, complete: nested.complete, membershipKnown: nested.complete || explained && omissions > 0};
}

function linkedShellReceipt({record, args, omittedBytes}: RecordedActivity, trace: Record<string, unknown>, serialized: string | undefined) {
  const {result, input, preview} = trace;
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

function retainedRequestFor({record, args}: RecordedActivity) {
  return args && Object.freeze({id: record.id, name: record.name, args, durationMs: record.durationMs});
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
export function readSavedCodeInvocation(source: Record<string, unknown>, late?: LateReplies, key?: string, summaryParent?: string): SavedInvocationRead | undefined {
  const inventory = source.nestedCalls === undefined ? undefined : readRecordedInventory(source.nestedCalls);
  if (source.nestedCalls !== undefined && !inventory) return undefined;
  const rows = inventory?.activities;
  const verified = summaryParent && inventory?.membershipKnown &&
    rows?.every(({record}, i) => record.id === summaryParent + "/" + (i + 1)) ? summaryParent : undefined;
  const incomplete = inventory?.complete === false && !verified;
  return readExecDelivery(source, rows, incomplete, late, key, verified);
}

/** The protocol receipt does not require an intact display envelope. */
export function scriptReceipt(source: Record<string, unknown>, key?: string) {
  const details = source.details;
  if (source.terminate === true || !isRecord(details) || details.codeMode !== true || details.calls !== undefined ||
      (details.status !== "result" && details.status !== "yielded" && details.status !== "terminated") ||
      [details.opaqueOutputs, details.opaqueDeliveryId, details.opaqueScope, details.deliveryPending,
        details.notification].some(value => value !== undefined) || !matchesCell(key, details)) return undefined;
  return {details, outcome: {isError: source.isError === true || details.scriptError !== undefined,
    durationMs: toolDurationMs(source, false),
    ...(details.status === "yielded" ? {cell: "continuing" as const}
      : details.status === "terminated" ? {cell: "terminated" as const} : {})}};
}

export function readExecDelivery(source: Record<string, unknown>, direct: readonly RecordedActivity[] | undefined,
  incomplete = false, late?: LateReplies, key?: string, summaryParent?: string): SavedInvocationRead | undefined {
  const receipt = scriptReceipt(source, key);
  if (!receipt) return undefined;
  const {details, outcome} = receipt;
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
    let serialized: string | undefined;
    if (args === undefined && trace.input !== undefined) {
      const hidden = record.name === "write_stdin" ||
        isRecord(trace.input) && ("session_id" in trace.input || "sessionId" in trace.input);
      if (!hidden || row.omittedBytes !== undefined && isRecord(trace.input) && Object.hasOwn(trace.input, "cmd")) {
        try { serialized = JSON.stringify(trace.input); } catch { /* Optional reported input. */ }
      }
      if (!hidden && serialized !== undefined && serialized.length <= 128 * 1024) {
        const text = formatReportedInput(serialized).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g,
          c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
        preview.push({type: "text", text});
      }
    }
    const error = trace.error ?? record.error;
    if (error !== undefined) preview.push({type: "text", text: error});
    if (preview.length || inline.length) preview.unshift({type: "text", text: "Saved preview"});

    const withEmittedImages = referenceCount ? Object.freeze(preview.concat(inline)) : undefined;
    preview.push(...delivered);
    if (referenceCount > 0) preview.push({type: "text", text: referenceCount === 1
      ? "Image shown in Script output." : referenceCount + " images shown in Script output."});

    const retainedRequest = retainedRequestFor(row);
    const shellReceipt = linkedShellReceipt(row, trace, serialized);
    previews.set(record, Object.freeze({kind: "saved-preview", ordinal: record.ordinal,
      ...(shellReceipt ? {shellReceipt} : {}),
      ...(withEmittedImages ? {withEmittedImages} : {}),
      content: Object.freeze(preview.map(block => Object.freeze(block))), ...(retainedRequest ? {retainedRequest} : {})}));
    // The renderer must not widen delivery or replace text that exists only in the saved preview.
    if (trace.result !== undefined && referenceCount === 0 &&
        (error === undefined || delivered.some(block => block.type === "text" && block.text === error))) {
      deliveredChildren.set(record, {args, omittedBytes: row.omittedBytes, result: trace.result});
    }
  }

  if (previews.size !== byId.size) {
    const recorded = isRecord(source.nestedCalls) && source.nestedCalls.complete === true && typeof parent === "string";
    const owner = recorded ? parent : summaryParent;
    if (!owner || incomplete || byId.size - previews.size > dropped + pending) return undefined;
    for (const row of byId.values()) {
      const {record} = row;
      if (previews.has(record)) continue;
      if (record.status === "running" || record.id.lastIndexOf("/") !== owner.length || !record.id.startsWith(owner + "/")) return undefined;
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
    outcome: Object.freeze(outcome),
  })};
}
