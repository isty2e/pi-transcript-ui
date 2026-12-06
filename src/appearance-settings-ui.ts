import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { hasBlockGap } from "./block-boundary.js";
import { captionWidth } from "./caption-text.js";
import { addMessageGutter, messageGutter, userMessageBackground } from "./message-appearance.js";
import { fitNoticeTitle, paintNoticeTitle } from "./notices/title.js";
import type { TranscriptDisplaySettings } from "./settings.js";
import { createCommandColorizer } from "./shell-colors.js";
import { styleGroup, styleLine, type RowTheme } from "./summary-style.js";
import { interpretToolSummary, toolSummaryLine } from "./tool-summary.js";
import {
  APPEARANCE_LAYOUT_CHOICES, APPEARANCE_PRESETS, DEFAULT_NOTICE_TITLE_COLOR, FAILURE_HIGHLIGHT_PARTS, NOTICE_TITLE_COLORS,
  failureHighlightParts, resolveAppearance, resolveNoticeTitleColors,
  resolveWorkingIndicator, TOOL_CAPTION_FORMATS, WORKING_INDICATOR_OVERRIDES, WORKING_INDICATORS,
  type AppearanceLayout, type AppearancePreset, type FailureHighlightPart, type LegacyFailureEmphasis, type NoticeTitleColor,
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
} satisfies Record<FailureHighlightPart, string>;

const CAPTION_FORMAT_LABELS = {activity: "Activity", call: "Call"} as const;

const NOTICE_TITLE_LABELS = {
  terminal: "Terminal default",
  text: "Theme text",
  muted: "Muted",
} satisfies Record<NoticeTitleColor, string>;

type AppearanceUI = Pick<ExtensionContext["ui"], "select" | "custom">;
type NoticeTitleSetting = "noticeTitleColor" | "compactionTitleColor";
type LayoutSetting = keyof AppearanceLayout;
const layoutValues: {readonly [Key in LayoutSetting]: readonly AppearanceLayout[Key][]} = APPEARANCE_LAYOUT_CHOICES;

interface FieldChoice {
  label: string;
  kind?: "checkbox" | "working-indicator" | NoticeTitleSetting | LayoutSetting;
  values: readonly string[];
  selected: number;
  set(index: number): void;
}

interface AppearanceDraft {
  display: TranscriptDisplaySettings;
  legacyHighlight: LegacyFailureEmphasis | undefined;
}

function layoutField<Key extends LayoutSetting>(
  display: TranscriptDisplaySettings, defaults: AppearanceLayout, key: Key, label: string,
  labels: Record<AppearanceLayout[Key], string>,
): FieldChoice {
  const choices = layoutValues[key];
  return {
    label, kind: key, values: [`Preset (${labels[defaults[key]]})`, ...choices.map(choice => labels[choice])],
    selected: choices.findIndex(choice => choice === display[key]) + 1,
    set(i) {
      const choice = choices[i - 1];
      if (choice === undefined) delete display[key];
      else Object.assign(display, {[key]: choice});
    },
  };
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
  const defaults = resolveAppearance({messageAppearance: look}).layout;
  const defaultFormat = resolveAppearance({toolRowStyle: display.toolRowStyle ?? look}).toolRows.captionFormat;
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
    {label: "Tool caption format",
      values: [`Follow style (${CAPTION_FORMAT_LABELS[defaultFormat]})`,
        ...TOOL_CAPTION_FORMATS.map(choice => CAPTION_FORMAT_LABELS[choice])],
      selected: TOOL_CAPTION_FORMATS.findIndex(choice => choice === display.toolCaptionFormat) + 1,
      set(i) {
        const format = TOOL_CAPTION_FORMATS[i - 1];
        if (format === undefined) delete display.toolCaptionFormat;
        else display.toolCaptionFormat = format;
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
    layoutField(display, defaults, "userMessageBackground", "User message background", {theme: "Theme color", subtle: "Subtle", none: "None"}),
    layoutField(display, defaults, "userMessagePadding", "User message padding", {padded: "Padded", flush: "None"}),
    layoutField(display, defaults, "blockSpacing", "Block spacing", {normal: "Normal", compact: "Compact"}),
    layoutField(display, defaults, "toolOutputSpacing", "Tool output spacing", {native: "Native gap", inline: "Inline"}),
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
  const exampleRoom = Math.min(preferred.length, room - 4);
  const count = Math.min(fields.length, room - 3 - exampleRoom);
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

function appearanceSample(draft: TranscriptDisplaySettings, width: number, theme: RowTheme,
  colors: ReturnType<typeof createCommandColorizer>, expandedSample: boolean): string[][] {
  const {preset, toolRows, layout: appearanceLayout} = resolveAppearance(draft);
  const user = "Check the worktree and run tests.";
  const assistant = "I’ll inspect the files first.";
  const userGutter = messageGutter(preset, "user", width, 0);
  const assistantGutter = messageGutter(preset, "assistant", width, 0);
  const groupWidth = captionWidth(width, draft.rowMaxWidth);
  const group = styleGroup(theme, {members: sampleGroup, expanded: false,
    width: groupWidth, appearance: preset, toolRows, limits: draft}).map(line => truncateToWidth(line, groupWidth));
  const userRows = appearanceLayout.userMessagePadding === "padded" ? ["", user, ""] : [user];
  const separation = hasBlockGap(appearanceLayout.blockSpacing) ? [""] : [];
  const toolRowsSample = sampleCalls.map((call, index) => {
    const expanded = expandedSample && index === sampleCalls.length - 1;
    const layout = {width, limits: draft, toolRow: {...toolRows, expanded}};
    return [styleLine(theme, toolSummaryLine(call, {layout}),
      (command, text, targetTheme) => colors.format(command, text, targetTheme))];
  });
  if (expandedSample) toolRowsSample.at(-1)?.push(...(appearanceLayout.toolOutputSpacing === "native" ? [""] : []), "  Tests failed.");
  return [
    addMessageGutter(userRows, userGutter, {width, native: "", color: userMessageBackground(theme, appearanceLayout.userMessageBackground)}),
    [...separation, ...addMessageGutter([assistant], assistantGutter)],
    [...separation, ...group],
    ...toolRowsSample.map(rows => [...separation, ...rows]),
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
          const layoutSample = kind === "userMessageBackground" || kind === "userMessagePadding" ? 0
            : kind === "blockSpacing" ? 2 : undefined;
          const sample = kind === "working-indicator"
            ? [[`${indicator?.frames[0] ?? "⠋"} ${theme.fg("muted", "Working")}`]]
            : titleSample !== undefined ? noticeTitleSample(draft.display, width, theme)
              : appearanceSample(draft.display, width, theme, colors, kind === "toolOutputSpacing");
          return fitAppearance(rows, sample, focus, theme.bold(heading), theme.bold("Preview"), tui.terminal.rows, titleSample ?? layoutSample)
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
