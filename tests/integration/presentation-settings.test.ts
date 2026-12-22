import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import transcriptUi from "../../src/index.js";
import { withAccessorChildren } from "../fixtures/native-children.js";
import { settingsChooser } from "../fixtures/settings-chooser.js";
import { defaultSettings } from "../../src/settings.js";

it.each(["data", "accessor"])("%s children: live settings, reload and session navigation retain native body/expansion and restore intent", async (storage) => {
  const dir = await mkdtemp(join(tmpdir(), "transcript-presentation-"));
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", join(dir, "settings.json"));
  initTheme();
  const handlers = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, { handler: (...args: any[]) => any }>();
  let branch: unknown[] = [];
  const parameters = { type: "object", properties: {} };
  const api = {
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
    registerCommand: (name: string, command: { handler: (...args: any[]) => any }) => commands.set(name, command),
    registerShortcut: vi.fn(), getAllTools: () => [{ name: "custom", parameters }], getActiveTools: () => ["custom"],
    appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
  };
  const root = new Container(), chat = new Container(); root.addChild(chat);
  const args = {}, tool = new ToolExecutionComponent("custom", "c1", args, {}, undefined, { requestRender: vi.fn() } as never, dir);
  if (storage === "accessor") withAccessorChildren(tool);
  chat.addChild(tool);
  tool.updateResult({ content: [{ type: "text", text: "NATIVE BODY" }], isError: false, durationMs: 1234 });
  tool.setExpanded(true);
  const native = tool.render(80);
  const bashArgs = { command: 'cd /Users/example/' + 'long-directory/'.repeat(12) + 'project && git status' };
  const bash = new ToolExecutionComponent('bash', 'b1', bashArgs, {}, undefined, { requestRender: vi.fn() } as never, dir);
  if (storage === "accessor") withAccessorChildren(bash);
  bash.updateResult({ content: [{ type: 'text', text: 'BASH BODY' }], isError: false });
  bash.setExpanded(true);
  const nativeBash = bash.render(80);
  const bashBodies = new Map([1, 12, 48, 80, 180].map(width => [width, bash.render(width)]));
  chat.addChild(bash);
  const ui = {
    theme: { bold: (s: string) => s, fg: (_key: string, s: string) => s }, notify: vi.fn(),
    select: vi.fn(), input: vi.fn(), editor: vi.fn(),
    setWidget: (_key: string, factory: ((root: unknown) => Component) | undefined) => factory?.({ children: root.children, requestRender: vi.fn() }),
  };
  const ctx = { mode: "tui", hasUI: true, ui, sessionManager: { getBranch: () => branch } };
  try {
    transcriptUi(api as never);
    await handlers.get("session_start")!({}, ctx);
    handlers.get("before_provider_request")!({ payload: { tools: [{ name: "custom", parameters }] } }, ctx);
    handlers.get("message_start")!({message: {role: "assistant", content: []}}, ctx);
    const cleaned = handlers.get("message_end")!({ message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "custom", arguments: { displaySummary: "Check original rendering" } }] } });
    tool.updateArgs(cleaned.message.content[0].arguments);
    const reply = {...Reflect.get(tool, "result"), get details() { throw Error("unreadable metadata"); }};
    handlers.get("tool_execution_end")!({toolName: "custom", toolCallId: "c1", result: reply, durationMs: 1234, isError: false}, ctx);
    branch.push({type: "message", message: cleaned.message},
      {type: "message", message: {role: "toolResult", toolName: "custom", toolCallId: "c1", ...Reflect.get(tool, "result")}},
      {type: "message", message: {role: "assistant", stopReason: "toolUse", content: [{type: "toolCall", id: "b1", name: "bash", arguments: bashArgs}]}},
      {type: "message", message: {role: "toolResult", toolName: "bash", toolCallId: "b1", ...Reflect.get(bash, "result")}});
    expect(tool.render(80)[1]).toContain("Check original rendering");
    expect(tool.render(80).slice(2)).toEqual(native);
    expect(tool.render(80)[1]).toContain("(1.2s)");
    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Tool duration: on").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    const durationOffDisk = await readFile(join(dir, "settings.json"), "utf8");
    expect(JSON.parse(durationOffDisk).display.toolDuration).toBe(false);
    expect(tool.render(80)[1]).not.toContain("(1.2s)");
    expect(tool.render(80).slice(2)).toEqual(native);

    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Tool duration: off").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(await readFile(join(dir, "settings.json"), "utf8")).toBe(durationOffDisk);
    expect(tool.render(80)[1]).not.toContain("(1.2s)");
    await handlers.get("session_start")!({ reason: "reload" }, ctx);
    expect(tool.render(80)[1]).not.toContain("(1.2s)");

    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Tool duration: off").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(tool.render(80)[1]).toContain("(1.2s)");
    expect(tool.render(80).slice(2)).toEqual(native);
    ui.select.mockResolvedValueOnce("Tool purpose").mockResolvedValueOnce("Generate purpose: on").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    const startPrompt = () => handlers.get("before_agent_start")!({systemPrompt: "Fixture prompt"}, ctx);
    const request = () => handlers.get("before_provider_request")!({payload: {tools: [{name: "custom", parameters}]}}, ctx);
    expect(startPrompt()?.systemPrompt).toContain("displaySummary");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(JSON.parse(await readFile(join(dir, "settings.json"), "utf8")).intent.enabled).toBe(false);
    expect(tool.render(80)[1]).not.toContain("Check original rendering");
    expect(tool.render(80)[1]).toMatch(/^▾/);
    expect(tool.render(80).slice(2)).toEqual(native);
    // Pi may retry after agent_end. The provider schema must still match the prompt.
    handlers.get("agent_end")?.({}, ctx);
    expect(request().tools[0].parameters.properties).toHaveProperty("displaySummary");
    handlers.get("agent_settled")?.({}, ctx);
    expect(startPrompt()).toBeUndefined();
    expect(request().tools[0].parameters.properties).not.toHaveProperty("displaySummary");
    ui.select.mockResolvedValueOnce("Tool purpose").mockResolvedValueOnce("Generate purpose: off").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(tool.render(80)[1]).toContain("Check original rendering");
    handlers.get("session_shutdown")!({}, ctx);
    expect(tool.render(80)).toEqual(native);
    transcriptUi(api as never);
    await handlers.get("session_start")!({}, ctx);
    expect(tool.render(80)[1]).toContain("Check original rendering");
    const savedBranch = branch; branch = [];
    await handlers.get("session_start")!({ reason: "new" }, ctx);
    expect(tool.render(80)[1]).not.toContain("Check original rendering");
    branch = savedBranch; handlers.get("session_tree")!({}, ctx);
    expect(tool.render(80)[1]).toContain("Check original rendering");
    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Purpose display width: 48").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    ui.input.mockResolvedValueOnce("8");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(stripTerminalSequences(tool.render(80)[1]!)).toContain("Check o…");
    expect(tool.render(80).slice(2)).toEqual(native);
    const beforeCancel = tool.render(80);
    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Purpose display width: 8").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel");
    ui.input.mockResolvedValueOnce("20");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(tool.render(80)).toEqual(beforeCancel);
    expect(bash.render(80)[1]).toContain('git status');
    ui.select.mockResolvedValueOnce('Summary details').mockResolvedValueOnce('Command preview: Compact').mockResolvedValueOnce('Raw').mockResolvedValueOnce('Back').mockResolvedValueOnce('Save');
    await commands.get('transcript-ui')!.handler('settings', ctx);
    const rawDisk = await readFile(join(dir, 'settings.json'), 'utf8');
    expect(JSON.parse(rawDisk).display.commandPreview).toBe('raw');
    expect(bash.render(80)[1]).not.toContain('git status');
    expect(bash.render(80).slice(2)).toEqual(nativeBash);
    expect(Reflect.get(bash, 'args')).toBe(bashArgs);
    for (const [width, body] of bashBodies) {
      expect(bash.render(width).slice(2)).toEqual(body);
      expect(bash.render(width).slice(0, 2).every(line => visibleWidth(line) <= width)).toBe(true);
    }
    ui.select.mockResolvedValueOnce('Summary details').mockResolvedValueOnce('Command preview: Raw').mockResolvedValueOnce('Compact').mockResolvedValueOnce('Back').mockResolvedValueOnce('Cancel');
    await commands.get('transcript-ui')!.handler('settings', ctx);
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe(rawDisk);
    expect(bash.render(80)[1]).not.toContain('git status');
    ui.select.mockResolvedValueOnce('Summary details').mockResolvedValueOnce('Command preview: Raw').mockResolvedValueOnce(undefined).mockResolvedValueOnce('Back').mockResolvedValueOnce('Cancel');
    await commands.get('transcript-ui')!.handler('settings', ctx);
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe(rawDisk);
    await handlers.get('session_start')!({ reason: 'reload' }, ctx);
    expect(bash.render(80)[1]).not.toContain('git status');
    expect(bash.render(80).slice(2)).toEqual(nativeBash);
    ui.select.mockResolvedValueOnce('Summary details').mockResolvedValueOnce('Command preview: Raw').mockResolvedValueOnce('Compact').mockResolvedValueOnce('Back').mockResolvedValueOnce('Save');
    await commands.get('transcript-ui')!.handler('settings', ctx);
    expect(bash.render(80)[1]).toContain('git status');
    expect(bash.render(80).slice(2)).toEqual(nativeBash);
    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Total row width: Auto").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    ui.input.mockResolvedValueOnce("24");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(visibleWidth(tool.render(80)[1]!)).toBeLessThanOrEqual(24);
    expect(tool.render(80).slice(2)).toEqual(native);

    const path = join(dir, "settings.json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    const rules = [{matchAny: {tools: ["bash"]}, heading: {completed: "Checked"}}, {matchAny: {operations: ["file-change"]}}];
    saved.grouping.rules = rules;
    await writeFile(path, JSON.stringify(saved));
    const anotherBash = new ToolExecutionComponent("bash", "b2", {command: "printf second"}, {}, undefined,
      {requestRender: vi.fn()} as never, dir);
    anotherBash.updateResult({content: [], isError: false});
    chat.addChild(anotherBash);
    expect(stripTerminalSequences(chat.render(80).join("\n"))).toContain("2 commands");
    await handlers.get("session_start")!({reason: "reload"}, ctx);
    expect(stripTerminalSequences(chat.render(80).join("\n"))).toMatch(/Chec… · Ran 2 commands/);

    ui.select.mockResolvedValueOnce("Tool purpose").mockResolvedValueOnce("Generate purpose: on").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    const afterIntent = JSON.parse(await readFile(path, "utf8"));
    expect(afterIntent.intent.enabled).toBe(false);
    expect(afterIntent.grouping.rules).toEqual(rules);
    expect(stripTerminalSequences(chat.render(80).join("\n"))).toMatch(/Chec… · Ran 2 commands/);
    expect(ui.notify.mock.calls.filter((call) => call[1] === "error")).toEqual([]);
  } finally {
    handlers.get("session_shutdown")?.({}, ctx);
    vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true });
  }
});

it("changes rule precedence only on Save and keeps moved headings tied to their rule", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcript-grouping-menu-"));
  const path = join(dir, "settings.json");
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", path);
  initTheme();
  const narrow = {matchAny: {tools: ["bash"]}, heading: {completed: "Shell"}};
  const broad = {matchAny: {tools: ["bash", "powershell"]}, heading: {completed: "Commands"}};
  const initial = defaultSettings();
  initial.grouping.rules = Array.from({length: 8}, (_, i) => ({matchAny: {tools: ["other_" + i]}})).concat([narrow, broad]);
  const stored = JSON.stringify({version: 1, ...initial});
  await writeFile(path, stored);

  const handlers = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, {handler: (...args: any[]) => any}>();
  const api = {
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
    registerCommand: (name: string, command: {handler: (...args: any[]) => any}) => commands.set(name, command),
    registerShortcut: vi.fn(), getAllTools: () => [], getActiveTools: () => [], appendEntry: vi.fn(),
  };
  const root = new Container(), chat = new Container(); root.addChild(chat);
  for (const [i, name] of ["bash", "bash", "powershell"].entries()) {
    const tool = new ToolExecutionComponent(name, String(i), {command: "echo x"}, {}, undefined, {requestRender: vi.fn()} as never, dir);
    tool.updateResult({content: [], isError: false});
    chat.addChild(tool);
  }
  const ui = {
    theme: {bold: (s: string) => s, fg: (_key: string, s: string) => s},
    select: vi.fn(), input: vi.fn(), editor: vi.fn(), notify: vi.fn(),
    custom: vi.fn(),
    setWidget: (_key: string, factory: ((root: unknown) => Component) | undefined) => factory?.({children: root.children, requestRender: vi.fn()}),
  };
  const ctx = {mode: "tui", hasUI: true, ui, sessionManager: {getBranch: () => []}};
  const screen = () => stripTerminalSequences(chat.render(100).join("\n"));
  const reorder = (exit: "Cancel" | "Save") => {
    const steps = [
      {title: "Rules", choose: "Rule 10 · bash, powershell — Auto / Commands", resize: 7},
      {title: "Rules", choose: "Back"},
    ];
    ui.custom.mockImplementation(settingsChooser(steps));
    ui.select.mockResolvedValueOnce("Tools & groups").mockResolvedValueOnce("Rules (10)")
      .mockResolvedValueOnce("Move up").mockResolvedValueOnce("Back").mockResolvedValueOnce(exit);
    return steps;
  };
  try {
    transcriptUi(api as never);
    await handlers.get("session_start")!({}, ctx);
    expect(screen()).toContain("Shell · Ran 2 commands");
    const cancel = reorder("Cancel");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(cancel).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(stored);
    expect(screen()).toContain("Shell · Ran 2 commands");

    const save = reorder("Save");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(save).toEqual([]);
    expect(screen()).toContain("Commands · Ran 3 commands");
    expect(screen()).not.toContain("Shell · Ran 2 commands");
    expect(JSON.parse(await readFile(path, "utf8")).grouping.rules.slice(-2)).toEqual([broad, narrow]);

    const reopened = [
      {title: "Rules", choose: "Rule 09 · bash, powershell — Auto / Commands"},
      {title: "Rule 09 · Auto / Commands"},
      {title: "Rules"},
    ];
    ui.custom.mockImplementation(settingsChooser(reopened));
    ui.select.mockResolvedValueOnce("Tools & groups").mockResolvedValueOnce("Rules (10)")
      .mockResolvedValueOnce("Edit").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel");
    await commands.get("transcript-ui")!.handler("settings", ctx);
    expect(reopened).toEqual([]);
    expect(ui.notify.mock.calls.filter(call => call[1] === "error")).toEqual([]);
  } finally {
    handlers.get("session_shutdown")?.({}, ctx);
    vi.unstubAllEnvs();
    await rm(dir, {recursive: true, force: true});
  }
});
