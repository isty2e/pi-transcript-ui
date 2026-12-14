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

it("places linked occurrences among retained blocks without admitting a child result", () => {
  const last = {...image, data: "AQ=="};
  const kept = {...image, data: "Ag=="};
  const trace = {id: "trace", name: "child", nativeCallIds: ["parent/1"], status: "done",
    result: {content: [kept, text("tail")]}, emittedImages: [{contentIndex: 0, imageIndex: 1}, {contentIndex: 2, imageIndex: 0}]};
  const source = {
    details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: false, traces: [trace]},
    content: [image, text("unrelated"), last],
    nestedCalls: {complete: true, calls: [{id: "parent/1", name: "child", status: "ok"}]},
  };
  const saved = readSavedCodeInvocation(source)!;
  const preview = saved.snapshot.previews.get(saved.snapshot.records![0]!)!;
  expect(preview.withEmittedImages).toEqual([text("Saved preview"), last, kept, image, text("tail")]);
  expect(preview.content.filter(block => block.type === "image")).toEqual([kept]);
  expect(saved.deliveredChildren.size).toBe(0);

  trace.emittedImages[1]!.imageIndex = 1;
  expect(readSavedCodeInvocation(source)).toBeUndefined();
});

const parentImages = [image, {...image, data: "AQ=="}, {...image}];
it.each(parentImages.flatMap((_, first) => parentImages.map((_, second) => ({first, second}))))(
  "links child previews by image occurrence, not bytes or trace order ($first, $second)", ({first, second}) => {
    const calls = ["parent/1", "parent/2"].map(id => ({id, name: "child", status: "ok"}));
    const traces = calls.map(({id, name}, index) => ({id: "trace-" + id, name, nativeCallIds: [id], status: "done",
      result: {content: [text(id)]}, emittedImages: [{contentIndex: 1, imageIndex: index === 0 ? first : second}]}));
    const saved = readSavedCodeInvocation({
      details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: false, traces: traces.toReversed()},
      content: parentImages.flatMap(block => [text("script"), block]),
      nestedCalls: {complete: true, calls},
    });
    if (first === second) {
      expect(saved).toBeUndefined();
      return;
    }

    const snapshot = saved?.snapshot;
    expect(snapshot?.records?.map(record => snapshot.previews.get(record)?.withEmittedImages)).toEqual([
      [text("Saved preview"), text("parent/1"), parentImages[first]],
      [text("Saved preview"), text("parent/2"), parentImages[second]],
    ]);
    expect(saved?.deliveredChildren.size).toBe(0);
  });

it.each([
  {shape: "compact", input: "a\x9b31m\u2028b", expected: 'Reported input: "a\\u009b31m\\u2028b"'},
  {shape: "multiline", input: {patch: '*** Begin Patch\r\n+print("a\\nb")\n+\x1b[31m[value truncated]', "note\x7f": ["a\x9b\u2029b"]},
    expected: '│ +print("a\\nb")\n│ +\\u001b[31m[value truncated]\n"note\\u007f": ["a\\u009b\\u2029b"]'},
])("escapes controls throughout a $shape input report without restoring arguments", ({input, expected}) => {
  const saved = readSavedCodeInvocation({
    details: {codeMode: true, cellId: "cell", status: "result", statusPrefix: false, traces: [
      {id: "trace", name: "alias", nativeCallIds: ["parent/1"], status: "done", input}]},
    content: [text("script")],
    nestedCalls: {complete: false, calls: [{id: "parent/1", name: "apply_patch", status: "ok", argumentsBytes: 18000}]},
  })!;
  const preview = saved.snapshot.previews.get(saved.snapshot.records![0]!)!;
  const report = preview.content.map(block => block.text).join("\n");
  expect(report).toContain("Reported as: alias");
  expect(report).toContain(expected);
  expect(preview.retainedRequest).toBeUndefined();
  expect(saved.deliveredChildren.size).toBe(0);
});
