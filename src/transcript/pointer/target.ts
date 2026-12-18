import { Box, Container, MouseRegion, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { disclosurePath, ownsDisclosure, resolveDisclosure, type DisclosureControls, type DisclosureTarget } from "../../navigation.ts";
import type { Offer } from "./compaction.ts";
import { adapters, data, nativeChildren, nativePlacement, placement, ReuseChecks, type Capture } from "./frame.ts";

export type Dispatch = NonNullable<ReturnType<Container["handleMouse"]>>;
export type Handler = NonNullable<Component["handleMouse"]>;
type Key = object | symbol | number | undefined;
interface Notification { readonly component: Component; readonly child: Component; mounted(): boolean }

// A route describes the displayed occurrences, not a decision to call them.
// A child can withdraw its parent while declining the very same event.
export interface Binding {
  readonly path: readonly Key[];
  readonly local: TuiMouseEvent;
  readonly component: Component;
  readonly valid: () => boolean;
  readonly notifications?: readonly Notification[];
}

export interface Participant extends Binding {
  readonly kind?: "disclosure";
  readonly invoke: Handler;
  readonly failed?: () => void;
}

export type Route = readonly Participant[];
export interface Hit {
  readonly roles: Route;
  readonly offer?: Offer;
  readonly stop?: Error;
}
export type Surface = (event: TuiMouseEvent) => Hit | undefined;

function scope(hit: Hit | undefined, wrap: (role: Participant | Offer) => Partial<Binding>): Hit | undefined {
  if (!hit) return;
  const {offer} = hit;
  return {...hit, roles: hit.roles.map(role => ({...role, ...wrap(role)})),
    ...(offer && {offer: {...offer, ...wrap(offer)}})};
}

export function bindSurface(component: Component, capture: Capture) {
  adapters.set(component, capture);
  return () => { if (adapters.get(component) === capture) adapters.delete(component); };
}

export function sameRole(a: Participant, b: Participant, moving = false): boolean {
  const u = a.local, v = b.local;
  return (moving || u.x === v.x && u.y === v.y && u.width === v.width && u.height === v.height) &&
    a.path.length === b.path.length && a.path.every((part, i) => part === b.path[i]);
}

export function guard(surface: Surface, valid: () => boolean, mountedOnly = false): Surface {
  return event => scope(surface(event), role => mountedOnly && role.kind ? {} :
    {valid: () => valid() && role.valid()});
}

export function forward(component: Component, event: TuiMouseEvent, result: ReturnType<Handler>): Dispatch | undefined {
  if (!result) return;
  if ("target" in result) {
    const forwarded = result as Dispatch;
    return forwarded.focus && component.handleInput ? {...forwarded, focusTarget: component} : forwarded;
  }
  if (!result.handled && !result.capture && !result.focus) return;
  return {...result, handled: true, ...(result.focus ? {focusTarget: component} : {}),
    target: {component, originX: event.screenX - event.x, originY: event.screenY - event.y,
      width: event.width, height: event.height}};
}

// Direct dispatch enters the original target, not the document root. Its
// descendants still notify containers up to the edge that encloses that target.
export function notifyClaim(role: Binding, result: Dispatch, scope: Participant | undefined,
    report: (error: unknown) => void, live: () => boolean): Dispatch {
  const stop = scope?.notifications?.[0];
  for (const edge of role.notifications ?? []) {
    if (edge === stop || !live()) break;
    const {component, child} = edge;
    try {
      if (!edge.mounted() || !live()) continue;
      const notify = Reflect.get(component, "onChildMouseHandled");
      if (typeof notify === "function" && live()) notify.call(component, child);
    } catch (error) { report(error); }
    try {
      if (live() && result.focus && component.handleInput && live()) result = {...result, focusTarget: component};
    } catch (error) { report(error); }
  }
  return result;
}

export function leaf(component: Component, handle = component.handleMouse, path: readonly Key[] = [component, handle]): Surface {
  if (!handle) return () => undefined;
  return local => ({roles: [{path, local, component, valid: () => true, invoke: event => handle.call(component, event)}]});
}

export function disclosure(component: Component, target: DisclosureTarget, controls: DisclosureControls,
    expanded = target.expanded): Surface {
  const path = disclosurePath(target), desired = !expanded;
  return local => {
    if (local.button !== "left") return;
    let owner: DisclosureTarget | undefined;
    return {roles: [{component, path, local, kind: "disclosure",
      valid: () => !!(owner = resolveDisclosure(controls.targets(), path)),
      invoke(event) {
        if (event.type === "click" && owner && event.button === "left") {
          if (owner.expanded !== desired) owner.setExpanded(desired);
          controls.requestRender();
        }
        return {handled: true};
      }}]};
  };
}

export function detail(target: DisclosureTarget, inner: Surface, controls?: DisclosureControls): Surface {
  const path = disclosurePath(target), epoch = target.childEpoch;
  return event => scope(inner(event), role => ({path: [...path, epoch, ...role.path],
    valid: () => {
      const current = role.kind === "restore" && controls ? resolveDisclosure(controls.targets(), path) : target;
      return !!current?.expanded && epoch === current.childEpoch && ownsDisclosure(current, path) && role.valid();
    }}));
}

function unavailable(error: unknown): Surface {
  const stop = error instanceof Error ? error : new Error("Unverified mouse layout", {cause: error});
  return () => ({roles: [], stop});
}

interface Interval {
  readonly start: number;
  readonly height: number;
  readonly hit: Surface;
}

export function stack(children: readonly Component[], heights: readonly number[],
  capture: (child: Component, index: number, height: number) => Surface): Surface {
  const ranges: Interval[] = [];
  let start = 0;
  for (let index = 0; index < children.length; index++) {
    const height = heights[index]!;
    if (height > 0) {
      let hit: Surface;
      try { hit = capture(children[index]!, index, height); }
      catch (error) { hit = unavailable(error); }
      ranges.push({start, height, hit});
    }
    start += height;
  }
  return event => {
    let low = 0, high = ranges.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const range = ranges[mid]!;
      if (event.y < range.start) high = mid;
      else if (event.y >= range.start + range.height) low = mid + 1;
      else return range.hit({...event, y: event.y - range.start, height: range.height});
    }
  };
}

function region(capture: SurfaceCapture, component: MouseRegion, width: number, height: number, replacement?: () => Component | undefined): Surface {
  const child = data(component, "child") as Component;
  const onMouse = data(component, "onMouse") as Handler;
  if (!child || typeof onMouse !== "function") return unavailable(new Error("Unreadable mouse region"));
  const current = () => {
    const owner = replacement ? replacement() : component;
    if (owner instanceof MouseRegion && nativePlacement(owner) &&
        (owner === component || data(owner, "child") === child)) return owner;
  };
  const inner = guard(capture.component(child, width, height), () => {
    const owner = current();
    return !!owner && data(owner, "child") === child;
  });
  const key = replacement ? child : component;
  return local => {
    const hit = scope(inner(local), role => ({path: [key, ...role.path]}));
    let receiver: MouseRegion | undefined;
    const parent: Participant = {component, local, path: replacement ? [key] : [key, onMouse],
      valid() {
        receiver = current();
        return !!receiver && (receiver !== component || data(receiver, "onMouse") === onMouse);
      },
      invoke: event => receiver && data(receiver, "onMouse").call(receiver, event)};
    return {...hit, roles: [...(hit?.roles ?? []), parent]};
  };
}

interface Layout {
  width: number;
  children: Component[];
  heights: number[];
  reports?: readonly boolean[];
}

// Pi builds the call first, then the optional result. Some builds reuse
// regions; others recreate both on every update. Remember Pi's actual slots
// before a renderer can replace a region or its callback during layout.
const shellRegions = new WeakMap<Component, readonly {region: Component; child: Component; callback: unknown}[]>();
export function noteShellUpdate(tool: Component) {
  const shell = data(tool, "shell")?.container;
  if (!shell) return;
  shellRegions.delete(shell);
  try {
    const regions = nativeChildren(shell);
    if (regions) shellRegions.set(shell, regions.map(region => ({
      region, child: data(region, "child"), callback: data(region, "onMouse"),
    })));
  } catch { /* An unreadable update cannot authorize a replacement. */ }
}

export function shellChild(shell: Component, index: number, region: Component): Component | undefined {
  const slot = shellRegions.get(shell)?.[index];
  if (slot?.region === region && slot.callback === data(region, "onMouse") && slot.child === data(region, "child"))
    return slot.child;
}

export class SurfaceCapture {
  readonly checks = new ReuseChecks();

  container(component: Component, width: number, options: {
    children?(): readonly Component[];
    capture?(child: Component, index: number, height: number): Surface | undefined;
    shell?: Component | undefined;
    chat?: (owner: Component) => boolean;
  } = {}): Surface {
    const box = component instanceof Box;
    const x: number = box ? Reflect.get(component, "paddingX") : 0;
    const y: number = box ? Reflect.get(component, "paddingY") : 0;
    const innerWidth = box ? Math.max(1, width - 2 * x) : width;
    const frame = Reflect.get(component, "rendered") as Layout | undefined;
    if (frame?.width !== innerWidth || !frame.heights || !frame.children)
      return unavailable(new Error("Missing displayed container layout"));
    this.checks.record(component, frame);
    const children = options.children ?? (() => nativeChildren(component));
    const occurrences = new Set<Component>(), duplicates = new Set<Component>();
    for (const child of frame.children) {
      if (occurrences.has(child)) duplicates.add(child);
      occurrences.add(child);
    }
    const rows = stack(frame.children, frame.heights, (child, index, height) => {
      const shell = component === options.shell && child instanceof MouseRegion &&
        placement(child) === "native";
      const repeated = duplicates.has(child);
      let hint = index;
      const mounted = () => {
        const list = children();
        if (list[hint] === child) return true;
        if (repeated) return false;
        const found = list.indexOf(child);
        if (found < 0 || list.lastIndexOf(child) !== found) return false;
        hint = found;
        return true;
      };
      const inner = shell ? region(this, child, innerWidth, height, () => {
        const now = children()[index];
        if (now === child || !now) return now;
        return shellChild(component, index, now) ? now : undefined;
      }) :
        options.capture?.(child, index, height) ?? (child === options.shell && nativePlacement(child)
          ? this.container(child, innerWidth, {shell: child}) : this.component(child, innerWidth, height));
      const edge = {component, child, mounted};
      return event => scope(inner(event), role => {
        const transferred = options.chat && role.kind;
        const path = transferred ? role.path : [component, repeated || shell ? index : undefined, ...role.path];
        const valid = role.kind === "restore" && options.chat
          ? () => role.valid() && options.chat!(role.restoreOwner())
          : shell || transferred ? role.valid : () => mounted() && role.valid();
        if (box) return {path, valid};
        return {path, valid, notifications: [...(role.notifications ?? []), edge]};
      });
    });
    if (!box) return rows;
    return event => {
      if (event.x < x || event.x >= x + innerWidth || event.y < y || event.y >= event.height - y) return;
      return rows({...event, x: event.x - x, y: event.y - y, width: innerWidth, height: event.height - 2 * y});
    };
  }

  component(component: Component, width: number, height: number): Surface {
    try {
      const capture = adapters.get(component);
      if (capture) return capture(width, height, this);
      const handle = component.handleMouse;
      const kind = placement(component, handle);
      if (kind === "passive") return () => undefined;
      if (kind === "stop") return unavailable(new Error("Cannot dispatch through custom mouse layout"));
      if (kind === "native") {
        if (component instanceof MouseRegion) return region(this, component, width, height);
        return guard(this.container(component, width), () => nativePlacement(component));
      }
      return guard(leaf(component, handle), () => component.handleMouse === handle);
    } catch (error) { return unavailable(error); }
  }
}
