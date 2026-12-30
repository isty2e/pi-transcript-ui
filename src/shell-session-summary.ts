import type { CompactShell } from "./command-preview.ts";
import { UNREADABLE_REPORT } from "./tool-metrics.ts";
import { isRecord } from "./intent.ts";
import { activeControls, type Control, type Controls } from "./control-options.ts";
import { isShellSessionTool, launchReportGuard, launchRequest, type requestDeclaration } from "./schema-capability.ts";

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

function stdinAction(fields: Controls, target: string, args: Record<string, unknown>, complete: boolean):
  "Send input" | "Request stop" | "Check output" | undefined {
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

function receiptFields(details: Record<string, unknown>, toolName: string) {
  const {session_id, sessionId, output, running, signal, status, state, exit_code, exitCode} = details;
  const snake = Object.hasOwn(details, "exit_code");
  const camel = Object.hasOwn(details, "exitCode");
  const wall = typeof output === "string" ? details.wall_time_seconds : undefined;
  const timed = isFiniteNumber(wall) && wall >= 0;
  const failed = nonblank(details.failure_message) || nonblank(details.failureMessage);

  // The receipt families are alternatives. Establish the protocol once, even
  // when the request that will select launch or session hasn't arrived yet.
  let launch: number | undefined, session: number | undefined;
  if (!(snake && camel)) {
    if (timed) {
      if (isSafeInteger(exit_code)) launch = session = exit_code;
    } else if (isSafeInteger(exitCode)) {
      const chunk = details.chunkId;
      const seconds = typeof chunk === "string" && chunk.length ? details.wallTimeSeconds : undefined;
      if (isFiniteNumber(seconds) && seconds >= 0) launch = session = exitCode;
      else if (status === "exited" && typeof output === "string") {
        const {tool, durationMs} = details;
        if (isFiniteNumber(durationMs) && durationMs >= 0) {
          const named = tool === toolName && !isShellSessionTool(toolName);
          if (named || tool === "exec_command") launch = exitCode;
          if (named || tool === "write_stdin") session = exitCode;
        }
      }
    }
  }
  const chunk = timed && isSafeInteger(session_id) && session_id > 0 && !snake && !camel &&
    !Object.hasOwn(details, "chunkId") && !Object.hasOwn(details, "status") ? details.chunk_id : undefined;
  return {session_id, sessionId, output, running, signal, status, state, exit_code, exitCode, failed,
    launch, session, continuing: typeof chunk === "string" && chunk.length > 0};
}

// The result can arrive before a session target is known. Keep only attribution
// and receipt facts, never the output text or the delivery object.
export function shellEvidence(result: ShellResult, toolName: string, resultError: boolean | undefined,
  source: "direct" | "saved" | "preview" = "direct") {
  try {
    const channels = [result.details, result.structuredContent];
    const supplied = [...new Set(channels.filter(isRecord))];
    const reports = supplied.filter(r => source === "direct" || r.trace_truncated !== true).map(r => receiptFields(r, toolName));
    if (!reports.length) return undefined;
    const identities = new Set<number>();
    const failures = new Set<number | undefined>();
    let disputed = reports.length !== supplied.length || channels.includes(UNREADABLE_REPORT);
    for (const report of reports) {
      const ids = new Set([report.session_id, report.sessionId].filter(id => id != null));
      const id = ids.values().next().value;
      if (ids.size > 1 || id !== undefined && (!isSafeInteger(id) || id < 0)) { disputed = true; continue; }
      if (id !== undefined) identities.add(id);
      if (report.failed) failures.add(id);
    }
    const target = identities.values().next().value;
    const conflict = disputed || identities.size > 1;
    const outputs = reports.map(r => r.output).filter(value => value != null);
    const output = outputs[0];
    const received = source !== "preview" && typeof output === "string" && outputs.every(value => value === output) && !resultError
      ? output.length > 0 : undefined;
    const codes = reports.flatMap(r => [r.exit_code, r.exitCode]).filter(code => code != null);
    const exit = codes[0];
    const running = reports.some(r => r.running === true || [r.status, r.state].some(s => s === "running" || s === "active"));
    const signals = new Set(reports.map(r => r.signal).filter(nonblank));
    const agreedExit = !running && signals.size <= 1 && isSafeInteger(exit) && codes.every(code => code === exit);
    const launchExit = agreedExit && reports.some(r => r.launch === exit) ? exit : undefined;
    const sessionExit = agreedExit && reports.some(r => r.session === exit) ? exit : undefined;
    const continuing = !codes.length && received !== undefined && reports.some(r => r.continuing) &&
      !reports.some(r => r.running === false || nonblank(r.signal) ||
        [r.status, r.state].some(s => nonblank(s) && s !== "running" && s !== "active"));
    return {target, conflict, failures, received, launchExit, sessionExit, continuing};
  } catch { return undefined; }
}

type ShellEvidence = ReturnType<typeof shellEvidence>;

function shellOutcome(evidence: ShellEvidence, subject: number | "launch"): ShellOutcome | undefined {
  if (!evidence) return undefined;
  const {conflict, failures, target, received, launchExit, sessionExit, continuing} = evidence;
  const expected = subject === "launch" ? conflict ? undefined : target : subject;
  const failed = failures.has(undefined) || failures.has(expected);
  if (conflict || target !== undefined && target !== expected) return failed ? {failed} : undefined;
  const exitCode = subject === "launch" ? launchExit : sessionExit;
  return {...(failed ? {failed: true as const} : {}),
    ...(exitCode !== undefined ? {exitCode} : {}),
    ...(!failed && subject !== "launch" && received !== undefined ? {outputReceived: received} : {}),
    ...(!failed && subject === "launch" && continuing ? {continuing: true as const} : {})};
}

export function savedShellReceipt(result: ShellResult, toolName: string, {args, reported, preview}: {
  args: Record<string, unknown> | undefined;
  reported: unknown;
  preview: boolean;
}): ShellReceipt | undefined {
  const evidence = shellEvidence(result, toolName, result.isError, preview ? "preview" : "saved");
  if (args === undefined) {
    const launch = shellOutcome(evidence, "launch");
    if (!launch) return undefined;
    if (reported === undefined) return {launch};
    if (!isRecord(reported) || !Object.hasOwn(reported, "cmd") || typeof reported.cmd !== "string") return undefined;
    return {launch: {...launch, matches: launchReportGuard(reported)}};
  }

  // An open declaration can admit both keys. Only the historical role
  // determines whether the session number was a requested target.
  const launch = Object.hasOwn(args, "cmd") ? shellOutcome(evidence, "launch") : undefined;
  const key = sessionTarget(args);
  const target = key && args[key];
  if (isSafeInteger(target) && target >= 0) {
    const session = shellOutcome(evidence, target);
    if (session) return {launch, session: {...session, target}};
  }
  return launch ? {launch} : undefined;
}

export function compactShell(shell: unknown): CompactShell | undefined {
  const executable = typeof shell === "string" ? shell.split(/[\\/]/).at(-1) : undefined;
  if (executable === "bash" || executable === "bash.exe") return "bash";
  if (executable === "zsh" || executable === "zsh.exe") return "zsh";
  return undefined;
}

type ShellInterface = Extract<NonNullable<ReturnType<typeof requestDeclaration>>, {fields: Controls}>;

export function shellRequest(supplied: unknown, complete: boolean, declaration: ShellInterface) {
  try {
    const {kind: family, fields, schema} = declaration;
    const requiredKeys = schema.required;
    const present = isRecord(supplied);
    const args = present ? supplied : {};
    if (family === "launch") {
      const launch = launchRequest(fields, args, requiredKeys, present && complete);
      if (!launch) return undefined;
      const shape = fields.get("shell");
      const shell = args.shell;
      const interpreter = shape !== undefined && shape.scalar("string") && !shape.encoded;
      const compatible = interpreter && shape.accepts(shell);
      const omitted = !Object.hasOwn(args, "shell") || shell === null && compatible;
      const defaults = present && complete && omitted && (!requiredKeys.includes("shell") || shell === null)
        ? (["bash", "zsh"] as const).filter(syntax => !shape ||
          interpreter && shape.defaults.every(value => value === null) &&
          (shape.accepts(syntax) || shape.stringChoices?.some(choice => compactShell(choice) === syntax && shape.accepts(choice))))
        : [];
      return {action: "Run" as const, command: launch.command, syntax: compatible ? compactShell(shell) : undefined,
        defaults, subject: "launch" as const};
    }
    if (!present || requiredKeys.some(key => !Object.hasOwn(args, key) || args[key] === undefined)) return undefined;
    const target = sessionTarget(args);
    if (!target || !requiredKeys.includes(target) || !fields.has(target)) return undefined;
    const id = args[target];
    if (!isSafeInteger(id) || id < 0) return undefined;
    const other = target === "session_id" ? "sessionId" : "session_id";
    const attributable = !fields.get(other)?.possible("number") && fields.get(target)!.accepts(id);
    const action = stdinAction(fields, target, args, complete);
    return {action: action ?? "Use shell session", subject: action || attributable ? id : undefined} as const;
  } catch { return undefined; }
}

export function shellReport(request: ReturnType<typeof shellRequest>, evidence: ShellEvidence,
  saved: ShellReceipt | undefined, missingShell: CompactShell | undefined): ShellSessionSummary | undefined {
  if (!request) return undefined;
  const {action, subject} = request;
  const receipt = subject === undefined ? undefined : evidence ? shellOutcome(evidence, subject)
    : subject === "launch" ? saved?.launch : saved?.session?.target === subject ? saved.session : undefined;
  const outcome = {...(receipt?.failed ? {failed: true as const} : {}),
    ...(receipt?.exitCode === undefined ? {} : {exitCode: receipt.exitCode})};
  if (action === "Run") {
    const commandSyntax = missingShell && request.defaults.includes(missingShell) ? missingShell : request.syntax;
    return {action, command: request.command, ...(commandSyntax ? {commandSyntax} : {}), ...outcome,
      ...(receipt?.continuing ? {continuing: true as const} : {})};
  }
  const received = action === "Check output" ? receipt?.outputReceived : undefined;
  return received === undefined ? {action, ...outcome} : {action, ...outcome, outputReceived: received};
}

export function checkedReceipt(saved: ShellReceipt | undefined, declaration: ShellInterface | undefined) {
  const matches = saved?.launch?.matches;
  return matches && (!declaration || !matches(declaration)) ? {session: saved?.session} : saved;
}
