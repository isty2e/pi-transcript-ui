import { describe, expect, it } from "vitest";
import { GROUP_BARRIER } from "../src/adjacent-runs.js";
import { relatedGroupingRole } from "../src/classify.js";

describe("related grouping", () => {
  it("uses default name lists without inferring an operation", () => {
    for (const toolName of ["read", "grep", "find", "ls"]) expect(relatedGroupingRole({ toolName })).toBe("exploration");
    for (const toolName of ["edit", "write"]) expect(relatedGroupingRole({toolName})).toBe("mutation");
    for (const toolName of ["bash", "powershell", "my-tool"]) {
      expect(relatedGroupingRole({ toolName })).toBe(GROUP_BARRIER);
    }
  });

  it("does not admit invalid tool names even with mutation evidence", () => {
    for (const toolName of [undefined, null, 42, "", "x".repeat(513), {}, []] as const) {
      expect(relatedGroupingRole({ toolName, operation: "write" })).toBe(GROUP_BARRIER);
    }
  });

  it("lets exact-name preferences supersede both default evidence sources", () => {
    const rules = { "my-tool": "read", read: "standalone", bash: "mutation" } as const;
    expect(relatedGroupingRole({ toolName: "my-tool", operation: "write" }, rules)).toBe("exploration");
    expect(relatedGroupingRole({ toolName: "read" }, rules)).toBe(GROUP_BARRIER);
    expect(relatedGroupingRole({ toolName: "bash" }, rules)).toBe("mutation");
    expect(relatedGroupingRole({ toolName: "ls" }, rules)).toBe("exploration");
  });

  it("ignores inherited preferences and leaves the call separate if its own rule cannot be read", () => {
    const inherited: Record<string, "mutation"> = Object.create({ read: "mutation" });
    const unreadable = Object.defineProperty({}, "read", { get() { throw new Error("unreadable"); } });
    expect(relatedGroupingRole({ toolName: "read" }, inherited)).toBe("exploration");
    expect(relatedGroupingRole({ toolName: "read" }, unreadable)).toBe(GROUP_BARRIER);
  });
});
