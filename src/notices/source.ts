import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { outputCaption } from "../caption-text.ts";
import { isRecord } from "../intent.ts";

export interface NoticeHeading {
  readonly title: string;
  readonly status?: string;
}

interface NoticeMount {
  readonly sessionId: string;
  readonly customType: string;
}

export interface EntryNotice extends NoticeMount {
  readonly kind: "entry";
  readonly entryId: string;
}

export interface MessageNotice extends NoticeMount {
  readonly kind: "message";
}

export function entryNotice(sessionId: string, value: unknown): EntryNotice | undefined {
  if (!isRecord(value) || value.type !== "custom") return;
  const {customType, id} = value;
  if (typeof customType !== "string" || !nonempty(id)) return;
  return {kind: "entry", sessionId, customType, entryId: id};
}

export function messageNotice(sessionId: string, value: unknown): MessageNotice | undefined {
  if (!isRecord(value) || (value.role !== "custom" && value.type !== "custom_message") || value.display !== true) return;
  const customType = value.customType;
  if (typeof customType === "string") return {kind: "message", sessionId, customType};
}

// Null means that the occurrence itself is no longer bound. An unsupported
// title alone still allows use of the renderer's current folded caption.
export function observeHeading(binding: EntryNotice | MessageNotice, value: unknown): NoticeHeading | undefined | null {
  if (!isRecord(value)) return null;
  const {sessionId, customType} = binding;
  if (binding.kind === "entry") {
    const current = entryNotice(sessionId, value);
    if (current?.entryId !== binding.entryId || current.customType !== customType) return null;
    if (customType === "codex-notebook-status" || customType === "vm-binding-status") {
      try { return bindingHeading(value.data); } catch { return; }
    }
  } else {
    if (messageNotice(sessionId, value)?.customType !== customType) return null;
    if (customType === "codex-shell-completion") {
      try { return shellHeading(value.content, value.details); } catch { return; }
    }
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function bindingHeading(data: unknown): NoticeHeading | undefined {
  if (!isRecord(data) || data.protocol !== 1 || !nonempty(data.id) || !nonempty(data.content)) return;
  const value = data.title;
  if (typeof value !== "string") return;
  const title = stripTerminalSequences(value).replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim();
  return title ? {title} : undefined;
}

function shellHeading(content: unknown, details: unknown): NoticeHeading | undefined {
  const prefix = "Background shell completion:\n";
  if (!isRecord(details) || !nonempty(details.completionBatchId) || typeof content !== "string" || !content.startsWith(prefix)) return;
  const records: unknown = JSON.parse(content.slice(prefix.length));
  if (!Array.isArray(records) || !records.length) return;

  const sessions = new Set<number>();
  let failed = 0, unknown = 0, received = false;
  for (const record of records as unknown[]) {
    if (!isRecord(record) || typeof record.session_id !== "number" || !Number.isSafeInteger(record.session_id) ||
        record.session_id < 1 || sessions.has(record.session_id) ||
        typeof record.command !== "string" || typeof record.output !== "string") return;
    sessions.add(record.session_id);
    received ||= record.output.length > 0;
    const code = record.exit_code;
    if (code === undefined) unknown++;
    else if (typeof code !== "number" || !Number.isSafeInteger(code)) return;
    else if (code !== 0) failed++;
  }

  const title = `${outputCaption(received)} · ${sessions.size} ${sessions.size === 1 ? "session" : "sessions"}`;
  const status = [failed ? `${failed} failed` : "", unknown ? `${unknown} unknown` : ""].filter(Boolean).join(", ");
  return status ? {title, status} : {title};
}
