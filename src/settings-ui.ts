import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { editGroupingRules, GROUPING_STYLES } from "./grouping-settings-ui.js";
import type { GroupingStyle } from "./grouping-policy.js";
import { parseSettings, type Settings, type SettingsFile } from "./settings.js";
import { APPEARANCE_PRESETS, TOOL_FAILURE_EMPHASES, resolveAppearance, type AppearancePreset, type ToolFailureEmphasis } from "./transcript-appearance.js";

type SettingsUI = Pick<ExtensionContext["ui"], "select" | "editor" | "input" | "notify" | "custom">;
const CATEGORIES = ["Grouping", "Intent", "Display"] as const;
type SettingsCategory = typeof CATEGORIES[number];
const CODEMODE_CHOICES = [
  { value: "items", label: "Independent items (indented)" },
  { value: "flat", label: "Independent items (flat)" },
  { value: "native", label: "Original" },
] as const;
const APPEARANCE_LABELS = {
  pi: "Classic",
  codex: "Codex-like",
  claude: "Claude-like",
} satisfies Record<AppearancePreset, string>;
const FOLLOW_PRESET = "Follow preset";
const FAILURE_EMPHASIS_LABELS = {
  "marker-and-text": "Failure marker and text",
  "whole-summary": "Whole failed summary",
} satisfies Record<ToolFailureEmphasis, string>;
const FOLLOW_ROW_STYLE = "Follow row style";

export async function editSettings(ui: SettingsUI, file: SettingsFile): Promise<Settings | undefined> {
  const loaded = await file.load();
  let draft = loaded.settings;
  let category: SettingsCategory | undefined;
  while (true) {
    if (category === undefined) {
      const chosen = await ui.select("Transcript UI settings", [...CATEGORIES, "Save", "Cancel"]);
      if (chosen === undefined || chosen === "Cancel") return undefined;
      if (chosen === "Save") {
        await file.save(draft, loaded.original);
        return draft;
      }
      category = CATEGORIES.find(value => value === chosen);
      continue;
    }

    const style = draft.grouping.style ?? "related";
    const inactiveLists = style === "rules-only" || style === "none" ? " — inactive" : "";
    const inactiveRules = style === "none" ? " — inactive" : "";
    const failureLabel = FAILURE_EMPHASIS_LABELS[resolveAppearance(draft.display).toolRows.failureEmphasis];
    const emphasis = draft.display.toolFailureEmphasis === undefined ? `${FOLLOW_ROW_STYLE} (${failureLabel})` : failureLabel;
    const options = [
      { category: "Grouping", id: "grouping-style", label: `Style: ${GROUPING_STYLES[style]}` },
      { category: "Grouping", id: "grouping-rules", label: `Rules (${draft.grouping.rules?.length ?? 0})${inactiveRules}` },
      { category: "Grouping", id: "exploration", label: `Exploration tools (${draft.grouping.exploration.length})${inactiveLists}` },
      { category: "Grouping", id: "mutation", label: `Mutation tools (${draft.grouping.mutation.length})${inactiveLists}` },
      { category: "Intent", id: "intent-enabled", label: `Intent: ${draft.intent.enabled ? "on" : "off"}` },
      { category: "Intent", id: "intent-language", label: `Intent language: ${draft.intent.language}` },
      { category: "Intent", id: "intent-length", label: `Intent generation length: ${draft.intent.maxLength}` },
      { category: "Display", id: "message-appearance", label: `Transcript appearance: ${APPEARANCE_LABELS[draft.display.messageAppearance ?? "pi"]}` },
      { category: "Display", id: "tool-row-style", label: `Tool row style: ${draft.display.toolRowStyle ? APPEARANCE_LABELS[draft.display.toolRowStyle] : FOLLOW_PRESET}` },
      { category: "Display", id: "tool-failure-emphasis", label: `Tool failure emphasis: ${emphasis}` },
      { category: "Display", id: "commandMaxWidth", label: `Command display width: ${draft.display.commandMaxWidth}` },
      { category: "Display", id: "intentMaxWidth", label: `Intent display width: ${draft.display.intentMaxWidth}` },
      { category: "Display", id: "rowMaxWidth", label: `Total row width: ${draft.display.rowMaxWidth}` },
      { category: "Grouping", id: "standalone", label: `Standalone tools (${draft.grouping.standalone?.length ?? 0})${inactiveRules}` },
      { category: "Display", id: "command-preview", label: `Command preview: ${draft.display.commandPreview === "raw" ? "Raw" : "Compact"}` },
      { category: "Display", id: "tool-duration", label: `Tool duration: ${draft.display.toolDuration ? "on" : "off"}` },
      { category: "Display", id: "codemode", label: `Codemode: ${CODEMODE_CHOICES.find(choice => choice.value === draft.display.codemode)!.label}` },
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
        const language = await ui.select("Intent language", ["auto", "en", "zh-CN"]);
        if (!language) continue;
        candidate.intent.language = language as Settings["intent"]["language"];
        break;
      }
      case "intent-length": {
        const value = await ui.input("Intent generation maximum characters (16–256)", String(draft.intent.maxLength));
        if (value === undefined || !value.trim()) continue;
        candidate.intent.maxLength = Number(value);
        break;
      }
      case "commandMaxWidth":
      case "intentMaxWidth":
      case "rowMaxWidth": {
        const key = selection.id;
        const value = await ui.input("Display width in terminal columns (1–4096)", String(draft.display[key]));
        if (value === undefined || !value.trim()) continue;
        candidate.display[key] = Number(value);
        break;
      }
      case "command-preview": {
        const mode = await ui.select("Command preview", ["Compact", "Raw"]);
        if (mode !== "Compact" && mode !== "Raw") continue;
        candidate.display.commandPreview = mode === "Raw" ? "raw" : "compact";
        break;
      }
      case "message-appearance":
      case "tool-row-style": {
        const toolRows = selection.id === "tool-row-style";
        const styles = Object.values(APPEARANCE_LABELS);
        const label = await ui.select(toolRows ? "Tool row style" : "Transcript appearance", toolRows ? [FOLLOW_PRESET, ...styles] : styles);
        if (toolRows && label === FOLLOW_PRESET) delete candidate.display.toolRowStyle;
        else {
          const choice = APPEARANCE_PRESETS.find(preset => APPEARANCE_LABELS[preset] === label);
          if (!choice) continue;
          if (toolRows) candidate.display.toolRowStyle = choice;
          else candidate.display.messageAppearance = choice;
        }
        break;
      }
      case "tool-failure-emphasis": {
        const label = await ui.select("Tool failure emphasis", [FOLLOW_ROW_STYLE, ...Object.values(FAILURE_EMPHASIS_LABELS)]);
        if (label === FOLLOW_ROW_STYLE) delete candidate.display.toolFailureEmphasis;
        else {
          const choice = TOOL_FAILURE_EMPHASES.find(value => FAILURE_EMPHASIS_LABELS[value] === label);
          if (!choice) continue;
          candidate.display.toolFailureEmphasis = choice;
        }
        break;
      }
      case "codemode": {
        const mode = await ui.select("Codemode presentation", CODEMODE_CHOICES.map(choice => choice.label));
        const choice = CODEMODE_CHOICES.find(choice => choice.label === mode);
        if (!choice) continue;
        candidate.display.codemode = choice.value;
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
