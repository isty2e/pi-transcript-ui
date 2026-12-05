import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const DEFAULT_CAPTION_WIDTH = 120;
export type CaptionWidth = number | "auto";

/** Without a viewport (e.g. a navigator label), Auto uses the normal label budget. */
export function captionWidth(available: number | undefined, limit: CaptionWidth = DEFAULT_CAPTION_WIDTH): number {
  const width = available ?? (limit === "auto" ? DEFAULT_CAPTION_WIDTH : limit);
  return Math.max(0, limit === "auto" ? width : Math.min(width, limit));
}

export function captionRoom(width: number, occupied: string): number {
  return Math.max(0, width - visibleWidth(occupied));
}

export function captionIndent(width: number, indent: number): number {
  return Math.min(indent, Math.max(0, width - 1));
}

/** Project source text into a single-line caption before measuring or applying theme styles. */
export function captionText(text: string): string {
  return stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
}

export function truncateCaption(text: string, width: number, ellipsis = "…"): string {
  const fitted = truncateToWidth(text, Math.max(0, width), ellipsis);
  // Pi may emit resets around a width ellipsis even for plain input.
  return fitted === text ? text : stripTerminalSequences(fitted);
}

/** Keep a prefix of complete, prioritized status phrases, without a dangling separator. */
export function fitCaptionStatus(labels: readonly string[], width: number, prefix = " — "): string {
  let status = "";
  for (const label of labels) {
    const next = status ? status + ", " + label : prefix + label;
    if (visibleWidth(next) > width) break;
    status = next;
  }
  return status;
}

export function compactCaption(width: number, marker: string, status: string, short = marker): string {
  const marked = marker + " " + status;
  if (visibleWidth(marked) <= width) return marked;
  return visibleWidth(status) <= width ? status : truncateCaption(short, width);
}
