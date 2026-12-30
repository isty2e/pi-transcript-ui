import { expect, it, vi } from "vitest";
import { AssistantMessageComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, GROUP_BRIDGE } from "../../src/adjacent-runs.js";
import { observeInsertion, observeMessages } from "../../src/transcript/messages.js";
import { CallBatch } from "../../src/transcript/observation.js";
import { bindRestore, compacted, contentChanged, noteCopy, noteReply, restorable, restore, sameAction, takeContentTransfer }
  from "../../src/transcript/pointer/compaction.js";
import { attachTranscriptPresentation } from "../../src/wiring.js";
import { resolveAppearance } from "../../src/transcript-appearance.js";
import { fullscreenInput } from "../fixtures/native-fullscreen.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

type AssistantMessage = Parameters<AssistantMessageComponent["updateContent"]>[0];
const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage =>
  ({ role: "assistant", content, stopReason, timestamp: 1, api: "openai-codex-responses", provider: "openai-codex",
    model: "fixture", usage: usage() });
const text = (text: string) => ({ type: "text" as const, text });
const call = (id: string, path: string) => ({ type: "toolCall" as const, id, name: "read", arguments: { path } });
const visible = (lines: readonly string[]) => lines.map(stripTerminalSequences).map(line => line.trimEnd()).filter(line => line.trim());
const theme = { bold: (value: string) => value, fg: (_kind: string, value: string) => value };

it("styles restored messages without changing individual tool rows or disclosure", async () => {
  const f = await compactionFixture({ product: false, extraTools: ["read"] });
  const prompt = "A wide prompt with a long continuation and 한국어 to exercise the line layout.";
  f.manager.appendMessage({ role: "user", timestamp: 0, content: [text(prompt)] });
  f.manager.appendMessage(assistant([text("The first response."), call("a", "first.txt")], "toolUse"));
  f.manager.appendMessage({ role: "toolResult", toolCallId: "a", toolName: "read", content: [text("first")], isError: false, timestamp: 2 });
  f.manager.appendMessage(assistant([call("b", "second.txt")], "toolUse"));
  f.manager.appendMessage({ role: "toolResult", toolCallId: "b", toolName: "read", content: [text("second")], isError: false, timestamp: 3 });
  f.draw();

  const chat = f.mode.chatContainer, width = 37;
  const original = JSON.stringify(f.manager.getEntries());
  const user = chat.children.find(child => child instanceof UserMessageComponent)!;
  const source = [...chat.children];
  const userBefore = user.render(width);
  const gapBeforeReply = () => {
    const lines = chat.render(width).map(stripTerminalSequences);
    const reply = lines.findIndex(line => line.includes("The first response."));
    let firstBlank = reply;
    while (firstBlank > 0 && !lines[firstBlank - 1]!.trim()) firstBlank--;
    return reply - firstBlank;
  };
  const classicGap = gapBeforeReply();
  const getTheme = () => f.owner.session.extensionRunner.getUIContext().theme;
  const appearance = attachTranscriptPresentation(f.mode.ui, { getTheme, requestRender() {},
    appearance: resolveAppearance({messageAppearance: "codex", toolRowStyle: "pi"}) });
  try {
    const group = appearance.targets()[0]!;
    expect(group.kind).toBe("group");
    const isGroupHeading = (line: string) => /^(?:[•▸▾] | {2})Read \(2 calls/.test(line);
    const groupHeading = () => visible(chat.render(width)).find(isGroupHeading);
    const foldedHeading = groupHeading();
    expect(foldedHeading).toMatch(/^• Read \(2 calls/);
    group.setExpanded(true);
    expect(groupHeading()).toBe(foldedHeading);
    const toolRows = () => chat.children.filter(child => !(child instanceof UserMessageComponent) &&
      !(child instanceof AssistantMessageComponent)).flatMap(child => child.render(width));
    const before = toolRows();
    const individualRows = (lines: readonly string[]) =>
      lines.filter(line => !isGroupHeading(stripTerminalSequences(line)));
    const background = getTheme().getBgAnsi("userMessageBg");
    const subtle = getTheme().getBgAnsi("toolPendingBg");
    expect(background.length).toBeGreaterThan(0);
    expect(userBefore.some(line => line.includes(background))).toBe(true);
    expect(user.render(width).every(line => line.includes(subtle) && visibleWidth(line) === width)).toBe(true);
    expect(user.render(width).flatMap(line => line.match(/\x1b\]133;[ABC]\x07/g) ?? []))
      .toEqual(userBefore.flatMap(line => line.match(/\x1b\]133;[ABC]\x07/g) ?? []));

    const userLines = visible(user.render(width));
    expect(gapBeforeReply()).toBe(classicGap);
    expect(userLines[0]).toMatch(/^› A wide prompt/);
    expect(userLines.slice(1).every(line => /^ {2}\S/.test(line))).toBe(true);
    expect(visible(chat.render(width)).filter(line => line.startsWith("• ") && !isGroupHeading(line))).toEqual(["• The first response."]);
    expect(chat.render(width).every(line => visibleWidth(line) <= width)).toBe(true);
    expect(chat.children).toEqual(source);

    appearance.setAppearance(resolveAppearance({messageAppearance: "claude", toolRowStyle: "pi"}));
    expect(gapBeforeReply()).toBe(classicGap - 1);
    expect(user.render(width).every(line => line.includes(subtle) && stripTerminalSequences(line).trim())).toBe(true);
    expect(user.render(width).flatMap(line => line.match(/\x1b\]133;[ABC]\x07/g) ?? []))
      .toEqual(userBefore.flatMap(line => line.match(/\x1b\]133;[ABC]\x07/g) ?? []));
    expect(visible(user.render(width))[0]).toMatch(/^❯ A wide prompt/);
    expect(visible(chat.render(width))).toContain("⏺ The first response.");
    const claude = toolRows();
    expect(visible(claude)).toEqual(visible(before).map(line => isGroupHeading(line) ? line.replace(/^• /, "  ") : line));
    expect(individualRows(claude)).toEqual(individualRows(before));
    expect(appearance.targets()[0]).toBe(group);
    expect(group.expanded).toBe(true);

    appearance.setAppearance(resolveAppearance());
    expect(user.render(width)).toEqual(userBefore);
    expect(groupHeading()).toBe(foldedHeading!.replace(/^• /, "▾ "));
    expect(individualRows(toolRows())).toEqual(individualRows(before));
    expect(appearance.targets()[0]).toBe(group);
    expect(group.expanded).toBe(true);
    expect(JSON.stringify(f.manager.getEntries())).toBe(original);
  } finally { appearance(); }
});

it("uses compact outer spacing in Codex-like without removing renderer blank lines or controls", () => {
  initTheme("dark");
  const { root, chat } = nativeTranscript();
  const tool = nativeTool({
    name: "fixture", id: "1", args: {},
    definition: { renderCall: () => new Text("CALL", 0, 0),
      renderResult: () => new Text("FIRST\n\nLAST", 0, 0) },
  });
  const width = 72;
  tool.updateResult({ content: [{type: "text", text: "receipt"}], isError: false }, false);
  tool.setExpanded(true);
  chat.addChild(tool);
  const nativeBody = tool.render(width);
  const look = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender() {},
    appearance: resolveAppearance({messageAppearance: "codex"}) });
  const rows = () => chat.render(width);
  const click = (lines: readonly string[], y: number, x: number) => chat.handleMouse({
    type: "click", button: "left", x, y, width, height: lines.length,
    screenX: x, screenY: y, shift: false, alt: false, ctrl: false,
  });
  try {
    const expanded = rows();
    expect(stripTerminalSequences(expanded[1]!)).toMatch(/^• fixture\b/);
    expect(expanded.slice(2)).toEqual(nativeBody.slice(1));
    const output = expanded.findIndex(line => stripTerminalSequences(line).includes("LAST"));
    expect(output).toBeGreaterThan(1);
    click(expanded, output, stripTerminalSequences(expanded[output]!).indexOf("LAST"));
    const folded = rows();
    expect(folded).toEqual(expanded.slice(0, 2));
    click(folded, 1, 0);
    look.setAppearance(resolveAppearance({messageAppearance: "claude", toolRowStyle: "codex"}));
    expect(rows().slice(2)).toEqual(nativeBody);

    look.setAppearance(resolveAppearance({messageAppearance: "claude", toolRowStyle: "codex",
      blockSpacing: "compact", toolOutputSpacing: "inline"}));
    const compact = rows();
    expect(compact[0]).toMatch(/^• fixture\b/);
    expect(compact.slice(1)).toEqual(nativeBody.slice(1));
    expect(click(compact, 0, 0)?.handled).toBe(true);
    expect(rows()).toEqual(compact.slice(0, 1));
  } finally { look(); }
});

it("fits native streaming messages and routes the thinking control after padding changes", async () => {
  const f = await compactionFixture({ product: false });
  const look = attachTranscriptPresentation(f.mode.ui, { getTheme: () => theme, requestRender() {}, appearance: resolveAppearance({messageAppearance: "claude"}) });
  const chat = f.mode.chatContainer;
  try {
    const thought = { type: "thinking" as const, thinking: "Native details" };
    const paragraph = text("01234567890123456789012345");
    await f.mode.handleEvent({ type: "message_start", message: assistant([paragraph, thought, text("Live draft")]) });
    const live = f.mode.streamingComponent;
    expect(live).toBeInstanceOf(AssistantMessageComponent);
    if (!(live instanceof AssistantMessageComponent)) throw new Error("No native assistant on the stream");
    live.setHideThinkingBlock(true);
    live.setOutputPad(1);

    const delta = " with a long line and 한국어 in the same native component.";
    const updated = assistant([paragraph, thought, text("Live draft" + delta)]);
    await f.mode.handleEvent({ type: "message_update", message: updated,
      assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta, partial: updated } });
    expect(f.mode.streamingComponent).toBe(live);
    expect(chat.children).toContain(live);

    const width = 29;
    const unindented = AssistantMessageComponent.prototype.render.call(live, width);
    const lines = chat.render(width);
    const y = lines.findIndex(line => stripTerminalSequences(line).includes("Thinking"));
    expect(y).toBeGreaterThan(unindented.findIndex(line => stripTerminalSequences(line).includes("Thinking")));
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
    expect(visible(lines).join(" ")).toContain("한국어");
    expect(chat.handleMouse({ type: "click", button: "left", x: 5, y, width, height: lines.length,
      screenX: 5, screenY: y, shift: false, alt: false, ctrl: false })?.handled).toBe(true);
    expect(visible(chat.render(width))).toContainEqual(expect.stringContaining("Native details"));

    live.updateContent(assistant([paragraph]), false);
    const nativeNarrow = AssistantMessageComponent.prototype.render.call(live, 3);
    expect(live.render(3)).toEqual(nativeNarrow);
  } finally { look(); }
});

it("separates prose from the next thinking block in every appearance and preserves disclosure", () => {
  initTheme("dark", false);
  const { root, chat } = nativeTranscript();
  const content = [text("Before reasoning"), { type: "thinking" as const, thinking: "Native reasoning" }, text("After reasoning")];
  const reply = new AssistantMessageComponent(undefined, true);
  chat.addChild(reply);
  const look = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender() {} });
  const width = 72;
  const plain = (lines: readonly string[]) => lines.map(line => stripTerminalSequences(line).trimEnd());
  const rows = () => plain(chat.render(width));
  const gap = (lines: readonly string[], before: string, after: string) => {
    const start = lines.findIndex(line => line.includes(before)), end = lines.findIndex(line => line.includes(after));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return lines.slice(start + 1, end);
  };
  const click = (lines: readonly string[], y: number) => chat.handleMouse({
    type: "click", button: "left", x: 5, y, width, height: lines.length,
    screenX: 5, screenY: y, shift: false, alt: false, ctrl: false,
  });
  try {
    for (const preset of ["pi", "codex", "claude", "pi"] as const) {
      look.setAppearance(resolveAppearance({ messageAppearance: preset }));
      for (const streaming of [true, false]) {
        reply.updateContent(assistant(content), streaming);
        const collapsed = rows();
        expect(gap(collapsed, "Before reasoning", "Thinking...")).toEqual([""]);
        expect(gap(collapsed, "Thinking...", "After reasoning")).toEqual([""]);
      }
    }

    const beforeCompact = rows();
    look.setAppearance(resolveAppearance({blockSpacing: "compact"}));
    const collapsed = rows();
    expect(beforeCompact[0]).toBe("");
    expect(collapsed).toEqual(beforeCompact.slice(1));
    const label = collapsed.findIndex(line => line.includes("Thinking..."));
    expect(click(collapsed, label - 1)?.handled).not.toBe(true);
    expect(rows()).toEqual(collapsed);
    expect(click(collapsed, label)?.handled).toBe(true);
    const expanded = rows();
    expect(gap(expanded, "Before reasoning", "Native reasoning")).toEqual([""]);
    expect(gap(expanded, "Native reasoning", "After reasoning")).toEqual([""]);

    look();
    expect(gap(rows(), "Before reasoning", "Native reasoning")).toEqual([]);
  } finally { look(); }
});

it.each(["DECORATION", ""])("separates thinking at the decorated Markdown edge (%j)", decoration => {
  initTheme("dark", false);
  const { root, chat } = nativeTranscript();
  const reply = new AssistantMessageComponent(assistant([
    text("Before reasoning"), { type: "thinking", thinking: "Native reasoning" },
  ]), true);
  chat.addChild(reply);
  const look = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender() {} });
  const render = Markdown.prototype.render;
  const wrapped = vi.spyOn(Markdown.prototype, "render").mockImplementation(function (this: Markdown, width: number) {
    const lines = render.call(this, width);
    return lines.some(line => stripTerminalSequences(line).includes("Before reasoning")) ? [...lines, decoration] : lines;
  });
  const width = 72;
  const rows = () => chat.render(width).map(line => stripTerminalSequences(line).trim());
  const click = (lines: string[], y: number) => chat.handleMouse({
    type: "click", button: "left", x: 5, y, width, height: lines.length,
    screenX: 5, screenY: y, shift: false, alt: false, ctrl: false,
  });
  try {
    const drawn = rows(), before = drawn.indexOf("Before reasoning");
    const label = drawn.findIndex(line => line.includes("Thinking..."));
    expect(before).toBeGreaterThanOrEqual(0);
    expect(drawn.slice(before + 1, label)).toEqual(decoration ? [decoration, ""] : [""]);
    expect(click(drawn, label - 1)?.handled).not.toBe(true);
    expect(click(drawn, label)?.handled).toBe(true);
    const expanded = rows();
    expect(expanded.slice(expanded.indexOf("Before reasoning") + 1, expanded.indexOf("Native reasoning")))
      .toEqual(decoration ? [decoration, ""] : [""]);
  } finally { wrapped.mockRestore(); look(); }
});

it("does not add rows for a native separator, an invisible label, or a separate reply", () => {
  initTheme("dark", false);
  const { root, chat } = nativeTranscript();
  const thought = { type: "thinking" as const, thinking: "Native reasoning" };
  const reply = new AssistantMessageComponent(assistant([text("Before reasoning"), thought]), true);
  chat.addChild(reply);
  const attachedRows = () => {
    const look = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender() {} });
    try { return chat.render(72); } finally { look(); }
  };

  const content = Reflect.get(reply, "contentContainer") as Container;
  content.children.splice(content.children.length - 1, 0, new Spacer(1));
  expect(attachedRows()).toEqual(chat.render(72));

  reply.setHiddenThinkingLabel("");
  expect(attachedRows()).toEqual(chat.render(72));

  reply.updateContent(assistant([text("Before reasoning")]), false);
  chat.addChild(new AssistantMessageComponent(assistant([thought]), true));
  expect(attachedRows()).toEqual(chat.render(72));
});

it("redraws from current native lines and theme, even at identical geometry", () => {
  initTheme("dark", false);
  const { root, chat } = nativeTranscript();
  const user = new UserMessageComponent("Initial", undefined, 0);
  const lines = ["\x1b]133;A\x07same"];
  let calls = 0, color = "\x1b[44m";
  user.children.splice(0, user.children.length, {
    render() { calls++; return lines; }, invalidate() {},
  });
  chat.addChild(user);
  const appearance = resolveAppearance({ messageAppearance: "codex" });
  const look = attachTranscriptPresentation(root, {
    appearance, getTheme: () => ({ ...theme, getBgAnsi: () => color }), requestRender() {},
  });

  try {
    const first = user.render(27).slice();
    const before = calls;
    const output = user.render(27);
    expect(output).toEqual(first);
    expect(calls).toBeGreaterThan(before);
    const shared = UserMessageComponent.prototype.render.call(user, 25);
    Reflect.set(shared, 0, shared[0]!.replace("same", "next"));

    lines[0] = "\x1b]133;B\x07next";
    const changed = user.render(27);
    expect(changed[0]).toContain("\x1b]133;B\x07");
    expect(changed[0]).toContain(color + "› next");
    color = "\x1b[45m";
    expect(user.render(27)[0]).toContain(color + "› next");
    expect(visibleWidth(user.render(18)[0]!)).toBe(18);

    look.setAppearance(resolveAppearance({ messageAppearance: "claude" }));
    expect(user.render(18)[0]).toContain(color + "❯ next");
  } finally { look(); }
});

it("keeps foreign and later replaced message renderers native", () => {
  initTheme("dark", false);
  const root = new Container(), chat = new Container();
  root.addChild(chat);
  const user = new UserMessageComponent("Own message");
  const foreign = new UserMessageComponent("Other owner's message");
  foreign.render = () => ["FOREIGN"];
  const original = user.render;
  chat.addChild(user);
  chat.addChild(foreign);
  chat.addChild(new Text("Opaque", 0, 0));

  const look = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender() {}, appearance: resolveAppearance({messageAppearance: "codex"}) });
  try {
    expect(visible(chat.render(80))).toEqual(["›  Own message", "FOREIGN", "Opaque"]);
    const replacement = vi.spyOn(UserMessageComponent.prototype, "render").mockReturnValue(["PROTOTYPE OWNER"]);
    try { expect(visible(chat.render(80))).toEqual(["PROTOTYPE OWNER", "FOREIGN", "Opaque"]); }
    finally { replacement.mockRestore(); }

    const stale = user.render;
    user.render = width => ["NEW OWNER", ...stale.call(user, width)];
    look();
    expect(visible(chat.render(80))).toEqual(["NEW OWNER", ...visible(original.call(user, 80)), "FOREIGN", "Opaque"]);
  } finally { look(); }
});

it("copies the displayed cells through the native fullscreen selection", () => {
  initTheme("dark", false);
  const root = new Container(), chat = new Container();
  root.addChild(chat);
  chat.addChild(new UserMessageComponent("Copy this", undefined, 0));
  const look = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender() {}, appearance: resolveAppearance({messageAppearance: "claude"}) });
  const copies: string[] = [];
  const screen = fullscreenInput(root, async value => { copies.push(value); return true; });
  try {
    const row = chat.render(100).findIndex(line => stripTerminalSequences(line).includes("❯ Copy this"));
    expect(row).toBeGreaterThanOrEqual(0);
    screen.dragLine(row, 0, visibleWidth("❯ Copy this") - 1);
    expect(copies).toEqual(["❯ Copy this"]);
  } finally { screen.stop(); look(); }
});

it("defers known message barriers without deferring skills, streams, unknown content or possible bridges", () => {
  const deferred = {defer: true};
  const prose = assistant([text("Before"), {type: "thinking", thinking: "After"}]);
  expect(observeInsertion(prose, deferred).deferredBarrier).toBe(true);
  expect(observeInsertion(prose, {defer: true, isStreaming: true}).deferredBarrier).toBe(false);
  expect(observeInsertion(assistant([call("c", "path")], "toolUse"), deferred).deferredBarrier).toBe(false);
  expect(observeInsertion({...prose, content: [{type: "unknown"}]}, deferred).deferredBarrier).toBe(false);
  expect(observeInsertion({role: "user"}, deferred, () => "hello").deferredBarrier).toBe(true);
  expect(observeInsertion({role: "user"}, deferred, () => '<skill name="help" location="/help">\ntext\n</skill>').deferredBarrier).toBe(false);
});

function observedReply(beforeMount?: (reply: AssistantMessageComponent) => void) {
  initTheme("dark", false);
  const {chat} = nativeTranscript();
  const tool = call("a", "first");
  const message = assistant([tool], "toolUse");
  const reply = new AssistantMessageComponent(message, true);
  chat.addChild(reply);
  const messages = observeMessages(chat, undefined, {
    active: () => true, appearance: () => resolveAppearance(), getTheme: () => theme, updated() {},
    unsupported(_name, error) { throw error; }, cleanup() {}, failed(_child, error) { throw error; },
  });
  beforeMount?.(reply);
  const release = messages.observe(reply);
  function read() {
    const batch = new CallBatch(() => true);
    const prepared = messages.prepare(batch);
    expect(batch.publish()).toBe("current");
    return prepared;
  }
  function dispose() {
    release?.();
    messages.releaseAppearance(reply);
  }
  return {message, reply, tool, read, messages, dispose};
}

it("inspects current reply boundaries without rereading a card for a role", () => {
  const {message, reply, tool, read, dispose} = observedReply();
  try {
    expect(read().role(reply)).toBe(GROUP_BRIDGE);
    const unknown = {type: "new-content"};
    Reflect.set(message.content, 1, unknown);
    reply.updateContent(message, false);
    expect(read().role(reply)).toBe(GROUP_BARRIER);
    message.content.splice(1);
    reply.updateContent(message, false);
    const current = read();
    let reads = 0;
    Object.defineProperty(reply, "lastMessage", {configurable: true, get() { reads++; return message; }});
    expect(current.role(reply)).toBe(GROUP_BRIDGE);
    expect(reads).toBe(0);
    Object.defineProperty(reply, "lastMessage", {configurable: true, writable: true, value: message});
    expect(read().role(reply)).toBe(GROUP_BRIDGE);
    reply.updateContent(assistant([tool, text("Before"), {type: "thinking", thinking: "After"}]), false);
    expect(read().role(reply)).toBe(GROUP_BARRIER);
    const rows = reply.render(72).map(line => stripTerminalSequences(line).trim());
    expect(rows.slice(rows.indexOf("Before"))).toEqual(["Before", "", "Thinking..."]);
  } finally {
    dispose();
  }
});

it("keeps a notified reply pending across an interrupted draw", () => {
  const {message, reply, read, messages, dispose} = observedReply();
  try {
    reply.updateContent(message, true);
    Reflect.set(reply, "isStreaming", false);
    let active = true;
    const batch = new CallBatch(() => active);
    expect(messages.prepare(batch).role(reply)).toBe(GROUP_BRIDGE);
    active = false;
    expect(batch.publish()).toBe("interrupted");
    const current = read();
    expect(current.changed).toBe(true);
    expect(current.role(reply)).toBe(GROUP_BRIDGE);
  } finally { dispose(); }
});

it.each(["lastMessage", "isStreaming", "hasToolCalls"])("recovers from an unreadable %s at attachment without an update", field => {
  let original: PropertyDescriptor;
  const {reply, read, dispose} = observedReply(child => {
    original = Object.getOwnPropertyDescriptor(child, field)!;
    Object.defineProperty(child, field, {configurable: true, get() {
      if (field === "hasToolCalls") return undefined;
      throw new Error("busy");
    }});
  });
  try {
    expect(read().role(reply)).toBe(GROUP_BARRIER);
    Object.defineProperty(reply, field, original!);
    expect(read().role(reply)).toBe(GROUP_BRIDGE);
  } finally { dispose(); }
});

it("keeps streaming and unreadable replies under observation and preserves a native update failure", () => {
  const {message, reply, read, dispose} = observedReply();
  try {
    reply.updateContent(message, true);
    expect(read().role(reply)).toBe(GROUP_BARRIER);
    Reflect.set(reply, "isStreaming", false);
    expect(read().role(reply)).toBe(GROUP_BRIDGE);

    const body = Reflect.get(reply, "contentContainer");
    reply.updateContent(message, false);
    Reflect.set(reply, "contentContainer", undefined);
    expect(read().role(reply)).toBe(GROUP_BARRIER);
    Reflect.set(reply, "contentContainer", body);
    expect(read().role(reply)).toBe(GROUP_BRIDGE);

    const failure = new Error("interrupted reply");
    const bad = text("unreadable");
    Object.defineProperty(bad, "text", {get() { throw failure; }});
    message.content.push(bad);
    expect(() => reply.updateContent(message, false)).toThrow(failure);
    expect(read().role(reply)).toBe(GROUP_BARRIER);
    message.content.pop();
    expect(read().role(reply)).toBe(GROUP_BRIDGE);
  } finally { dispose(); }
});

it.each(["same", "separate", "different", "replaced"])("restores a thinking control only across a verified compacted copy (%s)", timing => {
  initTheme("dark", false);
  const message = assistant([text("Prose"), {type: "thinking", thinking: "Private reasoning"}]);
  const original = new AssistantMessageComponent(message, true), copy = new AssistantMessageComponent(message, true);
  const width = 64, lines = original.render(width);
  const live = {lines, revision: 1, changedSince: () => 0};
  const frame = {width, live, current: true};
  Object.assign(original, {lastRendered: frame, content: original.children[0]});
  noteReply(original, width, live);
  const event = {type: "click", button: "left", x: 1, y: lines.findIndex(line => line.includes("Thinking...")),
    width, height: lines.length, screenX: 1, screenY: 1, shift: false, alt: false, ctrl: false} as const;
  const restoreCopy = vi.fn(() => {
    Reflect.deleteProperty(copy, "compacted");
    contentChanged(copy, message);
    copy.invalidate();
  });
  const release = bindRestore(original, {kind: "reply", valid: () => true, restore() { throw new Error("retired"); }});
  const remove = bindRestore(copy, {kind: "reply", valid: () => true, restore: restoreCopy});
  try {
    const press = restorable(original, () => undefined)(event)!.offer!;
    expect(press.span?.action.kind).toBe("thinking");
    const next = lines.slice();
    if (timing === "different") next[0] = "changed";
    Object.assign(original, {compacted: frame});
    Object.assign(copy, {compacted: {width, live: {...live, lines: next}}});
    noteCopy(original, copy);
    if (timing === "separate") takeContentTransfer(copy);
    takeContentTransfer(copy)?.(original);
    const displayed = restorable(copy, () => undefined)(event)!.offer!;
    if (timing === "different" || timing === "separate") {
      expect(sameAction(press, displayed)).toBe(false);
      expect(press.restoreOwner()).toBe(original);
      return;
    }
    expect(sameAction(press, displayed)).toBe(true);
    expect(press.restoreOwner()).toBe(copy);
    expect(compacted(press)).toBe(true);
    if (timing === "replaced") Reflect.set(copy, "lastMessage", {...message});
    const response = restore(press, event, () => true);
    if (timing === "replaced") {
      expect(response).toBe("interrupted");
      expect(restoreCopy).not.toHaveBeenCalled();
    } else {
      expect(response).toMatchObject({handled: true});
      expect(restoreCopy).toHaveBeenCalledTimes(1);
      expect(copy.render(width).join("\n")).toContain("Private reasoning");
    }
  } finally { remove(); release(); }
});
