import { expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { joinLine } from "../src/display.js";
import { groupSummary, groupView, type GroupMemberSummary } from "../src/group-summary.js";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";

function member(fields: Partial<GroupMemberSummary> = {}): GroupMemberSummary {
  return {toolName: "fixture", display: null, activity: undefined, phase: "settled", status: "ok",
    reportedSuccess: true, filePath: undefined, metrics: NO_SUMMARY_METRICS, requestedPatch: undefined, shell: undefined, ...fields};
}

function readMember(path: string, lines?: number): GroupMemberSummary {
  return member({toolName: "read", display: {action: "Read", target: {kind: "path", path}},
    activity: "Read", filePath: path,
    metrics: {...NO_SUMMARY_METRICS, read: lines === undefined ? {kind: "unavailable"}
      : {kind: "known", value: {lines, source: "body"}}}});
}

type GroupOptions = Omit<Parameters<typeof groupSummary>[0], "members" | "expanded">;
const summary = (members: readonly GroupMemberSummary[], options: GroupOptions = {}) =>
  joinLine(groupSummary({members, expanded: false, ...options}));

it("projects bounded request captions only for folded Codex-like groups", () => {
  const read = readMember("/src/한글.ts", 4);
  const search = member({toolName: "grep", activity: "Search",
    display: {action: "Search", target: {kind: "query", query: "to\ndo\t\x1b[31mred\x1b[39m"}}});
  const input = {members: [search, read, member({toolName: "custom"}), read, read], expanded: false};

  const codex = groupView({...input, appearance: "codex", width: 34});
  expect(codex.preview).toEqual(['  └ Search "to do red"', "    Read /src/한글.ts", "    custom", "    … 2 more"]);
  expect(codex.preview.every(line => visibleWidth(line) <= 34)).toBe(true);
  expect(groupView({...input, appearance: "codex", width: 4}).preview).toEqual([]);
  expect(groupView({...input, appearance: "codex", expanded: true}).preview).toEqual([]);
  expect(groupView({...input, appearance: "pi"}).preview).toEqual([]);
});

it("uses the same mixed activity facts and no unscoped measurements in every appearance", () => {
  const members = [member({activity: "Search"}), readMember("a", 12), readMember("b", 8),
    member({toolName: "read", status: "error", reportedSuccess: false})];
  for (const appearance of ["pi", "codex", "claude"] as const) {
    for (const expanded of [false, true]) {
      const parts = groupSummary({members, expanded}, appearance);
      expect(joinLine(parts).slice(2)).toBe("1 search, 2 reads, 1 other tool call — 1 failed");
      expect(parts.rest.slice(parts.failure?.offset)).toBe("1 failed");
    }
  }
});

it("counts comparable successful file targets separately from read occurrences and text", () => {
  const first = readMember("a", 0), other = readMember("b", 12);
  expect(summary([first, other])).toBe("▸ Read 2 files (12 lines)");
  expect(summary([other, other])).toBe("▸ Read 1 file (2 reads, 24 lines)");
  expect(summary([first, {...other, filePath: undefined}])).toBe("▸ 2 reads (12 lines)");
  expect(summary([readMember("a"), readMember("b")])).toBe("▸ Read 2 files");
  expect(summary([first, readMember("b")])).toBe("▸ Read 2 files (0 lines from 1 read)");

  const failed = {...readMember("b"), status: "error", reportedSuccess: false} as const;
  expect(summary([first, failed])).toBe("▸ 2 reads — 1 failed (0 lines from 1 read)");
});

it("keeps pending, running and exceptional status separate, including custom phase headings", () => {
  const read = readMember("a", 4), heading = {inProgress: "Inspecting", completed: "Checked"};
  const pending = member({activity: "Read", phase: "pending", reportedSuccess: false});
  const running = {...pending, phase: "running", status: "error"} as const;
  const failed = {...pending, phase: "settled", status: "error"} as const;
  const cancelled = {...failed, status: "cancelled"} as const;
  const unknown = {...failed, status: "unknown"} as const;
  expect(summary([pending, pending], {heading})).toBe("▸ 2 reads — 2 pending");
  expect(summary([read, pending, running], {heading})).toBe("▸ Inspecting · 3 reads — 1 running, 1 pending (4 lines from 1 read)");
  expect(summary([read, failed], {heading})).toBe("▸ Checked · 2 reads — 1 failed (4 lines from 1 read)");
  expect(summary([read, failed, cancelled, unknown], {heading}))
    .toBe("▸ 4 reads — 1 failed, 1 cancelled, 1 completion unknown (4 lines from 1 read)");
});

it("names an edited file only when the requests compare and the reported changes were applied", () => {
  const edit = member({activity: "Edit", filePath: "/a/config.ts", display: {action: "Edit", target: {kind: "path", path: "config.ts"}},
    metrics: {...NO_SUMMARY_METRICS, patch: {kind: "known", value: {added: 2, removed: 1}}}});
  expect(summary([edit, edit])).toBe("▸ Edited config.ts · 2 edits (+4 -2)");
  expect(summary([edit, {...edit, filePath: undefined}])).toBe("▸ 2 edits (+4 -2)");
  expect(summary([edit, {...edit, filePath: "/b/config.ts"}])).toBe("▸ 2 edits (+4 -2)");
  expect(summary([edit, {...edit, metrics: NO_SUMMARY_METRICS}])).toBe("▸ 2 edits (partial 1/2: +2 -1)");
});

it("does not merge submitted write sizes, requested patch changes and applied changes", () => {
  const write = member({activity: "Write", metrics: {...NO_SUMMARY_METRICS, written: {kind: "known", value: 20}}});
  const patch = member({activity: "Patch", requestedPatch: {targetCount: 2, single: undefined, delta: {added: 4, removed: 1}}});
  const unknownDelta = {...patch, requestedPatch: {targetCount: 1, single: undefined, delta: undefined}};
  const edit = member({activity: "Edit", metrics: {...NO_SUMMARY_METRICS, patch: {kind: "known", value: {added: 2, removed: 1}}}});

  expect(summary([write, write])).toBe("▸ 2 writes");
  expect(summary([write, patch, edit])).toBe("▸ 1 write, 1 patch, 1 edit");
  expect(summary([patch, patch])).toBe("▸ 2 patches (4 requested targets: +8 -2)");
  expect(summary([patch, unknownDelta])).toBe("▸ 2 patches (3 requested targets)");
});

it("keeps a measurement when the same-file wording does not fit", () => {
  const path = "packages/transcript/src/presentation/config.ts";
  const edit = member({activity: "Edit", filePath: path, display: {action: "Edit", target: {kind: "path", path}},
    metrics: {...NO_SUMMARY_METRICS, patch: {kind: "known", value: {added: 2, removed: 1}}}});
  const reads = [readMember(path, 12), readMember(path, 12)];
  const edits = [edit, edit];
  const editCaption = "▸ 2 edits (+4 -2)", readCaption = "▸ 2 reads (24 lines)";

  expect(summary(edits, {width: visibleWidth(`▸ Edited ${path} · 2 edits`)})).toBe(editCaption);
  expect(summary(edits, {width: visibleWidth(editCaption)})).toBe(editCaption);
  expect(summary(reads, {width: visibleWidth(readCaption)})).toBe(readCaption);
  expect(summary(reads, {width: visibleWidth("▸ 2 reads")})).toBe("▸ 2 reads");
});

it("counts shell invocations, scripts, searches and session interactions by their own units", () => {
  const command = member({activity: "Run"});
  const started = {...command, shell: {action: "Run", command: "npm test", continuing: true}} as const;
  expect(summary([command, command])).toBe("▸ Ran 2 commands");
  expect(summary([started, started])).toBe("▸ Started 2 commands");
  expect(summary([command, started])).toBe("▸ 2 commands");
  expect(summary([command, command, member({activity: "Code"})])).toBe("▸ 2 commands, 1 script");
  expect(summary([member({activity: "Check output"}), member({activity: "Send input"})])).toBe("▸ 1 output check, 1 input submission");
  expect(summary([member({activity: "Find"}), member({activity: "Find"}), member({activity: "List"})]))
    .toBe("▸ 2 file searches, 1 listing");
});

it("drops measurements and long breakdowns before failure or count under width pressure", () => {
  const completed = readMember("a", 4);
  const failed = {...readMember("b"), status: "error", reportedSuccess: false} as const;
  const heading = {completed: "결과 확인 ".repeat(6).trim()};
  const essential = "▸ 2 reads — 1 failed";
  expect(summary([completed, failed], {heading, width: visibleWidth(essential)})).toBe(essential);

  const mixed = [completed, member({activity: "Search"}), {...failed, activity: "Find"} as const];
  const fallback = "▸ 3 tool calls — 1 failed";
  expect(summary(mixed, {width: visibleWidth(fallback)})).toBe(fallback);
  expect(summary(mixed, {width: 10})).toBe("▸ 1 failed");
  expect(summary(mixed, {width: 1})).toBe("!");
  const statusOnly = groupView({members: mixed, expanded: false, width: 10, appearance: "codex"});
  expect(joinLine(statusOnly.title)).toBe("• 1 failed");
  expect(statusOnly.preview).toEqual([]);
  for (let width = 0; width < 50; width++) {
    const row = summary(mixed, {heading, width});
    expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    if (width >= visibleWidth("1 failed")) expect(row).toContain("1 failed");
  }
});
