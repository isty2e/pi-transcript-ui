import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { NoticeTitleColor } from "../transcript-appearance.js";

export type PaintNoticeTitle = (text: string) => string;

export function paintNoticeTitle(theme: Pick<Theme, "fg"> | undefined, color: NoticeTitleColor, text: string): string {
  return !theme || color === "terminal" ? text : theme.fg(color, text);
}

export function fitNoticeTitle(
  {prefix, title, suffix = ""}: {prefix: string; title: string; suffix?: string},
  width: number, paint?: PaintNoticeTitle,
): string {
  const fitted = truncateToWidth(prefix + title + suffix, width);
  if (!paint || !fitted.startsWith(prefix) || fitted.length === prefix.length) return fitted;

  // Apply the foreground after fitting, outside the disclosure and status spans.
  const afterPrefix = fitted.slice(prefix.length);
  const visibleTitle = afterPrefix.startsWith(title) ? title : afterPrefix;
  return prefix + paint(visibleTitle) + afterPrefix.slice(visibleTitle.length);
}
