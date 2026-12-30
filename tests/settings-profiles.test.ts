import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSettings, parseSettingsDocument, selectedProfile, singleProfileSettings, SettingsFile,
  type SettingsDocument, type SettingsProfile,
} from "../src/settings.js";
import { editSettings } from "../src/settings-ui.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, {recursive: true, force: true}))); });
async function store() {
  const dir = await mkdtemp(join(tmpdir(), "transcript-profiles-"));
  dirs.push(dir);
  return new SettingsFile(join(dir, "settings.json"));
}

function dialog(selections: string[], name?: string, inspect?: (title: string, items: string[]) => void) {
  return {custom: vi.fn(), editor: vi.fn(), notify: vi.fn(), input: vi.fn().mockResolvedValue(name),
    select: vi.fn(async (title: string, items: string[]) => {
      inspect?.(title, items);
      const choice = selections.shift();
      expect(items).toContain(choice);
      return choice;
    })};
}

function twoProfiles(): SettingsDocument {
  const document = singleProfileSettings();
  const settings = defaultSettings();
  settings.display.messageAppearance = "claude";
  return {...document, profiles: [...document.profiles, {id: "trial", name: "Claude Trial", settings}]};
}

it("copies a complete unsaved draft and switches back to the unchanged saved setup", async () => {
  const file = await store();
  const settings = defaultSettings();
  settings.grouping.style = "none";
  settings.grouping.rules = [{matchAny: {tools: ["read"]}, heading: {completed: "Opened"}},
    {matchAny: {operations: ["file-change"]}}];
  settings.grouping.standalone = ["shell_command"];
  settings.intent = {enabled: true, language: "en", maxLength: 89};
  settings.display = {...settings.display, messageAppearance: "codex", toolRowStyle: "codex",
    toolFailureEmphasis: "marker-and-text", codemode: "flat", rowMaxWidth: 99, toolDuration: false};

  const v1 = JSON.stringify({version: 1, ...settings});
  await writeFile(file.path, v1);
  const loaded = await file.load(), original = selectedProfile(loaded.document);
  const newTrial = await editSettings(dialog(["Appearance", "Transcript appearance: Codex-like", "Claude-like",
    "Back", "Save as new profile…"], "Claude Trial"), loaded.document, original);
  expect(await readFile(file.path, "utf8")).toBe(v1);

  const committed = await file.save(newTrial!.document, loaded.original);
  const trial = selectedProfile(committed);
  expect(newTrial!.applyProfileId).toBe(trial.id);
  expect(trial.settings).toEqual({...settings, display: {...settings.display, messageAppearance: "claude"}});
  expect(committed.profiles.find(profile => profile.id === original.id)).toEqual(original);

  const reloaded = await file.load();
  expect(JSON.parse(reloaded.original!).version).toBe(2);
  const use = await editSettings(dialog(["Profile: Claude Trial…", "Use Default"]), reloaded.document, trial);
  const restored = await file.save(use!.document, reloaded.original);
  expect(use!.applyProfileId).toBe(original.id);
  expect(selectedProfile(restored)).toEqual(original);
  expect(restored.profiles.find(profile => profile.id === trial.id)).toEqual(trial);
});

it.each([1, 2])("round-trips both Auto and an explicit cap for the selected profile in settings v%s", async version => {
  const file = await store();
  const document = version === 1 ? singleProfileSettings() : twoProfiles();
  const profile = selectedProfile(document);
  const edit = await editSettings(dialog(["Summary details", "Total row width: Auto", "Back", "Save"], "120"),
    document, profile);
  await file.save(edit!.document, undefined);

  const loaded = await file.load();
  expect(JSON.parse(loaded.original!).version).toBe(version);
  expect(selectedProfile(loaded.document).settings.display).toEqual({...profile.settings.display, rowMaxWidth: 120});
  expect(loaded.document.profiles.slice(1)).toEqual(document.profiles.slice(1));

  const reset = await editSettings(dialog(["Summary details", "Total row width: 120", "Back", "Save"], "Auto"),
    loaded.document, selectedProfile(loaded.document));
  await file.save(reset!.document, loaded.original);
  expect(selectedProfile((await file.load()).document).settings.display).toEqual(profile.settings.display);
});

it("preserves overlapping Edit rules in a disabled, inactive profile on Save", async () => {
  const file = await store(), {activeProfile, profiles} = twoProfiles();
  const trial = profiles[1]!;
  const rules = [
    {matchAny: {operations: ["edit"]}, heading: {completed: "First"}},
    {matchAny: {operations: ["patch"]}, heading: {completed: "Second"}},
  ];
  const grouping = {...trial.settings.grouping, style: "none", rules};
  const bytes = JSON.stringify({version: 2, activeProfile, profiles: [profiles[0],
    {...trial, settings: {...trial.settings, grouping}}]});
  await writeFile(file.path, bytes);
  const {document, original} = await file.load();
  const expected = {...grouping, rules: [rules[0], {matchAny: {operations: ["edit"]}, heading: {completed: "Second"}}]};
  expect(document.profiles[1]!.settings.grouping).toEqual(expected);
  expect(await readFile(file.path, "utf8")).toBe(bytes);

  const edit = await editSettings(dialog(["Tool purpose", "Generate purpose: on", "Back", "Save"]), document, selectedProfile(document));
  await file.save(edit!.document, original);
  const saved = JSON.parse(await readFile(file.path, "utf8"));
  expect(saved.profiles[0].settings.intent.enabled).toBe(false);
  expect(saved.profiles[1].settings.grouping).toEqual(expected);
});

it.each([1, 2])("rejects a non-string intent language without rewriting settings v%s", async version => {
  const file = await store();
  const base = defaultSettings();
  const invalid = {...base, intent: {...base.intent, language: ["en"]}};
  const document = version === 1 ? {version, ...invalid} : {version, activeProfile: "default", profiles: [
    {id: "default", name: "Default", settings: base},
    {id: "invalid", name: "Invalid", settings: invalid},
  ]};
  const original = JSON.stringify(document);
  await writeFile(file.path, original);

  await expect(file.load()).rejects.toThrow(/intent/i);
  expect(await readFile(file.path, "utf8")).toBe(original);
});

it.each([
  ["Classic", undefined], ["Codex-like", "codex"], ["Claude-like", "claude"],
] as const)("creates a %s profile with the new layout, independent of the saved profile", async (appearance, preset) => {
  const file = await store();
  const {display} = defaultSettings();
  const saved = { ...defaultSettings(), intent: {enabled: false, language: "en", maxLength: 91},
    display: {...display, codemode: "items", showCodeSections: true} };
  const bytes = JSON.stringify({version: 2, activeProfile: "default", profiles: [{id: "default", name: "Default", settings: saved}]});
  await writeFile(file.path, bytes);
  const {document, original} = await file.load();
  expect(selectedProfile(document).settings.display).toMatchObject({codemode: "items", showCodeSections: true});

  const edit = await editSettings(dialog(["Profile: Default…", "New from defaults…", appearance], "Trial"),
    document, selectedProfile(document));
  expect(await readFile(file.path, "utf8")).toBe(bytes);
  await file.save(edit!.document, original);
  const reloaded = (await file.load()).document, trial = selectedProfile(reloaded);
  expect(edit!.applyProfileId).toBe(trial.id);
  expect(trial.settings.display).toMatchObject({codemode: "flat", showCodeSections: false});
  expect(trial.settings.display.messageAppearance).toBe(preset);
  expect(trial.settings.intent.enabled).toBe(true);
  expect(reloaded.profiles.find(profile => profile.id === "default")).toEqual(selectedProfile(document));
});

it.each(["save", "discard", "stay"] as const)("handles a dirty draft on Use: %s", async action => {
  const document = twoProfiles(), current = selectedProfile(document);
  const initial = structuredClone(document);
  const edit = await editSettings(dialog(["Tool purpose", "Generate purpose: on", "Back",
    "Profile: Default…", "Use Claude Trial", action === "save" ? "Save Default and use Claude Trial"
      : action === "discard" ? "Discard changes and use Claude Trial" : "Keep editing",
    ...(action === "stay" ? ["Save"] : [])]), document, current);
  expect(document).toEqual(initial);
  expect(edit?.applyProfileId).toBe(action === "stay" ? current.id : "trial");
  expect(edit?.document.profiles[0]?.settings.intent.enabled).toBe(action === "discard");
});

it("edits the local profile without changing another window's startup choice", async () => {
  const first = twoProfiles(), current = selectedProfile(first);
  const document = {...first, activeProfile: "trial"};
  const edit = await editSettings(dialog(["Summary details", "Tool duration: on", "Back", "Save"], undefined,
    title => { if (title.startsWith("Transcript UI settings\n")) expect(title).toContain("Next session: Claude Trial"); }), document, current);
  expect(edit!.applyProfileId).toBe(current.id);
  expect(edit!.document.activeProfile).toBe("trial");
  expect(edit!.document.profiles[0]?.settings.display.toolDuration).toBe(false);
  expect(selectedProfile(edit!.document)).toEqual(selectedProfile(document));
});

it("can save a removed running profile under a new identity without replacing the startup profile", async () => {
  const first = twoProfiles(), current = selectedProfile(first);
  const document = {activeProfile: "trial", profiles: first.profiles.slice(1)};
  const edit = await editSettings(dialog(["Save as new profile…"], "Recovered", (title, items) => {
    expect(title).toContain("no longer saved");
    expect(items).not.toContain("Save");
  }), document, current);
  expect(edit?.document.profiles[0]).toEqual(document.profiles[0]);
  expect(selectedProfile(edit!.document)).toMatchObject({name: "Recovered", settings: current.settings});
  expect(edit?.applyProfileId).not.toBe(current.id);
});

it("renames by identity and removes only an unused profile after confirmation", async () => {
  const document = twoProfiles(), current = selectedProfile(document);
  const edit = await editSettings(dialog(["Profile: Default…", "Manage profiles…", "Rename a profile…", "Rename Claude Trial"],
    "Comparison"), document, current);
  expect(edit?.applyProfileId).toBeUndefined();
  expect(edit?.document.profiles[1]).toMatchObject({id: "trial", name: "Comparison"});
  const deleted = await editSettings(dialog(["Profile: Default…", "Manage profiles…", "Delete a profile…",
    "Delete Comparison", "Delete Comparison"], undefined, (_title, items) => expect(items).not.toContain("Delete Default")),
    edit!.document, current);
  expect(deleted?.document).toEqual(singleProfileSettings());
});

it("keeps explicit empty highlight separate from inheritance even in a single profile", async () => {
  const file = await store();
  const settings = defaultSettings();
  settings.display.toolFailureEmphasis = [];
  await file.save(singleProfileSettings(settings), undefined);
  const loaded = await file.load();
  expect(JSON.parse(loaded.original!).version).toBe(2);
  expect(selectedProfile(loaded.document).settings.display.toolFailureEmphasis).toEqual([]);

  delete settings.display.toolFailureEmphasis;
  await file.save(singleProfileSettings(settings), loaded.original);
  expect(JSON.parse((await file.load()).original!).version).toBe(1);
});

it("loads a legacy error-text selection as action highlighting", () => {
  const document = singleProfileSettings(), profile = document.profiles[0]!;
  const decoded = parseSettingsDocument({version: 2, ...document, profiles: [{
    ...profile, settings: {...profile.settings, display: {...profile.settings.display, toolFailureEmphasis: ["error-text"]}},
  }]});
  expect(selectedProfile(decoded).settings.display.toolFailureEmphasis).toEqual(["name"]);
});

it.each(["marker-and-text", "whole-summary"] as const)("keeps the v1 %s override when checks are restored across editor visits", async legacy => {
  const file = await store(), settings = defaultSettings();
  settings.display.toolFailureEmphasis = legacy;
  await file.save(singleProfileSettings(settings), undefined);
  const loaded = await file.load();
  const ui = dialog(["Appearance", "Icon: On", "Off", "Back", "Appearance", "Icon: Off", "On", "Back", "Save"]);
  const edit = await editSettings(ui, loaded.document, selectedProfile(loaded.document));
  await file.save(edit!.document, loaded.original);

  const restored = await file.load();
  expect(JSON.parse(restored.original!).version).toBe(1);
  expect(selectedProfile(restored.document).settings.display.toolFailureEmphasis).toBe(legacy);
});

it("does not resurrect a legacy override after resetting to the style default", async () => {
  const settings = defaultSettings();
  settings.display.toolFailureEmphasis = "whole-summary";
  const document = singleProfileSettings(settings);
  const ui = dialog(["Appearance", "Error highlight: Custom", "Style default", "Back", "Appearance",
    "Error highlight: Style default", "Custom", "Icon: On", "Off", "Icon: Off", "On", "Back", "Save"]);
  const edit = await editSettings(ui, document, selectedProfile(document));

  expect(selectedProfile(edit!.document).settings.display.toolFailureEmphasis).toEqual(["icon", "name", "arguments"]);
});

it.each([1, 2])("keeps an independently chosen caption format in settings v%s", async version => {
  const file = await store();
  const document = version === 1 ? singleProfileSettings() : twoProfiles();
  const current = selectedProfile(document);
  const ui = dialog(["Appearance", "Tool caption format: Follow style (Activity)", "Activity",
    "Tool row style: Preset (Classic)", "Claude-like", "Back", "Save"]);
  const edit = await editSettings(ui, document, current);
  await file.save(edit!.document, undefined);
  const loaded = await file.load();
  expect(JSON.parse(loaded.original!).version).toBe(version);
  expect(selectedProfile(loaded.document).settings.display).toMatchObject({
    toolCaptionFormat: "activity", toolRowStyle: "claude",
  });
  expect(loaded.document.profiles.slice(1)).toEqual(document.profiles.slice(1));
});

it("rejects invalid inactive profiles, missing selection and duplicate names or IDs", () => {
  const multiple = twoProfiles(), first = multiple.profiles[0]!, trial = multiple.profiles[1]!;
  const parse = (profiles: readonly SettingsProfile[], activeProfile = first.id) =>
    parseSettingsDocument({version: 2, activeProfile, profiles});
  expect(() => parse(multiple.profiles, "absent")).toThrow(/selected/i);
  expect(() => parse([first, {...trial, name: " Default "}])).toThrow(/unique/i);
  expect(() => parse([first, {...trial, id: first.id}])).toThrow(/unique/i);
  expect(() => parse([first, {...trial, name: "line\nbreak"}])).toThrow(/profile name/i);
  expect(() => parse([first, {...trial, settings: {...trial.settings, display: {...trial.settings.display, rowMaxWidth: 0}}}])).toThrow(/width/i);
});

it("refuses a stale document and a retired session before replacing the settings file", async () => {
  const file = await store();
  const document = twoProfiles();
  await file.save(document, undefined);
  const original = await file.load();
  await file.save({...document, activeProfile: "trial"}, original.original);
  const next = await file.load();

  await expect(file.save(document, original.original)).rejects.toThrow(/changed/i);
  const alive = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
  await expect(file.save(document, next.original, alive)).rejects.toThrow(/session changed/i);
  expect((await file.load()).original).toBe(next.original);
});
