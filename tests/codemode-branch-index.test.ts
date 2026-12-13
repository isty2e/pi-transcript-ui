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
  const read = (raw: object) => index.observe(m)!.parameters("p", raw)!;
  expect(read(p).size).toBe(0);
  expect(index.observe(m)!.parent("p")?.message).toBe(replacement);
  expect(read(replacement).get("a")).toBe(a.parameters);
  for (let i = 0; i < 5; i++) expect(read({...replacement}).size).toBe(0);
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
        const id = row.toolCallId, parameters = branch.parameters(id, row)!;
        const requests = prefix.flatMap(item => item.role === "assistant"
          ? item.content.filter(block => block.type === "toolCall" && block.id === id) : []);
        const results = prefix.filter(item => item.role === "toolResult" && item.toolCallId === id);
        const linked = requests.length === 1 && results.length === 1 && row.toolName === "codemode";
        expect(branch.parent(id)?.message).toBe(linked ? row : undefined);

        const expected = row === first ? [a, b] : row === second || row === early ? [a]
          : row === wrong || (row === late && !prefix.includes(duplicate)) ? [a, c] : [];
        expect([...parameters.keys()]).toEqual(expected.map(tool => tool.name));
        for (const tool of expected) expect(parameters.get(tool.name)).toBe(tool.parameters);
      }
    }
  }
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
  expect(branch.parameters("p", initial)?.size).toBe(earlier === "valid" ? undefined : 0);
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
