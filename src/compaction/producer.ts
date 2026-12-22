import { isRecord } from "../intent.ts";
import type { EntryNotice } from "../notices/source.ts";

export const COMPACTION_DISPLAY_TYPE = "codex-native-compaction-display";
const NATIVE_STRATEGIES = new Set(["openai-native-compact-v1", "openai-responses-compaction-v2"]);
const OPAQUE_SUMMARY = "[OpenAI native compaction checkpoint]";
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export interface Route { readonly provider: string; readonly api: string }

export function currentRoute(value: unknown): Route | undefined {
  if (!isRecord(value)) return;
  const {provider, api, id} = value;
  if (nonempty(provider) && nonempty(api) && nonempty(id)) return {provider, api};
}

export function declaredCheckpointRoute(value: unknown): Route | undefined {
  if (!isRecord(value)) return;
  const {strategy, provider, api} = value;
  if (typeof strategy !== "string" || !NATIVE_STRATEGIES.has(strategy) || !nonempty(provider) || !nonempty(api) ||
      ![value.model, value.baseUrl, value.createdAt].every(nonempty) || !Array.isArray(value.compactedWindow)) return;
  return {provider, api};
}

export interface Checkpoint {
  readonly id: string;
  readonly summary: string | undefined;
  readonly portable: boolean | undefined;
  readonly tokensBefore: number;
  readonly nativeRoute: Route | undefined;
}

export function checkpointPosition(value: unknown) {
  if (!isRecord(value) || value.type !== "compaction") return;
  const {id, tokensBefore} = value;
  if (nonempty(id) && typeof tokensBefore === "number" && Number.isFinite(tokensBefore)) return {id, tokensBefore};
}

export function checkpoint(value: unknown): Checkpoint | undefined {
  const position = checkpointPosition(value);
  if (!position || !isRecord(value)) return;
  let summary: string | undefined;
  try {
    const text = value.summary;
    if (typeof text === "string") summary = text;
  } catch { /* Unknown portability is not a reason to warn. */ }
  const portable = summary === undefined ? undefined : nonempty(summary) && summary !== OPAQUE_SUMMARY;
  let nativeRoute: Route | undefined;
  try { nativeRoute = declaredCheckpointRoute(value.details); } catch { /* Route information alone is optional. */ }
  return {...position, summary, portable, nativeRoute};
}

export function checkpointRouteMismatch({portable, nativeRoute}: Checkpoint, active: boolean, route: Route | undefined): boolean {
  if (!active || !nativeRoute || !route || portable !== false) return false;
  return nativeRoute.provider !== route.provider || nativeRoute.api !== route.api;
}

export interface CheckpointNotice {
  readonly checkpointEntryId: string;
  readonly kind: "usage" | "explanation";
  readonly content: string;
}

export function readCheckpointNotice(notice: EntryNotice, data: unknown): CheckpointNotice | undefined {
  if (notice.customType !== COMPACTION_DISPLAY_TYPE || !isRecord(data)) return;
  const {compactionEntryId, content, kind} = data;
  if (!nonempty(compactionEntryId) || typeof content !== "string" || kind !== undefined && kind !== "usage") return;
  return {checkpointEntryId: compactionEntryId, kind: kind ?? "explanation", content};
}
