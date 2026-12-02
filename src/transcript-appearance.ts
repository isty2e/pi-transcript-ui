export const APPEARANCE_PRESETS = ["pi", "codex", "claude"] as const;
export type AppearancePreset = typeof APPEARANCE_PRESETS[number];

export const TOOL_FAILURE_EMPHASES = ["marker-and-text", "whole-summary"] as const;
export type ToolFailureEmphasis = typeof TOOL_FAILURE_EMPHASES[number];

export interface AppearanceSettings {
  messageAppearance?: AppearancePreset;
  toolRowStyle?: AppearancePreset;
  toolFailureEmphasis?: ToolFailureEmphasis;
}

export interface ToolRowAppearance {
  readonly style: AppearancePreset;
  readonly failureEmphasis: ToolFailureEmphasis;
}

export interface TranscriptAppearance {
  readonly preset: AppearancePreset;
  readonly toolRows: ToolRowAppearance;
}

const TOOL_ROW_DEFAULTS = {
  pi: {failureEmphasis: "whole-summary", successMarker: false},
  codex: {failureEmphasis: "marker-and-text", successMarker: true},
  claude: {failureEmphasis: "marker-and-text", successMarker: true},
} as const satisfies Record<AppearancePreset, {failureEmphasis: ToolFailureEmphasis; successMarker: boolean}>;

export function usesSuccessMarker(style: AppearancePreset): boolean {
  return TOOL_ROW_DEFAULTS[style].successMarker;
}

export function resolveAppearance({
  messageAppearance: preset = "pi", toolRowStyle: style = preset,
  toolFailureEmphasis: failureEmphasis = TOOL_ROW_DEFAULTS[style].failureEmphasis,
}: AppearanceSettings = {}): TranscriptAppearance {
  return { preset, toolRows: { style, failureEmphasis } };
}
