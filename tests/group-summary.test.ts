import { expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { GroupingKey } from "../src/grouping-policy.js";
import { joinLine } from "../src/display.js";
import { groupSummary, groupView, type GroupMemberSummary } from "../src/group-summary.js";
import { NO_SUMMARY_METRICS, UNAVAILABLE_OUTPUT } from "../src/tool-metrics.js";

function member(fields: Partial<GroupMemberSummary> = {}): GroupMemberSummary {
  return { toolName: "fixture", display: null, operation: "unknown", knownOperation: undefined, phase: "settled", status: "ok", readPath: undefined, metrics: NO_SUMMARY_METRICS,
    requestedPatch: undefined, output: UNAVAILABLE_OUTPUT, ...fields };
}
function readMember(path: string, lines: number): GroupMemberSummary {
  return member({toolName: "read", display: {action: "Read", target: {kind: "path", path}},
    operation: "read", knownOperation: "read", readPath: path,
    metrics: {...NO_SUMMARY_METRICS, read: {kind: "known", value: {lines, source: "body"}}}});
}
const summarize = (members: GroupMemberSummary[], key: GroupingKey = "exploration", expanded = false) =>
  groupSummary({ members, key, expanded });

it("projects bounded request captions only for folded Codex-like groups", () => {
  const read = readMember("/src/한글.ts", 4);
  const search = member({toolName: "grep", operation: "search", knownOperation: "content-search",
    display: {action: "Search", target: {kind: "query", query: "to\ndo\t\x1b[31mred\x1b[39m"}}});
  const input = {key: "exploration", members: [search, read, member({toolName: "custom"}), read, read], expanded: false} as const;

  const codex = groupView({...input, appearance: "codex", width: 34});
  expect(codex.preview).toEqual(['  └ Search "to do red"', "    Read /src/한글.ts", "    custom", "    … 2 more"]);
  expect(codex.preview.every(line => visibleWidth(line) <= 34)).toBe(true);
  expect(groupView({...input, appearance: "codex", width: 4}).preview).toEqual([]);
  expect(groupView({...input, appearance: "codex", expanded: true}).preview).toEqual([]);
  expect(groupView({...input, appearance: "pi"})).toEqual({title: groupSummary(input), preview: []});
});

it("uses the Claude-like exploration tally without losing counts or measurements", () => {
  const search = member({operation: "search", knownOperation: "content-search",
    display: {action: "Search", target: {kind: "query", query: "TODO"}}});
  const a = readMember("/src/a.ts", 2), b = readMember("/src/b.ts", 3);
  const input = {key: "exploration", members: [search, a, b], expanded: false, appearance: "claude"} as const;
  const heading = (value: Parameters<typeof groupView>[0]) => joinLine(groupView(value).title);

  expect(heading(input)).toBe("  Searched for 1 pattern, read 2 files (5 lines)");
  expect(heading({...input, expanded: true})).toBe(heading(input));
  expect(heading({...input, members: [search, a, {...b, metrics: NO_SUMMARY_METRICS}]})).toContain("(partial 1/2: 2 lines)");
  expect(heading({...input, members: [search, a, a]})).toContain("read 1 file in 2 calls");
  expect(heading({...input, members: [search, a, {...b, readPath: undefined}]})).toContain("made 2 read calls");
  const fallback = `  ${joinLine(groupSummary(input)).slice(2)}`;
  expect(heading({...input, width: visibleWidth(fallback)})).toBe(fallback);

  for (const members of [[search, a, {...b, status: "error" as const}],
    [search, a, {...b, status: "cancelled" as const}], [search, a, {...b, status: "unknown" as const}],
    [search, a, {...b, phase: "running" as const, status: "running" as const}], [search, a, {...b, display: null}]]) {
    const degraded = {...input, members};
    expect(heading(degraded)).toBe(`  ${joinLine(groupSummary(degraded)).slice(2)}`);
  }
  const explicit = {...input, key: "rule:0" as const, heading: {completed: "Checked"}};
  expect(heading(explicit)).toBe("  Checked · 3 calls");
});

it("uses the shell execution phases for a rule with only recognized shell calls", () => {
  const run = member({operation: "execute", knownOperation: "run"});
  const running = {...run, phase: "running", status: "running"} as const;
  const cancelled = {...run, status: "cancelled"} as const;
  expect(joinLine(summarize([running, run], "rule:0"))).toBe("▸ Running 2 calls…");
  expect(joinLine(summarize([run, run], "rule:0"))).toBe("▸ Ran 2 calls");
  expect(joinLine(summarize([run, cancelled], "rule:0"))).toBe("▸ Run 2 calls — 1 cancelled");
});

it("shows phase and status without implying a common measurement for mixed rules", () => {
  const read = readMember("a", 30);
  const bash = member({operation: "execute", knownOperation: "run"});
  const edit = member({operation: "mutate", knownOperation: "edit",
    metrics: {...NO_SUMMARY_METRICS, patch: {kind: "known", value: {added: 4, removed: 1}}}});
  const heading = (other: GroupMemberSummary) => joinLine(summarize([read, other], "rule:0"));

  expect(heading(bash)).toBe("▸ Called · 2 calls");
  expect(heading(edit)).toBe("▸ Called · 2 calls");
  expect(heading({...bash, phase: "running", status: "running"})).toBe("▸ Calling · 2 calls…");
  expect(heading({...bash, status: "cancelled"})).toBe("▸ Tools · 2 calls — 1 cancelled");

  const parts = summarize([read, {...bash, status: "error"}], "rule:0");
  expect(joinLine(parts)).toBe("▸ Called · 2 calls — 1 failed");
  expect(parts.rest.slice(parts.failure?.offset)).toBe("1 failed");

  const unavailableRead = member({operation: "read", knownOperation: "read",
    metrics: {...NO_SUMMARY_METRICS, read: {kind: "unavailable"}}});
  expect(heading(unavailableRead)).toBe("▸ Read 2 calls (partial 1/2: 30 lines)");
});

it("overrides only the known phase wording of an explicit group", () => {
  const read = readMember("a", 4);
  const heading = {inProgress: "Inspecting", completed: "Checked"};
  const summary = (other: GroupMemberSummary) => joinLine(groupSummary({
    key: "rule:0", members: [read, other], expanded: false, heading,
  }));
  expect(summary({...read, phase: "running", status: "running"})).toBe("▸ Inspecting 1 file (2 reads, 8 lines)…");
  expect(summary({...read, status: "error"})).toBe("▸ Checked 1 file — 1 failed (2 reads, 8 lines)");
  expect(summary({...read, status: "unknown"})).toBe("▸ Read 1 file — 1 completion unknown (2 reads, 8 lines)");
  expect(summary({...read, status: "cancelled"})).toBe("▸ Read 1 file — 1 cancelled (2 reads, 8 lines)");
});

it("preserves the count and status even when there is no room for a custom heading or metric", () => {
  const read = readMember("a", 4);
  const failed = member({operation: "read", knownOperation: "read", status: "error", readPath: "a"});
  const input = {key: "rule:0", members: [read, failed], expanded: false,
    heading: {completed: "결과 확인 ".repeat(6).trim()}} as const;
  const essential = "▸ 1 file — 1 failed";

  const tight = groupSummary({...input, width: visibleWidth(essential)});
  expect(joinLine(tight)).toBe(essential);
  expect(tight.rest.slice(tight.failure?.offset)).toBe("1 failed");

  const normal = joinLine(groupSummary({...input, heading: undefined}));
  const withMetric = joinLine(groupSummary({...input, width: visibleWidth(normal)}));
  expect(withMetric).toContain("1 file — 1 failed (partial 1/2: 2 reads, 4 lines)");
  expect(visibleWidth(withMetric)).toBeLessThanOrEqual(visibleWidth(normal));
});

it("uses original identity for file count, calls for coverage and preserves known zero", () => {
  const first = readMember("same", 0);
  const failed = member({operation: "read", status: "error", readPath: "same",
    metrics: {...NO_SUMMARY_METRICS, read: {kind: "unavailable"}}});
  expect(joinLine(summarize([first, failed]))).toBe("▸ Read 1 file — 1 failed (partial 1/2: 2 reads, 0 lines)");
  expect(joinLine(summarize([failed, first]))).toBe(joinLine(summarize([first, failed])));
  expect(joinLine(summarize([first, {...first, readPath: "other"}], "mutation"))).toBe("▸ Read 2 files (0 lines)");
});

it("keeps unknown Read totals absent and counts calls when targets are incomparable", () => {
  const read = member({operation: "read", readPath: "same", metrics: {...NO_SUMMARY_METRICS, read: {kind: "unavailable"}}});
  expect(joinLine(summarize([read, read]))).toBe("▸ Read 1 file (2 reads)");
  expect(joinLine(summarize([read, {...read, readPath: "other"}]))).toBe("▸ Read 2 files");
  expect(joinLine(summarize([read, {...read, readPath: undefined}]))).toBe("▸ Read 2 calls");
});

it("preserves cancellation and unknown completion separately from group failures", () => {
  const read = member({operation: "read", readPath: "same", metrics: {...NO_SUMMARY_METRICS, read: {kind: "unavailable"}}});
  const parts = summarize([{...read, status: "cancelled"}, {...read, status: "unknown"}, {...read, status: "error"}]);
  expect(joinLine(parts)).toContain("1 cancelled");
  expect(joinLine(parts)).toContain("1 completion unknown");
  expect(parts.failure?.count).toBe(1);
  expect(joinLine(parts)).not.toContain("0 lines");
});

it("uses applied patch sums, not Write size or requested changes, in a mixed group", () => {
  const write = member({operation: "mutate",
    metrics: {...NO_SUMMARY_METRICS, written: {kind: "known", value: 200}, patch: {kind: "known", value: {added: 1, removed: 1}}}});
  const patch = member({operation: "mutate", requestedPatch: {targetCount: 1, single: undefined, delta: {added: 90, removed: 80}}});
  const parts = summarize([write, patch, readMember("same", 5)], "mutation");
  expect(joinLine(parts)).toBe("▸ Mutation 3 calls (partial 1/3: +1 -1)");
  expect(parts.change).toEqual({added: 1, removed: 1, counted: 1, total: 3, offset: " 3 calls".length});
  expect(joinLine(summarize([patch, patch]))).toBe("▸ Edited 2 calls (requested 2 targets: +180 -160)");
  const withoutPatch = {...write, metrics: {...write.metrics, patch: {kind: "unavailable"} as const}};
  expect(joinLine(summarize([withoutPatch, readMember("same", 5)], "mutation"))).toBe("▸ Mutation 2 calls (partial 1/2: 5 lines)");
});

it("does not treat a partial error as a settled group failure", () => {
  const partial = member({operation: "read", readPath: "other", phase: "running", status: "error",
    metrics: {...NO_SUMMARY_METRICS, read: {kind: "unavailable"}}});
  const parts = summarize([readMember("same", 2), partial], "exploration", true);
  expect(joinLine(parts)).toBe("▾ Reading 2 files (partial 1/2: 2 lines)…");
  expect(parts.failure).toBeUndefined();
});

it("does not call mixed operations searches or sum shell output", () => {
  const search = member({operation: "search", output: {kind: "text", lines: 3}});
  expect(joinLine(summarize([search, search]))).toBe("▸ Searched 2 patterns (6 lines)");
  expect(joinLine(summarize([search, member({operation: "execute"})]))).toBe("▸ Explored 2 calls");
});

it("counts measured zero but omits a generic total when a member has image, Code or unavailable output", () => {
  const diagnostic = member({output: {kind: "text", lines: 7}});
  const empty = member({output: {kind: "text", lines: 0}});
  expect(joinLine(summarize([diagnostic, empty]))).toBe("▸ Explored 2 calls (7 lines)");
  for (const other of [member({operation: "code"}), member({output: {kind: "image"}}), member()]) {
    expect(joinLine(summarize([diagnostic, other]))).toBe("▸ Explored 2 calls");
  }
});
