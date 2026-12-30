import { withPurpose } from "../fixtures/purpose.js";
import { expect, it, vi } from "vitest";
import { Container, Text, compositeTuiLine, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { initTheme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { theme } from "../fixtures/pi-theme.js";
import { relatedGroupingPolicy } from "../../src/grouping-policy.js";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";
import { navigationComponent, ToolNavigation } from "../../src/navigation.js";

function definition(name: "exec_command" | "write_stdin"): ToolDefinition {
  const key = name === "exec_command" ? "cmd" : "session_id";
  return {
    name, label: name, description: "Shell contract fixture",
    parameters: { type: "object", properties: { [key]: { type: key === "cmd" ? "string" : "number" },
      ...(name === "write_stdin" ? {chars: {type: "string"}} : {}) }, required: [key] } as ToolDefinition["parameters"],
    execute: vi.fn(async () => ({ content: [], details: {} })),
    renderCall: () => new Text("Native heading", 0, 0),
    renderResult: () => new Text("Original output", 0, 0),
  };
}

it.each(["exec_command", "write_stdin"] as const)("keeps the original %s receipt when replaying without its extension", name => {
  initTheme("dark", false);
  const {root, chat} = nativeTranscript();
  const args = name === "exec_command" ? {cmd: "pwd"} : {session_id: 73, chars: "input"};
  const tool = nativeTool({name, id: "saved", args, definition: undefined});
  const result = {role: "toolResult", content: [{type: "text" as const, text: "Output:\nhello"}], isError: false};
  tool.updateResult(result);
  tool.setExpanded(true);
  const original = tool.render(120);
  tool.setExpanded(false);
  chat.addChild(tool);

  const dispose = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn()});
  try {
    expect(stripTerminalSequences(chat.render(120).join("\n")).trim()).toBe(name === "exec_command" ? "▸ Ran pwd" : "▸ Sent input");
    tool.setExpanded(true);
    expect(chat.render(120).slice(-original.length)).toEqual(original);
  } finally { dispose(); }
});

it("revises the poll caption without mistaking an unrelated failure for this call", () => {
  initTheme("dark", false);
  const {root, chat} = nativeTranscript();
  const def = definition("write_stdin");
  const tool = nativeTool({name: def.name, id: "poll", args: {session_id: 73}, definition: def});
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn()});
  try {
    const result = {content: [], isError: false, details: {session_id: 73, output: ""},
      structuredContent: {} as Record<string, unknown>};
    const update = (report: Record<string, unknown>) => {
      result.structuredContent = report;
      tool.updateResult(result);
      return stripTerminalSequences(chat.render(120).join("\n"));
    };
    expect(update({output: "different"})).toContain("Checked output");
    expect(update({output: null})).toContain("No new output");
    expect(update({sessionId: 5, failureMessage: "unrelated"})).toContain("Checked output");
    expect(update({sessionId: 73, failure_message: "failed"})).toContain("Output check failed");
    result.isError = true;
    expect(update({output: ""})).toContain("Output check failed");
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["exec_command", "write_stdin"] as const)("summarizes %s without receipt line totals or session IDs", name => {
  initTheme("dark", false);
  const { root, chat } = nativeTranscript();
  const args = name === "exec_command" ? { cmd: "npm test", shell: "/bin/fish" } : { session_id: 73 };
  const def = definition(name);
  const tool = nativeTool({ name, id: "a", args, definition: def }) as unknown as NativeToolComponent;
  const result = { content: [{ type: "text" as const, text: "metadata\nOutput:\nhello" }],
    details: { output: "hello", wall_time_seconds: 0.1, exit_code: 7 }, isError: false };
  tool.updateResult(result);
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    const text = stripTerminalSequences(chat.render(120).join("\n"));
    expect(text).toContain(name === "exec_command" ? "Ran npm test (exit 7)" : "Received output (exit 7)");
    expect(text).not.toContain("3 lines");
    expect(text).not.toContain("73");
    expect(tool.args).toBe(args);
    expect(tool.result).toBe(result);
    expect(tool.toolDefinition).toBe(def);
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each([
  ["emoji modifier", "\u{1F3FB}"],
  ["spacing mark and accent", "\u094c\u0301"],
])("fits the exit status and navigation label across a color boundary (%s)", (_name, mark) => {
  initTheme("dark", false);
  const { root, chat } = nativeTranscript();
  const def = definition("exec_command");
  def.parameters = { type: "object", properties: { cmd: { type: "string" }, shell: { type: "string" } },
    required: ["cmd"] } as ToolDefinition["parameters"];
  const args = { cmd: `pwd\n${mark}x`, shell: "/bin/bash" };
  const tool = nativeTool({ name: def.name, id: "exit", args, definition: def });
  tool.updateResult({ content: [], isError: false, details: { output: "", wall_time_seconds: 1, exit_code: 7 } });
  chat.addChild(tool);

  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  const navigation = navigationComponent(new ToolNavigation(() => dispose.targets()), {
    close: vi.fn(), requestRender: vi.fn(), toggleAll: vi.fn(), isBulkToggle: () => false,
  });
  try {
    const row = (width: number) => tool.render(width).join("");
    const wide = row(120);
    const end = visibleWidth(wide);
    expect(stripTerminalSequences(wide)).toContain(`pwd ↵ ${mark}x (exit 7)`);
    expect(row(end)).toBe(wide);

    const adjacent = compositeTuiLine(wide, "|", end, 1, end + 1);
    expect(stripTerminalSequences(adjacent)).toBe(stripTerminalSequences(wide) + "|");

    const selected = navigation.render(120)[1]!;
    const width = visibleWidth(selected);
    expect(navigation.render(width)[1]).toBe(selected);

    const narrow = navigation.render(width - 1)[1]!;
    const plain = truncateToWidth(stripTerminalSequences(selected), width - 1);
    expect(stripTerminalSequences(narrow)).toBe(stripTerminalSequences(plain));
    expect(visibleWidth(narrow)).toBeLessThan(width);
    expect(narrow).toContain(theme.getFgAnsi("syntaxOperator") + "↵");
  } finally { dispose(); }
});

it.each(["exec_command", "write_stdin"] as const)("keeps a spaced purpose summary before the original %s body", name => {
  initTheme("dark", false);
  for (const phase of ["pending", "done"]) {
    const { root, chat } = nativeTranscript();
    const def = definition(name);
    const args = name === "exec_command" ? { cmd: "npm test" } : { session_id: 73 };
    const tool = nativeTool({ name, id: phase, args, definition: def });
    tool.setArgsComplete();
    if (phase === "done") tool.updateResult({ content: [{ type: "text", text: "receipt" }], isError: false });
    tool.setExpanded(true);
    const native = tool.render(120);
    chat.addChild(new Text("Previous message", 0, 0)); chat.addChild(tool);
    const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(), ...withPurpose("Run the test suite") });
    try {
      const lines = chat.render(120);
      expect(stripTerminalSequences(lines[0]!).trimEnd()).toBe("Previous message");
      expect(lines[1]).toBe("");
      expect(stripTerminalSequences(lines[2]!)).toContain(name === "exec_command"
        ? `▾ ${phase === "done" ? "Ran" : "Running"} npm test` : `▾ ${phase === "done" ? "Checked output" : "Checking output"}`);
      expect(stripTerminalSequences(lines[2]!)).toContain("Run the test suite");
      expect(lines[3]).toBe("");
      expect(lines.slice(3)).toEqual(native);
      expect(def.execute).not.toHaveBeenCalled();
    } finally { dispose(); }
  }
});

it("labels a confirmed continuing launch without inferring continuation from a missing exit", () => {
  initTheme("dark", false);
  const {root, chat} = nativeTranscript();
  const args = {cmd: "npm test"};
  const def = definition("exec_command");
  const tool = nativeTool({name: "exec_command", id: "launch", args, definition: def});
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn()});
  try {
    const receipt = {chunk_id: "fixture", wall_time_seconds: 0.1, output: "", session_id: 73};
    const view = (details: unknown, partial = false) => {
      tool.updateResult({content: [{type: "text", text: "Original output"}], details, isError: false}, partial);
      return stripTerminalSequences(chat.render(100).join("\n"));
    };
    expect(view(receipt, true)).toContain("Running npm test");
    expect(view(receipt)).toContain("Started npm test");
    expect(view(receipt)).not.toContain("73");
    expect(view({...receipt, session_id: undefined})).toContain("Ran npm test");
    expect(view({...receipt, session_id: undefined, exit_code: 0})).toContain("Ran npm test (exit 0)");
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["dark", "light"])("keeps the summary, complete Native body and folding in %s", themeName => {
  initTheme(themeName, false);
  for (const name of ["exec_command", "write_stdin"] as const) {
    for (const phase of ["pending", "partial", "done", "error", "hidden", "throws", "container", "default", "self", "intent"] as const) {
      const def = definition(name);
      const invalidate: Array<() => void> = [];
      def.renderCall = (_args, _theme, ctx) => {
        invalidate.push(ctx.invalidate);
        if (phase === "throws") throw new Error("fixture renderer failure");
        if (phase === "hidden") return new Text("", 0, 0);
        if (phase === "container") { const c = new Container(); c.addChild(new Text("Opaque native heading", 0, 0)); return c; }
        return new Text("Native heading\ncomplete requested source", 0, 0);
      };
      def.renderResult = () => phase === "hidden" ? new Container() : new Text("Original output", 0, 0);
      if (phase === "default") { delete def.renderCall; delete def.renderResult; }
      if (phase === "self") def.renderShell = "self";

      const args = name === "exec_command" ? { cmd: "npm test" } : { session_id: 73, chars: "\n" };
      const component = nativeTool({ name, id: phase, args, definition: def });
      component.setArgsComplete();
      const tool = component as unknown as NativeToolComponent;
      const result = { content: [{ type: "text" as const, text: "receipt" }], isError: phase === "error" };
      if (phase === "error") component.markExecutionStarted();
      if (phase !== "pending") tool.updateResult(result, phase === "partial");
      tool.setExpanded(true);
      const widths = [1, 5, 24, 80, 120];
      const baseline = new Map(widths.map(w => [w, tool.render(w)]));
      const render = tool.render;
      const { root, chat } = nativeTranscript(); chat.addChild(tool);
      const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(),
        ...(phase === "intent" ? { ...withPurpose("Checking tests") } : {}) });
      const active = phase === "pending" || phase === "partial";
      const label = name === "exec_command" ? `${active ? "Running" : "Ran"} npm test`
        : active ? "Sending input" : "Sent input";
      try {
        for (const width of widths) {
          const rows = tool.render(width);
          const native = baseline.get(width)!;
          expect(rows[0]).toBe("");
          expect(visibleWidth(rows[1]!)).toBeLessThanOrEqual(width);
          expect(rows.slice(2)).toEqual(native);
        }
        const lines = tool.render(120);
        expect(stripTerminalSequences(lines[1]!)).toContain(`▾ ${label}`);
        const y = lines.findIndex(line => stripTerminalSequences(line).trim());
        const event = { type: "click" as const, button: "left" as const, x: 4, y, screenX: 4, screenY: y, width: 120, height: lines.length,
          shift: false, alt: false, ctrl: false };
        expect(tool.handleMouse?.(event)?.handled).toBe(true);
        expect(tool.expanded).toBe(false);
        const nav = new ToolNavigation(() => dispose.targets());
        nav.act("right"); expect(tool.expanded).toBe(true);
        nav.act("left"); expect(tool.expanded).toBe(false);
        expect(stripTerminalSequences(tool.render(120).join("\n"))).toContain(label);
        expect(tool.args).toBe(args); expect(tool.toolDefinition).toBe(def);
        if (phase !== "pending") expect(tool.result).toBe(result);
      } finally { dispose(); }
      expect(tool.render).toBe(render);
      tool.setExpanded(true);
      expect(tool.render(80)).toEqual(baseline.get(80));
      invalidate.at(-1)?.();
      expect(tool.render(80)).toEqual(baseline.get(80));
      expect(def.execute).not.toHaveBeenCalled();
    }
  }
});

it("keeps established file capabilities ahead of a same-named shell request", () => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const def = definition("exec_command");
  def.parameters = { type: "object", properties: { cmd: { type: "string" }, path: { type: "string" }, content: { type: "string" } },
    required: ["cmd", "path", "content"] } as ToolDefinition["parameters"];
  const args = { cmd: "npm test", path: "result.txt", content: "one\ntwo\n" };
  const tool = nativeTool({ name: def.name, id: "writer", args, definition: def });
  tool.updateResult({ content: [{ type: "text", text: "receipt" }], isError: false });
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    const text = stripTerminalSequences(tool.render(120).join("\n"));
    expect(text).toContain("Wrote result.txt");
    expect(text).toContain("2 lines");
    expect(text).not.toContain("Ran npm test");
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["complete", "interrupted"])("waits for a confirmed omission before inferring shell syntax: %s", end => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const def = definition("exec_command");
  const tool = nativeTool({ name: def.name, id: "stream", args: { cmd: "echo ready\npwd" }, definition: def });
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(), missingShell: "zsh" });
  try {
    const header = () => stripTerminalSequences(tool.render(80).join("\n"));
    expect(header()).toContain("Run command");
    expect(header()).not.toContain("echo ready");
    if (end === "complete") tool.setArgsComplete();
    else tool.updateResult({ content: [{ type: "text", text: "Interrupted" }], isError: true });
    expect(header()).toContain(end === "complete" ? "echo ready ↵ pwd" : "Run command");
  } finally { dispose(); }
});

it.each(["bash", "zsh"])("rechecks explicit %s preview evidence and Raw selection without changing Native state", shell => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const command = "cd /workspace/a/long/project/directory && npm run build --configuration lengthy-development-profile || printf '%s' fallback | head -n 20";
  const args: { cmd: string; shell?: string } = { cmd: command, shell: `/usr/local/bin/${shell}` };
  const fields = { cmd: { type: "string" }, shell: { type: "string" } };
  const def = definition("exec_command");
  def.parameters = { type: "object", properties: fields, required: ["cmd"] } as ToolDefinition["parameters"];
  def.renderCall = () => new Text(`Native requested command\n${command}`, 0, 0);
  const component = nativeTool({ name: def.name, id: `${shell}-preview`, args, definition: def });
  component.markExecutionStarted();
  const tool = component as unknown as NativeToolComponent;
  const result = { content: [{ type: "text" as const, text: "Original complete output" }], isError: false,
    details: { output: "Original complete output", wall_time_seconds: 1, exit_code: 0 }, durationMs: 125300 };
  tool.updateResult(result);
  tool.setExpanded(true);
  const widths = [1, 5, 24, 72, 120];
  const native = new Map(widths.map(width => [width, tool.render(width)]));
  tool.setExpanded(false); chat.addChild(tool);
  const limits = { commandPreview: "compact" as "compact" | "raw" };
  const purpose = {text: undefined as string | undefined};
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(), displayLimits: limits,
    missingShell: "zsh", ...withPurpose(purpose) });
  try {
    const header = () => stripTerminalSequences(tool.render(72).join("\n"));
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    expect(tool.render(72).join("\n")).toContain(theme.getFgAnsi("syntaxOperator") + "&&");
    expect(header()).toContain("(exit 0) (2m 5s)");
    tool.setExpanded(true);
    for (const width of widths) {
      const rows = tool.render(width);
      expect(rows.slice(2)).toEqual(native.get(width));
      expect(visibleWidth(rows[1]!)).toBeLessThanOrEqual(width);
    }
    tool.setExpanded(false);
    purpose.text = "Check build"; tool.updateDisplay();
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    expect(header()).toContain("— Check build");
    purpose.text = undefined; tool.updateDisplay();

    args.shell = "/bin/zsh";
    args.cmd = "npm test\nrepeat 2 printf HIDDEN\nprintf AFTER";
    tool.updateArgs(args);
    expect(header()).toContain("Ran npm test ↵ repeat […]");
    expect(header()).not.toMatch(/HIDDEN|AFTER/);
    args.shell = "/bin/bash"; tool.updateArgs(args);
    expect(header()).toContain("printf AFTER");
    args.shell = `/bin/${shell}`;
    args.cmd = "npm test\nprintf x >>| REDIRECTION_TARGET\nprintf AFTER";
    tool.updateArgs(args);
    expect(header()).toContain("Ran npm test ↵ printf […]");
    expect(header()).not.toMatch(/REDIRECTION_TARGET|AFTER/);
    args.cmd = command;

    args.shell = "/bin/fish"; tool.updateArgs(args);
    const raw = header();
    expect(raw).not.toContain("||");
    args.shell = `/opt/homebrew/bin/${shell}`; tool.updateArgs(args);
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    limits.commandPreview = "raw"; tool.updateDisplay();
    expect(header()).toBe(raw);
    limits.commandPreview = "compact"; tool.updateDisplay();
    expect(header()).toMatch(/&&.*\|\|.*\|/);

    fields.shell.type = "number"; tool.updateDisplay();
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    fields.shell.type = "string"; tool.updateDisplay();
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    delete args.shell; tool.updateArgs(args);
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    limits.commandPreview = "raw"; tool.updateDisplay();
    expect(header()).toBe(raw);
    limits.commandPreview = "compact"; tool.updateDisplay();
    expect(tool.args).toBe(args); expect(tool.result).toBe(result); expect(tool.toolDefinition).toBe(def);
    args.shell = shell;
    const failed = { ...result, isError: true, details: { ...result.details, exit_code: 7 } };
    tool.updateArgs(args); tool.updateResult(failed);
    expect(header()).toMatch(/&&.*\|\|.*\|/);
    expect(header()).toContain("(exit 7)");
    expect(tool.result).toBe(failed);
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("reevaluates blank and multiline exec requests while retaining the full native source", () => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const args = { cmd: "\nnpm test" };
  const def = definition("exec_command");
  def.renderCall = () => new Text(args.cmd, 0, 0);
  const tool = nativeTool({ name: def.name, id: "stream", args, definition: def });
  tool.updateResult({ content: [{ type: "text", text: "receipt" }], isError: false,
    details: { output: "", wall_time_seconds: 1, exit_code: 0 } });
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    const text = () => stripTerminalSequences(tool.render(120).join("\n"));
    expect(text()).toContain("Ran […] (exit 0)");
    args.cmd = "cd repo\nrm -rf build\nnpm test"; tool.updateArgs(args);
    expect(text()).toContain("Ran cd repo […] (exit 0)");
    expect(text()).not.toContain("rm -rf build");
    dispose.targets()[0]!.setExpanded(true);
    expect(text()).toContain("rm -rf build");
    expect(text()).toContain("npm test");
    dispose.targets()[0]!.setExpanded(false);
    args.cmd = "\r\nnpm test"; tool.updateArgs(args);
    expect(text()).toContain("Ran […] (exit 0)");
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("reevaluates streaming/mutable arguments and refuses unsupported binary input", () => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const def = definition("write_stdin");
  def.parameters = { type: "object", properties: { session_id: { type: "number" }, chars: { type: "string" },
    chars_b64: { type: "string" } }, required: ["session_id"] } as ToolDefinition["parameters"];
  const args = { session_id: 73, chars: "", chars_b64: "bHMK" };
  const tool = nativeTool({ name: def.name, id: "stream", args, definition: def });
  chat.addChild(tool);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    const text = () => stripTerminalSequences(chat.render(120).join("\n"));
    expect(text()).not.toContain("Checking output");
    args.chars_b64 = ""; tool.updateArgs(args);
    expect(text()).not.toContain("Checking output");
    tool.setArgsComplete();
    expect(text()).toContain("Checking output");
    args.chars = "\u0003"; tool.updateArgs(args);
    expect(text()).toContain("Sending input");
    args.chars_b64 = "bHMK"; tool.updateArgs(args);
    expect(text()).not.toContain("Sending input");
    expect(args.chars).toBe("\u0003");
  } finally { dispose(); }
});

it("waits for exclusive input, then groups the stop request separately from checks and unknown calls", () => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const def = definition("write_stdin");
  def.parameters = { type: "object", properties: {session_id: {type: "number"}, chars: {type: "string"},
    terminate: {type: "boolean"}, future: {type: "boolean"}}, required: ["session_id"] } as ToolDefinition["parameters"];
  const add = (id: string, input: Record<string, unknown>) => {
    const tool = nativeTool({name: def.name, id, args: {session_id: 8452, ...input}, definition: def});
    chat.addChild(tool);
    return tool;
  };
  const stop = add("stop", {});
  const dispose = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn(),
    grouping: relatedGroupingPolicy({write_stdin: "explore"})});
  const text = () => stripTerminalSequences(chat.render(160).join("\n"));
  const result = {content: [{type: "text" as const, text: "receipt\nmetadata"}], isError: false};
  try {
    expect(text()).not.toContain("Checking output");
    stop.updateArgs({session_id: 8452, terminate: true});
    expect(text()).not.toContain("Requesting stop");
    stop.setArgsComplete();
    expect(text()).toContain("Requesting stop");
    stop.updateResult({...result, details: {termination: "already-exited"}});
    add("poll", {chars: ""}).updateResult(result);
    add("unknown", {future: false}).updateResult(result);
    expect(text()).toContain("Requested stop (1 call)");
    expect(text()).toContain("Checked output (1 call)");
    expect(text()).toContain("1 other");
    expect(text()).not.toMatch(/8452|lines|Stopped/);
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("counts native calls, not protocol lines, under explicit shell grouping", () => {
  initTheme();
  const { root, chat } = nativeTranscript();
  for (const name of ["exec_command", "write_stdin"] as const) {
    const tool = nativeTool({ name, id: name, args: name === "exec_command" ? { cmd: "x && y" } : { session_id: 73 }, definition: definition(name) });
    tool.updateResult({ content: [{ type: "text", text: "header\nOutput:\nline" }], isError: false }, false);
    chat.addChild(tool);
  }
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(),
    grouping: relatedGroupingPolicy({ exec_command: "explore", write_stdin: "explore" }) });
  try {
    expect(stripTerminalSequences(chat.render(120).join("\n"))).toContain("Ran x && y · Checked output (1 call)");
    expect(stripTerminalSequences(chat.render(120).join("\n"))).not.toContain("lines");
    expect(dispose.targets()).toHaveLength(1);
    dispose.targets()[0]!.setExpanded(true);
    expect(dispose.targets()).toHaveLength(3);
    dispose.targets()[1]!.setExpanded(true);
    dispose.targets()[0]!.setExpanded(false);
    expect(dispose.targets()).toHaveLength(1);
    dispose.targets()[0]!.setExpanded(true);
    expect(dispose.targets()[1]!.expanded).toBe(true);
  } finally { dispose(); }
});

it.each(["exec_command", "write_stdin"] as const)("only requires inputs needed for the %s operation on the row and group", name => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const key = name === "exec_command" ? "workdir" : "chars";
  const def = definition(name);
  def.parameters = { type: "object", properties: name === "exec_command"
    ? { cmd: { type: "string" }, workdir: { type: "string" } }
    : { session_id: { type: "number" }, chars: { type: "string" } },
    required: [name === "exec_command" ? "cmd" : "session_id", key] } as ToolDefinition["parameters"];
  const args: Record<string, unknown> = name === "exec_command" ? { cmd: "npm test" } : { session_id: 73 };
  const tool = nativeTool({ name, id: "incomplete", args, definition: def }) as unknown as NativeToolComponent;
  const result = { role: "toolResult", content: [{ type: "text" as const, text: "Validation failed\nMissing required input" }], isError: true };
  tool.updateResult(result); tool.setExpanded(true);
  const native = tool.render(120); tool.setExpanded(false);
  const otherDef = { ...definition("exec_command"), name: "diagnostic" };
  const other = nativeTool({ name: otherDef.name, id: "other", args: { cmd: "inspect" }, definition: otherDef });
  other.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
  chat.addChild(tool); chat.addChild(other);
  const dispose = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(),
    grouping: relatedGroupingPolicy({ [name]: "explore", diagnostic: "explore" }) });
  try {
    dispose.targets()[0]!.setExpanded(true);
    const text = () => stripTerminalSequences(chat.render(120).join("\n"));
    const label = name === "exec_command" ? "Ran npm test" : "Output check failed";
    const check = (recognized: boolean) => {
      const rendered = text();
      expect(rendered).toContain("1 failed");
      expect(rendered).toContain("diagnostic (1 line)");
      expect(rendered).not.toContain("(2 lines)");
      if (recognized) expect(rendered).toContain(label);
      else {
        expect(rendered).toContain(name);
        expect(rendered).not.toContain(label);
      }
    };

    check(name === "exec_command");
    args[key] = name === "exec_command" ? "/tmp" : ""; tool.updateArgs(args);
    check(true);
    args[key] = undefined; tool.updateArgs(args);
    check(name === "exec_command");
    args[key] = name === "exec_command" ? "/tmp" : ""; tool.updateArgs(args);
    check(true);
    delete args[key]; tool.updateArgs(args);
    check(name === "exec_command");

    dispose.targets()[1]!.setExpanded(true);
    expect(tool.render(120).slice(-native.length)).toEqual(native);
    expect(tool.args).toBe(args); expect(tool.result).toBe(result); expect(tool.toolDefinition).toBe(def);
    expect(def.execute).not.toHaveBeenCalled();
    expect(otherDef.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});
