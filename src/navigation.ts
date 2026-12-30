import { matchesKey, type Component, type Container, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { fitStyledCaption } from "./caption-text.ts";

const prepareSelected = Symbol();
type Expand = ((value: boolean) => void) & { [prepareSelected]?(value: boolean): (() => void) | undefined };

export interface DisclosureTarget {
  readonly kind: "group" | "item";
  readonly selectionKey?: symbol;
  readonly controlEpoch?: number;
  readonly childEpoch?: number;
  readonly label: string;
  readonly expanded: boolean;
  readonly parent?: DisclosureTarget | undefined;
  setExpanded: Expand;
}

export type Labels = "all" | "none";
// An interrupted lookup has no usable targets, but proves no removal.
export const interruptedTargets: readonly DisclosureTarget[] = Object.freeze([]);
type ParentOf = (target: DisclosureTarget) => DisclosureTarget | undefined;
export type LabelWindow = ((targets: readonly DisclosureTarget[]) => readonly DisclosureTarget[]) & {
  prepare?(label: (target: DisclosureTarget) => string, parent: ParentOf): void;
  current?(): boolean;
};
type Dispatch = (current: readonly DisclosureTarget[], interrupted?: readonly DisclosureTarget[]) => void;
export type ReadTargets = (labels?: Labels | LabelWindow, act?: Dispatch) => readonly DisclosureTarget[];
type NavigationAction = "up" | "down" | "left" | "right" | "toggle";

export interface DisclosureControls extends ReturnType<typeof disclosureMouse> {
  readonly clock: DisclosureClock;
  readOrder(labels?: Labels): void;
  onDisclosure(reportInput?: boolean): void;
  hitDisclosure(path: ReturnType<typeof disclosurePath>, eligible?: () => boolean): ReturnType<typeof observeDisclosure>;
  requestRender(): void;
}

export interface ExpansionCommand {
  readonly order: number;
  readonly scope: "self" | "reveal";
}

export class DisclosureClock {
  private next = 0;
  issue(scope: ExpansionCommand["scope"] = "reveal"): ExpansionCommand {
    return {order: ++this.next, scope};
  }
}

// The member's own fold is independent of its request to open an enclosing fold.
export class MemberChoice {
  latest = 0;
  pending = 0;
  lastClose = 0;
  parentClose = 0;

  merge(other: Pick<MemberChoice, "latest" | "pending" | "parentClose">) {
    if (other.latest > this.latest || other.latest === this.latest && !other.pending) {
      this.latest = other.latest;
      this.pending = other.pending;
    }
    this.parentClose = Math.max(this.parentClose, other.parentClose);
  }

  accepts(command: ExpansionCommand) { return this.latest < command.order; }

  complete(command: ExpansionCommand, open: boolean) {
    if (!this.accepts(command)) return;
    this.latest = command.order;
    this.pending = open && command.scope === "reveal" ? command.order : 0;
  }

  resolve(open: boolean, parent?: DisclosureTarget & {readonly lastClose: number; reveal(order: number): void}) {
    const request = this.pending;
    this.pending = 0;
    if (parent && open && request > parent.lastClose && !parent.expanded) parent.reveal(request);
  }
}

// Reserve the command before lookup. A reentrant setter can supersede it.
// Finish host reads before the gesture dispatcher checks whether the click survived.
export function orderedExpansion(clock: () => DisclosureClock, choice: MemberChoice,
  checkReceiver: () => boolean, assign: (expanded: boolean, command: ExpansionCommand) => void,
  permitted?: (command: ExpansionCommand) => boolean) {
  const prepare = (expanded: boolean, command: ExpansionCommand) => {
    if (!choice.accepts(command) || permitted?.(command) === false) return;
    return () => { if (choice.accepts(command)) assign(expanded, command); };
  };
  const forward = (expanded: boolean, command: ExpansionCommand) => prepare(expanded, command)?.();
  return Object.assign((expanded: boolean) => {
    const command = clock().issue();
    if (checkReceiver()) forward(expanded, command);
  }, {forward, [prepareSelected]: (expanded: boolean) => prepare(expanded, clock().issue("self"))});
}

function prepareExpansion(target: DisclosureTarget, expanded: boolean) {
  const select = target.setExpanded[prepareSelected];
  return select ? select(expanded) : () => target.setExpanded(expanded);
}

// Only a widget that received a wheel can consume it. Pi scrolls on an unhandled wheel.
// A rejected press still needs a target: Pi sends release and click there even after a redraw.
export function consumeMouse(event: TuiMouseEvent, onClick?: () => void) {
  if (event.type === "wheel") return undefined;
  if (event.type !== "press") return { handled: true };
  const component: Component = {
    render: () => [],
    invalidate() {},
    handleMouse(next) {
      if (next.type === "drag") onClick = undefined;
      if (next.type === "click") {
        const finish = onClick;
        onClick = undefined;
        if (next.button === "left") finish?.();
      }
      return { handled: true };
    },
  };
  return {
    handled: true,
    target: { component, originX: event.screenX - event.x, originY: event.screenY - event.y,
      width: event.width, height: event.height },
  } satisfies NonNullable<ReturnType<Container["handleMouse"]>>;
}

export function disclosurePath(target: DisclosureTarget) {
  const path: (symbol | DisclosureTarget | number | undefined)[] = [target.selectionKey ?? target, target.controlEpoch];
  for (let parent = target.parent; parent; parent = parent.parent)
    path.push(parent.selectionKey ?? parent, parent.controlEpoch, parent.childEpoch);
  return path;
}

export function ownsDisclosure(target: DisclosureTarget, path: ReturnType<typeof disclosurePath>) {
  if ((target.selectionKey ?? target) !== path[0] || target.controlEpoch !== path[1]) return false;
  let i = 2;
  for (let parent = target.parent; parent; parent = parent.parent) {
    if ((parent.selectionKey ?? parent) !== path[i++] || parent.controlEpoch !== path[i++] ||
        parent.childEpoch !== path[i++] || !parent.expanded) return false;
  }
  return path.length === i;
}

type TargetKey = DisclosureTarget | symbol;
type Positions = Map<TargetKey, number>;
const published = new WeakMap<readonly DisclosureTarget[], Positions>();

function positionsOf(targets: readonly DisclosureTarget[]) {
  const positions: Positions = new Map();
  function add(key: TargetKey, index: number) {
    positions.set(key, positions.has(key) ? -1 : index);
  }
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]!;
    add(target, index);
    const key = target.selectionKey;
    if (key) add(key, index);
  }
  return positions;
}

// Only the publisher knows that order and selection keys are stable. Disclosure
// and parent links can still change without replacing the visible list.
export function indexDisclosureTargets<T extends readonly DisclosureTarget[]>(targets: T): T {
  published.set(targets, positionsOf(targets));
  return targets;
}

function position(index: Positions, key: TargetKey) {
  const at = index.get(key);
  return at !== undefined && at >= 0 ? at : undefined;
}

export function observeDisclosure(targets: readonly DisclosureTarget[], path: ReturnType<typeof disclosurePath>) {
  const key = path[0];
  if (key === undefined || typeof key === "number") return;
  const index = position(published.get(targets) ?? positionsOf(targets), key);
  const current = index !== undefined ? targets[index] : undefined;
  if (current && ownsDisclosure(current, path))
    return {owner: current, expanded: current.expanded, childEpoch: current.childEpoch};
}

// Both keys and clicks can use a checked command order. A plain list may
// contain held controls and cannot grant that shortcut.
function withCommand(getTargets: ReadTargets, act: (targets: readonly DisclosureTarget[], prepare: typeof prepareExpansion,
    interrupted?: readonly DisclosureTarget[]) => void) {
  let handled = false;
  const targets = getTargets("none", (visible, interrupted) => {
    handled = true;
    act(visible, prepareExpansion, interrupted);
  });
  if (!handled && targets.length) act(targets, (target, value) => () => target.setExpanded(value));
}

export function disclosureMouse(getTargets: ReadTargets, requestRender: () => void) {
  // Fullscreen checks that the gesture survived lookup before invoking the
  // result. There must be no further discovery between that check and dispatch.
  function resolveClick(path: ReturnType<typeof disclosurePath>, displayed: boolean) {
    let activate: (() => void) | undefined;
    withCommand(getTargets, (visible, prepare) => {
      const current = observeDisclosure(visible, path);
      if (!current) return;
      const {owner} = current;
      const apply = prepare(owner, !displayed);
      if (!apply) return;
      activate = () => {
        if (!ownsDisclosure(owner, path)) return;
        if (owner.expanded === displayed) apply();
        requestRender();
      };
    });
    return activate;
  }

  function disclose(event: TuiMouseEvent, pressed: DisclosureTarget, displayed: boolean | undefined) {
    if (event.button !== "left" || event.type !== "press" && event.type !== "click") return undefined;
    if (displayed === undefined) return consumeMouse(event);
    const path = disclosurePath(pressed);
    const activate = () => resolveClick(path, displayed)?.();
    if (event.type === "press") return consumeMouse(event, activate);
    activate();
    return { handled: true };
  }
  return {resolveClick, disclose};
}

/** Selection is local; expansion remains owned by the actual target. */
export class ToolNavigation {
  private index = -1;
  private revision = 0;
  private ancestry: {target: DisclosureTarget; key: symbol | undefined}[] = [];
  constructor(private readonly getTargets: ReadTargets) {}

  private path(target: DisclosureTarget | undefined, parent: ParentOf) {
    const ancestry: typeof this.ancestry = [];
    const seen = new Set<DisclosureTarget>();
    for (let row = target; row && !seen.has(row); row = parent(row)) {
      seen.add(row);
      ancestry.push({target: row, key: row.selectionKey});
    }
    return ancestry;
  }

  private select(target: DisclosureTarget | undefined, index: number) {
    this.revision++;
    this.index = index;
    this.ancestry = this.path(target, row => row.parent);
  }

  private locate(targets: readonly DisclosureTarget[]) {
    const original = this.ancestry[0];
    let index = targets.length - 1, recovered = false;
    if (original && targets[this.index] === original.target) index = this.index;
    else if (original) {
      const positions = published.get(targets) ?? positionsOf(targets);
      recovered = true;
      for (const entry of this.ancestry) {
        const at = position(positions, entry.target) ?? (entry.key && position(positions, entry.key));
        if (at === undefined) continue;
        index = at;
        recovered = entry !== original;
        break;
      }
    }
    return {view: {targets, selected: targets[index], index}, recovered};
  }

  private confirm(targets: readonly DisclosureTarget[]) {
    const {view} = this.locate(targets);
    if (targets !== interruptedTargets) this.select(view.selected, view.index);
    return view;
  }

  view() { return this.confirm(this.getTargets()); }

  menu() {
    const window = (targets: readonly DisclosureTarget[], index: number) => {
      const start = Math.max(0, index - 3);
      return targets.slice(start, start + 7);
    };
    // A chooser describes demand. Only the returned order can move the cursor.
    const view = this.confirm(this.getTargets(current => window(current, this.locate(current).view.index)));
    return {...view, items: window(view.targets, view.index)};
  }

  renderMenu(width: number, active: () => boolean) {
    const title = fitStyledCaption("Tool navigation — ↑↓ select · → open/enter · ← close/parent", width);
    const revision = this.revision;
    const current = () => active() && revision === this.revision;
    let view: ReturnType<ToolNavigation["locate"]>["view"] | undefined;
    let items: readonly DisclosureTarget[] = [];
    let candidate: {lines: string[]; ancestry: ReturnType<ToolNavigation["path"]>} | undefined;
    const choose: LabelWindow = targets => {
      view = this.locate(targets).view;
      const start = Math.max(0, view.index - 3);
      return items = targets.slice(start, start + 7);
    };
    choose.current = current;
    choose.prepare = (label, parent) => {
      if (!view || !current()) return;
      const {selected, index, targets} = view;
      const ancestry = this.path(selected, parent);
      const lines = [title];
      for (const target of items) {
        if (!current()) return;
        lines.push(fitStyledCaption((target === selected ? "> " : "  ") + label(target), width));
      }
      lines.push(fitStyledCaption(targets.length
        ? (index + 1) + "/" + targets.length + " · Enter/Space toggle · Esc return" : "No tool rows · Esc return", width));
      candidate = {lines, ancestry};
    };
    const targets = this.getTargets(choose);
    if (targets !== interruptedTargets && current()) {
      // Standalone lists have no attachment batch or candidate layout.
      if (!view) { choose(targets); choose.prepare(target => target.label, target => target.parent); }
      if (candidate && view?.targets === targets && current()) {
        this.index = view.index;
        this.ancestry = candidate.ancestry;
        this.revision++;
        return {lines: candidate.lines, complete: true};
      }
    }
    return {lines: [title], complete: false};
  }

  act(action: NavigationAction): void {
    const original = this.ancestry[0]?.target;
    withCommand(this.getTargets, (current, prepare, interrupted) => {
      const receiver = interrupted && {target: original ?? interrupted.at(-1)};
      this.apply(action, current, (target, value) => prepare(target, value)?.(), receiver);
    });
  }

  private apply(action: NavigationAction, targets: readonly DisclosureTarget[], expand: (target: DisclosureTarget, value: boolean) => void,
    interrupted?: {target: DisclosureTarget | undefined}) {
    const {view: {selected, index}, recovered} = this.locate(targets);
    this.select(selected, index);
    if (!selected) return;
    if (action === "up" || action === "down") {
      const next = Math.max(0, Math.min(targets.length - 1, index + (action === "up" ? -1 : 1)));
      this.select(targets[next], next);
      return;
    }
    // An ancestor or a fallback position can recover the cursor, never
    // inherit the key. A retry also requires the original physical control.
    if (recovered || interrupted && selected !== interrupted.target) return;
    if (action === "toggle") expand(selected, !selected.expanded);
    else if (action === "left") {
      if (selected.expanded) expand(selected, false);
      else if (selected.parent) this.select(selected.parent, -1);
    } else if (!selected.expanded) expand(selected, true);
    else if (selected.kind === "group") {
      const child = targets[index + 1];
      if (child?.parent === selected) this.select(child, index + 1);
    }
  }
}

export function navigationComponent(navigation: ToolNavigation, options: {
  close(): void;
  requestRender(): void;
  menuRendered?(complete: boolean): void;
  current?(): boolean;
  input?(): void;
  isBulkToggle(data: string): boolean;
  toggleAll(): void;
}): Component {
  let rendering = 0, closed = false;
  return {
    render(width) {
      const generation = ++rendering;
      const current = () => !closed && rendering === generation && options.current?.() !== false;
      const {lines, complete} = navigation.renderMenu(width, current);
      if (current()) options.menuRendered?.(complete);
      return lines;
    },
    handleInput(data) {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        closed = true;
        options.close();
        return;
      }
      const bulk = options.isBulkToggle(data);
      const key = matchesKey(data, "enter") || matchesKey(data, "space") ? "toggle"
        : (["up", "down", "left", "right"] as const).find(key => matchesKey(data, key));
      if (!bulk && !key) return;
      options.input?.();
      if (bulk) options.toggleAll();
      else if (key) navigation.act(key);
      options.requestRender();
    },
    invalidate() {},
  };
}
