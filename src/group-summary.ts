import { operationKind } from "./classify.js";
import { changeText, failureText, requestedPatchText, type LineParts } from "./display.js";
import { readCountText } from "./read-body.js";
import type { ToolPhase } from "./tool-phase.js";
import type { ToolSummary } from "./tool-summary.js";
import type { GroupingKey, RuleHeading } from "./grouping-policy.js";

export type GroupMemberSummary = Pick<ToolSummary, "operation" | "knownOperation" | "phase" | "status" | "readPath" | "metrics" | "requestedPatch" | "output">;

interface GroupSummaryInput {
  readonly key: GroupingKey;
  readonly members: readonly GroupMemberSummary[];
  readonly expanded: boolean;
  readonly heading?: RuleHeading | undefined;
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
  const verb = specific && members.every(member => kind(member) === first) ? verbs[first]
    : key === "mutation" ? verbs.change : key === "exploration" ? verbs.explore : verbs.call;
  return { phase, verb };
}

/** Aggregate current evidence only; native identity, membership and disclosure live in the adapter. */
export function groupSummary(input: GroupSummaryInput): LineParts {
  const { members, expanded, heading } = input;
  const { phase, verb } = selectSummary(input);
  const done = phase === "settled";
  const paths = verb === verbs.read ? members.map(member => member.readPath) : [];
  const files = paths.length > 0 && paths.every(path => path !== undefined) ? new Set(paths).size : undefined;
  const quantity = files === undefined ? `${members.length} ${verb.unit}` : `${files} ${files === 1 ? "file" : "files"}`;
  const repeated = files !== undefined && files < members.length;
  const failed = members.filter(member => member.phase === "settled" && member.status === "error").length;
  const unknown = members.filter(member => member.status === "unknown").length;
  const cancelled = members.filter(member => member.status === "cancelled").length;
  const headingPhase = (unknown || cancelled) && done ? "pending" : phase;
  const override = headingPhase === "running" ? heading?.inProgress : headingPhase === "settled" ? heading?.completed : undefined;
  const action = override ?? verb[headingPhase];
  const count = `${verb === verbs.call ? " · " : " "}${quantity}`;
  const failure = failed ? { count: failed, offset: count.length + " — ".length } : undefined;
  const prefix = `${count}${failed ? ` — ${failureText(failed)}` : ""}${cancelled ? ` — ${cancelled} cancelled` : ""}${unknown ? ` — ${unknown} completion unknown` : ""}`;
  const header = { marker: expanded ? "▾" : "▸", action, ...(failure ? { failure } : {}) };
  const suffix = done ? "" : "…";

  if (verb === verbs.call) return { ...header, rest: prefix + suffix };

  const requests = members.map(member => member.requestedPatch);
  if (requests.length && requests.every(request => request !== undefined)) {
    const targets = requests.reduce((total, request) => total + request.targetCount, 0);
    const delta = requests.every(request => request.delta !== undefined) ? requests.reduce((total, request) => ({
      added: total.added + request.delta!.added, removed: total.removed + request.delta!.removed,
    }), { added: 0, removed: 0 }) : undefined;
    return { ...header, rest: `${prefix} ${requestedPatchText(delta, targets)}${suffix}` };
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
  const change = counted ? { added, removed, counted, total: members.length, offset: prefix.length } : undefined;

  let metric = "";
  if (change) {
    metric = changeText(change);
  } else if (readGroup) {
    metric = readCountText(readCounted, members.length, readLines, repeated);
  } else if (done && members.length > 0) {
    const outputs = members.map(member => member.output);
    if (outputs.every(output => output.kind === "text")) {
      metric = `(${outputs.reduce((total, output) => total + output.lines, 0)} lines)`;
    }
  }

  return {
    ...header,
    rest: `${prefix}${metric ? ` ${metric}` : ""}${suffix}`,
    ...(change ? { change } : {}),
  };
}
