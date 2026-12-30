import { outputCaption } from "../caption-text.ts";
import { isRecord } from "../intent.ts";
import { countActivities, type ActivityCounts, type ToolActivity } from "../activity-counts.ts";
import { deliveredFacts, prepareToolSummary, ReportedResult, summaryActivity,
  type CallIngress, type SubmittedRequest, type SummaryResult, type ToolSummary } from "../tool-summary.ts";
import type { BodyPresence } from "../tool-metrics.ts";
import type { ToolPhase } from "../tool-phase.ts";
import { argumentPreview } from "./argument-preview.ts";
import { activityRecords, nativeDelivery, type ActivityRecord, type ParentOutcome, type ScriptOutput } from "./model.ts";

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

export function summarizeActivity(children: readonly ToolSummary[] | undefined, phase: ToolPhase): CodemodeSummary {
  if (!children) return {phase, calls: undefined};
  let running = 0, completionUnknown = 0, errors = 0, cancelled = 0;
  const kinds: (ToolActivity | undefined)[] = [];
  for (const child of children) {
    kinds.push(summaryActivity(child));
    switch (child.status) {
      case "cancelled": cancelled++; break;
      case "error": errors++; break;
      case "running": running++; break;
      case "unknown": completionUnknown++; break;
    }
  }
  return {phase, calls: {...countActivities(kinds), running, errors, cancelled,
    ...(completionUnknown ? {completionUnknown} : {})}};
}

type ChildEvidence = Pick<Parameters<typeof prepareToolSummary>[0], "request" | "result" | "parameters" | "code" |
  "pathBase" | "savedShell" | "missingShell"> & {body?: BodyPresence | undefined};

export function childSummary(record: ActivityRecord, parentFinal: boolean, evidence: ChildEvidence,
  ingress?: CallIngress, commit: boolean | import("../transcript/observation.ts").CallBatch = false): ToolSummary {
  const {body, ...facts} = evidence;
  const input = {...facts, toolName: record.name, recordedDurationMs: record.durationMs,
    lifecycle: {kind: "activity" as const, status: record.status, parentFinal, body}, preview: record.preview};
  const call = ingress ? ingress.prepare(input, commit) : prepareToolSummary(input);
  if (evidence.code || !call.native) return call.finish();
  return call.finish(nativeResult(evidence.result, call.phase, call.resultError));
}

export function captureReport(toolName: string, result: SummaryResult, fields: SubmittedRequest["replies"] | undefined): ReportedResult {
  const facts = deliveredFacts(toolName, result, fields);
  const candidate = fields ? fields.native : toolName === "codemode";
  return new ReportedResult(facts, candidate ? nativeInvocation(result, "settled", facts.isError) : undefined);
}

export function nativeResult(result: SummaryResult | ReportedResult | undefined, phase: ToolPhase, resultError: boolean | undefined) {
  return result instanceof ReportedResult ? result.native : nativeInvocation(result, phase, resultError);
}

function nativeInvocation(source: unknown, phase: ToolPhase, resultError: boolean | undefined): CodeInvocationSummary | undefined {
  try {
    const result = isRecord(source) ? source : undefined;
    const detail = result?.details;
    const details = isRecord(detail) ? detail : undefined;
    const children = activityRecords(details?.calls)?.map(record => childSummary(record, phase === "settled", {
      request: argumentPreview(record.preview), result: undefined, parameters: undefined,
    }));
    const activity = summarizeActivity(children, phase);
    const linked = phase === "settled" && activity.calls && result && result.terminate !== true &&
      details && nativeDelivery(details);
    return {activity, identified: true, outcome: linked && typeof resultError === "boolean"
      ? {isError: resultError, durationMs: undefined} : undefined};
  } catch { return undefined; }
}
