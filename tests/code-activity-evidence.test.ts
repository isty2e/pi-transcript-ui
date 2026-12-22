import { expect, it, vi } from "vitest";
import * as savedDeliveries from "../src/codemode/saved-invocation.js";
import { NO_DECLARATIONS } from "../src/tool-declarations.ts";
import { interpretToolSummary, summaryActivity } from "../src/tool-summary.ts";
import { CodeActivityCapture, projectActivity, readSavedActivity, readSavedRoot } from "../src/codemode/activity.js";

function readCodeActivity(id: string, native: boolean, source: Record<string, unknown>, capture?: CodeActivityCapture,
  context: Omit<Parameters<typeof projectActivity>[3], "inventory" | "witnesses"> & {commit?: boolean} = {declarations: NO_DECLARATIONS}) {
  const inventory = savedDeliveries.readRecordedInventory(source.nestedCalls);
  const witnesses = inventory && capture?.reconcileRequests(source, inventory, {
    stage: context.commit === false ? undefined : write => write(),
  });
  return projectActivity(id, native, source, {...context, inventory, witnesses});
}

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

it("keeps the recorded membership but rejects an unexplained missing request before first paint", () => {
  const child = call("code/1", "a");
  const inventory: {complete: boolean; calls: unknown[]} = {complete: true, calls: [child]};
  const source = {...delivery([child]), nestedCalls: inventory};
  const capture = new CodeActivityCapture("code");
  capture.start("code", child.id, child.name, child.arguments, "/fixture");
  capture.end("code", child.id, child.name, {content: [chunk("body")]}, false);
  capture.finish(source, false);
  capture.publish(source);

  inventory.calls = [{id: child.id, name: child.name, status: child.status}];
  const row = () => readCodeActivity("code", true, source, capture)?.publication?.rows[0];
  expect(row()).toMatchObject({record: {id: child.id}, input: undefined});
  inventory.calls = [child];
  expect(row()?.input).toBeUndefined();
});

it("does not commit a request correction seen only in a height check, but retires an actual withdrawal", () => {
  const original = call("code/1", "a.txt");
  const inventory: {complete: boolean; calls: unknown[]} = {complete: true, calls: [original]};
  const source = {...delivery([original]), nestedCalls: inventory};
  const capture = new CodeActivityCapture("code");
  capture.start("code", original.id, original.name, original.arguments, "/fixture");
  capture.end("code", original.id, original.name, {content: [chunk("result")]}, false);
  capture.finish(source, false);
  capture.publish(source);
  const read = (commit: boolean) => readCodeActivity("code", true, source, capture,
    {commit, declarations: NO_DECLARATIONS})?.publication?.rows[0]?.input;
  inventory.calls = [call("code/1", "b.txt")];
  expect(read(false)).toBeUndefined();
  inventory.calls = [original];
  expect(read(true)?.result.content).toEqual([chunk("result")]);
  inventory.calls = [{id: original.id, name: original.name, status: original.status}];
  expect(read(false)).toBeUndefined();
  inventory.calls = [original];
  expect(read(true)).toBeUndefined();
});

it("interprets an inner execution at delivery without decoding the captured result on later draws", () => {
  const decode = vi.spyOn(savedDeliveries, "readExecDelivery");
  const mid = {id: "code/1", name: "exec", status: "ok", arguments: {code: "middle"}};
  const leaf = call("code/1/1", "inner.txt"), result = {content: [chunk("inner")]};
  const capture = new CodeActivityCapture("code");
  capture.start("code", mid.id, mid.name, mid.arguments, "/fixture");
  capture.start(mid.id, leaf.id, leaf.name, leaf.arguments, "/fixture");
  capture.end(mid.id, leaf.id, leaf.name, result, false);
  capture.end("code", mid.id, mid.name, {content: [chunk("middle")],
    details: {codeMode: true, status: "result", statusPrefix: false, cellId: "middle", traces: [
      {id: "t", name: leaf.name, status: "done", nativeCallIds: [leaf.id], result},
    ]}}, false);
  expect(decode).toHaveBeenCalledOnce();
  const source = {...delivery([mid]), nestedCalls: {complete: true, calls: [mid, leaf]}};
  capture.finish(source, false);
  capture.publish(source);
  for (const commit of [true, false, true]) {
    const current = readCodeActivity("code", true, source, capture, {commit, declarations: NO_DECLARATIONS});
    expect(current?.publication?.rows[0]?.input?.result.content).toEqual(result.content);
  }
  expect(decode).toHaveBeenCalledOnce();
  decode.mockRestore();
});

it("distinguishes a nested size omission from withdrawal when identical arguments return", () => {
  const mid = {id: "code/1", name: "exec", status: "ok", arguments: {code: "middle"}};
  const first = call("code/1/1", "first.txt"), second = call("code/1/2", "second.txt");
  const leaves = [first, second];
  const source = delivery([mid]);
  const capture = new CodeActivityCapture("code", () => undefined);
  capture.start("code", mid.id, mid.name, mid.arguments, "/fixture");
  const traces = leaves.map(({id, name, arguments: args}) => {
    const result = {content: [chunk(args.path)]};
    capture.start(mid.id, id, name, args, "/fixture");
    capture.end(mid.id, id, name, result, false);
    return {id, name, status: "done", nativeCallIds: [id], result};
  });
  capture.end("code", mid.id, mid.name, {content: [chunk("middle")],
    details: {codeMode: true, status: "result", statusPrefix: false, cellId: "mid", traces}}, false);
  const omitted = {id: first.id, name: "read", status: "ok", argumentsBytes: 9000};
  const inventory = {complete: false, calls: [mid, omitted, second]};
  const message = {...source, nestedCalls: inventory};
  capture.finish(message, false);
  capture.publish(message);

  const read = () => readCodeActivity("code", true, message, capture)?.publication?.rows.map(row => row.input?.args);
  const both = leaves.map(leaf => leaf.arguments);
  expect(read()).toEqual(both);
  expect(read()).toEqual(both);
  inventory.calls[1] = first;
  inventory.complete = true;
  expect(read()).toEqual(both);

  inventory.calls[1] = omitted;
  inventory.complete = false;
  expect(read()).toEqual([undefined, second.arguments]);
  inventory.calls[1] = first;
  inventory.complete = true;
  expect(read()).toEqual(both);

  Reflect.deleteProperty(first, "arguments");
  expect(read()).toEqual([undefined, second.arguments]);
  first.arguments = both[0]!;
  expect(read()).toEqual([undefined, second.arguments]);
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

it("does not unfold a recorded program against the declaration at execution", () => {
  const child = {id: "p/1", name: "script_bridge", status: "ok", arguments: {code: "inner"}};
  const leaf = call("p/1/1", "leaf.txt");
  const result = {content: [chunk("inner")], details: {codeMode: true, cellId: "c", status: "result", statusPrefix: false,
    traces: [{id: "t", name: leaf.name, status: "done", nativeCallIds: [leaf.id], result: {content: [chunk("leaf")]}}]}};
  const source = {...delivery([child]), nestedCalls: {complete: true, calls: [child, leaf]}};
  const capture = new CodeActivityCapture("p");
  capture.start("p", child.id, child.name, child.arguments, "/fixture", {type: "object", required: ["code"],
    properties: {code: {type: "string"}, dry_run: {type: "boolean", default: true}}});
  capture.start(child.id, leaf.id, leaf.name, leaf.arguments, "/fixture");
  capture.end(child.id, leaf.id, leaf.name, {content: [chunk("leaf")]}, false);
  capture.end("p", child.id, child.name, result, false);
  capture.finish(source, false);
  capture.publish(source);

  expect(readCodeActivity("p", true, source, capture, {declarations: new Map()})?.publication?.rows)
    .toMatchObject([{record: {id: child.id}, groupingBoundary: true, code: undefined}]);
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
    code: {identified: false, receipt: "Requested stop"}}]);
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

  expect(readCodeActivity("p", false, message, live, {key: "program:outer", declarations: new Map()})?.publication?.rows)
    .toMatchObject([{record: {id, status: "ok"}, code: undefined, input: undefined}]);
});

it("does not assume that a saved ordinary call accepting code was an exec cell", () => {
  const source = delivery([
    {...call("code/1", "first.txt"), name: "python", arguments: {path: "first.txt", code: "print(1)"}},
    {...call("code/2", "second.txt"), name: "exec", arguments: {path: "second.txt", code: "text(1)"}},
  ]);
  expect(readCodeActivity("code", true, source, undefined)?.publication?.rows).toMatchObject([
    {record: {name: "python", status: "ok"}, groupingBoundary: false},
    {record: {name: "exec", status: "ok"}, code: undefined, groupingBoundary: false},
  ]);
});

const execResult = (cellId: string, traces: unknown[], droppedTraceCount: number) => ({
  content: [chunk("output")], details: {codeMode: true, cellId, status: "result", statusPrefix: false, traces, droppedTraceCount},
});
const omitted = (id: string, bytes = 9238) => ({id, name: "exec_command", status: "ok", argumentsBytes: bytes});

it("keeps a fixed launch but rejects a failure that conflicts with the recorded size or declaration", () => {
  const input = {cmd: "echo 한글", workdir: "src", extra: "note"};
  const string = {type: "string"};
  const parameters = {type: "object", properties: {cmd: {...string, minLength: 3}, workdir: string}, required: ["cmd", "workdir"]};
  const read = (reported: unknown, {complete = false, bytes = Buffer.byteLength(JSON.stringify(reported)),
      declaration = parameters}: {complete?: boolean; bytes?: number; declaration?: unknown} = {}) => {
    const child = omitted("code/1", bytes);
    const trace = {id: "trace", name: child.name, nativeCallIds: [child.id], status: "done", input: reported,
      result: {content: [chunk("saved")], details: {failure_message: "unavailable"}}};
    const source = {toolCallId: "code", nestedCalls: {complete, calls: [child]}, ...execResult("outer", [trace], 0)};
    return readCodeActivity("code", false, source, undefined)?.publication?.rows.map(row =>
      interpretToolSummary({toolName: child.name, request: undefined, parameters: declaration, result: undefined,
        savedShell: row.preview?.shellReceipt, lifecycle: {kind: "activity", status: "ok", parentFinal: true}}))
      .map(summary => ({activity: summaryActivity(summary), status: summary.status}));
  };

  const failed = [{activity: "Run", status: "error"}];
  const unconfirmed = [{activity: "Run", status: "ok"}];
  expect(read(input)).toEqual(failed);
  expect(read({cmd: ""}, {declaration: {type: "object", properties: {cmd: string}, required: ["cmd"]}})).toEqual(failed);

  const report = (options: Record<string, unknown>, fields: Record<string, unknown>) =>
    read({cmd: input.cmd, ...options}, {declaration: {type: "object", properties: {cmd: string, ...fields}, required: ["cmd"]}});
  const patterned = {shell: {...string, pattern: "^/bin/"}};
  expect(report({shell: "/bin/bash"}, patterned)).toEqual(failed);
  expect(report({shell: 5}, patterned)).toEqual(unconfirmed);
  expect(report({yield_time_ms: -1}, {yield_time_ms: {type: "number", minimum: -1}})).toEqual(failed);
  expect(report({yield_time_ms: -1}, {yield_time_ms: {type: "number", minimum: 0}})).toEqual(unconfirmed);

  const alternative = {shell: {oneOf: [patterned.shell, {...string, pattern: "^[a-z]"}]}};
  expect(report({shell: "/bin/bash"}, alternative)).toEqual(failed);
  const overlapping = {shell: {oneOf: [string, {...string, minLength: 3}, patterned.shell]}};
  expect(report({shell: "/bin/bash"}, overlapping)).toEqual(unconfirmed);

  const bounded = {shell: {anyOf: [{...patterned.shell, minLength: 3}, {type: "array", minItems: 1, items: string}]}};
  expect(report({shell: "/"}, bounded)).toEqual(unconfirmed);
  expect(report({shell: []}, bounded)).toEqual(unconfirmed);
  expect(report({shell: []}, {shell: {enum: ["bash", "zsh"]}})).toEqual(unconfirmed);
  expect(report({shell: ["bash"]}, bounded)).toEqual(failed);

  expect(read(input, {bytes: JSON.stringify(input).length})).toEqual(unconfirmed);
  expect(read(input, {complete: true})).toEqual(unconfirmed);
  expect(read(input, {declaration: {...parameters, additionalProperties: false}})).toEqual(unconfirmed);
  expect(read({session_id: 3})).toEqual(unconfirmed);
  expect(read({cmd: input.cmd})).toEqual(unconfirmed);
  expect(read({...input, cmd: "x"})).toEqual(unconfirmed);
  expect(read({...input, workdir: 5})).toEqual(unconfirmed);
});

it.each([17, 18])("uses the historical role when a command and a session number occur together (report %i)", sessionId => {
  const args = {cmd: "not a selector", session_id: 17, chars: "private input"};
  const name = "exec_command", id = "code/1";
  const launch = {type: "object", properties: {cmd: {type: "string"}}, required: ["cmd"]};
  const session = {type: "object", properties: {session_id: {type: "number"}, chars: {type: "string"}}, required: ["session_id"]};
  const trace = {id: "trace", name, nativeCallIds: [id], status: "done", input: args,
    result: {content: [chunk("saved")], details: {failure_message: "unavailable", session_id: sessionId}}};

  for (const retained of [true, false]) {
    const child = retained ? {id, name, status: "ok", arguments: args} : omitted(id, Buffer.byteLength(JSON.stringify(args)));
    const source = {toolCallId: "code", nestedCalls: {complete: retained, calls: [child]}, ...execResult("outer", [trace], 0)};
    const preview = readCodeActivity("code", false, source, undefined)?.publication?.rows[0]?.preview;
    const request = retained ? {args, complete: true, source: "recorded" as const} : undefined;
    const describe = (parameters: unknown) => interpretToolSummary({toolName: name, request, parameters, result: undefined,
      savedShell: preview?.shellReceipt, lifecycle: {kind: "activity", status: "ok", parentFinal: true}});

    expect(describe(launch)).toMatchObject({operation: "run", status: "error"});
    expect(describe(session).status).toBe(retained && sessionId === args.session_id ? "error" : "ok");
    expect(preview?.content).toContainEqual(chunk("saved"));
    expect(JSON.stringify(preview?.content)).not.toContain(args.chars);
  }
});

it("keeps 51 calls despite an expired trace, a missing request and an oversized annotation", () => {
  const calls = Array.from({length: 51}, (_, i) => i < 2 ? omitted("code/" + (i + 1)) : call("code/" + (i + 1), "file"));
  const traces = calls.slice(1).map(({id, name}) => ({
    id, name, status: "done", nativeCallIds: [id], result: {content: [chunk("saved result")]},
    ...(id === "code/2" ? {input: {cmd: "x".repeat(140_000)}} : {}),
  }));
  const source = {toolCallId: "code", nestedCalls: {complete: false, calls}, ...execResult("outer", traces, 1)};
  const deliveries: string[] = [];
  const flat = readCodeActivity("code", false, source, undefined, {
    declarations: new Map(),
    savedChild(record, delivery) { if (delivery) deliveries.push(record.id!); return undefined; },
  })?.publication;
  expect(flat?.rows.map(row => row.record.id)).toEqual(calls.map(call => call.id));
  expect(flat?.rows[1]?.preview?.content).toEqual([chunk("Saved preview"), chunk("saved result")]);
  expect(deliveries).toEqual(calls.slice(1).map(call => call.id));
  const root = readSavedRoot("code", source, "program:outer")!;
  const retained = readSavedActivity("code", root, false);
  expect(retained?.snapshot?.incomplete).toBe(false);
  expect(retained?.snapshot?.records).toHaveLength(51);
  expect(root.delivery.snapshot.outcome.isError).toBe(false);

  expect(readSavedRoot("code", {...source, nestedCalls: {complete: true, calls: null}}, "program:outer")).toBeUndefined();
  const present = {...source, ...execResult("outer", traces, 0)};
  expect(readCodeActivity("code", false, present, undefined)).toBeUndefined();
  for (const extra of [{...traces[0], id: "duplicate"},
    {...traces[0], id: "wrong", nativeCallIds: ["code/1"], result: {content: [], isError: true}}]) {
    const conflicting = {...source, ...execResult("outer", [...traces, extra], 1)};
    expect(readSavedRoot("code", conflicting, "program:outer")).toBeNull();
  }
});

it("does not infer script success from a failed tool's receipt with no script error", () => {
  const script = {id: "code/1", name: "exec", status: "error", arguments: {code: "inner"}};
  const leaf = call("code/1/1", "leaf");
  const inner = execResult("inner", [{id: "t", name: "read", status: "done", nativeCallIds: [leaf.id]}], 0);
  const source = {toolCallId: "code", nestedCalls: {complete: true, calls: [script, leaf]},
    ...execResult("outer", [{id: "p", name: "exec", status: "done", nativeCallIds: [script.id], result: inner}], 0)};
  const rows = readCodeActivity("code", false, source)?.publication?.rows;
  expect(rows?.map(row => row.record.id)).toEqual([script.id]);
  expect(rows?.[0]?.code?.outcome).toBeUndefined();
  script.status = "ok";
  expect(readCodeActivity("code", false, source)?.publication?.rows.map(row => row.record.id)).toEqual([leaf.id]);
});

it("uses each inner script's own trace coverage, including aggregate-budget omissions", () => {
  const args = {code: "inner"}, first = {id: "code/1", name: "exec", status: "ok", arguments: args};
  const children = [omitted("code/1/1", 55), call("code/1/2", "child")];
  const inner = [{id: "t", name: "read", nativeCallIds: ["code/1/2"], status: "done"}];
  const read = (dropped: number) => readCodeActivity("code", false, {
    toolCallId: "code", nestedCalls: {complete: false, calls: [first, ...children]},
    ...execResult("outer", [{id: "p", name: "exec", status: "done", nativeCallIds: ["code/1"],
      input: args, result: execResult("inner", inner, dropped)}], 0),
  }, undefined)?.publication?.rows;
  expect(read(1)?.map(row => row.record.id)).toEqual(["code/1/1", "code/1/2"]);
  expect(read(0)?.map(row => row.record.id)).toEqual(["code/1"]);
});

it("does not infer complete membership from unexplained loss, unfinished calls or a full recorder", () => {
  const first = omitted("code/1");
  const view = (calls: unknown[]) => readCodeActivity("code", false, {
    toolCallId: "code", nestedCalls: {complete: false, calls}, ...execResult("outer", [], calls.length),
  }, undefined)?.publication;
  expect(view([first])).toBeDefined();
  for (const calls of [[first, {...first, id: "code/2", argumentsBytes: undefined}], [first, call("code/3", "gap")],
    [first, {...first, id: "code/2", arguments: {cmd: "pwd"}}], [{...first, status: "unfinished"}],
    Array.from({length: 256}, (_, i) => omitted("code/" + (i + 1)))]) {
    expect(view(calls)).toBeUndefined();
  }
});

it.each([true, false])("preserves interleaving without changing either script's direct membership (write first: %s)", writeFirst => {
  const inner = {id: "code/1", name: "exec", status: "ok", arguments: {code: "inner"}};
  const read = call("code/1/1", "source"), write = {...call("code/2", "destination"), name: "write"};
  const ordered = writeFirst ? [write, read] : [read, write];
  const trace = ({id, name}: {id: string; name: string}, result: unknown) => ({id, name, nativeCallIds: [id], status: "done", result});
  const source = {
    toolCallId: "code", nestedCalls: {complete: true, calls: [inner, ...ordered]},
    ...execResult("outer", [trace(inner, execResult("inner", [trace(read, {content: [chunk("body")]})], 0)),
      trace(write, {content: []})], 0),
  };
  const saved = readSavedActivity("code", readSavedRoot("code", source, "program:outer")!, false, undefined, new Map())!;
  expect(saved.snapshot?.records?.map(record => record.id)).toEqual([inner.id, write.id]);
  expect([...saved.children.values()].filter(child => child.parent === inner.id).map(child => child.request.record.id)).toEqual([read.id]);
  const flat = readCodeActivity("code", false, source, undefined)?.publication;
  expect(flat?.rows.map(row => row.record.id)).toEqual(ordered.map(child => child.id));
  expect(flat?.scripts.map(script => script.after)).toEqual([read.id]);
});
