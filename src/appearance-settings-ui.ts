import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { groupSummary } from "./group-summary.js";
import { addMessageGutter, messageGutter } from "./message-appearance.js";
import type { TranscriptDisplaySettings } from "./settings.js";
import { createCommandColorizer } from "./shell-colors.js";
import { styleLine, type RowTheme } from "./summary-style.js";
import { interpretToolSummary, toolSummaryLine } from "./tool-summary.js";
import {
  APPEARANCE_PRESETS, FAILURE_HIGHLIGHT_PARTS, failureHighlightParts, resolveAppearance,
  type AppearancePreset, type FailureHighlightPart,
} from "./transcript-appearance.js";

export const APPEARANCE_LABELS = {
  pi: "Classic",
  codex: "Codex-like",
  claude: "Claude-like",
} satisfies Record<AppearancePreset, string>;

const PART_LABELS = {
  icon: "Icon",
  name: "Tool name",
  arguments: "Arguments",
  "error-text": "Error text",
} satisfies Record<FailureHighlightPart, string>;

type AppearanceUI = Pick<ExtensionContext["ui"], "select" | "custom">;

interface FieldChoice {
  label: string;
  values: readonly string[];
  selected: number;
  set(index: number): void;
}

function fields(draft: TranscriptDisplaySettings): FieldChoice[] {
  const look = draft.messageAppearance ?? "pi";
  const styles = Object.values(APPEARANCE_LABELS);
  const highlight = draft.toolFailureEmphasis;
  const parts = highlight === undefined ? undefined : failureHighlightParts(highlight);
  return [
    {label: "Transcript appearance", values: styles,
      selected: APPEARANCE_PRESETS.indexOf(look),
      set(i) {
        const preset = APPEARANCE_PRESETS[i];
        if (!preset || preset === "pi") delete draft.messageAppearance;
        else draft.messageAppearance = preset;
      }},
    {label: "Tool row style", values: [`Preset (${APPEARANCE_LABELS[look]})`, ...styles],
      selected: draft.toolRowStyle === undefined ? 0 : APPEARANCE_PRESETS.indexOf(draft.toolRowStyle) + 1,
      set(i) {
        const style = APPEARANCE_PRESETS[i - 1];
        if (style) draft.toolRowStyle = style;
        else delete draft.toolRowStyle;
      }},
    {label: "Error highlight", values: ["Style default", "Custom"],
      selected: highlight === undefined ? 0 : 1,
      set(i) {
        if (i === 0) delete draft.toolFailureEmphasis;
        else if (highlight === undefined) draft.toolFailureEmphasis = failureHighlightParts(resolveAppearance(draft).toolRows.failureEmphasis);
      }},
    ...(parts === undefined ? [] : FAILURE_HIGHLIGHT_PARTS.map((part): FieldChoice => {
      return {label: PART_LABELS[part], values: ["Off", "On"], selected: parts.includes(part) ? 1 : 0,
        set(i) {
          draft.toolFailureEmphasis = FAILURE_HIGHLIGHT_PARTS.filter(key => key === part ? i === 1 : parts.includes(key));
        }};
    })),
  ];
}

function fitAppearance(fields: readonly string[], sample: readonly string[], focus: number,
  heading: string, preview: string, terminalRows: number): string[] {
  const help = "↑↓ Select    ←→ Change    Esc Back";
  const room = Math.max(1, terminalRows - 4);
  const full = [heading, "", ...fields, "", preview, ...sample, "", help];
  if (full.length <= room) return full;

  // Leave room for Pi's footer. In a split pane, keep the current field and failed example visible.
  if (room < 5) return [fields[focus]!, preview, sample.at(-1)!, help].slice(0, room);
  const count = Math.min(fields.length, room - 4);
  const start = Math.max(0, Math.min(focus - Math.floor(count / 2), fields.length - count));
  const examples = room - count - 3;
  return [heading, ...fields.slice(start, start + count), preview, ...sample.slice(-examples), help];
}

function sample(toolName: string, args: Record<string, string>, isError = false) {
  return interpretToolSummary({toolName, request: {args, complete: true, source: "live"},
    result: {isError}, lifecycle: {kind: "native", phase: "settled"}, parameters: undefined,
    capabilities: {read: undefined, mutation: undefined}});
}

const sampleGroup = [
  sample("grep", {pattern: "test"}), sample("read", {path: "/src/tools.ts"}), sample("read", {path: "/tests/tools.test.ts"}),
];
const sampleCalls = [sample("bash", {command: "git status --short"}), sample("bash", {command: "npm test"}, true)];

function appearanceSample(draft: TranscriptDisplaySettings, width: number, theme: RowTheme, colors: ReturnType<typeof createCommandColorizer>): string[] {
  const {preset, toolRows} = resolveAppearance(draft);
  const user = "Check the worktree and run tests.";
  const assistant = "I’ll inspect the files first.";
  const userGutter = messageGutter(preset, "user", width, 0);
  const assistantGutter = messageGutter(preset, "assistant", width, 0);
  const group = groupSummary({key: "exploration", members: sampleGroup, expanded: false, width}, preset);
  const layout = {width, limits: draft, toolRow: {...toolRows, expanded: false}};
  return [
    userGutter ? addMessageGutter([user], userGutter)[0]! : user,
    assistantGutter ? addMessageGutter([assistant], assistantGutter)[0]! : assistant,
    styleLine(theme, group),
    ...sampleCalls.map(call => styleLine(theme, toolSummaryLine(call, {layout}),
      (command, text, targetTheme) => colors.format(command, text, targetTheme))),
  ];
}

export async function editAppearance(ui: AppearanceUI, current: TranscriptDisplaySettings,
  name: string, inlinePreview: boolean): Promise<TranscriptDisplaySettings> {
  const draft = {...current};
  const heading = `Appearance — ${name}`;
  if (inlinePreview && typeof ui.custom === "function") {
    const result = await ui.custom<TranscriptDisplaySettings>((tui, theme, _keys, done) => {
      let focus = 0;
      const colors = createCommandColorizer();
      return {
        render(width) {
          const rows = fields(draft).map((field, i) => {
            const label = i >= 3 ? "  " + field.label : field.label;
            const selected = field.values[field.selected];
            const value = i >= 3 ? (field.selected ? "[x]" : "[ ]") : `‹ ${selected} ›`;
            const labelWidth = Math.max(0, Math.min(23, width - visibleWidth(value) - 3));
            const caption = truncateToWidth(label, labelWidth, "…", true);
            const line = `${i === focus ? "→" : " "} ${caption} ${value}`;
            return i === focus ? theme.fg("accent", line) : line;
          });
          const sample = appearanceSample(draft, width, theme, colors);
          return fitAppearance(rows, sample, focus, theme.bold(heading), theme.bold("Preview"), tui.terminal.rows)
            .map(line => truncateToWidth(line, width, "…"));
        },
        handleInput(data) {
          if (matchesKey(data, "escape")) { done(draft); return; }
          const options = fields(draft);
          if (matchesKey(data, "up")) focus = (focus + options.length - 1) % options.length;
          else if (matchesKey(data, "down")) focus = (focus + 1) % options.length;
          else if (matchesKey(data, "left") || matchesKey(data, "right") || matchesKey(data, "enter") || matchesKey(data, "space")) {
            const field = options[focus]!;
            const step = matchesKey(data, "left") ? -1 : 1;
            field.set((field.selected + step + field.values.length) % field.values.length);
          } else return;
          tui.requestRender();
        },
        invalidate() {},
        dispose: () => colors.clear(),
      };
    });
    if (result) return result;
  }

  while (true) {
    const options = fields(draft).map(field => ({field, label: `${field.label}: ${field.values[field.selected]}`}));
    const next = await ui.select(heading, [...options.map(option => option.label), "Back"]);
    const choice = options.find(option => option.label === next)?.field;
    if (!next || next === "Back") return draft;
    if (!choice) continue;
    const value = await ui.select(choice.label, [...choice.values]);
    const index = choice.values.findIndex(option => option === value);
    if (index >= 0 && index !== choice.selected) choice.set(index);
  }
}
