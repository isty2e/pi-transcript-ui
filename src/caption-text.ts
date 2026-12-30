import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export function outputCaption(received: boolean) {
  return received ? "Received output" : "No new output";
}

export type CaptionWidth = number | "auto";
export const DEFAULT_CAPTION_LIMIT = "auto";
export const CAPTION_PREVIEW_WIDTH = 120;

/** Without a viewport (e.g. a navigator label), Auto uses the normal label budget. */
export function captionWidth(available: number | undefined, limit: CaptionWidth = DEFAULT_CAPTION_LIMIT): number {
  const width = available ?? (limit === "auto" ? CAPTION_PREVIEW_WIDTH : limit);
  return Math.max(0, limit === "auto" ? width : Math.min(width, limit));
}

export function outputPadding(outputPad: number | undefined): number {
  return outputPad !== undefined && Number.isSafeInteger(outputPad) && outputPad > 0 ? outputPad : 0;
}

export function paintCaption(width: number, outputPad: number | undefined, fit: (columns: number) => readonly string[]): string[] {
  // Keep one content column when possible, even if both host insets would consume the pane.
  const inset = Math.min(outputPadding(outputPad), Math.max(0, Math.floor((width - 1) / 2)));
  const lines = fit(Math.max(0, width - 2 * inset));
  if (inset === 0) return [...lines];

  const left = " ".repeat(inset);
  return lines.map(line => line ? left + line : line);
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

export type CaptionPlacement = "standalone" | "attached";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A leading cluster can join a narrow delimiter (space, parenthesis, path separator or ellipsis).
export function attachedWidth(text: string): number {
  return text.charCodeAt(0) < 128 ? visibleWidth(text) : visibleWidth(" " + text) - 1;
}

// A narrower join cannot buy columns beyond a field’s own limit.
export function captionJoinExtra(text: string): number {
  if (!text || text.charCodeAt(0) < 128) return 0;
  const clusters = graphemes.segment(text);
  const first = clusters.containing(0)?.segment ?? clusters[Symbol.iterator]().next().value?.segment ?? text;
  return Math.max(0, attachedWidth(first) - visibleWidth(first));
}

export function truncateAttached(text: string, width: number, extra = captionJoinExtra(text)): string {
  if (width <= 0) return "";
  if (width > extra) return truncateCaption(text, width - extra);
  return width === extra && visibleWidth(text) === 0 ? text : "…";
}

export function truncateCaption(text: string, width: number, ellipsis = "…"): string {
  const fitted = truncateToWidth(text, Math.max(0, width), ellipsis);
  // Pi may emit resets around a width ellipsis even for plain input.
  return fitted === text ? text : stripTerminalSequences(fitted);
}

// Pi truncates and composites each color run separately. Keep theme changes between graphemes.
export function fitStyledCaption(line: string, width: number): string {
  if (width <= 0) return "";
  const style = /\x1b\[[0-9;:]*m/g;
  const plain = line.replace(style, "");
  const ellipsis = "...";
  const fitted = truncateToWidth(plain, width, ellipsis);
  const clipped = fitted !== plain;
  if (line === plain || (clipped && width <= ellipsis.length)) return fitted;

  // Printable ASCII and the usual caption markers cannot combine with one another.
  if (!clipped && !/[^\x20-\x7e▸▾⏺•…↵—]/.test(plain)) return line;

  const kept = clipped ? stripTerminalSequences(fitted).length - ellipsis.length : plain.length;
  let clusters: Intl.Segments | undefined;
  let scan: Intl.SegmentIterator<Intl.SegmentData> | undefined;
  let painted = "", cursor = 0, styleLength = 0;
  for (const code of line.matchAll(style)) {
    const at = code.index - styleLength;
    if (clipped && at >= kept) break;
    styleLength += code[0].length;

    // Finish the cluster in its starting style, then apply pending changes in order.
    let end = Math.max(cursor, at);
    if (at > cursor && at < kept && (plain.charCodeAt(at - 1) >= 128 || plain.charCodeAt(at) >= 128)) {
      clusters ??= graphemes.segment(plain.slice(0, kept));
      let left = clusters.containing(at - 1);
      if (!left) {
        // An in-range lookup can miss on Pi-Bolt. Style offsets advance, so one scan covers all misses.
        scan ??= clusters[Symbol.iterator]();
        do { left = scan.next().value; } while (left && left.index + left.segment.length < at);
        if (!left) return fitted;
      }
      end = left.index + left.segment.length;
    }
    painted += plain.slice(cursor, end) + code[0];
    cursor = end;
  }
  return painted + fitted.slice(cursor);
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
