import { Container, MouseRegion, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { assistantContent, isThinking, observeReplyLayout, type ReplyLayout } from "../../assistant-spacing.ts";
import { messageChildren, type BoltLiveLines } from "../../bolt-message-render.ts";
import { data, passive, placement } from "./frame.ts";
import type { Binding, Handler, Surface } from "./target.ts";

interface Content { owner: Component; message?: symbol | undefined }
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
const copies = new WeakMap<Component, {key: Content; from: Output; to: Output; message: symbol | undefined}>();
const messages = new WeakMap<object, symbol>();
function messageIdentity(message: unknown) {
  if (!message || typeof message !== "object") return;
  let key = messages.get(message);
  if (!key) messages.set(message, key = Symbol());
  return key;
}
const rebuilding = new WeakMap<Component, {message: symbol | undefined; updates: number; expected: boolean}>();

export function bindRestore(owner: Component, body: Body) {
  bodies.set(owner, body);
  return () => { if (bodies.get(owner) === body) bodies.delete(owner); };
}

export function contentChanged(owner: Component, message?: unknown): void {
  const pending = rebuilding.get(owner);
  if (pending) {
    pending.updates++;
    pending.expected = pending.message !== undefined && pending.message === messageIdentity(message);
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

function visibility(owner: Component): Visibility | undefined {
  const message = messageIdentity(data(owner, "lastMessage"));
  if (!message) return;
  return {hide: data(owner, "hideThinkingBlock"), label: data(owner, "hiddenThinkingLabel"),
    overrides: new Map(data(owner, "visibilityOverrides"))};
}

function sameVisibility(a: Visibility, b: Visibility) {
  return a.hide === b.hide && a.label === b.label && a.overrides.size === b.overrides.size &&
    [...a.overrides].every(([index, value]) => b.overrides.get(index) === value);
}

function thinkingControl(child: Component): child is MouseRegion {
  return child instanceof MouseRegion && placement(child) === "native" &&
    passive(data(child, "child")) && typeof data(child, "onMouse") === "function";
}

function thinkingSpans(layout: ReplyLayout | undefined, width: number, state: Visibility | undefined): Span[] {
  if (!layout || !state) return [];
  const spans: Span[] = [];
  for (const {slot, start, height, control} of layout.blocks) {
    if (height && control) spans.push({x: 0, y: start, width, height, action: {kind: "thinking", slot, visibility: state}});
  }
  return spans;
}

export function noteReply(owner: Container, width: number, live: BoltLiveLines) {
  if (data(owner, "compacted")) return;
  const layout = observeReplyLayout(owner, width, live.lines, thinkingControl);
  noteProduction(owner, width, () => {
    const key = content.get(owner)!;
    key.message = messageIdentity(data(owner, "lastMessage"));
    const body = data(owner, "content");
    const interactive = data(owner, "isStreaming") === false && body instanceof Container && placement(body) === "native";
    const state = interactive && layout?.blocks.some(block => block.control) ? visibility(owner) : undefined;
    return thinkingSpans(layout, width, state);
  }, live);
  return layout;
}

// The host copies arrays, not their identities. Only the observed replacement
// operation, with both compacted outputs still intact, transfers the key.
export function noteCopy(owner: Component, copy: Component): void {
  const key = content.get(owner), from = output(owner, true), to = output(copy, true);
  if (key && from && to && from.width === to.width && from.lines.length === to.lines.length &&
      from.lines.every((line, i) => line === to.lines[i]))
    copies.set(copy, {key, from, to, message: key.message && messageIdentity(data(copy, "lastMessage"))});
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
    // Pi clones the message along with a verified compacted reply.
    pair.key.owner = next;
    pair.key.message = pair.message;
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

// Resolve the native receiver only at the delivery boundary. Geometry and
// visibility belong to the displayed action, not to the restored component.
function restoredControl(owner: Component, slot: number) {
  if (!(owner instanceof Container) || data(owner, "isStreaming") !== false) return;
  const content = assistantContent(owner);
  if (!content || placement(content) !== "native") return;
  const child = messageChildren(content)[slot];
  if (!child || !isThinking(child) || !thinkingControl(child)) return;
  const invoke: Handler = data(child, "onMouse");
  return {child, invoke};
}

function observeRestoration(owner: Component, kind: Body["kind"]) {
  const expanded = kind === "tool" ? data(owner, "expanded") : undefined;
  const message = kind === "reply" ? messageIdentity(data(owner, "lastMessage")) : undefined;
  return {compacted: !!data(owner, "compacted"), message, expanded: typeof expanded === "boolean" ? expanded : undefined,
    visibility: kind === "reply" ? visibility(owner) : undefined};
}

function restoration(action: Action | undefined, before: ReturnType<typeof observeRestoration>) {
  if (!before.compacted) return "stop";
  if (action?.kind === "fold") {
    if (before.expanded === undefined) return "stop";
    return before.expanded === action.expanded ? "handled" : "fold";
  }
  if (action?.kind === "thinking" && (!before.visibility || !sameVisibility(action.visibility, before.visibility))) return "stop";
  return "restore";
}

export function restore(offer: Offer, event: TuiMouseEvent, uninterrupted: () => boolean): ReturnType<Handler> | "interrupted" {
  const owner = offer.key.owner, body = bodies.get(owner);
  if (!body || content.get(owner) !== offer.key || !offer.valid()) return "interrupted";
  const span = offer.span, action = span?.action;
  const before = observeRestoration(owner, body.kind);
  if (action?.kind === "thinking" && before.message !== offer.key.message) return "interrupted";
  const effect = restoration(action, before);
  if (effect === "stop" || !uninterrupted()) return "interrupted";
  if (effect === "handled") return {handled: true};
  if (effect === "fold" && body.kind === "tool" && action?.kind === "fold") {
    body.fold(action.expanded);
    return {handled: true};
  }
  const pending = {message: before.message, updates: 0, expected: false};
  if (body.kind === "reply") rebuilding.set(owner, pending);
  try { body.restore(); }
  finally { rebuilding.delete(owner); }
  const expected = body.kind === "reply" ? pending.expected && pending.updates === 1 : content.get(owner) === offer.key;
  if (!expected || !offer.valid() || offer.key.owner !== owner || !uninterrupted()) return "interrupted";
  const after = observeRestoration(owner, body.kind);
  if (after.compacted) return "interrupted";
  if (!span || action?.kind !== "thinking" || !after.visibility || !sameVisibility(action.visibility, after.visibility)) return;
  const receiver = restoredControl(owner, action.slot);
  if (!receiver || !uninterrupted()) return;
  return receiver.invoke.call(receiver.child, {...event, x: event.x - span.x, y: event.y - span.y,
    width: span.width, height: span.height});
}
