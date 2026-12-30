import { afterEach, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { AgentSessionRuntime, InteractiveMode, ModelRuntime, SessionManager, SettingsManager, initTheme,
  createAgentSessionServices, createAgentSessionFromServices,
  type AgentSessionEvent, type SessionEntry, type ExtensionAPI, type ExtensionFactory, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Text, stripTerminalSequences, type Component, type Terminal } from "@earendil-works/pi-tui";
import transcriptUi from "../../../src/index.js";
import { COMPACTION_DISPLAY_TYPE } from "../../../src/compaction/producer.js";
import { defaultSettings, type CodeLayout } from "../../../src/settings.js";
import type { GroupingStyle } from "../../../src/grouping-policy.js";

export const checkpointDetails = { strategy: "openai-responses-compaction-v2", provider: "openai-codex", api: "openai-codex-responses",
  model: "fixture", baseUrl: "https://fixture.invalid/v1", createdAt: "2026-10-30T00:00:00Z",
  compactedWindow: [{ type: "compaction", encrypted_content: "owned-fixture-only" }] };
export const usage = () => ({ input: 1200, output: 100, cacheRead: 500, cacheWrite: 0, totalTokens: 1800,
  cost: { input: 0.01, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.013 } });

interface NativeAccess {
  readonly ui: Container & {
    readonly terminal: Terminal;
    requestRender(): void;
    getFocusedComponent(): Component | null;
    queryTerminalColors(): Promise<Record<string, never>>;
  };
  readonly documentContainer: Container;
  readonly chatContainer: Container;
  outputPad?: number;
  readonly sessionManager: SessionManager;
  streamingComponent?: Component | undefined;
  isInitialized: boolean;
  bindCurrentSessionExtensions(): Promise<void>;
  subscribeToAgent(): void;
  renderSessionEntries(entries: SessionEntry[]): unknown;
  handleEvent(event: AgentSessionEvent): Promise<void>;
  rebuildChatFromMessages(): void;
  showSelector(create: (done: () => void) => { component: Component }): void;
  showSettingsSelector(): void;
  setToolsExpanded(value: boolean): void;
  updateAvailableProviderCount(): Promise<void>;
  stop(): void;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) try { await cleanup(); } catch (error) { failures.push(error); }
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  if (failures.length) throw new AggregateError(failures, "Compaction fixture cleanup failed");
});

export async function compactionFixture(options: { product?: boolean; code?: boolean; imageInput?: boolean;
  renderer?: (entry: { data?: unknown }, theme: Theme, expanded: boolean, options: Pi.EntryRenderOptions) => Component | undefined;
  beforeProduct?: ExtensionFactory[]; afterProduct?: ExtensionFactory[]; extraTools?: string[];
  codeLayout?: CodeLayout; groupingStyle?: GroupingStyle; showCodeSections?: boolean;
  requestRender?: () => void; rejectToolAttachment?: boolean; lockChat?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "transcript-compaction-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  const settingsPath = join(directory, "transcript-settings.json");
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", settingsPath);
  if (options.codeLayout || options.groupingStyle || options.showCodeSections !== undefined) {
    const settings = defaultSettings();
    if (options.codeLayout) settings.display.codemode = options.codeLayout;
    if (options.groupingStyle) settings.grouping.style = options.groupingStyle;
    if (options.showCodeSections !== undefined) settings.display.showCodeSections = options.showCodeSections;
    await writeFile(settingsPath, JSON.stringify({version: 1, ...settings}));
  }
  let requests = 0, starts = 0, writes = 0;
  vi.stubGlobal("fetch", () => { requests++; throw new Error("No model requests in display fixture"); });
  initTheme("dark", false);
  const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null,
    modelsStorePath: join(directory, "models"), refreshOnCreate: false });
  const model = { id: "fixture", name: "fixture", provider: checkpointDetails.provider, api: "openai-codex-responses" as const,
    baseUrl: checkpointDetails.baseUrl, reasoning: false, contextWindow: 100000, maxTokens: 100,
    input: options.imageInput ? ["text" as const, "image" as const] : ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

  // Pi 1.7 split compaction costs from the older cache notice setting.
  const settings = { theme: "dark", outputPad: 0, showCacheMissNotices: true, notices: { compactionCosts: true } } as const;
  const prepareServices = () => createAgentSessionServices({ cwd: directory, agentDir: directory, modelRuntime,
    settingsManager: SettingsManager.inMemory(settings),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [
        ...(options.code ? [Pi.createCodemodeExtension({ models: false })] : []),
        (api: ExtensionAPI) => {
          api.registerEntryRenderer(COMPACTION_DISPLAY_TYPE, (entry, optionsForEntry, theme) => {
            if (options.renderer) return options.renderer(entry, theme, optionsForEntry.expanded, optionsForEntry);
            const data = entry.data as { content: string; kind?: "usage" };
            if (data.kind === "usage") return new Text(theme.fg("dim", data.content), 0, 0);
            const box = new Box(1, 1, text => theme.bg("customMessageBg", text));
            box.addChild(new Text(theme.fg("customMessageLabel", "[compaction]"), 0, 0));
            box.addChild(new Text(data.content, 0, 0));
            return box;
          });
        },
        ...(options.beforeProduct ?? []),
        ...(options.product === false ? [] : [transcriptUi]),
        ...(options.afterProduct ?? []),
      ] } });
  const services = await prepareServices(), manager = SessionManager.inMemory(directory);
  const makeSession = (services: Awaited<ReturnType<typeof prepareServices>>, manager: SessionManager,
    sessionStartEvent?: Parameters<typeof createAgentSessionFromServices>[0]["sessionStartEvent"]) =>
    createAgentSessionFromServices({ services, sessionManager: manager, model,
      tools: [...(options.code ? ["codemode", "read"] : []), ...(options.extraTools ?? [])],
      ...(sessionStartEvent ? { sessionStartEvent } : {}) });
  const { session } = await makeSession(services, manager);
  const owner = new AgentSessionRuntime(session, services, async request => {
    const services = await prepareServices();
    return { ...await makeSession(services, request.sessionManager, request.sessionStartEvent), services, diagnostics: [] };
  });
  const terminal = { columns: 100, rows: 40, kittyProtocolActive: false,
    start() { starts++; }, stop() {}, drainInput: async () => {}, write() { writes++; }, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} } satisfies Terminal;
  const mode = new InteractiveMode(owner, { terminal }) as unknown as NativeAccess;
  mode.ui.requestRender = options.requestRender ?? (() => {});
  mode.ui.queryTerminalColors = async () => ({});
  mode.updateAvailableProviderCount = async () => {};
  mode.ui.addChild(mode.documentContainer); mode.isInitialized = true;
  if (options.lockChat) Object.defineProperty(mode.chatContainer, "render", {value: mode.chatContainer.render, writable: false});
  if (options.rejectToolAttachment) {
    Object.defineProperty(mode.chatContainer, "addChild", {
      value: mode.chatContainer.addChild, configurable: false, writable: false,
    });
  }
  cleanups.push(async () => {
    try {
      await owner.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      expect(requests).toBe(0); expect(starts).toBe(0); expect(writes).toBe(0);
    } finally { mode.stop(); owner.session.dispose(); await rm(directory, { recursive: true, force: true }); }
  });
  await mode.bindCurrentSessionExtensions();
  return {
    directory, owner, mode, modelRuntime, terminal,
    get manager() { return owner.session.sessionManager; },
    lines(width = 100) { return mode.chatContainer.render(width).map(stripTerminalSequences).map(line => line.trimEnd()); },
    render() { return mode.chatContainer.render(100).map(stripTerminalSequences).join("\n"); },
    draw() { mode.chatContainer.clear(); mode.renderSessionEntries(owner.session.sessionManager.buildContextEntries()); },
    checkpoint(summary = "Original checkpoint summary", details: unknown = checkpointDetails, firstKept = "") {
      const id = owner.session.sessionManager.appendCompaction(summary, firstKept, 42123, details, true, usage());
      return owner.session.sessionManager.getEntry(id)!;
    },
    display(id: string, content = "PRODUCER EXPLANATION", kind?: string) {
      return owner.session.sessionManager.appendCustomEntry(COMPACTION_DISPLAY_TYPE,
        { compactionEntryId: id, content, ...(kind === undefined ? {} : { kind }) });
    },
  };
}
