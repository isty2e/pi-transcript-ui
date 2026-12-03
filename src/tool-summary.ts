import { isAbsolute, normalize, resolve } from "node:path";
import { isRecord } from "./intent.js";
import { builtInToolOperation, operationKind, recognizedToolOperation,
  type FileCapabilities, type KnownToolOperation, type OperationKind } from "./classify.js";
import { codemodeLine, displayFor, recordedActivityLine, requestOnlyLine, runningLine, settledLine, shellSessionDisplay,
  type LineParts, type ToolDisplay, type RowLayout } from "./display.js";
import { countTextLines, returnedOutput, summaryMetrics, UNAVAILABLE_OUTPUT,
  type ReturnedOutput, type SummaryMetrics } from "./tool-metrics.js";
import { requestedWrittenLineCount } from "./file-mutation.js";
import { isShellSessionTool, shellSessionSummary, type ShellSessionSummary } from "./shell-session-summary.js";
import { observeReadBody, type ReadBodyEvidence } from "./read-body.js";
import type { RequestedPatchSummary } from "./patch-request.js";
import type { CodeInvocationSummary, CodemodeSummary } from "./codemode/summary.js";
import { toolDurationMs } from "./tool-duration.js";
import type { ToolPhase } from "./tool-phase.js";
import { usesSuccessMarker } from "./transcript-appearance.js";

export interface SummaryRequest {
  readonly args: unknown;
  readonly complete: boolean;
  readonly source: "live" | "recorded" | "preview";
}
export type SummaryStatus = "running" | "ok" | "error" | "cancelled" | "unknown";
export interface SummaryResult { readonly content?: unknown; readonly details?: unknown; readonly isError?: boolean; readonly durationMs?: unknown }
export interface ReadPathBase { readonly cwd: string | undefined; readonly home: string | undefined }
interface SummaryInput {
  readonly toolName: string;
  readonly request: SummaryRequest | undefined;
  readonly result: SummaryResult | undefined;
  readonly lifecycle: Readonly<{kind: "native"; phase: ToolPhase}> | Readonly<{kind: "activity"; status: Exclude<SummaryStatus, "unknown">; parentFinal: boolean}>;
  readonly parameters: unknown;
  readonly capabilities: FileCapabilities;
  readonly code?: CodeInvocationSummary | undefined;
  readonly recordedDurationMs?: number | undefined;
  readonly readBase?: ReadPathBase | undefined;
  readonly preview?: string | undefined;
  readonly declaredAction?: ToolDisplay["action"] | undefined;
}
export interface ToolSummary {
  readonly toolName: string;
  readonly operation: OperationKind | "code";
  readonly knownOperation: KnownToolOperation | undefined;
  readonly display: ToolDisplay | null;
  readonly metrics: SummaryMetrics;
  readonly shell: ShellSessionSummary | undefined;
  readonly phase: ToolPhase;
  readonly status: SummaryStatus;
  readonly resultReceived: boolean;
  readonly reportedSuccess: boolean;
  readonly readPath: string | undefined;
  readonly output: ReturnedOutput;
  readonly requestedPatch: RequestedPatchSummary | undefined;
  readonly code: CodemodeSummary | undefined;
  readonly durationMs: number | undefined;
  readonly requestedExtent: string | undefined;
  readonly requestedLines: number | undefined;
  readonly preview: string | undefined;
  readonly declaredAction: ToolDisplay["action"] | undefined;
}

interface ReadObservation {
  readonly body: ReadBodyEvidence | undefined;
  readonly output: ReturnedOutput;
}

function comparableReadPath(path: unknown, base: ReadPathBase | undefined): string | undefined {
  if (typeof path !== "string" || path.includes("\0")) return undefined;
  let target = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (!target || target.startsWith("file:")) return undefined;
  if (process.platform === "win32" && (/^[a-z]:(?![/\\])/i.test(target) || /^[/\\](?![/\\])/.test(target))) return undefined;
  if (target === "~" || target.startsWith("~/") || (process.platform === "win32" && target.startsWith("~\\"))) {
    if (!base?.home || !isAbsolute(base.home)) return undefined;
    target = base.home + target.slice(1);
  }
  if (isAbsolute(target)) return normalize(target);
  return base?.cwd && isAbsolute(base.cwd) ? resolve(base.cwd, target) : undefined;
}

function requestedExtent(request: SummaryRequest | undefined): string | undefined {
  if (!request || !isRecord(request.args)) return undefined;
  const args = request.args;
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

  const explicitStart = valid(args.offset) ? Math.max(1, args.offset) : undefined;
  const limit = valid(args.limit) ? args.limit : undefined;
  const start = explicitStart ?? (request.complete && !Object.hasOwn(args, "offset") && limit !== undefined ? 1 : undefined);

  if (limit === 0) return "requested 0 lines";
  if (start !== undefined && limit !== undefined && Number.isSafeInteger(start + limit - 1)) return `requested lines ${start}–${start + limit - 1}`;
  if (start !== undefined) return `requested from line ${start}${limit === undefined ? "" : `; up to ${limit} lines`}`;
  return limit === undefined ? undefined : `requested up to ${limit} lines`;
}

/** Interpret one selected request and independently supplied outcome; a body is not summary authority. */
export function interpretToolSummary(input: SummaryInput, observedRead?: ReadObservation, countText = countTextLines): ToolSummary {
  const {toolName, request, result, lifecycle, parameters, capabilities, preview, code} = input;
  const completionUnknown = lifecycle.kind === "activity" && lifecycle.status === "running" && lifecycle.parentFinal && !result;
  const phase = code?.activity.phase ?? (lifecycle.kind === "native" ? lifecycle.phase
    : result || lifecycle.parentFinal || lifecycle.status !== "running" ? "settled" : "running");
  let status: SummaryStatus;
  if (lifecycle.kind === "native") status = (code?.outcome?.isError ?? result?.isError === true) ? "error" : phase === "settled" ? "ok" : "running";
  else if (completionUnknown) status = "unknown";
  else if (lifecycle.status === "cancelled") status = "cancelled";
  else status = result ? result.isError === true ? "error" : "ok" : lifecycle.status;

  const args = request?.args;
  let display = code ? null : displayFor(toolName, args, capabilities.mutation, capabilities.read, capabilities.patch);
  if (!code && !display && request && isRecord(args) && (capabilities.mutation || capabilities.read)) {
    display = {action: capabilities.mutation?.action ?? "Read", target: {kind: "none"}};
  }
  if (toolName === "ls" && request?.complete === false && isRecord(args) && !Object.hasOwn(args, "path")) {
    display = {action: "List", target: {kind: "none"}};
  }

  const shell = code || capabilities.mutation || capabilities.read || capabilities.patch ? undefined
    : shellSessionSummary({toolName, parameters, args, result, isPartial: phase !== "settled", completeRequest: request?.complete ?? false});
  if (shell) display = shellSessionDisplay(shell);

  const knownOperation = code ? "script" : shell ? shell.action === "Run" ? "run" : undefined
    : recognizedToolOperation(toolName, capabilities);
  const operation = code ? "code" : shell ? "execute"
    : knownOperation === undefined ? builtInToolOperation(toolName) : operationKind(knownOperation);
  const metrics = summaryMetrics({operation, args, result, isPartial: phase !== "settled", capabilities}, observedRead);
  const output = phase !== "settled" || operation === "execute" || operation === "code" || operation === "mutate" ? UNAVAILABLE_OUTPUT
    : observedRead?.output ?? returnedOutput(result?.content, operation === "read" ? undefined : countText);
  const readPath = display?.action === "Read" && display.target.kind === "path" && isRecord(args)
    ? comparableReadPath(args.path, input.readBase) : undefined;
  const observedDuration = toolDurationMs(result, lifecycle.kind === "native" && lifecycle.phase !== "settled");
  const durationMs = phase === "settled" && status !== "unknown"
    ? code?.outcome?.durationMs ?? observedDuration ?? input.recordedDurationMs
    : undefined;

  const reportedSuccess = phase === "settled" && status === "ok" &&
    (result !== undefined || lifecycle.kind === "activity" && lifecycle.status === "ok");
  return {toolName, operation, knownOperation, display, shell, phase, status, resultReceived: result !== undefined, reportedSuccess,
    readPath, output, metrics,
    durationMs, code: code?.activity, preview, declaredAction: input.declaredAction,
    requestedPatch: display?.target.kind === "patch-request" ? display.target.request : undefined,
    requestedExtent: !result && phase === "settled" && display?.action === "Read" ? requestedExtent(request) : undefined,
    requestedLines: !result && phase === "settled" ? requestedWrittenLineCount(capabilities.mutation, args) : undefined};
}

/** One memo per native decoration; compare the measured fields, not the mutable result object. */
export function createNativeSummaryReader() {
  let previous: { readonly key: readonly unknown[]; readonly summary: ToolSummary } | undefined;
  let textCount: { text: string; lines: number } | undefined;
  const count = (text: string) => {
    if (textCount?.text !== text) textCount = {text, lines: countTextLines(text)};
    return textCount.lines;
  };
  return (input: SummaryInput): ToolSummary => {
    if (input.code || !input.capabilities.read || input.capabilities.mutation || input.capabilities.patch || input.lifecycle.kind !== "native") {
      previous = undefined;
      const summary = interpretToolSummary(input, undefined, count);
      if (summary.output.kind !== "text") textCount = undefined;
      return summary;
    }
    const { request, result, lifecycle, readBase } = input;
    let args: { path: string | undefined; offset?: number | null | undefined; limit: number | null | undefined } | undefined;
    try {
      if (isRecord(request?.args)) {
        const {path, offset, limit} = request.args;
        const scalar = (field: unknown) => field === undefined || typeof field === "number" ? field : null;
        args = {path: typeof path === "string" ? path : undefined, limit: scalar(limit)};
        if (offset !== undefined || Object.hasOwn(request.args, "offset")) args.offset = scalar(offset);
      }
    } catch {
      previous = undefined;
      return interpretToolSummary(input);
    }
    const body = observeReadBody(input.capabilities.read, args, result, lifecycle.phase !== "settled");
    const hasResult = Boolean(result), isError = result?.isError === true;
    const output = lifecycle.phase === "settled" ? returnedOutput(result?.content) : UNAVAILABLE_OUTPUT;
    const durationMs = toolDurationMs(result, lifecycle.phase !== "settled");
    const readInput: SummaryInput = {
      ...input, request: request && {...request, args}, result: hasResult ? {isError, durationMs} : undefined,
    };
    const key = [input.toolName, input.capabilities.read, lifecycle.phase, readBase?.cwd, readBase?.home,
      process.env["HOME"], input.preview, input.declaredAction, request?.complete, args !== undefined, args?.path, args?.offset,
      args !== undefined && Object.hasOwn(args, "offset"), args?.limit, hasResult, isError, durationMs, output.kind,
      input.recordedDurationMs, ...(body ?? [])];
    if (previous && previous.key.length === key.length && previous.key.every((value, index) => Object.is(value, key[index]))) return previous.summary;
    const summary = interpretToolSummary(readInput, {body, output});
    previous = { key, summary };
    return summary;
  };
}

type SummaryLayout = {intent?: string | null | undefined; layout?: RowLayout};

export function toolSummaryLine(summary: ToolSummary, layoutContext: SummaryLayout = {}): LineParts {
  const parts = projectToolSummary(summary, layoutContext);
  const style = layoutContext.layout?.toolRow?.style;
  const success = style !== undefined && usesSuccessMarker(style) && summary.reportedSuccess &&
    !summary.code && summary.toolName !== "codemode" &&
    (!isShellSessionTool(summary.toolName) || summary.shell?.exitCode === 0);
  return success ? {...parts, accent: {kind: "success-marker"}} : parts;
}

function projectToolSummary(summary: ToolSummary, layoutContext: SummaryLayout): LineParts {
  const {toolName, display, shell, phase, status, resultReceived, output, metrics} = summary;
  const isError = status === "error";
  const context = { ...layoutContext, durationMs: summary.durationMs };
  if (summary.code) return codemodeLine({ summary: summary.code, isError, ...context });
  if (phase !== "settled") return shell ? requestOnlyLine({toolName, display, status, phase, ...context})
    : runningLine(toolName, display, context.intent, context.layout, phase, isError);

  if (resultReceived && status !== "cancelled" && status !== "unknown") {
    if (shell) return requestOnlyLine({toolName, display, status, phase, exitCode: shell.exitCode, ...context});
    return settledLine({toolName, display, outputLines: output.kind === "text" ? output.lines : undefined,
      image: output.kind === "image", isError, metrics, ...context});
  }

  if (!display) return recordedActivityLine(toolName, summary.preview, status, context.layout ?? {}, context.durationMs, summary.declaredAction);
  return requestOnlyLine({toolName, display, status, phase, requestedExtent: summary.requestedExtent,
    requestedLines: summary.requestedLines, ...context});
}
