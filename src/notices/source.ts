import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { outputCaption } from "../caption-text.ts";
import { isRecord } from "../intent.ts";

interface NoticeSource {
  readonly sessionId: string;
  readonly customType: string;
  readonly source: Readonly<Record<string, unknown>>;
}

export interface EntryNotice extends NoticeSource {
  readonly kind: "entry";
  readonly entryId: string;
}

interface MessageNotice extends NoticeSource {
  readonly kind: "message";
}

export type Notice = EntryNotice | MessageNotice;

export function entryNotice(sessionId: string, value: unknown): EntryNotice | undefined {
  return isRecord(value) && value.type === "custom" && typeof value.customType === "string" && nonempty(value.id)
    ? { kind: "entry", sessionId, customType: value.customType, entryId: value.id, source: value }
    : undefined;
}

export function messageNotice(sessionId: string, value: unknown): MessageNotice | undefined {
  return isRecord(value) && value.role === "custom" && value.display === true && typeof value.customType === "string"
    ? { kind: "message", sessionId, customType: value.customType, source: value }
    : undefined;
}

export interface NoticeHeading {
  readonly title: string;
  readonly status?: string;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function bindingHeading(data: unknown): NoticeHeading | undefined {
  if (!isRecord(data) || data.protocol !== 1 || !nonempty(data.id) || !nonempty(data.content) || typeof data.title !== "string")
    return undefined;
  const title = stripTerminalSequences(data.title).replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim();
  return title ? { title } : undefined;
}

const SHELL_HEADING = "Background shell completion";

function shellHeading({ content, details }: MessageNotice["source"]): NoticeHeading | undefined {
  const prefix = SHELL_HEADING + ":\n";
  if (!isRecord(details) || !nonempty(details.completionBatchId) || typeof content !== "string" || !content.startsWith(prefix))
    return undefined;
  let records: unknown;
  try { records = JSON.parse(content.slice(prefix.length)); } catch { return undefined; }
  if (!Array.isArray(records) || !records.length) return undefined;

  const sessions = new Set<number>();
  let failed = 0, unknown = 0, received = false;
  for (const record of records as unknown[]) {
    if (!isRecord(record) || typeof record.session_id !== "number" || !Number.isSafeInteger(record.session_id) ||
        record.session_id < 1 || sessions.has(record.session_id) ||
        typeof record.command !== "string" || typeof record.output !== "string") return undefined;
    sessions.add(record.session_id);
    received ||= record.output.length > 0;
    const code = record.exit_code;
    if (code === undefined) unknown++;
    else if (typeof code !== "number" || !Number.isSafeInteger(code)) return undefined;
    else if (code !== 0) failed++;
  }

  const title = `${outputCaption(received)} · ${sessions.size} ${sessions.size === 1 ? "session" : "sessions"}`;
  const status = [failed ? `${failed} failed` : "", unknown ? `${unknown} unknown` : ""].filter(Boolean).join(", ");
  return status ? { title, status } : { title };
}

export function noticeEnrichment(notice: Notice): NoticeHeading | undefined {
  if (notice.kind === "message")
    return notice.customType === "codex-shell-completion" ? shellHeading(notice.source) : undefined;
  switch (notice.customType) {
    case "codex-notebook-status":
    case "vm-binding-status":
      return bindingHeading(notice.source.data);
  }
}
