import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactShell } from "./command-preview.ts";
import { APPEARANCE_LABELS, editAppearance } from "./appearance-settings-ui.ts";
import { editGroupingRules, GROUPING_STYLES } from "./grouping-settings-ui.ts";
import type { GroupingStyle } from "./grouping-policy.ts";
import { defaultSettings, MISSING_SHELL_CHOICES, parseProfileName, parseSettings, selectedProfile,
  type Settings, type SettingsDocument, type SettingsProfile } from "./settings.ts";
import { APPEARANCE_PRESETS } from "./transcript-appearance.ts";

type SettingsUI = Pick<ExtensionContext["ui"], "select" | "editor" | "input" | "notify" | "custom">;
const CATEGORIES = ["Tools & groups", "Summary details", "Tool purpose"] as const;
type SettingsCategory = typeof CATEGORIES[number];
const CODEMODE_CHOICES = [
  { value: "items", label: "Separate (nested)" },
  { value: "flat", label: "Separate (flat)" },
  { value: "native", label: "Original" },
] as const;
const CODEMODE_LABEL = "Tool calls in Codemode";
const CODE_SECTIONS_LABEL = "Call & script output";

export interface SettingsEdit {
  readonly document: SettingsDocument;
  readonly applyProfileId?: string;
}

async function askName(ui: SettingsUI, title: string, profiles: readonly SettingsProfile[], existing?: SettingsProfile): Promise<string | undefined> {
  const input = await ui.input(title, existing?.name);
  if (input === undefined) return undefined;
  try {
    const name = parseProfileName(input);
    if (profiles.some(profile => profile.id !== existing?.id && profile.name === name)) throw new Error("A profile already has that name");
    return name;
  } catch (error) { ui.notify(String(error), "error"); return undefined; }
}

async function manageProfiles(ui: SettingsUI, document: SettingsDocument, currentId: string): Promise<SettingsEdit | undefined> {
  const removable = document.profiles.filter(profile => profile.id !== currentId && profile.id !== document.activeProfile);
  const action = await ui.select("Manage profiles", ["Rename a profile…", ...(removable.length ? ["Delete a profile…"] : []), "Back"]);
  if (action === "Rename a profile…") {
    const label = await ui.select("Rename a profile", [...document.profiles.map(profile => `Rename ${profile.name}`), "Back"]);
    const target = document.profiles.find(profile => `Rename ${profile.name}` === label);
    if (!target) return undefined;
    const name = await askName(ui, "New profile name", document.profiles, target);
    if (!name || name === target.name) return undefined;
    return {document: {...document, profiles: document.profiles.map(profile => profile.id === target.id ? {...target, name} : profile)}};
  }
  if (action === "Delete a profile…") {
    const label = await ui.select("Delete a profile", [...removable.map(profile => `Delete ${profile.name}`), "Back"]);
    const target = removable.find(profile => `Delete ${profile.name}` === label);
    if (!target || await ui.select(`Delete ${target.name}?`, ["Cancel", `Delete ${target.name}`]) !== label) return undefined;
    return {document: {...document, profiles: document.profiles.filter(profile => profile.id !== target.id)}};
  }
  return undefined;
}

export async function editSettings(ui: SettingsUI, document: SettingsDocument, current: SettingsProfile,
  inlinePreview = false, autoShell?: CompactShell): Promise<SettingsEdit | undefined> {
  const shellLabels = {auto: `Auto (${autoShell ?? "none"})`, bash: "Bash", zsh: "Zsh", none: "None"};
  const saved = document.profiles.find(profile => profile.id === current.id);
  const initial = saved?.settings ?? current.settings;
  let draft = structuredClone(initial);
  const initialHighlight = initial.display.toolFailureEmphasis;
  let legacyHighlight = typeof initialHighlight === "string" ? initialHighlight : undefined;
  const name = saved?.name ?? current.name;
  const profileLabel = `Profile: ${name}…`;
  const startup = selectedProfile(document);
  const discrepancies = [
    ...(!saved ? ["This window’s profile is no longer saved"] :
      !isDeepStrictEqual(saved.settings, current.settings) ? ["Editing newer saved settings"] : []),
    ...(startup.id !== current.id ? [`Next session: ${startup.name}`] : []),
  ];
  const title = "Transcript UI settings" + (discrepancies.length ? "\n" + discrepancies.join(" · ") : "");
  const withDraft = () => document.profiles.map(profile => profile === saved ? {...saved, settings: draft} : profile);
  const use = async (target: SettingsProfile, created = false): Promise<SettingsEdit | undefined> => {
    let profiles = document.profiles;
    if (!isDeepStrictEqual(draft, initial)) {
      const save = `Save ${name} and use ${target.name}`;
      const discard = `Discard changes and use ${target.name}`;
      const choice = await ui.select(`Unsaved changes to ${name}`, [...(saved ? [save] : []), discard, "Keep editing"]);
      if (saved && choice === save) profiles = withDraft();
      else if (choice !== discard) return undefined;
    }
    return {document: {activeProfile: target.id, profiles: created ? [...profiles, target] : profiles}, applyProfileId: target.id};
  };

  let category: SettingsCategory | undefined;
  while (true) {
    if (category === undefined) {
      const chosen = await ui.select(title, [profileLabel, "Appearance", ...CATEGORIES, ...(saved ? ["Save"] : []), "Save as new profile…", "Cancel"]);
      if (chosen === undefined || chosen === "Cancel") return undefined;
      if (chosen === "Save" && saved) {
        return {document: {...document, profiles: withDraft()}, applyProfileId: saved.id};
      }
      if (chosen === "Save as new profile…") {
        const copyName = await askName(ui, "New profile name", document.profiles);
        if (!copyName) continue;
        const target = {id: randomUUID(), name: copyName, settings: draft};
        return {document: {activeProfile: target.id, profiles: [...document.profiles, target]}, applyProfileId: target.id};
      }
      if (chosen === profileLabel) {
        const available = document.profiles.filter(profile => profile.id !== current.id ||
          profile.id !== document.activeProfile || !isDeepStrictEqual(profile.settings, current.settings));
        const action = await ui.select(`Profiles — ${name} in use`, [
          ...available.map(profile => `Use ${profile.name}`), "New from defaults…", "Manage profiles…", "Back",
        ]);
        const target = available.find(profile => `Use ${profile.name}` === action);
        let change: SettingsEdit | undefined;
        if (target) change = await use(target);
        else if (action === "New from defaults…") {
          const newName = await askName(ui, "New profile name", document.profiles);
          if (!newName) continue;
          const look = await ui.select("Starting appearance", Object.values(APPEARANCE_LABELS));
          const preset = APPEARANCE_PRESETS.find(preset => APPEARANCE_LABELS[preset] === look);
          if (!preset) continue;
          change = await use({id: randomUUID(), name: newName, settings: defaultSettings(preset)}, true);
        } else if (action === "Manage profiles…") {
          if (!isDeepStrictEqual(draft, initial)) ui.notify("Save or discard your edits before managing profiles", "info");
          else change = await manageProfiles(ui, document, current.id);
        }
        if (change) return change;
        continue;
      }
      if (chosen === "Appearance") {
        const edited = await editAppearance(ui, {display: draft.display, legacyHighlight}, name, inlinePreview);
        draft = {...draft, display: edited.display};
        legacyHighlight = edited.legacyHighlight;
        continue;
      }
      category = CATEGORIES.find(value => value === chosen);
      continue;
    }

    const style = draft.grouping.style ?? "related";
    const inactiveLists = style === "rules-only" || style === "none" ? " — inactive" : "";
    const inactiveRules = style === "none" ? " — inactive" : "";
    const options = [
      { category: "Tools & groups", id: "grouping-style", label: `Style: ${GROUPING_STYLES[style]}` },
      { category: "Tools & groups", id: "grouping-rules", label: `Rules (${draft.grouping.rules?.length ?? 0})${inactiveRules}` },
      { category: "Tools & groups", id: "exploration", label: `Exploration tools (${draft.grouping.exploration.length})${inactiveLists}` },
      { category: "Tools & groups", id: "mutation", label: `Mutation tools (${draft.grouping.mutation.length})${inactiveLists}` },
      { category: "Tools & groups", id: "standalone", label: `Standalone tools (${draft.grouping.standalone?.length ?? 0})${inactiveRules}` },
      { category: "Tools & groups", id: "codemode", label: `${CODEMODE_LABEL}: ${CODEMODE_CHOICES.find(choice => choice.value === draft.display.codemode)!.label}` },
      ...(draft.display.codemode === "native" ? [] : [{
        category: "Tools & groups", id: "code-sections", label: `${CODE_SECTIONS_LABEL}: ${draft.display.showCodeSections ? "Show" : "Hide"}`,
      }] as const),
      { category: "Tool purpose", id: "intent-enabled", label: `Generate purpose: ${draft.intent.enabled ? "on" : "off"}` },
      { category: "Tool purpose", id: "intent-language", label: `Language: ${draft.intent.language}` },
      { category: "Tool purpose", id: "intent-length", label: `Generation length: ${draft.intent.maxLength}` },
      { category: "Summary details", id: "commandMaxWidth", label: `Command display width: ${draft.display.commandMaxWidth}` },
      { category: "Summary details", id: "intentMaxWidth", label: `Purpose display width: ${draft.display.intentMaxWidth}` },
      { category: "Summary details", id: "rowMaxWidth", label: `Total row width: ${draft.display.rowMaxWidth === "auto" ? "Auto" : draft.display.rowMaxWidth}` },
      { category: "Summary details", id: "command-preview", label: `Command preview: ${draft.display.commandPreview === "raw" ? "Raw" : "Compact"}` },
      { category: "Summary details", id: "missing-shell", label: `Missing shell: ${shellLabels[draft.display.missingShell ?? "auto"]}` },
      { category: "Summary details", id: "tool-duration", label: `Tool duration: ${draft.display.toolDuration ? "on" : "off"}` },
    ] as const satisfies readonly { category: SettingsCategory; id: string; label: string }[];
    const visibleOptions = options.filter(option => option.category === category);
    const chosen = await ui.select(`Transcript UI settings — ${category}`, [...visibleOptions.map(option => option.label), "Back"]);
    if (chosen === undefined || chosen === "Back") {
      category = undefined;
      continue;
    }
    const selection = visibleOptions.find(option => option.label === chosen);
    if (!selection) continue;

    const candidate: Settings = {
      ...draft,
      grouping: { ...draft.grouping },
      intent: { ...draft.intent },
      display: { ...draft.display },
    };
    switch (selection.id) {
      case "grouping-style": {
        const label = await ui.select("Grouping style", Object.values(GROUPING_STYLES));
        const next = (Object.entries(GROUPING_STYLES) as [GroupingStyle, string][]).find(([, title]) => title === label)?.[0];
        if (next === undefined) continue;
        candidate.grouping.style = next;
        break;
      }
      case "grouping-rules":
        candidate.grouping.rules = await editGroupingRules(ui, draft.grouping.rules ?? [], style);
        break;
      case "exploration":
      case "mutation":
      case "standalone": {
        const key = selection.id;
        const title = key === "standalone"
          ? "Standalone tools — keep separate; one exact name per line"
          : `${key} tools — one exact name per line`;
        const text = await ui.editor(title, (draft.grouping[key] ?? []).join("\n"));
        if (text === undefined) continue;
        candidate.grouping[key] = text.split(/\r?\n/).filter(Boolean);
        break;
      }
      case "intent-enabled":
        candidate.intent.enabled = !candidate.intent.enabled;
        break;
      case "tool-duration":
        candidate.display.toolDuration = !candidate.display.toolDuration;
        break;
      case "intent-language": {
        const language = await ui.select("Purpose language", ["auto", "en", "zh-CN"]);
        if (!language) continue;
        candidate.intent.language = language as Settings["intent"]["language"];
        break;
      }
      case "intent-length": {
        const value = await ui.input("Purpose generation maximum characters (16–256)", String(draft.intent.maxLength));
        if (value === undefined || !value.trim()) continue;
        candidate.intent.maxLength = Number(value);
        break;
      }
      case "commandMaxWidth":
      case "intentMaxWidth": {
        const key = selection.id;
        const value = await ui.input("Display width in terminal columns (1–4096)", String(draft.display[key]));
        if (value === undefined || !value.trim()) continue;
        candidate.display[key] = Number(value);
        break;
      }
      case "rowMaxWidth": {
        const value = (await ui.input("Total row width (auto or 1–4096 terminal columns)", String(draft.display.rowMaxWidth)))?.trim();
        if (!value) continue;
        candidate.display.rowMaxWidth = value.toLowerCase() === "auto" ? "auto" : Number(value);
        break;
      }
      case "command-preview": {
        const mode = await ui.select("Command preview", ["Compact", "Raw"]);
        if (mode !== "Compact" && mode !== "Raw") continue;
        candidate.display.commandPreview = mode === "Raw" ? "raw" : "compact";
        break;
      }
      case "missing-shell": {
        const label = await ui.select("Missing shell", MISSING_SHELL_CHOICES.map(choice => shellLabels[choice]));
        const choice = MISSING_SHELL_CHOICES.find(value => shellLabels[value] === label);
        if (!choice) continue;
        if (choice === "auto") delete candidate.display.missingShell;
        else candidate.display.missingShell = choice;
        break;
      }
      case "codemode": {
        const mode = await ui.select(CODEMODE_LABEL, CODEMODE_CHOICES.map(choice => choice.label));
        const choice = CODEMODE_CHOICES.find(choice => choice.label === mode);
        if (!choice) continue;
        candidate.display.codemode = choice.value;
        break;
      }
      case "code-sections": {
        const choice = await ui.select(CODE_SECTIONS_LABEL, ["Show", "Hide"]);
        if (choice !== "Show" && choice !== "Hide") continue;
        candidate.display.showCodeSections = choice === "Show";
        break;
      }
      default:
        throw new Error(`Unsupported settings action: ${selection satisfies never}`);
    }
    try {
      draft = parseSettings(candidate);
    } catch (error) {
      ui.notify(String(error), "error");
    }
  }
}
