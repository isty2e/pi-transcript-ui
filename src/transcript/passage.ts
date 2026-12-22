import * as Pi from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import { NativeMethods, propertyDescriptor } from "./hooks.ts";
import { messagePaint, nativeMessageLine } from "./messages.ts";

const identities = new WeakMap<Component, symbol>();
export function passageOwner(child: Component): symbol {
  let owner = identities.get(child);
  if (!owner) identities.set(child, owner = Symbol());
  return owner;
}

export interface PassageLine {
  readonly owner: symbol;
  readonly row: number;
  readonly line: number;
  readonly atStart: boolean;
  readonly nativeLine: number;
  readonly innerWidth: number;
}

export interface Passage {
  readonly lines: readonly PassageLine[];
}

interface Paint {
  readonly width: number;
  readonly children: readonly symbol[];
  readonly positions: ReadonlyMap<symbol, number>;
  readonly total: number;
  readonly offsets: readonly number[];
  readonly heights: readonly number[];
}

interface Readable {
  readonly lines: readonly string[];
  readonly geometry: ReturnType<typeof messagePaint>;
}

export interface PassageLayout {
  readonly paint: Paint;
  readonly readable: ReadonlyMap<number, Readable>;
  readonly start: number;
  readonly documentHeight: number;
}

function readable(child: Component): boolean {
  return !!Pi.UserMessageComponent && child instanceof Pi.UserMessageComponent ||
    !!Pi.AssistantMessageComponent && child instanceof Pi.AssistantMessageComponent ||
    typeof propertyDescriptor(child, "setExpanded")?.value === "function";
}

// Record duplicates even for a zero-height occurrence: it can be visible on the next draw.
function place(positions: Map<symbol, number>, owner: symbol, index: number) {
  positions.set(owner, positions.has(owner) ? -1 : index);
}

export function mountedPositions(slots: readonly Component[]) {
  const positions = new Map<symbol, number>();
  for (const [index, child] of slots.entries()) place(positions, passageOwner(child), index);
  return positions;
}

// Only the adapter sees Pi's three layouts. The mutable children getter can unwindow the chat.
function observePaint(frame: unknown, content?: Map<number, Readable>, flat?: {
  lines: readonly string[]; base: number; total: number;
}): Paint | undefined {
  if (!isRecord(frame)) return;
  const {width, children, parts, heights, offsets, live} = frame;
  if (typeof width !== "number" || !Array.isArray(children)) return;
  const lines = flat ? flat.lines : isRecord(live) ? live.lines : frame.lines;
  if (!Array.isArray(lines)) return;
  if (!flat && (isRecord(live) ? !Array.isArray(heights) || heights.length !== children.length ||
      !Array.isArray(offsets) : !Array.isArray(parts) || parts.length !== children.length)) return;
  const total = flat?.total ?? lines.length;
  const owners: symbol[] = [], starts: number[] = [], sizes: number[] = [];
  const positions = new Map<symbol, number>();
  let y = 0;
  for (const [i, entry] of children.entries()) {
    const child = flat ? entry?.component : entry;
    const h = flat ? entry?.height : Array.isArray(heights) ? heights[i] : Array.isArray(parts) ? parts[i]?.length : undefined;
    if (typeof child !== "object" || child === null || !Number.isSafeInteger(h) || h < 0 || Array.isArray(offsets) && offsets[i] !== y) return;
    const owner = passageOwner(child);
    place(positions, owner, i);
    owners.push(owner);
    starts.push(y);
    sizes.push(h);
    if (content && h && readable(child)) {
      const start = (flat?.base ?? 0) + y;
      content.set(i, {lines: lines.slice(start, start + h), geometry: messagePaint(child, width, h)});
    }
    y += h;
  }
  if (y !== total) return;
  return {width, children: owners, positions, offsets: starts, heights: sizes, total};
}

export function lastPaint(container: Component, content?: Map<number, Readable>): Paint | undefined {
  return observePaint(Reflect.get(container, "rendered") ?? Reflect.get(container, "childLines"), content);
}

export function observePassageLayout(document: Component, chat: Component) {
  const methods = new NativeMethods(document, ["render"]);
  const owner = passageOwner(chat);
  let active = true;
  let flat: { parent: unknown; inner: unknown; lines: readonly string[] } | undefined;
  if ("mouseLayout" in document && "mouseLayout" in chat && !("rendered" in document || "childLines" in document)
      && Object.isExtensible(document) && !Object.hasOwn(document, "render")) {
    // During updateLayout the screen still points at the previous document.
    const render = document.render;
    methods.install("render", function (this: Component, width: number) {
      const lines = render.call(this, width);
      if (active && this === document) flat = { parent: document.mouseLayout, inner: chat.mouseLayout, lines };
      return lines;
    });
  }

  function current(): PassageLayout | undefined {
    if (flat && (flat.parent !== Reflect.get(document, "mouseLayout") || flat.inner !== Reflect.get(chat, "mouseLayout"))) return;
    const parent = flat ? observePaint(flat.parent, undefined, {lines: flat.lines, base: 0, total: flat.lines.length}) : lastPaint(document);
    if (!parent) return;
    const at = parent.positions.get(owner);
    if (at === undefined || at < 0) return;
    const start = parent.offsets[at]!, total = parent.heights[at]!;
    const readable = new Map<number, Readable>();
    const paint = flat ? observePaint(flat.inner, readable, {lines: flat.lines, base: start, total}) : lastPaint(chat, readable);
    if (!paint || paint.width !== parent.width || paint.total !== total) return;
    return { paint, readable, start, documentHeight: parent.total };
  }

  return {
    current,
    snapshot() {
      // A later sibling may measure chat again before the document returns.
      const readable = new Map<number, Readable>();
      const paint = lastPaint(chat, readable);
      return paint && {paint, readable};
    },
    reset() { flat = undefined; },
    release() {
      active = false;
      flat = undefined;
      return methods.release();
    },
  };
}

// Check identity on both sides of a transition. A duplicate can disappear during reflow.
export function* uniquePassageLines(positions: ReadonlyMap<symbol, number>, lines: readonly PassageLine[]) {
  for (const line of lines) {
    const index = positions.get(line.owner);
    if (index !== undefined && index >= 0) yield { line, index };
  }
}

function firstContent(lines: readonly string[], start: number, end: number): number | undefined {
  for (let j = start; j < end; j++) {
    const line = lines[j];
    if (typeof line === "string" && stripTerminalSequences(line).trim()) return j;
  }
}

export function capturePassage(frame: PassageLayout | undefined, top: number, rows: number): Passage | undefined {
  if (!frame) return;
  const {paint, start, readable} = frame;
  const lines: PassageLine[] = [];
  let i = 0, hi = paint.children.length;
  while (i < hi) {
    const mid = (i + hi) >>> 1;
    if (start + paint.offsets[mid]! + paint.heights[mid]! <= top) i = mid + 1;
    else hi = mid;
  }
  const bottom = top + rows;
  for (; i < paint.children.length; i++) {
    const y = start + paint.offsets[i]!;
    if (y >= bottom) break;
    const entry = readable.get(i);
    if (!entry || paint.positions.get(paint.children[i]!) !== i) continue;
    const line = firstContent(entry.lines, Math.max(0, top - y), Math.min(entry.lines.length, bottom - y));
    if (line === undefined) continue;
    const {geometry} = entry;
    const nativeLine = geometry ? nativeMessageLine(geometry, line) : line;
    if (nativeLine !== undefined) lines.push({owner: paint.children[i]!, row: y + line - top, line,
      atStart: y >= top, nativeLine, innerWidth: paint.width - (geometry?.columns ?? 0)});
  }
  return lines.length ? {lines} : undefined;
}

export function locatePassage(frame: PassageLayout | undefined, passage: Passage, rows: number): number | undefined {
  if (!frame) return;
  const {paint, start, readable} = frame;
  for (const {line: saved, index: i} of uniquePassageLines(paint.positions, passage.lines)) {
    const entry = readable.get(i);
    if (!entry) continue;
    const {geometry, lines} = entry;
    let line: number | undefined;
    if (saved.innerWidth === paint.width - (geometry?.columns ?? 0)) {
      line = saved.nativeLine - (geometry?.top ?? 0);
      for (const gap of geometry?.gaps ?? []) if (gap <= saved.nativeLine) line++;
    }
    if (line === undefined || line < 0 || line >= lines.length || !geometry && saved.atStart)
      line = saved.atStart ? firstContent(lines, 0, Math.min(lines.length, rows)) : Math.min(saved.line, lines.length - 1);
    if (line !== undefined) return start + paint.offsets[i]! + line - saved.row;
  }
}
