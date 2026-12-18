import type { Component } from "@earendil-works/pi-tui";
import type { NativeToolAppearance as Appearance } from "../transcript/native-tool.ts";
import type { NativeToolBody } from "../native-tool-body.ts";
import { consumeMouse } from "../navigation.ts";
import { bindSurface, guard } from "../transcript/pointer/target.ts";

export interface MountedBody extends NativeToolBody {
  setExpanded(value: boolean): void;
  appearance(value: Appearance): void;
}
export interface CompletedBody extends MountedBody {
  readonly degraded?: boolean;
  suspend(value: boolean): void;
  dispose(): void;
}

export interface CompletedInput {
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
  invalidate(): void;
  fail(): void;
}
export type ActivityBodyMount = (attempt: BodyAttempt) => MountedBody | undefined;

interface ActivityBodyOptions {
  readonly mounts: readonly ActivityBodyMount[];
  readonly owned: () => boolean;
  readonly status: () => Component | undefined;
  readonly expanded: boolean;
  readonly appearance: Appearance;
  readonly invalidate: () => void;
  readonly selectionFailed: boolean;
}

export function recoverActivityBody(options: ActivityBodyOptions): CompletedBody {
  type Attempt = { body?: MountedBody };
  let expanded = options.expanded, appearance = options.appearance;
  let life: "active" | "suspended" | "disposed" = "active";
  let current: Attempt | undefined, next = 0;
  let degraded = options.selectionFailed;
  const ready = () => life === "active" && options.owned();

  function reject(attempt: Attempt, redraw: boolean): void {
    if (current !== attempt) return;
    current = undefined;
    degraded = true;
    if (redraw && attempt.body && ready()) options.invalidate();
  }

  function mount(): boolean {
    while (ready() && !current && next < options.mounts.length) {
      const build = options.mounts[next++]!;
      const attempt: Attempt = {};
      current = attempt;
      const active = () => current === attempt && ready();
      try {
        const body = build({ expanded, appearance, active,
          invalidate: () => { if (active() && attempt.body) options.invalidate(); },
          fail: () => reject(attempt, true) });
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

  const status = () => ready() && !current && next === options.mounts.length ? options.status() : undefined;
  mount();
  const completed: CompletedBody = {
    get degraded() { return degraded; },
    get children() {
      const children = use(body => body.children);
      const fallback = status();
      return children ?? (fallback ? [fallback] : []);
    },
    render(width) {
      while (mount()) {
        const lines = use(body => body.render(width), false);
        if (lines !== undefined) return lines;
      }
      return status()?.render(width) ?? [];
    },
    handleMouse(event) {
      const target = current;
      let dispatched = false;
      const result = use(body => {
        const handler = body.handleMouse;
        if (!handler) return undefined;
        dispatched = true;
        return handler.call(body, event);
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
    dispose() { life = "disposed"; current = undefined; },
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
        invoke(local) {
          const result = role.invoke(local);
          if (current !== attempt || !ready()) return {handled: true};
          return result;
        },
      }))};
    };
  });
  return completed;
}
