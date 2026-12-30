import { expect, it, vi } from "vitest";
import { Box, Container, MouseRegion, Spacer, Text, TruncatedText, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { checkpoint, checkpointRouteMismatch, currentRoute, COMPACTION_DISPLAY_TYPE, declaredCheckpointRoute, readCheckpointNotice } from "../src/compaction/producer.js";
import { checkpointNotice, CompactionView } from "../src/compaction/view.js";
import { noticeHeader, renderNoticeHeader } from "../src/notices/title.js";
import { SurfaceCapture } from "../src/transcript/pointer/target.js";
import { individualCommand, ordinaryNotice, OrdinaryNoticeView } from "../src/notices/pi.js";
import { entryNotice, observeHeading } from "../src/notices/source.js";

const details = { strategy: "openai-responses-compaction-v2", provider: "openai-codex", api: "openai-codex-responses",
  model: "recorded-model", baseUrl: "https://fixture.invalid/v1", createdAt: "2026-10-30T00:00:00Z", compactedWindow: [] };
const opaque = { type: "compaction", id: "record", tokensBefore: 42123, summary: "[OpenAI native compaction checkpoint]", details };
const model = { provider: details.provider, api: details.api, id: "selected-model" };

function mismatch(entry: unknown, route: unknown) {
  return checkpointRouteMismatch(checkpoint(entry)!, true, currentRoute(route));
}

it("reads a declared provider/API restriction rather than guessing from a provider family", () => {
  expect(mismatch(opaque, model)).toBe(false);
  expect(mismatch(opaque, { ...model, provider: "openai", api: "openai-responses" })).toBe(true);
  expect(mismatch(opaque, { ...model, api: "openai-completions" })).toBe(true);
  expect(mismatch(opaque, { ...model, baseUrl: "https://other.invalid" })).toBe(false);
  expect(mismatch(opaque, undefined)).toBe(false);
  expect(mismatch(opaque, { provider: "anthropic" })).toBe(false);
  expect(mismatch({ ...opaque, summary: "Portable summary" }, { ...model, provider: "anthropic" })).toBe(false);
  expect(mismatch({ ...opaque, details: { ...details, strategy: "unrecognized" } }, model)).toBe(false);
  expect(declaredCheckpointRoute({ ...details, provider: "" })).toBeUndefined();
  expect(declaredCheckpointRoute({ ...details, strategy: "openai-native-compact-v1" })).toEqual({ provider: details.provider, api: details.api });
});

it("does not traverse opaque payloads or validate unrelated producer diagnostics", () => {
  const window = new Array<unknown>(100000);
  Object.defineProperty(window, "0", { get() { throw new Error("Opaque payload must not be inspected"); } });
  const checkpoint = { ...opaque, details: { ...details, compactedWindow: window,
    get requestMeta() { throw new Error("Producer diagnostics are not UI-owned"); } } };
  expect(mismatch(checkpoint, { ...model, provider: "anthropic" })).toBe(true);
  expect(mismatch({ ...opaque, details: { ...details, requestMeta: "malformed" } }, { ...model, provider: "anthropic" })).toBe(true);
});

it("reads the notice occurrence separately from the recorded checkpoint reference", () => {
  const entry = { type: "custom", id: "notice", customType: COMPACTION_DISPLAY_TYPE,
    data: { compactionEntryId: "checkpoint", content: "Recorded use", kind: "usage" } };
  const notice = entryNotice("session", entry)!;
  const detail = readCheckpointNotice(notice, entry.data);
  entry.data.compactionEntryId = "changed";
  expect(detail).toEqual({checkpointEntryId: "checkpoint", kind: "usage", content: "Recorded use"});
  expect(notice).toMatchObject({ sessionId: "session", entryId: "notice" });
  expect(readCheckpointNotice(notice, {...entry.data, kind: "unknown"})).toBeUndefined();
});

it("keeps equal wording independent of title role and uses only normalized data for headers and actions", () => {
  const source = Proxy.revocable({...opaque}, {}), route = Proxy.revocable({...model, provider: "other"}, {});
  const facts = checkpoint(source.proxy)!, selected = currentRoute(route.proxy);
  source.revoke(); route.revoke();
  const cp = checkpointNotice(facts, true, selected, false);
  const color = (role: string, title: string) => `<${role}>${title}</${role}>`;
  const render = (value: typeof cp) => renderNoticeHeader(noticeHeader(value)!, 120, 0, color);
  expect(render(cp)).toEqual(["▸ <compaction>Compacted from 42,123 tokens</compaction> · ⚠ Current model cannot reuse checkpoint"]);
  const ordinary = ordinaryNotice(false, "folded", cp.heading, "Other caption", undefined, false);
  expect(render(ordinary)).toEqual(["▸ <notice>Compacted from 42,123 tokens</notice>"]);
  const view = new CompactionView({disclosure: {expanded: false}, blockSpacing: () => "normal", paintTitle: color,
    canInteract: () => true, onChange() {}});
  view.present(cp, 120, 0, []);
  expect(view.render(120)).toEqual(["", ...render(cp)]);
  view.setExpanded(true);
  view.children.find(component => component.handleMouse)?.handleMouse?.({type: "click", button: "left", x: 0, y: 0,
    width: 120, height: 1, screenX: 0, screenY: 1, shift: false, alt: false, ctrl: false});
  expect(view.expanded).toBe(true);
  const narrow = renderNoticeHeader(noticeHeader(cp)!, 30, 0, (_, title) => `\x1b[35m${title}\x1b[39m`);
  expect(visibleWidth(narrow[0]!)).toBeLessThanOrEqual(30);
});

const click = {type: "click", button: "left", x: 0, y: 0,
  width: 100, height: 1, screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false} as const;

function clickHeader(header: Component, fullscreen: boolean) {
  if (!fullscreen) return header.handleMouse!(click);
  const hit = new SurfaceCapture().component(header, click.width, click.height)(click);
  for (const role of hit!.roles) {
    if (!role.valid()) return;
    const response = role.resolve("click")?.(role.local);
    if (response?.handled) return response;
  }
}

it.each([false, true])("preserves an ordinary notice's displayed action across measurement (fullscreen: %s)", fullscreen => {
  const box = new Box(1, 1);
  const line = new TruncatedText("Saved", 0, 0);
  box.addChild(line);
  const delegate = vi.fn(() => ({handled: true}));
  const card = new MouseRegion(box, delegate);
  const native = Object.assign(new Container(), {customComponent: card, _expanded: false, setExpanded: vi.fn()});
  native.addChild(new Spacer(1));
  native.addChild(card);
  let measuring = false;
  const screen = fullscreen ? {} : undefined;
  const view = OrdinaryNoticeView.forNative(native, {
    isMounted: () => true, fullscreen: () => screen, blockSpacing: () => "compact", outputPad: () => 0,
    observeHeading: () => undefined, measuring: () => measuring, requestRender() {}, paintTitle: (_, title) => title,
  })!;
  expect(view.render(100).join("").trim()).toBe("Saved");
  const header = view.children.find(child => child.handleMouse)!;
  measuring = true;
  box.clear();
  box.addChild(new Text("Details", 0, 0));
  expect(view.render(100).join("").trim()).toBe("Details");
  box.clear();
  box.addChild(line);
  measuring = false;
  expect(view.children.find(child => child.handleMouse)).toBe(header);
  expect(clickHeader(header, fullscreen)?.handled).toBe(true);
  expect(delegate).toHaveBeenCalledOnce();
  expect(native.setExpanded).not.toHaveBeenCalled();
});

it.each([false, true])("measures a checkpoint without replacing the displayed header or its action (fullscreen: %s)", fullscreen => {
  const changed = vi.fn(), current = vi.fn(() => true);
  const view = new CompactionView({disclosure: {expanded: false}, blockSpacing: () => "compact",
    paintTitle: (_, title) => title, canInteract: current, onChange: changed});
  const source = checkpoint(opaque)!;
  const notice = () => checkpointNotice(source, true, currentRoute(model), view.expanded);
  view.present(notice(), 100, 0, []);
  const shown = view.render(100);
  const header = view.children.find(child => child.handleMouse)!;
  view.setExpanded(true);
  const lines = view.present(notice(), 100, 0, [new Text("Body", 0, 0)], true);
  expect(lines?.map(line => line.trimEnd())).toEqual(["▾ Compacted from 42,123 tokens", "Body"]);
  expect(view.render(100)).toEqual(shown);
  current.mockClear();
  expect(clickHeader(header, fullscreen)?.handled).toBe(true);
  expect(current).toHaveBeenCalledOnce();
  expect(view.expanded).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
});

it("changes only the outer checkpoint gap when block spacing changes", () => {
  let spacing: "normal" | "compact" = "normal";
  const changed = vi.fn();
  const view = new CompactionView({disclosure: {expanded: false}, paintTitle: (_, text) => text,
    blockSpacing: () => spacing, canInteract: () => true, onChange: changed});
  const detail = ["ORIGINAL SUMMARY", "NATIVE BILLING", "PRODUCER DETAIL"].map(text => new Text(text, 0, 0));
  const transcript = new Container();
  transcript.addChild(new Text("PRECEDING ACTIVITY", 0, 0));
  transcript.addChild(view);
  transcript.addChild(new Text("FOLLOWING MESSAGE", 0, 0));
  const collapsed = ["PRECEDING ACTIVITY", "", "▸ Compacted from 42,123 tokens", "FOLLOWING MESSAGE"];
  const rows = () => {
    view.present(checkpointNotice(checkpoint(opaque)!, true, currentRoute(model), view.expanded), 120, 0, detail);
    return transcript.render(120).map(line => line.trimEnd());
  };

  expect(rows()).toEqual(collapsed);
  view.setExpanded(true);
  const expanded = [
    "PRECEDING ACTIVITY", "", "▾ Compacted from 42,123 tokens",
    "ORIGINAL SUMMARY", "NATIVE BILLING", "PRODUCER DETAIL", "FOLLOWING MESSAGE",
  ];
  expect(rows()).toEqual(expanded);
  spacing = "compact";
  expect(rows()).toEqual(expanded.filter((_, index) => index !== 1));
  view.setExpanded(false);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(rows()).toEqual(collapsed.filter((_, index) => index !== 1));
});

it("selects actions from the observed face and request, not a second reading of the mounted card", () => {
  const record = Proxy.revocable({type: "custom", customType: "vm-binding-status", id: "entry",
    data: {protocol: 1, id: "status", title: "Current title", content: "Body"}}, {});
  const card = Proxy.revocable({requested: true, caption: "Hint"}, {});
  const heading = observeHeading(entryNotice("session", record.proxy)!, record.proxy)!;
  const folded = ordinaryNotice(card.proxy.requested, "folded", heading, card.proxy.caption, undefined, false);
  const open = ordinaryNotice(card.proxy.requested, "body", heading, undefined, undefined, true);
  record.revoke(); card.revoke();
  expect(noticeHeader(folded)).toMatchObject({title: "Current title", open: false});
  expect(individualCommand(folded, true, true)).toBe("reopen");
  expect(individualCommand(folded, true, false)).toBeUndefined();
  expect(individualCommand(open, true, true)).toBeUndefined();
  expect(individualCommand(open, false, true)).toBe("assign");
  expect(individualCommand({...open, mounted: "unknown"}, true, true)).toBeUndefined();
});
