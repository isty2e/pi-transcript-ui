import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { operationKind } from "./classify.js";
import { changeText, DEFAULT_DISPLAY_LIMITS, failureText, requestedPatchText, targetText,
  type CountedChange, type DisplayLimits, type LineParts } from "./display.js";
import { readCountText } from "./read-body.js";
import type { ToolPhase } from "./tool-phase.js";
import type { ToolSummary } from "./tool-summary.js";
import type { GroupingKey, RuleHeading } from "./grouping-policy.js";
import type { AppearancePreset } from "./transcript-appearance.js";

export type GroupMemberSummary = Pick<ToolSummary, "toolName" | "display" | "operation" | "knownOperation" |
  "phase" | "status" | "readPath" | "metrics" | "requestedPatch" | "output">;

interface GroupSummaryInput {
  readonly key: GroupingKey;
  readonly members: readonly GroupMemberSummary[];
  readonly expanded: boolean;
  readonly heading?: RuleHeading | undefined;
  readonly width?: number | undefined;
}

const verbs = {
  read: { pending: "Read", running: "Reading", settled: "Read", unit: "calls" },
  search: { pending: "Search", running: "Searching", settled: "Searched", unit: "patterns" },
  list: { pending: "List", running: "Listing", settled: "Listed", unit: "paths" },
  mutate: { pending: "Edit", running: "Editing", settled: "Edited", unit: "calls" },
  execute: { pending: "Run", running: "Running", settled: "Ran", unit: "calls" },
  call: { pending: "Tools", running: "Calling", settled: "Called", unit: "calls" },
  explore: { pending: "Exploration", running: "Exploring", settled: "Explored", unit: "calls" },
  change: { pending: "Mutation", running: "Mutation", settled: "Mutation", unit: "calls" },
} as const;

function selectSummary(input: GroupSummaryInput) {
  const { key, members } = input;
  const phase: ToolPhase = members.every(member => member.phase === "settled") ? "settled"
    : members.some(member => member.phase === "running") ? "running" : "pending";
  const legacy = key === "exploration" || key === "mutation";
  const kind = (member: GroupMemberSummary) => legacy ? member.operation : operationKind(member.knownOperation);
  const first = members[0] && kind(members[0]);
  const specific = first === "read" || first === "search" || first === "list" || first === "mutate" || (!legacy && first === "execute");
  const verb = key === "execution" ? verbs.execute : specific && members.every(member => kind(member) === first) ? verbs[first]
    : key === "mutation" ? verbs.change : key === "exploration" ? verbs.explore : verbs.call;
  return { phase, verb };
}

function comparableFileCount(reads: readonly GroupMemberSummary[]): number | undefined {
  const paths = reads.map(member => member.readPath);
  return paths.length > 0 && paths.every(path => path !== undefined) ? new Set(paths).size : undefined;
}

function explorationTally(members: readonly GroupMemberSummary[]): { wording: string; readCalls: number } | undefined {
  const reads: GroupMemberSummary[] = [];
  let searches = 0, listings = 0;
  for (const member of members) {
    const target = member.display?.target;
    if (member.status !== "ok") return undefined;
    if (member.operation === "search" && target?.kind === "query") searches++;
    else if (member.operation === "read" && target?.kind === "path") reads.push(member);
    else if (member.operation === "list" && target?.kind === "path") listings++;
    else return undefined;
  }

  const clauses: string[] = [];
  if (searches) clauses.push(`searched for ${searches} ${searches === 1 ? "pattern" : "patterns"}`);
  if (reads.length) {
    const files = comparableFileCount(reads);
    if (files === undefined) clauses.push(`made ${reads.length} read ${reads.length === 1 ? "call" : "calls"}`);
    else clauses.push(`read ${files} ${files === 1 ? "file" : "files"}${files < reads.length ? ` in ${reads.length} calls` : ""}`);
  }
  if (listings) clauses.push(`made ${listings} list ${listings === 1 ? "call" : "calls"}`);
  const text = clauses.join(", ");
  return clauses.length > 1 ? { wording: text[0]!.toUpperCase() + text.slice(1), readCalls: reads.length } : undefined;
}

/** Aggregate current evidence only; native identity, membership and disclosure live in the adapter. */
export function groupSummary(input: GroupSummaryInput, appearance: AppearancePreset = "pi"): LineParts {
  const { key, members, expanded, heading, width } = input;
  const { phase, verb } = selectSummary(input);
  const done = phase === "settled";
  const files = verb === verbs.read ? comparableFileCount(members) : undefined;
  const quantity = files === undefined ? `${members.length} ${verb.unit}` : `${files} ${files === 1 ? "file" : "files"}`;
  const repeated = files !== undefined && files < members.length;
  const failed = members.filter(member => member.phase === "settled" && member.status === "error").length;
  const unknown = members.filter(member => member.status === "unknown").length;
  const cancelled = members.filter(member => member.status === "cancelled").length;
  const headingPhase = (unknown || cancelled) && done ? "pending" : phase;
  const override = headingPhase === "running" ? heading?.inProgress : headingPhase === "settled" ? heading?.completed : undefined;
  const automatic = verb[headingPhase];
  const marker = appearance === "claude" ? " " : expanded ? "▾" : appearance === "codex" ? "•" : "▸";
  const separator = verb === verbs.call ? " · " : " ";
  const status = `${failed ? ` — ${failureText(failed)}` : ""}${cancelled ? ` — ${cancelled} cancelled` : ""}${unknown ? ` — ${unknown} completion unknown` : ""}`;
  const suffix = done ? "" : "…";
  const tally = appearance === "claude" && key === "exploration" && !heading && done && !status
    ? explorationTally(members) : undefined;

  const row = (metric = "", change?: CountedChange, tallyMetric = metric): LineParts => {
    let action = override ?? automatic;
    let count = separator + quantity;
    let detail = metric ? ` ${metric}` : "";
    const tallyDetail = tallyMetric ? ` ${tallyMetric}` : "";
    if (tally && (width === undefined || visibleWidth(`${marker} ${tally.wording}${tallyDetail}`) <= width)) {
      action = tally.wording;
      count = "";
      detail = tallyDetail;
    }
    if (override !== undefined && width !== undefined) {
      const room = width - visibleWidth(`${marker} ${count}${status}${suffix}`);
      if (room <= 0) {
        action = quantity;
        count = "";
        detail = "";
      } else {
        const labelWidth = Math.min(room, visibleWidth(automatic), visibleWidth(override));
        const detailWidth = visibleWidth(detail);
        if (detailWidth > room - labelWidth) detail = "";
        action = truncateToWidth(override, room - (detail ? detailWidth : 0), "…");
      }
    }

    const prefix = count + status;
    return { marker, action, rest: prefix + detail + suffix,
      ...(failed ? { failure: { count: failed, offset: count.length + " — ".length } } : {}),
      ...(detail && change ? { change: { ...change, offset: prefix.length } } : {}),
    };
  };

  if (verb === verbs.call) return row();

  const requests = members.map(member => member.requestedPatch);
  if (requests.length && requests.every(request => request !== undefined)) {
    const targets = requests.reduce((total, request) => total + request.targetCount, 0);
    const delta = requests.every(request => request.delta !== undefined) ? requests.reduce((total, request) => ({
      added: total.added + request.delta!.added, removed: total.removed + request.delta!.removed,
    }), { added: 0, removed: 0 }) : undefined;
    return row(requestedPatchText(delta, targets));
  }

  const readGroup = members.some(member => member.operation === "read");
  let added = 0;
  let removed = 0;
  let counted = 0;
  let readLines = 0;
  let readCounted = 0;
  for (const member of members) {
    if (member.metrics.patch.kind === "known") {
      added += member.metrics.patch.value.added;
      removed += member.metrics.patch.value.removed;
      counted++;
    }
    if (readGroup && member.metrics.read.kind === "known") {
      readLines += member.metrics.read.value.lines;
      readCounted++;
    }
  }
  const change = counted ? { added, removed, counted, total: members.length } : undefined;

  let metric = "";
  if (change) {
    metric = changeText(change);
  } else if (readGroup) {
    const coverage = readCountText(readCounted, members.length, readLines, repeated);
    // The explicit read clause accounts for the read subset, not the whole exploration run.
    return row(coverage, undefined, tally && readCountText(readCounted, tally.readCalls, readLines));
  } else if (done && members.length > 0) {
    const outputs = members.map(member => member.output);
    if (outputs.every(output => output.kind === "text")) {
      metric = `(${outputs.reduce((total, output) => total + output.lines, 0)} lines)`;
    }
  }

  return row(metric, change);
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
