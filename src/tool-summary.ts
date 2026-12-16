import { isAbsolute, normalize, resolve } from "node:path";
import type { CompactShell } from "./command-preview.ts";
import { INTENT_FIELD, isRecord } from "./intent.ts";
import { requestDeclaration, supportedDirectSchema } from "./schema-capability.ts";
import { builtInToolOperation, operationKind, recognizedToolOperation,
  type FileCapabilities, type KnownToolOperation, type OperationKind } from "./classify.ts";
import { codemodeLine, displayFor, recordedActivityLine, requestOnlyLine, runningLine, settledLine, shellSessionDisplay,
  type LineParts, type ToolDisplay, type RowLayout } from "./display.ts";
import { countTextLines, returnedOutput, summaryMetrics, UNAVAILABLE_OUTPUT,
  type ReturnedOutput, type SummaryMetrics } from "./tool-metrics.ts";
import { fileMutationFor, fileMutationPath, requestedWrittenLineCount } from "./file-mutation.ts";
import { isShellSessionTool, shellSessionSummary, type ShellSessionSummary } from "./shell-session-summary.ts";
import { webRequest } from "./web-request.ts";
import { fileReadFor, observeReadBody, type ReadBodyEvidence } from "./read-body.ts";
import { createPatchRequestParser, type RequestedPatchSummary } from "./patch-request.ts";
import type { ToolActivity } from "./activity-counts.ts";
import type { CodeInvocationSummary, CodemodeSummary } from "./codemode/summary.ts";
import { toolDurationMs } from "./tool-duration.ts";
import type { ToolPhase } from "./tool-phase.ts";
import { usesSuccessMarker } from "./transcript-appearance.ts";

export interface SummaryRequest {
  readonly args: unknown;
  readonly complete: boolean;
  readonly source: "live" | "recorded" | "preview";
}
export type SummaryStatus = "running" | "ok" | "error" | "cancelled" | "unknown";
export interface SummaryResult { readonly content?: unknown; readonly details?: unknown; readonly isError?: boolean; readonly durationMs?: unknown }
export interface SummaryPathBase { readonly cwd: string | undefined; readonly home: string | undefined }
interface SummaryInput {
  readonly toolName: string;
  readonly request: SummaryRequest | undefined;
  readonly result: SummaryResult | undefined;
  readonly lifecycle: Readonly<{kind: "native"; phase: ToolPhase}> | Readonly<{kind: "activity"; status: Exclude<SummaryStatus, "unknown">; parentFinal: boolean}>;
  readonly parameters: unknown;
  readonly capabilities: FileCapabilities;
  readonly previousTarget?: ToolDisplay["target"] | undefined;
  readonly missingShell?: CompactShell | undefined;
  readonly code?: CodeInvocationSummary | undefined;
  readonly recordedDurationMs?: number | undefined;
  readonly savedPoll?: boolean | undefined;
  readonly pathBase?: SummaryPathBase | undefined;
  readonly preview?: string | undefined;
  readonly declaredAction?: ToolDisplay["action"] | undefined;
}
export interface ToolSummary {
  readonly toolName: string;
  readonly operation: OperationKind | "code";
  readonly knownOperation: KnownToolOperation | undefined;
  readonly display: ToolDisplay | null;
  readonly activity: ToolActivity | undefined;
  readonly metrics: SummaryMetrics;
  readonly shell: ShellSessionSummary | undefined;
  readonly phase: ToolPhase;
  readonly status: SummaryStatus;
  readonly resultReceived: boolean;
  readonly reportedSuccess: boolean;
  readonly filePath: string | undefined;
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

function comparableFilePath(path: unknown, base: SummaryPathBase | undefined, read: boolean): string | undefined {
  if (typeof path !== "string" || /[\u0000-\u001f\u007f-\u009f]/.test(path)) return undefined;
  let target = read ? path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "") : path;
  if (!target.trim() || target.startsWith("file:")) return undefined;
  if (process.platform === "win32" && (/^[a-z]:(?![/\\])/i.test(target) || /^[/\\](?![/\\])/.test(target))) return undefined;
  if (target === "~" || target.startsWith("~/") || (process.platform === "win32" && target.startsWith("~\\"))) {
    if (!base?.home || !isAbsolute(base.home)) return undefined;
    target = base.home + target.slice(1);
  }
  if (isAbsolute(target)) return normalize(target);
  return base?.cwd && isAbsolute(base.cwd) ? resolve(base.cwd, target) : undefined;
}

export function describeToolSchema(parameters: unknown) {
  const mutation = fileMutationFor(parameters), read = fileReadFor(parameters);
  const patchParser = !mutation && !read ? createPatchRequestParser(parameters) : undefined;
  return {mutation, read, patchParser};
}

function presentRequest({toolName, request, parameters, capabilities, result, previousTarget, missingShell, savedPoll}: Pick<SummaryInput,
  "toolName" | "request" | "parameters" | "capabilities" | "result" | "previousTarget" | "missingShell" | "savedPoll">, phase: ToolPhase) {
  const args = request?.args;
  const {mutation, read, patch} = capabilities;
  let display = displayFor(toolName, args, mutation, read, patch);
  if (!display && request && isRecord(args) && (mutation || read)) {
    display = {action: mutation?.action ?? "Read", target: {kind: "none"}};
  }
  if (!display && !mutation && !read && !patch && toolName === "exec" && isRecord(parameters) &&
      parameters.type === "object" && isRecord(parameters.properties) && isRecord(parameters.properties.code) &&
      parameters.properties.code.type === "string" && Array.isArray(parameters.required) &&
      parameters.required.length === 1 && parameters.required[0] === "code" && supportedDirectSchema(parameters) &&
      Object.keys(parameters.properties).every(key => key === "code" || key === INTENT_FIELD) &&
      (args === undefined || isRecord(args) && (!Object.hasOwn(args, "code") || typeof args.code === "string"))) {
    display = {action: "Code", target: {kind: "none"}};
  }
  if (toolName === "ls" && display?.action === "List" && request?.complete === false &&
      isRecord(args) && !Object.hasOwn(args, "path")) {
    display = {action: "List", target: {kind: "none"}};
  }

  const declaration = mutation || read || patch ? undefined : requestDeclaration(toolName, parameters);
  const family = declaration?.kind;
  const shell = family !== "launch" && family !== "session" ? undefined : shellSessionSummary({toolName, parameters, args, result,
    isPartial: phase !== "settled", completeRequest: request?.complete ?? false, missingShell}, declaration);
  if (shell && shell.action !== "Use shell session") {
    display = shellSessionDisplay(shell);
    if (!result && shell.action === "Check output" && savedPoll !== undefined) display = {...display, outputReceived: savedPoll};
  }
  if (!display && request?.complete && family === "web") {
    const web = webRequest(parameters, args);
    if (web) display = {action: "Browse web", target: {kind: "web", request: web}};
  }
  if (display?.target.kind === "command" && previousTarget?.kind === "command" && previousTarget.matches(display.target)) {
    display = {...display, target: previousTarget};
  }
  const action = display?.action ?? mutation?.action ?? (read ? "Read" : undefined);
  const activity = action === "Use shell session" ? undefined : action;
  return {display, shell, activity, family};
}

/** Parent cards need only the child's request kind, never a body measurement. */
export function recordedToolActivity(toolName: string, request: SummaryRequest | undefined, parameters: unknown): ToolActivity | undefined {
  const {mutation, read, patchParser} = describeToolSchema(parameters);
  const patch = request?.complete ? patchParser?.(request.args) : undefined;
  const code = isRecord(parameters) && isRecord(parameters.properties) ? parameters.properties.code : undefined;
  if (!mutation && !read && !patch && toolName === "codemode" && request?.complete && isRecord(request.args) &&
      typeof request.args.code === "string" && isRecord(code) && code.type === "string") return "Code";
  return presentRequest({toolName, request, parameters, capabilities: {mutation, read, patch}, result: undefined}, "pending").activity;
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
  const {display, shell, activity, family} = code
    ? {display: {action: "Code", target: {kind: "none"}} as const,
      family: undefined, shell: undefined, activity: code.identified === false ? undefined : "Code" as const}
    : presentRequest(input, phase);

  const knownOperation = code ? code.identified === false ? undefined : "script"
    : display?.target.kind === "web" ? "web"
    : shell ? shell.action === "Run" ? "run" : undefined
    : recognizedToolOperation(toolName, capabilities);
  const operation = code ? "code" : shell ? "execute"
    : knownOperation === undefined ? builtInToolOperation(toolName) : operationKind(knownOperation);
  const metrics = summaryMetrics({operation, args, result, isPartial: phase !== "settled", capabilities}, observedRead);

  // Without the extension on replay, a known name can still rule out a line count, not prove an action.
  const shellDeclaration = family === "launch" || family === "session" || family === "conflict";
  const output = phase !== "settled" || display?.action === "Code" || display?.target.kind === "web" || operation === "execute" ||
      operation === "code" || operation === "mutate" ? UNAVAILABLE_OUTPUT
    : observedRead?.output ?? returnedOutput(result?.content,
      operation === "read" || operation === "search" || operation === "list" ||
      shellDeclaration || isShellSessionTool(toolName) ? undefined : countText);
  const filePath = display?.target.kind === "path" && isRecord(args) && activity === "Read"
    ? comparableFilePath(args.path, input.pathBase, true)
    : capabilities.mutation
      ? comparableFilePath(fileMutationPath(capabilities.mutation, args), input.pathBase, false) : undefined;
  const observedDuration = toolDurationMs(result, lifecycle.kind === "native" && lifecycle.phase !== "settled");
  const durationMs = phase === "settled" && status !== "unknown"
    ? code?.outcome?.durationMs ?? observedDuration ?? input.recordedDurationMs
    : undefined;

  const reportedSuccess = phase === "settled" && status === "ok" &&
    (shell !== undefined || !shellDeclaration) &&
    (result !== undefined || lifecycle.kind === "activity" && lifecycle.status === "ok");
  return {toolName, operation, knownOperation, display, activity, shell, phase, status, resultReceived: result !== undefined, reportedSuccess,
    filePath, output, metrics,
    durationMs, code: code?.activity, preview: family === "session" || family === "web" || family === "conflict" ||
      toolName === "write_stdin" || toolName === "web_run" ? undefined : preview,
    declaredAction: input.declaredAction,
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
  const cached = (key: readonly unknown[]) => previous && previous.key.length === key.length &&
    previous.key.every((value, index) => Object.is(value, key[index])) ? previous.summary : undefined;

  return (input: SummaryInput, revision: number): ToolSummary => {
    if (input.code || !input.capabilities.read || input.capabilities.mutation || input.capabilities.patch || input.lifecycle.kind !== "native") {
      // Group and member captions share the completed request. Pi can update args in place,
      // so use the display revision as well as the object identity.
      const key = !input.code && input.lifecycle.kind === "native" &&
        input.lifecycle.phase === "settled" && input.request?.complete && input.result
        ? [input.toolName, revision, input.parameters, input.request.args, input.result.isError, toolDurationMs(input.result, false)]
        : undefined;
      const hit = key && cached(key);
      if (hit) return hit;

      const summary = interpretToolSummary(input, undefined, count);
      previous = key && summary.display?.target.kind === "web" ? {key, summary} : undefined;
      if (summary.output.kind !== "text") textCount = undefined;
      return summary;
    }
    const { request, result, lifecycle, pathBase } = input;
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
    const key = [input.toolName, input.capabilities.read, lifecycle.phase, pathBase?.cwd, pathBase?.home,
      process.env["HOME"], input.preview, input.declaredAction, request?.complete, args !== undefined, args?.path, args?.offset,
      args !== undefined && Object.hasOwn(args, "offset"), args?.limit, hasResult, isError, durationMs, output.kind,
      input.recordedDurationMs, ...(body ?? [])];
    const hit = cached(key);
    if (hit) return hit;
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
    !summary.code && summary.display?.action !== "Code" && summary.toolName !== "codemode" &&
    (!summary.shell && !isShellSessionTool(summary.toolName) || summary.shell?.exitCode === 0);
  return success ? {...parts, accent: {kind: "success-marker"}} : parts;
}

function projectToolSummary(summary: ToolSummary, layoutContext: SummaryLayout): LineParts {
  const {toolName, display, shell, phase, status, resultReceived, output, metrics} = summary;
  const isError = status === "error";
  const context = { ...layoutContext, durationMs: summary.durationMs };
  if (summary.code) return codemodeLine({ toolName, summary: summary.code, status, isError, ...context });
  if (phase !== "settled") return shell ? requestOnlyLine({toolName, display, status, phase, ...context})
    : runningLine(toolName, display, context.intent, context.layout, phase, isError);

  if (resultReceived && status !== "cancelled" && status !== "unknown") {
    if (shell) return requestOnlyLine({toolName, display, status, phase, exitCode: shell.exitCode,
      continuing: shell.action === "Run" && shell.continuing, ...context});
    return settledLine({toolName, display, outputLines: output.kind === "text" ? output.lines : undefined,
      image: output.kind === "image", isError, metrics, ...context});
  }

  if (!display) return recordedActivityLine(toolName, summary.preview, status, context.layout ?? {}, context.durationMs, summary.declaredAction);
  return requestOnlyLine({toolName, display, status, phase, requestedExtent: summary.requestedExtent,
    requestedLines: summary.requestedLines, ...context});
}
