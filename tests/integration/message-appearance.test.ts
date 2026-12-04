import { expect, it, vi } from "vitest";
import { AssistantMessageComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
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
    const isGroupHeading = (line: string) => /^(?:[•▸▾] | {2})Read 2 /.test(line);
    const groupHeading = () => visible(chat.render(width)).find(isGroupHeading);
    const foldedHeading = groupHeading();
    expect(foldedHeading).toMatch(/^• Read 2 /);
    group.setExpanded(true);
    expect(groupHeading()).toBe(foldedHeading);
    const toolRows = () => chat.children.filter(child => !(child instanceof UserMessageComponent) &&
      !(child instanceof AssistantMessageComponent)).flatMap(child => child.render(width));
    const before = toolRows();
    const individualRows = (lines: readonly string[]) =>
      lines.filter(line => !isGroupHeading(stripTerminalSequences(line)));
    const background = getTheme().getBgAnsi("userMessageBg");
    expect(background.length).toBeGreaterThan(0);
    expect(userBefore.some(line => line.includes(background))).toBe(true);
    expect(user.render(width).some(line => line.includes(background))).toBe(false);
    expect(user.render(width).flatMap(line => line.match(/\x1b\]133;[ABC]\x07/g) ?? []))
      .toEqual(userBefore.flatMap(line => line.match(/\x1b\]133;[ABC]\x07/g) ?? []));

    const userLines = visible(user.render(width));
    expect(gapBeforeReply()).toBe(classicGap - 1);
    expect(userLines[0]).toMatch(/^› A wide prompt/);
    expect(userLines.slice(1).every(line => /^ {2}\S/.test(line))).toBe(true);
    expect(visible(chat.render(width)).filter(line => line.startsWith("• ") && !isGroupHeading(line))).toEqual(["• The first response."]);
    expect(chat.render(width).every(line => visibleWidth(line) <= width)).toBe(true);
    expect(chat.children).toEqual(source);

    appearance.setAppearance(resolveAppearance({messageAppearance: "claude", toolRowStyle: "pi"}));
    expect(gapBeforeReply()).toBe(classicGap);
    expect(visible(user.render(width))[0]).toMatch(/^❯ A wide prompt/);
    expect(visible(chat.render(width))).toContain("⏺ The first response.");
    const claude = toolRows();
    expect(visible(claude)).toEqual(visible(before).map(line => line.replace(/^• (?=Read 2 )/, "  ")));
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

    const nativeNarrow = AssistantMessageComponent.prototype.render.call(live, 3);
    expect(live.render(3)).toEqual(nativeNarrow);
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
