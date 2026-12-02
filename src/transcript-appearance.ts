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

export function resolveAppearance({
  messageAppearance: preset = "pi", toolRowStyle: style = preset,
  toolFailureEmphasis: failureEmphasis = style === "claude" ? "marker-and-text" : "whole-summary",
}: AppearanceSettings = {}): TranscriptAppearance {
  return { preset, toolRows: { style, failureEmphasis } };
}
