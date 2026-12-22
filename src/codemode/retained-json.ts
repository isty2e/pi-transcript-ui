import { types } from "node:util";
import { isRecord } from "../intent.ts";

type JsonCopy = string | number | boolean | null | undefined | JsonCopy[] | { [key: string]: JsonCopy };
export const RETAINED_CHILD_BYTES = 1024 * 1024;
export interface RetentionBudget { bytes: number }

/** Native children have no saved-exec quota. Copy plain containers without evaluating host accessors. */
export function copyNative(value: unknown): Record<string, unknown> | undefined {
  if (types.isProxy(value) || !isRecord(value)) return undefined;
  const copies = new Map<object, object>();
  const pending: object[] = [];
  function isolate(source: unknown): unknown {
    if (typeof source === "function" || typeof source === "symbol") throw new TypeError("Opaque child data");
    if (!source || typeof source !== "object") return source;
    const known = copies.get(source);
    if (known) return known;
    if (types.isProxy(source)) throw new TypeError("Opaque child data");
    const prototype = Object.getPrototypeOf(source);
    const array = Array.isArray(source);
    if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype)
      throw new TypeError("Opaque child data");
    const copy: object = array ? new Array(source.length) : Object.create(prototype);
    copies.set(source, copy);
    pending.push(source);
    return copy;
  }
  try {
    const root = isolate(value) as Record<string, unknown>;
    for (const source of pending) {
      const copy = copies.get(source)!;
      for (const key of Reflect.ownKeys(source)) {
        if (key === "length" && Array.isArray(source)) continue;
        const field = Object.getOwnPropertyDescriptor(source, key);
        if (!field || !("value" in field)) return undefined;
        Object.defineProperty(copy, key, {value: isolate(field.value), writable: true, enumerable: !!field.enumerable, configurable: true});
      }
    }
    return root;
  } catch { return undefined; }
}

/** Copy only bounded plain data from Pi tool events. Do not invoke accessors or serialization hooks. */
export function retainJson(value: unknown, budget: RetentionBudget): JsonCopy {
  return copyJson(value, budget, "retain");
}

/** Inspect a result without retaining it. Bound the structure, but borrow immutable string values. */
export function inspectChildResult(value: unknown): Record<string, JsonCopy> | undefined {
  const copy = copyJson(value, {bytes: RETAINED_CHILD_BYTES}, "inspect");
  return isRecord(copy) ? copy : undefined;
}

// Only comparisons keep unreadable fields as own undefined entries. Ordinary
// undefined properties are omitted; isError is checked separately from the value.
export function inspectTraceResult(value: unknown) {
  const copy = copyJson(value, {bytes: RETAINED_CHILD_BYTES}, "compare");
  return isRecord(copy) ? copy : undefined;
}

function copyJson(value: unknown, budget: RetentionBudget, mode: "retain" | "inspect" | "compare" | "charge"): JsonCopy {
  let remaining = budget.bytes;
  const charge = (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) throw new RangeError("Child evidence limit");
  };
  const unreadable = () => {
    if (mode === "compare") return undefined;
    throw new TypeError("Unreadable child evidence");
  };
  const visit = (item: unknown, depth: number): JsonCopy => {
    charge(16);
    if (typeof item === "string") {
      if (mode !== "inspect") charge(item.length * 2);
      return item;
    }
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return item;
    if (depth > 16 || !item || typeof item !== "object" || types.isProxy(item)) return unreadable();
    if (Array.isArray(item)) {
      charge(item.length * 8);
      if (Reflect.ownKeys(item).length !== item.length + 1) return unreadable();
      const items = mode === "charge" ? undefined : new Array<JsonCopy>();
      for (let index = 0; index < item.length; index++) {
        const field = Object.getOwnPropertyDescriptor(item, index);
        const value = field?.enumerable && "value" in field ? visit(field.value, depth + 1) : unreadable();
        items?.push(value);
      }
      return items ?? null;
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) return unreadable();
    const fields: [string, JsonCopy][] | undefined = mode === "charge" ? undefined : [];
    for (const key of Reflect.ownKeys(item)) {
      if (typeof key !== "string") throw new TypeError("Non-JSON child evidence");
      if (!depth && mode === "compare" && key === "isError") continue;
      charge(key.length * 2 + 16);
      const field = Object.getOwnPropertyDescriptor(item, key);
      const readable = field?.enumerable && "value" in field;
      if (readable && field.value === undefined) continue;
      const value = readable ? visit(field.value, depth + 1) : unreadable();
      fields?.push([key, value]);
    }
    return fields ? Object.fromEntries(fields) : null;
  };
  try {
    const copy = visit(value, 0);
    budget.bytes = remaining;
    return copy;
  } catch { return undefined; }
}

/** One provisional capture. Only results can give up their space, never request identities. */
export class ChildRetention<Key> {
  private free = RETAINED_CHILD_BYTES;
  private readonly results = new Map<Key, number>();
  private largest = 0;

  constructor(private readonly release: (key: Key) => void) {}

  request(args: unknown) { return this.admit(args); }
  result(key: Key, result: unknown) { return this.admit(result, key); }

  // A native script already owns an exact copy. Only its use as proof for descendants is bounded.
  scope(key: Key, owned: Record<string, unknown>) { return this.admit(owned, key, true); }

  private admit(value: unknown, resultKey?: Key, owned = false): Record<string, unknown> | undefined {
    // Validate the entire replacement before discarding anything. Ties keep the earlier reply.
    const limit = Math.max(this.free, this.largest - 1);
    const attempt = {bytes: limit};
    if (owned && copyJson(value, attempt, "charge") === undefined) return undefined;
    const copy = owned ? value : retainJson(value, attempt);
    if (!isRecord(copy)) return undefined;

    const cost = limit - attempt.bytes;
    if (cost > this.free) {
      for (const [key, size] of this.results) {
        if (size !== this.largest) continue;
        this.release(key);
        this.results.delete(key);
        this.free += size;
        this.largest = Math.max(0, ...this.results.values());
        break;
      }
    }
    this.free -= cost;
    if (resultKey !== undefined) {
      this.results.set(resultKey, cost);
      this.largest = Math.max(this.largest, cost);
    }
    return copy;
  }
}
