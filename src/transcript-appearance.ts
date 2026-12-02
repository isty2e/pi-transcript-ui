export const APPEARANCE_PRESETS = ["pi", "codex", "claude"] as const;
export type AppearancePreset = typeof APPEARANCE_PRESETS[number];

export interface AppearanceSettings {
  messageAppearance?: AppearancePreset;
  toolRowStyle?: AppearancePreset;
}

export interface TranscriptAppearance {
  readonly preset: AppearancePreset;
  readonly toolRows: AppearancePreset;
}

export function resolveAppearance({ messageAppearance: preset = "pi", toolRowStyle = preset }: AppearanceSettings = {}): TranscriptAppearance {
  return { preset, toolRows: toolRowStyle };
}
