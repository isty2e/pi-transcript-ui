import { INTENT_FIELD, isRecord } from "./intent.ts";
import { displayMetadata, inspectOption } from "./control-options.ts";
import { controlObject, supportedDirectSchema } from "./schema-capability.ts";

type ReadOption = "standard" | "explicit" | undefined;
export interface ReadOptions {
  readonly offset: ReadOption;
  readonly limit: ReadOption;
}
export interface FileRead extends ReadOptions { readonly kind: "native-compatible-read" }
export type ReadBodyCount = Readonly<{ lines: number; source: "truncation" | "body" | "limited-body" }>;
export interface ReadRequest { readonly first: number | undefined; readonly maximum: number | undefined }

/** A named Read may offer fewer options than the full native body protocol. */
export function readOptions(parameters: unknown): ReadOptions | undefined {
  try {
    if (!supportedDirectSchema(parameters) || !controlObject(parameters)) return undefined;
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

export function fileReadFor(parameters: unknown): FileRead | undefined {
  const options = readOptions(parameters);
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
  const first = args && firstLine(options, args, complete && maximum !== undefined);
  return {first, maximum};
}

function bodyLines(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const limitNotice = /\n\n\[([1-9]\d*) more lines in file\. Use offset=(\d+) to continue\.\]$/;

const automaticNotice = /(?:^|\n\n)\[Showing lines [^\n]*\]$|^\[Line \d+ is [^\n]+, exceeds [^\n]+ limit\. Use bash: [\s\S]*\]$/;

type Truncation = readonly [body: string, lines: number, bytes: number, firstLineExceedsLimit: boolean,
  truncated: boolean, truncatedBy: "lines" | "bytes" | undefined];
export type ReadBodyEvidence = readonly [text: string, start: number | undefined, limit: number | undefined, ...truncation: [] | Truncation];

export function observeReadBody(
  capability: FileRead | undefined,
  args: unknown,
  result: unknown,
  partial = false,
): ReadBodyEvidence | undefined {
  try {
    if (!capability || partial || !isRecord(args) || typeof args.path !== "string" ||
      !isRecord(result) || result.isError === true) return undefined;
    const { offset, limit } = args;
    if ((offset !== undefined && !whole(offset)) || (limit !== undefined && !whole(limit))) return undefined;

    const start = firstLine(capability, args, true);
    if (!Array.isArray(result.content) || result.content.length !== 1) return undefined;
    const block = result.content[0];
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
    const text = block.text;
    const metadata = isRecord(result.details) ? result.details.truncation : undefined;
    if (metadata === undefined) {
      // With an implicit limit the suffix could be either file text or a generated notice.
      if (limit === undefined && capability.limit === "explicit" && limitNotice.test(text)) return undefined;
      return [text, start, limit];
    }
    if (!isRecord(metadata)) return undefined;
    const {content, outputLines, outputBytes, totalLines, firstLineExceedsLimit, truncated, truncatedBy} = metadata;
    if (typeof content !== "string" || !whole(outputLines) || !whole(outputBytes) || !whole(totalLines) ||
      outputLines > totalLines || (limit !== undefined && outputLines > limit) ||
      typeof firstLineExceedsLimit !== "boolean" || typeof truncated !== "boolean") return undefined;
    const by = truncatedBy === "lines" || truncatedBy === "bytes" ? truncatedBy : undefined;
    return [text, start, limit, content, outputLines, outputBytes, firstLineExceedsLimit, truncated, by];
  } catch {
    return undefined;
  }
}

/** Count only returned native-compatible text bodies; ambiguity is unknown, never a guessed zero. */
export function measureReadBody(evidence: ReadBodyEvidence | undefined): ReadBodyCount | undefined {
  if (!evidence) return undefined;
  const [text, start, limit, ...truncation] = evidence;
  // Image processing can return only a description on failure/non-vision paths.
  if (/^Read image file \[[^\n]+\]/.test(text)) return undefined;

  if (truncation.length !== 0) {
    const [body, lines, bytes, firstLineExceedsLimit, truncated, by] = truncation;
    if (Buffer.byteLength(body, "utf8") !== bytes) return undefined;
    if (firstLineExceedsLimit) {
      const notice = /^\[Line (\d+) is [^\n]+, exceeds [^\n]+ limit\. Use bash: [\s\S]*\]$/.exec(text);
      return truncated && by === "bytes" && body === "" && lines === 0 && notice && Number(notice[1]) === start
        ? { lines: 0, source: "truncation" } : undefined;
    }
    if (!truncated) return text === body && bodyLines(text) === lines ? { lines, source: "truncation" } : undefined;
    if (!by || lines === 0 || start === undefined) return undefined;

    // Truncated output joins selected slots: its final blank selected line still counts.
    if (body.split("\n").length !== lines) return undefined;
    const end = start + (lines - 1);
    if (!Number.isSafeInteger(end + 1)) return undefined;
    const suffix = text.slice(body.length);
    const notice = /^\n\n\[Showing lines (\d+)-(\d+) of (\d+)( \([^\n]+ limit\))?\. Use offset=(\d+) to continue\.\]$/.exec(suffix);
    if (!text.startsWith(body) || !notice || Number(notice[1]) !== start ||
      Number(notice[2]) !== end || Number(notice[3]) < end || Number(notice[5]) !== end + 1 ||
      Boolean(notice[4]) !== (by === "bytes")) return undefined;

    return { lines, source: "truncation" };
  }

  // A missing automatic-truncation record cannot be reconstructed from a notice alone.
  if (automaticNotice.test(text)) return undefined;
  if (limit !== undefined && text.split("\n").length > limit && !(limit === 0 && text === "")) {
    const footer = limitNotice.exec(text);
    if (!footer || start === undefined || !Number.isSafeInteger(start + limit) || Number(footer[2]) !== start + limit) return undefined;
    const body = text.slice(0, footer.index);
    if (limit === 0 ? body !== "" : body.split("\n").length !== limit) return undefined;
    return { lines: limit, source: "limited-body" };
  }
  return { lines: bodyLines(text), source: "body" };
}

export function readBodyCount(capability: FileRead | undefined, args: unknown, result: unknown, partial = false): ReadBodyCount | undefined {
  return measureReadBody(observeReadBody(capability, args, result, partial));
}
