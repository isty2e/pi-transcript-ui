import { expect, it, vi } from "vitest";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findPackageJSON } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { getPackageDir, ToolExecutionComponent, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { compactionFixture, usage } from "./fixtures/compaction.js";
import type { DisplayLimits } from "../../src/display.js";
import { parseSettingsDocument, selectedProfile } from "../../src/settings.js";

const text = (value: string) => ({type: "text" as const, text: value});
const call = (id: string, name: string, args: Record<string, string>) => ({type: "toolCall" as const, id, name, arguments: args});

function click(host: Awaited<ReturnType<typeof compactionFixture>>, rows: readonly string[], pattern: RegExp) {
  const y = rows.findIndex(line => pattern.test(line));
  expect(y).toBeGreaterThanOrEqual(0);
  return host.mode.chatContainer.handleMouse({type: "click", button: "left", x: 0, y, width: 100, height: rows.length,
    screenX: 0, screenY: y, shift: false, alt: false, ctrl: false});
}

async function runNestedActivity(failed: boolean, codeLayout: DisplayLimits["codemode"] = "items",
  {outerExec = false, oversized = false, redact = false, yielded = false, omitFirst = false, onlyRead = false, noGrouping = false}:
  {outerExec?: boolean; oversized?: boolean; redact?: boolean; yielded?: boolean; omitFirst?: boolean; onlyRead?: boolean;
    noGrouping?: boolean} = {}) {
  const starts: {id: string; parent: string | undefined; name: string}[] = [];
  const ends: {id: string; parent: string | undefined; error: boolean; result: unknown}[] = [];
  let started!: () => void;
  const sibling = new Promise<void>(resolve => { started = resolve; });
  const register: ExtensionFactory = pi => {
    pi.on("tool_execution_start", event => {
      starts.push({id: event.toolCallId, parent: event.parentToolCallId, name: event.toolName});
      if (event.toolName === "read" && event.args.path === "c.txt") started();
    });
    pi.on("tool_execution_end", event => {
      ends.push({id: event.toolCallId, parent: event.parentToolCallId, error: event.isError, result: event.result});
    });
    pi.registerTool({name: "exec", label: "Code", description: "JavaScript computation/tool calls; source ONLY, NO JSON/fences",
      parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
      renderCall: () => new Text("INNER CALL", 0, 0),
      renderResult: result => new Text(result.content.map(part => part.type === "text" ? part.text : "").join("\n"), 0, 0),
      execute: async (_id, args, _signal, _update, ctx) => {
        const trace = (id: string, name: string, result: object) =>
          ({id, name, status: "done", nativeCallIds: [id], result});
        if (args.code === "outer") {
          const b = await ctx.executeTool("read", {path: "b.txt"});
          const nested = await ctx.executeTool("exec", {code: "fixture"});
          const c = await ctx.executeTool("read", {path: "c.txt"});
          return {content: [text("OUTER PRINT ONLY")], details: {codeMode: true, status: "result", statusPrefix: false, cellId: "outer",
            traces: [trace(b.toolCall.id, "read", {content: b.result.content}),
              trace(nested.toolCall.id, "exec", redact ? {content: [text("REDACTED CHILD")]} :
                {content: nested.result.content, details: nested.result.details}),
              trace(c.toolCall.id, "read", {content: c.result.content})]}};
        }
        if (!outerExec) await sibling;
        const leaf = await ctx.executeTool("read", {path: "d.txt"});
        const output = failed ? "Script error: INNER FAILURE" : yielded ? "CELL YIELDED" : "INNER OUTPUT ONLY";
        return {content: [text(oversized ? output + " ".repeat(600_000) : output)], details: {
          codeMode: true, status: yielded ? "yielded" : "result", statusPrefix: failed || yielded, cellId: "inner",
          ...(failed ? {scriptError: "INNER FAILURE"} : {}),
          traces: [trace(leaf.toolCall.id, "read", {content: leaf.result.content})],
        }};
      }});
  };
  const host = await compactionFixture({code: true, codeLayout, extraTools: ["exec"], beforeProduct: [register],
    ...(noGrouping ? {groupingStyle: "none"} : {})});
  for (const name of ["a", "b", "c", "d", "e"]) await writeFile(join(host.directory, name + ".txt"), "FILE " + name + "\n");

  const {session} = host.owner;
  type Stream = Awaited<ReturnType<typeof session.agent.streamFunction>>;
  const aiManifest = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")));
  if (!aiManifest) throw new Error("Pi runtime AI module unavailable");
  const {createAssistantMessageEventStream} = await import(pathToFileURL(join(dirname(aiManifest), "dist/index.js")).href) as {
    createAssistantMessageEventStream(): Stream;
  };
  const script = onlyRead ? 'await tools.read({path: "b.txt"}); text("OUTER PRINT ONLY");'
    : 'await tools.read({path: "b.txt"}); await Promise.all([tools.exec({code: "fixture"}), tools.read({path: "c.txt"})]); text("OUTER PRINT ONLY");';
  const replies = [
    [...(omitFirst ? [] : [call("first", "read", {path: "a.txt"})]),
      call("code", outerExec ? "exec" : "codemode", {code: outerExec ? "outer" : script}),
      call("last", "read", {path: "e.txt"})],
    [text("Done")],
  ];
  vi.spyOn(host.modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const content = replies.shift();
    if (!content) throw new Error("Unexpected fixture turn");
    const stopReason: "toolUse" | "stop" = content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
    const message = {role: "assistant" as const, api: "openai-codex-responses" as const, provider: "openai-codex",
      model: "fixture", usage: usage(), content, stopReason, timestamp: 1};
    stream.push({type: "done", reason: stopReason, message});
    return stream;
  };
  host.draw();
  host.mode.subscribeToAgent();
  await session.prompt("Run the fixture code invocation.");
  const result = host.manager.getBranch().flatMap(entry => entry.type === "message" &&
    entry.message.role === "toolResult" && entry.message.toolCallId === "code" ? [entry.message] : [])[0]!;
  return {host, result, starts, ends};
}

it.each([false, true])("observes a mixed nested Code script and interleaved sibling (script failure: %s)", async failed => {
  const {result, starts, ends} = await runNestedActivity(failed);
  expect(starts.filter(event => event.parent)).toEqual([
    {id: "code/1", parent: "code", name: "read"},
    {id: "code/2", parent: "code", name: "exec"},
    {id: "code/3", parent: "code", name: "read"},
    {id: "code/2/1", parent: "code/2", name: "read"},
  ]);
  const inner = ends.find(event => event.id === "code/2");
  expect(inner).toMatchObject({parent: "code", error: false, result: {details: {codeMode: true,
    ...(failed ? {scriptError: "INNER FAILURE"} : {}), traces: [{nativeCallIds: ["code/2/1"]}]}}});
  expect(result).toMatchObject({isError: false, details: {calls: [{id: "code/1"}, {id: "code/2"}, {id: "code/3"}]},
    nestedCalls: {complete: true, calls: [{id: "code/1"}, {id: "code/2", status: "ok"}, {id: "code/3"}, {id: "code/2/1"}]}});
});

it("groups promoted reads in Pi's start order and uses their own output controls", async () => {
  const {host} = await runNestedActivity(false, "flat");
  expect(host.render()).toContain("Read 5 files");
  expect(host.render()).not.toMatch(/Call|Script output|OUTER PRINT ONLY/);

  host.mode.setToolsExpanded(true);
  const lines = host.lines();
  expect(lines.filter(line => /FILE [a-e]/.test(line)).map(line => line.trim())).toEqual([
    "FILE a", "FILE b", "FILE c", "FILE d", "FILE e",
  ]);
  expect(lines.join("\n")).not.toMatch(/INNER OUTPUT ONLY|OUTER PRINT ONLY/);

  host.mode.setToolsExpanded(false);
  expect(host.render()).not.toMatch(/FILE [a-e]/);
  host.draw();
  expect(host.render()).not.toContain("Read 5 files");
  expect(host.render()).toMatch(/Code|codemode/i);
});

it("flattens a saved layout independently of grouping", async () => {
  const {host} = await runNestedActivity(false, "flat", {noGrouping: true});
  const rows = host.lines();
  expect(rows.flatMap(row => /Read .*?([a-e])\.txt/.exec(row)?.[1] ?? [])).toEqual(["a", "b", "c", "d", "e"]);
  expect(rows.join("\n")).not.toMatch(/Read 5 files|Ran code|Script output/);
});

it("retains the enclosing card when a failed inner script and its sibling overlap", async () => {
  const {host} = await runNestedActivity(true, "flat");
  expect(host.render()).not.toContain("Read 5 files");
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("OUTER PRINT ONLY");
  expect(host.render()).toContain("INNER FAILURE");
  expect(host.render()).not.toContain("FILE d");
});

it("keeps a yielded inner cell as a boundary even though its recorded child succeeded", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, yielded: true});
  expect(host.render()).toContain("cell yielded");
  expect(host.render()).not.toContain("Read 5");
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("CELL YIELDED");
  expect(host.render()).not.toMatch(/Read.*d\.txt|FILE d|OUTER PRINT ONLY/);
  expect(result.nestedCalls?.calls).toContainEqual(expect.objectContaining({id: "code/2/1", status: "ok"}));
});

it("keeps the painted group clickable during an unrelated partial result update", async () => {
  const {host} = await runNestedActivity(false, "flat", {omitFirst: true});
  const painted = host.lines();
  const last = host.mode.chatContainer.children.find(child =>
    child instanceof ToolExecutionComponent && Reflect.get(child, "toolCallId") === "last") as ToolExecutionComponent;
  expect(last).toBeDefined();
  last.updateResult({content: [text("Partial file content")], isError: false}, true);
  expect(click(host, painted, /Read 4 files/)?.handled).toBe(true);
  expect(host.render()).toMatch(/Read.*b\.txt/);
});

it("hosts a group at a promoted singleton when a native call is appended", async () => {
  const {host} = await runNestedActivity(false, "flat", {onlyRead: true, omitFirst: true});
  const chat = host.mode.chatContainer;
  const last = chat.children.find(child =>
    child instanceof ToolExecutionComponent && Reflect.get(child, "toolCallId") === "last")!;
  const ending = chat.children.find(child => child.render(100).some(line => stripTerminalSequences(line).trim() === "Done"))!;
  expect(last).toBeDefined();
  expect(ending).toBeDefined();
  chat.removeChild(last);
  chat.removeChild(ending);
  expect(host.render()).toMatch(/Read.*b\.txt/);
  expect(host.render()).not.toContain("Read 2 files");

  chat.addChild(last);
  const painted = host.lines();
  expect(painted.filter(line => /Read 2 files/.test(line))).toHaveLength(1);
  expect(click(host, painted, /Read 2 files/)?.handled).toBe(true);
  expect(host.lines().filter(line => /Read.*[be]\.txt/.test(line))).toHaveLength(2);
});

it.each([{outerExec: true, redact: true}, {oversized: true}])("groups witnessed activity without widening unavailable bodies (%j)", async options => {
  const {host} = await runNestedActivity(false, "flat", options);
  expect(host.render()).toContain("Read 5 calls");
  host.mode.setToolsExpanded(true);
  const rendered = host.render();
  expect(rendered).toContain("FILE b");
  expect(rendered).toMatch(/Read.*d\.txt/);
  expect(rendered).not.toMatch(/FILE d|OUTER PRINT ONLY|INNER OUTPUT ONLY/);

  if (options.outerExec) {
    host.draw();
    const restored = host.render();
    expect(restored.match(/Read 2 (?:files|calls)/g)).toHaveLength(2);
    expect(restored).toContain("REDACTED CHILD");
    expect(restored).not.toMatch(/FILE d|Read.*d\.txt|INNER OUTPUT ONLY/);
  }
});

it("uses one group starting at a promoted row for keyboard and pointer, then withdraws it before paint", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {omitFirst: true});
  const runner = host.owner.session.extensionRunner;
  const opened = runner.getCommand("transcript-ui")!.handler("tools", runner.createCommandContext());
  const navigator = await vi.waitFor(() => {
    const focused = host.mode.ui.getFocusedComponent();
    expect(focused?.render(100).map(stripTerminalSequences)[0]).toContain("Tool navigation");
    return focused!;
  });
  const navigation = () => navigator.render(100).map(stripTerminalSequences).join("\n");
  try {
    expect(navigation()).toContain("1/1");
    navigator.handleInput!("\r");
    const expanded = navigation();
    expect(expanded).toContain("1/5");
    expect(expanded.match(/Read 4 files/g)).toHaveLength(1);
    expect(expanded.indexOf("c.txt")).toBeLessThan(expanded.indexOf("d.txt"));

    expect(click(host, host.lines(), /Read.*d\.txt/)?.handled).toBe(true);
    const oldFrame = host.lines();
    expect(oldFrame.join("\n")).toContain("FILE d");
    expect(oldFrame.join("\n")).not.toMatch(/FILE [abce]/);

    const oldLeafId = host.manager.getLeafId();
    const entry = host.manager.getBranch().find(candidate => candidate.type === "message" && candidate.message === result)!;
    host.manager.branch(entry.parentId!);
    await runner.emit({type: "session_tree", oldLeafId, newLeafId: entry.parentId!});
    expect(navigation()).not.toMatch(/Read 4 files|d\.txt/);
    expect(click(host, oldFrame, /Read.*d\.txt/)?.handled).toBe(true);
    expect(host.render()).not.toMatch(/FILE d|Read 4 files/);
  } finally {
    navigator.handleInput!("\x1b");
    await opened;
  }
});

it("keeps the flat layout a profile choice and switches layouts without changing Pi's invocations", async () => {
  const {host, result} = await runNestedActivity(false);
  const original = structuredClone(result);
  const runner = host.owner.session.extensionRunner, context = runner.createCommandContext();
  const command = runner.getCommand("transcript-ui")!;
  const select = vi.spyOn(context.ui, "select");
  vi.spyOn(context.ui, "input").mockResolvedValue("Original Code");
  vi.spyOn(context.ui, "custom").mockResolvedValue(undefined);
  const settings = join(host.directory, "transcript-settings.json");
  const edit = async (...choices: string[]) => {
    for (const choice of choices) select.mockResolvedValueOnce(choice);
    await command.handler("settings", context);
  };

  const initial = await readFile(settings, "utf8");
  const choose = ["Tools & groups", "Code results: Separate (nested)", "Separate (flat)", "Back"];
  await edit(...choose, "Cancel");
  expect(await readFile(settings, "utf8")).toBe(initial);
  await edit(...choose, "Save");
  const savedJson = async () => JSON.parse(await readFile(settings, "utf8")) as unknown;
  const readProfile = async () => selectedProfile(parseSettingsDocument(await savedJson()));
  expect(await savedJson()).toMatchObject({version: 1, display: {codemode: "flat"}});
  expect(host.render()).not.toContain("Read 5 files"); // Rich live observation was not enabled by the old profile.

  await edit("Tools & groups", "Code results: Separate (flat)", "Original", "Back", "Save as new profile…");
  expect(await savedJson()).toMatchObject({version: 2});
  expect((await readProfile()).settings.display.codemode).toBe("native");
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("OUTER PRINT ONLY");
  await edit("Profile: Original Code…", "Use Default");
  await edit("Appearance", "Transcript appearance: Classic", "Codex-like", "Back", "Save");
  expect((await readProfile()).settings.display).toMatchObject({codemode: "flat", messageAppearance: "codex"});
  expect(result).toEqual(original);
});

it("rechecks a saved result whose eligibility changed without a new message or card", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {onlyRead: true});
  host.draw();
  expect(host.render()).toMatch(/Read 3 (?:calls|files)/);
  expect(click(host, host.lines(), /Read 3 (?:calls|files)/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Read.*b\.txt/)?.handled).toBe(true);
  expect(host.render()).toContain("Detailed result unavailable");

  const leaf = host.manager.getLeafId()!, runner = host.owner.session.extensionRunner;
  await runner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  expect(host.render()).toContain("Detailed result unavailable");

  expect(result.details).toBeTypeOf("object");
  Object.assign(result.details as object, {deliveryPending: true});
  await runner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const rendered = host.render();
  expect(rendered).not.toMatch(/Read 3 (?:calls|files)/);
  expect(rendered).toMatch(/Code|codemode/i);
});
