import { expect, it, vi } from "vitest";
import { CompactionSummaryMessageComponent, getMarkdownTheme, initTheme, InteractiveMode, SessionManager, VERSION,
  type ExtensionFactory, type MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Text } from "@earendil-works/pi-tui";
import * as producer from "../../src/compaction/producer.js";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { compactionFixture, checkpointDetails, usage } from "./fixtures/compaction.js";
import { piCapabilities } from "../fixtures/pi-capabilities.js";
import { nextPresentation } from "../fixtures/chat-presentation.js";

function setOutputPad(mode: Awaited<ReturnType<typeof compactionFixture>>["mode"], pad: number) {
  if (typeof mode.outputPad !== "number") return;
  mode.outputPad = pad;
  for (const node of mode.chatContainer.children)
    if ("setOutputPad" in node && typeof node.setOutputPad === "function") node.setOutputPad(pad);
}

it.each(["replay", "live"])("follows Pi's summary-only Markdown policy on %s checkpoints", async kind => {
  const first = vi.fn<MarkdownTransformer>(text => "FIRST " + text);
  const last = vi.fn<MarkdownTransformer>((text, context) => kind === "live" ? "" : text + " LAST " + context.availableWidth);
  const summary = (transform: MarkdownTransformer): ExtensionFactory =>
    pi => { pi.registerMarkdownTransformer(transform, {messageTypes: ["summary"]}); };
  const f = await compactionFixture({
    beforeProduct: [summary(first), summary(() => { throw new Error("declined"); })],
    afterProduct: [summary(vi.fn<MarkdownTransformer>()), summary(last)],
  });
  f.draw();
  const cp = f.checkpoint("SOURCE");
  if (cp.type !== "compaction" || !cp.usage) throw new Error("Missing checkpoint fixture");
  f.display(cp.id, "LINKED");
  if (kind === "live") {
    const {summary, firstKeptEntryId, tokensBefore, usage} = cp;
    await f.mode.handleEvent({type: "compaction_end", reason: "threshold", aborted: false, willRetry: false,
      result: {summary, firstKeptEntryId, tokensBefore, usage}});
  } else f.draw();

  expect(f.render()).toContain("▸ Compacted from");
  expect(first).not.toHaveBeenCalled();
  f.mode.setToolsExpanded(true);
  const render = (width: number) => {
    first.mockClear(); last.mockClear();
    const text = f.lines(width).join("\n");
    expect(text).toMatch(/Compacted from 42,123 tokens/);
    expect(text).toContain("1.8k tokens billed");
    expect(text).toContain("LINKED");
    return {first: first.mock.calls, last: last.mock.calls, shown: text.match(/(?:FIRST )?SOURCE(?: LAST \d+)?/g)};
  };
  const inspect = () => {
    setOutputPad(f.mode, 0);
    const wide = render(84), narrow = render(57);
    setOutputPad(f.mode, 3);
    const padded = render(57);
    f.mode.setToolsExpanded(false); f.mode.setToolsExpanded(true);
    const reopened = render(57);
    first.mockClear(); last.mockClear();
    f.lines(6);
    return {wide, narrow, padded, reopened, constrained: last.mock.calls[0]?.[1].availableWidth};
  };
  const custom = inspect();
  await f.owner.session.extensionRunner.emit({type: "session_shutdown", reason: "quit"});
  expect(custom).toEqual(inspect());
  if (piCapabilities(VERSION).summaryTransforms) {
    const replay = kind === "replay";
    const context = {messageType: "summary", isStreaming: false, availableWidth: 51,
      messageId: replay ? cp.id : undefined, timestamp: replay ? cp.timestamp : undefined};
    expect(custom.padded).toEqual({first: [["SOURCE", context]], last: [["FIRST SOURCE", context]],
      shown: replay ? ["FIRST SOURCE LAST 51"] : null});
    expect(custom.constrained).toBe(1);
  } else expect(custom.padded).toEqual({first: [], last: [], shown: ["SOURCE"]});
  expect(cp.summary).toBe("SOURCE");
});

it("leaves Pi's checkpoint and controls intact when another component shares the insertion", async () => {
  const f = await compactionFixture();
  const chat = f.mode.chatContainer, add = chat.addChild.bind(chat);
  const hook = vi.spyOn(chat, "addChild").mockImplementation(child => {
    add(child);
    if (child instanceof CompactionSummaryMessageComponent) add(new Text("OTHER OUTPUT", 0, 0));
  });
  f.checkpoint("NATIVE SUMMARY");
  try { f.draw(); } finally { hook.mockRestore(); }
  expect(f.render()).toContain("OTHER OUTPUT");
  expect(f.render()).not.toContain("NATIVE SUMMARY");
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/NATIVE SUMMARY|OTHER OUTPUT|1\.8k tokens billed/g))
    .toEqual(["NATIVE SUMMARY", "OTHER OUTPUT", "1.8k tokens billed"]);
});

it("uses Pi's own key hints for the one expanded checkpoint render", async () => {
  const calls: {expanded: boolean; hint: string}[] = [];
  const f = await compactionFixture({renderer(_entry, _theme, expanded, options) {
    const hint = options.keyText?.("app.tools.expand") ?? "no key helper";
    calls.push({expanded, hint});
    return new Text("Detail: " + hint, 0, 0);
  }});
  f.display(f.checkpoint().id);
  f.draw();
  expect(f.render()).not.toContain("Detail:");
  const hint = calls[0]!.hint;
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("Detail: " + hint);
  expect(calls).toEqual([{expanded: false, hint}, {expanded: true, hint}]);
});

it.each(["unsupported", "unlinked"] as const)("keeps a native entry if it becomes %s before placement", async reason => {
  let attempts = 0;
  const f = await compactionFixture({renderer(entry, _theme, expanded) {
    if (!expanded) return new Text("NATIVE ENTRY", 0, 0);
    attempts++;
    Reflect.deleteProperty(entry.data as object, "compactionEntryId");
    return new Text("STALE DETAIL", 0, 0);
  }});
  const cp = f.checkpoint(), entry = f.manager.getEntry(f.display(cp.id))!;
  f.mode.renderSessionEntries([entry]);
  if (reason === "unsupported") Object.defineProperty(f.mode.chatContainer.children[0]!, "hasContent", {value: undefined});
  f.mode.renderSessionEntries([cp]);
  expect(f.render().match(/NATIVE ENTRY|STALE DETAIL/g)).toEqual(["NATIVE ENTRY"]);
  expect(attempts).toBe(reason === "unsupported" ? 0 : 1);
});

it("attaches the product before the first tool-free source render and preserves every original record", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  f.display(cp.id); f.display(cp.id, "PROVIDER BILLING", "usage");
  const original = JSON.stringify(f.manager.getEntries());
  f.draw();
  expect(f.lines()).toEqual(["", "▸ Compacted from 42,123 tokens"]);
  f.mode.setToolsExpanded(true);
  const opened = f.render();
  expect(opened).toContain("Original checkpoint summary");
  expect(opened).toContain("PRODUCER EXPLANATION");
  expect(opened).toContain("PROVIDER BILLING");
  expect(opened).toContain("1.8k tokens billed");
  expect(JSON.stringify(f.manager.getEntries())).toBe(original);
});

it.each(["open", "folded", "closing", "reopening"] as const)("refreshes retained checkpoint details on the first paint after invalidation (%s)", async state => {
  const native = await compactionFixture({product: false});
  native.checkpoint(); native.draw();
  const billing = () => native.mode.chatContainer.render(100).find(line => line.includes("tokens billed"));
  expect(billing()).toBeDefined();
  const invalidate = vi.fn();
  let builds = 0;
  const f = await compactionFixture({renderer(_entry, theme, expanded) {
    const detail = new Text(theme.fg("customMessageLabel", "LINKED DETAIL"), 0, 0);
    if (!expanded) return detail;
    builds++;
    return {render: width => detail.render(width), invalidate};
  }});
  const cp = f.checkpoint("# Summary heading");
  f.display(cp.id); f.draw(); f.mode.setToolsExpanded(true);
  const details = () => f.mode.chatContainer.render(100).filter(line => /Summary heading|tokens billed|LINKED DETAIL/.test(line));
  const dark = details();
  expect(dark).toHaveLength(3);
  if (state !== "open") {
    f.mode.setToolsExpanded(false);
    if (state !== "closing") expect(details()).toEqual([]);
    if (state === "reopening") f.mode.setToolsExpanded(true);
  }
  const before = builds;
  try {
    initTheme("light", false);
    native.mode.ui.invalidate();
    f.mode.ui.invalidate(); f.mode.ui.invalidate();
    expect(builds).toBe(before);
    expect(invalidate).toHaveBeenCalledTimes(2);
    if (state === "folded") expect(details()).toEqual([]);
    if (state === "folded" || state === "closing") f.mode.setToolsExpanded(true);
    const first = details();
    expect(details()).toEqual(first);
    expect(builds).toBe(before + 1);
    f.draw(); f.mode.setToolsExpanded(true);
    const fresh = details();
    expect(fresh).toHaveLength(3);
    expect(fresh[0]).not.toEqual(dark[0]);
    expect(fresh[2]).not.toEqual(dark[2]);
    // Older Pi versions capture billing colors at construction, even in the native chat.
    expect(first).toEqual([fresh[0], billing(), fresh[2]]);
  } finally { initTheme("dark", false); }
});

it.each(["throws", "declines"])("returns an expanded notice to Pi when refresh %s, then relinks it", async failure => {
  let decline = false;
  const f = await compactionFixture({renderer(_entry, _theme, expanded) {
    if (expanded && decline) {
      if (failure === "throws") throw new Error("Cannot refresh");
      return undefined;
    }
    return new Text(expanded ? "LINKED DETAIL" : "NATIVE DETAIL", 0, 0);
  }});
  f.display(f.checkpoint().id); f.draw(); f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("LINKED DETAIL");
  decline = true;
  f.mode.ui.invalidate();
  const failed = f.render();
  expect(failed).toContain("Original checkpoint summary");
  expect(failed).toContain("tokens billed");
  expect(failed).not.toMatch(/LINKED DETAIL|NATIVE DETAIL/);
  expect(failed.includes("Cannot refresh")).toBe(failure === "throws");
  decline = false;
  f.mode.ui.invalidate();
  f.mode.setToolsExpanded(false);
  expect(f.render()).not.toMatch(/LINKED DETAIL|NATIVE DETAIL|Cannot refresh/);
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/LINKED DETAIL/g)).toEqual(["LINKED DETAIL"]);
});

it.each(["click", "round trip", "during render"])("retries a declined detail only after a new signal: %s", async signal => {
  let attempts = 0, ready = false;
  const f = await compactionFixture({renderer(_entry, _theme, expanded) {
    if (!expanded) return new Text("OUTSIDE", 0, 0);
    attempts++;
    if (ready) return new Text("INSIDE", 0, 0);
    if (signal === "during render" && attempts === 1) f.mode.ui.invalidate();
    return undefined;
  }});
  f.display(f.checkpoint().id); f.draw();
  const click = () => {
    const height = f.lines().length;
    const event = {type: "click", button: "left", x: 0, y: 1, width: 100, height,
      screenX: 0, screenY: 1, shift: false, alt: false, ctrl: false} as const;
    expect(f.mode.chatContainer.handleMouse(event)?.handled).toBe(true);
  };
  if (signal !== "during render") {
    expect(f.render()).toContain("OUTSIDE");
    expect(f.render()).toContain("OUTSIDE");
    expect(attempts).toBe(1);
  }
  if (signal === "click") {
    click();
    expect(f.render()).toContain("OUTSIDE");
    expect(attempts).toBe(2);
    click(); f.render();
    expect(attempts).toBe(2);
  }
  ready = true;
  // Pi also opens the original notice once while it is still in the chat.
  const expected = attempts + (signal === "round trip" ? 2 : 1);
  if (signal === "round trip") { f.mode.setToolsExpanded(true); f.mode.setToolsExpanded(false); }
  if (signal === "click") click();
  expect(f.render()).not.toContain("OUTSIDE");
  expect(attempts).toBe(expected);
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/INSIDE/g)).toEqual(["INSIDE"]);
  expect(attempts).toBe(expected);
});

it("refreshes a reused native body and restores summary padding before the next native draw", async () => {
  let style = "OLD", returnNative = false;
  const f = await compactionFixture({renderer(_entry, _theme, expanded) {
    return expanded && !returnNative ? new Text("EMBEDDED", 0, 0) : body;
  }});
  const body = new Markdown("**DETAIL**", 0, 0, {...getMarkdownTheme(), bold: text => style + text});
  const cp = f.checkpoint(), notice = f.manager.getEntry(f.display(cp.id))!;
  f.mode.renderSessionEntries([notice]);
  expect(f.render()).toContain("OLDDETAIL");
  f.mode.renderSessionEntries([cp]);
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("EMBEDDED");
  style = "NEW";
  f.mode.ui.invalidate();
  setOutputPad(f.mode, 3);
  returnNative = true;
  await f.owner.session.extensionRunner.emit({type: "session_shutdown", reason: "quit"});
  const restored = f.lines();
  expect(restored.join("\n")).toContain("NEWDETAIL");
  f.draw();
  const summary = (lines: string[]) => lines.find(line => line.includes("Original checkpoint summary"));
  expect(summary(restored)).toBeDefined();
  expect(summary(restored)).toBe(summary(f.lines()));
});

it("keeps the checkpoint independently usable when tool-row attachment fails", async () => {
  const f = await compactionFixture({rejectToolAttachment: true, extraTools: ["read"]});
  const cp = f.checkpoint();
  f.display(cp.id);
  f.manager.appendMessage({role: "assistant", content: [{type: "toolCall", id: "native-read", name: "read", arguments: {path: "fallback.txt"}}],
    api: "openai-codex-responses", provider: "openai-codex", model: "fixture", usage: usage(), stopReason: "toolUse", timestamp: 1});
  f.manager.appendMessage({role: "toolResult", toolCallId: "native-read", toolName: "read", isError: false, timestamp: 2,
    content: [{type: "text", text: "NATIVE READ RESULT"}]});
  const original = JSON.stringify(f.manager.getEntries());
  f.draw();
  expect(f.lines()).toContain("▸ Compacted from 42,123 tokens");
  expect(f.render()).not.toMatch(/▸ Read .*fallback\.txt|Original checkpoint summary|PRODUCER EXPLANATION/);

  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("Original checkpoint summary");
  expect(f.render()).toContain("PRODUCER EXPLANATION");
  expect(f.render()).toContain("NATIVE READ RESULT");
  expect(JSON.stringify(f.manager.getEntries())).toBe(original);
});

it("separates a checkpoint from neighboring content in the native transcript", async () => {
  const f = await compactionFixture(); f.checkpoint();
  const original = JSON.stringify(f.manager.getEntries());
  f.draw();
  f.mode.chatContainer.children.unshift(new Text("PRECEDING ACTIVITY", 0, 0));
  f.mode.chatContainer.addChild(new Text("FOLLOWING MESSAGE", 0, 0));
  const collapsed = ["PRECEDING ACTIVITY", "", "▸ Compacted from 42,123 tokens", "FOLLOWING MESSAGE"];

  expect(f.lines()).toEqual(collapsed);
  f.mode.setToolsExpanded(true);
  expect(f.lines().slice(0, 3)).toEqual(["PRECEDING ACTIVITY", "", "▾ Compacted from 42,123 tokens"]);
  expect(f.render()).toContain("Original checkpoint summary");
  f.mode.setToolsExpanded(false);
  expect(f.lines().slice(0, collapsed.length)).toEqual(collapsed);
  expect(f.render()).not.toContain("Original checkpoint summary");
  expect(JSON.stringify(f.manager.getEntries())).toBe(original);
});

it("reconstructs the same ID and native bulk state on reload without relying on a new UI context", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  f.display(cp.id); f.draw(); f.mode.setToolsExpanded(true);
  const before = f.manager.getEntries();
  await f.owner.session.reload({ beforeSessionStart: () => f.mode.rebuildChatFromMessages() });
  expect(f.render()).toContain("Original checkpoint summary");
  expect(f.render().match(/Compacted from 42,123 tokens/g)).toHaveLength(1);
  expect(f.manager.getEntries()).toEqual(before);
  f.mode.setToolsExpanded(false);
  expect(f.lines().slice(0, 2)).toEqual(["", "▸ Compacted from 42,123 tokens"]);
  expect(f.render()).not.toContain("Original checkpoint summary");
  expect(f.render()).not.toContain("PRODUCER EXPLANATION");
});

it("preserves independent per-ID disclosure across history reconstruction and ignores retired headers", async () => {
  const f = await compactionFixture(), cp = f.checkpoint(); f.display(cp.id); f.draw();
  expect(f.render()).toContain("▸ Compacted from 42,123 tokens");
  const row = f.mode.chatContainer.children[0] as Container;
  const view = row.children[0] as Container, header = view.children.find(component => component.handleMouse)!;
  const click = () => header.handleMouse?.({ type: "click", button: "left", x: 0, y: 0, width: 100, height: 1,
    screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false });
  click();
  expect(f.render()).toContain("Original checkpoint summary");
  f.mode.rebuildChatFromMessages();
  expect(f.render()).toContain("Original checkpoint summary");
  const before = f.lines();
  click();
  expect(f.lines()).toEqual(before);
});

it.each([false, true])("shares the active route across checkpoints (native fallback: %s)", async rejectToolAttachment => {
  const f = await compactionFixture({rejectToolAttachment});
  const first = f.checkpoint("Earlier summary");
  f.manager.appendMessage({role: "user", content: "Retained user content", timestamp: 1});
  f.checkpoint("[OpenAI native compaction checkpoint]", checkpointDetails, first.id);
  f.draw();
  f.mode.setToolsExpanded(true);
  const route = vi.spyOn(producer, "currentRoute");
  const reset = vi.spyOn(Markdown.prototype, "setText");
  try {
    expect(f.render().match(/Compacted from 42,123 tokens/g)).toHaveLength(2);
    expect(route).toHaveBeenCalledOnce();
    reset.mockClear();
    expect(f.render()).toContain("Earlier summary");
    expect(route).toHaveBeenCalledTimes(2);
    expect(reset).not.toHaveBeenCalledWith("Earlier summary");
  } finally {
    route.mockRestore();
    reset.mockRestore();
  }
});

it("updates a live route warning without transcript reconstruction and follows the latest raw checkpoint", async () => {
  const f = await compactionFixture(), first = f.checkpoint("[OpenAI native compaction checkpoint]");
  f.manager.appendMessage({ role: "user", content: "Retained user content", timestamp: 1 });
  const latest = f.checkpoint("[OpenAI native compaction checkpoint]", checkpointDetails, first.id);
  f.draw();
  const auth = vi.spyOn(f.modelRuntime, "checkAuth").mockResolvedValue({ type: "api_key" });
  await f.owner.session.setModel({ ...f.owner.session.model!, provider: "anthropic", api: "anthropic-messages" }, { persist: false });
  auth.mockRestore();
  const context = vi.spyOn(f.manager, "buildContextEntries").mockImplementation(() => { throw new Error("No full context reads during paint"); });
  expect(f.render().match(/Current model cannot reuse checkpoint/g)).toHaveLength(1);
  expect(f.render()).toContain("Compacted from 42,123 tokens · ⚠ Current model cannot reuse checkpoint");
  expect(context).not.toHaveBeenCalled(); context.mockRestore();
  f.checkpoint("Portable latest summary", undefined);
  f.draw();
  expect(f.render()).not.toContain("Current model cannot reuse checkpoint");
  expect(f.manager.getEntry(latest.id)?.type).toBe("compaction");
});

it("places both notices without route metadata and preserves the renderer-owned layout", async () => {
  const f = await compactionFixture({renderer(entry) {
    const body = new Box(3, 1);
    body.addChild(new Text((entry.data as {content: string}).content, 0, 0));
    return body;
  }});
  const cp = f.checkpoint("Summary with unknown engine", { strategy: "unknown" });
  f.display(cp.id, "LINKED EXPLANATION");
  f.display(cp.id, "LINKED USAGE", "usage");
  f.display(cp.id, "UNKNOWN ROLE", "future-role");
  f.display("missing-checkpoint", "UNLINKED DETAIL");
  const entries = JSON.stringify(f.manager.getEntries());
  f.draw();
  expect(f.lines()).toContain("▸ Compacted from 42,123 tokens");
  expect(f.render()).not.toMatch(/LINKED EXPLANATION|LINKED USAGE/);
  expect(f.render().match(/UNKNOWN ROLE|UNLINKED DETAIL/g)).toEqual(["UNKNOWN ROLE", "UNLINKED DETAIL"]);

  f.mode.setToolsExpanded(true);
  const lines = f.lines(), expanded = lines.join("\n");
  expect(lines).toContain("   LINKED EXPLANATION");
  expect(lines).toContain("   LINKED USAGE");
  expect(expanded.match(/LINKED EXPLANATION|LINKED USAGE|UNKNOWN ROLE|UNLINKED DETAIL/g))
    .toEqual(["LINKED EXPLANATION", "LINKED USAGE", "UNKNOWN ROLE", "UNLINKED DETAIL"]);
  expect(expanded).toContain("1.8k tokens billed");
  expect(expanded).not.toContain("Current model cannot reuse checkpoint");
  expect(JSON.stringify(f.manager.getEntries())).toBe(entries);
});

it("leaves both native cards in place when two additions refer to the same notice", async () => {
  let added = false;
  const f = await compactionFixture({ renderer(entry, _theme, expanded) {
    if (!expanded && !added) {
      added = true;
      const renderer = () => new Text("SECONDARY CARD", 0, 0);
      f.mode.chatContainer.addChild(Object.assign(renderer(), { entry, renderer }));
    }
    return new Text("PRIMARY CARD", 0, 0);
  } });
  const cp = f.checkpoint();
  f.display(cp.id);
  f.draw();

  expect(f.render().match(/SECONDARY CARD|PRIMARY CARD/g)).toEqual(["SECONDARY CARD", "PRIMARY CARD"]);
});

it("checks earlier placements after the last linked renderer has run", async () => {
  let removeEarlier: (() => void) | undefined;
  const f = await compactionFixture({ renderer(entry, _theme, expanded) {
    const { content } = entry.data as { content: string };
    if (expanded && content === "LATER DETAIL") removeEarlier?.();
    return new Text(content, 0, 0);
  } });
  const cp = f.checkpoint();
  f.display(cp.id, "EARLIER DETAIL");
  f.draw();

  const chat = f.mode.chatContainer, earlier = chat.children.at(-1)!;
  removeEarlier = () => chat.removeChild(earlier);
  const later = f.manager.getEntry(f.display(cp.id, "LATER DETAIL", "usage"))!;
  f.mode.renderSessionEntries([later]);
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/EARLIER DETAIL|LATER DETAIL/g)).toEqual(["LATER DETAIL"]);
});

it("keeps linked detail order when Pi remounts the first notice after the second", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  const first = f.manager.getEntry(f.display(cp.id, "FIRST DETAIL"));
  if (first?.type !== "custom") throw new Error("Missing fixture notice");
  f.draw();
  const chat = f.mode.chatContainer, firstSlot = chat.children.at(-1)!;

  const second = f.manager.getEntry(f.display(cp.id, "SECOND DETAIL", "usage"))!;
  f.mode.renderSessionEntries([second]);
  chat.removeChild(firstSlot);
  await f.mode.handleEvent({ type: "entry_appended", entry: first });

  expect(f.render()).not.toMatch(/FIRST DETAIL|SECOND DETAIL/);
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/FIRST DETAIL|SECOND DETAIL/g)).toEqual(["FIRST DETAIL", "SECOND DETAIL"]);
});

it("binds live notice events before a stream without changing the checkpoint fold", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  f.draw();
  const stream = new Text("STREAMING RESPONSE", 0, 0);
  f.mode.streamingComponent = stream;
  f.mode.chatContainer.addChild(stream);
  const entry = f.manager.getEntry(f.display(cp.id, "LIVE DETAIL"));
  if (entry?.type !== "custom") throw new Error("Missing fixture notice");
  try {
    await f.mode.handleEvent({type: "entry_appended", entry});
    const collapsed = f.render();
    expect(collapsed).toContain("STREAMING RESPONSE");
    expect(collapsed).not.toContain("LIVE DETAIL");
    f.mode.setToolsExpanded(true);
    const next = f.manager.getEntry(f.display(cp.id, "OPEN DETAIL", "usage"));
    if (next?.type !== "custom") throw new Error("Missing second fixture notice");
    await f.mode.handleEvent({type: "entry_appended", entry: next});
    expect(f.render().match(/LIVE DETAIL|OPEN DETAIL|STREAMING RESPONSE/g)).toEqual(["LIVE DETAIL", "OPEN DETAIL", "STREAMING RESPONSE"]);
  } finally { f.mode.streamingComponent = undefined; }
  f.draw();
  expect(f.render().match(/LIVE DETAIL|OPEN DETAIL/g)).toEqual(["LIVE DETAIL", "OPEN DETAIL"]);
});

it.each(["missing", "throws"] as const)("keeps the native notice when the expanded body is %s", async failure => {
  const f = await compactionFixture({ renderer: (entry, _theme, expanded) => {
    if (!expanded) return new Text((entry.data as {content: string}).content, 0, 0);
    if (failure === "throws") throw new Error("Fixture declined expanded body");
    return undefined;
  } });
  const cp = f.checkpoint();
  const entry = f.manager.getEntry(f.display(cp.id, "NATIVE DETAIL"));
  if (entry?.type !== "custom") throw new Error("Missing detail fixture");
  f.draw();
  const before = f.render();
  expect(before.match(/NATIVE DETAIL/g)).toEqual(["NATIVE DETAIL"]);
  const result = f.mode.chatContainer.handleMouse({ type: "click", button: "left", x: 0, y: 1,
    width: 100, height: f.lines().length, screenX: 0, screenY: 1, shift: false, alt: false, ctrl: false });
  expect(result?.handled).toBe(true);
  expect(f.render().match(/Original checkpoint summary|NATIVE DETAIL/g)).toEqual(["Original checkpoint summary", "NATIVE DETAIL"]);
  (entry.data as {content: string}).content = "REVISED DETAIL";
  expect(f.render().match(/NATIVE DETAIL|REVISED DETAIL/g)).toEqual(["REVISED DETAIL"]);
});

it("places a notice mounted before the compaction-end summary and restores it on detach", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  if (cp.type !== "compaction" || !cp.usage) throw new Error("Missing fixture checkpoint or billing");
  f.display(cp.id, "EARLY DETAIL");
  const {summary, firstKeptEntryId, tokensBefore, usage: billed} = cp;

  await f.mode.handleEvent({type: "compaction_end", reason: "threshold", aborted: false, willRetry: false,
    result: {summary, firstKeptEntryId, tokensBefore, usage: billed}});
  expect(f.render()).not.toContain("EARLY DETAIL");
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/Original checkpoint summary|1\.8k tokens billed|EARLY DETAIL/g))
    .toEqual(["Original checkpoint summary", "1.8k tokens billed", "EARLY DETAIL"]);

  await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  expect(f.render().match(/EARLY DETAIL|Original checkpoint summary/g)).toEqual(["EARLY DETAIL", "Original checkpoint summary"]);
});

it("does not copy a linked body into the checkpoint if the native slot cannot be replaced", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  const entry = f.manager.getEntry(f.display(cp.id, "FIXED SLOT DETAIL"));
  if (entry?.type !== "custom") throw new Error("Missing fixture notice");
  f.mode.renderSessionEntries([entry]);
  const children = f.mode.chatContainer.children;
  const descriptor = Object.getOwnPropertyDescriptor(children, "0")!;
  Object.defineProperty(children, "0", { ...descriptor, writable: false });
  try {
    f.mode.renderSessionEntries([cp]);
    f.mode.setToolsExpanded(true);
    expect(f.render().match(/FIXED SLOT DETAIL|Original checkpoint summary/g))
      .toEqual(["FIXED SLOT DETAIL", "Original checkpoint summary"]);
  } finally { Object.defineProperty(children, "0", descriptor); }
});

it.runIf(piCapabilities(VERSION).codemode)("allows Codemode and compaction to share discovery while keeping the checkpoint out of tool groups", async () => {
  const f = await compactionFixture({ code: true });
  const cp = f.checkpoint();
  f.manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "code", name: "codemode", arguments: { code: "return 1;" } }],
    api: "openai-codex-responses", provider: "openai-codex", model: "fixture", usage: usage(), stopReason: "toolUse", timestamp: 1 });
  f.manager.appendMessage({ role: "toolResult", toolCallId: "code", toolName: "codemode", isError: false, timestamp: 2,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
    details: { calls: [{ id: "code/1", name: "read", status: "ok", args: JSON.stringify({ path: "alpha.ts" }) }] } });
  f.draw(); f.mode.setToolsExpanded(true);
  const text = f.render();
  expect(text).toContain("Compacted from 42,123 tokens");
  expect(text).toContain("Read alpha.ts");
  expect(text.match(/Compacted from 42,123 tokens/g)).toHaveLength(1);
  expect(f.manager.getEntry(cp.id)?.type).toBe("compaction");
});

it("reattaches during actual new, fork and resume lifecycles", async () => {
  const f = await compactionFixture();
  const seed = (manager: SessionManager) => {
    const user = manager.appendMessage({ role: "user", content: "Lifecycle user", timestamp: 1 });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Lifecycle response" }], api: "openai-codex-responses",
      provider: "openai-codex", model: "fixture", usage: usage(), stopReason: "stop", timestamp: 2 });
    const cp = manager.appendCompaction("Lifecycle checkpoint", "", 42123, checkpointDetails, true, usage());
    return { user, cp };
  };
  let created: ReturnType<typeof seed> | undefined;
  await f.owner.newSession({ async setup(manager) { created = seed(manager); } });
  expect(f.render()).toContain("▸ Compacted from 42,123 tokens");
  await f.owner.fork(created!.user, { position: "at" });
  f.checkpoint(); f.mode.rebuildChatFromMessages();
  expect(f.render()).toContain("▸ Compacted from 42,123 tokens");
  const saved = SessionManager.create(f.directory, join(f.directory, "resume"));
  seed(saved); await f.owner.switchSession(saved.getSessionFile()!);
  expect(f.render()).toContain("▸ Compacted from 42,123 tokens");
});

async function cleanupFixture() {
  const warnings: string[] = [];
  const f = await compactionFixture({beforeProduct: [pi => {
    pi.on("session_start", (_event, ctx) => {
      vi.spyOn(ctx.ui, "notify").mockImplementation((message, level) => {
        if (level === "warning") warnings.push(message);
      });
    });
  }]});
  return {f, warnings};
}

it.each(["setExpanded", "invalidate"])("restores every original slot before one native redraw can fail at %s", async failure => {
  const {f, warnings} = await cleanupFixture(), cp = f.checkpoint();
  const originals = ["EARLY", "LATE"].map(content => f.manager.getEntry(f.display(cp.id, content))!);
  f.mode.renderSessionEntries(originals);
  const chat = f.mode.chatContainer;
  const [first, last] = chat.children;
  if (!first || !last) throw new Error("Missing native entries");
  f.mode.renderSessionEntries([cp]);
  expect(f.render()).not.toMatch(/EARLY|LATE/);
  const refresh = vi.spyOn(first, "invalidate");
  const invalidate = vi.spyOn(last, "invalidate");
  let restored = false;
  const fail = () => {
    restored = chat.children.includes(first) && chat.children.includes(last);
    throw new Error("Late redraw failed");
  };
  if (failure === "invalidate") invalidate.mockImplementationOnce(fail);
  else vi.spyOn(last as typeof last & {setExpanded(value: boolean): void}, "setExpanded").mockImplementationOnce(fail);
  await f.owner.session.extensionRunner.emit({type: "session_shutdown", reason: "quit"});
  expect(restored).toBe(true);
  expect(invalidate).toHaveBeenCalledOnce();
  expect(warnings).toEqual([]);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(f.render().match(/EARLY|LATE/g)).toEqual(["EARLY", "LATE"]);
});

it("restores the exact native view when the product is shut down", async () => {
  const f = await compactionFixture(), cp = f.checkpoint(); f.display(cp.id);
  f.draw();
  await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  const restored = f.lines();
  f.draw();
  expect(f.lines()).toEqual(restored);
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("Original checkpoint summary");
  expect(f.render()).toContain("PRODUCER EXPLANATION");
});

it("repaints a long transcript without rebuilding history or resolving commands again", async () => {
  const f = await compactionFixture();
  f.checkpoint("[OpenAI native compaction checkpoint]");
  for (let i = 0; i < 1000; i++) f.manager.appendMessage({ role: "user", content: "Owned long transcript", timestamp: 1 });
  f.draw(); f.render();
  const spies = [vi.spyOn(f.manager, "buildContextEntries"), vi.spyOn(f.manager, "getBranch"), vi.spyOn(f.manager, "getEntries")];
  const commands = vi.spyOn(f.owner.session.extensionRunner as unknown as { resolveRegisteredCommands(): unknown[] }, "resolveRegisteredCommands");
  const measure = () => {
    for (let i = 0; i < 5; i++) f.mode.chatContainer.render(100);
    const samples = [];
    for (let sample = 0; sample < 5; sample++) {
      const start = performance.now();
      for (let frame = 0; frame < 30; frame++) f.mode.chatContainer.render(100);
      samples.push((performance.now() - start) / 30);
    }
    samples.sort((a, b) => a - b);
    return { medianMs: samples[2], rangeMs: [samples[0], samples[4]] };
  };
  const compact = measure();
  for (const spy of [...spies, commands]) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
  await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  f.draw();
  const native = measure(), report = process.env.PI_TRANSCRIPT_UI_RUNTIME_REPORT;
  if (report) writeFileSync(report, JSON.stringify({ host: VERSION, messages: 1000, compact, native,
    scope: "Warm whole-chat layout, excluding terminal painting; native comparison follows complete extension shutdown" }, null, 2));
});

it("retries an inactive compaction lease after a transient cleanup failure and reload", async () => {
  const {f, warnings} = await cleanupFixture(), cp = f.checkpoint(); f.display(cp.id); f.draw();
  const remove = Reflect.deleteProperty;
  let failed = false;
  vi.spyOn(Reflect, "deleteProperty").mockImplementation((object, key) => {
    if (object === f.mode && key === "renderSessionEntries" && !failed) { failed = true; return false; }
    return remove(object, key);
  });
  await f.owner.session.reload({ beforeSessionStart: () => f.mode.rebuildChatFromMessages() });
  expect(failed).toBe(true);
  expect(warnings).toContainEqual(expect.stringContaining("cleanup is incomplete"));
  expect(f.lines().slice(0, 2)).toEqual(["", "▸ Compacted from 42,123 tokens"]);
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("Original checkpoint summary");
  expect(f.render()).toContain("PRODUCER EXPLANATION");
});

it.runIf(piCapabilities(VERSION).codemode)("keeps Codemode discoverable when an old compaction source property cannot be removed", async () => {
  const f = await compactionFixture({ code: true });
  f.checkpoint();
  f.manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "recovery", name: "codemode", arguments: { code: "return 1;" } }],
    api: "openai-codex-responses", provider: "openai-codex", model: "fixture", usage: usage(), stopReason: "toolUse", timestamp: 1 });
  f.manager.appendMessage({ role: "toolResult", toolCallId: "recovery", toolName: "codemode", isError: false, timestamp: 2,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
    details: { calls: [{ id: "recovery/1", name: "read", status: "ok", args: JSON.stringify({ path: "alpha.ts" }) }] } });
  f.draw();
  Object.defineProperty(f.mode, "renderSessionEntries", { configurable: false });
  await f.owner.session.reload({ beforeSessionStart: () => f.mode.rebuildChatFromMessages() });
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("Original checkpoint summary");
  expect(f.render()).toContain("Read alpha.ts");
});

it("does not re-enter a foreign forwarder that retained an old inactive source wrapper", async () => {
  const prototype = InteractiveMode.prototype, original = Object.getOwnPropertyDescriptor(prototype, "renderSessionEntries")!;
  const f = await compactionFixture(); f.checkpoint(); f.draw();
  const remove = Reflect.deleteProperty;
  let failed = false, forwarded = 0;
  vi.spyOn(Reflect, "deleteProperty").mockImplementation((object, key) => {
    if (object === f.mode && key === "renderSessionEntries" && !failed) { failed = true; return false; }
    return remove(object, key);
  });
  const loader = f.owner.session.resourceLoader, reload = loader.reload.bind(loader);
  vi.spyOn(loader, "reload").mockImplementation(async () => {
    const held = f.mode.renderSessionEntries;
    Object.defineProperty(prototype, "renderSessionEntries", { ...original, value: function (this: unknown, ...args: unknown[]) {
      forwarded++; return Reflect.apply(held, this, args);
    } });
    await reload();
  });
  try {
    await f.owner.session.reload({ beforeSessionStart: () => f.mode.rebuildChatFromMessages() });
    expect(failed).toBe(true); expect(forwarded).toBe(1);
    expect(f.lines().slice(0, 2)).toEqual(["", "▸ Compacted from 42,123 tokens"]);
    f.mode.rebuildChatFromMessages();
    expect(forwarded).toBe(2);
    expect(f.lines().slice(0, 2)).toEqual(["", "▸ Compacted from 42,123 tokens"]);
  } finally {
    await f.owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    Object.defineProperty(prototype, "renderSessionEntries", original);
  }
});

it("refreshes checkpoint evidence, billing and linked details independently while the same row is open", async () => {
  const f = await compactionFixture();
  const opaque = "[OpenAI native compaction checkpoint]", warning = "Current model cannot reuse checkpoint";
  const cp = f.checkpoint(opaque, {...checkpointDetails});
  const explanation = f.manager.getEntry(f.display(cp.id, "Explanation"));
  f.display(cp.id, "Producer usage", "usage");
  if (cp.type !== "compaction" || explanation?.type !== "custom") throw new Error("Missing checkpoint fixture");
  const detail = explanation.data as {content: string; compactionEntryId?: string};
  f.draw();
  f.mode.setToolsExpanded(true);
  const assertDetails = (text: string) => {
    const output = f.render();
    expect(output).toContain("▾ Compacted from");
    expect(output.match(/1\.8k tokens billed|Explanation(?: updated)?|Producer usage/g))
      .toEqual(["1.8k tokens billed", text, "Producer usage"]);
    return output;
  };
  expect(assertDetails("Explanation")).not.toContain(warning);
  const model = f.owner.session.model!;
  const auth = vi.spyOn(f.modelRuntime, "checkAuth").mockResolvedValue({type: "api_key"});
  try {
    await f.owner.session.setModel({...model, provider: "anthropic", api: "anthropic-messages"}, {persist: false});
    expect(assertDetails("Explanation")).toContain(warning);
    cp.summary = "Portable summary";
    cp.tokensBefore = 1200;
    detail.content = "Explanation updated";
    const portable = assertDetails("Explanation updated");
    expect(portable).toContain("Compacted from 1,200 tokens");
    expect(portable).toContain("Portable summary");
    expect(portable).not.toContain(warning);
    Reflect.deleteProperty(cp, "summary");
    expect(assertDetails("Explanation updated")).not.toMatch(/Current model cannot reuse|Portable summary/);
    cp.summary = opaque;
    expect(assertDetails("Explanation updated")).toContain(warning);
    await f.owner.session.setModel(model, {persist: false});
    expect(assertDetails("Explanation updated")).not.toContain(warning);
  } finally { auth.mockRestore(); }
  f.mode.setToolsExpanded(false);
  delete detail.compactionEntryId;
  expect(f.render().match(/Explanation updated|Producer usage|tokens billed/g)).toEqual(["Explanation updated"]);
  detail.compactionEntryId = cp.id;
  expect(f.render()).not.toMatch(/Explanation updated|Producer usage|tokens billed/);
  f.mode.setToolsExpanded(true);
  assertDetails("Explanation updated");
});

it("withdraws and restores a linked detail on native draws after tool attachment fails", async () => {
  const f = await compactionFixture({rejectToolAttachment: true});
  const cp = f.checkpoint(), entry = f.manager.getEntry(f.display(cp.id));
  if (entry?.type !== "custom") throw new Error("Missing detail fixture");
  const detail = entry.data as {compactionEntryId?: string; content: string};
  f.draw();
  expect(f.render()).not.toContain(detail.content);
  delete detail.compactionEntryId;
  expect(f.render()).toContain(detail.content);
  detail.compactionEntryId = cp.id;
  expect(f.render()).not.toContain(detail.content);
  f.mode.setToolsExpanded(true);
  detail.content = "Changed detail";
  expect(f.render()).toContain("Changed detail");
  expect(f.render()).not.toContain("PRODUCER EXPLANATION");
  await f.owner.session.extensionRunner.emit({type: "session_shutdown", reason: "quit"});
  expect(Object.hasOwn(f.mode.chatContainer, "render")).toBe(false);
});

it.each(["plain", "locked", "rejected and locked"])("shows a live detail exactly once before the next chat draw (%s)", async kind => {
  const presentation = nextPresentation();
  const f = await compactionFixture({lockChat: kind !== "plain", rejectToolAttachment: kind === "rejected and locked"});
  const cp = f.checkpoint();
  f.draw();
  f.mode.setToolsExpanded(true);
  expect(f.render()).toContain("Original checkpoint summary");
  const entry = f.manager.getEntry(f.display(cp.id, "LIVE DETAIL"));
  if (entry?.type !== "custom") throw new Error("Missing live detail");
  await f.mode.handleEvent({type: "entry_appended", entry});
  const direct = () => f.mode.chatContainer.children.flatMap(row => row.render(100)).join(" ");
  if (!kind.startsWith("rejected")) expect(presentation().measureLayout(direct).match(/LIVE DETAIL/g)).toHaveLength(1);
  expect(direct().match(/LIVE DETAIL/g)).toHaveLength(1);
  expect(f.render().match(/LIVE DETAIL/g)).toHaveLength(1);
});

it("does not reread previous detail links for each incoming notice before a shared draw", async () => {
  const f = await compactionFixture(), cp = f.checkpoint();
  const first = f.manager.getEntry(f.display(cp.id, "First detail"));
  if (first?.type !== "custom") throw new Error("Missing detail fixture");
  f.draw();
  let reads = 0;
  Object.defineProperty(first.data, "compactionEntryId", {get() { reads++; return cp.id; }});
  for (let i = 0; i < 16; i++) {
    const entry = f.manager.getEntry(f.display(cp.id, `Next detail ${i}`));
    if (entry?.type !== "custom") throw new Error("Missing live detail");
    await f.mode.handleEvent({type: "entry_appended", entry});
  }
  expect(reads).toBe(0);
  f.mode.setToolsExpanded(true);
  expect(f.render().match(/(?:First|Next) detail/g)).toHaveLength(17);
  expect(reads).toBeGreaterThan(0);
});
