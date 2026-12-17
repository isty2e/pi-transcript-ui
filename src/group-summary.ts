import { visibleWidth } from "@earendil-works/pi-tui";
import { activityBreakdown, captionActivity, countActivities, quantity, type CaptionActivity } from "./activity-counts.ts";
import { attachedWidth, captionRoom, captionText, captionWidth, compactCaption, fitCaptionStatus, outputCaption, truncateAttached, truncateCaption } from "./caption-text.ts";
import { activityVerb, changeText, failureText, foldedMemberLine, joinLine, pluralLines, requestedPatchText, targetText,
  type CountedChange, type DisplayLimits, type DisplayTarget, type LineParts } from "./display.ts";
import type { WebAction } from "./web-request.ts";
import type { ToolSummary } from "./tool-summary.ts";
import type { RuleHeading } from "./grouping-policy.ts";
import { resolveAppearance, type AppearancePreset, type ToolCaptionFormat, type ToolRowAppearance } from "./transcript-appearance.ts";

export type GroupMemberSummary = Pick<ToolSummary, "toolName" | "display" | "activity" | "phase" | "status" |
  "reportedSuccess" | "filePath" | "metrics" | "requestedPatch" | "shell">;

interface GroupSummaryInput {
  readonly members: readonly GroupMemberSummary[];
  readonly expanded: boolean;
  readonly heading?: RuleHeading | undefined;
  readonly width?: number | undefined;
  readonly limits?: Readonly<Partial<DisplayLimits>> | undefined;
}

function comparableFiles(members: readonly GroupMemberSummary[], requireSuccess = true): number | undefined {
  if (!members.every(member => member.filePath !== undefined && (!requireSuccess || member.reportedSuccess))) return undefined;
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

function patchMetric(members: readonly GroupMemberSummary[], omitRepeatedCount = false): string {
  let targets = 0, added = 0, removed = 0, complete = true;
  for (const {requestedPatch} of members) {
    if (!requestedPatch) return "";
    targets += requestedPatch.targetCount;
    if (requestedPatch.delta) {
      added += requestedPatch.delta.added;
      removed += requestedPatch.delta.removed;
    } else complete = false;
  }
  const delta = complete ? {added, removed} : undefined;
  if (omitRepeatedCount && targets === members.length) return delta ? requestedPatchText(delta) : "";
  return requestedPatchText(delta, targets);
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
  return {failed, running, active: pending > 0 || running > 0, completed: !pending && !running && !cancelled && !unknown};
}

type ActivityKey = CaptionActivity | "Started" | ReturnType<typeof outputCaption>;
interface ActivityPhrase {
  readonly verb: string;
  readonly subject?: DisplayTarget | string | undefined;
  readonly fallback?: string;
  readonly calls?: string | undefined;
  readonly measure?: {readonly text: string; readonly change?: CountedChange | undefined} | undefined;
}

function commonNonFileTarget(members: readonly GroupMemberSummary[]): DisplayTarget | undefined {
  const target = members[0]?.display?.target;
  if (!target) return undefined;

  return members.every(({display}) => {
    const other = display?.target;
    switch (target.kind) {
      case "path": return other?.kind === "path" && target.path === other.path;
      case "query": return other?.kind === "query" && target.query === other.query;
      case "command": return other?.kind === "command" && target.matches(other);
      case "opaque-command": return other?.kind === "opaque-command" && !target.provisional && !other.provisional && target.command === other.command;
      default: return false;
    }
  }) ? target : undefined;
}

function webTarget(group: readonly GroupMemberSummary[]): DisplayTarget | undefined {
  const totals = new Map<WebAction, number>();
  let otherInput = false;
  for (const {display} of group) {
    if (display?.target.kind !== "web") return undefined;
    const {request} = display.target;
    otherInput ||= request.otherInput;
    for (const {kind, count} of request.actions) totals.set(kind, (totals.get(kind) ?? 0) + count);
  }
  const actions = Array.from(totals, ([kind, count]) => ({kind, count}));
  return {kind: "web", request: {actions, otherInput, query: undefined}};
}

function activityPhrases(members: readonly GroupMemberSummary[]): ActivityPhrase[] {
  const byAction = new Map<ActivityKey, GroupMemberSummary[]>();
  let unknown = 0;
  for (const member of members) {
    if (member.activity === undefined) { unknown++; continue; }
    const continuing = member.activity === "Run" && member.phase === "settled" && member.status === "ok" &&
      member.shell?.action === "Run" && member.shell.continuing;
    const received = member.phase === "settled" && member.status === "ok" ? member.display?.outputReceived : undefined;
    const key = continuing ? "Started" : received !== undefined ? outputCaption(received) : captionActivity(member.activity);
    const group = byAction.get(key);
    if (group) group.push(member);
    else byAction.set(key, [member]);
  }

  const phrases: ActivityPhrase[] = [];
  for (const [action, group] of byAction) {
    const {active, completed} = groupStatus(group);
    const verb = action === "Started" || action === "Received output" || action === "No new output" ? action
      : activityVerb(action === "Code" ? "Run" : action, active ? "running" : "settled", !active && !completed);
    const calls = quantity(group.length, "call");
    if (action === "Browse web") {
      phrases.push({verb, subject: webTarget(group), calls});
      continue;
    }
    if (action === "Code") {
      phrases.push({verb, subject: quantity(group.length, "script")});
      continue;
    }
    if (action === "Run" || action === "Started") {
      const target = group.length === 1 ? commonNonFileTarget(group) : undefined;
      phrases.push({verb, subject: target, fallback: quantity(group.length, "command")});
      continue;
    }
    if (action !== "Read" && action !== "Edit" && action !== "Write") {
      phrases.push({verb, subject: commonNonFileTarget(group), calls});
      continue;
    }

    const first = group[0]!;
    const files = comparableFiles(group, completed);
    const requestTarget = first.display?.target;
    const target = requestTarget?.kind === "path" && (files === 1 || group.length === 1 && (!completed || first.reportedSuccess))
      ? requestTarget
      : requestTarget?.kind === "patch-request" && requestTarget.request.single && group.length === 1 && !completed
        ? requestTarget : undefined;
    const unit = files !== undefined && files > 1 ? quantity(files, "file") : undefined;
    const change = (action === "Edit" || action === "Write") && group.every(member => member.activity === action)
      ? appliedChanges(group) : undefined;
    const request = action === "Edit" && group.every(member => member.activity === "Patch") ? patchMetric(group, true) : "";
    const detail = action === "Read" ? readMetric(group) : change ? changeText(change).slice(1, -1) : request.slice(1, -1);
    phrases.push({verb, subject: target ?? unit, calls, measure: detail ? {text: detail, change} : undefined});
  }
  if (unknown) phrases.push({verb: quantity(unknown, phrases.length ? "other tool call" : "tool call")});
  return phrases;
}

const PHRASE_SEPARATOR = " · ";

function activityHeading(phrases: readonly ActivityPhrase[], marker: string, bodyWidth: number,
  override: string, failure: string, failed: number, limits: GroupSummaryInput["limits"]): LineParts {
  const after = failure ? " — " + failure : "";
  const room = captionRoom(bodyWidth, after);
  const bare = phrases.map(({verb}) => verb).join(PHRASE_SEPARATOR);
  if (visibleWidth(bare) > room) {
    const leading: string[] = [];
    for (const {verb} of phrases) {
      if (visibleWidth([...leading, verb, "…"].join(PHRASE_SEPARATOR)) > room) break;
      leading.push(verb);
    }
    const action = leading.length ? [...leading, "…"].join(PHRASE_SEPARATOR) : truncateCaption(bare, room);
    return {marker, action, rest: action ? after : failure,
      ...(failure ? {failure: {count: failed, offset: action ? 3 : 0}} : {})};
  }

  let remaining = captionRoom(room, bare);
  const subjects = phrases.map(({subject: available, calls, fallback}) => {
    const separator = typeof available === "object" && available.kind === "web" ? PHRASE_SEPARATOR : " ";
    const fitted = typeof available === "string" ? available
      : available ? targetText(available, limits, remaining - separator.length, "attached") : "";
    const subject = fitted.trim() && fitted !== "…" ? fitted : fallback;
    const text = subject ? separator + subject : calls ? ` (${calls})` : "";
    const size = visibleWidth(text);
    if (size > remaining) return {text: "", callCount: false};
    remaining -= size;
    return {text, callCount: !!text && !subject};
  });

  const headingRoom = captionRoom(remaining, PHRASE_SEPARATOR);
  const prefix = override && headingRoom > 0 ? truncateAttached(override, headingRoom) : "";
  const label = prefix && prefix !== "…" ? prefix + PHRASE_SEPARATOR : "";
  const action = label + phrases[0]!.verb;
  remaining -= attachedWidth(label);

  let rest = "";
  const changes: NonNullable<LineParts["changes"]>[number][] = [];
  for (const [index, {verb, measure}] of phrases.entries()) {
    const {text, callCount} = subjects[index]!;
    if (index) rest += PHRASE_SEPARATOR + verb;
    rest += text;
    if (!measure || !text) continue;

    const detail = (callCount ? "; " : " (") + measure.text + ")";
    const extra = visibleWidth(detail) - Number(callCount);
    if (extra > remaining) continue;
    remaining -= extra;
    if (callCount) rest = rest.slice(0, -1);
    if (measure.change) changes.push({...measure.change, offset: rest.length + 2});
    rest += detail;
  }
  return {marker, action, rest: rest + after,
    ...(changes.length ? {changes} : {}),
    ...(failure ? {failure: {count: failed, offset: rest.length + 3}} : {})};
}

/** Project the same members through the selected caption format. */
export function groupSummary({members, expanded, heading, width: available, limits}: GroupSummaryInput,
    appearance: AppearancePreset = "pi",
    format: ToolCaptionFormat = resolveAppearance({messageAppearance: appearance}).toolRows.captionFormat): LineParts {
  const width = captionWidth(available, limits?.rowMaxWidth);
  if (!width) return {marker: "", action: "", rest: ""};

  const counts = countActivities(members.map(member => member.activity));
  const breakdown = activityBreakdown(counts), generic = quantity(counts.total, "tool call"), brief = quantity(counts.total, "call");
  const kind = counts.kinds.size === 1 ? members[0]?.activity : undefined;
  const status = groupStatus(members);
  const marker = appearance === "claude" ? " " : appearance === "codex" ? "•" : expanded ? "▾" : "▸";
  const bodyWidth = captionRoom(width, marker + " ");
  const firstStatus = status.failed ? failureText(status.failed) : "";
  const labels = firstStatus && (fitCaptionStatus([firstStatus], captionRoom(bodyWidth, brief + " — "), "")
    || fitCaptionStatus([firstStatus], bodyWidth, ""));
  if (firstStatus && !labels) {
    return { marker: compactCaption(width, marker, firstStatus, status.failed ? "!" : marker), action: "", rest: "",
      ...(status.failed ? {accent: {kind: "failure-indicator"}} : {}) };
  }

  const override = captionText((status.running ? heading?.inProgress : status.completed ? heading?.completed : undefined) ?? "");
  if (format === "activity" && counts.total && (counts.kinds.size !== 1 || kind !== undefined)) {
    return activityHeading(activityPhrases(members), marker, bodyWidth, override, labels, status.failed, limits);
  }

  let subject = breakdown, detail = "", fileDetail: string | undefined;
  let change: CountedChange | undefined;
  if (kind === "Read") {
    const files = comparableFiles(members);
    const measurement = readMetric(members);
    if (measurement) detail = `(${measurement})`;
    if (files !== undefined) fileDetail = `(${[quantity(files, "file"), measurement].filter(Boolean).join(", ")})`;
  } else if (kind === "Edit" || kind === "Write") {
    change = appliedChanges(members);
    if (kind === "Edit" && change?.counted === counts.total && comparableFiles(members) === 1) {
      const first = members[0]?.display?.target;
      const target = first?.kind === "path" ? targetText(first, limits, width, "attached") : "";
      if (target) subject = `${breakdown} · ${target}`;
    }
    if (change) detail = changeText(change);
  } else if (kind === "Patch") {
    detail = patchMetric(members);
  }

  const named = (text: string) => override ? `${override} · ${text}` : text;
  const row = (action: string, metric = "", delta?: CountedChange): LineParts => {
    const prefix = labels ? (action ? " — " : "") + labels : "";
    return {
      marker, action, rest: prefix + (metric ? ` ${metric}` : ""),
      ...(status.failed && labels ? {failure: {count: status.failed, offset: action ? 3 : 0}} : {}),
      ...(metric && delta ? {changes: [{...delta, offset: prefix.length + 2}]} : {}),
    };
  };
  const fits = (parts: LineParts) => visibleWidth(joinLine(parts)) <= width;

  const full = row(named(subject), fileDetail ?? detail, change);
  if (fits(full)) return full;
  if (detail && (subject !== breakdown || fileDetail !== undefined)) {
    const measured = row(named(breakdown), detail, change);
    if (fits(measured)) return measured;
  }

  const noMetric = row(named(subject));
  if (fits(noMetric)) return noMetric;
  for (const text of new Set([breakdown, generic, brief])) {
    const plain = row(named(text));
    if (fits(plain)) return plain;
    if (override) {
      const room = captionRoom(width, joinLine(row(` · ${text}`)));
      if (room > 0) {
        const shortened = row(`${truncateAttached(override, room)} · ${text}`);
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

/** Folded member captions are not additional disclosure targets. */
export function groupView(input: GroupSummaryInput & {
  readonly appearance: AppearancePreset;
  readonly toolRows?: ToolRowAppearance | undefined;
}): { readonly title: LineParts; readonly preview: readonly LineParts[] } {
  const {appearance, expanded, members, limits} = input;
  const rows = input.toolRows ?? resolveAppearance({messageAppearance: appearance}).toolRows;
  const title = groupSummary(input, appearance, rows.captionFormat);
  const width = captionWidth(input.width, limits?.rowMaxWidth);
  const preview: LineParts[] = [];
  if (appearance !== "codex" || expanded || !title.action || width <= 4) return { title, preview };

  const toolRow = {...rows, expanded: false};
  for (const member of members.slice(0, PREVIEW_MEMBER_LIMIT)) {
    const marker = preview.length ? "   " : "  └";
    preview.push(foldedMemberLine(member.toolName, member.display, member.phase, member.status, {width, toolRow,
      ...(limits ? {limits} : {})}, marker, member.shell?.action === "Run" && member.shell.continuing));
  }

  const omitted = members.length - preview.length;
  if (omitted > 0) {
    const caption = `    … ${omitted} more`;
    if (visibleWidth(caption) <= width) preview.push({marker: caption, action: "", rest: ""});
  }
  return { title, preview };
}
