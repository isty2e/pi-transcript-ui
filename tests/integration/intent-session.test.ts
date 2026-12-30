import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, getPackageDir, initTheme, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import transcriptUi from "../../src/index.js";
import { INTENT_ENTRY } from "../../src/intent-transport.js";
import { compactionFixture, usage } from "./fixtures/compaction.js";
import { nativeTool, nativeTranscript } from "./fixtures/native-components.js";

it("preserves native arguments and saved purpose with no attached tool view", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcript-session-"));
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", join(dir, "transcript-settings.json"));
  const requests: Record<string, any>[] = [];
  const executed: unknown[] = [], prepared: unknown[] = [], errors: unknown[] = [];
  const schema = Object.freeze({ type: "object", properties: Object.freeze({ value: { type: "string" } }), required: ["value"], additionalProperties: false });
  const aiPackage = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")));
  if (!aiPackage) throw new Error("Host Pi AI package was not found");
  const validatorPath = new URL("./dist/utils/validation.js", pathToFileURL(aiPackage)).href;
  const { validateToolArguments } = await import(validatorPath);
  validateToolArguments({ name: "strict_fixture", parameters: schema }, { name: "strict_fixture", arguments: { value: "prime cache" } });
  const purposeWithoutView = "Record purpose without tool rows";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const index = requests.length;
    const purpose = index === 1 ? "Verify native execution contracts" : index === 5 ? "" : index === 7 ? null :
      index === 9 ? purposeWithoutView : undefined;
    const delta = index % 2 === 1 ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${index}`, type: "function", function: {
      name: "strict_fixture", arguments: JSON.stringify({ value: "native", ...(purpose === undefined ? {} : { displaySummary: purpose }) }),
    } }] } : { role: "assistant", content: "Done" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: `response_${index}`, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: `response_${index}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: index % 2 === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture address");
  const model = { id: "intent-fixture", name: "Intent Fixture", provider: "intent-fixture", api: "openai-completions" as const,
    baseUrl: `http://127.0.0.1:${address.port}/v1`, reasoning: false, input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
  const fixture = (pi: ExtensionAPI) => {
    pi.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, apiKey: "local-fixture-not-a-secret", models: [model] });
    pi.registerTool({ name: "strict_fixture", label: "Strict Fixture", description: "Test original strict preparation", parameters: schema as never,
      prepareArguments(args) { prepared.push(structuredClone(args)); return { ...(args as { value: string }), value: "prepared" } as never; },
      async execute(_id, args) { executed.push(structuredClone(args)); return { content: [{ type: "text", text: "Native success" }], details: {} }; },
    });
  };
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
    noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: [fixture, transcriptUi] });
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models"), refreshOnCreate: false });
    ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, model, modelRuntime: runtime, resourceLoader: loader,
      settingsManager, tools: ["strict_fixture"], sessionManager: SessionManager.create(dir, join(dir, "sessions")) }));
    await session.bindExtensions({ mode: "json", onError: (error) => errors.push(error) });
    await session.prompt("Call strict_fixture");
    expect(errors).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.tools[0].function.parameters.properties.displaySummary).toMatchObject({ type: "string", maxLength: 48 });
    expect(requests[0]!.tools[0].function.parameters.required).toEqual(["value"]);
    expect(prepared).toEqual([{ value: "native" }]);
    expect(executed).toEqual([{ value: "prepared" }]);
    const entries = session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === INTENT_ENTRY);
    expect(entries).toHaveLength(1);
    expect((entries[0] as { data: unknown }).data).toEqual([{ toolCallId: "call_1", text: "Verify native execution contracts", source: "model" }]);
    const persisted = await readFile(session.sessionManager.getSessionFile()!, "utf8");
    expect(persisted).toContain(INTENT_ENTRY);
    const assistant = session.messages.find((message) => message.role === "assistant");
    expect(assistant?.content).toContainEqual(expect.objectContaining({ type: "toolCall", arguments: { value: "native" } }));
    await session.reload();
    await session.prompt("Call strict_fixture again after reload");
    expect(errors).toEqual([]);
    expect(prepared).toEqual([{ value: "native" }, { value: "native" }]);
    expect(executed).toEqual([{ value: "prepared" }, { value: "prepared" }]);
    expect(session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === INTENT_ENTRY)).toHaveLength(1);
    await session.prompt("Call strict_fixture with empty intent");
    await session.prompt("Call strict_fixture with null intent");
    expect(errors).toEqual([]);
    expect(prepared).toEqual(Array(4).fill({ value: "native" }));
    expect(executed).toEqual(Array(4).fill({ value: "prepared" }));
    expect(session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === INTENT_ENTRY)).toHaveLength(1);
    expect(schema.properties).toEqual({ value: { type: "string" } });
    validateToolArguments({ name: "strict_fixture", parameters: schema }, { name: "strict_fixture", arguments: { value: "still cached" } });
    expect(() => validateToolArguments({ name: "strict_fixture", parameters: schema }, { name: "strict_fixture", arguments: { value: "native", displaySummary: "must not reach native validator" } })).toThrow();

    initTheme("dark", false);
    const {root, chat} = nativeTranscript();
    const native = nativeTool({name: "strict_fixture", id: "call_9", args: {value: "native"}, definition: undefined});
    native.updateResult({content: [{type: "text", text: "Native success"}], isError: false});
    chat.addChild(native);
    const fallback = chat.render(120);
    let widgetHost: {children?: typeof root.children; requestRender(): void} = {requestRender() {}};
    const notify = vi.fn();
    const uiContext = {
      theme: {bold: (value: string) => value, fg: (_color: string, value: string) => value},
      notify,
      setWidget(_key: string, content: unknown) { if (typeof content === "function") content(widgetHost); },
    } as unknown as ExtensionUIContext;
    try {
      await session.bindExtensions({mode: "tui", uiContext});
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("original tool display"), "info");
      await session.prompt("Call strict_fixture with tool presentation unavailable");
      expect(requests).toHaveLength(10);
      expect(requests[8]!.tools[0].function.parameters.properties.displaySummary).toMatchObject({type: "string"});
      expect(prepared).toEqual(Array(5).fill({value: "native"}));
      expect(executed).toEqual(Array(5).fill({value: "prepared"}));
      expect(errors).toEqual([]);
      expect(session.messages.flatMap(message => message.role === "assistant" ? message.content : [])).toContainEqual(
        expect.objectContaining({type: "toolCall", id: "call_9", arguments: {value: "native"}}));
      expect(session.sessionManager.getBranch()).toContainEqual(expect.objectContaining({customType: INTENT_ENTRY, data: [
        {toolCallId: "call_9", text: purposeWithoutView, source: "model"},
      ]}));
      expect(chat.render(120)).toEqual(fallback);

      const stored = session.sessionManager.getBranch().flatMap(entry =>
        entry.type === "message" && entry.message.role === "assistant" ? entry.message.content : [])
        .find(part => part.type === "toolCall" && part.id === "call_9");
      if (stored?.type !== "toolCall") throw new Error("Missing stored call");
      native.updateArgs(stored.arguments);
      widgetHost = {children: root.children, requestRender() {}};
      await session.reload();
      expect(chat.render(120).map(stripTerminalSequences).join("\n")).toContain(purposeWithoutView);
      expect(errors).toEqual([]);
    } finally {
      await session.extensionRunner.emit({type: "session_shutdown", reason: "quit"});
    }
  } finally {
    session?.dispose();
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it("keeps the purpose and result on the successful retry across a replay and remount", async () => {
  const f = await compactionFixture({extraTools: ["bash"], groupingStyle: "none"});
  for (const stopReason of ["aborted", "toolUse"] as const) {
    f.manager.appendCustomEntry(INTENT_ENTRY, [{toolCallId: "retry", text: stopReason === "aborted" ? "discarded purpose" : "retry purpose", source: "model"}]);
    f.manager.appendMessage({role: "assistant", content: [{type: "toolCall", name: "bash", id: "retry", arguments: {command: "echo repeated"}}],
      api: "openai-codex-responses", provider: "openai-codex", model: "fixture", usage: usage(), stopReason, timestamp: 1});
  }
  f.manager.appendMessage({role: "toolResult", toolCallId: "retry", toolName: "bash", isError: false, timestamp: 2,
    content: [{type: "text", text: "RETRY OUTPUT"}]});
  const leaf = f.manager.getLeafId();
  await f.owner.session.extensionRunner.emit({type: "session_tree", oldLeafId: null, newLeafId: leaf});
  for (const expanded of [false, true]) {
    f.draw();
    f.mode.setToolsExpanded(expanded);
    const shown = f.render();
    expect(shown).not.toContain("discarded purpose");
    expect(shown.match(/retry purpose/g)).toHaveLength(1);
    expect(shown.includes("RETRY OUTPUT")).toBe(expanded);
  }
  expect(f.manager.getLeafId()).toBe(leaf);
});
