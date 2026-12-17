import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSessionRuntime, AssistantMessageComponent, InteractiveMode, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent, VERSION,
  createAgentSessionFromServices, createAgentSessionServices, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Markdown, Text, stripTerminalSequences, type Component, type Terminal } from "@earendil-works/pi-tui";
import { compareSearchIndex } from "../../fixtures/search-index.js";
import { defaultSettings, singleProfileSettings } from "../../../src/settings.js";

type TuiMode = "regular" | "fullscreen";
interface WindowedChat extends Component {
  readonly mountedRows: readonly Component[];
  readonly isHoldingBack: boolean;
  completeNow(): boolean;
  ensureRowsFromEnd(rows: number, viewportHeight: number): void;
  followEnd(): void;
  clear(): void;
  addChild(child: Component): void;
  addDeferredChild(create: () => Component): void;
  replaceMountedChild(index: number, child: Component): void;
}
interface CompactableReply extends AssistantMessageComponent {
  compact(): boolean;
  isCompacted(): boolean;
  compactedCopy(): CompactableReply;
}
interface CompactableTool extends Component {
  readonly expanded: boolean;
  compact(): boolean;
  compactedCopy(): CompactableTool;
}
interface ModeFixture {
  readonly renderer: unknown;
  readonly transcriptScrollView: { scrollToEnd(): void; scrollBy(lines: number): void };
  toggleThinkingBlockVisibility(): void;
  readonly ui: { getFocusedComponent(): Component | null };
  handleEvent(event: Record<string, unknown>): Promise<void> | undefined;
  readonly documentContainer: Component;
  readonly chatContainer: WindowedChat;
  isInitialized: boolean;
  isShuttingDown: boolean;
  bindCurrentSessionExtensions(): Promise<void>;
  renderSessionEntries(entries: ReturnType<SessionManager["buildContextEntries"]>): void;
  mountInteractiveTui(renderer: unknown, components: Component[]): void;
  switchTuiMode(mode: TuiMode, restoreProgress: boolean, startRenderer: boolean): boolean;
  setToolsExpanded(value: boolean): void;
  stop(output?: "transcript"): void;
}

const viewport = { width: 100, height: 30 };
const checkpoint = "Saved checkpoint summary";

async function checkReading(mode: ModeFixture, created: () => number, use: (name: string) => Promise<void>) {
  const chat = mode.chatContainer;
  const screen = () => mode.renderer as {
    readonly isFollowingOutput: boolean;
    start(): void;
    renderNow(): void;
    getScreenLines(): string[];
    scrollBy(rows: number): void;
    scrollToBottom(): void;
  };
  const draw = () => {
    screen().renderNow();
    return screen().getScreenLines().map(line => stripTerminalSequences(line).slice(0, viewport.width - 1).trim());
  };
  const message = /(?:Question|Answer) \d+/;
  const atTop = (lines = draw()) => lines[0]?.match(message)?.[0];
  const visibleMessages = (lines = draw()) =>
    lines.flatMap((line, row) => message.test(line) ? [{row, line}] : []);
  const distance = 720;

  screen().start();
  draw();
  const initial = created();
  for (const profile of ["Untimed", "Default"]) {
    await use(profile);
    draw();
    assert.ok(screen().isFollowingOutput);
    assert.equal(created(), initial, "Changing tool timing should not construct earlier messages");
    assert.ok(chat.isHoldingBack);
  }

  screen().scrollBy(-distance);
  const first = draw();
  const cold = created() - initial;

  // Looking at a nearer interval or pressing End twice does not change the layout.
  screen().scrollToBottom();
  draw();
  screen().scrollBy(-60);
  draw();
  screen().scrollToBottom();
  draw();
  screen().scrollToBottom();
  draw();
  const atEnd = created();
  screen().scrollBy(-distance);
  assert.deepEqual(visibleMessages(), visibleMessages(first));
  assert.ok(created() - atEnd < cold, "Revisiting the same interval should construct fewer messages");

  // Start at content, so moving away and back cannot pick a new passage in the former padding.
  const start = first.findIndex(line => line.includes("Question "));
  assert.ok(start >= 0 && chat.isHoldingBack);
  screen().scrollBy(start);
  const before = draw();
  const passage = atTop(before);
  assert.ok(passage);
  const samePassage = ({line}: {line: string}) => line.match(message)?.[0] === passage;

  const whileReading = created();
  await use("Untimed");
  assert.deepEqual(visibleMessages(), visibleMessages(before));
  assert.equal(created(), whileReading, "Replacing tool bindings should preserve measured history");
  assert.ok(chat.isHoldingBack);

  await use("Compact");
  const compact = draw();
  assert.equal(atTop(compact), passage);
  assert.ok(visibleMessages(compact).length > visibleMessages(before).length);
  assert.ok(chat.isHoldingBack, "Same-width spacing changes should leave the history windowed");

  screen().scrollBy(90);
  const later = visibleMessages();
  assert.ok(later.length && !later.some(samePassage));
  screen().scrollBy(-90);
  assert.equal(atTop(), passage, "Scrolling used a stale measured interval");

  async function interrupt(action: () => void | Promise<void>) {
    const replace = chat.replaceMountedChild;
    let failed = false;
    chat.replaceMountedChild = function (i, child) {
      replace.call(this, i, child);
      if (!failed) {
        failed = true;
        throw new Error("Interrupted after replacing a measured row");
      }
    };
    try { await action(); }
    finally { chat.replaceMountedChild = replace; }
    assert.ok(failed);
  }
  await interrupt(() => use("Default"));
  assert.deepEqual(visibleMessages(), visibleMessages(before));
  assert.ok(!chat.isHoldingBack, "An interrupted projection requires native full preparation");

  assert.ok(mode.switchTuiMode("regular", false, true));
  screen().renderNow();
  assert.ok(!chat.isHoldingBack);
  assert.ok(mode.switchTuiMode("fullscreen", false, true));
  assert.equal(atTop(), passage);
  assert.ok(chat.isHoldingBack, "Returning with a permanent scrollbar should not pin the document");

  await use("Marked");
  assert.equal(atTop(), passage);
  assert.ok(chat.isHoldingBack, "Changing the wrap width should keep the reading window");

  screen().scrollBy(140);
  const scrolled = visibleMessages();
  assert.ok(scrolled.length > 0 && !scrolled.some(samePassage));
  screen().scrollBy(-140);
  assert.equal(atTop(), passage);
  screen().scrollBy(140);
  chat.completeNow();
  assert.deepEqual(visibleMessages(), scrolled);
  assert.ok(!chat.isHoldingBack);

  screen().scrollBy(-140);
  draw();
  assert.ok(mode.switchTuiMode("regular", false, true));
  await use("Compact");
  screen().renderNow();
  assert.ok(mode.switchTuiMode("fullscreen", false, true));
  draw();
  await use("Marked");
  assert.equal(atTop(), passage);
  await interrupt(() => screen().scrollBy(140));
  assert.deepEqual(visibleMessages(), scrolled);
  assert.ok(!chat.isHoldingBack);

  screen().scrollToBottom();
  draw();
  screen().scrollBy(-distance);
  draw();
  screen().scrollToBottom();
  draw();
  mode.toggleThinkingBlockVisibility();
  draw();
  screen().scrollBy(-distance);
  const visibleThinking = visibleMessages();
  assert.ok(visibleThinking.length);

  // Compare the same distance on the complete, newly laid out document.
  chat.completeNow();
  assert.deepEqual(visibleMessages(), visibleThinking);
  mode.transcriptScrollView.scrollToEnd();
  mode.transcriptScrollView.scrollBy(-distance);
  assert.deepEqual(visibleMessages(), visibleThinking);

  const renderer = screen();
  Reflect.get(renderer, "toggleSearch").call(renderer);
  const search = Reflect.get(renderer, "activeSearch");
  compareSearchIndex(new (Object.getPrototypeOf(search.index).constructor)());
  const nativeLookup = Object.getPrototypeOf(search.index).search;
  Reflect.get(renderer, "updateSearchQuery").call(renderer, "Question 19");
  draw();
  assert.equal(search.matches.length, 11);
  assert.notEqual(search.index.search, nativeLookup, "Expected accelerated search after the mode round trip");

  function navigate(direction: number) {
    Reflect.get(renderer, "navigateSearch").call(renderer, direction);
    draw();
    return search.selectedIndex;
  }
  const steps = (10 - search.selectedIndex + 11) % 11;
  for (let i = 0; i < steps; i++) navigate(1);
  assert.equal(search.selectedIndex, 10);
  const key = search.selectedKey, hit = search.matches[10];
  chat.addChild({ render: () => ["Question 19 appended"], invalidate() {} });
  draw();
  assert.equal(search.matches.length, 12);
  assert.equal(search.component.resultCount, 12);
  assert.equal(search.selectedIndex, 10);
  assert.equal(search.selectedKey, key);
  assert.equal(search.matches[10], hit);
  assert.equal(navigate(1), 11);
  assert.equal(navigate(-1), 10);
  assert.equal(search.selectedKey, key);
  assert.notEqual(search.index.search, nativeLookup);

  Reflect.get(renderer, "updateSearchQuery").call(renderer, "Question 190");
  assert.ok(draw().some(line => line.includes("Question 190")));
  assert.equal(search.matches.length, 1);
  Reflect.get(renderer, "closeSearch").call(renderer);
  assert.equal(search.index.search, nativeLookup, "Closing search must restore the native operation");
}

async function checkWindowing(directory: string, scenario: TuiMode | "reading" | "reused"): Promise<void> {
  const installation = process.env.PI_TRANSCRIPT_UI_TEST_PACKAGE;
  assert.ok(installation, "Missing transcript package to load");
  const initial = scenario === "regular" ? "regular" : "fullscreen";
  mkdirSync(directory, { recursive: true });
  const manager = SessionManager.inMemory(directory);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user = manager.appendMessage({ role: "user", timestamp: 1, content: [{type: "text", text: "Read the fixture files"}] });
  const compactionEntryId = manager.appendCompaction(checkpoint, user, 42_123);
  const displayType = "codex-native-compaction-display";
  const detail = (content: string) => manager.appendCustomEntry(displayType, { compactionEntryId, content });
  const appendRead = (i: number, id = "saved-" + i) => {
    manager.appendMessage({ role: "assistant", timestamp: 2, api: "openai-completions", provider: "fixture", model: "fixture",
      usage, stopReason: "toolUse", content: [{ type: "toolCall", id, name: "read", arguments: { path: "saved-" + i + ".txt" } }] });
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", timestamp: 3,
      content: [{ type: "text", text: "SAVED BODY " + i }], isError: false });
  };
  if (scenario === "reused") {
    appendRead(1, "same");
    manager.appendMessage({role: "user", timestamp: 4, content: "Read another file"});
    appendRead(2, "same");
  } else for (let i = 0; i < 32; i++) appendRead(i);
  const savedReply: Parameters<AssistantMessageComponent["updateContent"]>[0] = {
    role: "assistant", timestamp: 4, api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason: "stop",
    content: [{ type: "text", text: "Saved prose before thinking" }, { type: "thinking", thinking: "Saved reasoning" }],
  };
  const replyId = scenario === "reused" ? user : manager.appendMessage(savedReply);
  const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null,
    modelsStorePath: join(directory, "models"), refreshOnCreate: false });
  const services = await createAgentSessionServices({ cwd: directory, agentDir: directory, modelRuntime,
    settingsManager: SettingsManager.inMemory({ theme: "dark", outputPad: 0, hideThinkingBlock: true,
      ...(scenario === "reading" ? { fullscreenScrollbar: "always" as const } : {}) }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [(api: ExtensionAPI) => {
        api.registerEntryRenderer<{content: string}>(displayType, (entry, {expanded}) =>
          new Text(expanded ? entry.data!.content : "Standalone detail", 0, 0));
      }],
      additionalExtensionPaths: [installation] } });
  const model = { id: "fixture", name: "fixture", model: "fixture", provider: "fixture", api: "openai-completions" as const,
    baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text" as const], contextWindow: 10_000, maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: ["read"] });
  const owner = new AgentSessionRuntime(session, services, async () => { throw Error("Unexpected session replacement"); });
  let writes: string[] | undefined;
  let input: ((data: string) => void) | undefined, terminalRows = viewport.height;
  const terminal: Terminal = { columns: viewport.width, get rows() { return terminalRows; }, kittyProtocolActive: false,
    start(onInput) { input = onInput; }, stop() {}, drainInput: async () => {}, write(text) { writes?.push(text); }, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
  const options = { terminal, tuiMode: initial } as const;
  const mode = new InteractiveMode(owner, options) as unknown as ModeFixture;
  mode.mountInteractiveTui(mode.renderer, [mode.documentContainer]);
  mode.isInitialized = true;
  const chat = mode.chatContainer;
  const nativeDefer = chat.addDeferredChild;
  const peerDefer = (create: () => Component) => nativeDefer.call(chat, create);
  const draw = () => stripTerminalSequences(chat.render(viewport.width).join("\n"));
  const checkGap = (frame: string, prose: string, after: string) => {
    const lines = frame.split("\n").map(line => line.trim());
    const start = lines.indexOf(prose), end = lines.indexOf(after);
    assert.ok(start >= 0 && end > start, "The original reply and its thinking must be visible");
    assert.deepEqual(lines.slice(start + 1, end), ["MARKDOWN DECORATION", ""], "One blank follows the decorated prose");
    return { height: lines.length, label: end };
  };
  const click = (height: number, y: number) => chat.handleMouse?.({
    type: "click", button: "left", x: 5, y, width: viewport.width, height, screenX: 5, screenY: y,
    shift: false, alt: false, ctrl: false,
  });
  const relocateTools = (before?: string) => {
    const moves: { index: number; original: CompactableTool }[] = [];
    for (const [index, row] of chat.mountedRows.entries()) {
      if (!(row instanceof ToolExecutionComponent)) continue;
      const original = row as unknown as CompactableTool;
      if (original.compact()) moves.push({ index, original });
    }
    if (before !== undefined) assert.equal(draw(), before, "In-place compaction changed the tool layout");
    return moves.map(({ index, original }) => {
      const copy = original.compactedCopy();
      chat.replaceMountedChild(index, copy);
      assert.notEqual(copy, original);
      const mounted = chat.mountedRows[index];
      assert.notEqual(mounted, original);
      assert.ok(mounted instanceof ToolExecutionComponent);
      assert.equal(Reflect.get(mounted, "toolCallId"), Reflect.get(copy, "toolCallId"));
      return { original, copy };
    });
  };
  const replay = () => { chat.clear(); mode.renderSessionEntries(manager.buildContextEntries()); };
  const group = /Read (?:32 files|\(32 calls)/;

  try {
    const settings = defaultSettings();
    settings.display.toolOutputSpacing = initial === "fullscreen" ? "inline" : "native";
    let file = singleProfileSettings(settings);
    if (scenario === "reading") {
      const compact = structuredClone(settings);
      compact.display.blockSpacing = "compact";
      compact.display.userMessagePadding = "flush";
      const marked = structuredClone(settings);
      marked.display.messageAppearance = "codex";
      const untimed = structuredClone(settings);
      untimed.display.toolDuration = false;
      file = { ...file, profiles: [...file.profiles,
        {id: "untimed", name: "Untimed", settings: untimed},
        {id: "compact", name: "Compact", settings: compact}, {id: "marked", name: "Marked", settings: marked}] };
    }
    writeFileSync(process.env.PI_TRANSCRIPT_UI_SETTINGS!, JSON.stringify({ version: 2, ...file }));
    await mode.bindCurrentSessionExtensions();

    if (scenario === "reused") {
      replay();
      chat.completeNow();
      const rows = draw().split("\n");
      const first = rows.findIndex(row => row.includes("saved-1.txt"));
      assert.ok(first >= 0 && click(rows.length, first)?.handled);
      const before = draw();
      assert.match(before, /▾ Read saved-1\.txt/);
      assert.match(before, /▸ Read saved-2\.txt/);
      assert.equal(relocateTools(before).length, 1);
      assert.equal(draw(), before, "The copy must retain the earlier occurrence, not the last turn with the same ID");
      return;
    }

    const runner = session.extensionRunner!;
    const ctx = runner.createCommandContext(), control = runner.getCommand("transcript-ui");
    assert.ok(control, "The loaded package must register /transcript-ui");
    const openTools = async () => {
      const opened = control.handler("tools", ctx);
      await new Promise<void>(resolve => setImmediate(resolve));
      const navigator = mode.ui.getFocusedComponent();
      assert.ok(navigator?.handleInput, "Tool navigation must open on the saved " + initial + " transcript");
      const navigation = () => stripTerminalSequences(navigator.render(viewport.width).join("\n"));
      assert.match(navigation(), /Tool navigation/);
      return { opened, navigation, navigator: {handleInput: navigator.handleInput.bind(navigator)} };
    };

    if (initial === "fullscreen") {
      if (scenario === "fullscreen") detail("Saved detail");
      for (let i = 0; i < (scenario === "reading" ? 200 : 80); i++) {
        const question = "Question " + i;
        manager.appendMessage({role: "user", timestamp: 5,
          content: scenario === "reading" ? (question + " ").padEnd(99, "x") : question});
        const answer = {type: "text" as const, text: "Answer " + i};
        const thinking = {type: "thinking" as const, thinking: "First\n\nSecond\n\nThird\n\nFourth"};
        const content = scenario !== "reading" ? [answer] : i % 23 === 7 ? []
          : i % 9 === 0 ? [{type: "text" as const, text: "Before"}, thinking, answer] : [answer];
        manager.appendMessage({...savedReply, content});
      }
      appendRead(32);
      if (scenario === "reading") {
        let created = 0;
        const defer = chat.addDeferredChild;
        const counted = new WeakMap<() => Component, () => Component>();
        chat.addDeferredChild = create => {
          if (!counted.has(create)) counted.set(create, () => { created++; return create(); });
          defer.call(chat, counted.get(create)!);
        };
        try { replay(); }
        finally { chat.addDeferredChild = defer; }
        await checkReading(mode, () => created, async name => {
          const select = ctx.ui.select;
          ctx.ui.select = async (_, options) => {
            const choice = options.find(option => option.startsWith("Profile:") || option === "Use " + name);
            assert.ok(choice);
            return choice;
          };
          try { await control.handler("settings", ctx); }
          finally { ctx.ui.select = select; }
        });
        return;
      }
      replay();
      const tail = draw().split("\n");
      assert.deepEqual(draw().split("\n"), tail, "Redrawing before a click must preserve the window");
      const header = tail.findIndex(line => line.includes("saved-32.txt"));
      assert.ok(header >= 0, "Offscreen messages must separate the later read from the earlier group");
      assert.ok(chat.isHoldingBack, "The first draw loaded the entire message history");
      click(tail.length, header);
      const latest = draw();
      assert.match(latest, /SAVED BODY 32/, "The first click after loading a window must reach the painted tool");
      assert.doesNotMatch(latest, /Question 0\b/);
      assert.ok(chat.isHoldingBack, "The next draw completed the window");

      // Pi can relocate idle replies before a new message pushes them above the window.
      for (const [index, child] of chat.mountedRows.entries()) {
        if (!(child instanceof AssistantMessageComponent)) continue;
        const reply = child as CompactableReply;
        if (reply.compact()) chat.replaceMountedChild(index, reply.compactedCopy());
      }
      await mode.handleEvent({type: "message_start", message: {role: "user", content: "More\n".repeat(10), timestamp: 6}});
      const shifted = draw().split("\n");
      const moved = shifted.findIndex(line => line.includes("saved-32.txt"));
      assert.ok(moved >= 0);
      click(shifted.length, moved);
      assert.doesNotMatch(draw(), /SAVED BODY 32/, "The first click after trimming relocated replies must still reach the tool");

      chat.ensureRowsFromEnd(120, viewport.height);
      const earlier = draw();
      const questions = (text: string) => text.match(/Question \d+/g) ?? [];
      const seen = new Set(questions(latest));
      assert.ok(questions(earlier).some(question => !seen.has(question)), "Scrolling must reveal earlier questions");

      const { opened, navigation, navigator } = await openTools();
      try {
        assert.match(navigation(), group);
        assert.match(navigation(), /saved-32\.txt/);
      } finally {
        navigator.handleInput("\x1b");
        await opened;
      }
      assert.ok(chat.isHoldingBack);
      await mode.handleEvent({type: "entry_appended", entry: manager.getEntry(detail("Late detail"))});
      assert.ok(chat.isHoldingBack, "Linking to an earlier checkpoint must not load the whole transcript");
      chat.completeNow();
      const all = draw();
      assert.match(all, group);
      assert.match(all, /Question 0\b/);
      assert.match(all, /Answer 79/);
      const detailLabels = /(?:Standalone|Saved|Late) detail/g;
      assert.equal(all.match(detailLabels), null);

      const lines = all.split("\n");
      const heading = lines.findIndex(line => line.includes("Compacted from 42,123 tokens"));
      assert.ok(heading >= 0);
      click(lines.length, heading);
      const expanded = draw();
      assert.deepEqual(expanded.match(detailLabels), ["Saved detail", "Late detail"]);
      click(expanded.split("\n").length, heading);
      manager.branch(replyId);
    }
    replay();
    const first = draw();
    assert.match(first, group, "Saved calls must group even when the run is longer than the viewport");
    assert.match(first, /▸ Compacted from 42,123 tokens/);
    assert.ok(!first.includes("SAVED BODY"));

    const { opened, navigation, navigator } = await openTools();
    try {
      assert.match(navigation(), /1\/1\b/);
      navigator.handleInput("\r");
      assert.match(navigation(), /1\/33\b/);
      const members = draw();
      assert.ok(members.includes("saved-0.txt") && members.includes("saved-31.txt"));
      assert.ok(!members.includes("SAVED BODY"), "Opening a group must not open its members");
      navigator.handleInput("\x1b[B");
      navigator.handleInput("\r");
      const selected = draw();
      assert.deepEqual(selected.match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);

      const moved = relocateTools(selected);
      assert.equal(moved.length, 1);
      const { original, copy } = moved[0]!;
      assert.match(navigation(), /2\/33\b/, "The navigator must stay on the relocated member");
      assert.equal(draw(), selected, "The copy must keep the configured output gap");
      navigator.handleInput("\r");
      assert.ok(!draw().includes("SAVED BODY"));
      assert.equal(copy.expanded, false);
      assert.equal(original.expanded, true);
      navigator.handleInput("\r");
      assert.equal(draw(), selected, "Rebuilding the native body must keep the configured output gap");

      navigator.handleInput("\x1b[A");
      navigator.handleInput("\r");
      assert.ok(!draw().includes("saved-0.txt"));
      assert.equal(relocateTools().length, 1);
      assert.match(navigation(), /1\/1\b/, "Moving just the open member must not unfold its group");
      navigator.handleInput("\r");
      assert.equal(draw(), selected);

      mode.setToolsExpanded(true);
      assert.match(draw(), /SAVED BODY 31/);
      chat.completeNow();
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32);
      navigator.handleInput("\r");
      assert.ok(!draw().includes("saved-0.txt"));

      assert.equal(relocateTools().length, 32);
      assert.match(navigation(), /1\/1\b/, "Relocation must not open a folded group");
      assert.ok(!draw().includes("SAVED BODY"));
      navigator.handleInput("\r");
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32);
      mode.setToolsExpanded(false);
      assert.ok(!draw().includes("SAVED BODY"));

      for (const row of chat.mountedRows) if (row instanceof ToolExecutionComponent) row.setExpanded(true);
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32);
      navigator.handleInput("\r");
      assert.ok(!draw().includes("saved-0.txt"));
      assert.equal(relocateTools().length, 32);
      navigator.handleInput("\x0f");
      assert.equal(draw().match(/SAVED BODY \d+/g)?.length, 32, "Bulk expansion before repaint must open the relocated group");
      mode.setToolsExpanded(false);
      assert.ok(!draw().includes("SAVED BODY"));
      navigator.handleInput("\x1b[B");
      navigator.handleInput("\r");
      assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);
    } finally {
      navigator.handleInput("\x1b");
      await opened;
    }

    if (initial === "regular") assert.ok(mode.switchTuiMode("fullscreen", false, false));
    chat.followEnd();
    chat.ensureRowsFromEnd(40, viewport.height);
    const scrolled = draw();
    assert.match(scrolled, group);
    assert.deepEqual(scrolled.match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);
    // Pi routes the release and synthetic click to the component that handled the press.
    const screen = mode.renderer as { start(): void; renderNow(): void; getScreenLines(): string[] };
    terminalRows = 80;
    screen.start();
    screen.renderNow();
    const lines = () => screen.getScreenLines().map(line => stripTerminalSequences(line));
    const header = (pattern: RegExp) => {
      const y = lines().findIndex(line => pattern.test(line));
      assert.ok(y >= 0, "Expected a visible header: " + pattern);
      return y;
    };
    const press = (y: number) => {
      assert.ok(input);
      const sgr = "\x1b[<0;6;" + (y + 1);
      input(sgr + "M");
      return () => { input!(sgr + "m"); screen.renderNow(); };
    };

    const firstFrame = lines();
    screen.renderNow();
    assert.deepEqual(lines(), firstFrame);
    const firstHeader = /saved-0\.txt/;
    const inPlace = chat.mountedRows.find(row => row instanceof ToolExecutionComponent) as unknown as CompactableTool;
    assert.ok(inPlace.compact());
    press(header(/SAVED BODY 0\b/))();
    assert.equal(inPlace.expanded, false, "The compacted result must still handle its native click");
    press(header(firstHeader))();
    assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);

    const release = press(header(firstHeader));
    const moved = relocateTools();
    assert.equal(moved.length, 1);
    screen.renderNow();
    release();
    assert.equal(moved[0]!.copy.expanded, false, "Finish the click on the mounted tool");
    assert.equal(moved[0]!.original.expanded, true);
    assert.ok(!draw().includes("SAVED BODY"));

    press(header(firstHeader))();
    assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);
    const groupLine = header(group);
    const foldBeforeMove = initial === "fullscreen" ? press(groupLine) : undefined;
    assert.equal(relocateTools().length, 1);
    const fold = foldBeforeMove ?? press(groupLine);
    screen.renderNow();
    fold();
    assert.doesNotMatch(draw(), firstHeader);
    press(header(group))();
    assert.deepEqual(draw().match(/SAVED BODY \d+/g), ["SAVED BODY 0"]);

    mode.setToolsExpanded(true);
    const tools = () => chat.mountedRows.filter(row => row instanceof ToolExecutionComponent);
    for (const tool of tools().slice(2)) tool.setExpanded(false);
    screen.renderNow();
    const y = header(/saved-1\.txt/);
    assert.equal(relocateTools().length, 2);
    mode.setToolsExpanded(false);
    const rejected = press(y);
    screen.renderNow();
    assert.match(lines()[y]!, /saved-\d+\.txt/);
    assert.notEqual(header(/saved-1\.txt/), y);
    rejected();
    assert.ok(!draw().includes("SAVED BODY"), "A rejected press must not click another tool after redraw");

    mode.setToolsExpanded(true);
    const expanded = draw();
    assert.ok(expanded.includes(checkpoint));
    assert.ok(expanded.includes("SAVED BODY 31"));
    checkGap(expanded, "Saved prose before thinking", "Thinking...");
    const replyIndex = chat.mountedRows.findLastIndex(row => row instanceof AssistantMessageComponent);
    assert.ok(replyIndex >= 0);
    const reply = chat.mountedRows[replyIndex] as CompactableReply;
    assert.ok(reply.compact());
    const copy = reply.compactedCopy();
    chat.replaceMountedChild(replyIndex, copy);

    // Exercise both orders: a click just before the requested frame, or just after it.
    const shown = initial === "fullscreen" ? expanded : draw();
    const { height, label } = checkGap(shown, "Saved prose before thinking", "Thinking...");
    assert.notEqual(click(height, label - 1)?.handled, true);
    assert.ok(copy.isCompacted(), "The added row is not a control");
    assert.equal(click(height, label)?.handled, true);
    assert.ok(!copy.isCompacted());
    checkGap(draw(), "Saved prose before thinking", "Saved reasoning");

    const live = new AssistantMessageComponent(undefined, false);
    chat.addChild(live);
    live.updateContent({ ...savedReply, content: [
      { type: "text", text: "Live prose before thinking" }, { type: "thinking", thinking: "Live reasoning" },
    ] }, true);
    checkGap(draw(), "Live prose before thinking", "Live reasoning");

    for (const id of ["live-a", "live-b"]) {
      const tool = { toolName: "read", toolCallId: id, args: { path: id + ".txt" } };
      await mode.handleEvent({ type: "tool_execution_start", ...tool });
      await mode.handleEvent({ type: "tool_execution_end", ...tool, isError: false,
        result: { content: [{ type: "text", text: "LIVE BODY " + id }] } });
    }
    const liveGroup = /Read (?:2 files|\(2 calls)/;
    assert.match(draw(), liveGroup);
    assert.ok(draw().includes("LIVE BODY live-b"));

    if (initial === "fullscreen") {
      const choices = ["Summary details", "Command display width: 120", "Back", "Save"];
      ctx.ui.select = async () => choices.shift();
      ctx.ui.input = async () => "121";
      await control.handler("settings", ctx);
      assert.deepEqual(choices, []);
      assert.match(draw(), liveGroup);
      // The saved group header can still be above the window after settings are applied.
      chat.completeNow();
      assert.match(draw(), group);
    }

    assert.ok(mode.switchTuiMode("regular", false, false));
    const switched = draw();
    assert.match(switched, group);
    assert.match(switched, liveGroup);
    assert.ok(switched.includes(checkpoint));
    checkGap(switched, "Live prose before thinking", "Live reasoning");

    assert.ok(mode.switchTuiMode("fullscreen", false, false));
    replay();
    assert.match(draw(), /SAVED BODY 31/);
    // The expanded run extends above the window. Read the entire restored document.
    chat.completeNow();
    const restored = draw();
    assert.match(restored, group);
    assert.doesNotMatch(restored, liveGroup);
    assert.match(restored, /Compacted from 42,123 tokens/);
    assert.ok(restored.includes(checkpoint));
    checkGap(restored, "Saved prose before thinking", "Thinking...");

    await session.reload({ beforeSessionStart() {
      replay();
      // Pi can paint the restored chat while session_start handlers are waiting on I/O.
      assert.match(draw(), /SAVED BODY 31/);
      assert.ok(chat.isHoldingBack, "Reload prepared the full document before attachment");
      if (initial === "regular") chat.addDeferredChild = peerDefer;
    } });
    assert.match(draw(), /SAVED BODY 31/);
    if (initial === "fullscreen") assert.ok(chat.isHoldingBack, "Attachment pinned the restored window");
    else assert.equal(chat.addDeferredChild, peerDefer, "Attachment replaced a newer host hook");
    chat.completeNow();
    assert.equal(draw(), restored);

    // Interactive quit prints through the host before it emits session_shutdown.
    mode.isShuttingDown = true;
    writes = [];
    mode.stop("transcript");
    const printed = stripTerminalSequences(writes.join(""));
    assert.match(printed, group);
    assert.ok(printed.includes("SAVED BODY 0") && printed.includes("SAVED BODY 31"));
  } finally {
    try { if (mode.isInitialized) mode.stop(); }
    finally { await owner.dispose(); }
  }
  assert.equal(chat.addDeferredChild, initial === "regular" ? peerDefer : nativeDefer);
}

export default function fixture(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    const output = process.env.PI_TRANSCRIPT_UI_RUNTIME_REPORT;
    assert.ok(output, "Missing runtime fixture output path");

    const render = Markdown.prototype.render;
    Markdown.prototype.render = function (width) {
      const lines = render.call(this, width);
      return lines.some(line => stripTerminalSequences(line).includes("prose before thinking")) ?
        [...lines, "MARKDOWN DECORATION"] : lines;
    };
    try {
      await checkWindowing(join(ctx.cwd, "fullscreen"), "fullscreen");
      await checkWindowing(join(ctx.cwd, "regular"), "regular");
      Markdown.prototype.render = render;
      await checkWindowing(join(ctx.cwd, "reused"), "reused");

      await checkWindowing(join(ctx.cwd, "reading"), "reading");
      writeFileSync(output, JSON.stringify({ ok: true, version: VERSION, executed: 0 }));
    } catch (error) {
      writeFileSync(output, JSON.stringify({ ok: false, version: VERSION, error: String(error),
        stack: error instanceof Error ? error.stack : undefined }));
    } finally { Markdown.prototype.render = render; ctx.shutdown(); }
  });
}
