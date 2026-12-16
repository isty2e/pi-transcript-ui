import { expect, it } from "vitest";
import { CodeActivityCapture, readCodeActivity } from "../src/codemode/activity.js";

const chunk = (text: string) => ({type: "text", text});
const call = (id: string, path: string) => ({id, name: "read", status: "ok", arguments: {path}});
const delivery = (calls: {id: string; name: string; status: string; arguments: Record<string, string>}[] = [call("code/1", "old.txt")]) => ({
  content: [chunk("Script completed")], isError: false,
  details: {calls: calls.map(({id, name}) => ({id, name, status: "ok"}))},
  nestedCalls: {complete: true, calls},
});

it("does not lend an observed result to a replacement delivery or a reused call ID", () => {
  const source = delivery();
  const capture = new CodeActivityCapture("code");
  capture.start("code", "code/1", "read", {path: "old.txt"}, "/fixture");
  capture.end("code", "code/1", "read", {content: [chunk("old result")]}, false);
  capture.finish(source, false);
  capture.publish(source);

  const read = (result: typeof source) => readCodeActivity("code", true, result, capture)?.publication?.rows;
  expect(read(source)?.[0]?.input?.result.content).toEqual([chunk("old result")]);
  const replaced = {...source, nestedCalls: {...source.nestedCalls}};
  expect(read(replaced)?.[0]?.record.name).toBe("read");
  expect(read(replaced)?.[0]?.input).toBeUndefined();

  capture.revoke();
  const reused = read(delivery([call("code/1", "new.txt")]));
  expect(reused?.[0]?.args).toEqual({path: "new.txt"});
  expect(reused?.[0]?.input).toBeUndefined();
});

it.each([
  {scenario: "a smaller reply displaces the large one",
    details: [{}, {data: "x".repeat(520_000)}, {data: "y".repeat(9_000)}], kept: ["first", undefined, "last"]},
  {scenario: "larger and unreadable replies cannot displace a usable one",
    details: [{data: "x".repeat(350_000)}, {data: "y".repeat(400_000)}, {data: "z".repeat(200_000), invalid: NaN}],
    kept: ["first", undefined, undefined]},
])("keeps flat activity in order under pressure: $scenario", ({details, kept}) => {
  const calls = ["first", "middle", "last"].map((path, i) => call("code/" + (i + 1), path));
  const source = delivery(calls);
  const capture = new CodeActivityCapture("code");
  for (const child of calls) capture.start("code", child.id, child.name, child.arguments, "/fixture");
  for (const [i, child] of calls.entries()) {
    const result = {content: [chunk(child.arguments.path)], details: details[i]};
    capture.end("code", child.id, child.name, result, false);
  }
  capture.finish(source, false);
  capture.publish(source);

  const rows = readCodeActivity("code", true, source, capture)?.publication?.rows;
  expect(rows?.map(row => row.record.id)).toEqual(calls.map(child => child.id));
  expect(rows?.map(row => row.input?.result.content)).toEqual(kept.map(label => label && [chunk(label)]));
});

it("requires known membership and keeps recorded order when only arguments were omitted", () => {
  const source = delivery([call("code/1", "first.txt"), call("code/2", "second.txt")]);
  const incomplete = {...source,
    nestedCalls: {complete: false, calls: [{id: "code/1", name: "read", status: "ok", argumentsBytes: 9000}, source.nestedCalls.calls[1]]}};
  const activity = readCodeActivity("code", true, incomplete, undefined)?.publication;
  expect(activity?.rows.map(row => row.record.id)).toEqual(["code/1", "code/2"]);

  expect(readCodeActivity("code", true, {...incomplete, nestedCalls: {...incomplete.nestedCalls, calls: incomplete.nestedCalls.calls.slice(0, 1)}},
    undefined)).toBeUndefined();
  expect(readCodeActivity("code", true, {...source, details: {...source.details, deliveryPending: true}}, undefined)).toBeUndefined();
});

it("projects the same recorded native call sequence when only the root outcome changes", () => {
  const source = delivery([call("code/1", "first.txt"), call("code/2", "second.txt")]);
  const success = readCodeActivity("code", true, source, undefined)?.publication;
  const failure = readCodeActivity("code", true, {...source, isError: true}, undefined)?.publication;

  expect(failure?.rows.map(row => row.record.id)).toEqual(["code/1", "code/2"]);
  expect(failure?.rows).toEqual(success?.rows);
  expect(failure?.outcome.isError).toBe(true);
  expect(success?.outcome.isError).toBe(false);
});

it("keeps deep witnessed activity without exposing output omitted by an enclosing delivery", () => {
  const middleCall = {id: "code/1", name: "exec", status: "ok", arguments: {code: "middle"}};
  const deepCall = {id: "code/1/1", name: "exec", status: "ok", arguments: {code: "deep"}};
  const leaf = call("code/1/1/1", "leaf.txt");
  const leafResult = {content: [chunk("leaf output")]};
  const exec = (cellId: string, child: typeof middleCall | typeof leaf, result: {content: unknown}, error?: string) => ({
    content: [chunk(error ?? cellId)],
    details: {codeMode: true, status: "result", cellId, statusPrefix: error !== undefined,
      ...(error === undefined ? {} : {scriptError: error}),
      traces: [{id: child.id, name: child.name, status: "done", nativeCallIds: [child.id], result}]},
  });
  const deep = exec("deep", leaf, leafResult, "omitted failure details");
  const middle = exec("middle", deepCall, deep);
  const source = {...exec("root", middleCall, {content: [chunk("limited delivery")]}),
    nestedCalls: {complete: true, calls: [middleCall, deepCall, leaf]}};
  const capture = new CodeActivityCapture("code");
  capture.start("code", middleCall.id, middleCall.name, middleCall.arguments, "/fixture");
  capture.start(middleCall.id, deepCall.id, deepCall.name, deepCall.arguments, "/fixture");
  capture.start(deepCall.id, leaf.id, leaf.name, leaf.arguments, "/fixture");
  capture.end(deepCall.id, leaf.id, leaf.name, leafResult, false);
  capture.end(middleCall.id, deepCall.id, deepCall.name, deep, false);
  capture.end("code", middleCall.id, middleCall.name, middle, false);
  capture.finish(source, false);
  capture.publish(source);

  const live = readCodeActivity("code", false, source, capture)?.publication;
  expect(live?.rows.map(row => row.record.id)).toEqual([leaf.id]);
  expect(live?.scripts.find(script => script.id === deepCall.id)?.failure).toEqual({output: undefined, error: undefined});
  expect(live?.rows[0]?.preview).toBeUndefined();

  const saved = readCodeActivity("code", false, {...exec("root", middleCall, middle), nestedCalls: source.nestedCalls}, undefined)?.publication;
  expect(saved?.rows.map(row => row.record.id)).toEqual([leaf.id]);
  expect(saved?.scripts.find(script => script.id === deepCall.id)?.failure?.output?.content).toEqual(deep.content);
  expect(saved?.rows[0]?.preview?.content).toContainEqual(leafResult.content[0]);
});

it("does not promote a nested wait through a contradictory declaration or a provisional witness", () => {
  const args = {cell_id: "c", terminate: null};
  const wait = {id: "code/1", name: "resume_cell", status: "ok", arguments: args, durationMs: 2100};
  const leaf = call("code/1/1", "leaf.txt");
  const leafResult = {content: [chunk("leaf output")]};
  const result = {content: [chunk("wait")], details: {codeMode: true, cellId: "c", status: "result", statusPrefix: false,
    traces: [{id: "t", name: leaf.name, status: "done", nativeCallIds: [leaf.id], result: leafResult}]}};
  const source = {content: [chunk("outer")], details: {...result.details, cellId: "outer",
    traces: [{id: "w", name: wait.name, status: "done", nativeCallIds: [wait.id], result}]},
    nestedCalls: {complete: true, calls: [wait, leaf]}};
  const schema = (nullable: boolean) => ({type: "object", required: ["cell_id", "terminate"],
    properties: {cell_id: {type: "string"}, terminate: {type: nullable ? ["null", "boolean"] : "boolean"}}});
  const capture = (nullable: boolean) => {
    const live = new CodeActivityCapture("code");
    live.start("code", wait.id, wait.name, args, "/fixture", schema(nullable));
    live.start(wait.id, leaf.id, leaf.name, leaf.arguments, "/fixture");
    live.end(wait.id, leaf.id, leaf.name, leafResult, false);
    live.end("code", wait.id, wait.name, result, false);
    live.finish(source, false);
    live.publish(source);
    return live;
  };
  const rows = (nullable: boolean, live?: CodeActivityCapture, terminate: boolean | null = null) =>
    readCodeActivity("code", false, terminate === null ? source : {...source, nestedCalls: {complete: true, calls: [
      {...wait, arguments: {...args, terminate}}, leaf,
    ]}}, live, {key: "program:outer", declarations: new Map([[wait.name, schema(nullable)]])})
      ?.publication?.rows;
  const expanded = [{record: {id: leaf.id}}];
  const retained = [{record: {id: wait.id, status: "ok", durationMs: 2100}, code: undefined, groupingBoundary: true}];
  expect(rows(true)).toMatchObject(expanded);
  expect(rows(false)).toMatchObject(retained);
  expect(rows(true, capture(true))).toMatchObject(expanded);
  expect(rows(true, undefined, true)).toMatchObject([{record: {id: wait.id, status: "ok", durationMs: 2100},
    code: {identified: false, activity: {receipt: "Requested stop"}}}]);
  for (const denied of [rows(false, capture(true)), rows(true, capture(false))]) {
    expect(denied).toMatchObject(retained);
    expect(denied?.[0]?.input?.result.content).toEqual(result.content);
  }
});

it("keeps a live veto when neither the recorder nor the capture retained the cell request", () => {
  const live = new CodeActivityCapture("p");
  const id = "p/1", name = "resume_cell";
  live.start("p", id, name, {cell_id: "c", future: "x".repeat(600_000)}, "/fixture");
  const body = {content: [chunk("OK")], details: {codeMode: true, cellId: "c", status: "result", statusPrefix: true, traces: []}};
  live.end("p", id, name, body, false);
  const message = {...body, details: {...body.details, cellId: "outer",
    traces: [{id: "t", name, status: "done", nativeCallIds: [id], result: body}]},
    nestedCalls: {complete: false, calls: [{id, name, status: "ok", argumentsBytes: 600_000}]}};
  live.finish(message, false);
  live.publish(message);

  expect(readCodeActivity("p", false, message, live, {key: "program:outer"})?.publication?.rows)
    .toMatchObject([{record: {id, status: "ok"}, code: undefined, input: undefined}]);
});

it("does not assume that a saved ordinary call accepting code was an exec cell", () => {
  const source = delivery([
    {...call("code/1", "first.txt"), name: "python", arguments: {path: "first.txt", code: "print(1)"}},
    {...call("code/2", "second.txt"), name: "exec", arguments: {path: "second.txt", code: "text(1)"}},
  ]);
  expect(readCodeActivity("code", true, source, undefined)?.publication?.rows).toMatchObject([
    {record: {name: "python", status: "ok"}, groupingBoundary: false},
    {record: {name: "exec", status: "running"}, groupingBoundary: false},
  ]);
});
