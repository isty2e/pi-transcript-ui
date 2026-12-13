import * as Pi from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, type Component } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, GROUP_BRIDGE } from "../adjacent-runs.js";
import { hasBlockGap, isNativeBlockSpacer } from "../block-boundary.js";
import type { RowTheme } from "../summary-style.js";
import type { TranscriptAppearance } from "../transcript-appearance.js";
import { addMessageGutter, leadingShellZones, messageGutter, omitUserPadding, userMessageBackground, type MessageRole } from "../message-appearance.js";
import { boltMessageRendering, type BoltLiveLines } from "../bolt-message-render.js";
import { BoltAssistantSpacing, assistantSpacing, spaceThinking } from "../assistant-spacing.js";
import { followWindowCopy, isWindowMessage, type ChatContainer } from "./native-chat.js";
import { NativeMethods, COMPLETE, attemptCleanup, combineCleanup, restoreDescriptor, restoreIfOwned, type CleanupOutcome } from "./hooks.js";

interface NativeAssistantComponent extends Component {
  updateContent(...args: unknown[]): unknown;
  isStreaming: boolean;
  hasToolCalls: boolean;
  children: Component[];
  contentContainer: Component & { children: Component[] };
}

type BoundaryRole = typeof GROUP_BARRIER | typeof GROUP_BRIDGE;
const assistantPrototype = Pi.AssistantMessageComponent?.prototype;
const userPrototype = Pi.UserMessageComponent?.prototype;
// These references detect later prototype changes, not wrappers installed before this module loads.
const assistantRender = assistantPrototype?.render;
const assistantMouse = assistantPrototype?.handleMouse;
const userRender = userPrototype?.render;
const containerRender = Container.prototype.render;
const containerMouse = Container.prototype.handleMouse;
const markdownRender = Markdown.prototype.render;
const boxRender = Box.prototype.render;

function isAssistant(component: Component): component is NativeAssistantComponent {
  if (!assistantPrototype || Reflect.getPrototypeOf(component) !== assistantPrototype) return false;
  const value = component as Partial<NativeAssistantComponent>;
  return typeof value.updateContent === "function" &&
    typeof value.isStreaming === "boolean" && typeof value.hasToolCalls === "boolean";
}

function assistantGroupingRole(component: Component, ownsAppearance = false, prior: BoundaryRole = GROUP_BARRIER): BoundaryRole {
  if (!isAssistant(component) || component.isStreaming || !component.hasToolCalls) return GROUP_BARRIER;
  if ((!ownsAppearance && component.render !== assistantRender) || Container.prototype.render !== containerRender)
    return GROUP_BARRIER;
  // In Pi-Bolt the content getter thaws the message. Only reuse proof from this reply or its native compacted copy.
  if (boltMessageRendering?.isCompacted.call(component)) return prior;
  const content = component.contentContainer;
  const children = component.children;
  return content && Reflect.getPrototypeOf(content) === Container.prototype && content.render === containerRender &&
    Array.isArray(children) && children.length === 1 && children[0] === content &&
    Array.isArray(content.children) && content.children.length === 0
    ? GROUP_BRIDGE : GROUP_BARRIER;
}

interface MessageAppearanceBinding {
  ownsRender(): boolean;
  release(): CleanupOutcome;
}

function stylesUserCard({preset, layout}: TranscriptAppearance): boolean {
  return preset !== "pi" || layout.userMessageBackground !== "theme" || layout.userMessagePadding !== "padded";
}

function hasNativeUserPadding(component: Component): boolean {
  if (!(component instanceof Container) || component.children.length !== 1) return false;
  const child = component.children[0]!;
  const prototype = Reflect.getPrototypeOf(child);
  return (prototype === Markdown.prototype && child.render === markdownRender ||
    prototype === Box.prototype && child.render === boxRender) && Reflect.get(child, "paddingY") === 1;
}

function bindMessageAppearance(component: Component, role: MessageRole, appearance: () => TranscriptAppearance,
    getTheme: () => RowTheme, spacing: BoltAssistantSpacing,
    onFailure: (failure: CleanupOutcome) => void): MessageAppearanceBinding | undefined {
  const prototype = role === "user" ? userPrototype : assistantPrototype;
  const render = role === "user" ? userRender : assistantRender;
  const mouse = role === "user" ? containerMouse : assistantMouse;
  if (!prototype || !render || !mouse || Reflect.getPrototypeOf(component) !== prototype ||
      component.render !== render || component.handleMouse !== mouse ||
      !Object.isExtensible(component) || Object.hasOwn(component, "render") || Object.hasOwn(component, "handleMouse")) return undefined;

  const assistant = role === "assistant" && component instanceof Container ? component : undefined;
  const bolt = assistant ? boltMessageRendering : undefined;
  const hasNativeLiveRender = () => !bolt || Reflect.get(component, "renderLive") === bolt.renderLive;
  if (!hasNativeLiveRender()) return undefined;

  let active = true;
  const compatible = () => active && prototype.render === render && prototype.handleMouse === mouse &&
    Container.prototype.render === containerRender && Container.prototype.handleMouse === containerMouse &&
    component.render === paint && component.handleMouse === handleMouse && hasNativeLiveRender();
  const gutter = (width: number) => {
    const padding = (component as Component & { outputPad?: unknown }).outputPad;
    return typeof padding === "number" ? messageGutter(appearance().preset, role, width, padding) : undefined;
  };

  let painted: { width: number; height: number; columns: number; nativeHeight: number; top: number; gaps: readonly number[] } | undefined;
  const paintRows = (native: readonly string[], width: number, layout: ReturnType<typeof gutter>,
    facts?: ReturnType<typeof assistantSpacing>): string[] | undefined => {
    const {userMessageBackground: background, userMessagePadding, blockSpacing} = appearance().layout;
    const gaps = facts?.beforeThinking ?? [];
    let top = hasBlockGap(blockSpacing) ? 0 : facts?.leading ?? 0;
    let lines = spaceThinking(native, gaps);
    if (top) {
      const padded = lines ?? native;
      const content = padded.slice(top);
      content[0] = leadingShellZones(padded[0]!) + content[0]!;
      lines = content;
    }

    if (role === "user") {
      if (userMessagePadding === "flush" && hasNativeUserPadding(component)) {
        const unpadded = omitUserPadding(native);
        if (unpadded) { lines = unpadded; top = 1; }
      }
      if (layout || background !== "theme") {
        const theme = getTheme();
        lines = addMessageGutter(lines ?? native, layout, {
          width, native: userMessageBackground(theme, "theme"), color: userMessageBackground(theme, background),
        });
      }
    } else if (layout && (lines ?? native).length) {
      lines = addMessageGutter(lines ?? native, layout);
    }

    painted = {width, height: (lines ?? native).length, columns: layout?.columns ?? 0, nativeHeight: native.length, top, gaps};
    return lines;
  };

  let frame: { source: BoltLiveLines; revision: number; marker: string | undefined; compact: boolean; width: number; styled: BoltLiveLines } | undefined;
  const live = bolt && assistant && function (this: Component, width: number): BoltLiveLines | undefined {
    if (this !== component || !compatible()) {
      frame = undefined;
      painted = undefined;
      return undefined;
    }
    const layout = gutter(width);
    const innerWidth = width - (layout?.columns ?? 0);
    const source = bolt.renderLive.call(component, innerWidth);
    const compact = !hasBlockGap(appearance().layout.blockSpacing);
    if (frame?.source === source && frame.revision === source.revision &&
        frame.marker === layout?.marker && frame.compact === compact && frame.width === width)
      return frame.styled;

    const rows = paintRows(source.lines, width, layout, spacing.fromLive(assistant, innerWidth, source));
    let styled = source;
    if (rows) {
      const projected = new bolt.Lines();
      projected.lines = rows;
      styled = projected;
    }
    frame = { source, revision: source.revision, marker: layout?.marker, compact, width, styled };
    return styled;
  };
  const paint: Component["render"] = function (this: Component, width) {
    if (live) {
      const result = live.call(this, width);
      return result ? result.lines : Reflect.apply(active ? prototype.render : render, this, [width]);
    }
    if (this !== component || !compatible()) {
      painted = undefined;
      return Reflect.apply(active ? prototype.render : render, this, [width]);
    }
    const layout = gutter(width);
    const innerWidth = width - (layout?.columns ?? 0);
    const lines = Reflect.apply(render, this, [innerWidth]);
    return paintRows(lines, width, layout, assistant ? assistantSpacing(assistant, innerWidth, lines) : undefined) ?? lines;
  };
  const handleMouse: typeof containerMouse = function (this: Component, event) {
    if (this !== component || !compatible()) return (active ? prototype.handleMouse : mouse)?.call(this, event);
    const layout = painted;
    if (!layout) return mouse.call(this, event);
    if (layout.width !== event.width || layout.height !== event.height) return undefined;
    if (event.x < layout.columns) return undefined;

    let y = event.y + layout.top;
    for (const before of layout.gaps) {
      if (y < before) break;
      if (y === before) return undefined;
      y--;
    }
    return mouse.call(this, {...event, x: event.x - layout.columns, width: event.width - layout.columns, y, height: layout.nativeHeight});
  };
  const ownRender = { value: paint, writable: true, configurable: true, enumerable: false };
  const ownMouse = { value: handleMouse, writable: true, configurable: true, enumerable: false };
  const release = () => {
    active = false;
    frame = undefined;
    painted = undefined;
    return combineCleanup([
      restoreIfOwned(component, "handleMouse", ownMouse, () => restoreDescriptor(component, "handleMouse", undefined)),
      restoreIfOwned(component, "render", ownRender, () => restoreDescriptor(component, "render", undefined)),
      attemptCleanup("message repaint", () => boltMessageRendering?.notify(component)),
    ]);
  };
  try {
    if (live && bolt) {
      bolt.markLive(paint, live);
      bolt.markReports?.({ prototype: { render: paint } });
    }
    Object.defineProperties(component, { render: ownRender, handleMouse: ownMouse });
    boltMessageRendering?.notify(component);
    return { ownsRender: compatible, release };
  } catch (error) {
    onFailure(release());
    throw error;
  }
}

export interface AssistantPresentationHandoff {
  readonly chat: ChatContainer;
  readonly bridges: WeakSet<Component>;
  readonly spacing: BoltAssistantSpacing;
}

interface AssistantObservation {
  readonly update: NativeAssistantComponent["updateContent"];
  role: BoundaryRole;
}

interface MessageContext {
  active(): boolean;
  appearance(): TranscriptAppearance;
  getTheme(): RowTheme;
  regroup(): void;
  unsupported(name: string, error: unknown): void;
  cleanup(outcome: CleanupOutcome): void;
  failed(child: Component, error: unknown, rollback?: CleanupOutcome): void;
}

export function observeMessages(container: ChatContainer, handoff: AssistantPresentationHandoff | undefined, context: MessageContext) {
  const assistantObservations = new Map<Component, AssistantObservation>();
  const pendingAssistantBridges = handoff?.chat === container ? handoff.bridges : new WeakSet<Component>();
  const spacing = handoff?.chat === container ? handoff.spacing : new BoltAssistantSpacing();
  const messageLooks = new Map<Component, MessageAppearanceBinding>();

  const readAssistantRole = (child: Component): BoundaryRole => {
    const observation = assistantObservations.get(child);
    if (!observation) return GROUP_BARRIER;
    const prior = Reflect.get(child, "updateContent") === observation.update ? observation.role : GROUP_BARRIER;
    observation.role = assistantGroupingRole(child, messageLooks.get(child)?.ownsRender(), prior);
    return observation.role;
  };
  const observeMessageAppearance = (child: Component) => {
    if (messageLooks.has(child)) return;
    try {
      const role = isAssistant(child) ? "assistant"
        : stylesUserCard(context.appearance()) && userPrototype && Reflect.getPrototypeOf(child) === userPrototype ? "user" : undefined;
      if (!role) return;
      const binding = bindMessageAppearance(child, role, context.appearance, context.getTheme, spacing, context.cleanup);
      if (binding) messageLooks.set(child, binding);
    } catch (error) {
      context.unsupported("message appearance", error);
    }
  };
  const releaseMessageAppearance = (child: Component): CleanupOutcome => {
    const binding = messageLooks.get(child);
    messageLooks.delete(child);
    return binding?.release() ?? COMPLETE;
  };

  function observe(child: Component): (() => CleanupOutcome) | undefined {
    if (isWindowMessage(child) && isNativeBlockSpacer(child)) {
      const methods = new NativeMethods(child, ["render"]);
      const render = child.render;
      methods.install("render", function (this: Component, width: number) {
        return !context.active() || hasBlockGap(context.appearance().layout.blockSpacing) ? render.call(this, width) : [];
      });
      return () => methods.release();
    }
    const prior = pendingAssistantBridges.delete(child) ? GROUP_BRIDGE : GROUP_BARRIER;
    observeMessageAppearance(child);
    if (!isAssistant(child)) return undefined;

    const original = child.updateContent;
    const methods = new NativeMethods(child, ["updateContent"]);
    let observing = true;
    const update: typeof original = function (this: NativeAssistantComponent, ...args) {
      if (!context.active() || !observing) return original.apply(this, args);
      const previous = assistantObservations.get(child)?.role;
      const result = original.apply(this, args);
      try {
        if (context.active() && observing && previous !== readAssistantRole(child)) context.regroup();
      } catch (error) { context.failed(child, error); }
      return result;
    };
    const release = () => {
      observing = false;
      assistantObservations.delete(child);
      return methods.release();
    };
    const bolt = boltMessageRendering;
    const followCopy = bolt && !Object.hasOwn(child, "compactedCopy") &&
      Reflect.get(child, "compactedCopy") === bolt.compactedCopy ? function (this: Component) {
        const copy = bolt.compactedCopy.call(this);
        if (this === child && observing && context.active() && child.updateContent === update) {
          try {
            if (isAssistant(copy) && bolt.isCompacted.call(copy)) {
              followWindowCopy(child, copy);
              spacing.followCopy(child, copy);
              if (bolt.isCompacted.call(child) && readAssistantRole(child) === GROUP_BRIDGE) pendingAssistantBridges.add(copy);
            }
          } catch (error) { context.unsupported("assistant compaction", error); }
        }
        return copy;
      } : undefined;
    try {
      methods.install("updateContent", update, !bolt);
      if (followCopy) methods.install("compactedCopy", followCopy);
      assistantObservations.set(child, { update, role: assistantGroupingRole(child, messageLooks.get(child)?.ownsRender(), prior) });
      return release;
    } catch (error) {
      context.failed(child, error, release());
      return undefined;
    }
  }

  return {
    observe, role: readAssistantRole, releaseAppearance: releaseMessageAppearance,
    styled: () => messageLooks.keys(),
    repaint(children: readonly Component[]) {
      const next = context.appearance();
      for (const child of children) {
        if (!messageLooks.has(child)) observeMessageAppearance(child);
        else if (!stylesUserCard(next) && !isAssistant(child))
          context.cleanup(releaseMessageAppearance(child));
        else boltMessageRendering?.notify(child);
      }
    },
    handoff(): AssistantPresentationHandoff {
      const bridges = new WeakSet<Component>();
      // Only carry observations for instances still in this chat into the synchronous successor.
      for (const child of container.children) {
        const observation = assistantObservations.get(child);
        if (pendingAssistantBridges.has(child) ||
            observation?.role === GROUP_BRIDGE && Reflect.get(child, "updateContent") === observation.update)
          bridges.add(child);
      }
      return { chat: container, bridges, spacing };
    },
  };
}
