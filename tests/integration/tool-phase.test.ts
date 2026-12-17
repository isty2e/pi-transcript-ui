import { expect, it, vi } from "vitest";
import { AssistantMessageComponent, initTheme, VERSION, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import { CallHistory } from "../../src/transcript/calls.js";
import type { RowTheme } from "../../src/summary-style.js";
import { piCapabilities } from "../fixtures/pi-capabilities.js";
import { theme } from "../fixtures/pi-theme.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

const string = { type: "string" } as const;
const number = { type: "number" } as const;
const patch = "*** Begin Patch\n*** Add File: a.txt\n+one\n*** End Patch";
const receipt = (isError = false) => ({ content: [{ type: "text" as const, text: "Native result" }], isError,
  details: { calls: [{ name: "read", status: "ok" }], output: "Native result", wall_time_seconds: 0.1, session_id: 42 } });

function definition(name: string, properties: Record<string, { readonly type: "string" | "number" }> = {}, required: string[] = []): ToolDefinition {
  return {
    name, label: name, description: "Phase fixture",
    parameters: { type: "object", properties, required } as ToolDefinition["parameters"],
    execute: vi.fn(async () => receipt()),
    renderCall: () => new Text("Native heading", 0, 0),
    renderResult: () => new Text("Native body", 0, 0),
  };
}

it("keeps the assistant insertion across a draw between two streaming cards", () => {
  initTheme();
  const {root, chat} = nativeTranscript();
  const calls = new CallHistory(), assistant = new AssistantMessageComponent();
  const read = definition("read", {path: string}, ["path"]), bash = definition("bash", {command: string}, ["command"]);
  const declarations = new Map([[read.name, read.parameters], [bash.name, bash.parameters]]);
  const a = {type: "toolCall", id: "a", name: read.name, arguments: {path: "first.txt"}};
  const b = {type: "toolCall", id: "b", name: bash.name, arguments: {command: "echo second"}};
  const stream = {role: "assistant", content: [a], stopReason: "toolUse"};
  const final = {...stream, content: [a, b]};
  const dispose = attachTranscriptPresentation(root, {calls, getTheme: () => theme, requestRender: vi.fn()});
  try {
    calls.start(stream, declarations);
    assistant.updateContent(stream as never, true);
    chat.addChild(assistant);
    chat.render(120);
    chat.addChild(nativeTool({name: a.name, id: a.id, args: {}, definition: read}));
    chat.render(120);

    calls.update(final, {type: "toolcall_start", contentIndex: 1});
    assistant.updateContent(final as never, true);
    chat.addChild(nativeTool({name: b.name, id: b.id, args: {}, definition: bash}));
    expect(stripTerminalSequences(chat.render(120).join("\n"))).toContain("echo second");

    calls.finalize(final, final, new Map(), declarations);
    assistant.updateContent(final as never, false);
    const text = stripTerminalSequences(chat.render(120).join("\n"));
    expect(text).toContain("first.txt");
    expect(text).toContain("echo second");
  } finally { dispose(); }
});

it("refreshes a completed web caption after same-object updates and invalidation", () => {
  initTheme();
  const def = definition("web_run");
  def.parameters = {type: "object", properties: {search_query: {type: "array", items: {
    type: "object", properties: {q: string}, required: ["q"],
  }}}} as ToolDefinition["parameters"];
  const query = {q: "before"};
  const args = {search_query: [query]};
  const component = nativeTool({name: def.name, id: "web", args, definition: def});
  const {root, chat} = nativeTranscript();
  chat.addChild(component);
  const dispose = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn()});
  const header = () => stripTerminalSequences(component.render(120)[1]!);
  try {
    component.markExecutionStarted();
    const result = {...receipt(), durationMs: 1000};
    component.updateResult(result);
    expect(header()).toContain('1 search "before"');
    query.q = "after";
    component.updateArgs(args);
    expect(header()).toContain('1 search "after"');

    query.q = "expanded";
    component.setExpanded(true);
    expect(header()).toContain('1 search "expanded"');
    component.setExpanded(false);

    args.search_query.push({q: "another"});
    component.invalidate();
    expect(header()).toContain("2 searches");
    result.durationMs = 2000;
    expect(header()).toContain("2.0s");
    args.search_query.length = 0;
    component.updateArgs(args);
    expect(header()).toContain("▸ web_run");
  } finally { dispose(); }
});

const cases = [
  { name: "read", args: { path: "a.txt" }, fields: { path: string, offset: number, limit: number }, required: ["path"],
    pending: "Read", running: "Reading", settled: "Read" },
  { name: "write", args: { path: "a.txt", content: "one\n" }, fields: { path: string, content: string }, required: ["path", "content"],
    pending: "Write", running: "Writing", settled: "Wrote" },
  { name: "edit", args: { path: "a.txt", oldText: "one", newText: "two" }, fields: { path: string, oldText: string, newText: string }, required: ["path", "oldText", "newText"],
    pending: "Edit", running: "Editing", settled: "Edited" },
  { name: "apply_patch", args: { input: patch }, fields: { input: string }, required: ["input"],
    pending: "Edit", running: "Editing", settled: "Edited" },
  ...["bash", "powershell"].map(name => ({ name, args: { command: "echo ready" }, fields: { command: string }, required: ["command"],
    pending: "Run", running: "Running", settled: "Ran" })),
  { name: "exec_command", args: { cmd: "echo ready" }, fields: { cmd: string }, required: ["cmd"],
    pending: "Run", running: "Running", settled: "Ran" },
  { name: "write_stdin", args: { session_id: 42 }, fields: { session_id: number, chars: string }, required: ["session_id"],
    pending: "Check output", running: "Checking output", settled: "Received output", failed: "Output check failed" },
  { name: "write_stdin", args: { session_id: 42, chars: "\n" }, fields: { session_id: number, chars: string }, required: ["session_id"],
    pending: "Send input", running: "Sending input", settled: "Sent input" },
  { name: "grep", args: { pattern: "missing" }, fields: { pattern: string }, required: ["pattern"],
    pending: "Search", running: "Searching", settled: "Searched" },
  { name: "find", args: { pattern: "*.absent" }, fields: { pattern: string }, required: ["pattern"],
    pending: "Find", running: "Searching files", settled: "Searched files" },
  { name: "ls", args: { path: "." }, fields: { path: string }, required: [],
    pending: "List", running: "Listing", settled: "Listed" },
  { name: "exec", args: { code: "return 1" }, fields: { code: string }, required: ["code"],
    pending: "Running code", running: "Running code", settled: "Ran code" },
  { name: "codemode", args: { code: "return 1" }, fields: { code: string }, required: ["code"],
    pending: "Code", running: "Running code", settled: "Ran code" },
].filter(scenario => scenario.name !== "codemode" || piCapabilities(VERSION).codemode);

it.each(cases)("uses native lifecycle facts for $name / $settled without changing outcome styling", scenario => {
  initTheme();
  const def = definition(scenario.name, scenario.fields, scenario.required);
  const component = nativeTool({ name: def.name, id: "live", args: scenario.args, definition: def });
  const native = component as unknown as NativeToolComponent;
  const { root, chat } = nativeTranscript(); chat.addChild(component);
  const fg = vi.fn<RowTheme["fg"]>((kind, text) => theme.fg(kind, text));
  const rowTheme: RowTheme = { bold: text => theme.bold(text), fg };
  const dispose = attachTranscriptPresentation(root, { getTheme: () => rowTheme, requestRender: vi.fn() });
  const header = () => stripTerminalSequences(component.render(120)[1]!);
  try {
    if (scenario.name === "write_stdin") expect(header()).toContain("▸ write_stdin");
    else {
      const neutral = scenario.name === "apply_patch" ? "apply_patch" : scenario.running === "Running code" ? "Run code" : scenario.pending;
      expect(header()).toMatch(new RegExp(`^▸ ${neutral}(?: |$)`));
    }
    component.setArgsComplete();
    expect(header()).toMatch(new RegExp(`^▸ ${scenario.running}(?: |…)`));
    component.markExecutionStarted();
    expect(header()).toMatch(new RegExp(`^▸ ${scenario.running}(?: |…)`));
    component.updateResult(receipt(), true);
    expect(header()).toMatch(new RegExp(`^▸ ${scenario.running}(?: |…)`));
    component.updateResult(scenario.name === "find" ? { ...receipt(), content: [] } : receipt());
    const successful = scenario.name === "exec" ? "Run code" : scenario.settled;
    expect(header()).toMatch(new RegExp(`^▸ ${successful}(?: |$)`));
    if (scenario.name === "exec_command") expect(header()).not.toContain("(exit ");
    if (scenario.name === "find") expect(header()).not.toContain("matches");

    const error = receipt(true);
    component.updateResult(error);
    fg.mockClear();
    const failureLabel = "failed" in scenario ? scenario.failed : scenario.settled;
    expect(header()).toMatch(new RegExp(`^▸ ${failureLabel}(?: |$)`));
    expect(header()).not.toContain("— error");
    expect(fg.mock.calls.some(([kind, text]) => kind === "error" && stripTerminalSequences(text).startsWith(`▸ ${failureLabel}`))).toBe(true);
    for (const width of [1, 8, 24, 80, 120]) {
      expect(component.render(width).every(row => visibleWidth(row) <= width)).toBe(true);
    }
    expect(native.args).toBe(scenario.args);
    expect(native.result).toBe(error);
    expect(native.toolDefinition).toBe(def);
    expect(def.execute).not.toHaveBeenCalled();
    component.setExpanded(true);
    const expanded = component.render(120);
    dispose();
    expect(expanded.slice(2)).toEqual(component.render(120));

    const history = nativeTool({ name: def.name, id: "history", args: scenario.args, definition: def });
    const replay = {...error, role: "toolResult" as const};
    history.updateResult(replay);
    chat.clear(); chat.addChild(history);
    const release = attachTranscriptPresentation(root, { getTheme: () => rowTheme, requestRender: vi.fn() });
    try {
      expect(stripTerminalSequences(history.render(120)[1]!)).toMatch(new RegExp(`^▸ ${failureLabel}(?: |$)`));
    } finally { release(); }
  } finally { dispose(); }
});

it("uses partial and final evidence when a host has no start flag, including partial patch failure", () => {
  initTheme();
  const def = definition("apply_patch", { input: string }, ["input"]);
  const component = nativeTool({ name: def.name, id: "patch", args: { input: patch }, definition: def });
  Reflect.deleteProperty(component, "executionStarted");
  const { root, chat } = nativeTranscript(); chat.addChild(component);
  const release = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  const header = () => stripTerminalSequences(component.render(120)[1]!);
  try {
    expect(header()).toBe("▸ apply_patch");
    component.updateResult(receipt(), true);
    expect(header()).toBe("▸ Editing a.txt (requested +1 -0)…");
    component.updateResult({ ...receipt(true), details: { status: "partial_failure" } });
    expect(header()).toBe("▸ Edited a.txt (requested +1 -0)");
  } finally { release(); }
});

it.each([true, false])("labels only a compatible exec before streamed arguments and execution (%s)", compatible => {
  initTheme();
  const field = compatible ? "code" : "command";
  const def = definition("exec", {[field]: string}, [field]);
  const component = nativeTool({name: "exec", id: "unstarted", args: {}, definition: def});
  const {root, chat} = nativeTranscript();
  chat.addChild(component);
  const dispose = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn()});
  try {
    const row = () => stripTerminalSequences(component.render(100)[1]!);
    expect(row()).toBe(compatible ? "▸ Run code" : "▸ exec");
    component.updateArgs({[field]: "return 1"});
    expect(row()).toBe(compatible ? "▸ Run code" : "▸ exec");
    expect(dispose.targets()).toHaveLength(1);
    expect(def.execute).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["Run", "Read", "Write", "Edit", "Patch", "Code"])("does not conjugate the arbitrary tool name %s", name => {
  initTheme();
  const def = definition(name);
  const component = nativeTool({ name, id: name, args: {}, definition: def });
  const { root, chat } = nativeTranscript(); chat.addChild(component);
  const release = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    component.markExecutionStarted();
    expect(stripTerminalSequences(component.render(120)[1]!)).toBe(`▸ ${name}…`);
    component.updateResult(receipt(true));
    expect(stripTerminalSequences(component.render(120)[1]!)).toBe(`▸ ${name} (1 line)`);
  } finally { release(); }
});

it("keeps group phase separate from mixed/all failures and recomputes it after membership changes", () => {
  initTheme();
  const read = definition("read", { path: string, offset: number, limit: number }, ["path"]);
  const grep = definition("grep", { pattern: string }, ["pattern"]);
  const a = nativeTool({ name: read.name, id: "a", args: { path: "a.txt" }, definition: read });
  const b = nativeTool({ name: grep.name, id: "b", args: { pattern: "value" }, definition: grep });
  const { root, chat } = nativeTranscript(); chat.addChild(a); chat.addChild(b);
  const fg = vi.fn<RowTheme["fg"]>((kind, text) => theme.fg(kind, text));
  const release = attachTranscriptPresentation(root, { getTheme: () => ({ bold: text => theme.bold(text), fg }), requestRender: vi.fn() });
  const header = () => stripTerminalSequences(chat.render(120)[1]!);
  try {
    expect(header()).toBe("▸ Read (1 call) · Search (1 call)");
    b.setArgsComplete();
    a.markExecutionStarted();
    expect(header()).toBe('▸ Reading a.txt · Searching "value"');
    a.updateResult(receipt(true)); b.markExecutionStarted();
    expect(header()).toBe('▸ Read (1 call) · Searching "value" — 1 failed');
    b.updateResult(receipt(true));
    fg.mockClear();
    expect(header()).toBe('▸ Read (1 call) · Searched "value" — 2 failed');
    expect(fg.mock.calls).toContainEqual(["error", "2 failed"]);

    const c = nativeTool({ name: grep.name, id: "c", args: { pattern: "other" }, definition: grep });
    c.setArgsComplete(); chat.addChild(c);
    expect(header()).toBe("▸ Read (1 call) · Searching (2 calls) — 2 failed");
    c.markExecutionStarted();
    expect(header()).toBe("▸ Read (1 call) · Searching (2 calls) — 2 failed");
    chat.removeChild(c);
    expect(header()).toBe('▸ Read (1 call) · Searched "value" — 2 failed');
  } finally { release(); }
});
