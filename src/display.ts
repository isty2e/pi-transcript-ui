/** Display-only targets and bounded summary rows; native inputs are never mutated or executed. */

import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { FileRead } from "./read-body.js";
import type { SummaryMetrics } from "./tool-metrics.js";
import type { EditDelta } from "./edit-delta.js";
import { fileMutationTarget, type FileMutation } from "./file-mutation.js";
import { commandPreview, type CommandPreviewMode } from "./command-preview.js";
import { pathPreview } from "./path-preview.js";
import { summarizePatchRequest, type PatchRequest, type RequestedPatchSummary } from "./patch-request.js";
import type { CodemodeSummary } from "./codemode/summary.js";
import type { ShellSessionSummary } from "./shell-session-summary.js";
import type { ToolPhase } from "./tool-phase.js";
import type { ToolRowAppearance } from "./transcript-appearance.js";

const actionForms = {
  Read: { pending: "Read", running: "Reading", settled: "Read" },
  Write: { pending: "Write", running: "Writing", settled: "Wrote" },
  Edit: { pending: "Edit", running: "Editing", settled: "Edited" },
  Patch: { pending: "Patch", running: "Patching", settled: "Patched" },
  Run: { pending: "Run", running: "Running", settled: "Ran" },
  Search: { pending: "Search", running: "Searching", settled: "Searched" },
  Find: { pending: "Find", running: "Searching files", settled: "Searched files" },
  List: { pending: "List", running: "Listing", settled: "Listed" },
  "Check output": { pending: "Check output", running: "Checking output", settled: "Checked output" },
  "Send input": { pending: "Send input", running: "Sending input", settled: "Sent input" },
  "Use shell session": { pending: "Use shell session", running: "Using shell session", settled: "Used shell session" },
  Code: { pending: "Code", running: "Running code", settled: "Ran code" },
} as const;

const recordedActions: ReadonlyMap<string, keyof typeof actionForms> = new Map([
  ["read", "Read"], ["grep", "Search"], ["find", "Find"], ["ls", "List"],
  ["edit", "Edit"], ["write", "Write"], ["apply_patch", "Patch"],
  ["bash", "Run"], ["powershell", "Run"], ["exec_command", "Run"],
  ["write_stdin", "Use shell session"], ["codemode", "Code"],
]);

const claudeCallLabels: ReadonlyMap<string, string> = new Map([
  ["bash", "Bash"], ["powershell", "PowerShell"], ["read", "Read"], ["grep", "Grep"],
  ["find", "Find"], ["ls", "List"], ["edit", "Edit"], ["write", "Write"],
]);

export interface CommandSpan {
  readonly source: string;
  readonly width: number;
  readonly offset: number;
  readonly length: number;
}

export interface DisplayLimits {
  rowMaxWidth: number;
  commandMaxWidth: number;
  intentMaxWidth: number;
  commandPreview: CommandPreviewMode;
  toolDuration: boolean;
  codemode: "items" | "flat" | "native";
  showCodeSections?: boolean;
}
export const DEFAULT_DISPLAY_LIMITS: Readonly<DisplayLimits> = { rowMaxWidth: 120, commandMaxWidth: 120, intentMaxWidth: 48, commandPreview: "compact", toolDuration: true, codemode: "items" };
export interface RowLayout {
  limits?: Readonly<Partial<DisplayLimits>>;
  width?: number;
  toolRow?: ToolRowAppearance & Readonly<{ expanded: boolean }>;
}
interface ToolSummaryContext {
  readonly intent?: string | null | undefined;
  readonly layout?: RowLayout;
  readonly durationMs?: number | undefined;
}

export type DisplayTarget =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "path"; path: string }>
  | Readonly<{ kind: "query"; query: string }>
  | Readonly<{ kind: "command"; command: string; shell?: "powershell" | "zsh" }>
  | Readonly<{ kind: "opaque-command"; command: string }>
  | Readonly<{ kind: "patch-request"; request: RequestedPatchSummary }>
  | Readonly<{ kind: "nested-calls"; calls: CodemodeSummary["calls"] }>;

export interface ToolDisplay {
  readonly action: keyof typeof actionForms;
  readonly target: DisplayTarget;
}

const MAX_TARGET_WIDTH = 120;

function compactHome(p: string): string {
  const home = process.env["HOME"];
  if (typeof home === "string" && home.length > 0 &&
    (p === home || p.startsWith(home + "/") || (process.platform === "win32" && p.startsWith(home + "\\")))) {
    return "~" + p.slice(home.length);
  }
  return p;
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function optString(fields: Record<string, unknown>, key: string): string | undefined {
  const value = fields[key];
  return typeof value === "string" ? value : undefined;
}

function readDisplay(args: unknown): ToolDisplay | null {
  const fields = record(args);
  const path = fields === null ? undefined : optString(fields, "path");
  if (path === undefined) return null;
  return { action: "Read", target: { kind: "path", path: compactHome(path) } };
}

function firstLineOf(text: string): string {
  return text.split("\n")[0] ?? "";
}

function bashDisplay(args: unknown, shell: "bash" | "powershell" = "bash"): ToolDisplay | null {
  const fields = record(args);
  const command = fields === null ? undefined : optString(fields, "command");
  if (command === undefined) return null;
  if (firstLineOf(command).trim().length === 0) return null;
  return { action: "Run", target: { kind: "command", command, ...(shell === "powershell" ? { shell } : {}) } };
}

function grepDisplay(args: unknown): ToolDisplay | null {
  const fields = record(args);
  const pattern = fields === null ? undefined : optString(fields, "pattern");
  if (pattern === undefined) return null;
  return { action: "Search", target: { kind: "query", query: pattern } };
}

function findDisplay(args: unknown): ToolDisplay | null {
  const fields = record(args);
  const pattern = fields === null ? undefined : optString(fields, "pattern");
  if (pattern === undefined) return null;
  return { action: "Find", target: { kind: "query", query: pattern } };
}

function lsDisplay(args: unknown): ToolDisplay | null {
  const fields = record(args);
  if (fields === null) return null;
  const path = optString(fields, "path") ?? ".";
  return { action: "List", target: { kind: "path", path: compactHome(path) } };
}

/**
 * Prefer recognized file and patch inputs, otherwise legacy built-in display.
 * Returns null on argument mismatch; the caller renders the
 * safe generic line instead. Never throws.
 */
export function displayFor(toolName: unknown, args: unknown, capability?: FileMutation, reader?: FileRead, patch?: PatchRequest): ToolDisplay | null {
  try {
    if (capability) {
      const path = fileMutationTarget(capability, args);
      return path === undefined ? null : { action: capability.action, target: { kind: "path", path: compactHome(path) } };
    }
    if (reader) return readDisplay(args);
    if (patch) return { action: "Patch", target: { kind: "patch-request", request: summarizePatchRequest(patch) } };
    switch (toolName) {
      case "read":
        return readDisplay(args);
      case "bash":
        return bashDisplay(args);
      case "powershell":
        return bashDisplay(args, "powershell");
      case "grep":
        return grepDisplay(args);
      case "find":
        return findDisplay(args);
      case "ls":
        return lsDisplay(args);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Render the target back to its display text. */
export function targetText(target: DisplayTarget, limits: Readonly<Partial<DisplayLimits>> = DEFAULT_DISPLAY_LIMITS,
  width = Infinity, plainText = false): string {
  const normalize = (text: string) => plainText ? callText(text) : text;

  switch (target.kind) {
    case "none":
      return "";
    case "path":
      return pathPreview(normalize(target.path), Math.min(MAX_TARGET_WIDTH, width));
    case "patch-request": {
      const { targetCount, single: entry } = target.request;
      if (!entry) return clip(`${targetCount} targets`, width);
      const available = Math.min(MAX_TARGET_WIDTH, width);
      const source = normalize(compactHome(entry.path));
      if (entry.moveTo === undefined) return pathPreview(source, available);

      const half = Math.max(0, Math.floor((available - 3) / 2));
      const destination = normalize(compactHome(entry.moveTo));
      return clip(`${pathPreview(source, half)} → ${pathPreview(destination, half)}`, available);
    }
    case "query":
      return clip(`"${clip(normalize(target.query), MAX_TARGET_WIDTH)}"`, width);
    case "nested-calls": {
      if (!target.calls) return "";
      const names = target.calls.names.map(({ name, count }) => {
        const label = plainText ? callText(name) : stripTerminalSequences(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
        return `${clip(label, 24)}${count > 1 ? ` ×${count}` : ""}`;
      });
      if (target.calls.moreNames) names.push("…");
      return clip(names.join(", "), Math.min(MAX_TARGET_WIDTH, width));
    }
    case "opaque-command":
    case "command": {
      const available = Math.min(width, limits.commandMaxWidth ?? DEFAULT_DISPLAY_LIMITS.commandMaxWidth);
      const preview = target.kind === "command"
        ? commandPreview(target.command, available, target.shell, limits.commandPreview)
        : commandPreview(target.command, available, undefined, "raw");

      // The previewer needs the original shell syntax. Fit the cleaned caption, not a modified command.
      return plainText ? clip(callText(preview), available) : preview;
    }
  }
}

function textBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const blocks: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const text = (block as Record<string, unknown>)["text"];
      if (typeof text === "string") blocks.push(text);
    }
  }
  return blocks;
}

export function pluralLines(count: number): string {
  return count === 1 ? "1 line" : `${count} lines`;
}

function unitFor(toolName: unknown): string {
  switch (toolName) {
    case "grep":
    case "find":
      return "matches";
    case "ls":
      return "entries";
    default:
      return "lines";
  }
}

/**
 * Build the one-line summary strings. Running lines end with an ellipsis;
 * settled lines carry the outcome count and error marker. Pure strings: the
 * wiring module wraps them in Pi TUI components with theme colors.
 */
function clip(text: string, width: number): string {
  return truncateToWidth(text.replace(/[\r\n\t]/g, " "), Math.max(0, width), "…");
}

function callText(text: string): string {
  return stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
}

const ERROR_LABEL = " — error";
interface SummaryPartsOptions {
  readonly failure?: "label" | "legacy-silent" | undefined;
  readonly preview?: string | undefined;
  readonly action?: string | undefined;
  readonly delta?: EditDelta;
}

function summaryParts(toolName: string, display: ToolDisplay | null, detail: string, phase: ToolPhase,
  { intent, layout = {}, durationMs }: ToolSummaryContext, options: SummaryPartsOptions = {}): LineParts {
  const limits = { ...DEFAULT_DISPLAY_LIMITS, ...layout.limits };
  const width = Math.min(layout.width ?? limits.rowMaxWidth, limits.rowMaxWidth);
  const toolRow = layout.toolRow;
  const claude = toolRow?.style === "claude";
  const marker = claude ? "⏺" : toolRow?.expanded ? "▾" : toolRow?.style === "codex" ? "•" : "▸";
  const originalAction = options.action ?? (display ? actionForms[display.action][phase] : toolName);
  const streaming = phase !== "settled";
  const ending = streaming ? phase === "pending" && claude ? " — pending…" : "…" : "";
  const emphasis = options.failure && toolRow?.failureEmphasis;
  const custom = typeof emphasis === "object" ? emphasis : undefined;
  const reserveFailure = custom !== undefined || emphasis === "marker-and-text";
  const errorLabel = options.failure === "label" || reserveFailure ? ERROR_LABEL : "";
  const preview = options.preview ? stripTerminalSequences(options.preview) : "";
  const titleBudget = reserveFailure ? width - visibleWidth(`${marker} ${errorLabel}${ending}`) : width;
  if (reserveFailure && titleBudget < 1) {
    return {marker: width >= 5 ? "error" : width >= 1 ? "!" : "", action: "", rest: "",
      ...(!custom || custom.includes("error-text") ? {accent: {kind: "failure-indicator"}} : {})};
  }

  // A recorded preview is not a request target, even when it occupies the same space.
  const renderTarget = (budget?: number) => reserveFailure && preview ? clip(callText(preview), budget ?? width)
    : display ? targetText(display.target, limits, budget, claude || reserveFailure) : "";
  const target = renderTarget();
  const callName = claude && target.trim() && display && display.target.kind !== "none" && display.target.kind !== "nested-calls"
    ? claudeCallLabels.get(toolName) ?? callText(toolName).trim()
    : "";
  let outcome = `${!reserveFailure && preview ? ` ${preview}` : ""}${errorLabel}${detail}`;
  const asCall = callName !== "" && visibleWidth(`${marker} ${callName}(…)${outcome}${ending}`) <= width;
  let action = asCall ? callName : originalAction;
  if (reserveFailure) {
    action = clip(callText(action).trim() || "Tool", titleBudget);
    if (visibleWidth(action + detail) > titleBudget) outcome = errorLabel;
  }
  const beforeTarget = asCall ? "(" : " ", afterTarget = asCall ? ")" : "";
  const chromeWidth = beforeTarget.length + afterTarget.length;

  const duration = !streaming && limits.toolDuration && durationMs !== undefined ? toolDurationText(durationMs) : undefined;
  const timing = duration !== undefined && visibleWidth(`${marker} ${action}${asCall ? "(…)" : ""}${outcome} (${duration})${ending}`) <= width
    ? ` (${duration})` : "";
  const shownOutcome = outcome + timing;
  const remaining = Math.max(0, width - visibleWidth(`${marker} ${action}${shownOutcome}${ending}`));
  const targetReserve = target ? Math.min(visibleWidth(target) + chromeWidth, Math.ceil(remaining / 2)) : 0;
  const purpose = intent?.trim();
  const intentBudget = Math.max(0, Math.min(limits.intentMaxWidth, remaining - targetReserve - 3));
  const shownIntent = purpose && intentBudget > 0 ? clip(purpose, intentBudget) : "";
  const tail = shownIntent && stripTerminalSequences(shownIntent) !== "…" ? ` — ${shownIntent}` : "";
  const targetBudget = Math.max(0, remaining - visibleWidth(tail) - chromeWidth);
  const shownTarget = targetBudget > 0 ? renderTarget(targetBudget) : "";
  const head = shownTarget ? `${beforeTarget}${shownTarget}${afterTarget}` : "";
  const label = {offset: head.length + 1, length: ERROR_LABEL.length - 1};
  const accent: LineParts["accent"] = custom ? {
    kind: "custom-failure",
    icon: custom.includes("icon"),
    name: custom.includes("name"),
    ...(head && custom.includes("arguments") ? {
      arguments: {offset: asCall ? 0 : 1, length: head.length - (asCall ? 0 : 1)},
    } : {}),
    ...(custom.includes("error-text") ? {label} : {}),
  } : reserveFailure ? {kind: "failure-indicator", label}
    : options.failure ? {kind: "failed-summary"} : undefined;
  return { marker, action, rest: `${head}${shownOutcome}${tail}${ending}`,
    ...(accent ? {accent} : {}),
    ...(shownTarget && display?.target.kind === "command" && display.target.shell === undefined && limits.commandPreview === "compact"
      ? { command: { source: display.target.command, width: Math.min(targetBudget, limits.commandMaxWidth),
        offset: beforeTarget.length, length: shownTarget.length } } : {}),
    ...(tail ? { intent: { offset: head.length + shownOutcome.length, length: tail.length } } : {}),
    ...(options.delta ? { change: { ...options.delta, offset: head.length } } : {}) };
}

export function runningLine(
  toolName: string,
  display: ToolDisplay | null,
  intent?: string | null,
  layout: RowLayout = {},
  phase: Exclude<ToolPhase, "settled"> = "running",
  isError = false,
): LineParts {
  const outcome = display?.target.kind === "patch-request" ? ` ${requestedPatchText(display.target.request.delta)}` : "";
  return summaryParts(toolName, display, outcome, phase, { intent, layout }, {failure: isError ? "legacy-silent" : undefined});
}

function nonFailureStatusText(status: string): string {
  return status === "cancelled" ? " — cancelled" : status === "unknown" ? " — completion unknown" : "";
}

export function requestOnlyLine({toolName, display, status, phase, requestedExtent, requestedLines, exitCode, ...context}: {
  readonly toolName: string;
  readonly display: ToolDisplay | null;
  readonly status: "running" | "ok" | "error" | "cancelled" | "unknown";
  readonly phase: ToolPhase;
  readonly requestedExtent?: string | undefined;
  readonly requestedLines?: number | undefined;
  readonly exitCode?: number | undefined;
} & ToolSummaryContext): LineParts {
  const annotation = display?.target.kind === "patch-request" ? requestedPatchText(display.target.request.delta)
    : requestedExtent ? `(${requestedExtent})` : requestedLines !== undefined ? `(requested ${pluralLines(requestedLines)})` : undefined;
  const detail = `${nonFailureStatusText(status)}${annotation ? ` ${annotation}` : ""}${exitCode === undefined ? "" : ` (exit ${exitCode})`}`;
  const action = status === "unknown" ? toolName : phase === "settled" && display && ["Write", "Edit", "Patch"].includes(display.action) ? display.action : undefined;
  return summaryParts(toolName, display, detail, phase, context, {action, failure: status === "error" ? "label" : undefined});
}

/** An opaque producer preview is not a tool request or an output count. */
export function recordedActivityLine(name: string, preview: string | undefined, status: "running" | "ok" | "error" | "cancelled" | "unknown",
  layout: RowLayout, durationMs?: number, declaredAction?: ToolDisplay["action"]): LineParts {
  const action = declaredAction ?? recordedActions.get(name);
  const display: ToolDisplay | null = action ? { action, target: { kind: "none" } } : null;
  return summaryParts(name, display, nonFailureStatusText(status), status === "running" ? "running" : "settled",
    { layout, durationMs }, {preview, action: status === "unknown" ? name : undefined, failure: status === "error" ? "label" : undefined});
}

export function shellSessionDisplay(summary: ShellSessionSummary): ToolDisplay {
  const target: DisplayTarget = summary.action !== "Run" ? { kind: "none" }
    : !summary.commandSyntax ? { kind: "opaque-command", command: summary.command }
    : { kind: "command", command: summary.command, ...(summary.commandSyntax === "zsh" ? { shell: summary.commandSyntax } : {}) };

  return {action: summary.action, target};
}

export function shellSessionLine(summary: ShellSessionSummary, isError: boolean, phase: ToolPhase,
  context: ToolSummaryContext = {}): LineParts {
  const detail = summary.exitCode === undefined ? "" : ` (exit ${summary.exitCode})`;
  return summaryParts(summary.action, shellSessionDisplay(summary), detail, phase, context, {failure: isError ? "label" : undefined});
}

function toolDurationText(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;

  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  return minutes < 60 ? `${minutes}m ${remainder}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

export function codemodeLine({ summary, isError, ...context }: {
  readonly summary: CodemodeSummary;
  readonly isError: boolean;
} & ToolSummaryContext): LineParts {
  const facts: string[] = [];
  if (summary.calls) {
    const { total, running, errors, cancelled } = summary.calls;
    facts.push(`${total} ${total === 1 ? "call" : "calls"}${summary.phase !== "settled" ? " so far" : ""}`);
    if (running) facts.push(`${running} running`);
    if (summary.calls.completionUnknown) facts.push(`${summary.calls.completionUnknown} completion unknown`);
    if (errors) facts.push(`${errors} ${errors === 1 ? "error" : "errors"}`);
    if (cancelled) facts.push(`${cancelled} cancelled`);
  }
  if (summary.incomplete) facts.push("record incomplete");
  if (summary.cell === "continuing") facts.push("cell yielded");
  if (summary.cell === "terminated") facts.push("cell terminated");
  const outcome = facts.length ? ` (${facts.join("; ")})` : "";
  return summaryParts("codemode", { action: "Code", target: { kind: "nested-calls", calls: summary.calls } },
    outcome, summary.phase, context, {failure: isError ? "label" : undefined});
}

export interface SettledLineInput extends ToolSummaryContext {
  readonly toolName: string;
  readonly display: ToolDisplay | null;
  readonly outputLines: number | undefined;
  readonly image?: boolean | undefined;
  readonly isError: boolean;
  readonly metrics: SummaryMetrics;
}

export function settledLine({
  toolName, display, outputLines: lines, isError, image, metrics, ...context
}: SettledLineInput): LineParts {
  const options: SummaryPartsOptions = {failure: isError ? "label" : undefined};
  if (display?.target.kind === "patch-request") {
    return summaryParts(toolName, display, ` ${requestedPatchText(display.target.request.delta)}`, "settled", context, options);
  }
  if (metrics.read.kind !== "not-applicable") {
    const detail = image ? " (image)" : isError ? "" : metrics.read.kind === "known"
      ? ` (${pluralLines(metrics.read.value.lines)})` : " (lines unknown)";
    return summaryParts(toolName, display, detail, "settled", context, options);
  }
  if (metrics.written.kind !== "not-applicable") {
    const detail = !isError && metrics.written.kind === "known" ? ` (${pluralLines(metrics.written.value)})` : "";
    return summaryParts(toolName, display, detail, "settled", context, options);
  }
  const delta = metrics.patch.kind === "known" ? metrics.patch.value : undefined;
  if (!delta && (toolName === "bash" || toolName === "powershell") && display?.action !== "Write" && display?.action !== "Edit") {
    return summaryParts(toolName, display, "", "settled", context, options);
  }
  if (!delta && (display?.action === "Write" || display?.action === "Edit" || toolName === "write" || toolName === "edit")) {
    return summaryParts(toolName, display, "", "settled", context, options);
  }
  if (delta && !isError) return summaryParts(toolName, display, ` ${changeText(delta)}`, "settled", context, {delta});
  if (image || lines === undefined) return summaryParts(toolName, display, image ? " (image)" : "", "settled", context, options);
  const unit = unitFor(toolName);
  const detail = isError || unit === "lines" ? pluralLines(lines) : `${lines} ${unit}`;
  return summaryParts(toolName, display, ` (${detail})`, "settled", context, options);
}

export type CountedChange = EditDelta & (
  Readonly<{ counted: number; total: number }> | Readonly<{ counted?: never; total?: never }>
);

export function failureText(count: number): string { return `${count} failed`; }

export function requestedPatchText(delta: EditDelta | undefined, targets?: number): string {
  const count = targets === undefined ? "" : ` ${targets} ${targets === 1 ? "target" : "targets"}`;
  const changes = delta ? `${count ? ":" : ""} +${delta.added} -${delta.removed}` : "";
  return `(requested${count}${changes})`;
}

export function changeText(change: CountedChange, format: (kind: "toolDiffAdded" | "toolDiffRemoved", text: string) => string = (_kind, text) => text): string {
  const coverage = change.counted !== undefined && change.counted !== change.total ? `partial ${change.counted}/${change.total}: ` : "";
  return `(${coverage}${format("toolDiffAdded", `+${change.added}`)} ${format("toolDiffRemoved", `-${change.removed}`)})`;
}

type TextSpan = Readonly<{ offset: number; length: number }>;
type StatusAccent =
  | Readonly<{ kind: "success-marker" }>
  | Readonly<{ kind: "failure-indicator"; label?: TextSpan }>
  | Readonly<{ kind: "custom-failure"; icon: boolean; name: boolean; arguments?: TextSpan; label?: TextSpan }>
  | Readonly<{ kind: "failed-summary" }>;

/** Action and derived outcome offsets stay addressable for styling without searching text. */
export interface LineParts {
  readonly marker: string;
  readonly action: string;
  /** Everything after the action, including any target delimiters. */
  readonly rest: string;
  readonly accent?: StatusAccent;
  readonly command?: CommandSpan;
  readonly intent?: TextSpan;
  readonly change?: CountedChange & { offset: number };
  readonly failure?: Readonly<{ count: number; offset: number }>;
}

export function joinLine(parts: LineParts): string {
  return parts.action || parts.rest ? `${parts.marker} ${parts.action}${parts.rest}` : parts.marker;
}

/** Join text blocks; native expanded rendering does not use this helper. */
export function resultBody(content: unknown): string {
  return textBlocks(content).join("\n");
}
