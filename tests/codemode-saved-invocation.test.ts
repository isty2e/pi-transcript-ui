import { expect, it } from "vitest";
import { confirmsResult, invocationKey, readSavedCodeInvocation } from "../src/codemode/saved-invocation.js";

it("keeps a renderer for a duplicate image report but not an omitted result detail", () => {
  const image = {type: "image", data: "AA==", mimeType: "image/png"};
  const note = "Read image file [image/png]";
  const delivery = {content: [{type: "text", text: note}, image]};
  const observed = (structuredContent: unknown) => ({...delivery, structuredContent});
  expect(confirmsResult(delivery, observed({...image, note}))).toBe(true);
  expect(confirmsResult(delivery, observed({...image, note: "different"}))).toBe(false);
  expect(confirmsResult(delivery, observed({...image, note, extra: "only live"}))).toBe(false);
});

it("ignores undeclared program options only with a declaration and never treats a cell request as a program", () => {
  const args = {code: "run()", dry_run: true};
  const schema = {type: "object", properties: {code: {type: "string"}}, required: ["code"], additionalProperties: true};
  expect(invocationKey(args, schema)).toBe("program:run()");
  expect(invocationKey(args)).toBeUndefined();
  expect(invocationKey({...args, cell_id: "existing"}, schema)).toBeUndefined();
  expect(invocationKey(args, {...schema, required: ["code", "dry_run"]})).toBeUndefined();
});

it("does not link a resume if another omitted control inherits a stop default", () => {
  const args = {cell_id: "cell", terminate: false};
  const schema = {type: "object", required: ["cell_id"], properties: {
    cell_id: {type: "string"}, terminate: {type: "boolean", default: true},
  }};
  expect(invocationKey(args, schema)).toBeDefined();
  expect(invocationKey(args, {...schema, properties: {...schema.properties, future: {$ref: "#/properties/terminate"}}}))
    .toBeUndefined();
});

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

it.each(["lag", "eviction"])("retains calls without inventing results after trace %s", reason => {
  const calls = ["parent/1", "parent/2"].map(id => ({id, name: "bash", status: "ok", arguments: {command: "pwd"}}));
  const retained = {id: "second", name: "bash", status: "done", nativeCallIds: ["parent/2"],
    result: {content: [text("SECOND RESULT")]}};
  const details = {codeMode: true, cellId: "cell", statusPrefix: true, ...(reason === "lag" ?
    {status: "yielded", traces: [{id: "first", name: "bash", status: "running", nativeCallIds: []}, retained]} :
    {status: "result", droppedTraceCount: 1, traces: [retained]})};
  const source = {toolCallId: "parent", details, content: [text("Status.")], nestedCalls: {complete: true, calls}};
  const saved = readSavedCodeInvocation(source)!;
  expect(saved.snapshot.previews.size).toBe(2);
  expect([...saved.deliveredChildren.keys()].map(record => record.id)).toEqual(["parent/2"]);
  expect(readSavedCodeInvocation({...source, nestedCalls: {complete: false, calls}})).toBeUndefined();
  expect(readSavedCodeInvocation({...source, details: {...details, traces: [retained], droppedTraceCount: 0}})).toBeUndefined();
});

it("preserves the reported web alias in a late preview without lending it to a renderer", () => {
  const child = "parent/1", cellId = "cell", input = {search_query: [{q: "weather"}]};
  const pending = {id: "web", name: "web__run", input, status: "running", nativeCallIds: []};
  const trace = {...pending, status: "done", nativeCallIds: [child], result: {content: [text("Forecast")]}};
  const source = {toolCallId: "parent", content: [text("Yielded.")],
    details: {codeMode: true, cellId, status: "yielded", statusPrefix: true, traces: [pending]},
    nestedCalls: {complete: true, calls: [{id: child, name: "web_run", status: "ok", arguments: input}]}};
  const saved = readSavedCodeInvocation(source, new Map([[child, {child, cellId, traceId: pending.id, trace}]]))!;
  expect([...saved.snapshot.previews.values()][0]?.content).toEqual([
    text("Saved preview"), text("Reported as: web__run"), text("Forecast")]);
  expect(saved.deliveredChildren.size).toBe(0);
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
