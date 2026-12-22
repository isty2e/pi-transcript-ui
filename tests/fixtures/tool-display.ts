import { requestOnlyLine, shellSessionDisplay } from "../../src/display.js";
import type { ToolPhase } from "../../src/tool-phase.js";
import type { ShellSessionSummary } from "../../src/shell-session-summary.js";
import { interpretToolSummary, summaryDisplay, type SummaryResult } from "../../src/tool-summary.js";

export function displayFor(name: unknown, args: unknown, parameters?: unknown) {
  if (typeof name !== "string") return null;
  return summaryDisplay(interpretToolSummary({toolName: name, parameters,
    request: {args, complete: true, source: "recorded"}, result: undefined, lifecycle: {kind: "native", phase: "running"}}));
}

export function measuredRead(parameters: unknown, args: unknown, result: SummaryResult | undefined, partial = false) {
  const {metrics} = interpretToolSummary({toolName: "read", parameters,
    request: {args, complete: true, source: "recorded"}, result,
    lifecycle: {kind: "native", phase: partial ? "running" : "settled"}});
  return metrics.read.kind === "known" ? metrics.read.value : undefined;
}

export function shellSessionLine(summary: ShellSessionSummary, isError: boolean, phase: ToolPhase,
  context: Pick<Parameters<typeof requestOnlyLine>[0], "intent" | "layout" | "durationMs"> = {}) {
  const status = isError ? "error" : "ok";
  return requestOnlyLine({toolName: summary.action, display: shellSessionDisplay(summary, phase, status),
    phase, status, exitCode: summary.exitCode, ...context});
}
