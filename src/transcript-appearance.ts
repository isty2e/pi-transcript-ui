export const APPEARANCE_PRESETS = ["pi", "codex", "claude"] as const;
export type AppearancePreset = typeof APPEARANCE_PRESETS[number];

export const TOOL_FAILURE_EMPHASES = ["marker-and-text", "whole-summary"] as const;
export type LegacyFailureEmphasis = typeof TOOL_FAILURE_EMPHASES[number];
export const FAILURE_HIGHLIGHT_PARTS = ["icon", "name", "arguments", "error-text"] as const;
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

export function failureHighlightParts(value: ToolFailureEmphasis): readonly FailureHighlightPart[] {
  if (value === "whole-summary") return FAILURE_HIGHLIGHT_PARTS;
  if (value === "marker-and-text") return ["icon", "error-text"];
  return value;
}

export function failureEmphasisKey(value: ToolFailureEmphasis): string {
  return typeof value === "string" ? value : value.join(",");
}

export interface AppearanceSettings {
  messageAppearance?: AppearancePreset;
  toolRowStyle?: AppearancePreset;
  toolFailureEmphasis?: ToolFailureEmphasis;
  workingIndicator?: typeof WORKING_INDICATOR_OVERRIDES[number];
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

export function resolveWorkingIndicator(settings: AppearanceSettings): WorkingIndicator {
  return settings.workingIndicator ?? settings.messageAppearance ?? "pi";
}

export function resolveAppearance({
  messageAppearance: preset = "pi", toolRowStyle: style = preset,
  toolFailureEmphasis: failureEmphasis = TOOL_ROW_DEFAULTS[style].failureEmphasis,
}: AppearanceSettings = {}): TranscriptAppearance {
  return { preset, toolRows: { style, failureEmphasis } };
}
