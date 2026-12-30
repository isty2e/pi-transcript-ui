import { describe, expect, it } from "vitest";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { displayFor } from "./fixtures/tool-display.js";
import { joinLine, recordedActivityLine, requestOnlyLine, runningLine, settledLine } from "../src/display.js";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { resolveAppearance } from "../src/transcript-appearance.js";

const claudeRow = {...resolveAppearance({toolRowStyle: "claude"}).toolRows, expanded: false};

describe("displayFor", () => {
  it("derives action plus target for every built-in shape", () => {
    expect(displayFor("read", { path: "/a/b.txt" })).toEqual({
      action: "Read",
      target: { kind: "path", path: "/a/b.txt" },
    });
    expect(displayFor("write", { path: "x.txt", content: "hi" }, createWriteToolDefinition("/tmp").parameters)?.action).toBe("Write");
    expect(displayFor("edit", { path: "x.txt", edits: [] }, createEditToolDefinition("/tmp").parameters)?.action).toBe("Edit");
    expect(displayFor("powershell", { command: "Get-ChildItem" })?.action).toBe("Run");
    expect(displayFor("bash", { command: "ls -la" })).toEqual({
      action: "Run",
      target: { kind: "command", command: "ls -la" },
    });
    expect(displayFor("grep", { pattern: "foo" })?.action).toBe("Search");
    expect(displayFor("find", { pattern: "*.ts" })?.action).toBe("Find");
    expect(displayFor("ls", {})?.action).toBe("List");
  });

  it("keeps a known operation without a target and rejects unknown names", () => {
    const untargeted = {action: "Read", target: {kind: "none"}};
    expect(displayFor("read", {})).toEqual(untargeted);
    expect(displayFor("read", { path: 42 })).toEqual(untargeted);
    expect(displayFor("custom", { anything: true })).toBeNull();
    for (const hostile of [undefined, null, 42, "x", []] as const) {
      expect(displayFor("read", hostile)).toEqual(untargeted);
      expect(displayFor(hostile, {})).toBeNull();
    }
  });

  it("compresses home and truncates commands to one line", () => {
    const home = process.env["HOME"] ?? "";
    expect(displayFor("read", { path: `${home}/a.txt` })?.target).toEqual({
      kind: "path",
      path: "~/a.txt",
    });
    expect(displayFor("bash", { command: `echo hi\nrm -rf /` })?.target).toEqual({
      kind: "command",
      command: "echo hi\nrm -rf /",
    });
    expect(displayFor("bash", { command: "x".repeat(100) })?.target?.kind).toBe("command");
  });
});

describe("row lines", () => {
  it.each(["exec_command", "apply_patch", "codemode", "write_stdin"])("keeps %s without operation evidence", name => {
    const preview = '{"cmd":"opaque incomplete';
    for (const status of ["running", "ok", "error", "cancelled", "unknown"] as const) {
      const line = recordedActivityLine(name, preview, status, {});
      expect(line.action).toBe(name);
      expect(line.rest).toContain(preview);
    }
  });

  it("keeps unknown tool identities literal, including names inherited by ordinary objects", () => {
    for (const name of ["custom", "constructor", "toString", "__proto__"]) {
      expect(recordedActivityLine(name, undefined, "ok", {}).action).toBe(name);
    }
  });

  it("builds running and settled lines in our wording", () => {
    const display = displayFor("read", { path: "f.txt" })!;
    expect(joinLine(runningLine("read", display))).toBe("▸ Reading f.txt…");
    expect(joinLine(settledLine({ toolName: "read", display, outputLines: 3, isError: false, metrics: NO_SUMMARY_METRICS }))).toBe("▸ Read f.txt (3 lines)");
    expect(joinLine(settledLine({ toolName: "read", display, outputLines: 3, isError: true, metrics: NO_SUMMARY_METRICS }))).toBe("▸ Read f.txt (3 lines)");
  });

  it.each([
    ["grep", {pattern: "p"}, '▸ Searched "p"'],
    ["grep", {pattern: "TODO"}, '▸ Searched "TODO"'],
    ["find", {pattern: "*.ts"}, '▸ Searched files "*.ts"'],
    ["ls", {path: "src/"}, "▸ Listed src/"],
  ])("does not use %s output line counts as structured result counts", (toolName, args, caption) => {
    const summary = interpretToolSummary({toolName: String(toolName), parameters: undefined,
      request: {args, complete: true, source: "recorded"}, lifecycle: {kind: "native", phase: "settled"},
      result: {isError: false, content: [{type: "text", text: "a\nb\nc"}]}});
    expect(summary.output.kind).toBe("unavailable");
    expect(joinLine(toolSummaryLine(summary))).toBe(caption);
  });

  it("falls back to the safe generic line without rendering arguments", () => {
    expect(joinLine(runningLine("read", null))).toBe("▸ read…");
    expect(joinLine(settledLine({ toolName: "read", display: null, outputLines: 3, isError: false, metrics: NO_SUMMARY_METRICS }))).toBe("▸ read (3 lines)");
  });

  it("styles the same admitted command without dropping status, timing or purpose", () => {
    const input = { toolName: "bash", display: displayFor("bash", {command: "git status --short"}),
      outputLines: undefined, isError: true, durationMs: 1200, intent: "Check for local changes", metrics: NO_SUMMARY_METRICS };
    const summary = (style: "pi" | "codex" | "claude", expanded = false) =>
      joinLine(settledLine({...input, layout: {toolRow: {...resolveAppearance({toolRowStyle: style}).toolRows, expanded}}}));

    expect(summary("pi")).toBe("▸ Ran git status --short (1.2s) — Check for local changes");
    expect(summary("codex")).toBe("• Ran git status --short (1.2s) — Check for local changes");
    expect(summary("codex", true)).toBe(summary("codex"));
    expect(summary("claude")).toBe("⏺ Bash(git status --short) (1.2s) — Check for local changes");
  });

  it("keeps the narrow Claude-like command instead of reserving space for duration and purpose", () => {
    const layout = {width: 33, toolRow: claudeRow};
    const display = displayFor("bash", {command: "git status --short --untracked-files=no"});
    const parts = settledLine({toolName: "bash", display, outputLines: undefined, isError: false, durationMs: 1200,
      intent: "Inspect 작업 tree for changes", metrics: NO_SUMMARY_METRICS, layout});

    expect(visibleWidth(joinLine(parts))).toBeLessThanOrEqual(layout.width);
    expect(parts.rest).toMatch(/^\(git status .*…\)$/);
    const command = parts.command!;
    expect(parts.rest.slice(0, command.offset)).toBe("(");
    expect(parts.rest[command.offset + command.length]).toBe(")");
    const narrow = settledLine({toolName: "bash", display, outputLines: undefined, isError: false,
      metrics: NO_SUMMARY_METRICS, layout: {...layout, width: 7}});
    expect(joinLine(narrow)).not.toContain("(");
    expect(visibleWidth(joinLine(narrow))).toBeLessThanOrEqual(7);
  });

  it("distinguishes pending, running and unknown calls without interpreting opaque previews", () => {
    const layout = {toolRow: claudeRow};
    const display = displayFor("read", {path: "f.txt"});
    expect(joinLine(runningLine("read", display, undefined, layout, "pending"))).toBe("⏺ Read(f.txt)…");
    expect(joinLine(runningLine("read", display, undefined, layout))).toBe("⏺ Read(f.txt)…");
    expect(joinLine(requestOnlyLine({toolName: "read", display, status: "unknown", phase: "settled", layout})))
      .toBe("⏺ Read(f.txt)");
    expect(joinLine(recordedActivityLine("exec_command", undefined, "ok", layout))).toBe("⏺ exec_command");
  });

  it("keeps renderer control sequences and line breaks out of Claude-like call captions", () => {
    const display = displayFor("grep", {pattern: "\x1b[31m찾기\x1b[0m\nkeyword\u2028later"});
    const layout = {toolRow: claudeRow};
    expect(joinLine(runningLine("grep", display, undefined, layout))).toBe('⏺ Grep("찾기 keyword later")…');
  });

  it.each([
    {toolName: "grep", label: "Grep", field: "pattern", target: "after\v\fmath", outputLines: undefined, suffix: ")"},
    {toolName: "read", label: "Read", field: "path", target: "/demo\v\fxy", outputLines: 2, suffix: ") (2 lines)"},
  ])("fits a normalized $toolName target without cutting the outcome from a narrow row", ({toolName, label, field, target, outputLines, suffix}) => {
    const layout = {width: 33, toolRow: claudeRow};
    const render = (value: string) => joinLine(settledLine({toolName, display: displayFor(toolName, {[field]: value}),
      outputLines, isError: true, metrics: NO_SUMMARY_METRICS, layout}));
    const row = render(target);

    expect(visibleWidth(row)).toBeLessThanOrEqual(layout.width);
    expect(row).toBe(render(target.replace(/[\v\f]/g, " ")));
    expect(row.startsWith(`⏺ ${label}(`)).toBe(true);
    expect(row.endsWith(suffix)).toBe(true);
  });

  it("keeps Claude-like command previews within their own width before adding call chrome", () => {
    const layout = {limits: {commandMaxWidth: 16}, toolRow: claudeRow};
    const display = displayFor("bash", {command: "printf hello\v\fworld"});
    const row = joinLine(runningLine("bash", display, undefined, layout));
    const preview = /^⏺ Bash\((printf .+)\)…$/.exec(row)?.[1];

    expect(preview).toBeDefined();
    expect(visibleWidth(preview!)).toBeLessThanOrEqual(layout.limits.commandMaxWidth);
  });

  it("reserves the failure highlight for an opaque preview and uses a marker if there is no room for a caption", () => {
    const read = (width: number, name: string) => recordedActivityLine(
      name, "unclassified-preview".repeat(20), "error", {width, toolRow: claudeRow},
    );
    for (const name of ["ext", "long-custom-tool-name-".repeat(6)]) {
      const parts = read(24, name), row = joinLine(parts);
      expect(visibleWidth(row)).toBeLessThanOrEqual(24);
      expect(parts.accent).toMatchObject({kind: "custom-failure", icon: true, name: true});
      expect(row).not.toContain("— error");
    }
    expect(joinLine(read(1, "ext"))).toBe("!");
  });

  it("counts all text blocks at ingress and renders only that measurement", () => {
    const content = [{type: "text", text: "a\nb\nc"}, {type: "text", text: "more"}];
    const summary = interpretToolSummary({toolName: "custom", parameters: undefined, request: undefined,
      result: {content, isError: false}, lifecycle: {kind: "native", phase: "settled"}});
    content.length = 0;
    expect(joinLine(toolSummaryLine(summary))).toBe("▸ custom (4 lines)");
  });
});

describe("long commands", () => {
  it("keeps one-liners short while retaining the full command", () => {
    const cmd = `cd /Users/example/Desktop/git/transcript-ui-tests and run the full verification suite twice with coverage enabled plus verbose output plus fail-fast disabled plus retries`;
    const display = displayFor("bash", { command: cmd })!;
    const summary = joinLine(runningLine("bash", display));
    expect(visibleWidth(summary)).toBeGreaterThan(60);
    expect(visibleWidth(summary)).toBeLessThanOrEqual(120);
    expect(display.target.kind === "command" && display.target.command).toContain("plus retries");
  });
});

it.each(["pi", "codex", "claude"] as const)("fits a plain query caption in %s", style => {
  const pattern = "\x1b[1mneedle\x1b[22m\tline\u2028two";
  const display = displayFor("grep", {pattern});
  const row = (width: number) => joinLine(runningLine("grep", display, undefined, {
    width, toolRow: {...resolveAppearance({toolRowStyle: style}).toolRows, expanded: false},
  }));

  expect(row(80)).toContain("needle line two");
  expect(row(28)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u);
  expect(visibleWidth(row(28))).toBeLessThanOrEqual(28);
  expect(display?.target).toEqual({kind: "query", query: pattern});
});

describe("intent suffix", () => {
  it("appends model intent and omits it when absent", () => {
    const display = displayFor("read", { path: "f.txt", displaySummary: "Check setup" })!;
    expect(joinLine(settledLine({ toolName: "read", display, outputLines: 2, isError: false, intent: "Check setup", metrics: NO_SUMMARY_METRICS }))).toBe(
      "▸ Read f.txt (2 lines) — Check setup",
    );
    expect(joinLine(settledLine({ toolName: "read", display, outputLines: 2, isError: false, metrics: NO_SUMMARY_METRICS }))).toBe("▸ Read f.txt (2 lines)");
    expect(joinLine(runningLine("read", display, "Check setup"))).toBe("▸ Reading f.txt — Check setup…");
  });
});

describe("pluralLines", () => {
  it("uses the singular for one line", () => {
    const display = displayFor("read", { path: "f.txt" })!;
    expect(joinLine(settledLine({ toolName: "read", display, outputLines: 1, isError: false, metrics: NO_SUMMARY_METRICS }))).toBe("▸ Read f.txt (1 line)");
  });
});
