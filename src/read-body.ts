import { type observeBody, UNREADABLE_REPORT } from "./tool-metrics.ts";
import { INTENT_FIELD, isRecord } from "./intent.ts";
import { displayMetadata, inspectOption } from "./control-options.ts";
import type { ParameterSchema } from "./schema-capability.ts";

type ReadOption = "standard" | "explicit" | undefined;
export interface ReadOptions {
  readonly offset: ReadOption;
  readonly limit: ReadOption;
}
export interface FileRead extends ReadOptions { readonly kind: "native-compatible-read" }
export type ReadBodyCount = Readonly<{ lines: number; source: "truncation" | "body" | "limited-body" }>;
export interface ReadRequest {
  readonly offset: "supplied" | "omitted" | "unobserved";
  readonly first: number | undefined;
  readonly maximum: number | undefined;
}

/** A named Read may offer fewer options than the full native body protocol. */
export function readOptions({direct, controls: parameters}: ParameterSchema): ReadOptions | undefined {
  try {
    if (!direct || !parameters) return undefined;
    const {properties, required} = parameters;
    if (!required?.includes("path") || !Object.hasOwn(properties, "path") ||
        !isRecord(properties.path) || properties.path.type !== "string") return undefined;

    for (const key of required) if (!Object.hasOwn(properties, key) || key === "offset" || key === "limit") return undefined;
    for (const [key, field] of Object.entries(properties)) {
      if (key === "path") continue;
      if (key === "offset" || key === "limit") {
        if (!isRecord(field) || field.type !== "number") return undefined;
      } else if (!displayMetadata(inspectOption(field, key, parameters), undefined)) return undefined;
    }
    const option = (key: "offset" | "limit"): ReadOption => {
      const field = properties[key];
      if (!isRecord(field)) return undefined;
      return !Object.hasOwn(field, "default") || key === "offset" && field.default === 1 ? "standard" : "explicit";
    };
    return {offset: option("offset"), limit: option("limit")};
  } catch { return undefined; }
}

export function readCapability(options: ReadOptions | undefined): FileRead | undefined {
  return options?.offset && options.limit ? Object.freeze({kind: "native-compatible-read", ...options}) : undefined;
}

const stock: ReadOptions = {offset: "standard", limit: "standard"};

export function historicalRead(args: Record<string, unknown> | undefined): ReadOptions | undefined {
  if (!args || typeof args.path !== "string" || !Object.hasOwn(args, "path")) return undefined;
  for (const [key, value] of Object.entries(args)) {
    if (key === "path" || key === INTENT_FIELD && (value === null || typeof value === "string")) continue;
    if ((key !== "offset" && key !== "limit") || !Number.isFinite(value)) return undefined;
  }
  return stock;
}

function firstLine(options: ReadOptions, args: Record<string, unknown>, omitted: boolean): number | undefined {
  if (!options.offset) return undefined;
  if (whole(args.offset)) return Math.max(1, args.offset);
  return omitted && options.offset === "standard" && !Object.hasOwn(args, "offset") ? 1 : undefined;
}

export function readRequest(options: ReadOptions, args: Record<string, unknown> | undefined, complete: boolean): ReadRequest {
  const maximum = options.limit && whole(args?.limit) ? args.limit : undefined;
  const offset = args && Object.hasOwn(args, "offset") ? "supplied" : args && complete ? "omitted" : "unobserved";
  return {offset, first: args && firstLine(options, args, offset === "omitted"), maximum};
}

function bodyLines(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const limitNotice = /\n\n\[([1-9]\d*) more lines in file\. Use offset=(\d+) to continue\.\]$/;

const automaticNotice = /(?:^|\n\n)\[Showing lines [^\n]*\]$|^\[Line \d+ is [^\n]+, exceeds [^\n]+ limit\. Use bash: [\s\S]*\]$/;

export interface ReadSelection {
  readonly start: number | undefined;
  readonly limit: number | undefined;
  readonly explicitLimit: boolean;
}

export function readSelection(capability: FileRead | undefined, request: ReadRequest | undefined,
  args: Record<string, unknown> | undefined): ReadSelection | undefined {
  if (!capability || !request || typeof args?.path !== "string") return undefined;
  const {first: start, maximum: limit} = request;
  if ((args.offset !== undefined && start === undefined) || (args.limit !== undefined && limit === undefined)) return undefined;
  return {start, limit, explicitLimit: capability.limit === "explicit"};
}

type Truncation = readonly [body: string, lines: number, bytes: number, firstLineExceedsLimit: boolean,
  truncated: boolean, truncatedBy: "lines" | "bytes" | undefined];
export type ReadBodyEvidence = readonly [text: string, ...truncation: [] | Truncation];

export function observeReadBody(result: unknown, body: ReturnType<typeof observeBody>): ReadBodyEvidence | undefined {
  try {
    if (body.texts?.length !== 1 || !isRecord(result)) return undefined;
    const text = body.texts[0]!;
    const details = result.details;
    if (details === UNREADABLE_REPORT) return undefined;
    const metadata = isRecord(details) ? details.truncation : undefined;
    if (metadata === undefined) return [text];
    if (!isRecord(metadata)) return undefined;
    const {content, outputLines, outputBytes, totalLines, firstLineExceedsLimit, truncated, truncatedBy} = metadata;
    if (typeof content !== "string" || !whole(outputLines) || !whole(outputBytes) || !whole(totalLines) ||
      outputLines > totalLines || typeof firstLineExceedsLimit !== "boolean" || typeof truncated !== "boolean") return undefined;
    const by = truncatedBy === "lines" || truncatedBy === "bytes" ? truncatedBy : undefined;
    return [text, content, outputLines, outputBytes, firstLineExceedsLimit, truncated, by];
  } catch { return undefined; }
}

// A delivered body can outlive the range used to interpret a generated footer.
type ReadReport =
  | {kind: "truncation"; lines: number; start?: number}
  | {kind: "body"; lines: number; slots: number; footer: {slots: number; next: number} | undefined};

export function readReport(evidence: ReadBodyEvidence | undefined): ReadReport | undefined {
  if (!evidence) return undefined;
  const [text, ...truncation] = evidence;
  if (/^Read image file \[[^\n]+\]/.test(text)) return undefined;
  if (truncation.length !== 0) {
    const [body, lines, bytes, firstLineExceedsLimit, truncated, by] = truncation;
    if (Buffer.byteLength(body, "utf8") !== bytes) return undefined;
    if (firstLineExceedsLimit) {
      const notice = /^\[Line (\d+) is [^\n]+, exceeds [^\n]+ limit\. Use bash: [\s\S]*\]$/.exec(text);
      return truncated && by === "bytes" && body === "" && lines === 0 && notice
        ? {kind: "truncation", lines: 0, start: Number(notice[1])} : undefined;
    }
    if (!truncated) return text === body && bodyLines(text) === lines ? {kind: "truncation", lines} : undefined;
    if (!by || lines === 0 || body.split("\n").length !== lines) return undefined;
    const suffix = text.slice(body.length);
    const notice = /^\n\n\[Showing lines (\d+)-(\d+) of (\d+)( \([^\n]+ limit\))?\. Use offset=(\d+) to continue\.\]$/.exec(suffix);
    if (!text.startsWith(body) || !notice) return undefined;
    const start = Number(notice[1]), end = start + (lines - 1);
    if (!Number.isSafeInteger(end + 1) || Number(notice[2]) !== end || Number(notice[3]) < end ||
      Number(notice[5]) !== end + 1 || Boolean(notice[4]) !== (by === "bytes")) return undefined;
    return {kind: "truncation", lines, start};
  }
  if (automaticNotice.test(text)) return undefined;
  const notice = limitNotice.exec(text);
  const slots = text === "" ? 0 : text.split("\n").length;
  const footer = notice ? {slots: notice.index === 0 ? 0 : text.slice(0, notice.index).split("\n").length, next: Number(notice[2])} : undefined;
  return {kind: "body", lines: slots - (text.endsWith("\n") ? 1 : 0), slots, footer};
}

export function measureReadBody(selection: ReadSelection | undefined, report: ReadReport | undefined): ReadBodyCount | undefined {
  if (!selection || !report) return undefined;
  const {start, limit, explicitLimit} = selection;
  if (report.kind === "truncation") {
    if (report.start !== undefined && report.start !== start || limit !== undefined && report.lines > limit) return undefined;
    return {lines: report.lines, source: "truncation"};
  }
  const {footer, slots, lines} = report;
  if (limit === undefined && explicitLimit && footer) return undefined;
  if (limit !== undefined && slots > limit) {
    if (!footer || start === undefined || !Number.isSafeInteger(start + limit) || footer.next !== start + limit) return undefined;
    // An empty prefix can represent either no selected slot or a single blank one.
    if (footer.slots !== limit && !(footer.slots === 0 && limit === 1)) return undefined;
    return {lines: limit, source: "limited-body"};
  }
  return {lines, source: "body"};
}
