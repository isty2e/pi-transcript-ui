import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSessionRuntime, AssistantMessageComponent, InteractiveMode, ModelRuntime, SessionManager, SettingsManager, VERSION,
  createAgentSessionFromServices, createAgentSessionServices, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, type Component, type Terminal } from "@earendil-works/pi-tui";
import product from "../../../src/index.js";

type TuiMode = "regular" | "fullscreen";
interface WindowedChat extends Component {
  readonly mountedRows: readonly Component[];
  ensureRowsFromEnd(rows: number, viewportHeight: number): void;
  followEnd(): void;
  clear(): void;
  addChild(child: Component): void;
  replaceMountedChild(index: number, child: Component): void;
}
interface CompactableReply extends AssistantMessageComponent {
  compact(): boolean;
  isCompacted(): boolean;
  compactedCopy(): CompactableReply;
}
interface ModeFixture {
  readonly renderer: unknown;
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

async function checkWindowing(directory: string, initial: TuiMode): Promise<void> {
  mkdirSync(directory, { recursive: true });
  const manager = SessionManager.inMemory(directory);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user = manager.appendMessage({ role: "user", timestamp: 1, content: [{type: "text", text: "Read the fixture files"}] });
  manager.appendCompaction(checkpoint, user, 42_123);
  for (let i = 0; i < 32; i++) {
    const id = "saved-" + i;
    manager.appendMessage({ role: "assistant", timestamp: 2, api: "openai-completions", provider: "fixture", model: "fixture",
      usage, stopReason: "toolUse", content: [{ type: "toolCall", id, name: "read", arguments: { path: id + ".txt" } }] });
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", timestamp: 3,
      content: [{ type: "text", text: "SAVED BODY " + i }], isError: false });
  }
  const savedReply: Parameters<AssistantMessageComponent["updateContent"]>[0] = {
    role: "assistant", timestamp: 4, api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason: "stop",
    content: [{ type: "text", text: "Saved prose before thinking" }, { type: "thinking", thinking: "Saved reasoning" }],
  };
  manager.appendMessage(savedReply);
  const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null,
    modelsStorePath: join(directory, "models"), refreshOnCreate: false });
  const services = await createAgentSessionServices({ cwd: directory, agentDir: directory, modelRuntime,
    settingsManager: SettingsManager.inMemory({ theme: "dark", outputPad: 0, hideThinkingBlock: true }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [product] } });
  const model = { id: "fixture", name: "fixture", model: "fixture", provider: "fixture", api: "openai-completions" as const,
    baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text" as const], contextWindow: 10_000, maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model, tools: ["read"] });
  const owner = new AgentSessionRuntime(session, services, async () => { throw Error("Unexpected session replacement"); });
  let writes: string[] | undefined;
  const terminal: Terminal = { columns: viewport.width, rows: viewport.height, kittyProtocolActive: false,
    start() {}, stop() {}, drainInput: async () => {}, write(text) { writes?.push(text); }, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
  const options = { terminal, tuiMode: initial };
  const mode = new InteractiveMode(owner, options) as unknown as ModeFixture;
  mode.mountInteractiveTui(mode.renderer, [mode.documentContainer]);
  mode.isInitialized = true;
  const chat = mode.chatContainer;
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
  const replay = () => { chat.clear(); mode.renderSessionEntries(manager.buildContextEntries()); };
  const group = /Read (?:32 files|\(32 calls)/;

  try {
    await mode.bindCurrentSessionExtensions();
    replay();
    const first = draw();
    assert.match(first, group, "Saved calls must group even when the run is longer than the viewport");
    assert.match(first, /▸ Compacted from 42,123 tokens/);
    assert.ok(!first.includes("SAVED BODY"));

    const runner = session.extensionRunner!;
    const ctx = runner.createCommandContext(), control = runner.getCommand("transcript-ui")!;
    const opened = control.handler("tools", ctx);
    await new Promise<void>(resolve => setImmediate(resolve));
    const navigator = mode.ui.getFocusedComponent();
    assert.ok(navigator?.handleInput);
    const navigation = () => stripTerminalSequences(navigator.render(viewport.width).join("\n"));
    assert.match(navigation(), /Tool navigation/);
    try {
      assert.match(navigation(), /1\/1\b/);
      navigator.handleInput("\r");
      assert.match(navigation(), /1\/33\b/);
      const members = draw();
      assert.ok(members.includes("saved-0.txt") && members.includes("saved-31.txt"));
      assert.ok(!members.includes("SAVED BODY"), "Opening a group must not open its members");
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
    const { height, label } = checkGap(draw(), "Saved prose before thinking", "Thinking...");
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
      const configured = draw();
      assert.match(configured, group);
      assert.match(configured, liveGroup);
    }

    assert.ok(mode.switchTuiMode("regular", false, false));
    const switched = draw();
    assert.match(switched, group);
    assert.match(switched, liveGroup);
    assert.ok(switched.includes(checkpoint));
    checkGap(switched, "Live prose before thinking", "Live reasoning");

    assert.ok(mode.switchTuiMode("fullscreen", false, false));
    replay();
    const restored = draw();
    assert.match(restored, group);
    assert.doesNotMatch(restored, liveGroup);
    assert.match(restored, /Compacted from 42,123 tokens/);
    assert.ok(restored.includes(checkpoint));
    checkGap(restored, "Saved prose before thinking", "Thinking...");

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
      writeFileSync(output, JSON.stringify({ ok: true, version: VERSION, executed: 0 }));
    } catch (error) {
      writeFileSync(output, JSON.stringify({ ok: false, version: VERSION, error: String(error),
        stack: error instanceof Error ? error.stack : undefined }));
    } finally { Markdown.prototype.render = render; ctx.shutdown(); }
  });
}
