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
  const list = data(child, Object.hasOwn(child, "children") ? "children" : "childList");
  const cached = Object.getOwnPropertyDescriptor(child, "rendered");
  if (!Array.isArray(list) || !cached || !("value" in cached)) return false;
  const saved = cached.value === undefined ? [] : data(cached.value, "children");
  if (!Array.isArray(saved)) return false;
  visiting.add(child);
  try {
    for (const rows of [list, saved]) {
      for (let i = 0; i < rows.length; i++) {
        const item = data(rows, String(i));
        if (!item || !passive(item, visiting, checked)) return false;
      }
    }
    checked.add(child);
    return true;
  } finally { visiting.delete(child); }
}

export function nativePlacement(child: Component) {
  const prototype = base(child);
  return !!prototype && method(child, "handleMouse") === prototype.handleMouse &&
    method(child, "render") === prototype.render &&
    (child instanceof MouseRegion || method(child, "ownChildren") === Reflect.get(prototype, "ownChildren") &&
      Array.isArray(data(child, Object.hasOwn(child, "children") ? "children" : "childList"))) &&
    (!(child instanceof Container) || ["renderShared", "renderLiveChildren"].every(name =>
      method(child, name) === Reflect.get(prototype, name)));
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

// Pi may skip a reporting subtree on the next composition. A standalone
// measurement can nevertheless have overwritten its private line map.
interface Production { check?: Check }
const renders = new WeakMap<Component, Production>();
export function producingMessage(component: Component) {
  renders.set(component, {});
}

type Check = () => boolean;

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
  const state = transparent && Reflect.get(child, "rendered");
  if (state) {
    const width = state.width, children: Component[] = state.children.slice(), heights: number[] = state.heights.slice();
    covered.add(child);
    const checks = children.map(member => binding(member, covered));
    const x = Reflect.get(child, "paddingX"), y = Reflect.get(child, "paddingY");
    return () => {
      let intact = true;
      for (const check of checks) if (!check()) intact = false;
      if (!intact || !same() ||
          Reflect.get(child, "rendered") !== state || state.width !== width ||
          Reflect.get(child, "paddingX") !== x || Reflect.get(child, "paddingY") !== y) return false;
      const now = nativeChildren(child);
      return now.length === children.length && children.every((c, i) =>
        now[i] === c && state.children[i] === c && state.heights[i] === heights[i]);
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

  record(parent: Component, frame: {children: Component[]; reports?: readonly boolean[]}) {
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
