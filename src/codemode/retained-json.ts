import { types } from "node:util";

type RetainedJson = string | number | boolean | null | RetainedJson[] | { [key: string]: RetainedJson };
export const RETAINED_CHILD_BYTES = 1024 * 1024;
export interface RetentionBudget { bytes: number }

/** Copy only bounded plain data from Pi tool events. Do not invoke accessors or serialization hooks. */
export function retainJson(value: unknown, budget: RetentionBudget): RetainedJson | undefined {
  let remaining = budget.bytes;
  const charge = (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) throw new RangeError("Child evidence limit");
  };
  const visit = (item: unknown, depth: number): RetainedJson => {
    charge(16);
    if (typeof item === "string") { charge(item.length * 2); return item; }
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
