import type { Component } from "@earendil-works/pi-tui";

interface CleanupFailure { readonly slot: string; readonly error: unknown }
export interface CleanupIncomplete { readonly kind: "cleanup-incomplete"; readonly failures: readonly CleanupFailure[] }
export type CleanupOutcome = { readonly kind: "complete" } | CleanupIncomplete;
export const COMPLETE: CleanupOutcome = { kind: "complete" };

function cleanupOutcome(failures: readonly CleanupFailure[]): CleanupOutcome {
  return failures.length ? { kind: "cleanup-incomplete", failures } : COMPLETE;
}

export function combineCleanup(outcomes: Iterable<CleanupOutcome>): CleanupOutcome {
  const failures: CleanupFailure[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "cleanup-incomplete") for (const failure of outcome.failures) failures.push(failure);
  }
  return cleanupOutcome(failures);
}

export function attemptCleanup(slot: string, action: () => CleanupOutcome | void): CleanupOutcome {
  try { return action() ?? COMPLETE; }
  catch (error) { return cleanupOutcome([{ slot, error }]); }
}

export function reportSafely(report: () => void): void {
  try { report(); } catch { /* A diagnostic cannot interrupt Pi's caller. */ }
}

function sameDescriptor(current: PropertyDescriptor | undefined, expected: PropertyDescriptor): boolean {
  if (!current || current.configurable !== expected.configurable || current.enumerable !== expected.enumerable ||
    ("value" in current) !== ("value" in expected)) return false;
  return "value" in expected ? current.value === expected.value && current.writable === expected.writable
    : current.get === expected.get && current.set === expected.set;
}

export function restoreDescriptor(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else if (!Reflect.deleteProperty(target, key)) throw new TypeError(`Cannot remove presentation property: ${key}`);
}

export function restoreIfOwned(target: object, key: string, expected: PropertyDescriptor, restore: () => void): CleanupOutcome {
  return attemptCleanup(key, () => {
    if (sameDescriptor(Object.getOwnPropertyDescriptor(target, key), expected)) restore();
  });
}

export function propertyDescriptor(target: Component, key: string): PropertyDescriptor | undefined {
  let owner: object | null = target;
  while (owner) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) return descriptor;
    owner = Object.getPrototypeOf(owner);
  }
  return undefined;
}

/** Snapshot before the first patch. A host or another extension can take over any slot later. */
export class NativeMethods {
  private readonly originals?: Map<string, PropertyDescriptor>;
  private readonly installed = new Map<string, PropertyDescriptor>();

  constructor(private readonly component: object, keys: readonly string[], private readonly enumerable = false) {
    for (const key of keys) {
      const own = Object.getOwnPropertyDescriptor(component, key);
      if (own) (this.originals ??= new Map()).set(key, own);
    }
  }

  install(key: string, value: unknown, enumerable = this.enumerable): void {
    const original = this.originals?.get(key);
    const expected = original ? { ...original, value } : { configurable: true, enumerable, writable: true, value };
    this.installed.set(key, expected);
    Object.defineProperty(this.component, key, expected);
  }

  has(key: string): boolean { return this.installed.has(key); }

  owns(key: string): boolean {
    const expected = this.installed.get(key);
    return !!expected && sameDescriptor(Object.getOwnPropertyDescriptor(this.component, key), expected);
  }

  restoreCopy(copy: Component): void {
    // Pi-Bolt copies enumerable own methods, including any wrapper over a pre-existing one.
    for (const [key, hook] of this.installed) {
      if (hook.enumerable && Object.getOwnPropertyDescriptor(copy, key)?.value === hook.value)
        restoreDescriptor(copy, key, this.originals?.get(key));
    }
  }

  release(): CleanupOutcome {
    const outcomes: CleanupOutcome[] = [];
    for (const [key, expected] of this.installed) {
      outcomes.push(restoreIfOwned(this.component, key, expected,
        () => restoreDescriptor(this.component, key, this.originals?.get(key))));
    }
    return combineCleanup(outcomes);
  }
}
