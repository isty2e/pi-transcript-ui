import type { CallBatch } from "./transcript/observation.ts";
import { isAbsolute, normalize, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CommandTarget, type CompactShell } from "./command-preview.ts";
import { isRecord } from "./intent.ts";
import { conventionalOperation, effectiveOptions, nativeScript, parameterSchema, requestDeclaration, scriptInterface, standardParameters } from "./schema-capability.ts";
import type { KnownToolOperation } from "./classify.ts";
import { codemodeLine, recordedActivityLine, requestOnlyLine, runningLine, settledLine, shellSessionDisplay,
  type LineParts, type ProcessReceipt, type ToolDisplay, type DisplayTarget, type RowLayout } from "./display.ts";
import { countTextLines, observeBody, returnedOutput, summaryMetrics, UNAVAILABLE_OUTPUT, type BodyPresence,
  type ReturnedOutput, type SummaryMetrics } from "./tool-metrics.ts";
import { fileMutationTarget, mutationCapability, submittedSize } from "./file-mutation.ts";
import { countPatchChanges, type EditDelta } from "./edit-delta.ts";
import { checkedReceipt, shellEvidence, shellRequest, shellReport, type ShellReceipt } from "./shell-session-summary.ts";
import { standardWeb, webInterface, webActions } from "./web-request.ts";
import { readCapability, readReport, readSelection, measureReadBody, observeReadBody, readOptions, readRequest, type ReadBodyEvidence, type ReadRequest } from "./read-body.ts";
import { patchInput, patchValues, decodePatch } from "./patch-request.ts";
import type { ToolActivity } from "./activity-counts.ts";
import type { CodeInvocationSummary, CodemodeSummary } from "./codemode/summary.ts";
import { toolDurationMs } from "./tool-duration.ts";
import { progress, reportedEnding, type ToolPhase } from "./tool-phase.ts";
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
// Defer each channel to its own reader. An opaque metadata property must not
// prevent the observation of completion or of the delivered content.
export function executionReply(source: unknown, isError: boolean, durationMs: number | undefined): SummaryResult {
  const data = isRecord(source) ? source : undefined;
  return {isError, durationMs, get content() { return data?.content; },
    get details() { return data?.details; }, get structuredContent() { return data?.structuredContent; }};
}

export interface SummaryPathBase { readonly cwd: string | undefined; readonly home: string | undefined }
interface SummaryInput {
  readonly toolName: string;
  readonly request: SummaryRequest | SubmittedRequest | undefined;
  readonly result: SummaryResult | ReportedResult | undefined;
  readonly provisional?: Readonly<{cmd?: string; command?: string}> | undefined;
  readonly contract?: ReturnType<typeof callContract>;
  readonly lifecycle: Readonly<{kind: "native"; phase: ToolPhase; status?: SummaryStatus}> | Readonly<{kind: "activity"; status: Exclude<SummaryStatus, "unknown">; parentFinal: boolean; body?: BodyPresence | undefined}>;
  readonly parameters: unknown;
  readonly missingShell?: CompactShell | undefined;
  readonly code?: CodeInvocationSummary | undefined;
  readonly recordedDurationMs?: number | undefined;
  readonly savedShell?: ShellReceipt | undefined;
  readonly pathBase?: SummaryPathBase | undefined;
  readonly preview?: string | undefined;
}
export interface FileTarget {
  readonly path: string;
  readonly comparable: string | undefined;
  readonly moveTo?: string;
  readonly destination?: string | undefined;
  readonly kind?: "add" | "delete" | "update";
  readonly lines?: readonly string[];
}

export interface ToolSummary {
  readonly toolName: string;
  readonly operation: KnownToolOperation | undefined;
  readonly target: DisplayTarget;
  readonly targets: readonly FileTarget[] | undefined;
  readonly requestedChanges: EditDelta | undefined;
  readonly metrics: SummaryMetrics;
  readonly shell: Readonly<{exitCode: number | undefined; receipt: ProcessReceipt | undefined}> | undefined;
  readonly session: boolean;
  readonly phase: ToolPhase;
  readonly status: SummaryStatus;
  readonly body: BodyPresence;
  readonly output: ReturnedOutput;
  readonly code: CodemodeSummary | undefined;
  readonly durationMs: number | undefined;
  readonly readRequest: ReadRequest | undefined;
  readonly preview: string | undefined;
}

const actions = {
  read: "Read", "content-search": "Search", "path-search": "Find", list: "List",
  write: "Write", edit: "Edit", run: "Run", script: "Code", web: "Browse web",
  "check-output": "Check output", "send-input": "Send input", "request-stop": "Request stop",
} as const satisfies Record<KnownToolOperation, ToolActivity>;

export function summaryActivity({operation}: Pick<ToolSummary, "operation">): ToolActivity | undefined {
  return operation && actions[operation];
}

export function fileLabel(entry: FileTarget): DisplayTarget {
  return entry.moveTo === undefined ? {kind: "path", path: entry.path}
    : {kind: "move", path: entry.path, moveTo: entry.moveTo};
}

export function summaryDisplay(summary: Pick<ToolSummary, "operation" | "target" | "targets" | "requestedChanges"> &
    {readonly shell: {readonly receipt: ProcessReceipt | undefined} | undefined}): ToolDisplay | null {
  const action = summaryActivity(summary);
  if (!action) return null;
  const {targets, requestedChanges} = summary;
  const target = targets?.length === 1 ? fileLabel(targets[0]!)
    : targets?.length ? {kind: "targets", count: targets.length} as const : summary.target;
  return {action, target, ...(requestedChanges ? {requestedChanges} : {}), ...(summary.shell && {receipt: summary.shell.receipt})};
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

function displayPath(path: string, home: string | undefined) {
  return home && (path === home || path.startsWith(home + "/") || process.platform === "win32" && path.startsWith(home + "\\"))
    ? "~" + path.slice(home.length) : path;
}

export function callDeclaration(parameters: unknown) {
  const schema = parameterSchema(parameters);
  const mutation = mutationCapability(schema.direct);
  const reader = readOptions(schema);
  const read = readCapability(reader);
  const shape = mutation || read ? undefined : patchInput(schema.direct);
  return {schema, mutation, reader, read, shape};
}

export function callContract(name: string, recorded: ReturnType<typeof callDeclaration>) {
  const standard = recorded.schema.source === undefined ? standardParameters(name, standardWeb) : undefined;
  const {schema, mutation, reader, read, shape} = standard ? callDeclaration(standard) : recorded;
  const {source: parameters, controls: options} = schema;
  const declaration = requestDeclaration(name, schema);
  const conventional = conventionalOperation(name, schema);
  const fixedEdit = name === "apply_patch" && shape && options &&
    Object.keys(options.properties).every(key => key === "displaySummary" ||
      (shape.kind === "operation" ? ["type", "path", "diff"].includes(key) : key === shape.key));
  const session = declaration?.kind === "launch" || declaration?.kind === "session" || declaration?.kind === "unresolved-session";
  const command = conventional?.operation === "run";
  const {fixed: script, nativeInput: scriptInput} = scriptInterface(name, () => schema);
  const readOptions = read ?? (name === "read" ? reader : undefined);
  // A named Read can establish the operation without supporting native line measurements.
  const fileOperation = mutation?.action === "Write" ? "write" : mutation || fixedEdit ? "edit" : read ? "read" : undefined;
  const fixedFile = fileOperation !== undefined;
  const fixedOperation: KnownToolOperation | undefined = fileOperation ?? (readOptions && !shape && !declaration ? "read" : undefined);
  return {
    mutation, read, shape, fixedFile, options, declaration, session, command, scriptInput,
    replies: {read: !!read, applied: !!(mutation || shape), shell: session, native: scriptInput,
      count: !fixedFile && !session && !command && !scriptInput},
    web: declaration?.kind === "web" ? webInterface(parameters) : undefined,
    conventional,
    readOptions, fixedOperation, script, patchField: shape?.kind === "envelope" ? shape.key : shape?.kind,
  };
}

const unreadable = Symbol();
function effectiveRequest(request: SummaryRequest | undefined, contract: ReturnType<typeof callContract>) {
  if (!request || request.source === "live" && !request.complete) return undefined;
  try {
    const source = request.args;
    if (!isRecord(source)) return undefined;
    const args: Record<string, unknown> = Object.create(null);
    // An inherited or accessor shell proves neither an explicit syntax nor
    // omission. Preserve that distinction before copying enumerable arguments.
    const launch = contract.declaration?.kind === "launch";
    if (launch) {
      try {
        if ("shell" in source) {
          const shell = Object.getOwnPropertyDescriptor(source, "shell");
          args.shell = shell && "value" in shell ? shell.value : unreadable;
        }
      } catch { args.shell = unreadable; }
    }
    for (const key of Object.keys(source)) {
      if (launch && key === "shell") continue;
      try { args[key] = source[key]; }
      catch { args[key] = unreadable; }
    }
    return {complete: request.complete, args: contract.options ? effectiveOptions(contract.options, args) : args};
  } catch { return undefined; }
}

type Scalar = string | number | boolean | undefined;
type Comparison = readonly ((value: Scalar) => boolean)[];
type Guards = Partial<Record<"edit" | "size" | "diff" | "read" | "output", Comparison>>;
const comparisons = new WeakMap<ToolSummary, Guards>();

/** Comparisons belong to a particular installation. The only result is the normalized field itself. */
class Refresh {
  readonly next: Guards = {};
  private readonly saved: Guards | undefined;
  constructor(readonly current?: ToolSummary, private readonly install = false) {
    this.saved = current && comparisons.get(current);
  }

  // An inspected request can retain only comparisons it actually matched.
  // New guards remain tentative until the whole summary is installed.
  retireChangedRequest() {
    if (!this.saved) return;
    if (this.saved.edit !== this.next.edit) delete this.saved.edit;
    if (this.saved.size !== this.next.size) delete this.saved.size;
  }

  matches(role: keyof Guards, values: readonly Scalar[]): boolean {
    const prior = this.saved?.[role];
    const same = prior?.length === values.length && prior.every((equal, i) => equal(values[i]));
    if (this.install) this.next[role] = same ? prior : values.map(value => Object.is.bind(undefined, value));
    return same;
  }
}

function available<T>(field: import("./tool-metrics.ts").Measurement<T>) {
  return field.kind === "known" ? field.value : undefined;
}

const noTarget: DisplayTarget = Object.freeze({kind: "none"});

type Submission = Pick<SummaryInput, "toolName" | "parameters" | "pathBase" | "contract" | "provisional" | "savedShell"> &
  {readonly request: SummaryRequest | undefined};

function requestFacts(input: Submission, refresh: Refresh) {
  const {toolName, pathBase, parameters} = input;
  const contract = input.contract ?? callContract(toolName, callDeclaration(parameters));
  const effective = effectiveRequest(input.request, contract);
  const args = effective?.args, complete = effective?.complete === true;
  const native = nativeScript(toolName, parameters, args, complete, contract.script);
  const {mutation, read, shape, fixedOperation} = contract;
  const reader = contract.readOptions;
  const home = pathBase?.home ?? process.env["HOME"];
  const prior = refresh.current;

  let targets: readonly FileTarget[] | undefined;
  let requestedChanges: EditDelta | undefined;
  if (shape && complete) {
    const values = patchValues(shape, args);
    if (values) {
      if (refresh.matches("edit", [contract.patchField, ...values, pathBase?.cwd, home])) {
        targets = prior!.targets;
        requestedChanges = prior!.requestedChanges;
      } else {
        const edits = decodePatch(values);
        targets = edits?.targets.map(entry => ({
          ...entry, path: displayPath(entry.path, home), comparable: comparableFilePath(entry.path, pathBase, false),
          ...(entry.kind === "update" && entry.moveTo !== undefined ? {
            moveTo: displayPath(entry.moveTo, home), destination: comparableFilePath(entry.moveTo, pathBase, false),
          } : {}),
        }));
        requestedChanges = edits?.delta;
      }
    }
  }

  const file = contract.fixedFile || !!targets;
  const declaration = !file ? contract.declaration : undefined;
  const family = declaration?.kind;
  const shellDeclaration = declaration && "fields" in declaration ? declaration : undefined;
  const shell = shellDeclaration && shellRequest(args, complete, shellDeclaration);
  const saved = input.savedShell && checkedReceipt(input.savedShell, shellDeclaration);
  const session = !file && contract.session;
  const web = family === "web" && complete ? webActions(contract.web, args) : undefined;
  let operation: KnownToolOperation | undefined;
  if (fixedOperation) operation = fixedOperation;
  else if (targets) operation = "edit";
  else if (!family && reader) operation = "read";
  else if (shell?.action === "Run") operation = "run";
  else if (shell?.action === "Check output") operation = "check-output";
  else if (shell?.action === "Send input") operation = "send-input";
  else if (shell?.action === "Request stop") operation = "request-stop";
  else if (family === "web" && (web || contract.web?.fixed)) operation = "web";
  else if (!family && (contract.script || native || toolName === "exec" && parameters === undefined && typeof args?.code === "string")) operation = "script";
  else if (!family && contract.conventional?.selected(args ?? {}, complete)) operation = contract.conventional.operation;

  const path = mutation ? fileMutationTarget(mutation, args) : operation === "read" ? args?.path : undefined;
  if (typeof path === "string" && path.trim()) {
    const name = displayPath(path, home), comparable = comparableFilePath(path, pathBase, operation === "read");
    const previous = prior?.targets?.length === 1 ? prior.targets[0] : undefined;
    targets = previous && !previous.kind && previous.path === name && previous.comparable === comparable
      ? prior!.targets : [{path: name, comparable}];
  }

  let target: DisplayTarget = noTarget;
  if (web) target = {kind: "web", request: web};
  else if (!shell && operation === "run" && typeof args?.command === "string") {
    target = new CommandTarget(args.command, toolName === "powershell" ? "powershell" : "bash");
  } else if ((operation === "content-search" || operation === "path-search") && typeof args?.pattern === "string") {
    target = {kind: "query", query: args.pattern};
  } else if (operation === "list" && args) {
    const directory = Object.hasOwn(args, "path") ? args.path : complete ? "." : undefined;
    if (typeof directory === "string") target = {kind: "path", path: displayPath(directory, home)};
  }
  if (operation === "run" && target.kind === "none" && !complete) {
    const key = shell ? "cmd" : "command";
    const fragment = input.provisional?.[key];
    if (fragment !== undefined && !(args && Object.hasOwn(args, key))) {
      target = {kind: "opaque-command", command: fragment.split(/[\n\r]/, 1)[0]!, provisional: true,
        ...(/[\n\r][\s\S]*\S/.test(fragment) ? {hasMoreLines: true} : {})};
    }
  }
  const range = operation === "read" && reader ? readRequest(reader, args, complete) : undefined;
  const selection = complete ? readSelection(read, range, args) : undefined;
  const content = mutation?.shape === "content" && typeof args?.content === "string" ? args.content : undefined;
  const size = content !== undefined ? refresh.matches("size", [content]) ? available(prior!.metrics.submitted) : submittedSize(content) : undefined;
  return {native, operation, file, target, targets, requestedChanges, range, selection, size, shell, session, saved,
    preview: !session && family !== "web" && (file || !contract.command && !contract.scriptInput),
    countOutput: !operation && contract.replies.count};
}

type RequestFacts = ReturnType<typeof requestFacts>;

export class SubmittedRequest {
  // A later record can select a different mode of the same declaration.
  // Keep the reply fields that can matter across that handoff, not the schema.
  readonly replies;
  constructor(readonly facts: RequestFacts, contract: ReturnType<typeof callContract>) {
    this.replies = contract.replies;
  }
}

export function captureSubmission(input: Pick<Submission, "toolName" | "parameters" | "request" | "pathBase">): SubmittedRequest {
  const contract = callContract(input.toolName, callDeclaration(input.parameters));
  return new SubmittedRequest(requestFacts({...input, contract}, new Refresh()), contract);
}

function appliedChanges(result: SummaryResult, refresh: Refresh): EditDelta | undefined {
  try {
    const details = result.details;
    const diff = isRecord(details) ? details.patch : undefined;
    if (typeof diff === "string") return refresh.matches("diff", [diff])
      ? available(refresh.current!.metrics.applied) : countPatchChanges(diff);
  } catch { delete refresh.next.diff; }
  return undefined;
}

type ReportFields = Pick<SubmittedRequest["replies"], "read" | "count" | "applied" | "shell">;

// A delivery keeps the range-independent Read facts. A mutable record can
// measure immediately and reuse the installed measurement on an exact match.
function reportFacts<R>(toolName: string, result: SummaryResult, isError: boolean | undefined,
  fields: ReportFields | undefined, refresh: Refresh, read: (evidence: ReadBodyEvidence) => R, partial = false) {
  const wantsRead = !isError && (!fields || fields.read);
  const count = !fields || fields.count;
  const body = observeBody(result, count || wantsRead);
  const evidence = wantsRead && observeReadBody(result, body);
  const prior = refresh.current;
  return {
    isError, presence: body.presence,
    output: returnedOutput(body, count ? texts => refresh.matches("output", texts) && prior?.output.kind === "text"
      ? prior.output.lines : countTextLines(texts) : undefined),
    read: evidence ? read(evidence) : undefined,
    applied: isError === false && (!fields || fields.applied) ? appliedChanges(result, refresh) : undefined,
    shell: !fields || fields.shell ? shellEvidence(result, toolName, isError) : undefined,
    duration: toolDurationMs(result, partial),
  };
}

export function deliveredFacts(toolName: string, result: SummaryResult, fields: SubmittedRequest["replies"] | undefined) {
  return reportFacts(toolName, result, result.isError, fields, new Refresh(), readReport);
}

export class ReportedResult {
  constructor(readonly facts: ReturnType<typeof deliveredFacts>, readonly native: CodeInvocationSummary | undefined) {}
  get isError() { return this.facts.isError; }
}

function observeCall(input: SummaryInput, refresh: Refresh) {
  const {toolName, request, lifecycle, result, preview, code, missingShell, recordedDurationMs, savedShell} = input;
  const submitted = request instanceof SubmittedRequest ? request.facts : requestFacts({...input, request}, refresh);
  const resultError = result?.isError;
  const host = lifecycle.kind === "native" ? lifecycle : activityProgress(lifecycle, resultError);
  const partial = lifecycle.kind === "native" && lifecycle.phase !== "settled";
  const body = lifecycle.kind === "activity" && !result ? lifecycle.body : undefined;
  return {toolName, submitted, result, resultError, host, partial, body, preview, code, missingShell, recordedDurationMs, savedShell};
}

type Observation = ReturnType<typeof observeCall>;

function currentReport(input: Observation, refresh: Refresh, operation: ToolSummary["operation"],
  code: CodeInvocationSummary | undefined, status: SummaryStatus) {
  const {toolName, result, resultError, submitted} = input;
  if (!result) return undefined;
  const selection = !code && status === "ok" ? submitted.selection : undefined;
  const count = !code && submitted.countOutput;
  const applied = (operation === "edit" || operation === "write") && status === "ok";
  const shell = !code && !!submitted.shell;
  if (result instanceof ReportedResult) {
    const facts = result.facts;
    return {presence: facts.presence, duration: facts.duration,
      output: count || facts.output.kind === "image" ? facts.output : UNAVAILABLE_OUTPUT,
      read: selection && measureReadBody(selection, facts.read), applied: applied ? facts.applied : undefined,
      shell: shell ? facts.shell : undefined};
  }
  return reportFacts(toolName, result, resultError, {read: !!selection, count, applied, shell}, refresh, evidence =>
    selection && (refresh.matches("read", [selection.start, selection.limit, selection.explicitLimit, ...evidence])
      ? available(refresh.current!.metrics.read) : measureReadBody(selection, readReport(evidence))), input.partial);
}

function normalizeCall(input: Observation, refresh: Refresh): ToolSummary {
  const {toolName, submitted, result, resultError} = input;
  const prior = refresh.current;
  const code = !submitted.file && (input.code?.identified || input.code?.activity.receipt) ? input.code : undefined;
  const host = callProgress(input.host, code, resultError);
  const phase = code?.outcome ? "settled" : host.phase;
  const operation = code ? code.identified ? "script" : undefined : submitted.operation;
  const session = !code && submitted.session;
  const report = phase === "settled" ? currentReport(input, refresh, operation, code, host.status) : undefined;
  const processReport = session && submitted.shell ? shellReport(submitted.shell, report?.shell,
    !result && phase === "settled" ? submitted.saved ?? checkedReceipt(input.savedShell, undefined) : undefined,
    input.missingShell) : undefined;
  let status = processReport?.failed && host.status !== "cancelled" ? "error" : host.status;
  if (status !== "cancelled" && status !== "error" && (operation === "script" || code)) {
    if (code?.outcome) status = code.outcome.isError ? "error" : "ok";
    else if (status === "ok") status = "unknown";
  }
  const processDisplay = processReport && shellSessionDisplay(processReport, phase, status);
  const shell: ToolSummary["shell"] = processReport && {exitCode: processReport.exitCode, receipt: processDisplay?.receipt};
  let target = code ? noTarget : processDisplay?.target ?? submitted.target;
  if (target.kind === "none" && submitted.target.kind === "opaque-command" && !code) target = submitted.target;
  if (target.kind === "command" && prior?.target.kind === "command" && prior.target.matches(target)) target = prior.target;

  const presence = phase === "settled" ? input.body ?? report?.presence ?? "absent" : "unknown";
  const output = report?.output ?? UNAVAILABLE_OUTPUT;
  const {size} = submitted;
  const lines = report?.read, applied = report?.applied;
  const metrics = prior && prior.operation === operation && available(prior.metrics.read) === lines &&
    available(prior.metrics.submitted) === size && available(prior.metrics.applied) === applied
    ? prior.metrics : summaryMetrics(operation, lines, size, applied);
  return {toolName, operation, target, targets: code ? undefined : submitted.targets, requestedChanges: submitted.requestedChanges,
    shell, session, phase, status, body: presence, output, metrics,
    durationMs: phase === "settled" ? code?.outcome?.durationMs ?? report?.duration ?? input.recordedDurationMs : undefined,
    code: code && {...code.activity, phase}, preview: !code && submitted.preview ? input.preview : undefined,
    readRequest: code ? undefined : submitted.range};
}

function pendingCall(input: SummaryInput, refresh: Refresh, finish: (call: Observation) => ToolSummary) {
  const call = observeCall(input, refresh);
  return {
    operation: call.submitted.operation,
    native: call.submitted.native,
    file: call.submitted.file,
    phase: call.host.phase,
    resultError: call.resultError,
    finish: (code = call.code) => finish(code === call.code ? call : {...call, code}),
  };
}

export function prepareToolSummary(input: SummaryInput) {
  const refresh = new Refresh();
  return pendingCall(input, refresh, call => normalizeCall(call, refresh));
}

export function interpretToolSummary(input: SummaryInput): ToolSummary {
  return prepareToolSummary(input).finish();
}

// Unchanged decodes and command targets already have stable identities.
// Only compare the value of a newly produced field, never its source.
function sameSummary(previous: ToolSummary, next: ToolSummary): boolean {
  for (const name in next) {
    const key = name as keyof ToolSummary;
    if (previous[key] !== next[key] && !isDeepStrictEqual(previous[key], next[key])) return false;
  }
  return true;
}

type DirectSource = {readonly request: "card" | object; readonly reply: symbol | undefined};

export class CallIngress {
  #source: DirectSource | undefined;
  #installed: ToolSummary | undefined;
  #generation = 0;

  refresh(input: SummaryInput, commit: boolean): ToolSummary {
    return this.prepare(input, commit).finish();
  }

  prepare(input: SummaryInput, commit: boolean | CallBatch) {
    const generation = this.#generation;
    const current = () => this.#generation === generation && (typeof commit === "boolean" ? commit : commit.current());
    const refresh = new Refresh(this.#installed, !!commit);
    try {
      const pending = pendingCall(input, refresh, call => {
        let result: ToolSummary;
        try {
          const next = normalizeCall(call, refresh);
          const previous = refresh.current;
          result = previous && sameSummary(previous, next) ? previous : Object.freeze(next);
        } catch (error) {
          if (current()) this.release();
          throw error;
        }
        if (current()) {
          const install = () => {
            if (this.#generation !== generation) return;
            if (refresh.current && refresh.current !== result) comparisons.delete(refresh.current);
            this.#installed = result;
            this.#generation++;
            comparisons.set(result, refresh.next);
          };
          if (typeof commit === "boolean") install();
          else commit.stage(install);
        }
        return result;
      });
      if (current()) refresh.retireChangedRequest();
      return pending;
    } catch (error) {
      if (current()) this.release();
      throw error;
    }
  }

  // Check continuity at admission, regardless of how much the caller needs.
  // A reply change does not retire a request owned by the same occurrence.
  bind(source: DirectSource | undefined, contract: ReturnType<typeof callContract> | undefined, batch: CallBatch) {
    if (!batch.current()) return;
    const prior = this.#source;
    const sameRequest = prior?.request === source?.request;
    const sameReply = prior?.reply === source?.reply;
    // Loss of permission takes effect now. Only a completed observation
    // can establish a new owner or install comparisons for that owner.
    if (!sameRequest || !sameReply) batch.stage(() => { this.#source = source; });
    if (!this.#installed) return;
    const saved = comparisons.get(this.#installed);
    if (!saved) return;
    if (!contract || !source || !sameRequest) {
      comparisons.delete(this.#installed);
      return;
    }
    if (saved.edit && !saved.edit[0]?.(contract.patchField)) delete saved.edit;
    if (contract.mutation?.shape !== "content") delete saved.size;
    const roles = source.reply && sameReply ? contract.replies : undefined;
    if (!roles?.read) delete saved.read;
    if (!roles?.applied) delete saved.diff;
    if (!roles?.count) delete saved.output;
  }

  dropComparisons(): void {
    if (this.#installed) comparisons.delete(this.#installed);
  }

  discardSummary(): void {
    this.#generation++;
    this.dropComparisons();
    this.#installed = undefined;
  }

  release(): void {
    this.#source = undefined;
    this.discardSummary();
  }
}

function requestedExtent({offset, first: start, maximum: limit}: ReadRequest): string | undefined {
  if (offset !== "supplied" && limit === undefined) return undefined;
  if (limit === 0) return "requested 0 lines";
  if (start !== undefined && limit !== undefined && Number.isSafeInteger(start + (limit - 1))) return `requested lines ${start}–${start + (limit - 1)}`;
  if (start !== undefined) return `requested from line ${start}${limit === undefined ? "" : `; up to ${limit} lines`}`;
  return limit === undefined ? undefined : `requested up to ${limit} lines`;
}

function activityProgress({status, parentFinal}: Extract<SummaryInput["lifecycle"], {kind: "activity"}>, resultError: boolean | undefined) {
  const verdict = reportedEnding(resultError);
  const ending = status === "running" ? verdict : status;
  return progress({ending: ending === "ok" && verdict === "error" ? "error" : ending,
    activity: "running", closed: parentFinal});
}

function callProgress(host: Observation["host"], code: CodeInvocationSummary | undefined, resultError: boolean | undefined) {
  if (host.status !== undefined) return {phase: host.phase, status: host.status};
  const verdict = reportedEnding(resultError);
  const phase = code?.activity.phase ?? host.phase;
  return progress(phase === "settled" ? {ending: verdict ?? "unknown"}
    : phase === "unconfirmed" ? {} : {activity: phase});
}

type SummaryLayout = {intent?: string | null | undefined; layout?: RowLayout};

export function toolSummaryLine(summary: ToolSummary, layoutContext: SummaryLayout = {}): LineParts {
  const parts = projectToolSummary(summary, layoutContext);
  const style = layoutContext.layout?.toolRow?.style;
  const success = style !== undefined && usesSuccessMarker(style) && summary.status === "ok" &&
    !summary.code && summary.operation !== "script" && (!summary.session || summary.shell?.exitCode === 0);
  return success ? {...parts, accent: {kind: "success-marker"}} : parts;
}

function projectToolSummary(summary: ToolSummary, layoutContext: SummaryLayout): LineParts {
  const {toolName, shell, phase, status, body, output, metrics} = summary;
  const display = summaryDisplay(summary);
  const isError = status === "error";
  const context = { ...layoutContext, durationMs: summary.durationMs };
  if (summary.code) return codemodeLine({toolName, summary: summary.code, status, isError, ...context});
  if (shell) return requestOnlyLine({toolName, display, status, phase, exitCode: shell.exitCode, image: output.kind === "image",
    ...context});
  if (phase !== "settled") return runningLine(toolName, display, context.intent, context.layout, phase, isError);

  if (status === "ok" && (body === "present" || metrics.submitted.kind === "known" || metrics.applied.kind === "known") ||
      body === "present" && isError) {
    return settledLine({toolName, display, outputLines: output.kind === "text" ? output.lines : undefined,
      image: output.kind === "image", isError, metrics, ...context});
  }
  if (!display && output.kind !== "image" && summary.preview) return recordedActivityLine(toolName, summary.preview, status, context.layout ?? {}, context.durationMs);
  return requestOnlyLine({toolName, display, status, phase, image: output.kind === "image",
    requestedExtent: body === "absent" && summary.readRequest ? requestedExtent(summary.readRequest) : undefined,
    requestedLines: body === "absent" ? available(metrics.submitted) : undefined, ...context});
}
