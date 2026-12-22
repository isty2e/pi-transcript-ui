import { expect, it, vi } from "vitest";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";
import { createEditToolDefinition, createWriteToolDefinition, generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import { interpretToolSummary, type SummaryResult } from "../src/tool-summary.js";
import { countPatchChanges } from "../src/edit-delta.js";
import { displayFor } from "./fixtures/tool-display.js";
import { settledLine } from "../src/display.js";
import { styleLine } from "../src/summary-style.js";

it.each([
  ["a\n", "a\nb\nc\n", 2, 0], ["a\nb\nc\n", "a\n", 0, 2],
  ["a\nb\n", "a\nc\nd\n", 2, 1], ["same\n", "same\n", 0, 0],
  ["old", "new", 1, 1], ["same", "same\nnew", 2, 1], ["--- old\n", "+++ new\n", 1, 1],
] as const)("counts actual Pi patch payloads", (before, after, added, removed) => {
  expect(countPatchChanges(generateUnifiedPatch("file.txt", before, after))).toEqual({ added, removed });
});

it("counts separated hunks without counting headers or context", () => {
  const middle = "unchanged\n".repeat(30);
  expect(countPatchChanges(generateUnifiedPatch("file.txt", `old\n${middle}old2\n`, `new\n${middle}new2\n`))).toEqual({ added: 2, removed: 2 });
});

it.each([
  "not a patch", "--- f\n+++ f\n@@ -0 +0 @@\n-old\n+new\n",
  "--- f\n+++ f\n@@ -1,2 +1 @@\n-old\n\\ No newline at end of file\n-more\n+new\n", "--- f\n+++ f\n@@ -1,2 +1,1 @@\n-old\n+new\n",
  "--- f\n+++ f\n@@ -1 +1 @@\n-old\n", "--- f\n+++ f\n@@ -1 +1 @@\n-old\n+new\ntruncated",
  "--- f\n+++ f\n@@ -1 +1 @@\n-old\n+new\n@@ -1 +1 @@\n-old\n+new\n",
  "--- f\n+++ f\n@@ -1 +1 @@\n\\ No newline at end of file\n-old\n+new\n",
])("refuses incomplete or unsupported patches", (patch) => { expect(countPatchChanges(patch)).toBeUndefined(); });

it("requires capability and completed patch evidence; invalidates in-place patch changes", () => {
  const edit = createEditToolDefinition("/tmp").parameters, write = createWriteToolDefinition("/tmp").parameters;
  function applied(parameters: unknown, result: SummaryResult, partial = false) {
    const {metrics} = interpretToolSummary({toolName: "other", parameters, result, request: undefined,
      lifecycle: {kind: "native", phase: partial ? "running" : "settled"}});
    return metrics.applied.kind === "known" ? metrics.applied.value : undefined;
  }
  const patch = generateUnifiedPatch("f", "old\n", "new\n");
  const result = { isError: false, details: { patch } };
  expect(applied(edit, result)).toEqual({ added: 1, removed: 1 });
  expect(applied(write, result)).toEqual({ added: 1, removed: 1 });
  expect(applied(undefined, result)).toBeUndefined();
  expect(applied(edit, result, true)).toBeUndefined();
  expect(applied(edit, { ...result, isError: true })).toBeUndefined();
  expect(applied(edit, { details: { patch } })).toBeUndefined();
  expect(applied(edit, { isError: false, details: { diff: "+1 new" } })).toBeUndefined();
  result.details.patch = generateUnifiedPatch("f", "old\n", "new\nextra\n");
  expect(applied(edit, result)).toEqual({ added: 2, removed: 1 });
  expect(countPatchChanges(patch + patch)).toBeUndefined();
});

it("styles only the derived outcome, not identical text in arguments or intent", () => {
  const theme = { bold: (s: string) => s, fg: vi.fn((key: string, s: string) => `<${key}>${s}</${key}>`) };
  const display = displayFor("edit", { path: "(+2 -1).txt", edits: [] }, createEditToolDefinition("/tmp").parameters);
  const parts = settledLine({ toolName: "edit", display, outputLines: 0, isError: false, intent: "keep (+2 -1)", layout: {}, metrics: { ...NO_SUMMARY_METRICS, applied: { kind: "known", value: { added: 2, removed: 1 } } } });
  const shown = styleLine(theme, parts);
  expect(shown).toContain("(+2 -1).txt");
  expect(shown).toContain("keep (+2 -1)");
  expect(theme.fg.mock.calls).toEqual([["toolDiffAdded", "+2"], ["toolDiffRemoved", "-1"], ["thinkingText", " — keep (+2 -1)"]]);
  const error = settledLine({ toolName: "edit", display, outputLines: 0, isError: true, intent: undefined, layout: {}, metrics: { ...NO_SUMMARY_METRICS, applied: { kind: "known", value: { added: 2, removed: 1 } } } });
  theme.fg.mockClear();
  styleLine(theme, error);
  expect(theme.fg).not.toHaveBeenCalledWith("toolDiffAdded", "+2");
});
