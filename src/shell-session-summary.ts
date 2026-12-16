import type { CompactShell } from "./command-preview.ts";
import { isRecord } from "./intent.ts";
import { activeControls, type Control, type Controls } from "./control-options.ts";
import { effectiveOptions, launchReportGuard, launchRequest, requestDeclaration } from "./schema-capability.ts";

export type ShellSessionSummary = (
  | Readonly<{ action: "Run"; command: string | null; commandSyntax?: CompactShell; continuing?: true }>
  | Readonly<{ action: "Check output" | "Send input" | "Request stop" | "Use shell session"; command?: never }>
) & Readonly<{ exitCode?: number; outputReceived?: boolean; failed?: true }>;

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isSafeInteger = (value: unknown): value is number => isFiniteNumber(value) && Number.isSafeInteger(value);

const sessionOptions = new Map<string, Control>([
  ["terminate", "boolean"],
  ["yield_time_ms", "number"], ["yield_until", "string"], ["max_output_tokens", "number"], ["max_output_bytes", "number"],
]);

function validDeadline(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function stdinAction(fields: Controls, target: string, args: Record<string, unknown>, complete: boolean) {
  const roles = new Map(sessionOptions);
  roles.set(target, "number");
  let bytes: string | undefined;
  for (const [key, field] of fields) {
    if (key === "session_id" || key === "sessionId") {
      if (key !== target && field.possible("number")) return undefined;
      continue;
    }
    if (!["chars", "chars_b64", "binary", "data", "input", "stdin"].includes(key)) continue;
    if (!field.possible("string")) continue;
    if (key === "chars") roles.set(key, "text");
    else if (!bytes && (key === "chars_b64" || key === "binary" && field.base64)) {
      bytes = key;
      roles.set(key, "bytes");
    } else return undefined;
  }
  if (!roles.has("chars") && !bytes) return undefined;

  const active = activeControls(fields, args, roles, complete);
  if (!active) return undefined;
  if (active.terminate === true) return complete && Object.keys(active).length === 2 ? "Request stop" : undefined;
  const payload = bytes && active[bytes];
  if (typeof payload === "string" && payload.trim()) return undefined;
  if (active.yield_until !== undefined && (active.yield_time_ms !== undefined || active.chars ||
      !validDeadline(active.yield_until) || !complete && fields.has("yield_time_ms") &&
      !Object.hasOwn(args, "yield_time_ms"))) return undefined;
  return active.chars ? "Send input" : "Check output";
}

function sessionTarget(args: Record<string, unknown>): "session_id" | "sessionId" | undefined {
  const snake = Object.hasOwn(args, "session_id") && args.session_id != null;
  const camel = Object.hasOwn(args, "sessionId") && args.sessionId != null;
  if (snake === camel) return undefined;
  return snake ? "session_id" : "sessionId";
}

interface ShellResult {
  readonly details?: unknown;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface ShellReceipt {
  readonly launch?: (ShellOutcome & {readonly matches?: ReturnType<typeof launchReportGuard>}) | undefined;
  readonly session?: (ShellOutcome & {readonly target: number}) | undefined;
}

interface ShellOutcome {
  readonly failed?: true;
  readonly exitCode?: number;
  readonly continuing?: true;
  readonly outputReceived?: boolean;
}

function nonblank(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function shellOutcome(result: ShellResult, toolName: string, target: number | "launch",
  source: "direct" | "saved" | "preview" = "direct"): ShellOutcome | undefined {
  // Conversion can trim an object before it serializes the trace, dropping even
  // the ID that would have disqualified a diagnostic in that object.
  const supplied = [result.details, result.structuredContent].filter(isRecord);
  const reports = source === "direct" ? supplied : supplied.filter(r => r.trace_truncated !== true);
  const preview = source === "preview" || reports.length !== supplied.length;
  if (!reports.length) return undefined;

  // A clipped trace can lose a conflicting ID. A launch, unlike a poll,
  // has no requested session to disambiguate it.
  const ids = new Set(reports.flatMap(r => [r.session_id, r.sessionId]).filter(id => id != null));
  const launchId = !preview && ids.size === 1 ? ids.values().next().value : undefined;
  const expected = target === "launch" ? launchId : target;
  const belongs = (id: unknown) => id == null || isSafeInteger(id) && id >= 0 && id === expected;

  // Judge each call diagnostic locally. Process and output facts need agreement across reports.
  const failed = reports.some(r => belongs(r.session_id) && belongs(r.sessionId) &&
    (nonblank(r.failure_message) || nonblank(r.failureMessage)));
  if (preview || ![...ids].every(belongs)) return failed ? {failed} : undefined;

  const receipt: ShellOutcome = failed ? {failed} : {};
  const outputs = reports.map(r => r.output).filter(value => value != null);
  const output = outputs[0];
  const agreed = typeof output === "string" && outputs.every(value => value === output);
  const poll = target !== "launch" && agreed && !failed && !result.isError
    ? {...receipt, outputReceived: output.length > 0} : receipt;

  // One channel must independently establish an exit. The other can contradict it.
  const codes = reports.flatMap(r => [r.exit_code, r.exitCode]).filter(code => code != null);
  if (codes.length) {
    const exit = codes[0];
    const protocol = target === "launch" ? "exec_command" : "write_stdin";
    const running = reports.some(r => r.running === true || [r.status, r.state].some(s => s === "running" || s === "active"));
    const signals = new Set(reports.map(r => r.signal).filter(nonblank));
    if (!running && signals.size <= 1 && isSafeInteger(exit) && codes.every(code => code === exit) &&
        reports.some(r => receiptExitCode(r, toolName, protocol) === exit)) return {...poll, exitCode: exit};
  } else if (target === "launch" && !failed && !result.isError && agreed && reports.some(isContinuingLaunch) &&
      !reports.some(r => r.running === false || nonblank(r.signal) ||
        [r.status, r.state].some(s => nonblank(s) && s !== "running" && s !== "active"))) {
    return {...receipt, continuing: true};
  }
  return poll;
}

export function savedShellReceipt(result: ShellResult, toolName: string, {args, reported, preview}: {
  args: Record<string, unknown> | undefined;
  reported: unknown;
  preview: boolean;
}): ShellReceipt | undefined {
  const source = preview ? "preview" : "saved";
  if (args === undefined) {
    const launch = shellOutcome(result, toolName, "launch", source);
    if (!launch) return undefined;
    if (reported === undefined) return {launch};
    if (!isRecord(reported) || !Object.hasOwn(reported, "cmd") || typeof reported.cmd !== "string") return undefined;
    return {launch: {...launch, matches: launchReportGuard(reported)}};
  }

  // An open declaration can admit both keys. Only the historical role
  // determines whether the session number was a requested target.
  const launch = Object.hasOwn(args, "cmd") ? shellOutcome(result, toolName, "launch", source) : undefined;
  const key = sessionTarget(args);
  const target = key && args[key];
  if (isSafeInteger(target) && target >= 0) {
    const session = shellOutcome(result, toolName, target, source);
    if (session) return {launch, session: {...session, target}};
  }
  return launch ? {launch} : undefined;
}

function receiptExitCode(details: unknown, toolName: string, protocol: "exec_command" | "write_stdin"): number | undefined {
  if (!isRecord(details)) return undefined;

  // The inspected receipt families are alternatives, not aliases to merge.
  if (Object.hasOwn(details, "exit_code") && Object.hasOwn(details, "exitCode")) return undefined;
  if (typeof details.output === "string" && isFiniteNumber(details.wall_time_seconds) && details.wall_time_seconds >= 0) {
    return isSafeInteger(details.exit_code) ? details.exit_code : undefined;
  }
  if (typeof details.chunkId === "string" && details.chunkId.length > 0 && isFiniteNumber(details.wallTimeSeconds) && details.wallTimeSeconds >= 0) {
    return isSafeInteger(details.exitCode) ? details.exitCode : undefined;
  }
  if ((details.tool === protocol || details.tool === toolName && !isShellSessionTool(toolName)) && details.status === "exited" && typeof details.output === "string" &&
    isFiniteNumber(details.durationMs) && details.durationMs >= 0) return isSafeInteger(details.exitCode) ? details.exitCode : undefined;

  return undefined;
}

function isContinuingLaunch(details: unknown): boolean {
  return isRecord(details) && typeof details.chunk_id === "string" && details.chunk_id.length > 0 &&
    typeof details.output === "string" && isFiniteNumber(details.wall_time_seconds) && details.wall_time_seconds >= 0 &&
    isSafeInteger(details.session_id) && details.session_id > 0 &&
    !Object.hasOwn(details, "exit_code") && !Object.hasOwn(details, "exitCode") &&
    !Object.hasOwn(details, "chunkId") && !Object.hasOwn(details, "status");
}

export function isShellSessionTool(name: string): boolean {
  return name === "exec_command" || name === "write_stdin";
}

export function compactShell(shell: unknown): CompactShell | undefined {
  const executable = typeof shell === "string" ? shell.split(/[\\/]/).at(-1) : undefined;
  if (executable === "bash" || executable === "bash.exe") return "bash";
  if (executable === "zsh" || executable === "zsh.exe") return "zsh";
  return undefined;
}

/** Project the common request subset; unknown schemas, input channels and receipts stay opaque. */
export function shellSessionSummary({ toolName, parameters, args: supplied, result, savedShell, isPartial, completeRequest = true, missingShell }: {
  readonly toolName: string;
  readonly parameters: unknown;
  readonly args: unknown;
  readonly result?: ShellResult | undefined;
  readonly savedShell?: ShellReceipt | undefined;
  readonly isPartial: boolean;
  readonly completeRequest?: boolean;
  readonly missingShell?: CompactShell | undefined;
}, declaration = requestDeclaration(toolName, parameters)): ShellSessionSummary | undefined {
  try {
    if (!declaration || !("fields" in declaration)) return undefined;
    const {kind: family, fields, schema} = declaration;
    const requiredKeys = schema.required;
    const present = isRecord(supplied);
    const args = present ? effectiveOptions(schema, supplied) : {};
    if (family === "session" && (!present || requiredKeys.some(key => !Object.hasOwn(args, key) || args[key] === undefined))) return undefined;
    const target = family === "session" ? sessionTarget(args) : undefined;
    const subject = family === "launch" ? "launch" : target && args[target];

    let receipt: ShellOutcome | undefined;
    if (!isPartial && (subject === "launch" || isSafeInteger(subject))) {
      if (result) receipt = shellOutcome(result, toolName, subject);
      else if (subject === "launch") {
        if (savedShell?.launch?.matches?.(declaration) !== false) receipt = savedShell?.launch;
      } else if (savedShell?.session?.target === subject) receipt = savedShell.session;
    }
    const outcome = {...(receipt?.failed ? {failed: true as const} : {}),
      ...(receipt?.exitCode === undefined ? {} : {exitCode: receipt.exitCode})};

    if (family === "launch") {
      const launch = launchRequest(fields, args, requiredKeys, present && completeRequest);
      if (!launch) return undefined;
      const {command} = launch;

      const shape = fields.get("shell");
      const shell: unknown = Object.getOwnPropertyDescriptor(args, "shell")?.value;
      const interpreter = shape !== undefined && shape.scalar("string") && !shape.encoded;
      const compatible = interpreter && shape.accepts(shell);
      const omitted = !("shell" in args) || shell === null && compatible;
      const borrow = present && completeRequest && omitted && (!requiredKeys.includes("shell") || shell === null) && missingShell && (!shape ||
        interpreter && shape.defaults.every(value => value === null) &&
        (shape.accepts(missingShell) ||
          shape.stringChoices?.some(choice => compactShell(choice) === missingShell && shape.accepts(choice))));
      const commandSyntax = borrow ? missingShell : compatible ? compactShell(shell) : undefined;
      const continuing = receipt?.continuing;
      return { action: "Run", command, ...(commandSyntax ? { commandSyntax } : {}), ...outcome,
        ...(continuing ? {continuing: true as const} : {}) };
    }

    if (!target || !requiredKeys.includes(target) || !fields.has(target) ||
        !isSafeInteger(args[target]) || args[target] < 0) return undefined;

    const other = target === "session_id" ? "sessionId" : "session_id";
    const attributable = !fields.get(other)?.possible("number") && fields.get(target)!.accepts(args[target]);
    const action = stdinAction(fields, target, args, completeRequest);
    if (!action) return {action: "Use shell session", ...(attributable ? outcome : {})};
    const received = action === "Check output" ? receipt?.outputReceived : undefined;
    return received === undefined ? {action, ...outcome} : {action, ...outcome, outputReceived: received};
  } catch { return undefined; }
}
