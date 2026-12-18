import type { Component } from "@earendil-works/pi-tui";
import type { CodemodeScope } from "../codemode/view.ts";
import { consumeMouse } from "../navigation.ts";
import { chatTail, hasMessageWindow, isRun, isWindowMessage, orderedChat, projectChatSlots, type ChatContainer } from "./native-chat.ts";
import { isTool, type NativeToolComponent } from "./native-tool.ts";
import { takeContentTransfer } from "./pointer/compaction.ts";
import { bindSurface, guard } from "./pointer/target.ts";
import type { ToolCopy, ToolDecoration } from "./rows.ts";

type OrderChange =
  | { kind: "append"; added: readonly Component[]; previous(): ReadonlySet<Component> }
  | { kind: "rebuild"; current: readonly Component[]; published: ReadonlySet<Component> };

/** Read Pi's complete order, distinguishing native sources from the slots used to paint them. */
export function transcriptOrder(container: ChatContainer, decorations: ReadonlyMap<Component, ToolDecoration>) {
  const toolCopies = new WeakMap<Component, ToolCopy>();
  const scopes = new Map<Component, CodemodeScope>();
  const sources = new Map<Component, NativeToolComponent>();
  const sourceOf = (child: Component): Component => sources.get(child) ?? child;
  const sourceChildren = () => orderedChat(container).map(sourceOf);
  let observedChildren: Component[] = [];
  let structureDirty = true, orderPending = false;

  const projectSlots = (project: (child: Component) => Component): void => {
    const current = projectChatSlots(container, (child, index) => {
      const next = project(child);
      if (observedChildren[index] === child) observedChildren[index] = next;
      return next;
    });
    if (!current) structureDirty = true;
  };

  // Pi can assign expansion immediately after insertion, before either a
  // result or a paint. Never replace that receiver when its scope changes.
  const slots = new Map<Component, NativeToolComponent>();
  function expose(source: NativeToolComponent, readOrder: () => void) {
    if (slots.has(source)) return;
    const active = () => slots.get(source) === slot;
    const assign = (value: boolean) => {
      if (!active()) return;
      readOrder();
      if (!active()) return;
      const scope = scopes.get(source);
      if (scope) scope.setExpanded(value);
      else source.setExpanded(value);
    };
    // Retain Pi's prototype and run its methods with the real private-field receiver.
    let rendered: Component = source;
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
          rendered = owner;
          return lines;
        };
        return typeof value === "function" && key !== "constructor" ? value.bind(owner) : value;
      },
    });
    slots.set(source, slot);
    sources.set(slot, source);
    bindSurface(slot, (width, height, capture) => {
      const scope = scopes.get(source);
      const owner = scope && rendered === scope ? scope : source;
      return guard(capture.component(owner, width, height), () => active() && scopes.get(source) === scope, owner === source);
    });
    const tail = chatTail(container);
    if (tail.at(-1) === source && orderPending) tail[tail.length - 1] = slot;
    else pendingProjection = true;
  }
  let pendingProjection = false;
  const projectMounts = () => {
    if (!pendingProjection) return;
    pendingProjection = false;
    projectSlots(child => slots.get(child) ?? child);
  };
  const retire = (source: Component, restore: boolean) => {
    const slot = slots.get(source);
    if (!slot) return;
    if (restore) projectSlots(child => child === slot ? source : child);
    slots.delete(source);
    sources.delete(slot);
  };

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

  const publishedSources = (excluding = 0) => {
    const previous = excluding ? observedChildren.slice(0, -excluding) : observedChildren;
    return new Set(previous.map(sourceOf));
  };

  // Materialization already observes new cards. A nonempty run of deferred messages
  // still breaks adjacency regardless of how many physical slots Pi used for it.
  function sameWindowOrder(current: readonly Component[]) {
    if (structureDirty || !hasMessageWindow(container)) return false;
    const barrier = (child: Component) => isWindowMessage(child) || isRun(child);
    let i = 0, j = 0;
    while (i < observedChildren.length && j < current.length) {
      if (barrier(observedChildren[i]!) && barrier(current[j]!)) {
        while (i < observedChildren.length && barrier(observedChildren[i]!)) i++;
        while (j < current.length && barrier(current[j]!)) j++;
      } else if (observedChildren[i++] !== current[j++]) return false;
    }
    return i === observedChildren.length && j === current.length;
  }

  function acceptWindow(current: readonly Component[], retireMissing: (present: ReadonlySet<Component>) => void) {
    if (!sameWindowOrder(current)) return false;
    observedChildren = current.slice();
    insertion = current.findLast(child => !isTool(sourceOf(child)));
    retireMissing(publishedSources());
    structureDirty = false;
    return true;
  }

  // Only an ordered traversal can establish an insertion batch. Eager mounts,
  // window materialization and compacted replacements can arrive out of order.
  let insertion: Component | undefined;
  function reconcile(observe: (child: Component, insertion?: Component) => void, retireMissing: (present: ReadonlySet<Component>) => void,
    withdraw: (parent: NativeToolComponent) => void): OrderChange {
    const children = orderedChat(container), suffix = unpublishedSuffix(children);
    orderPending = false;
    if (suffix) {
      // Keep physical slots in the snapshot, but expose only their sources for grouping.
      for (let index = 0; index < suffix.length; index++) {
        const slot = suffix[index]!, child = sourceOf(slot);
        if (!isTool(child)) insertion = child;
        observe(child, insertion);
        toolCopies.delete(child);
        observedChildren.push(slot);
        suffix[index] = child;
      }
      return { kind: "append", added: suffix, previous: () => publishedSources(suffix.length) };
    }

    if (acceptWindow(children, retireMissing))
      return { kind: "append", added: emptySuffix, previous: publishedSources };

    const published = publishedSources();
    observedChildren = children.slice();
    const current = observedChildren.map(sourceOf), present = new Set(current);
    retireMissing(present);
    for (const source of slots.keys()) if (!present.has(source) || !decorations.has(source)) retire(source, present.has(source));
    // This rebuild accounts for retired rows. A second rebuild would discard the first click on the new frame.
    structureDirty = false;
    insertion = undefined;
    for (const child of current) {
      if (!isTool(child)) insertion = child;
      const prior = toolCopies.get(child);
      toolCopies.delete(child);
      // A copy mounted alongside its source is a separate row, not a replacement.
      if (!prior || present.has(prior.source) || !published.has(prior.source) || published.has(child) || !isTool(child)) {
        observe(child, insertion);
        continue;
      }
      prior.inherit?.();
      observe(child);
      const binding = decorations.get(child);
      if (!binding) continue;
      binding.target.selectionKey = prior.selectionKey;
      binding.setGroup(prior.group);
      binding.target.controlEpoch = prior.controlEpoch;
      binding.target.childEpoch = prior.childEpoch;
      published.delete(prior.source);
      published.add(child);
    }
    for (const scope of scopes.values()) {
      const parent = scope.original;
      if (present.has(parent) && decorations.has(parent)) continue;
      scopes.delete(parent);
      withdraw(parent);
    }
    return {kind: "rebuild", current, published};
  }

  const unproject = () => {
    if (sources.size) projectSlots(sourceOf);
    slots.clear(); sources.clear(); scopes.clear();
  };

  return {
    reconcile, sourceOf, sourceChildren, publishedSources, unproject,
    windowMoved(retireMissing: (present: ReadonlySet<Component>) => void) {
      if (!orderPending && !structureDirty) acceptWindow(orderedChat(container), retireMissing);
    },
    changed() {
      const current = orderedChat(container);
      const changed = observedChildren.length !== current.length || current.some((child, i) => child !== observedChildren[i]);
      // Pi-Bolt reads individual tools while its window of resident messages is moving.
      // Retire old message bindings only when the enclosing layout has settled.
      return changed && !sameWindowOrder(current);
    },
    get pending() { return orderPending || structureDirty; },
    mounted(child: Component, replacement?: () => Component | undefined) {
      orderPending = true;
      // Only the first mount can establish succession. An append and removal
      // can both happen before the next reconciliation sees the copy.
      const tool = toolCopies.get(child);
      const transfer = takeContentTransfer(child);
      if (!tool && !transfer) return;
      const previous = replacement?.();
      if (tool && tool.source !== previous) toolCopies.delete(child);
      if (previous) transfer?.(previous);
    },
    invalidate() { structureDirty = true; },
    copied(copy: NativeToolComponent, prior: ToolCopy) { toolCopies.set(copy, prior); },
    scopeOf: (child: Component) => scopes.get(child),
    scopes: () => scopes.values(),
    attach(scope: CodemodeScope) {
      scopes.set(scope.original, scope);
    },
    slot: (child: Component) => slots.get(child) ?? child,
    expose, projectMounts,
    reset() { observedChildren = []; insertion = undefined; },
  };
}
