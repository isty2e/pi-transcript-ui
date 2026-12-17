import { expect, it, vi } from "vitest";
import { initTheme, ToolExecutionComponent, AssistantMessageComponent, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text, visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import { ToolNavigation, navigationComponent } from "../../src/navigation.js";
import { fullscreenInput } from "../fixtures/native-fullscreen.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

function fixture() {
  initTheme();
  const chat = new Container(), document = new Container(), root = new Container();
  document.addChild(new Container()); document.addChild(new Container()); document.addChild(chat); root.addChild(document);
  const def: ToolDefinition = { name: "read", label: "Read", description: "fixture", parameters: { type: "object", properties: {path: {type: "string"}}, required: ["path"] }, execute: async () => ({ content: [], details: undefined }),
    renderCall: (args) => new Text(`ORIGINAL ${String((args as { path: string }).path)}`, 0, 0), renderResult: () => new Text("ORIGINAL RESULT", 0, 0) };
  const attachment = attachTranscriptPresentation(root, { getTheme: () => ({ bold: (s) => s, fg: (_k, s) => s }), requestRender: vi.fn() });
  const members = ["first", "second", "third"].map((id) => {
    const tool = new ToolExecutionComponent("read", id, { path: `${id}.txt` }, {}, def, { requestRender: vi.fn() } as never, "/tmp");
    chat.addChild(tool);
    tool.markExecutionStarted();
    tool.updateResult({ content: [{ type: "text", text: id }], isError: false });
    return tool as unknown as NativeToolComponent;
  });
  return { chat, document, root, attachment, members, navigation: new ToolNavigation(() => attachment.targets()) };
}

it("navigates the group and each member independently by keyboard", () => {
  const h = fixture();
  try {
    const group = h.navigation.view().selected!;
    expect(group.kind).toBe("group"); expect(group.expanded).toBe(false);
    h.navigation.act("right"); expect(group.expanded).toBe(true);
    expect(h.navigation.view().selected).toBe(group);
    h.navigation.act("right");
    for (const [index, member] of h.members.entries()) {
      expect(h.navigation.view().selected!.label).toContain(member.toolCallId);
      h.navigation.act("toggle"); expect(member.expanded).toBe(true);
      expect(h.chat.render(100).join("\n")).toContain(`ORIGINAL ${member.toolCallId}.txt`);
      h.navigation.act("left"); expect(member.expanded).toBe(false);
      if (index < h.members.length - 1) h.navigation.act("down");
    }
    h.navigation.act("left"); expect(h.navigation.view().selected).toBe(group);
    h.navigation.act("left"); expect(h.attachment.targets()).toEqual([group]);
    h.navigation.act("up"); expect(h.navigation.view().selected).toBe(group);
    h.navigation.act("toggle"); h.navigation.act("down");
    expect(h.navigation.view().selected!.label).toContain("first.txt");
  } finally { h.attachment(); }
});

it("follows a selected tool to its replacement rather than a matching caption", () => {
  const selected = { kind: "item" as const, label: "Read", expanded: false, selectionKey: Symbol(), setExpanded: vi.fn() };
  const replacement = { ...selected, setExpanded: vi.fn() };
  const other = { ...selected, selectionKey: Symbol(), setExpanded: vi.fn() };
  let targets = [selected];
  const navigation = new ToolNavigation(() => targets);
  expect(navigation.view().selected).toBe(selected);

  targets = [replacement, other];
  navigation.act("toggle");
  expect(replacement.setExpanded).toHaveBeenCalledWith(true);
  expect(selected.setExpanded).not.toHaveBeenCalled();
  expect(other.setExpanded).not.toHaveBeenCalled();
});

it("shares bulk expansion, mouse collapse and removal with keyboard selection", () => {
  const h = fixture();
  try {
    const group = h.attachment.targets()[0]!;
    for (const member of h.members) member.setExpanded(true);
    expect(group.expanded).toBe(true); expect(h.attachment.targets()).toHaveLength(4);
    h.navigation.act("left"); h.navigation.act("left");
    group.setExpanded(false);
    expect(h.navigation.view().selected).toBe(group);
    group.setExpanded(true); h.navigation.act("right");
    const removed = h.navigation.view().selected!;
    h.chat.removeChild(h.members[0]!);
    expect(h.attachment.targets()).not.toContain(removed);
    const state = h.members[0]!.expanded;
    removed.setExpanded(!state); expect(h.members[0]!.expanded).toBe(state);
    h.chat.clear(); expect(h.navigation.view().selected).toBeUndefined();
    expect(() => h.navigation.act("toggle")).not.toThrow();
  } finally { h.attachment(); }
});

it("handles real keyboard sequences with bounded rows and returns focus through close", () => {
  const h = fixture(), close = vi.fn(), toggleAll = vi.fn();
  try {
    const component = navigationComponent(h.navigation, { close, requestRender: vi.fn(), toggleAll, isBulkToggle: (key) => key === "\x0f" });
    component.handleInput!("\x1b[C"); component.handleInput!("\x1b[C"); component.handleInput!(" ");
    expect(h.members.map((m) => m.expanded)).toEqual([true, false, false]);
    component.handleInput!("\x1b[B"); component.handleInput!("\r");
    expect(h.members.map((m) => m.expanded)).toEqual([true, true, false]);
    component.handleInput!("x"); expect(h.navigation.view().selected!.label).toContain("second.txt");
    for (const width of [1, 12, 80]) expect(component.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
    component.handleInput!("\x0f"); expect(toggleAll).toHaveBeenCalledOnce();
    component.handleInput!("\x1b"); expect(close).toHaveBeenCalledOnce();
  } finally { h.attachment(); }
});

it("restores one blank above the compact block while keeping native assistant spacing below", () => {
  const h = fixture();
  try {
    const assistant = (text: string) => new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }] } as never);
    const before = assistant("BEFORE"), after = assistant("AFTER");
    h.chat.children.unshift(before); h.chat.addChild(after);
    const lines = h.chat.render(100).map((line) => stripTerminalSequences(line).trim());
    const header = lines.indexOf("▸ Read 3 files");
    expect(lines.slice(header - 2, header + 3)).toEqual(["BEFORE", "", "▸ Read 3 files", "", "AFTER"]);
    h.attachment.targets()[0]!.setExpanded(true);
    const open = h.chat.render(100).map((line) => stripTerminalSequences(line).trim());
    const first = open.findIndex((line) => line.includes("first.txt"));
    expect(open.slice(first, first + 3).every((line) => line.startsWith("▸ Read"))).toBe(true);
  } finally { h.attachment(); }
});

it("routes native fullscreen SGR press/release through the actual viewport", () => {
  const h = fixture();
  const screen = fullscreenInput(h.document);
  try {
    const group = h.attachment.targets()[0]!;
    screen.clickLine(0); expect(group.expanded).toBe(false);
    screen.clickLine(1); expect(group.expanded).toBe(true);
    for (const member of h.members) {
      const row = h.chat.render(100).findIndex((line) => line.includes(`${member.toolCallId}.txt`));
      screen.clickLine(row); expect(member.expanded).toBe(true);
      screen.clickLine(row); expect(member.expanded).toBe(false);
    }
    screen.clickLine(1); expect(group.expanded).toBe(false);
  } finally { screen.stop(); h.attachment(); }
});

it.each(["beforePress", "afterPress"] as const)("does not redirect a click when a group forms (%s)", timing => {
  const h = fixture();
  h.chat.removeChild(h.members[2]!);
  h.chat.removeChild(h.members[1]!);
  const screen = fullscreenInput(h.document);
  try {
    const line = h.chat.render(100).findIndex(row => row.includes("first.txt"));
    expect(line).toBeGreaterThanOrEqual(0);
    screen.clickLine(line, { [timing]() {
      h.chat.addChild(h.members[1]!);
      h.attachment.targets(); // Navigation can reconcile the new group before the next draw.
    } });
    expect(h.attachment.targets().map(target => target.kind)).toEqual(["group"]);
    screen.clickLine(line);
    expect(h.attachment.targets().map(target => target.expanded)).toEqual([true, false, false]);
  } finally { screen.stop(); h.attachment(); }
});

it("routes native fullscreen clicks to patch bodies after late arguments regroup the calls", () => {
  initTheme();
  const { root, chat } = nativeTranscript();
  const definition: ToolDefinition = {
    name: "apply_patch", label: "Patch", description: "Fixture",
    parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
    execute: vi.fn(async () => ({ content: [], details: undefined })),
    renderResult: result => new Text(result.content.filter(block => block.type === "text").map(block => block.text).join("\n"), 0, 0),
  };
  const args = (id: string) => ({ input: `*** Begin Patch\n*** Add File: ${id}.txt\n+one\n*** End Patch` });
  const ids = ["a", "b", "c"] as const;
  const members = ids.map(id => {
    const member = nativeTool({ name: definition.name, id, args: id === "b" ? {} : args(id), definition });
    member.updateResult({ content: [{ type: "text", text: `NATIVE-PATCH-${id}` }], isError: false });
    chat.addChild(member);
    return member;
  });
  const dispose = attachTranscriptPresentation(root, { getTheme: () => ({ bold: value => value, fg: (_kind, value) => value }), requestRender: vi.fn() });
  const screen = fullscreenInput(root);
  const lines = () => chat.render(100).map(line => stripTerminalSequences(line).trim());
  const click = (fragment: string) => {
    const row = lines().findIndex(line => line.includes(fragment));
    expect(row, fragment).toBeGreaterThanOrEqual(0);
    screen.clickLine(row);
  };
  try {
    expect(dispose.targets().some(target => target.kind === "group")).toBe(false);
    members[1]!.updateArgs(args("b"));
    click("▸ Edited (3 calls;");
    for (const id of ids) {
      click(`${id}.txt`);
      expect(lines().filter(line => line.startsWith("NATIVE-PATCH-"))).toEqual([`NATIVE-PATCH-${id}`]);
      click(`${id}.txt`);
      expect(lines().some(line => line.startsWith("NATIVE-PATCH-"))).toBe(false);
    }

    chat.removeChild(members[1]!);
    expect(lines().some(line => line.includes("b.txt"))).toBe(false);
    click("▾ Edited (2 calls;");
    expect(lines().filter(Boolean)).toEqual([expect.stringMatching(/^▸ Edited \(2 calls;/)]);
    expect(definition.execute).not.toHaveBeenCalled();
  } finally { screen.stop(); dispose(); }
});

it("does not revive a press when a member is hidden and revealed before release", () => {
  const h = fixture();
  const screen = fullscreenInput(h.document);
  try {
    const group = h.attachment.targets()[0]!;
    group.setExpanded(true);
    const row = h.chat.render(100).findIndex(line => line.includes("first.txt"));
    screen.clickLine(row, {afterPress() { group.setExpanded(false); group.setExpanded(true); }});
    expect(h.members[0]!.expanded).toBe(false);
    screen.clickLine(row);
    expect(h.members[0]!.expanded).toBe(true);
  } finally { screen.stop(); h.attachment(); }
});

it("does not restore a pressed header after the run splits and rejoins", () => {
  const h = fixture();
  const screen = fullscreenInput(h.document);
  try {
    const gap = new Text("Another response", 0, 0);
    screen.clickLine(1, {afterPress() {
      h.chat.children.splice(1, 0, gap);
      expect(h.attachment.targets().map(t => t.kind)).toEqual(["item", "group"]);
      h.chat.removeChild(gap);
    }});
    expect(h.attachment.targets().map(t => t.expanded)).toEqual([false]);
    screen.clickLine(1);
    expect(h.attachment.targets()[0]!.expanded).toBe(true);
  } finally { screen.stop(); h.attachment(); }
});

it("lets Pi own each gesture and follows a surviving member through movement", () => {
  const h = fixture();
  try {
    const group = h.attachment.targets()[0]!;
    group.setExpanded(true);
    const render = () => h.chat.render(100).findIndex(line => line.includes("first.txt"));
    const mouse = (type: "press" | "release" | "drag" | "click", y: number) => ({
      type, button: "left" as const, x: 1, y, screenX: 1, screenY: y, width: 100, height: 50,
      shift: false, alt: false, ctrl: false,
    });
    const press = () => {
      const y = render();
      const capture = h.chat.handleMouse(mouse("press", y))?.target;
      if (!capture) throw new Error("Expected a captured press");
      return (type: "release" | "drag" | "click") => capture.component.handleMouse!(mouse(type, y));
    };
    const tool = h.members[0]!;
    const drag = press();
    drag("drag"); drag("release"); drag("click");
    expect(tool.expanded).toBe(false);
    press(); // Focus loss: Pi discards this target without sending an event.
    h.chat.handleMouse(mouse("click", render()));
    expect(tool.expanded).toBe(true);

    const follow = press();
    h.chat.children.unshift(new Text("earlier", 0, 0));
    follow("release");
    expect(tool.expanded).toBe(true);
    follow("click");
    expect(tool.expanded).toBe(false);
    follow("click");
    expect(tool.expanded).toBe(false);
  } finally { h.attachment(); }
});
