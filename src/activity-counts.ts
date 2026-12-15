import type { ToolDisplay } from "./display.ts";

export type ToolActivity = Exclude<ToolDisplay["action"], "Use shell session">;
export type CaptionActivity = Exclude<ToolActivity, "Patch">;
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
  Edit: ["edit call", "edit calls"],
  Run: ["command", "commands"],
  "Check output": ["output check", "output checks"],
  "Send input": ["input submission", "input submissions"],
  "Request stop": ["stop request", "stop requests"],
  "Browse web": ["web request", "web requests"],
  Code: ["script", "scripts"],
} satisfies Record<CaptionActivity, readonly [string, string]>;

export function captionActivity(activity: ToolActivity): CaptionActivity {
  return activity === "Patch" ? "Edit" : activity;
}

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
  const displayed = new Map<CaptionActivity, number>();
  for (const [kind, count] of kinds) {
    if (kind === undefined) continue;
    const label = captionActivity(kind);
    displayed.set(label, (displayed.get(label) ?? 0) + count);
  }

  const labels: string[] = [];
  for (const [kind, count] of displayed) labels.push(quantity(count, ...units[kind]));

  const unknown = kinds.get(undefined);
  if (!labels.length) return quantity(total, fallback);
  if (unknown) labels.push(quantity(unknown, `other ${fallback}`));
  return labels.join(", ");
}
