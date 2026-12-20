import { afterEach, describe, expect, it, vi } from "vitest";
import { InteractiveMode, AssistantMessageComponent, ToolExecutionComponent, SessionManager, createReadTool, createWriteTool, createBashTool, createCodemodeExtension, initTheme,
  type ExtensionAPI, type ExtensionContext, type ToolDefinition, type ToolRenderers, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Box, Container, Image, MouseRegion, Text, stripTerminalSequences, visibleWidth, getCapabilities, setCapabilities, type Component } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import { CodemodeParent, CodemodeRuntime } from "../../src/codemode/pi.js";
import { CodemodePresentation } from "../../src/codemode/view.js";
import { groupingPolicy, relatedGroupingPolicy, type GroupingPolicy } from "../../src/grouping-policy.js";
import { defaultSettings, type CodeLayout } from "../../src/settings.js";
import { resolveAppearance, type AppearanceSettings } from "../../src/transcript-appearance.js";
import type { DisplayLimits } from "../../src/display.js";
import type { ToolGroupingRules } from "../../src/classify.js";
import { ToolNavigation } from "../../src/navigation.js";
import { fullscreenInput } from "../fixtures/native-fullscreen.js";
import { png } from "../fixtures/png.js";
import { theme } from "../fixtures/pi-theme.js";
initTheme("dark", false);
const cleanups: (() => void)[] = [];
const isImageLine = (line: string) => line.includes("\x1b_G");
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
const header = { type: "text" as const, text: "Script completed\nWall time 0.1 seconds\nOutput:\n" };
const call = (id: string, name = "read", status = "ok") => ({ id, name, status, args: '{"path":"preview' });
const result = (calls: unknown[], text?: string) => ({ content: [header, ...(text === undefined ? [] : [{ type: "text" as const, text }])], details: { calls }, isError: false });

function fixture(options: { expanded?: boolean; containerExpanded?: boolean; colored?: boolean; oldId?: string; child?: ToolRenderers; accessorChildren?: boolean; codemodeRegistered?: boolean;
  layout?: CodeLayout; groupCodemode?: boolean; nativeCode?: boolean; output?: ToolRenderers; noOutputResolver?: boolean;
  rules?: ToolGroupingRules; grouping?: GroupingPolicy; fixedChatRender?: boolean;
  renderer?: ToolRendererResolver; history?: SessionManager; resolveIntent?: (id: string) => string | undefined;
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
  const codeParameters = { type: "object", properties: { code: { type: "string" } }, required: ["code"] };
  let builtin: ToolDefinition | undefined;
  if (options.nativeCode) createCodemodeExtension({models: false, mode: "on"})({
    registerTool: (value: ToolDefinition) => { if (value.name === "codemode") builtin = value; },
    on: () => {}, getAllTools: () => [], getPendingNamespaces: () => [], getSettings: () => ({}),
    appendEntry: () => { throw new Error("Unexpected storage mutation"); },
  } as unknown as ExtensionAPI);
  const codeDefinition = {name: "codemode", parameters: codeParameters, ...sourceRender, execute: builtin?.execute};
  const definitions = new Map<string, ToolRenderers & {name: string; parameters: unknown}>([
    ["codemode", codeDefinition],
    ["read", { name: "read", parameters: createReadTool("/tmp").parameters, ...(options.child ?? {}) }],
    ["bash", { name: "bash", parameters: createBashTool("/tmp").parameters }],
  ]);
  if (options.codemodeRegistered === false) definitions.delete("codemode");
  let layout: CodeLayout = options.layout ?? "items", pad = 0, showImages = true;
  const sessionManager = options.history ?? { getEntries: () => options.oldId ? [{ type: "message", message: { role: "toolResult", toolCallId: options.oldId } }] : [] };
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
    getTheme: () => options.colored ? theme : ({ bold: (s: string) => s, fg: (_kind, s: string) => s }), requestRender: requests,
    codemode: presentation, showCodeSections: true, outputPad: () => mode.outputPad,
    grouping: options.grouping ?? relatedGroupingPolicy(options.rules ?? (options.groupCodemode ? {codemode: "read"} : undefined)),
    ...(options.resolveIntent ? {resolveIntent: options.resolveIntent} : {}),
    ...(options.displayLimits ? {displayLimits: options.displayLimits} : {}),
    resolveParameters: name => definitions.get(name)?.parameters,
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
    async run(code: string, beforeEnd?: () => void, beforeDisplay?: () => void) {
      if (!codeDefinition.execute) throw new Error("Native executor unavailable");
      parent.updateArgs({code}); start();
      const context = {tools: [], sessionManager: {getBranch: () => []},
        executeTool: () => { throw new Error("Unexpected nested tool"); }} as unknown as Parameters<ToolDefinition["execute"]>[4];
      const native = await codeDefinition.execute("p", {code}, undefined,
        update => parent.updateResult({...update, isError: update.isError === true}, true), context);
      beforeEnd?.();
      emit("tool_execution_end", {toolCallId: "p", toolName: "codemode", result: native, isError: native.isError === true});
      beforeDisplay?.();
      parent.updateResult({...native, isError: native.isError === true}, false);
      return native;
    },
    tool(name: string, id: string, args: unknown) {
      return new ToolExecutionComponent(name, id, args, { outputPad: pad }, mode.getRegisteredToolDefinition(name),
        { requestRender: requests } as never, "/tmp");
    },
    targets: () => detach.targets(),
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
  const visible = h.render();
  expect(visible).toContain("ORIGINAL-AGGREGATE");
  expect(visible).toContain("▾ Script output");
  expect(visible).toContain("OUTPUT b");
  if (failure === "unreadable") {
    vi.mocked(history.getEntry).mockRestore();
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
    expect(group.label.trimStart()).toBe("▸ Reading (2 calls; 1 line from 1 read)");
    expect(members()).toEqual([]);

    group.setExpanded(true); h.render();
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
    const h = fixture(); h.start();
    for (const [id, path] of [["p/1", "/first"], ["p/2", "/second"]]) {
      h.nestedStart(id!, "read", {path}); h.nestedEnd(id!, "read", `BODY-${path}`);
    }
    h.parent.updateResult(result([call("p/1"), call("p/2")]), false); h.render();
    h.parent.updateResult(result([call("p/2")]), false); h.render();
    h.targets().find(target => target.label.includes("Read /second"))!.setExpanded(true);
    const visible = h.render();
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
    const counts = [callRenderer.mock.calls.length, resultRenderer.mock.calls.length];
    const states = new Map(callRenderer.mock.calls.map(([, , ctx]) => [ctx.toolCallId, ctx.state]));
    h.parent.updateResult(result([call("p/2"), call("p/1")]), false);
    const visible = h.render();
    expect(visible.indexOf("STATE-p/2")).toBeLessThan(visible.indexOf("STATE-p/1"));
    expect(callRenderer.mock.calls.length).toBeGreaterThan(counts[0]!);
    expect(resultRenderer.mock.calls.length).toBeGreaterThan(counts[1]!);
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
    const failed = h.render();
    expect(failed).toContain("ORIGINAL-AGGREGATE");
    expect(failed).not.toContain("Read /sample.ts");
    h.requests.mockClear();
    h.render();
    expect(h.requests).not.toHaveBeenCalled();

    read.mockRestore();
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
    expect(h.runtime.historicalParameters(parent, first)?.get("operation")).toBe(schema.parameters);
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
    expect(read(first)).toBe(schema);
    const replacement = {...first};
    entry.message = replacement;
    expect(read(first)).toBeUndefined();
    expect(read(replacement)).toBe(schema);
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
    expect(labels).toContain("Wrote a.txt · Edited (1 call; requested +1 -0)");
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

  it.each(["retained", "preview"])("resolves the individual child intent instead of requiring a body or copying a request field: %s", source => {
    const resolveIntent = vi.fn((id: string) => id === "p/1" ? "RESTORED_CHILD_PURPOSE" : undefined);
    const h = fixture({layout: "flat", resolveIntent});
    const args = {path: "/intent.ts", displaySummary: "REQUEST_FIELD_PURPOSE"};
    const records = [{...call("p/1"), args: JSON.stringify(args)}];
    const message = source === "retained" ? savedParent(records, {
      complete: true, calls: [{id: "p/1", name: "read", arguments: args, status: "ok"}],
    }) : result(records);
    h.parent.updateResult(message, false); h.render();
    const label = h.targets().find(target => target.label.includes("Read /intent.ts"))!.label;
    expect(label).toContain("RESTORED_CHILD_PURPOSE"); expect(label).not.toContain("REQUEST_FIELD_PURPOSE");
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
    expect(h.targets().some(target => target.label.includes("Wrote /second.ts (requested 1 line)"))).toBe(true);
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
    const h = fixture({colored: true});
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
    expect(h.runtime.bind(parent as unknown as NativeToolComponent)?.supported()).toBe(true);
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
    const h = fixture({ containerExpanded: false }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")], "SCRIPT-OUTPUT"), false);
    expect(h.render()).toContain("▸ Ran code");
    expect(h.targets()).toHaveLength(1);
    expect(h.render()).not.toMatch(/SOURCE CONTROL|CHILD-RESULT|SCRIPT-OUTPUT|Script output/);

    h.targets()[0]!.setExpanded(true);
    const opened = h.render();
    expect(opened).toContain("▾ Ran code");
    expect(opened).toContain("▸ Call");
    expect(opened).toContain("▸ Script output");
    expect(h.targets()).toHaveLength(4);
    expect(h.targets().slice(1).every(target => !target.expanded)).toBe(true);
    expect(opened).not.toMatch(/SOURCE CONTROL|CHILD-RESULT|SCRIPT-OUTPUT/);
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
    const h = fixture({ colored: true }); const args = {command: "printf 'PARITY'"};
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

  it("detects same-length replacement/reordering and preserves a replacement array with identical members", () => {
    const h = fixture(); h.chat.clear();
    const reads = ["a", "b", "c"].map(id => {
      const tool = h.tool("read", id, { path: `/tmp/${id}` });
      tool.updateResult({ content: [{ type: "text", text: id }], isError: false }); return tool;
    });
    h.chat.addChild(reads[0]!); h.chat.addChild(reads[1]!); h.render();
    h.targets()[0]!.setExpanded(true); h.render();
    h.chat.children.splice(1, 1, new Text("BOUNDARY", 0, 0));
    expect(h.render()).toContain("BOUNDARY"); expect(h.targets().some(target => target.kind === "group")).toBe(false);
    h.chat.children[1] = reads[2]!; h.render();
    expect(h.targets()[0]).toMatchObject({kind: "group", expanded: false});
    h.targets()[0]!.setExpanded(true);
    h.chat.children.reverse(); h.render();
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
    expect(h.targets().some(target => target.kind === "group")).toBe(false);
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
    for (const action of ["apply_patch", "codemode", "change_file"]) {
      expect(labels.some(label => label.startsWith(`▾ ${action} OPAQUE PREVIEW`))).toBe(true);
    }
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

  it("refuses body association for a completed parent ID from native history", () => {
    const h = fixture({ expanded: true, oldId: "p" }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    h.parent.updateResult(result([call("p/1")]), false);
    const visible = h.render();
    expect(visible).not.toContain("CHILD-RESULT"); expect(visible).toContain("Detailed result unavailable");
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

  it("keeps source counts, outcome and time aligned with the sealed item snapshot", () => {
    const h = fixture({ expanded: true }); h.start(); h.nestedStart("p/1"); h.nestedEnd("p/1");
    const activity = call("p/1"), final = { ...result([activity], "FINAL-OUTPUT"), durationMs: 1200 };
    h.parent.updateResult(final, false);
    h.render();
    const before = h.targets()[0]!.label;
    activity.name = "write";
    h.parent.invalidate(); h.render(); expect(h.targets()[0]!.label).toBe(before);
    h.parent.updateResult({ ...result([call("p/2", "write", "running")], "LATE-PARTIAL"), isError: true }, true);
    const after = h.render();
    expect(h.targets()[0]!.label).toBe(before);
    expect(after).toContain("CHILD-RESULT"); expect(after).toContain("FINAL-OUTPUT"); expect(after).not.toContain("LATE-PARTIAL");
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
    const firstFrame = h.render();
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
      expect(h.chat.render(100).filter(isImageLine)).toHaveLength(0);
      h.showImages(true);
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

it("pre-paint Code mount currency: admits the remaining recorded-only card after a silent removal", () => {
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
  h.chat.children.splice(duplicate, 1);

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
  const source = binding.source.bind(binding);
  const fail = vi.fn((): never => { throw new Error("unavailable Call"); });
  vi.spyOn(binding, "source").mockImplementation(display => {
    if (!display) return source();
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
  const bodies = vi.spyOn(CodemodeParent.prototype, "createBody");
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
