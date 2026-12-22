import { expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { displayFor } from "./fixtures/tool-display.js";
import { joinLine } from "../src/display.js";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { groupSummary, groupView, type GroupMemberSummary } from "../src/group-summary.js";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";
import { resolveAppearance } from "../src/transcript-appearance.js";
import { styleLine } from "../src/summary-style.js";

function member(fields: Partial<GroupMemberSummary> = {}): GroupMemberSummary {
  return {toolName: "fixture", target: {kind: "none"}, operation: undefined, phase: "settled", status: "ok",
    targets: undefined, metrics: NO_SUMMARY_METRICS, requestedChanges: undefined, shell: undefined, ...fields};
}

function readMember(path: string, lines?: number): GroupMemberSummary {
  return member({toolName: "read", operation: "read", targets: [{path, comparable: path}],
    metrics: {...NO_SUMMARY_METRICS, read: lines === undefined ? {kind: "unavailable"}
      : {kind: "known", value: {lines, source: "body"}}}});
}

const entries = (count: number) => Array.from({length: count}, (_, index) => ({path: String(index), comparable: undefined}));

type GroupOptions = Omit<Parameters<typeof groupSummary>[0], "members" | "expanded">;
const summary = (members: readonly GroupMemberSummary[], options: GroupOptions = {}) =>
  joinLine(groupSummary({members, expanded: false, ...options}, "pi", "call"));
const activity = (members: readonly GroupMemberSummary[], options: GroupOptions = {}) =>
  joinLine(groupSummary({members, expanded: false, ...options}, "pi", "activity"));

it("fits the shared path and custom heading after their delimiters", () => {
  const marks = "\u094c\u0301", path = marks + "notes.txt";
  const members = [readMember(path), readMember(path)];
  const narrow = activity(members, {width: visibleWidth(activity(members)) - 1});
  expect(narrow).toContain(".txt");

  const heading = {completed: marks + "Inspect"};
  const full = activity(members, {heading}), width = visibleWidth(full) - 1;
  expect(full).toContain(heading.completed);
  expect(visibleWidth(activity(members, {heading, width}))).toBeLessThanOrEqual(width);
});

it("projects bounded request captions only for folded Codex-like groups", () => {
  const read = readMember("/src/한글.ts", 4);
  const search = member({toolName: "grep", operation: "content-search",
    target: {kind: "query", query: "to\ndo\t\x1b[31mred\x1b[39m"}});
  const input = {members: [search, read, member({toolName: "custom"}), read, read], expanded: false};

  const codex = groupView({...input, appearance: "codex", width: 34});
  const preview = codex.preview.map(joinLine);
  expect(preview).toEqual(['  └ Searched "to do red"', "    Read /src/한글.ts", "    custom", "    … 2 more"]);
  expect(preview.every(line => visibleWidth(line) <= 34)).toBe(true);
  expect(groupView({...input, appearance: "codex", width: 4}).preview).toEqual([]);
  expect(groupView({...input, appearance: "codex", expanded: true}).preview).toEqual([]);
  expect(groupView({...input, appearance: "pi"}).preview).toEqual([]);
});

it("uses the same mixed activity facts and no unscoped measurements in every appearance", () => {
  const members = [member({operation: "content-search"}), readMember("a", 12), readMember("b", 8),
    member({toolName: "read", status: "error"})];
  for (const appearance of ["pi", "codex", "claude"] as const) {
    for (const expanded of [false, true]) {
      const parts = groupSummary({members, expanded}, appearance, "call");
      expect(joinLine(parts).slice(2)).toBe("1 search, 2 reads, 1 other tool call — 1 failed");
      expect(parts.rest.slice(parts.failure?.offset)).toBe("1 failed");
    }
  }
});

it("counts a targetless command in a mixed heading and keeps its folded caption", () => {
  const command = member({toolName: "exec_command", operation: "run", shell: {receipt: undefined, exitCode: undefined}});
  const script = member({operation: "script"});
  const members = [{...command, status: "error" as const}, script];
  expect(activity(members)).toBe("▸ Ran 1 command · Ran 1 script — 1 failed");
  expect(groupView({members, expanded: false, appearance: "codex"}).preview.map(joinLine)[0]).toBe("  └ Ran command");
  expect(activity([command, {...command, status: "unknown"}])).toBe("▸ Run 2 commands");
});

it("shares an explicit Call format across group members without changing the group count", () => {
  const members = [readMember("queued.ts"), readMember("done.ts")];
  members[0] = {...members[0]!, phase: "pending"};
  const layout = {members, expanded: false, appearance: "codex" as const};
  expect(groupView(layout).preview.map(joinLine)).toEqual(["  └ Reading queued.ts…", "    Read done.ts"]);
  const {toolRows} = resolveAppearance({messageAppearance: "codex", toolCaptionFormat: "call"});
  const group = groupView({...layout, toolRows});
  expect(joinLine(group.title)).toBe("• 2 reads (2 files)");
  expect(group.preview.map(joinLine)).toEqual(["  └ Read(queued.ts)…", "    Read(done.ts)"]);
});

it("counts comparable successful file targets separately from read occurrences and text", () => {
  const first = readMember("a", 0), other = readMember("b", 12);
  expect(summary([first, other])).toBe("▸ 2 reads (2 files, 12 lines)");
  expect(summary([other, other])).toBe("▸ 2 reads (1 file, 24 lines)");
  expect(summary([first, {...other, targets: undefined}])).toBe("▸ 2 reads (12 lines)");
  expect(summary([readMember("a"), readMember("b")])).toBe("▸ 2 reads (2 files)");
  expect(summary([first, readMember("b")])).toBe("▸ 2 reads (2 files, 0 lines from 1 read)");

  const failed = {...readMember("b"), status: "error"} as const;
  expect(summary([first, failed])).toBe("▸ 2 reads — 1 failed (0 lines from 1 read)");
});

it("keeps pending, running and exceptional status separate, including custom phase headings", () => {
  const read = readMember("a", 4), heading = {inProgress: "Inspecting", completed: "Checked"};
  const pending = member({operation: "read", phase: "pending"});
  const running = {...pending, phase: "running", status: "error"} as const;
  const failed = {...pending, phase: "settled", status: "error"} as const;
  const cancelled = {...failed, status: "cancelled"} as const;
  const unknown = {...failed, status: "unknown"} as const;
  expect(summary([pending, pending], {heading})).toBe("▸ 2 reads");
  expect(summary([read, pending, running], {heading})).toBe("▸ Inspecting · 3 reads (4 lines from 1 read)");
  expect(summary([read, failed], {heading})).toBe("▸ Checked · 2 reads — 1 failed (4 lines from 1 read)");
  expect(summary([read, failed, cancelled, unknown], {heading}))
    .toBe("▸ 4 reads — 1 failed (4 lines from 1 read)");
});

it("names a common edit target independently of applied coverage", () => {
  const edit = member({operation: "edit", targets: [{path: "config.ts", comparable: "/a/config.ts"}],
    metrics: {...NO_SUMMARY_METRICS, applied: {kind: "known", value: {added: 2, removed: 1}}}});
  expect(summary([edit, edit])).toBe("▸ 2 edit calls · config.ts (+4 -2)");
  expect(summary([edit, {...edit, targets: undefined}])).toBe("▸ 2 edit calls (+4 -2)");
  expect(summary([edit, {...edit, targets: [{path: "config.ts", comparable: "/b/config.ts"}]}])).toBe("▸ 2 edit calls · 2 files (+4 -2)");
  expect(summary([edit, {...edit, metrics: NO_SUMMARY_METRICS}])).toBe("▸ 2 edit calls · config.ts (partial 1/2: +2 -1)");
});

it("does not merge submitted write sizes, requested patch changes and applied changes", () => {
  const write = member({operation: "write", metrics: {...NO_SUMMARY_METRICS, submitted: {kind: "known", value: 20}}});
  const patch = member({operation: "edit", targets: entries(2), requestedChanges: {added: 4, removed: 1}});
  const unknownDelta = {...patch, targets: entries(1), requestedChanges: undefined};
  const edit = member({operation: "edit", metrics: {...NO_SUMMARY_METRICS, applied: {kind: "known", value: {added: 2, removed: 1}}}});

  expect(summary([write, write])).toBe("▸ 2 writes");
  expect(summary([write, patch, edit])).toBe("▸ 1 write, 2 edit calls");
  expect(summary([patch, patch])).toBe("▸ 2 edit calls (4 requested targets: +8 -2)");
  expect(summary([patch, unknownDelta])).toBe("▸ 2 edit calls (3 requested targets)");
});

it("keeps a measurement when the same-file wording does not fit", () => {
  const path = "packages/transcript/src/presentation/config.ts";
  const edit = member({operation: "edit", targets: [{path, comparable: path}],
    metrics: {...NO_SUMMARY_METRICS, applied: {kind: "known", value: {added: 2, removed: 1}}}});
  const reads = [readMember(path, 12), readMember(path, 12)];
  const edits = [edit, edit];
  const editCaption = "▸ 2 edit calls (+4 -2)", readCaption = "▸ 2 reads (24 lines)";

  expect(summary(edits, {width: visibleWidth(`▸ 2 edit calls · ${path}`)})).toBe(editCaption);
  expect(summary(edits, {width: visibleWidth(editCaption)})).toBe(editCaption);
  expect(summary(reads, {width: visibleWidth(readCaption)})).toBe(readCaption);
  expect(summary(reads, {width: visibleWidth("▸ 2 reads")})).toBe("▸ 2 reads");
});

it("counts requests separately from known web actions and keeps partial input and failure visible", () => {
  const search = {kind: "search_query", count: 1} as const;
  const requests = [
    {actions: [search], otherInput: false, query: "repeat"},
    {actions: [search, {kind: "open", count: 1} as const], otherInput: true, query: undefined},
  ].map((request, i) => member({operation: "web", status: i ? "error" : "ok",
    target: {kind: "web", request}}));
  expect(summary(requests)).toBe("▸ 2 web requests — 1 failed");
  expect(activity(requests)).toBe("▸ Browsed the web · other input + 2 searches, 1 page open — 1 failed");
  expect(activity(requests, {width: 38})).toContain("1 failed");
});

it("counts shell invocations, scripts, searches and session interactions by their own units", () => {
  const command = member({operation: "run"});
  const started = {...command, shell: {receipt: "Started", exitCode: undefined}} as const;
  expect(summary([command, command])).toBe("▸ 2 commands");
  expect(summary([started, started])).toBe("▸ 2 commands");
  expect(summary([command, started])).toBe("▸ 2 commands");
  expect(summary([command, command, member({operation: "script"})])).toBe("▸ 2 commands, 1 script");
  expect(summary([member({operation: "check-output"}), member({operation: "send-input"})])).toBe("▸ 1 output check, 1 input submission");
  expect(summary([member({operation: "path-search"}), member({operation: "path-search"}), member({operation: "list"})]))
    .toBe("▸ 2 file searches, 1 listing");
});

it("drops measurements and long breakdowns before failure or count under width pressure", () => {
  const completed = readMember("a", 4);
  const failed = {...readMember("b"), status: "error"} as const;
  const heading = {completed: "결과 확인 ".repeat(6).trim()};
  const essential = "▸ 2 reads — 1 failed";
  expect(summary([completed, failed], {heading, width: visibleWidth(essential)})).toBe(essential);

  const mixed = [completed, member({operation: "content-search"}), {...failed, operation: "path-search"} as const];
  const fallback = "▸ 3 tool calls — 1 failed";
  expect(summary(mixed, {width: visibleWidth(fallback)})).toBe(fallback);
  expect(summary(mixed, {width: 10})).toBe("▸ 1 failed");
  expect(summary(mixed, {width: 1})).toBe("!");
  const {toolRows} = resolveAppearance({toolCaptionFormat: "call"});
  const statusOnly = groupView({members: mixed, expanded: false, width: 10, appearance: "codex", toolRows});
  expect(joinLine(statusOnly.title)).toBe("• 1 failed");
  expect(statusOnly.preview).toEqual([]);
  for (let width = 0; width < 50; width++) {
    const row = summary(mixed, {heading, width});
    expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    if (width >= visibleWidth("1 failed")) expect(row).toContain("1 failed");
  }
});

const delta = (added: number, removed: number) => ({...NO_SUMMARY_METRICS,
  applied: {kind: "known", value: {added, removed}}} as const);

function fileMutation(action: "Edit" | "Write", path: string, metrics = NO_SUMMARY_METRICS) {
  return member({operation: action === "Edit" ? "edit" : "write", targets: [{path, comparable: path}], metrics});
}

it("uses file evidence independently of a measured delta and falls back to calls for uncomparable paths", () => {
  const a = fileMutation("Edit", "config.ts", delta(2, 1));
  const b = fileMutation("Edit", "other.ts", delta(2, 1));
  expect(activity([a, a])).toBe("▸ Edited config.ts (+4 -2)");
  expect(activity([a, b])).toBe("▸ Edited 2 files (+4 -2)");
  expect(activity([a, {...a, metrics: NO_SUMMARY_METRICS}])).toBe("▸ Edited config.ts (partial 1/2: +2 -1)");
  expect(activity([a, {...a, targets: undefined}])).toBe("▸ Edited (2 calls; +4 -2)");

  const read = readMember("config.ts", 12);
  expect(activity([read, read])).toBe("▸ Read config.ts (24 lines)");
  expect(activity([read, {...read, targets: [{path: "other.ts", comparable: "other.ts"}]}])).toBe("▸ Read 2 files (24 lines)");
  expect(activity([read, {...read, targets: undefined}])).toBe("▸ Read (2 calls; 24 lines)");
});

it("combines edit wording but never combines requested and applied changes", () => {
  const patch = member({operation: "edit", targets: entries(1), requestedChanges: {added: 3, removed: 3}});
  const edit = fileMutation("Edit", "config.ts", delta(2, 1));
  const write = fileMutation("Write", "notes.md");
  expect(activity([patch, patch])).toBe("▸ Edited (2 calls; requested +6 -6)");
  expect(activity([patch, {...patch, targets: entries(2), requestedChanges: undefined}]))
    .toBe("▸ Edited (2 calls; 3 requested targets)");
  expect(activity([write, patch, edit])).toBe("▸ Wrote notes.md · Edited (2 calls; partial 1/2: +2 -1)");
  expect(activity([patch, member({operation: "edit"})])).toBe("▸ Edited (2 calls)");
});

it("uses each action's phase, keeping cancellation and unknown completion quiet", () => {
  const read = readMember("a", 10), other = readMember("b", 12);
  const search = member({operation: "content-search", phase: "pending", status: "running",
    target: {kind: "query", query: "TODO"}});
  const edit = fileMutation("Edit", "config.ts");
  const pending = member({operation: "edit", phase: "pending", status: "running"});
  expect(activity([read, other, search, member()])).toBe('▸ Read 2 files (22 lines) · Searching "TODO" · 1 other tool call');
  expect(activity([edit, pending])).toBe("▸ Editing (2 calls)");
  expect(activity([edit, {...pending, phase: "settled", status: "error"}])).toBe("▸ Edited (2 calls) — 1 failed");
  for (const status of ["cancelled", "unknown"] as const) {
    expect(activity([edit, {...pending, phase: "settled", status}])).toBe("▸ Edit (2 calls)");
  }

  const heading = {inProgress: "Inspecting", completed: "Checked"};
  expect(activity([search, search], {heading})).not.toContain("Inspecting");
  expect(activity([read, {...search, phase: "running"}], {heading})).toMatch(/^▸ Inspecting · Read/);
  expect(activity([edit, edit], {heading})).toBe("▸ Checked · Edited config.ts");
});

it("distinguishes a confirmed continuing launch and describes code requests before results", () => {
  const run = (command: string) => member({operation: "run", target: displayFor("bash", {command})!.target});
  let requests = 0, reports = 0;
  const launch = (isError: boolean) => interpretToolSummary({
    toolName: "exec_command", parameters: {type: "object", properties: {cmd: {type: "string"}}, required: ["cmd"]},
    request: {args: {get cmd() { ++requests; return "npm run dev"; }}, source: "recorded", complete: true},
    lifecycle: {kind: "native", phase: "settled"},
    result: {isError, get details() { ++reports; return {output: "", wall_time_seconds: 0, chunk_id: "c", session_id: 12}; }},
  });
  const started = launch(false), failed = launch(true);
  expect(joinLine(toolSummaryLine(started))).toBe("▸ Started npm run dev");
  expect(activity([run("npm test"), started])).toBe("▸ Ran npm test · Started npm run dev");
  expect(activity([started, failed]))
    .toBe("▸ Started npm run dev · Ran npm run dev — 1 failed");
  expect({requests, reports}).toEqual({requests: 2, reports: 2});
  const code = member({operation: "script", phase: "pending", status: "running"});
  expect(activity([code, code])).toBe("▸ Running 2 scripts");
});

it("fits activity before measurements and keeps each measure and the failure colored in place", () => {
  const path = "설정🧪.ts";
  const edit = fileMutation("Edit", path, delta(2, 1));
  const write = fileMutation("Write", "notes.md", delta(1, 0));
  const other = member({status: "error"});
  const pathOnly = `▸ Edited ${path}`;
  expect(activity([edit, edit], {width: visibleWidth(pathOnly)})).toBe(pathOnly);
  expect(activity([edit, edit], {width: visibleWidth("▸ Edited")})).toBe("▸ Edited");
  expect(activity([edit, edit], {width: 0})).toBe("");
  const members = [edit, edit, write, other];
  const parts = groupSummary({members, expanded: false});
  const painted = styleLine({bold: text => text, fg: (kind, text) => `<${kind}>${text}</${kind}>`}, parts);
  expect(painted).toBe(`▸ Edited ${path} (<toolDiffAdded>+4</toolDiffAdded> <toolDiffRemoved>-2</toolDiffRemoved>) · Wrote notes.md (<toolDiffAdded>+1</toolDiffAdded> <toolDiffRemoved>-0</toolDiffRemoved>) · 1 other tool call — <error>1 failed</error>`);
  for (let width = 0; width < 100; width++) {
    const caption = activity(members, {width});
    expect(visibleWidth(caption)).toBeLessThanOrEqual(width);
    if (width >= visibleWidth("1 failed")) expect(caption).toContain("1 failed");
  }
});

it("counts paths, not calls or entries, and rechecks repeats when the set changes", () => {
  const edit = (...paths: string[]) => member({operation: "edit", targets: paths.map(path => ({path, comparable: "/root/" + path}))});
  const ab = edit("a", "b"), ac = edit("a", "c");
  expect(summary([ab, ac])).toBe("▸ 2 edit calls · 3 files");
  expect(activity([ab, ac])).toBe("▸ Edited 3 files");
  expect(activity([ab, {...ac, targets: entries(2)}])).toBe("▸ Edited (2 calls; 4 requested targets)");
  expect(activity([ab, edit("b")])).toBe("▸ Edited 2 files");
  expect(activity([ac, edit("b")])).toBe("▸ Edited 3 files");
  expect(activity([edit("a", "a"), edit("a")])).toBe("▸ Edited a");
  const move = member({operation: "edit", targets: [{path: "a", comparable: "/root/a", moveTo: "b", destination: "/root/b"}]});
  expect(activity([move, move])).toBe("▸ Edited a → b");
  expect(activity([move, edit("a")])).toBe("▸ Edited (2 calls)");
});

it.each(["read", "write", "edit"] as const)("requires progress or success for a %s file count, never for a target name", operation => {
  const first = member({operation, targets: [{path: "a", comparable: "/a"}]});
  const second = {...first, targets: [{path: "b", comparable: "/b"}]};
  expect(activity([first, second])).toContain("2 files");
  for (const phase of ["running", "pending"] as const) {
    expect(activity([first, {...second, phase, status: "running"}])).toContain("2 files");
  }
  for (const status of ["unknown", "cancelled", "error"] as const) {
    const other = {...second, status};
    expect(activity([first, other])).not.toContain("2 files");
    expect(activity([first, {...first, status}])).toMatch(/ a( |$)/);
  }
  expect(activity([first, {...second, phase: "unconfirmed", status: "unknown"}])).not.toContain("2 files");
});

it("never gates an applied subtotal on a sibling request or loses its qualifier to fitting", () => {
  const a = {...fileMutation("Edit", "x", delta(2, 1)), requestedChanges: {added:1, removed:1}};
  const b = {...fileMutation("Edit", "y"), requestedChanges: {added:5, removed:2}};
  for (const format of [activity, summary]) {
    for (const other of [b, {...b, requestedChanges: undefined}, {...b, status: "error" as const}]) {
      const group = [a, other];
      const subtotal = "partial 1/2: +2 -1";
      expect(format(group)).toContain(subtotal);
      for (let width = 12; width <= visibleWidth(format(group)); width++) {
        const text = format(group, {width});
        if (text.includes("+2")) expect(text).toContain(subtotal);
        expect(text).not.toContain("requested");
      }
    }
    expect(format([a, {...b, metrics: delta(0, 0)}])).toContain("(+2 -1)");
    const unmeasured = {...a, metrics: NO_SUMMARY_METRICS};
    expect(format([unmeasured, b])).toContain("requested +6 -3");
    expect(format([unmeasured, {...b, requestedChanges: undefined}])).not.toContain("+6");
  }
  expect(activity([a, b, fileMutation("Write", "z")])).toContain("partial 1/2: +2 -1");
  expect(summary([a, b, fileMutation("Write", "z")])).not.toContain("+2");
});

it("names a single Read without a base and preserves lines when a second path is not comparable", () => {
  const read = readMember("notes.md", 1), other = readMember("other.md", 1);
  const relative = {...read, targets: [{path: "notes.md", comparable: undefined}]};
  const search = member({operation: "content-search"});
  expect(activity([relative, search])).toContain("Read notes.md");
  for (const format of [activity, summary]) {
    expect(format([read, other])).toContain("2 files");
    expect(format([read, other])).toContain("2 lines");
    expect(format([relative, other])).not.toContain("2 files");
    expect(format([relative, other])).toContain("2 lines");
  }
});

it("counts a web call with lost actions without turning a sibling's search into an exact total", () => {
  const action = member({operation: "web", target: {kind: "web", request: {
    actions: [{kind: "search_query", count:1}], otherInput: false, query: "q"}}});
  const group = [action, member({operation: "web"})];
  expect(summary(group)).toContain("2 web requests");
  expect(activity(group)).toContain("at least 1 search");
  expect(activity(group)).not.toContain("other input");
});
