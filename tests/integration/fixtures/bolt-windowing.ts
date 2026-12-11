import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSessionRuntime, AssistantMessageComponent, InteractiveMode, ModelRuntime, SessionManager, SettingsManager, VERSION,
  createAgentSessionFromServices, createAgentSessionServices, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Markdown, Text, stripTerminalSequences, type Component, type Terminal } from "@earendil-works/pi-tui";
import product from "../../../src/index.js";

type TuiMode = "regular" | "fullscreen";
interface WindowedChat extends Component {
  readonly isHoldingBack: boolean;
  readonly mountedRows: readonly Component[];
  completeNow(): boolean;
  addDeferredChild(create: () => Component): void;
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
const historySize = 250;

async function checkWindowing(directory: string, initial: TuiMode): Promise<{initial: TuiMode; constructed: number}> {
  mkdirSync(directory, { recursive: true });
  const manager = SessionManager.inMemory(directory);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user = manager.appendMessage({ role: "user", timestamp: 1, content: [{type: "text", text: "Read the fixture files"}] });
  manager.appendCompaction(checkpoint, user, 42_123);
  for (const id of ["first", "second"]) {
    manager.appendMessage({ role: "assistant", timestamp: 2, api: "openai-completions", provider: "fixture", model: "fixture",
      usage, stopReason: "toolUse", content: [{ type: "toolCall", id, name: "read", arguments: { path: id + ".txt" } }] });
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", timestamp: 3,
      content: [{ type: "text", text: "SAVED BODY" }], isError: false });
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
  const group = /Read (?:2 files|\(2 calls)/;
  let fullReads = 0, created = 0;
  const complete = chat.completeNow;
  chat.completeNow = function () { fullReads++; return complete.call(this); };

  try {
    await mode.bindCurrentSessionExtensions();
    if (initial === "fullscreen") assert.equal(fullReads, 0, "Attaching to an empty window must not pin future rows");
    replay();
    if (initial === "regular") {
      assert.match(draw(), group);
      assert.match(draw(), /▸ Compacted from 42,123 tokens/);
      assert.ok(mode.switchTuiMode("fullscreen", false, false));
    }
    mode.setToolsExpanded(true);
    assert.ok(draw().includes(checkpoint), "The original checkpoint must still be usable");
    assert.ok(draw().includes("SAVED BODY"), "Native tool details must still be usable");
    assert.doesNotMatch(draw(), group);
    const collapsed = draw();
    checkGap(collapsed, "Saved prose before thinking", "Thinking...");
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

    for (let i = 0; i < historySize; i++) {
      chat.addDeferredChild(() => { created++; return new Text("Window fixture row " + i, 0, 0); });
    }
    assert.ok(draw().includes("Window fixture row " + (historySize - 1)));
    assert.equal(fullReads, 0, "Attaching or drawing asked Pi-Bolt for the whole transcript");
    assert.ok(chat.isHoldingBack && created > 0 && created < historySize);
    const constructed = created;

    chat.ensureRowsFromEnd(40, viewport.height);
    draw();
    assert.equal(fullReads, 0, "Scrolling should not cause extension-owned full reads");
    assert.ok(created < historySize);

    const runner = session.extensionRunner!;
    const ctx = runner.createCommandContext(), control = runner.getCommand("transcript-ui")!;
    await control.handler("tools", ctx);
    if (initial === "fullscreen") {
      const choices = ["Summary details", "Command display width: 120", "Back", "Save"];
      ctx.ui.select = async () => choices.shift();
      ctx.ui.input = async () => "121";
      await control.handler("settings", ctx);
      assert.deepEqual(choices, []);
    }
    assert.equal(fullReads, 0, "Commands must not reattach a whole-document view to a window");

    // A deliberate full-document request by Pi-Bolt does not admit our projections.
    chat.completeNow();
    assert.doesNotMatch(draw(), group);
    chat.followEnd();
    draw();
    assert.equal(fullReads, 1);
    assert.ok(chat.isHoldingBack);

    assert.ok(mode.switchTuiMode("regular", false, false));
    const switched = draw();
    assert.match(switched, group);
    checkGap(switched, "Live prose before thinking", "Live reasoning");
    assert.equal(fullReads, 2, "Only the explicit host request and its regular layout may materialize the document");
    replay();
    const regular = draw();
    assert.match(regular, /Compacted from 42,123 tokens/, "Checkpoint presentation should resume on regular replay");
    assert.ok(regular.includes(checkpoint), "The native expanded state should carry into regular replay");

    assert.ok(mode.switchTuiMode("fullscreen", false, false));
    replay();
    checkGap(draw(), "Saved prose before thinking", "Thinking...");
    assert.equal(fullReads, 2, "Windowed replay must leave the viewport native");
    // Interactive quit prints through the host before it emits session_shutdown.
    mode.isShuttingDown = true;
    writes = [];
    mode.stop("transcript");
    const printed = stripTerminalSequences(writes.join(""));
    assert.match(printed, /read first\.txt/, "The exit transcript must keep the first native tool row");
    assert.match(printed, /read second\.txt/, "The exit transcript must keep the second native tool row");
    assert.doesNotMatch(printed, group, "Preparing the exit transcript must not restart grouping");
    assert.equal(fullReads, 3, "Only the host may materialize the exit transcript");
    return { initial, constructed };
  } finally {
    try { if (mode.isInitialized) mode.stop(); }
    finally {
      const beforeRetirement = fullReads;
      await owner.dispose();
      assert.equal(fullReads, beforeRetirement, "Retirement must not materialize the transcript again");
    }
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
      const fullscreen = await checkWindowing(join(ctx.cwd, "fullscreen"), "fullscreen");
      const regular = await checkWindowing(join(ctx.cwd, "regular"), "regular");
      writeFileSync(output, JSON.stringify({ ok: true, version: VERSION, executed: 0, regular, fullscreen }));
    } catch (error) {
      writeFileSync(output, JSON.stringify({ ok: false, version: VERSION, error: String(error),
        stack: error instanceof Error ? error.stack : undefined }));
    } finally { Markdown.prototype.render = render; ctx.shutdown(); }
  });
}
