import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DefaultResourceLoader as StructuredLoader, ExtensionRunner as StructuredRunner, getPackageDir as getStructuredPackageDir, VERSION,
  ModelRegistry as StructuredRegistry, ModelRuntime as StructuredRuntime, SessionManager as StructuredSessions,
  SettingsManager as StructuredSettings, type BuildSystemPromptOptions as StructuredPromptOptions,
  type ExtensionError as StructuredError, type ExtensionFactory as StructuredFactory, type ExtensionUIContext as StructuredUI,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionRunner as CompatiblePromptRunner } from "pi-compat-fixture";
import transcriptUi from "../../src/index.js";
import { intentGuideline } from "../../src/intent.js";
import { defaultSettings } from "../../src/settings.js";
import { piCapabilities } from "../fixtures/pi-capabilities.js";

const { buildSystemPrompt: renderStructured } = await import(join(getStructuredPackageDir(), "dist/core/system-prompt.js")) as {
  buildSystemPrompt: (options: StructuredPromptOptions) => string;
};
const sectionName = "pi_transcript_ui_intent";
const structuredTranscriptUi: StructuredFactory = transcriptUi;
let directory: string;
let settingsPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "transcript-prompt-"));
  settingsPath = join(directory, "settings.json");
  vi.stubEnv("PI_TRANSCRIPT_UI_SETTINGS", settingsPath);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function structuredRunner(factories: StructuredFactory[] = [structuredTranscriptUi]) {
  const loader = new StructuredLoader({ cwd: directory, agentDir: directory, settingsManager: StructuredSettings.inMemory(),
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: factories });
  await loader.reload();
  const { extensions, runtime, errors: loadErrors } = loader.getExtensions();
  expect(loadErrors).toEqual([]);
  const models = await StructuredRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null,
    modelsStorePath: join(directory, "models"), refreshOnCreate: false });
  const runner = new StructuredRunner(extensions, runtime, directory, StructuredSessions.inMemory(directory), new StructuredRegistry(models));
  const errors: StructuredError[] = [];
  runner.onError(error => errors.push(error));
  await runner.emit({ type: "session_start", reason: "startup" });
  expect(errors).toEqual([]);
  const capabilities = piCapabilities(VERSION);
  if (capabilities.promptApi === "legacy-string") throw new Error("This suite requires structured system prompts");
  const start = (prompt: string, options: StructuredPromptOptions) => capabilities.promptApi === "structured-trigger"
    ? runner.emitBeforeAgentStart({ messageType: "user", prompt }, options)
    : (runner as unknown as CompatiblePromptRunner).emitBeforeAgentStart(prompt, undefined, options);

  return { runner, errors, start };
}

async function saveIntent(runner: StructuredRunner, selections: string[]) {
  const choices = [...selections];
  const notify = vi.fn();
  runner.setUIContext({ select: async (_title: string, items: string[]) => {
    const choice = choices.shift();
    expect(items).toContain(choice);
    return choice;
  }, notify } as unknown as StructuredUI, "rpc");
  const command = runner.getCommand("transcript-ui");
  if (!command) throw new Error("Transcript UI command was not registered");
  await command.handler("settings", runner.createCommandContext());
  expect(choices).toEqual([]);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining("settings saved:"), "info");
}

it.each(["before", "after"] as const)("composes structured sections when the other extension loads %s transcript-ui", async order => {
  const observations: string[] = [];
  const probe: StructuredFactory = pi => {
    pi.on("before_agent_start", (event, ctx) => {
      event.systemPromptOptions.sections.independent_probe = "Independent extension instructions";
      observations.push(event.systemPrompt);
      expect(ctx.getSystemPrompt()).toBe(event.systemPrompt);
    });
  };
  const { runner, errors, start } = await structuredRunner(order === "before"
    ? [probe, structuredTranscriptUi] : [structuredTranscriptUi, probe]);
  const options: StructuredPromptOptions = { cwd: directory, customPrompt: "Original instructions",
    sections: Object.freeze({ existing: "Existing section instructions" }) };
  let current = options;

  for (let turn = 0; turn < 3; turn++) {
    const result = await start("Inspect the workspace", current);
    current = result.systemPromptOptions;
    const text = renderStructured(current);
    expect(current.forceSystemPrompt).toBeUndefined();
    expect(text).toContain("Original instructions");
    expect(text).toContain("<existing>\nExisting section instructions\n</existing>");
    expect(text).toContain("<independent_probe>\nIndependent extension instructions\n</independent_probe>");
    expect(text.split(intentGuideline("auto"))).toHaveLength(2);
    expect(current.sections?.[sectionName]).toBe(intentGuideline("auto"));
  }

  expect(observations).toHaveLength(3);
  expect(observations.every(text => text.includes("Independent extension instructions"))).toBe(true);
  expect(options.sections).toEqual({ existing: "Existing section instructions" });
  expect(errors).toEqual([]);
});

it("replaces language and removes only its section after saved settings changes, then restores it on re-enable", async () => {
  const { runner, errors, start } = await structuredRunner();
  let result = await start("First turn", { cwd: directory, customPrompt: "Original instructions",
    sections: { unrelated: "Keep this section" } });
  expect(renderStructured(result.systemPromptOptions).split(intentGuideline("auto"))).toHaveLength(2);

  await saveIntent(runner, ["Tool purpose", "Language: auto", "en", "Back", "Save"]);
  result = await start("Next turn", result.systemPromptOptions);
  const english = renderStructured(result.systemPromptOptions);
  expect(english.split(intentGuideline("en"))).toHaveLength(2);
  expect(english).not.toContain(intentGuideline("auto"));
  expect(result.systemPromptOptions.forceSystemPrompt).toBeUndefined();

  await saveIntent(runner, ["Tool purpose", "Generate purpose: on", "Back", "Save"]);
  result = await start("Disabled turn", result.systemPromptOptions);
  const disabled = renderStructured(result.systemPromptOptions);
  expect(disabled).not.toContain("displaySummary");
  expect(result.systemPromptOptions.sections).toEqual({ unrelated: "Keep this section" });
  expect(disabled).toContain("Original instructions");
  expect(disabled).toContain("Keep this section");
  expect(result.systemPromptOptions.forceSystemPrompt).toBeUndefined();

  await saveIntent(runner, ["Tool purpose", "Generate purpose: off", "Back", "Save"]);
  result = await start("Re-enabled turn", result.systemPromptOptions);
  expect(renderStructured(result.systemPromptOptions).split(intentGuideline("en"))).toHaveLength(2);
  expect(result.systemPromptOptions.sections?.unrelated).toBe("Keep this section");
  expect(errors).toEqual([]);
});

it("starts disabled without contributing guidance or altering existing structured sections", async () => {
  const settings = defaultSettings();
  settings.intent.enabled = false;
  await writeFile(settingsPath, JSON.stringify({version: 1, ...settings}));
  const { errors, start } = await structuredRunner();
  const options: StructuredPromptOptions = { cwd: directory, customPrompt: "Original instructions", sections: { other: "Other instructions" } };
  const result = await start("Disabled turn", options);
  expect(renderStructured(result.systemPromptOptions)).toBe(renderStructured(options));
  expect(result.systemPromptOptions.forceSystemPrompt).toBeUndefined();
  expect(errors).toEqual([]);
});

it.each(["before", "after"] as const)("preserves an opaque prompt returned by an extension loaded %s transcript-ui", async order => {
  const opaque: StructuredFactory = pi => {
    pi.on("before_agent_start", () => ({ systemPrompt: "Authoritative opaque prompt" }));
  };
  const { errors, start } = await structuredRunner(order === "before"
    ? [opaque, structuredTranscriptUi] : [structuredTranscriptUi, opaque]);
  const result = await start("First turn", { cwd: directory, sections: { other: "Keep this section" } });
  expect(result.systemPromptOptions.forceSystemPrompt).toBe("Authoritative opaque prompt");
  expect(renderStructured(result.systemPromptOptions)).toBe("Authoritative opaque prompt");
  expect(result.systemPromptOptions.sections?.other).toBe("Keep this section");
  expect(errors).toEqual([]);
});

it("does not clear or append to an explicitly empty forced prompt", async () => {
  const { errors, start } = await structuredRunner();
  const result = await start("First turn", { cwd: directory, forceSystemPrompt: "", sections: { other: "Keep this section" } });
  expect(result.systemPromptOptions.forceSystemPrompt).toBe("");
  expect(renderStructured(result.systemPromptOptions)).toBe("");
  expect(result.systemPromptOptions.sections?.other).toBe("Keep this section");
  expect(errors).toEqual([]);
});
