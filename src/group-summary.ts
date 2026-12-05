import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { activityBreakdown, countActivities, quantity } from "./activity-counts.js";
import { changeText, DEFAULT_DISPLAY_LIMITS, failureText, joinLine, pluralLines, requestedPatchText, targetText,
  type CountedChange, type DisplayLimits, type LineParts } from "./display.js";
import type { ToolSummary } from "./tool-summary.js";
import type { RuleHeading } from "./grouping-policy.js";
import type { AppearancePreset } from "./transcript-appearance.js";

export type GroupMemberSummary = Pick<ToolSummary, "toolName" | "display" | "activity" | "phase" | "status" |
  "reportedSuccess" | "filePath" | "metrics" | "requestedPatch" | "shell">;

interface GroupSummaryInput {
  readonly members: readonly GroupMemberSummary[];
  readonly expanded: boolean;
  readonly heading?: RuleHeading | undefined;
  readonly width?: number | undefined;
}

function comparableFiles(members: readonly GroupMemberSummary[]): number | undefined {
  if (!members.every(member => member.reportedSuccess && member.filePath !== undefined)) return undefined;
  return new Set(members.map(member => member.filePath)).size;
}

function readMetric(members: readonly GroupMemberSummary[]): string {
  let participants = 0, lines = 0;
  for (const {metrics} of members) if (metrics.read.kind === "known") {
    participants++;
    lines += metrics.read.value.lines;
  }
  if (!participants) return "";
  return participants === members.length ? pluralLines(lines)
    : `${pluralLines(lines)} from ${quantity(participants, "read")}`;
}

function appliedChanges(members: readonly GroupMemberSummary[]): CountedChange | undefined {
  let added = 0, removed = 0, counted = 0;
  for (const {metrics} of members) if (metrics.patch.kind === "known") {
    added += metrics.patch.value.added;
    removed += metrics.patch.value.removed;
    counted++;
  }
  return counted ? {added, removed, counted, total: members.length} : undefined;
}

function patchMetric(members: readonly GroupMemberSummary[]): string {
  let targets = 0, added = 0, removed = 0, complete = true;
  for (const {requestedPatch} of members) {
    if (!requestedPatch) return "";
    targets += requestedPatch.targetCount;
    if (requestedPatch.delta) {
      added += requestedPatch.delta.added;
      removed += requestedPatch.delta.removed;
    } else complete = false;
  }
  return requestedPatchText(complete ? {added, removed} : undefined, targets);
}

function groupStatus(members: readonly GroupMemberSummary[]) {
  let pending = 0, running = 0, failed = 0, cancelled = 0, unknown = 0;
  for (const {phase, status} of members) {
    if (phase === "pending") pending++;
    else if (phase === "running") running++;
    else if (status === "error") failed++;
    else if (status === "cancelled") cancelled++;
    else if (status === "unknown") unknown++;
  }
  const labels = [
    failed ? failureText(failed) : "",
    cancelled ? `${cancelled} cancelled` : "",
    unknown ? `${unknown} completion unknown` : "",
    running ? `${running} running` : "",
    pending ? `${pending} pending` : "",
  ].filter(Boolean);
  return {labels, failed, running, completed: !pending && !running && !cancelled && !unknown};
}

/** Count activities first, then choose whole label and metric phrases that fit. */
export function groupSummary({members, expanded, heading, width = Infinity}: GroupSummaryInput,
    appearance: AppearancePreset = "pi"): LineParts {
  const counts = countActivities(members.map(member => member.activity));
  const breakdown = activityBreakdown(counts), generic = quantity(counts.total, "tool call"), brief = quantity(counts.total, "call");
  const kind = counts.kinds.size === 1 ? members[0]?.activity : undefined;
  const status = groupStatus(members);
  const marker = appearance === "claude" ? " " : appearance === "codex" ? "•" : expanded ? "▾" : "▸";

  let verb = "", subject = breakdown, repeat = "", detail = "", fileDetail: string | undefined;
  let change: CountedChange | undefined;
  if (kind === "Read") {
    const files = comparableFiles(members);
    if (files !== undefined) {
      verb = "Read";
      subject = quantity(files, "file");
      if (files < counts.total) repeat = breakdown;
    }
    const measurement = readMetric(members);
    if (measurement) detail = `(${measurement})`;
    if (repeat) fileDetail = `(${[repeat, measurement].filter(Boolean).join(", ")})`;
  } else if (kind === "Edit" || kind === "Write") {
    change = appliedChanges(members);
    if (kind === "Edit" && change?.counted === counts.total && comparableFiles(members) === 1) {
      const first = members[0]?.display?.target;
      const target = first?.kind === "path" ? targetText(first, DEFAULT_DISPLAY_LIMITS, Infinity, true) : "";
      if (target) {
        verb = "Edited";
        subject = `${target} · ${breakdown}`;
      }
    }
    if (change) detail = changeText(change);
  } else if (kind === "Patch") {
    detail = patchMetric(members);
  } else if (kind === "Run" && status.completed && !status.failed) {
    const started = members.filter(({shell}) => shell?.action === "Run" && shell.continuing).length;
    verb = started === counts.total ? "Started" : started === 0 ? "Ran" : "";
  }

  const override = status.running ? heading?.inProgress : status.completed ? heading?.completed : undefined;
  const label = (word: string, text: string) => word ? `${word} ${text}` : text;
  const named = (text: string, word = "") => override ? `${override} · ${text}` : label(word, text);
  const row = (action: string, labels: readonly string[], metric = "", delta?: CountedChange): LineParts => {
    const prefix = labels.length ? `${action ? " — " : ""}${labels.join(", ")}` : "";
    return {
      marker, action, rest: prefix + (metric ? ` ${metric}` : ""),
      ...(status.failed && labels.length ? {failure: {count: status.failed, offset: action ? 3 : 0}} : {}),
      ...(metric && delta ? {change: {...delta, offset: prefix.length}} : {}),
    };
  };
  const fits = (parts: LineParts) => visibleWidth(joinLine(parts)) <= width;

  const full = row(named(subject, verb), status.labels, fileDetail ?? detail, change);
  if (fits(full)) return full;
  if (detail && subject !== breakdown) {
    const measured = row(named(breakdown), status.labels, detail, change);
    if (fits(measured)) return measured;
  }

  const noMetric = row(named(subject, verb), status.labels, repeat ? `(${repeat})` : "");
  if (fits(noMetric)) return noMetric;
  for (const text of new Set([breakdown, generic, brief])) {
    const plain = row(named(text), status.labels);
    if (fits(plain)) return plain;
    if (override) {
      const room = width - visibleWidth(joinLine(row(` · ${text}`, status.labels)));
      if (room > 0) {
        const shortened = row(`${truncateToWidth(override, room, "…")} · ${text}`, status.labels);
        if (fits(shortened)) return shortened;
      }
    }
  }

  for (let size = status.labels.length; size >= 0; size--) {
    const labels = status.labels.slice(0, size);
    for (const text of [breakdown, generic, brief, String(counts.total), ...(labels.length ? [""] : [])]) {
      const reduced = row(text, labels);
      if (fits(reduced)) return reduced;
    }
  }
  return {marker: truncateToWidth(marker, width), action: "", rest: ""};
}

const PREVIEW_MEMBER_LIMIT = 3;

function previewText(text: string): string {
  return stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
}

/** The extra lines describe requests, not additional disclosure targets or rendered tool bodies. */
export function groupView(input: GroupSummaryInput & { readonly appearance: AppearancePreset; readonly limits?: Readonly<Partial<DisplayLimits>> | undefined }):
    { readonly title: LineParts; readonly preview: readonly string[] } {
  const title = groupSummary(input, input.appearance);
  const {appearance, expanded, members, limits} = input;
  const width = input.width ?? limits?.rowMaxWidth ?? DEFAULT_DISPLAY_LIMITS.rowMaxWidth;
  const preview: string[] = [];
  if (appearance !== "codex" || expanded || width <= 4) return { title, preview };

  for (const member of members.slice(0, PREVIEW_MEMBER_LIMIT)) {
    const prefix = preview.length ? "    " : "  └ ";
    const action = member.display?.action ?? (previewText(member.toolName) || "Tool");
    const remaining = width - visibleWidth(prefix + action + " ");
    const target = member.display && remaining > 0 ? previewText(targetText(member.display.target, limits, remaining)) : "";
    preview.push(truncateToWidth(prefix + action + (target ? " " + target : ""), width, "…"));
  }

  const omitted = members.length - preview.length;
  if (omitted > 0) {
    const caption = `    … ${omitted} more`;
    if (visibleWidth(caption) <= width) preview.push(caption);
  }
  return { title, preview };
}
