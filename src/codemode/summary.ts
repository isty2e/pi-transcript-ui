import { outputCaption } from "../caption-text.ts";
import { isRecord } from "../intent.ts";
import { nativeScript } from "../schema-capability.ts";
import { countActivities, type ActivityCounts, type ToolActivity } from "../activity-counts.ts";
import { recordedToolActivity, type RecordedToolActivity } from "../tool-summary.ts";
import type { ToolPhase } from "../tool-phase.ts";
import { argumentPreview } from "./argument-preview.ts";
import { activityRecords, type ActivityRecord, type ParentOutcome, type ScriptOutput } from "./model.ts";

export function hasNewOutput(output: ScriptOutput | undefined): boolean | undefined {
  return output?.content.some((block, index) =>
    index >= (output.leadingInformationBlocks ?? 0) && (block.type !== "text" || block.text !== ""));
}

export function continuationCaption(outcome: ParentOutcome | undefined, stop: boolean, output: ScriptOutput | undefined) {
  if (outcome?.isError) return "Script failed";
  if (outcome?.cell === "terminated") return "Script terminated";
  if (stop) return "Requested stop";
  const received = hasNewOutput(output);
  return received === undefined ? "Checked output" : outputCaption(received);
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
  readonly identified: boolean;
}

type DescribeActivity = (record: ActivityRecord) => RecordedToolActivity | undefined;

function nestedCalls(records: readonly ActivityRecord[] | undefined, phase: ToolPhase, describe?: DescribeActivity): CodemodeSummary["calls"] {
  if (!records) return undefined;
  let running = 0, completionUnknown = 0, errors = 0, cancelled = 0;
  const kinds: (ToolActivity | undefined)[] = [];

  for (const call of records) {
    const fact = describe?.(call);
    kinds.push(fact?.activity);
    if (call.status === "cancelled") cancelled++;
    else if (call.status === "error" || fact?.verdict === "error") errors++;
    else if (call.status === "running" && !fact?.verdict) {
      if (phase === "settled") completionUnknown++;
      else running++;
    }
  }

  return { ...countActivities(kinds), running, errors, cancelled,
    ...(completionUnknown ? {completionUnknown} : {}) };
}

export function summarizeActivity(records: readonly ActivityRecord[] | undefined, phase: ToolPhase, describe?: DescribeActivity): CodemodeSummary {
  return { phase, calls: nestedCalls(records, phase, describe) };
}

/** Project Pi's recorded codemode facts without interpreting the script or result text. */
export function codemodeSummary({ toolName, args, result, phase, parameters, complete = true }: {
  readonly parameters?: unknown;
  readonly complete?: boolean;
  readonly toolName: string;
  readonly args: unknown;
  readonly result: unknown;
  readonly phase: ToolPhase;
}): CodemodeSummary | undefined {
  try {
    if (!nativeScript(toolName, parameters, args, complete)) return undefined;
    const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
    return summarizeActivity(activityRecords(details?.calls), phase,
      record => recordedToolActivity(record.name, argumentPreview(record.preview), undefined));
  } catch { return undefined; }
}

export function nativeInvocation(input: Parameters<typeof codemodeSummary>[0]): CodeInvocationSummary | undefined {
  const activity = codemodeSummary(input);
  if (!activity) return undefined;
  const result = isRecord(input.result) ? input.result : undefined;
  const details = isRecord(result?.details) ? result.details : undefined;
  const linked = input.phase === "settled" && activity.calls && result && result.terminate !== true &&
    details && details.codeMode !== true && details.opaqueScope === undefined && details.opaqueOutputs === undefined &&
    details.opaqueDeliveryId === undefined && details.deliveryPending === undefined;
  return {activity, identified: true, outcome: linked && typeof result.isError === "boolean"
    ? {isError: result.isError, durationMs: undefined} : undefined};
}
