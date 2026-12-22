import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { INTENT_MAX_LENGTH, clampIntentLength, isRecord, type IntentPolicy } from "./intent.ts";
import { DEFAULT_EXPLORATION, DEFAULT_MUTATION } from "./classify.ts";
import { isOperationSelector, type GroupingRule, type GroupingSettings, type OperationSelector, type RuleHeading } from "./grouping-policy.ts";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits } from "./display.ts";
import { APPEARANCE_LAYOUT_CHOICES, APPEARANCE_PRESETS, FAILURE_HIGHLIGHT_PARTS, NOTICE_TITLE_COLORS,
  TOOL_CAPTION_FORMATS, TOOL_FAILURE_EMPHASES, WORKING_INDICATOR_OVERRIDES,
  type AppearancePreset, type AppearanceSettings } from "./transcript-appearance.ts";

export const MISSING_SHELL_CHOICES = ["auto", "bash", "zsh", "none"] as const;
export type CodeLayout = "items" | "flat" | "native";
export type TranscriptDisplaySettings = DisplayLimits & AppearanceSettings & {
  missingShell?: Exclude<typeof MISSING_SHELL_CHOICES[number], "auto">;
  codemode: CodeLayout;
  showCodeSections: boolean;
};

export interface Settings {
  grouping: GroupingSettings;
  intent: IntentPolicy;
  display: TranscriptDisplaySettings;
}
function defaultDisplaySettings(appearance: AppearancePreset = "pi"): TranscriptDisplaySettings {
  return { ...DEFAULT_DISPLAY_LIMITS, codemode: "flat", showCodeSections: false,
    ...(appearance === "pi" ? {} : {messageAppearance: appearance}) };
}

export function defaultSettings(appearance: AppearancePreset = "pi"): Settings {
  return {
    grouping: { exploration: [...DEFAULT_EXPLORATION], mutation: [...DEFAULT_MUTATION], standalone: [] },
    intent: { enabled: true, language: "auto", maxLength: INTENT_MAX_LENGTH },
    display: defaultDisplaySettings(appearance),
  };
}
export function validSettingsToolName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && name.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
}

function names(value: unknown): string[] {
  const entries: unknown[] | undefined = Array.isArray(value) && value.length <= 4096 ? [...value] : undefined;
  if (!entries?.every(validSettingsToolName)) {
    throw new Error("Tool lists must contain at most 4096 non-empty exact tool names without control characters");
  }
  return [...new Set(entries)];
}

export const RULE_HEADING_MAX_LENGTH = 48;

export function parseHeadingText(value: unknown): string {
  if (typeof value === "string" && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) {
    const text = value.trim();
    if (text && [...text].length <= RULE_HEADING_MAX_LENGTH) return text;
  }
  throw new Error(`Use a nonblank single line of at most ${RULE_HEADING_MAX_LENGTH} characters without control characters`);
}

function parseHeading(value: unknown, key: string): RuleHeading | undefined {
  if (!isRecord(value) || Object.keys(value).some(field => field !== "inProgress" && field !== "completed")) {
    throw new Error(`${key} accepts only inProgress and completed`);
  }
  try {
    const inProgress = Object.hasOwn(value, "inProgress") ? parseHeadingText(value.inProgress) : undefined;
    const completed = Object.hasOwn(value, "completed") ? parseHeadingText(value.completed) : undefined;
    return inProgress || completed ? {...(inProgress ? {inProgress} : {}), ...(completed ? {completed} : {})} : undefined;
  } catch (error) {
    throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function parseGroupingRule(value: unknown, index: number): GroupingRule {
  const key = `grouping.rules[${index}]`;
  if (!isRecord(value) || Object.keys(value).some(field => field !== "matchAny" && field !== "heading") || !isRecord(value.matchAny)) {
    throw new Error(`${key} requires matchAny and accepts optional heading`);
  }
  const match = value.matchAny;
  if (Object.keys(match).some(field => field !== "tools" && field !== "operations")) {
    throw new Error(`${key}.matchAny accepts only tools and operations`);
  }

  const tools = Object.hasOwn(match, "tools") ? names(match.tools) : [];
  const rawOperations: unknown = Object.hasOwn(match, "operations") ? match.operations : [];
  if (!Array.isArray(rawOperations)) throw new Error(`${key}.matchAny.operations must be an array`);
  const operations = new Set<OperationSelector>();
  for (const raw of rawOperations) {
    const selector = raw === "patch" ? "edit" : raw;
    if (!isOperationSelector(selector)) throw new Error(`${key}.matchAny.operations must contain supported operation selectors`);
    operations.add(selector);
  }
  if (!tools.length && !operations.size) throw new Error(`${key}.matchAny must contain at least one match`);

  const heading = Object.hasOwn(value, "heading") ? parseHeading(value.heading, `${key}.heading`) : undefined;
  return { matchAny: {
    ...(tools.length ? {tools} : {}),
    ...(operations.size ? {operations: [...operations]} : {}),
  }, ...(heading ? {heading} : {}) };
}

function parseGrouping(value: Record<string, unknown>): GroupingSettings {
  const exploration = names(value.exploration), mutation = names(value.mutation);
  const standalone = Object.hasOwn(value, "standalone") ? names(value.standalone) : [];
  const allNames = new Set([...exploration, ...mutation, ...standalone]);
  if (allNames.size !== exploration.length + mutation.length + standalone.length) {
    throw new Error("A tool cannot be in both grouping lists (exploration, mutation, standalone)");
  }

  const style = Object.hasOwn(value, "style") ? value.style : "related";
  if (style !== "related" && style !== "same-operation" && style !== "rules-only" && style !== "none") {
    throw new Error("Grouping style must be related, same-operation, rules-only or none");
  }
  const rawRules: unknown = Object.hasOwn(value, "rules") ? value.rules : [];
  if (!Array.isArray(rawRules)) throw new Error("Grouping rules must be an array");
  const rules = [...rawRules].map(parseGroupingRule);

  return { exploration, mutation, standalone,
    ...(style === "related" ? {} : {style}),
    ...(rules.length ? {rules} : {}) };
}

export function parseSettings(value: unknown): Settings {
  if (!isRecord(value) || !isRecord(value.grouping) || !isRecord(value.intent)) throw new Error("Expected grouping and intent settings");
  for (const [object, allowed] of [[value, ["grouping", "intent", "display"]], [value.grouping, ["exploration", "mutation", "standalone", "style", "rules"]], [value.intent, ["enabled", "language", "maxLength"]]] as const) {
    if (Object.keys(object).some((key) => !(allowed as readonly string[]).includes(key))) throw new Error("Unknown settings key; refusing to silently discard it");
  }
  const grouping = parseGrouping(value.grouping);
  const { enabled, language: requestedLanguage, maxLength } = value.intent;
  const language = (["auto", "en", "zh-CN"] as const).find(choice => choice === requestedLanguage);
  if (typeof enabled !== "boolean" || language === undefined || typeof maxLength !== "number" || !Number.isInteger(maxLength)) {
    throw new Error("Intent requires enabled:boolean, language:auto|en|zh-CN and integer maxLength (clamped to 16–256)");
  }
  const display = defaultDisplaySettings();
  if (Object.hasOwn(value, "display")) {
    const displayKeys = ["rowMaxWidth", "commandMaxWidth", "intentMaxWidth", "commandPreview", "missingShell", "toolDuration", "codemode",
      "showCodeSections", "messageAppearance", "toolRowStyle", "toolCaptionFormat", "toolFailureEmphasis", "workingIndicator",
      "noticeTitleColor", "compactionTitleColor", ...Object.keys(APPEARANCE_LAYOUT_CHOICES)];
    if (!isRecord(value.display) || Object.keys(value.display).some(key => !displayKeys.includes(key)))
      throw new Error("Invalid display settings or unknown display key");

    if (Object.hasOwn(value.display, "messageAppearance")) {
      const appearance = value.display.messageAppearance;
      const choice = APPEARANCE_PRESETS.find(value => value === appearance);
      if (!choice) throw new Error("Transcript appearance must be pi, codex or claude");
      if (choice !== "pi") display.messageAppearance = choice;
    }
    if (Object.hasOwn(value.display, "toolRowStyle")) {
      const toolRowStyle = value.display.toolRowStyle;
      const style = APPEARANCE_PRESETS.find(option => option === toolRowStyle);
      if (!style) throw new Error("Tool row style must be pi, codex or claude");
      display.toolRowStyle = style;
    }
    if (Object.hasOwn(value.display, "toolCaptionFormat")) {
      const choice = value.display.toolCaptionFormat;
      const format = TOOL_CAPTION_FORMATS.find(option => option === choice);
      if (format === undefined) throw new Error("Tool caption format must be activity or call");
      display.toolCaptionFormat = format;
    }
    if (Object.hasOwn(value.display, "workingIndicator")) {
      const workingIndicator = value.display.workingIndicator;
      const choice = WORKING_INDICATOR_OVERRIDES.find(option => option === workingIndicator);
      if (!choice) throw new Error("Working indicator must be pi or static");
      display.workingIndicator = choice;
    }
    for (const [key, choices] of Object.entries(APPEARANCE_LAYOUT_CHOICES)) {
      if (!Object.hasOwn(value.display, key)) continue;
      const stored = value.display[key];
      const choice = choices.find(option => option === stored);
      if (!choice) throw new Error(key + " must be " + choices.join(", "));
      Object.assign(display, {[key]: choice});
    }
    for (const key of ["noticeTitleColor", "compactionTitleColor"] as const) {
      if (!Object.hasOwn(value.display, key)) continue;
      const valueForTitle = value.display[key];
      const color = NOTICE_TITLE_COLORS.find(option => option === valueForTitle);
      if (!color) throw new Error(key + " must be terminal, text or muted");
      display[key] = color;
    }
    if (Object.hasOwn(value.display, "toolFailureEmphasis")) {
      const emphasis = value.display.toolFailureEmphasis;
      const choice = TOOL_FAILURE_EMPHASES.find(option => option === emphasis);
      if (choice) display.toolFailureEmphasis = choice;
      else if (Array.isArray(emphasis) && emphasis.length <= FAILURE_HIGHLIGHT_PARTS.length + 1 &&
        [...emphasis].every(part => part === "error-text" || FAILURE_HIGHLIGHT_PARTS.some(option => part === option))) {
        display.toolFailureEmphasis = FAILURE_HIGHLIGHT_PARTS.filter(part =>
          emphasis.includes(part) || part === "name" && emphasis.includes("error-text"));
      } else throw new Error("Tool failure emphasis must be marker-and-text, whole-summary or an array of highlight parts");
    }
    if (Object.hasOwn(value.display, "codemode")) {
      if (value.display.codemode !== "items" && value.display.codemode !== "flat" && value.display.codemode !== "native")
        throw new Error("Codemode must be items, flat or native");
      display.codemode = value.display.codemode;
    }
    if (Object.hasOwn(value.display, "showCodeSections")) {
      if (typeof value.display.showCodeSections !== "boolean") throw new Error("Show Code sections must be boolean");
      display.showCodeSections = value.display.showCodeSections;
    }
    if (Object.hasOwn(value.display, "commandPreview")) {
      const mode = value.display.commandPreview;
      if (mode !== "compact" && mode !== "raw") throw new Error("Command preview must be compact or raw");
      display.commandPreview = mode;
    }
    if (Object.hasOwn(value.display, "missingShell")) {
      const requested = value.display.missingShell;
      const choice = MISSING_SHELL_CHOICES.find(value => value === requested);
      if (!choice) throw new Error("Missing shell must be auto, bash, zsh or none");
      if (choice !== "auto") display.missingShell = choice;
    }
    if (Object.hasOwn(value.display, "toolDuration")) {
      if (typeof value.display.toolDuration !== "boolean") throw new Error("Tool duration must be boolean");
      display.toolDuration = value.display.toolDuration;
    }
    for (const key of ["rowMaxWidth", "commandMaxWidth", "intentMaxWidth"] as const) {
      if (!Object.hasOwn(value.display, key)) continue;
      const width = value.display[key];
      if (key === "rowMaxWidth" && width === "auto") {
        display.rowMaxWidth = width;
        continue;
      }
      if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > 4096) throw new Error("Display widths must be integers from 1 to 4096 terminal columns");
      display[key] = width;
    }
  }
  return { grouping, intent: { enabled, language, maxLength: clampIntentLength(maxLength) }, display };
}

export interface SettingsProfile {
  readonly id: string;
  readonly name: string;
  readonly settings: Settings;
}

export interface SettingsDocument {
  readonly activeProfile: string;
  readonly profiles: readonly SettingsProfile[];
}

export function singleProfileSettings(settings = defaultSettings()): SettingsDocument {
  return {activeProfile: "default", profiles: [{id: "default", name: "Default", settings}]};
}

export function selectedProfile(document: SettingsDocument): SettingsProfile {
  const profile = document.profiles.find(profile => profile.id === document.activeProfile);
  if (!profile) throw new Error("Selected settings profile does not exist");
  return profile;
}

export function parseProfileName(value: unknown): string {
  if (typeof value === "string") {
    const name = value.trim();
    if (name && name.length <= 128 && [...name].length <= 64 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return name;
  }
  throw new Error("Use a nonblank profile name of at most 64 characters without control characters");
}

export function parseSettingsDocument(value: unknown): SettingsDocument {
  if (!isRecord(value)) throw new Error("Expected a versioned settings object");
  const {version, ...fields} = value;
  if (version === 1) {
    const settings = parseSettings(fields);
    if (typeof settings.display.toolFailureEmphasis === "object") throw new Error("Custom error highlights require settings version 2");
    return singleProfileSettings(settings);
  }
  if (version !== 2) throw new Error("Expected settings version 1 or 2");

  if (Object.keys(fields).some(key => key !== "activeProfile" && key !== "profiles") ||
    typeof fields.activeProfile !== "string" || !Array.isArray(fields.profiles)) {
    throw new Error("Version 2 requires a selected profile ID and a list of profiles");
  }
  const ids = new Set<string>(), names = new Set<string>();
  const profiles = [...fields.profiles].map((profile: unknown): SettingsProfile => {
    if (!isRecord(profile) || Object.keys(profile).some(key => key !== "id" && key !== "name" && key !== "settings") ||
      typeof profile.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(profile.id)) {
      throw new Error("Invalid settings profile or profile ID");
    }
    const name = parseProfileName(profile.name);
    if (ids.has(profile.id) || names.has(name)) throw new Error("Settings profile names and IDs must be unique");
    ids.add(profile.id); names.add(name);
    return {id: profile.id, name, settings: parseSettings(profile.settings)};
  });
  if (!ids.has(fields.activeProfile)) throw new Error("Selected settings profile does not exist");
  return {activeProfile: fields.activeProfile, profiles};
}

const MAX_SETTINGS_BYTES = 1024 * 1024;

export class SettingsFile {
  constructor(readonly path: string) {}
  private async raw(): Promise<string | undefined> {
    let file;
    try { file = await open(this.path, "r"); }
    catch (error) { if (isRecord(error) && error.code === "ENOENT") return undefined; throw error; }
    try {
      const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length === buffer.length) throw new Error("Settings file exceeds 1 MiB");
      return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(buffer.subarray(0, length));
    } finally { await file.close(); }
  }
  async load(): Promise<{ document: SettingsDocument; original: string | undefined }> {
    const original = await this.raw();
    return {document: original === undefined ? singleProfileSettings() : parseSettingsDocument(JSON.parse(original)), original};
  }
  async save(next: SettingsDocument, expected: string | undefined,
    allow: (phase: "prepare" | "replace") => boolean = () => true): Promise<SettingsDocument> {
    const document = parseSettingsDocument({version: 2, ...next});
    const {id, name, settings} = selectedProfile(document);
    const legacy = document.profiles.length === 1 && id === "default" && name === "Default" &&
      typeof settings.display.toolFailureEmphasis !== "object";
    const data = JSON.stringify(legacy ? {version: 1, ...settings} : {version: 2, ...document}, null, 2) + "\n";
    if (Buffer.byteLength(data) > MAX_SETTINGS_BYTES) throw new Error("Settings exceed 1 MiB");
    if (!allow("prepare")) throw new Error("The session changed; reopen settings before saving");

    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    const file = await open(temp, "wx", 0o600);
    try {
      try { await file.writeFile(data); }
      finally { await file.close(); }
      if (await this.raw() !== expected) throw new Error("Settings changed since this dialog opened; reopen it before saving");
      if (!allow("replace")) throw new Error("The session changed; reopen settings before saving");
      await rename(temp, this.path);
    } catch (error) {
      try { await unlink(temp); }
      catch (cleanup) {
        if (!isRecord(cleanup) || cleanup.code !== "ENOENT") throw new Error(`${String(error)}; could not remove the temporary settings file: ${String(cleanup)}`);
      }
      throw error;
    }
    return document;
  }
}
