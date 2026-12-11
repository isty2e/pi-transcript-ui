import assert from "node:assert/strict";
import { join } from "node:path";
import { AgentSessionRuntime, AssistantMessageComponent, InteractiveMode, ModelRuntime, SessionManager, SettingsManager, SettingsSelectorComponent,
  createAgentSessionFromServices, createAgentSessionServices, type ExtensionAPI, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Box, Container, MouseRegion, Text, stripTerminalSequences, visibleWidth, type Component, type Terminal } from "@earendil-works/pi-tui";
import product from "../../../src/index.js";

interface BoltChat extends Container {
  readonly mountedRows: readonly Component[];
  replaceMountedChild(index: number, replacement: Component): void;
}

interface CompactableAssistant extends AssistantMessageComponent {
  compact(): boolean;
  isCompacted(): boolean;
  compactedCopy(): CompactableAssistant;
}

interface ModeFixture {
  readonly ui: Container;
  readonly documentContainer: Container;
  readonly chatContainer: BoltChat;
  isInitialized: boolean;
  bindCurrentSessionExtensions(): Promise<void>;
  renderSessionEntries(entries: ReturnType<SessionManager["buildContextEntries"]>): void;
  handleEvent(event: {type: "entry_appended"; entry: SessionEntry}): Promise<void> | void;
  showSettingsSelector(): void;
  showSelector(create: (done: () => void) => {component: Component}): void;
  stop(): void;
}

function compactable(child: Component): child is CompactableAssistant {
  return child instanceof AssistantMessageComponent && typeof Reflect.get(child, "compact") === "function" &&
    typeof Reflect.get(child, "isCompacted") === "function" && typeof Reflect.get(child, "compactedCopy") === "function";
}

function registerNoticeFixtures(pi: ExtensionAPI): void {
  const foldedCard = (title: string, content: string, expanded: boolean) => {
    const box = new Box(0, 1);
    box.addChild(new Text(expanded ? content : title + " (native card)", 0, 0));
    return new MouseRegion(box, () => undefined);
  };
  pi.registerEntryRenderer<{title: string; content: string}>("vm-binding-status", (entry, {expanded}) =>
    entry.data && foldedCard(entry.data.title, entry.data.content, expanded));
  pi.registerMessageRenderer("codex-shell-completion", (_message, {expanded}) =>
    foldedCard("Background shell completion", "NATIVE SHELL CONTENT", expanded));
}

export async function checkBoltMessageAppearance(directory: string): Promise<void> {
  const manager = SessionManager.inMemory(directory);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant = { role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", usage } as const;

  manager.appendMessage({ role: "user", timestamp: 1, content: [{ type: "text", text: "Inspect the fixture files" }] });
  for (const id of ["one", "two", "three"]) {
    manager.appendMessage({ ...assistant, timestamp: 2, stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read", arguments: { path: id + ".txt" } }] });
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", timestamp: 3,
      content: [{ type: "text", text: "FILE CONTENT" }], isError: false });
  }
  manager.appendMessage({ ...assistant, timestamp: 4, stopReason: "stop", content: [
    { type: "thinking", thinking: "NATIVE DETAILS" },
    { type: "text", text: "Finished inspecting the files" },
  ] });

  const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null,
    modelsStorePath: join(directory, "models"), refreshOnCreate: false });
  const services = await createAgentSessionServices({ cwd: directory, agentDir: directory, modelRuntime,
    settingsManager: SettingsManager.inMemory({ theme: "dark", outputPad: 0, hideThinkingBlock: true }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true,
      noContextFiles: true, extensionFactories: [registerNoticeFixtures, product] } });
  const model = { id: "fixture", name: "fixture", provider: "fixture", api: "openai-completions" as const,
    baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text" as const], contextWindow: 10000, maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: ["read"] });
  let mode: ModeFixture | undefined;
  try {
    const owner = new AgentSessionRuntime(session, services, async () => { throw new Error("Unexpected session replacement"); });
    const width = 80;
    const terminal: Terminal = { columns: width, rows: 38, kittyProtocolActive: false,
      start() {}, stop() {}, drainInput: async () => {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
      clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
    const options = { terminal, tuiMode: "regular" as const };
    mode = new InteractiveMode(owner, options) as unknown as ModeFixture;
    mode.ui.addChild(mode.documentContainer);
    mode.isInitialized = true;
    await mode.bindCurrentSessionExtensions();
    mode.renderSessionEntries(manager.buildContextEntries());

    const chat = mode.chatContainer;
    const draw = (columns = width) => chat.render(columns).map(stripTerminalSequences).map(line => line.trimEnd());
    const click = (rows: readonly string[], y: number, x: number) => {
      assert.ok(y >= 0, "Click target is not visible");
      assert.equal(chat.handleMouse({ type: "click", button: "left", x, y, width, height: rows.length,
        screenX: x, screenY: y, shift: false, alt: false, ctrl: false })?.handled, true);
    };
    const runner = session.extensionRunner!;
    const ctx = runner.createCommandContext();
    const settings = runner.getCommand("transcript-ui")!;
    ctx.ui.custom = (async () => undefined) as typeof ctx.ui.custom;
    const save = async (category: string, ...choices: string[]) => {
      const responses = [category, ...choices, "Back", "Save"];
      ctx.ui.select = async () => responses.shift();
      await settings.handler("settings", ctx);
      assert.deepEqual(responses, []);
    };
    const select = (from: string, to: string) => save("Appearance", "Transcript appearance: " + from, to);
    const saveCommandWidth = async (from: number, to: number) => {
      let edited = false;
      ctx.ui.input = async () => { edited = true; return String(to); };
      await save("Summary details", "Command display width: " + from);
      assert.ok(edited, "The settings command did not edit the width");
    };
    const activityGroup = /Read (?:3 files|\(3 calls)/;
    const groupHeading = (line: string) => /^(?:[▸▾•] | {2})/.test(line) &&
      (activityGroup.test(line) || /^ {2}3 reads/.test(line));
    const memberRows = (rows: readonly string[]) => rows.filter(row => /(?:one|two|three)\.txt/.test(row));
    const openGroup = (rows: readonly string[]) => {
      const y = rows.findIndex(groupHeading);
      assert.ok(y >= 0, "The adjacent reads no longer form one group");
      if (memberRows(rows).length === 0 || rows[y + 1]?.startsWith("  └ ")) click(rows, y, 0);
      return memberRows(draw());
    };
    const replies = () => chat.mountedRows.flatMap((child, index) => compactable(child) ? [{ child, index }] : []);
    const replaceCompacted = ({ child, index }: { child: CompactableAssistant; index: number }) => {
      assert.equal(child.compact(), true, "The actual chat did not prepare a completed reply for compaction");
      const copy = child.compactedCopy();
      chat.replaceMountedChild(index, copy);
      return copy;
    };

    const native = draw();
    assert.ok(native.includes("Inspect the fixture files"));
    const openMembers = openGroup(native);
    assert.equal(openMembers.length, 3);

    const inPlace = replies();
    assert.equal(inPlace.length, 4);
    for (const { child } of inPlace) assert.equal(child.compact(), true);
    await saveCommandWidth(120, 121);
    assert.deepEqual(openGroup(draw()), openMembers);
    assert.ok(inPlace.every(({ child }) => child.isCompacted()), "A settings change thawed replies in Pi appearance");

    const expandedPi = draw();
    click(expandedPi, expandedPi.findIndex(groupHeading), 0);
    assert.ok(draw().some(line => line.startsWith("▸ Read ") && groupHeading(line)));
    await select("Classic", "Codex-like");
    const folded = draw();
    assert.ok(folded.some(line => line.startsWith("• Read ") && groupHeading(line)), "A warm group did not adopt the Codex-like appearance");
    assert.ok(folded.includes("    Read three.txt"));
    click(folded, folded.indexOf("    Read three.txt"), 0);
    const codex = draw();
    assert.ok(codex.includes("› Inspect the fixture files"), "A warm user row did not adopt the Codex-like appearance");
    assert.equal(codex.find(groupHeading), folded.find(groupHeading));
    const codexMembers = openMembers.map(row => row.replace("▸ ", "• "));
    assert.deepEqual(memberRows(codex), codexMembers);
    assert.ok(codex.some(line => line.startsWith("• Thinking")));

    const [first, seenBridge, pendingBridge, answer] = replies();
    const observedCopy = replaceCompacted(seenBridge!), answerCopy = replaceCompacted(answer!);
    const copies = [replaceCompacted(first!), observedCopy, answerCopy];
    assert.deepEqual(draw(), codex, "A native compacted replacement changed the visible transcript");
    assert.ok(copies.every(child => child.isCompacted()), "Rendering a replacement thawed a compacted reply");

    // A native replacement can arrive immediately before Save, without an intervening projection.
    copies.push(replaceCompacted(pendingBridge!));
    await saveCommandWidth(121, 122);
    assert.deepEqual(openGroup(draw()), codexMembers);
    assert.ok(copies.every(child => child.isCompacted()), "A settings change thawed relocated replies");

    await select("Codex-like", "Claude-like");
    const claude = draw();
    assert.ok(claude.includes("❯ Inspect the fixture files"));
    assert.match(claude.find(groupHeading) ?? "", /^ {2}3 reads/);
    assert.deepEqual(memberRows(claude), openMembers.map(row => row.replace(/▸ Read (\S+)/, "⏺ Read($1)")));
    assert.ok(copies.every(child => child.isCompacted()), "A same-width appearance change thawed a reply");
    await save("Appearance", "Tool row style: Preset (Claude-like)", "Classic");
    assert.deepEqual(memberRows(draw()), openMembers);
    assert.ok(draw().includes("❯ Inspect the fixture files"));
    await save("Appearance", "Tool row style: Classic", "Preset (Claude-like)");

    const repainted = draw();
    click(repainted, repainted.findIndex(line => line.startsWith("⏺ Thinking")), 3);
    assert.ok(draw().includes("⏺ NATIVE DETAILS"));
    assert.equal(answerCopy.isCompacted(), false, "A native click did not restore the reply");

    await select("Claude-like", "Classic");
    const restored = draw();
    assert.ok(restored.includes("Inspect the fixture files"));
    assert.ok(restored.includes("NATIVE DETAILS"));
    assert.deepEqual(memberRows(restored), openMembers);

    observedCopy.updateContent({ ...assistant, timestamp: 2, stopReason: "toolUse", content: [
      { type: "text", text: "An explanation before the second read" },
      { type: "toolCall", id: "two", name: "read", arguments: { path: "two.txt" } },
    ] });
    draw();
    assert.equal(observedCopy.compact(), true);
    await saveCommandWidth(122, 123);
    const updated = draw();
    assert.ok(updated.includes("An explanation before the second read"));
    assert.ok(!updated.some(groupHeading), "An old bridge hid a visible explanation");
    assert.ok(observedCopy.isCompacted());

    const bindingTitle = "VM Code bindings";
    const binding = manager.appendCustomEntry("vm-binding-status",
      {protocol: 1, id: "fixture-binding", title: bindingTitle, content: "NATIVE BINDINGS CONTENT"});
    const shellTitle = "Background shell completion · 1 session";
    const shell = manager.appendCustomMessageEntry("codex-shell-completion",
      "Background shell completion:\n" + JSON.stringify([{session_id: 1, command: "fixture", exit_code: 0, output: "output"}]),
      true, {completionBatchId: "fixture-shell"});
    for (const [id, title, body] of [[binding, bindingTitle, "NATIVE BINDINGS CONTENT"], [shell, shellTitle, "NATIVE SHELL CONTENT"]] as const) {
      const entry = manager.getEntry(id);
      assert.ok(entry);
      await mode.handleEvent({type: "entry_appended", entry});
      const folded = draw();
      assert.ok(folded.includes("▸ " + title), "Pi-Bolt left the native card in place: " + title);
      click(folded, folded.indexOf("▸ " + title), 0);
      const expanded = draw();
      assert.ok(expanded.includes(body), "Native notice body was lost: " + title);
      click(expanded, expanded.indexOf("▾ " + title), 0);
      assert.ok(!draw().includes(body), "Native notice did not fold: " + title);
    }

    chat.clear();
    mode.renderSessionEntries(manager.buildContextEntries());
    const replay = draw();
    assert.ok(replay.includes("▸ " + bindingTitle) && replay.includes("▸ " + shellTitle), "Restored notices were left native");

    manager.appendMessage({ ...assistant, timestamp: 5, stopReason: "toolUse", content: [
      {type: "toolCall", id: "resize", name: "read", arguments: {path: "narrow-" + "한글é".repeat(31) + ".txt"}},
    ]});
    manager.appendMessage({role: "toolResult", toolCallId: "resize", toolName: "read", timestamp: 6,
      content: [{type: "text", text: "Native read failed"}], isError: true});
    chat.clear();
    mode.renderSessionEntries(manager.buildContextEntries());
    const failedRead = (columns: number) => draw(columns).findLast(line => line.trimStart().startsWith("▸ Read "));
    const spacing = (gap: readonly string[]) => {
      const rows = draw();
      const bindingRow = rows.indexOf("▸ " + bindingTitle);
      const shellRow = rows.indexOf("▸ " + shellTitle);
      const nextTool = rows.findIndex(line => line.includes("narrow-"));
      assert.ok(bindingRow >= 0 && shellRow > bindingRow && nextTool > shellRow, "Notice boundaries lost their visible neighbors");
      assert.deepEqual(rows.slice(bindingRow + 1, shellRow), gap, "Notice leading boundary");
      assert.deepEqual(rows.slice(shellRow + 1, nextTool), gap, "Tool leading boundary after Notice");
      return rows;
    };
    spacing([""]);
    await save("Appearance", "Block spacing: Preset (Normal)", "Compact");
    const compact = spacing([]);
    click(compact, compact.indexOf("▸ " + shellTitle), 0);
    const openNotice = draw();
    const openShell = openNotice.indexOf("▾ " + shellTitle);
    assert.deepEqual(openNotice.slice(openShell + 1, openShell + 3), ["", "NATIVE SHELL CONTENT"]);
    click(openNotice, openShell, 0);
    await save("Appearance", "Block spacing: Compact", "Normal");
    spacing([""]);

    assert.ok(failedRead(40)?.startsWith("▸ Read "));

    // Change Pi's output padding at the same width, without remounting the transcript.
    const showSelector = mode.showSelector;
    mode.showSelector = create => {
      const {component} = create(() => {});
      assert.ok(component instanceof SettingsSelectorComponent);
      const list = component.getSettingsList();
      list.selectItem("output-padding");
      list.handleInput("\r");
    };
    try {
      mode.showSettingsSelector();
      for (const columns of [40, 60, 24, 220, 40]) {
        const row = failedRead(columns);
        assert.ok(row && row.startsWith(" ▸ Read "), `Pi-Bolt lost the heading inset at ${columns} columns: ${row}`);
        const raw = chat.render(columns).findLast(line => stripTerminalSequences(line).startsWith(" ▸ Read "));
        assert.ok(raw?.includes(ctx.ui.theme.getFgAnsi("error")));
        assert.ok(visibleWidth(row) <= columns - 1);
        if (columns === 220) assert.ok(visibleWidth(row) > 120, "The default still capped the summary at 120");
      }
      assert.ok(draw().includes(" ▸ " + bindingTitle));

      mode.showSettingsSelector();
      assert.ok(failedRead(40)?.startsWith("▸ Read "));
    } finally { mode.showSelector = showSelector; }
  } finally {
    try { mode?.stop(); } finally { session.dispose(); }
  }
}
