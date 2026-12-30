import type { KnownToolOperation } from "./classify.ts";
import { isRecord } from "./intent.ts";
import type { EditDelta } from "./edit-delta.ts";
import type { ReadBodyCount } from "./read-body.ts";

export type Measurement<T> =
  | Readonly<{ kind: "not-applicable" }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "known"; value: T }>;

export interface SummaryMetrics {
  readonly read: Measurement<ReadBodyCount>;
  readonly submitted: Measurement<number>;
  readonly applied: Measurement<EditDelta>;
}

export type ReturnedOutput = Readonly<{ kind: "text"; lines: number }> | Readonly<{ kind: "image" }> | Readonly<{ kind: "unavailable" }>;
export const UNAVAILABLE_OUTPUT: ReturnedOutput = Object.freeze({kind: "unavailable"});
const IMAGE_OUTPUT: ReturnedOutput = Object.freeze({kind: "image"});

export function countTextLines(blocks: readonly string[]): number {
  if (blocks.length === 1 && blocks[0] === "") return 0;
  let lines = blocks.length;
  for (const text of blocks) {
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
  }
  return lines;
}

export const UNREADABLE_REPORT = Symbol("unreadable result metadata");
export type BodyPresence = "absent" | "present" | "unknown";

// Body text stays at ingress. Most summaries only need presence and media.
class Body {
  constructor(readonly presence: BodyPresence, readonly image = false, readonly texts?: readonly string[]) {}
}
const absent = new Body("absent");
const unknown = new Body("unknown");
const opaque = new Body("present");
const image = new Body("present", true);

export function observeBody(result: {readonly content?: unknown} | undefined, needText = true): Body {
  let blocks;
  try {
    blocks = result?.content;
    if (blocks === undefined) return absent;
    if (!Array.isArray(blocks)) return unknown;
  } catch { return unknown; }

  let texts: string[] | undefined = needText ? [] : undefined;
  try {
    const size = blocks.length;
    for (let index = 0; index < size; index++) {
      try {
        const block = blocks[index];
        const type = isRecord(block) ? block.type : undefined;
        if (type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") return image;
        if (!texts) continue;
        const value = type === "text" ? block.text : undefined;
        if (typeof value === "string") texts.push(value);
        else texts = undefined;
      } catch { texts = undefined; }
    }
    if (texts?.length) return new Body("present", false, texts);
  } catch { /* The list itself was observed. */ }
  return opaque;
}

export function returnedOutput(body: Body, countText?: typeof countTextLines): ReturnedOutput {
  if (body.image) return IMAGE_OUTPUT;
  return countText && body.texts ? {kind: "text", lines: countText(body.texts)} : UNAVAILABLE_OUTPUT;
}

const notApplicable = Object.freeze({ kind: "not-applicable" } as const);
const unavailable = Object.freeze({ kind: "unavailable" } as const);
export const NO_SUMMARY_METRICS: SummaryMetrics = Object.freeze({
  read: notApplicable,
  submitted: notApplicable,
  applied: notApplicable,
});

function measured<T>(applicable: boolean, value: T | undefined): Measurement<T> {
  if (!applicable) return notApplicable;
  return value === undefined ? unavailable : { kind: "known", value };
}

export function summaryMetrics(operation: KnownToolOperation | undefined, read: ReadBodyCount | undefined,
  submitted: number | undefined, applied: EditDelta | undefined): SummaryMetrics {
  if (operation !== "read" && operation !== "edit" && operation !== "write") return NO_SUMMARY_METRICS;
  return {
    read: measured(operation === "read", read),
    submitted: measured(operation === "write", submitted),
    applied: measured(operation === "edit" || operation === "write", applied),
  };
}
