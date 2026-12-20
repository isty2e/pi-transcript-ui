import { Container, MouseRegion, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { isThinking, readBlocks } from "../../assistant-spacing.ts";
import type { BoltLiveLines } from "../../bolt-message-render.ts";
import { data, passive, placement } from "./frame.ts";
import type { Binding, Handler, Surface } from "./target.ts";

interface Content { owner: Component }
interface Visibility {
  hide: boolean;
  label: string;
  overrides: ReadonlyMap<number, boolean>;
}
type Action =
  | {kind: "fold"; slot: "call" | "result" | "fallback"; expanded: boolean}
  | {kind: "thinking"; slot: number; visibility: Visibility};
export interface Span {
  x: number; y: number; width: number; height: number;
  action: Action;
}
interface Output {
  width: number;
  lines: readonly string[];
  live: BoltLiveLines | undefined;
  revision: number | undefined;
}
type Body = {
  valid(): boolean;
  restore(): void;
} & ({kind: "reply"} | {kind: "tool"; fold(expanded: boolean): void});

export interface Offer extends Binding {
  readonly kind: "restore";
  readonly key: Content;
  readonly span: Span | undefined;
  readonly displayedCompact: boolean;
  restoreOwner(): Component;
}

const content = new WeakMap<Component, Content>();
const bodies = new WeakMap<Component, Body>();
const produced = new WeakMap<Component, {output: Output; spans: readonly Span[]}>();
const copies = new WeakMap<Component, {key: Content; from: Output; to: Output}>();
const rebuilding = new WeakMap<Component, {message: unknown; updates: number; expected: boolean}>();

export function bindRestore(owner: Component, body: Body) {
  bodies.set(owner, body);
  return () => { if (bodies.get(owner) === body) bodies.delete(owner); };
}

export function contentChanged(owner: Component, message?: unknown): void {
  const pending = rebuilding.get(owner);
  if (pending) {
    pending.updates++;
    pending.expected = pending.message === message;
  }
  produced.delete(owner);
  content.delete(owner);
  copies.delete(owner);
}

function output(owner: Component, compact: boolean): Output | undefined {
  const frame = data(owner, compact ? "compacted" : "lastRendered");
  if (!frame || !compact && !frame.current) return;
  const live: BoltLiveLines | undefined = frame.live;
  const lines = live?.lines ?? frame.lines;
  if (Array.isArray(lines)) return {width: frame.width, lines, live, revision: live?.revision};
}

function matches(a: Output, b: Output | undefined) {
  return a.width === b?.width && a.lines === b.lines && a.live === b.live && a.revision === b.revision;
}

// Observe every native production, including measurements and spacing cache
// hits. A painted surface keeps its own spans when this slot changes.
export function noteProduction(owner: Component, width: number, spans: () => readonly Span[], live?: BoltLiveLines) {
  if (data(owner, "compacted")) return;
  produced.delete(owner);
  const frame = output(owner, false);
  if (!frame || frame.width !== width || frame.live !== live) return;
  if (!content.has(owner)) content.set(owner, {owner});
  try {
    const actions = spans();
    if (actions.length) produced.set(owner, {output: frame, spans: actions});
  } catch { /* Missing action evidence leaves only the content. */ }
}

export function noteCompaction(owner: Component) {
  const record = produced.get(owner);
  if (record && !matches(record.output, output(owner, true))) produced.delete(owner);
}

function visibility(owner: Component): Visibility {
  return {hide: data(owner, "hideThinkingBlock"), label: data(owner, "hiddenThinkingLabel"),
    overrides: new Map(data(owner, "visibilityOverrides"))};
}

function sameVisibility(a: Visibility, b: Visibility) {
  return a.hide === b.hide && a.label === b.label && a.overrides.size === b.overrides.size &&
    [...a.overrides].every(([index, value]) => b.overrides.get(index) === value);
}

function thinkingRegion(child: Component): child is MouseRegion {
  return child instanceof MouseRegion && placement(child) === "native" &&
    isThinking(child) && passive(data(child, "child")) && typeof data(child, "onMouse") === "function";
}

export function noteReply(owner: Container, width: number, live: BoltLiveLines) {
  noteProduction(owner, width, () => {
    const body = data(owner, "content");
    if (data(owner, "isStreaming") || !(body instanceof Container) || placement(body) !== "native") return [];
    const blocks = readBlocks(body, width), children = data(body, "childList");
    if (!blocks || blocks.length !== children?.length) return [];
    const spans: Span[] = [];
    let y = 0, state: Visibility | undefined;
    for (const [slot, {child, height}] of blocks.entries()) {
      if (child !== children[slot] || typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) return [];
      if (height && thinkingRegion(children[slot])) {
        state ??= visibility(owner);
        spans.push({x: 0, y, width, height, action: {kind: "thinking", slot, visibility: state}});
      }
      y += height;
    }
    return y === live.lines.length ? spans : [];
  }, live);
}

// The host copies arrays, not their identities. Only the observed replacement
// operation, with both compacted outputs still intact, transfers the key.
export function noteCopy(owner: Component, copy: Component): void {
  const key = content.get(owner), from = output(owner, true), to = output(copy, true);
  if (key && from && to && from.width === to.width && from.lines.length === to.lines.length)
    copies.set(copy, {key, from, to});
}

export function takeContentTransfer(next: Component) {
  const pair = copies.get(next);
  if (!pair) return;
  copies.delete(next);
  return function replaceContent(previous: Component) {
    if (pair.key !== content.get(previous) || pair.key.owner !== previous ||
        !matches(pair.from, output(previous, true)) || !matches(pair.to, output(next, true))) return;
    const observed = produced.get(previous);
    produced.delete(next);
    if (observed && matches(observed.output, pair.from)) produced.set(next, {output: pair.to, spans: observed.spans});
    content.delete(previous);
    pair.key.owner = next;
    content.set(next, pair.key);
  };
}

export function restorable(owner: Component, children: Surface): Surface {
  if (!bodies.has(owner)) return children;
  const key = content.get(owner) ?? {owner};
  content.set(owner, key);
  const displayedCompact = !!data(owner, "compacted");
  const record = produced.get(owner);
  const spans = record && matches(record.output, output(owner, displayedCompact)) ? record.spans : [];
  return local => {
    const hit = displayedCompact ? undefined : children(local);
    if (local.button !== "left" || hit?.stop) return hit;
    const span = spans.find(s => local.x >= s.x && local.x < s.x + s.width && local.y >= s.y && local.y < s.y + s.height);
    const offer: Offer = {path: [key], component: owner, local, key, kind: "restore", span, displayedCompact,
      restoreOwner: () => key.owner, valid: () => bodies.get(key.owner)?.valid() === true};
    return {roles: hit?.roles ?? [], offer};
  };
}

export function samePoint(a: Offer, b: Offer) {
  return a.key === b.key && a.local.width === b.local.width && a.local.x === b.local.x && a.local.y === b.local.y &&
    a.path.length === b.path.length && a.path.every((key, i) => key === b.path[i]);
}

export function sameAction(a: Offer, b: Offer) {
  const first = a.span?.action, next = b.span?.action;
  if (!first || !next || first.slot !== next.slot) return false;
  return first.kind === "fold" ? next.kind === "fold" && first.expanded === next.expanded :
    next.kind === "thinking" && sameVisibility(first.visibility, next.visibility);
}

export function compacted(offer: Offer) {
  const owner = offer.key.owner;
  return content.get(owner) === offer.key && !!data(owner, "compacted") && offer.valid();
}

export function restore(offer: Offer, event: TuiMouseEvent, uninterrupted: () => boolean): ReturnType<Handler> | "interrupted" {
  const owner = offer.key.owner, body = bodies.get(owner)!;
  const span = offer.span, action = span?.action;
  if (action?.kind === "fold" && body.kind === "tool") {
    if (data(owner, "expanded") !== action.expanded) body.fold(action.expanded);
    return {handled: true};
  }
  const pending = {message: data(owner, "lastMessage"), updates: 0, expected: false};
  if (body.kind === "reply") rebuilding.set(owner, pending);
  try { body.restore(); }
  finally { rebuilding.delete(owner); }
  const expected = body.kind === "reply" ? pending.expected && pending.updates === 1 : content.get(owner) === offer.key;
  if (!expected || !offer.valid() || offer.key.owner !== owner || data(owner, "compacted") || !uninterrupted())
    return "interrupted";
  if (!span || action?.kind !== "thinking" || !sameVisibility(action.visibility, visibility(owner))) return;
  const child = data(data(owner, "content"), "childList")?.[action.slot];
  if (!thinkingRegion(child) || !uninterrupted()) return;
  return data(child, "onMouse").call(child, {...event, x: event.x - span.x, y: event.y - span.y,
    width: span.width, height: span.height});
}
