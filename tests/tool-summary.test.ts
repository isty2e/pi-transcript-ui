import { expect, it } from "vitest";
import { createReadTool, createWriteTool, createEditTool } from "@earendil-works/pi-coding-agent";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { argumentPreview } from "../src/codemode/argument-preview.js";
import { fileReadFor } from "../src/read-body.js";
import { fileMutationFor } from "../src/file-mutation.js";
import { joinLine } from "../src/display.js";
import { resolveAppearance, type AppearancePreset } from "../src/transcript-appearance.js";
import { styleLine } from "../src/summary-style.js";

type Input = Parameters<typeof interpretToolSummary>[0];
const schemas = {read: createReadTool("/tmp").parameters, write: createWriteTool("/tmp").parameters, edit: createEditTool("/tmp").parameters};
function summarize(toolName: keyof typeof schemas, args: unknown, change: Partial<Input> = {}) {
  const parameters = schemas[toolName], mutation = fileMutationFor(parameters), read = fileReadFor(parameters);
  return interpretToolSummary({toolName, request: {args, complete: true, source: "recorded"}, result: undefined,
    lifecycle: {kind: "activity", status: "ok", parentFinal: true}, parameters,
    capabilities: {mutation, read, patch: undefined}, ...change});
}
const line = (summary: ReturnType<typeof summarize>) => joinLine(toolSummaryLine(summary));

const styled = (summary: ReturnType<typeof summarize>, toolRowStyle: AppearancePreset = "claude") => styleLine({
  bold: text => text,
  fg: (kind, text) => `<${kind}>${text}</${kind}>`,
}, toolSummaryLine(summary, {layout: {toolRow: {...resolveAppearance({toolRowStyle}).toolRows, expanded: false}}}));

it("marks reported individual success, not an unfinished or aggregate Code outcome", () => {
  const path = {path: "src/main.ts"};
  expect(styled(summarize("read", path, {lifecycle: {kind: "native", phase: "settled"}, result: {isError: false}})))
    .toContain("<success>⏺</success> Read(src/main.ts)");
  expect(styled(summarize("read", path))).toContain("<success>⏺</success> Read(src/main.ts)");
  expect(styled(summarize("read", path, {lifecycle: {kind: "native", phase: "settled"}}))).not.toContain("<success>");
  for (const status of ["running", "cancelled"] as const) {
    const row = styled(summarize("read", path, {lifecycle: {kind: "activity", status, parentFinal: true}}));
    expect(row).not.toContain("<success>");
    expect(row).toBe("<thinkingText>⏺</thinkingText> Read(src/main.ts)");
  }

  const code = summarize("read", {}, {
    toolName: "codemode", result: {isError: false}, lifecycle: {kind: "native", phase: "settled"},
    code: {activity: {phase: "settled", calls: undefined, incomplete: true}, outcome: {isError: false, durationMs: undefined}},
  });
  expect(styled(code)).toBe("⏺ Code");
});

it.each([
  {style: "codex", marker: "•", action: "Ran git status"},
  {style: "claude", marker: "⏺", action: "exec_command(git status)"},
] as const)("$style keeps shell transport success separate from an evidenced zero exit", ({style, marker, action}) => {
  const parameters = {type: "object", properties: {cmd: {type: "string"}}, required: ["cmd"]};
  const render = (exitCode: number | undefined, recognized = true, isError = false) => styled(summarize("read", {cmd: "git status"}, {
    toolName: "exec_command", lifecycle: {kind: "native", phase: "settled"},
    capabilities: {read: undefined, mutation: undefined, patch: undefined}, parameters: recognized ? parameters : undefined,
    result: {details: {chunkId: "fixture", wallTimeSeconds: 0.1, exitCode}, isError},
  }), style);

  expect(render(0)).toBe(`<success>${marker}</success> ${action} (exit 0)`);
  expect(render(7)).toBe(`${marker} ${action} (exit 7)`);
  expect(render(undefined)).toBe(`${marker} ${action}`);
  expect(render(0, false)).not.toMatch(/<success>|<error>/);
  const failure = render(0, true, true);
  expect(failure).toContain(`<error>${marker}</error>`);
  expect(failure.replace(/<\/?error>/g, "")).toBe(`${marker} ${action} (exit 0)`);
});

it("keeps a known Code duration, otherwise uses only a final observation of the same call", () => {
  const verdict = (phase: "settled" | "running", durationMs: number | undefined) => summarize("read", {}, {
    toolName: "codemode", capabilities: {read: undefined, mutation: undefined}, result: {durationMs: 1400, isError: false},
    lifecycle: {kind: "native", phase},
    code: {activity: {phase: "settled", calls: undefined}, outcome: {isError: false, durationMs}},
  });
  expect(line(verdict("settled", 0))).toBe("▸ Ran code (0.0s)");
  expect(line(verdict("settled", undefined))).toBe("▸ Ran code (1.4s)");
  expect(line(verdict("running", undefined))).toBe("▸ Ran code");
});

it("uses identical request meaning for direct, retained and complete-preview facts", () => {
  const args = {path: "/tmp/a.ts", offset: 3, limit: 2};
  const direct = summarize("read", args, {request: {args, complete: true, source: "live"}, lifecycle: {kind: "native", phase: "settled"}});
  const saved = summarize("read", args);
  const preview = summarize("read", args, {request: argumentPreview(JSON.stringify(args))});
  expect(line(direct)).toBe(line(saved)); expect(line(preview)).toBe(line(saved));
  expect(line(saved)).toContain("Read /tmp/a.ts (requested lines 3–4)");
  expect(saved.metrics.read.kind).toBe("unavailable");
});

it("does not turn an absent read result into zero or replace a supplied unknown/error result with a request extent", () => {
  const args = {path: "/tmp/a.ts", limit: 2};
  expect(line(summarize("read", args))).toContain("requested lines 1–2");
  const zero = summarize("read", args, {result: {content: [{type: "text", text: ""}], isError: false}});
  expect(zero.metrics.read.kind).toBe("known"); expect(line(zero)).toContain("(0 lines)");
  expect(line(summarize("read", args, {result: {content: [{type: "image", data: "image", mimeType: "image/png"}], isError: false}}))).toContain("(image)");
  const error = summarize("read", args, {result: {content: [{type: "text", text: "failure"}], isError: true}});
  expect(line(error)).toBe("▸ Read /tmp/a.ts");
  expect(styled(error)).toContain("<error>⏺</error>");
});

it("retains a target despite unusable extent fields, and applies defaults only to complete requests", () => {
  expect(line(summarize("read", {path: "/tmp/a.ts", limit: -2}))).toBe("▸ Read /tmp/a.ts");
  expect(line(summarize("read", {}, {request: argumentPreview('{"path":"/tmp/a.ts","limit":2,...')})))
    .toContain("requested up to 2 lines");
  expect(line(summarize("read", {}, {request: argumentPreview('{"limit":2,"path":"unfinished...')})))
    .toBe("▸ Read (requested up to 2 lines)");
  expect(line(summarize("read", {path: "/tmp/a.ts", limit: 0}))).toContain("requested 0 lines");
  expect(line(summarize("read", {path: "/tmp/a.ts", offset: Number.MAX_SAFE_INTEGER, limit: 3})))
    .not.toContain("requested lines");
  expect(line(summarize("read", {path: "/tmp/a.ts", limit: 4}, {lifecycle: {kind: "native", phase: "running"}}))).not.toContain("requested");
});

it("labels supplied write size as requested, not measured output or a patch, and keeps incomplete edit targets", () => {
  const write = summarize("write", {path: "/tmp/a.ts", content: "a\nb\n"});
  expect(line(write)).toContain("Wrote /tmp/a.ts (requested 2 lines)");
  expect(write.metrics.written.kind).toBe("unavailable"); expect(write.metrics.patch.kind).not.toBe("known");
  expect(line(summarize("write", {path: "/tmp/a.ts", content: ""}))).toContain("requested 0 lines");
  expect(line(summarize("edit", {path: "/tmp/a.ts"}))).toBe("▸ Edited /tmp/a.ts");
  expect(line(summarize("write", {}, {request: argumentPreview('{"path":"/tmp/a.ts","content":"unfinished...')})))
    .toBe("▸ Wrote /tmp/a.ts");
});

it("settles stale running activity as completion unknown without claiming success or losing cancellation", () => {
  const unknown = summarize("read", {path: "/tmp/a.ts"}, {lifecycle: {kind: "activity", status: "running", parentFinal: true}});
  expect(unknown.phase).toBe("settled"); expect(unknown.status).toBe("unknown");
  expect(line(unknown)).toBe("▸ Read /tmp/a.ts");
  const cancelled = summarize("read", {path: "/tmp/a.ts"}, {lifecycle: {kind: "activity", status: "cancelled", parentFinal: true}});
  expect(cancelled.status).toBe("cancelled");
  expect(line(cancelled)).toBe("▸ Read /tmp/a.ts");
  expect(summarize("read", {path: "/tmp/a.ts"}, {lifecycle: {kind: "activity", status: "running", parentFinal: false}}).phase).toBe("running");
});
