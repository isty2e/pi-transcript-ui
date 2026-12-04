import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { AppearancePreset } from "./transcript-appearance.js";

export type MessageRole = "user" | "assistant";

const ROLE_MARKERS = {
  codex: { user: "› ", assistant: "• " },
  claude: { user: "❯ ", assistant: "⏺ " },
} as const;

export interface MessageGutter {
  readonly marker: string;
  readonly columns: number;
}

export function messageGutter(appearance: AppearancePreset, role: MessageRole, width: number, padding: number): MessageGutter | undefined {
  if (appearance === "pi" || !Number.isSafeInteger(padding) || padding < 0) return undefined;
  const marker = ROLE_MARKERS[appearance][role];
  const columns = visibleWidth(marker);
  return width > columns + 2 * padding ? { marker, columns } : undefined;
}

const LEADING_SHELL_ZONES = /^(?:\x1b\]133;[ABC]\x07)*/;
const USER_ZONE_END = "\x1b]133;B\x07\x1b]133;C\x07";
const BACKGROUND_RESET = "\x1b[49m";

export function omitUserBottomPadding(lines: string[]): string[] {
  const footer = lines.at(-1);
  if (lines.length < 2 || !footer?.startsWith(USER_ZONE_END) ||
      stripTerminalSequences(footer.slice(USER_ZONE_END.length)).trim() !== "") return lines;

  // Pi puts the closing shell markers on the bottom padding row.
  const content = lines.slice(0, -1);
  content[content.length - 1] += USER_ZONE_END;
  return content;
}

export function addMessageGutter(lines: readonly string[], gutter: MessageGutter, background?: string): string[] {
  const output: string[] = [];
  const continuation = " ".repeat(gutter.columns);
  let prefix = gutter.marker;

  for (const line of lines) {
    const zones = LEADING_SHELL_ZONES.exec(line)?.[0] ?? "";
    let content = line.slice(zones.length);
    // Remove Pi's outer message fill without changing the Markdown body's colors.
    if (background && content.startsWith(background) && content.endsWith(BACKGROUND_RESET))
      content = content.slice(background.length, -BACKGROUND_RESET.length);

    if (stripTerminalSequences(content).trim().length === 0) {
      output.push(zones + content);
    } else {
      output.push(zones + prefix + content);
      prefix = continuation;
    }
  }
  return output;
}
