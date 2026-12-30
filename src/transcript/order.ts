import type { CallBatch } from "./observation.ts";
import type { Component } from "@earendil-works/pi-tui";
import type { CodemodeScope } from "../codemode/view.ts";
import { consumeMouse, type DisclosureClock } from "../navigation.ts";
import { chatTail, hasMessageWindow, isRun, projectChatSlots, residentSlots, slotOrder, type ChatContainer } from "./native-chat.ts";
import { isTool, type NativeToolComponent } from "./native-tool.ts";
import { takeContentTransfer } from "./pointer/compaction.ts";
import { bindSurface, guard } from "./pointer/target.ts";
import type { ToolCopy, ToolDecoration } from "./rows.ts";

export interface OrderChange {
  readonly kind: "append" | "rebuild";
  readonly current: readonly Component[];
  readonly added: readonly Component[];
  matches(): boolean;
}

/** Read Pi's complete order, distinguishing native sources from the slots used to paint them. */
export function transcriptOrder(container: ChatContainer, decorations: ReadonlyMap<Component, ToolDecoration>,
    measuring: () => boolean, isWindowBarrier: (child: Component) => boolean) {
  const toolCopies = new WeakMap<Component, ToolCopy>();
  const scopes = new Map<Component, CodemodeScope>();
  const sources = new Map<Component, NativeToolComponent>();
  const sourceOf = (child: Component): Component => sources.get(child) ?? child;
  let observedChildren: Component[] = [];
  let structureDirty = true, orderPending = false;
  type Storage = readonly {list: ReturnType<typeof residentSlots>[number]; length: number}[];
  type Installed = OrderChange & {storage: Storage};
  let installed: Installed | undefined;
  const orderChanged = () => { installed = undefined; };

  // Returning to the old list cannot restore the order it had when last mounted.
  function readSlots() {
    const parts = residentSlots(container);
    const saved = installed?.storage;
    if (saved && (parts.length !== saved.length || parts.some((list, i) =>
      list !== saved[i]!.list || list.length !== saved[i]!.length))) orderChanged();
    return parts;
  }
  const sourceChildren = () => slotOrder(readSlots()).map(sourceOf);

  const projectSlots = (project: (child: Component) => Component): void => {
    const current = projectChatSlots(container, (child, index) => {
      const next = project(child);
      if (observedChildren[index] === child) observedChildren[index] = next;
      return next;
    });
    if (!current) structureDirty = true;
  };

  // A callback can remove or move a slot without notifying Pi. A position
  // is only a hint: check the current occupant, refreshing all hints together
  // on a miss so a stable bulk loop doesn't search the chat per recipient.
  const positions = new WeakMap<ToolDecoration, number>();
  function mountedReceiver(source: NativeToolComponent) {
    const receiver = decorations.get(source);
    if (!receiver) return false;
    const parts = readSlots();
    const at = positions.get(receiver);
    if (at !== undefined) for (const rows of parts) {
      const slot = rows[at];
      if (slot && typeof slot !== "function" && sourceOf(slot) === source) return true;
    }
    let found = false;
    for (const rows of parts) for (let i = 0; i < rows.length; i++) {
      const slot = rows[i];
      if (!slot || typeof slot === "function") continue;
      const binding = decorations.get(sourceOf(slot));
      if (binding) positions.set(binding, i);
      if (binding === receiver) found = true;
    }
    return found;
  }

  // Pi can assign expansion immediately after insertion, before either a
  // result or a paint. Never replace that receiver when its scope changes.
  const slots = new Map<Component, NativeToolComponent>();
  function inherit(child: Component, prior: ToolCopy) {
    prior.inherit?.();
    const binding = decorations.get(child);
    if (!binding) return;
    binding.target.selectionKey = prior.selectionKey;
    binding.choice.merge(prior.choice);
    binding.choice.lastClose = Math.max(binding.choice.lastClose, prior.choice.lastClose);
    binding.setGroup(prior.group, prior.published);
    binding.target.controlEpoch = prior.controlEpoch;
    binding.target.childEpoch = prior.childEpoch;
  }
  function expose(source: NativeToolComponent, clock: DisclosureClock, checkReceiver: (tool: NativeToolComponent) => boolean, currentCommand: () => boolean) {
    if (slots.has(source)) return;
    const active = () => slots.get(source) === slot && decorations.has(source);
    const selected = () => active() && currentCommand();
    let slotLatest = 0;
    const assign = (value: boolean) => {
      const command = clock.issue();
      const receiver = decorations.get(source);
      if (!selected() || !receiver) return;
      // Checking placement can retire this slot or supersede the command.
      if (!checkReceiver(source) || !selected() || receiver !== decorations.get(source) || slotLatest >= command.order) return;
      slotLatest = command.order;
      const scope = scopes.get(source);
      const current = () => mountedReceiver(source) && selected() && slotLatest === command.order &&
        receiver === decorations.get(source) && scope === scopes.get(source);
      const apply = () => {
        if (current() && receiver.choice.accepts(command)) receiver.assign(value, command);
      };
      if (scope) scope.setExpanded(value, command, current, apply);
      else apply();
    };
    // Retain Pi's prototype and run its methods with the real private-field receiver.
    let rendered: {scope: CodemodeScope; layout: "items" | "flat"} | undefined;
    const slot: NativeToolComponent = new Proxy(source, {
      get(target, key) {
        if (key === "setExpanded") return assign;
        const mounted = active();
        // Pi's last paint can still contain a retired slot after its native tool was restored.
        if (key === "handleMouse" && !mounted) return consumeMouse;
        const scope = mounted && scopes.get(target);
        const owner = scope && (key === "render" || key === "invalidate" || key === "handleMouse" ||
          key === "setOutputPad" || key === "children") && (scope.hasPromotedActivity || scope.items) ? scope : target;
        const value = Reflect.get(owner, key);
        if (key === "render" && scope) return (width: number) => {
          const lines = value.call(owner, width);
          if (!measuring() && active() && scopes.get(target) === scope) {
            // A whole-card fallback bypasses the child rows that normally end a press.
            const layout = owner === scope ? scope.renderedLayout(lines) : undefined;
            if (rendered?.layout !== layout || rendered && rendered.scope !== scope) {
              decorations.get(target)!.target.childEpoch++;
              rendered = layout && {scope, layout};
            }
          }
          return lines;
        };
        return typeof value === "function" && key !== "constructor" ? value.bind(owner) : value;
      },
    });
    slots.set(source, slot);
    sources.set(slot, source);
    bindSurface(slot, (width, height, capture) => {
      const scope = scopes.get(source);
      const owner = scope && rendered?.scope === scope ? scope : source;
      return guard(capture.component(owner, width, height), () => active() && scopes.get(source) === scope, owner === source);
    });
    const tail = chatTail(container);
    if (tail.at(-1) === source && orderPending) tail[tail.length - 1] = slot;
  }
  function removeSlot(source: Component) {
    orderChanged();
    const slot = slots.get(source);
    if (!slot) return;
    slots.delete(source);
    sources.delete(slot);
  }
  function retireAbsent(present: ReadonlySet<Component>) {
    let restore: Map<Component, Component> | undefined;
    for (const [source, slot] of slots) {
      if (present.has(source)) {
        if (decorations.has(source)) continue;
        (restore ??= new Map()).set(slot, source);
      }
      removeSlot(source);
    }
    if (restore) projectSlots(child => restore.get(child) ?? child);
  }

  const emptySuffix: Component[] = [];
  const unpublishedSuffix = (children: readonly Component[]): Component[] | null => {
    const offset = observedChildren.length;
    if (structureDirty || children.length < offset) return null;

    const suffix = children.length === offset ? emptySuffix : children.slice(offset);
    // Catch both a repeated native card and a projected slot for that same card.
    const added = suffix.length ? new Set(suffix.map(sourceOf)) : undefined;
    if (added && added.size !== suffix.length) return null;
    for (let index = 0; index < offset; index++) {
      const child = children[index]!;
      if (child !== observedChildren[index] || added?.has(sourceOf(child))) return null;
    }
    return suffix;
  };

  // A draw with no structural changes has the same placement as an empty append.
  function remember(storage: Storage, normalized: readonly Component[] | undefined) {
    const current = sources.size ? normalized ?? observedChildren.map(sourceOf) : observedChildren;
    const stable: Installed = {kind: "append", current, added: emptySuffix, storage,
      matches: () => drawOrder() === stable};
    installed = stable;
  }
  function drawOrder(): OrderChange | undefined {
    if (!installed) return;
    readSlots();
    return installed;
  }
  const publishedOrder = () => installed?.current ?? (sources.size ? observedChildren.map(sourceOf) : observedChildren);
  const publishedSources = () => new Set(publishedOrder());

  // Materialization already observes new cards. A nonempty run of deferred messages
  // still breaks adjacency regardless of how many physical slots Pi used for it.
  function samePlacement(before: readonly Component[], current: readonly Component[]) {
    if (before === current || before.length === current.length && before.every((child, i) => child === current[i])) return true;
    if (!hasMessageWindow(container)) return false;
    const barrier = (child: Component) => isWindowBarrier(child) || isRun(child);
    let i = 0, j = 0;
    while (i < before.length && j < current.length) {
      if (barrier(before[i]!) && barrier(current[j]!)) {
        while (i < before.length && barrier(before[i]!)) i++;
        while (j < current.length && barrier(current[j]!)) j++;
      } else if (before[i++] !== current[j++]) return false;
    }
    return i === before.length && j === current.length;
  }

  function acceptWindow(current: readonly Component[], retireMissing: (present: ReadonlySet<Component>) => void) {
    if (structureDirty || !hasMessageWindow(container) || !samePlacement(observedChildren, current)) return false;
    observedChildren = current.slice();
    insertion = current.findLast(child => !isTool(sourceOf(child)));
    retireMissing(publishedSources());
    structureDirty = false;
    return true;
  }

  // Structural acquisition may survive cancellation. Only an accepted plan
  // advances the insertion cursor and the published prefix.
  let insertion: Component | undefined;
  function reconcile(batch: CallBatch, observe: (child: Component, insertion?: Component) => void,
      retireMissing: (present: ReadonlySet<Component>) => void, withdraw: (parent: NativeToolComponent) => void): OrderChange | undefined {
    const children = slotOrder(readSlots());
    const suffix = unpublishedSuffix(children);
    if (!batch.current()) return;
    const prefix = suffix ? observedChildren.length : 0;
    const pending = suffix ?? children.slice();
    const added = pending.map(sourceOf);
    const current = suffix ? sources.size ? children.map(sourceOf) : pending.length ? children : observedChildren : added;
    const present = suffix ? undefined : new Set(current);
    const copies = present ? publishedSources() : undefined;
    let nextInsertion = suffix ? insertion : undefined;
    let storage: Storage | undefined;
    const matches = () => {
      const parts = readSlots();
      const sampled = parts.map(list => ({list, length: list.length}));
      const slots = slotOrder(parts);
      if (slots.length !== prefix + pending.length) return false;
      for (let i = 0; i < prefix; i++) if (slots[i] !== observedChildren[i]) return false;
      for (let i = 0; i < pending.length; i++) if (slots[prefix + i] !== pending[i]) return false;
      if (slots.length !== prefix + pending.length || !batch.current()) return false;
      storage = sampled;
      return true;
    };
    if (present) {
      if (!matches()) return;
      retireMissing(present);
      if (!batch.current()) return;
      retireAbsent(present);
    }
    for (let index = 0; index < added.length; index++) {
      const child = added[index]!;
      if (!batch.current() || sourceOf(children[prefix + index]!) !== child) return;
      if (!isTool(child)) nextInsertion = child;
      const prior = toolCopies.get(child);
      const successor = prior && present && !present.has(prior.source) && copies?.has(prior.source) &&
        !copies.has(child) && isTool(child);
      if (prior && !successor) toolCopies.delete(child);
      observe(child, successor ? undefined : nextInsertion);
      if (!batch.current()) return;
      if (successor && decorations.get(child)?.target.selectionKey !== prior.selectionKey) inherit(child, prior);
    }
    if (present) for (const scope of scopes.values()) {
      const parent = scope.original;
      if (present.has(parent) && decorations.has(parent)) continue;
      scopes.delete(parent);
      withdraw(parent);
    }
    if (!batch.current()) return;
    let project = false;
    for (let i = 0; i < pending.length; i++) {
      const slot = slots.get(added[i]!);
      if (slot && slot !== pending[i]) project = true;
      pending[i] = slot ?? added[i]!;
    }
    if (project) projectSlots(child => slots.get(child) ?? child);
    if (!batch.current()) return;
    batch.stage(() => {
      if (!suffix) observedChildren = pending;
      else for (const slot of pending) observedChildren.push(slot);
      insertion = nextInsertion;
      structureDirty = orderPending = false;
      // The append path may have borrowed Pi’s mutable array during preparation.
      if (storage) remember(storage, current === children ? undefined : current);
      for (const child of added) toolCopies.delete(child);
    });
    return {kind: suffix ? "append" : "rebuild", current, added, matches};
  }

  const unproject = () => {
    orderChanged();
    if (sources.size) projectSlots(sourceOf);
    slots.clear(); sources.clear(); scopes.clear();
  };

  return {
    reconcile, sourceOf, sourceChildren, mountedReceiver, unproject, removeSlot,
    retireScope(source: Component) { scopes.delete(source); },
    orderChanged, drawOrder,
    windowMoved(retireMissing: (present: ReadonlySet<Component>) => void) {
      orderChanged();
      if (!orderPending && !structureDirty) acceptWindow(slotOrder(readSlots()), retireMissing);
    },
    mounted(child: Component, replacement?: () => Component | undefined) {
      orderChanged();
      orderPending = true;
      // Only the first mount can establish succession. An append and removal
      // can both happen before the next reconciliation sees the copy.
      const tool = toolCopies.get(child);
      const transfer = takeContentTransfer(child);
      if (!tool && !transfer) return;
      const previous = replacement?.();
      if (tool && tool.source !== previous) toolCopies.delete(child);
      if (previous) transfer?.(previous);
      // A reported in-place copy continues the same controls before the next draw.
      // Replace its binding, never the surrounding group's membership, on delivery.
      if (tool && tool.source === previous) return () => inherit(child, tool);
      return;
    },
    invalidate() { orderChanged(); structureDirty = true; },
    copied(copy: NativeToolComponent, prior: ToolCopy) { toolCopies.set(copy, prior); },
    scopeOf: (child: Component) => scopes.get(child),
    scopes: () => scopes.values(),
    attach(scope: CodemodeScope) {
      scopes.set(scope.original, scope);
    },
    slot: (child: Component) => slots.get(child) ?? child,
    expose,
    reset() { orderChanged(); observedChildren = []; insertion = undefined; },
  };
}
