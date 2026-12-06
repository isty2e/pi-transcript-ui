export const APPEARANCE_PRESETS = ["pi", "codex", "claude"] as const;
export type AppearancePreset = typeof APPEARANCE_PRESETS[number];

export const TOOL_CAPTION_FORMATS = ["activity", "call"] as const;
export type ToolCaptionFormat = typeof TOOL_CAPTION_FORMATS[number];

export const TOOL_FAILURE_EMPHASES = ["marker-and-text", "whole-summary"] as const;
export type LegacyFailureEmphasis = typeof TOOL_FAILURE_EMPHASES[number];
export const FAILURE_HIGHLIGHT_PARTS = ["icon", "name", "arguments"] as const;
export type FailureHighlightPart = typeof FAILURE_HIGHLIGHT_PARTS[number];
export type ToolFailureEmphasis = LegacyFailureEmphasis | readonly FailureHighlightPart[];

export const WORKING_INDICATOR_OVERRIDES = ["pi", "static"] as const;
export const WORKING_INDICATORS = {
  pi: undefined,
  codex: {frames: ["•", "◦"], intervalMs: 600},
  claude: {frames: ["✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢", "·"], intervalMs: 120},
  static: {frames: ["●"]},
} as const;
export type WorkingIndicator = keyof typeof WORKING_INDICATORS;

export const NOTICE_TITLE_COLORS = ["terminal", "text", "muted"] as const;
export type NoticeTitleColor = typeof NOTICE_TITLE_COLORS[number];
export const DEFAULT_NOTICE_TITLE_COLOR = "terminal" satisfies NoticeTitleColor;

export const APPEARANCE_LAYOUT_CHOICES = {
  userMessageBackground: ["theme", "subtle", "none"],
  userMessagePadding: ["padded", "flush"],
  blockSpacing: ["normal", "compact"],
  toolOutputSpacing: ["native", "inline"],
} as const;

export type AppearanceLayout = {
  readonly [Key in keyof typeof APPEARANCE_LAYOUT_CHOICES]: (typeof APPEARANCE_LAYOUT_CHOICES)[Key][number];
};

const NATIVE_LAYOUT: AppearanceLayout = {
  userMessageBackground: "theme", userMessagePadding: "padded", blockSpacing: "normal", toolOutputSpacing: "native",
};

const APPEARANCE_LAYOUT_DEFAULTS: Record<AppearancePreset, AppearanceLayout> = {
  pi: NATIVE_LAYOUT,
  codex: {...NATIVE_LAYOUT, userMessageBackground: "subtle", toolOutputSpacing: "inline"},
  claude: {...NATIVE_LAYOUT, userMessageBackground: "subtle", userMessagePadding: "flush"},
};

export function failureHighlightParts(value: ToolFailureEmphasis): readonly FailureHighlightPart[] {
  if (value === "whole-summary") return FAILURE_HIGHLIGHT_PARTS;
  if (value === "marker-and-text") return ["icon", "name"];
  return value;
}

export function failureEmphasisKey(value: ToolFailureEmphasis): string {
  return typeof value === "string" ? value : value.join(",");
}

export interface AppearanceSettings extends Partial<{ -readonly [Key in keyof AppearanceLayout]: AppearanceLayout[Key] }> {
  messageAppearance?: AppearancePreset;
  toolRowStyle?: AppearancePreset;
  toolCaptionFormat?: ToolCaptionFormat;
  toolFailureEmphasis?: ToolFailureEmphasis;
  workingIndicator?: typeof WORKING_INDICATOR_OVERRIDES[number];
  noticeTitleColor?: NoticeTitleColor;
  compactionTitleColor?: NoticeTitleColor;
}

export interface ToolRowAppearance {
  readonly style: AppearancePreset;
  readonly captionFormat: ToolCaptionFormat;
  readonly failureEmphasis: ToolFailureEmphasis;
}

export interface TranscriptAppearance {
  readonly preset: AppearancePreset;
  readonly toolRows: ToolRowAppearance;
  readonly layout: AppearanceLayout;
}

const TOOL_ROW_DEFAULTS = {
  pi: {failureEmphasis: "whole-summary", successMarker: false},
  codex: {failureEmphasis: "marker-and-text", successMarker: true},
  claude: {failureEmphasis: "marker-and-text", successMarker: true},
} as const satisfies Record<AppearancePreset, {failureEmphasis: ToolFailureEmphasis; successMarker: boolean}>;

export function usesSuccessMarker(style: AppearancePreset): boolean {
  return TOOL_ROW_DEFAULTS[style].successMarker;
}

export function resolveWorkingIndicator(settings: AppearanceSettings): WorkingIndicator {
  return settings.workingIndicator ?? settings.messageAppearance ?? "pi";
}

export function resolveNoticeTitleColors(settings: AppearanceSettings): {
  notice: NoticeTitleColor;
  compaction: NoticeTitleColor;
} {
  const notice = settings.noticeTitleColor ?? DEFAULT_NOTICE_TITLE_COLOR;
  return {notice, compaction: settings.compactionTitleColor ?? notice};
}

export function resolveAppearance({
  messageAppearance: preset = "pi", toolRowStyle: style = preset,
  toolFailureEmphasis: failureEmphasis = TOOL_ROW_DEFAULTS[style].failureEmphasis,
  toolCaptionFormat: captionFormat = style === "claude" ? "call" : "activity",
  userMessageBackground, userMessagePadding, blockSpacing, toolOutputSpacing,
}: AppearanceSettings = {}): TranscriptAppearance {
  const defaults = APPEARANCE_LAYOUT_DEFAULTS[preset];
  return { preset, toolRows: { style, captionFormat, failureEmphasis }, layout: {
    userMessageBackground: userMessageBackground ?? defaults.userMessageBackground,
    userMessagePadding: userMessagePadding ?? defaults.userMessagePadding,
    blockSpacing: blockSpacing ?? defaults.blockSpacing,
    toolOutputSpacing: toolOutputSpacing ?? defaults.toolOutputSpacing,
  } };
}
