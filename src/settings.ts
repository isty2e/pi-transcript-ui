import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { INTENT_MAX_LENGTH, clampIntentLength, isRecord, type IntentPolicy } from "./intent.js";
import { isOperationSelector, type GroupingRule, type GroupingSettings, type RuleHeading } from "./grouping-policy.js";
import { DEFAULT_DISPLAY_LIMITS, type DisplayLimits } from "./display.js";
import { APPEARANCE_PRESETS, TOOL_FAILURE_EMPHASES, type AppearanceSettings } from "./transcript-appearance.js";

type TranscriptDisplaySettings = DisplayLimits & AppearanceSettings;

export interface Settings {
  version: 1;
  grouping: GroupingSettings;
  intent: IntentPolicy;
  display: TranscriptDisplaySettings;
}
export function defaultSettings(): Settings {
  return { version: 1, grouping: { exploration: ["read", "grep", "find", "ls"], mutation: ["edit", "write"], standalone: [] },
    intent: { enabled: true, language: "auto", maxLength: INTENT_MAX_LENGTH }, display: { ...DEFAULT_DISPLAY_LIMITS } };
}
export function validSettingsToolName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && name.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
}

function names(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 4096 || ![...value].every(validSettingsToolName)) {
    throw new Error("Tool lists must contain at most 4096 non-empty exact tool names without control characters");
  }
  return [...new Set(value as string[])];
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
  const operations: unknown[] = [...rawOperations];
  if (!operations.every(isOperationSelector)) {
    throw new Error(`${key}.matchAny.operations must contain supported operation selectors`);
  }
  if (!tools.length && !operations.length) throw new Error(`${key}.matchAny must contain at least one match`);

  const heading = Object.hasOwn(value, "heading") ? parseHeading(value.heading, `${key}.heading`) : undefined;
  return { matchAny: {
    ...(tools.length ? {tools} : {}),
    ...(operations.length ? {operations: [...new Set(operations)]} : {}),
  }, ...(heading ? {heading} : {}) };
}

function parseGrouping(value: Record<string, unknown>): GroupingSettings {
  const exploration = names(value.exploration), mutation = names(value.mutation);
  const standalone = Object.hasOwn(value, "standalone") ? names(value.standalone) : [];
  if (exploration.some((name) => mutation.includes(name) || standalone.includes(name)) || mutation.some((name) => standalone.includes(name))) {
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
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.grouping) || !isRecord(value.intent)) throw new Error("Expected settings version 1 with grouping and intent objects");
  for (const [object, allowed] of [[value, ["version", "grouping", "intent", "display"]], [value.grouping, ["exploration", "mutation", "standalone", "style", "rules"]], [value.intent, ["enabled", "language", "maxLength"]]] as const) {
    if (Object.keys(object).some((key) => !(allowed as readonly string[]).includes(key))) throw new Error("Unknown settings key; refusing to silently discard it");
  }
  const grouping = parseGrouping(value.grouping);
  const { enabled, language, maxLength } = value.intent;
  if (typeof enabled !== "boolean" || !["auto", "en", "zh-CN"].includes(String(language)) || typeof maxLength !== "number" || !Number.isInteger(maxLength)) {
    throw new Error("Intent requires enabled:boolean, language:auto|en|zh-CN and integer maxLength (clamped to 16–256)");
  }
  const display: TranscriptDisplaySettings = { ...DEFAULT_DISPLAY_LIMITS };
  if (Object.hasOwn(value, "display")) {
    const displayKeys = ["rowMaxWidth", "commandMaxWidth", "intentMaxWidth", "commandPreview", "toolDuration", "codemode",
      "messageAppearance", "toolRowStyle", "toolFailureEmphasis"];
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
    if (Object.hasOwn(value.display, "toolFailureEmphasis")) {
      const emphasis = value.display.toolFailureEmphasis;
      const choice = TOOL_FAILURE_EMPHASES.find(option => option === emphasis);
      if (!choice) throw new Error("Tool failure emphasis must be marker-and-text or whole-summary");
      display.toolFailureEmphasis = choice;
    }
    if (Object.hasOwn(value.display, "codemode")) {
      if (value.display.codemode !== "items" && value.display.codemode !== "flat" && value.display.codemode !== "native") throw new Error("Codemode must be items, flat or native");
      display.codemode = value.display.codemode;
    }
    if (Object.hasOwn(value.display, "commandPreview")) {
      const mode = value.display.commandPreview;
      if (mode !== "compact" && mode !== "raw") throw new Error("Command preview must be compact or raw");
      display.commandPreview = mode;
    }
    if (Object.hasOwn(value.display, "toolDuration")) {
      if (typeof value.display.toolDuration !== "boolean") throw new Error("Tool duration must be boolean");
      display.toolDuration = value.display.toolDuration;
    }
    for (const key of ["rowMaxWidth", "commandMaxWidth", "intentMaxWidth"] as const) {
      if (!Object.hasOwn(value.display, key)) continue;
      const width = value.display[key];
      if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > 4096) throw new Error("Display widths must be integers from 1 to 4096 terminal columns");
      display[key] = width;
    }
  }
  return { version: 1, grouping, intent: { enabled, language: language as IntentPolicy["language"], maxLength: clampIntentLength(maxLength) }, display };
}

export class SettingsFile {
  constructor(readonly path: string) {}
  private async raw(): Promise<string | undefined> {
    let file;
    try { file = await open(this.path, "r"); }
    catch (error) { if (isRecord(error) && error.code === "ENOENT") return undefined; throw error; }
    try {
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length === buffer.length) throw new Error("Settings file exceeds 1 MiB");
      return buffer.subarray(0, length).toString("utf8");
    } finally { await file.close(); }
  }
  async load(): Promise<{ settings: Settings; original: string | undefined }> {
    const original = await this.raw();
    return { settings: original === undefined ? defaultSettings() : parseSettings(JSON.parse(original)), original };
  }
  async save(settings: Settings, expected: string | undefined): Promise<void> {
    const data = JSON.stringify(parseSettings(settings), null, 2) + "\n";
    if (Buffer.byteLength(data) > 1024 * 1024) throw new Error("Settings exceed 1 MiB");
    if (await this.raw() !== expected) throw new Error("Settings changed since this dialog opened; reopen it before saving");
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, data, { flag: "wx", mode: 0o600 });
      await rename(temp, this.path);
    } finally {
      await unlink(temp).catch((error: unknown) => { if (!isRecord(error) || error.code !== "ENOENT") throw error; });
    }
  }
}
