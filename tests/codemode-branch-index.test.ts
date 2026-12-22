import { expect, it, vi } from "vitest";
import { SessionManager, createReadTool, initTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CodemodeRuntime } from "../src/codemode/pi.js";
import { CodemodePresentation } from "../src/codemode/view.js";
import { attachTranscriptPresentation } from "../src/wiring.js";
import { nativeTool, nativeTranscript } from "./integration/fixtures/native-components.js";
import { theme } from "./fixtures/pi-theme.js";
import { CodeBranchIndex } from "../src/codemode/branch-index.js";
import { CallHistory, INTENT_ENTRY } from "../src/transcript/calls.js";
import { joinLine } from "../src/display.js";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { progress } from "../src/tool-phase.js";

const call = (id: string, name = "codemode") => ({type: "toolCall" as const, name, id, arguments: {code: id}});
const assistant = (...content: ReturnType<typeof call>[]) => ({
  role: "assistant" as const, content, api: "openai-responses" as const, provider: "openai", model: "fixture",
  stopReason: "toolUse" as const, timestamp: 0, usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
});
const result = (toolCallId: string, toolName = "codemode") => ({
  role: "toolResult" as const, toolName, toolCallId, content: [], timestamp: 0, isError: false,
});
const declaration = (name: string, description: string) => ({name, description, parameters: {type: "object" as const, description}});
const system = (...toolsAdded: ReturnType<typeof declaration>[]) => ({
  role: "system" as const, timestamp: 0, content: "", toolsAdded,
});

function late(branch: NonNullable<ReturnType<CodeBranchIndex["observe"]>>, id: string) {
  const parent = branch.parent(id);
  return parent ? branch.saved(id, parent)?.late : undefined;
}

it("reads a self-contained yield or wait without reopening earlier results on the same cell", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const seen = vi.fn(() => []);
  const details = {codeMode: true, cellId: "c", status: "yielded", statusPrefix: true};
  const content = [{type: "text" as const, text: "Output"}];
  m.appendMessage(assistant(call("earlier", "exec")));
  m.appendMessage({...result("earlier", "exec"), content, details: {...details, get traces() { return seen(); }}});
  for (const [id, name, status] of [["waiting", "wait", "yielded"], ["end", "wait", "result"], ["next", "exec", "yielded"]] as const) {
    const args = name === "exec" ? {code: "next()"} : {cell_id: "c"};
    m.appendMessage({...assistant(), content: [{...call(id, name), arguments: args}]});
    m.appendMessage({...result(id, name), content, details: {...details, status, traces: []}});
    const branch = index.observe(m)!;
    expect(branch.saved(id, branch.parent(id)!)?.root?.delivery.snapshot.output?.content).toEqual(content);
  }
  expect(seen).not.toHaveBeenCalled();
});

it("resolves competing trace ownership across deliveries, but not across cell lifetimes", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const input = {command: "echo same"};
  const trace = (id: string, child?: string) => ({id, name: "bash", input,
    status: child ? "done" : "running", nativeCallIds: child ? [child] : [],
    ...(child ? {result: {content: [{type: "text", text: id}]}} : {})});
  const append = (id: string, traces: ReturnType<typeof trace>[], local = false,
    args: Record<string, string | null> = {cell_id: "c", terminate: null}, cellId = "c", alias?: {cell_id: string | null}) => {
    const name = args.code ? "evaluate" : "continue_cell";
    m.appendMessage({...assistant(), content: [{...call(id, name), arguments: args}]});
    return m.appendMessage({...result(id, name), content: [{type: "text", text: "Yielded."}],
      details: {codeMode: true, cellId, ...alias, status: "yielded", statusPrefix: true, traces},
      nestedCalls: {complete: true, calls: local ? [{id: id + "/1", name: "bash", arguments: input, status: "ok"}] : []}});
  };
  const check = (expected: (string | undefined)[]) => {
    for (const reader of [index, new CodeBranchIndex()]) {
      const branch = reader.observe(m)!;
      expect(["start", "next"].map(id => late(branch, id)?.get(id + "/1")?.traceId)).toEqual(expected);
    }
  };

  const start = append("start", [trace("x")], true, {code: "resume:c"});
  const next = append("next", [trace("x", "start/1"), trace("y")], true);
  append("done", [trace("y", "next/1")]);
  append("foreign", [trace("x", "next/1")], false, {cell_id: "elsewhere"}, "elsewhere");
  append("mixed", [trace("x", "next/1")], false, {code: "a", cell_id: "c"});
  const good = append("wrong", [trace("x", "next/1")], false, {cell_id: "elsewhere"});
  check(["x", "y"]);
  append("transfer", [trace("x", "next/1")]);
  check([undefined, undefined]);
  m.appendMessage(result("transfer", "continue_cell"));
  check(["x", "y"]);
  append("backwards", [trace("x")]);
  check([undefined, "y"]);
  m.branch(good);
  for (const broken of ["throw", "invalid"]) {
    const uncertain = {...trace("x", "start/1"), get status(): string {
      if (broken === "throw") throw Error("busy");
      return "";
    }};
    append("uncertain", [uncertain, trace("y", "next/1")]);
    check([undefined, "y"]);
    m.branch(next);
    append("only", [uncertain, trace("y", "next/1")]);
    check([undefined, "y"]);
    m.branch(good);
  }
  append("local", [trace("x", "local/1")], true);
  check([undefined, "y"]);
  m.branch(good);
  append("restart", [trace("x")], true, {code: "new program"});
  append("complete", [trace("x", "restart/1")]);
  check(["x", "y"]);
  expect(late(index.observe(m)!, "restart")?.get("restart/1")?.traceId).toBe("x");

  for (const [cellId, cell_id, recovered] of [
    ["c", "other", true], ["other", "c", true], ["c", null, true], ["c", "c", false],
  ] as const) {
    m.branch(start);
    append("intervening", [], false, {code: "new program"}, cellId, {cell_id});
    check([undefined, undefined]);
    append("next", [trace("x", "start/1")]);
    check([recovered ? "x" : undefined, undefined]);
  }

  m.branch(start);
  append("intervening", [trace("x")], true, {code: "new program"}, "c", {cell_id: "other"});
  append("next", [trace("x", "intervening/1")]);
  check([undefined, undefined]);
  expect(late(index.observe(m)!, "intervening")).toBeUndefined();

  m.branch(start);
  const lateWait = m.getEntry(append("next", [trace("x", "start/1")]))!;
  if (lateWait.type !== "message" || lateWait.message.role !== "toolResult") throw Error("missing wait");
  const details = lateWait.message.details;
  let unavailable = true;
  Object.defineProperty(lateWait.message, "details", {get() {
    if (unavailable) throw Error("temporary read failure");
    return details;
  }});
  append("restart", [], false, {code: "new program"});
  check([undefined, undefined]);
  unavailable = false;
  check(["x", undefined]);

  m.branch(start);
  const failed = m.getEntry(append("failed", [], false, {code: "new program"}))!;
  if (failed.type !== "message" || failed.message.role !== "toolResult") throw Error("missing restart");
  failed.message.isError = true;
  append("next", [trace("x", "start/1")]);
  check([undefined, undefined]);
  append("failed", [], false, {cell_id: "other"}, "other");
  check(["x", undefined]);

  m.branch(start);
  append("drift", [{...trace("x"), input: {command: "different"}}]);
  append("next", [trace("x", "start/1")]);
  check([undefined, undefined]);
  m.appendMessage(result("drift", "continue_cell"));
  check(["x", undefined]);

  m.branch(start);
  const parameters = {type: "object" as const, properties: {cell_id: {type: "string"}, terminate: {type: "string"}}, required: ["cell_id"]};
  m.appendMessage({...system(), toolsAdded: [{name: "continue_cell", description: "Other cell operation", parameters}]});
  append("next", [trace("x", "start/1")]);
  check([undefined, undefined]);
  m.appendMessage({...system(), toolsAdded: [{name: "continue_cell", description: "Resume a cell",
    parameters: {type: "object" as const, properties: {cell_id: {type: "string"}}}}]});
  append("final", [trace("x", "start/1")], false, {cell_id: "c"});
  check(["x", undefined]);
});

it.each(["failed", "terminated", "stopped", "rewrapped", "successful"])("recognizes settled activity repeated by a %s wait independently of late replies", kind => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const reads: string[] = [];
  const custom = {id: "custom", name: "custom", input: {}, status: "done", nativeCallIds: [], result: {content: []}};
  const append = (id: string, traceId: string) => {
    const first = id === "start", name = first ? "exec" : "wait";
    const args = first ? {code: "run()"} : {cell_id: "c", ...(kind === "stopped" ? {terminate: true} : {})};
    manager.appendMessage({...assistant(), content: [{...call(id, name), arguments: args}]});
    manager.appendMessage({...result(id, name), isError: !first && kind === "failed",
      content: [{type: "text", text: "Delivery."}], details: {codeMode: true, cellId: "c", statusPrefix: true,
        status: first ? "yielded" : kind === "terminated" ? "terminated" : "result",
        get traces() { reads.push(id); return [{...custom, id: traceId}]; }},
      nestedCalls: {complete: true, calls: []}});
  };
  append("start", "custom"); append("wait", "custom"); append("new", "other"); append("last", "other");
  const branch = index.observe(manager)!;
  const inspect = (id: string) => {
    const entry = branch.parent(id)!;
    return branch.saved(id, kind === "rewrapped" ? {...entry, message: {...entry.message}} : entry);
  };
  expect(inspect("wait")?.root).toBeTruthy();
  expect(inspect("new")?.root).toBeFalsy();
  expect(inspect("last")?.root).toBeTruthy();
  if (kind !== "rewrapped") expect(reads.sort()).toEqual(["last", "new", "start", "wait"]);
  manager.appendMessage(result("start", "exec"));
  for (const reader of [index, new CodeBranchIndex()]) {
    const disputed = reader.observe(manager)!;
    expect(disputed.saved("wait", disputed.parent("wait")!)?.root).toBeFalsy();
    expect(disputed.saved("last", disputed.parent("last")!)?.root).toBeFalsy();
  }
});

it("preserves a later wait's dispute when the initial yield cannot supply replies", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const input = {command: "ls"}, pending = {id: "t", name: "bash", status: "running", nativeCallIds: [], input};
  const done = (id: string) => ({...pending, status: "done", nativeCallIds: [id], result: {content: []}});
  const details = {codeMode: true, cellId: "c", statusPrefix: true, status: "yielded"};
  const content = [{type: "text" as const, text: "Delivery."}];
  let busy = false, missingStatus = false;
  const earlier = {...done("exec/1"), id: "other"};
  m.appendMessage(assistant(call("exec", "exec")));
  m.appendMessage({...result("exec", "exec"), content, details: {...details, traces: [earlier],
    get status() { if (missingStatus) throw Error("busy"); return "yielded"; }},
    get nestedCalls() { if (busy) throw Error("busy"); return {complete: true, calls: []}; }});
  function wait(id: string, trace: typeof pending | ReturnType<typeof done>) {
    m.appendMessage({...assistant(), content: [{...call(id, "wait"), arguments: {cell_id: "c"}}]});
    m.appendMessage({...result(id, "wait"), content, details: {...details, status: trace.status === "done" ? "result" : "yielded", traces: [trace]},
      nestedCalls: {complete: true, calls: id === "next" ? [{id: "next/1", name: "bash", status: "ok", arguments: input}] : []}});
  }
  wait("first", done("other/1"));
  wait("next", pending);
  wait("finish", done("next/1"));
  for (busy of [false, true, false]) expect.soft(late(index.observe(m)!, "next")).toBeUndefined();
  m.appendMessage(result("first", "wait"));
  expect(late(index.observe(m)!, "next")?.has("next/1")).toBe(true);
  missingStatus = true;
  expect(late(index.observe(m)!, "next")?.has("next/1")).toBe(true);
  earlier.id = pending.id;
  expect(late(index.observe(m)!, "next")).toBeUndefined();
});

it("rechecks unresolved continuations in place without dropping independent evidence", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const input = {command: "ls"};
  const pending = {id: "t", name: "bash", input, status: "running", nativeCallIds: []};
  const reply = {...pending, status: "done", nativeCallIds: ["p/1"], result: {content: []}};
  const details = {codeMode: true, cellId: "c", status: "yielded", statusPrefix: true};
  const content = [{type: "text" as const, text: "Yielded."}];
  m.appendMessage(assistant(call("p", "exec")));
  m.appendMessage({...result("p", "exec"), content, details: {...details, traces: [pending]},
    nestedCalls: {complete: true, calls: [{id: "p/1", name: "bash", arguments: input, status: "ok"}]}});
  function wait(id: string, read: () => {cellId: string | null} | {trace_truncated: boolean} | null,
      args = {cell_id: "c"}, failed = false) {
    m.appendMessage({...assistant(), content: [{...call(id, "wait"), arguments: args}]});
    return m.appendMessage({...result(id, "wait"), content, isError: failed, get details() { return read(); }});
  }
  const completed = {...details, traces: [reply]};
  const filled = wait("fill", () => completed);
  function check(visible: boolean) {
    for (const reader of [index, new CodeBranchIndex()]) {
      expect.soft(late(reader.observe(m)!, "p")?.has("p/1") ?? false).toBe(visible);
    }
  }
  let busy = true;
  const read = () => { if (busy) throw Error("busy"); return completed; };
  const args = (cell_id: string, terminate = false) => ({cell_id, terminate, get max_tokens(): never { throw Error("busy"); }});
  wait("other", read, args("other"));
  wait("failed", read, args("c"), true);
  wait("stopped", read, args("c", true));
  wait("failed-status", () => ({...details, get status(): never { throw Error("busy"); }}), {cell_id: "c"}, true);
  wait("terminated", () => ({...details, cellId: null, status: "terminated"}));
  wait("protected", () => ({...details, cellId: null, opaqueOutputs: true}));
  wait("elsewhere", () => ({...details, cellId: null, cell_id: "other"}));
  wait("clipped-elsewhere", () => ({cellId: "other", trace_truncated: true}));
  check(true);
  wait("repeat", read);
  check(false);
  busy = false;
  check(true);
  busy = true;
  check(false);
  m.appendMessage(result("repeat", "wait"));
  check(true);
  for (const missing of [null, {trace_truncated: true}, {...details, trace_truncated: true}]) {
    m.branch(filled);
    const other = {...details, traces: [pending]};
    wait("partial", () => busy ? missing : other);
    check(false);
    busy = false;
    check(false);
    busy = true;
    check(false);
  }
  m.branch(filled);
  m.appendMessage(system({name: "wait", description: "busy", get parameters(): never { throw Error("busy"); }}));
  const mixed = {cell_id: "c", code: "not a wait"};
  wait("mixed", () => ({...details, traces: [pending]}), mixed);
  check(true);
  wait("unknown", () => ({...details, traces: [pending]}));
  check(false);
  m.branch(filled);
  const entry = m.getEntry(wait("unclear", () => ({...completed, cellId: busy ? null : "c"})));
  check(false);
  busy = false;
  check(true);
  if (entry?.type !== "message") throw Error("missing wait");
  entry.message = {...result("unclear", "wait"), content, details: {...details, traces: [pending]}};
  check(false);
  m.branch(filled);
  busy = true;
  const conflict = {...details, get traces() { if (busy) throw Error("busy"); return [pending]; }};
  wait("conflict", () => conflict);
  check(false);
  busy = false;
  check(false);

  m.branch(filled);
  m.appendMessage(assistant(call("possible", "exec")));
  m.appendMessage({...result("possible", "exec"), content, get details(): never { throw Error("busy"); }});
  const repeated = (isError: boolean) => ({...details, traces: [{...reply, result: {...reply.result, isError}}]});
  wait("agree", () => repeated(false));
  check(true);
  wait("disagree", () => repeated(true));
  check(false);
});

it("does not recognize repeated activity across an unresolved restart", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const content = [{type: "text" as const, text: "Yielded."}];
  const trace = {id: "t", name: "custom", input: {}, status: "done", nativeCallIds: [], result: {content: []}};
  const details = {codeMode: true, cellId: "c", status: "yielded", statusPrefix: true, traces: [trace]};
  m.appendMessage(assistant(call("p", "exec")));
  m.appendMessage({...result("p", "exec"), content, details});
  let busy = true;
  m.appendMessage(assistant({...call("middle", "exec"), arguments: {get code() { if (busy) throw Error("busy"); return "new()"; }}}));
  m.appendMessage({...result("middle", "exec"), content, details: {...details, traces: []}});
  m.appendMessage({...assistant(), content: [{...call("w", "wait"), arguments: {cell_id: "c"}}]});
  m.appendMessage({...result("w", "wait"), content, details, nestedCalls: {complete: true, calls: []}});
  const repeated = () => {
    const branch = index.observe(m)!;
    return branch.saved("w", branch.parent("w")!)?.root;
  };
  expect.soft(repeated()).toBeFalsy();
  busy = false;
  expect(repeated()).toBeFalsy();
  m.appendMessage(result("middle", "exec"));
  expect(repeated()).toBeTruthy();
});

it("applies one recorded declaration to different requests and keeps it scoped to its calls", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const declare = (terminate: {type: string; enum?: boolean[]}) => {
    const parameters = {type: "object" as const, properties: {cell_id: {type: "string"}, terminate}, required: ["cell_id"]};
    manager.appendMessage({...system(), toolsAdded: [{name: "wait", description: "", parameters}]});
  };
  const append = (id: string, terminate: boolean) => {
    manager.appendMessage({...assistant(), content: [{...call(id, "wait"), arguments: {cell_id: "c", terminate}}]});
    manager.appendMessage({...result(id, "wait"), details: {codeMode: true, cellId: "c", status: "result", traces: []}});
  };
  declare({type: "boolean"});
  append("a", false);
  append("b", true);
  expect(index.observe(manager)?.parent("a")?.code).toBe("resume:c");
  declare({type: "boolean", enum: [false]});
  append("c", true);
  for (const reader of [index, new CodeBranchIndex()]) {
    const branch = reader.observe(manager)!;
    expect(["c", "b", "a"].map(id => branch.parent(id)?.code)).toEqual([undefined, "stop:c", "resume:c"]);
  }
});

it("identifies continuations using the declaration at each call", () => {
  const id = {type: "string"}, control = {type: "boolean"};
  const timing = {type: "integer", minimum: 0, default: 10_000};
  const fields = {cell_id: id, terminate: control, yield_time_ms: timing, max_tokens: {...timing, minimum: 1, maximum: 100_000}};
  const resume = {cell_id: "c"};
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  let ordinal = 0;
  function check(properties: Record<string, unknown>, args: Record<string, string | number | boolean | null>, expected: string | undefined, required = ["cell_id"]) {
    const name = "resume_cell", key = "call-" + ordinal++;
    manager.appendMessage({...system(), toolsAdded: [{name, description: "Resume a cell", parameters: {type: "object" as const, properties, required}}]});
    manager.appendMessage({...assistant(), content: [{...call(key, name), arguments: args}]});
    manager.appendMessage({...result(key, name), details: {codeMode: true, cellId: "c", status: "result", traces: []}});
    for (const reader of [index, new CodeBranchIndex()]) expect(reader.observe(manager)?.parent(key)?.code).toBe(expected);
  }
  const combined = {code: id, cell_id: id};
  check(combined, {code: "run()", cell_id: null}, "program:run()", ["code"]);
  check(combined, {code: "run()", cell_id: "c"}, undefined, ["code"]);
  check({...combined, cell_id: {type: ["string", "null"]}}, {code: "run()", cell_id: null}, undefined, ["code"]);
  check(fields, {...resume, terminate: null, max_tokens: null}, "resume:c");
  check(fields, {...resume, terminate: true, yield_time_ms: 0}, "stop:c");
  check(fields, {...resume, terminate: null}, undefined, ["cell_id", "terminate"]);
  check({...fields, terminate: {type: ["boolean", "null"]}}, {...resume, terminate: null}, "resume:c", ["cell_id", "terminate"]);
  check({...fields, yield_time_ms: id}, {...resume, yield_time_ms: 1}, undefined);
  check({...fields, terminate: {...control, default: true}}, resume, undefined);
  check({cell_id: id}, {...resume, terminate: true}, undefined);
  check(fields, {...resume, future: null}, undefined);
  check({...fields, future: {...control, default: true}}, resume, undefined);
  check({...fields, cell_id: {...id, format: "uuid"}}, resume, undefined);
  check({...fields, future: {if: control, then: {default: true}}}, resume, undefined);
  check({...fields, cell_id: {...id, const: "other"}}, resume, undefined);
  check({...fields, terminate: {...control, enum: [false]}}, {...resume, terminate: true}, undefined);
  check(fields, {...resume, max_tokens: 0}, undefined);
  check(fields, {...resume, yield_time_ms: 0.5}, undefined);

  const nullable = (field: unknown) => ({anyOf: [field, {type: "null"}]});
  const strict = {cell_id: {allOf: [id, {enum: ["c"]}]}, terminate: nullable(control),
    yield_time_ms: nullable(timing), max_tokens: nullable(fields.max_tokens)};
  const inactive = {...resume, terminate: null, yield_time_ms: null, max_tokens: null};
  check(strict, inactive, "resume:c", Object.keys(strict));
  check(strict, {...inactive, terminate: true}, "stop:c", Object.keys(strict));
  check(strict, resume, undefined, Object.keys(strict));
  check(strict, {...inactive, max_tokens: 0}, undefined);
  const implicit = {...fields, terminate: nullable({...control, default: true})};
  check(implicit, {...resume, terminate: null}, undefined);
  check(implicit, {...resume, terminate: false}, "resume:c");
  check({...fields, terminate: {oneOf: [control, {const: true}]}}, {...resume, terminate: true}, undefined);
  check({...fields, displaySummary: id}, {...resume, displaySummary: "note"}, undefined);
});

it("withdraws a disputed reply on append and restores it when only agreeing waits remain", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const unrelated = vi.fn(() => ({codeMode: true, cellId: "other", status: "result", traces: []}));
  m.appendMessage(assistant(call("earlier", "exec")));
  m.appendMessage({...result("earlier", "exec"), get details() { return unrelated(); }});
  const ordinary = vi.fn(() => null);
  m.appendMessage({...assistant(), content: [{...call("file", "read"), arguments: {path: "example.ts"}}]});
  m.appendMessage({...result("file", "read"), get details() { return ordinary(); }});
  const input = {command: "pwd"}, child = "p/1";
  const trace = {id: "trace", name: "bash", input};
  const details = {codeMode: true, cellId: "cell", status: "yielded", statusPrefix: true};
  const content = [{type: "text" as const, text: "Yielded."}];
  m.appendMessage(assistant(call("p", "exec")));
  m.appendMessage({...result("p", "exec"), content,
    details: {...details, traces: [{...trace, nativeCallIds: [], status: "running"}]},
    nestedCalls: {complete: true, calls: [{id: child, name: "bash", arguments: input, status: "ok"}]}});

  function append(id: string, text: string) {
    m.appendMessage({...assistant(), content: [{...call(id, "wait"), arguments: {cell_id: "cell"}}]});
    m.appendMessage({...result(id, "wait"), content,
      details: {...details, traces: [{...trace, nativeCallIds: [child], status: "done", result: {content: [{type: "text", text}]}}]}});
  }
  const reply = () => late(index.observe(m)!, "p")?.get(child)?.trace.result;
  append("a", "first");
  const first = reply();
  expect(first).toEqual({content: [{type: "text", text: "first"}]});
  expect(unrelated).toHaveBeenCalled();
  unrelated.mockClear();
  ordinary.mockClear();
  append("b", "second");
  expect(reply()).toBeUndefined();
  append("repeat", "first");
  expect(reply()).toBeUndefined();
  m.appendMessage(result("b", "wait"));
  expect(reply()).toEqual(first);
  m.appendMessage(result("a", "wait"));
  expect(reply()).toEqual(first);
  m.appendMessage(result("repeat", "wait"));
  expect(reply()).toBeUndefined();
  expect(unrelated).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
});

it("joins only an ancestor, not an abandoned but still addressable tip", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const first = result("p"), other = result("p");
  const root = m.appendMessage(assistant(call("p")));
  const abandoned = m.appendMessage(first);
  const parent = () => index.observe(m)?.parent("p");
  expect(parent()?.message).toBe(first);

  m.branch(root);
  m.appendMessage(other);
  expect(m.getEntry(abandoned)).toBeDefined();
  expect(parent()?.message).toBe(other);
  m.branch(root);
  expect(parent()).toBeNull();
  m.branch(abandoned);
  expect(parent()?.message).toBe(first);
  expect(index.observe(SessionManager.inMemory("/tmp"))!.parent("p")).toBeNull();
  expect(parent()?.message).toBe(first);
  m.resetLeaf();
  expect(index.observe(m)!.parent("p")).toBeNull();
  m.appendMessage(result("p"));
  expect(parent()).toBeNull();
});

it("checks the live delivery without walking the prefix on appends or display copies", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const a = declaration("a", "old");
  const start = m.appendMessage(system(a));
  m.appendMessage(assistant(call("p", "exec")));
  const p = result("p", "exec");
  const entry = m.getEntry(m.appendMessage(p));
  if (entry?.type !== "message") throw new Error("Missing result");
  m.appendCustomEntry("tail", {});
  expect(index.observe(m)!.parent("p")).toBeNull();

  const entries = vi.spyOn(m, "getEntry"), branches = vi.spyOn(m, "getBranch");
  m.appendCustomEntry("appended", {});
  const replacement = {...p, details: {codeMode: true}};
  entry.message = replacement;
  const read = (raw: object) => index.observe(m)!.parameters("p", raw);
  expect(read(p)).toBeNull();
  expect(index.observe(m)!.parent("p")?.message).toBe(replacement);
  expect(read(replacement)?.get("a")).toEqual(a.parameters);
  for (let i = 0; i < 5; i++) expect(read({...replacement})).toBeNull();
  expect(entries.mock.calls.some(([id]) => id === start)).toBe(false);
  expect(branches).not.toHaveBeenCalled();
});

it("detects a reloaded path with unchanged IDs, including an append before the next read", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const first = declaration("child", "before"), second = declaration("child", "after");
  const start = m.appendMessage(system(first));
  m.appendMessage(assistant(call("p")));
  const message = result("p");
  m.appendMessage(message);
  m.appendCustomEntry("tail", {});
  const read = () => index.observe(m)?.parameters("p", message)?.get("child");
  expect(read()).toEqual(first.parameters);

  const original = m.getEntry.bind(m);
  const reload = () => {
    const entries = new Map(m.getBranch().map(entry => [entry.id, {...entry}]));
    const entry = entries.get(start);
    if (entry?.type !== "message") throw new Error("Missing declarations");
    entry.message = system(second);
    vi.spyOn(m, "getEntry").mockImplementation(id => entries.get(id) ?? original(id));
    return entry;
  };
  reload();
  expect(read()).toEqual(second.parameters);
  reload().message = system(first);
  m.appendCustomEntry("appended", {});
  expect(read()).toEqual(first.parameters);
});

it("keeps occurrence evidence separate from global ID ambiguity at generated prefixes", () => {
  for (const chunk of [1, 3, 8]) {
    const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
    const a = declaration("a", "one"), b = declaration("b", "two"), c = declaration("c", "three");
    const early = result("same"), late = result("same"), wrong = result("wrong"), delayed = result("delayed");
    const first = result("first"), second = result("second"), duplicate = result("same"), repeated = result("repeated");
    const sequence = [
      system(a, b), assistant(call("first"), call("same"), call("second")), first,
      {...system(), toolsRemoved: [{name: "b"}]}, early, second,
      assistant(call("delayed")), {...assistant(), content: [{type: "text" as const, text: "next"}]}, delayed,
      system(c), assistant(call("wrong")), result("wrong", "other"), wrong,
      assistant(call("same")), late, duplicate, assistant(call("repeated"), call("repeated")), repeated,
    ];
    for (const [position, msg] of sequence.entries()) {
      m.appendMessage(msg);
      if ((position + 1) % chunk && position !== sequence.length - 1) continue;

      // Derive the expected owners directly from the prefix, without replaying the index algorithm.
      const prefix = sequence.slice(0, position + 1);
      const branch = index.observe(m)!;
      for (const row of prefix) {
        if (row.role !== "toolResult") continue;
        const id = row.toolCallId, parameters = branch.parameters(id, row);
        const requests = prefix.flatMap(item => item.role === "assistant"
          ? item.content.filter(block => block.type === "toolCall" && block.id === id) : []);
        const results = prefix.filter(item => item.role === "toolResult" && item.toolCallId === id);
        const linked = requests.length === 1 && results.length === 1 && row.toolName === "codemode";
        expect(branch.parent(id)?.message).toBe(linked ? row : undefined);

        const expected = row === first ? [a, b] : row === second || row === early ? [a]
          : row === wrong || (row === late && !prefix.includes(duplicate)) ? [a, c] : [];
        if (!expected.length) {
          expect(parameters).toBeNull();
          continue;
        }
        const changed = row === second || row === early;
        expect(parameters?.get("b")).toEqual(changed ? null : row === first ? b.parameters : undefined);
        expect(parameters?.size).toBe(expected.length + Number(changed));
        for (const tool of expected) expect(parameters?.get(tool.name)).toEqual(tool.parameters);
      }
    }
  }
});

it("keeps known absence on each independently matched occurrence of a reused ID", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const first = result("p"), second = result("p");
  for (const delivery of [first, second]) {
    m.appendMessage(assistant(call("p")));
    m.appendMessage(delivery);
  }
  const branch = index.observe(m)!;
  expect(branch.parent("p")).toBeNull();
  expect(branch.parameters("p", first)?.size).toBe(0);
  expect(branch.parameters("p", second)?.size).toBe(0);
  expect(branch.parameters("p", {...second})).toBeNull();
});

it("keeps recorded titles across two compactions and when returning to the earlier branch", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  m.appendMessage({role: "system", timestamp: 0, content: "",
    toolsAdded: [{name: "operation", description: "read", parameters: createReadTool("/tmp").parameters}]});
  const append = (id: string) => {
    const args = {path: "/" + id + ".ts", limit: 2};
    const messageId = m.appendMessage({...assistant(), content: [{...call(id, "operation"), arguments: args}]});
    const tip = m.appendMessage(result(id, "operation"));
    return {messageId, tip, card: {toolName: "operation", toolCallId: id, args}};
  };
  const title = ({messageId, card}: ReturnType<typeof append>, full = false) => {
    const history = new CallHistory();
    history.bind(card, {messageId});
    const branch = full ? {entries: m.getBranch(), calls: undefined} : index.observe(m)!;
    const pass = history.prepare(branch.entries, branch.calls);
    const observed = pass.observation(card)!;
    const summary = interpretToolSummary({...observed, toolName: card.toolName, lifecycle: {kind: "native", ...progress(observed.reports)}});
    return joinLine(toolSummaryLine(summary, {layout: {width: 120}}));
  };
  const earlier = append("earlier");
  m.appendCompaction("first", earlier.messageId, 0);
  const kept = append("kept");
  m.appendCompaction("second", kept.messageId, 0);
  const expected = title(kept, true);
  expect(expected).toContain("/kept.ts");
  const reads = vi.spyOn(m, "getEntry");
  expect(title(kept)).toBe(expected);
  expect(reads).not.toHaveBeenCalledWith(earlier.tip);
  m.branch(earlier.tip);
  expect(title(earlier)).toContain("/earlier.ts");
});

it("retains a pending call across a checkpoint but starts later calls from the checkpoint", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const a = declaration("a", "old"), b = declaration("b", "new");
  const root = m.appendMessage(system(a));
  m.appendMessage(assistant(call("p")));
  index.observe(m);
  const checkpoint = m.getEntry(m.appendCompaction("summary", root, 0));
  if (checkpoint?.type !== "compaction") throw new Error("Missing compaction");
  checkpoint.systemMessage = system(b);
  const p = result("p"), q = result("q");
  m.appendMessage(p);
  m.appendMessage(assistant(call("q")));
  m.appendMessage(q);
  const branch = index.observe(m)!;
  expect([...branch.parameters("p", p)!]).toEqual([["a", a.parameters]]);
  expect([...branch.parameters("q", q)!]).toEqual([["b", b.parameters]]);
});

it("uses edited system changes only for subsequent calls, including removals and restorations", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const a = declaration("a", "original"), b = declaration("b", "sibling"), revised = declaration("a", "revised");
  const user = m.appendMessage({role: "user", content: "kept", timestamp: 0});
  m.appendMessage(system(a, b));
  const update = m.appendMessage({...system(revised), toolsRemoved: [{name: "a"}, {name: "b"}]});
  const edit = (replacement: {content: string} | null) => {
    // The append API restricts targets, but imported edits can name a declaration source.
    const entry = m.getEntry(m.appendContextEdit(user, replacement));
    if (entry?.type !== "context_edit") throw new Error("Missing edit");
    entry.targetId = update;
  };

  const before = result("before"), hidden = result("hidden"), restored = result("restored");
  m.appendMessage(assistant(call("before")));
  index.observe(m);
  edit(null);
  m.appendMessage(before);
  m.appendMessage(assistant(call("hidden")));
  m.appendMessage(hidden);
  expect(index.observe(m)!.parent("hidden")?.parameters?.get("a")).toEqual(a.parameters);

  edit({content: "restore"});
  m.appendMessage(assistant(call("restored")));
  m.appendMessage(restored);
  for (const branch of [index.observe(m)!, new CodeBranchIndex().observe(m)!]) {
    expect([...branch.parameters("before", before)!]).toEqual([["a", revised.parameters]]);
    expect([...branch.parameters("hidden", hidden)!]).toEqual([["a", a.parameters], ["b", b.parameters]]);
    expect([...branch.parameters("restored", restored)!]).toEqual([["a", revised.parameters]]);
  }
});

it.each(["checkpoint", "system"])("uses only retained forward edits to a %s declaration", target => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const a = declaration("a", "checkpoint"), b = declaration("b", "later");
  m.appendMessage(system(a));
  const user = m.appendMessage({role: "user", content: "before", timestamp: 0});
  const edit = m.getEntry(m.appendContextEdit(user, null));
  if (edit?.type !== "context_edit") throw new Error("Missing edit");
  const kept = m.appendCustomEntry("kept", {});
  const checkpoint = m.appendCompaction("summary", edit.id, 0);
  const delta = m.appendMessage(system(b));
  edit.targetId = target === "checkpoint" ? checkpoint : delta;
  m.appendMessage(assistant(call("p")));
  const p = result("p"), tip = m.appendMessage(p);

  m.branch(edit.id);
  index.observe(m);
  m.branch(tip);
  const reads = vi.spyOn(m, "getEntry"), branches = vi.spyOn(m, "getBranch");
  const visible = target === "checkpoint" ? b : a;
  expect([...index.observe(m)!.parameters("p", p)!]).toEqual([[visible.name, visible.parameters]]);
  expect(reads.mock.calls.some(([id]) => id === user)).toBe(false);
  expect(branches).not.toHaveBeenCalled();

  const boundary = m.getEntry(checkpoint);
  if (boundary?.type !== "compaction") throw new Error("Missing compaction");
  boundary.firstKeptEntryId = kept;
  index.reset();
  expect([...index.observe(m)!.parameters("p", p)!]).toEqual([["a", a.parameters], ["b", b.parameters]]);
});

it("recovers a forward omission when a later checkpoint retains an older part of the branch", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const root = m.appendMessage({role: "user", content: "before", timestamp: 0});
  const edit = m.getEntry(m.appendContextEdit(root, null));
  if (edit?.type !== "context_edit") throw new Error("Missing edit");
  const kept = m.appendCustomEntry("kept", {});
  const narrow = m.appendCompaction("narrow", kept, 0);
  const wide = m.appendCompaction("wide", root, 0);
  edit.targetId = m.appendMessage(system(declaration("a", "omitted")));
  m.appendMessage(assistant(call("p")));
  const p = result("p"), tip = m.appendMessage(p);

  m.branch(narrow);
  index.observe(m);
  m.branch(wide);
  index.observe(m);
  m.branch(tip);
  for (const branch of [index.observe(m)!, new CodeBranchIndex().observe(m)!]) {
    expect(branch.parameters("p", p)?.size).toBe(0);
  }
});

it.each(["valid", "disqualified"])("resolves a later occurrence despite an unreadable %s earlier result", earlier => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const a = declaration("a", "current"), initial = result("p"), last = result("p");
  m.appendMessage(system(declaration("a", "earlier")));
  m.appendMessage(assistant(call("p")));
  const first = m.appendMessage(initial);
  if (earlier === "disqualified") m.appendMessage(result("p"));

  m.appendMessage(system(a));
  m.appendMessage(assistant(call("p")));
  m.appendMessage(last);
  const branch = index.observe(m)!;
  const read = m.getEntry.bind(m);
  vi.spyOn(m, "getEntry").mockImplementation(id => {
    if (id === first) throw new Error("unavailable");
    return read(id);
  });
  expect(branch.parameters("p", last)?.get("a")).toEqual(a.parameters);
  expect(branch.parameters("p", initial)).toBe(earlier === "valid" ? undefined : null);
});

it("does not retrace broken links through the host or publish a partial append", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const branch = vi.spyOn(m, "getBranch").mockReturnValue([]);
  const id = m.appendMessage(assistant(call("p")));
  const entry = m.getEntry(id)!;
  for (const link of [id, "missing"]) {
    entry.parentId = link;
    expect(index.observe(m)).toBeUndefined();
  }
  const tail = m.appendCustomEntry("tail", {});
  m.appendCustomEntry("outside cycle", {});
  entry.parentId = tail;
  expect(index.observe(m)).toBeUndefined();
  expect(branch).not.toHaveBeenCalled();
  entry.parentId = null;
  const previous = index.observe(m)!;
  const p = result("p");
  m.appendMessage(p);
  const last = m.getEntry(m.appendMessage(assistant(call("q"))))!;
  let nested: unknown, partial: unknown;
  Object.defineProperty(last, "message", {configurable: true, get: () => {
    nested = index.observe(m);
    partial = previous.parent("p");
    throw new Error("interrupted");
  }});
  expect(index.observe(m)).toBeUndefined();
  expect(nested).toBeUndefined();
  expect(partial).toBeUndefined();
  expect(previous.parent("p")).toBeUndefined();
  Object.defineProperty(last, "message", {value: assistant(call("q"))});
  expect(index.observe(m)?.parent("p")?.message).toBe(p);
});

it("recovers declarations without losing parent evidence when only a schema is unreadable", () => {
  const m = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const a = declaration("a", "recovered"), update = system(a);
  m.appendMessage(update);
  m.appendMessage(assistant(call("p")));
  const p = result("p");
  m.appendMessage(p);
  Object.defineProperty(update, "toolsAdded", {configurable: true, get: () => { throw new Error("unavailable"); }});
  const observed = index.observe(m)!;
  expect(observed.parent("p")?.message).toBe(p);
  expect(observed.parameters("p", p)).toBeUndefined();
  Object.defineProperty(update, "toolsAdded", {value: [a]});
  expect(index.observe(m)?.parameters("p", p)?.get("a")).toEqual(a.parameters);
});

it("retries a missing argument witness and a failed schema snapshot on the same recorded path", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const part = call("p"), args = part.arguments, tool = declaration("codemode", "recovered");
  const schema = tool.parameters;
  const card = {toolName: part.name, toolCallId: part.id, args};
  manager.appendMessage(system(tool));
  manager.appendMessage(assistant(part));
  const reply = result("p");
  manager.appendMessage(reply);
  history.bind(card);
  const read = vi.fn(() => args).mockImplementationOnce(() => { throw Error("unavailable"); });
  Object.defineProperty(part, "arguments", {get: read});
  Object.defineProperty(tool, "parameters", {get: vi.fn(() => schema).mockImplementationOnce(() => { throw Error("unavailable"); })});
  expect(index.observe(manager)!.parameters("p", reply)?.get("codemode")).toBeNull();
  const observe = () => {
    const branch = index.observe(manager)!;
    return history.prepare(branch.entries, branch.calls).observation(card);
  };
  expect(observe()).toBeUndefined();
  expect(observe()?.parameters).toEqual(schema);
  expect(read).toHaveBeenCalledTimes(2);
});

it("checks selected result positions together and reloads declarations on reset", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const schema = declaration("read", "first");
  manager.appendMessage(system(schema));
  const ids = Array.from({length: 30}, (_, i) => `p${i}`);
  const calls = ids.map(id => call(id));
  manager.appendMessage(assistant(...calls));
  const results = ids.map(id => result(id));
  for (const entry of results) manager.appendMessage(entry);
  const prefix = manager.getBranch().length;
  const reads = vi.spyOn(manager, "getEntry"), paths = vi.spyOn(manager, "getBranch");
  const resolve = () => {
    const branch = index.observe(manager)!;
    const sources = ids.map(id => branch.parent(id));
    expect(sources.at(-1)?.parameters?.get("read")).toEqual(schema.parameters);
    return sources.map(source => source?.message);
  };
  expect(resolve()).toEqual(results);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(prefix + ids.length);
  manager.appendCustomEntry("tail", {});
  reads.mockClear();
  expect(resolve()).toEqual(results);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(2 + ids.length);
  reads.mockClear();
  results[1]!.toolCallId = ids[0]!;
  expect(resolve().slice(0, 3)).toEqual([undefined, undefined, results[2]]);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(1 + ids.length);
  results[1]!.toolCallId = ids[1]!;
  schema.parameters.description = "revised";
  index.reset();
  expect(resolve()).toEqual(results);
  expect(paths).not.toHaveBeenCalled();
});

it("adopts a recorded reply in place of the live report", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const part = call("p"), message = assistant(part), reply = result("p");
  const card = {toolName: part.name, toolCallId: part.id, args: part.arguments};
  history.finalize(message, message, new Map(), new Map());
  history.execution(card, {isError: true});
  history.bind(card, {messageId: manager.appendMessage(message)});
  const pass = () => {
    const branch = index.observe(manager)!;
    return history.prepare(branch.entries, branch.calls).observation(card);
  };
  expect(pass()?.result?.isError).toBe(true);
  manager.appendMessage(reply);
  expect(pass()?.result?.isError).toBe(false);
  part.arguments.code = "updated";
  expect(index.observe(manager)!.parent("p")?.code).toBe("program:updated");
});

it.each([false, true])("retires an unmounted report on publication (late: %s)", late => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const part = call("p"), message = assistant(part);
  const card = {toolName: part.name, toolCallId: part.id, args: part.arguments};
  const pass = () => {
    const branch = index.observe(manager)!;
    return history.prepare(branch.entries, branch.calls);
  };
  history.finalize(message, message, new Map(), new Map());
  const messageId = manager.appendMessage(message);
  pass();
  if (!late) {
    history.execution(card, {isError: true});
    pass();
  }
  manager.appendMessage(result("p"));
  if (late) {
    pass();
    history.execution(card, {isError: true});
  }
  pass();

  manager.branch(messageId);
  history.bind(card, {messageId});
  const observed = pass().observation(card);
  expect(observed?.reports).toEqual({closed: true});
  expect(observed?.result).toBeUndefined();
});

it("checks only the appended positions for new replies and intent records", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const first = call("first"), args = first.arguments, second = call("second");
  const a = {toolName: first.name, toolCallId: first.id, args};
  const b = {toolName: second.name, toolCallId: second.id, args: second.arguments};
  manager.appendMessage(assistant(first));
  const initial = index.observe(manager)!;
  history.prepare(initial.entries, initial.calls);
  const visits: number[] = [];
  const path = new Proxy(initial.entries, {get(items, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) visits.push(Number(key));
    return Reflect.get(items, key, receiver);
  }});
  const pass = () => {
    const branch = index.observe(manager)!;
    expect(branch.entries).toBe(initial.entries);
    visits.length = 0;
    return history.prepare(path, branch.calls);
  };
  history.bind(a);
  expect(pass().observation(a)).toBeDefined();
  expect(visits).toEqual([]);

  manager.appendMessage(result("first"));
  manager.appendCustomEntry(INTENT_ENTRY, [{toolCallId: second.id, source: "model", text: "new purpose"}]);
  const id = manager.appendMessage(assistant(second));
  history.bind(b, {messageId: id});
  const current = pass();
  expect(current.observation(a)?.result?.isError).toBe(false);
  expect(current.observation(b)?.purpose).toBe("new purpose");
  expect(visits).toEqual([1, 2, 3]);
  pass();
  expect(visits).toEqual([]);
});

it("keeps a retry and its purpose distinct from the earlier call after an append", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const request = call("p"), message = assistant(request);
  const first = {toolName: request.name, toolCallId: request.id, args: request.arguments};
  const retry = {...first}, ambiguous = {...first};
  history.finalize(message, message, new Map(), new Map());
  history.bind(first, {messageId: manager.appendMessage(message)});
  manager.appendMessage(result("p"));
  manager.appendCustomEntry(INTENT_ENTRY, [{toolCallId: "p", source: "model", text: "retry"}]);
  const read = () => {
    const branch = index.observe(manager)!;
    return history.prepare(branch.entries, branch.calls);
  };
  expect(read().observation(first)?.result?.isError).toBe(false);
  history.bind(ambiguous);
  history.bind(retry, {messageId: manager.appendMessage(assistant({...request}))});
  manager.appendMessage({...result("p"), isError: true});
  const pass = read();
  expect(pass.observation(ambiguous)).toBeUndefined();
  expect(pass.observation(first)).toMatchObject({purpose: undefined, result: {isError: false}});
  expect(pass.observation(retry)).toMatchObject({purpose: "retry", result: {isError: true}});
});

it("shares the same call and report keys across history and Code, but rechecks a delivery at handoff", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const part = call("p"), reply = result("p");
  const messageId = manager.appendMessage(assistant(part));
  manager.appendMessage(reply);
  const card = {toolName: "codemode", toolCallId: "p", args: part.arguments};
  history.bind(card, {messageId});
  const key = vi.fn(() => "p"), resultKey = vi.fn(() => "p"), args = vi.fn(() => card.args);
  Object.defineProperties(part, {id: {get: key}, arguments: {get: args}});
  Object.defineProperty(reply, "toolCallId", {get: resultKey});

  const branch = index.observe(manager)!;
  const pass = history.prepare(branch.entries, branch.calls);
  expect(pass.observation(card)?.reports).toEqual({ending: "ok"});
  expect([key, resultKey, args].map(read => read.mock.calls.length)).toEqual([1, 1, 1]);
  expect(branch.parent("p")?.code).toBe("program:p");
  expect(args).toHaveBeenCalledOnce();
  resultKey.mockReturnValue("other");
  expect(branch.parent("p")).toBeUndefined();
});

it("shares the observed path once and hands an open reply to the next append", () => {
  const history = new CallHistory(), part = call("p"), message = assistant(part);
  const row = {toolName: part.name, toolCallId: part.id, args: part.arguments};
  history.finalize(message, message, new Map(), new Map());
  history.execution(row, {isError: false});
  const parent = vi.fn(() => null);
  const entry = {id: "a", type: "message", get parentId() { return parent(); }, message};
  const manager = {getBranch: () => [entry]} as unknown as SessionManager;
  const path = new CodeBranchIndex().observe(manager)!;
  history.prepare(path.entries, path.calls);
  expect(parent).toHaveBeenCalledOnce();
  const reply = result("p");
  history.prepare([...path.entries, {id: "r", parentId: "a", type: "message", message: reply}]);
  reply.toolCallId = "other";
  history.bind(row, {messageId: "a"});
  expect(history.prepare(undefined).observation(row)).toMatchObject({reports: {closed: true}, result: undefined});
});

it.each(["length", "aborted", "malformed", "duplicate call", "duplicate result"])(
  "applies distinct history and Code matching rules to the same %s keys", scenario => {
    const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
    const first = call("p"), message = assistant(first), reply = result("p");
    if (scenario === "length" || scenario === "aborted") Object.assign(message, {stopReason: scenario});
    if (scenario === "duplicate call" || scenario === "malformed") {
      const competing = call("p");
      if (scenario === "malformed") Reflect.deleteProperty(competing, "name");
      message.content.push(competing);
    }
    const messageId = manager.appendMessage(message);
    const resultEntry = manager.getEntry(manager.appendMessage(reply))!;
    if (scenario === "duplicate result") manager.appendMessage({...reply, isError: true});
    const read = vi.fn(() => reply);
    Object.defineProperty(resultEntry, "message", {get: read});
    const row = {toolName: first.name, toolCallId: first.id, args: first.arguments};
    history.bind(row, {messageId});
    const branch = index.observe(manager)!;
    const direct = history.prepare(branch.entries, branch.calls).observation(row);
    if (scenario === "malformed" || scenario === "duplicate call") expect(direct).toBeUndefined();
    else {
      expect(direct?.reports).toEqual(scenario === "aborted" ? {closed: true} : {ending: "ok"});
      expect(!!direct?.request).toBe(scenario === "duplicate result");
    }
    expect(read).toHaveBeenCalledOnce();
    if (scenario === "malformed") expect(branch.parent("p")?.message).toBe(reply);
    else expect(branch.parent("p")).toBeNull();
  },
);

it("checks competing ordinary identities without reading their argument or result payloads", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex();
  const other = call("unmounted", "edit"), unrelated = result("unmounted", "edit");
  manager.appendMessage(assistant(call("p"), other));
  manager.appendMessage(unrelated);
  const current = result("p");
  manager.appendMessage(current);
  const payload = vi.fn(() => ({edits: [{path: "not a Code member"}]}));
  Object.defineProperty(other, "arguments", {get: payload});
  Object.defineProperty(unrelated, "details", {get: payload});
  expect(index.observe(manager)!.parent("p")?.message).toBe(current);
  const competitor = call("p", "edit");
  Object.defineProperty(competitor, "arguments", {get: payload});
  manager.appendMessage(assistant(competitor));
  expect(index.observe(manager)!.parent("p")).toBeNull();
  expect(payload).not.toHaveBeenCalled();
});

it("shares the declaration at the call without conflating a later conflict, absence and a failed lookup", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const initial = declaration("codemode", "original"), source = system(initial);
  const part = call("p"), reply = result("p");
  manager.appendMessage(source);
  const messageId = manager.appendMessage(assistant(part));
  manager.appendMessage(system(declaration("codemode", "conflict")));
  manager.appendMessage(reply);
  const row = {toolName: "codemode", toolCallId: "p", args: part.arguments};
  history.bind(row, {messageId});
  const read = vi.fn(() => [initial]), role = vi.fn(() => "system"), name = vi.fn(() => "codemode");
  Object.defineProperties(source, {toolsAdded: {get: read}, role: {get: role}});
  Object.defineProperty(initial, "name", {get: name});
  const check = (expected: unknown, unavailable = false) => {
    read.mockClear(); role.mockClear(); name.mockClear();
    const branch = index.observe(manager)!;
    const pass = history.prepare(branch.entries, branch.calls);
    const direct = pass.observation(row), parent = branch.parent("p");
    expect(direct?.reports).toEqual({ending: "ok"});
    expect(direct?.parameters).toEqual(expected);
    expect(parent?.callParameters).toBe(direct?.parameters);
    expect(parent?.message).toBe(reply);
    expect(branch.parameters("p", reply)?.get("codemode")).toBe(unavailable ? undefined : null);
    expect(read).toHaveBeenCalledOnce();
    expect(role).toHaveBeenCalledOnce();
    expect(name).toHaveBeenCalledTimes(expected === initial.parameters ? 1 : 0);
  };
  check(initial.parameters);
  read.mockReturnValueOnce([]);
  index.reset();
  check(undefined);
  read.mockImplementationOnce(() => { throw Error("unavailable"); });
  index.reset();
  check(null, true);
  check(initial.parameters);
});

it.each(["arguments", "argumentsError", "code"])("shares a failed %s check without treating it as absence or repeating it", field => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const part = call("p"), reply = result("p"), row = {toolName: "codemode", toolCallId: "p", args: part.arguments};
  const messageId = manager.appendMessage(assistant(part));
  manager.appendMessage(reply);
  history.bind(row, {messageId});
  const read = vi.fn((): unknown => { throw Error("unavailable"); });
  Object.defineProperty(field === "code" ? part.arguments : part, field, {get: read});
  const failed = {message: reply, code: undefined, programUnreadable: true};
  for (const codeFirst of [true, false]) {
    read.mockClear();
    const branch = index.observe(manager)!;
    const pass = history.prepare(branch.entries, branch.calls);
    if (codeFirst) expect(branch.parent("p")).toMatchObject(failed);
    const direct = pass.observation(row);
    expect(direct?.reports).toEqual({ending: "ok"});
    if (field !== "code") expect(direct?.request).toBeUndefined();
    expect(branch.parent("p")).toMatchObject(failed);
    expect(read).toHaveBeenCalledOnce();
  }
  read.mockReturnValueOnce(field === "argumentsError" ? "invalid" : undefined);
  const missing = index.observe(manager)!.parent("p");
  expect(missing).toMatchObject({message: reply, code: undefined});
  expect(missing?.programUnreadable).toBeUndefined();
  read.mockReturnValue(field === "code" ? "p" : field === "arguments" ? row.args : undefined);
  expect(index.observe(manager)!.parent("p")?.code).toBe("program:p");
});

it("builds Code matches from the keys already observed for direct calls", () => {
  const manager = SessionManager.inMemory("/tmp"), index = new CodeBranchIndex(), history = new CallHistory();
  const candidate = call("other"), selected = call("p"), reply = result("p");
  const messageId = manager.appendMessage(assistant(selected, candidate));
  manager.appendMessage(reply);
  const row = {toolName: selected.name, toolCallId: "p", args: selected.arguments};
  history.bind(row, {messageId});
  const read = vi.fn(() => "other");
  Object.defineProperty(candidate, "id", {get: read});
  const branch = index.observe(manager)!;
  expect(history.prepare(branch.entries, branch.calls).observation(row)?.reports.ending).toBe("ok");
  read.mockReturnValue("p");
  expect(branch.parent("p")?.message).toBe(reply);
  expect(branch.parameters("p", reply)?.size).toBe(0);
  expect(read).toHaveBeenCalledOnce();
  index.reset();
  expect(index.observe(manager)!.parent("p")).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it("indexes unmounted call and reply keys once across attachment, redraw, exit and append", () => {
  initTheme();
  const manager = SessionManager.inMemory("/tmp"), calls = new CallHistory();
  const size = 740, payload = vi.fn(() => { throw Error("unmounted"); });
  const empty = {role: 0, stopReason: 0, content: 0, type: 0, id: 0, name: 0, toolCallId: 0, toolName: 0};
  const keys = {...empty};
  for (let i = 0; i < size; i++) {
    const id = `edit-${i}`, part = call(id, "edit"), message = assistant(part), reply = result(id, "edit");
    manager.appendMessage(message);
    manager.appendMessage(reply);
    for (const [object, fields] of [[message, ["role", "stopReason", "content"]], [part, ["type", "id", "name"]],
      [reply, ["role", "toolCallId", "toolName"]]] as const) {
      for (const field of fields) {
        const value: unknown = Reflect.get(object, field);
        Object.defineProperty(object, field, {get() { keys[field]++; return value; }});
      }
    }
    Object.defineProperty(part, "arguments", {get: payload});
    Object.defineProperty(reply, "details", {get: payload});
  }
  const {root, chat} = nativeTranscript();
  const runtime = new CodemodeRuntime({on() {}, getAllTools: () => []} as unknown as ExtensionAPI, () => "items");
  runtime.start({mode: "tui", sessionManager: manager} as unknown as ExtensionContext);
  runtime.setRoot(root);
  const codemode = new CodemodePresentation(runtime);
  chat.addChild(nativeTool({name: "bash", id: "mounted", args: {command: "pwd"}, definition: undefined}));
  const paint = vi.fn(() => { const snapshot = {...keys}; Object.assign(keys, empty); return snapshot; });
  chat.addChild({render() { paint(); return ["opaque"]; }, invalidate() {}});
  Object.assign(keys, empty);
  payload.mockClear();
  const detach = attachTranscriptPresentation(root, {calls, codemode, getTheme: () => theme, requestRender: vi.fn()});
  try {
    chat.render(100);
    const once = {role: 2 * size, stopReason: size, content: size, type: size, id: size, name: size, toolCallId: size, toolName: size};
    expect(paint).toHaveBeenCalledOnce();
    expect(paint.mock.results[0]?.value).toEqual(once);
    expect(keys).toEqual(empty);
    const next = call("next", "edit"), read = vi.fn(() => "next");
    manager.appendMessage(assistant(next));
    Object.defineProperty(next, "id", {get: read});
    chat.render(100);
    expect(read).toHaveBeenCalledOnce();
    expect(paint.mock.results[1]?.value).toEqual(empty);
    expect(keys).toEqual(empty);
    expect(payload).not.toHaveBeenCalled();
  } finally { detach(); codemode.dispose(); runtime.shutdown(); }
});
