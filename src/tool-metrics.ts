import type { OperationKind } from "./classify.js";
import { isRecord } from "./intent.js";
import type { PatchRequest } from "./patch-request.js";
import { editDeltaFor, type EditDelta } from "./edit-delta.js";
import { writtenLineCount, type FileMutation } from "./file-mutation.js";
import { measureReadBody, observeReadBody, type FileRead, type ReadBodyCount, type ReadBodyEvidence } from "./read-body.js";

export interface FileCapabilities {
  readonly mutation: FileMutation | undefined;
  readonly read: FileRead | undefined;
  readonly patch?: PatchRequest | undefined;
}

export type Measurement<T> =
  | Readonly<{ kind: "not-applicable" }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "known"; value: T }>;

export interface SummaryMetrics {
  readonly read: Measurement<ReadBodyCount>;
  readonly written: Measurement<number>;
  readonly patch: Measurement<EditDelta>;
}

export type ReturnedOutput = Readonly<{ kind: "text"; lines: number }> | Readonly<{ kind: "image" }> | Readonly<{ kind: "unavailable" }>;
export const UNAVAILABLE_OUTPUT: ReturnedOutput = Object.freeze({kind: "unavailable"});
const imageOutput: ReturnedOutput = Object.freeze({kind: "image"});

export function countTextLines(text: string): number {
  if (text === "") return 0;
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
  return lines;
}

/** Preserve the first-block count for text-only output. A caption cannot measure an image body. */
export function returnedOutput(content: unknown, countText?: (text: string) => number): ReturnedOutput {
  try {
    if (!Array.isArray(content)) return UNAVAILABLE_OUTPUT;
    let first: string | undefined, textOnly = true, hasText = false;
    for (const block of content) {
      if (isRecord(block) && block.type === "image" && typeof block.data === "string" &&
          typeof block.mimeType === "string") return imageOutput;
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") textOnly = false;
      else {
        first ??= block.text;
        hasText ||= block.text !== "";
      }
    }
    if (!countText || !textOnly || first === undefined || (first === "" && hasText)) return UNAVAILABLE_OUTPUT;
    return {kind: "text", lines: countText(first)};
  } catch {
    return UNAVAILABLE_OUTPUT;
  }
}

const notApplicable = Object.freeze({ kind: "not-applicable" } as const);
const unavailable = Object.freeze({ kind: "unavailable" } as const);
export const NO_SUMMARY_METRICS: SummaryMetrics = Object.freeze({
  read: notApplicable,
  written: notApplicable,
  patch: notApplicable,
});

function measured<T>(applicable: boolean, value: T | undefined): Measurement<T> {
  if (!applicable) return notApplicable;
  return value === undefined ? unavailable : { kind: "known", value };
}

interface MetricInput {
  readonly operation: OperationKind | "code";
  readonly capabilities: FileCapabilities;
  readonly args: unknown;
  readonly result: unknown;
  readonly isPartial: boolean;
}

/** Derive current evidence, never a cached copy of the native tool's lifecycle. */
export function summaryMetrics(input: MetricInput, observedRead?: { readonly body: ReadBodyEvidence | undefined }): SummaryMetrics {
  const { operation, capabilities, args, result, isPartial } = input;
  const readApplicable = operation === "read";
  const writeApplicable = capabilities.mutation?.shape === "content";

  return {
    read: measured(readApplicable, readApplicable
      ? measureReadBody(observedRead ? observedRead.body : observeReadBody(capabilities.read, args, result, isPartial)) : undefined),
    written: measured(writeApplicable, writeApplicable ? writtenLineCount(capabilities.mutation, args, result, isPartial) : undefined),
    patch: measured(capabilities.mutation !== undefined, editDeltaFor(capabilities.mutation, result, isPartial)),
  };
}
