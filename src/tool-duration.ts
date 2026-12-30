import { isRecord } from "./intent.ts";

// A failed lookup must not make an otherwise complete summary reusable.
export function readToolDuration(result: unknown): number | null | undefined {
  try {
    if (!isRecord(result)) return undefined;
    const duration = result.durationMs;
    return typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : undefined;
  } catch {
    return null;
  }
}

export function toolDurationMs(result: unknown, isPartial: boolean): number | undefined {
  return isPartial ? undefined : readToolDuration(result) ?? undefined;
}
