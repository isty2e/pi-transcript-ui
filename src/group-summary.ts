import { visibleWidth } from "@earendil-works/pi-tui";
import { activityBreakdown, countActivities, quantity } from "./activity-counts.js";
import { captionRoom, captionText, captionWidth, compactCaption, fitCaptionStatus, truncateCaption } from "./caption-text.js";
import { changeText, failureText, joinLine, pluralLines, requestedPatchText, targetText,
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
  readonly limits?: Readonly<Partial<DisplayLimits>> | undefined;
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
export function groupSummary({members, expanded, heading, width: available, limits}: GroupSummaryInput,
    appearance: AppearancePreset = "pi"): LineParts {
  const width = captionWidth(available, limits?.rowMaxWidth);
  const counts = countActivities(members.map(member => member.activity));
  const breakdown = activityBreakdown(counts), generic = quantity(counts.total, "tool call"), brief = quantity(counts.total, "call");
  const kind = counts.kinds.size === 1 ? members[0]?.activity : undefined;
  const status = groupStatus(members);
  const marker = appearance === "claude" ? " " : appearance === "codex" ? "•" : expanded ? "▾" : "▸";
  const bodyWidth = captionRoom(width, marker + " ");
  const labels = fitCaptionStatus(status.labels, captionRoom(bodyWidth, brief + " — "), "")
    || fitCaptionStatus(status.labels, bodyWidth, "");
  const firstStatus = status.labels[0];
  if (firstStatus && !labels) {
    return { marker: compactCaption(width, marker, firstStatus, status.failed ? "!" : marker), action: "", rest: "",
      ...(status.failed ? {accent: {kind: "failure-indicator"}} : {}) };
  }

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
      const target = first?.kind === "path" ? targetText(first, limits, width) : "";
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

  const override = captionText((status.running ? heading?.inProgress : status.completed ? heading?.completed : undefined) ?? "");
  const label = (word: string, text: string) => word ? `${word} ${text}` : text;
  const named = (text: string, word = "") => override ? `${override} · ${text}` : label(word, text);
  const row = (action: string, metric = "", delta?: CountedChange): LineParts => {
    const prefix = labels ? (action ? " — " : "") + labels : "";
    return {
      marker, action, rest: prefix + (metric ? ` ${metric}` : ""),
      ...(status.failed && labels ? {failure: {count: status.failed, offset: action ? 3 : 0}} : {}),
      ...(metric && delta ? {change: {...delta, offset: prefix.length}} : {}),
    };
  };
  const fits = (parts: LineParts) => visibleWidth(joinLine(parts)) <= width;

  const full = row(named(subject, verb), fileDetail ?? detail, change);
  if (fits(full)) return full;
  if (detail && subject !== breakdown) {
    const measured = row(named(breakdown), detail, change);
    if (fits(measured)) return measured;
  }

  const noMetric = row(named(subject, verb), repeat ? `(${repeat})` : "");
  if (fits(noMetric)) return noMetric;
  for (const text of new Set([breakdown, generic, brief])) {
    const plain = row(named(text));
    if (fits(plain)) return plain;
    if (override) {
      const room = captionRoom(width, joinLine(row(` · ${text}`)));
      if (room > 0) {
        const shortened = row(`${truncateCaption(override, room)} · ${text}`);
        if (fits(shortened)) return shortened;
      }
    }
  }

  for (const text of [breakdown, generic, brief, String(counts.total), ...(labels ? [""] : [])]) {
    const reduced = row(text);
    if (fits(reduced)) return reduced;
  }
  return {marker: truncateCaption(marker, width, "..."), action: "", rest: ""};
}

const PREVIEW_MEMBER_LIMIT = 3;

/** The extra lines describe requests, not additional disclosure targets or rendered tool bodies. */
export function groupView(input: GroupSummaryInput & { readonly appearance: AppearancePreset }):
    { readonly title: LineParts; readonly preview: readonly string[] } {
  const title = groupSummary(input, input.appearance);
  const {appearance, expanded, members, limits} = input;
  const width = captionWidth(input.width, limits?.rowMaxWidth);
  const preview: string[] = [];
  if (appearance !== "codex" || expanded || !title.action || width <= 4) return { title, preview };

  for (const member of members.slice(0, PREVIEW_MEMBER_LIMIT)) {
    const prefix = preview.length ? "    " : "  └ ";
    const action = member.display?.action ?? (captionText(member.toolName).trim() || "Tool");
    const remaining = captionRoom(width, prefix + action + " ");
    const target = member.display && remaining > 0 ? targetText(member.display.target, limits, remaining).trim() : "";
    preview.push(truncateCaption(prefix + action + (target ? " " + target : ""), width));
  }

  const omitted = members.length - preview.length;
  if (omitted > 0) {
    const caption = `    … ${omitted} more`;
    if (visibleWidth(caption) <= width) preview.push(caption);
  }
  return { title, preview };
}
