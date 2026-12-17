import { expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CodeBranchIndex } from "../src/codemode/branch-index.js";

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
      expect(["start", "next"].map(id => branch.parent(id)?.late?.get(id + "/1")?.traceId)).toEqual(expected);
    }
  };

  const start = append("start", [trace("x")], true, {code: "resume:c"});
  append("next", [trace("x", "start/1"), trace("y")], true);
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
  append("local", [trace("x", "local/1")], true);
  check([undefined, "y"]);
  m.branch(good);
  append("restart", [trace("x")], true, {code: "new program"});
  append("complete", [trace("x", "restart/1")]);
  check(["x", "y"]);
  expect(index.observe(m)!.parent("restart")?.late?.get("restart/1")?.traceId).toBe("x");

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
  expect(index.observe(m)!.parent("intervening")?.late).toBeUndefined();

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
  const reply = () => index.observe(m)!.parent("p")!.late?.get(child)?.trace.result;
  append("a", "first");
  const first = reply();
  expect(first).toEqual({content: [{type: "text", text: "first"}]});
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
  expect(read(replacement)?.get("a")).toBe(a.parameters);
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
  expect(read()).toBe(first.parameters);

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
  expect(read()).toBe(second.parameters);
  reload().message = system(first);
  m.appendCustomEntry("appended", {});
  expect(read()).toBe(first.parameters);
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
        expect(parameters?.get("b")).toBe(changed ? null : row === first ? b.parameters : undefined);
        expect(parameters?.size).toBe(expected.length + Number(changed));
        for (const tool of expected) expect(parameters?.get(tool.name)).toBe(tool.parameters);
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
  expect(index.observe(m)!.parent("hidden")?.parameters?.get("a")).toBe(a.parameters);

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
  expect(branch.parameters("p", last)?.get("a")).toBe(a.parameters);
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
  expect(index.observe(m)?.parameters("p", p)?.get("a")).toBe(a.parameters);
});
