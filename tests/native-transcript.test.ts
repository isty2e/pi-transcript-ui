import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadToolDefinition, initTheme, ToolExecutionComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import transcriptUi from "../src/index.js";
import * as nativeMode from "../src/native-mode.js";
import { CodemodeRuntime } from "../src/codemode/pi.js";
import { CodemodePresentation } from "../src/codemode/view.js";
import { attachTranscriptPresentation } from "../src/wiring.js";

class WindowedChat {
  readonly mountedChildren: Component[] = [];
  private deferred: (() => Component)[] = [];

  get children(): Component[] { this.completeNow(); return this.mountedChildren; }
  get isHoldingBack(): boolean { return this.deferred.length > 0; }
  addChild(child: Component): void { this.mountedChildren.push(child); }
  removeChild(child: Component): void {
    const index = this.mountedChildren.indexOf(child);
    if (index >= 0) this.mountedChildren.splice(index, 1);
  }
  clear(): void { this.deferred = []; this.mountedChildren.length = 0; }
  render(width: number): readonly string[] { return this.mountedChildren.flatMap(child => child.render(width)); }

  addDeferredChild(create: () => Component): void { this.deferred.push(create); }
  ensureRowsFromEnd(): void {}
  completeNow(): void {
    if (!this.isHoldingBack) return;
    this.mountedChildren.unshift(...this.deferred.map(create => create()));
    this.deferred = [];
  }
  renderEndFirst(): void {}
  renderWholeDocument(): void { this.completeNow(); }
}

const theme = { bold: (text: string) => text, fg: (_style: string, text: string) => text };
const rootFor = (chat: WindowedChat, mode = "regular") => ({ children: [chat], mode, requestRender: vi.fn() });

function finishedTool(path = "file.txt") {
  initTheme();
  const tool = new ToolExecutionComponent("read", path, { path }, {}, createReadToolDefinition("/tmp"), { requestRender() {} } as never, "/tmp");
  tool.updateResult({ content: [{ type: "text", text: "NATIVE TOOL RESULT" }], details: {}, isError: false });
  return tool;
}

it.each(["regular", "fullscreen"])("presents the complete saved and live group from %s through mode switches", async initial => {
  const directory = await mkdtemp(join(tmpdir(), "transcript-modes-"));
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", join(directory, "settings.json"));
  const chat = new WindowedChat(), root = rootFor(chat, initial);
  const mode = { isShuttingDown: false, chatContainer: chat, ui: root };
  const discovery = vi.spyOn(nativeMode, "observeNativeMode").mockReturnValue({ mode, error: undefined, dispose() {} });
  const on = vi.fn<(name: string, notify: (event: {reason?: string}, context: typeof ctx) => unknown) => void>();
  const api = { on, registerCommand: vi.fn(), registerShortcut: vi.fn(), getAllTools: () => [] };
  const getEntries = vi.fn(() => []);
  const ctx = { mode: "tui", hasUI: true, sessionManager: { getBranch: () => [], getEntries },
    ui: { theme, setWorkingIndicator() {}, notify: vi.fn(),
      setWidget: (_key: string, factory: ((tui: typeof root) => Component) | undefined) => factory?.(root) } };
  const draw = () => stripTerminalSequences(chat.render(100).join("\n"));
  try {
    transcriptUi(api as unknown as ExtensionAPI);
    async function report(name: string, event: {reason?: string} = {}) {
      for (const [key, notify] of on.mock.calls) if (key === name) await notify(event, ctx);
    }
    await report("session_start", {reason: "startup"});
    try {
      chat.addDeferredChild(() => finishedTool("saved.txt"));
      chat.addChild(finishedTool("live.txt"));
      const group = /▸ Read (?:2 files|\(2 calls)/;
      expect(draw()).toMatch(group);
      expect(draw()).not.toContain("NATIVE TOOL RESULT");

      if (initial === "regular") {
        root.mode = "fullscreen";
        chat.renderEndFirst();
        expect(draw()).toMatch(group);
      }

      chat.children[1] = {render: () => ["divider"], invalidate() {}};
      await report("session_tree");
      expect(draw()).not.toMatch(group);
      chat.children[1] = finishedTool("compacted.txt");
      await report("session_compact");
      expect(draw()).toMatch(group);
      chat.clear();
      chat.addChild(finishedTool("next.txt"));
      expect(draw()).toContain("▸ Read next.txt");
      expect(draw()).not.toMatch(group);

      getEntries.mockClear();
      mode.isShuttingDown = true;
      root.mode = "regular";
      chat.renderWholeDocument();
      expect(draw()).toContain("▸ Read next.txt");
      expect(getEntries).not.toHaveBeenCalled();
    } finally { await report("session_shutdown", {reason: "quit"}); }
  } finally {
    discovery.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it("does not carry a group fold to unrelated tools with the same call IDs", () => {
  const chat = new WindowedChat();
  const calls = () => [finishedTool("a.txt"), finishedTool("b.txt")];
  chat.children.push(...calls());
  const detach = attachTranscriptPresentation(rootFor(chat), { getTheme: () => theme, requestRender() {} });
  try {
    const folded = detach.targets()[0]!;
    expect(folded.expanded).toBe(false);

    const next = calls();
    for (const call of next) call.setExpanded(true);
    chat.children.splice(0, 2, ...next);
    detach.orderChanged();
    expect(detach.targets().map(target => target.expanded)).toEqual([true, true, true]);
    expect(chat.render(80).join("\n").match(/NATIVE TOOL RESULT/g)).toHaveLength(2);
  } finally { detach(); }
});

it.each(["detach", "clear"])("restores the native tool on %s", operation => {
  const chat = new WindowedChat(), native = finishedTool();
  const originalRender = chat.render, nativeFrame = native.render(80);
  chat.addChild(native);
  const onCleanupIncomplete = vi.fn();
  const detach = attachTranscriptPresentation(rootFor(chat), { getTheme: () => theme, requestRender() {}, onCleanupIncomplete });
  try {
    expect(chat.render(80)).not.toEqual(nativeFrame);
    if (operation === "detach") detach();
    else {
      chat.clear();
      expect(chat.render(80)).toEqual([]);
    }
    expect(native.render(80)).toEqual(nativeFrame);
    expect(onCleanupIncomplete).not.toHaveBeenCalled();
  } finally { detach(); }
  expect(chat.render).toBe(originalRender);
});

it("keeps other cleanup running when the Code mount reader cannot be released", () => {
  const chat = new WindowedChat(), native = finishedTool();
  const originalRender = chat.render, nativeFrame = native.render(80);
  chat.addChild(native);
  const runtime = new CodemodeRuntime({ on() {} } as unknown as ExtensionAPI, () => "native");
  const codemode = new CodemodePresentation(runtime);
  const fault = new Error("Mount reader release failed");
  vi.spyOn(runtime, "observeCurrentMounts").mockReturnValue(() => { throw fault; });
  const onCleanupIncomplete = vi.fn();
  try {
    const detach = attachTranscriptPresentation(rootFor(chat), { getTheme: () => theme, requestRender() {}, codemode,
      onCleanupIncomplete });
    detach();
    expect(chat.render).toBe(originalRender);
    expect(native.render(80)).toEqual(nativeFrame);
    expect(onCleanupIncomplete).toHaveBeenCalledWith({ kind: "attachment" }, {
      kind: "cleanup-incomplete", failures: [{ slot: "Code mount reader", error: fault }],
    });
  } finally {
    codemode.dispose();
  }
});
