import { Spacer, type Component } from "@earendil-works/pi-tui";
import type { TranscriptAppearance } from "../transcript-appearance.js";
import { NativeMethods, type CleanupOutcome } from "./hooks.js";
import { heightProjection } from "./messages.js";
import { isRun, messageWindow, type Factory, type MeasuredRow, type MeasuredRun, type WindowedChat } from "./native-chat.js";
import { lastPaint, uniquePassageLines, type Passage } from "./passage.js";

export interface ReflowChat extends WindowedChat {
  readonly width: number;
  readonly factories: WeakMap<Component, Factory>;
  readonly measuredCount: number;
  readonly measuredRuns: number;
  window: unknown;
  childFromEnd(offset: number): Component | undefined;
  ensureRowsFromEnd(distance: number, height: number): number | undefined;
  renderEndFirst(needed: () => number): void;
  completeNow(): boolean;
  replaceMountedChild(index: number, child: Component): void;
}

export function reflowChat(chat: WindowedChat): chat is ReflowChat {
  const host = chat as Partial<ReflowChat>;
  return host.factories instanceof WeakMap && typeof host.childFromEnd === "function" &&
    typeof host.ensureRowsFromEnd === "function" && typeof host.renderEndFirst === "function" &&
    typeof host.completeNow === "function" && Number.isSafeInteger(host.measuredRuns) &&
    Number.isSafeInteger(host.measuredCount) && Object.getOwnPropertyDescriptor(chat, "window")?.writable === true;
}

export type RunConstructor = new (rows: MeasuredRow[], height: number) => MeasuredRun;

export interface RunChange {
  readonly index: number;
  readonly old: MeasuredRun;
  readonly rows: MeasuredRow[];
  readonly total: number;
}

export function inspectRuns(chat: ReflowChat): RunConstructor | undefined {
  const slots = chat.mountedRows;
  let runs = 0, count = 0, last = -1;
  let Run: RunConstructor | undefined;

  for (const [index, old] of slots.entries()) {
    if (!isRun(old)) continue;
    const prototype = Object.getPrototypeOf(old);
    if (Object.getPrototypeOf(prototype) !== Spacer.prototype || Object.getPrototypeOf(old.constructor) !== Spacer ||
        old.constructor.prototype !== prototype ||
        Run && Run !== old.constructor || chat.factories.has(old) || !old.rows.length ||
        Reflect.get(old, "lines") !== old.height) return;
    Run = old.constructor as RunConstructor;
    last = index;
    runs++;
    count += old.rows.length;

    let sum = 0;
    for (const row of old.rows) {
      if (typeof row.create !== "function" || !Number.isSafeInteger(row.height) || row.height < 0) return;
      sum += row.height;
    }
    if (sum !== old.height) return;
  }
  if (Run && runs === chat.measuredRuns && count === chat.measuredCount + runs &&
      chat.childFromEnd(slots.length - 1 - last) === undefined) return Run;
}

function projectRuns(chat: ReflowChat, project: NonNullable<ReturnType<typeof heightProjection>>) {
  const changes: RunChange[] = [];
  for (const [index, old] of chat.mountedRows.entries()) {
    if (!isRun(old)) continue;
    let total = 0;
    let rows: MeasuredRow[] | undefined;
    for (let i = 0; i < old.rows.length; i++) {
      const row = old.rows[i]!;
      const height = project(row.create, row.height);
      if (height === undefined || !Number.isSafeInteger(height) || height < 0) return;
      total += height;
      if (height !== row.height) {
        rows ??= old.rows.slice();
        rows[i] = { create: row.create, height };
      }
    }
    if (rows) changes.push({ index, old, rows, total });
  }
  return changes;
}

export function publishRuns(chat: ReflowChat, Run: RunConstructor, changes: RunChange[]): boolean {
  const slots = chat.mountedRows, count = chat.childCount;
  const replacements = [];
  for (const { index, old, rows, total } of changes) {
    const fresh = new Run(rows, total);
    if (fresh.rows !== rows || fresh.height !== total || Reflect.get(fresh, "lines") !== total) return false;
    replacements.push({ index, old, fresh });
  }
  if (slots !== chat.mountedRows || count !== chat.childCount) return false;

  // An unchanged total can still put different rows inside the old interval.
  chat.window = undefined;
  try {
    for (const { index, old, fresh } of replacements) {
      if (slots[index] !== old) throw new Error("Measured row moved before replacement");
      chat.replaceMountedChild(index, fresh);
      if (chat.mountedRows !== slots || slots[index] !== fresh) throw new Error("Measured row replacement lost");
    }
  } catch {
    for (const { index, old, fresh } of replacements) {
      if (chat.mountedRows[index] === fresh) chat.replaceMountedChild(index, old);
    }
    return false;
  }
  return true;
}

export function projectWindow(container: Component, previous: TranscriptAppearance, next: TranscriptAppearance,
    padding: number, local?: () => boolean): boolean {
  const chat = messageWindow(container);
  if (!chat || !reflowChat(chat) || !Number.isSafeInteger(padding) || padding < 0 ||
      chat.width !== lastPaint(chat)?.width || typeof chat.replaceMountedChild !== "function") return false;
  if (!chat.measuredRuns) {
    chat.window = undefined;
    return true;
  }
  const project = heightProjection(chat.width, padding, previous, next);
  if (!project) return local?.() ?? false;
  const Run = inspectRuns(chat);
  const changes = Run && projectRuns(chat, project);
  return !!Run && !!changes && publishRuns(chat, Run, changes);
}

interface ReturnWindow {
  release?(): CleanupOutcome;
  resume(local?: () => boolean): Passage | undefined;
}

export function prepareReturn(container: Component, passage: Passage, width: number, rows: number): ReturnWindow | undefined {
  const chat = messageWindow(container);
  if (!chat || width !== passage.width) return;
  const complete = (chat as Partial<ReflowChat>).completeNow;
  if (typeof complete !== "function") return;
  const whole = () => { complete.call(chat); return passage; };
  const paint = lastPaint(chat);
  if (!reflowChat(chat) || !paint?.offsets || !paint.heights || chat.isHoldingBack || chat.childCount !== paint.children.length)
    return { resume: whole };

  const count = chat.childCount;
  for (const {line, index} of uniquePassageLines(paint, passage.lines)) {
    if (chat.mountedRows[index] !== line.child) continue;
    const fromEnd = paint.total - paint.offsets[index]! + line.row;
    // renderEndFirst enables trimming; the next renderer invalidates the regular paint immediately afterwards.
    const distance = fromEnd - Math.min(line.line, paint.heights[index]! - 1);
    if (!Number.isSafeInteger(distance) || distance <= 0 || !Object.isExtensible(chat) || Object.hasOwn(chat, "renderEndFirst"))
      return { resume: whole };
    const methods = new NativeMethods(chat, ["renderEndFirst"]);
    const start = chat.renderEndFirst;
    let active = true, prepared = false;
    methods.install("renderEndFirst", function (this: ReflowChat, needed: () => number) {
      start.call(this, needed);
      if (!active || this !== chat) return;
      active = false;
      try {
        if (this.width !== paint.width || this.childCount !== count || this.mountedRows[index] !== line.child) return;
        this.ensureRowsFromEnd(distance, rows);
        prepared = this.childFromEnd(count - 1 - index) === line.child;
      } catch { /* Let Pi finish switching before falling back to the whole document. */ }
    });
    return {
      release() { active = false; return methods.release(); },
      resume(local) {
        if (prepared && paint.width === width) return passage;
        try { if (prepared && local?.()) return passage; }
        catch { /* The old-width runs must be discarded together. */ }
        return whole();
      },
    };
  }
  return { resume: () => undefined };
}
