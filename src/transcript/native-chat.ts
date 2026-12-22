import { Container, Spacer, type Component } from "@earendil-works/pi-tui";
import { boltMessageRendering, type BoltLiveLines } from "../bolt-message-render.ts";
import { attachOutput } from "./pointer/screen.ts";
import type { MessageInsertion } from "./messages.ts";
import { isRecord } from "../intent.ts";
import { consumeMouse } from "../navigation.ts";
import { NativeMethods, propertyDescriptor } from "./hooks.ts";
import { isTool, observesToolCopies } from "./native-tool.ts";

export interface ChatContainer extends Component {
  children: Component[];
  addChild(child: Component): void;
  removeChild(child: Component): void;
  clear(): void;
}

export type Factory = () => Component;

export interface MeasuredRow {
  readonly create: Factory;
  readonly height: number;
}

export interface MeasuredRun extends Spacer {
  readonly rows: readonly MeasuredRow[];
  readonly height: number;
}

export function isRun(child: Component): child is MeasuredRun {
  return child instanceof Spacer && Array.isArray(Reflect.get(child, "rows"));
}

export interface WindowedChat extends ChatContainer {
  readonly prefix: (Component | Factory)[];
  readonly mountedRows: readonly Component[];
  readonly mountedChildren: Component[];
  readonly isHoldingBack: boolean;
  readonly childCount: number;
  renderedChildHeight?(child: Component, index: number, width: number): number | undefined;
  addDeferredChild(create: Factory): void;
  materialize(row: Component | Factory): Component;
}

type MeasuredPrefix = (create: Factory) => MeasuredRun | undefined;

interface MessageWindow {
  readonly chat: WindowedChat;
  readonly measure: (child: Component, width: number) => number;
  readonly ownsCompletion: () => boolean;
  reuse?: MeasuredPrefix | undefined;
  addingMessage: boolean;
}

const windows = new WeakMap<object, MessageWindow>();
const readers = new WeakMap<WindowedChat, () => boolean | undefined>();
export function observeWindowReads(chat: WindowedChat, complete: () => boolean | undefined) {
  readers.set(chat, complete);
  return {
    current: () => readers.get(chat) === complete && windows.get(chat)?.ownsCompletion(),
    prepend(load: () => number, prepareReuse: () => MeasuredPrefix | undefined) {
      const window = readers.get(chat) === complete && windows.get(chat);
      if (!window) return load();
      window.reuse = prepareReuse();
      try { return load(); }
      finally { window.reuse = undefined; }
    },
    release() { if (readers.get(chat) === complete) readers.delete(chat); },
  };
}

const replays = new WeakMap<object, { readonly chat: WindowedChat; readonly methods: NativeMethods; release(): void }>();
const messageBoundary = new Spacer(0);
const windowMessages = new WeakMap<Component, Factory>();

function supportsWindow(chat: ChatContainer): chat is WindowedChat {
  const host = chat as Partial<WindowedChat>;
  return !!boltMessageRendering && Array.isArray(host.prefix) && Array.isArray(host.mountedRows) &&
    Array.isArray(host.mountedChildren) && typeof host.isHoldingBack === "boolean" && typeof host.childCount === "number" &&
    ["addDeferredChild", "materialize"].every(key => {
      const descriptor = propertyDescriptor(chat, key);
      return descriptor?.writable && typeof descriptor.value === "function" && !Object.hasOwn(chat, key);
    });
}

function canWrapRender(container: ChatContainer): boolean {
  const render = propertyDescriptor(container, "render");
  return Boolean(Object.isExtensible(container) && render && "value" in render && render.writable && typeof render.value === "function");
}

// Pi can replay a cleared document before session_start attaches the presentation.
// Keep every component resident until then: only the presentation can defer known messages.
export function prepareChatReplay(container: {children: Component[]}): { install(): void; release(): void } | undefined {
  const chat = container as ChatContainer;
  if (windows.has(chat) || replays.has(chat) || !supportsWindow(chat) || chat.childCount !== 0 ||
    !canWrapRender(chat) || typeof chat.addChild !== "function") return undefined;

  const methods = new NativeMethods(chat, ["addDeferredChild"], true);
  const defer = chat.addDeferredChild;
  const replay = {
    chat, methods,
    install() {
      replays.set(chat, replay);
      methods.install("addDeferredChild", function (this: WindowedChat, create: Factory) {
        if (replays.get(this) !== replay || !methods.owns("addDeferredChild")) return defer.call(this, create);
        this.addChild(create());
      });
    },
    release() {
      if (replays.get(chat) !== replay) return;
      const result = methods.release();
      if (result.kind === "cleanup-incomplete") throw result.failures[0]!.error;
      replays.delete(chat);
    },
  };
  return replay;
}

function replayWindow(chat: object): WindowedChat | undefined {
  const replay = replays.get(chat);
  return replay?.methods.owns("addDeferredChild") ? replay.chat : undefined;
}

function residentWindow(chat: object): WindowedChat | undefined {
  return windows.get(chat)?.chat ?? replayWindow(chat);
}

export function isWindowMessage(child: Component): boolean { return child === messageBoundary || windowMessages.has(child); }

export function messageFactory(child: Component): Factory | undefined { return windowMessages.get(child); }

export function followWindowCopy(original: Component, copy: Component): void {
  const factory = messageFactory(original);
  if (factory) windowMessages.set(copy, factory);
}

export function addDeferredMessage(chat: object, facts: MessageInsertion, add: () => unknown): unknown {
  const window = windows.get(chat);
  if (!window || !facts.deferredBarrier) return add();
  const previous = window.addingMessage;
  window.addingMessage = true;
  try { return add(); } finally { window.addingMessage = previous; }
}

export function hasMessageWindow(chat: object): boolean { return windows.has(chat); }

export function messageWindow(chat: Component): WindowedChat | undefined { return windows.get(chat)?.chat; }

function data(target: object, key: string): unknown { return Object.getOwnPropertyDescriptor(target, key)?.value; }

export function coversWindow(window: unknown, total: number, start: number, end: number): boolean {
  if (!isRecord(window) || data(window, "total") !== total) return false;
  const left = data(window, "start"), right = data(window, "end");
  return typeof left === "number" && start >= left && typeof right === "number" && end <= right;
}

function buffered(chat: WindowedChat, [distance, span]: unknown[]) {
  const total = data(chat, "renderedHeight");
  if (typeof total !== "number" || typeof distance !== "number" || typeof span !== "number") return;
  const top = total - distance;
  return coversWindow(data(chat, "window"), total, top, top + span);
}

export function measureDeferred(chat: WindowedChat & { readonly width: number }, create: Factory): number {
  const window = windows.get(chat);
  if (!window) throw new Error("Transcript window retired");
  const child = create();
  windowMessages.set(child, create);
  return window.measure(child, chat.width);
}

// Reading children pins Pi-Bolt's entire document, even when it is still empty.
export function mutableChat(chat: {children: Component[]}): Component[];
export function mutableChat(chat: object): unknown;
export function mutableChat(chat: object): unknown {
  const candidate = chat as ChatContainer;
  const host = residentWindow(chat) ?? (supportsWindow(candidate) ? candidate : undefined);
  return host && !host.isHoldingBack ? host.mountedChildren : candidate.children;
}

export function chatTail(chat: {children: Component[]}): Component[] {
  return residentWindow(chat)?.mountedChildren ?? chat.children;
}

// Keep the actual lists: a flattened window has a new identity on every read.
// Reading chat.children instead would force Pi to load the deferred prefix.
export function residentSlots(chat: {children: Component[]}) {
  const host = residentWindow(chat);
  if (!host) return [chat.children] as const;
  return [host.prefix, host.mountedRows] as const;
}

export function slotOrder(parts: ReturnType<typeof residentSlots>): readonly Component[] {
  if (parts.length === 1) return parts[0];
  const [prefix, rows] = parts;
  if (!prefix.length) return rows;
  const order: Component[] = [];
  visitPrefix(prefix, child => { order.push(child); });
  return order.concat(rows);
}

export function orderedChat(chat: {children: Component[]}): readonly Component[] {
  return slotOrder(residentSlots(chat));
}

// Only message barriers may be deferred. Measured runs in mountedRows are barriers too.
function visitPrefix(prefix: (Component | Factory)[],
    visit: (child: Component, ordinal: number, index: number) => void): number {
  let ordinal = 0;
  for (let i = 0; i < prefix.length; i++) {
    const row = prefix[i]!;
    if (typeof row !== "function") visit(row, ordinal++, i);
    else if (!i || typeof prefix[i - 1] !== "function") visit(messageBoundary, ordinal++, i);
  }
  return ordinal;
}

/** Substitute a resident slot in place without moving it across the window boundary. */
export function projectChatSlots(chat: ChatContainer, project: (child: Component, ordinal: number) => Component): boolean {
  const host = windows.get(chat)?.chat;
  let current = true;
  const update = (slots: (Component | Factory)[], index: number, child: Component, ordinal: number) => {
    const next = project(child, ordinal);
    if (slots[index] !== child) current = false;
    else if (next !== child) slots[index] = next;
  };

  const start = host ? visitPrefix(host.prefix, (child, ordinal, i) => {
    if (child !== messageBoundary) update(host.prefix, i, child, ordinal);
  }) : 0;
  const tail = chatTail(chat);
  for (let i = 0; i < tail.length; i++) update(tail, i, tail[i]!, start + i);
  return current;
}

export class UnsupportedTranscriptContainerError extends Error {
  constructor() {
    super("Unsupported Pi transcript container; native tools left unchanged");
    this.name = "UnsupportedTranscriptContainerError";
  }
}

interface ChatPresentation {
  active(): boolean;
  mounted(child: Component, replacement?: () => Component | undefined): void;
  materialized(child: Component): void;
  measure(child: Component, width: number): number;
  windowMoved(): void;
  slot(child: Component): Component;
  sourceOf(child: Component): Component;
  removed(child: Component): void;
  clear(nativeClear: () => void): void;
  project(): void;
  draw<T>(paint: () => T): T;
  measureLayout<T>(measure: () => T): T;
  tracksActivity(): boolean;
  requestRender(): void;
}

export function captureChat(root: unknown, previous?: WindowedChat) {
  const children = isRecord(root) ? root.children : undefined;
  const document = (Array.isArray(children) ? children[0] : undefined) as Partial<ChatContainer> | undefined;
  // The successor only needs to check the shape. Reading all children here would pin the window.
  const predecessor = (node: object) => node === previous && supportsWindow(previous) ? previous : replayWindow(node);
  const inspect = (node: object) => predecessor(node)?.mountedRows ?? mutableChat(node);

  // Pi 0.85.1 puts header, resource notices and chat inside its document.
  // A directly supplied chat container remains supported by the adapter API.
  if (!isRecord(document)) throw new UnsupportedTranscriptContainerError();
  const sections = inspect(document);
  if (!Array.isArray(sections)) throw new UnsupportedTranscriptContainerError();
  for (const section of sections) if (!isRecord(section)) throw new UnsupportedTranscriptContainerError();
  const nested = document !== previous && !replays.has(document) && sections.length === 3 && sections.every((section) =>
    !isTool(section) && Array.isArray(inspect(section)) &&
    typeof (section as Partial<ChatContainer>).addChild === "function" &&
    typeof (section as Partial<ChatContainer>).clear === "function");
  const chat = (nested ? sections[2] : document) as Partial<ChatContainer> | undefined;
  if (!chat || !Array.isArray(inspect(chat)) || typeof chat.addChild !== "function" ||
    typeof chat.removeChild !== "function" || typeof chat.clear !== "function") {
    throw new UnsupportedTranscriptContainerError();
  }
  const container = chat as ChatContainer;
  // A factory queued through another hook could be a tool, not a message barrier.
  const replay = replayWindow(container);
  const continuing = container === previous || !!replay && replay.prefix.every(row => typeof row !== "function");
  replays.get(container)?.release();

  const canWrapDraw = canWrapRender(container);
  const host = canWrapDraw && supportsWindow(container) ? container : undefined;
  const originalAdd = container.addChild;
  const originalRemove = container.removeChild;
  const originalClear = container.clear;
  const originalRender = container.render;
  const originalMouse = container.handleMouse;
  const mouseDescriptor = propertyDescriptor(container, "handleMouse");
  const methods = new NativeMethods(container, ["addChild", "addDeferredChild", "materialize", "ensureRowsFromEnd", "keepLastRows", "completeNow",
    "replaceMountedChild", "removeChild", "clear", "render", "handleMouse"], true);
  const publishesOnDraw = (): boolean => canWrapDraw && Object.getOwnPropertyDescriptor(container, "render")?.value === render;

  const bindWindow = (chat: WindowedChat) => windows.set(chat, {
    chat, addingMessage: false, measure: view.measure,
    ownsCompletion: () => methods.owns("completeNow"),
  });
  let view: ChatPresentation;
  let drawing = false;
  let failedPlacement = 0;
  let activityFrame = 0;
  let paintedChat: ReturnType<typeof measure> | undefined;
  let output: ReturnType<typeof attachOutput> | undefined;

  // While Pi measures a popped prefix entry it is in neither list. A tool read
  // must not reconcile that temporary absence as removal of the tool.
  function preparing<T>(action: () => T): T {
    const previous = drawing;
    drawing = true;
    try { return action(); } finally { drawing = previous; }
  }

  function layout<T>(chat: ChatContainer, paint: (frame: number) => T, measuring = false): T {
    // Each rejected shared Call retires one binding. Recompute any affected
    // earlier headings before publishing the enclosing transcript.
    let start: number, result: T, retry = false;
    do {
      if (retry) view.project();
      start = failedPlacement;
      retry = true;
      result = preparing(() => {
        const window = windows.get(chat)?.chat, before = window?.prefix.length;
        const output = paint(activityFrame);
        if (window && before !== window.prefix.length && view.active()) view.windowMoved();
        return output;
      });
    } while (!measuring && start !== failedPlacement && view.active());
    return result;
  }

  function measure(chat: ChatContainer, width: number, measuring = false) {
    return layout(chat, frame => ({frame, width, lines: originalRender.call(chat, width),
      first: host?.mountedRows[0], relocated: false}), measuring);
  }

  const render = function (this: ChatContainer, width: number): readonly string[] {
    const result = view.draw(() => measure(this, width));
    if (view.active() && methods.has("handleMouse")) paintedChat = result;
    return result.lines;
  };
  const mouse: NonNullable<ChatContainer["handleMouse"]> = function (this: ChatContainer, event) {
    if (!view.active() || !publishesOnDraw()) return originalMouse?.call(this, event);
    let paint = paintedChat;
    // Without its cached heights Pi-Bolt measures new children during hit testing. Query the
    // first child of the paint, not today's first child, so an idle copy doesn't look like a reset.
    if (!paint || paint.width !== event.width || (typeof host?.renderedChildHeight === "function" &&
        (!paint.first || host.renderedChildHeight(paint.first, 0, paint.width) === undefined))) {
      view.requestRender();
      return consumeMouse(event);
    }

    // Pi hit-tests the last paint. Let each row check its own geometry: an append elsewhere
    // must not steal a widget's wheel or force a synchronous chat layout on every movement.
    if (event.type === "wheel" || event.type === "move") return originalMouse?.call(this, event);

    if (paint.relocated) {
      const { width, lines } = paint;
      const current = view.measureLayout(() => measure(this, width, true));
      if (paint !== paintedChat || current.lines.length !== lines.length || current.lines.some((line, i) => line !== lines[i])) {
        // The comparison replaced Pi's hit map without displaying the new rows.
        if (paint === paintedChat) paintedChat = undefined;
        view.requestRender();
        return consumeMouse(event);
      }
      paintedChat = paint = current;
    }
    // The addressed control checks current evidence. A preliminary read here
    // would let a single press retry a failed lookup before reaching that check.
    if (view.tracksActivity() && paint.frame !== activityFrame) {
      view.requestRender(); return consumeMouse(event);
    }
    return originalMouse?.call(this, event);
  };

  return {
    container, canWrapDraw, publishesOnDraw, preparing,
    retireOutput<T>(run: () => T) { return output ? output.retire(run) : run(); },
    get drawing() { return drawing; },
    activityChanged() { activityFrame++; },
    placementFailed() { failedPlacement++; activityFrame++; },
    install(presentation: ChatPresentation, watchActivity: boolean): void {
      view = presentation;
      const replace = propertyDescriptor(container, "replaceMountedChild");
      const originalReplace: unknown = replace?.value;
      if (host) {
        const defer = host.addDeferredChild, materialize = host.materialize;
        for (const key of ["ensureRowsFromEnd", "keepLastRows", "completeNow"] as const) {
          const method = propertyDescriptor(host, key);
          const original: unknown = method?.value;
          if (!method?.writable || typeof original !== "function" || Object.hasOwn(host, key)) continue;
          methods.install(key, function (this: WindowedChat, ...args: unknown[]) {
            const read = () => Reflect.apply(original, this, args);
            if (this !== host || !view.active() || !methods.owns(key)) return read();
            if (key === "completeNow") {
              if (!this.isHoldingBack) return read();
              const handled = readers.get(this)?.();
              if (handled !== undefined) return handled;
            }
            if (drawing) return read();
            if (key === "ensureRowsFromEnd" && buffered(this, args)) return read();
            return view.measureLayout(() => key === "ensureRowsFromEnd" ? layout(this, read, true) : read());
          });
        }
        methods.install("addDeferredChild", function (this: WindowedChat, create: Factory) {
          const window = windows.get(this);
          if (!window || window.addingMessage) return defer.call(this, create);
          // Tools and possible grouping bridges must remain resident across native scrolls.
          this.addChild(create());
        });
        methods.install("materialize", function (this: WindowedChat, row: Component | Factory) {
          const cached = typeof row === "function" && windows.get(this)?.reuse?.(row);
          if (cached) return cached;
          const child = materialize.call(this, row);
          if (typeof row === "function" && windows.has(this) && view.active()) {
            windowMessages.set(child, row);
            // Pi may paint this component before it appears in the mounted array.
            view.materialized(child);
          }
          return child;
        });
        if (continuing || !host.childCount) bindWindow(host);
      }
      methods.install("addChild", function (this: ChatContainer, child: Component) {
        originalAdd.call(this, child);
        if (view.active()) view.mounted(child);
      });
      methods.install("removeChild", function (this: ChatContainer, child: Component) {
        originalRemove.call(this, view.active() ? view.slot(child) : child);
        if (view.active()) view.removed(child);
      });
      methods.install("clear", function (this: ChatContainer) {
        if (!view.active()) { originalClear.call(this); return; }
        paintedChat = undefined;
        view.clear(() => {
          originalClear.call(this);
          if (host && !host.childCount) bindWindow(host);
        });
      });
      if (canWrapDraw) methods.install("render", render);
      if (host && boltMessageRendering && originalRender === Container.prototype.render &&
          Reflect.get(host, "renderShared") === Reflect.get(Container.prototype, "renderShared")) {
        const live = Reflect.get(host, "renderLiveChildren");
        if (typeof live === "function" && !Object.hasOwn(host, "renderLiveChildren")) {
          const active = () => view.active() && publishesOnDraw();
          output = attachOutput(host, active, width => view.draw(() => layout(host, () => live.call(host, width) as BoltLiveLines)), view.sourceOf);
          boltMessageRendering.markLive(render, function (width) {
            return this === host && active() ? output?.render(width) : undefined;
          });
        }
      }
      if ((host || observesToolCopies) && replace?.writable && typeof originalReplace === "function") {
        methods.install("replaceMountedChild", function (this: ChatContainer, index: number, child: Component) {
          const prior = host?.mountedRows[index];
          originalReplace.call(this, index, child);
          if (paintedChat) paintedChat.relocated = true;
          if (view.active()) view.mounted(child, () => {
            if (!prior || !host || this !== host) return;
            const rows = host.mountedRows, source = view.sourceOf(prior);
            const oldSlot = view.slot(source), newSlot = view.slot(child);
            if (rows.indexOf(child) !== index || rows.lastIndexOf(child) !== index ||
                rows.includes(source) || oldSlot !== source && rows.includes(oldSlot) ||
                newSlot !== child && rows.includes(newSlot)) return;
            return source;
          });
        });
      }
      if ((watchActivity || methods.has("replaceMountedChild")) && mouseDescriptor && "value" in mouseDescriptor &&
          mouseDescriptor.writable && typeof originalMouse === "function") methods.install("handleMouse", mouse);
    },
    release() {
      paintedChat = undefined;
      output?.release();
      output = undefined;
      windows.delete(container);
      return methods.release();
    },
  };
}
