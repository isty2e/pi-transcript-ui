import type { Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.js";
import { consumeMouse } from "../navigation.js";
import { NativeMethods, propertyDescriptor } from "./hooks.js";
import { isTool, observesToolCopies } from "./native-tool.js";

export interface ChatContainer extends Component {
  children: Component[];
  addChild(child: Component): void;
  removeChild(child: Component): void;
  clear(): void;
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
  slot(child: Component): Component;
  removed(child: Component): void;
  clear(nativeClear: () => void): void;
  project(): void;
  prepare(width: number): void;
  tracksActivity(): boolean;
  requestRender(): void;
}

export function captureChat(root: unknown) {
  const children = isRecord(root) ? root.children : undefined;
  const document = (Array.isArray(children) ? children[0] : undefined) as Partial<ChatContainer> | undefined;
  // Pi 0.85.1 puts header, resource notices and chat inside its document.
  // A directly supplied chat container remains supported by the adapter API.
  const sections = isRecord(document) ? document.children : undefined;
  if (!Array.isArray(sections)) throw new UnsupportedTranscriptContainerError();
  for (const section of sections) if (!isRecord(section)) throw new UnsupportedTranscriptContainerError();
  const nested = sections.length === 3 && sections.every((section) =>
    !isTool(section) && Array.isArray((section as Partial<ChatContainer>).children) &&
    typeof (section as Partial<ChatContainer>).addChild === "function" &&
    typeof (section as Partial<ChatContainer>).clear === "function");
  const chat = (nested ? sections[2] : document) as Partial<ChatContainer> | undefined;
  if (!chat || !Array.isArray(chat.children) || typeof chat.addChild !== "function" ||
    typeof chat.removeChild !== "function" || typeof chat.clear !== "function") {
    throw new UnsupportedTranscriptContainerError();
  }
  const container = chat as ChatContainer;
  const renderDescriptor = propertyDescriptor(container, "render");
  const canWrapDraw = Boolean(Object.isExtensible(container) && renderDescriptor &&
    "value" in renderDescriptor && renderDescriptor.writable && typeof renderDescriptor.value === "function");
  const originalAdd = container.addChild;
  const originalRemove = container.removeChild;
  const originalClear = container.clear;
  const originalRender = container.render;
  const originalMouse = container.handleMouse;
  const mouseDescriptor = propertyDescriptor(container, "handleMouse");
  const methods = new NativeMethods(container, ["addChild", "replaceMountedChild", "removeChild", "clear", "render", "handleMouse"], true);
  const publishesOnDraw = (): boolean => canWrapDraw && Object.getOwnPropertyDescriptor(container, "render")?.value === render;

  let view: ChatPresentation;
  let drawing = false;
  let activityFrame = 0, paintedActivityFrame = -1;
  // Keep the stable array returned by Pi-Bolt, not a second copy of the document.
  let paintedChat: { width: number; lines: readonly string[]; relocated: boolean } | undefined;

  function layout(this: ChatContainer, width: number) {
    if (view.active()) view.project();
    const wasDrawing = drawing;
    drawing = true;
    try {
      if (view.active()) view.prepare(width);
      const frame = activityFrame;
      return { frame, lines: originalRender.call(this, width) };
    } finally {
      drawing = wasDrawing;
    }
  }

  const render = function (this: ChatContainer, width: number): readonly string[] {
    const { frame, lines } = layout.call(this, width);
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
    install(presentation: ChatPresentation, watchActivity: boolean): void {
      view = presentation;
      const replace = propertyDescriptor(container, "replaceMountedChild");
      const originalReplace: unknown = replace?.value;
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
        view.clear(() => originalClear.call(this));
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
      return methods.release();
    },
  };
}
