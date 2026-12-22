import { afterEach, describe, expect, it, vi } from "vitest";
import { InteractiveMode, AssistantMessageComponent, ToolExecutionComponent, SessionManager, createReadTool, createWriteTool, createBashTool, createCodemodeExtension, initTheme,
  type ExtensionAPI, type ExtensionContext, type ToolDefinition, type ToolRenderers, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Box, Container, Image, MouseRegion, Text, stripTerminalSequences, visibleWidth, getCapabilities, setCapabilities, type Component } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import * as edits from "../../src/edit-delta.js";
import * as heading from "../../src/group-summary.js";
import * as summaryRows from "../../src/transcript/rows.js";
import * as patchRequest from "../../src/patch-request.js";
import { CallHistory } from "../../src/transcript/calls.js";
import { CallIngress } from "../../src/tool-summary.js";
import { CodemodeParent, CodemodeRuntime } from "../../src/codemode/pi.js";
import { CodemodePresentation } from "../../src/codemode/view.js";
import { groupingPolicy, relatedGroupingPolicy, type GroupingPolicy } from "../../src/grouping-policy.js";
import { defaultSettings, type CodeLayout } from "../../src/settings.js";
import { resolveAppearance, type AppearanceSettings } from "../../src/transcript-appearance.js";
import type { RowTheme } from "../../src/summary-style.js";
import type { DisplayLimits } from "../../src/display.js";
import type { ToolGroupingRules } from "../../src/classify.js";
import { ToolNavigation } from "../../src/navigation.js";
import { nextPresentation } from "../fixtures/chat-presentation.js";
import { fullscreenInput } from "../fixtures/native-fullscreen.js";
import { png } from "../fixtures/png.js";
import { theme } from "../fixtures/pi-theme.js";
initTheme("dark", false);
const cleanups: (() => void)[] = [];
const isImageLine = (line: string) => line.includes("\x1b_G");
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
const header = { type: "text" as const, text: "Script completed\nWall time 0.1 seconds\nOutput:\n" };
const call = (id: string, name = "read", status = "ok") => ({ id, name, status, args: '{"path":"preview' });
const codeParameters = () => ({ type: "object", properties: { code: { type: "string" } }, required: ["code"] });
const result = (calls: unknown[], text?: string) => ({ content: [header, ...(text === undefined ? [] : [{ type: "text" as const, text }])], details: { calls }, isError: false });

function fixture(options: { expanded?: boolean; containerExpanded?: boolean; theme?: RowTheme; child?: ToolRenderers; accessorChildren?: boolean; codemodeRegistered?: boolean;
  layout?: CodeLayout; groupCodemode?: boolean; nativeCode?: boolean; output?: ToolRenderers; noOutputResolver?: boolean;
  rules?: ToolGroupingRules; grouping?: GroupingPolicy; fixedChatRender?: boolean;
  renderer?: ToolRendererResolver; history?: SessionManager; calls?: CallHistory;
  displayLimits?: Partial<DisplayLimits>;
  install?: (api: ExtensionAPI) => void; installFirst?: boolean; cwd?: string } = {}) {
  const handlers = new Map<string, ((event: Record<string, unknown>) => void)[]>();
  const root = new Container(), chat = new Container(); root.addChild(chat);
  if (options.fixedChatRender) Object.defineProperty(chat, "render", {value: chat.render, writable: false});
  const accessorChildren = (container: Container) => {
    if (!options.accessorChildren) return;
    let children = container.children;
    Object.defineProperty(container, "children", { configurable: true, enumerable: true,
      get: () => children, set: (value: typeof children) => { children = value; } });
  };
  accessorChildren(chat);
  const requests = vi.fn();
  const sourceRender: ToolRenderers = {
    renderShell: "self",
    renderCall(args, _theme, ctx) {
      ctx.state.show ??= false;
      const content = new Container();
      content.addChild(new MouseRegion(new Text("SOURCE CONTROL", 0, 0), event => {
        if (event.type !== "click") return undefined;
        ctx.state.show = !ctx.state.show; ctx.invalidate(); return { handled: true };
      }));
      if (ctx.state.show && typeof args === "object" && args !== null && "code" in args && typeof args.code === "string")
        content.addChild(new Text(args.code, 0, 0));
      return content;
    },
    renderResult(value) { return new Text(`ORIGINAL-AGGREGATE\n${value.content.filter(block => block.type === "text").map(block => block.text).join("\n")}`, 0, 0); },
  };
  let builtin: ToolDefinition | undefined;
  if (options.nativeCode) createCodemodeExtension({models: false, mode: "on"})({
    registerTool: (value: ToolDefinition) => { if (value.name === "codemode") builtin = value; },
    on: () => {}, getAllTools: () => [], getPendingNamespaces: () => [], getSettings: () => ({}),
    appendEntry: () => { throw new Error("Unexpected storage mutation"); },
  } as unknown as ExtensionAPI);
  const codeDefinition = {name: "codemode", parameters: codeParameters(), ...sourceRender, execute: builtin?.execute};
  const definitions = new Map<string, ToolRenderers & {name: string; parameters: unknown}>([
    ["codemode", codeDefinition],
    ["read", { name: "read", parameters: createReadTool("/tmp").parameters, ...(options.child ?? {}) }],
    ["bash", { name: "bash", parameters: createBashTool("/tmp").parameters }],
  ]);
  if (options.codemodeRegistered === false) definitions.delete("codemode");
  let layout: CodeLayout = options.layout ?? "items", pad = 0, showImages = true;
  const sessionManager = options.history ?? {};
  const context = {mode: "tui", hasUI: false, ui: {}, cwd: options.cwd ?? "/tmp", sessionManager} as unknown as ExtensionContext;
  let installedRenderer: ToolRendererResolver | undefined;
  const api = {
    on(type: string, handler: (event: Record<string, unknown>, context: ExtensionContext) => void) {
      const list = handlers.get(type) ?? [], receive = (event: Record<string, unknown>) => handler(event, context);
      list.push(receive); handlers.set(type, list);
      return () => { const index = list.indexOf(receive); if (index >= 0) list.splice(index, 1); };
    },
    getAllTools: () => [...definitions.values()],
    registerToolRenderer(renderer: ToolRendererResolver) { installedRenderer = renderer; }, registerCommand() {},
  } as unknown as ExtensionAPI;
  if (options.installFirst) options.install?.(api);
  const runtime = new CodemodeRuntime(api, () => layout);
  if (!options.installFirst) options.install?.(api);
  runtime.start(context); runtime.setRoot(root);
  const emit = (type: string, event: Record<string, unknown>) => { for (const handler of [...handlers.get(type) ?? []]) handler(event); };
  if (options.install) emit("session_start", {});
  const genericResult = vi.fn((value: { content: { type: string; text?: string }[] }) => new Text(value.content.map(block => block.text ?? "").join("\n"), 0, 0));
  const resolveOutput = vi.fn((name: string, base: () => ToolRenderers | undefined) => {
    if (options.renderer) return options.renderer(name, base);
    if (installedRenderer) return installedRenderer(name, base);
    const native = base();
    return name === "pi-transcript-ui:codemode-output" && !native ? options.output ?? { renderResult: genericResult } : native;
  });
  const mode = {
    ui: root, sessionManager, toolOutputExpanded: options.expanded ?? false,
    get outputPad() { return pad; },
    settingsManager: { getShowImages: () => showImages, getImageWidthCells: () => 60 },
    session: { getToolDefinition: (name: string) => definitions.get(name), extensionRunner: { resolveToolRenderers: resolveOutput } },
    getRegisteredToolDefinition(name: string): ToolRenderers | undefined {
      const lookup = Reflect.get(InteractiveMode.prototype, "getRegisteredToolDefinition") as (this: unknown, name: string) => ToolRenderers | undefined;
      return lookup.call(this, name);
    },
  };
  runtime.captureMode(mode);
  const definition = mode.getRegisteredToolDefinition("codemode");
  if (options.noOutputResolver) {
    Reflect.deleteProperty(mode.session.extensionRunner, "resolveToolRenderers");
    mode.getRegisteredToolDefinition = name => definitions.get(name);
  }
  const presentation = new CodemodePresentation(runtime);
  const attach = () => attachTranscriptPresentation(root, {
    getTheme: () => options.theme ?? ({ bold: (s: string) => s, fg: (_kind, s: string) => s }), requestRender: requests,
    ...(options.calls && {calls: options.calls}),
    codemode: presentation, showCodeSections: true, outputPad: () => mode.outputPad,
    grouping: options.grouping ?? relatedGroupingPolicy(options.rules ?? (options.groupCodemode ? {codemode: "read"} : undefined)),
    ...(options.displayLimits ? {displayLimits: options.displayLimits} : {}),
  });
  let detach = attach();
  const parent = new ToolExecutionComponent("codemode", "p", { code: "USER-CODE" }, { outputPad: pad }, definition, { requestRender: requests } as never, "/tmp");
  accessorChildren(parent);
  // Most cases inspect children of an already opened container; item defaults remain native.
  parent.setExpanded(options.containerExpanded ?? true); chat.addChild(parent);
  const start = () => emit("tool_execution_start", { toolCallId: "p", toolName: "codemode", args: { code: "USER-CODE" } });
  const nestedStart = (id: string, name = "read", args: unknown = { path: "/tmp/file.ts" }) =>
    emit("tool_execution_start", { toolCallId: id, parentToolCallId: "p", toolName: name, args });
  const nestedEnd = (id: string, name = "read", text = "CHILD-RESULT") => emit("tool_execution_end", {
    toolCallId: id, parentToolCallId: "p", toolName: name, result: { content: [{ type: "text", text }] }, isError: false, durationMs: 3,
  });
  const render = () => chat.render(100).map(stripTerminalSequences).join("\n");
  cleanups.push(() => { emit("session_shutdown", {}); detach(); presentation.dispose(); runtime.shutdown(); });
  return { root, chat, parent, runtime, presentation, requests, emit, start, nestedStart, nestedEnd, render, mode, genericResult, resolveOutput, definitions,
    async run(code: string, beforeEnd?: (result: Awaited<ReturnType<ToolDefinition["execute"]>>) => void, beforeDisplay?: () => void) {
      if (!codeDefinition.execute) throw new Error("Native executor unavailable");
      parent.updateArgs({code}); start();
      const context = {tools: [], sessionManager: {getBranch: () => []},
        executeTool: () => { throw new Error("Unexpected nested tool"); }} as unknown as Parameters<ToolDefinition["execute"]>[4];
      const native = await codeDefinition.execute("p", {code}, undefined,
        update => parent.updateResult({...update, isError: update.isError === true}, true), context);
      beforeEnd?.(native);
      emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: native, isError: native.isError === true});
      beforeDisplay?.();
      parent.updateResult({...native, isError: native.isError === true}, false);
      return native;
    },
    tool(name: string, id: string, args: unknown) {
      return new ToolExecutionComponent(name, id, args, { outputPad: pad }, mode.getRegisteredToolDefinition(name),
        { requestRender: requests } as never, "/tmp");
    },
    bulk: (deliver: () => void) => detach.bulk(deliver),
    get targets() { return detach.targets; },
    replace(value: CodeLayout) {
      layout = value;
      detach = detach.replace({getTheme: () => ({bold: (s: string) => s, fg: (_kind: string, s: string) => s}),
        requestRender: requests, codemode: presentation, showCodeSections: true,
        grouping: groupingPolicy({...defaultSettings().grouping, style: "rules-only", rules: [{matchAny: {tools: ["read", "exec"]}}]})});
    },
    appearance: (settings: AppearanceSettings) => detach.setAppearance(resolveAppearance(settings)),
    layout(value: CodeLayout, reattach = true) { layout = value; if (reattach) { detach(); detach = attach(); } },
    showImages(value: boolean) { showImages = value; },
    padding(value: number) { pad = value; for (const child of chat.children) if ("setOutputPad" in child) (child as { setOutputPad(value: number): void }).setOutputPad(value); },
  };
}

type StoredCalls = NonNullable<Extract<Parameters<SessionManager["appendMessage"]>[0], {role: "toolResult"}>["nestedCalls"]>;
const savedParent = (records: ReturnType<typeof call>[], nestedCalls: StoredCalls, id = "p") => ({
  ...result(records), details: {calls: records}, role: "toolResult" as const, toolCallId: id, toolName: "codemode", timestamp: 0, nestedCalls,
});
const assistantCall = (id: string): Extract<Parameters<SessionManager["appendMessage"]>[0], {role: "assistant"}> => ({
  role: "assistant", content: [{type: "toolCall", id, name: "codemode", arguments: {code: "return 1"}}],
  api: "openai-responses", provider: "openai", model: "fixture", stopReason: "toolUse", timestamp: 0,
  usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
});

it("changes only the group total when identical displays acquire a shared live request and its record", () => {
  const history = SessionManager.inMemory("/tmp"), calls = new CallHistory();
  const h = fixture({history, calls});
  h.chat.removeChild(h.parent);
  const name = "read", id = "shared", args = {path: "/file"};
  const parameters = createReadTool("/tmp").parameters;
  const message = {...assistantCall(id), content: [{type: "toolCall" as const, id, name, arguments: args}]};
  const reply = {role: "toolResult" as const, toolName: name, toolCallId: id, timestamp: 1,
    content: [{type: "text" as const, text: "one\ntwo"}], isError: false};
  for (let i = 0; i < 2; i++) {
    const card = h.tool(name, id, args);
    card.markExecutionStarted();
    card.updateResult(reply);
    h.chat.addChild(card);
  }
  expect(h.render()).toContain("Read /file (4 lines)");
  const header = h.targets()[0]!;
  calls.finalize(message, message, new Map(), new Map([[name, parameters]]));
  calls.execution({toolCallId: id, toolName: name}, reply);
  expect(h.render()).toContain("Read /file (2 lines)");
  header.setExpanded(true);
  h.targets()[1]!.setExpanded(true);
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "", parameters}]});
  history.appendMessage(message);
  history.appendMessage({...reply, content: [{type: "text", text: "saved"}]});
  expect(h.render()).toContain("Read /file (1 line)");
  expect(h.targets().map(row => row.expanded)).toEqual([true, true, false]);
});

it("rereads only the notified member of a folded run of recorded calls", () => {
  const history = SessionManager.inMemory("/tmp"), h = fixture({history, calls: new CallHistory()});
  h.chat.removeChild(h.parent);
  const name = "read";
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [
    {name, description: "", parameters: createReadTool("/tmp").parameters},
  ]});
  const calls = Array.from({length: 200}, (_, index) => ({type: "toolCall" as const, name,
    id: "read-" + index, arguments: {path: "/file-" + index}}));
  history.appendMessage({...assistantCall("run"), content: calls});
  let changed = false;
  const read = vi.fn((id: string) => [{type: "text" as const, text: changed && id === "read-30" ? "one\ntwo" : "one"}]);
  const cards = calls.map(call => {
    const reply = {role: "toolResult" as const, toolName: name, toolCallId: call.id, timestamp: 1,
      get content() { return read(call.id); }, isError: false};
    history.appendMessage(reply);
    const card = h.tool(name, call.id, call.arguments);
    card.updateResult({...reply});
    h.chat.addChild(card);
    return card;
  });
  const initial = h.render();
  expect(initial).toContain("200 files (200 lines)");
  read.mockClear();
  expect(h.render()).toBe(initial);
  expect(read).not.toHaveBeenCalled();
  changed = true;
  cards[30]!.invalidate();
  expect(h.render()).toContain("200 files (201 lines)");
  expect(read).toHaveBeenCalledExactlyOnceWith("read-30");
});

it("reuses a completed record and wakes the surviving display after a copy leaves", () => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, calls: new CallHistory()});
  h.chat.removeChild(h.parent);
  const name = "read", id = "shared", args = {path: "/file"};
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [
    {name, description: "", parameters: createReadTool("/tmp").parameters},
  ]});
  history.appendMessage({...assistantCall(id), content: [{type: "toolCall", name, id, arguments: args}]});
  const read = vi.fn(() => [{type: "text" as const, text: "one"}]);
  const reply = {role: "toolResult" as const, toolName: name, toolCallId: id, timestamp: 1,
    get content() { return read(); }, isError: false};
  history.appendMessage(reply);
  const a = h.tool(name, id, args), b = h.tool(name, id, args);
  for (const card of [a, b]) { card.updateResult(reply); h.chat.addChild(card); }
  expect(h.render()).toContain("Read /file (1 line)");
  read.mockClear();
  history.appendMessage({role: "user", content: "unrelated", timestamp: 2});
  expect(h.render()).toContain("Read /file (1 line)");
  expect(read).not.toHaveBeenCalled();

  read.mockReturnValue([{type: "text", text: "current\nvalue\nnow"}]);
  a.invalidate();
  expect(h.render()).toContain("Read /file (3 lines)");
  h.targets()[0]!.setExpanded(true);
  expect(h.targets().filter(item => item.label.includes("3 lines"))).toHaveLength(3);
  h.targets()[0]!.setExpanded(false);

  read.mockReturnValue([{type: "text", text: "one\ntwo"}]);
  b.invalidate();
  h.chat.removeChild(b);
  expect(h.render()).toContain("Read /file (2 lines)");
});

it.each(["before", "after"] as const)("counts one call across both displays when updated %s the second display opens", when => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, calls: new CallHistory()});
  h.chat.removeChild(h.parent);
  const name = "read", id = "shared", args = {path: "/before"};
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [
    {name, description: "", parameters: createReadTool("/tmp").parameters},
  ]});
  history.appendMessage({...assistantCall(id), content: [{type: "toolCall", name, id, arguments: args}]});
  const reply = {role: "toolResult" as const, toolName: name, toolCallId: id, timestamp: 1,
    content: [{type: "text" as const, text: "one"}], isError: false};
  history.appendMessage(reply);
  const first = h.tool(name, id, args), second = h.tool(name, id, args);
  first.updateResult(reply);
  h.chat.addChild(first);
  expect(h.render()).toContain("Read /before");
  second.updateResult(reply);
  h.chat.addChild(second);
  if (when === "after") expect(h.targets()[0]!.label).toContain("Read /before (1 line)");

  args.path = "/after";
  reply.content[0]!.text += "\ntwo";
  second.updateArgs(args);
  second.updateResult(reply);
  expect(h.render()).toContain("Read /after (2 lines)");
  const group = h.targets()[0]!;
  expect(group.label).toContain("Read /after (2 lines)");
  group.setExpanded(true);
  expect(h.targets().slice(1).map(row => row.label)).toEqual([
    expect.stringContaining("/after"), expect.stringContaining("/after"),
  ]);
  h.requests.mockClear();
  expect(h.render()).toContain("Read /after (2 lines)");
  expect(h.requests).not.toHaveBeenCalled();

  reply.content[0]!.text += "\nthree";
  second.invalidate();
  expect(group.label).toContain("Read /after (3 lines)");
  reply.isError = true;
  first.updateResult(reply);
  expect(group.label).toContain("1 failed");
  reply.isError = false;
  const retry = {path: args.path};
  history.appendMessage({...assistantCall(id), content: [{type: "toolCall", name, id, arguments: retry}]});
  history.appendMessage({...reply});
  const third = h.tool(name, id, retry);
  third.updateResult(reply);
  h.chat.addChild(third);
  expect(h.targets()[0]!.label).toContain("Read /after (6 lines)");
  h.appearance({toolCaptionFormat: "call"});
  expect(h.targets()[0]!.label).toContain("2 reads");
  reply.isError = true;
  first.invalidate();
  const partial = h.targets()[0]!.label;
  expect(partial).toContain("3 lines from 1 read");
  expect(partial).toContain("1 failed");
});

it.each(["recorded", "standalone", "display"] as const)(
  "completes requested labels when a bulk update attaches a Code observer (%s)", source => {
    const history = SessionManager.inMemory("/tmp");
    const calls = new CallHistory();
    const h = fixture({history, ...(source === "recorded" && {calls})});
    h.chat.removeChild(h.parent);
    const name = "read", parameters = createReadTool("/tmp").parameters;
    const parts = ["a", "b", "c"].map(id => ({type: "toolCall" as const, id, name, arguments: {path: "/" + id}}));
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "", parameters}]});
    history.appendMessage({...assistantCall("a"), content: parts});
    const cards = parts.map(part => {
      const result = {role: "toolResult" as const, toolName: name, toolCallId: part.id, timestamp: 1,
        content: [{type: "text" as const, text: "one"}], details: {codeMode: false}, isError: false};
      history.appendMessage(result);
      const card = h.tool(name, part.id, part.arguments) as unknown as NativeToolComponent;
      card.updateResult(result);
      return {card, result};
    });
    calls.restore(history.getBranch());
    for (const {card} of cards) h.chat.addChild(card);
    const group = h.targets()[0]!;
    group.setExpanded(true);
    const item = h.targets()[1]!;
    const {card, result} = cards[0]!;
    expect(group.label).toContain("3 files (3 lines)");
    const readNative = vi.spyOn(CodemodeParent.prototype, "readNative");
    h.bulk(() => {
      readNative.mockClear();
      if (source === "display") {
        result.details.codeMode = true;
        card.updateDisplay();
      } else card.updateResult({...result, details: {codeMode: true}});
      if (source === "recorded") expect(item.label).toContain("Read /a");
      expect(group.label).toContain("3 files (3 lines)");
      expect(item.label).toContain("Read /a");

      // A previously completed label cannot stand in for this delivery.
      const content = [{type: "text" as const, text: "two\nlines"}];
      result.content = content;
      card.updateResult({...result, content, details: {codeMode: true}});
      expect(item.label).toContain("2 lines");
      expect(group.label).toContain("3 files (4 lines)");
      expect(readNative).not.toHaveBeenCalled();
    });
    expect(h.targets()[0]).toBe(group);
    expect(group.expanded).toBe(true);
    expect(group.label).toContain("3 files (4 lines)");
  });

it.each([false, true])("checks a bulk Code label without refreshing a sibling (competing mount: %s)", competing => {
  const history = SessionManager.inMemory("/tmp"), h = fixture({history});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const args = {code: "return 1"};
  const card = h.tool("exec", "first", args);
  const result = {content: [{type: "text" as const, text: "output"}], isError: false};
  card.updateResult(result);
  h.chat.addChild(card);
  h.chat.addChild(new Text("gap", 0, 0));
  const sibling = h.tool("codemode", competing ? "first" : "other", {code: "return 2"});
  h.chat.addChild(sibling);
  const other = h.runtime.bind(sibling as unknown as NativeToolComponent)!;
  const refresh = vi.spyOn(other, "readNative");
  const item = h.targets()[0]!;
  const before = item.label;
  expect(item.kind).toBe("item");
  let during = "";
  const entry = {role: "toolResult" as const, toolName: "exec", toolCallId: "first", timestamp: 2, ...result,
    details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false}};
  h.bulk(() => {
    history.appendMessage({...assistantCall("first"), content: [{type: "toolCall", id: "first", name: "exec", arguments: args}]});
    history.appendMessage(entry);
    card.updateResult(entry);
    refresh.mockClear();
    during = item.label;
    if (competing) expect(during).toBe(before);
    else expect(during).toContain("Ran code");
    expect(refresh).not.toHaveBeenCalled();
  });
  expect(h.targets()[0]!.label).toBe(during);
});

it.each(["add", "remove", "measure", "navigate then add"].flatMap(change => [false, true].map(recorded => ({change, recorded}))))(
  "checks the current Code owners between two bulk label reads ($change, history: $recorded)", ({change, recorded}) => {
    const history = SessionManager.inMemory("/tmp"), h = fixture({history, layout: "flat", ...(recorded && {calls: new CallHistory()})});
    h.chat.removeChild(h.parent);
    h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
    const cards = ["first", "second"].map((id, i) => {
      const args = {code: "return " + (i + 1)};
      const card = h.tool("exec", id, args);
      const result = {content: [{type: "text" as const, text: "output"}], isError: false};
      card.updateResult(result);
      h.chat.addChild(card);
      h.chat.addChild(new Text("gap", 0, 0));
      return {card, id, args, result};
    });
    const competing = h.tool("codemode", "second", {code: "return 3"});
    const [first, second] = h.targets();
    h.chat.render(100);
    expect(second!.label).not.toContain("Ran code");
    let during = "";
    h.bulk(() => {
      for (const {card, id, args, result} of cards) {
        const entry = {role: "toolResult" as const, toolName: "exec", toolCallId: id, timestamp: 2, ...result,
          details: {codeMode: true, status: "result", cellId: "cell" + id, statusPrefix: false}};
        history.appendMessage({...assistantCall(id), content: [{type: "toolCall", id, name: "exec", arguments: args}]});
        history.appendMessage(entry);
        card.updateResult(entry);
      }
      if (change === "remove") h.chat.addChild(competing);
      expect(first!.label).toContain("Ran code");
      if (change !== "measure") expect(second!.label.includes("Ran code")).toBe(change !== "remove");
      if (change === "remove") h.chat.removeChild(competing);
      else if (change === "add") h.chat.addChild(competing);
      else if (change === "navigate then add") {
        expect(h.targets()[1]).toBe(second);
        h.chat.addChild(competing);
      } else {

        h.chat.handleMouse({type: "press", button: "right", x: 0, y: 1, width: 100, height: 8} as Parameters<Container["handleMouse"]>[0]);

      }
      during = second!.label;
      if (change.endsWith("add")) expect(during).not.toContain("Ran code");
      else expect(during).toContain("Ran code");
    });
    expect(h.targets()[1]!.label).toBe(during);
  });

function savedExecCards() {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  history.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "read", description: "", parameters: createReadTool("/tmp").parameters}]});

  const mount = (id: string) => {
    const args = {code: "return 1"};
    history.appendMessage({...assistantCall(id), content: [{type: "toolCall", id, name: "exec", arguments: args}]});
    const message = {
      role: "toolResult" as const, toolName: "exec", toolCallId: id, timestamp: 3, isError: false,
      content: [{type: "text" as const, text: "OUTPUT " + id}],
      details: {codeMode: true, status: "result", cellId: "cell" + id, statusPrefix: false},
    };
    const card = h.tool("exec", id, args);
    card.updateResult(message, false);
    card.setExpanded(true);
    h.chat.addChild(card);
    return message;
  };
  const a = mount("a");
  const firstEntry = history.appendMessage(a);
  const b = mount("b");
  history.appendMessage(b);
  h.emit("turn_end", {});
  expect(h.render().match(/Script output/g)).toHaveLength(2);
  return {history, h, a, firstEntry, b, mount};
}

it.each(["unreadable", "replaced"] as const)("keeps a saved sibling open when the first position is %s", failure => {
  const {history, h, a, firstEntry} = savedExecCards();
  h.targets().filter(row => row.label.includes("Script output"))[1]!.setExpanded(true);
  expect(h.render()).toContain("▾ Script output");

  const read = history.getEntry.bind(history);
  if (failure === "unreadable") {
    vi.spyOn(history, "getEntry").mockImplementation(id => {
      if (id === firstEntry) throw new Error("temporarily unavailable");
      return read(id);
    });
  } else {
    a.toolName = "other";
  }
  h.chat.children[0]!.invalidate();
  const visible = h.render();
  expect(visible).toContain("ORIGINAL-AGGREGATE");
  expect(visible).toContain("▾ Script output");
  expect(visible).toContain("OUTPUT b");
  if (failure === "unreadable") {
    vi.mocked(history.getEntry).mockRestore();
    h.chat.children[0]!.invalidate();
    expect(h.render().match(/Script output/g)).toHaveLength(2);
  }
});

it("admits a mounted saved card when its result arrives after the last settlement", () => {
  const {history, h, mount} = savedExecCards();
  const message = mount("late");
  h.emit("agent_end", {});
  expect(h.render().match(/Script output/g)).toHaveLength(2);

  history.appendMessage(message);
  expect(h.render().match(/Script output/g)).toHaveLength(3);
});

it("withdraws an earlier saved card when a later result switches to the same ID", () => {
  const {h, b} = savedExecCards();
  b.toolCallId = "a";
  expect(h.render()).not.toContain("Script output");
});

it("does not request another frame for the same saved declarations on a branch-only host", () => {
  const {history, h} = savedExecCards();
  Object.defineProperty(history, "getLeafId", {value: undefined});
  const previous = h.render();
  h.requests.mockClear();
  expect(h.render()).toBe(previous);
  expect(h.requests).not.toHaveBeenCalled();
});

it("counts one script when two cards for one recorded exec cannot share a Code body", () => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, calls: new CallHistory(), layout: "flat", rules: {exec: "explore"}});
  h.chat.removeChild(h.parent);
  const name = "exec", id = "saved-exec", args = {code: "return 1"};
  h.definitions.set(name, {...h.definitions.get("codemode")!, name});
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "", parameters: codeParameters()}]});
  history.appendMessage({...assistantCall(id), content: [{type: "toolCall", id, name, arguments: args}]});
  const saved = {role: "toolResult" as const, toolName: name, toolCallId: id, timestamp: 1, isError: false,
    content: [{type: "text" as const, text: "Output"}], details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false}};
  history.appendMessage(saved);
  for (let i = 0; i < 2; i++) {
    const card = h.tool(name, id, args);
    card.updateResult(saved);
    card.setExpanded(true);
    h.chat.addChild(card);
  }
  const group = h.targets()[0]!;
  expect(group.label).toMatch(/\b1 script\b/);
  group.setExpanded(true);
  expect(h.targets()).toHaveLength(3);
  expect(h.render().match(/ORIGINAL-AGGREGATE/g)).toHaveLength(2);
});

it("reattaches a saved live code view and withdraws it while the same Pi invocation has a second mounted row", () => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, grouping: groupingPolicy({...defaultSettings().grouping, style: "none"})});
  const invocation = "saved-exec", code = "return 1";
  const definition = h.definitions.get("codemode")!;
  h.definitions.set("exec", {...definition, name: "exec"});
  const saved = {
    role: "toolResult" as const, toolName: "exec", toolCallId: invocation, timestamp: 3, isError: false,
    content: [{type: "text" as const, text: "PRESERVED OUTPUT"}],
    details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false},
  };
  history.appendMessage({...assistantCall(invocation), content: [{type: "toolCall", id: invocation, name: "exec", arguments: {code}}]});
  const parent = h.tool("exec", invocation, {code});
  parent.updateResult({content: saved.content, details: saved.details, isError: false});
  parent.setExpanded(true); h.chat.addChild(parent);
  history.appendMessage(saved); h.emit("turn_end", {});
  expect(h.render()).toContain("  ▸ Script output");
  const target = h.targets().find(row => row.label.includes("Script output"))!;
  target.setExpanded(true);
  expect(h.render()).toContain("PRESERVED OUTPUT");

  h.layout("flat");
  expect(h.render()).toMatch(/^  ▾ Script output$/m);
  expect(h.render()).toContain("PRESERVED OUTPUT");
  const duplicate = h.tool("exec", invocation, {code});
  duplicate.updateResult(saved);
  duplicate.setExpanded(true);
  Object.defineProperty(duplicate, "render", {value: duplicate.render, writable: false});
  h.chat.addChild(duplicate);
  expect(h.render()).not.toContain("Script output");
  expect(h.render()).toContain("ORIGINAL-AGGREGATE");

  h.chat.removeChild(duplicate);
  expect(h.render()).toMatch(/^  ▸ Script output$/m);
  target.setExpanded(true);
  expect(h.render()).toMatch(/^  ▸ Script output$/m);
});

it.each(["items", "native", "no Call", "no render hook", "protected delivery"] as const)
("shares the same saved-source admission between the row and its group: %s", variant => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({ history, layout: variant === "native" ? "native" : "items", fixedChatRender: variant === "no render hook",
    rules: { exec: "explore", diagnostic: "explore" } });
  h.chat.removeChild(h.parent);
  const id = "saved-exec", code = "return 1";
  const {renderCall, ...definition} = h.definitions.get("codemode")!;
  h.definitions.set("exec", {...definition, name: "exec", ...(variant === "no Call" || !renderCall ? {} : {renderCall})});
  const saved = {
    role: "toolResult" as const, toolName: "exec", toolCallId: id, timestamp: 3, isError: false,
    content: [{type: "text" as const, text: "SCRIPT FIRST\nSCRIPT SECOND"}],
    details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false,
      ...(variant === "protected delivery" ? {opaqueDeliveryId: "private"} : {}),
      traces: [{id: "trace", name: "read", status: "done", nativeCallIds: [id + "/1"]}]},
    nestedCalls: {complete: true, calls: [{id: id + "/1", name: "read", status: "ok" as const, arguments: {path: "a.txt"}}]},
  };
  const beforeResult = history.appendMessage({...assistantCall(id), content: [{type: "toolCall", id, name: "exec", arguments: {code}}]});
  const parent = h.tool("exec", id, {code});
  parent.updateResult({content: saved.content, details: saved.details, isError: false, durationMs: 1400});
  parent.setExpanded(true);
  h.chat.addChild(parent);
  const diagnostic = h.tool("diagnostic", "diagnostic", {});
  diagnostic.updateResult({content: [{type: "text", text: "one\ntwo"}], isError: false});
  h.chat.addChild(diagnostic);

  const group = h.targets().find(target => target.kind === "group")!;
  expect(group.label).toContain("Run 1 script · 1 other tool call");
  expect(h.render()).toContain("Run code");
  expect(h.render()).not.toContain("Ran code ·");
  history.appendMessage(saved);
  h.emit("turn_end", {});

  const settled = h.render();
  if (variant === "protected delivery") {
    expect(group.label).toBe("▾ Run 1 script · 1 other tool call");
    expect(settled).not.toContain("Ran code ·");
    expect(settled).toContain("ORIGINAL-AGGREGATE");
    return;
  }
  expect(group.label).toBe("▾ Ran 1 script · 1 other tool call");
  expect(settled).toContain("Ran code · 1 read (1.4s)");
  expect(settled).not.toContain("(original)");
  if (variant === "items") {
    expect(settled).toContain("Script output");
    expect(settled).not.toContain("ORIGINAL-AGGREGATE");
  } else {
    expect(settled).toContain("ORIGINAL-AGGREGATE");
    expect(settled).not.toContain("Script output");
  }

  history.branch(beforeResult);
  h.emit("session_tree", {});
  const withdrawn = h.render();
  expect(group.label).toBe("▾ Run 1 script · 1 other tool call");
  expect(withdrawn).not.toContain("Ran code ·");
  expect(withdrawn).not.toContain("Script output");
  expect(withdrawn).toContain("ORIGINAL-AGGREGATE");
});

it("keeps an unpatchable Code card native and outside the Read groups on either side", () => {
  const h = fixture({rules: {codemode: "explore", read: "read"}});
  h.chat.removeChild(h.parent);
  const addRead = (id: string) => {
    const tool = h.tool("read", id, {path: "/tmp/" + id});
    tool.updateResult({content: [{type: "text", text: "line"}], isError: false});
    h.chat.addChild(tool);
  };
  addRead("a"); addRead("b");
  const unsupported = h.tool("codemode", "code", {code: "return 1"});
  unsupported.updateResult(result([call("code/1")]));
  unsupported.setExpanded(true);
  const render = unsupported.render;
  Object.defineProperty(unsupported, "render", {value: render, writable: false});
  h.chat.addChild(unsupported);
  addRead("c"); addRead("d");

  const groups = h.targets().filter(target => target.kind === "group");
  expect(groups.map(group => group.label)).toEqual(["▸ Read 2 files (2 lines)", "▸ Read 2 files (2 lines)"]);
  expect(unsupported.render).toBe(render);
  expect(h.render()).toContain("ORIGINAL-AGGREGATE");
  expect(h.render()).not.toContain("Ran code");
});

it("keeps each pending Code call's own declaration across re-registration", () => {
  const h = fixture({});
  h.start();
  const args = {command: "echo ok"};
  const pending = {...call("p/?", "bash", "running"), args: JSON.stringify(args)};
  const inspection = {type: "boolean", default: true};
  const register = () => h.definitions.set("bash", {name: "bash", parameters: {
    type: "object", required: ["command"], properties: {command: {type: "string"}, dry_run: inspection},
  }});
  register();
  h.parent.updateResult(result([pending]), true);
  h.nestedStart("p/1", "bash", args);

  inspection.default = false;
  register();
  h.parent.updateResult(result([pending, {...pending}]), true);
  h.nestedStart("p/2", "bash", args);
  const heading = "Running code · 1 command, 1 other recorded call so far";
  expect(h.render()).toContain(heading);

  h.nestedEnd("p/2", "bash");
  h.parent.updateResult(result([pending, {...pending, id: "p/2", status: "ok"}]), true);
  expect(h.render()).toContain(heading);

  h.nestedEnd("p/1", "bash");
  h.parent.updateResult(result(["p/1", "p/2"].map(id => ({...pending, id, status: "ok"}))), false);
  expect(h.render()).toContain("Ran code · 1 command, 1 other recorded call");
});

it("counts the same live Write previews in the Code heading and the expanded group", () => {
  const h = fixture({expanded: true, layout: "items"});
  h.definitions.set("write", createWriteTool("/tmp"));
  h.start();
  const writes = ["a.txt", "b.txt"].map((path, index) => ({
    ...call("p/" + (index + 1), "write", "running"), args: JSON.stringify({path, content: "fixture"}),
  }));
  h.parent.updateResult(result(writes), true);

  const rendered = h.render();
  expect(rendered).toContain("Writing");
  expect(rendered).toContain("Running code · 2 writes so far");
  expect(rendered).toContain("Detailed result unavailable");
});

it("does not borrow a current Write declaration for an unlinked saved Code result", () => {
  const h = fixture({expanded: true, layout: "items"});
  h.definitions.set("write", createWriteTool("/tmp"));
  h.parent.updateResult(result([{
    ...call("p/1", "write"), args: '{"path":"old.txt","content":"fixture"}',
  }]), false);

  const rendered = h.render();
  expect(rendered).toContain("Ran code · 1 recorded call");
  expect(rendered).toContain("Arguments preview");
  expect(rendered).not.toContain("Write old.txt");
});

it("refreshes the live Original summary when a child ends before the next parent update", () => {
  const h = fixture({rules: {codemode: "explore", diagnostic: "explore"}});
  h.start();
  h.nestedStart("p/1");
  const diagnostic = h.tool("diagnostic", "diag", {});
  diagnostic.updateResult({content: [{type: "text", text: "one\ntwo"}], isError: false});
  h.chat.addChild(diagnostic);
  h.parent.updateResult(result([call("p/1", "read", "running")]), true);
  expect(h.render()).toContain("Running code · 1 read so far");
  h.layout("native");
  const group = h.targets().find(target => target.kind === "group")!;
  expect(h.render()).toContain("Running code · 1 read so far");
  expect(group.label).toBe("▾ Running 1 script · 1 other tool call");

  h.emit("tool_execution_end", {toolCallId: "p/1", parentToolCallId: "p", toolName: "read", isError: true,
    result: {content: [{type: "text", text: "child failed"}]}});
  expect(h.render()).toContain("Running code · 1 read so far — 1 child failed");
  expect(group.label).toBe("▾ Running 1 script · 1 other tool call");
});

it.each(["items", "flat"] as const)("resizes a failed Code child without clipping its state or replacing its renderer (%s)", layout => {
  const h = fixture({layout, expanded: false, displayLimits: {rowMaxWidth: "auto"}, child: {renderShell: "self",
    renderResult: () => new Text("NATIVE CHILD BODY", 0, 0)}});
  const args = {path: "/review/" + "한글".repeat(33) + "/final.ts"};
  h.start();
  h.nestedStart("p/1", "read", args);
  h.emit("tool_execution_end", {
    toolCallId: "p/1", parentToolCallId: "p", toolName: "read", isError: true,
    result: {content: [{type: "text", text: "failed"}], isError: true},
  });
  h.parent.updateResult(result([{...call("p/1", "read", "error"), args: JSON.stringify(args)}]), false);

  const withoutPadding = h.chat.render(60).map(stripTerminalSequences).find(line => line.trimStart().startsWith("▸ Read"))!;
  const indent = withoutPadding.length - withoutPadding.trimStart().length;
  h.padding(1);
  for (const width of [60, 200, 40, 24, 60]) {
    const painted = h.chat.render(width);
    const lines = painted.map(stripTerminalSequences);
    const child = lines.find(line => line.trimStart().startsWith("▸ Read"))!;
    expect(child).not.toContain(" — error");
    expect(child.length - child.trimStart().length).toBe(indent + 1);
    expect(visibleWidth(child)).toBeLessThanOrEqual(width - 1);
    if (width === 200) expect(visibleWidth(child)).toBeGreaterThan(120);
    expect(lines).not.toContain("NATIVE CHILD BODY");
  }

  const width = 40;
  const folded = h.chat.render(width).map(stripTerminalSequences);
  const y = folded.findIndex(line => line.trimStart().startsWith("▸ Read"));
  const x = indent + 1;
  expect(h.chat.handleMouse({type: "click", button: "left", x, y, width, height: folded.length,
    screenX: x, screenY: y, shift: false, alt: false, ctrl: false})?.handled).toBe(true);
  const expanded = h.chat.render(60).map(stripTerminalSequences).map(line => line.trimEnd());
  expect(expanded.some(line => line.trimStart().startsWith("▾ Read"))).toBe(true);
  expect(expanded).toContain("NATIVE CHILD BODY");
});

describe("inline native body framing", () => {
  it.each(["direct", "nested"])("routes wheels to a painted %s tool across appends, but not after removal", kind => {
    const scroll = vi.fn().mockReturnValueOnce({handled: true});
    const h = fixture({layout: "flat", expanded: true, child: {
      renderResult: () => new MouseRegion(new Text("LIST", 0, 0), scroll),
    }});
    const tool = kind === "nested" ? h.parent : h.tool("read", "list", {path: "list.txt"});
    if (kind === "nested") {
      h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
      h.parent.updateResult(result([call("p/1")]), false);
    } else {
      h.chat.addChild(tool);
      tool.setExpanded(true);
      tool.updateResult({content: [], isError: false});
    }
    const lines = h.render().split("\n");
    const y = lines.findIndex(line => line.trim() === "LIST");
    expect(y).toBeGreaterThanOrEqual(0);
    const wheel = {type: "wheel", button: "none", wheelDelta: -3, x: 4, y, width: 100, height: lines.length,
      screenX: 4, screenY: y, shift: false, alt: false, ctrl: false} as const;

    h.chat.addChild(new Text("Later activity", 0, 0));
    expect(h.chat.handleMouse(wheel)?.handled).toBe(true);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({wheelDelta: -3}));
    // At its boundary the list declines the next wheel, so Pi may scroll the transcript.
    expect(h.chat.handleMouse(wheel)).toBeUndefined();
    expect(scroll).toHaveBeenCalledTimes(2);
    h.chat.removeChild(tool);
    expect(h.chat.handleMouse(wheel)).toBeUndefined();
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it("retains the complete native card spacing in Codemode Original mode", () => {
    const h = fixture({expanded: true, layout: "native"});
    h.parent.updateResult(result([], "OUTPUT"), false);
    const lines = h.render().split("\n").map(line => line.trimEnd());
    const source = lines.indexOf("SOURCE CONTROL");
    expect(source).toBeGreaterThan(0); expect(lines[source - 1]).toBe("");
    expect(lines).toContain("ORIGINAL-AGGREGATE");
  });

  it.each(["items", "flat"] as const)("changes only the leading gap of an open Code tool (%s)", layout => {
    const clicked = vi.fn(() => ({handled: true}));
    const h = fixture({layout, expanded: true, child: {renderShell: "self",
      renderCall: () => new Text("NATIVE CALL", 0, 0),
      renderResult: () => new MouseRegion(new Text("NATIVE RESULT\n\nMORE OUTPUT", 0, 0), clicked)}});
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), false);

    const drawBody = () => {
      const lines = h.render().split("\n").map(line => line.trimEnd());
      const summary = lines.findIndex(line => line.includes("▾ Read /tmp/file.ts"));
      const end = lines.indexOf("MORE OUTPUT");
      expect(summary).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(summary);
      return {lines, body: lines.slice(summary + 1, end + 1)};
    };
    const clickResult = (lines: string[]) => {
      const y = lines.indexOf("NATIVE RESULT");
      expect(y).toBeGreaterThanOrEqual(0);
      expect(h.chat.handleMouse({type: "click", button: "left", x: 4, y, width: 100, height: lines.length,
        screenX: 4, screenY: y, shift: false, alt: false, ctrl: false})?.handled).toBe(true);
    };
    h.appearance({toolOutputSpacing: "inline"});
    const inline = drawBody();
    expect(inline.body).toEqual(["NATIVE CALL", "NATIVE RESULT", "", "MORE OUTPUT"]);
    clickResult(inline.lines);

    h.appearance({toolOutputSpacing: "native"});
    const native = drawBody();
    expect(native.body).toEqual(["", ...inline.body]);
    clickResult(native.lines);
    expect(clicked).toHaveBeenCalledTimes(2);

    h.appearance({toolOutputSpacing: "inline"});
    expect(drawBody().body).toEqual(inline.body);
  });

  it("leaves ordinary actual-tool body rendering unchanged", () => {
    const h = fixture();
    const ordinary = h.tool("read", "ordinary", {path: "/tmp/file.ts"});
    ordinary.updateResult({content: [{type: "text", text: "BODY"}], isError: false}); ordinary.setExpanded(true);
    const expected = ordinary.render(100);
    h.chat.addChild(ordinary); h.render();
    expect(ordinary.render(100).slice(2)).toEqual(expected);
  });

  it.each([false, true])("leaves owned Script output unfilled without removing actual tool backgrounds (error: %s)", isError => {
    const h = fixture({expanded: true});
    h.parent.updateResult({...result([], '{"value":1}'), isError}, false);
    h.render();
    const output = h.targets().find(target => target.label.includes("Script output"))!;
    const body = (output as unknown as {children: Component[]}).children[1]!;
    expect(body.render(100).some(line => /\x1b\[48[;:]/.test(line))).toBe(false);
    expect(body.render(100).map(stripTerminalSequences).map(line => line.trimEnd())).toEqual(["{", '  "value": 1', "}"]);
    expect(h.render()).toContain('"value": 1');
    h.padding(3); h.showImages(false); h.render(); body.invalidate(); h.render();
    const refreshed = body.render(100);
    expect(refreshed.some(line => /\x1b\[48[;:]/.test(line))).toBe(false);
    expect(refreshed.map(stripTerminalSequences).map(line => line.trimEnd())).toEqual(["   {", '     "value": 1', "   }"]);

    body.handleMouse?.({type: "click", button: "left", x: 3, y: 0, width: 100, height: refreshed.length,
      screenX: 3, screenY: 0, shift: false, alt: false, ctrl: false});
    expect(output.expanded).toBe(false);
    expect(h.render()).not.toContain('"value": 1');
    output.setExpanded(true);
    expect(h.render()).toContain('"value": 1');

    const actual = h.tool("plain", "actual", {});
    actual.updateResult({content: [{type: "text", text: "ACTUAL BODY"}], isError}); actual.setExpanded(true);
    expect(actual.render(100).some(line => /\x1b\[48[;:]/.test(line))).toBe(true);
  });

  it("preserves payload blank lines and indentation without adding frame padding", () => {
    const h = fixture({expanded: true});
    h.parent.updateResult(result([], "\n  KEEP\n\nTAIL\n"), false); h.render();
    const output = h.targets().find(target => target.label.includes("Script output"))!;
    const body = (output as unknown as {children: Component[]}).children[1]!;
    expect(body.render(100).map(stripTerminalSequences).map(line => line.trimEnd()))
      .toEqual(["", "  KEEP", "", "TAIL", ""]);
  });

  it.each([false, true])("retains native image spacing without output-frame padding (text: %s)", text => {
    const before = getCapabilities(); setCapabilities({...before, images: "kitty"});
    vi.spyOn(Image.prototype, "render").mockReturnValue(["NATIVE IMAGE"]);
    try {
      const h = fixture({expanded: true});
      const image = png();
      h.parent.updateResult({...result([], text ? "TEXT" : undefined),
        content: [header, ...(text ? [{type: "text" as const, text: "TEXT"}] : []), image]}, false);
      h.render();
      const output = h.targets().find(target => target.label.includes("Script output"))!;
      const body = (output as unknown as {children: Component[]}).children[1] as Component & {readonly children: Component[]};
      const expected = [...(text ? ["TEXT"] : []), "", "NATIVE IMAGE"];
      const lines = () => body.render(100).map(stripTerminalSequences).map(line => line.trimEnd());
      expect(lines()).toEqual(expected);
      expect(body.children.flatMap(child => child.render(100)).map(stripTerminalSequences).map(line => line.trimEnd())).toEqual(expected);
      body.invalidate(); h.render(); expect(lines()).toEqual(expected);
    } finally { setCapabilities(before); }
  });
});

describe("current Codemode parent revisions", () => {
  it("withdraws removed bodies, capabilities and stale controls before another paint", () => {
    let invalidate: (() => void) | undefined;
    const h = fixture({expanded: true, child: {renderResult(_value, _options, _theme, ctx) {
      invalidate = ctx.invalidate; return new Text("RETIRED-BODY", 0, 0);
    }}});
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "OLD-OUTPUT"), false); expect(h.render()).toContain("RETIRED-BODY");
    const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!, facts = binding.facts;
    const proof = facts.matched(facts.records![0]!)!, target = h.targets().find(target => target.label.includes("Read /tmp/file.ts"))!;
    h.parent.updateResult(result([], "CURRENT-OUTPUT"), false);
    const requests = h.requests.mock.calls.length;
    invalidate!(); target.setExpanded(false);
    expect(h.requests).toHaveBeenCalledTimes(requests); expect(h.runtime.input(proof)).toBeUndefined();
    const visible = h.render();
    expect(visible).toContain("CURRENT-OUTPUT"); expect(visible).not.toContain("RETIRED-BODY"); expect(visible).not.toContain("OLD-OUTPUT");
    expect(h.targets().some(target => target.label.includes("Read /tmp/file.ts"))).toBe(false);
    h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "LATE-BODY");
    h.parent.updateResult(result([call("p/1")]), false);
    expect(h.render()).toContain("Detailed result unavailable"); expect(h.render()).not.toContain("LATE-BODY");
  });

  it("keeps the Code activity fold and member bodies independent of progress and completion", () => {
    const presentation = nextPresentation();
    const h = fixture();
    const first = call("p/1"), second = call("p/2", "read", "running");
    const detail = "FIRST-CODE-READ-DETAIL";
    h.start();
    h.nestedStart(first.id, "read", {path: "/first"});
    h.nestedEnd(first.id, "read", detail);
    h.nestedStart(second.id, "read", {path: "/second"});
    h.parent.updateResult(result([first, second]), true);
    h.render();
    const group = h.targets().find(target => target.kind === "group")!;
    const members = () => h.targets().filter(target => target.parent === group);
    expect(group.expanded).toBe(false);
    expect(group.label.trimStart()).toBe("▸ Reading 2 files (1 line from 1 read)");
    expect(members()).toEqual([]);

    group.setExpanded(true);
    const measured = presentation().measureLayout(() => h.render());
    expect(h.render()).toBe(measured);
    const member = members()[0]!;
    member.setExpanded(true);
    expect(h.render()).toContain(detail);
    group.setExpanded(false);
    expect(h.render()).not.toContain(detail);
    expect(members()).toEqual([]);

    group.setExpanded(true); h.render();
    h.nestedEnd(second.id, "read", "SECOND-CODE-READ-DETAIL");
    h.parent.updateResult(result([first, {...second, status: "ok"}]), false);
    expect(h.render()).toContain(detail);
    expect(group.label.trimStart()).toMatch(/^▾ Read (?:2 files|\(2 calls)/);
    expect(group.expanded).toBe(true);
    expect(members()).toContain(member);
  });

  it("creates a lazy child body only from the surviving current receipt", () => {
    const presentation = nextPresentation();
    const h = fixture(); h.start();
    for (const [id, path] of [["p/1", "/first"], ["p/2", "/second"]]) {
      h.nestedStart(id!, "read", {path}); h.nestedEnd(id!, "read", `BODY-${path}`);
    }
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false); h.render();
    h.parent.updateResult(result([call("p/2")]), false); h.render();
    h.targets().find(target => target.label.includes("Read /second"))!.setExpanded(true);
    const measured = presentation().measureLayout(() => h.render());
    const visible = h.render();
    expect(visible).toBe(measured);
    expect(visible).toContain("BODY-/second"); expect(visible).not.toContain("BODY-/first");
    expect(h.targets().some(target => target.label.includes("/first"))).toBe(false);
  });

  it("splits and rejoins Code siblings around a standalone call without losing child disclosure", () => {
    const h = fixture();
    const first = call("p/1"), last = call("p/3");
    h.start();
    h.nestedStart(first.id, "read", {path: "/first"}); h.nestedEnd(first.id, "read", "FIRST BODY");
    h.nestedStart(last.id, "read", {path: "/last"}); h.nestedEnd(last.id, "read", "LAST BODY");

    h.parent.updateResult(result([first, last]), false); h.render();
    const group = h.targets().find(target => target.kind === "group")!;
    group.setExpanded(true); h.render();
    const child = h.targets().find(target => target.label.includes("Read /last"))!;
    child.setExpanded(true);
    expect(h.render()).toContain("LAST BODY");

    h.parent.updateResult(result([first, call("p/2", "bash"), last]), false);
    const split = h.render();
    expect(split).toContain("LAST BODY");
    expect(split).not.toContain("FIRST BODY");
    expect(h.targets().some(target => target.kind === "group")).toBe(false);
    expect(h.targets()).toContain(child);

    h.parent.updateResult(result([first, last]), false);
    expect(h.render()).toContain("LAST BODY");
    expect(h.targets()).not.toContain(group);
    expect(child.parent).toMatchObject({kind: "group", expanded: true});
  });

  it("keeps an unchanged placeholder open without associating it with a replacement", () => {
    const h = fixture();
    const first = {...call("p/?", "read", "cancelled"), args: '{"path":"/first.txt"}'};
    h.parent.updateResult(result([first]), false);
    h.render();
    const child = h.targets().find(target => target.label.includes("/first.txt"))!;
    child.setExpanded(true);
    expect(h.render()).toContain("Detailed result unavailable");
    expect(h.targets()).toContain(child);
    first.args = '{"path":"/second.txt"}';
    h.parent.invalidate();
    expect(h.targets().find(target => target.label.includes("/second.txt"))?.expanded).toBe(false);
    expect(h.targets()).not.toContain(child);
  });

  it("keeps a recorded child's fold through preview changes and reorder without granting a result", () => {
    const h = fixture();
    const read = {...call("p/1"), args: '{"path":"/same.txt"}'};
    const other = call("p/2", "bash");
    h.parent.updateResult(result([read, other]), false);
    h.render();
    const child = () => h.targets().find(target => target.label.includes("/same.txt"))!;
    child().setExpanded(true);

    const revised = {...read, args: '{ "path": "/same.txt" }'};
    h.parent.updateResult(result([revised, other]), false);
    expect(h.render()).toContain("Detailed result unavailable");
    expect(child().expanded).toBe(true);

    h.parent.updateResult(result([other, revised]), false);
    h.render();
    expect(child().expanded).toBe(true);
    expect(h.targets().at(-1)).toBe(child());

    h.parent.updateResult(result([other]), false);
    h.parent.updateResult(result([other, revised]), false);
    h.render();
    expect(child().expanded).toBe(false);
  });

  it("preserves actual native callback pairs and row state when final activities reorder", () => {
    const callRenderer = vi.fn((args: unknown, _theme: unknown, ctx: {state: Record<string, unknown>; toolCallId: string}) => {
      ctx.state.marker ??= `STATE-${ctx.toolCallId}`;
      return new Text(`${ctx.state.marker} ${JSON.stringify(args)}`, 0, 0);
    });
    const resultRenderer = vi.fn((_value: unknown, _options: unknown, _theme: unknown, ctx: {state: Record<string, unknown>}) =>
      new Text(`RESULT-${ctx.state.marker}`, 0, 0));
    const h = fixture({expanded: true, child: {renderCall: callRenderer, renderResult: resultRenderer}});
    h.start();
    for (const id of ["p/1", "p/2"]) { h.nestedStart(id); h.nestedEnd(id); }
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false); h.render();
    const readTargets = () => h.targets().filter(target => target.kind === "item" && target.label.includes("Read /tmp/file.ts"));
    const targets = readTargets();
    expect(targets).toHaveLength(2);
    const states = new Map(callRenderer.mock.calls.map(([, , ctx]) => [ctx.toolCallId, ctx.state]));
    h.parent.updateResult(result([call("p/2"), call("p/1")]), false);
    const visible = h.render();
    expect(visible.indexOf("STATE-p/2")).toBeLessThan(visible.indexOf("STATE-p/1"));
    expect(visible).toContain("RESULT-STATE-p/1");
    expect(visible).toContain("RESULT-STATE-p/2");
    for (const [, , ctx] of callRenderer.mock.calls) expect(ctx.state).toBe(states.get(ctx.toolCallId));
    expect(readTargets().map(target => targets.indexOf(target))).toEqual([1, 0]);
  });

  it("releases old output rows across multi, single, absent and shorter multi output", () => {
    const h = fixture({expanded: true});
    const multi = (values: string[]) => values.map((value, index) => `==> text ${index + 1}/${values.length} <==\n${value}`).join("\n");
    for (const [text, expected, absent] of [
      [multi(["OLD-A", "OLD-B", "OLD-C"]), ["OLD-A", "OLD-B", "OLD-C"], []],
      ["SINGLE", ["SINGLE"], ["OLD-A", "OLD-B", "OLD-C"]],
      [undefined, [], ["SINGLE", "Script output"]],
      [multi(["NEXT-A", "NEXT-B", "NEXT-C"]), ["NEXT-A", "NEXT-B", "NEXT-C"], ["SINGLE"]],
      [multi(["FINAL-A", "FINAL-B"]), ["FINAL-A", "FINAL-B"], ["NEXT-A", "NEXT-B", "NEXT-C", "Output 3/3"]],
    ] as const) {
      h.parent.updateResult(result([], text), false);
      const visible = h.render();
      for (const value of expected) expect(visible).toContain(value);
      for (const value of absent) expect(visible).not.toContain(value);
    }
  });

  it("reconciles settled raw messages after append, including a same-leaf in-place replacement", () => {
    const history = SessionManager.inMemory("/tmp"), renderer = vi.fn(() => new Text("CHILD-RESULT", 0, 0));
    const h = fixture({expanded: true, history, child: {renderResult: renderer}});
    history.appendMessage(assistantCall("p")); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "PROVISIONAL"), false); expect(h.render()).toContain("CHILD-RESULT");
    h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: result([call("p/1")]), isError: false});
    const canonical = {...savedParent([call("p/1")], {complete: true, calls: []}), content: [header, {type: "text" as const, text: "SETTLED"}]};
    h.emit("message_end", {message: canonical});
    expect(h.render()).toContain("PROVISIONAL");
    const entryId = history.appendMessage(canonical);
    h.runtime.historicalParameters(h.parent as unknown as NativeToolComponent, canonical);
    expect(h.render()).toContain("PROVISIONAL");
    h.emit("turn_end", {});
    expect(h.render()).toContain("SETTLED"); expect(h.render()).not.toContain("PROVISIONAL");
    expect(h.render()).toContain("CHILD-RESULT");
    const callbacks = renderer.mock.calls.length;
    h.emit("agent_end", {}); h.render(); expect(renderer).toHaveBeenCalledTimes(callbacks);

    const leaf = history.getLeafId();
    canonical.content = [header, {type: "text", text: "REVISED"}];
    h.emit("message_end", {message: canonical}); h.emit("turn_end", {});
    const revised = h.render();
    expect(revised).toContain("REVISED"); expect(revised).toContain("CHILD-RESULT");
    expect(revised).not.toContain("SETTLED");

    canonical.details.calls = []; canonical.content = [header, {type: "text", text: "REDACTED"}];
    h.emit("message_end", {message: canonical});
    h.emit("agent_end", {});
    expect(history.getLeafId()).toBe(leaf); expect(history.getEntry(entryId)?.type).toBe("message");
    const visible = h.render();
    expect(visible).toContain("REDACTED"); expect(visible).not.toContain("CHILD-RESULT"); expect(visible).not.toContain("REVISED");
  });

  it.each(["session_tree", "session_compact", "recovery"])("withdraws an associated owner when its raw parent becomes ambiguous at %s", event => {
    const history = SessionManager.inMemory("/tmp"), h = fixture({expanded: true, history});
    history.appendMessage(assistantCall("p")); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), false); h.render();
    history.appendMessage(savedParent([call("p/1")], {complete: true, calls: []})); h.emit("turn_end", {}); h.render();
    const facts = h.runtime.bind(h.parent as unknown as NativeToolComponent)!.facts, proof = facts.matched(facts.records![0]!)!;
    history.appendMessage(assistantCall("p"));
    if (event === "recovery") {
      const read = vi.spyOn(history, "getEntry").mockImplementation(() => { throw new Error("unavailable"); });
      h.emit("session_tree", {});
      expect(h.render()).not.toContain("CHILD-RESULT");
      read.mockRestore();
      h.render();
    } else h.emit(event, {});
    expect(h.runtime.input(proof)).toBeUndefined(); expect(h.render()).not.toContain("CHILD-RESULT");
    h.parent.updateResult(result([call("p/1")]), false);
    expect(h.render()).not.toContain("CHILD-RESULT");
  });

  it("does not associate an unrelated restored card by a matching bare parent ID", () => {
    const history = SessionManager.inMemory("/tmp"); history.appendMessage(assistantCall("p"));
    history.appendMessage({...savedParent([], {complete: true, calls: []}), content: [{type: "text", text: "OTHER-SOURCE"}]});
    const h = fixture({expanded: true, history});
    h.parent.updateResult(result([], "SUPPLIED-CARD"), false); h.render(); h.emit("turn_end", {});
    expect(h.render()).toContain("SUPPLIED-CARD"); expect(h.render()).not.toContain("OTHER-SOURCE");
  });

  it("refreshes retained request summaries after an observed same-object final replacement", () => {
    const history = SessionManager.inMemory("/tmp"), read = createReadTool("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "read", description: read.description, parameters: read.parameters}]});
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1")], {complete: true,
      calls: [{id: "p/1", name: "read", arguments: {path: "/before.ts"}, status: "ok"}]});
    const entryId = history.appendMessage(message);
    const h = fixture({expanded: true, history}); h.parent.updateResult(message, false); h.render();
    h.emit("turn_end", {}); expect(h.render()).toContain("Read /before.ts");
    message.nestedCalls.calls[0]!.arguments = {path: "/after.ts"};
    h.emit("message_end", {message}); h.emit("agent_end", {});
    expect(h.render()).toContain("Read /after.ts"); expect(h.render()).not.toContain("Read /before.ts");
    expect(h.render()).toContain("Detailed result unavailable");
    const entry = history.getEntry(entryId);
    if (entry?.type !== "message") throw new Error("Missing saved parent");
    entry.message = {...message, nestedCalls: {complete: true,
      calls: [{id: "p/1", name: "read", arguments: {path: "/new-source.ts"}, status: "ok"}]}};
    h.emit("message_end", {message: entry.message}); h.emit("agent_end", {});
    expect(h.render()).toContain("Read /new-source.ts"); expect(h.render()).not.toContain("Read /after.ts");
  });

  it("waits for the terminal references when the card arrives before the execution ends", async () => {
    const h = fixture({expanded: true, nativeCode: true});
    const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
    await h.run("text('early'); return 1;", native => {
      h.parent.updateResult({...native, isError: false}, false);
      expect(h.render()).not.toContain("Return value");
      expect(h.runtime.peekOutput(binding.facts)).toBeDefined();
    });
    expect(h.render()).toContain("Return value");
    expect(h.runtime.peekOutput(binding.facts)).toBeUndefined();
  });

  it.each(["copy", "nested", "unchanged"] as const)("acknowledges only the adapter's settlement delivery (%s)", change => {
    const history = SessionManager.inMemory("/tmp"), h = fixture({history, expanded: true});
    history.appendMessage(assistantCall("p"));
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    const initial = result([call("p/1")], "PROVISIONAL");
    h.parent.updateResult(initial, false);
    h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: initial, isError: false});
    const canonical = {...savedParent([call("p/1")], {complete: true, calls: []}),
      content: [header, {type: "text" as const, text: "SETTLED"}]};
    h.emit("message_end", {message: canonical});
    history.appendMessage(canonical);
    const actual = h.parent.updateResult;
    const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
    const settled = vi.spyOn(binding, "onSettled");
    const forward = vi.fn<typeof actual>(function(this: typeof h.parent, value, partial) {
      actual.call(this, change === "copy" ? {...value} : value, partial);
      if (change === "nested") actual.call(this, value, partial);
    });
    h.parent.updateResult = forward;
    h.emit("turn_end", {});
    expect(forward).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledTimes(change === "nested" ? 0 : 1);
    expect(h.render()).toContain("SETTLED");
  });

  it.each(["details", "content"] as const)("keeps the output witness while %s is unavailable", async field => {
    const h = fixture({expanded: true, nativeCode: true});
    const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
    const original = h.parent.updateResult;
    let deferred = false;
    h.parent.updateResult = function (value, partial) {
      if (partial) return original.call(this, value, partial);
      // The native renderer already accepted the result. Make just the
      // adapter's observation inconclusive before the wrapper is recorded.
      const delivered = {...value};
      Reflect.set(this, "result", delivered);
      Reflect.set(this, "isPartial", false);
      const originalField = delivered[field];
      Object.defineProperty(delivered, field, {configurable: true, get() { throw new Error("not readable yet"); }});
      binding.observe();
      expect(binding.facts.final).toBe(field === "content");
      expect(binding.current?.output).toBeUndefined();
      expect(h.runtime.peekOutput(binding.facts)).toBeDefined();
      Object.defineProperty(delivered, field, {value: originalField});
      deferred = true;
      original.call(this, {...value}, false);
    };
    await h.run("text('A'); return 2;");
    expect(deferred).toBe(true);
    expect(binding.current?.output?.partition).toBe("observed");
    expect(h.runtime.peekOutput(binding.facts)).toBeUndefined();
    expect(h.render()).toContain("Return value");
  });

  it.each(["child", "arguments", "late child"] as const)("publishes a final result through a concurrent %s input", change => {
    const h = fixture({expanded: true});
    h.start(); h.nestedStart("p/1");
    const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
    const last = result([call("p/1")], "FINAL");
    if (change === "late child") h.emit("tool_execution_end", {
      toolCallId: "p", toolName: "codemode", result: last, isError: false,
    });
    const changed = vi.spyOn(binding, "onChange");
    const summary = vi.spyOn(binding, "onSummaryChange");
    Reflect.set(h.parent, "isPartial", false);
    Reflect.set(h.parent, "result", last);
    let reads = 0;
    Object.defineProperty(last, "details", {get() {
      if (!reads++) {
        if (change === "arguments") h.parent.updateArgs({code: "updated"});
        else h.nestedEnd("p/1");
      }
      return {calls: [call("p/1")]};
    }});
    binding.observe();
    expect(binding.current?.final).toBe(true);
    expect(changed).toHaveBeenCalled();
    expect(summary).toHaveBeenCalled();
    expect(Boolean(binding.current?.children?.[0]?.body)).toBe(change === "child");
    expect(h.render()).toContain("FINAL");
  });

  it.each(["content", "details", "clone", "recording copy", "unreadable replacement", "second settlement"] as const)(
    "checks the terminal references, not the previous card: %s", async variant => {
      const code = "text('first'); return 2;";
      const history = SessionManager.inMemory("/tmp");
      history.appendMessage({...assistantCall("p"), content: [{type: "toolCall", id: "p", name: "codemode", arguments: {code}}]});
      const h = fixture({expanded: true, history, nativeCode: true});
      const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
      const original = h.parent.updateResult;
      h.parent.updateResult = function(value, partial) {
        if (partial) return original.call(this, value, partial);
        const copy = structuredClone(value);
        if (variant === "content" || variant === "details") {
          Object.defineProperty(copy, variant, {get() { throw new Error("unreadable"); }});
        }
        Reflect.set(this, "result", copy);
        Reflect.set(this, "isPartial", false);
        binding.observe();
      };
      const native = await h.run(code);
      h.parent.updateResult = original;
      expect(binding.current?.output?.partition).not.toBe("observed");
      expect(h.runtime.peekOutput(binding.facts)).toBeDefined();
      if (variant === "clone") expect(h.render()).not.toContain("Return value");
      const conflict = variant === "unreadable replacement";
      const stored = variant === "recording copy" || conflict ? structuredClone(native) : native;
      const record = {...savedParent([], {complete: true, calls: []}), content: stored.content,
        details: stored.details as ReturnType<typeof savedParent>["details"]};
      history.appendMessage(record);
      if (conflict) {
        Reflect.set(h.parent, "result", record);
        Object.defineProperty(record, "content", {configurable: true, get() { throw new Error("unreadable"); }});
      }
      if (variant === "second settlement") {
        vi.spyOn(h.runtime, "branch").mockReturnValueOnce(undefined);
        h.emit("turn_end", {});
        expect(h.runtime.peekOutput(binding.facts)).toBeDefined();
        h.emit("agent_end", {});
      } else h.emit("turn_end", {});
      expect(!!h.runtime.peekOutput(binding.facts)).toBe(false);
      if (conflict) {
        Object.defineProperty(record, "content", {value: native.content});
        Object.assign(record, {details: native.details});
      }
      expect(h.render().includes("Return value")).toBe(variant !== "recording copy" && !conflict);
    });

  it.each(["running", "menu", "missing", "placeholder", "delivery", "unreadable"])(
    "uses newly verified children on the first read after %s", variant => {
      const states = new Set<Record<string, unknown>>();
      const h = fixture({expanded: true, child: {renderResult(value, _options, _theme, ctx) {
        states.add(ctx.state);
        const block = value.content[0];
        return new Text(block?.type === "text" ? block.text : "", 0, 0);
      }}});
      h.start(); h.nestedStart("p/1", "read", {path: "/only.ts"});
      const record = call(variant === "placeholder" ? "p/?" : "p/1", "read", "running");
      const list = variant === "missing" ? [] : [record];
      const reply = result(list);
      h.parent.updateResult(reply, true);
      h.nestedEnd("p/1", "read", "CHILD-REPORT");
      const initial = h.render();
      if (variant !== "missing" && variant !== "placeholder") expect(initial).toContain("CHILD-REPORT");
      if (variant === "missing") list.push(call("p/1"));
      else { record.status = "ok"; record.id = "p/1"; }
      h.parent.invalidate();
      if (variant === "menu") expect(h.targets().map(row => row.label).join(" ")).toContain("/only.ts");
      if (variant === "delivery") h.parent.updateResult(reply, true);
      if (variant === "unreadable") {
        const details = reply.details;
        Object.defineProperty(reply, "details", {configurable: true, get() { throw new Error("unreadable"); }});
        h.runtime.bind(h.parent as unknown as NativeToolComponent)!.observe();
        Object.defineProperty(reply, "details", {value: details});
      }
      const first = h.render();
      expect(first).toContain("CHILD-REPORT");
      expect(first).toContain("/only.ts");
      expect(first).toBe(h.render());
      expect(states.size).toBe(1);
    });

  it.each([true, false])("uses a compatible native result without losing the receipt (error: %s)", isError => {
    const h = fixture({expanded: true});
    h.start(); h.nestedStart("p/1");
    h.emit("tool_execution_end", {toolCallId: "p/1", parentToolCallId: "p", toolName: "read", isError,
      result: {content: [{type: "text", text: "VERIFIED"}]}});
    const row = call("p/1");
    h.parent.updateResult(result([row]), false);
    for (const status of ["ok", "error", "cancelled", "ok", "error"]) {
      row.status = status;
      h.parent.invalidate();
      expect(h.render().includes("VERIFIED"), status).toBe((status !== "ok") === isError);
    }
  });


  it("preserves validated observed output labels when the final message only wraps the same content", async () => {
    const history = SessionManager.inMemory("/tmp"), h = fixture({expanded: true, nativeCode: true, history});
    history.appendMessage(assistantCall("p"));
    const native = await h.run('text({value: 1}); return 2;');
    expect(h.render()).toContain("Return value");
    history.appendMessage({...savedParent([], {complete: true, calls: []}), content: native.content});
    h.emit("turn_end", {});
    expect(h.render()).toContain("Return value"); expect(h.render()).toContain("Text 1");
    h.parent.updateResult(result([], "REPLACED"), false);
    expect(h.render()).not.toContain("Return value"); expect(h.render()).toContain("REPLACED");
  });
});

describe("retained Codemode request summaries", () => {
  it("refreshes a recorded request even when the parent ID was used in another turn", () => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage(assistantCall("p"));
    history.appendMessage(savedParent([], {complete: true, calls: []}));
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "operation", description: "", parameters: createReadTool("/tmp").parameters}]});
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1", "operation")], {complete: true,
      calls: [{id: "p/1", name: "operation", arguments: {path: "/before.ts"}, status: "ok"}]});
    history.appendMessage(message);
    const h = fixture({history});
    h.parent.updateResult(message, false);
    expect(h.render()).toContain("Read /before.ts");

    message.nestedCalls.calls[0]!.arguments = {path: "/after.ts"};
    h.emit("message_end", {message});
    h.emit("agent_end", {});
    expect(h.render()).toContain("Read /after.ts");
    expect(h.render()).not.toContain("/before.ts");
  });

  it("withholds flat detail on a failed publication and restores the same fold on the next draw", () => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1")], {complete: true,
      calls: [{id: "p/1", name: "read", arguments: {path: "/sample.ts"}, status: "ok"}]});
    history.appendMessage(message);
    const h = fixture({history, layout: "flat"});
    h.parent.updateArgs({code: "return 1"});
    h.parent.updateResult(message, false);
    h.emit("turn_end", {});
    h.targets().find(row => row.label.includes("Read /sample.ts"))!.setExpanded(false);
    expect(h.render()).toContain("▸ Read /sample.ts");

    h.emit("turn_end", {});
    const read = vi.spyOn(history, "getEntry").mockImplementation(() => { throw new Error("unavailable"); });
    h.parent.invalidate();
    const failed = h.render();
    expect(failed).toContain("ORIGINAL-AGGREGATE");
    expect(failed).not.toContain("Read /sample.ts");
    h.requests.mockClear();
    h.render();
    expect(h.requests).not.toHaveBeenCalled();

    read.mockRestore();
    h.parent.invalidate();
    expect(h.render()).toContain("▸ Read /sample.ts");
  });

  it.each(["mode", "history"] as const)("retries the initial declaration after missing %s without another turn", missing => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "operation", description: "", parameters: createReadTool("/tmp").parameters}]});
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1", "operation")], {complete: true,
      calls: [{id: "p/1", name: "operation", arguments: {path: "/sample.ts"}, status: "ok"}]});
    history.appendMessage(message);

    const h = fixture({history});
    const read = vi.spyOn(history, "getEntry");
    if (missing === "history") read.mockImplementation(() => { throw new Error("unavailable"); });
    else h.runtime.captureMode(undefined);
    h.parent.updateResult(message, false);
    expect(h.render()).not.toContain("Read /sample.ts");

    read.mockRestore();
    if (missing === "mode") h.runtime.captureMode(h.mode);
    expect(h.render()).toContain("Read /sample.ts");
  });

  it.each([
    ["items", "in place"], ["items", "replacement"], ["flat", "replacement"],
  ] as const)("refreshes the settled request after a failed recheck: %s, %s", (layout, change) => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1")], {complete: true,
      calls: [{id: "p/1", name: "read", arguments: {path: "/old.ts"}, status: "ok"}]});
    const entry = history.getEntry(history.appendMessage(message));
    if (entry?.type !== "message") throw new Error("Missing saved parent");
    const h = fixture({history, layout});
    const parent = h.parent as unknown as NativeToolComponent;
    h.parent.updateArgs({code: "return 1"});
    h.parent.updateResult(message, false);
    h.emit("turn_end", {});
    expect(h.render()).toContain("Read /old.ts");

    const read = vi.spyOn(history, "getEntry").mockImplementation(() => { throw new Error("unavailable"); });
    const revised = change === "in place" ? message : {...message, nestedCalls: structuredClone(message.nestedCalls)};
    revised.nestedCalls.calls[0]!.arguments = {path: "/new.ts"};
    entry.message = revised;
    h.emit("session_tree", {});
    expect(h.render()).not.toContain("Read /old.ts");
    read.mockRestore();
    expect(h.render()).toContain("Read /new.ts");
    expect(parent.result).toBe(message);

    h.emit("agent_end", {});
    expect(parent.result).toBe(revised);
  });

  it("falls back on an unreadable branch before the first settlement, then recovers the card", () => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1")], {complete: true, calls: []});
    history.appendMessage(message);
    const h = fixture({history, expanded: true});
    h.parent.updateResult(message, false);
    expect(h.render()).toContain("Detailed result unavailable");

    const read = vi.spyOn(history, "getEntry").mockImplementation(() => { throw new Error("unavailable"); });
    h.emit("session_tree", {});
    expect(h.render()).toContain("ORIGINAL-AGGREGATE");
    expect(h.render()).not.toContain("Detailed result unavailable");
    read.mockRestore();
    h.emit("turn_end", {});
    expect(h.render()).toContain("Detailed result unavailable");
  });

  it.each(["flat", "items"] as const)("rechecks the current occurrence before and after settlement in %s", layout => {
    const history = SessionManager.inMemory("/tmp");
    const schema = {name: "operation", description: "", parameters: createReadTool("/tmp").parameters};
    const update = {role: "system" as const, content: "", timestamp: 0, toolsAdded: [schema]};
    history.appendMessage(update);
    history.appendMessage(assistantCall("p"));
    const first = savedParent([call("p/1", "operation")], {complete: true, calls: [
      {id: "p/1", name: "operation", arguments: {path: "/kept.ts", limit: 2}, status: "ok"},
    ]});
    const h = fixture({history, layout});
    const parent = h.parent as unknown as NativeToolComponent;
    h.parent.updateArgs({code: "return 1"});
    h.parent.updateResult(first, false);
    expect(h.render()).not.toContain("Read /kept.ts");
    history.appendMessage(first);
    expect(h.runtime.historicalParameters(parent, first)?.get("operation")).toEqual(schema.parameters);
    h.emit("turn_end", {});
    expect(h.render()).toContain("Read /kept.ts");

    const read = vi.spyOn(history, "getEntry").mockImplementation(() => { throw new Error("temporarily unreadable"); });
    h.emit("session_tree", {});
    expect(h.render()).not.toContain("Read /kept.ts");
    read.mockRestore();
    h.emit("agent_end", {});
    expect(h.render()).toContain("Read /kept.ts");

    update.toolsAdded = [];
    h.emit("session_compact", {});
    expect(h.render()).not.toContain("Read /kept.ts");
    update.toolsAdded = [schema];
    h.emit("session_tree", {});
    expect(h.render()).toContain("Read /kept.ts");

    history.appendMessage({...first});
    expect(h.runtime.historicalParameters(parent, first)).toBeNull();
    h.emit("agent_end", {});
    expect(h.render()).not.toContain("Read /kept.ts");
  });

  it("settles a native owner without a schema reader and drops branch access on shutdown", () => {
    const history = SessionManager.inMemory("/tmp"), h = fixture({history});
    history.appendMessage(assistantCall("p"));
    h.start();
    h.parent.updateResult(result([], "BEFORE"), false);
    h.runtime.captureMode(undefined);
    const stored = savedParent([], {complete: true, calls: []});
    history.appendMessage(stored);
    h.emit("turn_end", {});
    expect((h.parent as unknown as NativeToolComponent).result).toBe(stored);
    const observed = h.runtime.branch()!;
    expect(observed.parent("p")?.message).toBe(stored);
    h.runtime.shutdown();
    expect(observed.parent("p")).toBeUndefined();
    expect(h.runtime.branch()).toBeUndefined();
  });

  it("settles a text turn without revisiting the history behind a mounted Code card", () => {
    const history = SessionManager.inMemory("/tmp");
    const prefix = new Set(Array.from({length: 48}, () => history.appendCustomEntry("padding", {})));
    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1")], {complete: true,
      calls: [{id: "p/1", name: "read", arguments: {path: "/kept.ts"}, status: "ok"}]});
    history.appendMessage(message);
    const h = fixture({history, layout: "flat"});
    h.parent.updateArgs({code: "return 1"});
    h.parent.updateResult(message, false);
    expect(h.render()).toContain("Read /kept.ts");
    h.emit("turn_end", {});

    const entries = vi.spyOn(history, "getEntry"), branches = vi.spyOn(history, "getBranch");
    history.appendMessage({role: "user", content: "hello", timestamp: 1});
    history.appendMessage({...assistantCall("text"), content: [{type: "text", text: "hi"}]});
    h.emit("turn_end", {});
    h.emit("agent_end", {});
    expect(h.render()).toContain("Read /kept.ts");
    expect(entries.mock.calls.some(([id]) => prefix.has(id))).toBe(false);
    expect(branches).not.toHaveBeenCalled();
  });

  it("rejects the old result even when it is queried before its same-position replacement", () => {
    const history = SessionManager.inMemory("/tmp"), schema = createReadTool("/tmp").parameters;
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "operation", description: "", parameters: schema}]});
    history.appendMessage(assistantCall("p"));
    const first = savedParent([], {complete: true, calls: []});
    const entry = history.getEntry(history.appendMessage(first));
    if (entry?.type !== "message") throw new Error("Expected a saved result");
    history.appendCustomEntry("later", {});
    const h = fixture({history});
    const read = (source: object) => h.runtime.historicalParameters(h.parent as unknown as NativeToolComponent, source)?.get("operation");
    expect(read(first)).toEqual(schema);
    const replacement = {...first};
    entry.message = replacement;
    expect(read(first)).toBeUndefined();
    expect(read(replacement)).toEqual(schema);
  });

  it("uses the file and Bash rules for adjacent Code calls with the same recognized evidence", () => {
    const grouping = groupingPolicy({...defaultSettings().grouping,
      rules: [{matchAny: {operations: ["file-change"]}}, {matchAny: {tools: ["bash"]}, heading: {completed: "Checked"}}]});
    const h = fixture({grouping});
    h.definitions.set("write", createWriteTool("/tmp"));
    h.definitions.set("apply_patch", { name: "apply_patch",
      parameters: {type: "object", properties: {input: {type: "string"}}, required: ["input"]} });
    const calls = [
      {name: "write", args: {path: "a.txt", content: "text"}},
      {name: "apply_patch", args: {input: "*** Begin Patch\n*** Add File: b.txt\n+text\n*** End Patch"}},
      {name: "bash", args: {command: "printf a > a.txt"}},
      {name: "bash", args: {command: "printf b > b.txt"}},
    ];
    h.start();
    const records = calls.map(({name, args}, index) => {
      const id = `p/${index + 1}`;
      h.nestedStart(id, name, args);
      h.nestedEnd(id, name);
      return {...call(id, name), args: JSON.stringify(args)};
    });
    h.parent.updateResult(result(records), false);
    const labels = h.render();
    expect(labels).toContain("Wrote a.txt · Edited b.txt (requested +1 -0)");
    expect(labels).toContain("Checked · Ran 2 commands");
    expect(h.targets().filter(target => target.kind === "group")).toHaveLength(2);
  });

  it("matches a name-only Code record without labeling it as a recognized change", () => {
    const grouping = groupingPolicy({...defaultSettings().grouping, style: "rules-only", rules: [
      {matchAny: {operations: ["file-change"]}}, {matchAny: {tools: ["write"]}},
    ]});
    const history = SessionManager.inMemory("/tmp");
    const records = [call("p/1", "write"), call("p/2", "write")];
    const saved = savedParent(records, {complete: true, calls: records.map(({id, name}) => ({
      id, name, status: "ok", arguments: {path: "a.txt", content: "contents"},
    }))});
    history.appendMessage(assistantCall("p"));
    history.appendMessage(saved);
    const h = fixture({grouping, history});
    h.definitions.set("write", createWriteTool("/tmp"));
    h.parent.updateResult(saved, false);
    const screen = h.render();
    expect(screen).toContain("▸ 2 tool calls");
    expect(screen).not.toContain("Wrote ");
    expect(h.targets().filter(target => target.kind === "group")).toHaveLength(1);
  });

  it("keeps the failure label visible beside a clipped heading in indented Code groups", () => {
    const completed = "결과 확인 ".repeat(6).trim();
    const grouping = groupingPolicy({...defaultSettings().grouping, rules: [
      {matchAny: {tools: ["bash", "read"]}, heading: {completed}},
    ]});
    const h = fixture({grouping, layout: "items"});
    const read = {...call("p/1", "read"), args: '{"path":"fixture.txt"}'};
    h.parent.updateResult(result([read, call("p/2", "bash", "error")]), false);

    const render = (width: number) => h.chat.render(width).map(stripTerminalSequences)
      .find(line => /^ +[▸▾] 결과/.test(line))!;
    const narrow = render(60);
    expect(narrow).toMatch(/… · Read fixture\.txt · 1 other tool call — 1 failed$/);
    expect(visibleWidth(narrow)).toBeLessThanOrEqual(60);
    expect(render(120)).toContain(`${completed} · Read fixture.txt · 1 other tool call — 1 failed`);
  });

  it("revises Read rows and their group when a measured call gives way to a retained request", () => {
    const renderResult = vi.fn(() => new Text("SELECTED READ BODY", 0, 0));
    const h = fixture({expanded: true, layout: "flat", child: {renderResult}, cwd: "/tmp/executed"});
    h.start();
    h.nestedStart("p/1", "read", {path: "same"});
    h.nestedEnd("p/1", "read", "");
    const measured = {...call("p/1"), args: '{"path":"same"}'};
    const other = {...call("p/2"), args: '{"path":"/tmp/executed/same"}'};
    h.parent.updateResult(result([measured, other]), false);
    expect(h.render()).toContain("Read same (0 lines from 1 read)");
    expect(h.render()).toContain("Read same (0 lines");
    expect(h.render()).toContain("SELECTED READ BODY");

    const retained = {...call("p/3"), args: '{"path":"same","limit":2}'};
    h.parent.updateResult(savedParent([retained, {...other, args: '{"path":"/tmp/same"}'}], {
      complete: true, calls: [{id: "p/3", name: "read", arguments: {path: "same", limit: 2}, status: "ok"}],
    }), false);
    const revised = h.render();
    expect(revised).toContain("Read (2 calls)");
    expect(revised).toContain("Read same (requested lines 1–2)");
    expect(revised).not.toContain("0 lines");
    expect(revised).not.toContain("SELECTED READ BODY");
  });

  it.each(["retained", "preview"])("ignores raw purpose fields without acquired child intent: %s", source => {
    const h = fixture({layout: "flat"});
    const args = {path: "/intent.ts", displaySummary: "HIDDEN_REQUEST_PURPOSE"};
    const records = [{...call("p/1"), args: JSON.stringify(args)}];
    const message = source === "retained" ? savedParent(records, {
      complete: true, calls: [{id: "p/1", name: "read", arguments: args, status: "ok"}],
    }) : result(records);
    h.parent.updateResult(message, false); h.render();
    const label = h.targets().find(target => target.label.includes("Read /intent.ts"))!.label;
    expect(label).not.toContain("HIDDEN_REQUEST_PURPOSE");
  });

  it("uses independently retained requests even for an incomplete inventory, without inventing bodies or measured totals", () => {
    const h = fixture({expanded: true, layout: "flat"});
    const message = savedParent([{...call("p/1"), args: '{"path":"/preview.ts","limit":1}'}], {
      complete: false, calls: [{id: "p/1", name: "read", arguments: {path: "/saved.ts", offset: 4, limit: 2}, status: "ok"}],
    });
    h.parent.updateResult(message, false); h.render();
    const label = h.targets().find(target => target.label.includes("/saved.ts"))!.label;
    expect(label).toContain("Read /saved.ts (requested lines 4–5)");
    expect(label).not.toContain("/preview.ts"); expect(label).not.toContain("(0 lines)");
    expect(h.render()).toContain("Detailed result unavailable"); expect(h.genericResult).not.toHaveBeenCalled();
  });

  it.each(["duplicate", "wrong name", "invalid arguments", "present undefined"])("does not backfill a conflicting retained source from an older preview: %s", variant => {
    const h = fixture({layout: "flat"});
    const entry = {id: "p/1", name: "read", arguments: {path: "/saved.ts"}, status: "ok" as const};
    if (variant === "wrong name") entry.name = "bash";
    if (variant === "invalid arguments") Object.defineProperty(entry, "arguments", {value: null});
    if (variant === "present undefined") Object.defineProperty(entry, "arguments", {value: undefined});
    const message = savedParent([{...call("p/1"), args: '{"path":"/preview.ts","limit":2}'}], {
      complete: true, calls: variant === "duplicate" ? [entry, {...entry}] : [entry],
    });
    h.parent.updateResult(message, false); h.render();
    const label = h.targets().find(target => target.label.includes("/preview.ts"))!.label;
    expect(label).not.toContain("Read /preview.ts"); expect(label).not.toContain("requested");
    expect(h.targets()).toHaveLength(3);
  });

  it.each([false, true])("uses complete preview fields only for an identified Read (declared: %s)", declared => {
    const history = SessionManager.inMemory("/tmp");
    if (declared) history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "read", description: "Read", parameters: createReadTool("/tmp").parameters}]});
    history.appendMessage(assistantCall("p"));
    const message = savedParent([{...call("p/1"), args: '{"path":"/preview.ts","offset":7,"limit":2,"extra":tru...'}], {
      complete: false, calls: [{id: "p/1", name: "read", argumentsBytes: 90_000, status: "ok"}],
    });
    history.appendMessage(message);
    const h = fixture({history, layout: "items"});
    h.parent.updateResult(message, false);
    const screen = h.render();
    if (declared) expect(screen).toContain("Read /preview.ts (requested lines 7–8)");
    else {
      expect(screen).toContain("▸ read");
      expect(screen).not.toMatch(/Read \/preview|requested lines/);
    }
  });

  const patchTool = "apply_patch";
  const patchSchema = {type: "object", properties: {input: {type: "string"}}, required: ["input"]};
  const patchArgs = (path: string) => ({input: `*** Begin Patch\n*** Add File: ${path}.txt\n+${path}-line\n*** End Patch`});

  it.each(["items", "flat"] as const)("checks the selected patch source across different recorder and preview orders (%s)", layout => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: patchTool, description: "Edit", parameters: patchSchema}]});
    history.appendMessage(assistantCall("p"));
    const retained = {id: "p/1", name: patchTool, status: "ok" as const, arguments: patchArgs("retained")};
    const preview = JSON.stringify(patchArgs("preview"));
    const omitted = {id: "p/2", name: patchTool, status: "ok" as const, argumentsBytes: Buffer.byteLength(preview)};
    const slot = {...call(omitted.id, patchTool), args: preview};
    const other = {...call(retained.id, patchTool), args: JSON.stringify(patchArgs("unused"))};
    const message = savedParent([slot, other], {complete: false, calls: [retained, omitted]});
    history.appendMessage(message);
    const bold = vi.fn((text: string) => text);
    const h = fixture({history, layout, expanded: true, theme: {bold, fg: (_, text) => text}});
    h.parent.updateArgs({code: "return 1"}); h.parent.updateResult(message, false);
    const initial = h.render();
    const additions = initial.split("\n").map(line => line.trim()).filter(line => line.startsWith("Add "));
    expect(additions).toEqual(layout === "items" ? ["Add preview.txt", "Add retained.txt"] : ["Add retained.txt", "Add preview.txt"]);
    expect(initial.match(/Requested changes/g)).toHaveLength(2);
    expect(bold).toHaveBeenCalledWith("Add preview.txt");
    bold.mockClear();
    expect(h.render()).toBe(initial);
    expect(bold).not.toHaveBeenCalledWith("Add preview.txt");

    const unused = other.args;
    slot.args = "{}";
    Object.defineProperty(other, "args", {get() { throw new Error("unreadable preview"); }, configurable: true});
    h.parent.invalidate();
    const changed = h.render();
    Object.defineProperty(other, "args", {value: unused, writable: true});
    expect(changed).not.toContain("+unused-line");
    expect(changed).not.toContain("+preview-line");
    expect(changed).toContain("Add retained.txt");
    expect(changed.match(/Status: ok/g)).toHaveLength(2);
    slot.args = preview;
    h.parent.invalidate();
    expect(h.render()).toBe(initial);

    Object.assign(omitted, {arguments: null});
    h.parent.invalidate();
    expect(h.render()).not.toContain("Add preview.txt");
    Reflect.deleteProperty(omitted, "arguments");
    h.parent.invalidate();
    expect(h.render()).toBe(initial);
  });

  function livePatch(layout: "items" | "flat", recorded: "retained" | "omitted", history = SessionManager.inMemory("/tmp"),
    childResult: unknown = {get content() { return []; }}) {
    const h = fixture({history, layout, expanded: true});
    h.definitions.set(patchTool, {name: patchTool, parameters: patchSchema});
    history.appendMessage(assistantCall("p")); h.parent.updateArgs({code: "return 1"});
    const args = patchArgs("live");
    h.start(); h.nestedStart("p/1", patchTool, args);
    h.emit("tool_execution_end", {toolCallId: "p/1", parentToolCallId: "p", toolName: patchTool, result: childResult, isError: false});
    const slot = {...call("p/1", patchTool), args: JSON.stringify(patchArgs("unused"))};
    const row = {id: "p/1", name: patchTool, status: "ok" as const, ...(recorded === "retained" ? {arguments: args}
      : {argumentsBytes: Buffer.byteLength(JSON.stringify(args))})};
    const message = savedParent([slot], {complete: recorded === "retained", calls: [row]});
    finishNativeRecording(h, history, message);
    return {h, message, row, slot};
  }

  it.each(["items", "flat"] as const)("checks a live patch independently of its unused preview (%s)", layout => {
    const {h, row, slot} = livePatch(layout, "omitted");

    const initial = h.render();
    expect(initial.includes("Ran code")).toBe(layout === "items");
    expect(initial).toContain("Add live.txt");
    slot.args = "{}";
    h.parent.invalidate();
    expect(h.render()).toContain("Add live.txt");
    Object.assign(row, {arguments: patchArgs("different")});
    h.parent.invalidate();
    expect(h.render()).not.toContain("Add live.txt");
  });

  it.each(["items", "flat"] as const)("preserves the diff, preview and status after both renderers fail (%s)", layout => {
    const {h, row, slot} = livePatch(layout, "retained", SessionManager.inMemory("/tmp"),
      {content: [{type: "text", text: "ORIGINAL RESULT"}]});
    h.definitions.get(patchTool)!.renderResult = () => new Text("SELECTED RESULT", 0, 0);
    const original = {durationMs: 17, error: "RECORDED NOTE"};
    Object.assign(slot, original, {cost: 0.01});
    Object.assign(row, original);
    const render = ToolExecutionComponent.prototype.render;
    const fail = vi.fn((): never => { throw Error("renderer failed"); });
    vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function(this: ToolExecutionComponent, width) {
      return Reflect.get(this, "toolCallId") === slot.id ? fail() : render.call(this, width);
    });
    const first = h.render();
    expect(first).toContain("Arguments preview:");
    expect(first).toContain("Requested changes");
    expect(first).toContain("Add live.txt");
    expect(h.render()).toBe(first);
    expect(first).toContain("Status: ok");
    expect(first).toContain("Recorded duration: 17 ms");
    expect(first).toContain("RECORDED NOTE");
    expect(first.includes("Cost: $0.01")).toBe(layout === "items");
    expect(first).not.toMatch(/ORIGINAL RESULT|SELECTED RESULT/);
    expect(fail).toHaveBeenCalledTimes(2);
  });

  it("uses a replacement delivery’s own Flat preview without borrowing the old live request", () => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: patchTool, description: "Edit", parameters: patchSchema}]});
    const {h, message} = livePatch("flat", "omitted", history);
    expect(h.render()).toContain("Add live.txt");
    const entry = history.getBranch().find(item => item.type === "message" && item.message.role === "toolResult");
    if (entry?.type !== "message") throw Error("Missing saved parent");
    const replacement = structuredClone(message);
    replacement.details.calls[0]!.args = JSON.stringify(patchArgs("next"));
    entry.message = replacement;
    h.emit("agent_end", {});
    const visible = h.render();
    expect(visible).toContain("Add next.txt");
    expect(visible).not.toContain("Add live.txt");
  });

  it.each(["items", "flat"] as const)("repaints a retained Edit request in %s without resetting disclosure", layout => {
    let added = "first", weight = "old";
    const h = fixture({expanded: true, layout, theme: {
      bold: text => weight + ":" + text,
      fg: (kind, text) => kind === "toolDiffAdded" ? added + ":" + text : text,
    }});
    const name = "fixture_patch";
    h.definitions.set(name, {...h.definitions.get("codemode")!, name,
      parameters: {type: "object", properties: {input: {type: "string"}}, required: ["input"]}});
    h.start();
    const args = JSON.stringify({input: "*** Begin Patch\n*** Add File: new.txt\n+line\n*** End Patch"});
    h.parent.updateResult(result([{...call("p/1", name), args}]), false);
    const paint = (width: number) => h.chat.render(width).join("\n");
    expect(paint(100)).toContain("first:+line");
    const item = h.targets().find(row => row.label.includes("Edited new.txt")) as Component | undefined;
    added = "second";
    expect(item?.render(100).join("\n")).toContain("second:+line");
    expect(paint(100)).toContain("second:+line");
    weight = "new";
    expect(paint(110)).toContain("new:Requested changes");
    const lines = h.chat.render(110);
    expect(lines.join("\n")).toContain("new:Add new.txt");
    const y = lines.findIndex(line => line.includes("Edited new.txt"));
    added = "third";
    expect(h.chat.handleMouse({type: "click", button: "left", x: 4, y, width: 110, height: lines.length,
      screenX: 4, screenY: y, shift: false, alt: false, ctrl: false})?.handled).toBe(true);
    expect(paint(110)).not.toContain("Requested changes");
  });

  it("requires a complete patch request before displaying requested counts in a row or group", () => {
    const name = "fixture_patch";
    const h = fixture({expanded: true, layout: "flat", rules: {[name]: "mutation"}});
    h.definitions.set(name, {...h.definitions.get("codemode")!, name,
      parameters: {type: "object", properties: {input: {type: "string"}}, required: ["input"]}});
    h.start();
    const full = JSON.stringify({input: "*** Begin Patch\n*** Add File: new.txt\n+line\n*** End Patch"});
    const delivery = (args: string) => result(["p/1", "p/2"].map(id => ({...call(id, name), args})));
    h.parent.updateResult(delivery(full.slice(0, -1) + ",..."), false);
    expect(h.render()).toContain("2 tool calls");
    expect(h.render()).not.toContain("requested");

    h.parent.updateResult(delivery(full), false);
    expect(h.render()).toContain("Edited (2 calls; requested +2 -0)");
    const group = h.targets().find(target => target.kind === "group")!;
    group.setExpanded(true);
    const screen = h.render();
    expect(screen).toContain("Edited new.txt (requested +1 -0)");
    expect(screen).not.toContain("Edited (2 calls; +2");
  });

  it("keeps native activity cancellation and final unknown completion independent of retained status vocabulary", () => {
    const h = fixture({expanded: true});
    h.parent.updateResult(savedParent([call("p/1", "read", "running"), call("p/2", "read", "cancelled")], {
      complete: false, calls: [
        {id: "p/1", name: "read", arguments: {path: "/same.ts"}, status: "ok"},
        {id: "p/2", name: "read", arguments: {path: "/same.ts"}, status: "unfinished"},
      ],
    }), false); h.render();
    const group = h.targets().find(target => target.kind === "group")!;
    const members = h.targets().filter(target => target.parent === group);
    expect(members.map(target => target.label)).toEqual(Array(2).fill(expect.stringContaining("Read /same.ts")));
    expect(group.label).toMatch(/Read \/same\.ts$/);
    for (const target of members) target.setExpanded(true);
    expect(h.render()).toContain("Completion: unknown");
    expect(h.render()).toContain("Status: cancelled");
    group.setExpanded(false); h.render(); expect(group.expanded).toBe(false);
    expect(h.render()).not.toContain("1 running");
  });

  it.each(["declaration update", "duplicate declaration", "duplicate result"])("does not borrow an ambiguous declaration: %s", variant => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "operation", description: "", parameters: createReadTool("/tmp").parameters}]});
    const assistant = assistantCall("p");
    if (variant === "duplicate declaration") assistant.content.push(...assistantCall("p").content);
    history.appendMessage(assistant);
    if (variant === "declaration update") history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "operation", description: "", parameters: createWriteTool("/tmp").parameters}]});
    const message = savedParent([call("p/1", "operation")], {
      complete: true, calls: [{id: "p/1", name: "operation", arguments: {path: "/ambiguous.ts", limit: 2}, status: "ok"}],
    });
    history.appendMessage(message);
    if (variant === "duplicate result") history.appendMessage({...message});
    const h = fixture({history, layout: "flat"}); h.parent.updateResult(message, false); h.render();
    expect(h.targets().some(target => /(?:Read|Write) \/ambiguous\.ts/.test(target.label))).toBe(false);
    expect(h.targets().some(target => target.label.includes("operation"))).toBe(true);
  });

  it("does not rescan the branch per flat child when a later assistant precedes the result", () => {
    function branchReads(count: number) {
      const history = SessionManager.inMemory("/tmp");
      history.appendMessage({role: "system", content: "", timestamp: 0,
        toolsAdded: [{name: "operation", description: "", parameters: createReadTool("/tmp").parameters}]});
      history.appendMessage(assistantCall("p"));
      history.appendMessage({...assistantCall("later"), stopReason: "stop", content: [{type: "text", text: "later"}]});
      const calls = Array.from({length: count}, (_, i) => ({
        id: "p/" + (i + 1), name: "operation", status: "ok" as const, arguments: {path: "/file.ts", limit: 2},
      }));
      const message = savedParent(calls.map(child => call(child.id, child.name)), {complete: true, calls});
      history.appendMessage(message);

      const h = fixture({history, layout: "flat"});
      h.parent.updateArgs({code: "return 1"});
      const reads = vi.spyOn(history, "getBranch"), visits = vi.spyOn(history, "getEntry");
      h.parent.updateResult(message, false);
      expect(h.render()).toContain("Script details");
      expect(h.targets().filter(target => target.label.includes("operation"))).toHaveLength(count);
      return {scans: reads.mock.calls.length, visits: visits.mock.calls.length};
    }

    expect(branchReads(4)).toEqual(branchReads(1));
  });

  it("does not revisit earlier history for each checkpoint, content edit or tool change", () => {
    function prefixReads(rounds: number) {
      const history = SessionManager.inMemory("/tmp");
      const operation = {name: "operation", description: "", parameters: createReadTool("/tmp").parameters};
      history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [operation]});
      const kept = history.appendMessage({role: "user", content: "before", timestamp: 0});
      for (let i = 0; i < rounds; i++) {
        if (i % 3 === 0) history.appendCompaction("summary", kept, 0);
        if (i % 3 === 1) history.appendContextEdit(kept, {content: "edit " + i});
        if (i % 3 === 2) history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [operation]});
        const id = "earlier-" + i;
        history.appendMessage(assistantCall(id));
        history.appendMessage(savedParent([], {complete: true, calls: []}, id));
      }

      history.appendMessage(assistantCall("p"));
      const message = savedParent([call("p/1", "operation")], {
        complete: true, calls: [{id: "p/1", name: "operation", arguments: {path: "/last.ts", limit: 2}, status: "ok"}],
      });
      history.appendMessage(message);

      const first = history.getBranch()[0]!.id;
      const visits = vi.spyOn(history, "getEntry"), scans = vi.spyOn(history, "getBranch");
      const h = fixture({history, layout: "flat"});
      h.parent.updateResult(message, false); h.render();
      expect(h.targets().some(target => target.label.includes("Read /last.ts"))).toBe(true);
      return visits.mock.calls.filter(([id]) => id === first).length + scans.mock.calls.length;
    }

    expect(prefixReads(12)).toBe(prefixReads(3));
  });

  it.each(["added", "removed", "unreadable", "malformed", "duplicate call", "duplicate result"])("does not infer an absent declaration: %s", state => {
    const history = SessionManager.inMemory("/tmp");
    const parameters = {type: "object", required: ["command"], properties: {
      command: {type: "string"}, dry_run: {type: "boolean", default: true},
    }};
    const initial = {role: "system" as const, content: "", timestamp: 0,
      toolsAdded: [{name: "bash", description: "Inspect", parameters}]};
    if (state !== "added") history.appendMessage(initial);
    const assistant = assistantCall("p");
    if (state === "duplicate call") assistant.content.push(...assistantCall("p").content);
    history.appendMessage(assistant);
    if (state === "added") history.appendMessage(initial);
    if (state === "removed") history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsRemoved: [{name: "bash"}]});
    if (state === "unreadable") Object.defineProperty(initial, "toolsAdded", {get() { throw new Error("unavailable"); }});
    if (state === "malformed") Reflect.deleteProperty(initial.toolsAdded[0]!, "parameters");

    const records = [call("p/1", "bash"), call("p/2", "powershell")];
    const saved = savedParent(records, {complete: true, calls: records.map(({id, name}) =>
      ({id, name, status: "ok", arguments: {command: "echo " + name}}))});
    history.appendMessage(saved);
    if (state === "duplicate result") history.appendMessage({...saved});
    const h = fixture({history});
    h.parent.updateResult(saved, false);
    const screen = h.render();
    expect(screen).toContain("▸ bash");
    expect(screen).not.toContain("Ran echo bash");
    expect(screen.includes("Ran echo powershell")).toBe(["added", "removed", "malformed"].includes(state));
  });

  it("replaces declarations at compaction and distinguishes conflicts from absent names", () => {
    const history = SessionManager.inMemory("/tmp");
    const read = createReadTool("/tmp").parameters, write = createWriteTool("/tmp").parameters;
    const kept = history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "old", parameters: read, description: ""}]});
    const checkpoint = history.getEntry(history.appendCompaction("summary", kept, 0));
    if (checkpoint?.type !== "compaction") throw new Error("Expected a checkpoint");
    checkpoint.systemMessage = {role: "system", content: "", timestamp: 0,
      toolsAdded: ["kept", "changed", "removed", "replaced"].map(name => ({name, parameters: read, description: ""}))};

    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsRemoved: [{name: "removed"}, {name: "replaced"}],
      toolsAdded: [{name: "replaced", parameters: write, description: ""}]});
    history.appendMessage(assistantCall("p"));
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsRemoved: [{name: "changed"}]});
    const message = savedParent([], {complete: true, calls: []});
    history.appendMessage(message);

    const h = fixture({history});
    const parameters = h.runtime.historicalParameters(h.parent as unknown as NativeToolComponent, message);
    expect(Object.fromEntries(parameters!)).toEqual({kept: read, changed: null, replaced: write});
  });

  it("does not label a saved child from a checkpoint omitted by an imported edit", () => {
    const history = SessionManager.inMemory("/tmp");
    const operation = {name: "operation", description: "read", parameters: createReadTool("/tmp").parameters};
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [operation]});
    const kept = history.appendMessage({role: "user", content: "kept", timestamp: 0});
    const checkpoint = history.appendCompaction("summary", kept, 0);
    const edit = history.getEntry(history.appendContextEdit(kept, null));
    if (edit?.type !== "context_edit") throw new Error("Missing edit");
    edit.targetId = checkpoint;

    history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1", "operation")], {
      complete: true, calls: [{id: "p/1", name: "operation", arguments: {path: "/p.ts"}, status: "ok"}],
    });
    history.appendMessage(message);
    const h = fixture({history, layout: "flat"});
    h.definitions.set("operation", operation);
    h.parent.updateArgs({code: "return 1"});
    h.parent.updateResult(message, false);
    h.emit("turn_end", {});
    const screen = h.render();
    expect(screen).toContain("operation");
    expect(screen).not.toContain("Read /p.ts");
  });

  it("does not reinterpret retained parents using a later compaction checkpoint", () => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "operation", description: "read", parameters: createReadTool("/tmp").parameters}]});
    const kept = history.appendMessage(assistantCall("p"));
    const message = savedParent([call("p/1", "operation")], {
      complete: true, calls: [{id: "p/1", name: "operation", arguments: {path: "/before.ts", limit: 2}, status: "ok"}],
    });
    history.appendMessage(message);
    history.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name: "operation", description: "write", parameters: createWriteTool("/tmp").parameters}]});
    history.appendCompaction("retained calls", kept, 0);
    const h = fixture({history, layout: "flat"});
    h.parent.updateResult(message, false); h.render();
    expect(h.targets().some(target => target.label.includes("Read /before.ts (requested lines 1–2)"))).toBe(true);
    expect(h.targets().some(target => target.label.includes("Write /before.ts"))).toBe(false);
  });

  it("uses declarations at the exact parent occurrence, not a later registry or another parent's schema", () => {
    const history = SessionManager.inMemory("/tmp");
    const schema = createReadTool("/tmp").parameters;
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "operation", description: "", parameters: schema}]});
    history.appendMessage(assistantCall("p"));
    const first = savedParent([call("p/1", "operation")], {
      complete: true, calls: [{id: "p/1", name: "operation", arguments: {path: "/first.ts", limit: 2}, status: "ok"}],
    });
    history.appendMessage(first);
    const h = fixture({history, layout: "flat"});
    h.definitions.set("operation", {name: "operation", parameters: createWriteTool("/tmp").parameters});
    h.parent.updateResult(first, false); h.render();
    expect(h.targets().some(target => target.label.includes("Read /first.ts (requested lines 1–2)"))).toBe(true);

    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "operation", description: "", parameters: createWriteTool("/tmp").parameters}]});
    history.appendMessage(assistantCall("q"));
    const second = savedParent([call("q/1", "operation")], {
      complete: true, calls: [{id: "q/1", name: "operation", arguments: {path: "/second.ts", content: "one\n"}, status: "ok"}],
    }, "q");
    history.appendMessage(second);
    const next = h.tool("codemode", "q", {code: "return 1"}); next.setExpanded(true); h.chat.addChild(next); next.updateResult(second, false); h.render();
    expect(h.targets().some(target => target.label.includes("Wrote /second.ts (1 line)"))).toBe(true);
    expect(h.targets().some(target => target.label.includes("Read /first.ts"))).toBe(true);

    const scans = vi.spyOn(history, "getBranch");
    h.layout("items"); h.render();
    expect(scans).not.toHaveBeenCalled();
    expect(h.render()).toContain("Ran code · 1 read");
    expect(h.render()).toContain("Ran code · 1 write");
    const clone = {...second}; next.updateResult(clone, false); h.render();
    expect(h.targets().some(target => target.label.includes("Wrote /second.ts"))).toBe(false);
  });
});

describe("independent native codemode items", () => {
  it("repaints a warm failed Code member without replacing its target or body", () => {
    const h = fixture({theme});
    h.start();
    h.nestedStart("p/bad", "read", {path: "/failed.ts"});
    h.emit("tool_execution_end", {toolCallId: "p/bad", parentToolCallId: "p", toolName: "read",
      result: {content: [{type: "text", text: "NATIVE CHILD FAILURE"}], isError: true}, isError: true, durationMs: 3});
    h.parent.updateResult(result([call("p/bad", "read", "error")], "SCRIPT OUTPUT STILL VISIBLE"), false);
    h.appearance({toolRowStyle: "claude"});
    h.chat.render(100);

    const member = h.targets().find(target => target.label.includes("/failed.ts"))!;
    expect(member).toBeDefined();
    member.setExpanded(true);
    const heading = () => h.chat.render(100).find(line => stripTerminalSequences(line).includes("Read(/failed.ts)"))!;
    expect(heading()).toContain(theme.fg("error", "⏺"));
    expect(heading()).toContain(theme.fg("error", theme.bold("Read")));

    h.appearance({toolRowStyle: "claude", toolFailureEmphasis: "whole-summary"});
    expect(heading().trimStart().startsWith(
      theme.getFgAnsi("error") + `⏺ ${theme.bold("Read")}(/failed.ts)`,
    )).toBe(true);

    h.appearance({toolRowStyle: "claude", toolFailureEmphasis: ["name", "arguments"]});
    expect(heading()).toContain(theme.fg("error", theme.bold("Read")) + theme.fg("error", "(/failed.ts)"));
    expect(heading()).not.toContain(theme.fg("error", "⏺"));
    expect(heading()).not.toContain(theme.fg("error", "— error"));
    expect(stripTerminalSequences(heading())).toContain("⏺ Read(/failed.ts)");
    expect(h.targets()).toContain(member);
    expect(member.expanded).toBe(true);
    expect(h.render()).toContain("NATIVE CHILD FAILURE");
  });

  it("refreshes warm Code group heights on a preset switch without replacing targets", () => {
    const h = fixture();
    h.start();
    for (const path of ["one", "two"]) {
      h.nestedStart(`p/${path}`, "read", { path: `/${path}.ts` });
      h.nestedEnd(`p/${path}`, "read", "NESTED READ BODY");
    }
    h.parent.updateResult(result([call("p/one"), call("p/two")], "SCRIPT BODY AFTER GROUP"), false);

    const draw = () => h.render().split("\n");
    const click = (rows: readonly string[], find: (line: string) => boolean) => {
      const y = rows.findIndex(find);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(h.chat.handleMouse({ type: "click", button: "left", x: 5, y, width: 100, height: rows.length,
        screenX: 5, screenY: y, shift: false, alt: false, ctrl: false })?.handled).toBe(true);
    };
    draw(); draw();
    const foldedTargets = h.targets();
    const group = foldedTargets.find(target => target.kind === "group")!;
    const output = foldedTargets.find(target => target.label.includes("Script output"))!;
    expect(group.expanded).toBe(false);

    h.appearance({messageAppearance: "codex"});
    const folded = draw();
    expect(folded).toContain("    └ Read /one.ts");
    expect(folded).toContain("      Read /two.ts");
    expect(h.targets()).toEqual(foldedTargets);
    expect(group.label).not.toMatch(/[\r\n]/);
    click(folded, line => /^\s*▸ Script output/.test(line));
    expect(output.expanded).toBe(true);
    expect(draw().join("\n")).toContain("SCRIPT BODY AFTER GROUP");
    click(draw(), line => line === "      Read /two.ts");
    expect(group.expanded).toBe(true);
    const openedGroup = draw();
    const members = h.targets().filter(target => target.parent === group);
    expect(members).toHaveLength(2);
    click(openedGroup, line => /^\s*• Read \/two\.ts/.test(line));

    h.appearance({messageAppearance: "codex", toolRowStyle: "claude"});
    const overridden = draw();
    expect(overridden.map(line => line.trim()).some(line => line.startsWith("⏺ Read(/one.ts)"))).toBe(true);
    expect(overridden.map(line => line.trim()).some(line => line.startsWith("• 2 reads"))).toBe(true);
    click(overridden, line => /^\s*▾ Script output/.test(line));
    expect(output.expanded).toBe(false);

    h.appearance({messageAppearance: "claude"});
    const opened = draw();
    expect(opened.join("\n")).toContain("NESTED READ BODY");
    expect(opened).not.toContain("      Read /two.ts");
    expect(h.targets().filter(target => target.parent === group)).toEqual(members);
    expect(group.expanded).toBe(true);
    expect(output.expanded).toBe(false);

    const title = opened.find(line => /^ +2 reads /.test(line));
    const isTitle = (line: string) => line === title;
    click(opened, isTitle);
    expect(group.expanded).toBe(false);
    expect(draw().join("\n")).not.toContain("NESTED READ BODY");
    click(draw(), isTitle);
    expect(group.expanded).toBe(true);
    expect(draw().join("\n")).toContain("NESTED READ BODY");
    expect(h.targets().filter(target => target.parent === group)).toEqual(members);
  });

  it("reuses the captured native host without leaving another lookup hook installed", () => {
    const h = fixture();
    const lookup = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "getRegisteredToolDefinition");
    h.runtime.start({ mode: "tui", sessionManager: h.mode.sessionManager } as unknown as ExtensionContext);
    h.runtime.setRoot(h.root);
    expect(h.runtime.mode()).toBe(h.mode);
    expect(Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "getRegisteredToolDefinition")).toEqual(lookup);
  });

  it("accepts the current native host after shutdown without retaining its old binding", () => {
    const h = fixture();
    h.runtime.shutdown();
    h.runtime.start({ mode: "tui", sessionManager: h.mode.sessionManager } as unknown as ExtensionContext);
    h.runtime.setRoot(h.root);
    expect(h.runtime.mode()).toBeUndefined();
    h.runtime.captureMode(h.mode);
    expect(h.runtime.mode()).toBe(h.mode);
    const parent = h.tool("codemode", "restarted", { code: "return 1;" });
    h.chat.clear(); h.chat.addChild(parent);
    parent.setExpanded(true); parent.updateResult(result([], "CURRENT"), false);
    expect(h.render()).toContain("Script output");
  });

  it("observes the actual registered executor before the first frame and discloses only selected output bodies", async () => {
    const h = fixture({nativeCode: true, containerExpanded: false});
    await h.run("text('A'); text('B'); console.log('C'); return {value:2};");
    h.render(); expect(h.targets()).toHaveLength(1);
    h.targets()[0]!.setExpanded(true); h.render();
    const [parent, source, output] = h.targets();
    expect(output!.label).toContain("4 items");
    expect(h.genericResult).not.toHaveBeenCalled();
    output!.setExpanded(true); h.render();
    const members = h.targets().filter(target => target.parent === output);
    expect(members.map(target => target.label)).toEqual([
      "    ▸ Text 1 — A", "    ▸ Text 2 — B", "    ▸ Return value — {\"value\":2}", "    ▸ Console output — C",
    ]);
    expect(members.every(target => !target.expanded)).toBe(true);
    expect(h.genericResult).not.toHaveBeenCalled();
    members[0]!.setExpanded(true);
    const opened = h.render().split("\n").map(line => line.trim());
    expect(opened).toContain("A");
    expect(opened).not.toContain("B"); expect(opened).not.toContain("C");
    expect(h.genericResult).not.toHaveBeenCalled();
    expect(h.resolveOutput.mock.calls.map(([name]) => name)).not.toContain("pi-transcript-ui:codemode-output");
    output!.setExpanded(false); h.render(); expect(h.targets()).toEqual([parent, source, output]);
    output!.setExpanded(true); h.render(); expect(members[0]!.expanded).toBe(true);
    parent!.setExpanded(false); h.render(); expect(h.targets()).toEqual([parent]);
    parent!.setExpanded(true); h.render(); expect(h.targets().filter(target => target.parent === output)).toEqual(members);
    for (const width of [1, 2, 3, 12, 40]) expect(h.chat.render(width).every(line => visibleWidth(line) <= width)).toBe(true);
  });

  it("uses complete printed numbering without runtime tracing and leaves malformed numbering combined", () => {
    const h = fixture({layout: "flat"});
    h.parent.updateResult(result([], "==> text 1/2 <==\nA\n==> text 2/2 <==\nB"), false); h.render();
    const section = h.targets().at(-1)!;
    expect(section.label).toBe("  ▸ Script output (2 sections)");
    section.setExpanded(true); h.render();
    const members = h.targets().filter(target => target.parent === section);
    expect(members.map(target => target.label)).toEqual(["    ▸ Output 1/2 — A", "    ▸ Output 2/2 — B"]);
    members[1]!.setExpanded(true);
    expect(h.render().split("\n").map(line => line.trim())).toContain("B");
    expect(h.render().split("\n").map(line => line.trim())).not.toContain("A");
    expect(Reflect.get(h.parent, "result").content[1].text).toBe("==> text 1/2 <==\nA\n==> text 2/2 <==\nB");

    const malformed = fixture();
    const original = "==> text 1/3 <==\nA\n==> text 3/3 <==\nC";
    malformed.parent.updateResult(result([], original), false); malformed.render();
    expect(malformed.targets().at(-1)!.label).toBe("  ▸ Script output");
    malformed.targets().at(-1)!.setExpanded(true);
    expect(malformed.render().split("\n").map(line => line.trimEnd()).join("\n")).toContain(original);
  });

  it("keeps terminal controls and empty decorative separators out of collapsed output headings", async () => {
    const h = fixture({nativeCode: true});
    const payload = "\x1b]52;c;U0VDUkVU\x07\x1b[2JVISIBLE";
    await h.run(`text(${JSON.stringify(payload)}); text('\\r\\t');`); h.render();
    const output = h.targets().at(-1)!;
    output.setExpanded(true); h.render();
    const rendered = h.chat.render(100).join("\n");
    expect(rendered).not.toContain("\x1b]52;");
    expect(rendered).not.toContain("\x1b[2J");
    const members = h.targets().filter(target => target.parent === output);
    expect(members[0]!.label).toContain("VISIBLE");
    expect(members[1]!.label.trim()).toBe("▸ Text 2");
    expect(h.genericResult).not.toHaveBeenCalled();
    members[0]!.setExpanded(true);
    expect(h.render().split("\n").map(line => line.trim())).toContain("VISIBLE");
    expect(h.chat.render(100).join("\n")).not.toContain("\x1b]52;");
    expect(h.genericResult).not.toHaveBeenCalled();
  });

  it("can disclose an empty formatted section without painting its numbered header", () => {
    const h = fixture({layout: "flat"});
    h.parent.updateResult(result([], "==> text 1/2 <==\nA\n==> text 2/2 <=="), false);
    h.render(); h.targets().at(-1)!.setExpanded(true); h.render();
    const empty = h.targets().at(-1)!;
    expect(empty.label.trim()).toBe("▸ Output 2/2");
    empty.setExpanded(true);
    expect(() => h.render()).not.toThrow();
    expect(h.render()).not.toContain("==> text");
    expect(h.genericResult).not.toHaveBeenCalled();
  });

  it("applies native bulk defaults and image/padding settings to lazy output members", async () => {
    const h = fixture({nativeCode: true, expanded: true});
    h.padding(2); h.showImages(false);
    await h.run("text('A'); text('B');"); h.render();
    expect(h.targets().every(target => target.expanded)).toBe(true);
    const output = h.targets().find(target => target.label.includes("Script output"))!;
    const members = h.targets().filter(target => target.parent === output);
    expect(members).toHaveLength(2);
    const bodies = () => members.map(member => (member as unknown as {children: Component[]}).children[1]!.render(100).map(stripTerminalSequences));
    const native = (value: string, pad: number) => {
      const host = new ToolExecutionComponent("unused", "unused", {}, {outputPad: pad, showImages: false},
        {renderCall: () => new Text("", 0, 0)}, {requestRender: h.requests} as never, "/tmp");
      host.updateResult({content: [{type: "text", text: value}], isError: false}); host.setExpanded(true);
      const frame = new Box(pad, 0);
      frame.children = (host.children[1] as Box).children;
      return frame.render(100).map(stripTerminalSequences);
    };
    expect(bodies()).toEqual([native("A", 2), native("B", 2)]);
    const scope = h.chat.children[0] as Component & {setExpanded(value: boolean): void};
    scope.setExpanded(false); h.render(); expect(h.targets()).toHaveLength(1);
    scope.setExpanded(true); h.render(); expect(h.targets().every(target => target.expanded)).toBe(true);
    h.padding(0); h.showImages(true); h.render();
    expect(bodies()).toEqual([native("A", 0), native("B", 0)]);
  });

  it("uses native text disclosure per output member and fences native callbacks after removal", async () => {
    const foreignCall = vi.fn(() => new Text("FOREIGN CALL", 0, 0));
    const foreignResult = vi.fn(() => new Text("FOREIGN RESULT", 0, 0));
    const updates = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
    const h = fixture({nativeCode: true, output: {renderCall: foreignCall, renderResult: foreignResult}});
    await h.run("text('A'); text('B');"); h.render();
    const parent = h.targets()[0]!, output = h.targets().at(-1)!;
    output.setExpanded(true); h.render();
    const members = h.targets().filter(target => target.parent === output);
    for (const member of members) member.setExpanded(true);
    h.render();
    const component = members[0] as unknown as Component;
    const lines = component.render(100).map(stripTerminalSequences), y = lines.findIndex(line => line.trim() === "A");
    expect(y).toBeGreaterThan(0);
    component.handleMouse?.({type: "click", button: "left", x: 0, y, width: 100, height: lines.length,
      screenX: 0, screenY: y, shift: false, alt: false, ctrl: false});
    h.render();
    expect(members.map(member => member.expanded)).toEqual([false, true]);
    expect(h.render().split("\n").map(line => line.trim())).not.toContain("A");
    expect(h.render().split("\n").map(line => line.trim())).toContain("B");
    parent.setExpanded(false); h.render(); parent.setExpanded(true);
    h.render(); expect(members.map(member => member.expanded)).toEqual([false, true]);
    const hosts = updates.mock.contexts.filter((host): host is ToolExecutionComponent => host instanceof ToolExecutionComponent && host !== h.parent);
    expect(hosts).toHaveLength(2);
    h.chat.children = []; h.render();
    const before = h.requests.mock.calls.length;
    for (const host of hosts) {
      host.invalidate();
      (Reflect.get(host, "ui") as {requestRender(): void}).requestRender();
    }
    expect(h.requests).toHaveBeenCalledTimes(before);
    expect(h.targets()).toEqual([]);
    expect(foreignCall).not.toHaveBeenCalled(); expect(foreignResult).not.toHaveBeenCalled();
    expect(h.resolveOutput.mock.calls.map(([name]) => name)).not.toContain("pi-transcript-ui:codemode-output");
  });

  it("keeps native-only output intact and can use formatted regions when later switched to items", async () => {
    const h = fixture({nativeCode: true, layout: "native"});
    await h.run("text('A'); text('B');");
    expect(h.render()).toContain("ORIGINAL-AGGREGATE");
    expect(h.genericResult).not.toHaveBeenCalled();
    h.layout("items"); h.render();
    expect(h.targets().at(-1)!.label).toContain("2 sections");
  });

  it("observes and displays formatted output without a generic-renderer resolver on the host", async () => {
    const h = fixture({nativeCode: true, expanded: true, noOutputResolver: true});
    const original = await h.run('text({a:1}); return [2,3];');
    const before = structuredClone(original);
    const visible = h.render().split("\n").map(line => line.trimEnd()).join("\n");
    expect(visible).toContain('{\n  "a": 1\n}');
    expect(visible).toContain('[2, 3]');
    const section = h.targets().find(target => target.label.includes("Script output"))!;
    expect(section.label).toContain("2 items");
    expect(h.targets().filter(target => target.parent === section).map(target => target.label.trim()))
      .toEqual(['▾ Text 1 — {"a":1}', '▾ Return value — [2,3]']);
    expect(original).toEqual(before);
    expect(Reflect.get(h.parent, "result").content).toEqual(original.content);
  });

  it("does not resolve or display an invocation for output even when its private name is a real tool", () => {
    const h = fixture({expanded: true});
    const renderCall = vi.fn(() => new Text("REAL TOOL CALL", 0, 0));
    const renderResult = vi.fn(() => new Text("REAL TOOL RESULT", 0, 0));
    h.definitions.set("pi-transcript-ui:codemode-output", {name: "pi-transcript-ui:codemode-output", parameters: {}, renderCall, renderResult});
    const raw = Array.from({length: 18}, (_, i) => `supplied-${i}`).join("\n");
    h.parent.updateResult(result([], raw), false);
    const visible = h.render();
    expect(visible).toContain("supplied-0"); expect(visible).toContain("supplied-17");
    expect(visible).not.toContain("pi-transcript-ui:codemode-output");
    expect(visible).not.toContain("REAL TOOL");
    expect(renderCall).not.toHaveBeenCalled(); expect(renderResult).not.toHaveBeenCalled();

    const real = h.tool("pi-transcript-ui:codemode-output", "real", {});
    real.updateResult({content: [{type: "text", text: "original"}], isError: false}); real.setExpanded(true);
    const rendered = real.render(100).map(stripTerminalSequences).join("\n");
    expect(rendered).toContain("REAL TOOL CALL"); expect(rendered).toContain("REAL TOOL RESULT");
    expect(renderCall).toHaveBeenCalled(); expect(renderResult).toHaveBeenCalled();
  });

  it("lets the native component wrap long scalar arrays while retaining every value", () => {
    const h = fixture({expanded: true});
    const values = Array.from({length: 1500}, (_, index) => index);
    const native = result([], JSON.stringify(values)), before = structuredClone(native.content);
    h.parent.updateResult(native, false);
    const lines = h.chat.render(80).map(stripTerminalSequences);
    expect(lines.length).toBeLessThan(values.length);
    expect(lines.every(line => visibleWidth(line) <= 80)).toBe(true);
    const selected = h.targets().at(-1)!;
    const body = (selected as unknown as {children: Component[]}).children[1]!.render(80).map(stripTerminalSequences);
    const displayed = body.map(line => line.trim()).join(" ");
    const tokens = displayed.match(/\d+/g)?.map(Number);
    expect(tokens).toEqual(values);
    expect(native.content).toEqual(before);
  });

  it("reuses one final-output projection across sibling opens and preserves Original mode", async () => {
    const h = fixture({nativeCode: true});
    const raw = '{"n":9007199254740993,"n":1e400}';
    await h.run(`text(${JSON.stringify(raw)}); text('[1,2]');`);
    const parse = vi.spyOn(JSON, "parse");
    h.render(); const section = h.targets().at(-1)!;
    section.setExpanded(true); h.render();
    const members = h.targets().filter(target => target.parent === section);
    members[1]!.setExpanded(true); h.render();
    members[0]!.setExpanded(true);
    expect(h.render().split("\n").map(line => line.trimEnd()).join("\n")).toContain('{\n  "n": 9007199254740993,\n  "n": 1e400\n}');
    for (const member of members) { member.setExpanded(false); h.render(); member.setExpanded(true); h.render(); }
    expect(parse.mock.calls.filter(([value]) => value === raw)).toHaveLength(1);
    expect(parse.mock.calls.filter(([value]) => value === "[1,2]")).toHaveLength(1);
    const content = structuredClone(Reflect.get(h.parent, "result").content);
    h.layout("native"); const original = h.render();
    expect(original).toContain("ORIGINAL-AGGREGATE"); expect(original).toContain(raw);
    expect(Reflect.get(h.parent, "result").content).toEqual(content);
    h.layout("items"); h.render();
    const restored = h.targets().find(target => target.label.includes("Script output"))!;
    restored.setExpanded(true); h.render();
    for (const target of h.targets().filter(target => target.parent === restored)) target.setExpanded(true);
    h.render();
    expect(parse.mock.calls.filter(([value]) => value.trimEnd() === raw)).toHaveLength(1);
  });

  it("memoizes raw fallback and replaces it when the parent receives new sealed facts", () => {
    const h = fixture({expanded: true});
    const raw = "[".repeat(250) + "0" + "]".repeat(250);
    h.parent.updateResult(result([], raw), false);
    const parse = vi.spyOn(JSON, "parse");
    h.render(); const output = h.targets().at(-1)!;
    output.setExpanded(false); h.render(); output.setExpanded(true); h.render();
    expect(parse.mock.calls.filter(([value]) => value === raw)).toHaveLength(1);
    h.parent.updateResult(result([], '{"new":2}'), true); h.start();
    h.parent.updateResult(result([], '{"new":2}'), false);
    const visible = h.render().split("\n").map(line => line.trimEnd()).join("\n");
    expect(visible).toContain('{\n  "new": 2\n}');
    expect(visible).not.toContain(raw);
    expect(parse.mock.calls.filter(([value]) => value === '{"new":2}')).toHaveLength(1);
  });

  it.each(["before-end", "before-display"])("rejects staged observation when the parent becomes ambiguous %s", async when => {
    const h = fixture({nativeCode: true});
    const duplicateParent = () => {
      const duplicate = new ToolExecutionComponent("codemode", "p", {code: "OTHER"}, {showImages: true, imageWidthCells: 60},
        h.mode.getRegisteredToolDefinition("codemode"), {requestRender: h.requests} as never, "/tmp");
      duplicate.updateResult(result([]), true); h.chat.addChild(duplicate); h.runtime.bind(duplicate as unknown as NativeToolComponent);
    };
    await h.run("text('A'); console.log('C'); return 'B';", when === "before-end" ? duplicateParent : undefined,
      when === "before-display" ? duplicateParent : undefined);
    h.render();
    const output = h.targets().find(target => target.label.includes("Script output"))!;
    expect(output.label).toContain("2 sections");
    expect(output.label).not.toContain("3 items");
  });

  it("does not pass incomplete appearance settings into cached bodies when the host is unavailable", async () => {
    const updates = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
    const h = fixture({nativeCode: true, expanded: true});
    await h.run("text('A'); text('B');"); h.render();
    const hosts = updates.mock.contexts.filter((host): host is ToolExecutionComponent => host instanceof ToolExecutionComponent && host !== h.parent);
    expect(hosts).toHaveLength(2);
    const preferences = hosts.map(host => vi.spyOn(host, "setOutputPad"));
    h.runtime.setRoot(new Container());
    expect(() => h.padding(3)).not.toThrow();
    for (const preference of preferences) expect(preference).not.toHaveBeenCalled();
    expect(h.render()).toContain("Ran code");
    expect(h.render()).not.toContain(" (original)");
    expect(h.render()).toContain("ORIGINAL-AGGREGATE");
  });

  it("folds the whole container and opens only independent section headings", () => {
    const presentation = nextPresentation();
    const h = fixture({containerExpanded: false, renderer: (name, base) => name === "codemode" ? {
      ...base(), renderCall: (_args, _theme, ctx) => new Text(ctx.expanded ? "SOURCE CONTROL FULL" : "SOURCE CONTROL", 0, 0),
    } : base()});
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    expect(h.render()).toContain("▸ Ran code");
    expect(h.targets()).toHaveLength(1);
    expect(h.render()).not.toMatch(/SOURCE CONTROL|CHILD-RESULT|SCRIPT-OUTPUT|Script output/);

    h.targets()[0]!.setExpanded(true);
    const measured = presentation().measureLayout(() => h.render());
    const opened = h.render();
    expect(measured).toBe(opened);
    expect(opened).toContain("▾ Ran code");
    expect(opened).toContain("▸ Call");
    expect(opened).toContain("▸ Script output");
    expect(h.targets()).toHaveLength(4);
    expect(h.targets().slice(1).every(target => !target.expanded)).toBe(true);
    expect(opened).not.toMatch(/SOURCE CONTROL|CHILD-RESULT|SCRIPT-OUTPUT/);
    h.targets()[1]!.setExpanded(true);
    expect(h.render()).toContain("SOURCE CONTROL FULL");
  });

  it("keeps Call, native code controls and sibling disclosure independent through parent folding", () => {
    const h = fixture(); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false); h.render();
    const [parent, source, child, output] = h.targets();
    source!.setExpanded(true);
    expect(h.render()).toContain("SOURCE CONTROL");
    expect(h.render()).not.toContain("USER-CODE");
    expect(parent!.expanded).toBe(true);
    expect([child!.expanded, output!.expanded]).toEqual([false, false]);
    const sourceComponent = source as typeof source & Component;
    sourceComponent.handleMouse?.({ type: "click", button: "left", x: 0, y: 1, width: 100, height: 2,
      screenX: 0, screenY: 1, shift: false, alt: false, ctrl: false });
    expect(h.render()).toContain("USER-CODE");
    child!.setExpanded(true); output!.setExpanded(true); h.render();
    parent!.setExpanded(false);
    expect(h.render()).not.toMatch(/SOURCE CONTROL|USER-CODE|CHILD-RESULT|SCRIPT-OUTPUT/);
    expect(h.targets()).toEqual([parent]);
    sourceComponent.handleMouse?.({ type: "click", button: "left", x: 0, y: 0, width: 100, height: 1,
      screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false });
    expect(source!.expanded).toBe(true);
    parent!.setExpanded(true);
    const reopened = h.render();
    expect(reopened).toContain("USER-CODE"); expect(reopened).toContain("CHILD-RESULT"); expect(reopened).toContain("SCRIPT-OUTPUT");
    expect(h.targets()).toEqual([parent, source, child, output]);
  });

  it("uses native bulk defaults at lazy section creation and forwards later bulk actions", () => {
    const h = fixture({ containerExpanded: false }); h.render();
    h.mode.toolOutputExpanded = true; h.parent.setExpanded(true);
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false); h.render();
    expect(h.targets().every(target => target.expanded)).toBe(true);
    const scope = h.chat.children[0] as Component & {setExpanded(value: boolean): void};
    scope.setExpanded(false); h.render(); expect(h.targets()).toHaveLength(1);
    scope.setExpanded(true); h.render(); expect(h.targets().every(target => target.expanded)).toBe(true);
  });


  it.each([false, true])("does not redirect a retired assignment; Pi addresses its replacement: %s", direct => {
    const h = fixture({containerExpanded: false}), events: string[] = [];
    h.chat.removeChild(h.parent);
    const tool = (id: string, onExpand?: () => void) => {
      const card = h.tool("read", id, {path: id}), set = card.setExpanded.bind(card);
      card.setExpanded = value => { events.push(id); onExpand?.(); set(value); };
      return card;
    };
    const later = tool("old"), replacement = tool("replacement"), last = tool("last");
    const first = tool("first", () => {
      h.chat.removeChild(later);
      h.chat.addChild(replacement);
    });
    for (const card of [first, later, last]) h.chat.addChild(card);
    h.render();
    const recipients = h.chat.children.slice() as NativeToolComponent[];
    h.bulk(() => {
      for (const recipient of recipients) recipient.setExpanded(true);
      if (direct) (h.chat.children.at(-1) as NativeToolComponent).setExpanded(true);
    });
    h.render();
    expect(events).toEqual(direct ? ["first", "last", "replacement"] : ["first", "last"]);
    expect(Reflect.get(replacement, "expanded")).toBe(direct);
  });

  it("checks the actual slot before a bulk delivery after removal and movement", () => {
    const h = fixture({containerExpanded: false});
    h.chat.removeChild(h.parent);
    const events: string[] = [];
    for (const name of ["first", "retired", "moved"]) {
      const card = h.tool("read", name, {path: name}), set = card.setExpanded.bind(card);
      card.setExpanded = value => {
        events.push(name);
        if (name === "first") h.chat.removeChild(h.chat.children[1]!);
        set(value);
      };
      h.chat.addChild(card);
    }
    h.render();
    const recipients = h.chat.children.slice() as NativeToolComponent[];
    h.bulk(() => {
      for (const recipient of recipients) recipient.setExpanded(true);
    });
    expect(events).toEqual(["first", "moved"]);
  });

  it("stops a superseded bulk assignment, propagates failure and never replays deliveries", () => {
    const h = fixture(), events: string[] = [];
    h.chat.removeChild(h.parent);
    let nested = true, fail = false;
    for (const id of ["first", "second"]) {
      const card = h.tool("read", id, {path: id}), set = card.setExpanded.bind(card);
      card.setExpanded = value => {
        events.push(id + ":" + value);
        set(value);
        if (fail) throw Error("rejected");
        if (nested) { nested = false; bulk(false); }
      };
      h.chat.addChild(card);
    }
    const bulk = (value: boolean) => h.bulk(() => {
      for (const target of h.chat.children as NativeToolComponent[]) target.setExpanded(value);
    });
    bulk(true);
    expect(events).toEqual(["first:true", "first:false", "second:false"]);
    events.length = 0; fail = true;
    expect(() => bulk(true)).toThrow("rejected");
    h.render(); h.targets();
    expect(events).toEqual(["first:true"]);
    fail = false;
    bulk(false);
    expect(events).toEqual(["first:true", "first:false", "second:false"]);
  });

  it("uses Pi bulk expansion to reveal groups without folding their headers on bulk collapse", () => {
    const h = fixture();
    for (const i of [1, 2]) {
      const direct = h.tool("read", `direct-${i}`, {path: `/direct-${i}`});
      direct.updateResult({content: [{type: "text", text: `DIRECT-BULK-${i}`}], isError: false});
      h.chat.addChild(direct);
    }
    h.start();
    for (const i of [1, 2]) {
      h.nestedStart(`p/${i}`, "read", {path: `/nested-${i}`});
      h.nestedEnd(`p/${i}`, "read", `NESTED-BULK-${i}`);
    }
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false);
    h.render();
    const groups = h.targets().filter(target => target.kind === "group");
    expect(groups.map(group => group.expanded)).toEqual([false, false]);

    const mode = Object.assign(h.mode, {chatContainer: h.chat, loadedResourcesContainer: new Container(),
      pendingMessagesContainer: new Container(), showStatus: vi.fn()});
    const bulk = Reflect.get(InteractiveMode.prototype, "setToolsExpanded") as (this: typeof mode, value: boolean) => void;
    const members = () => h.targets().filter(target => target.parent && groups.includes(target.parent));
    bulk.call(mode, true);
    const expanded = h.render();
    expect(expanded).toContain("DIRECT-BULK-1");
    expect(expanded).toContain("NESTED-BULK-1");
    expect(members().map(member => member.expanded)).toEqual([true, true, true, true]);

    const ordinary = groups.find(group => !group.parent)!;
    ordinary.setExpanded(false);
    const following = h.tool("read", "direct-3", {path: "/direct-3"});
    following.setExpanded(mode.toolOutputExpanded); // Pi applies this default before mounting a new tool.
    following.updateResult({content: [{type: "text", text: "DIRECT-BULK-3"}], isError: false});
    h.chat.addChild(following);
    expect(h.render()).not.toContain("DIRECT-BULK-3");
    expect(ordinary.expanded).toBe(false);
    ordinary.setExpanded(true);
    expect(h.render()).toContain("DIRECT-BULK-3");

    bulk.call(mode, false);
    // Pi also folds the containing Code card. Reopen just that card to inspect its inner group.
    h.parent.setExpanded(true);
    const collapsed = h.render();
    expect(collapsed).not.toContain("DIRECT-BULK-1");
    expect(collapsed).not.toContain("NESTED-BULK-1");
    expect(groups.map(group => group.expanded)).toEqual([true, true]);
    expect(members().map(member => member.expanded)).toEqual([false, false, false, false, false]);
  });

  it("keeps the settled execution caption after a late partial replacement", () => {
    const h = fixture(); h.start();
    h.parent.updateResult(result([call("p/1")]), false); h.render();
    const label = h.targets()[0]!.label;
    expect(label).toMatch(/^▾ Ran code/);
    h.parent.updateResult(result([call("p/1", "read", "running"), call("p/2")]), true); h.render();
    expect(h.targets()[0]!.label).toBe(label);
  });

  it("styles matched nested shell summaries like ordinary shell summaries", () => {
    const h = fixture({ theme }); const args = {command: "printf 'PARITY'"};
    const direct = h.tool("bash", "direct", args);
    direct.updateResult({content:[{type:"text",text:"CHILD-RESULT"}],isError:false,durationMs:3}, false);
    h.chat.addChild(direct); h.start(); h.nestedStart("p/1", "bash", args); h.nestedEnd("p/1", "bash");
    h.parent.updateResult(result([call("p/1", "bash")]), false);
    const lines = h.chat.render(100).filter(line => stripTerminalSequences(line).includes("PARITY"));
    expect(lines).toHaveLength(2);
    expect(lines[0]!.replace(/^  /, "")).toBe(lines[1]);
  });

  it("keeps the nested headings and local fold when flat cannot replace the Code card", () => {
    const h = fixture({ layout: "items" });
    h.parent.updateResult(result([{ ...call("p/1"), args: '{"path":"한글/👩‍💻.ts"}' }, call("p/2")], "SCRIPT RESULT"));
    h.render();
    const group = h.targets().find(target => target.kind === "group")!;
    expect(group.label).toMatch(/^  \S/);
    group.setExpanded(true); h.render();
    const members = h.targets().filter(target => target.parent === group);
    expect(members).toHaveLength(2);
    for (const member of members) expect(member.label).toMatch(/^    \S/);
    expect(h.targets().at(-1)!.label).toMatch(/^  \S/);
    expect(h.targets()[0]!.label).toMatch(/^▾ Ran code/);

    const before = h.targets().map(target => target.label);
    h.layout("flat"); h.render();
    expect(h.targets().map(target => target.label)).toEqual(before);
    expect(h.targets().find(target => target.kind === "group")?.expanded).toBe(true);
    for (const width of [1, 2, 3, 12, 40]) expect(h.chat.render(width).every(line => visibleWidth(line) <= width)).toBe(true);
  });

  it("keeps codemode heading depth relative to its ordinary parent group", () => {
    const h = fixture({ groupCodemode: true });
    h.parent.updateResult(result([call("p/1", "bash")]));
    const sibling = h.tool("codemode", "q", { code: "OTHER-CODE" });
    sibling.updateResult(result([call("q/1", "bash")])); h.chat.addChild(sibling);
    h.render(); const outer = h.targets()[0]!; outer.setExpanded(true); h.render();
    const source = h.targets().find(target => target.parent === outer)!;
    const member = h.targets().find(target => target.parent === source)!;
    expect(source.label.match(/^ */)![0]).toHaveLength(2);
    expect(member.label.match(/^ */)![0]).toHaveLength(4);
  });

  it("keeps retained bodies, source code and horizontal mouse coordinates identical in flat and nested views", () => {
    const clicked = vi.fn((_event: Parameters<NonNullable<Component["handleMouse"]>>[0]) => ({ handled: true }));
    const widths: number[] = [];
    const h = fixture({ layout: "flat", child: { renderShell: "self", renderCall: () => new Text("CALL", 0, 0),
      renderResult: () => ({ render(width) { widths.push(width); return ["  BODY CONTENT"]; }, invalidate() {}, handleMouse: clicked }) } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "  SCRIPT CONTENT")); h.render();
    for (const target of h.targets()) target.setExpanded(true);
    h.render();
    const currentSource = () => Reflect.get(h.parent, "callRendererComponent") as Component;
    currentSource().handleMouse?.({ type: "click", button: "left", x: 0, y: 0, width: 100, height: 1,
      screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false });
    const snapshot = () => {
      const text = h.render(), scope = h.chat.children[0]!;
      const bodies = h.targets().slice(1)
        .map(target => (target as unknown as { children: Component[] }).children[1]!.render(100));
      scope.handleMouse?.({ type: "click", button: "left", x: 7, y: text.split("\n").findIndex(line => line.includes("BODY CONTENT")),
        width: 100, height: text.split("\n").length, screenX: 7, screenY: 0, shift: false, alt: false, ctrl: false });
      return { bodies, source: currentSource().render(100), pointer: clicked.mock.calls.at(-1)?.[0] };
    };
    const flat = snapshot();
    expect(h.render()).toContain("USER-CODE");
    h.layout("items");
    const indented = snapshot();
    expect(indented.bodies).toEqual(flat.bodies);
    expect(indented.source).toEqual(flat.source);
    expect(indented.pointer).toEqual(flat.pointer);
    expect(clicked.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(widths.length).toBeGreaterThan(0);
    expect(new Set(widths)).toEqual(new Set([100]));
    h.layout("native"); h.render(); h.layout("flat");
    expect(snapshot().bodies).toEqual(flat.bodies);
  });

  it("skips repeated global pruning on stable ordinary frames without caching their displayed result", () => {
    const h = fixture(); h.chat.clear();
    const tool = h.tool("bash", "ordinary", { command: "printf ordinary" });
    tool.updateResult({ content: [{ type: "text", text: "done" }], isError: false }); h.chat.addChild(tool);
    h.render(); const prune = vi.spyOn(h.presentation, "prune");
    for (let frame = 0; frame < 5; frame++) h.render();
    expect(prune.mock.calls.length).toBe(0);

    tool.markExecutionStarted();
    tool.updateResult({ content: [{ type: "text", text: "failure" }], isError: true });
    expect(h.render()).toContain("Ran printf ordinary"); expect(prune.mock.calls.length).toBe(0);
  });

  it("admits new item data without a structural sweep and keeps its assignment receiver", () => {
    const h = fixture({ expanded: true }); h.start(); h.render();
    const prune = vi.spyOn(h.presentation, "prune");
    const slot = h.chat.children[0]!;
    expect(slot).not.toBe(h.parent);
    h.parent.updateResult(result([call("p/1")], "NEW-OUTPUT"), false);
    expect(h.render()).toContain("NEW-OUTPUT"); expect(h.chat.children[0]).toBe(slot);
    h.parent.setExpanded(false);
    for (let frame = 0; frame < 3; frame++) expect(h.render()).not.toContain("NEW-OUTPUT");
    h.parent.setExpanded(true); expect(h.render()).toContain("NEW-OUTPUT");
    expect(prune.mock.calls.length).toBe(0);
  });

  it("handles replacement/reordering and preserves a replacement array with identical members", () => {
    const h = fixture(); h.chat.clear();
    const reads = ["a", "b", "c"].map(id => {
      const tool = h.tool("read", id, { path: `/tmp/${id}` });
      tool.updateResult({ content: [{ type: "text", text: id }], isError: false }); return tool;
    });
    h.chat.addChild(reads[0]!); h.chat.addChild(reads[1]!); h.render();
    h.targets()[0]!.setExpanded(true); h.render();
    const boundary = new Text("BOUNDARY", 0, 0);
    h.chat.removeChild(reads[1]!); h.chat.addChild(boundary);
    expect(h.render()).toContain("BOUNDARY"); expect(h.targets().some(target => target.kind === "group")).toBe(false);
    h.chat.removeChild(boundary); h.chat.addChild(reads[2]!); h.render();
    expect(h.targets()[0]).toMatchObject({kind: "group", expanded: false});
    h.targets()[0]!.setExpanded(true);
    h.chat.children = h.chat.children.toReversed(); h.render();
    const members = h.targets().filter(target => target.kind !== "group");
    expect(members[0]!.label).toContain("/tmp/c"); expect(members[1]!.label).toContain("/tmp/a");
    const group = h.targets()[0], replacement = [...h.chat.children]; h.chat.children = replacement;
    h.render(); expect(h.chat.children).toBe(replacement); expect(h.targets()[0]).toBe(group);
  });

  it("regroups unchanged slots after native assistant transparency and argument classification change", () => {
    const h = fixture(); h.chat.clear();
    const a = h.tool("read", "a", { path: "/tmp/a" }), b = h.tool("read", "b", { path: "/tmp/b" });
    for (const tool of [a, b]) tool.updateResult({ content: [{ type: "text", text: "read" }], isError: false });
    const bridge = new AssistantMessageComponent();
    const declaration = { type: "toolCall", id: "b", name: "read", arguments: { path: "/tmp/b" } };
    bridge.updateContent({ role: "assistant", content: [declaration], stopReason: "toolUse" } as never, true);
    h.chat.addChild(a); h.chat.addChild(bridge); h.chat.addChild(b); h.render();
    expect(h.targets().some(target => target.kind === "group")).toBe(false);
    bridge.updateContent({ role: "assistant", content: [declaration], stopReason: "toolUse" } as never, false);
    h.render(); expect(h.targets()[0]!.kind).toBe("group");
    bridge.updateContent({ role: "assistant", content: [{ type: "text", text: "EXPLANATION" }, declaration], stopReason: "toolUse" } as never, false);
    expect(h.render()).toContain("EXPLANATION"); expect(h.targets().some(target => target.kind === "group")).toBe(false);

    h.chat.clear();
    const parameters = { type: "object", properties: { input: { type: "string" } }, required: ["input"] };
    const patch = (id: string) => new ToolExecutionComponent("apply_patch", id, { input: "partial" }, {},
      { name: "apply_patch", label: "Patch", description: "fixture", parameters, execute: async () => ({ content: [], details: {} }) },
      { requestRender: h.requests } as never, "/tmp");
    const first = patch("first"), second = patch("second");
    h.chat.addChild(first); h.chat.addChild(second); h.render();
    expect(h.targets().some(target => target.kind === "group")).toBe(true);
    first.updateArgs({ input: "*** Begin Patch\n*** Add File: first.txt\n+one\n*** End Patch" });
    second.updateArgs({ input: "*** Begin Patch\n*** Add File: second.txt\n+two\n*** End Patch" });
    first.setArgsComplete(); second.setArgsComplete();
    h.render(); expect(h.targets()[0]!.kind).toBe("group");
  });

  it("projects separate call/activity/output targets using actual renderers and native output display", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    const visible = h.render();
    expect(visible).toContain("Ran code"); expect(visible).toContain("Call");
    expect(visible).toContain("CHILD-RESULT"); expect(visible).toContain("SCRIPT-OUTPUT");
    expect(visible).not.toContain("ORIGINAL-AGGREGATE"); expect(visible).not.toContain("USER-CODE");
    expect(h.targets().map(target => target.label)).toHaveLength(4);
    expect(h.genericResult).not.toHaveBeenCalled();
    expect(h.resolveOutput.mock.calls.map(([name]) => name)).not.toContain("pi-transcript-ui:codemode-output");
    h.parent.setExpanded(false);
    expect(h.render()).not.toContain("CHILD-RESULT"); expect(h.render()).not.toContain("SCRIPT-OUTPUT");
    h.parent.setExpanded(true);
    expect(h.render()).toContain("CHILD-RESULT"); expect(h.render()).toContain("SCRIPT-OUTPUT");
  });

  it("keeps source state and current source component when switching layout", () => {
    const h = fixture({ expanded: true }); h.start();
    h.parent.updateResult(result([], "SCRIPT-OUTPUT"), false); h.render();
    const originalSlot = Reflect.get(h.parent, "callRendererComponent") as Container;
    originalSlot.handleMouse({ type: "click", button: "left", x: 0, y: 0, width: 100, height: 1,
      screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false });
    expect(Reflect.get(h.parent, "callRendererComponent")).not.toBe(originalSlot);
    expect(h.render()).toContain("USER-CODE");
    h.layout("native"); expect(h.render()).toContain("ORIGINAL-AGGREGATE");
    h.layout("items"); const items = h.render();
    expect(items).toContain("USER-CODE"); expect(items).toContain("SCRIPT-OUTPUT"); expect(items).not.toContain("ORIGINAL-AGGREGATE");
  });

  it("folds settled metadata-only groups and never counts unavailable output as zero", () => {
    const h = fixture(); h.start();
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false);
    h.render(); const targets = h.targets();
    const group = targets.find(target => target.kind === "group")!;
    expect(group.label).toContain("Read (2 calls)"); expect(group.expanded).toBe(false);
    expect(group.label).not.toContain("0 lines");
    group.setExpanded(true); h.render(); expect(h.targets()).toHaveLength(5);
    group.setExpanded(false); h.render(); expect(h.targets()).toHaveLength(3);
  });

  it("uses declared actions and keeps opaque tool names without manufacturing live bodies", () => {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [
      {name: "view_file", description: "", parameters: createReadTool("/tmp").parameters},
      {name: "change_file", description: "", parameters: {
        type: "object", properties: {input: {type: "string"}}, required: ["input"],
      }},
    ]});
    history.appendMessage(assistantCall("p"));
    const names = ["exec_command", "apply_patch", "codemode", "write_stdin", "web_run", "view_file", "change_file"];
    const records = names.map((name, index) => ({...call(`saved/${index}`, name), args: "OPAQUE PREVIEW " + name}));
    const saved = {...result(records), details: {calls: records},
      role: "toolResult" as const, toolCallId: "p", toolName: "codemode", timestamp: 0};
    history.appendMessage(saved);
    const h = fixture({layout: "flat", expanded: true, history});
    h.parent.updateResult(saved, false);
    const expanded = h.render();
    const labels = h.targets().map(target => target.label.trim());
    expect(labels).toEqual(expect.arrayContaining(["▾ apply_patch OPAQUE PREVIEW apply_patch", "▾ change_file OPAQUE PREVIEW change_file"]));
    expect(labels).toContain("▾ codemode");
    expect(labels).toContain("▾ Read file");
    for (const name of ["exec_command", "write_stdin", "web_run"]) {
      expect(labels).toContain(`▾ ${name}`);
      expect(expanded).not.toContain(`Arguments preview: OPAQUE PREVIEW ${name}`);
    }
    expect(expanded).toContain("Detailed result unavailable");
    expect(h.genericResult).not.toHaveBeenCalled();
  });

  it.each([false, true])("initializes local groups from native bulk expansion without reopening a user fold: %s", expanded => {
    const h = fixture({ expanded }); h.start();
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false); h.render();
    const group = h.targets().find(target => target.kind === "group")!;
    expect(group.expanded).toBe(expanded);
    group.setExpanded(false); h.render();
    h.layout("native"); h.render(); h.layout("items"); h.render();
    expect(h.targets().find(target => target.kind === "group")!.expanded).toBe(false);
  });

  it("does not create live hosts for placeholders, early IDs or missing end evidence", () => {
    vi.useFakeTimers();
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1", "bash", { command: "printf one" });
    h.parent.updateResult(result([call("p/1", "bash", "running")]), true);
    expect(h.render()).toContain("Detailed result unavailable");
    expect(vi.getTimerCount()).toBe(0);
    h.nestedEnd("p/1", "bash", "FINISHED-SHELL");
    expect(h.render()).toContain("FINISHED-SHELL");
    expect(vi.getTimerCount()).toBe(0);
    h.chat.clear(); const before = h.requests.mock.calls.length;
    vi.advanceTimersByTime(5000); expect(h.requests).toHaveBeenCalledTimes(before);
  });

  it("detects a native running-shell timer but never starts one for an unawaited child", () => {
    vi.useFakeTimers();
    const h = fixture({ expanded: true });
    const native = new ToolExecutionComponent("bash", "control", { command: "printf control" }, {},
      h.mode.getRegisteredToolDefinition("bash"), { requestRender: h.requests } as never, "/tmp");
    native.markExecutionStarted(); native.updateResult({ content: [{ type: "text", text: "partial" }], isError: false }, true);
    expect(vi.getTimerCount()).toBe(1);
    native.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
    expect(vi.getTimerCount()).toBe(0);

    h.start(); h.nestedStart("p/1", "bash", { command: "printf detached" });
    h.parent.updateResult(result([call("p/?", "bash", "cancelled")]), false);
    h.nestedEnd("p/1", "bash", "LATE-RESULT");
    expect(h.render()).toContain("Detailed result unavailable");
    expect(h.render()).not.toContain("LATE-RESULT");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["competing card", "duplicate start", "different ID"])("rechecks the open partial Code row immediately after %s", event => {
    const h = fixture({expanded: true, child: {renderResult: () => new Text("LIVE BODY", 0, 0)}});
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), true);
    const initial = h.render();
    expect(initial).toContain("LIVE BODY");
    expect(initial).toContain("(1 line)");
    const slot = h.chat.children[0]!;
    h.bulk(() => {
      if (event === "duplicate start") h.start();
      else h.chat.addChild(h.tool("codemode", event === "different ID" ? "q" : "p", {code: "other()"}));
      const immediate = slot.render(100).map(stripTerminalSequences).join("\n");
      if (event === "different ID") expect(immediate).toContain("LIVE BODY");
      else expect(immediate).not.toMatch(/LIVE BODY|\(1 line\)|\(0\.0s\)|Recorded duration/);
    });
  });

  it.each(["before start", "after start", "after a child result"])("keeps duplicate partial parents metadata-only when the second arrives %s", timing => {
    let invalidate: (() => void) | undefined;
    const childResult = vi.fn<NonNullable<ToolRenderers["renderResult"]>>((_value, _options, _theme, ctx) => {
      invalidate = ctx.invalidate; return new Text("AMBIGUOUS-BODY", 0, 0);
    });
    const h = fixture({ expanded: true, child: { renderResult: childResult } });
    const other = new ToolExecutionComponent("codemode", "p", { code: "OTHER-CODE" }, {},
      h.mode.getRegisteredToolDefinition("codemode"), { requestRender: h.requests } as never, "/tmp");
    other.setExpanded(true);
    if (timing === "before start") h.chat.addChild(other);
    h.start();
    if (timing === "after a child result") {
      h.nestedStart("p/1"); h.nestedEnd("p/1");
      h.parent.updateResult(result([call("p/1")]), true);
      expect(h.render()).toContain("AMBIGUOUS-BODY");
    }
    const bodiesBefore = childResult.mock.calls.length;
    if (timing !== "before start") h.chat.addChild(other);
    if (timing !== "after a child result") { h.nestedStart("p/1"); h.nestedEnd("p/1"); }
    h.parent.updateResult(result([call("p/1")]), false);
    other.updateResult(result([call("p/1")]), false);

    const visible = h.render();
    expect(h.targets()).toHaveLength(6);
    expect(visible).toContain("Detailed result unavailable");
    expect(visible).not.toContain("AMBIGUOUS-BODY");
    expect(childResult).toHaveBeenCalledTimes(bodiesBefore);
    const requestsBefore = h.requests.mock.calls.length;
    invalidate?.(); expect(h.requests).toHaveBeenCalledTimes(requestsBefore);
  });

  it("drops unknown-parent late events in a fresh runtime without retaining them for a later parent", () => {
    const h = fixture({ expanded: true });
    h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "STALE-PAYLOAD");
    h.start();
    h.nestedEnd("p/1", "read", "LATE-END-WITHOUT-START");
    h.nestedStart("p/2"); h.nestedEnd("p/2", "read", "CURRENT-PAYLOAD");
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false);

    const visible = h.render();
    expect(visible).toContain("Detailed result unavailable"); expect(visible).toContain("CURRENT-PAYLOAD");
    expect(visible).not.toContain("STALE-PAYLOAD"); expect(visible).not.toContain("LATE-END-WITHOUT-START");
  });

  it.each(["items", "flat"] as const)("preserves the Code summary in %s when only the original body is available", layout => {
    const h = fixture({ expanded: true, codemodeRegistered: false, layout });
    h.parent.updateResult(result([call("p/1")], "HISTORY-OUTPUT"), false);
    expect(h.render()).toContain("Ran code · 1 recorded call"); expect(h.render()).toContain("HISTORY-OUTPUT");
    expect(h.render()).not.toContain(" (original)");
    expect(h.render()).not.toContain("— error"); expect(h.targets()).toHaveLength(1);
    expect(h.chat.children[0]!.render(100)).toEqual(h.parent.render(100));

    h.layout("native");
    expect(h.render()).toContain("Ran code · 1 recorded call"); expect(h.render()).toContain("HISTORY-OUTPUT");
    expect(h.render()).not.toContain(" (original)");
  });

  it("does not let a finished Read with the same ID compete for an unrecorded native call at settlement", () => {
    const h = fixture({expanded: true});
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "LIVE-PAYLOAD");
    h.parent.updateResult(result([call("p/1")]), false);
    expect(h.render()).toContain("LIVE-PAYLOAD");
    const other = h.tool("read", "p", {path: "other.txt"});
    other.updateResult({content: [{type: "text", text: "unrelated"}], isError: false}, false);
    h.chat.addChild(other); h.emit("turn_end", {});
    expect(h.render()).toContain("LIVE-PAYLOAD");
  });

  it("shows completed history as items without adopting another live execution's evidence", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "LIVE-PAYLOAD");
    const restored = new ToolExecutionComponent("codemode", "p", { code: "HISTORY-CODE" }, {},
      h.mode.getRegisteredToolDefinition("codemode"), { requestRender: h.requests } as never, "/tmp");
    restored.updateResult(result([call("p/1")], "HISTORY-OUTPUT"), false); restored.setExpanded(true);
    h.chat.addChild(restored);
    const visible = h.render();
    expect(visible).toContain("Ran code"); expect(visible).toContain("Call"); expect(visible).toContain("HISTORY-OUTPUT");
    expect(visible).toContain("Detailed result unavailable"); expect(visible).not.toContain("LIVE-PAYLOAD");

    h.parent.updateResult(result([call("p/1")]), false);
    expect(h.render()).toContain("LIVE-PAYLOAD");
  });

  it("refreshes final activity without accepting stale progress", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    const activity = call("p/1"), final = { ...result([activity], "FINAL-OUTPUT"), durationMs: 1200 };
    h.parent.updateResult(final, false);
    h.render();
    const before = h.targets()[0]!.label;
    activity.name = "write";
    h.parent.invalidate();
    h.render(); const current = h.targets()[0]!.label;
    expect(current).not.toBe(before);
    expect(current).toContain("1 recorded call (1.2s)");
    h.parent.updateResult({ ...result([call("p/2", "write", "running")], "LATE-PARTIAL"), isError: true }, true);
    const after = h.render();
    expect(h.targets()[0]!.label).toBe(current);
    expect(after).not.toContain("CHILD-RESULT"); expect(after).toContain("FINAL-OUTPUT"); expect(after).not.toContain("LATE-PARTIAL");
  });

  it("retires a rich body omitted from the final snapshot, but preserves it during a temporary partial shrink", () => {
    let invalidate: (() => void) | undefined;
    const h = fixture({ expanded: true, child: { renderResult(_value, _options, _theme, ctx) {
      invalidate = ctx.invalidate; return new Text("RICH", 0, 0);
    } } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), true); expect(h.render()).toContain("RICH");
    const target = h.targets()[2]!;
    h.parent.updateResult(result([]), true); h.render();
    h.parent.updateResult(result([call("p/1")]), true); h.render(); expect(h.targets()[2]).toBe(target);
    h.parent.updateResult(result([]), false); h.render();
    const before = h.requests.mock.calls.length;
    invalidate!(); expect(h.requests).toHaveBeenCalledTimes(before);
    expect(h.targets()).toHaveLength(2);
  });

  it("uses the original parent rather than stale items after malformed replacement metadata", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), true); h.render(); expect(h.targets()).toHaveLength(3);
    const facts = h.runtime.bind(h.parent as unknown as NativeToolComponent)!.facts, matched = facts.matched(facts.records![0]!)!;
    expect(h.runtime.input(matched)?.result.content).toBeDefined();
    h.parent.updateResult({ content: [{ type: "text", text: "CURRENT-ORIGINAL" }], details: {}, isError: false }, true);
    expect(h.render()).toContain("CURRENT-ORIGINAL"); expect(h.targets()).toHaveLength(1);
    expect(h.chat.children[0]!.render(100)).toEqual(h.parent.render(100));
    expect(h.runtime.input(matched)).toBeUndefined();
  });

  it("restores the actual parent slot when a dynamic decoration failure releases its source wrapper", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), true); h.render();
    const facts = h.runtime.bind(h.parent as unknown as NativeToolComponent)!.facts, proof = facts.matched(facts.records![0]!)!;
    expect(h.runtime.input(proof)).toBeDefined();
    h.requests.mockImplementation(() => { throw new Error("redraw unavailable"); });
    expect(() => h.parent.updateResult(result([call("p/1")], "LATEST-NATIVE"), false)).not.toThrow();
    h.requests.mockImplementation(() => {});
    expect(h.render()).toContain("LATEST-NATIVE");
    expect(h.chat.children).toContain(h.parent);
    expect(h.targets()).toHaveLength(0);
    expect(h.runtime.input(proof)).toBeUndefined();
  });

  it("retains both child return and equal script print, without duplicate painting of the original parent", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "SHARED-VALUE");
    h.parent.updateResult(result([call("p/1")], "SHARED-VALUE"), false);
    expect(h.render().split("SHARED-VALUE")).toHaveLength(3);
    expect(h.render()).not.toContain("ORIGINAL-AGGREGATE");
  });

  it("keeps the current result, a healthy sibling and Script output when one child body throws", () => {
    let stale: (() => void) | undefined;
    const renderBroken = vi.fn(() => { throw new Error("late render"); });
    const h = fixture({ expanded: true, child: { renderShell: "self", renderCall: (_args, _theme, ctx) => {
      if (ctx.toolCallId !== "p/1") return new Text("HEALTHY-CALL-RENDERER", 0, 0);
      stale = ctx.invalidate;
      return { render: renderBroken, invalidate() {} };
    } } });
    h.start();
    h.nestedStart("p/1", "read", {path: "/tmp/current-original.txt"});
    h.nestedEnd("p/1", "read", "CURRENT-ORIGINAL-RESULT");
    h.nestedStart("p/2", "read", {path: "/tmp/healthy.txt"});
    h.nestedEnd("p/2", "read", "HEALTHY-RESULT");
    h.parent.updateResult(result([call("p/1"), call("p/2")], "SCRIPT-OUTPUT"), false);

    const visible = h.render();
    expect(visible).not.toContain("ORIGINAL-AGGREGATE");
    expect(visible).toContain('"path": "/tmp/current-original.txt"');
    expect(visible).toContain("CURRENT-ORIGINAL-RESULT");
    expect(visible).toContain("HEALTHY-CALL-RENDERER");
    expect(visible).toContain("HEALTHY-RESULT");
    expect(visible.split("SCRIPT-OUTPUT")).toHaveLength(2);
    expect(visible).not.toMatch(/failed|Error:/);
    const member = h.targets().find(target => target.label.includes("current-original.txt"))!;
    expect(member.expanded).toBe(true);

    h.requests.mockClear();
    expect(stale).toBeTypeOf("function");
    expect(() => stale!()).not.toThrow();
    expect(h.requests).not.toHaveBeenCalled();
    expect(h.render()).toBe(visible);
    expect(renderBroken).toHaveBeenCalledOnce();
    member.setExpanded(false);
    expect(h.render()).not.toContain("CURRENT-ORIGINAL-RESULT");
    expect(h.render()).toContain("HEALTHY-RESULT");
    expect(Reflect.get(h.parent, "rendererState").show).toBe(false);
  });

  it("never gives a selected child renderer just half of a result", () => {
    const output = "x".repeat(1_100_000);
    const h = fixture({expanded: true, child: {
      renderResult: value => new Text(value.structuredContent && typeof value.structuredContent === "object" &&
        "output" in value.structuredContent && value.structuredContent.output === output ? "COMPLETE" : "PARTIAL", 0, 0),
    }});
    const finish = (id: string, structuredContent: unknown) => {
      h.nestedStart(id);
      h.emit("tool_execution_end", {toolCallId: id, parentToolCallId: "p", toolName: "read", isError: false,
        result: {content: [{type: "text", text: "FALLBACK-" + id}], details: {output: ""}, structuredContent}});
    };

    h.start();
    finish("p/1", {output});
    const unreadable = Object.defineProperty({}, "output", {enumerable: true, get: () => "hidden"});
    finish("p/2", unreadable);
    h.parent.updateResult(result([call("p/1"), call("p/2")], "SCRIPT-OUTPUT"), false);

    expect(h.render()).toMatch(/COMPLETE[\s\S]*FALLBACK-p\/2[\s\S]*SCRIPT-OUTPUT/);
    expect(h.render()).not.toMatch(/PARTIAL|FALLBACK-p\/1/);
  });

  it("does not keep using a selected renderer whose construction Pi catches", () => {
    const build = vi.fn(() => { throw new Error("result component construction"); });
    const h = fixture({ expanded: true, child: {
      renderCall: () => new Text("SELECTED-CALL-BODY", 0, 0),
      renderResult: build,
    } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "VERIFIED-RESULT");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    expect(h.render()).toContain("VERIFIED-RESULT");
    expect(h.render()).toContain("SCRIPT-OUTPUT");
    expect(h.render()).not.toMatch(/SELECTED-CALL-BODY|ORIGINAL-AGGREGATE/);
    const attempts = build.mock.calls.length;
    expect(attempts).toBeGreaterThan(0);
    h.padding(2);
    expect(h.render()).toContain("VERIFIED-RESULT");
    expect(build).toHaveBeenCalledTimes(attempts);
  });

  it("isolates a mounted child that fails when its renderer requests a refresh", () => {
    let invalidate: (() => void) | undefined, broken = false;
    const h = fixture({ expanded: true, child: { renderShell: "self", renderCall: (_args, _theme, ctx) => {
      invalidate = ctx.invalidate;
      return {
        render: () => ["MOUNTED-CALL"],
        invalidate() { if (broken) throw new Error("renderer invalidation failed"); },
      };
    } } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    expect(h.render()).toContain("MOUNTED-CALL");
    expect(invalidate).toBeTypeOf("function");
    const refresh = invalidate!;
    broken = true;
    expect(() => refresh()).not.toThrow();
    const visible = h.render();
    expect(visible).toContain("CHILD-RESULT");
    expect(visible).toContain("SCRIPT-OUTPUT");
    expect(visible).not.toMatch(/MOUNTED-CALL|ORIGINAL-AGGREGATE/);
  });

  it("keeps recorded activity and status when even the generic body fails", () => {
    const original = ToolExecutionComponent.prototype.render;
    const broken = vi.fn(() => { throw new Error("host cannot render this child"); });
    vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function (this: ToolExecutionComponent, width) {
      return Reflect.get(this, "toolCallId") === "p/1" ? broken() : original.call(this, width);
    });
    const h = fixture({ expanded: true, child: { renderCall: () => new Text("SELECTED-CALL-BODY", 0, 0) } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1", "read", "UNRENDERABLE-RESULT");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    expect(h.render()).toContain("Status: ok");
    expect(h.render()).toContain("Detailed result unavailable");
    expect(h.render()).toContain("SCRIPT-OUTPUT");
    expect(h.render()).not.toMatch(/UNRENDERABLE-RESULT|ORIGINAL-AGGREGATE|failed/);
    expect(broken).toHaveBeenCalledTimes(2);
  });

  it("keeps Original fallback for a shared Script output rendering failure", () => {
    const original = ToolExecutionComponent.prototype.render;
    vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function (this: ToolExecutionComponent, width) {
      if (Reflect.get(this, "toolName") === "pi-transcript-ui:codemode-output") throw new Error("output renderer failed");
      return original.call(this, width);
    });
    const h = fixture({ expanded: true });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    const visible = h.render();
    expect(visible).toContain("ORIGINAL-AGGREGATE");
    expect(visible.split("SCRIPT-OUTPUT")).toHaveLength(2);
    expect(h.chat.children[0]!.render(100)).toEqual(h.parent.render(100));
    expect(h.targets()).toHaveLength(1);
  });

  it("retires a faulty body for the binding even across a layout switch", () => {
    let fail = true;
    const render = vi.fn(() => { if (fail) throw new Error("controlled view failure"); return ["RECOVERED-BODY"]; });
    const h = fixture({ expanded: true, child: { renderCall: () => ({ render, invalidate() {} }) } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), false);
    expect(h.render()).toContain("CHILD-RESULT");
    expect(h.render()).not.toContain("ORIGINAL-AGGREGATE");
    const attempts = render.mock.calls.length;
    fail = false;
    expect(h.render()).toContain("CHILD-RESULT"); expect(render).toHaveBeenCalledTimes(attempts);
    h.layout("native"); h.render(); h.layout("items");
    expect(h.render()).toContain("CHILD-RESULT");
    expect(render).toHaveBeenCalledTimes(attempts);
  });

  it("preserves direct native array insertions and current padding on original restoration", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false); h.render();
    const list = h.chat.children, later = new Text("LATER-NATIVE", 0, 0);
    h.chat.children.splice(0, 0, later);
    h.padding(3); expect(h.render()).toContain("LATER-NATIVE"); expect(h.chat.children).toBe(list);
    h.layout("native"); h.render(); expect(h.chat.children[1]!.render(100)).toEqual(h.parent.render(100));
    expect(Reflect.get(h.parent, "outputPad")).toBe(3);
    expect(h.chat.children[0]).toBe(later);
  });

  it.each([false, true])("preserves latest native collections and removal by actual parent (accessors: %s)", accessorChildren => {
    const h = fixture({ expanded: true, accessorChildren }); h.start();
    h.parent.updateResult(result([], "SCRIPT-OUTPUT"), false); h.render();
    const later = new Text("LATER-NATIVE", 0, 0), projected = h.chat.children[0]!;
    const latest = [later, projected]; h.chat.children = latest;
    expect(h.render()).toContain("SCRIPT-OUTPUT"); expect(h.chat.children).toBe(latest);
    h.chat.removeChild(h.parent);
    expect(h.render()).toContain("LATER-NATIVE"); expect(h.render()).not.toContain("SCRIPT-OUTPUT");
    expect(h.chat.children).toEqual([later]); expect(h.targets()).toHaveLength(0);
    h.layout("native"); expect(h.chat.children).toEqual([later]);
  });

  it("enters a Code group by keyboard and falls back to its surviving parent on removal", () => {
    const h = fixture();
    h.start();
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false);
    h.render();
    const navigation = new ToolNavigation(h.targets);
    const group = h.targets().find(target => target.kind === "group")!;
    expect(navigation.view().selected).toBe(group);
    expect(group.expanded).toBe(false);
    navigation.act("right");
    h.render();
    expect(group.expanded).toBe(true);
    expect(navigation.view().selected).toBe(group);
    navigation.act("right");
    expect(navigation.view().selected).toBe(h.targets().find(target => target.parent === group));

    h.runtime.shutdown(); h.render();
    expect(navigation.view().selected).toBe(h.targets()[0]);
  });

  it("retains the native call slot of a rich nested renderer, not just renderResult", () => {
    const h = fixture({ expanded: true, child: { renderShell: "self", renderCall: () => new Text("REQUEST-DIFF", 0, 0),
      renderResult: () => new Text("APPLIED-RECEIPT", 0, 0) } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1"); h.parent.updateResult(result([call("p/1")]), false);
    const rendered = h.render();
    expect(rendered).toContain("REQUEST-DIFF"); expect(rendered).toContain("APPLIED-RECEIPT");
  });

  it("keeps actual-call shared state and separate previous components through output formatting and reflow", () => {
    const callStates: object[] = [], resultStates: object[] = [], callSlots: Component[] = [], resultSlots: Component[] = [];
    let invalidate: (() => void) | undefined;
    const h = fixture({expanded: true, child: {
      renderCall(_args, _theme, ctx) {
        callStates.push(ctx.state);
        const component = ctx.lastComponent instanceof Text ? ctx.lastComponent : new Text("", 0, 0);
        component.setText(ctx.state.applied ? "APPLIED CALL DIFF" : "PENDING CALL"); callSlots.push(component);
        return component;
      },
      renderResult(_value, _options, _theme, ctx) {
        resultStates.push(ctx.state); invalidate = ctx.invalidate;
        ctx.state.applied = true;
        const component = ctx.lastComponent instanceof Text ? ctx.lastComponent : new Text("APPLIED RECEIPT", 0, 0);
        resultSlots.push(component); return component;
      },
    }});
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], '{"value":1}'), false);
    h.render(); h.render();
    expect(h.render()).toContain("APPLIED CALL DIFF"); expect(h.render()).toContain("APPLIED RECEIPT");
    expect(h.render().split("\n").map(line => line.trimEnd()).join("\n")).toContain('{\n  "value": 1\n}');
    const before = h.requests.mock.calls.length;
    invalidate!(); expect(h.requests.mock.calls.length).toBeGreaterThan(before);
    h.chat.render(40); h.padding(2); h.render();
    expect(new Set([...callStates, ...resultStates]).size).toBe(1);
    expect(new Set(callSlots).size).toBe(1); expect(new Set(resultSlots).size).toBe(1);
    expect(callSlots[0]).not.toBe(resultSlots[0]);
  });

  it("fences late renderer invalidation and public events after removal and session shutdown", () => {
    let invalidate: (() => void) | undefined;
    const h = fixture({ expanded: true, child: { renderResult(_value, _options, _theme, ctx) { invalidate = ctx.invalidate; return new Text("RICH", 0, 0); } } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1"); h.parent.updateResult(result([call("p/1")]), false); h.render();
    expect(invalidate).toBeDefined();
    h.chat.children.splice(0, 1); h.render();
    const before = h.requests.mock.calls.length;
    invalidate!(); expect(h.requests).toHaveBeenCalledTimes(before);
    h.runtime.shutdown(); h.nestedStart("p/9"); h.nestedEnd("p/9");
    expect(h.requests).toHaveBeenCalledTimes(before);
  });

  it("refreshes a body invalidated during rendering without replacing that frame's hit geometry", () => {
    let first = true;
    const clicked = vi.fn();
    const h = fixture({ expanded: true, child: { renderResult(_value, _options, _theme, ctx) {
      return { render() {
        if (first) { first = false; ctx.invalidate(); return ["OLD-FRAME"]; }
        return ["NEW-FRAME", "NEW-SECOND-LINE"];
      }, invalidate() {}, handleMouse: clicked };
    } } });
    h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1"); h.parent.updateResult(result([call("p/1")]), false);
    h.requests.mockClear();
    const firstFrame = h.render();
    expect(h.requests).toHaveBeenCalledOnce();
    expect(firstFrame).toContain("OLD-FRAME"); expect(firstFrame).not.toContain("NEW-SECOND-LINE");
    const scope = h.chat.children[0]!, target = h.targets()[2]!;
    const y = firstFrame.split("\n").findIndex(line => line.includes("OLD-FRAME"));
    const point = {x: 0, y, width: 100, height: firstFrame.split("\n").length,
      screenX: 0, screenY: y, shift: false, alt: false, ctrl: false};
    expect(scope.handleMouse?.({ ...point, type: "wheel", button: "none", wheelDelta: -1 })).toBeUndefined();
    expect(scope.handleMouse?.({ ...point, type: "click", button: "left" })).toEqual({ handled: true });
    expect(clicked).not.toHaveBeenCalled(); expect(target.expanded).toBe(true);
    const refreshed = h.render();
    expect(refreshed).toContain("NEW-FRAME"); expect(refreshed).toContain("NEW-SECOND-LINE");
    expect(refreshed).not.toContain("OLD-FRAME");
  });

  it("keeps native images and preferences beside formatted text without changing original blocks", () => {
    const before = getCapabilities(); setCapabilities({ ...before, images: "kitty" });
    try {
      const h = fixture({ expanded: true }); h.start();
      const image = png();
      const native = { content: [header, {type: "text", text: '{"image":true}'}, image], details: { calls: [] }, isError: false };
      const beforeContent = structuredClone(native.content);
      h.parent.updateResult(native);
      expect(h.chat.render(100).filter(isImageLine)).toHaveLength(1);
      expect(h.render().split("\n").map(line => line.trimEnd()).join("\n")).toContain('{\n  "image": true\n}');
      h.showImages(false);
      h.parent.invalidate();
      expect(h.chat.render(100).filter(isImageLine)).toHaveLength(0);
      h.showImages(true);
      h.parent.invalidate();
      expect(h.chat.render(100).filter(isImageLine)).toHaveLength(1);
      expect(native.content).toEqual(beforeContent);
    } finally { setCapabilities(before); }
  });
});

const toolViewsSource = process.env["PI_TOOL_VIEWS_SOURCE"];
it.skipIf(!toolViewsSource).each([true, false])("reconciles actual Tool Views child callbacks at final-source replacement (Tool Views first: %s)", async installFirst => {
  const {default: install} = await import(pathToFileURL(join(toolViewsSource!, "src/index.ts")).href) as {default(pi: ExtensionAPI): void};
  const root = await mkdtemp(join(tmpdir(), "transcript-tool-views-")), previous = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
  const history = SessionManager.inMemory(root), read = createReadTool(root);
  history.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "read", description: read.description, parameters: read.parameters}]});
  const h = fixture({expanded: true, history, install, installFirst, cwd: root});
  try {
    const assistant = assistantCall("p");
    h.emit("message_start", {message: assistant}); history.appendMessage(assistant); h.emit("message_end", {message: assistant});
    const args = {path: "src/pair.ts"}, body = "const pair = 1;";
    h.start(); h.nestedStart("p/1", "read", args); h.nestedEnd("p/1", "read", body);

    // The selected renderer decides whether a parent revision withdraws its result.
    const direct = h.tool("read", "p/1", args);
    direct.updateResult({content: [{type: "text", text: body}], isError: false, durationMs: 3});
    direct.setExpanded(true);
    const directLines = () => direct.render(100).map(stripTerminalSequences).map(line => line.trim()).filter(Boolean);
    expect(directLines().join("\n")).toContain("1 const pair = 1;");

    h.parent.updateResult(result([call("p/1")], '{"pair":true}'), false);
    expect(h.render()).toContain("Read src/pair.ts"); expect(h.render()).toContain("1 const pair = 1;");
    h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", isError: false, result: result([call("p/1")])});
    const message = {...savedParent([call("p/1")], {complete: true,
      calls: [{id: "p/1", name: "read", arguments: {path: "src/pair.ts"}, status: "ok"}]}),
      content: [header, {type: "text" as const, text: '{"pair":true}'}]};
    history.appendMessage(message); h.emit("message_end", {message}); h.emit("turn_end", {});
    expect(h.render()).toContain("Read src/pair.ts"); expect(h.render()).toContain("1 const pair = 1;");
    const leaf = history.getLeafId();

    message.content = [header, {type: "text", text: "CURRENT-PARENT"}];
    h.emit("message_end", {message}); h.emit("turn_end", {});
    const refreshed = h.render();
    expect(history.getLeafId()).toBe(leaf); expect(refreshed).toContain("CURRENT-PARENT");
    const expected = directLines();
    expect(expected.join("\n")).toContain("Read src/pair.ts");
    expect(refreshed.split("\n").map(line => line.trim())).toEqual(expect.arrayContaining(expected));
    expect(refreshed.includes(body)).toBe(expected.some(line => line.includes(body)));
    expect(refreshed).not.toContain('"pair": true');

    message.details.calls = []; message.nestedCalls.calls = []; message.content = [header, {type: "text", text: "WITHDRAWN"}];
    h.emit("message_end", {message}); h.emit("turn_end", {});
    expect(h.render()).toContain("WITHDRAWN"); expect(h.render()).not.toContain("const pair = 1;");
    expect(h.targets().some(target => target.label.includes("src/pair.ts"))).toBe(false);
    h.emit("agent_end", {});
    expect(h.render()).not.toContain("const pair = 1;");
  } finally {
    h.emit("session_shutdown", {});
    if (previous === undefined) delete process.env["PI_CODING_AGENT_DIR"]; else process.env["PI_CODING_AGENT_DIR"] = previous;
    await rm(root, {recursive: true, force: true});
  }
});

it.skipIf(!toolViewsSource)("keeps actual Tool Views call renderers while output uses the native display path", async () => {
  const {default: install} = await import(pathToFileURL(join(toolViewsSource!, "src/index.ts")).href) as {default(pi: ExtensionAPI): void};
  let renderer: ToolRendererResolver | undefined;
  const shutdown: (() => void)[] = [];
  install({
    registerToolRenderer(value: ToolRendererResolver) { renderer = value; },
    registerCommand() {},
    on(event: string, callback: () => void) { if (event === "session_shutdown") shutdown.push(callback); return () => {}; },
  } as unknown as ExtensionAPI);
  cleanups.push(() => { for (const stop of shutdown) stop(); });
  expect(renderer).toBeDefined();
  const names: string[] = [];
  const h = fixture({expanded: true, renderer: (name, next) => { names.push(name); return renderer!(name, next); }});
  h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
  const native = result([call("p/1")], '{"value":1}'), before = structuredClone(native);
  h.parent.updateResult(native, false);
  const rendered = h.render().split("\n").map(line => line.trimEnd()).join("\n");
  expect(rendered).toContain("Call"); expect(rendered).toContain("Script output");
  expect(rendered).toContain('{\n  "value": 1\n}');
  expect(names).toContain("codemode"); expect(names).toContain("read");
  expect(names).not.toContain("pi-transcript-ui:codemode-output");
  expect(rendered).not.toContain("pi-transcript-ui:codemode-output");
  expect(native).toEqual(before);
});

it.each(["new call", "renamed call", "layout change"])("cancels a Code click across a %s", change => {
  const h = fixture();
  h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
  h.parent.updateResult(result([call("p/1")]), false);
  const screen = fullscreenInput(h.root);
  try {
    const y = h.render().split("\n").findIndex(line => line.includes("file.ts"));
    expect(y).toBeGreaterThanOrEqual(0);
    screen.clickLine(y, { afterPress() {
      if (change === "layout change") h.layout("flat");
      else h.parent.updateResult(result([change === "new call" ? call("p/2") : call("p/1", "bash")]), false);
    } });

    const replacement = h.targets().at(-1)!;
    expect(replacement.expanded).toBe(false);
    screen.clickLine(y);
    expect(replacement.expanded).toBe(true);
  } finally { screen.stop(); }
});

it.each([
  ["a prelude", "NOTE\n==> text 1/2 <==\nFIRST\n==> text 2/2 <==\nSECOND", "Additional output"],
  ["another numbered section", "==> text 1/3 <==\nNEW\n==> text 2/3 <==\nFIRST\n==> text 3/3 <==\nSECOND", "Output 1/3"],
  ["replacement sections", "==> text 1/2 <==\nNEW\n==> text 2/2 <==\nOTHER", "Output 1/2"],
])("does not transfer a click or open body when Script output gains %s", (_, revised, first) => {
  const h = fixture();
  const parts = "==> text 1/2 <==\nFIRST\n==> text 2/2 <==\nSECOND";
  h.parent.updateResult(result([], parts), false);
  h.render();
  const output = h.targets().at(-1)!;
  output.setExpanded(true);
  const screen = fullscreenInput(h.root);
  try {
    h.render();
    h.targets().at(-1)!.setExpanded(true);
    h.parent.updateResult(result([], parts), false);
    const lines = h.render().split("\n");
    expect(lines.some(line => line.includes("SECOND"))).toBe(true);
    const y = lines.findIndex(line => line.includes("Output 1/2"));
    expect(y).toBeGreaterThanOrEqual(0);

    screen.clickLine(y, { afterPress: () => h.parent.updateResult(result([], revised), false) });
    const replacement = h.targets().at(-1)!;
    expect(replacement).not.toBe(output);
    expect(replacement.expanded).toBe(false);
    replacement.setExpanded(true);
    h.render();
    const sections = h.targets().filter(target => target.parent === replacement);
    expect(sections[0]!.label).toContain(first);
    expect(sections[0]!.expanded).toBe(false);
    expect(sections[1]!.expanded).toBe(false);
  } finally { screen.stop(); }
});

it.each([true, false])("keeps a single Script output open only across equivalent deliveries (redraw: %s)", redrawBeforeRelease => {
  const h = fixture();
  const initial = result([], "FIRST BODY");
  h.parent.updateResult(initial, false);
  const screen = fullscreenInput(h.root);
  try {
    const y = h.render().split("\n").findIndex(line => line.includes("▸ Script output"));
    expect(y).toBeGreaterThanOrEqual(0);
    const repeated = structuredClone(initial);
    screen.clickLine(y, {redrawBeforeRelease, afterPress: () => h.parent.updateResult(repeated, false)});
    expect(h.render()).toContain("FIRST BODY");

    repeated.content[1]!.text = "SECOND BODY";
    h.parent.updateResult(repeated, false);
    expect(h.render()).not.toMatch(/FIRST BODY|SECOND BODY/);

    screen.clickLine(y, {redrawBeforeRelease, afterPress: () => h.parent.updateResult(result([], "THIRD BODY"), false)});
    expect(h.render()).not.toContain("THIRD BODY");
    screen.clickLine(y);
    expect(h.render()).toContain("THIRD BODY");
  } finally { screen.stop(); }
});

it.each([[true, true], [true, false], [false, true], [false, false]])
("resolves a pending click on a single observed return when Pi saves it (unchanged: %s, redraw: %s)", async (same, redrawBeforeRelease) => {
  const history = SessionManager.inMemory("/tmp"), h = fixture({nativeCode: true, history});
  history.appendMessage(assistantCall("p"));
  const observed = await h.run('return "OLD-BODY";');
  const y = h.render().split("\n").findIndex(line => line.includes("▸ Script output"));
  expect(y).toBeGreaterThanOrEqual(0);
  const screen = fullscreenInput(h.root);
  try {
    screen.clickLine(y, {redrawBeforeRelease, afterPress() {
      const final = {...savedParent([], {complete: true, calls: []}),
        content: same ? structuredClone(observed.content) : result([], "NEW-BODY").content};
      h.emit("message_end", {message: final});
      history.appendMessage(final); h.emit("turn_end", {});
    }});
    if (same) expect(h.render()).toContain("OLD-BODY");
    else {
      expect(h.render()).not.toMatch(/OLD-BODY|NEW-BODY/);
      screen.clickLine(y);
      expect(h.render()).toContain("NEW-BODY");
    }
  } finally { screen.stop(); }
});

it("routes independent Code disclosure and source controls through Pi native fullscreen", () => {
  const h = fixture();
  h.start();
  for (const n of [1, 2]) {
    const id = `p/${n}`;
    h.nestedStart(id, "read", {path: `/tmp/member-${n}.ts`});
    h.nestedEnd(id, "read", `CHILD-BODY-${n}`);
  }
  h.parent.updateResult(result([call("p/1"), call("p/2")], "==> text 1/2 <==\nSCRIPT-A\n==> text 2/2 <==\nSCRIPT-B"), false);

  const screen = fullscreenInput(h.root);
  const click = (fragment: string) => {
    const line = h.render().split("\n").findIndex(value => value.includes(fragment));
    expect(line, fragment).toBeGreaterThanOrEqual(0);
    screen.clickLine(line);
  };
  try {
    expect(h.render()).not.toContain("SOURCE CONTROL");
    click("▸ Call");
    expect(h.render()).toContain("SOURCE CONTROL");
    expect(h.render()).not.toContain("USER-CODE");
    click("SOURCE CONTROL");
    expect(h.render()).toContain("USER-CODE");

    click("▸ Read 2 files");
    click("member-1.ts");
    expect(h.render()).toContain("CHILD-BODY-1");
    expect(h.render()).not.toContain("CHILD-BODY-2");
    click("▸ Script output (2 sections)");
    click("▸ Output 1/2");
    expect(h.render().split("\n").map(line => line.trim())).toContain("SCRIPT-A");
    click("▸ Output 2/2");
    expect(h.render().split("\n").map(line => line.trim())).toContain("SCRIPT-B");
    click("▾ Output 1/2");

    click("▾ Ran code");
    expect(h.render()).not.toMatch(/SOURCE CONTROL|USER-CODE|CHILD-BODY-|SCRIPT-B/);
    click("▸ Ran code");
    expect(h.render()).toContain("CHILD-BODY-1");
    expect(h.render().split("\n").map(line => line.trim())).not.toContain("SCRIPT-A");

    click("▾ Read 2 files");
    expect(h.render()).not.toContain("CHILD-BODY-1");
    expect(h.render()).toContain("USER-CODE");
    expect(h.render().split("\n").map(line => line.trim())).toContain("SCRIPT-B");
    click("▸ Read 2 files");
    expect(h.render()).toContain("CHILD-BODY-1");
  } finally {
    screen.stop();
  }
});

it("pre-paint Code mount currency: admits the remaining recorded-only card after removal", () => {
  const history = SessionManager.inMemory("/tmp"), h = fixture({history});
  const id = "saved-exec", code = "return 1";
  h.chat.clear();
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  history.appendMessage({...assistantCall(id), content: [{type: "toolCall", id, name: "exec", arguments: {code}}]});
  const saved = {
    role: "toolResult" as const, toolName: "exec", toolCallId: id, timestamp: 3, isError: false,
    content: [{type: "text" as const, text: "SAVED AFTER REMOVAL"}],
    details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false},
  };
  const a = h.tool("exec", id, {code}), b = h.tool("exec", id, {code});
  for (const parent of [a,b]) { parent.updateResult(saved); h.chat.addChild(parent); }
  history.appendMessage(saved);
  const binding = h.runtime.bind(a as unknown as NativeToolComponent);
  expect(binding).toBeDefined();
  const duplicate = h.chat.children.length - 1;
  expect(duplicate).toBeGreaterThanOrEqual(0);
  expect(binding?.facts.available).toBe(false);
  h.chat.removeChild(h.chat.children[duplicate]!);

  const render = vi.spyOn(h.chat,"render");
  h.emit("message_end", {message: saved});
  h.emit("turn_end", {});
  expect(render).not.toHaveBeenCalled();
  render.mockRestore();
  expect(binding?.facts.available).toBe(true);
  expect(binding?.facts.records).toBeUndefined();
});

it("binds live Code to the remaining mounted partial card before the next draw", () => {
  const h = fixture({expanded: true, child: {renderResult: () => new Text("CURRENT CHILD", 0, 0)}});
  const old = h.chat.children.length - 1;
  expect(old).toBeGreaterThanOrEqual(0);
  h.chat.children.splice(old, 1);
  h.start();
  const replacement = h.tool("codemode", "p", {code: "USER-CODE"});
  replacement.setExpanded(true);
  h.chat.addChild(replacement);
  h.nestedStart("p/1"); h.nestedEnd("p/1");
  replacement.updateResult(result([call("p/1")]), false);
  expect(h.render()).toContain("CURRENT CHILD");
});

it("does not transfer captured native Code child evidence to a replacement with the same ID", () => {
  const h = fixture({expanded: true, child: {renderResult: () => new Text("PREVIOUS CHILD", 0, 0)}});
  h.start();
  h.nestedStart("p/1"); h.nestedEnd("p/1");
  h.chat.children.splice(0, 1);
  const replacement = h.tool("codemode", "p", {code: "USER-CODE"});
  replacement.setExpanded(true);
  h.chat.addChild(replacement);
  replacement.updateResult(result([call("p/1")], "INDEPENDENT PARENT OUTPUT"), false);
  const visible = h.render();
  expect(visible).toContain("Script output");
  expect(visible).not.toContain("PREVIOUS CHILD");
});

it.each(["original", "before", "after"] as const)("routes %s assignments before the first draw and only to current outputs", timing => {
  const selected = vi.fn(() => new Text("DEFERRED RESULT", 0, 0));
  const h = fixture({containerExpanded: false, child: {renderResult: selected}});
  const slot = h.chat.children[0] as NativeToolComponent;
  if (timing === "before") slot.setExpanded(true);
  h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
  h.parent.updateResult(result([call("p/1")], "SCRIPT PRINT"), false);
  if (timing === "original") h.parent.setExpanded(true);
  if (timing === "after") slot.setExpanded(true);
  expect(h.chat.children[0]).toBe(slot);
  expect(h.targets().slice(1).map(target => target.expanded)).toEqual(Array(3).fill(timing === "after"));
  expect(selected).not.toHaveBeenCalled();
  expect(h.render().includes("DEFERRED RESULT")).toBe(timing === "after");

  slot.setExpanded(true);
  expect(h.render()).toContain("DEFERRED RESULT");
  h.chat.removeChild(h.parent);
  expect(h.targets()).toHaveLength(0);
  slot.setExpanded(false);
  expect(Reflect.get(h.parent, "expanded")).toBe(true);
});

it.each(["acquire", "draw", "child-only"] as const)("retires a failing shared Call once (%s)", stage => {
  const h = fixture();
  h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
  h.parent.updateResult(result([call("p/1")], "SCRIPT PRINT"), false);
  const binding = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
  const fail = vi.fn((): never => { throw new Error("unavailable Call"); });
  vi.spyOn(binding, "materializeCall").mockImplementation(() => {
    return stage === "acquire" ? fail() : {render: fail, invalidate() {}};
  });

  const slot = h.chat.children[0] as NativeToolComponent;
  slot.setExpanded(true);
  const old = h.targets().find(target => target.label.includes("Call"))!;
  if (stage === "child-only") expect((old as typeof old & Component).render(80)).toEqual([]);
  expect(h.render()).toContain("ORIGINAL-AGGREGATE");
  expect(h.render()).not.toMatch(/▾ Call|▾ Script output|CHILD-RESULT/);
  expect(h.targets().map(target => target.expanded)).toEqual([true]);
  old.setExpanded(false);
  slot.setExpanded(false);
  expect(h.render()).not.toContain("ORIGINAL-AGGREGATE");
  slot.setExpanded(true);
  expect(h.render()).toContain("ORIGINAL-AGGREGATE");
  expect(fail).toHaveBeenCalledTimes(1);
});

it("addresses a long replay before paint and materializes only the requested output", () => {
  const history = SessionManager.inMemory("/tmp");
  const deliveries = Array.from({length: 48}, (_, index) => {
    const id = "saved-" + index;
    history.appendMessage(assistantCall(id));
    const message = savedParent([], {complete: true, calls: []}, id);
    message.content.push({type: "text", text: "OUTPUT " + index});
    history.appendMessage(message);
    return message;
  });
  const h = fixture({history, containerExpanded: false});
  h.chat.clear();
  for (const message of deliveries) {
    const parent = h.tool("codemode", message.toolCallId, {code: "return 1"});
    parent.updateResult(message, false);
    h.chat.addChild(parent);
  }
  const bodies = vi.spyOn(CodemodeParent.prototype, "createOutput");
  const slots = h.chat.children as NativeToolComponent[];
  for (const slot of slots) slot.setExpanded(true);
  const scans = vi.spyOn(history, "getBranch");
  const view = new ToolNavigation(h.targets);
  view.act("up");
  expect(view.view().selected?.expanded).toBe(true);
  expect(bodies).not.toHaveBeenCalled();

  const last = slots.at(-1)!;
  for (const width of [100, 45, 100]) expect(last.render(width).join("\n")).toContain("OUTPUT 47");
  expect(bodies).toHaveBeenCalled();
  expect(new Set(bodies.mock.contexts.map(parent => parent instanceof CodemodeParent && parent.parent.toolCallId))).toEqual(new Set(["saved-47"]));
  expect(scans).not.toHaveBeenCalled();
});

it("keeps a mixed group when a notified duplicate leaves before turn end", () => {
  const {h} = liveSavedReads("flat", 1, {settle: false, historyCalls: new CallHistory()});
  const direct = h.tool("read", "b", {path: "/tmp/other.ts"});
  direct.updateResult({content: [{type: "text", text: "one"}], isError: false}, false);
  h.chat.addChild(direct);
  expect(h.render()).toContain("2 lines");
  const group = h.targets()[0]!;
  group.setExpanded(true); h.render();
  const twin = h.tool("codemode", "batch", {code: "return 1"});
  h.bulk(() => {
    h.chat.addChild(twin); h.chat.removeChild(twin);
  });
  expect(h.render()).toContain("2 lines");
});

function liveSavedReads(layout: "items" | "flat", count: number, {expanded = false, omit = false, render, details, settle = true, historyCalls}: {
  settle?: boolean; historyCalls?: CallHistory;
  expanded?: boolean; omit?: boolean; render?: (id: string) => void; details?: Record<string, number | boolean>;
} = {}) {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, layout, expanded, ...(historyCalls && {calls: historyCalls}), child: {
    renderResult(_value, _options, _theme, ctx) { render?.(ctx.toolCallId); return new Text("NATIVE " + ctx.toolCallId, 0, 0); },
  }});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  history.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "read", description: "", parameters: createReadTool("/tmp").parameters}]});
  const {card, calls, traces, message, requests, delivered} = startSavedReads(h, history, "batch", count, omit, details);
  if (settle) h.emit("turn_end", {});
  return {h, card, history, calls, traces, message, requests, delivered};
}

function startSavedReads(h: ReturnType<typeof fixture>, history: SessionManager, rootId: string, count: number, omit: boolean,
  details?: Record<string, number | boolean>) {
  const parent = {toolCallId: rootId, toolName: "exec", args: {code: "run()"}};
  history.appendMessage({...assistantCall(rootId), content: [{type: "toolCall", id: rootId, name: "exec", arguments: parent.args}]});
  const card = h.tool("exec", rootId, parent.args);
  card.setExpanded(true); h.chat.addChild(card); h.emit("tool_execution_start", parent);
  const requests = Array.from({length: count}, (_, index) => ({path: `original-${index + 1}.txt`}));
  const calls = requests.map((args, index) => ({id: `${rootId}/${index + 1}`, name: "read", status: "ok" as const,
    ...(omit ? {argumentsBytes: 9100} : {arguments: {...args}})}));
  const traces = calls.map(({id, name}, index) => {
    const child = {toolCallId: id, toolName: name, parentToolCallId: rootId};
    const result = {content: [{type: "text" as const, text: "result " + id}], ...(details && {details})};
    h.emit("tool_execution_start", {...child, args: requests[index]});
    h.emit("tool_execution_end", {...child, result, isError: false});
    return {id: "trace-" + id, name, nativeCallIds: [id], status: "done", result: structuredClone(result)};
  });
  const delivered = {content: [{type: "text" as const, text: "batch output"}], isError: false,
    details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false, traces, droppedTraceCount: 0}};
  const message = {role: "toolResult" as const, toolCallId: rootId, toolName: "exec", timestamp: 0,
    ...delivered, nestedCalls: {complete: !omit, calls}};
  h.emit("tool_execution_end", {...parent, result: delivered, isError: false});
  card.updateResult(delivered, false); h.emit("message_start", {message});
  history.appendMessage(message); h.emit("message_end", {message});
  return {card, calls, traces, message, requests, delivered};
}

function restoredReads(layout: "flat" | "items", count: number, indexed = true) {
  const {history, message, calls, traces} = liveSavedReads(layout, count);
  const h = fixture({history, layout, ...(indexed && {calls: new CallHistory()})});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const card = h.tool("exec", message.toolCallId, {code: "run()"});
  card.updateResult(message, false);
  h.chat.addChild(card);
  return {h, calls, traces, card, message, history};
}

it.each(["flat", "items"] as const)("keeps the first restored body open when only the next request changes (%s)", layout => {
  const {h, calls, card} = restoredReads(layout, 2);
  card.setExpanded(true);
  const second = calls[1]!;
  if (!("arguments" in second)) throw new Error("Expected a retained Read request");
  vi.stubEnv("HOME", "/tmp/reader");
  try {
    h.render();
    h.targets().find(item => item.kind === "group")?.setExpanded(true);
    const first = () => h.targets().find(item => item.label.includes("original-1.txt"))!;
    const before = first();
    before.setExpanded(true);
    expect(h.render()).toContain("result batch/1");
    second.arguments.path = "/tmp/reader/second.txt";
    card.invalidate();
    const changed = h.render();
    expect(changed).toContain("~/second.txt");
    expect(changed).not.toContain("original-2.txt");
    expect(changed).toContain("result batch/1");
    vi.stubEnv("HOME", "/tmp/another");
    card.invalidate();
    expect(h.render()).toContain("/tmp/reader/second.txt");
    expect(first().selectionKey).toBe(before.selectionKey);
    before.setExpanded(false);
    expect(h.render()).not.toContain("result batch/1");
  } finally { vi.unstubAllEnvs(); }
});

it.each([false, true])("keeps the other Flat group when a sibling changes (regroup: %s)", regroup => {
  const {h, card, calls, traces} = liveSavedReads("flat", 5, {historyCalls: new CallHistory()});
  const message = assistantCall("tail");
  const tail = regroup ? new AssistantMessageComponent() : undefined;
  if (tail) { tail.updateContent(message, true); h.chat.addChild(tail); }
  calls[2]!.name = traces[2]!.name = "write";
  card.invalidate();
  const initial = h.render();
  expect(initial.match(/2 lines/g)).toHaveLength(2);
  const groups = () => h.targets().filter(row => row.kind === "group");
  const before = groups();
  expect(before.map(group => group.expanded)).toEqual([false, false]);
  const keys = before.map(group => group.selectionKey);
  h.render();

  const folds = vi.spyOn(heading, "foldMembers");
  traces[4]!.result.content[0]!.text += "\nthird";
  card.invalidate();
  tail?.updateContent(message, false);
  const next = h.render();
  expect(next).toContain("2 lines");
  expect(next).toContain("1 line from 1 read");
  expect(folds).toHaveBeenCalledOnce();
  expect(groups().map(group => group.selectionKey)).toEqual(keys);

  before[0]!.setExpanded(true);
  const open = h.render();
  expect(open).toContain("original-1.txt");
  expect(open).not.toContain("original-4.txt");
  expect(groups().map(group => group.expanded)).toEqual([true, false]);
});

function onMatch(calls: CallHistory, visit: (card: {toolCallId: string}) => void) {
  const prepare = calls.prepare.bind(calls);
  vi.spyOn(calls, "prepare").mockImplementation((...args) => {
    const pass = prepare(...args), match = pass.match;
    vi.spyOn(pass, "match").mockImplementation(card => { visit(card); return match(card); });
    return pass;
  });
}

function recordedReads() {
  const history = SessionManager.inMemory("/tmp"), calls = new CallHistory();
  const h = fixture({history, calls});
  h.chat.removeChild(h.parent);
  const name = "read", parameters = createReadTool("/tmp").parameters;
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "", parameters}]});
  function append(id: string) {
    const args = {path: "/" + id};
    const message = {...assistantCall(id), content: [{type: "toolCall" as const, id, name, arguments: args}]};
    const reply = {role: "toolResult" as const, toolName: name, toolCallId: id, timestamp: 1,
      content: [{type: "text" as const, text: id}], isError: false};
    const requestId = history.appendMessage(message);
    const resultId = history.appendMessage(reply);
    const card = h.tool(name, id, args);
    card.updateResult(reply, false);
    return {message, card, requestId, resultId};
  }
  return {h, history, calls, append};
}

it("extends a Read group and changes the intervening reply without rematching earlier cards", () => {
  const {h, history, calls, append} = recordedReads();
  let duringPaint: (() => void) | undefined;
  h.chat.addChild({render() { const act = duringPaint; duringPaint = undefined; act?.(); return []; }, invalidate() {}});
  const first = append("first");
  h.chat.addChild(new AssistantMessageComponent(first.message));
  h.chat.addChild(first.card);
  expect(h.render()).toContain("Read /first (1 line)");
  const visited = new Set<string>();
  onMatch(calls, card => visited.add(card.toolCallId));
  const second = append("second");
  const bridge = new AssistantMessageComponent(second.message);
  h.chat.addChild(bridge);
  h.chat.addChild(second.card);
  expect(h.render()).toContain("Read 2 files (2 lines)");
  expect([...visited]).toEqual(["second"]);

  visited.clear();
  duringPaint = () => bridge.updateContent({...second.message,
    content: [{type: "text", text: "Explanation"}, ...second.message.content]}, false);
  h.chat.addChild(new Text("after", 0, 0));
  h.requests.mockClear();
  expect(h.render()).toContain("Read 2 files");
  expect(h.requests).toHaveBeenCalledOnce();
  const split = h.render();
  expect(split).toContain("Read /first (1 line)");
  expect(split).toContain("Read /second (1 line)");
  expect(split).toContain("Explanation");
  expect(visited.size).toBe(0);
  bridge.updateContent(second.message, false);
  expect(h.render()).toContain("Read 2 files (2 lines)");
  expect(visited.size).toBe(0);

  history.appendMessage(first.message);
  visited.clear();
  const disputed = h.render();
  expect(disputed).not.toContain("Read 2 files");
  expect(disputed).toContain("/second");
  expect(visited.has("first")).toBe(true);
});

it("checks a previously missing insertion ID when its record finally appears", () => {
  const {h, history, append} = recordedReads();
  const first = append("first"), other = append("other");
  history.branch(first.resultId);
  const display = new AssistantMessageComponent(first.message);
  Object.assign(display, {messageId: other.requestId});
  h.chat.addChild(display);
  h.chat.addChild(first.card);
  expect(h.render()).toContain("Read /first (1 line)");
  history.branch(other.resultId);
  h.emit("session_tree", {});
  expect(h.render()).not.toContain("/first");
});

it("distinguishes an ID retry from another recording of the same submission", () => {
  const {h, history, calls, append} = recordedReads();
  const first = append("first");
  const other = {...first.message, content: [{...first.message.content[0]!, arguments: {path: "/other"}}]};
  calls.finalize(first.message, other, new Map(), new Map([["read", createReadTool("/tmp").parameters]]));
  h.chat.addChild(new AssistantMessageComponent(first.message));
  h.chat.addChild(first.card);
  expect(h.render()).toContain("Read /first (1 line)");
  history.appendMessage(structuredClone(other));
  expect(h.render()).toContain("Read /first (1 line)");
  history.appendMessage(other);
  const changed = h.render();
  expect(changed).toContain("/other");
  expect(changed).not.toContain("/first");
});

it.each(["direct", "flat"] as const)("leaves settled %s readers and their folded heading alone while the last command streams", kind => {
  const history = SessionManager.inMemory("/tmp"), calls = new CallHistory();
  const h = fixture({history, layout: "flat", calls});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  history.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "read", description: "", parameters: createReadTool("/tmp").parameters}]});
  const edits = Array.from({length: 5}, (_, i) => {
    const id = "file-" + i;
    if (kind === "flat") {
      const {traces, card} = startSavedReads(h, history, id, 1, false);
      return () => { traces[0]!.result.content[0]!.text += "\nadded"; card.invalidate(); };
    }
    const args = {path: id}, card = h.tool("read", id, args);
    const reply = {content: [{type: "text" as const, text: id}], isError: false};
    history.appendMessage({...assistantCall(id), content: [{type: "toolCall", id, name: "read", arguments: args}]});
    history.appendMessage({...reply, role: "toolResult", toolName: "read", toolCallId: id, timestamp: i + 1});
    card.updateResult(reply, false);
    h.chat.addChild(card);
    return () => { reply.content[0]!.text += "\nadded"; card.invalidate(); };
  });
  h.emit("turn_end", {});
  let change: (() => void) | undefined;
  h.chat.addChild({render() { const act = change; change = undefined; act?.(); return []; }, invalidate() {}});
  const last = h.tool("bash", "shell", {command: "echo first"});
  last.markExecutionStarted();
  h.chat.addChild(last);
  expect(h.render()).toContain("5 lines");
  h.render();

  const visited = new Set<string>();
  onMatch(calls, card => visited.add(card.toolCallId));
  const contributions = vi.spyOn(heading, "headingContribution");
  last.updateArgs({command: "echo second"});
  const streamed = h.render();
  expect(streamed).toContain("echo second");
  expect(streamed).toContain("5 lines");
  expect([...visited]).toEqual(["shell"]);
  expect(contributions).not.toHaveBeenCalled();

  history.appendCustomEntry("unrelated", {});
  const boundary = new AssistantMessageComponent();
  const message = assistantCall("trailing");
  boundary.updateContent(message, true);
  h.chat.addChild(boundary);
  expect(h.render()).toContain("5 lines");
  boundary.updateContent(message, false);
  expect(h.render()).toContain("5 lines");
  expect([...visited]).toEqual(["shell"]);
  expect(contributions).not.toHaveBeenCalled();

  h.requests.mockClear();
  change = edits[2];
  expect(h.render()).toContain("5 lines");
  expect(h.requests).toHaveBeenCalledOnce();
  // The edited saved trace no longer corroborates that live child's line count.
  expect(h.render()).toContain(kind === "flat" ? "4 lines from 4 reads" : "6 lines");
  expect(visited).toEqual(new Set(["shell", "file-2"]));
});

it("keeps both readers of an executing recorded request active without reopening older completed requests", () => {
  const history = SessionManager.inMemory("/tmp"), calls = new CallHistory();
  const h = fixture({history, calls});
  h.chat.removeChild(h.parent);
  const name = "read", parameters = createReadTool("/tmp").parameters;
  history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "", parameters}]});
  const request = (id: string, args: {path: string}) => ({...assistantCall(id),
    content: [{type: "toolCall" as const, id, name, arguments: args}]});
  const prior = {path: "/prior"}, old = h.tool(name, "old", prior);
  const reply = {content: [{type: "text" as const, text: "earlier"}], isError: false};
  history.appendMessage(request("old", prior));
  history.appendMessage({...reply, role: "toolResult", toolName: name, toolCallId: "old", timestamp: 1});
  const display = request("old", prior);
  h.chat.addChild(new AssistantMessageComponent(display));
  old.updateResult(reply, false);
  h.chat.addChild(old);
  h.chat.addChild(new Text("break", 0, 0));

  const args = {path: "/active"}, message = request("active", args);
  calls.finalize(message, message, new Map(), new Map([[name, parameters]]));
  history.appendMessage(message);
  const copies = [h.tool(name, "active", args), h.tool(name, "active", args)];
  for (const card of copies) h.chat.addChild(card);
  expect(h.render()).toContain("Reading /active");
  const visited = new Set<object>();
  onMatch(calls, card => visited.add(card));
  const event = {toolCallId: "active", toolName: name, args};
  for (const result of [undefined, undefined, {content: [{type: "text" as const, text: "one\ntwo"}], isError: false}]) {
    visited.clear();
    calls.execution(event, result);
    const output = h.render();
    expect(output).toContain("Read /prior (1 line)");
    expect(visited.has(old)).toBe(false);
    for (const card of copies) expect(visited.has(card)).toBe(true);
    if (result) expect(output).toContain("Read /active (2 lines)");
  }
  visited.clear();
  history.appendMessage({...reply, role: "toolResult", toolName: name, toolCallId: "active", timestamp: 2});
  expect(h.render()).toContain("Read /active (1 line)");
  expect(visited.has(old)).toBe(false);
  visited.clear();
  calls.execution(event, {content: [{type: "text", text: "late\nreport"}], isError: true});
  expect(h.render()).toContain("Read /active (1 line)");
  expect(visited.has(old)).toBe(false);

  // The display originally shared only its argument object with the recording.
  // Reusing its message for another live call now contradicts that association.
  calls.start(display, new Map([[name, parameters]]));
  expect(h.render()).not.toContain("Read /prior (1 line)");
  expect(visited.has(old)).toBe(true);
});

it.each(["flat", "items"] as const)("reuses a verified absence without treating it as an empty list (%s)", layout => {
  const {h, card, message, traces} = restoredReads(layout, 0);
  const empty = message.nestedCalls;
  Reflect.deleteProperty(message, "nestedCalls");
  const read = vi.fn(() => traces);
  Object.defineProperty(message.details, "traces", {get: read});
  const before = h.render();
  expect(before).toContain("Ran code");
  expect(before).not.toContain("no tool calls");
  expect(read).toHaveBeenCalled();
  read.mockClear();
  expect(h.render()).toBe(before);
  expect(read).not.toHaveBeenCalled();

  message.nestedCalls = empty;
  card.invalidate();
  expect(h.render()).toContain("no tool calls");
  expect(read).toHaveBeenCalled();
});

it.each(["flat", "items"] as const)("recovers the recorder after its absence hides a linked child (%s)", layout => {
  const {h, card, message, traces} = liveSavedReads(layout, 1, {historyCalls: new CallHistory()});
  card.setExpanded(false);
  const recorder = message.nestedCalls;
  const read = vi.fn(() => traces);
  Object.defineProperty(message.details, "traces", {get: read});
  const before = h.render();
  Reflect.deleteProperty(message, "nestedCalls");
  read.mockReturnValue([]);
  card.invalidate();
  expect(h.render()).not.toContain("no tool calls");
  message.nestedCalls = recorder;
  read.mockReturnValue(traces);
  card.invalidate();
  expect(h.render()).toBe(before);
});

it.each(["flat", "items"] as const)("reads a closed restored list again only after a relevant change (%s)", layout => {
  const {h, calls, traces, card, message} = restoredReads(layout, 1);
  const read = vi.fn(() => traces);
  Object.defineProperty(message.details, "traces", {configurable: true, get: read});
  h.render();
  expect(read).toHaveBeenCalled();
  read.mockClear();
  h.targets();
  h.render();
  h.emit("turn_end", {});
  h.emit("agent_end", {});
  expect(read).not.toHaveBeenCalled();
  const first = calls[0]!;
  if (!("arguments" in first)) throw new Error("Expected a retained request");
  first.arguments.path = "changed.txt";
  card.invalidate();
  h.render();
  expect(read).toHaveBeenCalled();
  read.mockClear();
  h.emit("session_tree", {});
  expect(read).toHaveBeenCalled();
  if (layout === "items") card.setExpanded(true);
  expect(h.render()).toContain("changed.txt");
});

it.each(["flat", "items"] as const)("reuses the settled list of a linked execution, but not its authority (%s)", layout => {
  const {h, card, message, traces} = liveSavedReads(layout, 2, {historyCalls: new CallHistory()});
  card.setExpanded(false);
  h.render();
  const read = vi.fn(() => traces);
  Object.defineProperty(message.details, "traces", {configurable: true, get: read});
  h.render();
  h.targets();
  h.emit("turn_end", {});
  h.emit("agent_end", {});
  expect(read).not.toHaveBeenCalled();
  card.invalidate();
  h.render();
  expect(read).toHaveBeenCalled();

  traces[1]!.result.content[0]!.text = "corrected second";
  card.invalidate();
  card.setExpanded(true);
  h.targets().find(item => item.kind === "group")?.setExpanded(true);
  for (const target of h.targets().filter(item => item.label.includes("original-"))) target.setExpanded(true);
  const opened = h.render();
  expect(opened).toContain("NATIVE batch/1");
  expect(opened).toContain("corrected second");
  expect(opened).not.toContain("NATIVE batch/2");
});

it("rechecks the address of a closed list on append without a card update", () => {
  const {h, message, history} = restoredReads("flat", 1);
  expect(h.render()).toContain("original-1.txt");
  const leaf = history.getLeafId()!;
  history.appendMessage({...message});
  expect(h.render()).not.toContain("original-1.txt");
  history.branch(leaf);
  expect(h.render()).toContain("original-1.txt");
});

it("checks only the requested parent on a held disclosure", () => {
  const {h, history, message, traces} = liveSavedReads("flat", 1, {historyCalls: new CallHistory()});
  h.chat.addChild(new Text("break", 0, 0));
  const second = startSavedReads(h, history, "other", 1, false);
  Object.assign(second.calls[0]!, {arguments: {path: "other.txt"}});
  h.emit("turn_end", {});
  h.render();
  const other = h.targets().find(target => target.label.includes("other.txt"))!;
  const read = vi.fn(() => traces);
  Object.defineProperty(message.details, "traces", {configurable: true, get: read});
  other.setExpanded(true);
  expect(other.expanded).toBe(true);
  h.render();
  expect(read).not.toHaveBeenCalled();
});

it.each(["items", "flat"] as const)("does not reread unchanged preview members (%s)", layout => {
  for (const kind of ["expired", "pending", "diagnostic"]) {
    const visits = (size: number) => {
      const {h, card, message, calls, traces} = restoredReads(layout, size);
      if (kind === "expired") {
        message.details.droppedTraceCount = traces.length;
        traces.length = 0;
      } else for (const trace of traces) {
        Reflect.deleteProperty(trace, "result");
        if (kind === "pending") {
          Object.assign(message.details, {status: "yielded", statusPrefix: true});
          Object.assign(trace, {status: "running", nativeCallIds: []});
        } else Object.assign(trace, {error: "reported failure " + trace.id});
      }
      card.invalidate();
      h.render();
      card.setExpanded(true);
      h.targets().find(row => row.kind === "group")?.setExpanded(true);
      for (const target of h.targets().filter(row => row.label.includes("original-"))) target.setExpanded(true);
      const warm = h.render();
      expect(warm.match(/Detailed result unavailable|reported failure/g), kind).toHaveLength(size);
      let members = 0;
      for (const call of calls) {
        const {name} = call;
        Object.defineProperty(call, "name", {get() { members++; return name; }});
      }
      expect(h.render()).toBe(warm);
      expect(members).toBe(0);
    };
    visits(4);
    visits(16);
  }
});

it("refreshes a folded restored count when a sibling is removed", () => {
  const {h, card, calls, traces} = restoredReads("flat", 2);
  h.render();
  const group = h.targets().find(target => target.kind === "group")!;
  group.setExpanded(true);
  const survivor = h.targets().find(target => target.label.includes("original-2.txt"))!;
  group.setExpanded(false);
  expect(h.render()).toContain("2 calls");
  calls.shift(); traces.shift(); card.invalidate();
  survivor.setExpanded(false);
  expect(h.render()).toContain("1 read");
  expect(h.targets().map(row => row.label).join("\n")).not.toContain("2 calls");
});

it.each(["live", "saved", "omitted"] as const)("checks cached detail lines after invalidation (%s)", source => {
  const {h, traces, calls, card, message} = source === "live"
    ? liveSavedReads("flat", 1) : restoredReads("flat", 1);
  if (source === "omitted") {
    Reflect.deleteProperty(calls[0]!, "arguments");
    Object.assign(calls[0]!, {argumentsBytes: 9100});
    message.nestedCalls.complete = false;
    card.invalidate();
  }
  h.render();
  h.targets().find(target => target.kind === "item")!.setExpanded(true);
  const before = source === "live" ? "NATIVE batch/1" : "result batch/1";
  expect(h.render()).toContain(before);
  traces[0]!.result.content[0]!.text = "current preview";
  card.invalidate();
  expect(h.render()).not.toContain(before);
  expect(h.render()).toContain("current preview");
});

it.each(["items", "flat"] as const)("does not replay withdrawn Script output from a cached frame (%s)", layout => {
  const {h, card, message} = restoredReads(layout, 1);
  card.setExpanded(true);
  h.render();
  const script = () => h.targets().find(row => /Script (output|details)/.test(row.label))!;
  script().setExpanded(true);
  expect(h.render()).toContain("batch output");
  message.content[0]!.text = "revised output";
  card.invalidate();
  expect(h.render()).not.toContain("batch output");
  script().setExpanded(true);
  expect(h.render()).toContain("revised output");
});

it("checks a held Flat control and its saved content before using a folded summary", () => {
  const presentation = nextPresentation();
  const {h, card, calls, traces} = restoredReads("flat", 1);
  expect(h.render()).toContain("original-1.txt");
  const target = () => h.targets().find(item => item.label.includes("original-1.txt"))!;
  const held = target();
  h.render();
  const block = traces[0]!.result.content[0]!;
  block.text = "updated before opening";
  card.invalidate();
  held.setExpanded(true);
  const measured = presentation().measureLayout(() => h.render());
  const opened = h.render();
  expect(opened).toBe(measured);
  expect(opened).toContain("updated before opening");
  block.text = "updated while open";
  card.invalidate();
  expect(h.render()).toContain("updated while open");
  held.setExpanded(false);
  h.render();
  const call = calls.pop()!, trace = traces.pop()!;
  card.invalidate();
  held.setExpanded(true);
  expect(held.expanded).toBe(false);
  calls.push(call); traces.push(trace);
  card.invalidate();
  held.setExpanded(true);
  expect(held.expanded).toBe(false);
  expect(target().selectionKey).not.toBe(held.selectionKey);
});

it.each([false, true])("retires a restored flat row withdrawn during paint with notice (indexed: %s)", indexed => {
  const {h, calls, traces, card} = restoredReads("flat", 1, indexed);
  let remove = false;
  h.chat.addChild({invalidate() {}, render() {
    if (remove) { calls.length = traces.length = 0; remove = false; card.invalidate(); }
    return [];
  }});
  const row = () => h.targets().find(item => item.label.includes("original-1.txt"))!;
  expect(h.render()).toContain("original-1.txt");
  const before = row();
  before.setExpanded(false);
  expect(h.render()).toContain("original-1.txt");
  const call = calls[0]!, trace = traces[0]!;
  h.requests.mockClear();
  remove = true;
  expect(h.render()).toContain("original-1.txt");
  expect(h.requests).toHaveBeenCalledOnce();
  h.render();
  calls.push(call); traces.push(trace); card.invalidate();
  before.setExpanded(true);
  expect(before.expanded).toBe(false);
  const restored = row();
  expect(restored.selectionKey).not.toBe(before.selectionKey);
  restored.setExpanded(true);
  expect(h.render()).toContain("result batch/1");
});

it.each(["items", "flat"] as const)("measures saved bodies at their current trace positions before the first paint (%s)", layout => {
  const presentation = nextPresentation();
  const {h, card, traces} = liveSavedReads(layout, 2, {expanded: true});
  h.targets();
  traces.reverse();
  card.invalidate();
  const measured = presentation().measureLayout(() => h.render());
  expect(measured).toContain("NATIVE batch/1");
  expect(measured).toContain("NATIVE batch/2");
  expect(h.render()).toBe(measured);
});

it("settles two saved parents together on turn end", () => {
  const history = SessionManager.inMemory("/tmp");
  const observe = CodemodeRuntime.prototype.observeCurrentMounts;
  const mounts = vi.fn();
  vi.spyOn(CodemodeRuntime.prototype, "observeCurrentMounts").mockImplementationOnce(function(this: CodemodeRuntime, read) {
    return observe.call(this, (...args) => { mounts(); return read(...args); });
  });
  const h = fixture({history, expanded: true});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const entries = ["first", "second"].map(id => {
    const {card} = startSavedReads(h, history, id, 1, false);
    return h.runtime.bind(card as unknown as NativeToolComponent)!;
  });
  mounts.mockClear();
  const branch = vi.spyOn(h.runtime, "branch");
  const settled = entries.map(binding => vi.spyOn(binding, "onSettled"));
  h.emit("turn_end", {});
  expect(branch).toHaveBeenCalledOnce();
  expect(mounts).toHaveBeenCalledOnce();
  for (const [index, binding] of entries.entries()) {
    expect(binding.linked).toBe(true);
    expect(binding.facts.final).toBe(true);
    expect(settled[index]).toHaveBeenCalledOnce();
  }
  const screen = h.render();
  expect(screen).toContain("result first/1");
  expect(screen).toContain("result second/1");
});

it.each(["branch", "mounts", "missing", "linked"])("expires only unlinked saved captures at first settlement (%s)", failure => {
  const history = SessionManager.inMemory("/tmp");
  const observe = CodemodeRuntime.prototype.observeCurrentMounts;
  const failureToScan = new Error("Unavailable mount scan");
  let blocked = false;
  vi.spyOn(CodemodeRuntime.prototype, "observeCurrentMounts").mockImplementationOnce(function(this: CodemodeRuntime, read) {
    return observe.call(this, (...args) => {
      if (blocked) throw failureToScan;
      return read(...args);
    });
  });
  const h = fixture({history, expanded: true, child: {renderResult: () => new Text("RETAINED BODY", 0, 0)}});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const {card} = startSavedReads(h, history, "batch", 1, false);
  const binding = h.runtime.bind(card as unknown as NativeToolComponent)!;
  const leaf = history.getLeafId()!;
  if (failure === "linked") expect(h.render()).toContain("RETAINED BODY");
  expect(binding.linked).toBe(failure === "linked");
  expect(binding.hasLiveEvidence).toBe(true);
  if (failure === "missing") history.branch(history.getEntry(leaf)!.parentId!);
  else if (failure === "mounts") blocked = true;
  else vi.spyOn(h.runtime, "branch").mockReturnValueOnce(undefined);
  try { h.emit("turn_end", {}); }
  catch (error) { expect(error).toBe(failureToScan); }
  expect(binding.hasLiveEvidence).toBe(failure === "linked");
  expect(binding.ownsExecution).toBe(failure === "linked");
  blocked = false;
  if (failure === "missing") history.branch(leaf);
  h.emit("agent_end", {});
  const screen = h.render();
  expect(screen.includes("RETAINED BODY")).toBe(failure === "linked");
  if (failure !== "linked") expect(screen).toContain("result batch/1");
  expect(binding.hasLiveEvidence).toBe(failure === "linked");
});

it("publishes a saved card’s own conflict before first settlement", () => {
  const {h, card, delivered} = liveSavedReads("items", 1, {expanded: true, settle: false});
  expect(h.render()).toContain("NATIVE batch/1");
  const binding = h.runtime.bind(card as unknown as NativeToolComponent)!;
  expect(binding.linked).toBe(true);
  const twin = h.tool("read", "batch", {path: "other.txt"});
  h.bulk(() => {
    h.chat.children.push(twin);
    card.updateResult(delivered, false);
    expect(binding.linked).toBe(false);
    expect(binding.ownsExecution).toBe(false);
    expect(binding.current?.available).toBe(false);
    h.chat.children.pop();
  });
  h.emit("turn_end", {});
  const recovered = h.render();
  expect(recovered).toContain("result batch/1");
  expect(recovered).not.toContain("NATIVE batch/1");
});

it("does not retire a saved child on a superseded update read", () => {
  const {h, card, message, delivered} = liveSavedReads("items", 1, {expanded: true});
  expect(h.render()).toContain("NATIVE batch/1");
  const original = message.details;
  let superseded = false;
  Object.defineProperty(message, "details", {configurable: true, get() {
    if (!h.runtime.branch()) return original;
    superseded = true;
    return undefined;
  }});
  card.updateResult(delivered, false);
  expect(superseded).toBe(true);
  Object.defineProperty(message, "details", {value: original});
  expect(h.render()).toContain("NATIVE batch/1");
});

it.each(["items", "flat"] as const)("links the parent before reading a damaged first trace (%s)", layout => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, layout, expanded: true, child: {
    renderResult: (_result, _options, _theme, ctx) => new Text("LIVE " + ctx.toolCallId, 0, 0),
  }});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const {traces} = startSavedReads(h, history, "batch", 2, false);
  const first = traces[0]!, original = first.result;
  Object.assign(first, {result: null});
  h.emit("turn_end", {});
  first.result = original;
  h.render();
  for (const row of h.targets().filter(target => target.kind === "group")) row.setExpanded(true);
  expect(h.render()).toContain("LIVE batch/2");
  expect(h.render()).toContain("LIVE batch/1");
});

it.each(["items", "flat"] as const)("checks outcome and hidden replacements independently of request access (%s)", layout => {
  const {h, calls, traces, card} = liveSavedReads(layout, 2, {expanded: true});
  const first = calls[0]!, trace = traces[0]!, result = trace.result;
  expect(h.render()).toContain("NATIVE batch/1");
  for (const [target, key, value] of [[first, "status", "error"], [result, "isError", true]] as const) {
    const old = Object.getOwnPropertyDescriptor(target, key);
    Object.assign(target, {[key]: value});
    card.invalidate();
    const current = h.render();
    expect(current).not.toContain("NATIVE batch/1");
    expect(current).toContain("NATIVE batch/2");
    if (old) Object.defineProperty(target, key, old);
    else Reflect.deleteProperty(target, key);
    card.invalidate();
    expect(h.render()).toContain("NATIVE batch/1");
  }
  if (!("arguments" in first)) throw new Error("Expected the first request");
  const args = first.arguments;
  Object.assign(first, {arguments: {path: "different.txt"}});
  card.invalidate();
  expect(h.render()).not.toContain("NATIVE batch/1");
  h.replace("native"); h.render();
  h.replace(layout === "items" ? "flat" : "items");
  expect(h.render()).not.toContain("NATIVE batch/1");
  Object.assign(first, {arguments: args});
  card.invalidate();
  expect(h.render()).toContain("NATIVE batch/1");
  Object.assign(first, {arguments: {path: "different.txt"}});
  card.invalidate();
  expect(h.render()).not.toContain("NATIVE batch/1");
  Object.assign(first, {status: "error"});
  trace.result = {content: [{type: "text", text: "REPLACEMENT"}]};
  card.invalidate();
  h.render();
  Object.assign(first, {arguments: args, status: "ok"});
  trace.result = result;
  card.invalidate();
  expect(h.render()).not.toContain("NATIVE batch/1");
  expect(h.render()).toContain("NATIVE batch/2");
});

it.each(["items", "flat"] as const)("checks all missing traces before expiring any result (%s)", layout => {
  const {h, card, traces, message} = liveSavedReads(layout, 2, {expanded: true});
  expect(h.render()).toContain("NATIVE batch/1");
  for (const dropped of [1, 2]) {
    const saved = traces.splice(0);
    message.details.droppedTraceCount = dropped;
    card.invalidate();
    expect(h.render()).not.toContain("NATIVE batch/1");
    traces.push(...saved);
    message.details.droppedTraceCount = 0;
    card.invalidate();
    expect(h.render().includes("NATIVE batch/1")).toBe(dropped === 1);
  }
});

it.each(["items", "flat"] as const)("retains a linked saved child's unreadable first trace independently (%s)", layout => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, layout, expanded: true});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const {traces, card} = startSavedReads(h, history, "batch", 2, false);
  const first = traces[0]!, original = first.result;
  Object.defineProperty(first, "result", {configurable: true, get() { throw new Error("not ready"); }});
  h.emit("turn_end", {});
  for (const row of h.targets().filter(target => target.kind === "group")) row.setExpanded(true);
  const initial = h.render();
  expect(initial).not.toContain("result batch/1");
  expect(initial).toContain("result batch/2");
  Object.defineProperty(first, "result", {value: original});
  card.invalidate();
  const recovered = h.render();
  expect(recovered).toContain("result batch/1");
  expect(recovered).toContain("result batch/2");
});

it.each(["slot", "parent", "group", "child", "none"])("orders a Code slot assignment before a nested %s assignment", kind => {
  for (const bulk of [true, false]) {
    const h = fixture();
    h.start();
    for (const id of ["p/1", "p/2"]) {
      h.nestedStart(id, "read", {path: "/" + id});
      h.nestedEnd(id, "read", "DATA " + id);
    }
    h.parent.updateResult(result([call("p/1"), call("p/2")], "FINAL"), false);
    h.render();
    const group = h.targets().find(t => t.kind === "group")!;
    group.setExpanded(true);
    const child = h.targets().find(t => t.label.includes("/p/1"))!;
    group.setExpanded(false);
    const parent = h.parent as unknown as NativeToolComponent;
    const slot = h.chat.children[0] as NativeToolComponent;
    const def = parent.toolDefinition!;
    let fired = false;
    parent.toolDefinition = Object.assign({}, def, {renderResult() {
      if (!fired) {
        fired = true;
        parent.toolDefinition = def;
        if (kind === "slot") slot.setExpanded(false);
        if (kind === "parent") parent.setExpanded(false);
        if (kind === "group") group.setExpanded(false);
        if (kind === "child") child.setExpanded(false);
      }
      return new Text("original", 0, 0);
    }});
    if (bulk) h.bulk(() => slot.setExpanded(true));
    else slot.setExpanded(true);
    expect(fired).toBe(true);
    expect(parent.expanded).toBe(kind !== "slot" && kind !== "parent");
    expect(group.expanded).toBe(kind !== "slot" && kind !== "group");
    if (!parent.expanded) parent.setExpanded(true);
    group.setExpanded(true);
    const view = h.render();
    expect(view.includes("DATA p/1")).toBe(kind !== "slot" && kind !== "child");
    expect(view.includes("DATA p/2")).toBe(kind !== "slot");
  }
});

it("keeps the order of surviving child choices when a settings cleanup fails", () => {
  const original = CodemodeRuntime.prototype.observeCurrentMounts;
  const cleanup = vi.fn();
  vi.spyOn(CodemodeRuntime.prototype, "observeCurrentMounts").mockImplementationOnce(function(this: CodemodeRuntime, read) {
    const stop = original.call(this, read);
    return () => { stop(); cleanup(); throw new Error("broken mount reader release"); };
  });
  const h = fixture();
  h.start(); h.nestedStart("p/1", "read", {path: "/seen"}); h.nestedEnd("p/1");
  h.parent.updateResult(result([call("p/1")]), false);
  const held = h.targets().find(t => t.label.includes("/seen"))!;
  held.setExpanded(true); held.setExpanded(false);
  h.replace("items");
  expect(cleanup).toHaveBeenCalledOnce();
  const nav = new ToolNavigation(h.targets);
  const current = nav.view().selected!;
  expect(current.label).toContain("/seen");
  nav.act("toggle");
  expect(current.expanded).toBe(true);
});

it("consumes a new direct member's reveal once across Flat, Items and Flat settings", () => {
  const {h} = liveSavedReads("flat", 1);
  function append(id: string) {
    const card = h.tool("read", id, {path: id + ".txt"});
    card.updateResult({content: [{type: "text", text: id}], isError: false}, false);
    h.chat.addChild(card);
    return card;
  }
  append("adjacent");
  h.replace("flat");
  const initial = h.targets()[0]!;
  expect(initial.kind).toBe("group");
  initial.setExpanded(false);
  h.bulk(() => {
    append("new").setExpanded(true);
    h.replace("items");
  });
  const items = h.targets();
  expect(items[0]!.expanded).toBe(true);
  expect(items.some(row => row.label.includes("new.txt") && row.expanded)).toBe(true);
  items[0]!.setExpanded(false);
  h.replace("flat");
  const restored = h.targets()[0]!;
  expect(restored.kind).toBe("group");
  expect(restored.expanded).toBe(false);
  restored.setExpanded(true);
  expect(h.targets().some(row => row.label.includes("new.txt") && row.expanded)).toBe(true);
});

it.each(["member", "member twice", "no close", "no reveal"])("keeps singleton close history through settings replacement (%s)", mode => {
  const {h, card} = liveSavedReads("flat", 1);
  const gap = new Text("gap", 0, 0), gap2 = new Text("other", 0, 0);
  h.chat.addChild(gap);
  function read(id: string) {
    const t = h.tool("read", id, {path: id});
    t.updateResult({content: [{type: "text", text: "ok"}], isError: false}, false);
    h.chat.addChild(t);
    return t;
  }
  const a = read("a") as unknown as NativeToolComponent, b = read("b");
  h.chat.addChild(gap2); read("c"); read("d");
  const group = h.targets().find(t => t.kind === "group")!;
  if (mode !== "no reveal") card.setExpanded(true);
  if (mode !== "no close") group.setExpanded(false);
  h.chat.removeChild(b);
  expect(h.targets().filter(t => t.kind === "group")).toHaveLength(1);
  h.chat.removeChild(gap2); h.chat.removeChild(gap);
  let fired = false;
  const def = a.toolDefinition!;
  a.toolDefinition = {...def, get parameters() {
    if (!fired && mode.startsWith("member")) { fired = true; a.setExpanded(false); }
    return def.parameters;
  }};
  h.replace("items");
  if (mode === "member twice") h.replace("items");
  const header = h.targets()[0]!;
  expect(header.kind).toBe("group");
  expect(header.expanded).toBe(mode === "no close");
});

it.each(["direct first", "promoted first", "promoted pair", "delivered pair"])(
  "refreshes a retained Flat heading when only the contribution changes (%s)", mode => {
    const pair = mode.endsWith("pair");
    const {h, card, traces, delivered} = liveSavedReads("flat", pair ? 2 : 1);
    if (!pair) {
      const other = h.tool("read", "b", {path: "/other.txt"});
      other.updateResult({content: [{type: "text", text: "one"}], isError: false}, false);
      h.chat.addChild(other);
      if (mode === "direct first") h.chat.children.unshift(h.chat.children.pop()!);
    }
    h.render();
    const group = h.targets()[0]!;
    expect(group.label).toContain("2 lines");
    traces[0]!.result.content[0]!.text = "replaced\ntrace";
    if (mode === "delivered pair") card.updateResult(delivered, false);
    else card.invalidate();
    expect(h.render().trim().split("\n")[0]).toContain("1 line");
    expect(group.label).toContain("1 line");
    expect(new ToolNavigation(h.targets).menu().items[0]!.label).toContain("1 line");
    group.setExpanded(true);
    expect(h.render()).not.toContain("2 lines");
  });

it.each(["items", "flat"] as const)("installs a reported saved request correction when opening the menu (%s)", layout => {
  const {h, card, calls, message} = liveSavedReads(layout, 1, {omit: true, expanded: true});
  const old = calls[0]!;
  expect(h.render()).toContain("original-1.txt");
  calls[0] = {id: old.id, name: old.name, status: "ok", arguments: {path: "corrected.txt"}};
  message.nestedCalls.complete = true;
  card.invalidate();
  const menu = new ToolNavigation(h.targets).menu();
  expect(menu.items.length).toBeGreaterThan(0);
  calls[0] = old; message.nestedCalls.complete = false;
  card.invalidate();
  const restored = h.render();
  expect(restored).not.toContain("original-1.txt");
  expect(restored).not.toContain("NATIVE batch/1");
});

it.each(["items", "flat"] as const)("captures nested native evidence before settlement, expansion and renderer mutation (%s)", layout => {
  const history = SessionManager.inMemory("/tmp");
  const args = {path: "original.txt", extra: {value: "start"}};
  const reply = {content: [{type: "text" as const, text: "before"}], details: {nested: {value: "end"}}};
  const observed: string[] = [];
  const h = fixture({layout, history, child: {
    renderCall(input) {
      const call = input as typeof args;
      observed.push(`${call.path}:${call.extra.value}`);
      return new Text("SELECTED CALL", 0, 0);
    },
    renderResult(result) {
      const input = result as typeof reply;
      observed.push(`${input.content[0]!.text}:${input.details.nested.value}`);
      return new Text("SELECTED RESULT", 0, 0);
    },
  }});
  const recording = savedParent([call("p/1")], {complete: true, calls: [
    {id: "p/1", name: "read", status: "ok", arguments: structuredClone(args)},
  ]});
  history.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "read", description: "", parameters: createReadTool("/tmp").parameters}]});
  history.appendMessage(assistantCall("p")); h.parent.updateArgs({code: "return 1"});
  h.start(); h.nestedStart("p/1", "read", args);
  args.path = "changed.txt"; args.extra.value = "changed";
  h.emit("tool_execution_end", {toolCallId: "p/1", parentToolCallId: "p", toolName: "read", result: reply, isError: false});
  reply.content[0]!.text = "after\nsettlement";
  h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: recording, isError: false});
  h.parent.updateResult(recording, false); h.emit("message_start", {message: recording});
  history.appendMessage(recording); h.emit("message_end", {message: recording}); h.emit("turn_end", {});
  const visible = h.render();
  expect(visible).toContain("Read original.txt (1 line");
  expect(visible).not.toContain("changed.txt");
  if (layout === "items") expect(visible).toContain("Ran code · 1 read");
  reply.details.nested.value = "after expansion";
  h.targets().find(target => target.label.includes("original.txt"))!.setExpanded(true);
  expect(h.render()).toContain("SELECTED RESULT");
  expect(observed).toContain("original.txt:start");
  expect(observed).toContain("before:end");
  expect(observed.every(value => value === "original.txt:start" || value === "before:end")).toBe(true);
  reply.content[0]!.text = "after\nrender\nagain";
  expect(h.render()).toContain("original.txt (1 line");
  const child = recording.nestedCalls.calls[0]!;
  const accepted = child.arguments!;
  expect(h.render()).toContain("SELECTED RESULT");
  accepted.path = "correction.txt";
  h.parent.invalidate();
  expect(h.render()).toContain("correction.txt");
  expect(h.render()).not.toContain("SELECTED RESULT");
});

it("isolates native renderer writes from the model, Pi and the next attempt", () => {
  const args = {path: "before.txt", extra: {value: "original"}};
  const resultValue = {content: [{type: "text", text: "ORIGINAL RESULT"}]};
  const h = fixture({expanded: true, child: {
    renderCall(input) {
      const value = input as typeof args;
      value.path = "renderer.txt"; value.extra.value = "renderer";
      return new Text("selected", 0, 0);
    },
    renderResult(value) {
      (value as typeof resultValue).content[0]!.text = "MUTATED";
      throw new Error("try the generic renderer");
    },
  }});
  h.start(); h.nestedStart("p/1", "read", args);
  h.emit("tool_execution_end", {toolCallId: "p/1", parentToolCallId: "p", toolName: "read", result: resultValue, isError: false});
  h.parent.updateResult(result([call("p/1")]), false);
  for (const frame of [h.render(), h.render()]) {
    expect(frame).toContain("before.txt");
    expect(frame).toContain("ORIGINAL RESULT");
    expect(frame).not.toMatch(/MUTATED|renderer/);
  }
  expect(args).toEqual({path: "before.txt", extra: {value: "original"}});
  expect(resultValue.content[0]!.text).toBe("ORIGINAL RESULT");
});

it.each(["items", "flat"] as const)("separates an inconclusive update from independent withdrawal of a saved result (%s)", layout => {
  for (const failure of ["unreadable", "unreadable private", "withdrawn", "changed", "withdrawn with unreadable request", "oversize comparison", "evicted"]) {
    const {h, card, calls, traces, message} = liveSavedReads(layout, 2, {expanded: true});
    let stale: (() => void) | undefined;
    h.definitions.get("read")!.renderResult = (_result, _options, _theme, ctx) => {
      if (ctx.toolCallId === "batch/1") stale ??= ctx.invalidate;
      return new Text("NATIVE " + ctx.toolCallId, 0, 0);
    };
    expect(h.render()).toContain("NATIVE batch/1");
    const parent = card as unknown as NativeToolComponent;
    const binding = h.runtime.bind(parent)!;
    const trace = traces[0]!, reply = trace.result, request = calls[0]!;
    const original = structuredClone(request);
    if (failure.startsWith("unreadable")) Object.defineProperty(reply, "details", {configurable: true, enumerable: failure === "unreadable",
      get() { throw new Error("temporarily unreadable"); }});
    if (failure.startsWith("withdrawn")) Reflect.deleteProperty(trace, "result");
    if (failure.includes("request")) Object.defineProperty(request, "arguments", {configurable: true,
      get() { throw new Error("temporarily unreadable request"); }});
    if (failure === "evicted") { traces.shift(); message.details.droppedTraceCount = 1; }
    if (failure === "changed") trace.result = {content: [{type: "text", text: "REDACTED"}]};
    if (failure === "oversize comparison") Object.assign(reply, {details: {large: "x".repeat(600_000)}});
    card.invalidate();
    h.render();
    const observed = binding.current?.children;
    expect(observed?.[1]?.summary.targets?.[0]?.path, failure).toBe("original-2.txt");
    expect(observed?.[0]?.summary.metrics.read.kind, failure).not.toBe("known");
    expect(observed?.[0]?.summary.body, failure).toBe(failure.startsWith("withdrawn") || failure === "evicted" ? "absent" : "present");
    calls[0] = original;
    if (failure === "evicted") { traces.unshift(trace); message.details.droppedTraceCount = 0; }
    Reflect.deleteProperty(reply, "details"); trace.result = reply;
    card.invalidate();
    const restored = h.render();
    expect(restored, failure).toContain("NATIVE batch/2");
    expect(restored, failure).toContain("original-1.txt");
    const kept = failure.startsWith("unreadable") || failure === "oversize comparison";
    expect(restored.includes("NATIVE batch/1"), failure).toBe(kept);
    h.requests.mockClear(); stale!();
    expect(h.requests, failure).toHaveBeenCalledTimes(kept ? 1 : 0);
  }
});

it.each(["items", "flat"] as const)("distinguishes a bare child paint request from a bound invalidation (%s)", layout => {
  const {h} = liveSavedReads(layout, 1, {expanded: true});
  const update = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
  h.render();
  const host = update.mock.contexts.find((component): component is ToolExecutionComponent =>
    component instanceof ToolExecutionComponent && Reflect.get(component, "toolCallId") === "batch/1")!;
  h.requests.mockClear();
  const ui = Reflect.get(host, "ui");
  ui.requestRender();
  expect(h.requests).not.toHaveBeenCalled();
  host.invalidate();
  ui.requestRender();
  expect(h.requests).toHaveBeenCalledOnce();
});

it.each(["items", "flat"] as const)("delivers one correction for a child invalidating its own draw, never a retired attempt (%s)", layout => {
  for (const always of [false, true]) {
    const {h, traces, card} = liveSavedReads(layout, 1, {expanded: true});
    let stale: (() => void) | undefined, draws = 0;
    h.definitions.get("read")!.renderResult = (_value, _options, _theme, ctx) => ({
      render() {
        stale = ctx.invalidate;
        const first = ++draws === 1;
        if (first || always) ctx.invalidate();
        return [first ? "OLD-ATTEMPT" : "NEW-ATTEMPT"];
      }, invalidate() {},
    });
    h.requests.mockClear();
    expect(h.render()).toContain("OLD-ATTEMPT");
    expect(h.requests).toHaveBeenCalledOnce();
    expect(h.render()).toContain("NEW-ATTEMPT");
    expect(h.requests).toHaveBeenCalledOnce();
    // A later independent draw can request its own correction.
    expect(h.render()).toContain("NEW-ATTEMPT");
    expect(h.requests).toHaveBeenCalledTimes(always ? 2 : 1);
    traces[0]!.result.content[0]!.text = "NEW-PREVIEW";
    card.invalidate();
    expect(h.render()).toContain("NEW-PREVIEW");
    h.requests.mockClear();
    stale!();
    expect(h.requests).not.toHaveBeenCalled();
  }
});

it.each(["items", "flat"] as const)("suspends only the unreadable child until the same binding is checked again (%s)", layout => {
  const {h, card, traces} = liveSavedReads(layout, 2, {expanded: true});
  const states = new Set<unknown>();
  let unavailable: (() => void) | undefined;
  h.definitions.get("read")!.renderResult = (_value, _options, _theme, ctx) => {
    states.add(ctx.state);
    if (ctx.toolCallId === "batch/1") unavailable = ctx.invalidate;
    return new Text("BOUND " + ctx.toolCallId, 0, 0);
  };
  expect(h.render()).toContain("BOUND batch/1");
  const trace = traces[0]!, result = trace.result;
  Object.defineProperty(trace, "result", {configurable: true, get() { throw new Error("not readable yet"); }});
  card.invalidate();
  const current = h.render();
  expect(current).not.toContain("BOUND batch/1");
  const summary = h.runtime.bind(card as unknown as NativeToolComponent)!.current!.children![0]!.summary;
  expect(summary.body).toBe("unknown");
  expect(current).toContain("BOUND batch/2");
  h.requests.mockClear(); unavailable!(); expect(h.requests).not.toHaveBeenCalled();
  Object.defineProperty(trace, "result", {value: structuredClone(result)});
  card.invalidate();
  expect(h.render()).toContain("BOUND batch/1");
  expect(states.size).toBe(2);
});

it.each(["folded", "open", "boundary"] as const)("requests a correction when a later renderer invalidates a %s flat run", state => {
  const {h, card, calls, traces} = liveSavedReads("flat", 2);
  const late = h.tool("bash", "c", {command: "echo next"});
  const render = late.render.bind(late);
  late.updateResult({content: [{type: "text", text: "ok"}], isError: false});
  late.setExpanded(true);
  let extend = false;
  late.render = width => {
    if (extend) {
      extend = false;
      const id = state === "boundary" ? "batch/2/1" : "batch/3";
      calls.push({id, name: "read", status: "ok", arguments: {path: "added.txt"}});
      if (state !== "boundary") traces.push({id: "trace-" + id, name: "read", nativeCallIds: [id], status: "done",
        result: {content: [{type: "text", text: "third"}]}});
      card.invalidate();
    }
    return render(width);
  };
  h.chat.addChild(late);
  h.render();
  if (state === "open") h.targets()[0]!.setExpanded(true);
  expect(h.render()).toContain("2 files");
  extend = true;
  h.requests.mockClear();
  expect(h.render()).toContain("2 files");
  expect(h.requests).toHaveBeenCalledOnce();
  if (state === "boundary") {
    const after = h.render();
    expect(after).toContain("original-2.txt");
    expect(h.targets()[0]!.kind).toBe("item");
  } else {
    expect(h.render()).toContain("3 calls");
    expect(h.targets()[0]!.expanded).toBe(state === "open");
  }
  expect(h.requests).toHaveBeenCalledOnce();
});

it("does not request a correction for the deferred Call it just displayed", () => {
  const h = fixture({expanded: true, layout: "items"});
  h.start();
  h.parent.updateResult(result([call("p/1")]), false);
  h.parent.updateArgs({code: "USER-CODE"});
  h.requests.mockClear();
  const first = h.render();
  expect(first).toContain("SOURCE CONTROL");
  expect(h.requests).not.toHaveBeenCalled();
  expect(h.render()).toBe(first);
});

it.each([["items", "withdrawn"], ["flat", "withdrawn"], ["items", "unreadable"], ["flat", "unreadable"]] as const)(
  "restores the saved request without reviving withdrawn controls (%s, %s)", (layout, state) => {
    const {h, card, calls, traces} = liveSavedReads(layout, 1, {expanded: true});
    traces[0]!.result.content[0]!.text = "SAVED REPLACEMENT";
    const states = new Set<unknown>();
    let old: (() => void) | undefined;
    h.definitions.get("read")!.renderCall = (_args, _theme, ctx) => {
      states.add(ctx.state); old ??= ctx.invalidate;
      return new Text("RETAINED REQUEST", 0, 0);
    };
    expect(h.render()).toContain("RETAINED REQUEST");
    const original = structuredClone(calls[0]!);
    if (state === "withdrawn") Reflect.deleteProperty(calls[0]!, "arguments");
    else Object.defineProperty(calls[0]!, "arguments", {get() { throw new Error("unreadable request"); }});
    card.invalidate();
    h.render();
    calls[0] = original;
    card.invalidate();
    expect(h.render()).toContain("RETAINED REQUEST");
    if (state === "withdrawn") {
      expect(states.size).toBe(2);
      h.requests.mockClear(); old!();
      expect(h.requests).not.toHaveBeenCalled();
    }
  });

it.each(["items", "flat"] as const)("keeps recorded status when a yielded child loses its trace position (%s)", layout => {
  const {h, card, message, traces} = liveSavedReads(layout, 1, {expanded: true});
  Object.assign(message.details, {status: "yielded", statusPrefix: true,
    traces: [...traces, {id: "pending", name: "read", status: "running", nativeCallIds: []}]});
  message.content[0]!.text = "Yielded.";
  card.invalidate();
  expect(h.render()).toContain("NATIVE batch/1");
  message.details.traces.shift();
  card.invalidate();
  const visible = h.render();
  expect(visible).toContain("Status: ok");
  expect(visible).not.toContain("NATIVE batch/1");
  expect(h.render()).toBe(visible);
  message.details.traces.unshift(traces[0]!);
  card.invalidate();
  expect(h.render()).toContain("NATIVE batch/1");
});

it.each(["items", "flat"] as const)("uses one yielded delivery for reply discovery and the mounted activity (%s)", layout => {
  const {h, card, calls, message, requests, traces} = liveSavedReads(layout, 1);
  Object.assign(message.details, {status: "yielded", statusPrefix: true,
    traces: [...traces, {id: "pending", name: "read", status: "running", nativeCallIds: []}]});
  message.content[0]!.text = "Yielded.";
  const args = vi.fn(() => requests[0]);
  Object.defineProperty(calls[0]!, "arguments", {get: args});
  h.runtime.observeMounts([card as unknown as NativeToolComponent]).refresh();
  expect(args).toHaveBeenCalledOnce();
  expect(h.render()).toContain("original-1.txt");
});

it.each([["items", true], ["flat", true], ["items", false], ["flat", false]] as const)("does not show a denied result via Pi's default renderer in the same frame (%s, result callback %s)", (layout, withResult) => {
  const delivered = vi.fn();
  const {h, traces, message} = liveSavedReads(layout, 1, {expanded: true, render: delivered});
  if (!withResult) {
    const {h: control} = liveSavedReads(layout, 1, {expanded: true});
    delete control.definitions.get("read")!.renderResult;
    control.definitions.get("read")!.renderCall = () => new Text("CALL", 0, 0);
    expect(control.render()).toContain("result batch/1");
    delete h.definitions.get("read")!.renderResult;
  }
  h.definitions.get("read")!.renderCall = (_args, _theme, ctx) => {
    if (!withResult && !ctx.expanded) return new Text("CLOSED", 0, 0);
    traces.length = 0;
    message.details.droppedTraceCount = 1;
    return new Text("CALL", 0, 0);
  };
  const first = h.render();
  expect(traces).toHaveLength(0);
  expect(delivered).not.toHaveBeenCalled();
  expect(first).not.toContain("result batch/1");
});

it.each(["items", "flat"] as const)("isolates unreadable native child optional fields during refresh (%s)", layout => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, layout, expanded: true});
  history.appendMessage(assistantCall("p"));
  h.parent.updateArgs({code: "return 1"}); h.start();
  const calls = ["a", "b"].map((path, index) => {
    const id = "p/" + (index + 1), args = {path};
    h.nestedStart(id, "read", args);
    h.nestedEnd(id, "read", "RESULT " + path);
    return {id, name: "read", status: "ok" as const, arguments: args};
  });
  const slots = calls.map(row => ({...call(row.id), args: JSON.stringify(row.arguments)}));
  finishNativeRecording(h, history, savedParent(slots, {complete: true, calls}));
  const first = h.render();
  expect(first).toContain("RESULT a");
  expect(first).toContain("RESULT b");
  for (const key of ["error", "durationMs", "cost", "args"]) {
    const original = Object.getOwnPropertyDescriptor(slots[0]!, key);
    const read = vi.fn(() => { throw Error("busy"); });
    Object.defineProperty(slots[0]!, key, {configurable: true, get: read});
    h.parent.invalidate();
    expect(h.render(), key).toBe(first);
    expect(read).toHaveBeenCalled();
    if (original) Object.defineProperty(slots[0]!, key, original);
    else Reflect.deleteProperty(slots[0]!, key);
    expect(h.render()).toBe(first);
  }
});

function finishNativeRecording(h: ReturnType<typeof fixture>, history: SessionManager, recording: ReturnType<typeof savedParent>) {
  h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: recording, isError: false});
  h.parent.updateResult(recording, false); h.emit("message_start", {message: recording});
  history.appendMessage(recording); h.emit("message_end", {message: recording}); h.emit("turn_end", {});
}

function recordedNativeChild(layout: "items" | "flat", args: {path: string}, name = "read", recorded = true) {
  const history = SessionManager.inMemory("/tmp");
  const selected = vi.fn(() => new Text("SELECTED CHILD", 0, 0));
  const h = fixture({layout, history, expanded: true, child: {renderResult: selected}});
  const recording = savedParent([call("p/1", name)], {complete: true, calls: recorded ? [
    {id: "p/1", name, status: "ok", arguments: {path: args.path}},
  ] : []});
  history.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name, description: "", parameters: createReadTool("/tmp").parameters}]});
  const assistant = assistantCall("p"), part = assistant.content[0]!;
  if (part.type !== "toolCall") throw Error("Missing native call");
  history.appendMessage(assistant); h.parent.updateArgs({code: "return 1"});
  h.start(); h.nestedStart("p/1", name, args); h.nestedEnd("p/1", name, "PRIVATE RESULT");
  finishNativeRecording(h, history, recording);
  return {h, history, recording, selected, program: part.arguments};
}

it.each(["items", "flat"] as const)(
  "keeps recorded details after a competing native card disappears while reading another label (%s)", layout => {
    const history = SessionManager.inMemory("/tmp");
    const h = fixture({layout, history, expanded: true});
    history.appendMessage(assistantCall("p"));
    h.parent.updateArgs({code: "return 1"});
    h.start(); h.nestedStart("p/1", "bash", {command: "printf detached"});
    const cancelled = {...call("p/?", "bash", "cancelled"), args: '{"command":"printf detached"}'};
    finishNativeRecording(h, history, savedParent([cancelled], {complete: true, calls: []}));
    h.chat.addChild(new Text("gap", 0, 0));
    h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
    startSavedReads(h, history, "second", 1, false);
    h.emit("turn_end", {});
    const first = () => h.render().split("gap")[0]!;
    const before = first();
    expect(before).toContain("Status: cancelled");
    expect(before).toContain("Detailed result unavailable");
    const other = h.targets().findLast(t => layout === "flat" ? t.label.includes("original-1.txt") : /Ran code/.test(t.label))!;
    const twin = h.tool("read", "p", {path: "other.txt"});
    twin.updateResult({content: [{type: "text", text: "other"}], isError: false}, false);
    h.bulk(() => {
      h.chat.addChild(twin);
      void other.label;
      h.chat.removeChild(twin);
    });
    expect(first()).toBe(before);
  });

it.each(["none", "publish"])("only an authorized read keeps the live exec body across a failed first settlement (%s)", operation => {
  const history = SessionManager.inMemory("/tmp");
  const h = fixture({history, expanded: true, child: {renderResult: () => new Text("RETAINED BODY", 0, 0)}});
  h.chat.removeChild(h.parent);
  h.definitions.set("exec", {...h.definitions.get("codemode")!, name: "exec"});
  const {card} = startSavedReads(h, history, "batch", 1, false);
  const parent = card as unknown as NativeToolComponent;
  const binding = h.runtime.bind(parent)!;
  expect(binding.linked).toBe(false);
  expect(binding.hasLiveEvidence).toBe(true);
  if (operation === "publish") expect(h.render()).toContain("RETAINED BODY");
  const linked = binding.linked;
  vi.spyOn(h.runtime, "branch").mockReturnValueOnce(undefined);
  h.emit("turn_end", {});
  const retained = binding.hasLiveEvidence;
  h.emit("agent_end", {});
  const visible = h.render().includes("RETAINED BODY");
  const published = operation === "publish";
  expect({linked, retained, visible}).toEqual({linked: published, retained: published, visible: published});
});

it.each(["items", "flat"] as const)("checks a new recorder row even without an admitted address (%s)", layout => {
  for (const change of ["redacted", "matching", "ambiguous", "malformed"]) {
    const {h, recording, selected} = recordedNativeChild(layout, {path: "a.txt"}, "read", false);
    const {calls} = recording.nestedCalls;
    const select = h.mode.getRegisteredToolDefinition.bind(h.mode);
    let restored = false;
    vi.spyOn(h.mode, "getRegisteredToolDefinition").mockImplementation(name => {
      const found = select(name);
      if (name === "read" && !restored && !calls.length) {
        const row = {id: "p/1", name, status: "ok" as const, ...(change === "matching" && {arguments: {path: "a.txt"}})};
        if (change === "malformed") Object.assign(row, {id: null});
        calls.push(row);
        if (change === "ambiguous") calls.push({...row});
      }
      return found;
    });
    h.chat.addChild({invalidate() {}, render() {
      if (calls.length) { calls.length = 0; restored = true; }
      return [];
    }});
    expect(h.render()).not.toContain("SELECTED CHILD");
    expect(restored).toBe(true);
    expect(selected).not.toHaveBeenCalled();
    h.replace(layout === "flat" ? "items" : "flat");
    expect(h.render().includes("SELECTED CHILD"), change).toBe(change !== "redacted");
  }
});

it.each(["items", "flat"] as const)("does not bypass a linked recording on a program mismatch (%s)", layout => {
  const {h, recording} = recordedNativeChild(layout, {path: "a.txt"});
  expect(h.render()).toContain("SELECTED CHILD");
  h.parent.updateArgs({code: "return 2"});
  expect(h.render()).toContain("SELECTED CHILD");
  const request = recording.nestedCalls.calls[0]!;
  const args = request.arguments;
  Reflect.deleteProperty(request, "arguments");
  expect(h.chat.render(98).join("\n")).not.toContain("SELECTED CHILD");
  Object.assign(request, {arguments: args});
  h.parent.updateArgs({code: "return 1"});
  expect(h.render()).not.toContain("SELECTED CHILD");
});

it.each(["items", "flat"] as const)("applies recorder withdrawals independently of native list and program reads (%s)", layout => {
  for (const field of ["calls", "unreadable calls", "code"]) {
    const {h, recording, program} = recordedNativeChild(layout, {path: "a.txt"});
    expect(h.render()).toContain("SELECTED CHILD");
    const row = recording.nestedCalls.calls[0]!;
    const args = row.arguments;
    const target = field === "code" ? program : recording.details;
    const key = field === "code" ? "code" : "calls";
    const original = Object.getOwnPropertyDescriptor(target, key)!;
    Object.defineProperty(target, key, field === "calls" ? {value: null} : {get() { throw Error("busy"); }});
    if (field === "code") expect(h.render()).toContain("SELECTED CHILD");
    Reflect.deleteProperty(row, "arguments");
    h.parent.invalidate();
    try { h.render(); } finally { Object.defineProperty(target, key, original); }
    Object.assign(row, {arguments: args});
    h.parent.invalidate();
    expect(h.render(), field).not.toContain("SELECTED CHILD");
  }
});

it.each(["items", "flat"] as const)("does not borrow a disputed recorder label from the only named row (%s)", layout => {
  const {h, recording} = recordedNativeChild(layout, {path: "initial.txt"});
  expect(h.render()).toContain("SELECTED CHILD");
  const rows = recording.nestedCalls.calls;
  Object.assign(rows[0]!, {arguments: {path: "unverified.txt"}});
  rows.push({...rows[0]!});
  Reflect.deleteProperty(rows[1]!, "name");
  h.parent.invalidate();
  expect(h.render()).not.toMatch(/unverified\.txt|SELECTED CHILD/);
  expect(h.targets().some(row => row.label.includes("unverified.txt"))).toBe(false);
});

it.each(["items", "flat"] as const)("recovers a linked native list after a malformed recheck (%s)", layout => {
  for (const via of ["draw", "menu", "args", "settle"]) {
    const {h, recording} = recordedNativeChild(layout, {path: "a.txt"});
    const parent = h.parent as unknown as NativeToolComponent;
    expect(h.render()).toContain("SELECTED CHILD");
    const {calls} = recording.details;
    Object.assign(recording.details, {calls: via === "menu" ? [...calls, ...calls] : null});
    h.parent.invalidate();
    if (via === "draw") expect(h.render()).not.toContain("SELECTED CHILD");
    else if (via === "args") h.parent.updateArgs({code: "return 1"});
    else if (via === "settle") h.emit("agent_end", {});
    else expect(h.targets().some(row => row.label.includes("a.txt"))).toBe(false);
    recording.details.calls = calls;
    h.parent.invalidate();
    expect(h.render(), via).toContain("SELECTED CHILD");
    parent.updateResult(recording, false);
    expect(h.render(), via).toContain("SELECTED CHILD");
  }
});

it.each(["items", "flat"] as const)("retries the card comparison after an unreadable delivery field (%s)", layout => {
  const native = recordedNativeChild(layout, {path: "a.txt"});
  const saved = liveSavedReads(layout, 1, {expanded: true});
  for (const [h, card, original, label] of [
    [native.h, native.h.parent, native.recording, "SELECTED CHILD"],
    [saved.h, saved.card, saved.delivered, "NATIVE batch/1"],
  ] as const) {
    expect(h.render()).toContain(label);
    let blocked = true;
    card.updateResult({...original, get details() {
      if (blocked) throw new Error("temporarily unavailable");
      return original.details;
    }}, false);
    expect(h.render()).not.toContain(label);
    blocked = false;
    card.invalidate();
    expect(h.render()).toContain(label);
  }
});

it.each(["items", "flat"] as const)("recovers a linked native delivery after a field read fails (%s)", layout => {
  for (const key of ["nestedCalls", "role", "terminate"] as const) {
    const {h, recording} = recordedNativeChild(layout, {path: "a.txt"});
    expect(h.render()).toContain("SELECTED CHILD");
    const value = Reflect.get(recording, key);
    Object.defineProperty(recording, key, {configurable: true, get() { throw new Error("unavailable"); }});
    const {content, details, isError} = recording;
    h.parent.updateResult(key === "terminate" ? {content, details, isError} : recording, false);
    if (key === "nestedCalls") {
      const pending = h.render();
      expect(pending).toContain("Read");
      expect(pending).not.toMatch(/SELECTED CHILD|ORIGINAL-AGGREGATE/);
    }
    Object.defineProperty(recording, key, {configurable: true, value});
    h.parent.invalidate();
    expect(h.render(), key).toContain("SELECTED CHILD");
  }
});

it.each(["items", "flat"] as const)("keeps an installed invalidation when the branch cannot be read (%s)", layout => {
  const {h, history} = liveSavedReads(layout, 1, {expanded: true});
  const states = new Set<unknown>();
  let change!: () => void;
  h.definitions.get("read")!.renderResult = (_result, _options, _theme, ctx) => {
    states.add(ctx.state);
    change = () => { ctx.state.changed = true; ctx.invalidate(); };
    return new Text(ctx.state.changed ? "AFTER SIGNAL" : "BEFORE SIGNAL", 0, 0);
  };
  expect(h.render()).toContain("BEFORE SIGNAL");
  h.requests.mockClear();
  const busy = vi.spyOn(history, "getEntry").mockImplementation(() => { throw Error("busy"); });
  try { change(); } finally { busy.mockRestore(); }
  expect(h.requests).toHaveBeenCalledOnce();
  expect(h.render()).toContain("AFTER SIGNAL");
  expect(states.size).toBe(1);
});

it.each(["items", "flat"] as const)("measures a signalled change before the next paint without rebuilding it twice (%s)", layout => {
  const presentation = nextPresentation();
  const {h} = liveSavedReads(layout, 1, {expanded: true});
  let expand!: () => void;
  const built = vi.fn();
  h.definitions.get("read")!.renderResult = (_result, _options, _theme, ctx) => {
    expand = () => { ctx.state.open = true; ctx.invalidate(); };
    if (ctx.state.open) built();
    return new Text(ctx.state.open ? "RESULT\nMORE" : "RESULT", 0, 0);
  };
  expect(h.render()).not.toContain("MORE");
  expand();
  const measured = presentation().measureLayout(() => h.chat.children[0]!.render(68));
  expect(measured.join("\n")).toContain("MORE");
  expect(h.chat.render(68).join("\n")).toContain("MORE");
  expect(built).toHaveBeenCalledOnce();
});

it.each(["items", "flat"] as const)("resumes an installed body when verification fails within its refresh (%s)", layout => {
  const presentation = nextPresentation();
  const {h, history} = liveSavedReads(layout, 1, {expanded: true});
  const getEntry = vi.spyOn(history, "getEntry");
  let change!: () => void, armed = false;
  const components = new Set<Component>();
  h.definitions.get("read")!.renderResult = (_result, _options, _theme, ctx) => {
    const label = new Text(ctx.state.changed ? "REFRESHED" : "BEFORE REFRESH", 0, 0);
    const part = ctx.lastComponent ?? {invalidate() {
      if (armed) {
        armed = false;
        getEntry.mockImplementationOnce(() => { throw Error("busy"); });
      }
    }, render: (width: number) => label.render(width)};
    part.render = width => label.render(width);
    components.add(part);
    change = () => { ctx.state.changed = true; ctx.invalidate(); };
    return part;
  };
  expect(h.render()).toContain("BEFORE REFRESH");
  h.requests.mockClear();
  armed = true;
  presentation().measureLayout(change);
  expect(armed).toBe(false);
  expect(h.requests).toHaveBeenCalledOnce();
  expect(h.render()).toContain("REFRESHED");
  expect(components.size).toBe(1);
});

it("accepts installed renderer invalidation during measurement", () => {
  const presentation = nextPresentation();
  const {h} = liveSavedReads("items", 1, {expanded: true});
  let change!: () => void;
  h.definitions.get("read")!.renderResult = (_result, _options, _theme, ctx) => {
    change = () => { ctx.state.changed = true; ctx.invalidate(); };
    return {invalidate() {}, render: () => [ctx.state.changed ? "AFTER SIGNAL" : "BEFORE SIGNAL"]};
  };
  expect(h.render()).toContain("BEFORE SIGNAL");
  h.requests.mockClear();
  presentation().measureLayout(change);
  expect(h.requests).toHaveBeenCalledOnce();
  expect(h.render()).toContain("AFTER SIGNAL");
});

it.each(["items", "flat"] as const)("rechecks a unique recorded card after a duplicate mount (%s)", layout => {
  for (const operation of ["draw", "menu", "measure", "delivery", "partial", "repeated delivery", "no branch", "replacement", "different ID"]) {
    const presentation = nextPresentation();
    const competes = operation !== "different ID";
    const {h, recording} = recordedNativeChild(layout, {path: "from-log.txt"});
    recording.content.push({type: "text", text: "SCRIPT PRINT"});
    expect(h.render()).toContain("SELECTED CHILD");
    const twin = h.tool("codemode", competes ? "p" : "other", {code: "return 1"});
    twin.updateResult(result([call("other/1")]), operation === "partial");
    twin.setExpanded(true);
    const replaced = operation === "replacement" && h.chat.children.splice(0, 1, twin)[0];
    if (!replaced) h.chat.addChild(twin);
    if (operation === "draw") expect(h.render()).not.toContain("SELECTED CHILD");
    else if (operation === "menu") h.targets();
    else if (operation === "measure") presentation().measureLayout(() => h.chat.children[0]!.render(72));
    else if (operation === "no branch") {
      const unavailable = vi.spyOn(h.runtime, "branch").mockReturnValue(undefined);
      try { h.targets(); } finally { unavailable.mockRestore(); }
    } else {
      if (operation === "repeated delivery") expect(h.render()).not.toContain("SELECTED CHILD");
      h.parent.updateResult(recording, false);
      const parent = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
      expect(parent.current === undefined, operation).toBe(competes);
    }
    if (replaced) h.chat.children[0] = replaced;
    else h.chat.removeChild(twin);
    const recovered = h.render();
    expect(recovered, operation).toContain("Read from-log.txt");
    expect(recovered.includes("SELECTED CHILD"), operation).toBe(!competes);
  }
});

it.each(["items", "flat"] as const)("recovers the original body after a failed delivery mount scan (%s)", layout => {
  const native = recordedNativeChild(layout, {path: "from-log.txt"});
  const saved = liveSavedReads(layout, 1, {expanded: true});
  for (const [h, card, delivery, body] of [
    [native.h, native.h.parent, native.recording, "SELECTED CHILD"],
    [saved.h, saved.card, saved.delivered, "NATIVE batch/1"],
  ] as const) {
    expect(h.render()).toContain(body);
    const binding = h.runtime.bind(card as unknown as NativeToolComponent)!;
    const release = h.runtime.observeCurrentMounts(() => { throw Error("unavailable mounts"); });
    try {
      card.updateResult(delivery, false);
      expect(binding.current, body).toBeUndefined();
    } finally { release(); }
    expect(h.render()).toContain(body);
  }
});

it.each(["items", "flat"] as const)("does not restore saved execution evidence after a confirmed mount conflict (%s)", layout => {
  for (const operation of ["draw", "delivery", "draw without branch", "delivery without branch"]) {
    const {h, card, delivered} = liveSavedReads(layout, 1, {expanded: true});
    expect(h.render()).toContain("NATIVE batch/1");
    const twin = h.tool("exec", "batch", {code: "run()"});
    twin.updateResult(delivered, false);
    h.chat.addChild(twin);
    const missing = operation.endsWith("without branch") && vi.spyOn(h.runtime, "branch").mockReturnValue(undefined);
    try {
      if (operation.startsWith("draw")) expect(h.render(), operation).not.toContain("NATIVE batch/1");
      else card.updateResult(delivered, false);
    } finally { if (missing) missing.mockRestore(); }
    h.chat.removeChild(twin);
    const recovered = h.render();
    expect(recovered, operation).toContain("original-1.txt");
    expect(recovered, operation).not.toContain("NATIVE batch/1");
  }
});

it.each(["items", "flat"] as const)("does not revive a required request lost at native handoff (%s)", layout => {
  for (const change of ["move", "partial", "status", "unreadable", "delete", "empty", "redact", "status and redact"]) {
    const {h, recording, selected} = recordedNativeChild(layout, {path: "current.txt"});
    const {nestedCalls} = recording;
    const first = nestedCalls.calls[0]!;
    const sibling = {...first, id: "p/2"};
    const select = h.mode.getRegisteredToolDefinition.bind(h.mode);
    let armed = true, restored = false;
    vi.spyOn(h.mode, "getRegisteredToolDefinition").mockImplementation(name => {
      const found = select(name);
      if (name === "read" && armed) {
        armed = false;
        if (change === "unreadable") Object.defineProperty(recording, "nestedCalls", {configurable: true, get() { throw Error("busy"); }});
        nestedCalls.complete = change !== "partial";
        const row = {...first};
        if (change.includes("status")) row.status = "error";
        if (change.includes("redact")) Reflect.deleteProperty(row, "arguments");
        nestedCalls.calls.splice(0, 1, ...(
          change === "move" ? [sibling, first] : change === "empty" ? [] :
          change === "delete" || change === "partial" ? [sibling] : [row]));
      }
      return found;
    });
    h.chat.addChild({invalidate() {}, render() {
      if (!armed && !restored) {
        Object.defineProperty(recording, "nestedCalls", {value: nestedCalls});
        nestedCalls.calls.splice(0, nestedCalls.calls.length, first);
        nestedCalls.complete = true;
        restored = true;
      }
      return ["next row"];
    }});
    expect(h.render(), change).not.toContain("SELECTED CHILD");
    expect(restored, change).toBe(true);
    expect(selected, change).not.toHaveBeenCalled();
    const recoverable = ["move", "partial", "status", "unreadable"].includes(change);
    expect(h.render().includes("SELECTED CHILD"), change).toBe(recoverable);
    h.replace(layout === "flat" ? "items" : "flat");
    expect(h.render().includes("SELECTED CHILD"), change).toBe(recoverable);
  }
});

it.each(["items", "flat"] as const)("retires a known native occurrence on update before the old row receives another command (%s)", layout => {
  for (const removal of ["missing", "renamed"]) {
    const {h, recording} = recordedNativeChild(layout, {path: "current.txt"});
    const row = h.targets().find(row => row.label.includes("current.txt"))!;
    row.setExpanded(false);
    h.render();
    const parent = h.parent as unknown as NativeToolComponent;
    const binding = h.runtime.bind(parent)!;
    const key = binding.current!.children![0]!.key;
    const original = recording.details.calls.pop()!;
    if (removal === "renamed") recording.details.calls.push({...original, name: "replacement"});
    h.parent.invalidate();
    h.render();
    recording.details.calls.splice(0, 1, original);
    h.parent.invalidate();
    row.setExpanded(true);
    expect(row.expanded, removal).toBe(false);
    const next = h.targets().find(item => item.label.includes("current.txt"))!;
    expect(next.selectionKey).not.toBe(row.selectionKey);
    expect(next.expanded).toBe(true);
    expect(binding.current!.children![0]!.key).not.toBe(key);
    expect(h.render()).not.toContain("SELECTED CHILD");
  }
});

it.each(["items", "flat"] as const)("keeps an omitted saved occurrence eligible only while membership is uncertain (%s)", layout => {
  for (const complete of [true, false]) {
    const {h, card, calls, traces, message} = liveSavedReads(layout, 2, {expanded: true});
    for (const group of h.targets().filter(row => row.kind === "group")) group.setExpanded(true);
    const item = h.targets().find(row => row.label.includes("original-2.txt"))!;
    expect(h.render()).toContain("NATIVE batch/2");
    item.setExpanded(false);
    const request = calls.pop()!, trace = traces.pop()!;
    message.nestedCalls.complete = complete;
    card.invalidate();
    expect(h.render()).not.toContain("original-2.txt");
    calls.push(request); traces.push(trace);
    message.nestedCalls.complete = true;
    card.invalidate();
    for (const group of h.targets().filter(row => row.kind === "group")) group.setExpanded(true);
    const restored = h.targets().find(row => row.label.includes("original-2.txt"))!;
    expect(restored.expanded, String(complete)).toBe(complete);
    restored.setExpanded(true);
    const screen = h.render();
    expect(screen.includes("NATIVE batch/2"), String(complete)).toBe(!complete);
    expect(screen).toContain("NATIVE batch/1");
  }
});

it.each(["items", "flat"] as const)("isolates a rejected native Read from a verified sibling (%s)", layout => {
  const history = SessionManager.inMemory("/tmp");
  history.appendMessage(assistantCall("p"));
  const h = fixture({layout, history, expanded: true});
  h.parent.updateArgs({code: "return 1"});
  h.start();
  const args = {path: "a.txt"};
  h.nestedStart("p/1", "read", args);
  h.nestedEnd("p/1", "read", "VALID SIBLING");
  h.nestedStart("p/2", "read", "b.txt");
  h.emit("tool_execution_end", {toolCallId: "p/2", parentToolCallId: "p", toolName: "read",
    result: {content: [{type: "text", text: "REJECTED INPUT"}]}, isError: true});
  const records = [call("p/1"), call("p/2", "read", "error")];
  const recording = savedParent(records, {complete: true, calls: [
    {id: "p/1", name: "read", arguments: args, status: "ok"},
    {id: "p/2", name: "read", status: "error"},
  ]});
  const {calls} = recording.nestedCalls;
  // Pi records the submitted value before the tool validates it.
  Object.assign(calls[1]!, {arguments: "b.txt"});
  const card = result(records);
  card.details = recording.details;
  recording.content = card.content;
  h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: card, isError: false});
  h.parent.updateResult(card, false);
  h.emit("message_start", {message: recording});
  expect(h.render()).toContain("VALID SIBLING");
  history.appendMessage(recording);
  h.emit("turn_end", {});
  const linked = h.render();
  expect(linked).toContain("VALID SIBLING");
  expect(linked).not.toContain("REJECTED INPUT");

  Object.assign(calls[1]!, {id: "p/1"});
  h.parent.invalidate();
  expect(h.render()).not.toContain("VALID SIBLING");
  Object.assign(calls[1]!, {id: "p/2"});
  Object.assign(recording.nestedCalls, {calls: null});
  h.parent.invalidate();
  expect(h.render()).not.toContain("VALID SIBLING");
  recording.nestedCalls.calls = calls;
  h.parent.invalidate();
  expect(h.render()).toContain("VALID SIBLING");

  Object.assign(calls[0]!, {arguments: "a.txt"});
  h.parent.invalidate();
  expect(h.render()).not.toContain("VALID SIBLING");
  Object.assign(calls[0]!, {arguments: args});
  h.parent.invalidate();
  expect(h.render()).toContain("VALID SIBLING");
});

it.each(["items", "flat"] as const)("keeps direct membership separate from recorder coverage (%s)", layout => {
  for (const coverage of ["missing", "truncated", "omitted", "deleted", "model"]) {
    const history = SessionManager.inMemory("/tmp");
    history.appendMessage(assistantCall("p"));
    const h = fixture({layout, history, expanded: true});
    h.parent.updateArgs({code: "return 1"});
    h.start();
    const count = coverage === "truncated" ? 257 : 1;
    const records = Array.from({length: count}, (_, index) => call("p/" + (index + 1)));
    const calls = records.map(({id}) => {
      const args = {path: id + ".txt"};
      h.nestedStart(id, "read", args);
      h.nestedEnd(id, "read", "BODY:" + id + "!");
      return {id, name: "read", arguments: args, status: "ok" as const};
    });
    if (coverage === "model") records.push(call("p/models/1", "models.classify"));
    const recording = savedParent(records, {complete: count < 257, calls: coverage === "missing" ? [] : calls.slice(0, 256)});
    const card = result(records);
    card.details = recording.details;
    recording.content = card.content;
    h.emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: card, isError: false});
    h.parent.updateResult(card, false);
    h.emit("message_start", {message: recording});
    h.render();
    history.appendMessage(recording);
    h.emit("turn_end", {});
    for (const group of h.targets().filter(t => t.kind === "group")) group.setExpanded(true);
    const first = h.render();
    expect(first, coverage).toContain("BODY:p/1!");
    if (coverage === "truncated") expect(first).toContain("BODY:p/256!");
    expect(first, coverage).toContain("BODY:p/" + count + "!");
    if (coverage === "omitted" || coverage === "deleted") {
      const original = recording.nestedCalls;
      if (coverage === "deleted") Reflect.deleteProperty(recording, "nestedCalls");
      else recording.nestedCalls = {complete: true, calls: []};
      h.parent.invalidate();
      expect(h.render(), coverage).not.toContain("BODY:p/1!");
      recording.nestedCalls = original;
      h.parent.invalidate();
      expect(h.render(), coverage).not.toContain("BODY:p/1!");
    }
  }
});

it.each(["items", "flat"] as const)("rechecks the addressed native call and its delivery protections after selection (%s)", layout => {
  for (const effect of ["remove", "move", "opaque", "keep"]) {
    const {h, recording, selected} = recordedNativeChild(layout, {path: "current.txt"});
    const select = h.mode.getRegisteredToolDefinition.bind(h.mode);
    const initial = recording.details.calls[0]!;
    let active = true;
    h.chat.addChild({invalidate() {}, render() {
      active = false;
      recording.details.calls.splice(0, recording.details.calls.length, initial);
      return [];
    }});
    vi.spyOn(h.mode, "getRegisteredToolDefinition").mockImplementation(name => {
      const found = select(name);
      if (name === "read" && active) {
        if (effect === "remove") recording.details.calls.length = 0;
        if (effect === "move") recording.details.calls.unshift(call("p/2"));
        if (effect === "opaque") Object.assign(recording.details, {opaqueDeliveryId: "withdrawn"});
      }
      return found;
    });
    const first = h.render();
    expect(selected.mock.calls.length > 0, effect).toBe(effect === "keep");
    expect(first.includes("SELECTED CHILD"), effect).toBe(effect === "keep");
    expect(first).not.toContain("PRIVATE RESULT");
    if (effect === "remove" || effect === "move") {
      h.replace(layout === "flat" ? "items" : "flat");
      expect(h.render().includes("SELECTED CHILD"), effect).toBe(effect === "move");
    }
  }
});

it.each(["items", "flat"] as const)("uses a corrected native request even when the start cannot be copied (%s)", layout => {
  const args = {path: "original.txt", get extra() { return 1; }};
  const {h, recording, selected} = recordedNativeChild(layout, args);
  expect(h.render()).toContain("original.txt");
  const member = recording.nestedCalls.calls[0]!;
  member.arguments = {path: "replacement.txt"};
  h.parent.invalidate();
  expect(h.render()).toContain("replacement.txt");
  Reflect.deleteProperty(member, "arguments");
  h.parent.invalidate();
  expect(h.render()).not.toMatch(/original\.txt|replacement\.txt/);
  expect(selected).not.toHaveBeenCalled();
});

it.each(["items", "flat"] as const)("distinguishes a missing saved trace from a moved one at handoff (%s)", layout => {
  for (const change of ["evicted", "removed", "moved", "unreadable", "damaged", "protected", "pending"]) {
    const {h, calls, message, traces} = liveSavedReads(layout, 2, {expanded: true});
    const initial = traces.slice(), trace = traces[0]!, value = trace.result, first = calls[0]!;
    const select = h.mode.getRegisteredToolDefinition.bind(h.mode);
    let armed = true, restored = false;
    vi.spyOn(h.mode, "getRegisteredToolDefinition").mockImplementation(name => {
      const found = select(name);
      if (armed && name === "read") {
        armed = false;
        if (change === "evicted") { traces.shift(); message.details.droppedTraceCount = 1; }
        if (change === "removed") { calls.shift(); traces.shift(); }
        if (change === "moved") traces.reverse();
        if (change === "protected") Object.assign(message.details, {opaqueDeliveryId: "redacted"});
        if (change === "pending") Object.assign(message.details, {deliveryPending: true});
        if (change === "damaged") Object.assign(trace, {result: null});
        if (change === "unreadable") Object.defineProperty(trace, "result", {configurable: true, get() { throw Error("busy"); }});
      }
      return found;
    });
    h.chat.addChild({invalidate() {}, render() {
      if (!armed && !restored) {
        traces.splice(0, traces.length, ...initial);
        if (change === "removed") calls.unshift(first);
        Object.defineProperty(trace, "result", {value});
        Reflect.deleteProperty(message.details, "opaqueDeliveryId");
        Reflect.deleteProperty(message.details, "deliveryPending");
        message.details.droppedTraceCount = 0;
        restored = true;
      }
      return [];
    }});
    expect(h.render(), change).not.toContain("NATIVE batch/1");
    expect(restored).toBe(true);
    const recoverable = ["moved", "unreadable", "damaged", "pending"].includes(change);
    const recovered = h.render();
    expect(recovered.includes("NATIVE batch/1"), change).toBe(recoverable);
    expect(recovered.includes("NATIVE batch/2"), change).toBe(change !== "protected");
    h.replace(layout === "flat" ? "items" : "flat");
    const next = h.render();
    expect(next.includes("NATIVE batch/1"), change).toBe(recoverable);
    expect(next.includes("NATIVE batch/2"), change).toBe(change !== "protected");
  }
});

it.each(["items", "flat"] as const)("applies independently verified saved losses on an incomplete update (%s)", layout => {
  for (const loss of ["request", "result with unreadable list", "result with damaged sibling"]) {
    const {h, card, message, calls, traces} = liveSavedReads(layout, 2, {expanded: true});
    expect(h.render()).toContain("NATIVE batch/1");
    const row = calls[0]!;
    if (!("arguments" in row)) throw Error("Missing saved request");
    const args = row.arguments, first = traces[0]!, result = first.result, sibling = traces[1]!.result;
    if (loss === "request") {
      Object.assign(message.details, {traces: null});
      Reflect.deleteProperty(row, "arguments");
    } else {
      if (loss === "result with damaged sibling") Object.assign(traces[1]!, {result: null});
      else Object.assign(message.nestedCalls, {calls: null});
      first.result = {content: [{type: "text", text: "replacement"}]};
    }
    card.invalidate();
    h.render();
    Object.assign(row, {arguments: args});
    first.result = result;
    traces[1]!.result = sibling;
    Object.assign(message.details, {traces});
    Object.assign(message.nestedCalls, {calls});
    card.invalidate();
    const restored = h.render();
    expect(restored, loss).toContain("NATIVE batch/2");
    expect(restored, loss).not.toContain("NATIVE batch/1");
  }
});

it.each(["items", "flat"] as const)("retries saved identity reads after a card update (%s)", layout => {
  for (const via of ["args", "result"]) {
    const {h, card, message, delivered} = liveSavedReads(layout, 1, {expanded: true});
    expect(h.render()).toContain("NATIVE batch/1");
    const original = Object.getOwnPropertyDescriptor(message, "toolName")!;
    let reads = 0;
    Object.defineProperty(message, "toolName", {configurable: true, get() {
      if (++reads > 2) throw Error("identity unavailable after lookup");
      return original.value;
    }});
    if (via === "args") card.updateArgs({code: "run()"});
    else card.updateResult(delivered, false);
    Object.defineProperty(message, "toolName", original);
    expect(h.render(), via).toContain("NATIVE batch/1");
  }
});

it.each(["items", "flat"] as const)("keeps a mounted result across diagnostic changes and shows a provider failure separately (%s)", layout => {
  const render = vi.fn();
  const {h, card, traces} = liveSavedReads(layout, 1, {expanded: true, render});
  const trace = traces[0]!;
  expect(h.render()).toContain("NATIVE batch/1");
  const count = render.mock.calls.length;
  Object.assign(trace, {error: "updated diagnostic"});
  card.invalidate();
  expect(h.render()).toContain("NATIVE batch/1");
  expect(render).toHaveBeenCalledTimes(count);
  trace.status = "error";
  card.invalidate();
  const current = h.render();
  expect(current).toContain("NATIVE batch/1");
  expect(current).toContain("Provider error: updated diagnostic");
});

it.each(["items", "flat"] as const)("checks a provider diagnostic on first paint and replay independently of native lines (%s)", layout => {
  const {h, card, traces} = liveSavedReads(layout, 1, {expanded: true});
  const trace = traces[0]!;
  const initial = {status: "error", error: "provider diagnostic"};
  Object.assign(trace, initial);
  for (const clear of [true, false, true, false]) {
    Object.assign(trace, clear ? {status: "done", error: undefined} : initial);
    card.invalidate();
    const current = h.render();
    expect(current).toContain("NATIVE batch/1");
    expect(current.includes("Provider error: provider diagnostic")).toBe(!clear);
  }
});

it.each(["items", "flat"] as const)("resumes the generic display after an interrupted handoff (%s)", layout => {
  const {h, calls} = liveSavedReads(layout, 1, {expanded: true});
  const render = vi.fn((): never => {
    Object.assign(calls[0]!, {status: "error"});
    throw Error("failed before generic display");
  });
  h.definitions.get("read")!.renderResult = () => ({invalidate() {}, render});
  h.chat.addChild({invalidate() {}, render() { Object.assign(calls[0]!, {status: "ok"}); return []; }});

  expect(h.render()).not.toContain("result batch/1");
  expect(h.render()).toContain("result batch/1");
  expect(render).toHaveBeenCalledOnce();
});

it.each(["items", "flat"] as const)("keeps a failed retained call retired across diagnostic and timing changes (%s)", layout => {
  const {h, traces, calls, card} = restoredReads(layout, 1);
  const trace = Object.assign(traces[0]!, {error: "BEFORE"});
  const render = vi.fn((): never => {
    throw Error("failed request display");
  });
  h.definitions.get("read")!.renderCall = () => ({invalidate() {}, render});
  card.setExpanded(true);
  h.render();
  h.targets().find(t => t.label.includes("original-1.txt"))!.setExpanded(true);

  h.render();
  trace.error = "AFTER";
  card.invalidate();
  const resumed = h.render();
  expect(resumed).toContain("AFTER");
  expect(resumed).toContain("result batch/1");
  Object.assign(calls[0]!, {durationMs: 123});
  card.invalidate();
  expect(h.render()).toContain("result batch/1");
  expect(render).toHaveBeenCalledOnce();
});

it.each((["items", "flat"] as const).flatMap(layout => [
  {layout, measure: false, text: false}, {layout, measure: true, text: false}, {layout, measure: true, text: true},
]))("refreshes a preview without retrying failed tool renderers ($layout, measure: $measure, text: $text)",
  ({layout, measure, text}) => {
    const presentation = nextPresentation();
    const {h, card, traces, calls} = liveSavedReads(layout, 1, {expanded: true});
    const trace = Object.assign(traces[0]!, {error: "OLD NOTE"});
    const original = ToolExecutionComponent.prototype.render;
    const failed = vi.fn((): never => { throw Error("renderer failed"); });
    vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function(this: ToolExecutionComponent, width) {
      if (Reflect.get(this, "toolName") === "read") {
        const preview = JSON.stringify(Reflect.get(this, "result")?.content)?.includes("NOTE");
        if (!preview) return failed();
        if (text) {
          return failed();
        }
      }
      return original.call(this, width);
    });

    const first = h.render();
    expect(first).toContain("OLD NOTE");
    trace.error = "CURRENT NOTE";
    card.invalidate();
    expect(failed).toHaveBeenCalledTimes(text ? 3 : 2);

    let probe: string | undefined;
    if (measure) {
      trace.error = "MEASURED NOTE";
      card.invalidate();
      expect(presentation().measureLayout(() => h.render())).toContain("MEASURED NOTE");
      trace.error = "CURRENT NOTE";
      card.invalidate();
      probe = presentation().measureLayout(() => h.render());
    }
    const next = h.render();
    if (measure) expect(probe).toBe(next);
    expect(next).toContain("CURRENT NOTE");
    expect(next).toContain("result batch/1");
    expect(next).not.toContain("OLD NOTE");
    card.invalidate();
    expect(h.render()).toBe(next);
    Object.assign(calls[0]!, {status: "error"});
    card.invalidate();
    expect(h.render()).not.toContain("NATIVE batch/1");
    Object.assign(calls[0]!, {status: "ok"});
    card.invalidate();
    expect(h.render()).toBe(next);
    expect(failed).toHaveBeenCalledTimes(text ? 3 : 2);
  });

it.each(["preview", "record"])("rechecks recorded status when every child renderer has failed (%s changes)", change => {
  const {h, card, calls, traces} = liveSavedReads("items", 1, {expanded: true});
  Object.assign(calls[0]!, {error: "RECORD DIAGNOSTIC"});
  Object.assign(traces[0]!, {error: "TRACE NOTE"});
  const failed = vi.fn((): never => { throw Error("unavailable"); });
  const original = ToolExecutionComponent.prototype.render;
  const spy = vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function (this: ToolExecutionComponent, width) {
    const name = Reflect.get(this, "toolName");
    if (name === "read" || name !== "exec" && JSON.stringify(Reflect.get(this, "result")?.content)?.includes("NOTE"))
      return failed();
    return original.call(this, width);
  });
  try {
    expect(h.render()).toContain("RECORD DIAGNOSTIC");
    const attempts = failed.mock.calls.length;
    expect(attempts).toBeGreaterThan(0);
    Object.assign(calls[0]!, {durationMs: 17});
    card.invalidate();
    expect(h.render()).toContain("Recorded duration: 17 ms");
    expect(failed).toHaveBeenCalledTimes(attempts);
    if (change === "record") Reflect.deleteProperty(calls[0]!, "error");
    else Object.assign(traces[0]!, {error: "OTHER NOTE"});
    card.invalidate();
    const visible = h.render();
    expect(visible.includes("RECORD DIAGNOSTIC")).toBe(change === "preview");
    expect(visible).toContain("Status: ok");
  } finally { spy.mockRestore(); }
});

it.each(["items", "flat"] as const)("routes the painted result below a multiline provider failure (%s)", layout => {
  const {h, card, traces} = liveSavedReads(layout, 1, {expanded: true});
  const wheel = vi.fn(() => ({handled: true}));
  h.definitions.get("read")!.renderResult = () => new MouseRegion(new Text("LIST", 0, 0), wheel);
  const trace = traces[0]!;
  for (const error of [undefined, "first line\nsecond line"]) {
    Object.assign(trace, {status: error ? "error" : "done", error});
    card.invalidate();
    const lines = h.render().split("\n");
    const scroll = (y: number) => h.chat.handleMouse({type: "wheel", button: "none", wheelDelta: -3, x: 4, y, width: 100,
      height: lines.length, screenX: 4, screenY: y, shift: false, alt: false, ctrl: false});
    if (error) {
      const message = lines.findIndex(line => line.includes("second line"));
      expect(message).toBeGreaterThan(0);
      scroll(message);
      expect(wheel).not.toHaveBeenCalled();
    }
    const y = lines.findIndex(line => line.trim() === "LIST");
    expect(y).toBeGreaterThan(0);
    expect(scroll(y)?.handled, error).toBe(true);
    expect(wheel).toHaveBeenCalledWith(expect.objectContaining({y: 0, height: 1}));
    wheel.mockClear();
  }
});

it.each(["items", "flat"] as const)("keeps matching tool metadata distinct from Code delivery markers (%s)", layout => {
  for (const details of [{notification: true}, {trace_truncated: true}]) {
    const {h} = liveSavedReads(layout, 1, {expanded: true, details});
    expect(h.render(), JSON.stringify(details)).toContain("NATIVE batch/1");
  }
});

it.each((["items", "flat"] as const).flatMap(layout => (["default", "self"] as const).map(renderShell => ({layout, renderShell}))))(
  "keeps the painted mouse layout after measuring a narrower body ($layout, $renderShell)", ({layout, renderShell}) => {
    const presentation = nextPresentation();
    const {h} = liveSavedReads(layout, 1, {expanded: true});
    const events: string[] = [];
    const draw = vi.fn((width: number) => width < 80 ? [] : ["FIRST", "SECOND"]);
    Object.assign(h.definitions.get("read")!, {renderShell, renderResult() {
      const box = new Box(0, 0);
      box.addChild({invalidate() {}, render: draw});
      const press = (event: Parameters<Container["handleMouse"]>[0]) => {
        events.push(event.type); return {handled: true};
      };
      const button = new Text("BUTTON", 0, 0);
      if (layout === "items") { box.addChild(new MouseRegion(button, press)); return box; }
      box.addChild(button);
      return new MouseRegion(box, press);
    }});
    const screen = fullscreenInput(h.root);
    try {
      const lines = h.render().split("\n"), y = lines.findIndex(line => line.includes("BUTTON"));
      expect(y).toBeGreaterThan(1);
      screen.clickLine(y, {beforePress() {
        const narrow = presentation().measureLayout(() => h.chat.children[0]!.render(68));
        expect(narrow.join("\n")).toContain("BUTTON");
        expect(narrow.join("\n")).not.toContain("SECOND");
        draw.mockClear();
        h.chat.handleMouse({type: "wheel", button: "none", wheelDelta: -3, x: 4, y, width: 100, height: lines.length,
          screenX: 4, screenY: y, shift: false, alt: false, ctrl: false});
      }, redrawBeforeRelease: false, redrawAfterRelease: false});
      expect(events).toEqual(["wheel", "press", "release", "click"]);
      expect(draw).not.toHaveBeenCalled();
    } finally { screen.stop(); }
  });

it.each(["items", "flat"] as const)("recovers the displayed handler on the first paint after measuring a body (%s)", layout => {
  const presentation = nextPresentation();
  const {h} = liveSavedReads(layout, 1, {expanded: true});
  const clicks: number[] = [];
  const button = new MouseRegion({
    invalidate() {},
    render(width) {
      Reflect.set(button, "onMouse", (event: {type: string}) => {
        if (event.type === "click") clicks.push(width);
        return {handled: true};
      });
      return ["ACTION"];
    },
  }, () => undefined);
  h.definitions.get("read")!.renderResult = () => button;
  const screen = fullscreenInput(h.root);
  try {
    const y = h.render().split("\n").findIndex(line => line.includes("ACTION"));
    screen.clickLine(y, {
      beforePress() { presentation().measureLayout(() => h.chat.children[0]!.render(68)); },
      redrawBeforeRelease: false, redrawAfterRelease: false,
    });
    expect(clicks).toEqual([]);
    screen.clickLine(y);
    expect(clicks).toEqual([100]);
  } finally { screen.stop(); }
});

it.each(["items", "flat"] as const)("does not transfer a direct press through a lost or unverified route (%s)", layout => {
  for (const edge of ["detached", "measured then detached", "unverified", "unverified after probe", "withdrawn by child"]) {
    const presentation = nextPresentation();
    const {h, traces} = liveSavedReads(layout, 1, {expanded: true});
    const events: string[] = [];
    const unverified = edge.startsWith("unverified");
    const panel = unverified ? new class extends Box {
      override render(width: number) { return [...super.render(width)].reverse(); }
    }(0, 0) : new Box(0, 0);
    const button = new MouseRegion(new Text("INNER BUTTON", 0, 0), event => {
      events.push(event.type);
      if (edge === "withdrawn by child") { Reflect.deleteProperty(traces[0]!, "result"); return; }
      return {handled: true};
    });
    panel.addChild(button);
    if (unverified) panel.addChild(new Text("SECOND ROW", 0, 0));
    h.definitions.get("read")!.renderResult = () => new MouseRegion(panel, event => {
      events.push("outer " + event.type); return {handled: true};
    });
    const screen = fullscreenInput(h.root);
    try {
      const y = h.render().split("\n").findIndex(line => line.includes("INNER BUTTON"));
      expect(y).toBeGreaterThan(0);
      const probe = () => presentation().measureLayout(() => h.chat.children[0]!.render(68));
      screen.clickLine(y, {
        beforePress() { if (edge === "unverified after probe") probe(); },
        afterPress() {
          if (edge === "measured then detached") probe();
          if (edge.includes("detached")) panel.removeChild(button);
        },
        redrawBeforeRelease: false, redrawAfterRelease: false,
      });
      expect(events, edge).toEqual(unverified ? [] : ["press"]);
    } finally { screen.stop(); }
  }
});

it.each(["items", "flat"] as const)("retains only the same pressed control across native shell updates (%s)", layout => {
  for (const renderShell of ["default", "self"] as const) for (const replace of [false, true]) {
    const {h} = liveSavedReads(layout, 1, {expanded: true});
    const events: string[] = [];
    const control = () => new MouseRegion(new Text("CHILD CONTROL", 0, 0), event => {
      events.push(event.type); return {handled: true};
    });
    let button = control(), refresh!: () => void;
    const definition = h.definitions.get("read")!;
    definition.renderShell = renderShell;
    definition.renderResult = (_result, _options, _theme, ctx) => { refresh = ctx.invalidate; return button; };
    const screen = fullscreenInput(h.root);
    try {
      const y = h.render().split("\n").findIndex(line => line.includes("CHILD CONTROL"));
      screen.clickLine(y, {afterPress() { if (replace) button = control(); refresh(); }});
      expect(events, renderShell).toEqual(replace ? ["press"] : ["press", "release", "click"]);
    } finally { screen.stop(); }
  }
});

it.each(["items", "flat"] as const)("keeps the displayed route when a drag claims capture (%s)", layout => {
  for (const loss of ["detached", "withdrawn", "none"]) {
    const {h, card, traces} = liveSavedReads(layout, 1, {expanded: true});
    const events: string[] = [], panel = new Box(0, 0);
    const button = new MouseRegion(new Text("DRAG CONTROL", 0, 0), event => {
      events.push(event.type);
      if (event.type === "drag") {
        if (loss === "detached") panel.removeChild(button);
        if (loss === "withdrawn") {
          const trace = traces[0]!, result = trace.result;
          Reflect.deleteProperty(trace, "result");
          card.invalidate();
          try { h.runtime.observeMounts([card as unknown as NativeToolComponent]).refresh(); }
          finally { trace.result = result; }
        }
      }
      return {handled: true, capture: event.type === "drag"};
    });
    panel.addChild(button);
    h.definitions.get("read")!.renderResult = () => panel;
    const screen = fullscreenInput(h.root);
    try {
      const y = h.render().split("\n").findIndex(line => line.includes("DRAG CONTROL"));
      screen.dragLine(y, 1, 4);
      expect(events, loss).toEqual(loss === "none" ? ["press", "drag", "release"] : ["press", "drag"]);
    } finally { screen.stop(); }
  }
});

it.each(["items", "flat"] as const)("a wheel capture can take the release but not another control’s click (%s)", layout => {
  for (const capture of [true, false]) {
    const {h} = liveSavedReads(layout, 1, {expanded: true});
    const events: string[] = [], panel = new Box(0, 0);
    for (const label of ["PRESS HERE", "SCROLL HERE"]) {
      panel.addChild(new MouseRegion(new Text(label, 0, 0), event => {
        events.push(label + ":" + event.type);
        return {handled: true, capture: capture && event.type === "wheel"};
      }));
    }
    h.definitions.get("read")!.renderResult = () => panel;
    const screen = fullscreenInput(h.root);
    try {
      const y = h.render().split("\n").findIndex(line => line.includes("PRESS HERE"));
      screen.clickLine(y, {afterPress() { screen.wheelLine(y + 1); }, redrawBeforeRelease: false});
      expect(events).toEqual(["PRESS HERE:press", "SCROLL HERE:wheel", ...(capture
        ? ["SCROLL HERE:release"] : ["PRESS HERE:release", "PRESS HERE:click"])]);
    } finally { screen.stop(); }
  }
});

it.each(["fresh", "cached", "suspended"])("withholds a deleted record error when the body is unavailable (%s)", mode => {
  const {h, card, calls, traces, message} = liveSavedReads("items", 1, {expanded: true});
  Object.assign(calls[0]!, {error: "ERASED ERROR"});
  if (mode === "suspended") {
    expect(h.render()).toContain("NATIVE batch/1");
    Object.defineProperty(traces[0]!, "result", {get() { throw Error("busy"); }});
  } else {
    traces.length = 0;
    message.details.droppedTraceCount = 1;
  }
  card.invalidate();
  if (mode !== "fresh") expect(h.render()).toContain("ERASED ERROR");
  Reflect.deleteProperty(calls[0]!, "error");
  card.invalidate();
  expect(h.render()).not.toContain("ERASED ERROR");
});

it("measures an expanded Items child with its displayed renderer state", () => {
  const presentation = nextPresentation();
  const {h} = liveSavedReads("items", 1, {expanded: true});
  let expand!: () => void;
  h.definitions.get("read")!.renderResult = (_value, _options, _theme, ctx) => {
    expand = () => { ctx.state.open = true; ctx.invalidate(); };
    return {invalidate() {}, render: () => ctx.state.open ? ["BODY", "EXTRA LINE"] : ["BODY"]};
  };
  expect(h.render()).not.toContain("EXTRA LINE");
  expand();
  expect(h.render()).toContain("EXTRA LINE");

  const measured = presentation().measureLayout(() => h.chat.children[0]!.render(84).map(stripTerminalSequences));
  const drawn = h.chat.render(84).map(stripTerminalSequences);
  expect(drawn.join("\n")).toContain("EXTRA LINE");
  expect(measured).toEqual(drawn);
});

it.each(["items", "flat"] as const)("only retires the result whose value changed in a partial update (%s)", layout => {
  for (const field of ["error", "isError", "emittedImages", "invalid image", "details", "result", "pending",
    "removed", "missing content", "unreadable details"]) {
    const {h, card, traces} = liveSavedReads(layout, 2, {expanded: true, details: {version: 1}});
    expect(h.render()).toContain("NATIVE batch/1");
    const originals = traces.slice();
    for (const [index, trace] of originals.entries()) {
      const copy = structuredClone(trace);
      if (index === 0) copy.result.content[0]!.text = "replacement";
      if (field === "removed") {
        if (index === 0) Reflect.deleteProperty(copy, "result");
        Object.defineProperty(copy, "error", {get() { throw Error("unavailable"); }});
      } else if (field === "missing content") {
        Object.assign(copy.result, {trace_truncated: true, details: {version: index === 0 ? 2 : 1}});
        Reflect.deleteProperty(copy.result, "content");
      } else if (field === "unreadable details") {
        Object.defineProperty(copy.result, "details", {get() { throw Error("unavailable"); }});
      } else if (field === "result") Object.assign(copy.result, {trace_truncated: true});
      else if (field === "details") Object.assign(copy.result, {details: {trace_truncated: true}});
      else if (field === "pending") Object.assign(copy.result.details!, {deliveryPending: true});
      else if (field === "invalid image") Object.assign(copy, {emittedImages: [{contentIndex: 0, imageIndex: 1}]});
      else Object.defineProperty(field === "isError" ? copy.result : copy, field, {get() { throw Error("unavailable"); }});
      traces[index] = copy;
    }
    card.invalidate();
    h.render();
    traces.splice(0, traces.length, ...originals);
    card.invalidate();
    const restored = h.render();
    expect.soft(restored, field).toContain("NATIVE batch/2");
    expect.soft(restored, field).not.toContain("NATIVE batch/1");
  }
});

it.each(["items", "flat"] as const)("preserves evidence through a pending trace or a clipped delivery (%s)", layout => {
  const {h, card, message, traces} = liveSavedReads(layout, 2, {expanded: true});
  const first = traces[0]!, original = first.result;
  expect(h.render()).toContain("NATIVE batch/1");
  for (const status of ["running", "blocked"]) {
    Object.assign(first, {status, result: {content: [{type: "text", text: "PROGRESS"}]}});
    card.invalidate();
    const pending = h.render();
    expect(pending).not.toMatch(/PROGRESS|NATIVE batch\/1/);
    expect(pending).toContain("NATIVE batch/2");
    Object.assign(first, {result: original, status: "done"});
    card.invalidate();
    expect(h.render()).toContain("NATIVE batch/1");
  }
  const details = message.details;
  Object.assign(details, {trace_truncated: true});
  Object.assign(first, {trace_truncated: true});
  Reflect.deleteProperty(first, "result");
  const second = traces[1]!, saved = second.result;
  second.result = {content: [{type: "text", text: "changed"}]};
  card.invalidate();
  expect(h.render()).not.toContain("NATIVE batch/");
  Reflect.deleteProperty(details, "trace_truncated");
  Reflect.deleteProperty(first, "trace_truncated");
  first.result = original;
  second.result = saved;
  card.invalidate();
  const restored = h.render();
  expect(restored).toContain("NATIVE batch/1");
  expect(restored).not.toContain("NATIVE batch/2");
});

it.each(["items", "flat"] as const)("keeps saved siblings after receiving an unreadable inventory or program (%s)", layout => {
  const {h, message, card} = liveSavedReads(layout, 2, {expanded: true});
  const parent = card as unknown as NativeToolComponent;
  const binding = h.runtime.bind(parent)!;
  const recordedProgram = parent.args;
  parent.args = {code: "run()"};
  const first = message.details.traces[0]!;
  for (const [target, key, damage = null] of [
    [message.nestedCalls, "calls"], [message.details, "traces"], [first, "nativeCallIds"],
    [first, "result"], [first.result, "content"], [first, "emittedImages", "bad"], [first, "error", 42],
    [message, "details"], [message, "content"],
    [recordedProgram, "code"], [parent.args, "code"],
  ] as const) {
    expect(h.render()).toContain("NATIVE batch/1");
    const original = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, key === "code"
      ? {configurable: true, get() { throw Error("busy"); }} : {configurable: true, value: damage});
    try {
      card.invalidate();
      h.render();
      if (key === "result" || key === "content" && target === first.result) {
        const current = binding.current!;
        const rows = layout === "flat" ? current.activity!.rows : current.children!;
        expect(rows.map(row => row.summary.body), key).toEqual(["unknown", "present"]);
        expect(rows.map(row => !!row.suspended), key).toEqual([true, false]);
      } else expect(binding.current, key).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(target, key, original);
      else if (typeof target === "object" && target) Reflect.deleteProperty(target, key);
    }
    card.invalidate();
    const next = h.render();
    expect(next, key).toContain("NATIVE batch/1");
    expect(next, key).toContain("NATIVE batch/2");
  }
});

it.each(["items", "flat"] as const)("checks press and release without disabling a later gesture on the installed body (%s)", layout => {
  for (const failure of ["fold", "withdrawal", "painted", "card gap", "branch gap"]) {
    const {h, card, traces, message} = liveSavedReads(layout, 1, {expanded: true});
    let clicks = 0;
    h.definitions.get("read")!.renderResult = () => new MouseRegion(new Text("CHECK GESTURE", 0, 0), event => {
      if (event.type === "click") clicks++;
      return {handled: true};
    });
    const screen = fullscreenInput(h.root);
    const branch = vi.spyOn(h.runtime, "branch");
    const trace = traces[0]!, original = trace.result;
    const fail = () => Object.defineProperty(trace, "result", {configurable: true, get() { throw new Error("unavailable"); }});
    const restore = () => Object.defineProperty(trace, "result", {configurable: true, value: original});
    try {
      const line = h.render().split("\n").findIndex(row => row.includes("CHECK GESTURE"));
      expect(line).toBeGreaterThanOrEqual(0);
      screen.clickLine(line, {redrawBeforeRelease: false, redrawAfterRelease: false,
        afterPress() {
          if (failure === "fold") {
            const row = h.targets().find(item => item.label.includes("original-1.txt"))!;
            row.setExpanded(false); row.setExpanded(true);
          }
          else if (failure === "withdrawal") { Reflect.deleteProperty(trace, "result"); card.invalidate(); }
          else {
            const {nestedCalls} = message;
            if (failure === "branch gap") branch.mockReturnValue(undefined);
            else if (failure === "card gap") Object.assign(message, {nestedCalls: {complete: true, calls: null}});
            else fail();
            try {
              card.invalidate();
              screen.tui.renderNow();
              expect(screen.tui.getScreenLines().join("\n"), failure).not.toContain("CHECK GESTURE");
            } finally {
              message.nestedCalls = nestedCalls;
              branch.mockRestore();
              restore();
            }
            card.invalidate();
            screen.tui.renderNow();
            expect(screen.tui.getScreenLines()[line], failure).toContain("CHECK GESTURE");
          }
        },
      });
      expect(clicks, failure).toBe(0);
      clicks = 0;
      restore();
      screen.clickLine(line, {redrawBeforePress: failure === "fold"});
      expect(clicks, failure).toBe(failure === "withdrawal" ? 0 : 1);
    } finally { screen.stop(); }
  }
});

it.each(["items", "flat"] as const)("recovers from a transient check inside renderCall without trying a fallback in that draw (%s)", layout => {
  const {h, traces} = liveSavedReads(layout, 1, {expanded: true});
  const trace = traces[0]!, original = trace.result;
  let armed = true;
  h.definitions.get("read")!.renderCall = () => {
    if (armed) Object.defineProperty(trace, "result", {configurable: true, get() { throw new Error("not ready"); }});
    return new Text("CALL", 0, 0);
  };
  expect(h.render()).not.toMatch(/NATIVE batch|result batch/);
  armed = false;
  Object.defineProperty(trace, "result", {value: original});
  expect(h.render()).toContain("NATIVE batch/1");
});

it.each(["items", "flat"] as const)("keeps the recorded status on replay and repaint when only the reply is unreadable (%s)", layout => {
  const {h, card, traces} = liveSavedReads(layout, 1, {expanded: true});
  const trace = traces[0]!, result = trace.result;
  const first = h.render();
  expect(first).toContain("NATIVE batch/1");
  Object.defineProperty(trace, "result", {configurable: true, get() { throw Error("busy"); }});
  card.invalidate();
  for (const screen of [h.render(), h.render()]) {
    expect(screen).not.toMatch(/NATIVE batch|result batch/);
    expect(screen).toContain("Status: ok");
  }
  Object.defineProperty(trace, "result", {configurable: true, value: result});
  card.invalidate();
  expect(h.render()).toBe(first);
});

it.each(["items", "flat"] as const)("rechecks a withheld mounted body on the next draw at the same width (%s)", layout => {
  const {h, traces} = liveSavedReads(layout, 2, {expanded: true});
  const second = traces[1]!, result = second.result;
  let fail = false;
  const mounted = new Set<unknown>();
  h.definitions.get("read")!.renderResult = (_value, _options, _theme, ctx) => {
    if (ctx.toolCallId === "batch/2") mounted.add(ctx.state);
    return {render() {
      if (fail && ctx.toolCallId === "batch/1") {
        fail = false;
        Object.defineProperty(second, "result", {configurable: true, get() { throw Error("busy"); }});
      }
      return ["MOUNTED " + ctx.toolCallId];
    }, invalidate() {}};
  };
  expect(h.render()).toContain("MOUNTED batch/2");
  fail = true;
  const draw = () => h.chat.render(90).join("\n");
  expect(draw()).not.toContain("MOUNTED batch/2");
  Object.defineProperty(second, "result", {configurable: true, value: result});
  expect(draw()).toContain("MOUNTED batch/2");
  expect(mounted.size).toBe(1);
});

it("decodes native submissions and reports at separate deliveries, never while inspecting or drawing", () => {
  const h = fixture();
  const decode = vi.spyOn(patchRequest, "decodePatch"), applied = vi.spyOn(edits, "countPatchChanges");
  h.definitions.set("apply_patch", {name: "apply_patch",
    parameters: {type: "object", properties: {input: {type: "string"}}, required: ["input"]}});
  const request = {input: "*** Begin Patch\n*** Add File: before.txt\n+first\n*** End Patch"};
  const details = {patch: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new"};
  h.start(); h.nestedStart("p/1", "apply_patch", request);
  expect(decode).toHaveBeenCalledOnce();
  expect(applied).not.toHaveBeenCalled();
  request.input = "removed";
  h.emit("tool_execution_end", {toolCallId: "p/1", parentToolCallId: "p", toolName: "apply_patch",
    result: {content: [], details}, isError: false});
  expect(applied).toHaveBeenCalledOnce();
  details.patch = "unreadable";
  h.parent.updateResult(result([call("p/1", "apply_patch")]), false);
  expect(h.render()).toContain("before.txt");
  expect(h.targets().some(target => target.label.includes("before.txt"))).toBe(true);
  expect(h.render()).toContain("+1 -1");
  expect(decode).toHaveBeenCalledOnce(); expect(applied).toHaveBeenCalledOnce();
});

it.each(["items", "flat"] as const)("shares retained patch decoding without keeping withdrawn text (%s)", layout => {
  const decode = vi.spyOn(patchRequest, "decodePatch");
  const run = (clear: boolean) => {
    if (clear) {
      const prepare = CallIngress.prototype.prepare;
      vi.spyOn(CallIngress.prototype, "prepare").mockImplementation(function(this: CallIngress, input, commit) {
        this.release();
        return prepare.call(this, input, commit);
      });
    }
    const history = SessionManager.inMemory("/tmp");
    const parameters = {type: "object", properties: {input: {type: "string"}}, required: ["input"]};
    history.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "apply_patch", description: "", parameters}]});
    history.appendMessage(assistantCall("p"));
    const patch = (name: string) => ({input: `*** Begin Patch\n*** Add File: ${name}.txt\n+first\n*** End Patch`});
    const request = {id: "p/1", name: "apply_patch", status: "ok" as const, arguments: patch("original")};
    const saved = savedParent([call(request.id, request.name)], {complete: true, calls: [request]});
    history.appendMessage(saved);
    const h = fixture({history, layout});
    h.parent.updateArgs({code: "return 1"}); h.parent.updateResult(saved, false);
    const parent = h.parent as unknown as NativeToolComponent;
    const binding = h.runtime.bind(parent)!;
    const first = h.render();
    expect(first).toContain("original.txt");
    const held = binding.current!.children![0]!.summary;
    decode.mockClear(); h.requests.mockClear();
    request.arguments = patch("original");
    h.parent.invalidate();
    h.requests.mockClear();
    expect(h.render()).toBe(first);
    expect(h.requests).not.toHaveBeenCalled();
    expect(decode.mock.calls.length > 0).toBe(clear);
    Reflect.deleteProperty(request, "arguments");
    h.parent.invalidate();
    expect(h.render()).not.toContain("original.txt");
    request.arguments = patch("original");
    h.parent.invalidate();
    decode.mockClear();
    expect(h.render()).toBe(first);
    expect(decode).toHaveBeenCalled();
    expect(held.targets?.[0]?.path).toBe("original.txt");
    return {first, requests: h.requests.mock.calls.length};
  };
  expect(run(false)).toEqual(run(true));
});

it.each(["flat", "items"] as const)("keeps an independently verified request when only its result expires (%s)", layout => {
  const {h, card, requests, traces, message} = liveSavedReads(layout, 1, {omit: true});
  expect(h.render()).toContain("original-1.txt");
  requests[0]!.path = "detached.txt";
  traces.length = 0; message.details.droppedTraceCount = 1;
  card.invalidate();
  const current = h.render();
  expect(current).toContain("original-1.txt");
  expect(current).not.toContain("detached.txt");
  h.targets().find(target => target.label.includes("original-1.txt"))!.setExpanded(true);
  expect(h.render()).toContain("Detailed result unavailable");
  expect(h.render()).not.toContain("NATIVE batch/1");
});

it.each(["flat", "items"] as const)("uses a notified correction while folded and retires it on omission (%s)", layout => {
  for (const opened of [true, false]) {
    const {h, card, calls, traces, message} = liveSavedReads(layout, 2);
    h.render();
    const group = () => h.targets().find(target => target.kind === "group")!;
    if (opened) { group().setExpanded(true); h.render(); group().setExpanded(false); }
    const first = calls[0]!;
    if (!("arguments" in first)) throw new Error("Missing recorded request");
    first.arguments.path = "corrected.txt";
    card.invalidate();
    h.render();
    traces.shift(); message.details.droppedTraceCount = 1;
    card.invalidate();
    h.render(); group().setExpanded(true);
    expect(h.render()).toContain("corrected.txt");
    expect(h.render()).not.toContain("original-1.txt");
    Reflect.deleteProperty(calls[0]!, "arguments");
    Object.assign(calls[0]!, {argumentsBytes: 9100}); message.nestedCalls.complete = false;
    card.invalidate();
    expect(h.render()).not.toMatch(/original-1.txt|corrected.txt/);
    expect(h.render()).toContain("original-2.txt");
  }
});

it.each(["flat", "items"] as const)("shares discovery across open children including local delivery (%s)", layout => {
  const visits = (count: number) => {
    const {h, history, calls, traces} = liveSavedReads(layout, count, {expanded: true});
    let candidates = 0, siblings = 0, durations = 0;
    for (const call of calls) {
      Object.defineProperty(call, "durationMs", {get() { durations++; return 1; }});
      const {id} = call;
      Object.defineProperty(call, "id", {get() { candidates++; return id; }});
    }
    for (const trace of traces) {
      const {nativeCallIds} = trace;
      Object.defineProperty(trace, "nativeCallIds", {get() { siblings++; return nativeCallIds; }});
    }
    const entries = vi.spyOn(history, "getEntry");
    expect(h.render().match(/NATIVE batch\//g)).toHaveLength(count);
    // A handoff must check its address again, but never its display-only timing.
    expect(durations).toBeGreaterThanOrEqual(count);
    expect(candidates).toBeGreaterThan(durations);
    expect(siblings).toBeGreaterThanOrEqual(count);
    return [candidates, siblings, entries.mock.calls.length];
  };
  const small = visits(8), large = visits(24);
  for (const [i, value] of large.entries()) expect(value).toBeLessThanOrEqual(3 * small[i]!);
});

it.each(["items", "flat"] as const)("keeps publication and folded inspection independent of the provider's properties (%s)", layout => {
  const {h, card, message} = liveSavedReads(layout, 1);
  expect(h.render()).toContain("original-1.txt");
  const child = h.targets().find(item => item.label.includes("original-1.txt"))!;
  const binding = h.runtime.bind(card as unknown as NativeToolComponent)!;
  const fail = vi.fn(() => { throw new Error("Unobserved source read"); });
  const details = message.details;
  Object.defineProperty(message, "details", {configurable: true, get: fail});
  try {
    expect(binding.summary("settled")?.activity.calls?.total).toBe(1);
    expect(binding.activityPublication()?.rows.length).toBe(layout === "flat" ? 1 : undefined);
    expect(binding.continuation).toBe(false);
    expect(binding.stopRequested).toBe(false);
    expect(binding.hasNewOutput).toBe(true);
    expect(child.label).toContain("original-1.txt");
    expect(fail).not.toHaveBeenCalled();
  } finally { Object.defineProperty(message, "details", {value: details}); }
});

it("shares verified keyboard placement with flat activity and script controls, but not with held controls", () => {
  const {h} = liveSavedReads("flat", 1);
  expect(h.render()).toContain("original-1.txt");
  const nav = new ToolNavigation(h.targets);
  const mounts = vi.spyOn(h.runtime, "observeMounts");
  const last = nav.menu().selected!;
  mounts.mockClear();
  nav.act("toggle");
  expect(mounts).toHaveBeenCalledOnce();
  nav.act("up");
  const first = nav.menu().selected!;
  expect(first).not.toBe(last);
  mounts.mockClear();
  nav.act("toggle");
  expect(mounts).toHaveBeenCalledOnce();

  const expanded = first.expanded;
  h.chat.children.length = 0;
  first.setExpanded(!expanded);
  expect(first.expanded).toBe(expanded);
});

it.each(["items", "flat"] as const)("checks the held child itself after a new delivery (%s)", layout => {
  const {h, card, traces, delivered} = liveSavedReads(layout, 1);
  const child = h.targets().find(item => item.label.includes("original-1.txt"))!;
  expect(child.label).toContain("1 line");
  h.bulk(() => {
    traces[0]!.result.content[0]!.text += "\nchanged";
    card.updateResult(delivered, false);
    expect(child.label).toContain("original-1.txt");
    expect(child.label).not.toContain("1 line");
  });
  expect(child.label).toBe(h.targets().find(item => item.label.includes("original-1.txt"))!.label);
});

it.each(["items", "flat"] as const)("keeps the saved %s initial fold until the first successful layout", layout => {
  const {h} = liveSavedReads(layout, 2, {expanded: true});
  h.mode.toolOutputExpanded = false;
  const targets = h.targets(rows => { h.chat.addChild(new Text("barrier", 0, 0)); return rows; });
  expect(targets).toEqual([]);
  const next = h.targets();
  const group = next.find(row => row.kind === "group")!;
  expect(group.expanded).toBe(true);
  const member = next.find(row => row.label.includes("original-2.txt"))!;
  expect(member.expanded).toBe(true);
  member.setExpanded(false);
  expect(h.targets().find(row => row.label.includes("original-2.txt"))!.expanded).toBe(false);
});

it.each(["items", "flat"] as const)("keeps a remounted %s parent addressable without reviving its old slot", layout => {
  const {h, card} = liveSavedReads(layout, 2, {expanded: true});
  const first = h.targets().find(row => row.label.includes("original-2.txt"))!;
  const slot = h.chat.children[0] as NativeToolComponent;
  expect(first.expanded).toBe(true);
  h.chat.removeChild(card);
  h.chat.addChild(card);
  const next = h.targets().find(row => row.label.includes("original-2.txt"))!;
  expect(next).toBeDefined();
  expect(next).not.toBe(first);
  expect(next.expanded).toBe(true);
  slot.setExpanded(false);
  first.setExpanded(false);
  expect(next.expanded).toBe(true);
  expect(Reflect.get(card, "expanded")).toBe(true);
  next.setExpanded(false);
  expect(next.expanded).toBe(false);
  expect(h.render()).not.toContain("NATIVE batch/2");
  expect(h.render()).toContain("NATIVE batch/1");
});

it.each(["items", "flat"] as const)("formats the menu from the same Code placement it installs (%s)", layout => {
  const {h, card, traces, calls} = liveSavedReads(layout, 2, {expanded: true});
  const nav = new ToolNavigation(h.targets);
  for (const group of h.targets().filter(row => row.kind === "group")) group.setExpanded(true);
  const compare = () => {
    const frame = nav.renderMenu(160, () => true);
    expect(frame.complete).toBe(true);
    const {items, selected} = nav.menu();
    expect(frame.lines.slice(1, -1)).toEqual(items.map(target => (target === selected ? "> " : "  ") + target.label));
  };
  compare();
  const call = calls[1]!;
  Object.assign(call, {arguments: {path: "changed.txt"}});
  Reflect.deleteProperty(traces[0]!, "result");
  card.invalidate();
  compare();
  const next = nav.renderMenu(160, () => true);
  expect(next.lines.join(" ")).toContain("changed.txt");
  expect(next.lines.join(" ")).not.toContain("2 lines");
});

it("keeps a paused Flat replay from compacting away the child folds", () => {
  const history = SessionManager.inMemory("/tmp");
  history.appendMessage(assistantCall("p"));
  const saved = savedParent([call("p/1")], {complete: true, calls: [
    {id: "p/1", name: "read", status: "ok", arguments: {path: "paused.txt"}},
  ]});
  history.appendMessage(saved);
  const h = fixture({history, layout: "flat", expanded: true});
  const attach = vi.spyOn(h.presentation, "attach");
  h.parent.updateArgs({code: "return 1"}); h.parent.updateResult(saved, false);
  h.layout("flat"); h.render();
  const scope = attach.mock.results.at(-1)!.value;
  const child = () => h.targets().find(row => row.label.includes("paused.txt"))!;
  expect(child().expanded).toBe(true);
  child().setExpanded(false); h.render();
  const parent = h.runtime.bind(h.parent as unknown as NativeToolComponent)!;
  expect(parent.hasLiveEvidence).toBe(false);
  const branch = vi.spyOn(h.runtime, "branch").mockReturnValue(undefined);
  try {
    h.parent.invalidate();
    h.render();
    expect(parent.historyUnavailable).toBe(true);
    expect(scope.hasPromotedActivity).toBe(false);
    expect(scope.hasDetailState).toBe(true);
  } finally { branch.mockRestore(); }
  h.parent.invalidate();
  h.render();
  expect(child().expanded).toBe(false);
});

it.each(["items", "native"] as const)("does not pin an unopened replay by reading its targets (%s)", layout => {
  const h = fixture({layout, containerExpanded: false});
  h.chat.removeChild(h.parent);
  const replay = h.tool("codemode", "replayed", {code: "return 1"});
  replay.updateResult(result([call("replayed/1")], "OUTPUT"), false);
  h.chat.addChild(replay);
  const attach = vi.spyOn(h.presentation, "attach");
  const rows = vi.spyOn(summaryRows, "createSummaryRow");
  h.layout(layout);
  const scope = attach.mock.results[0]!.value;
  expect(scope.hasDetailState).toBe(false);
  rows.mockClear();
  expect(h.targets()).toHaveLength(1);
  expect(new ToolNavigation(h.targets).renderMenu(100, () => true).complete).toBe(true);
  expect(rows).not.toHaveBeenCalled();
  expect(scope.hasDetailState).toBe(false);
  if (layout === "items") {
    h.targets()[0]!.setExpanded(true);
    h.targets()[2]!.setExpanded(true);
    expect(scope.hasDetailState).toBe(true);
  }
});

it.each(["items", "flat"] as const)("does not construct temporary rows for repeated %s menus", layout => {
  const rows = vi.spyOn(summaryRows, "createSummaryRow");
  const {h} = liveSavedReads(layout, 8, {expanded: true});
  rows.mockClear();
  const nav = new ToolNavigation(h.targets);
  const first = nav.menu();
  expect(first.targets.length).toBeGreaterThan(8);
  expect(rows.mock.calls.length).toBeGreaterThanOrEqual(8);
  rows.mockClear();
  for (let i = 0; i < 3; i++) {
    const next = nav.menu();
    expect(next.targets).toBe(first.targets);
    expect(next.items.map(row => row.label)).toEqual(first.items.map(row => row.label));
  }
  expect(rows).not.toHaveBeenCalled();
});

it("reads a Flat heading once per parent and visits each child once per read", () => {
  function work(count: number) {
    const {h, card, calls} = liveSavedReads("flat", count);
    const group = h.targets().find(target => target.kind === "group")!;
    const args = Reflect.get(card, "args");
    let parents = 0, children = 0;
    Object.defineProperty(card, "args", {get() { parents++; return args; }});
    for (const call of calls) Object.defineProperty(call, "durationMs", {get() { children++; return 1; }});
    const read = {parents: 0, children: 0};
    h.bulk(() => {
      card.invalidate();
      parents = children = 0;
      expect(group.label).toContain(count + " files");
      read.parents = parents; read.children = children;
      expect(group.label).toContain(count + " files");
      expect({parents, children}).toEqual(read);
    });
    return read;
  }
  const small = work(4), large = work(32);
  expect(large.parents).toBeGreaterThan(0);
  expect(large.parents).toBe(small.parents);
  expect(large.children).toBeGreaterThanOrEqual(32);
  expect(large.children).toBeLessThanOrEqual(8 * small.children);
});

it.each(["before", "gone", "ambiguous"] as const)("follows a held Items key after a sibling change (%s)", change => {
  const {h, card, calls, delivered} = liveSavedReads("items", 2, {expanded: true});
  const held = h.targets().find(target => target.label.includes("original-2.txt"))!;
  expect(held).toBeDefined();
  h.bulk(() => {
    if (change === "before") calls.reverse();
    else if (change === "gone") calls.pop();
    else calls.push({...calls[1]!});
    card.updateResult(delivered, false);
    if (change === "before") expect(held.label).toContain("original-2.txt");
    else expect(held.label).not.toContain("original-");
  });
});

it("reads the same menu window that survives a Code heading refresh", () => {
  const {h, card, calls} = liveSavedReads("items", 2);
  const reads: number[] = [];
  for (let i = 0; i < 6; i++) {
    const card = h.tool("read", "extra-" + i, {path: "/tmp/" + i});
    const out = {content: [{type: "text" as const, text: "one"}], isError: false};
    card.updateResult(out, false);
    h.chat.addChild(new Text("barrier", 0, 0));
    h.chat.addChild(card);
    Object.defineProperty(out, "structuredContent", {get() { reads.push(i); }});
  }
  h.chat.children.push(h.chat.children.shift()!);
  const nav = new ToolNavigation(h.targets);
  const targets = nav.view().targets;
  const heading = targets.find(row => row.kind === "group" && row.parent)!;
  expect(heading.label).toContain("2 files");
  for (let i = targets.length - 1; i > targets.indexOf(heading); i--) nav.act("up");
  reads.length = 0;
  const call = calls[0]!;
  if (!("arguments" in call)) throw new Error("Expected a retained child request");
  call.arguments.path = "changed.txt";
  card.invalidate();
  const menu = nav.menu();
  expect(menu.selected).toBe(heading);
  expect(menu.items[0]).toBe(targets[5]);
  for (const target of menu.items) expect(target.label).toBeTruthy();
  expect(reads).toEqual([]);
});

it.each(["changed", "withdrawn"] as const)("reads the entire mixed heading from one delivery (%s)", change => {
  const {h, card, traces, calls, delivered} = liveSavedReads("flat", 1);
  const direct = h.tool("read", "b", {path: "/tmp/other.ts"});
  const out = {content: [{type: "text" as const, text: "one"}], isError: false};
  direct.updateResult(out, false);
  h.chat.addChild(direct);
  expect(h.render()).toContain("2 lines");
  const group = h.targets()[0]!;
  expect(group.label).toContain("2 files (2 lines)");
  h.bulk(() => {
    out.content[0]!.text = "one\ntwo";
    direct.updateResult(out, false);
    if (change === "changed") traces[0]!.result.content[0]!.text = "changed\nnow\nthree";
    else calls.length = 0;
    card.updateResult(delivered, false);
    expect(group.label).toContain(change === "changed" ? "2 lines from 1 read" : "Tool calls");
    expect(group.expanded).toBe(false);
  });
  if (change === "changed") expect(h.targets()[0]!.label).toContain("2 lines from 1 read");
});

it.each([true, false])("uses a mixed folded heading's contributors even on a cached draw (Code first: %s)", first => {
  const {h} = liveSavedReads("flat", 1);
  const direct = h.tool("read", "b", {path: "/tmp/other.ts"});
  const out = {content: [{type: "text" as const, text: "one"}], isError: false, durationMs: 50};
  direct.updateResult(out, false);
  h.chat.addChild(direct);
  if (!first) h.chat.children.unshift(h.chat.children.pop()!);
  const late = h.tool("bash", "c", {command: "echo next"});
  const render = late.render.bind(late);
  let mutate = () => {};
  late.updateResult({content: [{type: "text", text: "ok"}], isError: false});
  late.setExpanded(true);
  late.render = width => { mutate(); return render(width); };
  h.chat.addChild(late);
  expect(h.render()).toContain("2 lines");
  h.requests.mockClear();
  mutate = () => { out.content[0]!.text += "\nextra"; direct.invalidate(); };
  expect(h.render()).toContain("2 lines");
  expect(h.requests).toHaveBeenCalledOnce();
  expect(h.render()).toContain("3 lines");
  expect(h.requests).toHaveBeenCalledOnce();
  mutate = () => {};
  expect(h.render()).toContain("4 lines");
});
