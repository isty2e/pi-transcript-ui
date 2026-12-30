import { expect, it } from "vitest";
import { adjacentRuns, GROUP_BARRIER } from "../src/adjacent-runs.js";
import type { KnownToolOperation } from "../src/classify.js";
import { groupingPolicy, retainedCodeRole, type GroupingSettings } from "../src/grouping-policy.js";
import { defaultSettings, parseSettings } from "../src/settings.js";

it("uses the first name or operation match and keeps different rules separate", () => {
  const {grouping} = defaultSettings();
  const exact = {matchAny: {tools: ["write", "bash"], operations: ["edit"]}} as const;
  const broad = {matchAny: {operations: ["file-change"]}} as const;
  const {select: first} = groupingPolicy({...grouping, rules: [exact, broad]});
  const {select: second} = groupingPolicy({...grouping, rules: [broad, exact]});

  const sequence = [["write", "write"], ["apply_patch", "edit"], ["bash", "run"], ["remote_writer", "write"]] as const;
  expect([...adjacentRuns(sequence, ([name, operation]) => first(name, operation))].map(run => run.members.length)).toEqual([3, 1]);
  expect([...adjacentRuns(sequence, ([name, operation]) => second(name, operation))].map(run => run.members.length)).toEqual([2, 1, 1]);
  expect(first("apply_patch", "edit")).toBe(first("edit", "edit"));
  expect(first("remote_writer", "write")).not.toBe(first("write", "write"));
  expect(second("write", undefined)).toBe(second("bash", "run"));
  expect(second("edit", "edit")).not.toBe(second("edit", undefined));
});

it.each(["related", "same-operation"] as const)("keeps Edit calls in their named families until a rule joins them under %s", style => {
  const {grouping} = defaultSettings();
  const edits = ["read", "edit", "apply_patch", "custom_edit"];
  const runs = (settings: GroupingSettings) => {
    const {select} = groupingPolicy(settings);
    return [...adjacentRuns(edits, name => select(name, "edit"))].map(run => run.members);
  };
  expect(runs({...grouping, style})).toEqual([["read"], ["edit", "apply_patch", "custom_edit"]]);

  const removed = {...grouping, style, mutation: ["write"]};
  expect(runs(removed)).toEqual([["read"], ["apply_patch", "custom_edit"]]);
  const explicit: GroupingSettings = {...removed, rules: [{matchAny: {operations: ["edit"]}}]};
  expect(runs(explicit)).toEqual([edits]);
  expect(runs({...explicit, standalone: ["edit"]})).toEqual([["read"], ["apply_patch", "custom_edit"]]);
  expect(runs({...explicit, style: "none"})).toEqual([]);
});

it.each([false, true])("gives the first overlapping Edit rule its own heading (reversed: %s)", reversed => {
  const settings = defaultSettings();
  const rules = [
    {matchAny: {operations: ["patch"]}, heading: {completed: "Patched"}},
    {matchAny: {operations: ["edit"]}, heading: {completed: "Edited"}},
  ];
  if (reversed) rules.reverse();
  const {grouping} = parseSettings({...settings, grouping: {...settings.grouping, style: "rules-only", rules}});
  const policy = groupingPolicy(grouping);
  for (const name of ["edit", "apply_patch", "read"]) {
    const key = policy.select(name, "edit");
    expect(key === GROUP_BARRIER ? undefined : policy.headings?.get(key)?.completed).toBe(reversed ? "Edited" : "Patched");
  }
  expect(policy.select("apply_patch", undefined)).toBe(GROUP_BARRIER);
});

it("matches an exact apply_patch name independently of the identified operation", () => {
  const settings = defaultSettings();
  const rules = [{matchAny: {tools: ["apply_patch"]}}, {matchAny: {operations: ["patch"]}}];
  const {grouping} = parseSettings({...settings, grouping: {...settings.grouping, style: "rules-only", rules}});
  const {select} = groupingPolicy(grouping);
  const exact = select("apply_patch", undefined), edit = select("edit", "edit");
  expect(exact).not.toBe(GROUP_BARRIER);
  expect(edit).not.toBe(GROUP_BARRIER);
  expect(edit).not.toBe(exact);
  expect(select("apply_patch", "read")).toBe(exact);
  expect(select("apply_patch", "edit")).toBe(exact);
  expect(select("custom_edit", "edit")).toBe(edit);
  expect(select("APPLY_PATCH", undefined)).toBe(GROUP_BARRIER);
});

it("separates standalone vetoes from removal from a default list", () => {
  const defaults = defaultSettings();
  const grouping = {
    ...defaults.grouping,
    mutation: [],
    standalone: ["edit"],
    rules: [{matchAny: {tools: ["edit", "write"], operations: ["file-change"]}}],
  };
  const parsed = parseSettings({...defaults, grouping});
  const {select: role} = groupingPolicy(parsed.grouping);
  expect(role("edit", "edit")).toBe(GROUP_BARRIER);
  expect(role("write", "write")).not.toBe(GROUP_BARRIER);
  expect(groupingPolicy({...parsed.grouping, rules: []}).select("write", "write")).toBe(GROUP_BARRIER);
});

it("narrows only the known operations within eligible legacy families", () => {
  const {grouping} = defaultSettings();
  const {select: related} = groupingPolicy(grouping);
  const {select: same} = groupingPolicy({...grouping, style: "same-operation"});
  const calls: readonly (readonly [string, KnownToolOperation | undefined])[] = [
    ["read", "read"], ["read", "read"], ["grep", "content-search"], ["grep", "content-search"],
    ["find", "path-search"], ["ls", "list"], ["web_run", "web"], ["web_run", "web"],
    ["web_run", undefined], ["write", undefined], ["bash", "run"],
  ];
  expect([...adjacentRuns(calls, ([n, op]) => related(n, op))].map(run => run.members.length)).toEqual([6, 2, 1, 1]);
  expect([...adjacentRuns(calls, ([n, op]) => same(n, op))].map(run => run.members.length)).toEqual([2, 2, 1, 1, 2, 1]);

  const names = {matchAny: {tools: ["bash"]}};
  const {select: rulesOnly} = groupingPolicy({...grouping, style: "rules-only", rules: [names]});
  expect(rulesOnly("bash", "run")).not.toBe(GROUP_BARRIER);
  expect(rulesOnly("read", "read")).toBe(GROUP_BARRIER);
});

it("groups verified launches together only under the related default, with the usual overrides", () => {
  const {grouping} = defaultSettings();
  const related = groupingPolicy(grouping);
  expect(related.select("bash", "run")).toBe(related.select("codemode", "script"));
  expect(related.select("exec", undefined)).toBe(GROUP_BARRIER);
  for (const operation of [undefined, "check-output", "send-input", "request-stop"] as const) {
    expect(related.select("write_stdin", operation)).toBe(GROUP_BARRIER);
  }

  const same = groupingPolicy({...grouping, style: "same-operation"});
  expect(same.select("bash", "run")).not.toBe(same.select("codemode", "script"));
  expect(retainedCodeRole(related.select("codemode", "script"), false)).toBe(GROUP_BARRIER);
  expect(retainedCodeRole(same.select("codemode", "script"), false)).toBe(GROUP_BARRIER);

  const named = [{matchAny: {tools: ["codemode", "bash"]}}];
  const explicit = groupingPolicy({...grouping, rules: named});
  const code = explicit.select("codemode", "script");
  expect(retainedCodeRole(code, false)).toBe(explicit.select("bash", "run"));
  expect(retainedCodeRole(code, true)).toBe(GROUP_BARRIER);
  const excluded = groupingPolicy({...grouping, standalone: ["codemode"], rules: named});
  expect(excluded.select("codemode", "script")).toBe(GROUP_BARRIER);
  expect(excluded.select("bash", "run")).not.toBe(related.select("bash", "run"));
  expect(groupingPolicy({...grouping, style: "none", rules: named}).select("bash", "run")).toBe(GROUP_BARRIER);
});
