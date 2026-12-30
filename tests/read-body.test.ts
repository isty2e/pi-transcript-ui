import { expect, it } from "vitest";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { callDeclaration } from "../src/tool-summary.js";
import { captureResult } from "../src/transcript/calls.js";
import { measuredRead } from "./fixtures/tool-display.js";

const schema = createReadToolDefinition("/tmp").parameters;
const args = { path: "a" };
const result = (text: string) => ({ isError: false, content: [{ type: "text", text }] });

it("recognizes only the bounded complete native-compatible read schema", () => {
  expect(measuredRead(schema, args, result("first\nsecond"))?.lines).toBe(2);
  for (const parameters of [undefined, {}, { type: "object" },
    { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    { ...schema, required: [] }, { ...schema, required: ["path", "limit"] },
    { ...schema, properties: Object.assign(Object.create(schema.properties), { a: { type: "string" }, b: { type: "number" }, c: { type: "number" } }) },
    { ...schema, properties: { ...schema.properties, limit: { type: "string" } } },
    { ...schema, properties: { ...schema.properties, content: { type: "string" } } },
    { ...schema, allOf: [] }, { ...schema, $ref: "elsewhere" },
    { ...schema, properties: { ...schema.properties, path: { type: ["string", "null"] } } },
    new Proxy({}, { get() { throw new Error("opaque"); } }),
    new Proxy(schema, { ownKeys() { throw new Error("cannot inspect keys"); } }),
    { ...schema, properties: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i), { type: "string" }])) },
  ]) expect(callDeclaration(parameters).read).toBeUndefined();
});

it("rejects unknown/nontext/failed/pending bodies and malformed or missing evidence instead of fabricating zero", () => {
  for (const output of [undefined, {}, { isError: false, content: [] }, { isError: false, content: [{ text: "a" }] },
    { isError: false, content: [{ type: "image", text: "not body" }] },
    { isError: false, content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
    { ...result("a"), get isError(): never { throw new Error("unreadable verdict"); } },
    { ...result("a"), isError: true }, result("Read image file [image/png]\nDecode failed"),
    { ...result("a"), details: { truncation: null } },
    { ...result("a"), details: { truncation: { outputLines: 0 } } },
    result("a\n\n[Showing lines 1-1 of 99. Use offset=2 to continue.]"),
  ]) expect(measuredRead(schema, args, output && captureResult(output))).toBeUndefined();
  expect(measuredRead(schema, args, result(""))).toEqual({ lines: 0, source: "body" });
  expect(measuredRead(undefined, args, result("a"))).toEqual({ lines: 1, source: "body" });
  expect(measuredRead(schema, args, result("a"), true)).toBeUndefined();
  expect(measuredRead(schema, { path: 42 }, result("a"))).toBeUndefined();
  expect(measuredRead(schema, { ...args, limit: 1 }, result("a\n\n[9 more lines in file. Use offset=99 to continue.]"))).toBeUndefined();
  expect(measuredRead(schema, { ...args, limit: 1 }, result("a\nb"))).toBeUndefined();
});

it("uses metadata for a final selected blank line, invalidates changed metadata, and rejects contradictory output", () => {
  const truncation = { content: "a\n", outputLines: 2, outputBytes: 2, totalLines: 10, firstLineExceedsLimit: false, truncated: true, truncatedBy: "lines" };
  const output = { ...result("a\n\n\n[Showing lines 1-2 of 10. Use offset=3 to continue.]"), details: { truncation } };
  expect(measuredRead(schema, args, output)).toEqual({ lines: 2, source: "truncation" });
  expect(measuredRead(schema, { ...args, limit: 1 }, output)).toBeUndefined();
  for (const update of [{ outputLines: -1 }, { outputLines: 1 }, { outputLines: 2.5 }, { outputLines: Infinity }, { outputBytes: 50 }, { content: "other" }, { totalLines: 1 }, { truncatedBy: "bytes" }, { firstLineExceedsLimit: true }]) {
    expect(measuredRead(schema, args, { ...output, details: { truncation: { ...truncation, ...update } } })).toBeUndefined();
  }
  truncation.outputLines = 1;
  expect(measuredRead(schema, args, output)).toBeUndefined();
  expect(measuredRead(schema, args, { ...result(""), details: { truncation: { content: "", outputLines: 0, outputBytes: 0, totalLines: 0, firstLineExceedsLimit: false, truncated: false } } })).toEqual({ lines: 0, source: "truncation" });
});

it("does not count a missing first-line-too-large notice with a newline path as body text", () => {
  const output = result("[Line 1 is 50.1KB, exceeds 50.0KB limit. Use bash: sed -n '1p' path\nname | head -c 51200]");
  expect(measuredRead(schema, { path: "path\nname" }, output)).toBeUndefined();
  const metadata = { content: "", outputLines: 0, outputBytes: 0, totalLines: 1, firstLineExceedsLimit: true, truncated: true, truncatedBy: "bytes" };
  expect(measuredRead(schema, { path: "path\nname" }, { ...output, details: { truncation: metadata } })?.lines).toBe(0);
  expect(measuredRead(schema, { path: "path\nname", offset: 2 }, { ...output, details: { truncation: metadata } })).toBeUndefined();
});
