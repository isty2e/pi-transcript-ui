import { visibleWidth } from "@earendil-works/pi-tui";
import { attachedWidth, captionJoinExtra, captionText, truncateCaption, type CaptionPlacement } from "./caption-text.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function middleClip(text: string, width: number, leadingExtra: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) + leadingExtra <= width) return text;

  const segments = Array.from(graphemes.segment(text), part => part.segment);
  const tailBudget = Math.ceil((width - 1) / 2);
  let tailWidth = 0, start = segments.length;
  while (start > 0) {
    const next = segments[start - 1]!;
    const nextWidth = visibleWidth(next);
    if (tailWidth + Math.max(nextWidth, attachedWidth(next)) > tailBudget) break;
    tailWidth += nextWidth;
    start--;
  }

  const tail = "…" + segments.slice(start).join("");
  const head = truncateCaption(text, width - visibleWidth(tail) - leadingExtra, "");
  return head + tail;
}

export function pathPreview(path: string, width: number, placement: CaptionPlacement = "standalone"): string {
  width = Math.max(0, Math.floor(width));
  if (width === 0) return "";
  const text = captionText(path);
  const leadingExtra = placement === "attached" ? captionJoinExtra(text) : 0;
  if (visibleWidth(text) + leadingExtra <= width) return text;

  const windows = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\");
  const root = (windows ? /^(?:[A-Za-z]:[\\/]+|~[\\/]+|[\\/]+)/ : /^(?:~\/+|\/+)/).exec(text)?.[0] ?? "";
  const body = text.slice(root.length);
  const parts = Array.from(body.matchAll(windows ? /[^\\/]+/g : /[^/]+/g));
  const rootWidth = visibleWidth(root);
  if (parts.length <= 1) {
    if (!root) return middleClip(text, width, leadingExtra);
    const rootBudget = width - attachedWidth(body);
    if (rootBudget >= 1) return truncateCaption(root, rootBudget) + body;
    if (width <= rootWidth) return middleClip(text, width, leadingExtra);
    return root + middleClip(body, width - rootWidth, captionJoinExtra(body));
  }

  const suffixWidths: number[] = new Array(parts.length);
  const separators: string[] = new Array(parts.length);
  let suffixWidth = 0;
  // Every retained suffix starts after a separator or the ellipsis of a shortened prefix.
  for (let i = parts.length - 1; i >= 1; i--) {
    const part = parts[i]!;
    const end = parts[i + 1]?.index ?? body.length;
    suffixWidth += attachedWidth(body.slice(part.index, end));
    suffixWidths[i] = suffixWidth;
    separators[i] = body.slice(parts[i - 1]!.index + parts[i - 1]![0].length, part.index);
  }

  const first = parts[0]![0];
  const prefix = root + first + separators[1] + "…";
  const prefixWidth = visibleWidth(prefix) + leadingExtra;
  for (let i = 2; i < parts.length; i++) {
    if (prefixWidth + visibleWidth(separators[i]!) + suffixWidths[i]! <= width) {
      return prefix + separators[i] + body.slice(parts[i]!.index);
    }
  }

  const last = parts.length - 1;
  const tail = body.slice(parts[last]!.index);
  const gap = parts.length > 2 ? separators[1] + "…" + separators[last] : separators[last]!;
  const firstBudget = width - rootWidth - visibleWidth(gap) - suffixWidths[last]! - (root ? captionJoinExtra(first) : leadingExtra);
  if (firstBudget >= 2) {
    const head = truncateCaption(first, firstBudget);
    if (head !== "…") return root + head + gap + tail;
  }

  for (let i = 1; i < parts.length; i++) {
    if (rootWidth + 1 + visibleWidth(separators[i]!) + suffixWidths[i]! <= width) {
      return root + "…" + separators[i] + body.slice(parts[i]!.index);
    }
  }
  const omitted = root + "…" + separators[last];
  const originBudget = width - suffixWidths[last]!;
  if (originBudget >= 1) return truncateCaption(omitted, originBudget) + tail;
  const nameBudget = width - visibleWidth(omitted);
  return nameBudget > 0 ? omitted + middleClip(tail, nameBudget, captionJoinExtra(tail)) : middleClip(text, width, leadingExtra);
}
