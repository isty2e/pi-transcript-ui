import * as Pi from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, type Component, type MarkdownOptions, type MarkdownTheme } from "@earendil-works/pi-tui";
import { hasBlockGap, isNativeBlockSpacer, type BlockSpacing } from "../block-boundary.ts";
import { boltMessageRendering } from "../bolt-message-render.ts";
import { captionIndent, outputPadding } from "../caption-text.ts";
import { isRecord } from "../intent.ts";
import { entryNotice, messageNotice, observeHeading, type EntryNotice, type MessageNotice } from "../notices/source.ts";
import type { PaintEntryTitle } from "../notices/title.ts";
import { NativeMethods, propertyDescriptor } from "../transcript/hooks.ts";
import { bindSurface } from "../transcript/pointer/target.ts";
import { observeInsertion } from "../transcript/messages.ts";
import { expandedEntryArguments, OrdinaryNoticeView } from "../notices/pi.ts";
import { addDeferredMessage, chatTail, hasMessageWindow, messageWindow, mutableChat, orderedChat, prepareChatReplay }
  from "../transcript/native-chat.ts";
import { currentCheckpointReader, type CheckpointSource } from "./source.ts";
import { checkpoint, checkpointPosition, currentRoute, COMPACTION_DISPLAY_TYPE, readCheckpointNotice, type CheckpointNotice } from "./producer.ts";
import { checkpointNotice, CompactionView } from "./view.ts";

const OWNER = Symbol.for("pi-transcript-ui.compaction-presentation.v1");
const METHODS = ["renderSessionEntries", "addMessageToChat", "addCompactionCostNotice", "addCustomEntryToChat"] as const;
type NativeMethod = (this: unknown, ...args: unknown[]) => unknown;
type Mount = EntryNotice | MessageNotice;
const attachments = new WeakMap<object, CompactionAttachment>();

export function prepareCheckpoints(chat: object): void {
  attachments.get(chat)?.prepare();
}

export function withCheckpointDisplay<T>(chat: object, render: () => T): T {
  const owner = attachments.get(chat);
  return owner ? owner.display(render) : render();
}

interface Presentation {
  measuring(): boolean;
  requestRender(): void;
  orderChanged(): void;
}

interface Mode {
  readonly chatContainer: Component & { children: Component[] };
  readonly sessionManager: CheckpointSource;
  readonly session?: {
    readonly model?: unknown;
    readonly extensionRunner?: {
      getEntryRenderer?(type: string): unknown;
    };
  };
  readonly ui: { requestRender(): void };
  readonly toolOutputExpanded?: boolean;
  readonly outputPad?: number;
  getMarkdownThemeWithSettings(): MarkdownTheme;
  readonly [key: string]: unknown;
}
interface Row {
  readonly key: string;
  readonly id: string;
  readonly summaryOptions: MarkdownOptions;
  body: {readonly summary: string; readonly inset: number; readonly component: Component} | undefined;
  billing: Component[];
  readonly details: Set<Detail>;
  readonly component: CheckpointRow;
  readonly originals: Component[];
}
interface Slot {
  readonly replacement: Component;
  readonly originals: Component[];
  readonly handBack?: {readonly expanded: () => boolean; readonly sync: "fold" | "display"};
}
interface Detail {
  readonly order: number;
  readonly slot: Slot;
  readonly body: Component;
  readonly row: Row;
  readonly revision: number;
}
interface MountedNotice {
  readonly order: number;
  readonly sessionId: string;
  readonly entryId: string;
  readonly original: Component;
  readonly record: WeakRef<object>;
  link: CheckpointNotice | undefined;
  renderer: unknown;
  placement: {readonly tried?: symbol} | Detail;
}
interface Patch { readonly name: string; readonly descriptor: PropertyDescriptor | undefined; readonly wrapper: NativeMethod }

function setPlacement(notice: MountedNotice, next: MountedNotice["placement"]): void {
  const previous = notice.placement;
  if ("slot" in previous) previous.row.details.delete(previous);
  notice.placement = next;
  if ("slot" in next) next.row.details.add(next);
}

class CheckpointRow extends Container {
  revision = 0;
  retryToken = Symbol();
  constructor(readonly view: CompactionView, private readonly prepare: (width: number) => readonly string[] | undefined,
    private readonly retained: () => readonly Component[], private pad: number | undefined) {
    super();
    this.addChild(view);
    bindSurface(this, (width, _height, capture) => capture.container(this, width));
  }
  get expanded(): boolean { return this.view.expanded; }
  setExpanded(value: boolean): void {
    this.retryToken = Symbol();
    this.view.setExpanded(value);
  }
  setOutputPad(value: number): void {
    if (value !== this.pad) this.retryToken = Symbol();
    this.pad = value;
  }
  override invalidate(): void {
    this.revision++;
    this.retryToken = Symbol();
    // The last paint, not the requested fold, determines what Pi visits.
    const hidden = new Set(this.retained());
    for (const child of this.view.children) hidden.delete(child);
    super.invalidate();
    for (const child of hidden) child.invalidate();
  }
  override render(width: number) {
    return this.prepare(width) ?? super.render(width);
  }
}

const entryKey = (sessionId: string, entryId: string) => JSON.stringify([sessionId, entryId]);

function noticeSlot(mount: MountedNotice): Component {
  return "slot" in mount.placement ? mount.placement.slot.replacement : mount.original;
}

function sameLink(a: CheckpointNotice | undefined, b: CheckpointNotice | undefined): boolean {
  return a?.checkpointEntryId === b?.checkpointEntryId && a?.content === b?.content && a?.kind === b?.kind;
}

// Pi binds the ordered chain and replay metadata to each summary. A live
// summary can already have a session entry without having either metadata field.
function summaryOptions(nodes: readonly Component[], message: unknown, id: string): MarkdownOptions | undefined {
  try {
    const [gap, native] = nodes;
    if (nodes.length !== 2 || !isNativeBlockSpacer(gap) || !isRecord(native) ||
        Object.getPrototypeOf(native) !== Pi.CompactionSummaryMessageComponent.prototype || native.message !== message) return;
    if (!("markdownTransformers" in native)) {
      return "messageId" in native || "timestamp" in native ? undefined : {};
    }

    const {markdownTransformers, messageId, timestamp} = native;
    if (!Array.isArray(markdownTransformers) || !markdownTransformers.every(fn => typeof fn === "function") ||
        messageId !== undefined && messageId !== id || timestamp !== undefined && typeof timestamp !== "string") return;
    const transformers: readonly Pi.MarkdownTransformer[] = markdownTransformers;
    return {transform(markdown, availableWidth) {
      const context = {messageType: "summary", isStreaming: false, availableWidth, messageId, timestamp} as Pi.MarkdownTransformContext;
      for (const transform of transformers) {
        try {
          const next = transform(markdown, context);
          if (typeof next === "string") markdown = next;
        } catch { /* Pi skips only the failing transformer. */ }
      }
      return markdown;
    }};
  } catch { return; }
}

function summaryBody(summary: string, inset: number, theme: MarkdownTheme, options: MarkdownOptions) {
  const markdown = new Markdown(summary, 0, 0, theme, undefined, options);
  if (!inset) return markdown;
  // Let Pi’s Box reserve the margins before Markdown chooses its transform width.
  const frame = new Box(inset, 0);
  frame.addChild(markdown);
  return frame;
}

function nativeMode(value: unknown): Mode {
  if (!isRecord(value) || !Object.isExtensible(value) || !isRecord(value.chatContainer) ||
      !Array.isArray(mutableChat(value.chatContainer)) || !isRecord(value.sessionManager) ||
      !isRecord(value.ui) || typeof value.ui.requestRender !== "function" ||
      typeof value.getMarkdownThemeWithSettings !== "function") throw new Error("Unsupported native compaction view");
  for (const method of ["getSessionId", "getLeafId", "getEntry"])
    if (typeof value.sessionManager[method] !== "function") throw new Error("Unsupported checkpoint source");
  for (const name of METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (typeof value[name] !== "function" || (descriptor && (!descriptor.configurable || "get" in descriptor)))
      throw new Error(`Unsupported compaction rendering boundary: ${name}`);
  }
  return value as unknown as Mode;
}

export class CompactionAttachment {
  readonly protocol = 1;
  private active = true;
  private disposed = false;
  private scope: { readonly ids: readonly (string | undefined)[]; cursor: number } | undefined;
  private pending: { readonly row: Row } | undefined;
  private readonly rows = new Map<string, Row>();
  private readonly folds = new Map<string, {expanded: boolean}>();
  private readonly notices = new Map<string, MountedNotice>();
  private nextNotice = 0;
  private readonly detailOwners = new WeakMap<Component, MountedNotice>();
  private readonly slots = new Set<Slot>();
  private readonly positions = new WeakMap<Component, number>();
  private preparing = false;
  private nativeDraw: NativeMethods | undefined;
  private readonly patches: Patch[] = [];
  private replay: ReturnType<typeof prepareChatReplay>;
  private current: ReturnType<typeof currentCheckpointReader>;
  private displayContext: {selection?: {key: string; route: ReturnType<typeof currentRoute>} | null} | undefined;

  constructor(private readonly mode: Mode, private readonly paintTitle: PaintEntryTitle, private readonly blockSpacing: () => BlockSpacing,
    private readonly presentation: () => Presentation | undefined) {
    this.current = currentCheckpointReader(() => mode.sessionManager);
  }

  get isActive(): boolean { return this.active; }

  private readonly measuring = () => this.presentation()?.measuring() ?? false;
  private readonly requestRender = () => {
    if (!this.active) return;
    const presentation = this.presentation();
    if (presentation) presentation.requestRender();
    else this.mode.ui.requestRender();
  };

  private chat(): readonly Component[] { return orderedChat(this.mode.chatContainer); }
  // A replay may have moved the notice into the resident prefix by the
  // time its detail is linked. Reading chat.children would thaw the window.
  private positionAt(slot: Component, index = this.positions.get(slot)) {
    if (index === undefined) return;
    const host = messageWindow(this.mode.chatContainer);
    if ((host?.mountedRows ?? this.tail())[index] === slot) return {index, prefix: false};
    if (host?.prefix[index] === slot) return {index, prefix: true};
  }

  private indexPositions(): void {
    const host = messageWindow(this.mode.chatContainer);
    host?.prefix.forEach((row, i) => { if (typeof row !== "function") this.positions.set(row, i); });
    (host?.mountedRows ?? this.tail()).forEach((row, i) => this.positions.set(row, i));
  }

  private position(slot: Component, hint?: number) {
    const current = this.positionAt(slot, hint);
    if (current) return current;
    this.indexPositions();
    return this.positionAt(slot);
  }

  private membership() {
    let indexed = false;
    return (slot: Component) => {
      if (this.positionAt(slot)) return true;
      if (indexed) return false;
      this.indexPositions();
      indexed = true;
      return !!this.positionAt(slot);
    };
  }

  private has(slot: Component): boolean { return !!this.position(slot); }
  private tail(): Component[] { return chatTail(this.mode.chatContainer); }
  private key(id: string): string { return entryKey(this.mode.sessionManager.getSessionId(), id); }

  private prune(): void {
    if (!this.slots.size && !this.notices.size) return;
    const children = new Set(this.chat());
    for (const slot of this.slots) if (!children.has(slot.replacement)) this.slots.delete(slot);
    for (const [id, row] of this.rows) if (!children.has(row.component)) this.rows.delete(id);
    for (const [id, notice] of this.notices) if (!children.has(noticeSlot(notice))) {
      setPlacement(notice, {});
      this.notices.delete(id);
    }
  }

  private capture(original: NativeMethod, args: unknown[]) {
    const children = this.tail(), start = children.length, previous = children.at(-1);
    const result = Reflect.apply(original, this.mode, args);
    const nodes = children === this.tail() && children[start - 1] === previous ? children.slice(start) : [];
    if (nodes.length) this.positions.set(nodes[0]!, start);
    return {result, nodes};
  }

  private addUserMessage(original: NativeMethod, args: unknown[]): unknown {
    const children = this.tail(), start = children.length, previous = children.at(-1);
    const result = Reflect.apply(original, this.mode, args);
    try {
      if (this.tail() !== children || children.length !== start + 2 || children[start - 1] !== previous) return result;

      const [spacer, message] = children.slice(start);
      if (!isNativeBlockSpacer(spacer) || !message || Reflect.getPrototypeOf(message) !== Pi.UserMessageComponent.prototype) return result;

      // Match the spacer emitted with the user message, not a blank-looking row next to it.
      this.replace([spacer], {
        render: width => this.active && !hasBlockGap(this.blockSpacing()) && isNativeBlockSpacer(spacer) ? [] : spacer.render(width),
        invalidate: () => spacer.invalidate(),
      }, undefined, start);
    } catch { /* The message was already added; keep its native separator. */ }
    return result;
  }

  private captureNotice(original: NativeMethod, args: unknown[], notice: Mount): {result: unknown; native?: Component} {
    // Replay appends in order. A live insertion can precede the streaming reply.
    const before = this.mode.streamingComponent ? new Set(this.chat()) : undefined;
    const {result, nodes} = this.capture(original, args);
    try {
      if (!this.active || this.mode.sessionManager.getSessionId() !== notice.sessionId) return {result};
      const added = before ? this.chat().filter(node => !before.has(node)) : nodes;
      const candidates = added.filter(node => Reflect.get(node, notice.kind) === args[0]);
      if (candidates.length === 1) return {result, native: candidates[0]!};
    } catch { /* A host component unable to attest its binding stays native. */ }
    return {result};
  }

  private addOrdinaryNotice(original: NativeMethod, args: unknown[], notice: Mount): unknown {
    // Many custom records have no renderer. Avoid scanning the chat for them.
    let hidden = false;
    try {
      const runner = this.mode.session?.extensionRunner;
      hidden = notice.kind === "entry" && !!runner?.getEntryRenderer && !runner.getEntryRenderer(notice.customType);
    } catch { /* Continue through the actual mount path. */ }
    if (hidden) return Reflect.apply(original, this.mode, args);

    const { result, native } = this.captureNotice(original, args, notice);
    if (!native) return result;
    const {kind, sessionId} = notice;
    const record = args[0];
    const messageId = kind === "message" && isRecord(args[1]) ? args[1].messageId : undefined;
    try {
      const bound = () => this.active && Reflect.get(native, kind) === record && this.mode.sessionManager.getSessionId() === sessionId;
      const view = OrdinaryNoticeView.forNative(native, {
        isMounted: row => bound() && this.has(row),
        observeHeading: () => {
          if (!bound()) return null;
          if (messageId === undefined) return observeHeading(notice, record);
          if (typeof messageId !== "string" || !messageId) return null;
          const saved = this.mode.sessionManager.getEntry(messageId);
          if (saved?.id !== messageId || saved.type !== "custom_message") return null;
          return observeHeading(notice, saved);
        },
        fullscreen: () => {
          const screen = this.mode.renderer;
          return this.active && boltMessageRendering && isRecord(screen) && screen.mode === "fullscreen" ? screen : undefined;
        },
        blockSpacing: this.blockSpacing,
        outputPad: () => this.mode.outputPad,
        measuring: this.measuring, requestRender: this.requestRender,
        paintTitle: this.paintTitle,
      });
      if (view) this.replace([native], view, {expanded: this.noticeExpanded, sync: "fold"});
    } catch {
      // An unavailable body or slot must not interfere with the native addition.
    }
    return result;
  }

  private replace(nodes: Component[], replacement: Component, handBack?: Slot["handBack"], knownIndex?: number): Slot | undefined {
    if (!nodes.length) return undefined;
    const position = this.position(nodes[0]!, knownIndex);
    if (!position) return;
    const {index, prefix} = position;
    const children = prefix ? messageWindow(this.mode.chatContainer)!.prefix : this.tail();
    if (!nodes.every((node, offset) => children[index + offset] === node)) return;
    if (nodes.length === 1) {
      if (!Object.getOwnPropertyDescriptor(children, index)?.writable) return undefined;
      children[index] = replacement;
    } else children.splice(index, nodes.length, replacement);
    this.presentation()?.orderChanged();
    const slot = { replacement, originals: nodes, ...(handBack && { handBack }) };
    this.positions.set(replacement, index);
    this.slots.add(slot);
    return slot;
  }

  private hide(nodes: Component[], handBack?: Slot["handBack"]): Slot | undefined {
    return this.replace(nodes, { render: () => [], invalidate() {} }, handBack);
  }

  private restore(slot: Slot): boolean {
    const position = this.position(slot.replacement);
    if (position) {
      const {index, prefix} = position;
      const children = prefix ? messageWindow(this.mode.chatContainer)!.prefix : this.tail();
      if (slot.originals.length === 1) children[index] = slot.originals[0]!;
      else children.splice(index, 1, ...slot.originals);
      this.presentation()?.orderChanged();
      this.positions.set(slot.originals[0]!, index);
    }
    this.slots.delete(slot);
    return !!position;
  }

  private readonly noticeExpanded = () => Boolean(this.mode.toolOutputExpanded);

  private refreshReturned({originals, handBack}: Slot): void {
    if (!handBack) return;
    for (const node of originals) {
      const owned = () => Reflect.get(this.mode, OWNER) === this && this.has(node);
      const refresh = (update: () => void) => {
        try { if (owned()) update(); }
        catch { /* Pi already owns this slot. A redraw failure leaves no cleanup to retry. */ }
      };
      refresh(() => {
        const expanded = handBack.expanded();
        if ("setExpanded" in node && typeof node.setExpanded === "function" && owned()) node.setExpanded(expanded);
      });
      if (handBack.sync === "fold") continue;
      refresh(() => {
        const pad = this.mode.outputPad;
        if (typeof pad === "number" && "setOutputPad" in node && typeof node.setOutputPad === "function" &&
            Reflect.get(node, "outputPad") !== pad && owned()) node.setOutputPad(pad);
      });
      // A setter can rebuild the same cached Markdown without invalidating it.
      refresh(() => node.invalidate());
    }
  }

  private releaseDetail(notice: MountedNotice, tried?: symbol): void {
    const {placement} = notice;
    if (!("slot" in placement) || !this.restore(placement.slot)) return;
    setPlacement(notice, tried ? {tried} : {});
    this.refreshReturned(placement.slot);
  }

  private mounted(row: Row): boolean {
    return this.active && this.rows.get(row.key) === row && row.key === this.key(row.id) && this.has(row.component);
  }

  private matchesBilling(row: Row, value: unknown): boolean {
    if (!isRecord(value) || value.kind !== "compaction" || !this.mounted(row)) return false;
    const entry = this.mode.sessionManager.getEntry(row.id);
    return entry?.type === "compaction" && !!entry.usage && entry.usage === value.usage;
  }

  display<T>(render: () => T): T {
    if (!this.active || this.displayContext || !this.rows.size) return render();
    this.displayContext = {};
    try { return render(); }
    finally { this.displayContext = undefined; }
  }

  // A window that requests no checkpoint needs neither the active branch nor the model.
  private selection() {
    const context = this.displayContext;
    if (context?.selection !== undefined) return context.selection;
    let selected = null;
    try {
      const active = this.current();
      if (active) selected = {key: this.key(active.id), route: currentRoute(this.mode.session?.model)};
    } catch { /* No route warning without a current match. */ }
    if (context) context.selection = selected;
    return selected;
  }

  private checkpointDetails(row: Row, body: Row["body"]) {
    const children = [...(body ? [body.component] : []), ...row.billing];
    const mounted = this.membership();
    // Rebinding an older notice must not move it past a later one.
    for (const detail of [...row.details].sort((a, b) => a.order - b.order)) {
      if (mounted(detail.slot.replacement)) children.push(detail.body);
    }
    return children;
  }

  private paint(row: Row, width: number) {
    const measuring = this.measuring();
    const source = checkpoint(this.mode.sessionManager.getEntry(row.id));
    const view = row.component.view;
    if (!source || source.id !== row.id || this.key(row.id) !== row.key) {
      if (!measuring) row.body = undefined;
      return view.present({role: "compaction", mounted: "unknown", requested: view.expanded, heading: undefined, control: undefined},
        width, undefined, [...row.originals, ...row.billing], measuring);
    }
    const selected = this.selection();
    const notice = checkpointNotice(source, selected?.key === row.key, selected?.route, view.expanded);
    const pad = this.mode.outputPad;
    const summary = view.expanded ? source.summary : undefined;
    const inset = row.summaryOptions.transform ? captionIndent(width, outputPadding(pad)) : 0;
    let body = row.body;
    if (body?.summary !== summary || body && body.inset !== inset) {
      body = summary === undefined ? undefined : {summary, inset,
        component: summaryBody(summary, inset, this.mode.getMarkdownThemeWithSettings(), row.summaryOptions)};
      if (!measuring) row.body = body;
    }
    return view.present(notice, width, pad, this.checkpointDetails(row, body), measuring);
  }

  private link(notice: MountedNotice): CheckpointNotice | undefined {
    const {sessionId, entryId, original} = notice;
    if (this.mode.sessionManager.getSessionId() !== sessionId) return;
    const record = notice.record.deref();
    if (!record || Reflect.get(original, "entry") !== record) return;
    try {
      const source = entryNotice(sessionId, record);
      if (source?.entryId === entryId) return readCheckpointNotice(source, Reflect.get(record, "data"));
    } catch { /* A link must be readable to move the detail. */ }
  }

  private incorporate(row: Row, key: string, notice: MountedNotice): void {
    const {renderer, original, record, link, placement} = notice;
    const {revision} = row.component;
    if (typeof renderer !== "function" || !link) return;
    const current = () => sameLink(link, this.link(notice)) && Reflect.get(original, "renderer") === renderer &&
      this.mounted(row) && this.has(noticeSlot(notice)) && this.notices.get(key) === notice &&
      notice.placement === placement && row.component.revision === revision;
    try {
      const entry = record.deref();
      if (!entry || !current()) return;
      const args = expandedEntryArguments(original, entry, renderer);
      if (!args || !current()) return;
      const body = Reflect.apply(renderer, original, args);
      if (!isRecord(body) || typeof body.render !== "function" || typeof body.invalidate !== "function" || !current()) return;
      const slot = "slot" in placement ? placement.slot : this.hide([original], {expanded: this.noticeExpanded, sync: "display"});
      if (slot) {
        const detail = {slot, row, revision, body: body as unknown as Component, order: notice.order};
        setPlacement(notice, detail);
        this.detailOwners.set(detail.body, notice);
      }
    } catch { /* A declined body or slot leaves the native notice in place. */ }
  }

  private canInteract(row: Row, view: CompactionView, child?: Component): boolean {
    if (row.component.view !== view || !this.mounted(row) ||
        checkpointPosition(this.mode.sessionManager.getEntry(row.id))?.id !== row.id) return false;
    if (!child) return true;
    const notice = this.detailOwners.get(child);
    if (!notice) return true;
    const {placement} = notice;
    return "slot" in placement && placement.row === row && placement.body === child &&
      placement.revision === row.component.revision &&
      this.has(placement.slot.replacement) && notice.renderer === Reflect.get(notice.original, "renderer") &&
      sameLink(notice.link, this.link(notice));
  }

  private place(key: string, notice: MountedNotice, mounted: (slot: Component) => boolean): void {
    if (!mounted(noticeSlot(notice))) return;
    const link = this.link(notice), renderer = Reflect.get(notice.original, "renderer");
    const row = link && this.rows.get(entryKey(notice.sessionId, link.checkpointEntryId));
    const target = row && mounted(row.component) && checkpointPosition(this.mode.sessionManager.getEntry(row.id))?.id === row.id
      ? row : undefined;
    const placement = notice.placement;
    const embedded = "slot" in placement;
    const changed = !sameLink(link, notice.link) || notice.renderer !== renderer;
    const attempt = target?.component.retryToken;
    if (!changed && (embedded
      ? placement.row === target && placement.revision === target.component.revision
      : placement.tried === attempt)) return;

    const refreshNative = !embedded && changed && notice.renderer !== undefined;
    notice.renderer = renderer;
    notice.link = link;
    if (!embedded) setPlacement(notice, attempt ? {tried: attempt} : {});
    if (target) this.incorporate(target, key, notice);
    if (this.notices.get(key) !== notice) return;
    if (embedded && notice.placement === placement) this.releaseDetail(notice, attempt);
    if (refreshNative && !("slot" in notice.placement) && this.has(notice.original)) {
      try { notice.original.invalidate(); }
      catch { /* A changed native notice must not block its siblings. */ }
    }
  }

  prepare(): void {
    if (!this.active || this.preparing || !this.notices.size || this.scope || this.measuring()) return;
    this.preparing = true;
    try {
      const mounted = this.membership();
      for (const [key, notice] of this.notices) this.place(key, notice, mounted);
      // A later renderer can invalidate an earlier placement.
      const remains = this.membership();
      for (const notice of this.notices.values()) {
        const {placement} = notice;
        if (!("slot" in placement) || !remains(placement.slot.replacement)) continue;
        if (!remains(placement.row.component) || !sameLink(notice.link, this.link(notice)) ||
            notice.renderer !== Reflect.get(notice.original, "renderer")) this.releaseDetail(notice);
      }
    } finally { this.preparing = false; }
  }

  // Tool presentation normally owns the draw boundary. If its installation
  // failed, observe native draws without requiring a second tool attachment.
  useNativeDraw(enabled: boolean): void {
    if (!enabled) {
      const outcome = this.nativeDraw?.release();
      if (outcome?.kind === "cleanup-incomplete") throw outcome.failures[0]!.error;
      this.nativeDraw = undefined;
      return;
    }
    if (!this.active || this.nativeDraw) return;
    const chat = this.mode.chatContainer, render = propertyDescriptor(chat, "render");
    if (!render?.writable || typeof render.value !== "function" || !Object.isExtensible(chat)) return;
    const methods = new NativeMethods(chat, ["render"]);
    const attachment = this, original = chat.render;
    methods.install("render", function (this: Component, width: number) {
      if (this !== chat || !methods.owns("render")) return original.call(this, width);
      attachment.prepare();
      return attachment.display(() => original.call(this, width));
    });
    this.nativeDraw = methods;
  }

  private patch(name: string, body: (original: NativeMethod, args: unknown[]) => unknown): void {
    const descriptor = Object.getOwnPropertyDescriptor(this.mode, name), original = this.mode[name] as NativeMethod;
    const owner = this;
    let forwardingInherited = false;
    const wrapper: NativeMethod = function (...args) {
      if (this !== owner.mode) return Reflect.apply(original, this, args);
      if (owner.active) return body(original, args);
      if (!descriptor && !forwardingInherited && Object.getOwnPropertyDescriptor(owner.mode, name)?.value === wrapper) {
        const prototype: object | null = Object.getPrototypeOf(owner.mode);
        const inherited: unknown = prototype ? Reflect.get(prototype, name, this) : undefined;
        if (typeof inherited === "function" && inherited !== wrapper) {
          forwardingInherited = true;
          try { return Reflect.apply(inherited, this, args); } finally { forwardingInherited = false; }
        }
      }
      return Reflect.apply(original, this, args);
    };
    Object.defineProperty(this.mode, name, { configurable: true, writable: true, value: wrapper });
    this.patches.push({ name, descriptor, wrapper });
  }

  adoptSourceRender(args: unknown[], invoke: () => unknown): unknown {
    if (!this.active || !Array.isArray(args[0])) return invoke();
    this.prune();
    const previous = this.scope, previousPending = this.pending;
    this.scope = { ids: args[0].filter(value => isRecord(value) && value.type === "compaction").map(value =>
      typeof value.id === "string" ? value.id : undefined), cursor: 0 };
    this.pending = undefined;
    try { return invoke(); } finally { this.scope = previous; this.pending = previousPending; this.prepare(); }
  }

  install(): void {
    if (Object.getOwnPropertyDescriptor(this.mode, OWNER)) throw new Error("Native compaction presentation already has an owner");
    Object.defineProperty(this.mode, OWNER, { configurable: true, value: this });
    attachments.set(this.mode.chatContainer, this);
    this.patch("renderSessionEntries", (original, args) => this.adoptSourceRender(args, () => Reflect.apply(original, this.mode, args)));
    this.patch("addMessageToChat", (original, args) => {
      this.pending = undefined;
      const chat = this.mode.chatContainer;
      const insertion = observeInsertion(args[0], hasMessageWindow(chat) ? args[1] : undefined,
        message => typeof this.mode.getUserMessageText === "function" ? this.mode.getUserMessageText(message) : undefined);
      if (insertion.deferredBarrier) return addDeferredMessage(chat, insertion, () => Reflect.apply(original, this.mode, args));
      if (insertion.role === "user") return this.addUserMessage(original, args);
      if (insertion.role === "custom") {
        const notice = messageNotice(this.mode.sessionManager.getSessionId(), args[0]);
        if (notice) return this.addOrdinaryNotice(original, args, notice);
      }
      if (insertion.role !== "compactionSummary") return Reflect.apply(original, this.mode, args);
      const id = this.scope ? this.scope.ids[this.scope.cursor++] : this.current()?.id;
      const source = id && checkpoint(this.mode.sessionManager.getEntry(id));
      if (!source || source.id !== id || source.summary === undefined) return Reflect.apply(original, this.mode, args);
      const captured = this.capture(original, args);
      const options = summaryOptions(captured.nodes, args[0], id);
      if (!options) return captured.result;
      const key = this.key(id);
      let row = this.rows.get(key);
      if (!row || !this.has(row.component)) {
        const disclosure = this.folds.get(key) ?? {expanded: Boolean(this.mode.toolOutputExpanded)};
        const view = new CompactionView({disclosure, paintTitle: this.paintTitle, blockSpacing: this.blockSpacing,
          canInteract: (current, child) => !!row && this.canInteract(row, current, child),
          onChange: () => {
            if (disclosure.expanded) component.retryToken = Symbol();
            else row!.body = undefined;
            this.requestRender();
          }});
        const component = new CheckpointRow(view, width => this.paint(row!, width),
          () => [...row!.originals, ...this.checkpointDetails(row!, row!.body)], this.mode.outputPad);
        row = {key, id, summaryOptions: options, body: undefined, billing: [], details: new Set(), component, originals: captured.nodes};
        if (!this.replace(captured.nodes, component, {expanded: () => component.expanded, sync: "display"})) return captured.result;
        this.folds.set(key, disclosure);
        this.rows.set(key, row);
        this.prepare();
      } else {
        const {component} = row;
        this.hide(captured.nodes, {expanded: () => component.expanded, sync: "display"});
      }
      const token = { row };
      this.pending = token;
      queueMicrotask(() => { if (this.pending === token) this.pending = undefined; });
      return captured.result;
    });
    this.patch("addCompactionCostNotice", (original, args) => {
      const source = this.pending; this.pending = undefined;
      if (!source || !this.matchesBilling(source.row, args[0])) return Reflect.apply(original, this.mode, args);
      const captured = this.capture(original, args);
      if (!this.has(source.row.component)) return captured.result;
      if (this.hide(captured.nodes)) source.row.billing = captured.nodes.filter(node => !(node instanceof Spacer));
      return captured.result;
    });
    this.patch("addCustomEntryToChat", (original, args) => {
      this.pending = undefined;
      const notice = entryNotice(this.mode.sessionManager.getSessionId(), args[0]);
      if (!notice) return Reflect.apply(original, this.mode, args);
      if (notice.customType !== COMPACTION_DISPLAY_TYPE) return this.addOrdinaryNotice(original, args, notice);
      const record = args[0];
      if (!isRecord(record)) return Reflect.apply(original, this.mode, args);
      const {result, native} = this.captureNotice(original, args, notice);
      if (!native) return result;
      const key = this.key(notice.entryId), existing = this.notices.get(key);
      if (existing && this.has(noticeSlot(existing))) return result;
      if (existing) setPlacement(existing, {});
      const mounted: MountedNotice = {order: existing?.order ?? this.nextNotice++, sessionId: notice.sessionId,
        entryId: notice.entryId, original: native, record: new WeakRef(record),
        link: undefined, renderer: undefined, placement: {}};
      this.notices.set(key, mounted);
      if (!this.scope && !this.preparing && !this.measuring()) {
        this.preparing = true;
        try { this.place(key, mounted, slot => this.has(slot)); }
        finally { this.preparing = false; }
      }
      return result;
    });

    this.replay = prepareChatReplay(this.mode.chatContainer);
    this.replay?.install();
  }

  dispose(): void {
    if (this.disposed) return;
    this.active = false; this.pending = undefined; this.current = () => undefined;
    const errors: unknown[] = [];
    try { this.useNativeDraw(false); } catch (error) { errors.push(error); }
    if (attachments.get(this.mode.chatContainer) === this) attachments.delete(this.mode.chatContainer);
    const mounted = this.membership(), returned: Slot[] = [];
    for (const slot of [...this.slots].reverse()) try {
      if (!mounted(slot.replacement)) this.slots.delete(slot);
      else if (this.restore(slot) && slot.handBack) returned.push(slot);
    } catch (error) { errors.push(error); }
    for (const slot of returned) this.refreshReturned(slot);
    for (const notice of this.notices.values()) setPlacement(notice, {});
    this.rows.clear(); this.notices.clear(); this.folds.clear();
    try { this.replay?.release(); } catch (error) { errors.push(error); }
    for (let i = this.patches.length - 1; i >= 0; i--) {
      const patch = this.patches[i]!;
      try {
        if (Object.getOwnPropertyDescriptor(this.mode, patch.name)?.value === patch.wrapper) {
          if (patch.descriptor) Object.defineProperty(this.mode, patch.name, patch.descriptor);
          else if (!Reflect.deleteProperty(this.mode, patch.name)) throw new Error(`Could not restore ${patch.name}`);
        }
        this.patches.splice(i, 1);
      } catch (error) { errors.push(error); }
    }
    if (!errors.length && Object.getOwnPropertyDescriptor(this.mode, OWNER)?.value === this && !Reflect.deleteProperty(this.mode, OWNER))
      errors.push(new Error("Could not release compaction presentation ownership"));
    if (errors.length) throw new AggregateError(errors, "Compaction presentation cleanup is incomplete");
    this.disposed = true;
  }
}

export class CompactionRuntime {
  private readonly owned = new Set<CompactionAttachment>();
  private nativeDraw = false;

  constructor(private readonly paintTitle: PaintEntryTitle, private readonly blockSpacing: () => BlockSpacing,
    private readonly presentation: () => Presentation | undefined) {}

  useNativeDraw(enabled: boolean): void {
    this.nativeDraw = enabled;
    for (const attachment of this.owned) attachment.useNativeDraw(enabled);
  }

  attach(value: unknown): CompactionAttachment | undefined {
    if (isRecord(value)) {
      const previous: unknown = Object.getOwnPropertyDescriptor(value, OWNER)?.value;
      if (isRecord(previous) && previous.protocol === 1 && previous.isActive === false && typeof previous.dispose === "function")
        Reflect.apply(previous.dispose, previous, []);
    }
    if (isRecord(value) && Object.hasOwn(value, "renderSessionEntries")) return undefined;
    const attachment = new CompactionAttachment(nativeMode(value), this.paintTitle, this.blockSpacing, this.presentation);
    this.owned.add(attachment);
    try { attachment.install(); attachment.useNativeDraw(this.nativeDraw); return attachment; }
    catch (error) {
      try { attachment.dispose(); this.owned.delete(attachment); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "Compaction setup left pending cleanup"); }
      throw error;
    }
  }

  dispose(): void {
    this.nativeDraw = false;
    const errors: unknown[] = [];
    for (const attachment of this.owned) {
      try { attachment.dispose(); this.owned.delete(attachment); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Compaction runtime cleanup is incomplete");
  }
}
