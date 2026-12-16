import { isAbsolute, normalize, resolve } from "node:path";
import type { CompactShell } from "./command-preview.ts";
import { isRecord } from "./intent.ts";
import { conventionalOperation, controlObject, effectiveOptions, fixedScript, nativeScript, requestDeclaration } from "./schema-capability.ts";
import { operationKind, recognizedToolOperation,
  type FileCapabilities, type KnownToolOperation, type OperationKind } from "./classify.ts";
import { codemodeLine, displayFor, recordedActivityLine, requestOnlyLine, runningLine, settledLine, shellSessionDisplay,
  type LineParts, type ToolDisplay, type RowLayout } from "./display.ts";
import { countTextLines, returnedOutput, summaryMetrics, UNAVAILABLE_OUTPUT,
  type ReturnedOutput, type SummaryMetrics } from "./tool-metrics.ts";
import { fileMutationFor, fileMutationTarget, requestedWrittenLineCount } from "./file-mutation.ts";
import { isShellSessionTool, shellSessionSummary, type ShellReceipt, type ShellSessionSummary } from "./shell-session-summary.ts";
import { webRequest } from "./web-request.ts";
import { fileReadFor, historicalRead, observeReadBody, readOptions, readRequest, type ReadBodyEvidence, type ReadRequest } from "./read-body.ts";
import { createPatchRequestParser, type RequestedPatchSummary } from "./patch-request.ts";
import type { ToolActivity } from "./activity-counts.ts";
import type { CodeInvocationSummary, CodemodeSummary } from "./codemode/summary.ts";
import { toolDurationMs } from "./tool-duration.ts";
import { progress, type ToolPhase, type Reports } from "./tool-phase.ts";
import { usesSuccessMarker } from "./transcript-appearance.ts";

export interface SummaryRequest {
  readonly args: unknown;
  readonly complete: boolean;
  readonly source: "live" | "recorded" | "preview";
}
export type SummaryStatus = "running" | "ok" | "error" | "cancelled" | "unknown";
export interface SummaryResult {
  readonly content?: unknown;
  readonly details?: unknown;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly durationMs?: unknown;
}
export interface SummaryPathBase { readonly cwd: string | undefined; readonly home: string | undefined }
interface SummaryInput {
  readonly toolName: string;
  readonly request: SummaryRequest | undefined;
  readonly result: SummaryResult | undefined;
  readonly provisional?: Readonly<{cmd?: string; command?: string}> | undefined;
  readonly contract?: ReturnType<typeof callContract>;
  readonly lifecycle: Readonly<{kind: "native"; phase: ToolPhase; reports?: Reports}> | Readonly<{kind: "activity"; status: Exclude<SummaryStatus, "unknown">; parentFinal: boolean}>;
  readonly parameters: unknown;
  readonly capabilities: FileCapabilities;
  readonly previousTarget?: ToolDisplay["target"] | undefined;
  readonly missingShell?: CompactShell | undefined;
  readonly code?: CodeInvocationSummary | undefined;
  readonly recordedDurationMs?: number | undefined;
  readonly savedShell?: ShellReceipt | undefined;
  readonly pathBase?: SummaryPathBase | undefined;
  readonly preview?: string | undefined;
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
  readonly bodyAvailable: boolean;
  readonly imageIdentified: boolean;
  readonly reportedSuccess: boolean;
  readonly filePath: string | undefined;
  readonly output: ReturnedOutput;
  readonly requestedPatch: RequestedPatchSummary | undefined;
  readonly code: CodemodeSummary | undefined;
  readonly durationMs: number | undefined;
  readonly readRequest: ReadRequest | undefined;
  readonly submittedLines: number | undefined;
  readonly preview: string | undefined;
}

interface ReadObservation {
  readonly available: boolean;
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

const actions = {
  read: "Read", "content-search": "Search", "path-search": "Find", list: "List",
  write: "Write", edit: "Edit", patch: "Patch", run: "Run", script: "Code", web: "Browse web",
} as const satisfies Record<KnownToolOperation, ToolActivity>;

/** Build the call-time rule once, separately from any particular argument object. */
export function callContract(name: string, parameters: unknown) {
  return {
    declaration: requestDeclaration(name, parameters),
    conventional: conventionalOperation(name, parameters),
    read: name === "read" ? readOptions(parameters) : undefined,
    script: fixedScript(name, parameters),
    options: controlObject(parameters) ? parameters : undefined,
  };
}

export function effectiveRequest(request: SummaryRequest | undefined, contract: ReturnType<typeof callContract>) {
  if (!request || request.source === "live" && !request.complete) return undefined;
  try {
    const {args} = request;
    if (!isRecord(args)) return undefined;
    return contract.options ? {...request, args: effectiveOptions(contract.options, args)} : {...request, args};
  } catch { return undefined; }
}

function requestFacts(input: SummaryInput, phase: ToolPhase) {
  const {toolName, parameters, capabilities, result, missingShell, code} = input;
  const contract = input.contract ?? callContract(toolName, parameters);
  const request = effectiveRequest(input.request, contract);
  const args = request?.args;
  const complete = request?.complete === true;
  const {mutation, read, patch} = capabilities;
  const reader = read ?? contract.read ?? (toolName === "read" && parameters === undefined && complete
    ? historicalRead(args) : undefined);
  const file = mutation || read || patch;
  const declaration = file || code ? undefined : contract.declaration;
  const family = declaration?.kind;
  const shell = family !== "launch" && family !== "session" ? undefined : shellSessionSummary({toolName, parameters,
    args, result, savedShell: input.savedShell, isPartial: phase !== "settled", completeRequest: complete, missingShell}, declaration);
  const web = family === "web" && complete ? webRequest(parameters, args) : undefined;
  let knownOperation: KnownToolOperation | undefined;
  if (code) knownOperation = code.identified ? "script" : undefined;
  else if (file) knownOperation = recognizedToolOperation(toolName, capabilities);
  else if (shell?.action === "Run") knownOperation = "run";
  else if (web) knownOperation = "web";
  else if (!family && reader) knownOperation = "read";
  else if (!family && (contract.script || nativeScript(toolName, parameters, args, complete, contract.script))) knownOperation = "script";
  else if (!family && contract.conventional?.(args ?? {}, complete)) knownOperation = recognizedToolOperation(toolName, capabilities);

  const activity = knownOperation ? actions[knownOperation]
    : shell?.action === "Use shell session" ? undefined : shell?.action;
  const session = !file && (family === "launch" || family === "session" || family === "conflict" || isShellSessionTool(toolName));
  const opaque = !file && (session || family === "web" || ["web_run", "web.run", "web__run", "bash", "powershell", "codemode"].includes(toolName));
  const generic = !code && !activity && !opaque;
  const annotation = !session && family !== "web" && !["web_run","web.run","web__run"].includes(toolName);
  const countOutput = generic && !["grep","find","ls","read","write","edit"].includes(toolName);
  return {knownOperation, activity, shell, web, session, countOutput, annotation, args, complete,
    readRequest: knownOperation === "read" && reader ? readRequest(reader, args, complete) : undefined};
}

function requestDisplay(input: SummaryInput, facts: ReturnType<typeof requestFacts>): ToolDisplay | null {
  const {activity, shell, web, args, complete} = facts;
  const outputReceived = shell?.outputReceived;
  if (!activity) return null;
  if (web) return {action: activity, target: {kind: "web", request: web}};

  const {toolName, capabilities: {mutation, read, patch}, previousTarget} = input;
  const noListTarget = activity === "List" && typeof args?.path !== "string" &&
    (!complete || args && Object.hasOwn(args, "path"));
  let target = shell ? shellSessionDisplay(shell).target
    : noListTarget ? undefined : displayFor(toolName, args, mutation, read, patch)?.target;
  if (activity === "Run" && (!target || target.kind === "none") && !complete) {
    const key = shell ? "cmd" : "command";
    const candidate = input.provisional?.[key];
    if (candidate !== undefined && !(args && Object.hasOwn(args, key))) {
      target = {kind: "opaque-command", command: candidate, provisional: true};
    }
  }
  if (target?.kind === "command" && previousTarget?.kind === "command" && previousTarget.matches(target)) target = previousTarget;
  return {action: activity, target: target ?? {kind: "none"}, ...(outputReceived === undefined ? {} : {outputReceived})};
}

export interface RecordedToolActivity {
  readonly activity: ToolActivity | undefined;
  readonly verdict: "error" | "ok" | undefined;
}

export function recordedToolActivity(toolName: string, request: SummaryRequest | undefined, parameters: unknown,
  result?: SummaryResult, savedShell?: ShellReceipt): RecordedToolActivity {
  const {mutation, read, patchParser} = describeToolSchema(parameters);
  const patch = request?.complete ? patchParser?.(request.args) : undefined;
  const phase = result || savedShell ? "settled" : "unconfirmed";
  const {activity, shell} = requestFacts({toolName, request, parameters, capabilities: {mutation, read, patch}, result, savedShell,
    lifecycle: {kind: "native", phase}}, phase);
  return {activity, verdict: shell?.failed || result?.isError ? "error" : result?.isError === false ? "ok" : undefined};
}

function requestedExtent({first: start, maximum: limit}: ReadRequest): string | undefined {
  if (limit === 0) return "requested 0 lines";
  if (start !== undefined && limit !== undefined && Number.isSafeInteger(start + (limit - 1))) return `requested lines ${start}–${start + (limit - 1)}`;
  if (start !== undefined) return `requested from line ${start}${limit === undefined ? "" : `; up to ${limit} lines`}`;
  return limit === undefined ? undefined : `requested up to ${limit} lines`;
}

function callProgress({lifecycle, code, result}: SummaryInput) {
  const verdict = result && (result.isError === true ? "error" : result.isError === false ? "ok" : undefined);
  if (lifecycle.kind === "activity") {
    const ending = lifecycle.status === "running" ? verdict : lifecycle.status;
    return progress({ending: ending === "ok" && verdict === "error" ? "error" : ending,
      activity: "running", closed: lifecycle.parentFinal});
  }
  if (lifecycle.reports) return progress(lifecycle.reports);
  const phase = code?.activity.phase ?? lifecycle.phase;
  return progress(phase === "settled" ? {ending: verdict ?? "unknown"}
    : phase === "unconfirmed" ? {} : {activity: phase});
}

export function interpretToolSummary(input: SummaryInput, observedRead?: ReadObservation, countText = countTextLines): ToolSummary {
  if (input.code && !input.code.identified && !input.code.activity.receipt) input = {...input, code: undefined};
  const {toolName, result, lifecycle, capabilities, code} = input;
  const host = callProgress(input);
  const phase = code?.outcome ? "settled" : host.phase;
  const facts = requestFacts(input, phase);
  const {knownOperation, activity, args, shell, session, countOutput} = facts;
  const display = code ? {action: "Code", target: {kind: "none"}} as const : requestDisplay(input, facts);
  const operation = code || knownOperation === "script" ? "code" : shell ? "execute" : operationKind(knownOperation);
  let status = shell?.failed && host.status !== "cancelled" ? "error" : host.status;
  if (status !== "cancelled" && status !== "error" && operation === "code") {
    if (code?.outcome) status = code.outcome.isError ? "error" : "ok";
    else if (status === "ok") status = "unknown";
  }

  const bodyAvailable = phase === "settled" && (observedRead?.available ?? Array.isArray(result?.content));
  const body = bodyAvailable ? observedRead?.output ?? returnedOutput(result?.content, countOutput ? countText : undefined) : UNAVAILABLE_OUTPUT;
  const output = operation === "code" || operation === "mutate" ? UNAVAILABLE_OUTPUT : body;
  const metrics = summaryMetrics({operation, args: activity === "Read" && !facts.complete ? undefined : args,
    result, isPartial: status !== "ok", capabilities}, status === "ok" && facts.complete ? observedRead : undefined);
  const filePath = activity === "Read" ? comparableFilePath(args?.path, input.pathBase, true)
    : capabilities.mutation ? comparableFilePath(fileMutationTarget(capabilities.mutation, args), input.pathBase, false) : undefined;
  const observedDuration = toolDurationMs(result, lifecycle.kind === "native" && lifecycle.phase !== "settled");
  const durationMs = phase === "settled" ? code?.outcome?.durationMs ?? observedDuration ?? input.recordedDurationMs : undefined;
  const reportedSuccess = status === "ok" && operation !== "code" && toolName !== "codemode" && (!session || shell?.exitCode === 0);
  return {toolName, operation, knownOperation, display, activity, shell, phase, status, bodyAvailable,
    imageIdentified: body.kind === "image", reportedSuccess, filePath, output, metrics,
    durationMs, code: code && {...code.activity, phase}, preview: facts.annotation ? input.preview : undefined,
    requestedPatch: display?.target.kind === "patch-request" ? display.target.request : undefined,
    readRequest: facts.readRequest,
    submittedLines: requestedWrittenLineCount(capabilities.mutation, args)};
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
    const { result, lifecycle, pathBase } = input;
    const request = effectiveRequest(input.request, input.contract ?? callContract(input.toolName, input.parameters));
    let args: { path: string | undefined; offset?: number | null | undefined; limit?: number | null | undefined } | undefined;
    try {
      if (isRecord(request?.args)) {
        const {path, offset, limit} = request.args;
        const scalar = (field: unknown) => field === undefined || typeof field === "number" ? field : null;
        args = {path: typeof path === "string" ? path : undefined};
        if (limit !== undefined || Object.hasOwn(request.args, "limit")) args.limit = scalar(limit);
        if (offset !== undefined || Object.hasOwn(request.args, "offset")) args.offset = scalar(offset);
      }
    } catch {
      previous = undefined;
      return interpretToolSummary(input);
    }
    const body = request?.complete ? observeReadBody(input.capabilities.read, args, result, lifecycle.phase !== "settled") : undefined;
    const available = Array.isArray(result?.content), hasResult = Boolean(result), isError = result?.isError;
    const output = lifecycle.phase === "settled" ? returnedOutput(result?.content) : UNAVAILABLE_OUTPUT;
    const durationMs = toolDurationMs(result, lifecycle.phase !== "settled");
    const readInput: SummaryInput = {
      ...input, request: request && {...request, args}, result: hasResult ? {durationMs, ...(isError === undefined ? {} : {isError})} : undefined,
    };
    const key = [input.toolName, input.capabilities.read, lifecycle.phase, lifecycle.reports?.ending, available, pathBase?.cwd, pathBase?.home,
      process.env["HOME"], input.preview, request?.complete, args !== undefined, args?.path, args?.offset,
      args !== undefined && Object.hasOwn(args, "offset"), args?.limit, hasResult, isError, durationMs, output.kind,
      input.recordedDurationMs, ...(body ?? [])];
    const hit = cached(key);
    if (hit) return hit;
    const summary = interpretToolSummary(readInput, {body, output, available});
    previous = { key, summary };
    return summary;
  };
}

type SummaryLayout = {intent?: string | null | undefined; layout?: RowLayout};

export function toolSummaryLine(summary: ToolSummary, layoutContext: SummaryLayout = {}): LineParts {
  const parts = projectToolSummary(summary, layoutContext);
  const style = layoutContext.layout?.toolRow?.style;
  const success = style !== undefined && usesSuccessMarker(style) && summary.reportedSuccess;
  return success ? {...parts, accent: {kind: "success-marker"}} : parts;
}

function projectToolSummary(summary: ToolSummary, layoutContext: SummaryLayout): LineParts {
  const {toolName, display, shell, phase, status, bodyAvailable, output, metrics} = summary;
  const isError = status === "error";
  const context = { ...layoutContext, durationMs: summary.durationMs };
  if (summary.code) return codemodeLine({ toolName, summary: summary.code, status, isError, ...context });
  if (shell) return requestOnlyLine({toolName, display, status, phase, exitCode: shell.exitCode, image: summary.imageIdentified,
    continuing: shell.action === "Run" && shell.continuing, ...context});
  if (phase !== "settled") return runningLine(toolName, display, context.intent, context.layout, phase, isError);

  if (bodyAvailable && status !== "cancelled" && status !== "unknown") {
    return settledLine({toolName, display, outputLines: output.kind === "text" ? output.lines : undefined,
      image: output.kind === "image", isError, metrics, ...context});
  }

  if (!display && output.kind !== "image" && summary.preview) return recordedActivityLine(toolName, summary.preview, status, context.layout ?? {}, context.durationMs);
  return requestOnlyLine({toolName, display, status, phase, image: output.kind === "image",
    requestedExtent: !bodyAvailable && summary.readRequest ? requestedExtent(summary.readRequest) : undefined,
    requestedLines: !bodyAvailable ? summary.submittedLines : undefined, ...context});
}
