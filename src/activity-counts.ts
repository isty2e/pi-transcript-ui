import type { ToolDisplay } from "./display.js";

export type ToolActivity = Exclude<ToolDisplay["action"], "Use shell session">;
export interface ActivityCounts {
  readonly total: number;
  readonly kinds: ReadonlyMap<ToolActivity | undefined, number>;
}

const units = {
  Read: ["read", "reads"],
  Search: ["search", "searches"],
  Find: ["file search", "file searches"],
  List: ["listing", "listings"],
  Write: ["write", "writes"],
  Edit: ["edit", "edits"],
  Patch: ["patch", "patches"],
  Run: ["command", "commands"],
  "Check output": ["output check", "output checks"],
  "Send input": ["input submission", "input submissions"],
  Code: ["script", "scripts"],
} satisfies Record<ToolActivity, readonly [string, string]>;

export function quantity(count: number, singular: string, plural = singular + "s"): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function countActivities(activities: Iterable<ToolActivity | undefined>): ActivityCounts {
  const kinds = new Map<ToolActivity | undefined, number>();
  let total = 0;
  for (const kind of activities) {
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    total++;
  }
  return {total, kinds};
}

export function activityBreakdown({total, kinds}: ActivityCounts, fallback = "tool call"): string {
  const labels: string[] = [];
  for (const [kind, count] of kinds) if (kind !== undefined) labels.push(quantity(count, ...units[kind]));

  const unknown = kinds.get(undefined);
  if (!labels.length) return quantity(total, fallback);
  if (unknown) labels.push(quantity(unknown, `other ${fallback}`));
  return labels.join(", ");
}
