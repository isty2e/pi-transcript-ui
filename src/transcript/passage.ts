import * as Pi from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import { NativeMethods } from "./hooks.ts";
import { messagePaint, nativeMessageLine } from "./messages.ts";

export interface PassageLine {
  readonly child: Component;
  readonly row: number;
  readonly line: number;
  readonly atStart: boolean;
  readonly nativeLine: number;
  readonly innerWidth: number;
}

export interface Passage {
  readonly width: number;
  readonly lines: readonly PassageLine[];
}

type Paint = {
  readonly width: number;
  readonly children: readonly Component[];
  readonly total: number;
} & (
  | { readonly parts: readonly (readonly string[])[]; readonly offsets?: readonly number[]; readonly heights?: readonly number[] }
  | { readonly lines: readonly string[]; readonly base: number; readonly offsets: readonly number[]; readonly heights: readonly number[] }
);

// Read the last layout, never the mutable children getter (which can unwindow the chat).
export function lastPaint(container: Component): Paint | undefined {
  const frame: unknown = Reflect.get(container, "rendered") ?? Reflect.get(container, "childLines");
  if (!isRecord(frame) || typeof frame.width !== "number" || !Array.isArray(frame.children)) return;
  const { width, children, parts, arrays, offsets, heights, live } = frame;
  if (Array.isArray(parts) && parts.length === children.length && Array.isArray(frame.lines))
    return { width, children, parts, total: frame.lines.length };
  if (Array.isArray(arrays) && Array.isArray(heights) && Array.isArray(offsets) && isRecord(live) &&
      Array.isArray(live.lines) && heights.length === children.length && offsets.length >= children.length)
    return { width, children, parts: arrays, heights, offsets, total: live.lines.length };
  return undefined;
}

// Older Pi records only the component and height of each child. Index the flat
// document on demand rather than copying its lines or rendering a child again.
function flatPaint(frame: unknown, lines: readonly string[], base: number, total: number): Paint | undefined {
  if (!isRecord(frame) || typeof frame.width !== "number" || !Array.isArray(frame.children)) return;
  const children: Component[] = [], offsets: number[] = [], heights: number[] = [];
  let y = 0;
  for (const entry of frame.children) {
    if (typeof entry?.component?.render !== "function" || !Number.isSafeInteger(entry.height) || entry.height < 0) return;
    children.push(entry.component);
    offsets.push(y);
    heights.push(entry.height);
    y += entry.height;
  }
  if (y !== total) return;
  return { width: frame.width, children, heights, offsets, total, lines, base };
}

function height(paint: Paint, i: number): number {
  return "parts" in paint ? paint.heights?.[i] ?? paint.parts[i]!.length : paint.heights[i]!;
}

function offset(paint: Paint, i: number): number {
  if (paint.offsets) return paint.offsets[i]!;
  let y = 0;
  for (let j = 0; j < i; j++) y += height(paint, j);
  return y;
}

function firstContent(paint: Paint, i: number, start: number, end: number): number | undefined {
  const lines = "parts" in paint ? paint.parts[i] : paint.lines;
  if (!lines) return;
  const base = "parts" in paint ? 0 : paint.base + paint.offsets[i]!;
  for (let j = start; j < end; j++) {
    const line = lines[base + j];
    if (typeof line === "string" && stripTerminalSequences(line).trim()) return j;
  }
  return undefined;
}

export interface PassageLayout {
  readonly geometry?: readonly ReturnType<typeof messagePaint>[];
  readonly paint: Paint;
  readonly start: number;
  readonly documentHeight: number;
}

export function observePassageLayout(document: Component, chat: Component) {
  const methods = new NativeMethods(document, ["render"]);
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
    const parent = flat ? flatPaint(flat.parent, flat.lines, 0, flat.lines.length) : lastPaint(document);
    if (!parent) return;
    const at = parent.children.indexOf(chat);
    if (at < 0 || parent.children.lastIndexOf(chat) !== at) return;

    const start = offset(parent, at);
    const paint = flat ? flatPaint(flat.inner, flat.lines, start, height(parent, at)) : lastPaint(chat);
    if (!paint || paint.width !== parent.width) return;
    return { paint, start, documentHeight: parent.total };
  }

  return {
    current,
    snapshot(): Pick<PassageLayout, "paint" | "geometry"> | undefined {
      // A later document sibling may measure chat at a different width before
      // the document returns. Only its slot offset comes from the parent.
      const paint = lastPaint(chat);
      if (!paint || !("parts" in paint)) return;
      const geometry = paint.children.map((child, i) => messagePaint(child, paint.width, height(paint, i)));
      return {geometry, paint: {...paint, children: paint.children.slice(), parts: paint.parts.slice(),
        ...(paint.heights && {heights: paint.heights.slice()}), ...(paint.offsets && {offsets: paint.offsets.slice()})}};
    },
    reset() { flat = undefined; },
    release() {
      active = false;
      flat = undefined;
      return methods.release();
    },
  };
}

function readable(child: Component): boolean {
  return !!Pi.UserMessageComponent && child instanceof Pi.UserMessageComponent ||
    !!Pi.AssistantMessageComponent && child instanceof Pi.AssistantMessageComponent ||
    typeof Reflect.get(child, "setExpanded") === "function";
}

// Check identity on both sides of a transition. A duplicate can disappear during reflow.
export function* uniquePassageLines(paint: Paint, lines: readonly PassageLine[]) {
  if (!lines.length) return;
  const positions = new Map(lines.map(({ child }) => [child, -1]));
  for (let i = 0; i < paint.children.length; i++) {
    const child = paint.children[i]!, position = positions.get(child);
    if (position === -1) positions.set(child, i);
    else if (position !== undefined) positions.delete(child);
  }
  for (const line of lines) {
    const index = positions.get(line.child);
    if (index !== undefined && index >= 0) yield { line, index };
  }
}

export function capturePassage(frame: PassageLayout | undefined, top: number, rows: number): Passage | undefined {
  if (!frame) return;
  const { paint, start } = frame;
  const lines: PassageLine[] = [];
  let i = 0, y = start;
  if (paint.offsets) {
    let hi = paint.children.length;
    while (i < hi) {
      const mid = (i + hi) >>> 1;
      if (start + paint.offsets[mid]! + height(paint, mid) <= top) i = mid + 1;
      else hi = mid;
    }
    y += paint.offsets[i] ?? 0;
  }

  const bottom = top + rows;
  for (; i < paint.children.length && y < bottom; i++) {
    const child = paint.children[i]!, h = height(paint, i);
    if (h && y + h > top && readable(child)) {
      const line = firstContent(paint, i, Math.max(0, top - y), Math.min(h, bottom - y));
      if (line !== undefined) {
        const geometry = frame.geometry ? frame.geometry[i] : messagePaint(child, paint.width, h);
        const nativeLine = geometry ? nativeMessageLine(geometry, line) : line;
        if (nativeLine !== undefined) lines.push({ child, row: y + line - top, line, atStart: y >= top,
          nativeLine, innerWidth: paint.width - (geometry?.columns ?? 0) });
      }
    }
    y += h;
  }
  const unique = Array.from(uniquePassageLines(paint, lines), match => match.line);
  return unique.length ? { width: paint.width, lines: unique } : undefined;
}

export function locatePassage(frame: PassageLayout | undefined, passage: Passage, rows: number): number | undefined {
  if (!frame || frame.paint.width !== passage.width) return;
  const { paint, start } = frame;
  for (const {line: saved, index: i} of uniquePassageLines(paint, passage.lines)) {
    const h = height(paint, i);
    if (!h) continue;
    const geometry = frame.geometry ? frame.geometry[i] : messagePaint(saved.child, paint.width, h);
    let line: number | undefined;
    if (saved.innerWidth === paint.width - (geometry?.columns ?? 0)) {
      line = saved.nativeLine - (geometry?.top ?? 0);
      for (const gap of geometry?.gaps ?? []) if (gap <= saved.nativeLine) line++;
    }
    if (line === undefined || line < 0 || line >= h || !geometry && saved.atStart)
      line = saved.atStart ? firstContent(paint, i, 0, Math.min(h, rows)) : Math.min(saved.line, h - 1);
    if (line !== undefined) return start + offset(paint, i) + line - saved.row;
  }
  return undefined;
}
