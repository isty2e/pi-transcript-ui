import * as Pi from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.js";
import { messagePaint, nativeMessageLine } from "./messages.js";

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

interface Paint {
  readonly width: number;
  readonly children: readonly Component[];
  readonly parts: readonly (readonly string[])[];
  readonly offsets?: readonly number[];
  readonly heights?: readonly number[];
  readonly total: number;
}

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

function height(paint: Paint, i: number): number {
  return paint.heights?.[i] ?? paint.parts[i]!.length;
}

function offset(paint: Paint, i: number): number {
  if (paint.offsets) return paint.offsets[i]!;
  let y = 0;
  for (let j = 0; j < i; j++) y += height(paint, j);
  return y;
}

function firstContent(paint: Paint, i: number, start: number, end: number): number | undefined {
  const lines = paint.parts[i];
  if (!lines) return;
  for (let j = start; j < end; j++) {
    const line = lines[j];
    if (typeof line === "string" && stripTerminalSequences(line).trim()) return j;
  }
  return undefined;
}

function layout(document: Component, chat: Component) {
  const parent = lastPaint(document), paint = lastPaint(chat);
  if (!parent || !paint || paint.width !== parent.width) return;
  const at = parent.children.indexOf(chat);
  if (at < 0 || parent.children.lastIndexOf(chat) !== at) return;
  return { paint, start: offset(parent, at) };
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

export function capturePassage(document: Component, chat: Component, top: number, rows: number): Passage | undefined {
  const frame = layout(document, chat);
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
        const geometry = messagePaint(child, paint.width, h);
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

export function locatePassage(document: Component, chat: Component, passage: Passage, rows: number): number | undefined {
  const frame = layout(document, chat);
  if (!frame || frame.paint.width !== passage.width) return;
  const { paint, start } = frame;
  for (const {line: saved, index: i} of uniquePassageLines(paint, passage.lines)) {
    const h = height(paint, i);
    if (!h) continue;
    const geometry = messagePaint(saved.child, paint.width, h);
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
