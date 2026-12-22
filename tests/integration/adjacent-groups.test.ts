import { expect, it, vi } from "vitest";
import { Container, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { AssistantMessageComponent, CustomMessageComponent, ToolExecutionComponent, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, initTheme } from "@earendil-works/pi-coding-agent";
import { attachTranscriptPresentation } from "../../src/wiring.js";
import { resolveAppearance, type AppearancePreset } from "../../src/transcript-appearance.js";

const theme = { bold: (s: string) => s, fg: (_kind: string, s: string) => s };
const call = { type: "toolCall", id: "call", name: "read", arguments: { path: "a" } };
const message = (content: unknown[] = [call], stopReason = "toolUse") => ({ role: "assistant", content, stopReason }) as never;
function assistant(content: unknown[] = [call], streaming = false, stopReason = "toolUse") {
  const component = new AssistantMessageComponent();
  component.updateContent(message(content, stopReason), streaming);
  return component;
}
function tool(path: string, name = "read", cwd = "/tmp", observed = true) {
  const def = name === "read" ? createReadToolDefinition(cwd) : name === "edit" ? createEditToolDefinition(cwd) : createWriteToolDefinition(cwd);
  const component = new ToolExecutionComponent(name, path, { path, content: "one\ntwo\nthree", edits: [{ oldText: "old", newText: "new" }] }, {}, def, { requestRender: vi.fn() } as never, cwd);
  if (observed) component.markExecutionStarted();
  component.updateResult({ content: [{ type: "text", text: name === "read" ? "body" : "Successfully wrote file" }], isError: false });
  return component;
}
function fixture() {
  initTheme();
  const root = new Container(), chat = new Container(); root.addChild(chat);
  return { root, chat, attach: (messageAppearance: AppearancePreset = "pi") =>
    attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(), appearance: resolveAppearance({messageAppearance}) }) };
}
const render = (chat: Container, width = 120) => stripTerminalSequences(chat.render(width).join("\n"));

it.each(["pi", "codex"] as const)("%s appearance merges only after streaming completion and splits on later text", messageAppearance => {
  const { chat, attach } = fixture();
  const a = tool("same"), b = tool("./same");
  b.setExpanded(true); const body = b.render(120); b.setExpanded(false);
  const projectedBody = messageAppearance === "codex" ? body.slice(1) : body;
  chat.addChild(assistant()); chat.addChild(a);
  const detach = attach(messageAppearance);
  const bridge = new AssistantMessageComponent(); chat.addChild(bridge);
  bridge.updateContent(message(), true); chat.addChild(b);
  const targets = detach.targets().filter(t => t.kind !== "group");
  expect(detach.targets().some(t => t.kind === "group")).toBe(false);
  bridge.updateContent(message(), false);
  expect(render(chat)).toContain("Read same (2 lines)");
  expect(bridge.render(120)).toEqual([]);
  detach.targets()[0]!.setExpanded(true);
  expect(detach.targets().filter(t => t.kind !== "group")).toEqual(targets);
  b.setExpanded(true); expect(b.render(120).slice(1)).toEqual(projectedBody);
  bridge.updateContent(message([call, { type: "text", text: "Actual explanation" }]), false);
  expect(detach.targets().some(t => t.kind === "group")).toBe(false);
  expect(render(chat)).toContain("Actual explanation");
  if (messageAppearance === "codex") expect(render(chat)).toContain("•  Actual explanation");
  expect(detach.targets().filter(t => t.kind !== "group")).toEqual(targets);
  expect(b.render(120).slice(2)).toEqual(projectedBody);
  chat.removeChild(bridge);
  expect(render(chat)).toContain("Read same (2 lines)");
  detach();
  expect(b.render(120)).toEqual(body);
});

it.each(["read", "write", "edit"])("groups restored %s calls across separate empty assistant responses and survives detach/reattach", (name) => {
  const { chat, attach } = fixture();
  const first = assistant(), second = assistant();
  const original = second.updateContent;
  chat.addChild(first); chat.addChild(tool("a", name, "/tmp", false)); chat.addChild(second); chat.addChild(tool("b", name, "/tmp", false));
  let detach = attach();
  const expected = name === "read" ? "Read (2 calls; 2 lines)" : name === "write" ? "Wrote (2 calls)" : "Edited (2 calls)";
  expect(render(chat)).toContain(expected);
  detach.targets()[0]!.setExpanded(true);
  if (name !== "read") {
    expect(render(chat)).toContain(name === "write" ? "Wrote a" : "Edited a");
    expect(render(chat)).not.toContain("(1 line)");
  }
  detach(); expect(second.updateContent).toBe(original);
  detach = attach(); expect(render(chat)).toContain(expected);
  chat.clear(); expect(second.updateContent).toBe(original);
  chat.addChild(tool("c", name)); chat.addChild(assistant()); chat.addChild(tool("d", name));
  expect(render(chat)).toContain(name === "read" ? "Read 2 files (2 lines)" : name === "write" ? "Wrote 2 files" : "Edited 2 files");
  detach();
});

it("keeps real text, thinking, truncation notices, opaque empty components and user text as boundaries", () => {
  const { chat, attach } = fixture();
  const notice = new CustomMessageComponent({ role: "custom", customType: "fixture-notice", content: "Native transcript notice", display: true, timestamp: 0 });
  const boundaries = [assistant([call, { type: "text", text: "explanation" }]), assistant([call, { type: "thinking", thinking: "reasoning" }]),
    assistant([call], false, "length"), notice, new Container(), new Text("User message", 0, 0)];
  for (const boundary of boundaries) {
    chat.clear();
    const first = tool("a"), last = tool("b"), native = boundary.render(120);
    chat.addChild(first); chat.addChild(boundary); chat.addChild(last);
    const detach = attach();
    expect(detach.targets().map(target => target.kind === "group")).toEqual([false, false]);
    expect(chat.render(120)).toEqual([...first.render(120), ...native, ...last.render(120)]);
    detach();
  }
});

it("does not bridge across an assistant lookalike or a native assistant with replaced drawing", () => {
  const { chat, attach } = fixture();
  const lookalike = new (class AssistantMessageComponent extends Container {
    readonly isStreaming = false;
    readonly hasToolCalls = true;
    readonly contentContainer = new Container();
    constructor() { super(); this.addChild(this.contentContainer); }
    updateContent() {}
  })();
  const bridge = assistant();
  const a = tool("a"), b = tool("b"), c = tool("c");
  chat.addChild(a); chat.addChild(lookalike); chat.addChild(b); chat.addChild(bridge); chat.addChild(c);
  const detach = attach();
  expect(detach.targets().map(target => target.kind === "group")).toEqual([false, true]);

  bridge.render = () => ["Foreign assistant text"];
  bridge.updateContent(message(), false);
  expect(render(chat)).toContain("Foreign assistant text");
  expect(detach.targets().map(target => target.kind === "group")).toEqual([false, false, false]);
  detach();
});

it("leaves a renderer-owned container and its tools intact during append and reconciliation", () => {
  const { chat, attach } = fixture();
  const opaque = new Container();
  opaque.addChild(new Text("Renderer-owned tool list", 0, 0));
  const nested = tool("nested");
  opaque.addChild(nested);
  const native = opaque.render(120);

  const detach = attach();
  const first = tool("a"), last = tool("b");
  chat.addChild(first); chat.addChild(opaque); chat.addChild(last);
  expect(detach.targets().map(target => target.label)).toEqual([expect.stringContaining("Read a"), expect.stringContaining("Read b")]);
  expect(chat.render(120)).toEqual([...first.render(120), ...native, ...last.render(120)]);

  chat.removeChild(opaque);
  expect(detach.targets().map(target => target.kind)).toEqual(["group"]);
  expect(opaque.render(120)).toEqual(native);
  detach();
});

it("counts lexical requested files, preserves call-based partial provenance and width limits", () => {
  const { chat, attach } = fixture();
  const a = tool("same"), b = tool("/tmp/same"), c = tool("other");
  c.updateResult({ content: [{ type: "text", text: "failure" }], isError: true });
  chat.addChild(a); chat.addChild(assistant()); chat.addChild(b); chat.addChild(assistant()); chat.addChild(c);
  const detach = attach();
  expect(render(chat)).toContain("Read (3 calls; 2 lines from 2 reads) — 1 failed");
  for (let width = 1; width <= 120; width++) {
    const row = chat.render(width)[1]!;
    expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    if (row.includes("2 lines")) expect(row).toContain("from 2 reads");
  }
  b.updateArgs({ path: "/tmp/third" });
  expect(render(chat)).toContain("Read (3 calls; 2 lines from 2 reads) — 1 failed");
  b.updateArgs({});
  expect(render(chat)).toContain("Read (3 calls; 1 line from 1 read) — 1 failed");
  detach();
});

it("retains a later foreign assistant wrapper after detach and refuses an unpatchable boundary", () => {
  const { root, chat, attach } = fixture();
  const bridge = assistant(); chat.addChild(tool("a")); chat.addChild(bridge); chat.addChild(tool("b"));
  const detach = attach();
  const wrapped = bridge.updateContent;
  const foreign: typeof wrapped = function (this: AssistantMessageComponent, ...args) { return wrapped.apply(this, args); };
  bridge.updateContent = foreign;
  detach(); expect(bridge.updateContent).toBe(foreign);
  bridge.updateContent(message([{ type: "text", text: "native after detach" }]), false);
  expect(render(chat)).toContain("native after detach");
  chat.clear();
  const fixed = assistant();
  Object.defineProperty(fixed, "updateContent", { value: fixed.updateContent, writable: false });
  chat.addChild(tool("a")); chat.addChild(fixed); chat.addChild(tool("b"));
  const onUnsupported = vi.fn();
  const release = attachTranscriptPresentation(root, { getTheme: () => theme, requestRender: vi.fn(), onUnsupported });
  expect(onUnsupported).toHaveBeenCalledOnce();
  expect(release.targets().some(target => target.kind === "group")).toBe(false);
  release();
});

it("does not reopen a closed earlier group whose native members remain expanded", () => {
  const { chat, attach } = fixture();
  const a = tool("a"), b = tool("b"); a.setExpanded(true); b.setExpanded(true);
  chat.addChild(a); chat.addChild(b);
  const detach = attach(); const earlier = detach.targets()[0]!;
  earlier.setExpanded(false);
  chat.addChild(new Text("Next user message", 0, 0)); chat.addChild(tool("c"));
  const bridge = assistant([call], true); chat.addChild(bridge); chat.addChild(tool("d"));
  bridge.updateContent(message(), false);
  expect(earlier.expanded).toBe(false);
  expect(detach.targets()[0]).toBe(earlier);
  detach();
});

it("keeps different working directories distinct and does not claim file identity for unsupported paths", () => {
  const { chat, attach } = fixture();
  const a = tool("same", "read", "/tmp/a"), b = tool("same", "read", "/tmp/b");
  chat.addChild(a); chat.addChild(b);
  const detach = attach();
  expect(render(chat)).toContain("Read 2 files (2 lines)");
  b.updateArgs({ path: "/tmp/a/same" });
  expect(render(chat)).toContain("Read same (2 lines)");
  b.updateArgs({ path: "file:///tmp/a/same" });
  expect(render(chat)).toContain("Read (2 calls; 2 lines)");
  detach();
});

it("counts observed text but not a restored relative path against the viewer's directory", () => {
  const { chat, attach } = fixture();
  const a = tool("same", "read", "/tmp/viewer", false), b = tool("/tmp/viewer/same", "read", "/tmp/viewer");
  const recorded = { role: "toolResult" as const, toolName: "read", toolCallId: "same", timestamp: 0,
    content: [{ type: "text", text: "" }], isError: false };
  a.updateResult(recorded);
  chat.addChild(a); chat.addChild(b);
  const detach = attach();
  try {
    detach.targets()[0]!.setExpanded(true);
    expect(render(chat)).toContain("Read (2 calls; 1 line)");
    expect(render(chat)).toContain("Read same (0 lines)");

    recorded.content[0]!.text = "first\nsecond";
    a.updateResult(recorded);
    expect(render(chat, 100)).toContain("Read (2 calls; 3 lines)");
    expect(render(chat, 100)).toContain("Read same (2 lines)");

    a.updateArgs({ path: "/tmp/viewer/same" });
    expect(render(chat)).toContain("Read /tmp/viewer/same (3 lines)");
  } finally { detach(); }
});

it.each(["aborted", "unfinished"])("does not assume the viewer's directory for %s restored Read", state => {
  const { chat, attach } = fixture();
  const cwd = "/tmp/viewer";
  const restored = new ToolExecutionComponent("read", "saved", { path: "same" }, {}, createReadToolDefinition(cwd),
    { requestRender: vi.fn() } as never, cwd);
  if (state === "aborted") restored.updateResult({content: [{type: "text", text: "Operation aborted"}], isError: true});
  chat.addChild(restored);
  chat.addChild(tool("/tmp/viewer/same"));
  const detach = attach();
  try {
    const rendered = render(chat);
    expect(rendered).toMatch(/Read(?:ing)? \(2 calls;/);
    expect(rendered).toContain("1 line from 1 read");
  } finally { detach(); }
});

it("rechecks a middle insertion, equal-length array changes and reported rewrites before paint", () => {
  const {chat, attach} = fixture();
  for (const path of ["a", "b", "c", "d"]) chat.addChild(tool(path));
  const view = attach();
  try {
    const split = () => expect(render(chat).match(/Read 2 files/g)).toHaveLength(2);
    expect(render(chat)).toContain("Read 4 files");
    const barrier = new Text("inserted", 0, 0);
    chat.children.splice(2, 0, barrier);
    split();
    chat.children = chat.children.with(2, assistant());
    expect(render(chat)).toContain("Read 4 files");
    chat.children[2] = barrier;
    view.orderChanged();
    split();
    chat.removeChild(barrier);
    expect(render(chat)).toContain("Read 4 files");
  } finally { view(); }
});

it("keeps the folded run during a rebuild, and reads a native middle insertion before drawing", () => {
  const {chat, attach} = fixture();
  const banner = new Text("Old banner", 0, 0), a = tool("a"), b = tool("b"), c = tool("c");
  a.setExpanded(true);
  b.setExpanded(true);
  for (const child of [banner, a, b]) chat.addChild(child);
  const detach = attach();
  try {
    const group = detach.targets()[0]!;
    expect(group.kind).toBe("group");
    group.setExpanded(false);

    chat.children[0] = new Text("Updated banner", 0, 0);
    c.setExpanded(true);
    chat.addChild(c);
    expect(detach.targets()).toEqual([group]);
    expect(group.expanded).toBe(false);
    expect(render(chat)).toContain("Read 3 files");

    chat.children.splice(chat.children.indexOf(b), 0, new Text("Native middle entry", 0, 0));
    const [first, remainder] = detach.targets();
    expect(first?.kind).toBe("item");
    expect(first?.label).toContain("Read a");
    expect(remainder?.kind).toBe("group");
    expect(remainder?.expanded).toBe(false);
    remainder!.setExpanded(true);
    const members = detach.targets().filter(target => target.parent === remainder);
    expect(members.map(member => member.label)).toEqual([expect.stringContaining("Read b"), expect.stringContaining("Read c")]);
    expect(members.every(member => member.expanded)).toBe(true);
    expect(render(chat)).toContain("Native middle entry");

    remainder!.setExpanded(false);
    const d = tool("d");
    d.setExpanded(true);
    chat.addChild(d);
    chat.removeChild(b);
    expect(detach.targets()).toEqual([first, remainder]);
    expect(remainder?.expanded).toBe(false);
  } finally { detach(); }
});

it.each([true, false])("transfers header choice through a surviving member only while a header exists (intermediate singleton: %s)", singleton => {
  const {chat, attach} = fixture();
  const a = tool("a"), b = tool("b"), c = tool("c");
  chat.addChild(a); chat.addChild(b);
  const view = attach();
  view.targets()[0]!.setExpanded(true);
  if (singleton) {
    chat.removeChild(a);
    expect(view.targets().map(t => t.kind)).toEqual(["item"]);
    chat.addChild(c);
  } else chat.children.splice(0, 2, b, c);
  const [header] = view.targets();
  expect(header?.kind).toBe("group");
  expect(header?.expanded).toBe(!singleton);
  expect(view.targets().filter(t => t.kind === "item").every(t => !t.expanded)).toBe(true);
  view();
});

it("transfers open choices but retires the original control on split and merge", () => {
  const {chat, attach} = fixture();
  for (const name of ["a", "b", "c", "d"]) chat.addChild(tool(name));
  const view = attach();
  const before = view.targets()[0]!;
  before.setExpanded(true);
  chat.children.splice(2, 0, new Text("note", 0, 0));
  const split = view.targets().filter(t => t.kind === "group");
  expect(split.map(t => t.expanded)).toEqual([true, true]);
  expect(split).not.toContain(before);
  split[0]!.setExpanded(false);
  chat.children.splice(2, 1);
  const merged = view.targets()[0]!;
  expect(merged.expanded).toBe(true);
  expect(split).not.toContain(merged);
  view();
});
