import { expect, it } from "vitest";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { fileMutationTarget } from "../src/file-mutation.js";
import { GROUP_BARRIER } from "../src/adjacent-runs.js";
import { callDeclaration, interpretToolSummary } from "../src/tool-summary.js";
import { relatedGroupingRole } from "../src/classify.js";
import { displayFor } from "./fixtures/tool-display.js";
import { groupingPolicy } from "../src/grouping-policy.js";
import { defaultSettings } from "../src/settings.js";

const string = { type: "string" };
function object(properties: Record<string, unknown>, required = Object.keys(properties)) { return { type: "object", properties, required }; }
const write = object({ path: string, content: string });

it("recognizes actual native schemas independent of names, never read by its edit name", () => {
  for (const definition of [createEditToolDefinition("/tmp"), createWriteToolDefinition("/tmp")]) {
    const capability = callDeclaration(definition.parameters).mutation;
    expect(capability?.action).toBe(definition.name === "edit" ? "Edit" : "Write");
    for (const toolName of [definition.name, "anything", "mcp__files__replace", "read"]) {
      const {operation} = interpretToolSummary({toolName, parameters: definition.parameters, request: undefined, result: undefined,
        lifecycle: {kind: "native", phase: "unconfirmed"}});
      expect(operation).toBe(definition.name);
      expect(relatedGroupingRole({ toolName, operation })).toBe(toolName === "read" ? "exploration" : "mutation");
    }
  }
  const read = callDeclaration(createReadToolDefinition("/tmp").parameters).mutation;
  expect(read).toBeUndefined();
  expect(relatedGroupingRole({ toolName: "edit" })).toBe("mutation");
  expect(displayFor("edit", { path: "file", edits: [] })).toEqual({ action: "Edit", target: { kind: "path", path: "file" } });
  expect(displayFor("write", { path: "file", content: "new" })).toEqual({ action: "Write", target: { kind: "path", path: "file" } });
});

it.each(["path", "file_path"])("projects bounded write/replacement aliases using %s", (pathKey) => {
  const writeSchema = object({ [pathKey]: string, content: string });
  expect(displayFor("renamed", { [pathKey]: "f", content: "hi" }, writeSchema)).toEqual({ action: "Write", target: { kind: "path", path: "f" } });
  for (const [oldKey, newKey] of [["oldText", "newText"], ["old_string", "new_string"]] as const) {
    for (const array of [true, false]) {
      const fields = { [oldKey]: string, [newKey]: string };
      const schema = object({ [pathKey]: string, ...(array ? { edits: { type: "array", items: object(fields) } } : fields) });
      const cap = callDeclaration(schema).mutation!;
      const pair = { [oldKey]: "before", [newKey]: "after" };
      const args = { [pathKey]: "f", ...(array ? { edits: [pair] } : pair) };
      expect(cap.action).toBe("Edit");
      expect(fileMutationTarget(cap, args)).toBe("f");
      expect(displayFor("external", args, schema)?.action).toBe("Edit");
      expect(fileMutationTarget(cap, { ...args, [pathKey]: 12 })).toBeUndefined();
      expect(fileMutationTarget(cap, { [pathKey]: "f", edits: [{ oldText: 1 }] })).toBe("f");
    }
  }
});

it.each([
  undefined, {}, { type: "object" }, object({ path: string }),
  object({ path: string, content: string }, ["path"]), object({ path: string, content: string }, ["content"]),
  object({ path: string, content: { type: ["string", "null"] } }),
  object({ path: string, file_path: string, content: string }),
  object({ path: string, content: string, oldText: string, newText: string }),
  object({ path: string, edits: { type: "array", items: object({ oldText: string, newText: string }, ["oldText"]) } }),
  object({ path: string, oldText: string, new_string: string }),
  { ...write, $ref: "#/write" }, { ...write, anyOf: [write] }, { ...write, allOf: [write] }, { ...write, oneOf: [write] },
  { ...write, if: write }, { ...write, not: {} },
  object({ path: { type: "string", $ref: "#/path" }, content: string }),
  object({ path: string, content: string, extra: { anyOf: [string] } }),
  object({ path: string, content: string, ...Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i), string])) }),
  Object.create(write), object({ path: Object.create(string), content: string }),
  new Proxy({}, { ownKeys() { throw new Error("opaque"); } }),
])("fails closed on unsupported/ambiguous schema %#", (schema) => { expect(callDeclaration(schema).mutation).toBeUndefined(); });

it("bounds schema depth and reads the path without inspecting replacement bodies", () => {
  let nested: unknown = { type: "object", properties: {} };
  for (let i = 0; i < 6; i++) nested = object({ nested });
  expect(callDeclaration(object({ path: string, content: string, nested })).mutation).toBeUndefined();
  const many = object(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [String(i), string])));
  expect(callDeclaration(object({ path: string, content: string, a: many, b: many, c: many, d: many })).mutation).toBeUndefined();
  const cap = callDeclaration(createEditToolDefinition("/tmp").parameters).mutation!;
  expect(fileMutationTarget(cap, { path: "f", get edits() { throw new Error("not path evidence"); } })).toBe("f");
  expect(fileMutationTarget(cap, new Proxy({}, { get() { throw new Error("opaque args"); } }))).toBeUndefined();
});

it("respects explicit family/standalone preferences without converting them to semantic facts", () => {
  const settings = defaultSettings();
  settings.grouping.mutation = [];
  settings.grouping.exploration.push("external");
  settings.grouping.standalone = ["excluded"];
  const {select: resolve} = groupingPolicy(settings.grouping);
  const role = (toolName: string) => resolve(toolName, "write");
  for (const toolName of ["write", "edit", "excluded"]) expect(role(toolName)).toBe(GROUP_BARRIER);
  expect(role("external")).toBe("exploration");
  expect(role("automatic")).toBe("mutation");
  expect(relatedGroupingRole({ toolName: "other" }, { other: "change" })).toBe("mutation");
  expect(displayFor("other", { path: "f", content: "x" })).toBeNull();
  expect(displayFor("external", { path: "f", content: "x" }, write)?.action).toBe("Write");
});
