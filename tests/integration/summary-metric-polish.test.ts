import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createWriteToolDefinition, createBashToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  defineTool, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { relatedGroupingPolicy } from "../../src/grouping-policy.js";
import { attachTranscriptPresentation } from "../../src/wiring.js";
const errorColor = "\x1b[31m";
const theme = { bold: (s: string) => s, fg: (kind: string, s: string) => kind === "error" ? errorColor + s + "\x1b[39m" : s };

it("uses real Write contents, keeps native bodies, and handles partial/error/recovery and changed args", async () => {
  initTheme();
  const dir = await mkdtemp(join(tmpdir(), "write-lines-"));
  const root = new Container(), chat = new Container(); root.addChild(chat);
  let detach = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
  try {
    const definition = defineTool({ ...createWriteToolDefinition(dir), name: "renamed_writer" });
    const args = { path: "file.txt", content: "a\nb\nc\n" };
    const output = await definition.execute("write", args, undefined, undefined, {} as never);
    expect(await readFile(join(dir, args.path), "utf8")).toBe(args.content);
    const tool = new ToolExecutionComponent(definition.name, "write", args, {}, definition, { requestRender: vi.fn() } as never, dir);
    tool.markExecutionStarted();
    tool.updateResult({ ...output, isError: false }); tool.setExpanded(true);
    const widths = [1, 12, 48, 120, 180];
    const native = new Map(widths.map(w => [w, tool.render(w)]));
    chat.addChild(tool);
    const summary = () => stripTerminalSequences(tool.render(120).slice(0, 2).join("\n"));
    expect(summary()).toContain('Wrote file.txt (3 lines)');
    for (const width of widths) {
      expect(tool.render(width).slice(2)).toEqual(native.get(width));
      expect(tool.render(width).slice(0, 2).every(s => visibleWidth(s) <= width)).toBe(true);
    }
    tool.updateResult({ ...output, isError: true });
    expect(tool.render(120).join("\n")).toContain(errorColor);
    expect(summary()).not.toContain('3 lines');
    tool.updateResult({ ...output, isError: false }, true);
    expect(summary()).not.toContain('3 lines');
    args.content = '';
    const emptyOutput = await definition.execute('empty', args, undefined, undefined, {} as never);
    expect(await readFile(join(dir, args.path), 'utf8')).toBe('');
    tool.updateResult({ ...emptyOutput, isError: false });
    expect(summary()).toContain('(0 lines)');
    detach();
    detach = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn() });
    expect(summary()).toContain('(0 lines)');
    tool.updateArgs({ path: 'file.txt', content: undefined });
    expect(summary()).not.toMatch(/\(\d+ lines?\)/);
  } finally { detach(); await rm(dir, { recursive: true, force: true }); }
});

it("does not sum Write receipts when writers are explicitly grouped as exploration", () => {
  initTheme();
  const root = new Container(), chat = new Container(); root.addChild(chat);
  for (const id of ['one', 'two']) {
    const definition = defineTool({ ...createWriteToolDefinition('/tmp'), name: 'writer' });
    const tool = new ToolExecutionComponent('writer', id, { path: id, content: 'a\nb' }, {}, definition, { requestRender: vi.fn() } as never, '/tmp');
    tool.updateResult({ content: [{ type: 'text', text: 'receipt' }], isError: false }); chat.addChild(tool);
  }
  const detach = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(), grouping: relatedGroupingPolicy({ writer: 'explore' }) });
  try {
    expect(stripTerminalSequences(chat.render(120).join('\n'))).toBe('\n▸ Wrote (2 calls)');
    detach.targets()[0]!.setExpanded(true);
    expect(stripTerminalSequences(chat.render(120).join('\n'))).toContain('Wrote one (2 lines)');
  } finally { detach(); }
});

it.each([
  ["bash", false], ["bash", true], ["powershell", false], ["powershell", true],
] as const)("omits %s output totals on success and failure (grouped: %s)", (name, grouped) => {
  initTheme();
  const root = new Container(), chat = new Container(); root.addChild(chat);
  const definition = (name === "bash" ? createBashToolDefinition : createPowerShellToolDefinition)("/tmp");
  const tools = [0, 1].map(i => {
    const tool = new ToolExecutionComponent(name, String(i), { command: 'echo example' }, {}, definition, { requestRender: vi.fn() } as never, '/tmp');
    tool.markExecutionStarted();
    tool.updateResult({ content: [{ type: 'text', text: 'a\nb\nc' }], isError: i === 1 });
    chat.addChild(tool); return tool;
  });
  const detach = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(),
    grouping: relatedGroupingPolicy({ [name]: grouped ? 'explore' : 'standalone' }) });
  try {
    for (const tool of tools) {
      const summary = stripTerminalSequences(tool.render(120).slice(0, grouped && tool === tools[0] ? 3 : 2).join('\n'));
      expect(summary).not.toMatch(/\(\d+ lines?\)/);
    }
    const screen = stripTerminalSequences(chat.render(120).join('\n'));
    expect(screen).toContain(grouped ? 'Ran 2 commands — 1 failed' : 'Ran echo example');
    expect(chat.render(120).join("\n")).toContain(errorColor);
    expect(screen).not.toMatch(/\(\d+ lines?\)/);
  } finally { detach(); }
});

it("distinguishes empty, missing, and image output in individual rows without summing generic group output", () => {
  initTheme();
  const root = new Container(), chat = new Container(); root.addChild(chat);
  const definition = defineTool({name: "query", label: "Query", description: "Fixture", parameters: {type: "object"},
    execute: async () => { throw new Error("Unexpected execution"); },
    renderResult: () => new Text("ORIGINAL OUTPUT", 0, 0)});
  const make = (id: string) => new ToolExecutionComponent("query", id, {}, {showImages: false}, definition, {requestRender: vi.fn()} as never, "/tmp");
  const a = make("a"), b = make("b");
  const text = (value: string) => ({type: "text" as const, text: value});
  a.updateResult({content: [text("one\ntwo")], isError: false});
  b.updateResult({content: [text("")], isError: false});
  for (const tool of [a, b]) chat.addChild(tool);
  const detach = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn(), grouping: relatedGroupingPolicy({query: "read"})});
  const screen = () => stripTerminalSequences(chat.render(120).join("\n"));
  try {
    const group = detach.targets()[0]!;
    group.setExpanded(true);
    expect(group.label).toBe("▾ 2 tool calls");
    expect(screen()).toContain("query (0 lines)");
    b.updateResult({content: [], isError: false});
    expect(group.label).toBe("▾ 2 tool calls");
    expect(screen()).not.toMatch(/0 lines|lines unknown|no output/i);

    const image = {type: "image" as const, data: "payload", mimeType: "image/png"};
    b.markExecutionStarted();
    b.updateResult({content: [text("caption\nsecond caption line"), image], isError: true});
    expect(stripTerminalSequences(group.label)).toBe("▾ 2 tool calls — 1 failed");
    expect(screen()).toContain("query (image)");
    b.setExpanded(true);
    expect(screen()).toContain("ORIGINAL OUTPUT");
    expect(screen()).not.toContain("2 tool calls — 1 failed (");
  } finally { detach(); }
});

it("keeps the real operation under a grouping override and never adds PowerShell output to Read totals", () => {
  initTheme();
  const root = new Container(), chat = new Container(); root.addChild(chat);
  for (const path of ["/tmp/first", "/tmp/second"]) {
    const tool = new ToolExecutionComponent("read", path, {path}, {}, createReadToolDefinition("/tmp"), {requestRender: vi.fn()} as never, "/tmp");
    tool.updateResult({content: [{type: "text", text: "text"}], isError: false});
    chat.addChild(tool);
  }
  const detach = attachTranscriptPresentation(root, {getTheme: () => theme, requestRender: vi.fn(), grouping: relatedGroupingPolicy({read: "change", powershell: "change"})});
  try {
    const group = detach.targets()[0]!;
    expect(group.label).toBe("▸ Read 2 files (2 lines)");
    const shell = new ToolExecutionComponent("powershell", "shell", {command: "Get-ChildItem"}, {}, createPowerShellToolDefinition("/tmp"),
      {requestRender: vi.fn()} as never, "/tmp");
    shell.updateResult({content: [{type: "text", text: "NATIVE-PS\nsecond line"}], isError: true, durationMs: 1200});
    chat.addChild(shell);
    shell.setExpanded(true);
    expect(stripTerminalSequences(group.label)).toBe("▾ Read 2 files (2 lines) · Ran Get-ChildItem — 1 failed");
    expect(stripTerminalSequences(shell.render(120).join("\n"))).toContain("Ran Get-ChildItem (1.2s)");
    expect(stripTerminalSequences(shell.render(120).join("\n"))).toContain("NATIVE-PS");
  } finally { detach(); }
});
