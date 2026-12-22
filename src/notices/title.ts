import type { Theme } from "@earendil-works/pi-coding-agent";
import { paintCaption } from "../caption-text.ts";
import type { NoticeHeading } from "./source.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { NoticeTitleColor } from "../transcript-appearance.ts";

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

export type PaintEntryTitle = (role: Notice["role"], title: string) => string;

export interface Notice {
  readonly role: "notice" | "compaction";
  readonly heading: NoticeHeading | undefined;
  readonly mounted: "folded" | "body" | "unknown" | "missing";
  readonly requested: boolean;
  readonly control: "caption" | "button" | undefined;
  readonly warning?: string;
}

export function noticeHeader(notice: Notice) {
  const {heading, mounted, control} = notice;
  if (!heading || !control || (mounted !== "folded" && mounted !== "body")) return;
  return { ...heading, role: notice.role, warning: notice.warning, control, open: mounted === "body" };
}

export type NoticeHeader = NonNullable<ReturnType<typeof noticeHeader>>;

export function renderNoticeHeader(header: NoticeHeader, width: number, padding: number | undefined, paint: PaintEntryTitle) {
  const {title, status, warning, role, open} = header;
  return paintCaption(width, padding, columns => {
    if (header.control === "caption") return [truncateToWidth(title, columns)];
    const prefix = open ? "▾ " : "▸ ";
    const color = (text: string) => paint(role, text);
    if (!status) return [fitNoticeTitle({prefix, title, suffix: warning ? " · " + warning : ""}, columns, color)];
    const suffix = " — " + status;
    const room = columns - visibleWidth(suffix);
    return [room >= 4 ? fitNoticeTitle({prefix, title}, room, color) + suffix
      : fitNoticeTitle({prefix: prefix + status + " · ", title}, columns, color)];
  });
}
