import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, ToolExecutionComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import transcriptUi from "../src/index.js";
import * as nativeMode from "../src/native-mode.js";
import { observeTranscriptWindowing, transcriptRows } from "../src/native-transcript.js";
import { CompactionRuntime } from "../src/compaction/pi.js";
import { CodemodeRuntime } from "../src/codemode/pi.js";
import { CodemodePresentation } from "../src/codemode/view.js";
import { attachTranscriptPresentation } from "../src/wiring.js";

class WindowedChat {
  readonly mountedChildren: Component[] = [];
  readonly readAll = vi.fn(() => { throw new Error("Whole document requested"); });
  isHoldingBack = false;

  get children(): Component[] { return this.readAll(); }
  addChild(child: Component): void { this.mountedChildren.push(child); }
  removeChild(child: Component): void {
    const index = this.mountedChildren.indexOf(child);
    if (index >= 0) this.mountedChildren.splice(index, 1);
  }
  clear(): void { this.mountedChildren.length = 0; }
  render(width: number): readonly string[] { return this.mountedChildren.flatMap(child => child.render(width)); }

  addDeferredChild(): void {}
  ensureRowsFromEnd(): void {}
  completeNow(): void { this.isHoldingBack = false; }
  renderEndFirst(): void { this.isHoldingBack = true; }
  renderWholeDocument(): void { this.completeNow(); }
}

const theme = { bold: (text: string) => text, fg: (_style: string, text: string) => text };
const callbacks = () => ({ beforeWindowing: vi.fn(), afterTransition: vi.fn(), onError: vi.fn() });
const rootFor = (chat: WindowedChat, mode = "regular") => ({ children: [chat], mode, requestRender: vi.fn() });

function finishedTool() {
  initTheme();
  const tool = new ToolExecutionComponent("fixture", "call", {}, {}, undefined, { requestRender() {} } as never, "/tmp");
  tool.updateResult({ content: [{ type: "text", text: "NATIVE TOOL RESULT" }], details: {}, isError: false });
  tool.setExpanded(true);
  return tool;
}

it("follows the host's view transitions, not a stale mode label or a native document read", () => {
  const chat = new WindowedChat();
  const changes = callbacks();
  const observation = observeTranscriptWindowing(chat, { mode: "regular" }, changes)!;
  changes.beforeWindowing.mockImplementation(() => {
    expect(transcriptRows(chat, observation)).toBe(chat.mountedChildren);
    expect(chat.isHoldingBack).toBe(false);
  });

  try {
    chat.renderEndFirst();
    expect(changes.beforeWindowing).toHaveBeenCalledOnce();
    expect(transcriptRows(chat, observation)).toBeUndefined();
    chat.completeNow();
    expect(transcriptRows(chat, observation)).toBeUndefined();
    expect(changes.afterTransition).toHaveBeenCalledOnce();
    chat.renderWholeDocument();
    expect(transcriptRows(chat, observation)).toBe(chat.mountedChildren);
    expect(changes.afterTransition).toHaveBeenCalledTimes(2);
    expect(changes.onError).not.toHaveBeenCalled();
    expect(chat.readAll).not.toHaveBeenCalled();
  } finally { observation.dispose(); }

  const fresh = callbacks();
  const first = observeTranscriptWindowing(chat, { mode: "fullscreen" }, fresh)!;
  try {
    expect(transcriptRows(chat, first)).toBeUndefined();
    chat.renderWholeDocument();
    expect(transcriptRows(chat, first)).toBe(chat.mountedChildren);
    expect(fresh.afterTransition).toHaveBeenCalledOnce();
  } finally { first.dispose(); }
});

it("observes native row construction and replacement without touching deferred history", () => {
  const chat = new WindowedChat();
  const saved = new Text("saved"), copy = new Text("copy"), live = new Text("live");
  const factory = vi.fn(() => saved);
  const native = Object.assign(chat, {
    residentChildren: chat.mountedChildren,
    mountedRows: chat.mountedChildren,
    materialize: (create: () => Component) => create(),
    replaceMountedChild: (index: number, row: Component) => { chat.mountedChildren[index] = row; },
  });
  const changes = callbacks(), mount = vi.fn();
  const retire = vi.fn((residents: () => Iterable<unknown>) => [...residents()]);
  const observation = observeTranscriptWindowing(native, { mode: "fullscreen" }, { ...changes, replyRows: { mount, retire } })!;
  try {
    expect(factory).not.toHaveBeenCalled();
    expect(mount).not.toHaveBeenCalled();
    native.addChild(live);
    expect(mount).toHaveBeenCalledWith(live, undefined);
    expect(native.materialize(factory)).toBe(saved);
    expect(mount).toHaveBeenCalledWith(saved, undefined);
    native.addChild(saved);
    native.replaceMountedChild(1, copy);
    expect(mount).toHaveBeenCalledWith(copy, saved);
    expect(chat.readAll).not.toHaveBeenCalled();
  } finally { observation.dispose(); }

  expect(retire).toHaveReturnedWith([live, copy]);
  mount.mockClear();
  expect(native.materialize(factory)).toBe(saved);
  expect(mount).not.toHaveBeenCalled();
  expect(changes.onError).not.toHaveBeenCalled();
});

it("does not wrap a concurrent observer or revive it after an incomplete retirement", () => {
  const chat = new WindowedChat();
  const view = { mode: "fullscreen" }, first = callbacks(), second = callbacks();
  const original = chat.renderWholeDocument;
  const observer = observeTranscriptWindowing(chat, view, first)!;
  const overlapping = observeTranscriptWindowing(chat, view, second);
  let successor: ReturnType<typeof observeTranscriptWindowing>;
  try {
    expect(overlapping).toBeUndefined();
    const remove = Reflect.deleteProperty;
    const fault = vi.spyOn(Reflect, "deleteProperty").mockImplementation((object, key) =>
      object === chat && key === "renderWholeDocument" ? false : remove(object, key));
    try {
      expect(() => observer.dispose()).toThrow(AggregateError);
      expect(() => observeTranscriptWindowing(chat, view, second)).toThrow(AggregateError);
      chat.renderWholeDocument();
      expect(first.afterTransition).not.toHaveBeenCalled();
    } finally { fault.mockRestore(); }
    successor = observeTranscriptWindowing(chat, view, second)!;
    chat.renderWholeDocument();
    expect(second.afterTransition).toHaveBeenCalledOnce();
  } finally {
    successor?.dispose();
    overlapping?.dispose();
    observer.dispose();
  }
  expect(chat.renderWholeDocument).toBe(original);
  chat.renderWholeDocument();
  expect(first.afterTransition).not.toHaveBeenCalled();
});

it.each(["detach", "clear"])("restores owned rows and hooks on %s after the windowing grant is gone", operation => {
  const chat = new WindowedChat(), native = finishedTool();
  const originalRender = chat.render, nativeFrame = native.render(80);
  chat.addChild(native);
  const observation = observeTranscriptWindowing(chat, { mode: "regular" }, callbacks())!;
  const onCleanupIncomplete = vi.fn();
  const detach = attachTranscriptPresentation(rootFor(chat), { getTheme: () => theme, requestRender() {}, onCleanupIncomplete }, observation);
  expect(chat.render(80)).not.toEqual(nativeFrame);

  observation.dispose();
  try {
    if (operation === "detach") detach();
    else {
      chat.clear();
      expect(chat.mountedChildren).toEqual([]);
    }
    expect(chat.render).toBe(originalRender);
    expect(native.render(80)).toEqual(nativeFrame);
    expect(chat.readAll).not.toHaveBeenCalled();
    expect(onCleanupIncomplete).not.toHaveBeenCalled();
  } finally { detach(); }
});

it("keeps other cleanup running when the Code mount reader cannot be released", () => {
  const chat = new WindowedChat(), native = finishedTool();
  const originalRender = chat.render, nativeFrame = native.render(80);
  chat.addChild(native);
  const observation = observeTranscriptWindowing(chat, { mode: "regular" }, callbacks())!;
  const runtime = new CodemodeRuntime({ on() {} } as unknown as ExtensionAPI, () => "native");
  const codemode = new CodemodePresentation(runtime);
  const fault = new Error("Mount reader release failed");
  vi.spyOn(runtime, "observeCurrentMounts").mockReturnValue(() => { throw fault; });
  const onCleanupIncomplete = vi.fn();
  try {
    const detach = attachTranscriptPresentation(rootFor(chat), { getTheme: () => theme, requestRender() {}, codemode,
      onCleanupIncomplete }, observation);
    detach();
    expect(chat.render).toBe(originalRender);
    expect(native.render(80)).toEqual(nativeFrame);
    expect(onCleanupIncomplete).toHaveBeenCalledWith({ kind: "attachment" }, {
      kind: "cleanup-incomplete", failures: [{ slot: "Code mount reader", error: fault }],
    });
  } finally {
    observation.dispose();
    codemode.dispose();
  }
});

it.each([false, true])("re-admits a regular view only when the host is not exiting (exiting=%s)", async isShuttingDown => {
  const directory = await mkdtemp(join(tmpdir(), "transcript-window-transition-"));
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", join(directory, "settings.json"));
  const chat = new WindowedChat(), root = rootFor(chat, "fullscreen"), native = finishedTool();
  const nativeFrame = native.render(80);
  chat.addChild(native);
  const mode = { isShuttingDown: false, chatContainer: chat, ui: root };
  const discovery = vi.spyOn(nativeMode, "observeNativeMode").mockReturnValue({ mode, error: undefined, dispose() {} });
  const checkpoints = vi.spyOn(CompactionRuntime.prototype, "attach").mockReturnValue(undefined);

  const on = vi.fn<ExtensionAPI["on"]>();
  const api = { on, registerCommand: vi.fn(), registerShortcut: vi.fn(), getAllTools: () => [] };
  const getEntries = vi.fn(() => []);
  const ctx = { mode: "tui", hasUI: true, sessionManager: { getBranch: () => [], getEntries },
    ui: { theme, setWorkingIndicator() {}, notify: vi.fn(),
      setWidget: (_key: string, factory: ((tui: typeof root) => Component) | undefined) => factory?.(root) } };
  try {
    transcriptUi(api as unknown as ExtensionAPI);
    const handler = (name: string) => on.mock.calls.find(([key]) => key === name)![1] as (event: unknown, ctx: unknown) => Promise<void>;
    await handler("session_start")({ reason: "startup" }, ctx);
    try {
      expect(chat.render(80)).toEqual(nativeFrame);
      getEntries.mockClear();
      mode.isShuttingDown = isShuttingDown;
      root.mode = "regular";
      chat.renderWholeDocument();
      if (isShuttingDown) {
        expect(chat.render(80)).toEqual(nativeFrame);
        expect(checkpoints).not.toHaveBeenCalled();
        expect(getEntries).not.toHaveBeenCalled();
      } else {
        expect(chat.render(80)).not.toEqual(nativeFrame);
        expect(checkpoints).toHaveBeenCalledOnce();
      }
      expect(chat.readAll).not.toHaveBeenCalled();
    } finally { await handler("session_shutdown")({ reason: "quit" }, ctx); }
  } finally {
    discovery.mockRestore();
    checkpoints.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
