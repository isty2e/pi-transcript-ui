/** Display-only targets and bounded summary rows; native inputs are never mutated or executed. */

import { visibleWidth } from "@earendil-works/pi-tui";

import { attachedWidth, captionRoom, captionText, captionWidth, compactCaption, outputCaption, CAPTION_PREVIEW_WIDTH, DEFAULT_CAPTION_LIMIT,
  fitCaptionStatus, truncateAttached, truncateCaption as clip, type CaptionPlacement, type CaptionWidth } from "./caption-text.ts";
import type { FileRead } from "./read-body.ts";
import type { SummaryMetrics } from "./tool-metrics.ts";
import type { EditDelta } from "./edit-delta.ts";
import { fileMutationTarget, type FileMutation } from "./file-mutation.ts";
import { CommandTarget, type CommandPreviewMode, type CommandPreviewPlan } from "./command-preview.ts";
import { pathPreview } from "./path-preview.ts";
import { summarizePatchRequest, type PatchRequest, type RequestedPatchSummary } from "./patch-request.ts";
import type { CodemodeSummary } from "./codemode/summary.ts";
import type { ShellSessionSummary } from "./shell-session-summary.ts";
import type { WebAction, WebRequest } from "./web-request.ts";
import type { ToolPhase } from "./tool-phase.ts";
import { failureHighlightParts, type ToolRowAppearance } from "./transcript-appearance.ts";
import { activityBreakdown, quantity } from "./activity-counts.ts";

const editVerbs = { pending: "Edit", running: "Editing", settled: "Edited" } as const;

const actionForms = {
  Read: { pending: "Read", running: "Reading", settled: "Read" },
  Write: { pending: "Write", running: "Writing", settled: "Wrote" },
  Edit: editVerbs,
  Patch: editVerbs,
  Run: { pending: "Run", running: "Running", settled: "Ran" },
  Search: { pending: "Search", running: "Searching", settled: "Searched" },
  Find: { pending: "Find", running: "Searching files", settled: "Searched files" },
  List: { pending: "List", running: "Listing", settled: "Listed" },
  "Check output": { pending: "Check output", running: "Checking output", settled: "Checked output" },
  "Send input": { pending: "Send input", running: "Sending input", settled: "Sent input" },
  "Request stop": { pending: "Request stop", running: "Requesting stop", settled: "Requested stop" },
  "Browse web": { pending: "Browse the web", running: "Browsing the web", settled: "Browsed the web" },
  "Use shell session": { pending: "Use shell session", running: "Using shell session", settled: "Used shell session" },
  Code: { pending: "Run code", running: "Running code", settled: "Ran code" },
} as const;

const callLabels: ReadonlyMap<string, string> = new Map([
  ["bash", "Bash"], ["powershell", "PowerShell"], ["read", "Read"], ["grep", "Grep"],
  ["find", "Find"], ["ls", "List"], ["edit", "Edit"], ["write", "Write"],
  ["exec", "Exec"], ["codemode", "Code"],
]);

interface FittedCommand {
  readonly width: number;
  readonly plan: CommandPreviewPlan;
}

export interface CommandSpan extends FittedCommand {
  readonly target: CommandTarget;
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
  | Readonly<{ kind: "web"; request: WebRequest }>
  | CommandTarget
  | Readonly<{ kind: "opaque-command"; command: string; provisional?: true }>
  | Readonly<{ kind: "patch-request"; request: RequestedPatchSummary }>;

export interface ToolDisplay {
  readonly action: keyof typeof actionForms;
  readonly outputReceived?: boolean;
  readonly target: DisplayTarget;
}

export function activityVerb(action: ToolDisplay["action"], phase: ToolPhase, neutral = false): string {
  return actionForms[action][neutral ? "pending" : phase === "settled" ? "settled" : "running"];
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

function bashDisplay(args: unknown, shell: "bash" | "powershell" = "bash"): ToolDisplay | null {
  const fields = record(args);
  const command = fields === null ? undefined : optString(fields, "command");
  if (command === undefined) return null;
  return { action: "Run", target: new CommandTarget(command, shell) };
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
    if (patch) {
      const request = summarizePatchRequest(patch), entry = request.single;
      return {action: "Patch", target: {kind: "patch-request", request: {...request,
        single: entry && {path: compactHome(entry.path), moveTo: entry.moveTo === undefined ? undefined : compactHome(entry.moveTo)}}}};
    }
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

function fitCommand(target: Extract<DisplayTarget, {kind: "command" | "opaque-command"}>,
  limits: Readonly<Partial<DisplayLimits>>, budget: number, placement: CaptionPlacement): FittedCommand {
  const width = Math.min(budget, limits.commandMaxWidth ?? DEFAULT_DISPLAY_LIMITS.commandMaxWidth);
  const plan = target.kind === "command" ? target.fit(width, limits.commandPreview, placement)
    : new CommandTarget(target.command).fit(width, "raw", placement);
  return {width, plan};
}

const webLabels: Record<WebAction, [string, string]> = {
  search_query: ["search", "searches"],
  image_query: ["image search", "image searches"],
  open: ["page open", "page opens"],
  click: ["link click", "link clicks"],
  find: ["in-page search", "in-page searches"],
};

/** Render the target back to its display text. */
export function targetText(target: DisplayTarget, limits: Readonly<Partial<DisplayLimits>> = DEFAULT_DISPLAY_LIMITS,
  width = Infinity, placement: CaptionPlacement = "standalone"): string {
  if (width <= 0) return "";
  const automatic = (limits.rowMaxWidth ?? DEFAULT_CAPTION_LIMIT) === "auto";
  const targetWidth = automatic && Number.isFinite(width) ? width : Math.min(CAPTION_PREVIEW_WIDTH, width);
  switch (target.kind) {
    case "none":
      return "";
    case "path":
      return pathPreview(target.path, targetWidth, placement);
    case "web": {
      const {actions, otherInput, query} = target.request;
      const labels = actions.map(({kind, count}) => quantity(count, ...webLabels[kind])).join(", ");
      const detail = query ? ' "' + captionText(query) + '"' : "";
      return clip((otherInput ? "other input + " : "") + labels + detail, targetWidth);
    }
    case "patch-request": {
      const { targetCount, single: entry } = target.request;
      if (!entry) return clip(`${targetCount} targets`, width);
      const source = entry.path;
      if (entry.moveTo === undefined) return pathPreview(source, targetWidth, placement);

      const half = Math.max(0, Math.floor((targetWidth - 3) / 2));
      const destination = entry.moveTo;
      return clip(`${pathPreview(source, half, placement)} → ${pathPreview(destination, half, "attached")}`, targetWidth);
    }
    case "query":
      return automatic ? clip(`"${captionText(target.query)}"`, targetWidth)
        : clip(`"${clip(captionText(target.query), CAPTION_PREVIEW_WIDTH)}"`, width);
    case "command":
    case "opaque-command":
      return fitCommand(target, limits, width, placement).plan.text;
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

function intentTail(purpose: string, columns: number): string {
  const shown = purpose && columns > 0 ? truncateAttached(purpose, columns) : "";
  return shown && shown !== "…" ? " — " + shown : "";
}

function compactCommandBudget(room: number, delimiters: number, durationWidth: number, purposeWidth: number): number {
  // At the timing threshold, hold the command's share until the whole token fits beside it.
  const threshold = PREFERRED_TARGET_COLUMNS + delimiters + durationWidth;
  const shared = Math.min(room, Math.max(threshold, room - durationWidth));
  const available = Math.max(0, shared - delimiters);

  // Split against the capped purpose, not the space left after clipping a wide character.
  return Math.min(available, Math.max(PREFERRED_TARGET_COLUMNS, Math.ceil(shared / 2), available - purposeWidth));
}

interface SummaryPartsOptions {
  readonly failure?: boolean | undefined;
  readonly neutral?: boolean | undefined;
  readonly childStatuses?: readonly string[];
  readonly preview?: string | undefined;
  readonly action?: string | undefined;
  readonly marker?: string | undefined;
  readonly delta?: EditDelta;
}

function summaryParts(toolName: string, display: ToolDisplay | null, detailValue: string | ((columns: number) => string), phase: ToolPhase,
  { intent, layout = {}, durationMs }: ToolSummaryContext, options: SummaryPartsOptions = {}): LineParts {
  const limits = { ...DEFAULT_DISPLAY_LIMITS, ...layout.limits };
  const width = captionWidth(layout.width, limits.rowMaxWidth);
  const toolRow = layout.toolRow;
  const claude = toolRow?.style === "claude";
  const marker = options.marker ?? (claude ? "⏺" : toolRow?.style === "codex" ? "•" : toolRow?.expanded ? "▾" : "▸");
  const running = !options.neutral && phase !== "settled";
  const emphasis = options.failure ? toolRow?.failureEmphasis ?? "whole-summary" : undefined;
  const custom = emphasis && emphasis !== "whole-summary" ? failureHighlightParts(emphasis) : undefined;
  const childStatuses = options.childStatuses ?? [];
  const firstStatus = childStatuses[0];

  const available = captionRoom(width, marker + " ");
  const required = firstStatus ? visibleWidth(" — " + firstStatus) : 0;
  const ending = running ? "…" : "";
  const actionBudget = available - required - visibleWidth(ending);
  if (actionBudget < 1) {
    const failed = options.failure || firstStatus?.endsWith(" failed");
    const short = failed ? "!" : running ? "…" : marker;
    return { marker: firstStatus ? compactCaption(width, marker, firstStatus, short) : clip(short, width), action: "", rest: "",
      ...(options.failure && (!custom || custom.length) ? {accent: {kind: "failure-indicator"}} : {}) };
  }

  const format = toolRow?.captionFormat ?? "activity";
  let verb = display ? activityVerb(display.action, phase, options.neutral) : toolName;
  if (display?.action === "Check output" && phase === "settled" && !options.neutral) {
    if (options.failure) verb = "Output check failed";
    else if (display.outputReceived !== undefined) verb = outputCaption(display.outputReceived);
  }
  const callName = display?.action === "Patch" ? editVerbs.pending : display ? callLabels.get(toolName) ?? toolName : toolName;
  const action = truncateAttached(captionText(format === "call" ? callName : options.action ?? verb).trim() || "Tool", actionBudget);
  const target = display?.target.kind !== "none" ? display?.target : undefined;
  const sessionMode = format === "call" && (display?.action === "Check output" ||
    display?.action === "Send input" || display?.action === "Request stop") ? display.action.toLowerCase() : undefined;
  const asCall = format === "call" && (target !== undefined || sessionMode !== undefined);
  const afterAction = available - attachedWidth(action + ending);
  const childStatus = fitCaptionStatus(childStatuses, afterAction);
  const detailBudget = captionRoom(afterAction, childStatus);
  const proposedDetail = typeof detailValue === "function" ? detailValue(detailBudget) : detailValue;
  const detail = visibleWidth(proposedDetail) <= detailBudget ? proposedDetail : "";
  const outcome = detail + childStatus;

  const beforeTarget = asCall ? "(" : target?.kind === "web" ? " · " : " ", afterTarget = asCall ? ")" : "";
  const optionalRoom = captionRoom(detailBudget, detail);
  const delimiters = beforeTarget + afterTarget;
  const preview = options.preview ? captionText(options.preview) : "";
  // A recorded preview occupies the target slot but is not a request or a command.
  const fitTarget = (budget: number): {text: string; command?: FittedCommand} => {
    if (budget <= 0) return {text: ""};
    if (preview) return {text: truncateAttached(preview, budget)};
    if (sessionMode) return {text: clip(sessionMode, budget)};
    if (target?.kind !== "command" && target?.kind !== "opaque-command") {
      return {text: target ? targetText(target, limits, budget, "attached") : ""};
    }
    const command = fitCommand(target, limits, budget, "attached");
    return command.plan.text.trim() ? {text: command.plan.text, command} : {text: ""};
  };

  const duration = !running && limits.toolDuration && durationMs !== undefined ? " (" + toolDurationText(durationMs) + ")" : "";
  const durationWidth = visibleWidth(duration);
  const purpose = intent ? captionText(intent).trim() : "";
  const compact = !preview && target?.kind === "command" && target.compactSyntax(limits.commandPreview) !== undefined;
  const initialBudget = compact
    ? compactCommandBudget(optionalRoom, delimiters.length, durationWidth, visibleWidth(intentTail(purpose, limits.intentMaxWidth)))
    : captionRoom(optionalRoom, delimiters);
  const fitted = fitTarget(initialBudget);
  const noun = display?.action === "Run" ? "command"
    : display?.action === "Read" || display?.action === "Edit" || display?.action === "Write" ? "file" : "";
  const initialTarget = format === "activity" && !fitted.text && noun && noun.length < optionalRoom ? {text: noun} : fitted;
  const targetColumns = attachedWidth(initialTarget.text);
  const visibleTarget = initialTarget.text ? targetColumns + delimiters.length : 0;
  const protectedTarget = compact ? visibleTarget : Math.min(visibleTarget, PREFERRED_TARGET_COLUMNS + delimiters.length);

  const timing = durationWidth <= optionalRoom - protectedTarget ? duration : "";
  const afterTiming = timing ? optionalRoom - durationWidth : optionalRoom;
  const reserve = Math.min(visibleTarget, Math.max(protectedTarget, Math.ceil(afterTiming / 2)));
  const intentBudget = Math.min(limits.intentMaxWidth, Math.max(0, afterTiming - reserve - 3));
  const tail = intentTail(purpose, intentBudget);

  const targetBudget = compact ? initialBudget : captionRoom(afterTiming, tail + delimiters);
  const {text: shownTarget, command} = targetColumns <= targetBudget ? initialTarget : fitTarget(targetBudget);
  const head = shownTarget ? beforeTarget + shownTarget + afterTarget : "";

  const accent: LineParts["accent"] = custom ? {
    kind: "custom-failure",
    icon: custom.includes("icon"),
    name: custom.includes("name"),
    ...(head && custom.includes("arguments") ? {
      arguments: {offset: asCall ? 0 : beforeTarget.length, length: head.length - (asCall ? 0 : beforeTarget.length)},
    } : {}),
  } : options.failure ? {kind: "failed-summary"} : options.neutral ? {kind: "muted-marker"} : undefined;
  return { marker, action, rest: head + outcome + timing + tail + ending,
    ...(accent ? {accent} : {}),
    ...(shownTarget && command?.plan.spans && target?.kind === "command"
      ? { command: { ...command, target, offset: beforeTarget.length, length: shownTarget.length } } : {}),
    ...(tail ? { intent: { offset: head.length + outcome.length + timing.length, length: tail.length } } : {}),
    ...(detail && options.delta ? { changes: [{ ...options.delta, offset: head.length + 2 }] } : {}) };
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
  return summaryParts(toolName, display, outcome, phase, { intent, layout }, {failure: isError, neutral: phase === "unconfirmed"});
}

type CaptionStatus = "running" | "ok" | "error" | "cancelled" | "unknown";

function neutralCaption(status: CaptionStatus): boolean {
  return status === "cancelled" || status === "unknown";
}

/** A folded preview shares the member's caption grammar, without optional measurements. */
export function foldedMemberLine(toolName: string, display: ToolDisplay | null, phase: ToolPhase, status: CaptionStatus,
    layout: RowLayout, marker: string, continuing?: boolean): LineParts {
  return summaryParts(toolName, display, "", phase, {layout}, {
    marker, neutral: neutralCaption(status), failure: status === "error",
    action: continuing && phase === "settled" && status === "ok" ? "Started" : undefined,
  });
}

export function requestOnlyLine({toolName, display, status, phase, requestedExtent, requestedLines, exitCode, continuing, image, ...context}: {
  readonly toolName: string;
  readonly display: ToolDisplay | null;
  readonly status: CaptionStatus;
  readonly phase: ToolPhase;
  readonly requestedExtent?: string | undefined;
  readonly requestedLines?: number | undefined;
  readonly exitCode?: number | undefined;
  readonly continuing?: boolean | undefined;
  readonly image?: boolean | undefined;
} & ToolSummaryContext): LineParts {
  const annotation = display?.target.kind === "patch-request" ? requestedPatchText(display.target.request.delta)
    : requestedExtent ? `(${requestedExtent})` : requestedLines !== undefined ? `(requested ${pluralLines(requestedLines)})` : undefined;
  const detail = `${image ? " (image)" : ""}${annotation ? ` ${annotation}` : ""}${exitCode === undefined ? "" : ` (exit ${exitCode})`}`;
  const started = continuing === true && phase === "settled" && status === "ok";
  return summaryParts(toolName, display, detail, phase, context, {
    action: started ? "Started" : undefined, neutral: neutralCaption(status), failure: status === "error",
  });
}

/** An opaque producer preview is not a tool request or an output count. */
export function recordedActivityLine(name: string, preview: string | undefined, status: CaptionStatus,
  layout: RowLayout, durationMs?: number): LineParts {
  return summaryParts(name, null, "", status === "running" ? "running" : "settled",
    { layout, durationMs }, {
      preview, neutral: neutralCaption(status), failure: status === "error",
    });
}

export function shellSessionDisplay(summary: ShellSessionSummary): ToolDisplay {
  const target: DisplayTarget = summary.action !== "Run" || summary.command === null ? { kind: "none" }
    : !summary.commandSyntax ? { kind: "opaque-command", command: summary.command }
    : new CommandTarget(summary.command, summary.commandSyntax);

  return {action: summary.action, target,
    ...(summary.outputReceived === undefined ? {} : {outputReceived: summary.outputReceived})};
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

export function codemodeLine({ toolName = "codemode", summary, status, isError, ...context }: {
  readonly toolName?: string;
  readonly summary: CodemodeSummary;
  readonly status?: CaptionStatus;
  readonly isError: boolean;
} & ToolSummaryContext): LineParts {
  const {calls, incomplete, phase, cell} = summary;
  const ongoing = phase !== "settled";
  const fallback = !calls || (summary.receipt && !calls.total) ? "" : incomplete || calls.total
    ? quantity(calls.total, "recorded call") + (ongoing ? " so far" : "") : ongoing ? "no tool calls yet" : "no tool calls";
  const breakdown = !calls || incomplete || !calls.total ? fallback
    : activityBreakdown(calls, "recorded call") + (ongoing ? " so far" : "");
  const brief = !incomplete && calls?.total ? quantity(calls.total, "call") + (ongoing ? " so far" : "") : fallback;
  const childStatuses = calls?.errors ? [`${quantity(calls.errors, "child", "children")} failed`] : [];
  const outcome = (columns: number): string =>
    [breakdown, fallback, brief].map(label => label ? " · " + label : "").find(text => visibleWidth(text) <= columns) ?? "";
  return summaryParts(toolName, { action: "Code", target: { kind: "none" } }, outcome, summary.phase, context, {
    childStatuses, failure: isError, neutral: cell === "terminated" || status !== undefined && neutralCaption(status),
    action: summary.receipt ?? (cell === "continuing" ? "Yielded" : undefined),
  });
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
  const options: SummaryPartsOptions = {failure: isError};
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
  if (!delta && (display?.action === "Run" || display?.action === "Write" || display?.action === "Edit")) {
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
  | Readonly<{ kind: "muted-marker" }>
  | Readonly<{ kind: "failure-indicator" }>
  | Readonly<{ kind: "custom-failure"; icon: boolean; name: boolean; arguments?: TextSpan }>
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
  /** Offsets address the contents of each applied-change measurement in rest. */
  readonly changes?: readonly (CountedChange & { offset: number })[];
  readonly failure?: Readonly<{ count: number; offset: number }>;
}

export function joinLine(parts: LineParts): string {
  return parts.action || parts.rest ? `${parts.marker} ${parts.action}${parts.rest}` : parts.marker;
}

/** Join text blocks; native expanded rendering does not use this helper. */
export function resultBody(content: unknown): string {
  return textBlocks(content).join("\n");
}
