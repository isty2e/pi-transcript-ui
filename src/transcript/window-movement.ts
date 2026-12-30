import type { Component, ScrollView } from "@earendil-works/pi-tui";
import { attemptCleanup, combineCleanup, NativeMethods, reportSafely } from "./hooks.ts";
import { coversWindow, isRun, measureDeferred, messageWindow, observeWindowReads, type Factory, type MeasuredRow } from "./native-chat.ts";
import { lastPaint, mountedPositions, passageOwner, uniquePassageLines, type Passage } from "./passage.ts";
import { inspectRuns, publishRuns, reflowChat, type ReflowChat,
  type RunChange, type RunConstructor } from "./window-reflow.ts";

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
  beforeDocumentRead(): boolean | number | undefined;
  onViewportFollowEnd(): void;
  updateViewportWindow(layout: unknown, view: ScrollView, lines: number): boolean;
  completeDocument(): boolean;
  shiftSelection(view: ScrollView, by: number): void;
  requestRender(): void;
}

const screenSlots = ["beforeDocumentRead", "beforeViewportScroll", "onViewportFollowEnd", "updateViewportWindow", "completeDocument"] as const;

function supportsMovement(screen: object): screen is WindowScreen {
  return Object.isExtensible(screen) && typeof Reflect.get(screen, "contentChanged") === "boolean" &&
    [...screenSlots, "shiftSelection", "requestRender"].every(key =>
      typeof Reflect.get(screen, key) === "function");
}

function frame(document: Component, chat: WindowChat) {
  const outer = lastPaint(document), inner = lastPaint(chat);
  if (!outer || !inner || outer.width !== inner.width || chat.width !== inner.width) return;
  const owner = passageOwner(chat);
  const i = outer.positions.get(owner);
  if (i === undefined || i < 0 || outer.heights[i] !== inner.total) return;
  return { width: inner.width, header: outer.offsets[i]!, document: outer.total, total: inner.total,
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

function sameOrder(slots: readonly Component[], paint: Frame) {
  return slots.length === paint.children.length && slots.every((slot, i) => paint.children[i] === passageOwner(slot));
}

function extend(chat: WindowChat, paint: Frame, edges: Edges, left: number, right: number) {
  const slots = chat.mountedRows, changes: RunChange[] = [];
  const layout = inspectRuns(chat);
  if (!layout || layout.Run !== edges.Run || !sameOrder(slots, paint)) return;
  const {runs} = layout;

  function advance(direction: 1 | -1, edge: MeasuredRow | undefined) {
    if (!edge) return { edge, delta: 0 };
    const forward = direction === 1;
    let found = false, delta = 0;
    for (let k = forward ? 0 : runs.length - 1; k >= 0 && k < runs.length; k += direction) {
      const {index, old, owners, heights, factories, total: prior} = runs[k]!;
      if (!found && !owners.includes(edge)) continue;
      let y = paint.offsets[index]! + (forward ? 0 : prior) + direction * delta;
      let updated: MeasuredRow[] | undefined, total = prior;
      for (let j = forward ? 0 : owners.length - 1; j >= 0 && j < owners.length; j += direction) {
        const row = owners[j]!;
        if (row === edge) found = true;
        let height = heights[j]!;
        if (found) {
          // Include a zero-height row at the left edge: it may now occupy space.
          if (forward ? y >= right : y < left) {
            if (updated) changes.push({index, old, rows: updated, total});
            return {edge: row, delta};
          }
          const create = factories[j]!;
          height = measureDeferred(chat, create);
          if (!Number.isSafeInteger(height) || height < 0) return;
          const difference = height - heights[j]!;
          if (difference) {
            updated ??= owners.slice();
            updated[j] = {create, height};
            delta += difference;
            total += difference;
          }
        }
        y += direction * height;
      }
      if (updated) changes.push({index, old, rows: updated, total});
    }
    if (found) return { edge: undefined, delta };
  }

  const above = advance(-1, edges.up), below = advance(1, edges.down);
  if (!above || !below || chat.mountedRows !== slots) return;
  if (above.edge === edges.up && below.edge === edges.down) return { edges, above: 0, below: 0 };
  // Factories can re-enter Pi. Check the whole batch once before publishing,
  // including a replacement or height change inside the same slots array.
  if (chat.width !== paint.width || !sameOrder(slots, paint)) return;
  for (const {old, owners, heights, factories, total} of runs) {
    const {rows, height} = old;
    if (height !== total || rows.length !== owners.length || rows.some((row, i) =>
      row !== owners[i] || row.height !== heights[i] || row.create !== factories[i])) return;
  }
  if (!publishRuns(chat, edges.Run, changes)) return;
  return { edges: above.edge || below.edge ? { Run: edges.Run, up: above.edge, down: below.edge } : undefined,
    above: above.delta, below: below.delta };
}

function residentRow(paint: Frame, top: number, prefix: number, sizes: readonly number[]) {
  let index = prefix;
  for (const [i, child] of paint.children.entries()) {
    const count = sizes[i];
    if (count === undefined) return;
    if (count) index += count;
    else {
      const y = paint.header + paint.offsets[i]!;
      if (y + paint.heights[i]! > top) return {child, index, y};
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
  readonly width: number;
  readonly outputPad: number;
  readonly hideThinkingBlock: boolean;
}

function sameLayout(cache: Measurements, width: number, outputPad: number, hideThinkingBlock: boolean | undefined) {
  return cache.width === width && cache.outputPad === outputPad && cache.hideThinkingBlock === hideThinkingBlock;
}

// End discards Pi's measured runs. Save their individual, unformatted measurements,
// never a component or a run that would keep neighboring factories alive.
function remember(chat: WindowChat, settings: LayoutSettings, previous?: Measurements): Measurements | undefined {
  const { outputPad, hideThinkingBlock } = settings;
  const { width } = chat;
  if (typeof hideThinkingBlock !== "boolean" || !Number.isSafeInteger(outputPad) ||
      !width || lastPaint(chat)?.width !== width) return;

  const prior = previous && sameLayout(previous, width, outputPad, hideThinkingBlock) ? previous : undefined;
  if (!chat.measuredRuns) return prior;
  const layout = inspectRuns(chat);
  if (!layout) return;
  const {Run, runs} = layout;
  const heights = prior?.Run === Run ? prior.heights : new WeakMap<Factory, number>();
  for (const run of runs) {
    for (const [i, create] of run.factories.entries()) heights.set(create, run.heights[i]!);
  }
  return {Run, heights, width, outputPad, hideThinkingBlock};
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
  const hooks = new NativeMethods(screen, screenSlots), chatHooks = new NativeMethods(chat, ["prepend", "invalidate"]);
  const { beforeViewportScroll, updateViewportWindow, onViewportFollowEnd, completeDocument, beforeDocumentRead } = screen;
  const { prepend, invalidate } = chat;
  const completion = observeWindowReads(chat, read);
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
    return combineCleanup([attemptCleanup("window reads", completion.release), hooks.release(), chatHooks.release()]);
  }

  function prepareDocument(this: WindowScreen) {
    const result = beforeDocumentRead.call(this);
    // A numeric prefix delta lets Pi skip layout. After a partial reflow the
    // formerly estimated rows on either side of the anchor can both change.
    return reading && edges && typeof result === "number" ? true : result;
  }

  function complete(this: WindowScreen) {
    if (this !== screen || reading || !active || !current() || !chat.isHoldingBack) return completeDocument.call(this);
    const top = view.scrollTop, before = edges && frame(document, chat);
    const slots = before && !view.isFollowingEnd && chat.mountedRows;
    const anchor = before && slots && sameOrder(slots, before) ? residentRow(before, top, chat.prefix.length,
      slots.map(child => isRun(child) ? child.rows.length : 0)) : undefined;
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
    if (coversWindow(chat.window, paint.total, left, right) && !screen.contentChanged && !chat.following) return;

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

  function read() {
    // Reading chat.children directly also pins the document, outside beforeDocumentRead.
    if (!active || reading || !current() || screen.stopped || !screen.currentLayout ||
        screen.completeDocument !== complete || screen.beforeDocumentRead !== prepareDocument ||
        !chat.linesNeeded || !chat.isHoldingBack || view.isFollowingEnd) return;
    const changed = complete.call(screen);
    if (changed) screen.requestRender();
    return changed;
  }

  function revisit(this: WindowChat, width: number, needed: number) {
    const load = () => prepend.call(this, width, needed);
    if (!active || this !== chat) return load();
    return completion.prepend(load, () => reusePrefix(width));
  }

  function reusePrefix(width: number) {
    if (chat.following || !saved || !current() || chat.invalidate !== invalidateWindow) return;
    const cache = saved;
    if (!sameLayout(cache, width, settings.outputPad, settings.hideThinkingBlock)) {
      forget();
      return;
    }
    // A wholly zero-height prepend need not trigger native repacking.
    let positive = false;
    return (create: Factory) => {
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
    };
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
    hooks.install("beforeDocumentRead", prepareDocument);
    hooks.install("completeDocument", complete);
    hooks.install("onViewportFollowEnd", follow);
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
          screen.beforeViewportScroll !== prepare || screen.completeDocument !== complete || screen.beforeDocumentRead !== prepareDocument ||
          screen.onViewportFollowEnd !== follow || !completion.current()) return false;
      const slots = chat.mountedRows;
      const pivot = uniquePassageLines(mountedPositions(slots), passage.lines).next().value?.index;
      if (pivot === undefined) return false;
      const layout = inspectRuns(chat);
      if (!layout) return false;
      const {Run, runs} = layout;
      let up: MeasuredRow | undefined, down: MeasuredRow | undefined;
      for (const {index, owners} of runs) {
        if (index < pivot) up = owners.at(-1);
        else { down = owners[0]; break; }
      }
      chat.window = undefined;
      edges = { Run, up, down };
      return true;
    },
  };
}
