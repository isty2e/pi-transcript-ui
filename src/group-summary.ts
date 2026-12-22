import { isDeepStrictEqual } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { activityBreakdown, quantity, type ToolActivity } from "./activity-counts.ts";
import { attachedWidth, captionRoom, captionText, captionWidth, compactCaption, fitCaptionStatus, truncateAttached, truncateCaption } from "./caption-text.ts";
import { activityVerb, changeText, failureText, foldedMemberLine, joinLine, pluralLines, requestedChangeText, targetText,
  type CountedChange, type DisplayLimits, type DisplayTarget, type LineParts, type ProcessReceipt } from "./display.ts";
import type { Measurement, SummaryMetrics } from "./tool-metrics.ts";
import type { WebAction } from "./web-request.ts";
import { fileLabel, summaryActivity, summaryDisplay, type FileTarget, type ToolSummary } from "./tool-summary.ts";
import type { RuleHeading } from "./grouping-policy.ts";
import { resolveAppearance, type AppearancePreset, type ToolCaptionFormat, type ToolRowAppearance } from "./transcript-appearance.ts";

export type GroupMemberSummary = Pick<ToolSummary, "toolName" | "operation" | "target" | "phase" | "status" |
  "targets" | "metrics" | "requestedChanges" | "shell">;

export type HeadingContribution = Pick<GroupMemberSummary, "toolName" | "operation" | "phase" | "status" | "target" | "requestedChanges"> & {
  readonly occurrence?: symbol | undefined;
  readonly targets: readonly Pick<FileTarget, "path" | "comparable" | "moveTo" | "destination">[] | undefined;
  readonly metrics: {readonly read: Measurement<{readonly lines: number}>; readonly applied: SummaryMetrics["applied"]};
  readonly shell: {readonly receipt: ProcessReceipt | undefined} | undefined;
};

const contributions = new WeakMap<GroupMemberSummary, HeadingContribution>();

// The fold and member previews share this selection. Do not retain
// whole patch lines or a result's timing just because its path is displayed.
export function headingContribution(input: GroupMemberSummary | {readonly summary: GroupMemberSummary; readonly occurrence: symbol | undefined}): HeadingContribution {
  const {summary, occurrence} = "summary" in input ? input : {summary: input, occurrence: undefined};
  const previous = contributions.get(summary);
  if (previous && previous.occurrence === occurrence) return previous;
  const {toolName, operation, target, phase, status, targets, metrics, requestedChanges, shell} = summary;
  const selected: HeadingContribution = {
    occurrence, toolName, operation, target, phase, status, requestedChanges,
    targets: targets?.map(({path, comparable, moveTo, destination}) =>
      moveTo === undefined ? {path, comparable} : {path, comparable, moveTo, destination}),
    metrics: {applied: metrics.applied, read: metrics.read.kind === "known"
      ? {kind: "known", value: {lines: metrics.read.value.lines}} : metrics.read},
    shell: shell && {receipt: shell.receipt},
  };
  if (Object.isFrozen(summary)) contributions.set(summary, selected);
  return selected;
}

export function sameContribution(before: HeadingContribution, after: HeadingContribution): boolean {
  return before === after || isDeepStrictEqual(before, after);
}

interface GroupSummaryInput {
  readonly members: readonly HeadingContribution[];
  readonly contributions?: ReturnType<typeof foldMembers> | undefined;
  readonly expanded: boolean;
  readonly heading?: RuleHeading | undefined;
  readonly width?: number | undefined;
  readonly limits?: Readonly<Partial<DisplayLimits>> | undefined;
}

type ActivityKey = ToolActivity | ProcessReceipt;
interface ActivityPhrase {
  readonly verb: string;
  readonly subject?: DisplayTarget | string | undefined;
  readonly fallback?: string;
  readonly calls?: string | undefined;
  readonly measure?: {readonly text: string; readonly change?: CountedChange | undefined} | undefined;
}

function sharesTarget(target: DisplayTarget, other: DisplayTarget): boolean {
  switch (target.kind) {
    case "path": return other.kind === "path" && target.path === other.path;
    case "query": return other.kind === "query" && target.query === other.query;
    case "command": return other.kind === "command" && target.matches(other);
    case "opaque-command": return other.kind === "opaque-command" && !target.provisional && !other.provisional && target.command === other.command;
    default: return false;
  }
}

class Clause {
  count = 0;
  active = false;
  completed = true;
  private comparable = true;
  private common: FileTarget | undefined;
  private entries: number | undefined = 0;
  private readonly paths = new Set<string>();
  private requested: {added: number; removed: number} | undefined = {added: 0, removed: 0};
  private added = 0;
  private removed = 0;
  private measured = 0;
  private reads = 0;
  private lines = 0;
  private shared: DisplayTarget | undefined;
  private readonly actions = new Map<WebAction, number>();
  private incomplete = false;
  private otherInput = false;

  constructor(readonly kind: ActivityKey) {}

  add(member: HeadingContribution, complete: boolean) {
    const {phase, status, targets, target, metrics, requestedChanges} = member;
    this.count++;
    const active = phase === "running" || phase === "pending";
    this.active ||= active;
    this.completed &&= complete;
    if (this.kind === "Browse web") {
      if (target.kind !== "web") this.incomplete = true;
      else {
        this.otherInput ||= target.request.otherInput;
        this.incomplete ||= !!target.request.incomplete;
        for (const {kind, count} of target.request.actions) this.actions.set(kind, (this.actions.get(kind) ?? 0) + count);
      }
      return;
    }
    if (this.kind !== "Read" && this.kind !== "Edit" && this.kind !== "Write") {
      if (this.count === 1 && sharesTarget(target, target)) this.shared = target;
      else if (this.shared && !sharesTarget(this.shared, target)) this.shared = undefined;
      return;
    }
    this.comparable &&= active || status === "ok";
    if (!targets?.length) {
      this.entries = undefined;
      this.common = undefined;
      this.comparable = false;
    } else for (const entry of targets) {
      if (this.entries === 0) this.common = entry;
      else if (this.common && (!entry.comparable || entry.comparable !== this.common.comparable ||
          (entry.moveTo !== undefined || this.common.moveTo !== undefined) &&
          (!entry.destination || entry.destination !== this.common.destination))) this.common = undefined;
      if (this.entries !== undefined) this.entries++;
      if (entry.comparable && entry.moveTo === undefined) this.paths.add(entry.comparable);
      else this.comparable = false;
    }

    if (metrics.read.kind === "known") {
      this.reads++;
      this.lines += metrics.read.value.lines;
    }
    if (metrics.applied.kind === "known") {
      this.measured++;
      this.added += metrics.applied.value.added;
      this.removed += metrics.applied.value.removed;
    }
    if (!requestedChanges) this.requested = undefined;
    else if (this.requested) {
      this.requested.added += requestedChanges.added;
      this.requested.removed += requestedChanges.removed;
    }
  }

  get name() { return this.common && fileLabel(this.common); }
  get files() { return this.comparable && this.paths.size ? this.paths.size : undefined; }
  get readMetric() {
    if (!this.reads) return "";
    return this.reads === this.count ? pluralLines(this.lines)
      : pluralLines(this.lines) + " from " + quantity(this.reads, "read");
  }

  changeMetric() {
    const targets = this.kind === "Edit" && this.entries !== undefined && !this.files &&
      !this.common && this.entries !== this.count ? this.entries : undefined;
    const applied = this.measured ? {added: this.added, removed: this.removed, counted: this.measured, total: this.count} : undefined;
    const text = applied ? changeText(applied)
      : this.requested || targets !== undefined ? requestedChangeText(this.requested, targets) : "";
    return {text, applied};
  }

  phrase(): ActivityPhrase {
    const {kind, count, active, completed} = this;
    const verb = kind === "Started" || kind === "Received output" || kind === "No new output" ? kind
      : activityVerb(kind === "Code" ? "Run" : kind, active ? "running" : "settled", !active && !completed);
    const calls = quantity(count, "call");
    if (kind === "Browse web") {
      const actions = Array.from(this.actions, ([kind, count]) => ({kind, count}));
      const subject: DisplayTarget | undefined = actions.length ? {kind: "web", request: {actions, otherInput: this.otherInput,
        query: undefined, ...(this.incomplete ? {incomplete: true} : {})}} : undefined;
      return {verb, subject, calls};
    }
    if (kind === "Code") return {verb, subject: quantity(count, "script")};
    if (kind === "Run" || kind === "Started") return {verb, subject: count === 1 ? this.shared : undefined, fallback: quantity(count, "command")};
    if (kind !== "Read" && kind !== "Edit" && kind !== "Write") return {verb, subject: this.shared, calls};
    const subject = this.name ?? (this.files ? quantity(this.files, "file") : undefined);
    const {text, applied} = this.changeMetric();
    const detail = kind === "Read" ? this.readMetric : text.slice(1, -1);
    return {verb, subject, calls, measure: detail ? {text: detail, change: applied} : undefined};
  }
}

export function foldMembers(members: readonly HeadingContribution[]) {
  const kinds = new Map<ToolActivity | undefined, number>();
  const clauses = new Map<ActivityKey, Clause>();
  // Keep every display for previews and actions. Only activity is per call.
  const counted = new Set<symbol>();
  let running = false, completed = true, failed = 0, total = 0;
  for (const member of members) {
    if (member.occurrence) {
      if (counted.has(member.occurrence)) continue;
      counted.add(member.occurrence);
    }
    total++;
    const {phase, status, shell} = member;
    running ||= phase === "running";
    const complete = phase === "settled" && (status === "ok" || status === "error");
    completed &&= complete;
    if (phase === "settled" && status === "error") failed++;
    const activity = summaryActivity(member);
    kinds.set(activity, (kinds.get(activity) ?? 0) + 1);
    if (!activity) continue;
    const key = shell?.receipt ?? activity;
    let clause = clauses.get(key);
    if (!clause) clauses.set(key, clause = new Clause(key));
    clause.add(member, complete);
  }
  return {counts: {kinds, total}, clauses, running, completed, failed};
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
export function groupSummary({members, contributions, expanded, heading, width: available, limits}: GroupSummaryInput,
    appearance: AppearancePreset = "pi",
    format: ToolCaptionFormat = resolveAppearance({messageAppearance: appearance}).toolRows.captionFormat): LineParts {
  const width = captionWidth(available, limits?.rowMaxWidth);
  if (!width) return {marker: "", action: "", rest: ""};

  const status = contributions ?? foldMembers(members);
  const {counts, clauses} = status;
  const breakdown = activityBreakdown(counts), generic = quantity(counts.total, "tool call"), brief = quantity(counts.total, "call");
  const kind = counts.kinds.size === 1 ? counts.kinds.keys().next().value : undefined;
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
    const phrases = Array.from(clauses.values(), clause => clause.phrase());
    const unknown = counts.kinds.get(undefined);
    if (unknown) phrases.push({verb: quantity(unknown, "other tool call")});
    return activityHeading(phrases, marker, bodyWidth, override, labels, status.failed, limits);
  }

  let subject = breakdown, detail = "", fileDetail: string | undefined;
  let change: CountedChange | undefined;
  if (kind === "Read") {
    const {files, readMetric: measurement} = clauses.get(kind)!;
    if (measurement) detail = "(" + measurement + ")";
    if (files !== undefined) fileDetail = "(" + [quantity(files, "file"), measurement].filter(Boolean).join(", ") + ")";
  } else if (kind === "Edit" || kind === "Write") {
    const clause = clauses.get(kind)!;
    const metric = clause.changeMetric();
    change = metric.applied;
    detail = metric.text;
    if (kind === "Edit" && clause.name) {
      const target = targetText(clause.name, limits, width, "attached");
      if (target) subject = breakdown + " · " + target;
    } else if (clause.files) subject = breakdown + " · " + quantity(clause.files, "file");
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
    preview.push(foldedMemberLine(member.toolName, summaryDisplay(member), member.phase, member.status, {width, toolRow,
      ...(limits ? {limits} : {})}, marker));
  }

  const omitted = members.length - preview.length;
  if (omitted > 0) {
    const caption = `    … ${omitted} more`;
    if (visibleWidth(caption) <= width) preview.push({marker: caption, action: "", rest: ""});
  }
  return { title, preview };
}
