import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { RowTheme } from "./summary-style.js";
import type { AppearanceLayout, AppearancePreset } from "./transcript-appearance.js";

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
const TRAILING_SHELL_ZONES = /(?:\x1b\]133;[BC]\x07)+$/;
const BACKGROUND_RESET = "\x1b[49m";

export function leadingShellZones(line: string): string {
  return LEADING_SHELL_ZONES.exec(line)?.[0] ?? "";
}

export function hasBlankEdges(lines: readonly string[]): boolean {
  const first = lines[0], last = lines.at(-1);
  return lines.length >= 3 && first !== undefined && last !== undefined &&
    !stripTerminalSequences(first).trim() && !stripTerminalSequences(last).trim();
}

/** Layout has verified one blank padding row at each edge of the native user card. */
export function omitUserPadding(lines: readonly string[]): string[] {
  const content = lines.slice(1, -1);
  content[0] = leadingShellZones(lines[0]!) + content[0]!;
  content[content.length - 1] += leadingShellZones(lines.at(-1)!);
  return content;
}

export function userMessageBackground(theme: RowTheme, choice: AppearanceLayout["userMessageBackground"]): string {
  if (choice === "none") return "";
  return theme.getBgAnsi?.(choice === "theme" ? "userMessageBg" : "toolPendingBg") ?? "";
}

interface MessageFill {
  readonly width: number;
  readonly native: string;
  readonly color: string;
}

function containsImage(line: string): boolean {
  return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

export function addMessageGutter(lines: readonly string[], gutter?: MessageGutter, fill?: MessageFill): string[] {
  const continuation = " ".repeat(gutter?.columns ?? 0);
  let prefix = gutter?.marker ?? "";

  return lines.map(line => {
    if (containsImage(line)) return line;

    const start = leadingShellZones(line);
    const end = TRAILING_SHELL_ZONES.exec(line.slice(start.length))?.[0] ?? "";
    let content = line.slice(start.length, line.length - end.length);
    if (fill?.native && content.startsWith(fill.native) && content.endsWith(BACKGROUND_RESET))
      content = content.slice(fill.native.length, -BACKGROUND_RESET.length);

    if (prefix && stripTerminalSequences(content).trim()) {
      content = prefix + content;
      prefix = continuation;
    }
    if (fill?.color) {
      const padding = " ".repeat(Math.max(0, fill.width - visibleWidth(content)));
      content = fill.color + content + padding + BACKGROUND_RESET;
    }
    return start + content + end;
  });
}

export class MessageDecoration {
  private last?: {
    source: readonly string[];
    output: readonly string[];
    gutter: MessageGutter | undefined;
    fill: MessageFill | undefined;
  };

  render(source: readonly string[], gutter?: MessageGutter, fill?: MessageFill): string[] {
    const prior = this.last;
    if (prior && prior.gutter?.marker === gutter?.marker && prior.gutter?.columns === gutter?.columns &&
        prior.fill?.width === fill?.width && prior.fill?.native === fill?.native && prior.fill?.color === fill?.color &&
        prior.source.length === source.length && source.every((line, i) => line === prior.source[i]))
      return prior.output.slice();

    const output = addMessageGutter(source, gutter, fill);
    // The host can edit its lines in place. Never retain inline image payloads.
    if (source.some(containsImage)) delete this.last;
    else this.last = { source: source.slice(), output: output.slice(), gutter, fill };
    return output;
  }
}
