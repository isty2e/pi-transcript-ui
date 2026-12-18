import type { CompactionEntry } from "@earendil-works/pi-coding-agent";
import { parseSkillBlock, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, type Component, type MarkdownTheme } from "@earendil-works/pi-tui";
import { hasBlockGap, isNativeBlockSpacer, type BlockSpacing } from "../block-boundary.ts";
import { boltMessageRendering } from "../bolt-message-render.ts";
import { isRecord } from "../intent.ts";
import { entryNotice, messageNotice, noticeEnrichment, type Notice } from "../notices/source.ts";
import { OrdinaryNoticeView } from "../notices/pi.ts";
import { addDeferredMessage, chatMembership, chatTail, hasMessageWindow, mutableChat, orderedChat, prepareChatReplay }
  from "../transcript/native-chat.ts";
import { currentCheckpointReader, type CheckpointSource } from "./source.ts";
import { checkpointRouteMismatch, COMPACTION_DISPLAY_TYPE, readCheckpointNotice } from "./producer.ts";
import { CompactionView } from "./view.ts";

const OWNER = Symbol.for("pi-transcript-ui.compaction-presentation.v1");
const METHODS = ["renderSessionEntries", "addMessageToChat", "addCompactionCostNotice", "addCustomEntryToChat"] as const;
type NativeMethod = (this: unknown, ...args: unknown[]) => unknown;
type PaintEntryTitle = (kind: "notice" | "compaction", title: string) => string;
interface Mode {
  readonly chatContainer: { children: Component[] };
  readonly sessionManager: CheckpointSource;
  readonly session?: {
    readonly model?: unknown;
    readonly extensionRunner?: {
      getUIContext(): { readonly theme: unknown };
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
  entry: CompactionEntry;
  body: Component;
  billing: Component[];
  readonly component: CheckpointRow;
}
interface Slot {
  readonly replacement: Component;
  readonly originals: Component[];
  readonly restoreExpansion?: () => void;
}
interface PlacedNotice { readonly slot: Slot; readonly body: Component; readonly row: Row }
interface MountedNotice {
  readonly checkpointKey: string;
  readonly original: Component;
  readonly renderExpanded: (theme: unknown) => unknown;
  placement: "pending" | "native" | PlacedNotice;
}
interface Patch { readonly name: string; readonly descriptor: PropertyDescriptor | undefined; readonly wrapper: NativeMethod }

class CheckpointRow extends Container {
  view: CompactionView | undefined;
  get expanded(): boolean { return this.view?.expanded ?? false; }
  setExpanded(value: boolean): void { this.view?.setExpanded(value); }
}

function checkpoint(value: unknown): CompactionEntry | undefined {
  return isRecord(value) && value.type === "compaction" && typeof value.id === "string" &&
    typeof value.summary === "string" && typeof value.tokensBefore === "number" && Number.isFinite(value.tokensBefore)
    ? value as unknown as CompactionEntry : undefined;
}

const entryKey = (sessionId: string, entryId: string) => JSON.stringify([sessionId, entryId]);

function preservesPrefix(before: readonly Component[], after: readonly Component[]): boolean {
  if (after.length < before.length) return false;
  for (let i = 0; i < before.length; i++) if (after[i] !== before[i]) return false;
  return true;
}

function newNoticeComponent(before: readonly Component[], after: readonly Component[], notice: Notice): Component | undefined {
  const matches = (node: Component) => isRecord(node) && node[notice.kind] === notice.source;
  if (after.length <= before.length + 1 && preservesPrefix(before, after)) {
    const added = after[before.length];
    return added && !before.includes(added) && matches(added) ? added : undefined;
  }

  // A streaming reply or a nested addition can put the new card anywhere.
  const previous = new Set(before);
  const candidates = after.filter(node => !previous.has(node) && matches(node));
  return candidates.length === 1 ? candidates[0] : undefined;
}

function noticeSlot(mount: MountedNotice): Component {
  return typeof mount.placement === "object" ? mount.placement.slot.replacement : mount.original;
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
  private scope: { readonly sources: readonly (CompactionEntry | undefined)[]; cursor: number } | undefined;
  private pending: { readonly row: Row } | undefined;
  private readonly rows = new Map<string, Row>();
  private readonly folds = new Map<string, boolean>();
  private readonly notices = new Map<string, MountedNotice>();
  private readonly slots: Slot[] = [];
  private readonly patches: Patch[] = [];
  private replay: ReturnType<typeof prepareChatReplay>;
  private current: () => CompactionEntry | undefined;

  constructor(private readonly mode: Mode, private readonly paintTitle: PaintEntryTitle, private readonly blockSpacing: () => BlockSpacing) {
    this.current = currentCheckpointReader(() => mode.sessionManager);
  }

  get isActive(): boolean { return this.active; }

  private chat(): readonly Component[] { return orderedChat(this.mode.chatContainer); }
  private has(slot: Component): boolean { return chatMembership(this.mode.chatContainer)(slot); }
  private tail(): Component[] { return chatTail(this.mode.chatContainer); }
  private key(id: string): string { return entryKey(this.mode.sessionManager.getSessionId(), id); }

  private prune(): void {
    const children = new Set(this.chat());
    for (let i = this.slots.length - 1; i >= 0; i--) if (!children.has(this.slots[i]!.replacement)) this.slots.splice(i, 1);
    for (const [id, row] of this.rows) if (!children.has(row.component)) this.rows.delete(id);
    for (const [id, notice] of this.notices) if (!children.has(noticeSlot(notice))) this.notices.delete(id);
  }

  private capture(original: NativeMethod, args: unknown[]): { result: unknown; nodes: Component[] } {
    const before = this.tail().slice(), result = Reflect.apply(original, this.mode, args), after = this.tail();
    return { result, nodes: preservesPrefix(before, after) ? after.slice(before.length) : [] };
  }

  private canDefer(message: Record<string, unknown>, options: unknown): boolean {
    if (!isRecord(options) || options.defer !== true || !hasMessageWindow(this.mode.chatContainer)) return false;
    if (message.role === "assistant") return Array.isArray(message.content) &&
      message.content.every(part => isRecord(part) && part.type !== "toolCall");
    if (message.role !== "user" || typeof this.mode.getUserMessageText !== "function") return false;

    const text: unknown = this.mode.getUserMessageText(message);
    return typeof text === "string" && !parseSkillBlock(text);
  }

  private addUserMessage(original: NativeMethod, args: unknown[]): unknown {
    const children = this.tail(), start = children.length, previous = children.at(-1);
    const result = Reflect.apply(original, this.mode, args);
    try {
      if (this.tail() !== children || children.length !== start + 2 || children[start - 1] !== previous) return result;

      const [spacer, message] = children.slice(start);
      if (!isNativeBlockSpacer(spacer) || !message || Reflect.getPrototypeOf(message) !== UserMessageComponent.prototype) return result;

      // Match the spacer emitted with the user message, not a blank-looking row next to it.
      this.replace([spacer], {
        render: width => this.active && !hasBlockGap(this.blockSpacing()) && isNativeBlockSpacer(spacer) ? [] : spacer.render(width),
        invalidate: () => spacer.invalidate(),
      }, undefined, start);
    } catch { /* The message was already added; keep its native separator. */ }
    return result;
  }

  private captureNotice(original: NativeMethod, args: unknown[], notice: Notice): { result: unknown; native?: Component } {
    // Replay appends notices. A live entry can instead be inserted before a streaming reply.
    const rows = this.scope && !this.mode.streamingComponent ? () => this.tail() : () => this.chat();
    const before = rows().slice();
    const result = Reflect.apply(original, this.mode, args);
    try {
      if (this.active && this.mode.sessionManager.getSessionId() === notice.sessionId) {
        const native = newNoticeComponent(before, rows(), notice);
        if (native) return { result, native };
      }
    } catch {
      // A host component that cannot attest its source stays native.
    }
    return { result };
  }

  private addOrdinaryNotice(original: NativeMethod, args: unknown[], notice: Notice): unknown {
    // Many custom records have no renderer. Avoid scanning the chat for them.
    let hidden = false;
    try {
      const runner = this.mode.session?.extensionRunner;
      hidden = notice.kind === "entry" && !!runner?.getEntryRenderer && !runner.getEntryRenderer(notice.customType);
    } catch { /* Continue through the actual mount path. */ }
    if (hidden) return Reflect.apply(original, this.mode, args);

    const { result, native } = this.captureNotice(original, args, notice);
    if (!native) return result;
    let heading;
    try { heading = noticeEnrichment(notice); } catch { /* The mounted card can supply its own caption. */ }
    try {
      const view = OrdinaryNoticeView.forNative(native, heading, {
        isMounted: row => this.active && this.mode.sessionManager.getSessionId() === notice.sessionId && this.has(row),
        fullscreen: () => {
          const screen = this.mode.renderer;
          return this.active && boltMessageRendering && isRecord(screen) && screen.mode === "fullscreen" ? screen : undefined;
        },
        blockSpacing: this.blockSpacing,
        outputPad: () => this.mode.outputPad,
        requestRender: () => this.mode.ui.requestRender(),
        paintTitle: title => this.paintTitle("notice", title),
      });
      if (view) this.replace([native], view, () => view.setExpanded(Boolean(this.mode.toolOutputExpanded)));
    } catch {
      // An unavailable body or slot must not interfere with the native addition.
    }
    return result;
  }

  private replace(nodes: Component[], replacement: Component, restoreExpansion?: () => void, knownIndex?: number): Slot | undefined {
    if (!nodes.length) return undefined;
    let children = this.tail(), index = knownIndex ?? children.indexOf(nodes[0]!);
    if (index < 0 && this.has(nodes[0]!)) {
      children = mutableChat(this.mode.chatContainer);
      index = children.indexOf(nodes[0]!);
    }
    if (index < 0 || !nodes.every((node, offset) => children[index + offset] === node)) return undefined;
    if (nodes.length === 1) {
      if (!Object.getOwnPropertyDescriptor(children, index)?.writable) return undefined;
      children[index] = replacement;
    } else children.splice(index, nodes.length, replacement);
    const slot = { replacement, originals: nodes, ...(restoreExpansion && { restoreExpansion }) };
    this.slots.push(slot);
    return slot;
  }

  private hide(nodes: Component[]): Slot | undefined {
    return this.replace(nodes, { render: () => [], invalidate() {} });
  }

  private restore(slot: Slot): void {
    if (this.has(slot.replacement)) {
      slot.restoreExpansion?.();
      const children = mutableChat(this.mode.chatContainer), index = children.indexOf(slot.replacement);
      if (index >= 0) {
        if (slot.originals.length === 1) children[index] = slot.originals[0]!;
        else children.splice(index, 1, ...slot.originals);
      }
    }
    const owned = this.slots.indexOf(slot);
    if (owned >= 0) this.slots.splice(owned, 1);
  }

  private mounted(row: Row): boolean {
    return this.active && this.rows.get(row.key) === row && row.key === this.key(row.entry.id) && this.has(row.component);
  }

  private incorporate(row: Row, key: string, notice: MountedNotice): void {
    if (!this.mounted(row) || !this.has(notice.original)) return;
    // A renderer can re-enter native addition; this occurrence gets only one attempt.
    notice.placement = "native";
    try {
      const theme = this.mode.session?.extensionRunner?.getUIContext().theme;
      const body = notice.renderExpanded(theme);
      if (!isRecord(body) || typeof body.render !== "function" || typeof body.invalidate !== "function") return;
      if (this.notices.get(key) !== notice || !this.mounted(row)) return;

      const slot = this.hide([notice.original]);
      if (slot) notice.placement = { slot, row, body: body as unknown as Component };
    } catch {
      // A declined body or slot leaves the native notice in place.
    }
  }

  private mountedDetails(row: Row): Component[] {
    const details: Component[] = [];
    const has = chatMembership(this.mode.chatContainer);

    for (const { placement } of this.notices.values()) {
      if (typeof placement === "object" && placement.row === row && has(placement.slot.replacement))
        details.push(placement.body);
    }
    return details;
  }

  private rebuild(row: Row): boolean {
    for (const [key, notice] of this.notices) {
      if (notice.placement === "pending" && notice.checkpointKey === row.key) this.incorporate(row, key, notice);
    }

    // Rendering a later notice can remove or replace an earlier slot.
    if (!this.mounted(row)) return false;
    const details = this.mountedDetails(row);

    const currentView = (view: CompactionView) => row.component.view === view && this.mounted(row);
    const view = new CompactionView({
      tokensBefore: row.entry.tokensBefore,
      body: row.body,
      billing: row.billing, details,
      initialExpanded: this.folds.get(row.key) ?? Boolean(this.mode.toolOutputExpanded),
      blockSpacing: this.blockSpacing,
      outputPad: () => this.mode.outputPad,
      paintTitle: title => this.paintTitle("compaction", title),
      hasRouteMismatch: () => {
        if (!this.active || row.key !== this.key(row.entry.id)) return false;
        const active = this.current();
        return active?.id === row.entry.id && this.has(row.component) && checkpointRouteMismatch(active, this.mode.session?.model);
      },
      canInteract: currentView,
      onChange: (view, expanded) => {
        if (!currentView(view)) return;
        this.folds.set(row.key, expanded);
        this.mode.ui.requestRender();
      },
    });
    row.component.view = view;
    row.component.clear(); row.component.addChild(view);
    return true;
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
    this.scope = { sources: args[0].filter(value => isRecord(value) && value.type === "compaction").map(checkpoint), cursor: 0 };
    this.pending = undefined;
    try { return invoke(); } finally { this.scope = previous; this.pending = previousPending; }
  }

  install(): void {
    if (Object.getOwnPropertyDescriptor(this.mode, OWNER)) throw new Error("Native compaction presentation already has an owner");
    Object.defineProperty(this.mode, OWNER, { configurable: true, value: this });
    this.patch("renderSessionEntries", (original, args) => this.adoptSourceRender(args, () => Reflect.apply(original, this.mode, args)));
    this.patch("addMessageToChat", (original, args) => {
      this.pending = undefined;
      if (!isRecord(args[0])) return Reflect.apply(original, this.mode, args);
      if (this.canDefer(args[0], args[1]))
        return addDeferredMessage(this.mode.chatContainer, () => Reflect.apply(original, this.mode, args));
      if (args[0].role === "user") return this.addUserMessage(original, args);
      if (args[0].role === "custom") {
        const notice = messageNotice(this.mode.sessionManager.getSessionId(), args[0]);
        if (notice) return this.addOrdinaryNotice(original, args, notice);
      }
      if (args[0].role !== "compactionSummary") return Reflect.apply(original, this.mode, args);
      const source = this.scope ? this.scope.sources[this.scope.cursor++] : this.current();
      if (!source) return Reflect.apply(original, this.mode, args);
      const captured = this.capture(original, args);
      if (!captured.nodes.length) return captured.result;
      const id = this.key(source.id);
      const body = new Markdown(source.summary, 0, 0, this.mode.getMarkdownThemeWithSettings());
      let row = this.rows.get(id);
      if (!row || !this.has(row.component)) {
        const component = new CheckpointRow();
        row = { key: id, entry: source, body, billing: [], component };
        const restoreExpansion = () => {
          for (const node of captured.nodes) {
            if ("setExpanded" in node && typeof node.setExpanded === "function") node.setExpanded(component.expanded);
          }
        };
        if (!this.replace(captured.nodes, component, restoreExpansion)) return captured.result;
        this.rows.set(id, row); this.rebuild(row);
      } else {
        row.entry = source; row.body = body;
        if (this.rebuild(row)) this.hide(captured.nodes);
      }
      const token = { row };
      this.pending = token;
      queueMicrotask(() => { if (this.pending === token) this.pending = undefined; });
      return captured.result;
    });
    this.patch("addCompactionCostNotice", (original, args) => {
      const source = this.pending; this.pending = undefined;
      if (!isRecord(args[0]) || args[0].kind !== "compaction" || !source || !this.has(source.row.component) ||
          args[0].usage !== source.row.entry.usage) return Reflect.apply(original, this.mode, args);
      const captured = this.capture(original, args);
      if (!this.has(source.row.component)) return captured.result;
      source.row.billing = captured.nodes.filter(node => !(node instanceof Spacer));
      if (this.rebuild(source.row)) this.hide(captured.nodes);
      return captured.result;
    });
    this.patch("addCustomEntryToChat", (original, args) => {
      this.pending = undefined;
      const notice = entryNotice(this.mode.sessionManager.getSessionId(), args[0]);
      if (!notice) return Reflect.apply(original, this.mode, args);
      if (notice.customType !== COMPACTION_DISPLAY_TYPE) return this.addOrdinaryNotice(original, args, notice);
      const source = readCheckpointNotice(notice);
      if (!source) return Reflect.apply(original, this.mode, args);

      const { result, native } = this.captureNotice(original, args, notice);
      if (!isRecord(native) || typeof native.renderer !== "function") return result;

      const key = this.key(source.notice.entryId), existing = this.notices.get(key), renderer = native.renderer;
      if (existing && this.has(noticeSlot(existing))) return result;

      const checkpointKey = entryKey(notice.sessionId, source.checkpointEntryId);
      this.notices.set(key, { checkpointKey, original: native, placement: "pending",
        renderExpanded: theme => Reflect.apply(renderer, native, [notice.source, { expanded: true }, theme]) });
      const row = this.rows.get(checkpointKey);
      if (row && this.mounted(row)) this.rebuild(row);
      return result;
    });

    this.replay = prepareChatReplay(this.mode.chatContainer);
    this.replay?.install();
  }

  dispose(): void {
    if (this.disposed) return;
    this.active = false; this.pending = undefined; this.current = () => undefined;
    const errors: unknown[] = [];
    for (let i = this.slots.length - 1; i >= 0; i--) try { this.restore(this.slots[i]!); } catch (error) { errors.push(error); }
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

  constructor(private readonly paintTitle: PaintEntryTitle, private readonly blockSpacing: () => BlockSpacing) {}

  attach(value: unknown): CompactionAttachment | undefined {
    if (isRecord(value)) {
      const previous: unknown = Object.getOwnPropertyDescriptor(value, OWNER)?.value;
      if (isRecord(previous) && previous.protocol === 1 && previous.isActive === false && typeof previous.dispose === "function")
        Reflect.apply(previous.dispose, previous, []);
    }
    if (isRecord(value) && Object.hasOwn(value, "renderSessionEntries")) return undefined;
    const attachment = new CompactionAttachment(nativeMode(value), this.paintTitle, this.blockSpacing);
    this.owned.add(attachment);
    try { attachment.install(); return attachment; }
    catch (error) {
      try { attachment.dispose(); this.owned.delete(attachment); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "Compaction setup left pending cleanup"); }
      throw error;
    }
  }

  dispose(): void {
    const errors: unknown[] = [];
    for (const attachment of this.owned) {
      try { attachment.dispose(); this.owned.delete(attachment); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Compaction runtime cleanup is incomplete");
  }
}
