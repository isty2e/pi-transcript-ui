import { expect, it } from "vitest";
import { classifyTool } from "../src/classify.js";
import { joinLine } from "../src/display.js";
import { groupSummary, groupSummaryRequirements, type GroupMemberSummary } from "../src/group-summary.js";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";

const reader = { kind: "native-compatible-read" } as const;
const writer = { pathKey: "path", action: "Write", shape: "content" } as const;
function readMember(path: string, lines: number): GroupMemberSummary {
  return {
    toolName: "read", classification: classifyTool("read"), capabilities: { read: reader, mutation: undefined },
    phase: "settled", isError: false, readPath: path, outputLines: 100, shellSession: false,
    metrics: { ...NO_SUMMARY_METRICS, read: { kind: "known", value: { lines, source: "body" } } },
  };
}
const summarize = (members: GroupMemberSummary[], classification = classifyTool("read"), expanded = false) =>
  groupSummary({ members, classification, expanded });

it("uses original identity for file count, calls for coverage and preserves known zero", () => {
  const first = readMember("same", 0);
  const failed: GroupMemberSummary = { ...readMember("same", 0), isError: true, metrics: { ...NO_SUMMARY_METRICS, read: { kind: "unavailable" } } };
  expect(joinLine(summarize([first, failed]))).toBe("▸ Read 1 file — 1 failed (partial 1/2: 2 reads, 0 lines)");
  expect(joinLine(summarize([failed, first]))).toBe(joinLine(summarize([first, failed])));
  expect(joinLine(summarize([first, { ...first, readPath: "other" }]))).toBe("▸ Read 2 files (0 lines)");
});

it("keeps unknown totals absent instead of falling through to receipt totals", () => {
  const member: GroupMemberSummary = { ...readMember("same", 0), metrics: { ...NO_SUMMARY_METRICS, read: { kind: "unavailable" } } };
  expect(joinLine(summarize([member, member]))).toBe("▸ Read 1 file (2 reads)");
  expect(joinLine(summarize([member, { ...member, readPath: "other" }]))).toBe("▸ Read 2 files");
  expect(joinLine(summarize([member, { ...member, readPath: undefined }]))).toBe("▸ Read 2 calls");
});

it("preserves cancellation and unknown completion separately from group failures", () => {
  const member = {...readMember("same", 0), metrics: {...NO_SUMMARY_METRICS, read: {kind: "unavailable" as const}}};
  const parts = summarize([{...member, completion: "cancelled"}, {...member, completion: "unknown"}, {...member, isError: true}]);
  expect(joinLine(parts)).toContain("1 cancelled");
  expect(joinLine(parts)).toContain("1 completion unknown");
  expect(parts.failure?.count).toBe(1);
  expect(joinLine(parts)).not.toContain("0 lines");
});

it("uses patch sums, not Write sizes, in a mixed capability group", () => {
  const mutation = classifyTool("write", null, writer);
  const write: GroupMemberSummary = {
    toolName: "write", classification: mutation, capabilities: { mutation: writer, read: undefined },
    phase: "settled", isError: false, readPath: undefined, outputLines: 100, shellSession: false,
    metrics: { ...NO_SUMMARY_METRICS, written: { kind: "known", value: 200 }, patch: { kind: "known", value: { added: 1, removed: 1 } } },
  };
  const parts = summarize([write, readMember("same", 5)], mutation);
  expect(joinLine(parts)).toBe("▸ Mutation 2 calls (partial 1/2: +1 -1)");
  expect(parts.change).toEqual({ added: 1, removed: 1, counted: 1, total: 2, offset: " 2 calls".length });
  const withoutPatch = { ...write, metrics: { ...write.metrics, patch: { kind: "unavailable" } as const } };
  expect(joinLine(summarize([withoutPatch, readMember("same", 5)], mutation))).toBe("▸ Mutation 2 calls (partial 1/2: 5 lines)");
});

it("does not treat a partial error as a settled group failure", () => {
  const partial = { ...readMember("other", 0), phase: "running" as const, isError: true, metrics: { ...NO_SUMMARY_METRICS, read: { kind: "unavailable" } as const } };
  const parts = summarize([readMember("same", 2), partial], classifyTool("read"), true);
  expect(joinLine(parts)).toBe("▾ Reading 2 files (partial 1/2: 2 lines)…");
  expect(parts.failure).toBeUndefined();
});

it("requests native path identity only for Read labels and output counts only for generic completed groups", () => {
  const read = readMember("same", 1);
  const input = { members: [read, read], classification: classifyTool("read"), expanded: false };
  expect(groupSummaryRequirements(input)).toEqual({ readIdentity: true, outputLines: false });
  const search: GroupMemberSummary = { ...read, toolName: "grep", classification: classifyTool("grep"), capabilities: { read: undefined, mutation: undefined }, metrics: NO_SUMMARY_METRICS, outputLines: 3 };
  expect(groupSummaryRequirements({ ...input, members: [search, search] })).toEqual({ readIdentity: false, outputLines: true });
  expect(joinLine(summarize([search, search]))).toBe("▸ Searched 2 patterns (6 lines)");
  const bash = { ...search, toolName: "bash" };
  expect(groupSummaryRequirements({ ...input, members: [search, bash] })).toEqual({ readIdentity: false, outputLines: false });
  expect(joinLine(summarize([search, bash]))).toBe("▸ Searched 2 patterns");
});

it.each(["codemode", "exec"] as const)("omits the whole output-line total for composed %s in an exploration group", name => {
  const rules = { codemode: "explore", exec: "explore", diagnostic: "explore" } as const;
  const diagnostic: GroupMemberSummary = {
    toolName: "diagnostic", classification: classifyTool("diagnostic", rules),
    capabilities: { read: undefined, mutation: undefined }, metrics: NO_SUMMARY_METRICS,
    phase: "settled", isError: false, readPath: undefined, outputLines: 7, shellSession: false,
  };
  const code = { ...diagnostic, toolName: name, classification: classifyTool(name, rules), outputLines: 4, codeInvocation: name === "exec" };
  const input = { classification: diagnostic.classification, members: [code, diagnostic], expanded: false };
  expect(groupSummaryRequirements(input).outputLines).toBe(false);
  expect(joinLine(groupSummary(input))).toBe("▸ Explored 2 calls");

  const withoutCode = { ...input, members: [diagnostic, diagnostic] };
  expect(groupSummaryRequirements(withoutCode).outputLines).toBe(true);
  expect(joinLine(groupSummary(withoutCode))).toBe("▸ Explored 2 calls (14 lines)");
});
