import { expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { codemodeSummary, summarizeActivity } from "../src/codemode/summary.js";
import { activityRecords } from "../src/codemode/model.js";
import { codemodeLine, joinLine } from "../src/display.js";

const summarize = (calls: unknown, isPartial = false) => codemodeSummary({
  toolName: "codemode", args: { code: "" }, result: { details: { calls } }, phase: isPartial ? "running" : "settled",
})!;

it("counts every observation without interpreting tool names alone", () => {
  const calls = Array.from({ length: 1000 }, (_, index) => ({ name: ["read", "bash", "models.classify", "edit"][index % 4],
    status: ["ok", "running", "error", "cancelled"][index % 4] }));
  const before = structuredClone(calls);
  const summary = summarize(calls, true);
  expect(summary.calls).toEqual({ total: 1000, running: 250, errors: 250, cancelled: 250,
    kinds: new Map([[undefined, 1000]]) });
  expect(calls).toEqual(before);
});

it("reports unconfirmed final activity as unknown, unless a matched terminal receipt confirms it", () => {
  const records = activityRecords([{id: "p/1", name: "read", status: "running"}, {id: "p/2", name: "read", status: "running"}])!;
  const final = summarizeActivity(records, "settled");
  expect(final.calls).toMatchObject({running: 0, completionUnknown: 2, errors: 0});
  expect(joinLine(codemodeLine({summary: final, isError: false}))).toBe("▸ Ran code · 2 recorded calls");
  expect(summarizeActivity(records, "settled", record => ({activity: undefined, verdict: record.ordinal ? "error" : "ok"})).calls)
    .toMatchObject({running: 0, errors: 1});
  expect(records.map(record => record.status)).toEqual(["running", "running"]);
});

it.each([undefined, null, false, {}, [null], [{}], [{ name: "read", status: "done" }],
  [{ name: "read", status: "ok" }, { name: "", status: "error" }]].map(calls => ({ calls })))("refuses an unusable whole calls list: $calls", ({ calls }) => {
  const summary = summarize(calls);
  expect(summary.calls).toBeUndefined();
  expect(joinLine(codemodeLine({ summary, isError: false, durationMs: 42 }))).toBe("▸ Ran code (0.0s)");
});

it.each([null, undefined, {}, { code: null }, { code: 42 }, "tools.read({})"])("requires a native normalized code input: %j", args => {
  expect(codemodeSummary({ toolName: "codemode", args, result: { details: { calls: [] } }, phase: "settled" })).toBeUndefined();
});

it("distinguishes a fixed program from an absent or incompatible declaration", () => {
  const input = {toolName: "codemode", phase: "settled", args: {code: "return 1"}, result: {details: {calls: []}}} as const;
  const fixed = {type: "object", required: ["code"], properties: {code: {type: "string"}}};
  const selectable = {...fixed, properties: {...fixed.properties, dry_run: {type: "boolean"}}};

  expect(codemodeSummary({...input, parameters: fixed, args: undefined})?.calls?.total).toBe(0);
  expect(codemodeSummary({...input, parameters: selectable})).toBeUndefined();
  expect(codemodeSummary({...input, parameters: null})).toBeUndefined();
  expect(codemodeSummary({...input, complete: false})).toBeUndefined();
  expect(codemodeSummary({...input, args: {...input.args, cell_id: "earlier"}})).toBeUndefined();
});

it("does not recognize another tool from a code field or matching result text", () => {
  expect(codemodeSummary({ toolName: "other", args: { code: "return 1" },
    result: { details: { calls: [] } }, phase: "settled" })).toBeUndefined();
  const summary = codemodeSummary({ toolName: "codemode", args: { code: "return tools.never_called({});" },
    result: { content: [{ type: "text", text: "Script completed\nNo tool calls were made." }] }, phase: "settled" })!;
  expect(summary.calls).toBeUndefined();
  expect(joinLine(codemodeLine({ summary, isError: true }))).toBe("▸ Ran code");
});

it("retains child failure and purpose without echoing unclassified raw tool names", () => {
  const summary = summarize([{ name: "\u001b[31mread\u001b[0m\n\u0007", status: "ok" },
    { name: "very_long_".repeat(30), status: "ok" }, { name: "models.classify", status: "ok" },
    { name: "omitted", status: "error" }], true);
  const line = joinLine(codemodeLine({ summary, isError: false, durationMs: 42, intent: "Check actual activity" }));
  expect(line).not.toContain("\u001b[31m");
  expect(stripTerminalSequences(line)).not.toMatch(/[\r\n\u0007]/);
  expect(line).not.toContain("omitted");
  expect(line).not.toContain("0.0s");
  expect(line).toContain("4 recorded calls so far — 1 child failed");
  expect(line).toContain(" — Check actual activity…");
  expect(line).not.toContain("→");
  expect(visibleWidth(line)).toBeLessThanOrEqual(120);
});

it("keeps typed activities, incomplete evidence, and parent failure separate under width pressure", () => {
  const records = activityRecords([{name: "file", status: "ok"}, {name: "shell", status: "error"},
    {name: "file", status: "ok"}])!;
  const summary = summarizeActivity(records, "settled", record => ({activity: record.ordinal === 1 ? "Run" : "Read", verdict: undefined}));
  const render = (width: number, isError = false, incomplete = false) =>
    joinLine(codemodeLine({summary: {...summary, incomplete}, isError, layout: {width}}));

  expect(render(120)).toBe("▸ Ran code · 2 reads, 1 command — 1 child failed");
  expect(codemodeLine({summary, isError: true}).accent).toEqual({kind: "failed-summary"});
  expect(codemodeLine({summary, isError: false}).accent).toBeUndefined();
  expect(render(120, false, true)).toBe("▸ Ran code · 3 recorded calls — 1 child failed");
  const brief = "▸ Ran code · 3 calls — 1 child failed";
  expect(render(visibleWidth(brief))).toBe(brief);
  expect(render(30)).toBe("▸ Ran code — 1 child failed");
  expect(joinLine(codemodeLine({summary: summarize([]), isError: false}))).toBe("▸ Ran code · no tool calls");
});
