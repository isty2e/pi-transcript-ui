import { types } from "node:util";
import { isRecord } from "../intent.ts";

type RetainedJson = string | number | boolean | null | RetainedJson[] | { [key: string]: RetainedJson };
export const RETAINED_CHILD_BYTES = 1024 * 1024;
export interface RetentionBudget { bytes: number }

/** Copy only bounded plain data from Pi tool events. Do not invoke accessors or serialization hooks. */
export function retainJson(value: unknown, budget: RetentionBudget): RetainedJson | undefined {
  return copyJson(value, budget, "retain");
}

/** Inspect a result without retaining it. Bound the structure, but borrow immutable string values. */
export function inspectChildResult(value: unknown): Record<string, RetainedJson> | undefined {
  const copy = copyJson(value, {bytes: RETAINED_CHILD_BYTES}, "inspect");
  return isRecord(copy) ? copy : undefined;
}

function copyJson(value: unknown, budget: RetentionBudget, mode: "retain" | "inspect"): RetainedJson | undefined {
  let remaining = budget.bytes;
  const charge = (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) throw new RangeError("Child evidence limit");
  };
  const visit = (item: unknown, depth: number): RetainedJson => {
    charge(16);
    if (typeof item === "string") {
      if (mode === "retain") charge(item.length * 2);
      return item;
    }
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return item;
    if (depth > 16 || !item || typeof item !== "object" || types.isProxy(item)) throw new TypeError("Non-JSON child evidence");
    if (Array.isArray(item)) {
      charge(item.length * 8);
      return Array.from({length: item.length}, (_, index) => {
        const field = Object.getOwnPropertyDescriptor(item, index);
        if (!field || !("value" in field)) throw new TypeError("Unreadable child evidence");
        return visit(field.value, depth + 1);
      });
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) throw new TypeError("Non-JSON child evidence");
    const fields: [string, RetainedJson][] = [];
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      charge(key.length * 2 + 16);
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (!field || !("value" in field)) throw new TypeError("Unreadable child evidence");
      if (field.value !== undefined) fields.push([key, visit(field.value, depth + 1)]);
    }
    return Object.fromEntries(fields);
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

  request(args: unknown) { return this.copy(args); }
  result(key: Key, result: unknown) { return this.copy(result, key); }

  private copy(value: unknown, resultKey?: Key): Record<string, unknown> | undefined {
    // Validate the entire replacement before discarding anything. Ties keep the earlier reply.
    const limit = Math.max(this.free, this.largest - 1);
    const attempt = {bytes: limit};
    const copy = retainJson(value, attempt);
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
