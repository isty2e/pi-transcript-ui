import { expect, it, vi } from "vitest";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findPackageJSON } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { getPackageDir, ToolExecutionComponent, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import * as codeSummary from "../../src/codemode/summary.js";
import { nextPresentation } from "../fixtures/chat-presentation.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";
import { parseSettingsDocument, selectedProfile, type CodeLayout } from "../../src/settings.js";

const text = (value: string) => ({type: "text" as const, text: value});
const call = (id: string, name: string, args: Record<string, string>) => ({type: "toolCall" as const, id, name, arguments: args});
type TestHost = Awaited<ReturnType<typeof compactionFixture>>;

function click(host: TestHost, rows: readonly string[], pattern: RegExp) {
  const y = rows.findIndex(line => pattern.test(line));
  expect(y).toBeGreaterThanOrEqual(0);
  return host.mode.chatContainer.handleMouse({type: "click", button: "left", x: 0, y, width: 100, height: rows.length,
    screenX: 0, screenY: y, shift: false, alt: false, ctrl: false});
}

async function runNestedActivity(failed: boolean, codeLayout?: CodeLayout,
  {outerExec = false, rejectRead = false, outerFailed = false, oversized = false, redact = false, yielded = false, omitFirst = false, onlyRead = false, noGrouping = false,
    showCodeSections, innerCode = "fixture", commandsAround = false, printOnly = false, redactFailure = false, grandchildFailure = false, checkShape = false, narrowFailure = false, inspectWhileReading, expired, leafPatch}:
  {outerExec?: boolean; rejectRead?: boolean; outerFailed?: boolean; oversized?: boolean; redact?: boolean; yielded?: boolean; omitFirst?: boolean; onlyRead?: boolean;
    noGrouping?: boolean; showCodeSections?: boolean; commandsAround?: boolean; printOnly?: boolean; redactFailure?: boolean;
    grandchildFailure?: boolean; checkShape?: boolean; narrowFailure?: boolean; innerCode?: string; leafPatch?: string; expired?: "script" | "read";
    inspectWhileReading?(host: TestHost): void} = {}) {
  const starts: {id: string; parent: string | undefined; name: string}[] = [];
  const ends: {id: string; parent: string | undefined; error: boolean; result: unknown}[] = [];
  let started!: () => void;
  const sibling = new Promise<void>(resolve => { started = resolve; });
  let startedRead!: () => void, resumeRead!: () => void;
  const reading = new Promise<void>(resolve => { startedRead = resolve; });
  const resume = new Promise<void>(resolve => { resumeRead = resolve; });
  const register: ExtensionFactory = pi => {
    pi.on("tool_execution_start", async event => {
      starts.push({id: event.toolCallId, parent: event.parentToolCallId, name: event.toolName});
      if (event.toolName === "read" && event.args.path === "c.txt") started();
      if (inspectWhileReading && event.parentToolCallId === "code" && event.toolName === "read" && event.args.path === "b.txt") {
        await resume;
      }
    });
    pi.on("tool_execution_end", event => {
      ends.push({id: event.toolCallId, parent: event.parentToolCallId, error: event.isError, result: event.result});
    });
    if (leafPatch) pi.registerTool({name: "apply_patch", label: "Patch", description: "Patch files",
      parameters: {type: "object", properties: {input: {type: "string", description: "Codex-style apply_patch text"}}, required: ["input"]},
      async execute() { return {content: [text("PATCH RECEIPT")], details: {}}; },
      renderResult: () => new Text("NATIVE PATCH", 0, 0),
    });

    pi.registerTool({name: "exec", label: "Code", description: "JavaScript computation/tool calls; source ONLY, NO JSON/fences",
      parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"]},
      renderCall: (args, _theme, ctx) => {
        const call = new Container();
        call.addChild(new MouseRegion(new Text("Show source", 0, 0), event => {
          if (event.type !== "click") return undefined;
          ctx.state.visible = !ctx.state.visible;
          ctx.invalidate();
          return {handled: true};
        }));
        if (ctx.state.visible) call.addChild(new Text(`SOURCE: ${args.code}`, 0, 0));
        return call;
      },
      renderResult: result => {
        const value = checkShape && result.details && Object.hasOwn(result.details, "extra")
          ? "INTACT SCRIPT" : result.content.map(part => part.type === "text" ? part.text : "").join("\n");
        const component = new Text(value, 0, 0);
        if (!narrowFailure || value !== "INNER OUTPUT ONLY") return component;
        return {invalidate() { component.invalidate(); }, render(width) {
          if (width < 80) throw Error("too narrow");
          return component.render(width);
        }};
      },
      execute: async (_id, args, _signal, _update, ctx) => {
        const trace = (id: string, name: string, result: object) =>
          ({id, name, status: "done", nativeCallIds: [id], result});
        if (args.code === "outer") {
          const b = await ctx.executeTool("read", {path: "b.txt"});
          if (rejectRead) {
            const rejected = await ctx.executeTool("read", "string.txt");
            const error = rejected.result.content.flatMap(row => row.type === "text" ? [row.text] : []).join("\n");
            return {content: [text("OUTPUT PRINT")], details: {
              codeMode: true, status: "result", statusPrefix: false, cellId: "outer",
              traces: [trace(b.toolCall.id, "read", {content: b.result.content}),
                {id: "failure", name: "read", status: "error", nativeCallIds: [rejected.toolCall.id], error}],
            }};
          }
          const nested = await ctx.executeTool("exec", {code: "fixture"});
          const c = await ctx.executeTool("read", {path: "c.txt"});
          const nestedResult = {content: nested.result.content, details: nested.result.details};
          const retained = redact ? {content: [text("REDACTED CHILD")]} : redactFailure
            ? {content: [text("SAVED OUTPUT ONLY")], details: {...nestedResult.details, statusPrefix: false, scriptError: undefined}}
            : nestedResult;
          return {content: [...(outerFailed ? [text("Script error: OUTER FAILURE")] : []), text("OUTER PRINT ONLY")],
            details: {codeMode: true, status: "result", statusPrefix: outerFailed, cellId: "outer",
              ...(outerFailed ? {scriptError: "OUTER FAILURE"} : {}),
            traces: [trace(b.toolCall.id, "read", {content: b.result.content}),
              ...(expired === "script" ? [] : [trace(nested.toolCall.id, "exec", retained)]),
              trace(c.toolCall.id, "read", {content: c.result.content})],
            ...(expired === "script" ? {droppedTraceCount: 1} : {})}};
        }
        if (!outerExec) await sibling;
        if (grandchildFailure && args.code === "fixture") {
          const grandchild = await ctx.executeTool("exec", {code: "grandchild"});
          const child = {content: grandchild.result.content, details: grandchild.result.details};
          return {content: [text(failed ? "Script error: INNER FAILURE" : "INNER OUTPUT ONLY")], details: {
            codeMode: true, status: "result", statusPrefix: failed, cellId: "inner",
            ...(failed ? {scriptError: "INNER FAILURE"} : {}),
            traces: [trace(grandchild.toolCall.id, "exec", child)],
          }};
        }
        const leaf = leafPatch ? await ctx.executeTool("apply_patch", {input: leafPatch})
          : await ctx.executeTool("read", {path: "d.txt", ...(expired ? {padding: "x".repeat(9300)} : {})});
        const error = args.code === "grandchild" ? "DEEPEST FAILURE" : failed ? "INNER FAILURE" : undefined;
        const output = error ? "Script error: " + error : yielded ? "CELL YIELDED" : "INNER OUTPUT ONLY";
        return {content: [text(oversized ? output + " ".repeat(600_000) : output)], details: {
          codeMode: true, status: yielded ? "yielded" : "result", statusPrefix: !!error || yielded,
          cellId: args.code === "grandchild" ? "grandchild" : "inner", ...(checkShape ? {extra: undefined} : {}),
          ...(error ? {scriptError: error} : {}),
          traces: expired === "read" ? [] : [trace(leaf.toolCall.id, leaf.toolCall.name,
            leafPatch ? leaf.result : {content: leaf.result.content})],
          ...(expired === "read" ? {droppedTraceCount: 1} : {}),
        }};
      }});
  };
  const host = await compactionFixture({code: true, ...(codeLayout === undefined ? {} : {codeLayout}),
    extraTools: ["exec", ...(commandsAround ? ["bash"] : []), ...(leafPatch ? ["apply_patch"] : [])], beforeProduct: [register],
    ...(showCodeSections === undefined ? {} : {showCodeSections}),
    ...(noGrouping ? {groupingStyle: "none"} : {})});
  for (const name of ["a", "b", "c", "d", "e"]) await writeFile(join(host.directory, name + ".txt"), "FILE " + name + "\n");

  const {session} = host.owner;
  type Stream = Awaited<ReturnType<typeof session.agent.streamFunction>>;
  const aiManifest = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")));
  if (!aiManifest) throw new Error("Pi runtime AI module unavailable");
  const {createAssistantMessageEventStream} = await import(pathToFileURL(join(dirname(aiManifest), "dist/index.js")).href) as {
    createAssistantMessageEventStream(): Stream;
  };
  const script = printOnly ? 'text("PRINTED WITHOUT CALLS");'
    : onlyRead ? 'await tools.read({path: "b.txt"}); text("OUTER PRINT ONLY");'
    : 'await tools.read({path: "b.txt"}); await Promise.all([tools.exec({code: ' + JSON.stringify(innerCode) + '}), tools.read({path: "c.txt"})]); text("OUTER PRINT ONLY");';
  const replies = [
    [...(omitFirst ? [] : [commandsAround ? call("first", "bash", {command: "printf before"}) : call("first", "read", {path: "a.txt"})]),
      call("code", outerExec ? "exec" : "codemode", {code: outerExec ? "outer" : script}),
      commandsAround ? call("last", "bash", {command: "printf after"}) : call("last", "read", {path: "e.txt"})],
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
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool_execution_update" && event.toolCallId === "code" &&
        event.partialResult?.details?.calls?.some((row: {name: string}) => row.name === "read")) startedRead();
  });
  const prompting = session.prompt("Run the fixture code invocation.");
  try {
    if (inspectWhileReading) {
      await Promise.race([reading, prompting.then(() => {throw new Error("Read never started");})]);
      inspectWhileReading(host);
    }
  } finally {
    unsubscribe();
    resumeRead();
    await prompting;
  }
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

it("flattens and groups verified reads in start order with a fresh Default profile", async () => {
  const {host} = await runNestedActivity(false);
  expect(host.render()).toContain("Read 5 files");
  expect(host.render()).not.toMatch(/Call|Script (?:output|details)|OUTER PRINT ONLY/);

  host.mode.setToolsExpanded(true);
  const lines = host.lines();
  expect(lines.filter(line => /FILE [a-e]/.test(line)).map(line => line.trim())).toEqual([
    "FILE a", "FILE b", "FILE c", "FILE d", "FILE e",
  ]);
  expect(lines.join("\n")).not.toMatch(/Script details|INNER OUTPUT ONLY|OUTER PRINT ONLY/);

  host.mode.setToolsExpanded(false);
  expect(host.render()).not.toMatch(/FILE [a-e]/);
  host.draw();
  expect(host.render()).not.toContain("Read 5 files");
  expect(host.render()).toMatch(/Code|codemode/i);
});

it("flattens a saved layout independently of grouping", async () => {
  const {host} = await runNestedActivity(false, "flat", {noGrouping: true, showCodeSections: false});
  const rows = host.lines();
  expect(rows.flatMap(row => /Read .*?([a-e])\.txt/.exec(row)?.[1] ?? [])).toEqual(["a", "b", "c", "d", "e"]);
  expect(rows.join("\n")).not.toMatch(/Read 5 files|Ran code|Script output/);
});

it("lets flat script details open independently inside the same group", async () => {
  const {host} = await runNestedActivity(false, "flat", {showCodeSections: true});
  expect(host.render()).toContain("Read 5 files");
  expect(click(host, host.lines(), /Read 5 files/)?.handled).toBe(true);
  const grouped = host.lines();
  expect(grouped.filter(line => line.includes("Script details"))).toHaveLength(2);
  expect(grouped.join("\n")).not.toMatch(/OUTER PRINT ONLY|INNER OUTPUT ONLY|FILE [a-e]/);

  const runner = host.owner.session.extensionRunner, context = runner.createCommandContext();
  vi.spyOn(context.ui, "custom").mockResolvedValue(undefined);
  const select = vi.spyOn(context.ui, "select");
  for (const choice of ["Appearance", "Block spacing: Preset (Normal)", "Compact", "Back", "Save"]) select.mockResolvedValueOnce(choice);
  await runner.getCommand("transcript-ui")!.handler("settings", context);
  const applied = parseSettingsDocument(JSON.parse(await readFile(join(host.directory, "transcript-settings.json"), "utf8")));
  expect(selectedProfile(applied).settings.display.blockSpacing).toBe("compact");
  const compact = host.lines();
  const heading = (rows: readonly string[]) => rows.findIndex(line => line.includes("Read 5 files"));
  expect(heading(compact)).toBe(heading(grouped) - 1);
  const transcript = (rows: readonly string[]) => rows.slice(0, rows.indexOf("Done") + 1).filter(Boolean);
  expect(transcript(compact)).toEqual(transcript(grouped));
  expect(click(host, compact, /Script details — exec/)?.handled).toBe(true);
  const innerOpen = host.lines();
  expect(innerOpen.join("\n")).toContain("INNER OUTPUT ONLY");
  expect(innerOpen.join("\n")).not.toContain("OUTER PRINT ONLY");
  expect(click(host, innerOpen, /Script details$/)?.handled).toBe(true);
  const outerOpen = host.lines();
  expect(outerOpen.join("\n")).toContain("OUTER PRINT ONLY");
  expect(outerOpen.filter(line => /Read .*?[a-e]\.txt/.test(line))).toHaveLength(5);
  expect(outerOpen.join("\n")).not.toMatch(/FILE [a-e]/);
});

it("refreshes the selected source component when its control changes", async () => {
  const {host} = await runNestedActivity(false, "flat", {outerExec: true, showCodeSections: true});
  expect(click(host, host.lines(), /Read 5 files/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Script details$/)?.handled).toBe(true);
  const collapsedSource = host.lines();
  expect(collapsedSource.join("\n")).not.toContain("SOURCE: outer");
  expect(click(host, collapsedSource, /Show source/)?.handled).toBe(true);
  expect(host.render()).toContain("SOURCE: outer");
});

it.each([{layout: "native", printOnly: false}, {layout: "items", printOnly: true}, {layout: "flat", printOnly: true}] as const)(
  "groups a single Code row with adjacent shell launches in $layout",
  async ({layout, printOnly}) => {
    const {host} = await runNestedActivity(false, layout, {commandsAround: true, printOnly, showCodeSections: false});
    const folded = host.lines();
    expect(folded.join("\n")).toContain("Ran 2 commands · Ran 1 script");
    expect(click(host, folded, /Ran 2 commands · Ran 1 script/)?.handled).toBe(true);
    const expanded = host.lines();
    expect(expanded.filter(line => /Ran (?:printf|code)/.test(line))).toHaveLength(3);
    expect(click(host, expanded, /Ran code/)?.handled).toBe(true);
    const body = host.render();
    expect(body).toContain(printOnly ? "PRINTED WITHOUT CALLS" : "OUTER PRINT ONLY");
    expect(body).not.toMatch(/▸ Call|▸ Script output|▸ Script details/);
  },
);

it("keeps identified child calls inspectable when nested script sections are hidden", async () => {
  const {host} = await runNestedActivity(false, "items", {showCodeSections: false, commandsAround: true});
  const folded = host.lines();
  expect(folded.join("\n")).not.toContain("Ran 2 commands · Ran 1 script");
  expect(click(host, folded, /Ran code/)?.handled).toBe(true);
  const expanded = host.render();
  expect(expanded).toContain("Read b.txt");
  expect(expanded).not.toMatch(/OUTER PRINT ONLY|▸ Call|▸ Script output/);
});

it("does not group Code as an atomic execution while its first child is running", async () => {
  await runNestedActivity(false, "items", {onlyRead: true, commandsAround: true, showCodeSections: false,
    inspectWhileReading(host) {
      const rows = host.lines();
      expect(rows.join("\n")).not.toMatch(/\b(?:Run|Running|Ran) \d+ calls/);
      expect(rows.join("\n")).toContain("Running code");
      expect(click(host, rows, /Running code/)?.handled).toBe(true);
      expect(host.lines().some(line => /Reading.*b\.txt/.test(line))).toBe(true);
    }});
});

it.each([false, true])("keeps an interleaved failed script flat with optional details (Show: %s)", async showCodeSections => {
  const {host} = await runNestedActivity(true, "flat", {showCodeSections});
  const folded = host.lines();
  const failure = /Script failed.*exec \(call 2\)$/;
  expect(folded.join("\n")).toContain("Read 5 files");
  expect(folded.join("\n")).not.toMatch(/FILE [a-e]|Ran code|Script failed|INNER FAILURE/);

  expect(click(host, folded, /Read 5 files/)?.handled).toBe(true);
  const grouped = host.lines();
  if (showCodeSections) {
    expect(click(host, grouped, failure)?.handled).toBe(true);
    expect(host.render()).toContain("INNER FAILURE");
    expect(host.render()).not.toMatch(/FILE [a-e]|OUTER PRINT ONLY/);
  } else {
    expect(grouped.join("\n")).not.toMatch(/Script (?:failed|details)|INNER FAILURE/);
  }
  host.mode.setToolsExpanded(true);
  const expanded = host.lines();
  expect(expanded.flatMap(line => /^\s*FILE ([a-e])\s*$/.exec(line)?.[1] ?? [])).toEqual(["a", "b", "c", "d", "e"]);
  const calls = expanded.filter(line => /Read .*?[a-e]\.txt/.test(line));
  expect(calls).toHaveLength(5);
  expect(new Set(calls.map(line => /^ */.exec(line)?.[0].length)).size).toBe(1);
  expect(expanded.join("\n").includes("OUTER PRINT ONLY")).toBe(showCodeSections);
});

it.each([false, true])("distinguishes nested exec results before and after replay (grouping disabled: %s)", async noGrouping => {
  const {host} = await runNestedActivity(!noGrouping, "flat",
    {outerExec: true, outerFailed: true, grandchildFailure: true, noGrouping, showCodeSections: true});
  const group = /Read (?:5 files|\(5 calls)/;
  const deepest = /Script failed.*exec \(call 2\.1\)$/;
  const middle = /Script (?:failed|details).*exec \(call 2\)$/;
  const outer = /Script failed$/;
  for (const replay of [false, true]) {
    if (replay) host.draw();
    if (!noGrouping) {
      const folded = host.lines();
      expect(folded.join("\n")).not.toContain("Script failed");
      expect(click(host, folded, group)?.handled).toBe(true);
    }
    const rows = host.lines();
    expect(rows.filter(line => /Script failed/.test(line))).toHaveLength(noGrouping ? 2 : 3);
    expect(rows.find(line => middle.test(line))).toContain(noGrouping ? "Script details" : "Script failed");
    expect(host.mode.chatContainer.render(40).every(line => visibleWidth(line) <= 40)).toBe(true);

    for (const [label, result] of [[deepest, "DEEPEST FAILURE"], [middle, noGrouping ? "INNER OUTPUT ONLY" : "INNER FAILURE"],
      [outer, "OUTER FAILURE"]] as const) {
      expect(click(host, host.lines(), label)?.handled).toBe(true);
      const expanded = host.render();
      expect(expanded.match(/DEEPEST FAILURE|INNER FAILURE|INNER OUTPUT ONLY|OUTER FAILURE/g)).toEqual([result]);
      expect(expanded).not.toMatch(/FILE [a-e]/);
      expect(click(host, host.lines(), label)?.handled).toBe(true);
    }
  }
});

it("checks a nested failure against the recorder when an ancestor omitted the output", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {
    outerExec: true, grandchildFailure: true, redact: true, noGrouping: true, showCodeSections: true,
  });
  const deep = result.nestedCalls!.calls.find(row => row.id === "code/2/1")!;
  Object.assign(deep, {error: "RECORDED DIAGNOSTIC"});
  host.mode.chatContainer.invalidate();
  const target = /Script failed.*exec \(call 2\.1\)$/;
  expect(click(host, host.lines(), target)?.handled).toBe(true);
  const opened = host.render();
  expect(opened).toContain("RECORDED DIAGNOSTIC");
  expect(opened).not.toContain("DEEPEST FAILURE");
  Reflect.deleteProperty(deep, "error");
  host.mode.chatContainer.invalidate();
  expect(host.render()).not.toContain("RECORDED DIAGNOSTIC");
});

it("retains a witnessed scope failure when the delivered preview omits its failure facts", async () => {
  const {host} = await runNestedActivity(true, "flat", {outerExec: true, redactFailure: true, showCodeSections: true});
  const folded = host.lines();
  expect(click(host, folded, /Read (?:5 files|\(5 calls)/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Script failed.*exec \(call 2\)$/)?.handled).toBe(true);
  expect(host.render()).toContain("SAVED OUTPUT ONLY");
  expect(host.render()).not.toContain("INNER FAILURE");
});

it.each(["sibling", "request", "both"])("checks a nested Read independently of Flat promotion (loss: %s)", async loss => {
  const {host, result} = await runNestedActivity(false, "flat", {noGrouping: true, showCodeSections: false});
  const calls = result.nestedCalls!.calls;
  const leaf = calls.find(row => row.id === "code/2/1")!;
  const args = leaf.arguments;
  const at = calls.findIndex(row => row.id === "code/3");
  expect(args).toBeDefined();
  expect(at).toBeGreaterThan(0);
  host.mode.setToolsExpanded(true);
  // A saved preview can also show FILE d. Only the renderer supplies the line count and call.
  const native = /Read d\.txt \(1 line\)[\s\S]*read d\.txt\s+FILE d/;
  expect(host.render()).toMatch(native);
  const removed = loss === "request" ? [] : calls.splice(at, 1);
  if (loss !== "sibling") Reflect.deleteProperty(leaf, "arguments");
  host.mode.chatContainer.invalidate();
  expect(host.render()).not.toMatch(native);
  calls.splice(at, 0, ...removed);
  Object.assign(leaf, {arguments: args});
  host.mode.chatContainer.invalidate();
  host.mode.setToolsExpanded(true);
  const restored = host.render();
  expect(native.test(restored), restored).toBe(loss === "sibling");
  expect(restored).toContain("FILE b");
});

it.each(["outcome", "replacement", "removal", "deletion"])("rechecks native Flat descendants after a recorder %s", async change => {
  const {host, result} = await runNestedActivity(false, "flat", {noGrouping: true, showCodeSections: false,
    innerCode: change === "deletion" ? "fixture" + " ".repeat(9100) : "fixture"});
  const nested = result.nestedCalls!;
  if (change === "deletion") expect(nested.calls[1]?.argumentsBytes).toBeGreaterThan(8192);
  const at = nested.calls.findIndex(row => row.id === "code/2/1");
  const member = nested.calls[at]!;
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("FILE d");
  if (change === "outcome") Object.assign(member, {status: "error"});
  else if (change === "replacement") Object.assign(result, {nestedCalls: structuredClone(nested)});
  else if (change === "deletion") Reflect.deleteProperty(result, "nestedCalls");
  else nested.calls.splice(at, 1);
  host.mode.chatContainer.invalidate();
  const interrupted = host.render();
  expect(interrupted).not.toContain("FILE d");
  if (change === "outcome") expect(interrupted).toContain("FILE b");
  Object.defineProperty(result, "nestedCalls", {value: nested, configurable: true});
  if (change === "outcome") Object.assign(member, {status: "ok"});
  if (change === "removal") nested.calls.splice(at, 0, member);
  host.mode.chatContainer.invalidate();
  host.mode.setToolsExpanded(true);
  const after = host.render();
  expect(after.includes("FILE d"), after).toBe(change === "outcome");
});

it.each(["items", "flat"] as const)("isolates a rejected saved Read from a verified sibling (%s)", async layout => {
  const {host, result} = await runNestedActivity(false, layout, {outerExec: true, rejectRead: true, noGrouping: true});
  expect(result.nestedCalls?.calls[1]).toMatchObject({arguments: "string.txt", status: "error"});
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("FILE b");
});

it("preserves a native script's own fields independently of the bounded flat receipt", async () => {
  const {host} = await runNestedActivity(false, "items", {showCodeSections: true, checkShape: true});
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("INTACT SCRIPT");
});

it("keeps the direct oversized native script available in nested layout", async () => {
  const {host} = await runNestedActivity(false, "items", {oversized: true, showCodeSections: true});
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("INNER OUTPUT ONLY");
});

it("keeps a failed scope visible when its own output exceeded the live retention budget", async () => {
  const {host} = await runNestedActivity(true, "flat", {oversized: true, showCodeSections: true});
  expect(click(host, host.lines(), /Read (?:5 files|\(5 calls)/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Script failed.*exec/)?.handled).toBe(true);
  expect(host.render()).toContain("Script failure details unavailable");
  expect(host.render()).not.toContain("INNER FAILURE");
});

it("keeps a yielded inner cell as a boundary even though its recorded child succeeded", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, yielded: true, showCodeSections: false});
  const summaries = vi.spyOn(codeSummary, "childSummary");
  expect(host.render()).toContain("Yielded");
  const retained = summaries.mock.calls.map(([record]) => record).filter(record => record.id === "code/2/1" || record.id === "code/2");
  summaries.mockRestore();
  // Each preparation and exit uses fresh records; a reused record is the same observation.
  expect(retained.some(member => member.id === "code/2/1")).toBe(true);
  expect(new Set(retained).size).toBe(retained.length);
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
  const {host} = await runNestedActivity(false, "flat", {...options, showCodeSections: false});
  expect(host.render()).toMatch(/Read (?:5 files|\(5 calls)/);
  host.mode.setToolsExpanded(true);
  const rendered = host.render();
  expect(rendered).toContain("FILE b");
  expect(rendered).toMatch(/Read.*d\.txt/);
  expect(rendered).not.toMatch(/FILE d|OUTER PRINT ONLY|INNER OUTPUT ONLY/);

  if (options.outerExec) {
    host.draw();
    const restored = host.render();
    expect(restored.match(/\b2 reads\b|Read (?:2 files|\(2 calls)/g)).toHaveLength(2);
    expect(restored).toContain("REDACTED CHILD");
    expect(restored).not.toMatch(/FILE d|Read.*d\.txt|INNER OUTPUT ONLY/);
  }
});

it("keeps the same flat rows visible to keyboard and pointer, then withdraws them before paint", async () => {
  const {host, result} = await runNestedActivity(true, "flat", {omitFirst: true, showCodeSections: true});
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
    expect(expanded).toContain("1/7");
    expect(expanded.match(/Read 4 files/g)).toHaveLength(1);
    expect(expanded.indexOf("c.txt")).toBeLessThan(expanded.indexOf("d.txt"));
    expect(expanded).toContain("Script failed — exec (call 2)");

    expect(click(host, host.lines(), /Read.*d\.txt/)?.handled).toBe(true);
    const oldFrame = host.lines();
    expect(oldFrame.join("\n")).toContain("FILE d");
    expect(oldFrame.join("\n")).not.toMatch(/FILE [abce]/);

    const oldLeafId = host.manager.getLeafId();
    const entry = host.manager.getBranch().find(candidate => candidate.type === "message" && candidate.message === result)!;
    host.manager.branch(entry.parentId!);
    await runner.emit({type: "session_tree", oldLeafId, newLeafId: entry.parentId!});
    expect(navigation()).not.toMatch(/Read 4 files|d\.txt|Script failed|Script details/);
    expect(click(host, oldFrame, /Script failed — exec/)?.handled).toBe(true);
    expect(host.render()).not.toMatch(/FILE d|Read 4 files|INNER FAILURE/);
  } finally {
    navigator.handleInput!("\x1b");
    await opened;
  }
});

function codeSettings(host: TestHost) {
  const runner = host.owner.session.extensionRunner, context = runner.createCommandContext();
  vi.spyOn(context.ui, "custom").mockResolvedValue(undefined);
  const select = vi.spyOn(context.ui, "select");
  return async (from: string, to: string, setting = "Tool calls in Codemode") => {
    for (const choice of ["Tools & groups", setting + ": " + from, to, "Back", "Save"])
      select.mockResolvedValueOnce(choice);
    await runner.getCommand("transcript-ui")!.handler("settings", context);
  };
}

it("ignores unconfirmed Code arguments and a conflicting current registry on replay", async () => {
  const host = await compactionFixture({code: true, codeLayout: "items", groupingStyle: "none"});
  const parameters = {type: "object", required: ["code"], properties: {code: {type: "number"}}};
  host.manager.appendMessage({role: "system", content: "", timestamp: 0,
    toolsAdded: [{name: "codemode", description: "Not a program", parameters}]});

  for (const stopReason of ["aborted", "length", "toolUse"] as const) {
    const content = [{code: "return 1"}, {}].map((args, index) => ({
      ...call(stopReason + index, "codemode", args), ...(stopReason === "toolUse" ? {argumentsError: "invalid argument"} : {}),
    }));
    host.manager.appendMessage({role: "assistant", content, api: "openai-codex-responses",
      provider: "openai-codex", model: "fixture", usage: usage(), stopReason, timestamp: 1});
  }
  await host.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: host.manager.getLeafId()});
  host.draw();
  expect(host.lines().filter(line => line.includes("▸")).map(line => line.trim())).toEqual(Array(6).fill("▸ codemode"));
});

it("keeps nested section choices separate from bulk changes while hidden", async () => {
  const {host} = await runNestedActivity(false, "items", {noGrouping: true, showCodeSections: true});
  const change = codeSettings(host);
  expect(click(host, host.lines(), /Ran code/)?.handled).toBe(true);
  expect(click(host, host.lines(), /▸ Call$/)?.handled).toBe(true);
  expect(click(host, host.lines(), /▸ Script output/)?.handled).toBe(true);
  expect(host.render()).toContain("OUTER PRINT ONLY");

  await change("Show", "Hide", "Call & script output");
  host.mode.setToolsExpanded(true);
  host.mode.setToolsExpanded(false);
  expect(click(host, host.lines(), /Ran code/)?.handled).toBe(true);
  expect(host.render()).not.toMatch(/▾ Call|Script output|OUTER PRINT ONLY/);

  await change("Hide", "Show", "Call & script output");
  const shown = host.render();
  expect(shown).toContain("▾ Call");
  expect(shown).toContain("OUTER PRINT ONLY");
  expect(shown).not.toContain("FILE b");
});

it("restores promoted call and script folds independently after Original", async () => {
  const {host, starts, result} = await runNestedActivity(false, "flat", {noGrouping: true, showCodeSections: true});
  const count = starts.length;
  const change = codeSettings(host);

  expect(click(host, host.lines(), /Read .*?b\.txt/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Script details — exec/)?.handled).toBe(true);
  const checkFolds = () => {
    const visible = host.render();
    expect(visible).toContain("FILE b");
    expect(visible).toContain("INNER OUTPUT ONLY");
    expect(visible).not.toMatch(/FILE [acde]|OUTER PRINT ONLY/);
  };
  checkFolds();
  await change("Separate (flat)", "Original");
  expect(host.render()).not.toMatch(/Script details|FILE b/);
  await change("Original", "Separate (flat)");
  checkFolds();

  await change("Show", "Hide", "Call & script output");
  expect(host.render()).not.toContain("Script details");
  await change("Hide", "Show", "Call & script output");
  checkFolds();

  await change("Separate (flat)", "Original");
  const leaf = host.manager.getLeafId()!, runner = host.owner.session.extensionRunner;
  Object.assign(result.details as object, {deliveryPending: true});
  await runner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  await change("Original", "Separate (flat)");
  expect(host.render()).not.toMatch(/Script details|FILE b|INNER OUTPUT ONLY/);
  expect(starts).toHaveLength(count);
});

it.each(["script", "read"] as const)("keeps a verified live target when the %s trace expires", async expired => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, expired, noGrouping: true});
  const child = result.nestedCalls?.calls.find(record => record.id === "code/2/1");
  expect(child?.arguments).toBeUndefined();
  expect(child?.argumentsBytes).toBeGreaterThan(8192);
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("d.txt");
  expect(host.render()).not.toContain("FILE d");
});

const editInput = "*** Begin Patch\n*** Update File: d.txt\n@@\n-old line\n+new line\n*** End Patch";
const largeEdit = editInput.replace("+new line", "+new line " + "x".repeat(9_100));

it.each([false, true])("keeps a nested script's output across narrow fallback and resize (outer exec: %s)", async outerExec => {
  const presentation = nextPresentation();
  const {host} = await runNestedActivity(false, "flat", {outerExec, noGrouping: true, showCodeSections: true, narrowFailure: true});
  host.mode.setToolsExpanded(true);
  const wide = host.render();
  expect(wide).toContain("INNER OUTPUT ONLY");
  const narrow = () => host.mode.chatContainer.render(67).map(stripTerminalSequences);
  const measured = presentation().measureLayout(narrow);
  expect(measured.join("\n")).toContain("INNER OUTPUT ONLY");
  const drawn = narrow();
  expect(drawn.join("\n")).toContain("INNER OUTPUT ONLY");
  expect(measured).toEqual(drawn);
  expect(host.render()).toContain("INNER OUTPUT ONLY");
});

it.each(["expired", "redacted"])("shows a verified nested patch when the script response is %s", async loss => {
  const {host} = await runNestedActivity(false, "flat", {outerExec: true, noGrouping: true, showCodeSections: false,
    ...(loss === "expired" ? {expired: "script", leafPatch: largeEdit} : {redact: true, leafPatch: editInput})});
  host.mode.setToolsExpanded(true);
  const visible = host.render();
  expect(visible).toContain("Requested changes");
  expect(visible).toContain("-old line");
  expect(visible).not.toContain("NATIVE PATCH");
  expect(host.render()).toBe(visible);
});

it.each([false, true])("checks a native Flat descendant after both tool renderers fail (preview fails: %s)", async failPreview => {
  const {host, result} = await runNestedActivity(false, "flat", {noGrouping: true, showCodeSections: false, leafPatch: largeEdit});
  const leaf = result.nestedCalls!.calls.find(row => row.name === "apply_patch")!;
  expect(leaf.arguments).toBeUndefined();
  const render = ToolExecutionComponent.prototype.render;
  const spy = vi.spyOn(ToolExecutionComponent.prototype, "render").mockImplementation(function(this: ToolExecutionComponent, width) {
    if (Reflect.get(this, "toolCallId") === leaf.id || failPreview &&
        Reflect.get(this, "toolName") === "pi-transcript-ui:codemode-output" &&
        JSON.stringify(Reflect.get(this, "result")?.content)?.includes("PATCH RECEIPT")) throw Error("renderer failed");
    return render.call(this, width);
  });
  try {
    host.mode.setToolsExpanded(true);
    const first = host.render();
    expect(first).toContain("Requested changes");
    expect(first.includes("PATCH RECEIPT")).toBe(!failPreview);
    if (failPreview) expect(first).toContain("Detailed result unavailable");
    expect(host.render()).toBe(first);
  } finally { spy.mockRestore(); }
});

it("reuses the displayed child bodies when an omitted patch has its native renderer", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, noGrouping: true,
    showCodeSections: false, leafPatch: largeEdit});
  const leaf = result.nestedCalls!.calls.find(row => row.id === "code/2/1")!;
  expect(leaf.arguments).toBeUndefined();
  host.mode.setToolsExpanded(true);
  const render = vi.spyOn(ToolExecutionComponent.prototype, "render");
  const children = () => render.mock.contexts.filter(card => card instanceof ToolExecutionComponent)
    .map(card => Reflect.get(card, "toolCallId")).filter(id => id?.startsWith("code/"));
  try {
    const visible = host.render();
    expect(visible).toContain("NATIVE PATCH");
    expect(visible).not.toContain("Requested changes");
    expect(children()).toContain("code/2/1");
    render.mockClear();
    expect(host.render()).toBe(visible);
    expect(children()).toEqual([]);
  } finally { render.mockRestore(); }
});

it("retries a refused diff when the saved reply is empty", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, noGrouping: true,
    showCodeSections: false, leafPatch: largeEdit});
  const outer = result.details as {traces: {name: string; result: {details: {traces: {result: unknown}[]}}}[]};
  outer.traces.find(t => t.name === "exec")!.result.details.traces[0]!.result = {content: []};
  host.mode.setToolsExpanded(true);
  const {CodemodeParent} = await import("../../src/codemode/pi.js");
  const permission = vi.spyOn(CodemodeParent.prototype, "permitsPatch").mockReturnValueOnce(false);
  try {
    expect(host.render()).not.toContain("-old line");
    expect(permission).toHaveBeenCalledOnce();
    expect(host.render()).toContain("-old line");
  } finally { permission.mockRestore(); }
});

it("checks the error of a promoted child without a body on invalidation", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, redact: true, noGrouping: true, showCodeSections: false});
  const leaf = result.nestedCalls!.calls.find(row => row.id === "code/2/1")!;
  Object.assign(leaf, {error: "EARLIER DIAGNOSTIC"});
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("EARLIER DIAGNOSTIC");
  Reflect.deleteProperty(leaf, "error");
  host.mode.chatContainer.invalidate();
  const now = host.render();
  expect(now).toContain("d.txt");
  expect(now).not.toContain("EARLIER DIAGNOSTIC");
  expect(host.render()).toContain("Status: ok");
});

it("rejects a protected nested delivery even with a matching live script observation", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, noGrouping: true});
  const details = result.details as {traces: {result: {details: {opaqueDeliveryId?: string}}}[]};
  const script = details.traces[1]!.result.details;
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("FILE d");
  script.opaqueDeliveryId = "protected";
  host.mode.chatContainer.invalidate();
  expect(host.render()).not.toContain("d.txt");
  delete script.opaqueDeliveryId;
  host.mode.chatContainer.invalidate();
  const restored = host.render();
  expect(restored).toContain("d.txt");
  expect(restored).toMatch(/Saved preview\s+FILE d/);
  expect(restored).not.toContain("Read d.txt (1 line)");
});

it.each(["changed", "omitted", "withdrawn"])("rechecks a native request %s before the first flat draw", async change => {
  const {host, result} = await runNestedActivity(false, "items", {onlyRead: true, noGrouping: true});
  const child = result.nestedCalls?.calls[0];
  if (!child?.arguments) throw new Error("Expected a recorded read request");
  const leaf = host.manager.getLeafId();
  const recheck = () => host.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const original = child.arguments;
  if (change === "changed") Object.assign(child, {arguments: {path: "other.txt"}});
  else {
    Reflect.deleteProperty(child, "arguments");
    if (change === "omitted") Object.assign(child, {argumentsBytes: 9000});
    Object.assign(result.nestedCalls!, {complete: false});
  }
  await recheck();
  Reflect.deleteProperty(child, "argumentsBytes");
  Object.assign(child, {arguments: original});
  Object.assign(result.nestedCalls!, {complete: true});
  await recheck();

  await codeSettings(host)("Separate (nested)", "Separate (flat)");
  expect(click(host, host.lines(), /Read .*?b\.txt/)?.handled).toBe(true);
  expect(host.render().includes("FILE b")).toBe(change !== "withdrawn");
});

it.each(["direct", "session_tree"])("observes a native card replacement between draws (%s)", async update => {
  const {host, result, starts} = await runNestedActivity(false, "flat", {onlyRead: true, noGrouping: true});
  const count = starts.length;
  expect(click(host, host.lines(), /Read .*?b\.txt/)?.handled).toBe(true);
  expect(host.render()).toMatch(/▾ Read .*?b\.txt/);
  expect(host.render()).toContain("FILE b");

  if (update === "direct") {
    const card = host.mode.chatContainer.children.map(slot => Reflect.get(slot, "original") ?? slot)
      .find(tool => tool instanceof ToolExecutionComponent && Reflect.get(tool, "toolCallId") === "code");
    if (!(card instanceof ToolExecutionComponent)) throw new Error("Expected a mounted Codemode call");
    const {nestedCalls, details} = result;
    if (!nestedCalls || !details || typeof details !== "object" || !("calls" in details) || !Array.isArray(details.calls))
      throw new Error("Expected native call records");

    const recorded = nestedCalls.calls, reported = details.calls;
    Object.assign(nestedCalls, {calls: []});
    details.calls = [];
    card.updateResult(result, false);
    Object.assign(nestedCalls, {calls: recorded});
    details.calls = reported;
    card.updateResult(result, false);
  } else {
    const entry = host.manager.getBranch().find(row => row.type === "message" && row.message === result);
    if (entry?.type !== "message") throw new Error("Expected the saved Codemode result");
    const leaf = host.manager.getLeafId();
    const settle = () => host.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
    entry.message = {...result, nestedCalls: {complete: true, calls: []}, details: {calls: []}};
    await settle();
    entry.message = result;
    await settle();
  }

  expect(host.render()).toMatch(/▸ Read .*?b\.txt/);
  expect(click(host, host.lines(), /Read .*?b\.txt/)?.handled).toBe(true);
  expect(host.render()).toMatch(/▾ Read .*?b\.txt/);
  expect(host.render()).not.toContain("FILE b");
  expect(starts).toHaveLength(count);
});

it("retires a replaced flat script and its children without resetting their siblings", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {outerExec: true, noGrouping: true, showCodeSections: true});
  host.draw();
  const leaf = host.manager.getLeafId(), runner = host.owner.session.extensionRunner;
  const recheck = () => runner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  const inner = result.nestedCalls!.calls.find(call => call.id === "code/2")!;
  for (const pattern of [/Read .*?b\.txt/, /Read .*?d\.txt/, /Script details — exec/, /Script details$/])
    expect(click(host, host.lines(), pattern)?.handled).toBe(true);
  const before = host.render();
  for (const label of ["FILE b", "FILE d", "INNER OUTPUT ONLY", "OUTER PRINT ONLY"]) expect(before).toContain(label);

  Object.assign(inner, {name: "other_exec"});
  await recheck();
  Object.assign(inner, {name: "exec"});
  await recheck();

  const after = host.render();
  expect(after).toContain("FILE b");
  expect(after).toContain("OUTER PRINT ONLY");
  expect(after).toContain("▸ Script details — exec");
  expect(after).not.toMatch(/FILE d|INNER OUTPUT ONLY/);
});

it("keeps the flat layout a profile choice and switches layouts without changing Pi's invocations", async () => {
  const {host, result} = await runNestedActivity(false, "items", {showCodeSections: true});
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
  const choose = ["Tools & groups", "Call & script output: Show", "Hide",
    "Tool calls in Codemode: Separate (nested)", "Separate (flat)", "Back"];
  await edit(...choose, "Cancel");
  expect(await readFile(settings, "utf8")).toBe(initial);
  await edit(...choose, "Save");
  const savedJson = async () => JSON.parse(await readFile(settings, "utf8")) as unknown;
  const readProfile = async () => selectedProfile(parseSettingsDocument(await savedJson()));
  expect(await savedJson()).toMatchObject({version: 1, display: {codemode: "flat", showCodeSections: false}});
  expect(host.render()).toContain("Read 5 files");
  host.mode.setToolsExpanded(true);
  expect(host.render().match(/FILE [a-e]/g)).toEqual(["FILE a", "FILE b", "FILE c", "FILE d", "FILE e"]);
  host.mode.setToolsExpanded(false);

  await edit("Tools & groups", "Tool calls in Codemode: Separate (flat)", "Original", "Back", "Save as new profile…");
  expect(await savedJson()).toMatchObject({version: 2});
  expect((await readProfile()).settings.display).toMatchObject({codemode: "native", showCodeSections: false});
  select.mockClear();
  await edit("Tools & groups", "Back", "Cancel");
  const originalOptions = select.mock.calls.find(([, choices]) => choices.includes("Tool calls in Codemode: Original"))?.[1];
  expect(originalOptions).toBeDefined();
  expect(originalOptions?.some(choice => choice.startsWith("Call & script output:"))).toBe(false);
  host.mode.setToolsExpanded(true);
  expect(host.render()).toContain("OUTER PRINT ONLY");
  await edit("Profile: Original Code…", "Use Default");
  await edit("Appearance", "Transcript appearance: Classic", "Codex-like", "Back", "Save");
  expect((await readProfile()).settings.display).toMatchObject({codemode: "flat", messageAppearance: "codex", showCodeSections: false});
  expect(result).toEqual(original);
});

it("rechecks a saved result whose eligibility changed without a new message or card", async () => {
  const {host, result} = await runNestedActivity(false, "flat", {onlyRead: true, showCodeSections: true});
  host.draw();
  expect(host.render()).toMatch(/Read(?: 3 files| \(3 calls)/);
  expect(click(host, host.lines(), /Read(?: 3 files| \(3 calls)/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Read.*b\.txt/)?.handled).toBe(true);
  expect(click(host, host.lines(), /Script details$/)?.handled).toBe(true);
  const checkFolds = () => {
    const visible = host.render();
    expect(visible).toContain("Detailed result unavailable");
    expect(visible).toContain("OUTER PRINT ONLY");
  };
  checkFolds();

  const leaf = host.manager.getLeafId()!, runner = host.owner.session.extensionRunner;
  const recheck = () => runner.emit({type: "session_tree", oldLeafId: leaf, newLeafId: leaf});
  await recheck();
  checkFolds();

  const change = codeSettings(host);
  await change("Separate (flat)", "Original");
  await recheck();
  await change("Original", "Separate (flat)");
  checkFolds();

  expect(result.details).toBeTypeOf("object");
  Object.assign(result.details as object, {deliveryPending: true});
  await recheck();
  const rendered = host.render();
  expect(rendered).not.toMatch(/Read(?: 3 files| \(3 calls)/);
  expect(rendered).not.toMatch(/Script details|OUTER PRINT ONLY/);
  expect(rendered).toMatch(/Code|codemode/i);
});

it("suspends a folded mixed group while Original exposes its direct members", async () => {
  const {host} = await runNestedActivity(false, "flat", {showCodeSections: true});
  const change = codeSettings(host);
  const toggle = (row: RegExp) => expect(click(host, host.lines(), row)?.handled).toBe(true);
  toggle(/Read 5 files/);
  toggle(/Read .*?a\.txt/);
  toggle(/Read .*?b\.txt/);
  expect(host.render()).toContain("FILE b");
  toggle(/Read 5 files/);

  await change("Separate (flat)", "Original");
  expect(host.render()).toContain("FILE a");
  await change("Original", "Separate (flat)");
  expect(host.render()).not.toMatch(/FILE [ab]/);
  toggle(/Read 5 files/);
  expect(host.render()).toContain("FILE a");
  expect(host.render()).toContain("FILE b");
});

it("keeps one choice for a group that remains visible across layouts", async () => {
  const {host} = await runNestedActivity(false, "flat", {commandsAround: true, printOnly: true, showCodeSections: false});
  const change = codeSettings(host);
  const group = /Ran 2 commands · Ran 1 script/;
  expect(click(host, host.lines(), group)?.handled).toBe(true);
  await change("Separate (flat)", "Original");
  expect(host.render()).toContain("printf before");
  expect(click(host, host.lines(), group)?.handled).toBe(true);
  await change("Original", "Separate (flat)");
  expect(host.render()).toMatch(/▸ Ran 2 commands · Ran 1 script/);
});
