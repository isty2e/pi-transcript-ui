import { expect, it } from "vitest";
import { readSavedCodeInvocation } from "../src/codemode/saved-invocation.js";

const text = (value: string) => ({type: "text", text: value});
const image = {type: "image", data: "AA==", mimeType: "image/png"};
const read = (details: Record<string, unknown>, content: unknown[]) =>
  readSavedCodeInvocation({details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: false, ...details}, content});

it.each([
  ["unknown status", {status: "cancelled", statusPrefix: true}, [text("Work cancelled.")]],
  ["missing status flag", {status: "yielded"}, [text("Still running.")]],
  ["missing status text", {status: "terminated", statusPrefix: true}, [text(""), text("Payload")]],
  ["image in the status slot", {status: "terminated", statusPrefix: true}, [image, text("Wrong slot")]],
  ["script error for a yielded cell", {status: "yielded", statusPrefix: true, scriptError: "Error"}, [text("Still running.")]],
  ["empty-result prefix alongside actual output", {statusPrefix: true}, [text("Finished."), text("Nonempty")]],
  ["nested notice lacking its text block", {status: "yielded", statusPrefix: true, nestedFailureSummary: true}, [text("Still running.")]],
  ["nested notice after an image", {nestedFailureSummary: true}, [image, text("Wrong slot")]],
  ["empty delivery without a prefix", {}, [text("")]],
  ["unsupported block", {}, [{type: "resource"}]],
  ["pending delivery", {deliveryPending: true}, [text("Queued.")]],
] satisfies [string, Record<string, unknown>, unknown[]][])("refuses %s", (_case, details, content) => {
  expect(read(details, content)).toBeUndefined();
});

it("admits nested information at the first slot without treating it as a parent failure", () => {
  const content = [text("A child reported a failure."), image, text("   remaining output")];
  const saved = read({nestedFailureSummary: true}, content);
  expect(saved?.snapshot.output?.content).toEqual(content);
  expect(saved?.snapshot.outcome.isError).toBe(false);
});

it("does not admit a reworded receipt whose delivered trace references an unavailable image", () => {
  const source = {
    details: {codeMode: true, cellId: "cell", status: "yielded", statusPrefix: true,
      traces: [{id: "trace", name: "child", nativeCallIds: ["parent/1"], status: "done",
        result: {content: [text("preview")]}, emittedImages: [{contentIndex: 1, imageIndex: 1}]}]},
    content: [text("Cell yielded."), image],
    nestedCalls: {complete: true, calls: [{id: "parent/1", name: "child", status: "ok"}]},
  };
  expect(readSavedCodeInvocation(source)).toBeUndefined();
  const admitted = {...source, details: {...source.details,
    traces: [{...source.details.traces[0]!, emittedImages: [{contentIndex: 1, imageIndex: 0}]}]}};
  const decoded = readSavedCodeInvocation(admitted);
  expect(decoded?.snapshot.output?.content).toEqual(source.content);
  expect(decoded?.deliveredChildren.size).toBe(0);
  expect(decoded?.snapshot.previews.size).toBe(1);
});
