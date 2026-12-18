import { matchesKey, type Component, type Container, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { fitStyledCaption } from "./caption-text.ts";

export interface DisclosureTarget {
  readonly kind: "group" | "item";
  readonly selectionKey?: symbol;
  readonly controlEpoch?: number;
  readonly childEpoch?: number;
  readonly label: string;
  readonly expanded: boolean;
  readonly parent?: DisclosureTarget | undefined;
  setExpanded(expanded: boolean): void;
}

export interface DisclosureControls {
  readOrder(): void;
  targets(): readonly DisclosureTarget[];
  requestRender(): void;
  disclose: ReturnType<typeof disclosureMouse>;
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

export function resolveDisclosure(targets: readonly DisclosureTarget[], path: ReturnType<typeof disclosurePath>) {
  const matches = targets.filter(target => (target.selectionKey ?? target) === path[0]);
  const current = matches.length === 1 ? matches[0] : undefined;
  return current && ownsDisclosure(current, path) ? current : undefined;
}

export function disclosureMouse(getTargets: () => readonly DisclosureTarget[], requestRender: () => void) {
  return (event: TuiMouseEvent, pressed: DisclosureTarget) => {
    if (event.button !== "left" || event.type !== "press" && event.type !== "click") return undefined;
    const path = disclosurePath(pressed);

    const activate = () => {
      const current = resolveDisclosure(getTargets(), path);
      if (!current) return;
      current.setExpanded(!current.expanded);
      requestRender();
    };
    if (event.type === "press") return consumeMouse(event, activate);
    activate();
    return { handled: true };
  };
}

/** Selection is local; expansion remains owned by the actual target. */
export class ToolNavigation {
  private selected: DisclosureTarget | undefined;
  constructor(private readonly getTargets: () => readonly DisclosureTarget[]) {}

  view(): { targets: readonly DisclosureTarget[]; selected: DisclosureTarget | undefined; index: number } {
    const targets = this.getTargets();
    if (!this.selected || !targets.includes(this.selected)) {
      let ancestor = this.selected?.parent;
      const visited = new Set<DisclosureTarget>();
      while (ancestor && !targets.includes(ancestor) && !visited.has(ancestor)) {
        visited.add(ancestor); ancestor = ancestor.parent;
      }
      const key = this.selected?.selectionKey;
      const matches = key ? targets.filter(target => target.selectionKey === key) : [];
      const replacement = matches.length === 1 ? matches[0] : undefined;
      this.selected = replacement ?? (ancestor && targets.includes(ancestor) ? ancestor : targets.at(-1));
    }
    return { targets, selected: this.selected, index: this.selected ? targets.indexOf(this.selected) : -1 };
  }

  act(action: "up" | "down" | "left" | "right" | "toggle"): void {
    const { targets, selected, index } = this.view();
    if (!selected) return;
    if (action === "up" || action === "down") {
      this.selected = targets[Math.max(0, Math.min(targets.length - 1, index + (action === "up" ? -1 : 1)))];
    } else if (action === "toggle") selected.setExpanded(!selected.expanded);
    else if (action === "left") {
      if (selected.expanded) selected.setExpanded(false);
      else if (selected.parent) this.selected = selected.parent;
    } else if (!selected.expanded) selected.setExpanded(true);
    else if (selected.kind === "group") {
      this.selected = this.getTargets().find((target) => target.parent === selected) ?? selected;
    }
  }
}

export function navigationComponent(navigation: ToolNavigation, options: {
  close(): void;
  requestRender(): void;
  isBulkToggle(data: string): boolean;
  toggleAll(): void;
}): Component {
  return {
    render(width) {
      const { targets, selected, index } = navigation.view();
      const start = Math.max(0, index - 3);
      const rows = targets.slice(start, start + 7).map((target) => `${target === selected ? "> " : "  "}${target.label}`);
      return ["Tool navigation — ↑↓ select · → open/enter · ← close/parent", ...rows,
        targets.length ? `${index + 1}/${targets.length} · Enter/Space toggle · Esc return` : "No tool rows · Esc return"]
        .map(line => fitStyledCaption(line, width));
    },
    handleInput(data) {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { options.close(); return; }
      if (options.isBulkToggle(data)) options.toggleAll();
      else if (matchesKey(data, "enter") || matchesKey(data, "space")) navigation.act("toggle");
      else for (const key of ["up", "down", "left", "right"] as const) {
        if (matchesKey(data, key)) { navigation.act(key); break; }
      }
      options.requestRender();
    },
    invalidate() {},
  };
}
