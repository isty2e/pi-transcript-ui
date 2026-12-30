import { Box, Container, MouseRegion, type Component } from "@earendil-works/pi-tui";
import { boltMessageRendering } from "../../bolt-message-render.ts";
import { propertyDescriptor } from "../hooks.ts";
import type { Surface, SurfaceCapture } from "./target.ts";

// Descent and reuse must agree on which methods establish placement. A
// subclass can inherit recursive mouse dispatch but draw a different grid.
export type Capture = (width: number, height: number, capture: SurfaceCapture) => Surface;
export const adapters = new WeakMap<Component, Capture>();

export function data(object: object, key: string) {
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function method(child: Component, name: string): unknown {
  const descriptor = propertyDescriptor(child, name);
  if (descriptor && !("value" in descriptor)) throw new Error("Unverified input accessor");
  return descriptor?.value;
}

function base(child: Component) {
  if (child instanceof Container) return Container.prototype;
  if (child instanceof Box) return Box.prototype;
  if (child instanceof MouseRegion) return MouseRegion.prototype;
}

// A renderer subclass can have its own unrelated fields. Inspect Pi’s
// container once to identify the layout used by its mouse dispatcher.
function nativeStackField() {
  const container = new Container();
  return (["rendered", "childLines", "mouseLayout"] as const).find(key => Object.hasOwn(container, key));
}
const stackField = nativeStackField();

function savedChild(entry: Component | {component: Component}): Component {
  return stackField === "mouseLayout" ? data(entry, "component") : entry as Component;
}

function storedChildren(child: Component): readonly Component[] | undefined {
  const children = data(child, Object.hasOwn(child, "children") ? "children" : "childList");
  return Array.isArray(children) ? children : undefined;
}

// Prove absence of recipients without asking an unknown layout for positions.
// Pi may use its previous children as well as the current ones.
export function passive(child: Component, visiting = new Set<Component>(), checked = new Set<Component>()): boolean {
  if (checked.has(child)) return true;
  if (adapters.has(child) || visiting.has(child)) return false;
  const handle = method(child, "handleMouse");
  if (handle === undefined) return true;
  const parent = base(child);
  if (!parent || child instanceof MouseRegion || handle !== parent.handleMouse ||
      method(child, "ownChildren") !== Reflect.get(parent, "ownChildren")) return false;
  const list = storedChildren(child);
  const cached = stackField && Object.getOwnPropertyDescriptor(child, stackField);
  if (!list || !cached || !("value" in cached)) return false;
  const saved = cached.value === undefined ? [] : data(cached.value, "children");
  if (!Array.isArray(saved)) return false;
  visiting.add(child);
  try {
    for (const rows of [list, saved]) {
      for (let i = 0; i < rows.length; i++) {
        const entry = data(rows, String(i));
        const item = entry && rows === saved ? savedChild(entry) : entry;
        if (!item || !passive(item, visiting, checked)) return false;
      }
    }
    checked.add(child);
    return true;
  } finally { visiting.delete(child); }
}

const controlMethods = ["handleMouse", "render"];
const liveMethods = ["renderShared", "renderLiveChildren"];
const containerMethods = [...controlMethods, "ownChildren", ...liveMethods];

export function nativePlacement(child: Component) {
  const prototype = base(child);
  if (!prototype) return false;
  const matches = (name: string) => method(child, name) === Reflect.get(prototype, name);
  return controlMethods.every(matches) &&
    (child instanceof MouseRegion || matches("ownChildren") && !!storedChildren(child)) &&
    (!(child instanceof Container) || liveMethods.every(matches));
}

export function placement(child: Component, handle = child.handleMouse) {
  if (adapters.has(child)) return "adapter";
  const prototype = base(child);
  if (!prototype || handle !== prototype.handleMouse) return handle ? "opaque" : "passive";
  if (nativePlacement(child)) return "native";
  return passive(child) ? "passive" : "stop";
}

export function nativeChildren(component: Component): readonly Component[] {
  return Reflect.get(component, Object.hasOwn(component, "children") ? "children" : "childList");
}

interface StackLayout {
  readonly width: number;
  readonly children: readonly Component[];
  readonly heights: readonly number[];
  readonly reports?: readonly boolean[];
}

// Pi can overwrite its private layout in place, including during a later
// measurement. Capture the placements before descending into any adapter.
export function observedStack(component: Component): StackLayout | undefined {
  if (!stackField) return;
  const state = data(component, stackField);
  if (!state) return;
  if (stackField === "mouseLayout") {
    const {width, children} = state as {width: number; children: {component: Component; height: number}[]};
    return {width, children: children.map(savedChild), heights: children.map(entry => entry.height)};
  }
  if (stackField === "childLines") {
    const {width, children, parts} = state as {width: number; children: Component[]; parts: string[][]};
    if (children.length !== parts.length) return;
    return {width, children: children.slice(), heights: parts.map(part => part.length)};
  }
  const {width, children, heights, reports} = state as StackLayout;
  if (!children || !heights || children.length !== heights.length) return;
  return {width, children: children.slice(), heights: heights.slice(), ...(reports && {reports: reports.slice()})};
}

// Pi may skip a reporting subtree on the next composition. A standalone
// measurement can nevertheless have overwritten its private line map.
interface Production { check?: Check }
const renders = new WeakMap<Component, Production>();
export function producingMessage(component: Component) {
  renders.set(component, {});
}

type Check = () => boolean;

// A zero-line subtree can still contain a renderer. Only skip descent for
// a single native body with no mounted or painted children. Pi can rewrite
// either stack in place during measurement, even without a message update.
function emptyBody(message: Component, body: Component, width: number): boolean {
  try {
    if (Object.getPrototypeOf(body) !== Container.prototype || adapters.has(body) ||
        renders.has(body) || containerMethods.some(name => Object.hasOwn(body, name))) return false;
    const outer: StackLayout | undefined = data(message, "rendered");
    const inner: StackLayout | undefined = data(body, "rendered");
    const mounted = storedChildren(message);
    return outer?.width === width && outer.children.length === 1 && outer.children[0] === body &&
      outer.heights.length === 1 && outer.heights[0] === 0 && mounted?.length === 1 && mounted[0] === body &&
      inner?.width === width && inner.children.length === 0 && inner.heights.length === 0 &&
      storedChildren(body)?.length === 0;
  } catch {
    // Let the usual child checks notify Pi about any unreadable binding.
    return false;
  }
}

function watch(child: Component, covered: WeakSet<Component>): Check {
  const handle = child.handleMouse, revision = renders.get(child);
  const kind = placement(child, handle);
  const same = () => child.handleMouse === handle && renders.get(child) === revision && placement(child, handle) === kind;
  if (kind === "native" && child instanceof MouseRegion) {
    const callback = data(child, "onMouse"), inner = data(child, "child");
    const check = binding(inner, covered);
    return () => check() && same() && data(child, "onMouse") === callback && data(child, "child") === inner;
  }
  const transparent = revision || kind === "native";
  const state = transparent && observedStack(child);
  if (state) {
    const {width, children, heights} = state;
    covered.add(child);
    const checks = children.map(member => binding(member, covered));
    const x = Reflect.get(child, "paddingX"), y = Reflect.get(child, "paddingY");
    const body = revision && kind === "adapter" && stackField === "rendered" && children.length === 1 &&
      heights[0] === 0 ? children[0] : undefined;
    const handler = body && emptyBody(child, body, width) && data(Container.prototype, "handleMouse");
    return () => {
      if (body && handler && data(Container.prototype, "handleMouse") === handler && emptyBody(child, body, width))
        return same();
      let intact = true;
      for (const check of checks) if (!check()) intact = false;
      const next = observedStack(child);
      if (!intact || !same() || next?.width !== width || next.children.length !== children.length ||
          Reflect.get(child, "paddingX") !== x || Reflect.get(child, "paddingY") !== y) return false;
      const now = nativeChildren(child);
      return now.length === children.length && children.every((c, i) =>
        now[i] === c && next.children[i] === c && next.heights[i] === heights[i]);
    };
  }
  return same;
}

function binding(child: Component, covered: WeakSet<Component>): Check {
  // A reporting message that Pi skipped still owns the same check. A new
  // render, even one returning identical lines, gets its own production.
  const production = renders.get(child);
  if (production?.check) return production.check;
  let check: Check;
  try { check = watch(child, covered); }
  catch { check = () => false; }
  const verify = () => {
    try { if (check()) return true; }
    catch { /* An unreadable binding cannot justify reuse. */ }
    boltMessageRendering?.notify(child);
    return false;
  };
  if (production) production.check = verify;
  return verify;
}

// A parent with a custom render method may always run, yet skip a reporting
// child inside its own layout. Record those edges where we capture each stack.
export class ReuseChecks {
  private readonly covered = new WeakSet<Component>();
  private checks: Check[] = [];

  record(parent: Component, frame: StackLayout) {
    if (!frame.reports || this.covered.has(parent)) return;
    for (let i = 0; i < frame.children.length; i++) {
      if (frame.reports[i]) this.checks.push(binding(frame.children[i]!, this.covered));
    }
  }

  takeRepair() {
    // A single cached message surface must not retain every sibling's checks.
    const checks = this.checks;
    this.checks = [];
    return () => { for (const check of checks) check(); };
  }
}
