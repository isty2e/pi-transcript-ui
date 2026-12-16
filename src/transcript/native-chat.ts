import { Spacer, type Component } from "@earendil-works/pi-tui";
import { boltMessageRendering } from "../bolt-message-render.ts";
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
  addDeferredChild(create: Factory): void;
  materialize(row: Component | Factory): Component;
}

interface MessageWindow {
  readonly chat: WindowedChat;
  readonly measure: (child: Component, width: number) => number;
  reuse?: ((create: Factory) => MeasuredRun | undefined) | undefined;
  addingMessage: boolean;
}

const windows = new WeakMap<object, MessageWindow>();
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

export function addDeferredMessage(chat: object, add: () => unknown): unknown {
  const window = windows.get(chat);
  if (!window) return add();
  const previous = window.addingMessage;
  window.addingMessage = true;
  try { return add(); } finally { window.addingMessage = previous; }
}

export function hasMessageWindow(chat: object): boolean { return windows.has(chat); }

export function messageWindow(chat: Component): WindowedChat | undefined { return windows.get(chat)?.chat; }

// Only the native prepend phase can take a run in place of a component. The subsequent
// viewport pass must get real components for the rows it chooses to show.
export function withMeasuredPrefix(chat: WindowedChat, reuse: (create: Factory) => MeasuredRun | undefined,
    prepend: () => number): number {
  const window = windows.get(chat);
  if (!window) return prepend();
  const previous = window.reuse;
  window.reuse = reuse;
  try { return prepend(); }
  finally { window.reuse = previous; }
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

export function orderedChat(chat: {children: Component[]}): readonly Component[] {
  const host = residentWindow(chat);
  if (!host) return chat.children;
  if (!host.prefix.length) return host.mountedRows;

  const order: Component[] = [];
  visitPrefix(host.prefix, child => { order.push(child); });
  return order.concat(host.mountedRows);
}

// Use within one callback-free pass. Only resident components keep their identity
// across the projection of deferred messages to barriers.
export function chatMembership(chat: {children: Component[]}): (slot: Component) => boolean {
  const host = residentWindow(chat);
  const prefix = host?.prefix, tail = host?.mountedRows ?? chat.children;
  const split = prefix?.length ?? 0;
  let cursor = 0;
  let members: Set<Component> | undefined;

  return slot => {
    if (members) return members.has(slot);
    if (slot === messageBoundary || typeof slot === "function") return orderedChat(chat).includes(slot);

    if (prefix && cursor < split) {
      const index = prefix.indexOf(slot, cursor);
      if (index >= 0) { cursor = index + 1; return true; }
    }
    const index = tail.indexOf(slot, Math.max(0, cursor - split));
    if (index >= 0) { cursor = split + index + 1; return true; }
    if (cursor === 0) {
      // The first probe already covered both segments. Index only if another follows.
      cursor = split + tail.length;
      return false;
    }

    // A remounted slot can precede the cursor. Only a full lookup proves absence.
    members = new Set(orderedChat(chat));
    return members.has(slot);
  };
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
  mounted(child: Component): void;
  materialized(child: Component): void;
  measure(child: Component, width: number): number;
  windowMoved(): void;
  slot(child: Component): Component;
  removed(child: Component): void;
  clear(nativeClear: () => void): void;
  project(): void;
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
  const originalAdd = container.addChild;
  const originalRemove = container.removeChild;
  const originalClear = container.clear;
  const originalRender = container.render;
  const originalMouse = container.handleMouse;
  const mouseDescriptor = propertyDescriptor(container, "handleMouse");
  const methods = new NativeMethods(container, ["addChild", "addDeferredChild", "materialize",
    "replaceMountedChild", "removeChild", "clear", "render", "handleMouse"], true);
  const publishesOnDraw = (): boolean => canWrapDraw && Object.getOwnPropertyDescriptor(container, "render")?.value === render;

  let view: ChatPresentation;
  let drawing = false;
  let failedPlacement = 0;
  let activityFrame = 0, paintedActivityFrame = -1;
  // Keep the stable array returned by Pi-Bolt, not a second copy of the document.
  let paintedChat: { width: number; lines: readonly string[]; relocated: boolean } | undefined;

  function layout(this: ChatContainer, width: number) {
    if (view.active()) view.project();
    const wasDrawing = drawing;
    drawing = true;
    try {
      const frame = activityFrame;
      const host = windows.get(this)?.chat, before = host?.prefix.length;
      const lines = originalRender.call(this, width);
      if (host && before !== host.prefix.length && view.active()) view.windowMoved();
      return { frame, lines };
    } finally {
      drawing = wasDrawing;
    }
  }

  const render = function (this: ChatContainer, width: number): readonly string[] {
    // Each rejected shared Call retires one binding. Recompute any affected
    // earlier headings before publishing the enclosing transcript.
    let start = failedPlacement;
    let result = layout.call(this, width);
    while (start !== failedPlacement && view.active()) {
      start = failedPlacement;
      result = layout.call(this, width);
    }
    const { frame, lines } = result;
    paintedActivityFrame = frame;
    if (view.active() && methods.has("replaceMountedChild")) paintedChat = { width, lines, relocated: false };
    return lines;
  };
  const mouse: NonNullable<ChatContainer["handleMouse"]> = function (this: ChatContainer, event) {
    // Pi hit-tests the last layout. A click can reach it after an idle copy but before the requested redraw.
    const paint = paintedChat;
    if (view.active() && paint?.relocated) {
      const { width, lines } = paint;
      const current = width === event.width ? layout.call(this, width) : undefined;
      if (paint !== paintedChat || !current || current.lines.length !== lines.length || current.lines.some((line, i) => line !== lines[i])) {
        view.requestRender();
        return consumeMouse(event);
      }
      paintedActivityFrame = current.frame;
      paint.relocated = false;
    }
    if (view.active() && view.tracksActivity()) {
      view.project();
      if (paintedActivityFrame !== activityFrame) { view.requestRender(); return consumeMouse(event); }
    }
    return originalMouse?.call(this, event);
  };

  return {
    container, canWrapDraw, publishesOnDraw,
    get drawing() { return drawing; },
    activityChanged() { activityFrame++; },
    placementFailed() { failedPlacement++; activityFrame++; },
    install(presentation: ChatPresentation, watchActivity: boolean): void {
      view = presentation;
      const replace = propertyDescriptor(container, "replaceMountedChild");
      const originalReplace: unknown = replace?.value;
      const host = canWrapDraw && supportsWindow(container) ? container : undefined;
      if (host) {
        const defer = host.addDeferredChild, materialize = host.materialize;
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
        if (continuing || !host.childCount) windows.set(host, {chat: host, addingMessage: false, measure: view.measure});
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
          if (host && !host.childCount) windows.set(host, {chat: host, addingMessage: false, measure: view.measure});
        });
      });
      if (canWrapDraw) methods.install("render", render);
      if (observesToolCopies && replace?.writable && typeof originalReplace === "function") {
        methods.install("replaceMountedChild", function (this: ChatContainer, index: number, child: Component) {
          originalReplace.call(this, index, child);
          if (paintedChat) paintedChat.relocated = true;
          if (view.active()) view.mounted(child);
        });
      }
      if ((watchActivity || methods.has("replaceMountedChild")) && mouseDescriptor && "value" in mouseDescriptor &&
          mouseDescriptor.writable && typeof originalMouse === "function") methods.install("handleMouse", mouse);
    },
    release() {
      paintedChat = undefined;
      windows.delete(container);
      return methods.release();
    },
  };
}
