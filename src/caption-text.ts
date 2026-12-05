import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";

/** Project source text into a single-line caption before measuring or applying theme styles. */
export function captionText(text: string): string {
  return stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
}

export function truncateCaption(text: string, width: number, ellipsis = "…"): string {
  const fitted = truncateToWidth(text, Math.max(0, width), ellipsis);
  // Pi may emit resets around a width ellipsis even for plain input.
  return fitted === text ? text : stripTerminalSequences(fitted);
}
