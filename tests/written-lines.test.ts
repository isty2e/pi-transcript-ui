import { expect, it } from "vitest";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { joinLine } from "../src/display.js";
import { submittedSize } from "../src/file-mutation.js";

it.each([["", 0], ["one", 1], ["one\n", 1], ["\n", 1], ["a\n\nb", 3], ["a\r\nb\r\n", 2]])("counts written content %j as %i lines", (content, expected) => {
  expect(submittedSize(content)).toBe(expected);
});

it("keeps the submitted size independent of closure, acknowledgement, body and path", () => {
  const parameters = createWriteToolDefinition("/tmp").parameters;
  const args = {path: "file", content: "a\n".repeat(42)};
  const line = (status: "ok" | "error" | "unknown" | "running", body = false) => {
    const call = interpretToolSummary({parameters, toolName: "read", request: {args, complete: true, source: "live"},
      result: body ? {isError: status === "error", content: [{type: "text", text: "receipt"}]} : undefined,
      lifecycle: {kind: "native", phase: status === "running" ? "running" : "settled", status}});
    expect(call.metrics.submitted).toEqual({kind: "known", value: args.content ? 42 : 0});
    return joinLine(toolSummaryLine(call));
  };
  expect(line("ok", true)).toContain("Wrote file (42 lines)");
  expect(line("ok")).toContain("Wrote file (42 lines)");
  expect(line("unknown")).toContain("Write file (requested 42 lines)");
  expect(line("running")).not.toContain("42 lines");
  expect(line("error", true)).not.toContain("42 lines");
  args.content = "";
  expect(line("ok")).toContain("Wrote file (0 lines)");
  args.path = "";
  expect(line("unknown")).toContain("(requested 0 lines)");
});
