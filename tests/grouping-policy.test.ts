import { expect, it } from "vitest";
import { adjacentRuns, GROUP_BARRIER } from "../src/adjacent-runs.js";
import type { KnownToolOperation } from "../src/classify.js";
import { groupingPolicy, retainedCodeRole } from "../src/grouping-policy.js";
import { defaultSettings, parseSettings } from "../src/settings.js";

it("uses the first name or operation match and keeps different rules separate", () => {
  const {grouping} = defaultSettings();
  const exact = {matchAny: {tools: ["write", "bash"], operations: ["patch"]}} as const;
  const broad = {matchAny: {operations: ["file-change"]}} as const;
  const {select: first} = groupingPolicy({...grouping, rules: [exact, broad]});
  const {select: second} = groupingPolicy({...grouping, rules: [broad, exact]});

  const sequence = [["write", "write"], ["patch_tool", "patch"], ["bash", "run"], ["edit", "edit"]] as const;
  expect([...adjacentRuns(sequence, ([name, operation]) => first(name, operation))].map(run => run.members.length)).toEqual([3, 1]);
  expect([...adjacentRuns(sequence, ([name, operation]) => second(name, operation))].map(run => run.members.length)).toEqual([2, 1, 1]);
  expect(first("remote_writer", "write")).toBe(first("edit", "edit"));
  expect(first("remote_writer", "write")).not.toBe(first("write", "write"));
  expect(second("write", undefined)).toBe(second("bash", "run"));
  expect(second("edit", "edit")).not.toBe(second("edit", undefined));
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
  expect(related.select("write_stdin", undefined)).toBe(GROUP_BARRIER);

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
