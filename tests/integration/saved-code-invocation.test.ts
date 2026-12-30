import { expect, it, vi } from "vitest";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findPackageJSON } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { getPackageDir, initTheme, ToolExecutionComponent, type ExtensionFactory, type MessageEndEventResult } from "@earendil-works/pi-coding-agent";
import { MouseRegion, Text, getCapabilities, setCapabilities, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { CodemodeRuntime } from "../../src/codemode/pi.js";
import { png } from "../fixtures/png.js";
import { click, code, declaration, fixtureTool, kittyFrame, observeToolViews, openItems, receipt, savedCodeFixture, text,
  type HostFixture } from "./fixtures/saved-code.js";

const image = png();
const imageReference = {contentIndex: 1, imageIndex: 0};

async function runCode(h: HostFixture, call: Omit<ReturnType<typeof declaration>, "stopReason"> &
  {stopReason: "toolUse" | "length"}, folded = false) {
  const {session} = h.owner;
  type Stream = Awaited<ReturnType<typeof session.agent.streamFunction>>;
  const aiManifest = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")));
  if (!aiManifest) throw new Error("Pi runtime AI module unavailable");
  const {createAssistantMessageEventStream} = await import(pathToFileURL(join(dirname(aiManifest), "dist/index.js")).href) as {
    createAssistantMessageEventStream(): Stream;
  };
  let turn = 0;
  vi.spyOn(h.modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const message = turn++ === 0 ? call
      : {...declaration("unused"), content: [text("Done")], stopReason: "stop" as const};
    if (message.stopReason === "length") {
      const partial = {...message, stopReason: "toolUse" as const};
      for (const [contentIndex, toolCall] of partial.content.entries())
        stream.push({type: "toolcall_end", contentIndex, toolCall, partial});
    }
    stream.push({type: "done", reason: message.stopReason, message});
    return stream;
  };
  h.draw();
  h.mode.subscribeToAgent();
  h.mode.setToolsExpanded(!folded);
  await session.prompt("Use the fixture code tool.");
}

it("promotes a mounted settled result into the same independent sections as native Codemode", async () => {
  const callbacks = {call: vi.fn(), result: vi.fn()};
  const h = await savedCodeFixture({extraTools: ["script_bridge"], beforeProduct: [fixtureTool("script_bridge", callbacks)]});
  const assistant = declaration("call", "script_bridge"), saved = receipt("call", "script_bridge");
  const messageEntryId = h.manager.appendMessage(assistant);
  h.draw();
  const parent = h.mode.chatContainer.children.find((child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent)!;
  const liveResult = {content: saved.content, details: saved.details, isError: false};
  const before = structuredClone(saved);
  parent.setExpanded(true);
  parent.updateResult(liveResult, true);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  parent.updateResult(liveResult, false);
  expect(h.render()).not.toContain("Ran code");
  expect(h.mode.chatContainer.children).toContain(parent);
  const toolResultEntryId = h.manager.appendMessage(saved);
  await h.owner.session.extensionRunner.emitBoundary({type: "turn_end", outcome: "completed", turnIndex: 1,
    message: assistant, messageEntryId, toolResults: [saved], toolResultEntryIds: [toolResultEntryId]},
  () => ({contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true}));

  expect(h.mode.chatContainer.children).toContain(parent);
  let now = h.render();
  expect(now).toMatch(/Ran code.*2 recorded calls — 1 child failed/);
  expect(now).not.toMatch(/PROVIDER AGGREGATE RESULT|Show recorded calls|SAVED CHILD ONLY|INDEPENDENT SCRIPT PRINT/);
  expect(h.lines().filter(line => line.trim().startsWith("▸")).map(line => line.trim().slice(2))).toEqual([
    "Call", expect.stringContaining("fixture_read"), expect.stringContaining("fixture_fail"), "Script output",
  ]);

  openItems(h, "▸ Call", "SOURCE CONTROL");
  expect(h.render()).toContain(code);
  openItems(h, "▸ fixture_read");
  now = h.render();
  expect(now).toContain("Saved preview");
  expect(now).toContain("Reported as: script_alias");
  expect(now).toContain('Reported input: {"value":"reported"}');
  expect(now).toContain("SAVED CHILD ONLY");
  expect(now).not.toContain("CAUGHT CHILD FAILURE");
  openItems(h, "▸ Script output");
  now = h.render();
  expect(now).toContain("INDEPENDENT SCRIPT PRINT");
  expect(now).toMatch(/\bOK\b/);
  openItems(h, "▾ Ran code");
  expect(h.render()).not.toMatch(/SAVED CHILD ONLY|INDEPENDENT SCRIPT PRINT|SOURCE CONTROL/);
  openItems(h, "▸ Ran code");
  expect(h.render()).toContain("SAVED CHILD ONLY");
  expect(h.render()).toContain("INDEPENDENT SCRIPT PRINT");
  expect(new Set([...callbacks.call.mock.calls, ...callbacks.result.mock.calls].map(([state]) => state)).size).toBe(1);
  expect(callbacks.result).toHaveBeenCalled();
  expect(saved).toEqual(before);
  expect(Reflect.get(parent, "result")).toBe(liveResult);

  const recheck = (from: string, to: string) => {
    h.manager.branch(to);
    return h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: from, newLeafId: to});
  };
  await recheck(toolResultEntryId, messageEntryId);
  expect(h.mode.chatContainer.children).toContain(parent);
  parent.setExpanded(true);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  expect(h.render()).not.toContain("SAVED CHILD ONLY");

  await recheck(messageEntryId, toolResultEntryId);
  parent.setExpanded(true);
  expect(h.render()).toContain("SAVED CHILD ONLY");
  expect(h.mode.chatContainer.children).toContain(parent);

  h.draw();
  expect(h.mode.chatContainer.children).not.toContain(parent);
  h.mode.setToolsExpanded(true);
  parent.setExpanded(false);
  expect(h.render()).toContain("▾ fixture_read");
  expect(h.render()).toContain("SAVED CHILD ONLY");
  expect(h.render()).not.toContain("PROVIDER AGGREGATE RESULT");
  expect(h.manager.getEntry(toolResultEntryId)).toMatchObject({message: before});
});

it.each(["tree", "compact"])("preserves independent nested disclosures when Pi rechecks the same saved exec (%s)", async event => {
  const h = await savedCodeFixture({extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const first = h.manager.appendMessage(declaration("call"));
  const saved = receipt(), entry = h.manager.appendMessage(saved);
  h.manager.appendMessage({...declaration("tail"), content: [text("Done")], stopReason: "stop"});
  h.draw();
  openItems(h, "▸ Ran code", "▸ Call", "▸ fixture_read", "▸ Script output");
  const expectChoices = () => {
    const frame = h.render();
    expect(frame).toContain("SOURCE CONTROL");
    expect(frame).toContain("SAVED CHILD ONLY");
    expect(frame).toContain("INDEPENDENT SCRIPT PRINT");
    expect(frame).not.toContain("CAUGHT CHILD FAILURE");
  };
  expectChoices();

  if (event === "tree") {
    await h.owner.session.navigateTree(entry);
    expect(h.manager.getLeafId()).toBe(entry);
  } else {
    const cp = h.checkpoint("kept", undefined, first);
    if (cp.type !== "compaction") throw new Error("Expected a checkpoint");
    await h.owner.session.extensionRunner.emit({type: "session_compact", compactionEntry: cp,
      fromExtension: true, reason: "manual", willRetry: false});
  }
  expectChoices();

  saved.content[1]!.text = "REVISED SCRIPT PRINT";
  saved.details.traces[0]!.result!.content[0]!.text = "REVISED CHILD";
  const leaf = h.manager.getLeafId();
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const revised = h.render();
  expect(revised).toContain("REVISED CHILD");
  expect(revised).not.toMatch(/SAVED CHILD ONLY|INDEPENDENT SCRIPT PRINT|REVISED SCRIPT PRINT/);
  openItems(h, "▸ Script output");
  expect(h.render()).toContain("REVISED SCRIPT PRINT");
});

it.each([
  {failed: false, folded: false},
  {failed: true, folded: true},
])("refreshes cached Flat output on a theme change (failed: $failed, folded: $folded)", async ({failed, folded}) => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "none", extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const saved = receipt();
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage(failed ? {...saved, isError: true, content: [text("FAILURE"), saved.content[1]!],
    details: {...saved.details, statusPrefix: true, scriptError: "failure"}} : saved);
  h.draw();
  h.mode.setToolsExpanded(true);
  const output = () => h.mode.chatContainer.render(100).find(line => line.includes("INDEPENDENT SCRIPT PRINT"));
  const dark = output();
  expect(dark).toBeDefined();
  expect(h.render()).toContain(failed ? "Script failed" : "Script details");
  if (folded) h.mode.setToolsExpanded(false);

  try {
    initTheme("light", false);
    h.mode.ui.invalidate();
    if (folded) {
      expect(output()).toBeUndefined();
      h.mode.setToolsExpanded(true);
    }
    const refreshed = output();

    h.draw();
    h.mode.setToolsExpanded(true);
    const fresh = output();
    expect(fresh).toBeDefined();
    expect(fresh).not.toEqual(dark);
    expect(refreshed).toEqual(fresh);
  } finally { initTheme("dark", false); }
});

it("repaints invalidated Code item and section components at the same width", async () => {
  const h = await savedCodeFixture({groupingStyle: "none", extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage(receipt());
  h.draw();
  openItems(h, "▸ Ran code");
  h.render();
  const scope = h.mode.chatContainer.children.find(child => child.render(100).some(line =>
    stripTerminalSequences(line).includes("Ran code"))) as Component & {children: Component[]};
  const header = (row: Component) => stripTerminalSequences(row.render(100)[0] ?? "").trim();
  const rows = scope.children.filter(child => /^▸ (?:Call|Script output|fixture_read)/.test(header(child)));
  expect(rows.map(header)).toHaveLength(3);
  for (const row of rows) (row as Component & {setExpanded(value: boolean): void}).setExpanded(true);
  scope.invalidate();
  for (const row of rows) expect(header(row)).toMatch(/^▾ /);
  expect(scope.render(100).map(stripTerminalSequences).join("\n")).toContain("SAVED CHILD ONLY");
});

it("reuses a saved request across folds but honors renderer invalidation while hidden", async () => {
  let title = "FIRST REQUEST";
  let invalidate: () => void;
  const render = vi.fn(() => new Text(title, 0, 0));
  const reader: ExtensionFactory = pi => pi.registerTool({
    name: "fixture_read", label: "Read", description: "Read a file",
    parameters: {type: "object", properties: {path: {type: "string"}}},
    execute: async () => { throw new Error("Rendering must not execute a tool"); },
    renderCall(_args, _theme, ctx) { invalidate = ctx.invalidate; return render(); },
  });
  const h = await savedCodeFixture({codeLayout: "flat", showCodeSections: false, extraTools: ["exec", "fixture_read"],
    beforeProduct: [fixtureTool(), reader]});
  const saved = receipt();
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage({...saved, nestedCalls: {complete: true, calls: [
    {id: "call/1", name: "fixture_read", status: "ok", arguments: {path: "a.txt"}},
  ]}, details: {...saved.details, traces: [{...saved.details.traces[0]!,
    result: {content: [text("line\n".repeat(24) + "LAST LINE")]}}]}});
  h.draw();

  const chat = h.mode.chatContainer;
  h.mode.setToolsExpanded(true);
  const first = h.render();
  expect(first).toContain("FIRST REQUEST");
  expect(first).toContain("LAST LINE");
  render.mockClear();
  h.mode.setToolsExpanded(false);
  expect(h.render()).not.toMatch(/FIRST REQUEST|LAST LINE/);
  h.mode.setToolsExpanded(true);
  expect(h.render()).toEqual(first);
  expect(render).not.toHaveBeenCalled();

  click(chat, "LAST LINE");
  expect(h.render()).not.toContain("LAST LINE");
  title = "UPDATED REQUEST";
  invalidate!();
  click(chat, "▸ fixture_read");
  const updated = h.render();
  expect(updated).toContain(title);
  expect(updated).toContain("LAST LINE");
});

it("preserves image occurrences and does not mistake a printed native framing line for a protocol block", async () => {
  const caps = getCapabilities();
  setCapabilities({...caps, images: "kitty"});
  try {
    const h = await savedCodeFixture({extraTools: ["exec"], beforeProduct: [fixtureTool()]});
    const saved = receipt(), [one, two] = saved.details.traces;
    h.manager.appendMessage(declaration("call"));
    h.manager.appendMessage({...saved, content: [text("Script completed\nWall time 0.1 seconds\nOutput:\n"), image],
      details: {...saved.details, traces: [{...one!, emittedImages: [imageReference]}, two!]}});
    h.draw(); openItems(h, "▸ Ran code");
    openItems(h, "▸ fixture_read", "▸ Script output");
    const frame = kittyFrame(h);
    expect(frame.text).toContain("Image shown in Script output.");
    expect(frame.text).toContain("Wall time 0.1 seconds");
    expect(frame.images).toEqual([image.data]);
  } finally { setCapabilities(caps); }
});

it.each([
  {codeLayout: "flat", selected: false}, {codeLayout: "items", selected: false},
  {codeLayout: "flat", selected: true}, {codeLayout: "items", selected: true},
] as const)("follows the current linked image and script visibility in $codeLayout (call renderer: $selected)", async ({codeLayout, selected}) => {
  const caps = getCapabilities();
  setCapabilities({...caps, images: "kitty"});
  try {
    const renderResult = vi.fn(() => new Text("ORIGINAL RESULT", 0, 0));
    const reader: ExtensionFactory = pi => pi.registerTool({
      name: "fixture_read", label: "Read", description: "Read an image", renderShell: "self",
      parameters: {type: "object", properties: {path: {type: "string"}}},
      execute: async () => { throw new Error("Rendering must not execute a tool"); },
      renderCall: args => new Text("REQUEST " + args.path, 0, 0), renderResult,
    });
    const h = await savedCodeFixture({codeLayout, showCodeSections: false, extraTools: ["exec", "fixture_read"],
      beforeProduct: [fixtureTool(), reader]});
    const saved = receipt(), [one, two] = saved.details.traces;
    const nestedCalls = selected ? {complete: true, calls: [
      {id: "call/1", name: "fixture_read", status: "ok" as const, arguments: {path: "a.png"}}, saved.nestedCalls.calls[1]!,
    ]} : saved.nestedCalls;
    const other = png(2);
    const result = {...saved, nestedCalls, content: [other, text("SCRIPT ONLY"), image],
      details: {...saved.details, traces: [{...one!, result: {content: []}, emittedImages: [{contentIndex: 0, imageIndex: 1}]}, two!]}};
    h.manager.appendMessage(declaration("call"));
    h.manager.appendMessage(result);
    h.draw();

    const chat = h.mode.chatContainer;
    const request = selected ? "REQUEST a.png" : "Reported input:";
    if (codeLayout === "items") openItems(h, "▸ Ran code");
    click(chat, "▸ fixture_read");
    const child = kittyFrame(h);
    expect(child.images).toEqual([image.data]);
    expect(child.text).toContain(request);
    expect(child.text).toContain("Saved preview");
    expect(child.text).not.toMatch(/SCRIPT ONLY|Image shown in Script output/);
    click(chat, "▾ fixture_read");
    expect(kittyFrame(h).images).toEqual([]);
    click(chat, "▸ fixture_read");

    const change = switchCodeLayout(h);
    await change("Hide", "Show", "Call & script output");
    const section = codeLayout === "flat" ? "Script details" : "Script output";
    if (h.render().includes("▾ " + section)) click(chat, "▾ " + section);
    expect(kittyFrame(h).images).toEqual([]);
    click(chat, "▸ " + section);
    const script = kittyFrame(h);
    expect(script.images).toEqual([other.data, image.data]);
    expect(script.text).toContain(request);
    expect(script.text).toContain("SCRIPT ONLY");

    await change("Show", "Hide", "Call & script output");
    const hidden = kittyFrame(h);
    expect(hidden.images).toEqual([image.data]);
    expect(hidden.text).toContain(request);
    result.content = [image, text("SCRIPT ONLY"), other];
    const leaf = h.manager.getLeafId();
    await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
    const revised = kittyFrame(h);
    expect(revised.images).toEqual([other.data]);
    expect(renderResult).not.toHaveBeenCalled();
    expect(revised.text).not.toContain("SCRIPT ONLY");
  } finally { setCapabilities(caps); }
});

it.each(["flat", "items"] as const)("keeps an exec with no surviving request or outcome neutral (%s)", async codeLayout => {
  const h = await savedCodeFixture({codeLayout, groupingStyle: "none", showCodeSections: false,
    extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const parameters = {type: "object", properties: {code: {type: "string"}}, required: ["code"]};
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "exec", description: "Run", parameters}]});
  h.manager.appendMessage(declaration("call"));
  const saved = receipt();
  h.manager.appendMessage({...saved, details: {...saved.details, droppedTraceCount: 1, traces: []},
    nestedCalls: {complete: false, calls: [{id: "call/1", name: "exec", status: "ok", durationMs: 52, argumentsBytes: 9217}]}});
  h.draw();
  if (codeLayout === "items") {
    expect(h.render()).toContain("Ran code · 1 script");
    click(h.mode.chatContainer, "▸ Ran code");
  }
  expect(h.render()).toContain("▸ Run code (0.1s)");
  expect(h.render()).not.toContain("Ran code (0.1s)");
});

it.each([["related", true], ["related", false], ["same-operation", true], ["same-operation", false]] as const)(
  "groups all 74 saved edits with only seven retained requests (%s, declared: %s)", async (groupingStyle, declared) => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle, showCodeSections: false,
    extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const name = "apply_patch";
  if (declared) h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Patch files",
    parameters: {type: "object", properties: {input: {type: "string"}}, required: ["input"]}}]});
  h.manager.appendMessage(declaration("call"));
  const retained = new Set([0, 1, 2, 15, 32, 52, 53]);
  const calls = Array.from({length: 74}, (_, i) => ({
    id: "call/" + (i + 1), name, status: "ok" as const,
    ...(retained.has(i) ? {arguments: {input: `*** Begin Patch\n*** Update File: f${i}.txt\n@@\n-old\n+new\n*** End Patch`}}
      : {argumentsBytes: 9000}),
  }));
  const saved = receipt();
  const traces = calls.map(({id}) => ({id, name, status: "done", nativeCallIds: [id], result: {content: [text("OK")]}}));
  h.manager.appendMessage({...saved, details: {...saved.details, traces}, nestedCalls: {complete: false, calls}});
  h.draw();
  const edits = () => h.lines().map(line => line.trim()).filter(line => line.includes("Edited") || line.includes(name));
  expect(edits()).toEqual(["▸ Edited (74 calls)"]);
  click(h.mode.chatContainer, "▸ Edited (74 calls)");
  expect(edits()).toEqual(["▾ Edited (74 calls)", ...calls.map((_, i) =>
    retained.has(i) ? `▸ Edited f${i}.txt (requested +1 -1)` : "▸ Edited file")]);
});

it.each(["flat", "items"] as const)("refreshes a restored command outcome even when the saved text stays the same (%s)", async codeLayout => {
  const name = "exec_command";
  const parameters = {type: "object" as const, properties: {cmd: {type: "string" as const}}, required: ["cmd"]};
  const h = await savedCodeFixture({codeLayout, groupingStyle: "none", showCodeSections: false,
    extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Run", parameters}]});
  h.manager.appendMessage(declaration("call"));
  const saved = receipt();
  const call = {id: "call/1", name, status: "ok" as const, arguments: {cmd: "echo hello"}};
  const details = {output: "hello", exit_code: 0, wall_time_seconds: 1};
  const trace = {id: "trace-1", name, status: "done", nativeCallIds: [call.id], result: {content: [text("hello")], details}};
  h.manager.appendMessage({...saved, details: {...saved.details, traces: [trace]}, nestedCalls: {complete: true, calls: [call]}});
  h.draw();
  if (codeLayout === "items") click(h.mode.chatContainer, "▸ Ran code");
  expect(h.render()).toContain("echo hello");
  details.exit_code = 7;
  h.mode.chatContainer.invalidate();
  expect(h.render()).toContain("exit 7");
  details.exit_code = 0;
  h.mode.chatContainer.invalidate();
  expect(h.render()).not.toContain("exit 7");

  trace.result.content.length = 0; details.exit_code = 1;
  h.mode.chatContainer.invalidate();
  if (codeLayout === "items") openItems(h, "echo hello");
  else click(h.mode.chatContainer, "echo hello");
  expect(h.render()).toMatch(/echo hello \(exit 1\)[\s\S]*Recorded tool status: ok/);
});

it.each(["flat", "items"] as const)("groups all five historical launches after Pi omitted two requests (%s)", async codeLayout => {
  const name = "exec_command", parameters = {type: "object" as const, properties: {cmd: {type: "string" as const}}, required: ["cmd"]};
  const execute = vi.fn(() => { throw new Error("Rendering must not execute a command"); });
  const register: ExtensionFactory = pi => pi.registerTool({name, label: name, description: "Run", parameters, execute});
  const views = toolViews && (await import(pathToFileURL(join(toolViews, "src/index.ts")).href) as {default: ExtensionFactory}).default;
  const h = await savedCodeFixture({codeLayout, groupingStyle: "related", showCodeSections: false,
    extraTools: ["exec", name], beforeProduct: [fixtureTool(), register, ...(views ? [views] : [])]});
  const base = h.manager.appendMessage({role: "system", content: "", timestamp: 0});
  const reported = {cmd: "echo 한글"};
  const calls = [12, 20, 30, 39, 52].map((durationMs, i) => ({
    id: "call/" + (i + 1), name, status: "ok" as const, durationMs,
    ...(i < 3 ? {arguments: {cmd: "echo " + i}} : {argumentsBytes: i === 3 ? 9238 : Buffer.byteLength(JSON.stringify(reported))}),
  }));
  const saved = receipt();
  const traces = calls.map(({id}, i) => ({id, name, status: "done", nativeCallIds: [id],
    ...(i === 3 ? {preview: true} : {input: i === 4 ? reported : {cmd: "not a command source"}}),
    result: {content: [text("OK")], details: {failure_message: "unavailable"}}}));
  const append = (properties: Record<string, {type: string}>) => {
    h.manager.appendMessage({role: "system", content: "", timestamp: 0,
      toolsAdded: [{name, description: "Run", parameters: {...parameters, properties}}]});
    h.manager.appendMessage(declaration("call"));
    return h.manager.appendMessage({...saved, details: {...saved.details, traces}, nestedCalls: {complete: false, calls}});
  };
  const original = append(parameters.properties);
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: base, newLeafId: original});
  h.draw();
  if (codeLayout === "items") {
    expect(h.render()).toContain("Ran code · 5 commands — 2 children failed");
    click(h.mode.chatContainer, "▸ Ran code");
  }
  expect(h.render()).toContain("Ran 5 commands — 2 failed");
  if (codeLayout === "flat") click(h.mode.chatContainer, "▸ Ran 5 commands");
  else openItems(h, "▸ Ran 5 commands");
  const rows = h.lines().filter(line => line.includes("Ran command")).map(line => line.trim());
  expect(rows).toEqual(["▸ Ran command (0.0s)", "▸ Ran command (0.1s)"]);
  expect(h.render()).not.toContain("not a command source");
  expect(h.render()).not.toContain(reported.cmd);

  h.manager.branch(base);
  const alternate = append({...parameters.properties, dry_run: {type: "boolean"}});
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: original, newLeafId: alternate});
  h.draw();
  if (codeLayout === "items") click(h.mode.chatContainer, "▸ Ran code");
  expect(h.render()).toContain("Ran 3 commands");
  expect(h.lines().filter(line => line.includes("▸ exec_command"))).toHaveLength(2);
  expect(h.render()).not.toContain("failed");

  h.manager.branch(original);
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: alternate, newLeafId: original});
  h.draw();
  if (codeLayout === "items") click(h.mode.chatContainer, "▸ Ran code");
  expect(h.render()).toContain("Ran 5 commands — 2 failed");
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  ["/bin/zsh", "Auto (zsh)", "None", "↵ pwd", "[…]"],
  ["/bin/pwsh", "Auto (none)", "Bash", "[…]", "↵ pwd"],
] as const)("uses the viewing profile for missing shells on saved tool and Code rows with %s", async (env, auto, override, initial, changed) => {
  vi.stubEnv("SHELL", env);
  const parameters = {type: "object" as const, properties: {cmd: {type: "string" as const}}, required: ["cmd"]};
  const shell: ExtensionFactory = pi => pi.registerTool({
    name: "exec_command", label: "Run", description: "Run a command", parameters,
    execute: async () => { throw new Error("Rendering must not execute a tool"); },
  });
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "none", extraTools: ["exec", "exec_command"],
    beforeProduct: [fixtureTool(), shell]});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "exec_command", description: "Run a command", parameters}]});
  h.manager.appendMessage(declaration("direct", "exec_command", {cmd: "echo direct\npwd"}));
  h.manager.appendMessage({role: "toolResult", toolName: "exec_command", toolCallId: "direct", timestamp: 2, isError: false, content: []});
  h.manager.appendMessage(declaration("call"));
  const saved = receipt();
  h.manager.appendMessage({...saved,
    details: {...saved.details, traces: [
      {id: "nested", name: "exec_command", status: "done", nativeCallIds: ["call/1"], result: {content: [text("OK")]}},
    ]},
    nestedCalls: {complete: true, calls: [{id: "call/1", name: "exec_command", status: "ok", arguments: {cmd: "echo nested\npwd"}}]},
  });
  h.draw();
  const expectRows = (suffix: string) => {
    const frame = h.render();
    for (const name of ["direct", "nested"]) expect(frame).toContain(`echo ${name} ${suffix}`);
  };
  expectRows(initial);
  click(h.mode.chatContainer, "▸ Ran echo nested");

  const runner = h.owner.session.extensionRunner, ctx = runner.createCommandContext();
  const choices = ["Summary details", `Missing shell: ${auto}`, override, "Back", "Save as new profile…"];
  vi.spyOn(ctx.ui, "select").mockImplementation(async (_title, items) => {
    const choice = choices.shift();
    expect(items).toContain(choice);
    return choice;
  });
  vi.spyOn(ctx.ui, "input").mockResolvedValue("Override");
  const edit = () => runner.getCommand("transcript-ui")!.handler("settings", ctx);
  await edit();
  expectRows(changed);
  expect(h.render()).toContain("▾ Ran echo nested");

  choices.push("Profile: Override…", "Use Default");
  await edit();
  expectRows(initial);
});

async function savedPatch(source: "retained request" | "unknown schema" | "omitted arguments", codeLayout: "items" | "flat" = "items") {
  const h = await savedCodeFixture({codeLayout, extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const input = "*** Begin Patch\n*** Update File: example.txt\n@@\n-old line\n+new \x1b[31mline\x1b[0m\n*** End Patch";
  const saved = receipt();
  if (source !== "unknown schema") h.manager.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "apply_patch", description: "Patch files", parameters: {
      type: "object", properties: {input: {type: "string"}}, required: ["input"],
    }}]});
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage({...saved,
    details: {...saved.details, traces: [
      {id: "patch", name: "apply_patch", status: "done", nativeCallIds: ["call/1"],
        input: source === "omitted arguments" ? input + "\r\n[value truncated]" : input, result: {content: [text("OK")]}},
    ]},
    nestedCalls: {complete: source !== "omitted arguments", calls: [{id: "call/1", name: "apply_patch", status: "ok",
      ...(source === "omitted arguments" ? {argumentsBytes: 9_000} : {arguments: {input}})}]},
  });
  return h;
}

it.each(["items", "flat"] as const)("checks a recorded patch independently when the whole request cannot be copied (%s)", async layout => {
  const h = await savedPatch("retained request", layout);
  const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult");
  if (entry?.type !== "message" || entry.message.role !== "toolResult") throw Error("Expected a saved patch");
  const args = entry.message.nestedCalls!.calls[0]!.arguments as {input: string; extra?: unknown};
  args.extra = Array.from({length: 18}).reduce<object>(value => [value], {});
  h.draw(); h.mode.setToolsExpanded(true);
  const before = h.render();
  expect(before).toContain("-old line");
  args.input = args.input.replace("old line", "CORRECTED");
  h.mode.chatContainer.invalidate();
  const after = h.render();
  expect(after).not.toContain("-old line");
  expect(after).toContain("Saved preview");
  expect(after).toContain("OK");
  expect(after).toContain("-CORRECTED");
});

it.each(["items", "flat"] as const)("restyles the requested diff above a saved preview at the same width in %s", async layout => {
  const h = await savedPatch("retained request", layout);
  h.draw(); h.mode.setToolsExpanded(true);
  const line = () => h.mode.chatContainer.render(100).find(row => row.includes("+new "));
  const dark = line();
  expect(dark).toBeDefined();
  expect(h.render()).toContain("Saved preview");
  try {
    initTheme("light", false);
    const first = line();
    h.mode.ui.invalidate();
    expect(first).toEqual(line());
    expect(first).toBeDefined();
    expect(first).not.toEqual(dark);
  } finally { initTheme("dark", false); }
});

it.each(["retained request", "unknown schema", "omitted arguments"] as const)("uses retained patch input for a requested diff: %s", async source => {
  const h = await savedPatch(source);
  h.draw(); openItems(h, "▸ Ran code");
  expect(h.render()).not.toContain("-old line");
  openItems(h, source === "omitted arguments" ? "▸ Edited file" : "▸ Edited example.txt");
  if (source !== "omitted arguments") {
    expect(h.lines()).toEqual(expect.arrayContaining(["Requested changes", "Update example.txt", "@@", "-old line", "+new line", "OK"]));
    expect(h.render().indexOf("-old line")).toBeLessThan(h.render().indexOf("Saved preview"));
  } else {
    expect(h.render()).toContain("Saved preview");
    expect(h.lines()).not.toContain("-old line");
    expect(h.render()).not.toContain("Requested changes");
    expect(h.render()).toContain("Reported input:");
    expect(h.lines().map(line => line.trim())).toEqual(expect.arrayContaining(["│ -old line", "│ [value truncated]"]));
  }
});

it("uses the selected whole renderer in Original", async () => {
  const h = await savedCodeFixture({codeLayout: "native", extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage(receipt());
  h.draw(); h.mode.setToolsExpanded(true);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  expect(h.render()).not.toMatch(/Saved preview|▸ Call|▾ Call|Script output|Show recorded calls/);
});

it("keeps ordinary compound tools, mismatched continuations and ambiguous/uncovered results in their own renderer", async () => {
  const h = await savedCodeFixture({extraTools: ["exec", "wait", "batch"],
    beforeProduct: [fixtureTool(), fixtureTool("wait"), fixtureTool("batch")]});
  const ordinary = receipt("ordinary", "batch"), wait = receipt("continued", "wait");
  const duplicate = receipt("ambiguous"), opaque = receipt("protected"), nonPi = receipt("non-pi"), conflict = receipt("conflict");
  const records = [
    {...ordinary, details: {traces: ordinary.details.traces}},
    wait, duplicate,
    {...opaque, details: {...opaque.details, opaqueDeliveryId: "opaque"}},
    {...nonPi, details: {...nonPi.details, traces: [{...nonPi.details.traces[0]!, nativeCallIds: ["another-parent/1"]}]}},
    {...conflict, details: {...conflict.details, traces: [{...conflict.details.traces[0]!, status: "error"}]}},
  ];
  for (const saved of records) {
    h.manager.appendMessage(declaration(saved.toolCallId, saved.toolName, saved === wait ? {cell_id: "different-cell"} : {code}));
    h.manager.appendMessage(saved);
    if (saved === duplicate) h.manager.appendMessage({...duplicate, timestamp: 3});
  }
  h.draw(); h.mode.setToolsExpanded(true);
  expect(h.render()).not.toMatch(/Ran code|Saved preview|Script output/);
  expect(h.render().match(/PROVIDER AGGREGATE RESULT/g)).toHaveLength(records.length);
});

it.each(["items", "flat"] as const)("replays a rejected request beside omitted arguments and an expired trace (%s)", async codeLayout => {
  const h = await savedCodeFixture({codeLayout, showCodeSections: false, extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  h.manager.appendMessage(declaration("call"));
  const saved = receipt();
  const calls = [
    {id: "call/1", name: "write", status: "ok" as const, argumentsBytes: 9100},
    {id: "call/2", name: "read", status: "error" as const, arguments: {}},
    {id: "call/3", name: "read", status: "ok" as const, arguments: {path: "a.txt"}},
  ];
  Object.assign(calls[1]!, {arguments: "b.txt"});
  const details = {...saved.details, droppedTraceCount: 0, traces: [
    {...saved.details.traces[0]!, name: "write"}, {...saved.details.traces[1]!, name: "read"},
    {id: "third", name: "read", status: "done", nativeCallIds: ["call/3"], result: {content: [text("GOOD SIBLING")]}},
  ]};
  h.manager.appendMessage({...saved, nestedCalls: {complete: false, calls}, details});
  h.draw();
  if (codeLayout === "flat") click(h.mode.chatContainer, "▸ Read (2 calls)");
  const expected = codeLayout === "items" ? "1 write, 2 reads" : "Read a.txt";
  expect(h.render()).toContain(expected);
  details.traces.shift();
  details.droppedTraceCount = 1;
  expect(h.render()).toContain(expected);
});

it("keeps missing, empty and incomplete activity distinct, including after a later wait", async () => {
  const h = await savedCodeFixture({extraTools: ["exec", "wait"], beforeProduct: [fixtureTool(), fixtureTool("wait")]});
  const saved = receipt();
  h.manager.appendMessage(declaration("print"));
  h.manager.appendMessage({role: "toolResult", toolCallId: "print", toolName: "exec", isError: false, timestamp: 3,
    content: [text("JUST PRINTED")], details: {codeMode: true, cellId: "print", status: "result", statusPrefix: false}});
  h.manager.appendMessage(declaration("empty"));
  h.manager.appendMessage({role: "toolResult", toolCallId: "empty", toolName: "exec", isError: false, timestamp: 4,
    content: [text("Finished without output."), text("")],
    details: {codeMode: true, cellId: "empty", status: "result", statusPrefix: true},
    nestedCalls: {complete: true, calls: []}});
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage({...saved, details: {...saved.details, statusPrefix: true,
    scriptError: "uncaught exception", nestedFailureSummary: true},
    content: [text("Execution failed."), text("Errors reported by child calls."), ...saved.content]});
  h.manager.appendMessage(declaration("yielded"));
  h.manager.appendMessage({role: "toolResult", toolCallId: "yielded", toolName: "exec", isError: false, timestamp: 5,
    content: [text("The cell yielded before completion.")],
    details: {codeMode: true, cellId: "cell", status: "yielded", statusPrefix: true}});
  h.draw(); h.mode.setToolsExpanded(true);
  const codeSummaries = () => h.lines().filter(line => /▾ (?:Ran code|Yielded)/.test(line)).map(line => line.trimStart());
  const before = codeSummaries();
  expect(before).toEqual([
    "▾ Ran code",
    "▾ Ran code · no tool calls",
    "▾ Ran code · 2 recorded calls — 1 child failed",
    "▾ Yielded",
  ]);

  h.manager.appendMessage(declaration("continued", "wait", {cell_id: "cell"}));
  h.manager.appendMessage({...receipt("continued", "wait"), content: [text("The same cell has now completed.")]});
  h.draw(); h.mode.setToolsExpanded(true);
  expect(codeSummaries()).toEqual(before);
  expect(h.render()).toContain("Received output");
  expect(h.render()).toContain("The same cell has now completed.");
  expect(h.render()).not.toContain("PROVIDER AGGREGATE RESULT");
});

it("requires a matching marked result to recover a historical wait with display metadata", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "none", showCodeSections: false, extraTools: ["wait"],
    beforeProduct: [fixtureTool("wait")]});
  for (const [id, displaySummary, extra] of [
    ["legacy", "wait", {}], ["nullable", null, {cell_id: "cell"}],
    ["conflict", "wait", {cell_id: "other"}], ["unmarked", null, {codeMode: false}],
  ] as const) {
    h.manager.appendMessage(declaration(id, "wait", {cell_id: "cell", displaySummary}));
    h.manager.appendMessage({...receipt(id, "wait"), content: [text("OUTPUT " + id)],
      details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: false, traces: [], ...extra},
      nestedCalls: {complete: true, calls: []}});
  }
  h.draw(); h.mode.setToolsExpanded(true);
  expect(h.render().match(/Received output/g)).toHaveLength(2);
  for (const row of h.mode.chatContainer.children) {
    if (row.render(100).some(line => stripTerminalSequences(line).includes("▸ Script output"))) click(row, "▸ Script output");
  }
  const expanded = h.render();
  expect(expanded).toMatch(/OUTPUT legacy[\s\S]*OUTPUT nullable/);
  expect(expanded.match(/PROVIDER AGGREGATE RESULT/g)).toHaveLength(2);
});

it("groups the local calls of renamed continuations, leaving output-only waits separate", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "related", showCodeSections: false,
    extraTools: ["exec", "resume_cell"], beforeProduct: [fixtureTool(), fixtureTool("resume_cell")]});
  const limit = {anyOf: [{type: "integer", minimum: 1, default: 1000}, {type: "null"}]};
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "resume_cell", description: "Resume",
    parameters: {type: "object", required: ["cell_id", "max_tokens", "yield_time_ms", "terminate"], properties: {
      cell_id: {type: "string"}, max_tokens: limit, yield_time_ms: limit, terminate: {anyOf: [{type: "boolean"}, {type: "null"}]},
    }}}]});

  const traces = [];
  for (const [id, count] of [["start", 2], ["next", 1], ["again", 1], ["last", 0]] as const) {
    const name = id === "start" ? "exec" : "resume_cell";
    h.manager.appendMessage(declaration(id, name, name === "exec" ? {code}
      : {cell_id: "cell", max_tokens: null, yield_time_ms: null, terminate: null}));
    const calls = Array.from({length: count}, (_, i) => ({
      id: id + "/" + (i + 1), name: "bash", status: "ok" as const, arguments: {command: "echo repeated"},
    }));
    for (const call of calls) traces.push({id: "trace-" + call.id, name: call.name, status: "done",
      nativeCallIds: [call.id], result: {content: [text("PAYLOAD " + call.id)]}});
    h.manager.appendMessage({...receipt(id, name), content: [text(count ? "Yielded." : "FINAL PRINT")],
      details: {codeMode: true, cellId: "cell", status: count ? "yielded" : "result", statusPrefix: !!count,
        traces: [...traces]}, nestedCalls: {complete: true, calls}});
  }
  h.draw();
  expect(h.render()).toMatch(/Ran 4 commands[\s\S]*Received output/);
  h.mode.setToolsExpanded(true);
  const open = h.render();
  expect(open.match(/PAYLOAD \w+\/\d/g)).toEqual(["PAYLOAD start/1", "PAYLOAD start/2", "PAYLOAD next/1", "PAYLOAD again/1"]);
  expect(open.match(/FINAL PRINT/g)).toHaveLength(1);
  expect(open).not.toContain("PROVIDER AGGREGATE RESULT");
});

it("unfolds an open exec with undeclared options whether or not Pi retained each nested request", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "none", showCodeSections: false,
    extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const parameters = {type: "object", properties: {code: {type: "string"}}, required: ["code"], additionalProperties: true};
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name: "exec", description: "Run", parameters}]});
  h.manager.appendMessage(declaration("call", "exec", {code, note: "outer"}));

  const saved = receipt();
  const scopes = ["retained", "omitted"].map((label, i) => {
    const id = "call/" + (i + 1), leaf = id + "/1";
    const input = {code: "inner", note: label};
    const child = {id: leaf, name: "bash", status: "ok" as const, arguments: {command: "echo " + label}};
    const result = {content: [text("OK")], details: {...saved.details, cellId: label, traces: [
      {id: "leaf", name: child.name, status: "done", nativeCallIds: [leaf], result: {content: [text("OK")]}},
    ]}};
    return {
      trace: {id: label, name: "exec", status: "done", nativeCallIds: [id], input, result},
      calls: [{id, name: "exec", status: "ok" as const, ...(i ? {argumentsBytes: 33} : {arguments: input})}, child],
    };
  });
  h.manager.appendMessage({...saved, details: {...saved.details, traces: scopes.map(scope => scope.trace)},
    nestedCalls: {complete: false, calls: scopes.flatMap(scope => scope.calls)}});
  h.draw();
  const frame = h.render();
  expect(frame).toContain("Ran echo retained");
  expect(frame).toContain("Ran echo omitted");
});

it("does not admit an inspection as a saved script from a code field and receipt alone", async () => {
  const name = "script_bridge";
  const h = await savedCodeFixture({codeLayout: "flat", extraTools: [name], beforeProduct: [fixtureTool(name)]});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Inspect or execute",
    parameters: {type: "object", required: ["code"], properties: {code: {type: "string"}, dry_run: {type: "boolean"}}}}]});
  h.manager.appendMessage(declaration("call", name, {code, dry_run: true}));
  h.manager.appendMessage(receipt("call", name));
  h.draw();
  h.mode.setToolsExpanded(true);
  const printed = h.render();
  expect(printed).toContain("PROVIDER AGGREGATE RESULT");
  expect(printed).not.toMatch(/Ran code|SAVED CHILD ONLY|fixture_read/);
});

it("groups programs with omitted and Pi-stripped optional cell IDs on the first restored frame", async () => {
  const name = "run_cell";
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "related", showCodeSections: false,
    extraTools: [name], beforeProduct: [fixtureTool(name)]});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Run a script",
    parameters: {type: "object", properties: {code: {type: "string"}, cell_id: {type: "string"}}, required: ["code"]}}]});
  for (const id of ["a", "b"]) {
    h.manager.appendMessage(declaration(id, name, id === "a" ? {code, cell_id: null} : {code}));
    if (id === "b") h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsRemoved: [{name}]});
    h.manager.appendMessage({...receipt(id, name), details: {...receipt(id, name).details, cellId: id, traces: []},
      nestedCalls: {complete: true, calls: []}});
  }
  h.draw();
  expect(h.render()).toContain("Ran 2 scripts");
});

it("checks mounted controls directly and refreshes declarations on branch reload", async () => {
  const name = "run_cell";
  const h = await savedCodeFixture({codeLayout: "flat", extraTools: [name], beforeProduct: [fixtureTool(name)]});
  let type = "string";
  const properties = {code: {get type() { return type; }}, dry_run: {type: "boolean"}, note: {type: "string"}};
  const parameters = {type: "object", required: ["code"], properties};
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Run", parameters}]});
  h.manager.appendMessage(declaration("call", name));
  h.manager.appendMessage(receipt("call", name));
  h.draw();
  h.mode.setToolsExpanded(true);

  const card = h.mode.chatContainer.children.find((item): item is ToolExecutionComponent => item instanceof ToolExecutionComponent)!;
  const args: Record<string, unknown> = {code, extra: {note: "opaque"}};
  card.updateArgs(args);
  expect(h.render()).toContain("SAVED CHILD ONLY");
  args.extra = {note: "changed"};
  card.updateArgs(args);
  expect(h.lines(77).join("\n")).toContain("SAVED CHILD ONLY");

  args.note = null;
  card.updateArgs(args);
  expect(h.render()).toContain("SAVED CHILD ONLY");
  args.dry_run = true;
  card.updateArgs(args);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  delete args.dry_run;
  card.updateArgs(args);
  expect(h.render()).toContain("SAVED CHILD ONLY");
  args.code = "different";
  card.updateArgs(args);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  args.code = code;
  card.updateArgs(args);
  expect(h.render()).toContain("SAVED CHILD ONLY");
  args.cell_id = "different";
  card.updateArgs(args);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  delete args.cell_id;
  card.updateArgs(args);
  expect(h.render()).toContain("SAVED CHILD ONLY");

  delete args.note;
  Object.defineProperty(args, "cell_id", {value: "different", configurable: true});
  card.updateArgs(args);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  delete args.cell_id;
  card.updateArgs(args);
  expect(h.render()).toContain("SAVED CHILD ONLY");

  const leaf = h.manager.getLeafId();
  const refresh = () => h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  type = "number";
  await refresh();
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  expect(h.lines(77).join("\n")).toContain("PROVIDER AGGREGATE RESULT");
  type = "string";
  await refresh();
  expect(h.render()).toContain("SAVED CHILD ONLY");
  expect(h.lines(77).join("\n")).toContain("SAVED CHILD ONLY");
});

it("rechecks a mounted continuation on an updated request", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", extraTools: ["resume_cell"], beforeProduct: [fixtureTool("resume_cell")]});
  const name = "resume_cell";
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Resume a cell",
    parameters: {type: "object", properties: {cell_id: {type: "string"}, terminate: {type: "boolean"}}, required: ["cell_id"]}}]});
  h.manager.appendMessage(declaration("call", name, {cell_id: "cell"}));
  h.manager.appendMessage({...receipt("call", name), content: [text("ORIGINAL OUTPUT")]});
  h.draw();
  h.mode.setToolsExpanded(true);
  const card = h.mode.chatContainer.children.find((item): item is ToolExecutionComponent => item instanceof ToolExecutionComponent)!;
  const args: Record<string, string | boolean> = {cell_id: "cell"};
  card.updateArgs(args);
  expect(h.render()).toContain("ORIGINAL OUTPUT");
  args.cell_id = "different";
  card.updateArgs(args);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  args.cell_id = "cell";
  card.updateArgs(args);
  expect(h.render()).toContain("ORIGINAL OUTPUT");
  args.future = true;
  card.updateArgs(args);
  expect(h.render()).toContain("PROVIDER AGGREGATE RESULT");
  delete args.future;
  card.updateArgs(args);
  expect(h.render()).toContain("ORIGINAL OUTPUT");

});

it.each(["flat", "items"] as const)("distinguishes a pending or delayed Read from one with an expired result (%s)", async codeLayout => {
  const h = await savedCodeFixture({codeLayout, showCodeSections: false, extraTools: ["exec", "wait"],
    beforeProduct: [fixtureTool(), fixtureTool("wait")]});
  const read = (id: string) => ({id, name: "read", status: "running", nativeCallIds: [], input: {path: id + ".ts", limit: 2}});
  const pending = read("pending"), delayed = read("delayed");
  h.manager.appendMessage(declaration("start"));
  h.manager.appendMessage({...receipt("start"), content: [text("Yielded.")],
    details: {codeMode: true, cellId: "c", status: "yielded", statusPrefix: true, traces: [pending, delayed]},
    nestedCalls: {complete: true, calls: [pending, delayed].map(({input}, index) => ({
      id: "start/" + (index + 1), name: "read", arguments: input, status: "ok" as const}))}});
  h.manager.appendMessage(declaration("next", "wait", {cell_id: "c"}));
  h.manager.appendMessage({...receipt("next", "wait"), content: [text("OK")],
    details: {codeMode: true, cellId: "c", status: "result", statusPrefix: true, traces: [
      {...delayed, nativeCallIds: ["start/2"], status: "done", result: {content: [text("LATE READ")]}}]},
    nestedCalls: {complete: true, calls: []}});
  h.manager.appendMessage(declaration("final"));
  h.manager.appendMessage({...receipt("final"), details: {codeMode: true, cellId: "d", status: "result", statusPrefix: false,
    traces: [], droppedTraceCount: 1}, nestedCalls: {complete: true, calls: [
      {id: "final/1", name: "read", arguments: read("expired").input, status: "ok"}]}});
  h.draw(); h.mode.setToolsExpanded(true);
  const lines = h.render();
  expect(lines).toContain("LATE READ");
  expect(lines).toContain("Read pending.ts");
  expect(lines).toContain("Read delayed.ts");
  expect(lines).toContain("Read expired.ts (requested lines 1–2)");
  expect(lines.match(/requested lines/g)).toHaveLength(1);
});

it("distinguishes an absent saved Read result from a truncated trace with the same preview", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", showCodeSections: false, extraTools: ["exec"],
    beforeProduct: [fixtureTool()]});
  const id = "call/1", name = "read";
  const trace = {id, name, status: "done", nativeCallIds: [id], trace_truncated: false};
  const saved = receipt();
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage({...saved, details: {...saved.details, traces: [trace]}, nestedCalls: {complete: true,
    calls: [{id, name, arguments: {path: "restored.ts", limit: 2}, status: "ok"}]}});
  h.draw();
  expect(h.render()).toContain("Read restored.ts (requested lines 1–2)");
  trace.trace_truncated = true;
  h.mode.chatContainer.invalidate();
  const unknown = h.render();
  expect(unknown).toContain("Read restored.ts");
  expect(unknown).not.toContain("requested lines");
  trace.trace_truncated = false;
  h.mode.chatContainer.invalidate();
  expect(h.render()).toContain("Read restored.ts (requested lines 1–2)");
});

it.each(["flat", "items"] as const)("recovers a late preview only on its original branch and child (%s)", async codeLayout => {
  const h = await savedCodeFixture({codeLayout, groupingStyle: "related", showCodeSections: false,
    extraTools: ["exec", "wait"], beforeProduct: [fixtureTool(), fixtureTool("wait")]});
  const pending = {id: "pending", name: "bash", input: {command: "echo repeated"}, nativeCallIds: [], status: "running"};
  const calls = ["start/1", "start/2"].map(id => ({id, name: "bash", status: "ok" as const, arguments: pending.input}));
  h.manager.appendMessage(declaration("start"));
  const start = h.manager.appendMessage({...receipt("start"), content: [text("Yielded.")],
    details: {codeMode: true, cellId: "cell", status: "yielded", statusPrefix: true, traces: [
      {...pending, id: "first", nativeCallIds: ["start/1"], status: "done", result: {content: [text("FIRST RESULT")]}}, pending]},
    nestedCalls: {complete: true, calls}});
  const terminal = {...pending, status: "done", nativeCallIds: ["start/2"], result: {content: [text("LATE RESULT")]}};

  function resume(traces: typeof terminal[], {id = "next", cellId = "cell", opaque = false, stop = false,
    nested = false, yielded = false, repeatedChild = false, conflictingId = false} = {}) {
    h.manager.appendMessage(declaration(id, "wait", {cell_id: cellId, ...(stop ? {terminate: true} : {})}));
    const inner = {id: "inner", name: "exec", status: "done", nativeCallIds: [id + "/1"], input: {code},
      result: {content: [text("inner result")]}};
    return h.manager.appendMessage({...receipt(id, "wait"), content: [text(yielded ? "Yielded." : "OK")],
      details: {codeMode: true, cellId, ...(conflictingId ? {cell_id: null} : {}), status: yielded ? "yielded" : "result", statusPrefix: true,
        traces: nested ? [...traces, inner] : traces, ...(opaque ? {opaqueOutputs: true} : {})},
      nestedCalls: {complete: true, calls: nested ? [
        {id: id + "/1", name: "exec", status: "ok", arguments: {code}},
        {id: id + "/1/1", name: "bash", status: "ok", arguments: pending.input}] : repeatedChild ? [calls[1]!] : []}});
  }

  async function switchTo(newLeafId: string) {
    const oldLeafId = h.manager.getLeafId();
    h.manager.branch(newLeafId);
    await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId, newLeafId});
    h.draw(); h.mode.setToolsExpanded(true);
    return h.render();
  }

  const custom = {...terminal, id: "custom", nativeCallIds: [], result: {content: [text("CUSTOM")]}};
  const end = resume([terminal, custom], {yielded: true});
  h.draw(); h.mode.setToolsExpanded(true);
  if (codeLayout === "items") expect(h.render()).toContain("▾ Ran 2 commands");
  const both = () => expect(h.render().match(/FIRST RESULT|LATE RESULT/g)).toEqual(["FIRST RESULT", "LATE RESULT"]);
  both();
  const card = h.mode.chatContainer.children.find(child => child instanceof ToolExecutionComponent && Reflect.get(child, "toolCallId") === "start");
  if (!(card instanceof ToolExecutionComponent)) throw Error("Expected the yielding card");
  const input = Object.getOwnPropertyDescriptor(terminal, "input")!;
  const busy = vi.fn(() => { throw Error("unavailable late input"); });
  Object.defineProperty(terminal, "input", {configurable: true, get: busy});
  try { card.updateArgs({code}); }
  finally { Object.defineProperty(terminal, "input", input); }
  expect(busy).toHaveBeenCalled();
  both();

  Object.assign(calls[1]!, {status: "error"});
  const flagged = (isError: boolean) => ({...terminal, result: {...terminal.result, isError}});
  for (const [first, second, visible] of [[terminal, flagged(true), true], [flagged(true), terminal, true],
    [terminal, flagged(false), false], [flagged(false), terminal, false]] as const) {
    await switchTo(start);
    await switchTo(resume([first], {id: "partial", yielded: true}));
    const repeated = await switchTo(resume([second], {id: "repeat", yielded: true}));
    expect(repeated).toContain("FIRST RESULT");
    expect.soft(repeated.includes("LATE RESULT")).toBe(visible);
    const settled = await switchTo(resume([flagged(true)], {id: "final"}));
    expect.soft(settled.includes("LATE RESULT")).toBe(visible);
  }
  Object.assign(calls[1]!, {status: "ok"});
  await switchTo(start);
  await switchTo(resume([flagged(false)], {id: "agreement", yielded: true}));
  const later = flagged(false);
  expect(await switchTo(resume([later], {id: "second", yielded: true}))).toContain("LATE RESULT");
  later.result.isError = true;
  h.mode.chatContainer.invalidate();
  const afterCorrection = h.render();
  expect(afterCorrection).not.toContain("LATE RESULT");
  expect(afterCorrection).toContain("FIRST RESULT");

  await switchTo(start);
  const unreadable = {...terminal, id: "first", nativeCallIds: ["start/1"], get status(): never { throw Error("busy"); }};
  resume([unreadable, terminal], {id: "partial", yielded: true});
  both();

  await switchTo(start);
  const source = resume([terminal], {id: "supply", yielded: true});
  h.manager.appendCustomEntry("tail", {});
  both();
  const get = h.manager.getEntry.bind(h.manager);
  const unavailable = vi.spyOn(h.manager, "getEntry").mockImplementation(id => {
    if (id === source) throw Error("late delivery unavailable");
    return get(id);
  });
  h.mode.chatContainer.invalidate();
  const local = h.render();
  unavailable.mockRestore();
  h.mode.chatContainer.invalidate();
  expect(local).toContain("FIRST RESULT");
  expect(local).not.toContain("LATE RESULT");
  both();

  const different = {...terminal, result: {content: [text("CONFLICTING RESULT")]}};
  for (const restart of [false, true]) {
    await switchTo(start);
    const fill = () => resume([terminal], {id: "supply", yielded: true});
    if (!restart) fill();
    h.manager.appendMessage(restart ? declaration("middle") : declaration("middle", "wait", {cell_id: "cell"}));
    const details = {codeMode: true, cellId: "cell", status: "yielded", statusPrefix: true, traces: restart ? [] : [different]};
    let unavailable = false;
    h.manager.appendMessage({...receipt("middle", restart ? "exec" : "wait"), content: [text("Yielded.")],
      get details() { if (unavailable) throw Error("busy"); return details; },
      nestedCalls: {complete: true, calls: []}});
    if (restart) fill();
    // The intervening card is not mounted. Losing access to it must not make a disputed preview appear.
    for (unavailable of [false, true, false]) {
      h.mode.chatContainer.invalidate();
      const shown = h.render();
      expect(shown).toContain("FIRST RESULT");
      expect.soft(shown).not.toContain("LATE RESULT");
    }
  }
  await switchTo(end);
  if (codeLayout === "items") return;

  // A later wait fills, disputes and then loses the right to dispute the preview.
  await switchTo(start);
  h.mode.setToolsExpanded(false);
  const folded = h.render();
  function checkLate(available: boolean) {
    expect(h.render()).toBe(folded);
    h.mode.setToolsExpanded(true);
    const opened = h.render();
    expect(opened.includes("LATE RESULT")).toBe(available);
    expect(opened).not.toContain("CONFLICTING RESULT");
    h.mode.setToolsExpanded(false);
    h.render();
  }
  resume([terminal], {id: "fill", yielded: true});
  checkLate(true);
  resume([different], {id: "dispute", yielded: true});
  checkLate(false);
  h.manager.appendMessage(declaration("dispute", "wait", {cell_id: "cell"}));
  checkLate(true);

  for (const conflict of [different, {...terminal, status: "error"}, {...terminal, id: "other"},
    {...terminal, status: "blocked", nativeCallIds: []},
    {...terminal, nativeCallIds: ["start/1"]}]) {
    expect(await switchTo(end)).toContain("LATE RESULT");
    const disputed = await switchTo(resume([conflict], {id: "dispute", yielded: true}));
    expect(disputed).toContain("FIRST RESULT");
    expect(disputed).toContain("Detailed result unavailable");
    expect(disputed).not.toMatch(/LATE RESULT|CONFLICTING RESULT/);
    expect(await switchTo(resume([terminal], {id: "again"}))).not.toContain("LATE RESULT");
  }
  await switchTo(end);
  expect((await switchTo(resume([terminal], {id: "repeat"}))).match(/LATE RESULT/g)).toHaveLength(1);
  await switchTo(start);
  const history = Array.from({length: 256}, (_, i) => ({...terminal, id: "past-" + i, nativeCallIds: ["past/" + (i + 1)]}));
  expect(await switchTo(resume([...history, terminal], {nested: true}))).toContain("LATE RESULT");

  for (const invalid of [[{...terminal, id: "other"}], [{...terminal, input: {command: "other"}}],
    [{...terminal, status: "error"}], [terminal, {...terminal, id: "duplicate"}]]) {
    expect(await switchTo(start)).not.toContain("LATE RESULT");
    expect(await switchTo(resume(invalid))).not.toContain("LATE RESULT");
  }
  for (const options of [{cellId: "other"}, {conflictingId: true}, {opaque: true}, {stop: true}, {repeatedChild: true}]) {
    await switchTo(start);
    expect(await switchTo(resume([terminal], options))).not.toContain("LATE RESULT");
  }
  expect(await switchTo(end)).toContain("LATE RESULT");
  expect(await switchTo(resume([terminal]))).not.toContain("LATE RESULT");
});

it("keeps verified nested wait receipts and their own output instead of reporting script launches", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "related", showCodeSections: false,
    extraTools: ["exec", "wait"], beforeProduct: [fixtureTool(), fixtureTool("wait")]});
  const calls = ["empty", "printed", "stop", "failed", "mismatch", "conflict"].map((kind, i) => ({
    id: "call/" + (i + 1), name: "wait", status: "ok" as const, durationMs: 2100,
    arguments: {cell_id: kind, ...(kind === "stop" ? {terminate: true} : {})},
  }));
  const traces = calls.map(({id, name, arguments: {cell_id}}) => ({id, name, nativeCallIds: [id], status: "done",
    result: {content: [text("BODY " + cell_id)], details: {codeMode: true, status: "result",
      cellId: cell_id === "mismatch" ? "other" : cell_id, ...(cell_id === "conflict" ? {cell_id: "elsewhere"} : {}),
      statusPrefix: cell_id === "empty" || cell_id === "failed",
      ...(cell_id === "failed" ? {scriptError: "failure"} : {}), traces: []}}}));
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage({...receipt(), nestedCalls: {complete: true, calls},
    details: {...receipt().details, traces}});
  h.draw();
  const collapsed = h.render();
  expect(collapsed).toMatch(/No new output[\s\S]*Received output[\s\S]*Requested stop[\s\S]*Script failed/);
  expect(collapsed).toContain("Requested stop (2.1s)");
  expect(collapsed.match(/wait \(2\.1s\)/g)).toHaveLength(2);
  expect(collapsed).not.toMatch(/Ran code|Running code|unknown|\d+ scripts/i);
  h.mode.setToolsExpanded(true);
  expect(h.render()).toMatch(/BODY printed[\s\S]*BODY stop[\s\S]*BODY failed[\s\S]*BODY mismatch[\s\S]*BODY conflict/);
});

it("keeps wait status, real output, failures and stop requests distinct with script details hidden", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "related", showCodeSections: false,
    extraTools: ["wait"], beforeProduct: [fixtureTool("wait")]});
  for (const [id, message, prefix] of [
    ["empty", "OK", true], ["printed", "OK", false], ["failed", "FAILURE", true], ["stop", "LATE RESULT", false],
  ] as const) {
    const stop = id === "stop", failed = id === "failed";
    h.manager.appendMessage(declaration(id, "wait", {cell_id: "cell", ...(stop ? {terminate: true} : {})}));
    h.manager.appendMessage({role: "toolResult", toolName: "wait", toolCallId: id, timestamp: 2, isError: failed,
      content: [text(message)], details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: prefix,
        ...(failed ? {scriptError: "failure"} : {}),
        traces: stop || failed ? [{id, name: "bash", status: "done", nativeCallIds: [id + "/1"]}] : []},
      nestedCalls: {complete: true, calls: stop || failed ?
        [{id: id + "/1", name: "bash", status: "ok", arguments: {command: "pwd"}}] : []}});
  }
  h.draw();
  expect(h.render()).toMatch(/No new output[\s\S]*Received output[\s\S]*Script failed[\s\S]*Requested stop/);
  expect(h.render()).not.toMatch(/\bOK\b|other tool call/);
  h.mode.setToolsExpanded(true);
  expect(h.render()).toMatch(/FAILURE[\s\S]*LATE RESULT/);
});

it("displays leading information unchanged while formatting eligible saved Script output", async () => {
  const h = await savedCodeFixture({extraTools: ["exec"], beforeProduct: [fixtureTool()]});
  const status = '{"state":"stopped"}', information = '{"notes":["failure was handled"]}';
  const saved = {...receipt(), content: [text(status), text(information), text('{"payload":[1,2]}'), text("  payload indent")],
    details: {...receipt().details, status: "terminated", statusPrefix: true, nestedFailureSummary: true}};
  const original = structuredClone(saved);
  h.manager.appendMessage(declaration("call"));
  const id = h.manager.appendMessage(saved);
  h.draw(); openItems(h, "▸ Run code");
  expect(h.lines()).toContain("▾ Run code · 2 recorded calls — 1 child failed");

  openItems(h, "▸ Script output");
  expect(h.lines()).toEqual(expect.arrayContaining([status, information, '  "payload": [1, 2]', "  payload indent"]));
  expect(h.manager.getEntry(id)).toMatchObject({message: original});
});

it.each([false, true])("uses real recorded IDs and refuses undeclared descendants (delegating child: %s)", async delegates => {
  const register: ExtensionFactory = pi => {
    pi.registerTool({name: "fixture_nested", label: "Nested", description: "Fixture child", exposure: "codemode",
      parameters: {type: "object"}, execute: async id => ({content: [text("RETAINED " + id)], details: {}})});
    pi.registerTool({name: "fixture_delegate", label: "Delegate", description: "Fixture child with its own nested call", exposure: "codemode",
      parameters: {type: "object"}, execute: async (id, _args, _signal, _update, ctx) => {
        await ctx.executeTool("fixture_nested", {});
        return {content: [text("RETAINED " + id)], details: {}};
      }});
    pi.registerTool({name: "exec", label: "Code", description: "Fixture code invocation",
      parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
      renderCall: () => new Text("ACTUAL CODE CALL", 0, 0),
      renderResult: () => new Text("ORIGINAL AGGREGATE", 0, 0),
      execute: async (_id, _args, _signal, _update, ctx) => {
        const first = await ctx.executeTool(delegates ? "fixture_delegate" : "fixture_nested", {});
        const second = await ctx.executeTool("fixture_nested", {});
        return {content: [text("SCRIPT PRINT ONLY")], details: {
          codeMode: true, cellId: "fixture-cell", status: "result", statusPrefix: false,
          traces: [first, second].map(child => ({id: "trace-" + child.toolCall.id, name: child.toolCall.name,
            status: "done", nativeCallIds: [child.toolCall.id], result: {content: child.result.content}})),
        }};
      }});
  };
  const h = await savedCodeFixture({extraTools: ["exec", "fixture_nested", "fixture_delegate"], beforeProduct: [register]});
  await runCode(h, declaration("call"));
  const saved = h.manager.getBranch().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult"
    ? [entry.message] : []);
  expect(saved).toHaveLength(1);
  expect(saved[0]?.nestedCalls?.calls).toHaveLength(delegates ? 3 : 2);
  if (delegates) {
    expect(h.render()).toContain("ORIGINAL AGGREGATE");
    expect(h.render()).not.toMatch(/Ran code ·|Saved preview|Script output/);
    return;
  }
  expect(h.render()).toMatch(/Ran code.*2 recorded calls/);
  expect(h.render()).toContain("ACTUAL CODE CALL");
  expect(h.render()).toContain("SCRIPT PRINT ONLY");
  for (const child of saved[0]!.nestedCalls!.calls) expect(h.render()).toContain("RETAINED " + child.id);
  expect(h.render()).not.toContain("ORIGINAL AGGREGATE");
});

const replaceBeforeSaveTool: ExtensionFactory = pi => {
  for (const name of ["fixture_kept", "fixture_changed", "fixture_inner", "fixture_peer"]) {
    pi.registerTool({
      name, label: name, description: "Return an observed child result",
      parameters: {type: "object", properties: {invocation: {type: "string"}}, required: ["invocation"]},
      execute: async (_id, {invocation}) => ({ content: [text(`CAPTURED ${name} IN ${invocation}`)], details: {} }),
      renderCall: () => new Text("SELECTED CALL " + name, 0, 0),
      renderResult(result, _options, _theme, ctx) {
        const body = result.content.map(block => block.type === "text" ? block.text : "").join("\n");
        const label = "SELECTED RESULT " + name + " " + body + (ctx.state.detail ? "\nDETAIL " + name : "");
        return new MouseRegion(new Text(label, 0, 0), event => {
          if (event.type !== "click") return undefined;
          ctx.state.detail = !ctx.state.detail;
          ctx.invalidate();
          return {handled: true};
        });
      },
    });
  }
  pi.registerTool({
    name: "exec", label: "Execute", description: "Return a compatible Code receipt",
    parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
    async execute(id, {code}, _signal, _update, ctx) {
      const args = {invocation: id};
      const results = code === "outer"
        ? [await ctx.executeTool("fixture_kept", args), await ctx.executeTool("exec", {code: "inner"}),
          await ctx.executeTool("fixture_changed", args)]
        : await Promise.all((code === "inner" ? ["fixture_inner", "fixture_peer"] : ["fixture_kept", "fixture_changed"])
          .map(name => ctx.executeTool(name, args)));
      return {content: [text(`LIVE SCRIPT OUTPUT ${id}`)], details: {codeMode: true, status: "result", cellId: id, statusPrefix: false,
        traces: results.map(child => ({id: child.toolCall.id, name: child.toolCall.name, status: "done",
          nativeCallIds: [child.toolCall.id], result: child.result}))}};
    },
    renderCall: args => new Text(`ORIGINAL EXEC CALL ${args.code}`, 0, 0),
    renderResult: result => new Text("ORIGINAL EXEC RESULT\n" +
      result.content.map(block => block.type === "text" ? block.text : "").join("\n"), 0, 0),
  });
};

it("stops delivery to a withdrawn inner renderer before repaint without losing its children", async () => {
  const wheel = vi.fn(() => ({handled: true}));
  const interactive: ExtensionFactory = pi => {
    pi.registerToolRenderer((name, next) => name !== "exec" ? next() : {...next(),
      renderResult: (_value, _options, _theme, ctx) => new MouseRegion(new Text("LIVE " + ctx.toolCallId, 0, 0), wheel)});
  };
  const h = await savedCodeFixture({codeLayout: "items", groupingStyle: "none",
    extraTools: ["exec", "fixture_kept", "fixture_inner", "fixture_peer", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool, interactive]});
  await runCode(h, declaration("call", "exec", {code: "outer"}));
  const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult");
  if (entry?.type !== "message" || entry.message.role !== "toolResult") throw Error("Expected a saved result");
  const outer = (entry.message.details as {traces: {result: {content: unknown}}[]}).traces[1]!.result;
  const draw = vi.spyOn(CodemodeRuntime.prototype, "observeMounts");
  const chat = h.mode.chatContainer, lines = chat.render(100).map(stripTerminalSequences);
  const runtime = draw.mock.contexts.at(-1) as CodemodeRuntime, mounts = draw.mock.calls.at(-1)![0];
  draw.mockRestore();
  const y = lines.findIndex(line => line.includes("LIVE call/2"));
  expect(y, lines.join("\n")).toBeGreaterThanOrEqual(0);
  const scroll = () => chat.handleMouse({type: "wheel", button: "none", wheelDelta: -3, x: 5, y, width: 100,
    height: lines.length, screenX: 5, screenY: y, shift: false, ctrl: false, alt: false});
  scroll();
  expect(wheel).toHaveBeenCalledOnce();
  const original = outer.content;
  outer.content = [text("REVISED SCRIPT")];
  chat.invalidate();
  runtime.observeMounts(mounts).refresh();
  outer.content = original;
  scroll();
  expect(wheel).toHaveBeenCalledOnce();
  chat.invalidate();
  expect(h.render()).not.toContain("LIVE call/2");
  await switchCodeLayout(h)("Separate (nested)", "Separate (flat)");
  expect(h.render()).toContain("SELECTED RESULT fixture_inner");
});

it.each(["items", "flat", "Original", "changed invocation ID"] as const)("reconciles Pi's first saved exec delivery (%s)", async mode => {
  const replace: ExtensionFactory = pi => {
    pi.on("message_end", ({message}): MessageEndEventResult | undefined => {
      if (message.role !== "toolResult" || message.toolName !== "exec") return;
      const details = message.details;
      if (!details || typeof details !== "object" || !("traces" in details) || !Array.isArray(details.traces)) {
        throw new Error("Expected the fixture's Code receipt");
      }
      const delivered: readonly Exclude<(typeof message)["details"], undefined>[] = details.traces;
      const traces = delivered.map(trace => trace && typeof trace === "object" && "name" in trace && trace.name === "fixture_changed"
        ? {...trace, result: {content: [text("SAVED CHILD REPLACEMENT")]}} : trace);
      return {message: {...message, content: [text("SAVED SCRIPT OUTPUT")], details: {...details, traces},
        ...(mode === "changed invocation ID" ? {toolCallId: "another-invocation"} : {})}};
    });
  };
  const h = await savedCodeFixture({codeLayout: mode === "Original" ? "native" : mode === "flat" ? "flat" : "items",
    extraTools: ["exec", "fixture_kept", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool], afterProduct: [replace]});
  await runCode(h, declaration("call"));
  const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult" &&
    row.message.toolName === "exec");
  if (entry?.type !== "message") throw new Error("Pi did not record the execution result");
  const recorded = structuredClone(entry.message);
  expect(recorded).toMatchObject({
    toolCallId: mode === "changed invocation ID" ? "another-invocation" : "call",
    content: [text("SAVED SCRIPT OUTPUT")],
  });

  const live = h.render();
  if (mode === "Original" || mode === "changed invocation ID") {
    expect(live).toContain("ORIGINAL EXEC RESULT");
    expect(live).toContain("LIVE SCRIPT OUTPUT");
    expect(live).not.toMatch(/SAVED SCRIPT OUTPUT|SELECTED RESULT|Script output/);
    expect(live).toContain(mode === "Original" ? "Ran code" : "Run code");
    return;
  }
  expect(live).toContain("SAVED SCRIPT OUTPUT");
  expect(live).toContain("SELECTED RESULT fixture_kept CAPTURED fixture_kept");
  expect(live).toContain("SAVED CHILD REPLACEMENT");
  expect(live).not.toMatch(/LIVE SCRIPT OUTPUT|SELECTED RESULT fixture_changed|CAPTURED fixture_changed/);
  if (mode === "flat") expect(live).toContain("Script details");

  const leaf = h.manager.getLeafId();
  if (!leaf || !entry.parentId) throw new Error("Pi did not retain the surrounding entries");
  const branch = async (nextLeaf: string) => {
    const oldLeafId = h.manager.getLeafId();
    h.manager.branch(nextLeaf);
    await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId, newLeafId: nextLeaf});
  };
  click(h.mode.chatContainer, "SELECTED RESULT fixture_kept");
  expect(h.render()).toContain("DETAIL fixture_kept");
  await branch(entry.id);
  const rechecked = h.render();
  expect(rechecked).toContain("SELECTED RESULT fixture_kept CAPTURED fixture_kept");
  expect(rechecked).toContain("DETAIL fixture_kept");
  expect(rechecked).toContain("SAVED CHILD REPLACEMENT");
  expect(rechecked).not.toMatch(/SELECTED RESULT fixture_changed|CAPTURED fixture_changed/);
  expect(rechecked).toContain("SAVED SCRIPT OUTPUT");
  if (mode === "flat") expect(rechecked).toContain("Script details");
  click(h.mode.chatContainer, "SELECTED RESULT fixture_kept");
  expect(h.render()).not.toContain("DETAIL fixture_kept");

  await branch(entry.parentId);
  expect(h.render()).toContain("LIVE SCRIPT OUTPUT");
  expect(h.render()).not.toMatch(/Ran code ·|SAVED SCRIPT OUTPUT|SELECTED RESULT/);

  await branch(leaf);
  expect(h.render()).not.toContain("SELECTED RESULT");
  h.draw(); h.mode.setToolsExpanded(true);
  const rebuilt = h.render();
  expect(rebuilt).toContain("SAVED SCRIPT OUTPUT");
  expect(rebuilt).toContain("SAVED CHILD REPLACEMENT");
  expect(rebuilt).not.toMatch(/LIVE SCRIPT OUTPUT|SELECTED RESULT/);
  expect(h.manager.getEntry(entry.id)).toMatchObject({message: recorded});
});

function switchCodeLayout(h: HostFixture) {
  const runner = h.owner.session.extensionRunner, context = runner.createCommandContext();
  vi.spyOn(context.ui, "custom").mockResolvedValue(undefined);
  const select = vi.spyOn(context.ui, "select");
  return async (from: string, to: string, setting = "Tool calls in Codemode") => {
    for (const choice of ["Tools & groups", setting + ": " + from, to, "Back", "Save"])
      select.mockResolvedValueOnce(choice);
    await runner.getCommand("transcript-ui")!.handler("settings", context);
  };
}

it.each([true, false])("requires isolatable private metadata before supplying a native child renderer (opaque: %s)", async unreadable => {
  const opaque: ExtensionFactory = pi => pi.registerTool({
    name: "opaque", label: "Opaque", description: "Return tool-owned metadata",
    parameters: {type: "object", properties: {}},
    execute: async () => ({content: [text("DIRECT")],
      details: Object.defineProperty({}, "codeMode", unreadable ? {get() { throw new Error("Unreadable metadata"); }} : {value: false})}),
    renderResult: () => new Text("OPAQUE RESULT", 0, 0),
  });
  const h = await savedCodeFixture({codeLayout: "flat", code: true, extraTools: ["opaque", "fixture_kept"],
    beforeProduct: [opaque, replaceBeforeSaveTool]});
  const onError = vi.fn();
  h.owner.session.extensionRunner.onError(onError);

  const script = 'await tools.opaque({}); await tools.fixture_kept({invocation: "call"});';
  await runCode(h, declaration("call", "codemode", {code: script}));
  const frame = h.render();
  expect(onError).not.toHaveBeenCalled();
  expect(frame).toContain(unreadable ? "DIRECT" : "OPAQUE RESULT");
  if (unreadable) expect(frame).not.toContain("OPAQUE RESULT");
  expect(frame).toContain("SELECTED RESULT fixture_kept");
});

it("preserves the selected renderer controls when Pi rechecks native flat activity", async () => {
  const h = await savedCodeFixture({codeLayout: "flat", code: true, extraTools: ["fixture_kept"], beforeProduct: [replaceBeforeSaveTool]});
  const script = 'await tools.fixture_kept({invocation: "call"});';
  await runCode(h, declaration("call", "codemode", {code: script}));
  const toggle = () => click(h.mode.chatContainer, "SELECTED RESULT fixture_kept");
  toggle();
  expect(h.render()).toContain("DETAIL fixture_kept");

  const leaf = h.manager.getLeafId();
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  expect(h.render()).toContain("DETAIL fixture_kept");
  toggle();
  expect(h.render()).not.toContain("DETAIL fixture_kept");
});

it.each(["Original", "Separate (nested)"].flatMap(via => ["codemode", "exec"].flatMap(tool =>
  ["original", "copied"].map(calls => ({via, tool, calls})))))(
  "restores flat choices and eligible $tool results after rechecking $calls calls in $via", async ({via, tool, calls}) => {
    const children = ["fixture_kept", "fixture_changed"];
    const starts: string[] = [];
    const watch: ExtensionFactory = pi => {
      pi.on("tool_execution_start", event => { starts.push(event.toolName); });
    };
    const h = await savedCodeFixture({codeLayout: "flat", code: tool === "codemode", groupingStyle: "none",
      extraTools: ["exec", ...children], beforeProduct: [replaceBeforeSaveTool, watch]});
    const script = children.map(name => `await tools.${name}({invocation: "call"});`).join("\n");
    await runCode(h, declaration("call", tool, {code: script}), true);

    const expectFlat = (open: string[], verified: boolean) => {
      const frame = h.render();
      expect(frame.match(/▾ fixture_\w+/g)).toEqual(open.map(name => "▾ " + name));
      expect(frame.match(/(?:SELECTED RESULT|CAPTURED) fixture_\w+/g) ?? []).toEqual(
        verified ? open.flatMap(name => ["SELECTED RESULT " + name, "CAPTURED " + name]) : []);
    };
    click(h.mode.chatContainer, "▸ fixture_kept");
    expectFlat(["fixture_kept"], true);

    const change = switchCodeLayout(h);
    await change("Separate (flat)", via);
    expect(h.render()).not.toContain("SELECTED RESULT");
    h.mode.setToolsExpanded(true);

    const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult" &&
      row.message.toolCallId === "call");
    if (entry?.type !== "message" || entry.message.role !== "toolResult" || !entry.message.nestedCalls)
      throw new Error("Expected recorded child calls");
    const original = entry.message.nestedCalls, leaf = h.manager.getLeafId();
    const recheck = () => h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});

    // Pi sees both updates before the next draw. Only the original native delivery owns the live results.
    if (calls === "copied") entry.message.nestedCalls = structuredClone(original);
    await recheck();
    entry.message.nestedCalls = original;
    await recheck();

    await change(via, "Separate (flat)");
    const verified = tool === "exec" || calls === "original";
    expectFlat(["fixture_kept"], verified);
    h.mode.setToolsExpanded(false);
    h.mode.setToolsExpanded(true);
    expectFlat(children, verified);
    expect(starts).toEqual([tool, ...children]);
  });

it.each([
  {codeLayout: "items", copy: "calls"},
  {codeLayout: "flat", copy: "calls"},
  {codeLayout: "items", copy: "message"},
  {codeLayout: "flat", copy: "message"},
] as const)("keeps verified results when promoting a saved exec with copied $copy from $codeLayout", async ({codeLayout, copy}) => {
  const starts: string[] = [];
  const copyCalls: ExtensionFactory = pi => {
    pi.on("tool_execution_start", event => { starts.push(event.toolName); });
    pi.on("message_end", ({message}): MessageEndEventResult | undefined => {
      if (message.role === "toolResult" && message.toolName === "exec" && message.nestedCalls)
        return {message: copy === "calls" ? {...message, nestedCalls: structuredClone(message.nestedCalls)} : structuredClone(message)};
    });
  };
  const h = await savedCodeFixture({codeLayout, extraTools: ["exec", "fixture_kept", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool], afterProduct: [copyCalls]});
  await runCode(h, declaration("call"));
  if (codeLayout === "items") {
    expect(h.render()).toContain("SELECTED RESULT fixture_kept");
    await switchCodeLayout(h)("Separate (nested)", "Separate (flat)");
  }

  expect(h.render()).toContain("Script details");
  expect(h.render()).toContain("SELECTED RESULT fixture_kept");
  click(h.mode.chatContainer, "SELECTED RESULT fixture_kept");
  expect(h.render()).toContain("DETAIL fixture_kept");
  expect(starts).toEqual(["exec", "fixture_kept", "fixture_changed"]);
});

it.each([
  {codeLayout: "items", revision: "in place"},
  {codeLayout: "flat", revision: "in place"},
  {codeLayout: "flat", revision: "replace"},
  {codeLayout: "flat", revision: "withdraw"},
  {codeLayout: "flat", revision: "update card"},
  {codeLayout: "items", revision: "update card"},
] as const)("revokes only the changed child result on a saved exec recheck in $codeLayout ($revision)", async ({codeLayout, revision}) => {
  const h = await savedCodeFixture({codeLayout, extraTools: ["exec", "fixture_kept", "fixture_changed"], beforeProduct: [replaceBeforeSaveTool]});
  await runCode(h, declaration("call"));
  const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult" &&
    row.message.toolName === "exec");
  if (entry?.type !== "message" || entry.message.role !== "toolResult" || !entry.parentId) throw new Error("Expected an exec result");
  const details = revision === "in place" ? entry.message.details : structuredClone(entry.message.details);
  if (!details || typeof details !== "object" || !("traces" in details) || !Array.isArray(details.traces)) {
    throw new Error("Expected the fixture's Code receipt");
  }
  const traces: unknown[] = details.traces;
  const child = traces.find(row => row && typeof row === "object" && "name" in row && row.name === "fixture_changed");
  if (!child || typeof child !== "object" || !("result" in child)) throw new Error("Expected a child result");
  const original = child.result;
  if (codeLayout === "flat") expect(h.render()).toContain("Script details");
  expect(h.render()).toContain("SELECTED RESULT fixture_changed");
  click(h.mode.chatContainer, "SELECTED RESULT fixture_kept");
  expect(h.render()).toContain("DETAIL fixture_kept");

  if (revision === "withdraw") Reflect.deleteProperty(child, "result");
  else child.result = {content: [text("REVISED CHILD")]};
  entry.message.details = details;
  if (revision === "update card") {
    const card = h.mode.chatContainer.children.map(slot => Reflect.get(slot, "original") ?? slot)
      .find(tool => tool instanceof ToolExecutionComponent && Reflect.get(tool, "toolCallId") === "call");
    if (!(card instanceof ToolExecutionComponent)) throw new Error("Expected a mounted exec");
    card.updateResult({...entry.message}, false);
  }
  if (revision !== "update card") {
    const cp = h.checkpoint("kept", undefined, entry.parentId);
    if (cp.type !== "compaction") throw new Error("Expected a checkpoint");
    await h.owner.session.extensionRunner.emit({type: "session_compact", compactionEntry: cp,
      fromExtension: true, reason: "manual", willRetry: false});
  }
  const revised = h.render();
  if (codeLayout === "flat") expect(revised).toContain("Script details");
  expect(revised).toContain("DETAIL fixture_kept");
  if (revision !== "withdraw") expect(revised).toContain("REVISED CHILD");
  expect(revised).not.toMatch(/SELECTED RESULT fixture_changed|CAPTURED fixture_changed/);

  child.result = original;
  if (revision !== "in place") entry.message.content = structuredClone(entry.message.content);
  const leaf = h.manager.getLeafId();
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const restored = h.render();
  if (codeLayout === "flat") expect(restored).toContain("Script details");
  expect(restored).toContain("DETAIL fixture_kept");
  expect(restored).toContain("CAPTURED fixture_changed");
  expect(restored).not.toMatch(/SELECTED RESULT fixture_changed|REVISED CHILD/);
  click(h.mode.chatContainer, "SELECTED RESULT fixture_kept");
  expect(h.render()).not.toContain("DETAIL fixture_kept");
});

it.each([
  ["removed", "press"], ["renamed", "press"], ["result only", "press"], ["removed", "Original"],
  ["earlier sibling", "press"], ["earlier sibling", "Original"], ["earlier sibling", "draw"],
  ["removed", "card"], ["empty", "card"],
] as const)(
  "follows only surviving flat disclosures between draws (%s, %s)", async (change, action) => {
    const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "none", extraTools: ["exec"], beforeProduct: [fixtureTool()]});
    const saved = receipt();
    h.manager.appendMessage(declaration("call"));
    h.manager.appendMessage(saved);
    h.draw();

    const chat = h.mode.chatContainer, layout = switchCodeLayout(h);
    const leaf = h.manager.getLeafId();
    const recheck = () => {
      if (action !== "card") return h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
      const card = chat.children.map(slot => Reflect.get(slot, "original") ?? slot)
        .find(tool => tool instanceof ToolExecutionComponent && Reflect.get(tool, "toolCallId") === "call");
      if (!(card instanceof ToolExecutionComponent)) throw new Error("Expected a mounted exec");
      card.updateResult(saved, false);
    };

    click(chat, "▸ fixture_read");
    const lines = h.lines(), y = lines.findIndex(line => line.includes("▸ fixture_fail"));
    expect(y, lines.join("\n")).toBeGreaterThanOrEqual(0);
    const mouse = {button: "left", x: 2, y, width: 100, height: lines.length,
      screenX: 2, screenY: y, shift: false, ctrl: false, alt: false} as const;
    const pressing = action === "press" || action === "card";
    const press = pressing ? chat.handleMouse({...mouse, type: "press"}) : undefined;
    if (pressing) expect(press?.target).toBeDefined();
    else {
      click(chat, "▸ fixture_fail");
      expect(h.render()).toContain("CAUGHT CHILD FAILURE");
      if (action === "Original") await layout("Separate (flat)", "Original");
    }

    const calls = saved.nestedCalls.calls, traces = saved.details.traces;
    const call = calls[1]!, trace = traces[1]!;
    if (trace.error === undefined) throw new Error("Expected the failed call last");
    const first = calls[0]!, firstTrace = traces[0]!;
    if (change === "earlier sibling") {
      calls.shift(); traces.shift();
      saved.nestedCalls.complete = true;
    } else if (change === "empty") {
      calls.length = traces.length = 0;
      saved.nestedCalls.complete = true;
    } else if (change === "removed") {
      calls.pop(); traces.pop();
    } else if (change === "renamed") {
      calls[1] = {...call, name: "other"};
      traces[1] = {...trace, name: "other"};
    } else {
      traces[1] = {...trace, error: "INTERMEDIATE FAILURE"};
    }
    await recheck();
    if (action === "draw") expect(h.render()).not.toContain("Script details");

    saved.nestedCalls.complete = false;
    saved.nestedCalls.calls = [first, call];
    saved.details.traces = [firstTrace, {...trace, error: "CURRENT FAILURE"}];
    await recheck();
    if (action === "Original") await layout("Original", "Separate (flat)");
    if (press) press.target.component.handleMouse!({...mouse, type: "click"});

    const visible = h.render();
    const survives = change === "result only" || change === "earlier sibling";
    expect(visible.includes("SAVED CHILD ONLY")).toBe(change !== "earlier sibling" && change !== "empty");
    expect(visible.includes("CURRENT FAILURE")).toBe(survives);
    click(chat, "fixture_fail");
    expect(h.render().includes("CURRENT FAILURE")).toBe(!survives);
  });

it.each([
  {codeLayout: "flat", pressure: "none"}, {codeLayout: "items", pressure: "none"},
  {codeLayout: "flat", pressure: "evicted text"}, {codeLayout: "flat", pressure: "oversized text"},
  {codeLayout: "items", pressure: "oversized image"},
] as const)("keeps verified flat results across nested exec scopes from $codeLayout (pressure: $pressure)", async ({codeLayout, pressure}) => {
  const starts: string[] = [];
  const observe: ExtensionFactory = pi => {
    if (pressure !== "none") pi.on("tool_result", event => {
      if (event.toolName === "exec" && event.parentToolCallId) {
        const output = pressure === "oversized image" ? png(256, 400)
          : text("x".repeat(pressure === "evicted text" ? 520_000 : 530_000));
        return {content: [...event.content, output]};
      }
      if (event.toolName === "fixture_changed") return {details: {data: "y".repeat(9_000)}};
    });
    pi.on("tool_execution_start", event => { starts.push(event.toolCallId); });
    pi.on("message_end", ({message}) => {
      if (message.role === "toolResult" && message.toolName === "exec" && codeLayout === "items")
        return {message: structuredClone(message)};
    });
  };
  const h = await savedCodeFixture({codeLayout, groupingStyle: "none", imageInput: pressure === "oversized image",
    extraTools: ["exec", "fixture_kept", "fixture_inner", "fixture_peer", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool], afterProduct: [observe]});
  await runCode(h, declaration("call", "exec", {code: "outer"}));
  const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult" &&
    row.message.toolCallId === "call");
  if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected an exec result");
  const message = entry.message, leaf = h.manager.getLeafId();
  const recheck = () => h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const change = switchCodeLayout(h);
  if (codeLayout === "items") await change("Separate (nested)", "Separate (flat)");
  const names = ["fixture_kept", "fixture_inner", "fixture_peer", "fixture_changed"];
  expect(h.render()).toContain("Script details");
  for (const name of names) click(h.mode.chatContainer, "SELECTED RESULT " + name);

  if (!message.details) throw new Error("Missing saved traces");
  message.details = structuredClone(message.details);
  await recheck();
  for (const name of names) expect(h.render()).toContain("DETAIL " + name);

  const details = message.details as {traces: {result: {details: {traces: {result: unknown}[]}}}[]};
  if (pressure === "none") {
    const draw = vi.spyOn(CodemodeRuntime.prototype, "observeMounts");
    h.render();
    const runtime = draw.mock.contexts.at(-1) as CodemodeRuntime, mounts = draw.mock.calls.at(-1)![0];
    draw.mockRestore();
    const parent = message.nestedCalls!.calls.find(member => member.id === "call/2")!;
    const outer = details.traces[1]!;
    const original = parent.arguments!;
    {
      parent.arguments = {code: "tentative correction"};
      const adopt = runtime.adoptSaved.bind(runtime);
      const observed = vi.spyOn(runtime, "adoptSaved").mockImplementationOnce((...args) => {
        const facts = adopt(...args);
        runtime.branch();
        return facts;
      });
      try {
        expect(runtime.observeMounts(mounts).refresh()).toBe(false);
        expect(observed).toHaveBeenCalled();
      } finally {
        observed.mockRestore();
        parent.arguments = original;
      }
      const restored = h.render();
      for (const name of names) expect(restored).toContain("DETAIL " + name);
    }
    {
      const changed = outer.result.details.traces[0]!;
      const peer = codeLayout === "items" ? outer.result.details.traces[1]! : details.traces[0]!;
      const before = changed.result, intact = peer.result;
      changed.result = {content: [text("REVISED INNER")]};
      Object.assign(peer, {result: null});
      h.mode.chatContainer.invalidate();
      try { runtime.observeMounts(mounts).refresh(); }
      finally { changed.result = before; Object.assign(peer, {result: intact}); }
      h.mode.chatContainer.invalidate();
      const recovered = h.render();
      expect(recovered).toContain("DETAIL fixture_peer");
      expect(recovered).not.toContain("SELECTED RESULT fixture_inner");
    }
  }
  const inner = details.traces[1]!.result.details.traces[0]!;
  const saved = inner.result;
  if (pressure === "evicted text") {
    const recorded = message.nestedCalls!;
    Object.assign(message, {nestedCalls: {complete: true, calls: null}});
    inner.result = {content: [text("REVISED WITHOUT INVENTORY")]};
    h.mode.chatContainer.invalidate();
    expect(h.render()).not.toContain("DETAIL fixture_inner");
    message.nestedCalls = recorded;
    inner.result = saved;
    h.mode.chatContainer.invalidate();
    const restored = h.render();
    expect(restored).not.toContain("SELECTED RESULT fixture_inner");
    expect(restored).toContain("DETAIL fixture_peer");
  }
  inner.result = {content: [text("REVISED INNER")]};
  await recheck();
  const revised = h.render();
  expect(revised).toContain("REVISED INNER");
  expect(revised).not.toMatch(/SELECTED RESULT fixture_inner|CAPTURED fixture_inner|DETAIL fixture_inner/);
  const surviving = names.filter(name => name !== "fixture_inner");
  for (const name of surviving) expect(revised).toContain("DETAIL " + name);

  await change("Separate (flat)", "Original");
  expect(h.render()).toContain("ORIGINAL EXEC RESULT");
  inner.result = saved;
  await recheck();
  await change("Original", "Separate (flat)");
  expect(h.render()).toContain("CAPTURED fixture_inner");
  expect(h.render()).not.toContain("SELECTED RESULT fixture_inner");
  for (const name of surviving) click(h.mode.chatContainer, "SELECTED RESULT " + name);
  for (const name of surviving) expect(h.render()).toContain("DETAIL " + name);

  const calls = message.nestedCalls;
  if (!calls) throw new Error("Missing nested calls");
  message.nestedCalls = structuredClone(calls);
  const parent = message.nestedCalls.calls.find(call => call.id === "call/2");
  if (!parent?.arguments) throw new Error("Missing nested exec request");
  parent.arguments = {code: "another script"};
  await recheck();
  if (codeLayout === "flat") expect(h.render()).not.toContain("SELECTED RESULT fixture_peer");
  message.nestedCalls = calls;
  await recheck();
  const restored = h.render();
  expect(restored).toContain("SELECTED RESULT fixture_peer");
  expect(restored).not.toContain("SELECTED RESULT fixture_inner");
  expect(restored).toContain("DETAIL fixture_kept");
  expect(restored).toContain("DETAIL fixture_changed");
  expect(starts).toEqual(["call", "call/1", "call/2", "call/2/1", "call/2/2", "call/3"]);
});

it.each(["invalid data", "wrong outcome"] as const)("does not link descendants through an oversized result with %s", async reason => {
  const alterObservation: ExtensionFactory = pi => {
    pi.on("tool_execution_end", event => {
      if (!event.parentToolCallId || event.toolName !== "exec") return;
      if (!event.result || typeof event.result !== "object") throw new Error("Missing inner result");
      event.result = {...event.result, content: [text("x".repeat(530_000))],
        ...(reason === "invalid data" ? {invalid: NaN} : {})};
      if (reason === "wrong outcome") event.isError = true;
    });
  };
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "none",
    extraTools: ["exec", "fixture_kept", "fixture_inner", "fixture_peer", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool, alterObservation]});
  await runCode(h, declaration("call", "exec", {code: "outer"}));
  const screen = h.render();
  expect(screen).toContain("SELECTED RESULT fixture_kept");
  expect(screen).toContain("CAPTURED fixture_inner");
  expect(screen).not.toMatch(/SELECTED RESULT fixture_(inner|peer)/);
});

it("keeps parallel exec deliveries and verified children separate when only one result changes before save", async () => {
  const rewritten = "rewrite", untouched = "untouched";
  const rewrittenCode = "return 'rewrite';", untouchedCode = "return 'untouched';";
  const savedOutput = `SAVED SCRIPT OUTPUT ${rewritten}`;
  const ended = new Set<string>();
  let endedAtFirstMessage: ReadonlySet<string> | undefined;
  const replaceOne: ExtensionFactory = pi => {
    pi.on("tool_execution_end", ({toolName, toolCallId, parentToolCallId}) => {
      if (toolName === "exec" && parentToolCallId === undefined) ended.add(toolCallId);
    });
    pi.on("message_start", ({message}) => {
      if (message.role === "toolResult" && message.toolName === "exec") endedAtFirstMessage ??= new Set(ended);
    });
    pi.on("message_end", ({message}): MessageEndEventResult | undefined => {
      if (message.role === "toolResult" && message.toolName === "exec" && message.toolCallId === rewritten) {
        return {message: {...message, content: [text(savedOutput)]}};
      }
    });
  };
  const h = await savedCodeFixture({extraTools: ["exec", "fixture_kept", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool], afterProduct: [replaceOne]});
  h.owner.session.agent.toolExecution = "parallel";
  const request = declaration(rewritten, "exec", {code: rewrittenCode});
  request.content.push(...declaration(untouched, "exec", {code: untouchedCode}).content);
  await runCode(h, request);
  expect(endedAtFirstMessage).toEqual(new Set([rewritten, untouched]));

  h.render();
  const cards = h.mode.chatContainer.children.map(child => child.render(100).map(stripTerminalSequences).join("\n"));
  for (const [id, source, expected] of [[rewritten, rewrittenCode, savedOutput], [untouched, untouchedCode, `LIVE SCRIPT OUTPUT ${untouched}`]]) {
    const matching = cards.filter(card => card.includes(`ORIGINAL EXEC CALL ${source}`));
    expect(matching).toHaveLength(1);
    const card = matching[0]!;
    expect(card).toContain("Script output");
    expect(card).toContain(expected);
    for (const name of ["fixture_kept", "fixture_changed"]) {
      expect(card).toContain(`SELECTED RESULT ${name} CAPTURED ${name} IN ${id}`);
    }
    expect(card).not.toContain(`LIVE SCRIPT OUTPUT ${rewritten}`);
    expect(card).not.toContain(id === rewritten ? ` IN ${untouched}` : ` IN ${rewritten}`);
    expect(card).not.toContain(id === rewritten ? `LIVE SCRIPT OUTPUT ${untouched}` : savedOutput);
  }
});

const patchInput = "*** Begin Patch\n*** Update File: example.txt\n@@\n-old value\n+new value\n*** End Patch";
const longPatchInput = patchInput.replace("+new value", "+new value " + "x ".repeat(4_500) + "END-MARK");
const patchCall = (encoding: "exact" | "redacted" | "oversized-sibling" | "near-limit"): ExtensionFactory => pi => {
  const largeSibling = encoding === "oversized-sibling" || encoding === "near-limit";
  const input = encoding === "near-limit" ? longPatchInput : patchInput;
  pi.registerTool({
    name: "apply_patch", label: "Patch", description: "Patch files",
    parameters: {type: "object", properties: {input: {type: "string", description: "Codex-style apply_patch text"}}, required: ["input"]},
    async execute(_id, {input}, _signal, _update, ctx) {
      if (typeof input !== "string") throw new Error("Expected a patch");
      const file = join(ctx.cwd, "example.txt"), before = await readFile(file, "utf8");
      const replacement = /^\+(.+)$/m.exec(input)?.[1];
      if (!replacement) throw new Error("Expected a single replacement line");
      await writeFile(file, before.replace("old value", replacement));
      return {content: [text("PATCH RECEIPT")], details: {witness: "PRODUCER RESULT DETAIL"}};
    },
    renderCall: args => new Text("NATIVE PATCH REQUEST\n" + args.input, 0, 0),
    renderResult: result => new Text("NATIVE PATCH RESULT: " + (result.details as {witness: string}).witness, 0, 0),
  });
  if (largeSibling) pi.registerTool({
    name: "fixture_large", label: "Large result", description: "Return a large result before the patch",
    parameters: {type: "object"},
    execute: async () => encoding === "near-limit"
      ? {content: [text("Large reply\n" + ("x".repeat(79) + "\n").repeat(6_500) + "End of reply")], details: {}}
      : {content: [text("x".repeat(600_000))], details: {}},
    renderResult: result => new Text("NATIVE LARGE RESULT\n" +
      result.content.map(block => block.type === "text" ? block.text : "").join("\n"), 0, 0),
  });
  pi.registerTool({
    name: "exec", label: "Execute", description: "Run JavaScript",
    parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
    async execute(_id, _args, _signal, _update, ctx) {
      const large = largeSibling ? await ctx.executeTool("fixture_large", {}) : undefined;
      const child = await ctx.executeTool("apply_patch", {input});
      return {content: [text("INDEPENDENT SCRIPT OUTPUT")], details: {codeMode: true, status: "result", cellId: "cell",
        statusPrefix: false, traces: [
          ...(large ? [{id: "large", name: large.toolCall.name, status: "done", nativeCallIds: [large.toolCall.id],
            result: encoding === "near-limit" ? large.result : {content: [text("[Trace output truncated]")]}}] : []),
          {id: "trace", name: child.toolCall.name, status: "done", nativeCallIds: [child.toolCall.id], input,
            result: encoding === "redacted" ? {content: child.result.content} : child.result},
        ]}};
    },
    renderCall: () => new Text("EXEC REQUEST", 0, 0),
    renderResult: () => new Text("MIXED EXEC BODY", 0, 0),
  });
};

async function patchFixture(beforeProduct: ExtensionFactory[], afterProduct: ExtensionFactory[] = [], code = false, extraTools: string[] = []) {
  const h = await savedCodeFixture({code, extraTools: [...(code ? [] : ["exec"]), "apply_patch", ...extraTools], beforeProduct, afterProduct});
  await writeFile(join(h.directory, "example.txt"), "OBSERVED BEFORE\nold value\nOBSERVED AFTER\n");
  return h;
}

it.each(["exact", "redacted", "oversized-sibling"] as const)("keeps verified results separate from recorded request rendering (%s)", async encoding => {
  const offer = vi.fn();
  const tracker: ExtensionFactory = pi => pi.registerToolRenderer((name, next) => { offer(name); return next(); });
  const h = await patchFixture([patchCall(encoding), tracker], [], false, encoding === "oversized-sibling" ? ["fixture_large"] : []);
  await runCode(h, declaration("call"), true);
  expect(h.render()).not.toMatch(/NATIVE PATCH RESULT|Saved preview|PRODUCER RESULT DETAIL/);
  expect(offer.mock.calls.some(([name]) => name === "apply_patch")).toBe(false);
  expect(offer.mock.calls.some(([name]) => name === "fixture_large")).toBe(false);
  openItems(h, "▸ Ran code", "▸ Edit");
  h.render();
  expect(offer.mock.calls.some(([name]) => name === "apply_patch")).toBe(true);
  expect(h.render()).toContain("NATIVE PATCH REQUEST");
  if (encoding !== "redacted") {
    expect(h.render()).toContain("NATIVE PATCH RESULT: PRODUCER RESULT DETAIL");
    expect(h.render()).not.toContain("Requested changes");
  } else {
    expect(h.render()).toContain("Saved preview");
    expect(h.render()).toContain("PATCH RECEIPT");
    expect(h.render()).not.toMatch(/PRODUCER RESULT DETAIL|NATIVE PATCH RESULT/);
  }
  h.draw();
  openItems(h, "▸ Ran code", "▸ Edit");
  expect(h.render()).toContain("NATIVE PATCH REQUEST");
  expect(h.render()).toContain("PATCH RECEIPT");
  expect(h.render()).not.toContain("PRODUCER RESULT DETAIL");
});

it.each([
  {height: 190, transition: "nested to flat"},
  {height: 380, transition: "early paint and recheck"},
  {height: 400, transition: "compaction in Original"},
] as const)("keeps a native image and the following patch together in flat activity: $transition", async ({height, transition}) => {
  const caps = getCapabilities();
  setCapabilities({...caps, images: "kitty"});
  try {
    const picture = png(256, height);
    const view: ExtensionFactory = pi => pi.registerTool({
      name: "view_image", label: "View", description: "View a PNG", exposure: "codemode",
      parameters: {type: "object", properties: {path: {type: "string"}}},
      execute: async () => ({content: [picture], details: {viewImage: true}}),
      renderCall: args => new Text("VIEW " + args.path, 0, 0),
      renderResult: () => new Text("IMAGE RESULT", 0, 0),
    });
    let early: ReturnType<typeof kittyFrame> | undefined;
    const paint: ExtensionFactory = pi => {
      // The test terminal suppresses automatic paints. Draw after persistence but before our turn_end handler.
      pi.on("turn_end", ({toolResults}) => {
        if (transition === "early paint and recheck" && toolResults.some(result => result.toolCallId === "call"))
          early = kittyFrame(h);
      });
    };
    const codeLayout = transition === "nested to flat" ? "items" : "flat";
    const h = await savedCodeFixture({codeLayout, code: true, imageInput: true, showCodeSections: false, groupingStyle: "none",
      extraTools: ["view_image", "apply_patch"], beforeProduct: [view, patchCall("exact"), paint]});
    await writeFile(join(h.directory, "example.txt"), "old value\n");
    const script = 'await tools.view_image({path:"example.png"}); await tools.apply_patch(' +
      JSON.stringify({input: longPatchInput}) + '); text("done");';
    await runCode(h, declaration("call", "codemode", {code: script}));
    h.mode.setToolsExpanded(true);

    const expectBoth = (frame: ReturnType<typeof kittyFrame>) => {
      expect(frame.text).toContain("NATIVE PATCH REQUEST");
      expect(frame.text).toContain("-old value");
      expect(frame.text).toContain("+new value");
      expect(frame.text).toContain("END-MARK");
      expect(frame.text).toContain("NATIVE PATCH RESULT: PRODUCER RESULT DETAIL");
      expect(frame.images).toHaveLength(1);
      expect(frame.images[0] === picture.data).toBe(true);
    };
    if (transition === "early paint and recheck") {
      if (!early) throw new Error("Expected a frame before settlement");
      expectBoth(early);
    }
    expectBoth(kittyFrame(h));

    const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult" &&
      row.message.toolCallId === "call");
    if (entry?.type !== "message" || entry.message.role !== "toolResult" || !entry.message.nestedCalls)
      throw new Error("Expected a recorded native delivery");
    const runner = h.owner.session.extensionRunner, change = switchCodeLayout(h);
    const recheck = () => {
      const leaf = h.manager.getLeafId();
      return runner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
    };
    if (transition === "nested to flat") await change("Separate (nested)", "Separate (flat)");
    else if (transition === "compaction in Original") {
      await change("Separate (flat)", "Original");
      const cp = h.checkpoint("kept", undefined, entry.parentId ?? undefined);
      if (cp.type !== "compaction") throw new Error("Expected a checkpoint");
      await runner.emit({type: "session_compact", compactionEntry: cp, fromExtension: true, reason: "manual", willRetry: false});
      await change("Original", "Separate (flat)");
    } else await recheck();
    expectBoth(kittyFrame(h));

    const original = entry.message.nestedCalls;
    entry.message.nestedCalls = structuredClone(original);
    await recheck();
    const replaced = kittyFrame(h);
    expect(replaced.images).toHaveLength(0);
    expect(replaced.text).not.toMatch(/END-MARK|PRODUCER RESULT DETAIL/);

    entry.message.nestedCalls = original;
    await recheck();
    const restored = kittyFrame(h);
    expect(restored.images).toHaveLength(0);
    expect(restored.text).not.toMatch(/END-MARK|PRODUCER RESULT DETAIL/);
  } finally { setCapabilities(caps); }
});

it.each([
  {count: 1, size: 600_000, entries: 0},
  {count: 12, size: 50_000, entries: 0},
  {count: 1, size: 16, entries: 50_000},
])("does not require another copy of native inputs ($count × $size characters, $entries result entries)", async ({count, size, entries}) => {
  const store: ExtensionFactory = pi => pi.registerTool({
    name: "fixture_store", label: "Store", description: "Store text", exposure: "codemode",
    parameters: {type: "object", properties: {data: {type: "string"}, index: {type: "number"}}},
    execute: async (_id, args) => ({content: [text("Stored")], details: {index: args.index, list: Array(entries).fill(0)}}),
    renderCall: args => new Text("REQUEST " + String(args.data).length, 0, 0),
    renderResult: result => {
      const {index, list} = result.details as {index: number; list: number[]};
      return new Text("RECEIPT " + index + "/" + list.length, 0, 0);
    },
  });
  const h = await savedCodeFixture({codeLayout: "flat", code: true, showCodeSections: false, groupingStyle: "none",
    extraTools: ["fixture_store"], beforeProduct: [store]});
  const script = `for (let index = 0; index < ${count}; index++) await tools.fixture_store({index, data: "x".repeat(${size})});`;
  await runCode(h, declaration("call", "codemode", {code: script}));
  h.mode.setToolsExpanded(true);
  const screen = h.render();
  expect(screen.match(/REQUEST \d+/g)).toEqual(Array(count).fill("REQUEST " + size));
  expect(screen.match(/RECEIPT \d+\/\d+/g)).toEqual(Array.from({length: count}, (_, i) => "RECEIPT " + i + "/" + entries));
});

it.each([true, false])("rechecks a restored patch after missing arguments (accounted: %s)", async accounted => {
  const h = await patchFixture([patchCall("exact")]);
  await runCode(h, declaration("call"));
  expect(h.render()).toContain("NATIVE PATCH RESULT: PRODUCER RESULT DETAIL");

  const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult" &&
    row.message.toolCallId === "call");
  if (entry?.type !== "message" || entry.message.role !== "toolResult" || !entry.message.nestedCalls)
    throw new Error("Expected a recorded request");
  const leaf = h.manager.getLeafId();
  const recheck = () => h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const recorded = entry.message.nestedCalls;
  const {arguments: request, ...rest} = recorded.calls[0]!;
  expect(request).toEqual({input: patchInput});

  entry.message.nestedCalls = {complete: false, calls: [accounted ? {...rest, argumentsBytes: 5000} : rest]};
  await recheck();
  expect(h.render()).toContain("Reported input:");
  expect(h.render()).not.toContain("NATIVE PATCH RESULT");
  entry.message.nestedCalls = recorded;
  await recheck();
  expect(h.render()).toContain("NATIVE PATCH REQUEST");
  expect(h.render().includes("NATIVE PATCH RESULT")).toBe(accounted);
});

it("keeps a live patch after a large sibling, without restoring the omitted request on replay", async () => {
  const h = await patchFixture([patchCall("near-limit")], [], false, ["fixture_large"]);
  await runCode(h, declaration("call"), true);
  openItems(h, "▸ Ran code", "▸ Edit", "▸ fixture_large");
  const live = h.render();
  expect(live).toContain("-old value");
  expect(live).toContain("+new value");
  expect(live).toContain("END-MARK");
  expect(live).toContain("NATIVE PATCH RESULT: PRODUCER RESULT DETAIL");
  expect(live).toContain("Large reply");
  expect(live).toContain("End of reply");
  expect(live).not.toMatch(/NATIVE LARGE RESULT|Reported input:/);

  const leaf = h.manager.getLeafId();
  for (let i = 0; i < 2; i++) {
    await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
    expect(h.render()).toContain("NATIVE PATCH RESULT: PRODUCER RESULT DETAIL");
  }

  h.draw();
  openItems(h, "▸ Ran code", "▸ Edited file");
  expect(h.render()).toContain("Reported input:");
  expect(h.render()).not.toMatch(/NATIVE PATCH|PRODUCER RESULT DETAIL/);
});

it.each([false, true])("keeps a linked saved preview when native and generic child displays fail (recheck: %s)", async recheck => {
  const nativeRender = ToolExecutionComponent.prototype.render;
  let reject = !recheck;
  const attempts = vi.fn(() => { throw new Error("unavailable child display"); });
  const spy = vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function (this: ToolExecutionComponent, width) {
    return reject && Reflect.get(this, "toolName") === "apply_patch" ? attempts() : nativeRender.call(this, width);
  });
  try {
    const h = await patchFixture([patchCall("exact")], []);
    await runCode(h, declaration("call"), true);
    openItems(h, "▸ Ran code", "▸ Edit", "▸ Script output");
    if (recheck) {
      expect(h.render()).toContain("NATIVE PATCH RESULT");
      const entry = h.manager.getBranch().find(row => row.type === "message" && row.message.role === "toolResult");
      if (entry?.type !== "message" || entry.message.role !== "toolResult") throw Error("Expected a saved result");
      const details = entry.message.details as {traces: {error?: string}[]};
      details.traces[0]!.error = "NEW DIAGNOSTIC";
      const leaf = h.manager.getLeafId();
      await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
      expect(h.render()).not.toContain("NEW DIAGNOSTIC");
      reject = true;
      h.mode.chatContainer.invalidate();
    }
    const visible = h.render();
    expect(visible).toContain("Requested changes");
    expect(visible).toContain("Saved preview");
    expect(visible).toContain("PATCH RECEIPT");
    if (recheck) expect(visible).toContain("NEW DIAGNOSTIC");
    expect(visible).toContain("INDEPENDENT SCRIPT OUTPUT");
    expect(visible).not.toMatch(/PRODUCER RESULT DETAIL|MIXED EXEC BODY/);
    const failedPaints = attempts.mock.calls.length;
    expect(failedPaints).toBeGreaterThan(0);
    expect(h.render()).toContain("PATCH RECEIPT");
    expect(attempts).toHaveBeenCalledTimes(failedPaints);
  } finally {
    spy.mockRestore();
  }
});

const toolViews = process.env["PI_TOOL_VIEWS_SOURCE"];
const requestRenderers = toolViews ? ["standalone", "views first", "views last"] : ["standalone"];
it.each(requestRenderers)("groups direct and resumed web calls without replaying earlier results (%s)", async order => {
  const views = order === "standalone" ? undefined : await observeToolViews(toolViews!);
  const install = views?.install;
  const section = (key: string) => ({type: "array" as const, items: {type: "object" as const,
    properties: {[key]: {type: "string" as const}}, required: [key]}});
  const web = {name: "web_run", description: "Search and browse the web", parameters: {type: "object" as const,
    properties: {search_query: section("q"), open: section("ref_id")}}};
  const execute = vi.fn(() => { throw new Error("Reopening must not execute a tool"); });
  const register: ExtensionFactory = pi => pi.registerTool<typeof web.parameters>({...web, label: web.name, execute});
  const h = await savedCodeFixture({codeLayout: "flat", groupingStyle: "related", showCodeSections: false,
    extraTools: ["web_run", "exec", "wait"],
    beforeProduct: [fixtureTool(), fixtureTool("wait"), register, ...(install && order === "views first" ? [install] : [])],
    afterProduct: install && order === "views last" ? [install] : []});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [web]});
  const search = {search_query: [{q: "repeat"}]};
  const direct = (id: string, args: typeof search | {future: boolean}) => {
    h.manager.appendMessage({...declaration(id), content: [{type: "toolCall", id, name: web.name, arguments: args}]});
    h.manager.appendMessage({role: "toolResult", toolName: web.name, toolCallId: id, timestamp: 2,
      isError: false, content: [text("DIRECT " + id)]});
  };
  direct("first", search);
  const traces = [];
  const resumed = {...search, open: [{ref_id: "page"}]};
  for (const name of ["exec", "wait"]) {
    h.manager.appendMessage(declaration(name, name, name === "exec" ? {code} : {cell_id: "cell"}));
    const id = name + "/1";
    const args = name === "exec" ? search : resumed;
    traces.push({id: "trace-" + name, name: "web__run", status: "done", nativeCallIds: [id],
      result: {content: [text("BODY " + name)]}});
    h.manager.appendMessage({...receipt(name, name), content: [text("Information")],
      details: {codeMode: true, cellId: "cell", status: name === "exec" ? "yielded" : "result", statusPrefix: true,
        traces: [...traces]}, nestedCalls: {complete: true, calls: [{id, name: web.name, arguments: args, status: "ok"}]}});
  }
  direct("unknown", {future: true});
  direct("after", search);
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: h.manager.getLeafId()});
  h.draw();
  expect(h.render()).toContain("Browsed the web · at least 4 searches, 1 page open");
  expect(h.render()).not.toMatch(/BODY (exec|wait)|DIRECT/);
  h.mode.setToolsExpanded(true);
  expect(h.render().match(/BODY (exec|wait)/g)).toEqual(["BODY exec", "BODY wait"]);
  expect(h.render()).toContain("1 search, 1 page open");
  if (views) {
    views.expectRequest("exec/1", web.name, search);
    views.expectRequest("wait/1", web.name, resumed);
    expect(views.results.has("exec/1")).toBe(false);
    expect(views.results.has("wait/1")).toBe(false);
  }
  Reflect.deleteProperty(resumed, "search_query");
  resumed.search_query = search.search_query;
  h.mode.chatContainer.invalidate();
  expect(h.render()).toContain("1 page open, 1 search");
  traces[1]!.result.content[0]!.text = "REVISED";
  h.mode.chatContainer.invalidate();
  expect(h.render().match(/BODY exec|BODY wait|REVISED/g)).toEqual(["BODY exec", "REVISED"]);
  expect(execute).not.toHaveBeenCalled();
});

it.each(["items", "flat"] as const)("rejects a live child result wider than its delivery (%s)", async codeLayout => {
  const rendered = vi.fn();
  const register: ExtensionFactory = pi => {
    pi.registerTool({
      name: "write_stdin", label: "Session", description: "Check a session",
      parameters: {type: "object", properties: {session_id: {type: "integer"}, chars: {type: "string"}}, required: ["session_id"]},
      async execute(_id, {session_id}) {
        if (typeof session_id !== "number") throw new Error("Expected a session number");
        return {content: [text("REPORT " + session_id)], details: {session_id, output: ""},
          structuredContent: session_id === 33 ? {session_id, failure_message: "gone"} : {session_id, output: "different"}};
      },
      renderResult(result) {
        rendered(result);
        return new Text("SELECTED " + result.content.map(block => block.type === "text" ? block.text : "").join(""), 0, 0);
      },
    });
    pi.registerTool({
      name: "exec", label: "Execute", description: "Execute code",
      parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
      async execute(_id, _args, _signal, _update, ctx) {
        const traces = [];
        for (const session_id of [31, 32, 33]) {
          const {toolCall, result} = await ctx.executeTool("write_stdin", {session_id});
          traces.push({id: toolCall.id, name: toolCall.name, status: "done", nativeCallIds: [toolCall.id],
            result: session_id === 32 ? {content: result.content, details: result.details} : result});
        }
        return {content: [text("SCRIPT")], details: {codeMode: true, status: "result", cellId: "cell", statusPrefix: false, traces}};
      },
      renderCall: () => new Text("EXEC", 0, 0),
      renderResult: () => new Text("ORIGINAL", 0, 0),
    });
  };
  const h = await savedCodeFixture({codeLayout, groupingStyle: "none", extraTools: ["exec", "write_stdin"], beforeProduct: [register]});
  await runCode(h, declaration("call"));
  const live = h.render();
  expect(live).toMatch(/Checked output[\s\S]*SELECTED REPORT 31[\s\S]*No new output[\s\S]*REPORT 32/);
  expect(live).not.toContain("SELECTED REPORT 32");
  expect(live).toContain("Output check failed");
  if (codeLayout === "items") expect(live).toContain("3 output checks — 1 child failed");
  expect(rendered).toHaveBeenCalledWith(expect.objectContaining({details: {session_id: 31, output: ""},
    structuredContent: {session_id: 31, output: "different"}}));

  h.draw();
  h.mode.setToolsExpanded(true);
  expect(h.render()).toMatch(/Checked output[\s\S]*REPORT 31[\s\S]*No new output[\s\S]*REPORT 32/);
  expect(h.render()).not.toContain("SELECTED REPORT 32");
  expect(h.render()).toContain("Output check failed");
  if (codeLayout === "items") expect(h.render()).toContain("3 output checks — 1 child failed");
});

it("attributes a saved poll to its recorded request and reconciles only intact replies", async () => {
  const name = "write_stdin", args = {session_id: 73};
  const parameters = {type: "object" as const, properties: {session_id: {type: "integer" as const}, chars: {type: "string" as const}},
    required: ["session_id"]};
  const renderResult = vi.fn(() => new Text("UNEXPECTED RESULT", 0, 0));
  const poll: ExtensionFactory = pi => pi.registerTool<typeof parameters>({
    name, label: name, description: "Shell", parameters,
    async execute() { throw new Error("Unexpected dispatch"); },
    renderCall(_args, _theme, context) { return new Text(context.isError ? "CALL FAILED" : "CALL OK", 0, 0); },
    renderResult,
  });
  const h = await savedCodeFixture({groupingStyle: "none", extraTools: ["exec", name], beforeProduct: [fixtureTool(), poll]});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: [{name, description: "Shell", parameters}]});
  h.manager.appendMessage(declaration("call"));

  const empty = {output: "", sessionId: 73};
  const clipped = {trace_truncated: true, failure_message: "unknown session", output: "", wall_time_seconds: 1, exit_code: 19};
  const reports = [
    {label: "No new output", result: {structuredContent: empty}},
    {label: "Checked output", input: args, result: {details: empty, structuredContent: {output: "other"}}},
    {label: "Checked output", input: args, result: {details: empty, structuredContent: {session_id: 74}}},
    {label: "Checked output", input: {session_id: 74}, result: {details: empty}},
    {label: "Checked output", preview: true, result: {details: empty}},
    {label: "Output check failed", preview: true, result: {details: {...empty, failure_message: "gone", wall_time_seconds: 1, exit_code: 1}}},
    {label: "Checked output", preview: true, result: {details: {session_id: 74, failureMessage: "foreign"}}},
    {label: "Output check failed", result: {details: empty, structuredContent: {failureMessage: "unavailable"}}},
    {label: "Received output", result: {details: {output: "new", exit_code: 11, wall_time_seconds: 1}, structuredContent: {output: null}}},
    {label: "Output check failed", error: "returned an error", result: {isError: true, details: {output: "", wall_time_seconds: 1, exit_code: 7}}},
    {label: "Output check failed", error: "failed after an update", result: {details: {output: "", wall_time_seconds: 1, exit_code: 32}}},
    {label: "Checked output", result: {details: clipped, structuredContent: empty}},
    {label: "Output check failed", result: {details: {...empty, failureMessage: "gone"}, structuredContent: clipped}},
  ];
  const calls = reports.map(({error}, i) => ({id: "call/" + i, name, status: error ? "error" as const : "ok" as const, arguments: args}));
  const traces = reports.map(({label: _, result, ...fields}, i) => ({id: "trace-" + i, name, status: fields.error ? "error" : "done",
    nativeCallIds: [calls[i]!.id], ...fields, result: {content: [text("SAVED")], ...result}}));
  const saved = receipt();
  h.manager.appendMessage({...saved, details: {...saved.details, traces}, nestedCalls: {complete: true, calls}});
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: h.manager.getLeafId()});
  h.draw();
  h.mode.setToolsExpanded(true);
  const labels = reports.map(report => report.label);
  expect(h.render().match(/No new output|Received output|Checked output|Output check failed/g)).toEqual(labels);
  expect(h.render()).toContain("13 output checks — 5 children failed");
  expect(h.render().match(/CALL (?:FAILED|OK)/g)).toEqual(labels.map(label =>
    label === "Output check failed" ? "CALL FAILED" : "CALL OK"));
  expect(renderResult).not.toHaveBeenCalled();
  expect(h.render()).toContain("Received output (exit 11)");
  expect(h.render()).toContain("Output check failed (exit 1)");
  expect(h.render()).toContain("Output check failed (exit 7)");
  expect(h.render()).not.toMatch(/exit (?:19|32)/);
});

it.each(requestRenderers)("preserves shell and compound web requests in saved rows and Code (%s)", async order => {
  const views = order === "standalone" ? undefined : await observeToolViews(toolViews!);
  const install = views?.install;
  const string = {type: "string" as const}, number = {type: "number" as const};
  const section = (properties: Record<string, typeof string | typeof number>) => ({
    type: "array" as const, items: {type: "object" as const, properties, required: Object.keys(properties)},
  });
  const tools = [
    {name: "write_stdin", description: "Interact with a shell process", parameters: {
      type: "object" as const, $defs: {data: {type: ["string", "null"]}},
      properties: {sessionId: number, session_id: string, chars: string, yield_time_ms: number,
        terminate: {type: "boolean" as const}, future: string, data: {allOf: [{$ref: "#/$defs/data"}, {type: "null"}]}}, required: ["sessionId"],
    }},
    {name: "web_run", description: "Search and browse the web", parameters: {
      type: "object" as const, properties: {search_query: section({q: string}), image_query: section({q: string}),
        open: section({ref_id: string}), click: section({ref_id: string, id: number}),
        find: section({ref_id: string, pattern: string}), response_length: {anyOf: [{type: "string" as const, const: "short"}]}},
    }},
  ];
  const execute = vi.fn(() => { throw new Error("Reopening must not execute a tool"); });
  const original = vi.fn((name: string) => new Text("ORIGINAL " + name, 0, 0));
  const register: ExtensionFactory = pi => {
    for (const tool of tools) pi.registerTool<typeof tool.parameters>({...tool, label: tool.name, execute,
      renderCall: () => original(tool.name)});
  };
  const h = await savedCodeFixture({groupingStyle: "none", extraTools: ["exec", "write_stdin", "web_run"],
    beforeProduct: [fixtureTool(), register, ...(install && order === "views first" ? [install] : [])],
    afterProduct: install && order === "views last" ? [install] : []});
  h.manager.appendMessage({role: "system", content: "", timestamp: 0, toolsAdded: tools});
  const direct = [
    ["write_stdin", {sessionId: 73, chars: ""}],
    ["web_run", {search_query: [{q: "visible"}], video_query: [{q: "other value"}]}],
  ] as const;
  for (const [name, args] of direct) {
    h.manager.appendMessage({...declaration(name), content: [{type: "toolCall", name, id: name, arguments: args}]});
    h.manager.appendMessage({role: "toolResult", toolName: name, toolCallId: name, timestamp: 2,
      isError: false, content: [text("DIRECT " + name)]});
  }
  h.manager.appendMessage(declaration("call"));
  const saved = receipt();
  const calls = [
    {id: "call/1", name: "write_stdin", status: "ok" as const, arguments: {sessionId: 73, terminate: true}},
    {id: "call/2", name: "web_run", status: "ok" as const, arguments: {
      search_query: [{q: "shared term"}], image_query: [{q: "shared term"}], response_length: "short"}},
    {id: "call/3", name: "write_stdin", status: "ok" as const, arguments: {sessionId: 73, session_id: null, chars: ""}},
  ];
  const traces = calls.map(({name, id, arguments: input}) => ({id: "trace-" + id, name: name === "web_run" ? "web__run" : name,
    status: "done", nativeCallIds: [id], input,
    result: id === "call/3" ? {content: [text("EMPTY RECEIPT")], details: {output: "", session_id: 73}}
      : {content: [text("SAVED " + name)]}}));
  h.manager.appendMessage({...saved, details: {...saved.details, traces}, nestedCalls: {complete: true, calls}});
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: h.manager.getLeafId()});
  h.draw();
  const folded = h.render();
  expect(folded).toContain("Checked output");
  expect(folded).toContain('other input + 1 search "visible"');
  expect(folded).toMatch(/Ran code.*1 stop request, 1 web request, 1 output check/);
  expect(folded).not.toMatch(/shared term|other value|73|ORIGINAL|DIRECT|SAVED/);

  h.mode.setToolsExpanded(true);
  const expanded = h.render();
  expect(expanded).toContain("Requested stop");
  expect(expanded).toContain("No new output");
  expect(expanded).toContain("1 search, 1 image search");
  for (const name of ["write_stdin", "web_run"]) {
    expect(expanded.split("SAVED " + name)).toHaveLength(2);
    expect(expanded.split("DIRECT " + name)).toHaveLength(2);
  }
  if (views) {
    for (const {id, name, arguments: args} of calls) {
      views.expectRequest(id, name, args);
      expect(views.results.has(id)).toBe(false);
    }
    for (const [name, args] of direct) {
      views.expectRequest(name, name, args);
      expect(views.results.get(name)).toMatchObject({name, result: {content: [text("DIRECT " + name)]}});
    }
    expect(original).not.toHaveBeenCalled();
  } else {
    expect(expanded).toContain("ORIGINAL write_stdin");
    expect(expanded).toContain("ORIGINAL web_run");
  }
  expect(execute).not.toHaveBeenCalled();
});

it.skipIf(!toolViews).each([
  ["items", true], ["flat", true], ["items", false], ["flat", false],
] as const)("renders a saved patch request with Tool Views in %s (saved result: %s)", async (codeLayout, recordedResult) => {
  const {install, expectRequest, results, expectCallOnce} = await observeToolViews(toolViews!);
  const execute = vi.fn(() => { throw new Error("Reopening must not execute the patch"); });
  const renderResult = vi.fn(() => new Text("ORIGINAL RESULT RENDERER", 0, 0));
  const parameters = {type: "object" as const, properties: {input: {type: "string" as const, description: "Codex-style apply_patch text"}}, required: ["input"]};
  const nativePatch: ExtensionFactory = pi => { pi.registerTool({
    name: "apply_patch", label: "Patch", description: "Patch files", parameters, execute, renderResult,
  }); };
  const h = await savedCodeFixture({codeLayout, extraTools: ["exec", "apply_patch"], beforeProduct: [fixtureTool(), nativePatch, install]});
  await writeFile(join(h.directory, "example.txt"), "UNRELATED CURRENT FILE\n");
  h.manager.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "apply_patch", description: "Patch files", parameters}]});
  h.manager.appendMessage(declaration("call"));
  const saved = receipt();
  h.manager.appendMessage({...saved,
    details: {...saved.details, traces: [
      {id: "patch", name: "apply_patch", status: "done", nativeCallIds: ["call/1"],
        ...(recordedResult ? {result: {content: [text("PATCH RECEIPT")]}} : {})},
    ]},
    nestedCalls: {complete: true, calls: [{id: "call/1", name: "apply_patch", status: "ok", arguments: {input: patchInput}}]},
  });
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: h.manager.getLeafId()});
  h.draw();
  expect(h.render()).not.toMatch(/old value|new value|PATCH RECEIPT/);
  h.mode.setToolsExpanded(true);
  const rendered = h.render();
  expectRequest("call/1", "apply_patch", {input: patchInput});
  expect(results.has("call/1")).toBe(false);
  expectCallOnce("call/1", rendered);
  expect(rendered.match(/old value/g)).toHaveLength(1);
  expect(rendered.match(/new value/g)).toHaveLength(1);
  expect(rendered.match(/PATCH RECEIPT/g) ?? []).toHaveLength(recordedResult ? 1 : 0);
  expect(rendered).not.toContain("UNRELATED CURRENT FILE");
  expect(renderResult).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it.skipIf(!toolViews).each([
  ["exec", true], ["exec", false], ["codemode", true], ["codemode", false],
] as const)("draws the selected Tool Views patch body after folded %s (Tool Views first: %s)", async (name, first) => {
  const {install, expectRequest, results} = await observeToolViews(toolViews!);
  let patchId: string | undefined;
  const observe: ExtensionFactory = pi => {
    pi.on("tool_execution_start", event => { if (event.toolName === "apply_patch") patchId = event.toolCallId; });
  };
  const h = await patchFixture([observe, patchCall("exact"), ...(first ? [install] : [])], first ? [] : [install], name === "codemode");
  const source = 'await tools.apply_patch({input: ' + JSON.stringify(patchInput) + '}); text("INDEPENDENT SCRIPT OUTPUT");';
  await runCode(h, declaration("call", name, {code: source}), true);
  expect(h.render()).not.toMatch(/old value|new value|PATCH RECEIPT|INDEPENDENT SCRIPT OUTPUT/);
  openItems(h, "▸ Ran code", "▸ Edit");
  await vi.waitFor(() => {
    const rendered = h.render();
    expect(rendered.match(/old value/g)).toHaveLength(1);
    expect(rendered.match(/new value/g)).toHaveLength(1);
    expect(rendered).toContain("OBSERVED BEFORE");
  });
  const rendered = h.render();
  expect(patchId).toBeDefined();
  expectRequest(patchId!, "apply_patch", {input: patchInput});
  expect(results.get(patchId!)).toMatchObject({name: "apply_patch",
    result: {content: [text("PATCH RECEIPT")], details: {witness: "PRODUCER RESULT DETAIL"}}});
  expect(rendered).not.toMatch(/NATIVE PATCH REQUEST|NATIVE PATCH RESULT|MIXED EXEC BODY/);
  expect(rendered).not.toContain("INDEPENDENT SCRIPT OUTPUT");
  openItems(h, "▸ Script output");
  expect(h.render().match(/INDEPENDENT SCRIPT OUTPUT/g)).toHaveLength(1);
});

it.skipIf(!toolViews).each([true, false])("keeps actual Tool Views slots and avoids synthetic tool dispatch (Tool Views first: %s)", async installFirst => {
  const {install, resolved, expectRequest, results, expectCallOnce} = await observeToolViews(toolViews!);
  const callbacks = {call: vi.fn(), result: vi.fn()};
  const h = await savedCodeFixture({extraTools: ["exec"], beforeProduct: [fixtureTool("exec", callbacks), ...(installFirst ? [install] : [])],
    afterProduct: installFirst ? [] : [install]});
  h.manager.appendMessage(declaration("call"));
  h.manager.appendMessage(receipt());
  await h.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: h.manager.getLeafId()});
  h.draw();
  expect(h.render()).not.toMatch(/INDEPENDENT SCRIPT PRINT|SAVED CHILD ONLY|CAUGHT CHILD FAILURE/);
  h.mode.setToolsExpanded(true);
  const rendered = h.render();
  expectRequest("call", "exec", {code});
  expectRequest("call/2", "fixture_fail", {});
  expect(results.has("call/2")).toBe(false);
  expectCallOnce("call", rendered);
  expectCallOnce("call/2", rendered);
  expect(callbacks.call).not.toHaveBeenCalled();
  expect(callbacks.result).not.toHaveBeenCalled();
  expect(rendered.match(/INDEPENDENT SCRIPT PRINT/g)).toHaveLength(1);
  expect(rendered.match(/SAVED CHILD ONLY/g)).toHaveLength(1);
  expect(rendered.match(/CAUGHT CHILD FAILURE/g)).toHaveLength(1);
  expect(rendered.indexOf("SAVED CHILD ONLY")).toBeLessThan(rendered.indexOf("CAUGHT CHILD FAILURE"));
  expect(rendered.indexOf("CAUGHT CHILD FAILURE")).toBeLessThan(rendered.indexOf("INDEPENDENT SCRIPT PRINT"));
  // Only fixture_fail has a retained request. The other child and Script output use text/media.
  expect(resolved).toEqual(new Set(["exec", "fixture_fail"]));
});

type CodeMountCase = "unique" | "duplicate at message_start" | "different card at message_start" | "duplicate at turn_end";

it.each<CodeMountCase>(["unique", "duplicate at message_start", "different card at message_start", "duplicate at turn_end"])
("pre-paint Code mount currency: %s", async scenario => {
  let h: HostFixture;
  let undo: (() => void) | undefined;
  let seenAtRead: {slots: number; expectedPresent: boolean}|undefined;
  const events: string[] = [];
  const duringSettlement: string[] = [];
  let inTurnEnd = false;
  const lookup = (card: Component) => card instanceof ToolExecutionComponent && Reflect.get(card, "toolCallId") === "call";
  const mounted = (phase: "message_start" | "turn_end") => {
    const children = h.mode.chatContainer.children;
    const expected = children.find(lookup);
    if (!expected) throw new Error("Pi did not mount the result before "+phase);
    const replace = scenario === "different card at message_start";
    const slot = replace ? children.indexOf(expected) : children.findIndex(child => child !== expected && !lookup(child));
    if (slot < 0) throw new Error("Missing fixture slot");
    const old = children[slot]!;
    const other = new ToolExecutionComponent("exec", "call", {code}, {outputPad: 0}, undefined,
      {requestRender() {}} as never, h.directory);
    children[slot] = other;
    seenAtRead = { slots: children.filter(lookup).length, expectedPresent: children.includes(expected) };
    undo = () => { children[slot] = old; undo = undefined; };
  };
  const before: ExtensionFactory = pi => {
    pi.registerToolRenderer((name, next) => {
      if (inTurnEnd && (name === "fixture_kept" || name === "fixture_changed")) duringSettlement.push(name);
      return next();
    });
    pi.on("message_start", ({message}) => {
      if (message.role !== "toolResult" || message.toolName !== "exec") return;
      events.push("result");
      if (scenario === "duplicate at message_start" || scenario === "different card at message_start") mounted("message_start");
    });
    pi.on("turn_end", ({toolResults}) => {
      if (!toolResults.some(message => message.role === "toolResult" && message.toolName === "exec")) return;
      events.push("settle");
      inTurnEnd = true;
      if (scenario === "duplicate at turn_end") mounted("turn_end");
    });
  };
  const after: ExtensionFactory = pi => {
    pi.on("message_start", ({message}) => {
      if (message.role === "toolResult" && message.toolName === "exec") undo?.();
    });
    pi.on("message_end", ({message}): MessageEndEventResult | undefined => {
      if (message.role === "toolResult" && message.toolName === "exec")
        return {message: {...message, content: [text("CHANGED BEFORE SAVE")]}};
    });
    pi.on("turn_end", () => { inTurnEnd = false; undo?.(); });
  };
  h = await savedCodeFixture({extraTools: ["exec", "fixture_kept", "fixture_changed"],
    beforeProduct: [replaceBeforeSaveTool, before], afterProduct: [after]});
  const paint = vi.spyOn(h.mode.chatContainer, "render");
  await runCode(h, declaration("call"), true);
  expect(paint).not.toHaveBeenCalled();
  paint.mockRestore();
  expect(events).toEqual(["result", "settle"]);
  expect(h.manager.getBranch().some(entry => entry.type === "message" && entry.message.role === "toolResult" &&
    entry.message.content.some(block => block.type === "text" && block.text === "CHANGED BEFORE SAVE"))).toBe(true);
  if (scenario !== "unique") expect(seenAtRead).toEqual(scenario === "different card at message_start"
    ? {slots: 1, expectedPresent: false} : {slots: 2, expectedPresent: true});

  if (scenario === "unique") {
    expect(duringSettlement).toEqual([]);
    openItems(h, "▸ Ran code", "▸ Script output", "▸ fixture_kept");
    const frame = h.render();
    expect(frame).toContain("CHANGED BEFORE SAVE");
    expect(frame).toContain("SELECTED RESULT fixture_kept");
  } else {
    expect(duringSettlement, "must not offer retained child renderers when the original parent is unproved").toEqual([]);
    const frame = h.render();
    expect(frame).not.toMatch(/Ran code ·|Script output|CHANGED BEFORE SAVE/);
  }
});

it("counts two refusals after toolcall_end without treating the length-limited input as dispatched", async () => {
  const execute = vi.fn(async () => ({content: [text("EXECUTED")], details: {}}));
  const name = "exec_command";
  const register: ExtensionFactory = pi => pi.registerTool({name, label: name, description: "Run",
    parameters: {type: "object", properties: {cmd: {type: "string"}}, required: ["cmd"]}, execute});
  const h = await savedCodeFixture({groupingStyle: "related", extraTools: [name], beforeProduct: [register]});
  const content = ["a", "b"].map(id => declaration(id, name, {cmd: "echo refused " + id}).content[0]!);
  const starts: string[] = [];
  const unsubscribe = h.owner.session.subscribe(event => {
    if (event.type === "tool_execution_start") starts.push(event.toolCallId);
  });
  try { await runCode(h, {...declaration("a"), stopReason: "length", content}, true); }
  finally { unsubscribe(); }
  expect(execute).not.toHaveBeenCalled();
  expect(starts.sort()).toEqual(["a", "b"]);
  for (const replay of [false, true]) {
    if (replay) h.draw();
    const frame = h.render();
    expect(frame).toMatch(/2 commands.*2 failed/);
    expect(frame).not.toContain("echo refused");
  }
});
