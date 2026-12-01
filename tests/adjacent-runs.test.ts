import { expect, it } from "vitest";
import { adjacentRuns, GROUP_BARRIER, GROUP_BRIDGE, type GroupingRole } from "../src/adjacent-runs.js";

it("partitions local runs by key and crosses only transparent boundaries", () => {
  const entries = new Map<string, GroupingRole<"exploration" | "mutation">>([
    ["intro", GROUP_BRIDGE], ["a", "exploration"], ["empty assistant", GROUP_BRIDGE], ["b", "exploration"],
    ["c", "mutation"], ["native notice", GROUP_BARRIER], ["d", "mutation"], ["e", "mutation"],
    ["excluded tool", GROUP_BARRIER], ["f", "mutation"], ["trailing bridge", GROUP_BRIDGE],
  ]);
  const runs = [...adjacentRuns(entries.keys(), label => entries.get(label)!)];
  expect(runs).toEqual([
    { key: "exploration", members: ["a", "b"] },
    { key: "mutation", members: ["c"] },
    { key: "mutation", members: ["d", "e"] },
    { key: "mutation", members: ["f"] },
  ]);
});
