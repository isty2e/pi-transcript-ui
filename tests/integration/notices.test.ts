import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { AssistantMessageComponent, CustomMessageComponent, SettingsSelectorComponent, VERSION,
  type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, Text, TruncatedText, stripTerminalSequences, visibleWidth, type Container } from "@earendil-works/pi-tui";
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

function blockSpacingEditor(fixture: Awaited<ReturnType<typeof compactionFixture>>) {
  const runner = fixture.owner.session.extensionRunner, ctx = runner.createCommandContext();
  vi.spyOn(ctx.ui, "custom").mockResolvedValue(undefined);
  const select = vi.spyOn(ctx.ui, "select");
  return {ctx, async save(from: string, to: "Normal" | "Compact") {
    for (const answer of ["Appearance", "Block spacing: " + from, to, "Back", "Save"]) select.mockResolvedValueOnce(answer);
    await runner.getCommand("transcript-ui")!.handler("settings", ctx);
  }};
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
  const notice = "Received output · 3 sessions";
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
  const noticeExample = "Received output · 1 session";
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

it("shows an empty shell delivery without creating a tool call", async () => {
  const f = await compactionFixture({beforeProduct: [nativeRenderers([], () => {})]});
  const content = "Background shell completion:\n" + JSON.stringify([{session_id: 9, command: "true", exit_code: 0, output: ""}]);
  f.manager.appendCustomMessageEntry(shellType, content, true, {completionBatchId: "empty"});
  f.draw();
  expect(f.lines()).toEqual(["", "▸ No new output · 1 session"]);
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
  const summary = f.lines()[1] ?? "";
  expect(f.lines()).toEqual(["", expect.stringContaining("Received output")]);
  expect(summary).toContain("Received output");
  expect(summary).toContain("1 failed");
  expect(summary).toContain("1 unknown");
  expect(chat.render(100)[1]).not.toContain("\x1b[45m");
  expect(visibleWidth(f.lines(28)[1]!)).toBeLessThanOrEqual(28);
  expect(f.lines(28)[1]).toContain("1 failed, 1 unknown");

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
  expect(f.lines()).toEqual(["", summary, "", summary]);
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
    expect(f.lines()).toEqual(["", "▸ VM bindings unavailable", "STREAMING RESPONSE"]);
  } finally { f.mode.streamingComponent = undefined; }

  const entries = JSON.stringify(f.manager.getEntries());
  f.draw();
  expect(f.lines()).toEqual(["", "▸ VM bindings unavailable"]);
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("RENDERER INVENTORY");
  expect(clickLine(chat, f.lines(), "RENDERER INVENTORY")?.handled).toBe(true);
  expect(controls).toHaveLength(1);
  f.mode.setToolsExpanded(false);
  expect(f.lines()).toContain("▸ VM bindings unavailable");
  expect(f.render()).not.toContain("RENDERER INVENTORY");
  expect(JSON.stringify(f.manager.getEntries())).toBe(entries);
});

it.each(["message", "entry"] as const)("keeps a %s notice boundary through spacing changes, disclosure and replay", async source => {
  const controls: string[] = [];
  const f = await compactionFixture({ extraTools: ["read"], beforeProduct: [nativeRenderers(controls, () => {})] });
  const read = (id: string, path: string) => {
    f.manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
      api: "openai-codex-responses", provider: "openai-codex", model: "fixture", usage: usage(), stopReason: "toolUse", timestamp: 1 });
    f.manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false, timestamp: 2,
      content: [{ type: "text", text: "read result" }] });
  };
  read("read-1", "before.txt");
  if (source === "entry") f.manager.appendCustomEntry(bindingType, bindingStatus);
  else f.manager.appendCustomMessageEntry(shellType, shellContent, true, {completionBatchId: "between-tools"});
  read("read-2", "after.txt");
  f.draw();

  const title = source === "entry" ? "VM bindings unavailable" : "Received output";
  const body = source === "entry" ? "RENDERER INVENTORY" : "NATIVE SHELL BODY";
  const click = (label: string) => clickLine(f.mode.chatContainer, f.lines(), label);
  const assertBoundary = (rows: string[], spacing: "normal" | "compact", open = false) => {
    const before = rows.findIndex(line => line.includes("before.txt"));
    const notice = rows.findIndex(line => line.includes(title));
    const after = rows.findIndex(line => line.includes("after.txt"));
    const gap = spacing === "normal" ? [""] : [];
    expect(before).toBeGreaterThanOrEqual(0);
    expect(notice).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(notice);
    expect(rows.slice(before + 1, notice)).toEqual(gap);
    if (open) expect(rows.slice(notice + 1, after).map(line => line.trim())).toEqual(["", body, "", ...gap]);
    else expect(rows.slice(notice + 1, after)).toEqual(gap);
  };
  const spacing = blockSpacingEditor(f);

  assertBoundary(f.lines(), "normal");
  expect(click(title)?.handled).toBe(true);
  assertBoundary(f.lines(), "normal", true);
  expect(click(body)?.handled).toBe(true);
  await spacing.save("Preset (Normal)", "Compact");
  assertBoundary(f.lines(), "compact", true);
  expect(click(body)?.handled).toBe(true);
  expect(controls).toEqual(Array(2).fill(source === "entry" ? title : "Shell"));
  expect(click(title)?.handled).toBe(true);
  assertBoundary(f.lines(), "compact");

  const entries = JSON.stringify(f.manager.getEntries());
  f.draw();
  assertBoundary(f.lines(), "compact");
  await spacing.save("Compact", "Normal");
  assertBoundary(f.lines(), "normal");
  expect(JSON.stringify(f.manager.getEntries())).toBe(entries);
});

it.each(["before mount", "after mount"])("keeps native notice spacing when the host wraps its render method %s", async timing => {
  const f = await compactionFixture({beforeProduct: [nativeRenderers([], () => {})]});
  f.manager.appendCustomMessageEntry(shellType, shellContent, true, {completionBatchId: "wrapped-layout"});
  const prototype = CustomMessageComponent.prototype;
  const original = prototype.render, descriptor = Object.getOwnPropertyDescriptor(prototype, "render");
  const wrap = () => Object.defineProperty(prototype, "render", {
    configurable: true, writable: true,
    value(this: CustomMessageComponent, width: number) { return original.call(this, width); },
  });

  try {
    if (timing === "before mount") wrap();
    f.draw();
    if (timing === "after mount") {
      expect(f.lines()[1]).toMatch(/^▸ Received output/);
      wrap();
      f.mode.chatContainer.invalidate();
    }

    const card = () => f.lines().slice(0, 4).map(line => line.trim());
    const folded = ["", "", "Shell (native folded card)", ""];
    expect(card()).toEqual(folded);
    await blockSpacingEditor(f).save("Preset (Normal)", "Compact");
    expect(card()).toEqual(folded);
    f.mode.setToolsExpanded(true);
    expect(card()).toEqual(["", "", "NATIVE SHELL BODY", ""]);
  } finally {
    if (descriptor) Object.defineProperty(prototype, "render", descriptor);
    else Reflect.deleteProperty(prototype, "render");
  }
});

it("requests a repaint on saving block spacing even without tool presentation or notifications", async () => {
  const f = await compactionFixture({rejectToolAttachment: true, beforeProduct: [nativeRenderers([], () => {})]});
  f.manager.appendCustomEntry(bindingType, bindingStatus);
  f.draw();
  expect(f.lines()).toEqual(["", "▸ VM bindings unavailable"]);
  const spacing = blockSpacingEditor(f);
  vi.spyOn(spacing.ctx.ui, "notify").mockImplementation(() => {});
  const ui = f.mode.ui, original = ui.requestRender;
  let repaint = false;
  ui.requestRender = () => { repaint = true; };
  try {
    await spacing.save("Preset (Normal)", "Compact");
    expect(repaint).toBe(true);
    expect(f.lines()).toEqual(["▸ VM bindings unavailable"]);
  } finally { ui.requestRender = original; }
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
    expect(clickLine(chat, f.lines(), " ▸ Received output")?.handled).toBe(true);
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

function clickableNotice(title: string, body: string, open: boolean) {
  const box = new Box(1, 1, line => "\x1b[45m" + line + "\x1b[49m");
  const update = () => {
    box.clear();
    box.addChild(open ? new Text(body, 0, 0) : new TruncatedText(title));
  };
  update();
  return new MouseRegion(box, event => {
    if (event.type !== "click" || event.button !== "left") return undefined;
    open = !open;
    update();
    return { handled: true };
  });
}

it("uses the renderer's folded line independently of the source type across live delivery and replay", async () => {
  const type = "external-state-change";
  const title = "Tools updated · 19 (built-in output shortcut)";
  const body = "TOOLS AND CONTRACTS";
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerEntryRenderer(type, (_entry, { expanded }) => clickableNotice(title, body, expanded));
  }] });
  const chat = f.mode.chatContainer, stream = new Text("ONGOING REPLY", 0, 0);
  const raw = () => chat.render(100).join("\n");
  f.draw();
  chat.addChild(stream);
  f.mode.streamingComponent = stream;
  try {
    const id = f.manager.appendCustomEntry(type, { opaque: true });
    const entry = f.manager.getEntry(id);
    if (!entry) throw new Error("Missing fixture entry");
    await f.mode.handleEvent({ type: "entry_appended", entry });
    expect(f.lines().map(line => line.trim())).toEqual(["", title, "ONGOING REPLY"]);
  } finally {
    f.mode.streamingComponent = undefined;
  }

  f.mode.setToolsExpanded(true);
  f.draw();
  expect(f.render()).toContain(body);
  expect(f.render()).not.toContain(title);
  f.mode.setToolsExpanded(false);
  expect(f.lines().slice(0, 2).map(line => line.trim())).toEqual(["", title]);
  expect(raw()).not.toContain("\x1b[45m");
  expect(visibleWidth(f.lines(12)[1]!)).toBeLessThanOrEqual(12);

  expect(clickLine(chat, f.lines(), title)?.handled).toBe(true);
  expect(f.render()).toContain(body);
  expect(raw()).toContain("\x1b[45m");
  expect(clickLine(chat, f.lines(), body)?.handled).toBe(true);
  expect(f.lines().slice(0, 2).map(line => line.trim())).toEqual(["", title]);
  expect(f.render()).not.toContain(body);
});

it("follows renderer-local folding after bulk expansion of a notice with source enrichment", async () => {
  const body = "BINDING INVENTORY";
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerEntryRenderer(bindingType, (_entry, { expanded }) => clickableNotice("Producer folded line", body, expanded));
  }] });
  f.manager.appendCustomEntry(bindingType, bindingStatus);
  f.draw();
  expect(f.lines()).toEqual(["", "▸ VM bindings unavailable"]);

  const chat = f.mode.chatContainer;
  f.mode.setToolsExpanded(true);
  expect(clickLine(chat, f.lines(), body)?.handled).toBe(true);
  expect(f.lines().slice(0, 2)).toEqual(["", "▸ VM bindings unavailable"]);
  expect(f.render()).not.toContain("Producer folded line");
  expect(clickLine(chat, f.lines(), "▸ VM bindings unavailable")?.handled).toBe(true);
  expect(f.render()).toContain(body);
  expect(f.render()).not.toContain("VM bindings unavailable");
  f.mode.setToolsExpanded(false);
  expect(f.lines().slice(0, 2)).toEqual(["", "▸ VM bindings unavailable"]);
});

it.each([
  {label: "with an enriched renderer caption", type: bindingType, title: bindingStatus.title, boxedBody: true, FoldedLine: TruncatedText},
  {label: "without a reusable renderer caption", type: bindingType, title: bindingStatus.title, boxedBody: false, FoldedLine: Text},
  {label: "without source enrichment", type: "external-passive-notice", title: "Producer folded line", boxedBody: false, FoldedLine: TruncatedText},
])("can close a notice opened through Pi $label", async ({type, title, boxedBody, FoldedLine}) => {
  const body = "PASSIVE INVENTORY";
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerEntryRenderer(type, (_entry, { expanded }) => {
      if (expanded && !boxedBody) return new Text(body, 0, 0);
      const box = new Box(1, 1);
      box.addChild(expanded ? new Text(body, 0, 0) : new FoldedLine("Producer folded line", 0, 0));
      return new MouseRegion(box, () => undefined);
    });
  }] });
  f.manager.appendCustomEntry(type, bindingStatus);
  f.draw();

  const folded = f.lines();
  const chat = f.mode.chatContainer;
  expect(folded.map(line => line.trim())).toEqual(["", type === bindingType ? "▸ " + title : title]);
  expect(clickLine(chat, folded, title)?.handled).toBe(true);
  expect(f.render()).toContain(body);
  expect(clickLine(chat, f.lines(), "▾ " + title)?.handled).toBe(true);
  expect(f.lines()).toEqual(folded);
});

it.each(["click", "bulk"] as const)("keeps the producer card when an unmatched message declines %s expansion", async action => {
  const type = "external-message", title = "A folded card without an open body";
  const f = await compactionFixture({ beforeProduct: [api => {
    api.registerMessageRenderer(type, (_message, { expanded }) => {
      if (expanded) return undefined;
      const box = new Box(1, 1);
      box.addChild(new TruncatedText(title));
      return new MouseRegion(box, () => undefined);
    });
  }] });
  f.manager.appendCustomMessageEntry(type, "STORED MESSAGE CONTENT", true);
  f.draw();
  expect(f.lines().map(line => line.trim())).toEqual(["", title]);

  if (action === "click") expect(clickLine(f.mode.chatContainer, f.lines(), title)?.handled).toBe(true);
  else f.mode.setToolsExpanded(true);
  expect(f.lines().slice(0, 4).map(line => line.trim())).toEqual(["", "", title, ""]);
  expect(f.render()).not.toContain("STORED MESSAGE CONTENT");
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
  expect(f.lines()).toEqual(["", "▸ VM bindings unavailable"]);
  if (action === "click") expect(clickLine(f.mode.chatContainer, f.lines(), "▸ VM bindings unavailable")?.handled).toBe(true);
  else f.mode.setToolsExpanded(true);

  const expectNativeFolded = (normal: boolean) => {
    const lines = f.lines().map(line => line.trim());
    const body = lines.indexOf("NATIVE FOLDED FALLBACK");
    expect(body).toBe(normal ? 2 : 1);
    expect(lines[body + 1]).toBe("");
    expect(f.render()).not.toContain("▸ VM bindings unavailable");
  };
  expectNativeFolded(true);

  await blockSpacingEditor(f).save("Preset (Normal)", "Compact");
  expectNativeFolded(false);

  if (action === "bulk") {
    f.mode.setToolsExpanded(false);
    f.mode.setToolsExpanded(true);
    expectNativeFolded(false);
    await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    expect(f.render()).not.toContain("NATIVE FOLDED FALLBACK");
  }
});

it.each(["title", "body", "unknown"] as const)("uses the mounted %s after the same handled click and repaint", async role => {
  const type = "changing-notice";
  const actions: string[] = [];
  const f = await compactionFixture({rejectToolAttachment: true, beforeProduct: [api => {
    api.registerEntryRenderer(type, (_entry, {expanded}) => {
      actions.push(expanded ? "open" : "fold");
      const box = new Box(1, 1, line => "\x1b[45m" + line + "\x1b[49m");
      box.addChild(new TruncatedText("A"));
      return new MouseRegion(box, event => {
        if (event.type !== "click") return;
        actions.push("click");
        box.clear();
        const next = "\x1b[34mB\x1b[39m";
        if (role === "title") box.addChild(new TruncatedText(next));
        if (role === "body") box.addChild(new Text(next, 0, 0));
        if (role === "unknown") {
          const opaque = new TruncatedText(next);
          opaque.render = opaque.render.bind(opaque);
          box.addChild(opaque);
        }
        return {handled: true};
      });
    });
  }]});
  f.manager.appendCustomEntry(type, {});
  f.draw();
  const chat = f.mode.chatContainer;
  expect(f.lines().map(line => line.trim())).toEqual(["", "A"]);
  expect(clickLine(chat, f.lines(), "A")?.handled).toBe(true);
  const rows = chat.render(100);
  expect(rows.map(line => stripTerminalSequences(line).trim())).toEqual(role === "title" ? ["", "B"] : ["", "", "B", ""]);
  expect(rows.join("\n")).toContain("\x1b[34mB");
  expect(rows.some(line => line.includes("\x1b[45m"))).toBe(role !== "title");
  expect(actions).toEqual(["fold", "click"]);
  expect(clickLine(chat, f.lines(), "B")?.handled).toBe(true);
  expect(actions).toEqual(["fold", "click", "click"]);
});

it("refreshes a selected entry heading and falls back to the current folded caption on deletion", async () => {
  const f = await compactionFixture({rejectToolAttachment: true, beforeProduct: [api => {
    api.registerEntryRenderer(bindingType, () => clickableNotice("Renderer hint", "Body", false));
  }]});
  const data: Partial<typeof bindingStatus> = {...bindingStatus};
  f.manager.appendCustomEntry(bindingType, data);
  f.draw();
  expect(f.lines()).toEqual(["", "▸ VM bindings unavailable"]);
  data.title = "Updated";
  expect(f.lines()).toEqual(["", "▸ Updated"]);
  delete data.title;
  expect(f.lines().map(line => line.trim())).toEqual(["", "Renderer hint"]);
});

it("refreshes a recorded shell delivery without retaining a superseded heading or status", async () => {
  const f = await compactionFixture({beforeProduct: [api => {
    api.registerMessageRenderer(shellType, () => clickableNotice("Renderer hint", "Body", false));
  }]});
  const id = f.manager.appendCustomMessageEntry(shellType, shellContent, true, {completionBatchId: "update"});
  const entry = f.manager.getEntry(id);
  if (entry?.type !== "custom_message") throw new Error("Missing shell delivery");
  const mode = f.mode as unknown as {addMessageToChat(message: object, options?: {messageId?: string}): void};
  const mount = vi.spyOn(mode, "addMessageToChat");
  f.draw();
  const [message, options] = mount.mock.calls[0]!;
  mount.mockRestore();
  // Older Pi versions bind the card directly to a message and supply no ID.
  const source = options?.messageId === undefined ? message : entry;
  expect(f.render()).toContain("Received output · 3 sessions — 1 failed, 1 unknown");
  Reflect.set(source, "content", 'Background shell completion:\n[{"session_id":1,"command":"true","output":"","exit_code":0}]');
  expect(f.lines()).toEqual(["", "▸ No new output · 1 session"]);
  Reflect.deleteProperty(source, "content");
  expect(f.lines().map(line => line.trim())).toEqual(["", "Renderer hint"]);
  Reflect.set(source, "content", shellContent);
  expect(f.render()).toContain("Received output · 3 sessions — 1 failed, 1 unknown");
  if (options?.messageId !== undefined) {
    const read = f.manager.getEntry.bind(f.manager);
    const missing = vi.spyOn(f.manager, "getEntry").mockImplementation(key => key === id ? undefined : read(key));
    try { expect(f.lines().map(line => line.trim())).toEqual(["", "", "Renderer hint", ""]); }
    finally { missing.mockRestore(); }
  }
});

it("keeps ordinary notices and checkpoints out of tool navigation when open", async () => {
  const f = await compactionFixture({beforeProduct: [nativeRenderers([], () => {})]});
  f.checkpoint();
  f.manager.appendCustomEntry(bindingType, bindingStatus);
  f.manager.appendCustomMessageEntry(shellType, shellContent, true, {completionBatchId: "navigation"});
  f.draw();
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/Original checkpoint summary|RENDERER INVENTORY|NATIVE SHELL BODY/g)).toHaveLength(3);
  const runner = f.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const open = runner.getCommand("transcript-ui")!.handler("tools", ctx);
  const navigator = await vi.waitFor(() => {
    const component = f.mode.ui.getFocusedComponent();
    expect(component?.render(100).map(stripTerminalSequences).join("\n")).toContain("No tool rows");
    return component!;
  });
  navigator.handleInput?.("\x1b");
  await open;
});
