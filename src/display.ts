/** Display-only targets and bounded summary rows; native inputs are never mutated or executed. */

import { visibleWidth } from "@earendil-works/pi-tui";

import { captionRoom, captionText, captionWidth, compactCaption, CAPTION_PREVIEW_WIDTH, DEFAULT_CAPTION_LIMIT, fitCaptionStatus,
  truncateCaption as clip, type CaptionWidth } from "./caption-text.js";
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
import { activityBreakdown, quantity } from "./activity-counts.js";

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
  rowMaxWidth: CaptionWidth;
  commandMaxWidth: number;
  intentMaxWidth: number;
  commandPreview: CommandPreviewMode;
  toolDuration: boolean;
}
export const DEFAULT_DISPLAY_LIMITS: Readonly<DisplayLimits> = {
  rowMaxWidth: DEFAULT_CAPTION_LIMIT, commandMaxWidth: 120, intentMaxWidth: 48, commandPreview: "compact", toolDuration: true,
};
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
  | Readonly<{ kind: "patch-request"; request: RequestedPatchSummary }>;

export interface ToolDisplay {
  readonly action: keyof typeof actionForms;
  readonly target: DisplayTarget;
}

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
  width = Infinity): string {
  if (width <= 0) return "";
  const automatic = (limits.rowMaxWidth ?? DEFAULT_CAPTION_LIMIT) === "auto";
  const targetWidth = automatic && Number.isFinite(width) ? width : Math.min(CAPTION_PREVIEW_WIDTH, width);
  switch (target.kind) {
    case "none":
      return "";
    case "path":
      return pathPreview(target.path, targetWidth);
    case "patch-request": {
      const { targetCount, single: entry } = target.request;
      if (!entry) return clip(`${targetCount} targets`, width);
      const source = compactHome(entry.path);
      if (entry.moveTo === undefined) return pathPreview(source, targetWidth);

      const half = Math.max(0, Math.floor((targetWidth - 3) / 2));
      const destination = compactHome(entry.moveTo);
      return clip(`${pathPreview(source, half)} → ${pathPreview(destination, half)}`, targetWidth);
    }
    case "query":
      return automatic ? clip(`"${captionText(target.query)}"`, targetWidth)
        : clip(`"${clip(captionText(target.query), CAPTION_PREVIEW_WIDTH)}"`, width);
    case "opaque-command":
    case "command": {
      const available = Math.min(width, limits.commandMaxWidth ?? DEFAULT_DISPLAY_LIMITS.commandMaxWidth);
      return target.kind === "command"
        ? commandPreview(target.command, available, target.shell, limits.commandPreview)
        : commandPreview(target.command, available, undefined, "raw");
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

const PREFERRED_TARGET_COLUMNS = 24;

interface SummaryPartsOptions {
  readonly failure?: "label" | "legacy-silent" | undefined;
  readonly status?: string | undefined;
  readonly childStatuses?: readonly string[];
  readonly preview?: string | undefined;
  readonly action?: string | undefined;
  readonly verbOnly?: boolean | undefined;
  readonly delta?: EditDelta;
}

function summaryParts(toolName: string, display: ToolDisplay | null, detailValue: string | ((columns: number) => string), phase: ToolPhase,
  { intent, layout = {}, durationMs }: ToolSummaryContext, options: SummaryPartsOptions = {}): LineParts {
  const limits = { ...DEFAULT_DISPLAY_LIMITS, ...layout.limits };
  const width = captionWidth(layout.width, limits.rowMaxWidth);
  const toolRow = layout.toolRow;
  const claude = toolRow?.style === "claude";
  const marker = claude ? "⏺" : toolRow?.style === "codex" ? "•" : toolRow?.expanded ? "▾" : "▸";
  const running = phase !== "settled";
  const emphasis = options.failure && toolRow?.failureEmphasis;
  const custom = typeof emphasis === "object" ? emphasis : undefined;
  const highlightFailure = custom !== undefined || emphasis === "marker-and-text";
  const showError = options.failure === "label" || highlightFailure;
  const primaryStatus = showError ? "error" : options.status;
  const childStatuses = options.childStatuses ?? [];
  const firstStatus = primaryStatus ?? childStatuses[0];

  const available = captionRoom(width, marker + " ");
  const required = firstStatus ? visibleWidth(" — " + firstStatus) : 0;
  const pending = phase === "pending" && claude ? " — pending…" : "";
  const ending = running ? pending && available > required + visibleWidth(pending) ? pending : "…" : "";
  const actionBudget = available - required - visibleWidth(ending);
  if (actionBudget < 1) {
    const phaseStatus = phase === "pending" ? "pending" : "running";
    const status = firstStatus ?? (running ? phaseStatus : undefined);
    const short = showError || firstStatus?.endsWith(" failed") ? "!" : running ? "…" : marker;
    return { marker: status ? compactCaption(width, marker, status, short) : clip(marker, width), action: "", rest: "",
      ...(options.failure && (!custom || custom.includes("error-text")) ? {accent: {kind: "failure-indicator"}} : {}) };
  }

  const originalAction = captionText(options.action ?? (display ? actionForms[display.action][phase] : toolName)).trim() || "Tool";
  const target = display?.target.kind !== "none" ? display?.target : undefined;
  const callName = claude && !options.verbOnly && target ? claudeCallLabels.get(toolName) ?? captionText(toolName).trim() : "";
  const asCall = !!callName && visibleWidth(callName + "(…)") <= actionBudget;
  const action = asCall ? callName : clip(originalAction, actionBudget);
  const primary = primaryStatus ? " — " + primaryStatus : "";
  const afterAction = captionRoom(available, action + primary + ending);
  const childStatus = fitCaptionStatus(childStatuses, afterAction);
  const detailBudget = captionRoom(afterAction, childStatus);
  const proposedDetail = typeof detailValue === "function" ? detailValue(detailBudget) : detailValue;
  const detail = visibleWidth(proposedDetail) <= detailBudget ? proposedDetail : "";
  const outcome = primary + detail + childStatus;

  const beforeTarget = asCall ? "(" : " ", afterTarget = asCall ? ")" : "";
  const optionalRoom = captionRoom(detailBudget, detail);
  const delimiters = beforeTarget + afterTarget;
  const initialBudget = captionRoom(optionalRoom, delimiters);
  const preview = options.preview ? captionText(options.preview) : "";
  // A recorded preview occupies the target slot but is not a request or a command.
  const fitTarget = (budget: number): string => budget <= 0 ? ""
    : preview ? clip(preview, budget) : target ? targetText(target, limits, budget) : "";
  const initialTarget = fitTarget(initialBudget);
  const targetColumns = visibleWidth(initialTarget);
  const visibleTarget = initialTarget ? targetColumns + delimiters.length : 0;
  const recognizableTarget = Math.min(visibleTarget, PREFERRED_TARGET_COLUMNS + delimiters.length);

  const duration = !running && limits.toolDuration && durationMs !== undefined ? " (" + toolDurationText(durationMs) + ")" : "";
  const timing = visibleWidth(duration) <= optionalRoom - recognizableTarget ? duration : "";
  const afterTiming = captionRoom(optionalRoom, timing);
  const reserve = Math.min(visibleTarget, Math.max(recognizableTarget, Math.ceil(afterTiming / 2)));
  const intentBudget = Math.min(limits.intentMaxWidth, Math.max(0, afterTiming - reserve - 3));
  const shownIntent = intent && intentBudget > 0 ? clip(captionText(intent).trim(), intentBudget) : "";
  const tail = shownIntent && shownIntent !== "…" ? " — " + shownIntent : "";
  const targetBudget = captionRoom(afterTiming, tail + delimiters);
  const paintBudget = targetColumns <= targetBudget ? initialBudget : targetBudget;
  const shownTarget = paintBudget === initialBudget ? initialTarget : fitTarget(paintBudget);
  const head = shownTarget ? beforeTarget + shownTarget + afterTarget : "";

  const label = {offset: head.length + 1, length: primary.length - 1};
  const accent: LineParts["accent"] = custom ? {
    kind: "custom-failure",
    icon: custom.includes("icon"),
    name: custom.includes("name"),
    ...(head && custom.includes("arguments") ? {
      arguments: {offset: asCall ? 0 : 1, length: head.length - (asCall ? 0 : 1)},
    } : {}),
    ...(showError && custom.includes("error-text") ? {label} : {}),
  } : highlightFailure ? {kind: "failure-indicator", label}
    : options.failure ? {kind: "failed-summary"} : undefined;
  return { marker, action, rest: head + outcome + timing + tail + ending,
    ...(accent ? {accent} : {}),
    ...(shownTarget && !options.preview && target?.kind === "command" && target.shell === undefined && limits.commandPreview === "compact"
      ? { command: { source: target.command, width: Math.min(paintBudget, limits.commandMaxWidth),
        offset: beforeTarget.length, length: shownTarget.length } } : {}),
    ...(tail ? { intent: { offset: head.length + outcome.length + timing.length, length: tail.length } } : {}),
    ...(detail && options.delta ? { change: { ...options.delta, offset: head.length + primary.length } } : {}) };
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

function nonFailureStatus(status: string): string | undefined {
  return status === "cancelled" ? "cancelled" : status === "unknown" ? "completion unknown" : undefined;
}

export function requestOnlyLine({toolName, display, status, phase, requestedExtent, requestedLines, exitCode, continuing, ...context}: {
  readonly toolName: string;
  readonly display: ToolDisplay | null;
  readonly status: "running" | "ok" | "error" | "cancelled" | "unknown";
  readonly phase: ToolPhase;
  readonly requestedExtent?: string | undefined;
  readonly requestedLines?: number | undefined;
  readonly exitCode?: number | undefined;
  readonly continuing?: boolean | undefined;
} & ToolSummaryContext): LineParts {
  const annotation = display?.target.kind === "patch-request" ? requestedPatchText(display.target.request.delta)
    : requestedExtent ? `(${requestedExtent})` : requestedLines !== undefined ? `(requested ${pluralLines(requestedLines)})` : undefined;
  const detail = `${annotation ? ` ${annotation}` : ""}${exitCode === undefined ? "" : ` (exit ${exitCode})`}`;
  const started = continuing === true && phase === "settled" && status === "ok";
  const action = started ? "Started" : status === "unknown" ? toolName
    : phase === "settled" && display && ["Write", "Edit", "Patch"].includes(display.action) ? display.action : undefined;
  return summaryParts(toolName, display, detail, phase, context, {
    action, verbOnly: started, status: nonFailureStatus(status), failure: status === "error" ? "label" : undefined,
  });
}

/** An opaque producer preview is not a tool request or an output count. */
export function recordedActivityLine(name: string, preview: string | undefined, status: "running" | "ok" | "error" | "cancelled" | "unknown",
  layout: RowLayout, durationMs?: number, declaredAction?: ToolDisplay["action"]): LineParts {
  const action = declaredAction ?? recordedActions.get(name);
  const display: ToolDisplay | null = action ? { action, target: { kind: "none" } } : null;
  return summaryParts(name, display, "", status === "running" ? "running" : "settled",
    { layout, durationMs }, {
      preview, action: status === "unknown" ? name : undefined,
      status: nonFailureStatus(status), failure: status === "error" ? "label" : undefined,
    });
}

export function shellSessionDisplay(summary: ShellSessionSummary): ToolDisplay {
  const target: DisplayTarget = summary.action !== "Run" ? { kind: "none" }
    : !summary.commandSyntax ? { kind: "opaque-command", command: summary.command }
    : { kind: "command", command: summary.command, ...(summary.commandSyntax === "zsh" ? { shell: summary.commandSyntax } : {}) };

  return {action: summary.action, target};
}

export function shellSessionLine(summary: ShellSessionSummary, isError: boolean, phase: ToolPhase,
  context: ToolSummaryContext = {}): LineParts {
  return requestOnlyLine({toolName: summary.action, display: shellSessionDisplay(summary), phase,
    status: isError ? "error" : "ok", exitCode: summary.exitCode,
    continuing: summary.action === "Run" && summary.continuing, ...context});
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
  const {calls, incomplete, phase, cell} = summary;
  const ongoing = phase !== "settled";
  const fallback = !calls ? "" : incomplete || calls.total
    ? quantity(calls.total, "recorded call") + (ongoing ? " so far" : "") : ongoing ? "no tool calls yet" : "no tool calls";
  const breakdown = !calls || incomplete || !calls.total ? fallback
    : activityBreakdown(calls, "recorded call") + (ongoing ? " so far" : "");
  const brief = !incomplete && calls?.total ? quantity(calls.total, "call") + (ongoing ? " so far" : "") : fallback;
  const childStatuses = [
    calls?.errors ? `${quantity(calls.errors, "child", "children")} failed` : "",
    calls?.cancelled ? `${calls.cancelled} cancelled` : "",
    calls?.completionUnknown ? `${calls.completionUnknown} completion unknown` : "",
    cell === "continuing" ? "cell yielded" : cell === "terminated" ? "cell terminated" : "",
    incomplete ? "record incomplete" : "",
    calls?.running ? `${calls.running} running` : "",
  ].filter(Boolean);
  const outcome = (columns: number): string =>
    [breakdown, fallback, brief].map(label => label ? " · " + label : "").find(text => visibleWidth(text) <= columns) ?? "";
  return summaryParts("codemode", { action: "Code", target: { kind: "none" } },
    outcome, summary.phase, context, {childStatuses, failure: isError ? "label" : undefined});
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
      ? ` (${pluralLines(metrics.read.value.lines)})` : "";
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
  if (image || lines === undefined || display?.action === "Search" || display?.action === "Find" || display?.action === "List") {
    return summaryParts(toolName, display, image ? " (image)" : "", "settled", context, options);
  }
  return summaryParts(toolName, display, ` (${pluralLines(lines)})`, "settled", context, options);
}

export type CountedChange = EditDelta & (
  Readonly<{ counted: number; total: number }> | Readonly<{ counted?: never; total?: never }>
);

export function failureText(count: number): string { return `${count} failed`; }

export function requestedPatchText(delta: EditDelta | undefined, targets?: number): string {
  const request = targets === undefined ? "requested" : `${targets} requested ${targets === 1 ? "target" : "targets"}`;
  const changes = delta ? `${targets === undefined ? "" : ":"} +${delta.added} -${delta.removed}` : "";
  return `(${request}${changes})`;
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
