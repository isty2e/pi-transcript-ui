import { outputCaption } from "../caption-text.ts";
import { isRecord } from "../intent.ts";
import { countActivities, type ActivityCounts, type ToolActivity } from "../activity-counts.ts";
import { recordedToolActivity } from "../tool-summary.ts";
import type { ToolPhase } from "../tool-phase.ts";
import { argumentPreview } from "./argument-preview.ts";
import { activityRecords, type ActivityRecord, type ParentOutcome, type ScriptOutput } from "./model.ts";

export function hasNewOutput(output: ScriptOutput | undefined): boolean {
  return output?.content.some((block, index) =>
    index >= (output.leadingInformationBlocks ?? 0) && (block.type !== "text" || block.text !== "")) ?? false;
}

export function continuationCaption(outcome: ParentOutcome | undefined, stop: boolean, output: ScriptOutput | undefined) {
  if (outcome?.isError) return "Script failed";
  if (outcome?.cell === "terminated") return "Script terminated";
  if (stop) return "Requested stop";
  return outputCaption(hasNewOutput(output));
}

export interface CodemodeSummary {
  readonly phase: ToolPhase;
  readonly incomplete?: boolean | undefined;
  readonly receipt?: string | undefined;
  readonly cell?: "continuing" | "terminated" | undefined;
  readonly calls: (ActivityCounts & Readonly<{
    running: number;
    completionUnknown?: number;
    errors: number;
    cancelled: number;
  }>) | undefined;
}

export interface CodeInvocationSummary {
  readonly activity: CodemodeSummary;
  readonly outcome: ParentOutcome | undefined;
  readonly identified?: boolean | undefined;
}

function nestedCalls(records: readonly ActivityRecord[] | undefined, phase: ToolPhase, confirmed?: ReadonlyMap<number, boolean>,
    describe?: (record: ActivityRecord) => ToolActivity | undefined): CodemodeSummary["calls"] {
  if (!records) return undefined;
  let running = 0, completionUnknown = 0, errors = 0, cancelled = 0;

  for (const call of records) {
    switch (call.status) {
      case "running":
        if (confirmed?.get(call.ordinal) !== undefined) errors += confirmed.get(call.ordinal) ? 1 : 0;
        else if (phase === "settled") completionUnknown++;
        else running++;
        break;
      case "error": errors++; break;
      case "cancelled": cancelled++; break;
      case "ok": break;
      default: return undefined;
    }
  }

  return { ...countActivities(records.map(record => describe?.(record))), running, errors, cancelled,
    ...(completionUnknown ? {completionUnknown} : {}) };
}

export function summarizeActivity(records: readonly ActivityRecord[] | undefined, phase: ToolPhase, confirmed?: ReadonlyMap<number, boolean>,
    describe?: (record: ActivityRecord) => ToolActivity | undefined): CodemodeSummary {
  return { phase, calls: nestedCalls(records, phase, confirmed, describe) };
}

/** Project Pi's recorded codemode facts without interpreting the script or result text. */
export function codemodeSummary({ toolName, args, result, phase }: {
  readonly toolName: string;
  readonly args: unknown;
  readonly result: unknown;
  readonly phase: ToolPhase;
}): CodemodeSummary | undefined {
  try {
    if (toolName !== "codemode" || !isRecord(args) || typeof args.code !== "string") return undefined;
    const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
    return summarizeActivity(activityRecords(details?.calls), phase, undefined,
      record => recordedToolActivity(record.name, argumentPreview(record.preview), undefined));
  } catch { return undefined; }
}
