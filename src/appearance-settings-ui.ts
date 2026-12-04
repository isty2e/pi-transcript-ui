import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { addMessageGutter, messageGutter } from "./message-appearance.js";
import { fitNoticeTitle, paintNoticeTitle } from "./notices/title.js";
import type { TranscriptDisplaySettings } from "./settings.js";
import { createCommandColorizer } from "./shell-colors.js";
import { styleGroup, styleLine, type RowTheme } from "./summary-style.js";
import { interpretToolSummary, toolSummaryLine } from "./tool-summary.js";
import {
  APPEARANCE_PRESETS, DEFAULT_NOTICE_TITLE_COLOR, FAILURE_HIGHLIGHT_PARTS, NOTICE_TITLE_COLORS,
  failureHighlightParts, resolveAppearance, resolveNoticeTitleColors,
  resolveWorkingIndicator, WORKING_INDICATOR_OVERRIDES, WORKING_INDICATORS,
  type AppearancePreset, type FailureHighlightPart, type LegacyFailureEmphasis, type NoticeTitleColor,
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

const NOTICE_TITLE_LABELS = {
  terminal: "Terminal default",
  text: "Theme text",
  muted: "Muted",
} satisfies Record<NoticeTitleColor, string>;

type AppearanceUI = Pick<ExtensionContext["ui"], "select" | "custom">;
type NoticeTitleSetting = "noticeTitleColor" | "compactionTitleColor";

interface FieldChoice {
  label: string;
  kind?: "checkbox" | "working-indicator" | NoticeTitleSetting;
  values: readonly string[];
  selected: number;
  set(index: number): void;
}

interface AppearanceDraft {
  display: TranscriptDisplaySettings;
  legacyHighlight: LegacyFailureEmphasis | undefined;
}

function noticeTitleField(display: TranscriptDisplaySettings, key: NoticeTitleSetting,
  label: string, inherited: string): FieldChoice {
  const color = display[key];
  return {
    label, kind: key, values: [inherited, ...NOTICE_TITLE_COLORS.map(value => NOTICE_TITLE_LABELS[value])],
    selected: color === undefined ? 0 : NOTICE_TITLE_COLORS.indexOf(color) + 1,
    set(i) {
      const choice = NOTICE_TITLE_COLORS[i - 1];
      if (choice === undefined) delete display[key];
      else display[key] = choice;
    },
  };
}

function fields(draft: AppearanceDraft): FieldChoice[] {
  const {display} = draft;
  const look = display.messageAppearance ?? "pi";
  const styles = Object.values(APPEARANCE_LABELS);
  const highlight = display.toolFailureEmphasis;
  const parts = highlight === undefined ? undefined : failureHighlightParts(highlight);
  const presetIndicator = resolveWorkingIndicator({messageAppearance: look}) === "pi" ? "Pi default" : APPEARANCE_LABELS[look];
  const noticeDefault = NOTICE_TITLE_LABELS[DEFAULT_NOTICE_TITLE_COLOR];
  const inheritedCheckpointColor = NOTICE_TITLE_LABELS[resolveNoticeTitleColors(display).notice];
  return [
    {label: "Transcript appearance", values: styles,
      selected: APPEARANCE_PRESETS.indexOf(look),
      set(i) {
        const preset = APPEARANCE_PRESETS[i];
        if (!preset || preset === "pi") delete display.messageAppearance;
        else display.messageAppearance = preset;
      }},
    {label: "Tool row style", values: [`Preset (${APPEARANCE_LABELS[look]})`, ...styles],
      selected: display.toolRowStyle === undefined ? 0 : APPEARANCE_PRESETS.indexOf(display.toolRowStyle) + 1,
      set(i) {
        const style = APPEARANCE_PRESETS[i - 1];
        if (style) display.toolRowStyle = style;
        else delete display.toolRowStyle;
      }},
    {label: "Error highlight", values: ["Style default", "Custom"],
      selected: highlight === undefined ? 0 : 1,
      set(i) {
        if (i === 0) {
          delete display.toolFailureEmphasis;
          draft.legacyHighlight = undefined;
        } else if (highlight === undefined) {
          display.toolFailureEmphasis = failureHighlightParts(resolveAppearance(display).toolRows.failureEmphasis);
        }
      }},
    ...(parts === undefined ? [] : FAILURE_HIGHLIGHT_PARTS.map((part): FieldChoice => {
      return {label: PART_LABELS[part], kind: "checkbox", values: ["Off", "On"], selected: parts.includes(part) ? 1 : 0,
        set(i) {
          const selected = FAILURE_HIGHLIGHT_PARTS.filter(key => key === part ? i === 1 : parts.includes(key));
          const legacy = draft.legacyHighlight;
          const original = legacy !== undefined ? failureHighlightParts(legacy) : undefined;
          display.toolFailureEmphasis = legacy !== undefined && original?.length === selected.length &&
            original.every(key => selected.includes(key)) ? legacy : selected;
        }};
    })),
    noticeTitleField(display, "noticeTitleColor", "Notice title color", `Preset (${noticeDefault})`),
    noticeTitleField(display, "compactionTitleColor", "Compaction title color", `Follow Notice (${inheritedCheckpointColor})`),
    {label: "Working indicator", kind: "working-indicator", values: [`Preset (${presetIndicator})`, "Pi default", "Static"],
      selected: display.workingIndicator === undefined ? 0 : WORKING_INDICATOR_OVERRIDES.indexOf(display.workingIndicator) + 1,
      set(i) {
        const indicator = WORKING_INDICATOR_OVERRIDES[i - 1];
        if (indicator) display.workingIndicator = indicator;
        else delete display.workingIndicator;
      }},
  ];
}

function fitAppearance(fields: readonly string[], sample: readonly string[][], focus: number,
  heading: string, preview: string, terminalRows: number, preferredSample = sample.length - 1): string[] {
  const help = "↑↓ Select    ←→ Change    Esc Back";
  const room = Math.max(1, terminalRows - 4);
  const full = [heading, "", ...fields, "", preview, ...sample.flat(), "", help];
  if (full.length <= room) return full;

  const preferred = sample[preferredSample]!;
  if (room < 5) return [fields[focus]!, preview, ...preferred, help].slice(0, room);
  const count = Math.min(fields.length, room - 4);
  const start = Math.max(0, Math.min(focus - Math.floor(count / 2), fields.length - count));

  // Reserve space for the focused example without reordering the examples.
  let examples = room - count - 3;
  const showPreferred = preferred.length <= examples;
  if (showPreferred) examples -= preferred.length;
  const visible: string[] = [];
  for (let i = sample.length - 1; i >= 0; i--) {
    const block = sample[i]!;
    if (i === preferredSample ? !showPreferred : block.length > examples) continue;
    visible.unshift(...block);
    if (i !== preferredSample) examples -= block.length;
  }
  return [heading, ...fields.slice(start, start + count), preview, ...visible, help];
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

function noticeTitleSample(display: TranscriptDisplaySettings, width: number, theme: Pick<Theme, "fg">): string[][] {
  const {notice, compaction} = resolveNoticeTitleColors(display);
  return [[fitNoticeTitle({prefix: "▸ ", title: "Background shell completion · 1 session"}, width,
    title => paintNoticeTitle(theme, notice, title))], [fitNoticeTitle({prefix: "▸ ", title: "Compacted from 12,000 tokens"}, width,
    title => paintNoticeTitle(theme, compaction, title))]];
}

function appearanceSample(draft: TranscriptDisplaySettings, width: number, theme: RowTheme, colors: ReturnType<typeof createCommandColorizer>): string[][] {
  const {preset, toolRows} = resolveAppearance(draft);
  const user = "Check the worktree and run tests.";
  const assistant = "I’ll inspect the files first.";
  const userGutter = messageGutter(preset, "user", width, 0);
  const assistantGutter = messageGutter(preset, "assistant", width, 0);
  const groupWidth = Math.min(width, draft.rowMaxWidth);
  const group = styleGroup(theme, {key: "exploration", members: sampleGroup, expanded: false,
    width: groupWidth, appearance: preset, limits: draft}).map(line => truncateToWidth(line, groupWidth));
  const layout = {width, limits: draft, toolRow: {...toolRows, expanded: false}};
  return [
    userGutter ? addMessageGutter([user], userGutter) : [user],
    assistantGutter ? addMessageGutter([assistant], assistantGutter) : [assistant],
    group,
    ...sampleCalls.map(call => [styleLine(theme, toolSummaryLine(call, {layout}),
      (command, text, targetTheme) => colors.format(command, text, targetTheme))]),
  ];
}

export async function editAppearance(ui: AppearanceUI, current: AppearanceDraft,
  name: string, inlinePreview: boolean): Promise<AppearanceDraft> {
  const draft = {...current, display: {...current.display}};
  const heading = `Appearance — ${name}`;
  if (inlinePreview && typeof ui.custom === "function") {
    const result = await ui.custom<AppearanceDraft>((tui, theme, _keys, done) => {
      let focus = 0;
      const colors = createCommandColorizer();
      return {
        render(width) {
          const options = fields(draft);
          const rows = options.map((field, i) => {
            const checkbox = field.kind === "checkbox";
            const label = checkbox ? "  " + field.label : field.label;
            const selected = field.values[field.selected];
            const value = checkbox ? (field.selected ? "[x]" : "[ ]") : `‹ ${selected} ›`;
            const labelWidth = Math.max(0, Math.min(23, width - visibleWidth(value) - 3));
            const caption = truncateToWidth(label, labelWidth, "…", true);
            const line = `${i === focus ? "→" : " "} ${caption} ${value}`;
            return i === focus ? theme.fg("accent", line) : line;
          });
          const indicator = WORKING_INDICATORS[resolveWorkingIndicator(draft.display)];
          const kind = options[focus]?.kind;
          const titleSample = kind === "noticeTitleColor" ? 0 : kind === "compactionTitleColor" ? 1 : undefined;
          const sample = kind === "working-indicator"
            ? [[`${indicator?.frames[0] ?? "⠋"} ${theme.fg("muted", "Working")}`]]
            : titleSample !== undefined ? noticeTitleSample(draft.display, width, theme)
              : appearanceSample(draft.display, width, theme, colors);
          return fitAppearance(rows, sample, focus, theme.bold(heading), theme.bold("Preview"), tui.terminal.rows, titleSample)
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
