import type { Component } from "@earendil-works/pi-tui";
import { isRecord } from "./intent.js";

const OWNER = Symbol.for("pi-transcript-ui.transcript-windowing.v1");
const transitions = ["renderEndFirst", "renderWholeDocument"] as const;
type Transition = (this: unknown, ...args: unknown[]) => unknown;
interface WindowingHost extends Record<string, unknown> {
  addDeferredChild: Transition;
  ensureRowsFromEnd: Transition;
  completeNow: Transition;
}

/** Recognize the host's deferred-document protocol without reading its whole-document getter. */
export function hasTranscriptWindowing(value: unknown): value is WindowingHost {
  return isRecord(value) && typeof value.addDeferredChild === "function" &&
    typeof value.ensureRowsFromEnd === "function" && typeof value.completeNow === "function";
}

export interface TranscriptWindowing {
  readonly container: unknown;
  readonly wholeDocument: boolean;
  dispose(): void;
}

export function canReadWholeTranscript(container: unknown, windowing?: TranscriptWindowing): boolean {
  return !hasTranscriptWindowing(container) || windowing?.container === container && windowing?.wholeDocument === true;
}

/** Bolt's mounted array is complete only while its observed view owns a full document. */
export function transcriptRows(value: unknown, windowing?: TranscriptWindowing): Component[] | undefined {
  if (!isRecord(value) || !canReadWholeTranscript(value, windowing)) return undefined;
  const rows: unknown = hasTranscriptWindowing(value) ? value.mountedChildren : value.children;
  return Array.isArray(rows) ? rows as Component[] : undefined;
}

interface ViewChanges {
  beforeWindowing(): void;
  afterTransition(): void;
  onError(error: unknown): void;
}

export function observeTranscriptWindowing(container: unknown, tui: unknown, changes: ViewChanges): TranscriptWindowing | undefined {
  if (!hasTranscriptWindowing(container) || !Object.isExtensible(container) || !("mountedChildren" in container) ||
      !isRecord(tui) || (tui.mode !== "regular" && tui.mode !== "fullscreen")) return undefined;
  const host = container;
  const ownership = Object.getOwnPropertyDescriptor(host, OWNER);
  if (ownership) {
    const previous: unknown = ownership.value;
    if (!isRecord(previous) || previous.protocol !== 1 || previous.active !== false || typeof previous.dispose !== "function")
      return undefined;
    Reflect.apply(previous.dispose, previous, []);
    if (Object.hasOwn(host, OWNER)) return undefined;
  }

  const methods = transitions.map(name => ({
    name, original: container[name], own: Object.getOwnPropertyDescriptor(container, name),
  }));
  if (methods.some(({original, own}) => typeof original !== "function" ||
      own !== undefined && (!own.configurable || !("value" in own)))) return undefined;

  let active = true;
  // The initial TUI mode distinguishes an empty fullscreen window from a full document.
  let whole = tui.mode === "regular" && host.isHoldingBack === false;
  const installed: { name: string; own: PropertyDescriptor | undefined; wrapper: Transition }[] = [];
  const owner = { protocol: 1, container, get active() { return active; }, get wholeDocument() { return active && whole; }, dispose };
  function report(error: unknown): void {
    try { changes.onError(error); } catch { /* Diagnostics cannot change host transitions. */ }
  }
  function dispose(): void {
    active = false;
    whole = false;
    const errors: unknown[] = [];
    for (const {name, own, wrapper} of installed) {
      try {
        if (Object.getOwnPropertyDescriptor(host, name)?.value !== wrapper) continue;
        if (own) Object.defineProperty(host, name, own);
        else if (!Reflect.deleteProperty(host, name)) throw new Error(`Could not restore ${name}`);
      } catch (error) { errors.push(error); }
    }
    if (!errors.length && Object.getOwnPropertyDescriptor(host, OWNER)?.value === owner && !Reflect.deleteProperty(host, OWNER))
      errors.push(new Error("Could not release transcript view observation ownership"));
    if (errors.length) throw new AggregateError(errors, "Transcript view observation cleanup is incomplete");
  }

  try {
    Object.defineProperty(host, OWNER, { configurable: true, value: owner });
    for (const {name, original, own} of methods) {
      const call = original as Transition;
      const wrapper: Transition = function (...args) {
        if (!active || this !== container) return Reflect.apply(call, this, args);

        const wasWhole = whole;
        const toWhole = name === "renderWholeDocument";
        if (wasWhole && !toWhole) {
          try { changes.beforeWindowing(); } catch (error) { report(error); }
        }
        if (!toWhole) whole = false;
        const result = Reflect.apply(call, this, args);
        whole = toWhole && host.isHoldingBack === false;
        if (active && whole !== wasWhole) {
          try { changes.afterTransition(); } catch (error) { report(error); }
        }
        return result;
      };
      installed.push({name, own, wrapper});
      Object.defineProperty(container, name, { ...(own ?? {configurable: true, writable: true}), value: wrapper });
    }
  } catch (error) {
    try { dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Transcript view observation setup is incomplete"); }
    throw error;
  }
  return owner;
}
