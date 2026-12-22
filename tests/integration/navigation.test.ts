import { expect, it, vi } from "vitest";
import { initTheme, ToolExecutionComponent, AssistantMessageComponent, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Text, visibleWidth, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { attachTranscriptPresentation, type NativeToolComponent } from "../../src/wiring.js";
import { disclosureMouse, indexDisclosureTargets, observeDisclosure, ToolNavigation, navigationComponent, type DisclosureTarget } from "../../src/navigation.js";
import { gestures, type MouseHost } from "../../src/transcript/pointer/gesture.js";
import { disclosure, stack, SurfaceCapture } from "../../src/transcript/pointer/target.js";
import { fullscreenInput } from "../fixtures/native-fullscreen.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

function fixture(ids = ["first", "second", "third"]) {
  initTheme();
  const chat = new Container(), document = new Container(), root = new Container();
  document.addChild(new Container()); document.addChild(new Container()); document.addChild(chat); root.addChild(document);
  const def: ToolDefinition = { name: "read", label: "Read", description: "fixture", parameters: { type: "object", properties: {path: {type: "string"}}, required: ["path"] }, execute: async () => ({ content: [], details: undefined }),
    renderCall: (args) => new Text(`ORIGINAL ${String((args as { path: string }).path)}`, 0, 0), renderResult: () => new Text("ORIGINAL RESULT", 0, 0) };
  const attachment = attachTranscriptPresentation(root, { getTheme: () => ({ bold: (s) => s, fg: (_k, s) => s }), requestRender: vi.fn() });
  const members = ids.map((id) => {
    const tool = new ToolExecutionComponent("read", id, { path: `${id}.txt` }, {}, def, { requestRender: vi.fn() } as never, "/tmp");
    chat.addChild(tool);
    tool.markExecutionStarted();
    tool.updateResult({ content: [{ type: "text", text: id }], isError: false });
    return tool as unknown as NativeToolComponent;
  });
  return { chat, document, root, attachment, members, navigation: new ToolNavigation(attachment.targets) };
}

function watchResults(members: NativeToolComponent[]) {
  // Pi's own expansion reads details for renderResult, but not structuredContent.
  const reads: number[] = [];
  for (const [i, member] of members.entries()) {
    Object.defineProperty(member.result!, "structuredContent", {get() { reads.push(i); return undefined; }});
  }
  return reads;
}

function menuLines(navigation: ToolNavigation) {
  const menu = navigationComponent(navigation, {
    close: vi.fn(), requestRender: vi.fn(), toggleAll: vi.fn(), isBulkToggle: () => false,
  });
  return menu.render(120).map(line => stripTerminalSequences(line).trim());
}

it.each(["setArgsComplete", "markExecutionStarted"] as const)("corrects progress delivered while painting a supplied row: %s", method => {
  const h = fixture([]);
  const card = nativeTool({name: "read", id: "x", args: {path: "pending.txt"}, definition: undefined});
  h.chat.addChild(card);
  let armed = false;
  const requestRender = vi.fn();
  const current = h.attachment.replace({getTheme() {
    if (armed) { armed = false; card[method](); }
    return {bold: (s: string) => s, fg: (_k: string, s: string) => s};
  }, requestRender});
  try {
    requestRender.mockClear();
    armed = true;
    const before = h.chat.render(100).join("").trim();
    const requests = requestRender.mock.calls.length;
    const after = h.chat.render(100).join("").trim();
    expect(armed).toBe(false);
    if (before !== after) expect(requests).toBe(1);
    expect(h.chat.render(100).join("").trim()).toBe(after);
    expect(requestRender).toHaveBeenCalledTimes(requests);
  } finally { current(); }
});

it.each(["selection", "render", "close", "replace"])("ignores an obsolete menu render after a nested %s", effect => {
  let during = () => {};
  let active = true;
  const rows = ["one", "two"].map(text => ({
    kind: "item" as const, get label() { during(); return text; }, expanded: false, setExpanded: vi.fn(),
  }));
  const navigation = new ToolNavigation(() => rows);
  const menuRendered = vi.fn(), input = vi.fn(), keyRender = vi.fn();
  const widget = navigationComponent(navigation, {
    current: () => active, menuRendered, input, requestRender: keyRender, toggleAll() {}, isBulkToggle: () => false,
    close() { active = false; },
  });
  widget.handleInput!("unused");
  expect(input).not.toHaveBeenCalled();
  expect(keyRender).not.toHaveBeenCalled();
  during = () => {
    during = () => {};
    if (effect === "selection") widget.handleInput!("\x1b[A");
    if (effect === "render") expect(widget.render(80)).toContain("> two");
    if (effect === "close") widget.handleInput!("\x1b");
    if (effect === "replace") active = false;
  };
  expect(widget.render(80)).toHaveLength(1);
  expect(menuRendered.mock.calls).toEqual(effect === "render" ? [[true]] : effect === "selection" ? [[false]] : []);
  if (effect === "selection") {
    expect(input).toHaveBeenCalledOnce();
    expect(keyRender).toHaveBeenCalledOnce();
    expect(widget.render(80)).toContain("> one");
  }
});

it("withholds the menu window and cursor when the last theme lookup changes the order", () => {
  const h = fixture();
  let armed = false;
  const current = h.attachment.replace({getTheme() {
    if (armed) { armed = false; h.chat.clear(); }
    return {bold: (s: string) => s, fg: (_k: string, s: string) => s};
  }, requestRender: vi.fn()});
  try {
    const menuRendered = vi.fn();
    const nav = navigationComponent(new ToolNavigation(current.targets), {close: vi.fn(),
      requestRender: vi.fn(), toggleAll: vi.fn(), isBulkToggle: () => false, menuRendered});
    armed = true;
    expect(nav.render(100)).toHaveLength(1);
    expect(armed).toBe(false);
    expect(menuRendered).toHaveBeenLastCalledWith(false);
    expect(nav.render(100).join(" ")).toContain("No tool rows");
    expect(menuRendered).toHaveBeenLastCalledWith(true);
  } finally { current(); }
});

it("keeps menu selection across a split and reads only the changed card", () => {
  const h = fixture(Array.from({length: 12}, (_, i) => "item" + i));
  try {
    const group = h.attachment.targets()[0]!;
    group.setExpanded(true);
    const targets = h.attachment.targets();
    const reads = watchResults(h.members);
    h.navigation.act("up");
    expect(reads).toEqual([]);
    h.members[10]!.updateArgs({path: "changed.txt"});
    const before = menuLines(h.navigation);
    expect(before.at(-1)).toMatch(/^12\/13 /);
    expect(before.find(line => line.startsWith(">"))).toContain("changed.txt");
    expect(reads.splice(0)).toEqual([10]);

    h.chat.children.splice(3, 0, new Text("gap", 0, 0));
    const after = menuLines(h.navigation);
    expect(after.at(-1)).toMatch(/^13\/14 /);
    expect(after.find(line => line.startsWith(">"))).toEqual(before.find(line => line.startsWith(">")));
    expect(reads.splice(0)).toEqual([]);

    h.navigation.act("toggle");
    expect(h.members[10]!.expanded).toBe(true);
    expect(reads).toEqual([]);
    h.members[0]!.updateArgs({path: "outside.txt"});
    expect(targets[1]!.label).toContain("outside.txt");
    expect(h.attachment.targets()[1]!.label).toContain("outside.txt");
  } finally { h.attachment(); }
});

it("updates the changed contribution once for either fold of a visible menu heading", () => {
  const h = fixture(Array.from({length: 12}, (_, i) => "item" + i));
  try {
    const header = h.attachment.targets()[0]!;
    const reads = watchResults(h.members);
    h.navigation.act("up");
    h.members.at(-1)!.updateArgs({path: "item0.txt"});
    for (const open of [false, true]) {
      header.setExpanded(open);
      expect(reads).toEqual([]);
      expect(menuLines(h.navigation)[1]).toContain("11 files");
      expect(reads.splice(0)).toEqual(open ? [] : [11]);
    }

    h.members.at(-1)!.updateArgs({path: "other.txt"});
    h.attachment.bulk(() => { for (const tool of h.members) tool.setExpanded(false); });
    expect(reads).toEqual([]);
    expect(header.label).toContain("12 files");
  } finally { h.attachment(); }
});

it("reads only the changed card for its requested labels inside a bulk command", () => {
  const h = fixture(Array.from({length: 12}, (_, i) => "item" + i));
  try {
    const gap = new Text("gap", 0, 0);
    h.chat.children.splice(3, 0, gap);
    const [left, right] = h.attachment.targets();
    left!.setExpanded(true);
    const held = h.attachment.targets()[2]!;
    const reads = watchResults(h.members);
    h.attachment.bulk(() => {
      h.members[1]!.updateArgs({path: "current.txt"});
      expect(held.label).toContain("current.txt");
      expect(reads.splice(0)).toEqual([1]);
      expect(held.label).toContain("current.txt");
      expect(reads).toEqual([]);
      expect(left!.label).toContain("3 files");
      expect(reads).toEqual([]);
      expect(h.members[0]!.render(100).join("")).toContain("3 files");
      expect(reads).toEqual([]);
    });
    expect(reads).toEqual([]);
    expect(right!.expanded).toBe(false);
    h.attachment.bulk(() => {
      expect(h.members[3]!.render(100).join("")).toContain("9 files");
      expect(reads).toEqual([]);
    });
    expect(reads).toEqual([]);
  } finally { h.attachment(); }
});

it("resolves a held heading before taking its members and does not combine a retired split", () => {
  const h = fixture(["first", "second", "third", "fourth"]);
  try {
    const held = h.attachment.targets()[0]!;
    h.navigation.act("up");
    h.chat.children.pop();
    expect(held.label).toContain("3 files");
    expect(h.attachment.targets()[0]).toBe(held);
    h.navigation.act("up");
    h.chat.children.splice(1, 0, new Text("split", 0, 0));
    expect(held.label).not.toContain("3 files");
    const current = h.attachment.targets();
    expect(current).not.toContain(held);
    expect(current.at(-1)!.label).toContain("2 files");
  } finally { h.attachment(); }
});

it("keeps a held heading readable after a label-free action and detach", () => {
  const h = fixture();
  const header = h.attachment.targets()[0]!;
  const label = header.label;
  const reads = watchResults(h.members);
  try { h.navigation.act("up"); } finally { h.attachment(); }
  expect(header.label).toBe(label);
  expect(reads).toEqual([]);
});

it.each(["render", "label", "render after a full read"] as const)(
  "does not commit a transient join when a bulk setter asks for a %s", read => {
    const h = fixture(["a", "b", "c", "d"]);
    try {
      const gap = new Text("gap", 0, 0);
      h.chat.children.splice(2, 0, gap);
      const groups = () => h.attachment.targets().filter(t => t.kind === "group");
      const [left, right] = groups();
      left!.setExpanded(true);
      expect(groups().map(t => t.expanded)).toEqual([true, false]);
      h.attachment.bulk(() => {
        if (read === "render after a full read") h.attachment.targets();
        h.chat.children.splice(2, 1);
        const text = read === "label" ? right!.label : h.members[2]!.render(100).join("");
        h.chat.children.splice(2, 0, gap);
        expect(text).toContain("2 files");
      });
      expect(groups().map(t => t.expanded)).toEqual([true, false]);
      right!.setExpanded(true);
      expect(h.attachment.targets().at(-1)!.label).toContain("d.txt");
    } finally { h.attachment(); }
  });

it.each(["unobserved", "navigation", "exit"])("transfers a fold only for an observed join during bulk assignment (%s)", when => {
  const h = fixture(["a", "b", "c", "d"]);
  try {
    const gap = new Text("gap", 0, 0);
    h.chat.children.splice(2, 0, gap);
    const groups = () => h.attachment.targets().filter(t => t.kind === "group");
    groups()[0]!.setExpanded(true);
    expect(groups().map(t => t.expanded)).toEqual([true, false]);

    h.attachment.bulk(() => {
      h.chat.children.splice(2, 1);
      if (when === "navigation") h.navigation.act("up");
      if (when !== "exit") h.chat.children.splice(2, 0, gap);
    });
    if (when === "exit") h.chat.children.splice(2, 0, gap);
    expect(groups().map(t => t.expanded)).toEqual([true, when !== "unobserved"]);
  } finally { h.attachment(); }
});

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

it("can recover the cursor but not assign a toggle to one of two candidates for the same control", () => {
  const original = {kind: "item" as const, label: "Read", selectionKey: Symbol(), expanded: false, setExpanded: vi.fn()};
  const left = {...original, setExpanded: vi.fn()}, right = {...original, setExpanded: vi.fn()};
  let visible = [original];
  const nav = new ToolNavigation(() => visible);
  expect(nav.menu().selected).toBe(original);
  visible = [left, right];
  nav.act("toggle");
  expect(left.setExpanded).not.toHaveBeenCalled();
  expect(right.setExpanded).not.toHaveBeenCalled();
  expect(nav.menu().selected).toBe(right);
  nav.act("toggle");
  expect(right.setExpanded).toHaveBeenCalledExactlyOnceWith(true);
});

it("visits the selected positions and fits only the requested labels on a stable list", () => {
  function work(length: number) {
    let visits = 0;
    const labels: number[] = [];
    const targets = indexDisclosureTargets(new Proxy(Array.from({length}, (_, index) => ({
      kind: "item" as const, expanded: false, selectionKey: Symbol(), setExpanded() {},
      get label() { labels.push(index); return `Read ${index}`; },
    })), {get(list, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) visits++;
      return Reflect.get(list, key);
    }}));
    const navigation = new ToolNavigation(() => targets);
    const overlay = navigationComponent(navigation, {
      close() {}, requestRender() {}, toggleAll() {}, isBulkToggle: () => false,
    });
    visits = 0;
    for (let i = 0; i < 30; i++) navigation.act("up");
    expect(labels).toEqual([]);
    expect(overlay.render(80)).toContain(`> Read ${length - 31}`);
    expect(labels).toEqual(Array.from({length: 7}, (_, i) => length - 34 + i));
    return visits;
  }
  expect(work(10_000)).toBe(work(100));
});

it("returns to the exposed ancestor on collapse or ambiguous succession without consulting a retired row", () => {
  const group = {kind: "group" as const, label: "Reads", expanded: true, setExpanded: vi.fn()};
  const item = {kind: "item" as const, label: "Read", expanded: false, selectionKey: Symbol(), setExpanded: vi.fn()};
  const child = {...item, get parent() { if (!group.expanded) throw Error("retired"); return group; }};
  const other = {...item, selectionKey: Symbol()};
  let visible: readonly DisclosureTarget[] = indexDisclosureTargets([group, child]);
  const navigation = new ToolNavigation(() => visible);
  expect(navigation.view().selected).toBe(child);
  group.expanded = false;
  visible = indexDisclosureTargets([group, other]);
  expect(navigation.view().selected).toBe(group);
  group.expanded = true;
  visible = indexDisclosureTargets([group, child, other]);
  navigation.act("right");
  expect(navigation.view().selected).toBe(child);
  visible = indexDisclosureTargets([group, {...child}, {...child}, other]);
  expect(navigation.view().selected).toBe(group);
  expect(item.setExpanded).not.toHaveBeenCalled();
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

it("checks the displayed owner on press and click without reading unrelated file results", () => {
  const h = fixture(), screen = fullscreenInput(h.document);
  try {
    const group = h.attachment.targets()[0]!;
    const reads = watchResults(h.members);
    screen.clickLine(1, {
      beforePress() { reads.length = 0; },
      afterPress() { expect(reads).toEqual([]); },
      redrawBeforeRelease: false,
    });
    expect(group.expanded).toBe(true);
    expect(reads).toEqual([]);
  } finally { screen.stop(); h.attachment(); }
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

it("does not toggle a header back or repeat its setter when a keyboard command satisfies the displayed request", () => {
  const h = fixture(), screen = fullscreenInput(h.document);
  try {
    const group = h.attachment.targets()[0]!;
    const setter = vi.spyOn(group, "setExpanded");
    screen.clickLine(1, {afterPress() { h.navigation.act("right"); }});
    expect(group.expanded).toBe(true);
    expect(setter).toHaveBeenCalledExactlyOnceWith(true);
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

it("keeps the Edit header while late patch arguments supply a missing target and routes each native body", () => {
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
    const group = dispose.targets()[0]!;
    expect(group.kind).toBe("group");
    expect(lines().filter(Boolean)).toEqual(["▸ Edited (3 calls)"]);
    members[1]!.updateArgs(args("b"));
    expect(dispose.targets()[0]).toBe(group);
    click("▸ Edited (3 calls;");
    expect(dispose.targets()).toHaveLength(4);
    for (const id of ids) {
      click(`${id}.txt`);
      expect(lines().filter(line => line.startsWith("NATIVE-PATCH-"))).toEqual([`NATIVE-PATCH-${id}`]);
      click(`${id}.txt`);
      expect(lines().some(line => line.startsWith("NATIVE-PATCH-"))).toBe(false);
    }

    chat.removeChild(members[1]!);
    expect(lines().some(line => line.includes("b.txt"))).toBe(false);
    expect(dispose.targets()).toHaveLength(3);
    click("▾ Edited (2 calls;");
    expect(lines().filter(Boolean)).toEqual([expect.stringMatching(/^▸ Edited \(2 calls;/)]);
    expect(definition.execute).not.toHaveBeenCalled();
  } finally { screen.stop(); dispose(); }
});

it.each(["close", "reopen", "satisfy", "remove", "keep"] as const)(
  "finishes the displayed click against the visible order after a change between press and release (%s)", change => {
    const h = fixture(), screen = fullscreenInput(h.document);
    try {
      const group = h.attachment.targets()[0]!;
      group.setExpanded(true);
      const row = h.chat.render(100).findIndex(line => line.includes("third.txt"));
      const member = h.members[2]!;
      const setter = vi.spyOn(member, "setExpanded");
      screen.clickLine(row, {redrawBeforeRelease: false, afterPress() {
        if (change === "close" || change === "reopen") group.setExpanded(false);
        if (change === "reopen") group.setExpanded(true);
        if (change === "satisfy") { member.setExpanded(true); setter.mockClear(); }
        if (change === "remove") h.chat.removeChild(member);
      }});
      expect(setter).toHaveBeenCalledTimes(change === "keep" ? 1 : 0);
      expect(member.expanded).toBe(change === "keep" || change === "satisfy");
      expect(group.expanded).toBe(change !== "close");
      if (change === "close" || change === "reopen") {
        group.setExpanded(true);
        screen.clickLine(row);
        expect(setter).toHaveBeenCalledExactlyOnceWith(true);
      }
    } finally { screen.stop(); h.attachment(); }
  });

it.each(["click", "key", "nested"] as const)(
  "distinguishes selecting a visible member from a request to reveal it (%s)", action => {
    const h = fixture(), screen = fullscreenInput(h.document);
    try {
      const group = h.attachment.targets()[0]!;
      group.setExpanded(true);
      const held = h.attachment.targets().at(-1)!;
      const member = h.members[2]!, def = member.toolDefinition!;
      const row = h.chat.render(100).findIndex(line => line.includes("third.txt"));
      const fold = vi.fn(() => {
        group.setExpanded(false);
        member.toolDefinition = def;
        if (action === "nested") member.setExpanded(true);
        return new Text("original", 0, 0);
      });
      const install = () => { member.toolDefinition = Object.assign({...def}, {renderResult: fold}); };
      if (action === "key") { install(); h.navigation.act("toggle"); }
      else screen.clickLine(row, {redrawBeforeRelease: false, afterPress: install});
      expect(fold).toHaveBeenCalledOnce();
      expect(member.expanded).toBe(true);
      expect(group.expanded).toBe(action === "nested");
      held.setExpanded(true);
      expect(group.expanded).toBe(true);
    } finally { screen.stop(); h.attachment(); }
  });

it.each([true, false])("reveals a native member only if the nested setter left it open (bulk: %s)", bulk => {
  const h = fixture();
  try {
    const group = h.attachment.targets()[0]!;
    group.setExpanded(true);
    const held = h.attachment.targets().at(-1)!;
    group.setExpanded(false);
    const member = h.members[2]!, def = member.toolDefinition!;
    for (const final of [false, true]) {
      const nested = vi.fn(() => {
        member.toolDefinition = def;
        member.setExpanded(final);
        return new Text("original", 0, 0);
      });
      member.toolDefinition = Object.assign({...def}, {renderResult: nested});
      const assign = () => {
        member.setExpanded(!final);
        expect(nested).toHaveBeenCalledOnce();
        expect(member.expanded).toBe(final);
        expect(held.expanded).toBe(final);
        expect(group.expanded).toBe(final);
      };
      if (bulk) h.attachment.bulk(assign);
      else assign();
      expect(group.expanded).toBe(final);
    }
  } finally { h.attachment(); }
});

it("does not carry a failed key assignment into a subsequent Pi setter", () => {
  const h = fixture();
  try {
    const group = h.attachment.targets()[0]!;
    group.setExpanded(true);
    const member = h.members.at(-1)!;
    const failure = new Error("setter interrupted");
    const setter = vi.spyOn(member, "setExpanded").mockImplementationOnce(() => { throw failure; });
    try { expect(() => h.navigation.act("toggle")).toThrow(failure); }
    finally { setter.mockRestore(); }
    group.setExpanded(false);
    member.setExpanded(true);
    expect(group.expanded).toBe(true);
  } finally { h.attachment(); }
});

it.each(["default", "explicit", "bulk", "closed during", "closed after"] as const)(
  "resolves the first placement from the last published group and the latest choice (%s)", variant => {
    const h = fixture(["a", "b"]);
    try {
      const group = h.attachment.targets()[0]!;
      group.setExpanded(false);
      const card = nativeTool({name: "read", id: "c", args: {path: "c.txt"}, definition: undefined}) as unknown as NativeToolComponent;
      const out = {content: [{type: "text" as const, text: "c"}], isError: false};
      card.updateResult(out, false);
      card.setExpanded(variant === "default");
      const append = () => {
        h.chat.addChild(card);
        if (variant !== "default") card.setExpanded(true);
        if (variant === "closed after") group.setExpanded(false);
      };
      if (variant === "bulk" || variant === "closed after") h.attachment.bulk(append);
      else if (variant === "closed during") {
        h.chat.addChild(card);
        h.attachment.targets();
        const def = card.toolDefinition;
        card.toolDefinition = Object.assign({...def}, {renderResult: () => {
          group.setExpanded(false);
          return new Text("c", 0, 0);
        }});
        card.setExpanded(true);
      } else append();
      const next = h.attachment.targets()[0]!;
      expect(next).toBe(group);
      expect(next.expanded).toBe(variant === "explicit" || variant === "bulk");
      expect(card.expanded).toBe(true);
    } finally { h.attachment(); }
  });

it.each([false, true])("carries unresolved choices across two settings replacements (later close: %s)", close => {
  const h = fixture(["a", "b"]);
  let current = h.attachment;
  try {
    const group = current.targets()[0]!;
    group.setExpanded(false);
    const c = nativeTool({name: "read", id: "c", args: {path: "c.txt"}, definition: undefined}) as unknown as NativeToolComponent;
    c.updateResult({content: [{type: "text", text: "c"}], isError: false}, false);
    const options = {getTheme: () => ({bold: (s: string) => s, fg: (_k: string, s: string) => s}), requestRender: vi.fn()};
    current.bulk(() => {
      h.chat.addChild(c);
      c.setExpanded(true);
      if (close) group.setExpanded(false);
      const a = h.members[0]!, def = a.toolDefinition!;
      let interrupt = true;
      a.toolDefinition = {...def, get parameters() {
        if (interrupt) { interrupt = false; a.setExpanded(false); }
        return def.parameters;
      }};
      current = current.replace(options);
      expect(interrupt).toBe(false);
      current = current.replace(options);
    });
    const header = current.targets()[0]!;
    expect(header.kind).toBe("group");
    expect(header.expanded).toBe(!close);
    expect(c.expanded).toBe(true);
    header.setExpanded(false);
    c.setExpanded(true);
    expect(current.targets()[0]!.expanded).toBe(true);
  } finally { current(); }
});

it.each(["setArgsComplete", "markExecutionStarted"] as const)(
  "invalidates held labels before Pi renders %s, but not on a repaint", change => {
    const h = fixture([]);
    try {
      const card = nativeTool({name: "read", id: "new", args: {path: "ready.txt"}, definition: undefined});
      h.chat.addChild(card);
      const held = h.attachment.targets()[0]!;
      const before = held.label;
      const during: string[] = [];
      Reflect.set(card, "toolDefinition", {name: "read", parameters: {type: "object",
        properties: {path: {type: "string"}}, required: ["path"]}, renderCall() {
          during.push(held.label);
          return new Text("original", 0, 0);
        }});
      card[change]();
      expect(during).toEqual(["read"]);
      const after = held.label;
      expect(after).toBe(h.attachment.targets()[0]!.label);
      expect(after).not.toBe(before);
      (card as unknown as NativeToolComponent).updateDisplay();
      expect(during.at(-1)).toBe(after);
    } finally { h.attachment(); }
  });

it("reveals a newly assigned card before its first draw, but not one that merely starts expanded", () => {
  const h = fixture(["a", "b"]);
  try {
    const group = h.attachment.targets()[0]!;
    const makeCard = (id: string) => {
      const card = nativeTool({name: "read", id, args: {path: id}, definition: undefined});
      card.updateResult({content: [{type: "text", text: id}], isError: false});
      return card;
    };
    const initial = makeCard("initial");
    initial.setExpanded(true);
    h.chat.addChild(initial);
    expect(h.attachment.targets()).toEqual([group]);
    const assigned = makeCard("assigned");
    h.chat.addChild(assigned);
    assigned.setExpanded(true);
    expect(group.expanded).toBe(true);
    expect(h.attachment.targets().at(-1)!.expanded).toBe(true);
  } finally { h.attachment(); }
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

it("binds a fullscreen click to the displayed fold and one surviving key, not a later measurement or caption", () => {
  const original = {kind: "item" as const, label: "Read", selectionKey: Symbol(), expanded: false, setExpanded: vi.fn()};
  const copy = {...original, setExpanded: vi.fn()}, other = {...original, selectionKey: Symbol(), setExpanded: vi.fn()};
  let visible = [original];
  const targets = vi.fn(() => visible);
  const hitDisclosure = vi.fn((path: Parameters<typeof observeDisclosure>[1]) => observeDisclosure(visible, path));
  const controls = {hitDisclosure, readOrder() {}, requestRender() {}, ...disclosureMouse(targets, () => {})};
  const document = new Container(), header = new Text("Read", 0, 0);
  const painted = disclosure(header, original, controls, false);
  document.addChild({render: width => header.render(width), invalidate() {},
    handleMouse: event => bridge.route(event, painted(event))});
  const screen = fullscreenInput(document), report = vi.fn();
  let attached = true;
  const bridge = gestures(screen.tui as unknown as MouseHost, screen.view, () => attached, () => {}, report);
  try {
    screen.clickLine(0, {redrawBeforeRelease: false, afterPress() {
      expect(hitDisclosure).toHaveBeenCalledOnce();
      expect(targets).not.toHaveBeenCalled();
      visible = [copy];
      disclosure(header, copy, controls, true); // measured, not published
    }});
    expect(targets).toHaveBeenCalledOnce();
    expect(copy.setExpanded).toHaveBeenCalledExactlyOnceWith(true);
    copy.expanded = true;
    screen.clickLine(0); // already satisfied
    copy.expanded = false;
    screen.clickLine(0, {afterPress() { visible = [other]; }});
    visible = [copy];
    screen.clickLine(0, {afterPress() { visible = [copy, original]; }});
    visible = [copy];
    targets.mockImplementationOnce(() => { attached = false; return visible; });
    screen.clickLine(0);
    expect(attached).toBe(false);
    expect(copy.setExpanded).toHaveBeenCalledOnce();
    expect(other.setExpanded).not.toHaveBeenCalled();
    expect(original.setExpanded).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  } finally { bridge.dispose(); screen.stop(); }
});

it("uses the painted wheel interval without remeasuring; only a decline reaches the parent", () => {
  const document = new Container(), screen = fullscreenInput(document), report = vi.fn();
  const bridge = gestures(screen.tui as unknown as MouseHost, screen.view, () => true, () => {}, report);
  const visits: string[] = [];
  const child = {render: vi.fn(() => ["child"]), invalidate() {}, handleMouse(event: TuiMouseEvent) {
    visits.push(`child:${event.y}`);
    if (event.wheelDelta === 1) return {handled: true};
    if (event.wheelDelta === 2) throw Error("after entry");
  }};
  const parent = new MouseRegion(child, () => { visits.push("parent"); return {handled: true}; });
  const heights = [0, 2, 1];
  const capture = new SurfaceCapture();
  const hit = stack([new Text("hidden"), new Text("above"), parent], heights,
    (row, _, height) => capture.component(row, 80, height));
  heights[0] = 1;
  try {
    for (const wheelDelta of [1, 2, 3]) {
      const wheel: TuiMouseEvent = {type: "wheel", wheelDelta, button: "none", x: 1, y: 2,
        screenX: 1, screenY: 2, width: 80, height: 3, shift: false, alt: false, ctrl: false};
      expect(bridge.route(wheel, hit(wheel))?.handled).toBe(true);
    }
    expect(visits).toEqual(["child:0", "child:0", "child:0", "parent"]);
    expect(report).toHaveBeenCalledOnce();
    expect(child.render).not.toHaveBeenCalled();
  } finally { bridge.dispose(); screen.stop(); }
});

it("keeps a forwarded wheel claim with its original receiver when a notification rewrites the delegate reply", () => {
  const screen = fullscreenInput(new Container()), report = vi.fn();
  const bridge = gestures(screen.tui as unknown as MouseHost, screen.view, () => true, () => {}, report);
  const first = new Text("same"), replacement = new Text("same");
  const reply = {handled: true, target: {component: first, originX: 0, originY: 0, width: 80, height: 1}};
  const widget = {render: () => ["widget"], invalidate() {}, handleMouse: () => reply};
  const parent = new Container();
  parent.addChild(widget);
  parent.render(80);
  Object.assign(parent, {
    onChildMouseHandled() { reply.target.component = replacement; reply.target.originY = 3; },
  });
  const hit = new SurfaceCapture().container(parent, 80);
  const wheel: TuiMouseEvent = {type: "wheel", wheelDelta: 1, button: "none", x: 1, y: 0,
    screenX: 1, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false};
  try {
    const claim = bridge.route(wheel, hit(wheel));
    expect(reply.target.component).toBe(replacement);
    expect(claim?.target.component).toBe(first);
    expect(claim?.target.originY).toBe(0);
    expect(report).not.toHaveBeenCalled();
  } finally { bridge.dispose(); screen.stop(); }
});
