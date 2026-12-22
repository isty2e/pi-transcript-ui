import { expect, it } from "vitest";
import { createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { displayFor } from "./fixtures/tool-display.js";
import { joinLine, settledLine } from "../src/display.js";
import { interpretToolSummary, type SummaryResult } from "../src/tool-summary.js";
import { countTextLines, observeBody, returnedOutput } from "../src/tool-metrics.js";

const write = createWriteToolDefinition("/tmp").parameters;
const patch = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n";

function measurements(args: unknown, result: SummaryResult | undefined, parameters: unknown = write, partial = false) {
  return interpretToolSummary({toolName: "fixture", request: {args, complete: true, source: "recorded"}, result, parameters,
    lifecycle: {kind: "native", phase: partial ? "running" : "settled"}}).metrics;
}

it("distinguishes a known empty Read, unavailable Read evidence and an unrelated tool", () => {
  const input = {args: {path: "f"}, result: { content: [{ type: "text", text: "" }], isError: false }};
  const read = createReadToolDefinition("/tmp").parameters;
  expect(measurements(input.args, input.result, read).read).toEqual({ kind: "known", value: { lines: 0, source: "body" } });
  const unavailable = measurements(input.args, { ...input.result, content: [{ type: "text", text: "Read image file [image/png]" }] }, read);
  expect(unavailable.read).toEqual({ kind: "unavailable" });
  expect(joinLine(settledLine({ toolName: "read", display: displayFor("read", input.args), outputLines: 0, isError: false, metrics: unavailable }))).toBe("▸ Read f");
  expect(measurements(input.args, input.result, null).read).toEqual({ kind: "not-applicable" });
});

it("retains simultaneous Write content size and applied patch evidence", () => {
  const args = { path: "f", content: "" };
  const result = { content: [{ type: "text", text: "receipt" }], isError: false, details: { patch } };
  const metrics = measurements(args, result);
  expect(metrics.read).toEqual({ kind: "not-applicable" });
  expect(metrics.submitted).toEqual({ kind: "known", value: 0 });
  expect(metrics.applied).toEqual({ kind: "known", value: { added: 1, removed: 1 } });
  expect(joinLine(settledLine({ toolName: "read", display: displayFor("read", args, write), outputLines: 1, isError: false, metrics }))).toBe("▸ Wrote f (0 lines)");
});

it.each(["partial", "failure", "missing"])("keeps submitted size but does not invent applied changes for %s evidence", state => {
  const result = state === "missing" ? undefined : { content: [], isError: state === "failure", details: { patch } };
  const metrics = measurements({ path: "f", content: "" }, result, write, state === "partial");
  expect(metrics.submitted).toEqual({kind: "known", value: 0});
  expect(metrics.applied).toEqual({ kind: "unavailable" });
});

it("reobserves changed content and patch on the same native input objects", () => {
  const args = { path: "f", content: "" };
  const result = { content: [], isError: false, details: { patch } };
  expect(measurements(args, result).submitted).toEqual({ kind: "known", value: 0 });
  args.content = "one\ntwo\n";
  result.details.patch = "not a patch";
  expect(measurements(args, result).submitted).toEqual({ kind: "known", value: 2 });
  expect(measurements(args, result).applied).toEqual({ kind: "unavailable" });
});

it("counts complete text with one LF between blocks and keeps media distinct from unavailable output", () => {
  const output = (content: unknown) => returnedOutput(observeBody({content}), countTextLines);
  const text = (value: string) => ({type: "text", text: value});
  const image = {type: "image", data: "payload", mimeType: "image/png"};
  expect(output([text("a\nb\n"), text("next")])).toEqual({kind: "text", lines: 4});
  expect(output([text("")])).toEqual({kind: "text", lines: 0});
  expect(output([text(""), text("next")])).toEqual({kind: "text", lines: 2});
  expect(output([text(""), text("")])).toEqual({kind: "text", lines: 2});
  const unreadable = {type: "text", get text(): never { throw Error("busy"); }};
  expect(output([text("start"), unreadable])).toEqual({kind: "unavailable"});
  expect(output([unreadable, image])).toEqual({kind: "image"});
  expect(output([])).toEqual({kind: "unavailable"});
  expect(output([text("caption"), image])).toEqual({kind: "image"});
  expect(output([image])).toEqual({kind: "image"});
  expect(output([{type: "image"}])).toEqual({kind: "unavailable"});
  expect(output([text("caption"), {type: "other"}])).toEqual({kind: "unavailable"});
});
