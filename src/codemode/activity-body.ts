import type { ChildStart } from "./activity.ts";
import type { ReportedResult } from "../tool-summary.ts";
import type { Component } from "@earendil-works/pi-tui";
import type { NativeToolAppearance as Appearance } from "../transcript/native-tool.ts";
import type { NativeToolBody } from "../native-tool-body.ts";
import { consumeMouse, type DisclosureTarget } from "../navigation.ts";
import { bindSurface, continueGesture, deliverRoute, detailGuard, directInput, guard, sameRole, SurfaceCapture, targetScope,
  type Dispatch, type Handler, type Route } from "../transcript/pointer/target.ts";

export interface MountedBody extends NativeToolBody {
  readonly usesRequestFallback?: boolean;
  render(width: number, measuring?: boolean): readonly string[];
  refresh?(resume: boolean): boolean;
  setExpanded(value: boolean): void;
  appearance(value: Appearance): void;
}
export interface CompletedBody extends MountedBody {
  readonly needsFallback?: boolean;
  readonly withheld?: boolean;
  suspend(value: boolean): void;
  dispose(): void;
}

export interface CompletedInput {
  readonly start?: ChildStart | undefined;
  readonly report?: ReportedResult | undefined;
  readonly genericOnly?: boolean;
  readonly parameters: unknown;
  readonly name: string;
  readonly id: string;
  readonly args: unknown;
  readonly cwd: string | undefined;
  readonly result: {content?: unknown; details?: unknown; structuredContent?: unknown; isError: boolean; durationMs: number | undefined};
}

export interface BodyAttempt {
  readonly expanded: boolean;
  readonly appearance: Appearance;
  active(): boolean;
  permitted(): boolean;
  blocked(): boolean;
  invalidate(): void;
  fail(): void;
}

const fallback = {selected: "generic", generic: "retained", retained: "text", text: "done"} as const;
type RendererStep = keyof typeof fallback;
export type BodyStep = RendererStep | "done";
export type BodyMounts = Partial<Record<RendererStep, (attempt: BodyAttempt) => MountedBody | undefined>>;

export interface BodyRecovery {
  readonly owned: () => boolean;
  readonly start?: BodyStep;
  readonly previewStart?: () => "text" | "done" | undefined;
  readonly failed?: (next: typeof fallback[RendererStep]) => void;
  readonly handoff?: (step: RendererStep) => boolean;
}

interface ActivityBodyOptions extends BodyRecovery {
  mounts: BodyMounts;
  readonly pointer?: {target: DisclosureTarget; hit(): boolean};
  readonly expanded: boolean;
  readonly appearance: Appearance;
  readonly invalidate: () => void;
}

export function recoverActivityBody(options: ActivityBodyOptions): CompletedBody {
  type Continuation = {route: Route; receiver: Component; displayed(): boolean; click: boolean};
  type Attempt = {step: RendererStep; body?: MountedBody; blocked?: boolean; targets?: WeakMap<Component, Continuation>};
  let expanded = options.expanded, appearance = options.appearance;
  let life: "active" | "suspended" | "disposed" = "active";
  let current: Attempt | undefined, next = options.start ?? "selected";
  let withheld = false;
  const ready = () => life === "active" && options.owned();
  const allowed = (step: RendererStep) => ready() && options.handoff?.(step) !== false;

  function permitted(phase: Parameters<NonNullable<Component["handleMouse"]>>[0]["type"]) {
    if (current?.blocked) return false;
    if (phase !== "press" && phase !== "click") return true;
    const attempt = current;
    if (!attempt || !ready()) return false;
    try { return options.pointer?.hit() !== false && current === attempt && allowed(attempt.step); }
    catch { return false; }
  }

  function reject(attempt: Attempt, redraw: boolean): void {
    if (current !== attempt) return;
    current = undefined;
    next = fallback[attempt.step];
    if (!ready()) return;
    options.failed?.(next);
    if (redraw && attempt.body) options.invalidate();
  }

  function mount(): boolean {
    while (!current && !withheld && ready() && next !== "done") {
      if (next === "retained") {
        next = options.previewStart?.() ?? next;
        if (next === "done") break;
      }
      const step = next, build = options.mounts[step];
      if (!build) { next = fallback[step]; continue; }
      if (!allowed(step)) { withheld = true; return false; }

      const attempt: Attempt = {step};
      current = attempt;
      const active = () => current === attempt && ready();
      // Admission covers the first callback. A refusal on a later Pi callback
      // stops this draw without counting it as a renderer failure.
      let first = true;
      const permit = () => {
        if (!active() || attempt.blocked) return false;
        if (first) { first = false; return true; }
        if (allowed(step)) return active();
        if (current === attempt) {
          withheld = true;
          if (attempt.body) attempt.blocked = true;
          else current = undefined;
        }
        return false;
      };
      try {
        const body = build({expanded, appearance, active, permitted: permit, blocked: () => !!attempt.blocked,
          invalidate: () => { if (active() && attempt.body) options.invalidate(); },
          fail: () => reject(attempt, true)});
        if (body && active()) attempt.body = body;
        else reject(attempt, false);
      } catch {
        reject(attempt, false);
      }
    }
    return ready() && current?.body !== undefined;
  }

  function use<T>(operation: (body: MountedBody) => T, redraw = true): T | undefined {
    const attempt = current;
    if (!ready() || !attempt?.body) return undefined;
    try {
      const value = operation(attempt.body);
      if (current === attempt && ready()) return value;
    } catch {
      reject(attempt, redraw);
    }
    return undefined;
  }

  // Pi uses the receiver for click counts. Only a fresh press can arm it;
  // a capture can receive a release without inheriting the press's click.
  function retain(attempt: Attempt, result: Dispatch, route: Route, origin: Parameters<Handler>[0],
    displayed: () => boolean, click = origin.type === "press"): Dispatch {
    const {component} = result.target;
    const scope = targetScope(route, result.target, origin);
    const previous = click ? attempt.targets?.get(component) : undefined;
    let target: Continuation;
    if (previous?.displayed() && sameRole(previous.route.at(-1)!, scope.at(-1)!, true)) {
      target = previous;
      target.route = scope;
      target.click = true;
    } else {
      const live = () => current === attempt && ready() && displayed();
      const receiver: Component = {render: () => [], invalidate() {}, handleMouse(event) {
        if (!live() || !continueGesture(event.type, target)) return consumeMouse(event);
        const reply = use(() => deliverRoute(event, target.route, {
          live, failed: () => consumeMouse(event), report(error) { throw error; },
          retain: (result, route) => retain(attempt, result, route, event, displayed, false),
        }, target.route));
        return live() ? reply : consumeMouse(event);
      }};
      target = {route: scope, receiver, displayed, click};
      if (click) (attempt.targets ??= new WeakMap()).set(component, target);
    }
    return {...result, ...(result.focus && !result.focusTarget && {focusTarget: component}),
      target: {...result.target, component: target.receiver}};
  }

  const completed: CompletedBody = {
    get usesRequestFallback() { return current?.body?.usesRequestFallback === true; },
    get needsFallback() { return !current && ready(); },
    get withheld() { return withheld; },
    get children() { return use(body => body.children) ?? []; },
    render(width, measuring) {
      withheld = false;
      while (mount()) {
        if (!current || !allowed(current.step)) break;
        const attempt = current, resume = !!attempt.blocked;
        attempt.blocked = false;
        use(body => body.refresh?.(resume), false);
        if (withheld) break;
        if (current !== attempt) continue;
        const lines = use(body => body.render(width, measuring), false);
        if (lines !== undefined) return lines;
      }
      withheld = !ready() || next !== "done";
      return [];
    },
    handleMouse(event) {
      const target = current;
      const displayed = options.pointer && detailGuard(options.pointer.target).current;
      if (displayed ? !displayed() : !permitted(event.type)) return consumeMouse(event);
      let dispatched = false;
      const result = use(body => {
        const handler = body.handleMouse;
        if (!handler) return undefined;
        dispatched = true;
        if (!target || !displayed) return handler.call(body, event);
        const hit = new SurfaceCapture("direct").component(completed, event.width, event.height)(event);
        return directInput(event, hit, () => current === target && ready() && displayed(),
          (result, route) => retain(target, result, route, event, displayed));
      });
      if (current === target && ready()) return result;
      // The handler may have scrolled before failing or losing ownership.
      if (dispatched && event.type === "wheel") return {handled: true};
      return consumeMouse(event);
    },
    invalidate: () => { use(body => body.invalidate()); },
    setExpanded(value) { expanded = value; use(body => body.setExpanded(value)); },
    appearance(value) { appearance = value; use(body => body.appearance(value)); },
    suspend(value) { if (life !== "disposed") life = value ? "suspended" : "active"; },
    dispose() { life = "disposed"; current = undefined; options.mounts = {}; },
  };
  bindSurface(completed, (width, height, capture) => {
    const attempt = current;
    if (!attempt?.body) return () => undefined;
    const inner = guard(capture.component(attempt.body, width, height), () => current === attempt && ready());
    return event => {
      const hit = inner(event);
      return hit && {...hit, roles: hit.roles.map(role => ({
        ...role, path: [attempt, ...role.path],
        failed() { reject(attempt, true); },
        resolve(phase) {
          if (!permitted(phase) || current !== attempt || !ready()) return;
          const invoke = role.resolve(phase);
          if (!invoke) return;
          return local => {
            const result = invoke(local);
            if (current !== attempt || !ready()) return {handled: true};
            return result;
          };
        },
      }))};
    };
  });
  return completed;
}
