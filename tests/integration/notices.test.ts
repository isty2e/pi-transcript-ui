import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { AssistantMessageComponent, SettingsSelectorComponent, VERSION, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, Text, stripTerminalSequences, visibleWidth, type Container } from "@earendil-works/pi-tui";
import { SettingsFile, selectedProfile } from "../../src/settings.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";

const shellType = "codex-shell-completion";
const bindingType = "vm-binding-status";

const shellContent = "Background shell completion:\n" + JSON.stringify([
  { session_id: 2, command: "first command", exit_code: 0, output: "FIRST OUTPUT" },
  { session_id: 3, command: "second command", exit_code: 1, output: "SECOND OUTPUT" },
  { session_id: 4, command: "third command", output: "THIRD OUTPUT" },
]);
const bindingStatus = { protocol: 1, id: "binding-status-1", title: "VM bindings unavailable", content: "RENDERER INVENTORY" };

function nativeRenderers(controls: string[], installed: (api: ExtensionAPI) => void): ExtensionFactory {
  return api => {
    const card = (title: string, body: string, expanded: boolean) => {
      const box = new Box(1, 1, line => `\x1b[45m${line}\x1b[49m`);
      box.addChild(new Text(expanded ? body : title + " (native folded card)", 0, 0));
      return new MouseRegion(box, event => {
        if (event.type !== "click" || event.button !== "left") return undefined;
        controls.push(title);
        return { handled: true };
      });
    };
    api.registerMessageRenderer(shellType, (_message, { expanded }) => card("Shell", "NATIVE SHELL BODY", expanded));
    api.registerEntryRenderer(bindingType, (entry, { expanded }) => {
      const data = entry.data as typeof bindingStatus;
      return card(data.title, data.content, expanded);
    });
    installed(api);
  };
}

function clickLine(chat: Container, lines: string[], value: string) {
  const y = lines.findIndex(line => line.includes(value));
  expect(y, `Transcript line: ${value}`).toBeGreaterThanOrEqual(0);
  return chat.handleMouse({ type: "click", button: "left", x: 0, y, width: 100,
    height: lines.length, screenX: 0, screenY: y, shift: false, alt: false, ctrl: false });
}

it("applies profile title colors without changing native bodies, status or checkpoint warnings", async () => {
  const f = await compactionFixture({beforeProduct: [nativeRenderers([], () => {})]});
  f.checkpoint("[OpenAI native compaction checkpoint]");
  f.manager.appendCustomMessageEntry(shellType, shellContent, true, {completionBatchId: "title-color"});
  f.draw();
  const auth = vi.spyOn(f.modelRuntime, "checkAuth").mockResolvedValue({type: "api_key"});
  try {
    await f.owner.session.setModel({...f.owner.session.model!, provider: "anthropic", api: "anthropic-messages"}, {persist: false});
  } finally { auth.mockRestore(); }

  const chat = f.mode.chatContainer;
  f.mode.setToolsExpanded(true);
  const checkpoint = "Compacted from 42,123 tokens";
  const notice = "Background shell completion · 3 sessions";
  const row = (text: string) => chat.render(100).find(line => line.includes(text))!;
  const initialNotice = row(notice), initialCheckpoint = row(checkpoint);
  const narrowNotice = () => chat.render(25).find(line => line.includes("1 failed, 1 unknown"))!;
  const initialNarrow = narrowNotice();
  expect(initialCheckpoint).toBe("▾ " + checkpoint + " · ⚠ Current model cannot reuse checkpoint");
  expect(initialNotice).toBe("▾ " + notice + " — 1 failed, 1 unknown");
  const nativeBodies = () => chat.render(100).filter(line => /NATIVE SHELL BODY|checkpoint summary|OpenAI native compaction checkpoint/.test(line));
  const initialBodies = nativeBodies();
  expect(initialBodies).toHaveLength(2);

  const runner = f.owner.session.extensionRunner;
  const ctx = runner.createCommandContext();
  const open = () => runner.getCommand("transcript-ui")!.handler("settings", ctx);
  const muted = (text: string) => ctx.ui.theme.fg("muted", text);
  const file = new SettingsFile(join(f.directory, "transcript-settings.json"));
  const select = vi.spyOn(ctx.ui, "select");
  vi.spyOn(ctx.ui, "input").mockResolvedValue("Quiet notices");
  const choose = async (...choices: string[]) => {
    select.mockImplementation(async (_title, options) => {
      const choice = choices.shift();
      expect(options).toContain(choice);
      return choice;
    });
    await open();
    expect(choices).toEqual([]);
  };

  select.mockResolvedValueOnce("Appearance").mockResolvedValueOnce("Save");
  const editing = open();
  const preview = await vi.waitFor(() => {
    const component = f.mode.ui.getFocusedComponent();
    expect(component?.render(100).map(stripTerminalSequences)).toContain("Preview");
    return component!;
  });
  const terminal = f.mode.ui.terminal;
  const originalRows = Object.getOwnPropertyDescriptor(terminal, "rows");
  const noticeExample = "Background shell completion · 1 session";
  const checkpointExample = "Compacted from 12,000 tokens";
  const titleExamples = () => preview.render(100).filter(line => line.includes(noticeExample) || line.includes(checkpointExample));
  const expectShortPreview = (title: string) => {
    for (const rows of [8, 12]) {
      Object.defineProperty(terminal, "rows", {configurable: true, value: rows});
      expect(titleExamples()).toEqual([expect.stringContaining(title)]);
    }
  };
  try {
    preview.handleInput?.("\x1b[A");
    preview.handleInput?.("\x1b[A");
    preview.handleInput?.("\x1b[D");
    expect(titleExamples()).toEqual([expect.stringContaining(noticeExample), expect.stringContaining(muted(checkpointExample))]);
    expectShortPreview(muted(checkpointExample));
    preview.handleInput?.("\x1b[A");
    preview.handleInput?.("\x1b[D");
    expectShortPreview(muted(noticeExample));
    preview.handleInput?.("\x1b[C");
    expect(row(checkpoint)).toBe(initialCheckpoint);
    expect((await file.load()).original).toBeUndefined();
  } finally {
    if (originalRows) Object.defineProperty(terminal, "rows", originalRows);
    else Reflect.deleteProperty(terminal, "rows");
    preview.handleInput?.("\x1b");
    await editing;
  }
  vi.spyOn(ctx.ui, "custom").mockResolvedValue(undefined);
  expect(row(checkpoint)).toBe(initialCheckpoint.replace(checkpoint, muted(checkpoint)));
  expect(row(notice)).toBe(initialNotice);
  const saved = await file.load();
  expect(JSON.parse(saved.original!).version).toBe(1);
  expect(selectedProfile(saved.document).settings.display.compactionTitleColor).toBe("muted");

  await choose("Appearance", "Compaction title color: Muted", "Terminal default",
    "Notice title color: Preset (Terminal default)", "Muted", "Back", "Save as new profile…");
  expect(row(checkpoint)).toBe(initialCheckpoint);
  expect(row(notice)).toBe(initialNotice.replace(notice, muted(notice)));
  expect(narrowNotice()).toMatch(/^▾ 1 failed, 1 unknown/);
  expect(narrowNotice()).toBe(initialNarrow);
  const profiles = await file.load();
  expect(JSON.parse(profiles.original!).version).toBe(2);
  expect(selectedProfile(profiles.document).settings.display).toMatchObject({noticeTitleColor: "muted", compactionTitleColor: "terminal"});

  await choose("Appearance", "Compaction title color: Terminal default", "Follow Notice (Muted)", "Back", "Save");
  expect(row(checkpoint)).toBe(initialCheckpoint.replace(checkpoint, muted(checkpoint)));
  expect(selectedProfile((await file.load()).document).settings.display.compactionTitleColor).toBeUndefined();
  await choose("Profile: Quiet notices…", "Use Default");
  expect(row(notice)).toBe(initialNotice);
  expect(row(checkpoint)).toBe(initialCheckpoint.replace(checkpoint, muted(checkpoint)));
  expect(nativeBodies()).toEqual(initialBodies);
});

it("compacts live custom messages, preserves failed and unknown outcomes, and delegates body controls after one click", async () => {
  const controls: string[] = [];
  let publisher: ExtensionAPI | undefined;
  const f = await compactionFixture({ beforeProduct: [nativeRenderers(controls, api => { publisher = api; })] });
  f.draw();
  f.mode.subscribeToAgent();
  const details = { completionBatchId: "completed-shell-batch" };
  publisher!.sendMessage({ customType: shellType, display: true, content: shellContent, details });
  publisher!.sendMessage({ customType: shellType, display: false, content: shellContent, details });
  const chat = f.mode.chatContainer;
  const summary = f.lines()[0] ?? "";
  expect(f.lines()).toHaveLength(1);
  expect(summary).toContain("Background shell completion");
  expect(summary).toContain("1 failed");
  expect(summary).toContain("1 unknown");
  expect(chat.render(100)[0]).not.toContain("\x1b[45m");
  expect(visibleWidth(f.lines(28)[0]!)).toBeLessThanOrEqual(28);
  expect(f.lines(28)[0]).toContain("1 failed, 1 unknown");

  expect(clickLine(chat, f.lines(), summary)?.handled).toBe(true);
  expect(clickLine(chat, f.lines(), "NATIVE SHELL BODY")?.handled).toBe(true);
  expect(controls).toEqual(["Shell"]);
  expect(f.render()).not.toContain("native folded card");

  const id = f.manager.appendCustomMessageEntry(shellType, shellContent, true, details);
  const entry = f.manager.getEntry(id);
  if (entry?.type !== "custom_message") throw new Error("Missing saved message");
  await f.mode.handleEvent({ type: "entry_appended", entry });
  // The legacy fixture only displays this record after a rebuild.
  expect(f.lines().filter(line => line === summary)).toHaveLength(VERSION === "0.85.1" ? 0 : 1);
  expect(f.lines().filter(line => line.includes("NATIVE SHELL BODY"))).toHaveLength(1);
  const entries = JSON.stringify(f.manager.getEntries());

  f.draw();
  expect(f.lines()).toEqual([summary, summary]);
  expect(JSON.stringify(f.manager.getEntries())).toBe(entries);

  expect(clickLine(chat, f.lines(), summary)?.handled).toBe(true);
  await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  expect(f.lines().filter(line => line.includes("Shell (native folded card)"))).toHaveLength(2);
  expect(f.render()).not.toContain("NATIVE SHELL BODY");
});

it("folds a live custom entry in its native slot and preserves bulk disclosure on replay", async () => {
  const controls: string[] = [];
  const f = await compactionFixture({ beforeProduct: [nativeRenderers(controls, () => {})] });
  const chat = f.mode.chatContainer;
  f.draw();

  const stream = new Text("STREAMING RESPONSE", 0, 0);
  chat.addChild(stream);
  f.mode.streamingComponent = stream;
  try {
    const id = f.manager.appendCustomEntry(bindingType, { ...bindingStatus, title: "\x1b[31mVM\x1b[0m\n bindings unavailable" });
    const entry = f.manager.getEntry(id);
    if (entry?.type !== "custom") throw new Error("Missing fixture entry");
    await f.mode.handleEvent({ type: "entry_appended", entry });
    expect(f.lines()).toEqual(["▸ VM bindings unavailable", "STREAMING RESPONSE"]);
  } finally { f.mode.streamingComponent = undefined; }

  const entries = JSON.stringify(f.manager.getEntries());
  f.draw();
  expect(f.lines()).toEqual(["▸ VM bindings unavailable"]);
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("RENDERER INVENTORY");
  expect(clickLine(chat, f.lines(), "RENDERER INVENTORY")?.handled).toBe(true);
  expect(controls).toHaveLength(1);
  f.mode.setToolsExpanded(false);
  expect(f.lines()).toContain("▸ VM bindings unavailable");
  expect(f.render()).not.toContain("RENDERER INVENTORY");
  expect(JSON.stringify(f.manager.getEntries())).toBe(entries);
});

it("keeps ordinary notices between adjacent read calls rather than joining their group", async () => {
  const f = await compactionFixture({ extraTools: ["read"], beforeProduct: [nativeRenderers([], () => {})] });
  const read = (id: string, path: string) => {
    f.manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
      api: "openai-codex-responses", provider: "openai-codex", model: "fixture", usage: usage(), stopReason: "toolUse", timestamp: 1 });
    f.manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false, timestamp: 2,
      content: [{ type: "text", text: "read result" }] });
  };
  read("read-1", "before.txt");
  f.manager.appendCustomEntry(bindingType, bindingStatus);
  read("read-2", "after.txt");
  f.draw();
  expect(f.render().match(/Read .*before\.txt|VM bindings unavailable|Read .*after\.txt/g))
    .toEqual([expect.stringContaining("before.txt"), "VM bindings unavailable", expect.stringContaining("after.txt")]);
  expect(f.render()).not.toMatch(/2 (files|reads|calls)/);
});

it("uses the padding selected in Pi while a notice is folded and a response is streaming", async () => {
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerMessageRenderer(shellType, (_message, { expanded, outputPad }) => {
      const box = new Box(outputPad, 1);
      box.addChild(new Text(expanded ? "PRODUCER BODY" : "FOLDED CARD", 0, 0));
      return new MouseRegion(box, () => undefined);
    });
  }] });
  f.checkpoint("CHECKPOINT BODY");
  f.manager.appendCustomMessageEntry(shellType, shellContent, true, { completionBatchId: "padding-test" });
  f.draw();
  const stream = new AssistantMessageComponent();
  const chat = f.mode.chatContainer;
  chat.addChild(stream);
  f.mode.streamingComponent = stream;
  try {
    // Drive Pi's selector callback without mounting the settings dialog.
    vi.spyOn(f.mode, "showSelector").mockImplementation(create => {
      const { component: selector } = create(() => {});
      if (!(selector instanceof SettingsSelectorComponent)) throw new Error("Missing Pi settings selector");
      const list = selector.getSettingsList();
      list.selectItem("output-padding");
      list.handleInput("\r");
    });
    expect(f.lines()).toContain("▸ Compacted from 42,123 tokens");
    f.mode.showSettingsSelector();
    expect(f.lines()).toContain(" ▸ Compacted from 42,123 tokens");
    expect(clickLine(chat, f.lines(), " ▸ Background shell completion")?.handled).toBe(true);
    expect(f.lines()).toContain(" PRODUCER BODY");
  } finally { f.mode.streamingComponent = undefined; }
});

it("leaves opaque, already compact, and unmounted entries to Pi", async () => {
  const box = (text: string) => {
    const component = new Box(1, 1);
    component.addChild(new Text(text, 0, 0));
    return component;
  };
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerEntryRenderer("opaque-notice", () => box("NATIVE OPAQUE"));
    api.registerEntryRenderer(bindingType, entry => {
      const data = entry.data as { id: string };
      if (data.id === "no-visual-body") return undefined;
      if (data.id === "empty-box") return new MouseRegion(new Box(1, 1), () => undefined);
      if (data.id === "one-line-body") return new Text("NATIVE SINGLE LINE", 0, 0);
      return box("NATIVE INVALID NOTICE");
    });
  }] });
  f.manager.appendCustomEntry("opaque-notice", bindingStatus);
  f.manager.appendCustomEntry(bindingType, { ...bindingStatus, protocol: 2 });
  f.manager.appendCustomEntry(bindingType, { ...bindingStatus, id: "one-line-body" });
  f.manager.appendCustomEntry(bindingType, { ...bindingStatus, id: "no-visual-body" });
  f.manager.appendCustomEntry(bindingType, { ...bindingStatus, id: "empty-box" });
  f.draw();
  expect(f.lines().filter(Boolean).map(line => line.trim()))
    .toEqual(["NATIVE OPAQUE", "NATIVE INVALID NOTICE", "NATIVE SINGLE LINE"]);
  const withProduct = f.lines();

  await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  f.draw();
  expect(f.lines()).toEqual(withProduct);
});

it.each(["click", "bulk"] as const)("keeps the original folded card when %s expansion is declined", async action => {
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerEntryRenderer(bindingType, (_entry, { expanded }) => {
      if (expanded) return undefined;
      const box = new Box(1, 1);
      box.addChild(new Text("NATIVE FOLDED FALLBACK", 0, 0));
      return new MouseRegion(box, () => undefined);
    });
  }] });
  f.manager.appendCustomEntry(bindingType, bindingStatus);
  f.draw();
  expect(f.lines()).toEqual(["▸ VM bindings unavailable"]);
  if (action === "click") expect(clickLine(f.mode.chatContainer, f.lines(), "▸ VM bindings unavailable")?.handled).toBe(true);
  else f.mode.setToolsExpanded(true);

  const expectNativeFolded = () => {
    expect(f.lines().map(line => line.trim()).filter(line => line === "NATIVE FOLDED FALLBACK"))
      .toEqual(["NATIVE FOLDED FALLBACK"]);
    expect(f.render()).not.toContain("▸ VM bindings unavailable");
  };
  expectNativeFolded();

  if (action === "bulk") {
    f.mode.setToolsExpanded(false);
    f.mode.setToolsExpanded(true);
    expectNativeFolded();
    await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    expect(f.render()).not.toContain("NATIVE FOLDED FALLBACK");
  }
});
