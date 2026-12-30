import type { CallBatch } from "./observation.ts";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, type Component } from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import { GROUP_BARRIER, GROUP_BRIDGE } from "../adjacent-runs.ts";
import { hasBlockGap, isNativeBlockSpacer } from "../block-boundary.ts";
import type { RowTheme } from "../summary-style.ts";
import type { TranscriptAppearance } from "../transcript-appearance.ts";
import { addMessageGutter, MessageDecoration, hasBlankEdges, leadingShellZones, messageGutter, omitUserPadding, userMessageBackground, type MessageRole } from "../message-appearance.ts";
import { boltMessageRendering, messageChildren, type BoltLiveLines } from "../bolt-message-render.ts";
import { BoltReplyLayouts, assistantContent, assistantSpacing, observeReplyLayout, spaceThinking } from "../assistant-spacing.ts";
import { followWindowCopy, isWindowMessage, messageFactory, orderedChat, type ChatContainer, type Factory } from "./native-chat.ts";
import { NativeMethods, COMPLETE, attemptCleanup, combineCleanup, restoreDescriptor, restoreIfOwned, type CleanupOutcome } from "./hooks.ts";
import { bindSurface, guard, type Surface } from "./pointer/target.ts";
import { producingMessage } from "./pointer/frame.ts";
import { bindRestore, contentChanged, noteCopy, noteReply, restorable } from "./pointer/compaction.ts";

export interface MessageInsertion {
  readonly role: string | undefined;
  readonly deferredBarrier: boolean;
}

interface ReplyContent {
  readonly toolCalls: boolean;
  readonly prose: boolean;
  readonly thinking: boolean;
}

function replyContent(value: unknown): ReplyContent | undefined {
  if (!Array.isArray(value)) return;
  let toolCalls = false, prose = false, thinking = false;
  for (const part of value as unknown[]) {
    if (!isRecord(part)) return;
    switch (part.type) {
      case "toolCall": toolCalls = true; break;
      case "text": {
        const text = part.text;
        if (typeof text !== "string") return;
        prose ||= !!text.trim();
        break;
      }
      case "thinking": {
        const text = part.thinking;
        if (typeof text !== "string") return;
        thinking ||= !!text.trim();
        break;
      }
      default: return;
    }
  }
  return {toolCalls, prose, thinking};
}

export function observeInsertion(message: unknown, options: unknown, userText?: (message: unknown) => unknown): MessageInsertion {
  const role = isRecord(message) ? message.role : undefined;
  const immediate = {role: typeof role === "string" ? role : undefined, deferredBarrier: false};
  if (!isRecord(message) || !isRecord(options) || options.defer !== true || options.isStreaming || message.isStreaming) return immediate;
  if (role === "user") {
    const text = userText?.(message);
    return {role, deferredBarrier: typeof text === "string" && !!text && !Pi.parseSkillBlock(text)};
  }
  if (role !== "assistant") return immediate;
  const content = replyContent(message.content);
  return {role, deferredBarrier: content?.toolCalls === false};
}

interface NativeAssistantComponent extends Container {
  updateContent(...args: unknown[]): unknown;
  isStreaming: unknown;
  hasToolCalls: unknown;
  lastMessage?: unknown;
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
  // Only the shape has to be stable for attachment. Read the flags with the reply.
  return typeof (component as Partial<NativeAssistantComponent>).updateContent === "function" &&
    "isStreaming" in component && "hasToolCalls" in component;
}

interface ReplyFacts {
  readonly role: BoundaryRole;
  readonly empty: boolean;
}

interface ReplyRead extends ReplyFacts {
  readonly retry: boolean;
}

const UNRESOLVED_REPLY: ReplyRead = {role: GROUP_BARRIER, empty: false, retry: true};

function observeReply(component: NativeAssistantComponent, ownsAppearance: boolean, verifiedEmpty: boolean,
    layouts: BoltReplyLayouts): ReplyRead {
  // A failed final update can leave Pi-Bolt waiting to rebuild the body
  // and its tool flag on render, without another updateContent call.
  if (component.isStreaming !== false || boltMessageRendering && Reflect.get(component, "contentIsStale") === true)
    return UNRESOLVED_REPLY;
  const hasToolCalls = component.hasToolCalls;
  if (typeof hasToolCalls !== "boolean") return UNRESOLVED_REPLY;
  if (!hasToolCalls) return {role: GROUP_BARRIER, empty: false, retry: false};
  const message = component.lastMessage;
  const content = isRecord(message) && message.role === "assistant" ? replyContent(message.content) : undefined;
  const supported = (ownsAppearance || component.render === assistantRender) && Container.prototype.render === containerRender;
  let empty = false;
  if (supported && isRecord(message) && message.stopReason !== "length") {
    if (boltMessageRendering?.isCompacted.call(component)) {
      const frame = Reflect.get(component, "compacted");
      // Pi can finish a delayed build and compact it before the next grouping pass.
      if (frame?.live?.lines?.length === 0) empty = layouts.observed(frame.width, frame.live)?.empty ?? verifiedEmpty;
    } else {
      const body = assistantContent(component);
      if (!body) return UNRESOLVED_REPLY;
      empty = messageChildren(body).length === 0;
    }
  }
  const role = content?.toolCalls && !content.prose && !content.thinking && empty ? GROUP_BRIDGE : GROUP_BARRIER;
  return {role, empty, retry: !content || !supported};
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

function observePadding({ component, role }: NativeMessage, appearance: TranscriptAppearance, width: number) {
  const value: unknown = Reflect.get(component, "outputPad");
  const padding = typeof value === "number" ? value : undefined;
  return {padding, gutter: padding === undefined ? undefined : messageGutter(appearance.preset, role, width, padding)};
}

function messageLayout(role: MessageRole, appearance: TranscriptAppearance, height: number, padded: boolean,
    width: number, columns: number, facts?: ReturnType<typeof assistantSpacing>) {
  const gaps = facts?.beforeThinking ?? [];
  const normal = height + gaps.length;
  const trim = role === "user" ? appearance.layout.userMessagePadding === "flush"
    : !hasBlockGap(appearance.layout.blockSpacing);
  const removable = role === "assistant" ? facts?.leading ?? 0 : padded ? 2 : 0;
  const removed = trim ? removable : 0;
  return {normal, removable, paint: { width, height: normal - removed, columns, nativeHeight: height,
    top: role === "user" ? removed / 2 : removed, gaps }};
}

function observeLayout({component, role, factory}: NativeMessage, appearance: TranscriptAppearance,
    native: readonly string[], width: number, {padding, gutter}: ReturnType<typeof observePadding>,
    facts?: ReturnType<typeof assistantSpacing>): MessagePaint {
  const columns = gutter?.columns ?? 0;
  const padded = role === "user" && hasNativeUserPadding(component) && hasBlankEdges(native);
  const {normal, removable, paint} = messageLayout(role, appearance, native.length, padded, width, columns, facts);
  if (factory) {
    if (padding !== undefined) measures.set(factory, {role, innerWidth: width - columns, padding, normal, removable});
    else measures.delete(factory);
  }
  return paint;
}

function bindMessageAppearance(message: NativeMessage, appearance: () => TranscriptAppearance,
    getTheme: () => RowTheme, layouts: BoltReplyLayouts,
    onFailure: (failure: CleanupOutcome) => void): MessageAppearanceBinding {
  const { component, role, prototype, render, mouse, assistant, bolt, hasNativeLiveRender, factory } = message;

  let active = true;
  const compatible = () => active && prototype.render === render && prototype.handleMouse === mouse &&
    Container.prototype.render === containerRender && Container.prototype.handleMouse === containerMouse &&
    component.render === paint && component.handleMouse === handleMouse && hasNativeLiveRender();
  const padding = (width: number) => {
    const style = appearance();
    return {style, ...observePadding(message, style, width)};
  };

  let decoration: MessageDecoration | undefined;

  const paintRows = (native: readonly string[], width: number, inset: ReturnType<typeof padding>,
    facts?: ReturnType<typeof assistantSpacing>): string[] | undefined => {
    const {style, gutter: layout} = inset;
    const background = style.layout.userMessageBackground;
    const geometry = observeLayout(message, style, native, width, inset, facts);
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
  let frame: { source: BoltLiveLines; revision: number; marker: string | undefined; spacing: ReturnType<typeof assistantSpacing>; compact: boolean; width: number; styled: BoltLiveLines } | undefined;
  const live = bolt && assistant && function (this: Component, width: number): BoltLiveLines | undefined {
    producingMessage(component);
    interactions = undefined;
    if (this !== component || !compatible()) {
      frame = undefined;
      paints.delete(component);
      return undefined;
    }
    const inset = padding(width);
    const innerWidth = width - (inset.gutter?.columns ?? 0);
    const source = bolt.renderLive.call(component, innerWidth);
    const facts = layouts.fromLive(assistant, innerWidth, source, noteReply(assistant, innerWidth, source));
    const compact = !hasBlockGap(inset.style.layout.blockSpacing);
    if (frame?.source === source && frame.revision === source.revision &&
        frame.marker === inset.gutter?.marker && frame.compact === compact && frame.width === width &&
        frame.spacing.leading === facts.leading && frame.spacing.beforeThinking.length === facts.beforeThinking.length &&
        facts.beforeThinking.every((row, i) => frame?.spacing.beforeThinking[i] === row))
      return frame.styled;

    const rows = paintRows(source.lines, width, inset, facts);
    let styled = source;
    if (rows) {
      const projected = new bolt.Lines();
      projected.lines = rows;
      styled = projected;
    }
    frame = { source, revision: source.revision, marker: inset.gutter?.marker, spacing: facts, compact, width, styled };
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
    const inset = padding(width);
    const innerWidth = width - (inset.gutter?.columns ?? 0);
    const lines = Reflect.apply(render, this, [innerWidth]);
    return paintRows(lines, width, inset, assistant ? assistantSpacing(observeReplyLayout(assistant, innerWidth, lines)) : undefined) ?? lines;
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
  readonly empty: WeakSet<Component>;
  readonly layouts: BoltReplyLayouts;
}

interface AssistantObservation {
  readonly update: NativeAssistantComponent["updateContent"];
  facts: ReplyFacts;
}

interface MessageContext {
  active(): boolean;
  appearance(): TranscriptAppearance;
  getTheme(): RowTheme;
  updated(roleChanged: boolean): void;
  unsupported(name: string, error: unknown): void;
  cleanup(outcome: CleanupOutcome): void;
  failed(child: Component, error: unknown, rollback?: CleanupOutcome): void;
}

export function observeMessages(container: ChatContainer, handoff: AssistantPresentationHandoff | undefined, context: MessageContext) {
  const assistantObservations = new Map<Component, AssistantObservation>();
  const pending = new Set<Component>();
  const empty = handoff?.chat === container ? handoff.empty : new WeakSet<Component>();
  const layouts = handoff?.chat === container ? handoff.layouts : new BoltReplyLayouts();
  const messageLooks = new Map<Component, MessageAppearanceBinding>();

  function currentReply(child: Component, observation: AssistantObservation): ReplyRead {
    try {
      if (isAssistant(child) && child.updateContent === observation.update)
        return observeReply(child, !!messageLooks.get(child)?.ownsRender(), observation.facts.empty, layouts);
    } catch { /* An unreadable reply cannot establish an empty body. */ }
    return UNRESOLVED_REPLY;
  }

  function prepare(batch: CallBatch) {
    const checked = new Map<Component, BoundaryRole>();
    let changed = false;
    for (const child of pending) {
      if (!batch.current()) break;
      const observation = assistantObservations.get(child);
      if (!observation) continue;
      const facts = currentReply(child, observation);
      checked.set(child, facts.role);
      const roleChanged = facts.role !== observation.facts.role;
      if (roleChanged) changed = true;
      const acknowledge = !facts.retry;
      if (!roleChanged && facts.empty === observation.facts.empty && !acknowledge) continue;
      batch.stage(() => {
        observation.facts = facts;
        if (acknowledge) pending.delete(child);
      });
    }
    return {changed, role(child: Component): BoundaryRole {
      return checked.get(child) ?? assistantObservations.get(child)?.facts.role ?? GROUP_BARRIER;
    }};
  }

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
    const inset = observePadding(message, appearance, width);
    const inner = width - (inset.gutter?.columns ?? 0);
    if (message.role === "user") {
      const native = message.render.call(child, inner);
      return observeLayout(message, appearance, native, width, inset).height;
    }

    const { assistant, bolt } = message;
    if (!assistant || !bolt || !isAssistant(child) || child.isStreaming !== false || child.hasToolCalls !== false) return;
    const live = bolt.renderLive.call(assistant, inner);
    const facts = layouts.fromLive(assistant, inner, live, noteReply(assistant, inner, live));
    return observeLayout(message, appearance, live.lines, width, inset, facts).height;
  }

  const observeMessageAppearance = (child: Component) => {
    if (messageLooks.has(child)) return;
    try {
      const message = candidate(child);
      if (!message) return;
      const binding = bindMessageAppearance(message, context.appearance, context.getTheme, layouts, context.cleanup);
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
    const verifiedEmpty = empty.delete(child);
    observeMessageAppearance(child);
    if (factory && !messageLooks.has(child)) measures.delete(factory);
    if (!isAssistant(child)) return undefined;

    const original = child.updateContent;
    const methods = new NativeMethods(child, ["updateContent"]);
    let observing = true;
    let unbindRestore: (() => void) | undefined;
    const update: typeof original = function (this: NativeAssistantComponent, ...args) {
      if (!context.active() || !observing) return original.apply(this, args);
      if (bolt) contentChanged(this, args[0]);
      let changed = false;
      try {
        const result = original.apply(this, args);
        const previous = assistantObservations.get(child);
        if (previous && context.active() && observing) {
          const facts = currentReply(child, previous);
          changed = facts.role !== previous.facts.role;
          previous.facts = facts;
        }
        return result;
      } finally {
        // Pi may have rebuilt only part of the reply before throwing.
        if (observing && context.active()) {
          pending.add(child);
          try { context.updated(changed); }
          catch (error) { context.failed(child, error); }
        }
      }
    };
    const release = () => {
      observing = false;
      pending.delete(child);
      assistantObservations.delete(child);
      unbindRestore?.();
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
              layouts.followCopy(child, copy);
              const observation = assistantObservations.get(child);
              if (observation && bolt.isCompacted.call(child) && currentReply(child, observation).empty) empty.add(copy);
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
      const observation: AssistantObservation = {update, facts: {role: GROUP_BARRIER, empty: verifiedEmpty}};
      const facts = currentReply(child, observation);
      observation.facts = facts;
      assistantObservations.set(child, observation);
      if (facts.retry) pending.add(child);
      return release;
    } catch (error) {
      context.failed(child, error, release());
      return undefined;
    }
  }

  return {
    get pending() { return pending.size > 0; },
    observe, measure, prepare, releaseAppearance: releaseMessageAppearance,
    isWindowBarrier: (child: Component) => isWindowMessage(child) && assistantObservations.get(child)?.facts.role !== GROUP_BRIDGE,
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
      // Only carry observations for instances still in this chat into the synchronous successor.
      for (const child of orderedChat(container)) {
        const observation = assistantObservations.get(child);
        if (observation && currentReply(child, observation).empty) empty.add(child);
      }
      return {chat: container, empty, layouts};
    },
  };
}
