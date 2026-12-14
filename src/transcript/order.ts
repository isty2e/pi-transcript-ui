import type { Component } from "@earendil-works/pi-tui";
import type { CodemodeScope } from "../codemode/view.ts";
import { hasMessageWindow, isRun, isWindowMessage, orderedChat, projectChatSlots, type ChatContainer } from "./native-chat.ts";
import { isTool, type NativeToolComponent } from "./native-tool.ts";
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
  function acceptWindow(current: readonly Component[], retireMissing: (present: ReadonlySet<Component>) => void) {
    if (structureDirty || !hasMessageWindow(container)) return false;
    const barrier = (child: Component) => isWindowMessage(child) || isRun(child);
    let i = 0, j = 0;
    while (i < observedChildren.length && j < current.length) {
      if (barrier(observedChildren[i]!) && barrier(current[j]!)) {
        while (i < observedChildren.length && barrier(observedChildren[i]!)) i++;
        while (j < current.length && barrier(current[j]!)) j++;
      } else if (observedChildren[i++] !== current[j++]) return false;
    }
    if (i !== observedChildren.length || j !== current.length) return false;
    observedChildren = current.slice();
    retireMissing(publishedSources());
    structureDirty = false;
    return true;
  }

  function reconcile(observe: (child: Component) => void, retireMissing: (present: ReadonlySet<Component>) => void,
    withdraw: (parent: NativeToolComponent) => void): OrderChange {
    const children = orderedChat(container), suffix = unpublishedSuffix(children);
    orderPending = false;
    if (suffix) {
      // Keep physical slots in the snapshot, but expose only their sources for grouping.
      for (let index = 0; index < suffix.length; index++) {
        const slot = suffix[index]!, child = sourceOf(slot);
        observe(child);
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
    // This rebuild accounts for retired rows. A second rebuild would discard the first click on the new frame.
    structureDirty = false;
    for (const child of current) {
      observe(child);
      const prior = toolCopies.get(child);
      if (!prior) continue;
      toolCopies.delete(child);
      // A copy mounted alongside its source is a separate row, not a replacement.
      if (present.has(prior.source) || !published.has(prior.source) || published.has(child) || !isTool(child)) continue;
      const binding = decorations.get(child);
      if (!binding) continue;
      binding.target.selectionKey = prior.selectionKey;
      binding.setGroup(prior.group);
      published.delete(prior.source);
      published.add(child);
    }
    for (const scope of scopes.values()) {
      const parent = scope.original;
      if (present.has(parent) && decorations.has(parent)) continue;
      if (children.includes(scope)) projectSlots(child => child === scope ? parent : child);
      scopes.delete(parent); sources.delete(scope);
      withdraw(parent);
    }
    return {kind: "rebuild", current, published};
  }

  const unproject = () => {
    if (sources.size) projectSlots(sourceOf);
  };

  return {
    reconcile, sourceOf, sourceChildren, publishedSources, unproject,
    windowMoved(retireMissing: (present: ReadonlySet<Component>) => void) {
      if (!orderPending && !structureDirty) acceptWindow(orderedChat(container), retireMissing);
    },
    get pending() { return orderPending || structureDirty; },
    mounted() { orderPending = true; },
    invalidate() { structureDirty = true; },
    copied(copy: NativeToolComponent, prior: ToolCopy) { toolCopies.set(copy, prior); },
    scopeOf: (child: Component) => scopes.get(child),
    scopes: () => scopes.values(),
    attach(scope: CodemodeScope) {
      scopes.set(scope.original, scope);
      sources.set(scope, scope.original);
    },
    slot(child: Component) {
      const scope = scopes.get(child);
      return scope && orderedChat(container).includes(scope) ? scope : child;
    },
    prepare(width: number) {
      // New metadata can admit an unchanged parent without changing its group.
      if (!scopes.size) return;
      projectSlots(value => {
        const source = sourceOf(value);
        const scope = scopes.get(source);
        return scope?.prepare(width) ? scope : source;
      });
    },
    reset() { observedChildren = []; },
  };
}
