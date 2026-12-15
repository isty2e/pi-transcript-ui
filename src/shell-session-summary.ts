import type { CompactShell } from "./command-preview.ts";
import { isRecord } from "./intent.ts";
import { activeControls, type Control, type Controls } from "./control-options.ts";
import { effectiveOptions, launchCommand, requestDeclaration } from "./schema-capability.ts";

export type ShellSessionSummary = (
  | Readonly<{ action: "Run"; command: string; commandSyntax?: CompactShell; continuing?: true }>
  | Readonly<{ action: "Check output" | "Send input" | "Request stop" | "Use shell session"; command?: never }>
) & Readonly<{ exitCode?: number; outputReceived?: boolean }>;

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

// A terminal shell receipt can have a null session ID. Only concrete IDs assert identity.
function sessionReceipt(details: unknown, sessionId?: unknown) {
  if (!isRecord(details)) return undefined;
  const expected = sessionId ?? details.session_id ?? details.sessionId;
  return [details.session_id, details.sessionId].every(id => id == null || id === expected) ? details : undefined;
}

function receivedOutput(details: unknown): boolean | undefined {
  return isRecord(details) && typeof details.output === "string" ? details.output.length > 0 : undefined;
}

export function pollOutput(details: unknown, args: Record<string, unknown>): boolean | undefined {
  const target = sessionTarget(args);
  return target && isSafeInteger(args[target]) ? receivedOutput(sessionReceipt(details, args[target])) : undefined;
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
export function shellSessionSummary({ toolName, parameters, args: supplied, result, isPartial, completeRequest = true, missingShell }: {
  readonly toolName: string;
  readonly parameters: unknown;
  readonly args: unknown;
  readonly result?: { details?: unknown } | undefined;
  readonly isPartial: boolean;
  readonly completeRequest?: boolean;
  readonly missingShell?: CompactShell | undefined;
}, declaration = requestDeclaration(toolName, parameters)): ShellSessionSummary | undefined {
  try {
    if (!declaration || !("fields" in declaration) || !isRecord(supplied)) return undefined;
    const {kind: family, fields, schema} = declaration;
    const requiredKeys = schema.required;
    const args = effectiveOptions(schema, supplied);
    if ((completeRequest || family === "session") && requiredKeys.some(key => !Object.hasOwn(args, key) || args[key] === undefined)) return undefined;
    const target = family === "session" ? sessionTarget(args) : undefined;
    const details = isPartial ? undefined : sessionReceipt(result?.details, target ? args[target] : undefined);
    const exit = receiptExitCode(details, toolName, family === "session" ? "write_stdin" : "exec_command");
    const outcome = exit === undefined ? {} : { exitCode: exit };

    if (family === "launch") {
      const command = launchCommand(toolName, fields, args, requiredKeys);
      if (command === undefined) return undefined;

      const shape = fields.get("shell");
      const shell: unknown = Object.getOwnPropertyDescriptor(args, "shell")?.value;
      const interpreter = shape !== undefined && shape.scalar("string") && !shape.encoded;
      const compatible = interpreter && shape.accepts(shell);
      const omitted = !("shell" in args) || shell === null && compatible;
      const borrow = completeRequest && omitted && missingShell && (!shape ||
        interpreter && shape.defaults.every(value => value === null) &&
        (shape.accepts(missingShell) ||
          shape.stringChoices?.some(choice => compactShell(choice) === missingShell && shape.accepts(choice))));
      const commandSyntax = borrow ? missingShell : compatible ? compactShell(shell) : undefined;
      const continuing = exit === undefined && isContinuingLaunch(details);
      return { action: "Run", command, ...(commandSyntax ? { commandSyntax } : {}), ...outcome,
        ...(continuing ? {continuing: true as const} : {}) };
    }

    if (!target || !requiredKeys.includes(target) || !fields.has(target) ||
        !isSafeInteger(args[target]) || args[target] < 0) return undefined;

    const action = stdinAction(fields, target, args, completeRequest);
    if (!action) return {action: "Use shell session"};
    const received = action === "Check output" ? receivedOutput(details) : undefined;
    return received === undefined ? {action, ...outcome} : {action, ...outcome, outputReceived: received};
  } catch { return undefined; }
}
