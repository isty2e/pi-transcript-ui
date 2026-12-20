import * as Pi from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, type Component } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, GROUP_BRIDGE } from "../adjacent-runs.ts";
import { hasBlockGap, isNativeBlockSpacer } from "../block-boundary.ts";
import type { RowTheme } from "../summary-style.ts";
import type { TranscriptAppearance } from "../transcript-appearance.ts";
import { addMessageGutter, MessageDecoration, hasBlankEdges, leadingShellZones, messageGutter, omitUserPadding, userMessageBackground, type MessageRole } from "../message-appearance.ts";
import { boltMessageRendering, messageChildren, type BoltLiveLines } from "../bolt-message-render.ts";
import { BoltAssistantSpacing, assistantSpacing, spaceThinking } from "../assistant-spacing.ts";
import { followWindowCopy, isWindowMessage, messageFactory, orderedChat, type ChatContainer, type Factory } from "./native-chat.ts";
import { NativeMethods, COMPLETE, attemptCleanup, combineCleanup, restoreDescriptor, restoreIfOwned, type CleanupOutcome } from "./hooks.ts";
import { bindSurface, guard, type Surface } from "./pointer/target.ts";
import { producingMessage } from "./pointer/frame.ts";
import { bindRestore, contentChanged, noteCopy, noteReply, restorable } from "./pointer/compaction.ts";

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

interface MessagePaint {
  readonly width: number;
  readonly height: number;
  readonly columns: number;
  readonly nativeHeight: number;
  readonly top: number;
  readonly gaps: readonly number[];
}

const paints = new WeakMap<Component, MessagePaint>();

// Once Pi-Bolt drops a card, only its factory and measured height survive.
interface MessageMeasure {
  readonly role: MessageRole;
  readonly innerWidth: number;
  readonly padding: number;
  readonly normal: number;
  readonly removable: number;
}

const measures = new WeakMap<Factory, "separator" | MessageMeasure>();

export function heightProjection(width: number, padding: number, previous: TranscriptAppearance, next: TranscriptAppearance) {
  const inner = (style: TranscriptAppearance, role: MessageRole) =>
    width - (messageGutter(style.preset, role, width, padding)?.columns ?? 0);
  const user = inner(previous, "user"), assistant = inner(previous, "assistant");
  if (user !== inner(next, "user") || assistant !== inner(next, "assistant")) return;

  const gap = hasBlockGap(previous.layout.blockSpacing), nextGap = hasBlockGap(next.layout.blockSpacing);
  const flush = previous.layout.userMessagePadding === "flush", nextFlush = next.layout.userMessagePadding === "flush";
  return (factory: Factory, height: number): number | undefined => {
    const fact = measures.get(factory);
    if (fact === "separator") return height === Number(gap) ? Number(nextGap) : undefined;
    if (!fact || padding !== fact.padding) return;
    const isUser = fact.role === "user";
    if (fact.innerWidth !== (isUser ? user : assistant)) return;
    const wasTrimmed = isUser ? flush : !gap;
    const trim = isUser ? nextFlush : !nextGap;
    const trimmed = fact.normal - fact.removable;
    if (height !== (wasTrimmed ? trimmed : fact.normal)) return;
    return trim ? trimmed : fact.normal;
  };
}

export function messagePaint(child: Component, width: number, height: number): MessagePaint | undefined {
  const paint = paints.get(child);
  return paint?.width === width && paint.height === height ? paint : undefined;
}

export function nativeMessageLine(layout: MessagePaint, row: number): number | undefined {
  let y = row + layout.top;
  for (const before of layout.gaps) {
    if (y < before) break;
    if (y === before) return undefined;
    y--;
  }
  return y;
}

interface MessageAppearanceBinding {
  ownsRender(): boolean;
  release(): CleanupOutcome;
}

function stylesUserCard({preset, layout}: TranscriptAppearance): boolean {
  return preset !== "pi" || layout.userMessageBackground !== "theme" || layout.userMessagePadding !== "padded";
}

function hasNativeUserPadding(component: Component): boolean {
  if (!(component instanceof Container)) return false;
  const children = messageChildren(component);
  if (children.length !== 1) return false;
  const child = children[0]!;
  const prototype = Reflect.getPrototypeOf(child);
  return (prototype === Markdown.prototype && child.render === markdownRender ||
    prototype === Box.prototype && child.render === boxRender) && Reflect.get(child, "paddingY") === 1;
}

function nativeMessage(component: Component, role: MessageRole) {
  const prototype = role === "user" ? userPrototype : assistantPrototype;
  const render = role === "user" ? userRender : assistantRender;
  const mouse = role === "user" ? containerMouse : assistantMouse;
  if (!prototype || !render || !mouse || Reflect.getPrototypeOf(component) !== prototype ||
      component.render !== render || component.handleMouse !== mouse ||
      !Object.isExtensible(component) || Object.hasOwn(component, "render") || Object.hasOwn(component, "handleMouse")) return undefined;

  const assistant = role === "assistant" && component instanceof Container ? component : undefined;
  const bolt = assistant ? boltMessageRendering : undefined;
  const hasNativeLiveRender = () => !bolt || Reflect.get(component, "renderLive") === bolt.renderLive;
  if (!hasNativeLiveRender()) return;
  return { component, role, prototype, render, mouse, assistant, bolt, hasNativeLiveRender, factory: messageFactory(component) };
}

type NativeMessage = NonNullable<ReturnType<typeof nativeMessage>>;

function gutterFor({ component, role }: NativeMessage, appearance: TranscriptAppearance, width: number) {
  const padding: unknown = Reflect.get(component, "outputPad");
  return typeof padding === "number" ? messageGutter(appearance.preset, role, width, padding) : undefined;
}

function messageLayout({ component, role, factory }: NativeMessage, appearance: TranscriptAppearance,
    native: readonly string[], width: number, columns: number, facts?: ReturnType<typeof assistantSpacing>): MessagePaint {
  const gaps = facts?.beforeThinking ?? [];
  const normal = native.length + gaps.length;
  const trim = role === "user" ? appearance.layout.userMessagePadding === "flush"
    : !hasBlockGap(appearance.layout.blockSpacing);
  const removable = role === "assistant" ? facts?.leading ?? 0
    : (trim || factory) && hasNativeUserPadding(component) && hasBlankEdges(native) ? 2 : 0;
  const removed = trim ? removable : 0;

  if (factory) {
    const padding: unknown = Reflect.get(component, "outputPad");
    if (typeof padding === "number") measures.set(factory, {role, innerWidth: width - columns, padding, normal, removable});
    else measures.delete(factory);
  }
  return { width, height: normal - removed, columns, nativeHeight: native.length,
    top: role === "user" ? removed / 2 : removed, gaps };
}

function bindMessageAppearance(message: NativeMessage, appearance: () => TranscriptAppearance,
    getTheme: () => RowTheme, spacing: BoltAssistantSpacing,
    onFailure: (failure: CleanupOutcome) => void): MessageAppearanceBinding {
  const { component, role, prototype, render, mouse, assistant, bolt, hasNativeLiveRender, factory } = message;

  let active = true;
  const compatible = () => active && prototype.render === render && prototype.handleMouse === mouse &&
    Container.prototype.render === containerRender && Container.prototype.handleMouse === containerMouse &&
    component.render === paint && component.handleMouse === handleMouse && hasNativeLiveRender();
  const gutter = (width: number) => gutterFor(message, appearance(), width);

  let decoration: MessageDecoration | undefined;

  const paintRows = (native: readonly string[], width: number, layout: ReturnType<typeof gutter>,
    facts?: ReturnType<typeof assistantSpacing>): string[] | undefined => {
    const style = appearance();
    const background = style.layout.userMessageBackground;
    const geometry = messageLayout(message, style, native, width, layout?.columns ?? 0, facts);
    let lines = spaceThinking(native, geometry.gaps);
    if (geometry.top && role === "user") lines = omitUserPadding(native);
    else if (geometry.top) {
      const padded = lines ?? native;
      lines = padded.slice(geometry.top);
      lines[0] = leadingShellZones(padded[0]!) + lines[0]!;
    }

    const source = lines ?? native;
    if (role === "user" && (layout || background !== "theme")) {
      const theme = getTheme();
      lines = (decoration ??= new MessageDecoration()).render(source, layout, {
        width, native: userMessageBackground(theme, "theme"), color: userMessageBackground(theme, background),
      });
    } else if (role === "assistant" && layout && source.length) {
      lines = bolt ? addMessageGutter(source, layout) : (decoration ??= new MessageDecoration()).render(source, layout);
    } else decoration = undefined;

    paints.set(component, geometry);
    return lines;
  };

  // A native render may replace a control without changing a line. Reuse its
  // captured children only while Pi reuses that render without calling it.
  let interactions: Surface | undefined;
  let frame: { source: BoltLiveLines; revision: number; marker: string | undefined; compact: boolean; width: number; styled: BoltLiveLines } | undefined;
  const live = bolt && assistant && function (this: Component, width: number): BoltLiveLines | undefined {
    producingMessage(component);
    interactions = undefined;
    if (this !== component || !compatible()) {
      frame = undefined;
      paints.delete(component);
      return undefined;
    }
    const layout = gutter(width);
    const innerWidth = width - (layout?.columns ?? 0);
    const source = bolt.renderLive.call(component, innerWidth);
    noteReply(assistant, innerWidth, source);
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
    if (boltMessageRendering) producingMessage(component);
    interactions = undefined;
    if (this !== component || !compatible()) {
      paints.delete(component);
      return Reflect.apply(active ? prototype.render : render, this, [width]);
    }
    const layout = gutter(width);
    const innerWidth = width - (layout?.columns ?? 0);
    const lines = Reflect.apply(render, this, [innerWidth]);
    return paintRows(lines, width, layout, assistant ? assistantSpacing(assistant, innerWidth, lines) : undefined) ?? lines;
  };
  const handleMouse: typeof containerMouse = function (this: Component, event) {
    if (this !== component || !compatible()) return (active ? prototype.handleMouse : mouse)?.call(this, event);
    const layout = paints.get(component);
    if (!layout) return mouse.call(this, event);
    if (layout.width !== event.width || layout.height !== event.height) return undefined;
    if (event.x < layout.columns) return undefined;

    const y = nativeMessageLine(layout, event.y);
    if (y === undefined) return undefined;
    return mouse.call(this, {...event, x: event.x - layout.columns, width: event.width - layout.columns, y, height: layout.nativeHeight});
  };
  const ownRender = { value: paint, writable: true, configurable: true, enumerable: false };
  const ownMouse = { value: handleMouse, writable: true, configurable: true, enumerable: false };

  const unbind = bindSurface(component, (width, height, capture) => {
    const layout = paints.get(component);
    if (!layout || layout.width !== width || layout.height !== height) return () => undefined;
    if (interactions) return interactions;
    const innerWidth = width - layout.columns;
    const rows = capture.container(component, innerWidth);
    const native = bolt && assistant ? restorable(component, rows) : rows;
    return interactions = guard(event => {
      const y = nativeMessageLine(layout, event.y);
      if (event.x < layout.columns || y === undefined) return;
      const local = {...event, x: event.x - layout.columns, width: innerWidth, y, height: layout.nativeHeight};
      return native(local);
    }, compatible, true);
  });
  const release = () => {
    unbind();
    interactions = undefined;
    active = false;
    decoration = undefined;
    frame = undefined;
    paints.delete(component);
    return combineCleanup([
      restoreIfOwned(component, "handleMouse", ownMouse, () => restoreDescriptor(component, "handleMouse", undefined)),
      restoreIfOwned(component, "render", ownRender, () => restoreDescriptor(component, "render", undefined)),
      attemptCleanup("message repaint", () => boltMessageRendering?.notify(component)),
    ]);
  };
  try {
    if (live && bolt) bolt.markLive(paint, live);
    if (live || factory && boltMessageRendering?.reports?.(component))
      boltMessageRendering?.markReports?.({ prototype: { render: paint } });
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

  function candidate(child: Component) {
    if (isAssistant(child)) return nativeMessage(child, "assistant");
    if (userPrototype && Reflect.getPrototypeOf(child) === userPrototype &&
        (isWindowMessage(child) || stylesUserCard(context.appearance()))) return nativeMessage(child, "user");
  }

  function measure(child: Component, width: number): number | undefined {
    const factory = messageFactory(child);
    if (!factory || !context.active() || messageLooks.has(child)) return;
    const appearance = context.appearance();
    if (isNativeBlockSpacer(child)) {
      measures.set(factory, "separator");
      return Number(hasBlockGap(appearance.layout.blockSpacing));
    }

    const message = candidate(child);
    if (!message || Container.prototype.render !== containerRender || Container.prototype.handleMouse !== containerMouse)
      return;
    const columns = gutterFor(message, appearance, width)?.columns ?? 0;
    const inner = width - columns;
    if (message.role === "user") {
      const native = message.render.call(child, inner);
      return messageLayout(message, appearance, native, width, columns).height;
    }

    const { assistant, bolt } = message;
    if (!assistant || !bolt || !isAssistant(child) || child.isStreaming || child.hasToolCalls) return;
    const live = bolt.renderLive.call(assistant, inner);
    noteReply(assistant, inner, live);
    const facts = spacing.fromLive(assistant, inner, live);
    return messageLayout(message, appearance, live.lines, width, columns, facts).height;
  }

  const observeMessageAppearance = (child: Component) => {
    if (messageLooks.has(child)) return;
    try {
      const message = candidate(child);
      if (!message) return;
      const binding = bindMessageAppearance(message, context.appearance, context.getTheme, spacing, context.cleanup);
      messageLooks.set(child, binding);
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
    const factory = messageFactory(child);
    if (factory && isNativeBlockSpacer(child)) {
      const methods = new NativeMethods(child, ["render"]);
      const render = child.render;
      methods.install("render", function (this: Component, width: number) {
        return !context.active() || hasBlockGap(context.appearance().layout.blockSpacing) ? render.call(this, width) : [];
      });
      measures.set(factory, "separator");
      return () => methods.release();
    }
    const prior = pendingAssistantBridges.delete(child) ? GROUP_BRIDGE : GROUP_BARRIER;
    observeMessageAppearance(child);
    if (factory && !messageLooks.has(child)) measures.delete(factory);
    if (!isAssistant(child)) return undefined;

    const original = child.updateContent;
    const methods = new NativeMethods(child, ["updateContent"]);
    let observing = true;
    let unbindRestore: (() => void) | undefined;
    const update: typeof original = function (this: NativeAssistantComponent, ...args) {
      if (!context.active() || !observing) return original.apply(this, args);
      const previous = assistantObservations.get(child)?.role;
      if (bolt) contentChanged(this, args[0]);
      const result = original.apply(this, args);
      try {
        if (context.active() && observing && previous !== readAssistantRole(child)) context.regroup();
      } catch (error) { context.failed(child, error); }
      return result;
    };
    const release = () => {
      observing = false;
      unbindRestore?.();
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
              noteCopy(child, copy);
              spacing.followCopy(child, copy);
              if (bolt.isCompacted.call(child) && readAssistantRole(child) === GROUP_BRIDGE) pendingAssistantBridges.add(copy);
            }
          } catch (error) { context.unsupported("assistant compaction", error); }
        }
        return copy;
      } : undefined;
    try {
      methods.install("updateContent", update, !bolt);
      if (bolt && original === assistantPrototype?.updateContent && child.invalidate === assistantPrototype.invalidate) {
        unbindRestore = bindRestore(child, {
          kind: "reply",
          valid: () => observing && context.active() && methods.owns("updateContent") &&
            child.invalidate === assistantPrototype.invalidate && messageLooks.get(child)?.ownsRender() === true,
          restore: () => child.invalidate(),
        });
      }
      if (followCopy) methods.install("compactedCopy", followCopy);
      assistantObservations.set(child, { update, role: assistantGroupingRole(child, messageLooks.get(child)?.ownsRender(), prior) });
      return release;
    } catch (error) {
      context.failed(child, error, release());
      return undefined;
    }
  }

  return {
    observe, measure, role: readAssistantRole, releaseAppearance: releaseMessageAppearance,
    styled: () => messageLooks.keys(),
    repaint(children: readonly Component[]) {
      const next = context.appearance();
      for (const child of children) {
        if (!messageLooks.has(child)) observeMessageAppearance(child);
        else if (!stylesUserCard(next) && !isAssistant(child) && !isWindowMessage(child))
          context.cleanup(releaseMessageAppearance(child));
        else boltMessageRendering?.notify(child);
      }
    },
    handoff(): AssistantPresentationHandoff {
      const bridges = new WeakSet<Component>();
      // Only carry observations for instances still in this chat into the synchronous successor.
      for (const child of orderedChat(container)) {
        const observation = assistantObservations.get(child);
        if (pendingAssistantBridges.has(child) ||
            observation?.role === GROUP_BRIDGE && Reflect.get(child, "updateContent") === observation.update)
          bridges.add(child);
      }
      return { chat: container, bridges, spacing };
    },
  };
}
