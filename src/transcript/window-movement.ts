import type { Component, ScrollView } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.js";
import { combineCleanup, NativeMethods, reportSafely } from "./hooks.js";
import { isRun, measureDeferred, messageWindow, withMeasuredPrefix, type Factory, type MeasuredRow } from "./native-chat.js";
import { lastPaint, type Passage } from "./passage.js";
import { inspectRuns, publishRuns, reflowChat, type ReflowChat,
  type RunChange, type RunConstructor } from "./window-reflow.js";

interface WindowChat extends ReflowChat {
  readonly pinned: boolean;
  readonly following: boolean;
  prepend(width: number, needed: number): number;
  linesNeeded?(): number;
}

interface WindowScreen {
  readonly currentLayout?: unknown;
  readonly stopped?: boolean;
  readonly contentChanged: boolean;
  beforeViewportScroll(distance: number, span: number): number | undefined;
  beforeDocumentRead(): boolean;
  onViewportFollowEnd(): void;
  updateViewportWindow(layout: unknown, view: ScrollView, lines: number): boolean;
  completeDocument(): boolean;
  shiftSelection(view: ScrollView, by: number): void;
  requestRender(): void;
}

const screenSlots = ["beforeViewportScroll", "onViewportFollowEnd", "updateViewportWindow", "completeDocument"] as const;

function supportsMovement(screen: object): screen is WindowScreen {
  return Object.isExtensible(screen) && typeof Reflect.get(screen, "contentChanged") === "boolean" &&
    [...screenSlots, "beforeDocumentRead", "shiftSelection", "requestRender"].every(key =>
      typeof Reflect.get(screen, key) === "function");
}

function frame(document: Component, chat: WindowChat) {
  const outer = lastPaint(document), inner = lastPaint(chat);
  if (!outer?.offsets || !inner?.offsets || !inner.heights || outer.width !== inner.width ||
      chat.width !== inner.width) return;
  const i = outer.children.indexOf(chat);
  if (i < 0 || outer.children.lastIndexOf(chat) !== i) return;
  return { header: outer.offsets[i]!, document: outer.total, total: inner.total,
    children: inner.children, offsets: inner.offsets, heights: inner.heights };
}

type Frame = NonNullable<ReturnType<typeof frame>>;

// Pi repacks runs on movement but preserves the individual measured rows. Only rows
// beyond these two edges are estimates; the middle may contain both runs and live cards.
interface Edges {
  readonly Run: RunConstructor;
  readonly up: MeasuredRow | undefined;
  readonly down: MeasuredRow | undefined;
}

function extend(chat: WindowChat, paint: Frame, edges: Edges, left: number, right: number) {
  const slots = chat.mountedRows, changes: RunChange[] = [];
  if (slots.length !== paint.children.length) return;

  function advance(direction: 1 | -1, edge: MeasuredRow | undefined) {
    if (!edge) return { edge, delta: 0 };
    const forward = direction === 1;
    let found = false, delta = 0;
    for (let i = forward ? 0 : slots.length - 1; i >= 0 && i < slots.length; i += direction) {
      const run = slots[i]!;
      if (!isRun(run)) continue;
      if (paint.children[i] !== run || run.constructor !== edges.Run) return;

      const rows = run.rows;
      if (!found && !rows.includes(edge)) continue;
      let y = paint.offsets[i]! + (forward ? 0 : run.height) + direction * delta;
      let updated: MeasuredRow[] | undefined, total = run.height;
      for (let j = forward ? 0 : rows.length - 1; j >= 0 && j < rows.length; j += direction) {
        const row = rows[j]!;
        if (row === edge) found = true;
        let height = row.height;
        if (found) {
          // Include a zero-height row at the left edge: it may now occupy space.
          if (forward ? y >= right : y < left) {
            if (updated) changes.push({ index: i, old: run, rows: updated, total });
            return { edge: row, delta };
          }
          height = measureDeferred(chat, row.create);
          if (height !== row.height) {
            updated ??= rows.slice();
            updated[j] = { create: row.create, height };
            delta += height - row.height;
            total += height - row.height;
          }
        }
        y += direction * height;
      }
      if (updated) changes.push({ index: i, old: run, rows: updated, total });
    }
    if (found) return { edge: undefined, delta };
  }

  const above = advance(-1, edges.up), below = advance(1, edges.down);
  if (!above || !below || chat.mountedRows !== slots) return;
  if (above.edge === edges.up && below.edge === edges.down) return { edges, above: 0, below: 0 };
  if (!publishRuns(chat, edges.Run, changes)) return;
  return { edges: above.edge || below.edge ? { Run: edges.Run, up: above.edge, down: below.edge } : undefined,
    above: above.delta, below: below.delta };
}

function residentRow(chat: WindowChat, paint: Frame, top: number) {
  let index = chat.prefix.length;
  for (const [i, child] of paint.children.entries()) {
    if (isRun(child)) index += child.rows.length;
    else {
      const y = paint.header + paint.offsets[i]!;
      if (y + paint.heights[i]! > top) return { child, index, y };
      index++;
    }
  }
}

interface LayoutSettings {
  readonly outputPad: number;
  readonly hideThinkingBlock?: boolean;
}

interface Measurements {
  readonly Run: RunConstructor;
  readonly heights: WeakMap<Factory, number>;
  matches(width: number): boolean;
}

// End discards Pi's measured runs. Save their individual, unformatted measurements,
// never a component or a run that would keep neighboring factories alive.
function remember(chat: WindowChat, settings: LayoutSettings, previous?: Measurements): Measurements | undefined {
  const { outputPad, hideThinkingBlock } = settings;
  const { width } = chat;
  if (typeof hideThinkingBlock !== "boolean" || !Number.isSafeInteger(outputPad) ||
      !width || lastPaint(chat)?.width !== width) return;

  const prior = previous?.matches(width) ? previous : undefined;
  if (!chat.measuredRuns) return prior;
  const Run = inspectRuns(chat);
  if (!Run) return;
  const heights = prior?.Run === Run ? prior.heights : new WeakMap<Factory, number>();
  for (const run of chat.mountedRows) {
    if (isRun(run)) for (const row of run.rows) heights.set(row.create, row.height);
  }
  return {
    Run, heights,
    matches: (target: number) => width === target && settings.outputPad === outputPad &&
      settings.hideThinkingBlock === hideThinkingBlock,
  };
}

interface Motion {
  readonly top: number;
  readonly lines: number;
  correction?: { height: number; shift: number };
}

export function observeWindow(renderer: object, view: ScrollView, document: Component, container: Component, settings: LayoutSettings,
    current: () => boolean, report: (error: unknown) => void) {
  const host = messageWindow(container);
  if (!host || !reflowChat(host) || !supportsMovement(renderer) || !Object.isExtensible(host) ||
      typeof host.replaceMountedChild !== "function" || typeof Reflect.get(host, "linesNeeded") !== "function" ||
      typeof Reflect.get(host, "pinned") !== "boolean" || typeof Reflect.get(host, "following") !== "boolean") return;
  const chat = host as WindowChat, screen = renderer;
  const hooks = new NativeMethods(screen, screenSlots), chatHooks = new NativeMethods(chat, ["completeNow", "prepend", "invalidate"]);
  const { beforeViewportScroll, updateViewportWindow, onViewportFollowEnd, completeDocument, beforeDocumentRead } = screen;
  const { completeNow, prepend, invalidate } = chat;
  let edges: Edges | undefined, motion: Motion | undefined;
  let saved: Measurements | undefined;
  let stale = false;
  let reading = false, active = true;

  function reset() {
    edges = undefined;
    saved = undefined;
    stale = false;
  }

  function forget() {
    saved = undefined;
    stale = chat.measuredRuns > 0;
  }

  function release() {
    active = false;
    reset();
    return combineCleanup([hooks.release(), chatHooks.release()]);
  }

  function complete(this: WindowScreen) {
    if (this !== screen || reading || !active || !current() || !chat.isHoldingBack) return completeDocument.call(this);
    const top = view.scrollTop, before = edges && frame(document, chat);
    const anchor = before && !view.isFollowingEnd ? residentRow(chat, before, top) : undefined;
    reading = true;
    try {
      const changed = completeDocument.call(this);
      if (!chat.measuredRuns) reset();
      if (changed && before && anchor) {
        const after = frame(document, chat);
        if (after?.children[anchor.index] === anchor.child) {
          const shift = after.header + after.offsets[anchor.index]! - anchor.y;
          // Native completion attributed the entire difference to the prefix.
          screen.shiftSelection(view, shift - (after.document - before.document));
          view.scrollTo(top + shift, { disableFollow: true });
        }
      }
      return changed;
    } finally { reading = false; }
  }

  function update(this: WindowScreen, layout: unknown, scroll: ScrollView, lines: number) {
    if (!edges || this !== screen || scroll !== view || view.isFollowingEnd || !active || !current())
      return updateViewportWindow.call(this, layout, scroll, lines);
    const previous = motion;
    const move: Motion = { top: view.scrollTop, lines };
    motion = move;
    try {
      const changed = updateViewportWindow.call(this, layout, scroll, lines);
      if (move.correction) {
        view.updateLayout(move.correction.height, view.viewportHeight, () => screen.requestRender());
        view.scrollTo(move.top + move.correction.shift, { disableFollow: true });
      }
      return changed;
    } finally { motion = previous; }
  }

  function prepare(distance: number, span: number): number | undefined {
    const move = motion;
    if (!edges || !move || chat.pinned || !chat.measuredRuns || !chat.linesNeeded)
      return beforeViewportScroll(distance, span);
    const paint = frame(document, chat);
    if (!paint || messageWindow(chat) !== chat) return complete.call(screen) ? 0 : undefined;
    const top = move.top - paint.header + move.lines;
    const left = Math.min(paint.total - distance, top);
    const right = Math.max(paint.total - distance + span, top + view.viewportHeight);
    const old = chat.window;
    if (isRecord(old) && old.total === paint.total && typeof old.start === "number" && left >= old.start &&
        typeof old.end === "number" && right <= old.end && !screen.contentChanged && !chat.following) return;

    let next;
    try {
      const margin = Math.max(1, Math.min(chat.linesNeeded(), span));
      next = extend(chat, paint, edges, left - margin, right + margin);
    } catch { /* An incomplete measurement must not be used for navigation. */ }
    if (!next) return complete.call(screen) ? 0 : undefined;
    edges = next.edges;
    if (!next.above && !next.below) return beforeViewportScroll(distance, span);

    const added = beforeViewportScroll(Math.max(span, paint.total + next.below - left), span) ?? 0;
    const shift = next.above + added;
    if (next.below) move.correction = { height: paint.document + shift + next.below, shift };
    return shift;
  }

  function read(this: WindowChat) {
    // Reading chat.children directly also pins the document, outside beforeDocumentRead.
    if (this !== chat || !active || reading || !current() || screen.stopped || !screen.currentLayout ||
        screen.completeDocument !== complete || screen.beforeDocumentRead !== beforeDocumentRead ||
        !chat.linesNeeded || !chat.isHoldingBack || view.isFollowingEnd) return completeNow.call(this);
    const changed = complete.call(screen);
    if (changed) screen.requestRender();
    return changed;
  }

  function revisit(this: WindowChat, width: number, needed: number) {
    if (!active || this !== chat || chat.following || !saved || !current() || chat.invalidate !== invalidateWindow)
      return prepend.call(this, width, needed);
    const cache = saved;
    if (!cache.matches(width)) {
      forget();
      return prepend.call(this, width, needed);
    }
    // A wholly zero-height prepend need not trigger native repacking.
    let positive = false;
    return withMeasuredPrefix(chat, create => {
      if (cache !== saved) return;
      const height = cache.heights.get(create);
      if (height === undefined || !positive && !height) return;
      try {
        // A shared separator factory can occur at several distinct positions.
        const run = new cache.Run([{ create, height }], height);
        positive = true;
        return run;
      } catch {
        saved = undefined;
        return;
      }
    }, () => prepend.call(this, width, needed));
  }

  function invalidateWindow(this: WindowChat) {
    if (active && this === chat) forget();
    invalidate.call(this);
  }

  function follow() {
    let cache;
    if (active && current() && !edges && !stale && (saved || chat.measuredRuns) && messageWindow(chat) === chat &&
        chat.prepend === revisit && chat.invalidate === invalidateWindow) {
      try { cache = remember(chat, settings, saved); }
      catch { /* Reusing the old measurements is optional. */ }
    }
    reset();
    saved = cache;
    onViewportFollowEnd();
  }

  try {
    hooks.install("updateViewportWindow", update);
    hooks.install("beforeViewportScroll", prepare);
    hooks.install("completeDocument", complete);
    hooks.install("onViewportFollowEnd", follow);
    chatHooks.install("completeNow", read);
    if (typeof prepend === "function" && !Object.hasOwn(chat, "prepend") && !Object.hasOwn(chat, "invalidate")) {
      chatHooks.install("prepend", revisit);
      chatHooks.install("invalidate", invalidateWindow);
    }
  } catch {
    const result = release();
    if (result.kind === "cleanup-incomplete") reportSafely(() => report(result.failures[0]!.error));
    return;
  }

  return {
    release, reset, forget,
    get pending() { return !!edges; },
    start(passage: Passage) {
      if (!active || !current() || chat.pinned || screen.updateViewportWindow !== update ||
          screen.beforeViewportScroll !== prepare || screen.completeDocument !== complete ||
          screen.onViewportFollowEnd !== follow || chat.completeNow !== read || messageWindow(chat) !== chat) return false;
      const slots = chat.mountedRows;
      const pivot = passage.lines.map(line => slots.indexOf(line.child)).find(index => index >= 0);
      if (pivot === undefined) return false;
      const Run = inspectRuns(chat);
      if (!Run) return false;
      let up: MeasuredRow | undefined, down: MeasuredRow | undefined;
      for (const [i, child] of slots.entries()) {
        if (!isRun(child)) continue;
        if (i < pivot) up = child.rows.at(-1);
        else { down = child.rows[0]; break; }
      }
      chat.window = undefined;
      edges = { Run, up, down };
      return true;
    },
  };
}
