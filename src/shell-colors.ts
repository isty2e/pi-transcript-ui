import { highlightCode, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { COMMAND_SOURCE_LIMIT, type CommandPreviewPlan, type CompactShell } from "./command-preview.ts";
import type { CommandSpan } from "./display.ts";

type Palette = { getFgAnsi?: Theme["getFgAnsi"] };
interface ColorRun { start: number; end: number; color: string }
const tokens: ThemeColor[] = ["syntaxKeyword", "syntaxType", "syntaxString", "syntaxVariable", "syntaxNumber",
  "syntaxComment", "syntaxFunction", "syntaxOperator", "syntaxPunctuation", "muted", "text", "mdCodeBlock"];

function colorRuns(source: string, ansi: string): ColorRun[] {
  const runs: ColorRun[] = [];
  let cursor = 0, offset = 0, color = "";
  const append = (text: string): void => {
    if (!text) return;
    if (text.includes("\x1b") || source.slice(cursor, cursor + text.length) !== text) throw new Error("Source mismatch");
    const end = cursor + text.length, last = runs.at(-1);
    if (last && last.color === color) last.end = end;
    else runs.push({ start: cursor, end, color });
    cursor = end;
  };
  const pattern = /\x1b\[([0-9;]*)m/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(ansi))) {
    append(ansi.slice(offset, match.index));
    const parameters = match[1]!;
    if (parameters === "" || parameters === "0" || parameters === "39") color = "";
    else if (/^(?:3[0-7]|9[0-7]|38;5;\d+|38;2;\d+;\d+;\d+)$/.test(parameters)) color = match[0];
    else throw new Error("Unsupported foreground sequence");
    offset = match.index + match[0].length;
  }
  append(ansi.slice(offset));
  if (cursor !== source.length) throw new Error("Incomplete source");
  return runs;
}

function projectColors(source: string, plan: CommandPreviewPlan, runs: readonly ColorRun[], fg: Theme["getFgAnsi"]): string {
  const markerColor = fg("muted"), operatorColor = fg("syntaxOperator");
  let run = 0, cursor = 0, previousSourceEnd = 0, current = "", result = "";
  const append = (text: string, color: string) => {
    if (!text) return;
    if (color !== current) { result += color || "\x1b[39m"; current = color; }
    result += text;
  };
  for (const span of plan.spans!) {
    if (span.start < cursor || span.end <= span.start || span.end > plan.text.length) throw new Error("Invalid preview span");
    append(plan.text.slice(cursor, span.start), "");
    if (span.origin === "marker") append(plan.text.slice(span.start, span.end), span.separator ? operatorColor : markerColor);
    else {
      const end = span.origin + span.end - span.start;
      if (span.origin < previousSourceEnd || end > source.length || source.slice(span.origin, end) !== plan.text.slice(span.start, span.end)) throw new Error("Invalid source span");
      let position = span.origin;
      while (position < end) {
        while (runs[run] && runs[run]!.end <= position) run++;
        const style = runs[run];
        if (!style || style.start > position) throw new Error("Unmapped source");
        const next = Math.min(end, style.end);
        append(plan.text.slice(span.start + position - span.origin, span.start + next - span.origin), span.separator ? operatorColor : style.color);
        position = next;
      }
      previousSourceEnd = end;
    }
    cursor = span.end;
  }
  append(plan.text.slice(cursor), "");
  return result + (current ? "\x1b[39m" : "");
}

// Pi's Bash grammar (also used for zsh) tries a function declaration at every
// word character. On a plain line, isolated long words are never keywords.
function highlightShell(source: string, shell: CompactShell): string {
  const literal = "__PI_LONG_WORD__";
  if (source.length >= 512 && !/[^\w ./+~:,@%=-]/.test(source) && !source.includes(literal)) {
    const words: string[] = [];
    const short = source.replace(/(?<!\S)\w{512,}(?!\S)/g, word => {
      words.push(word);
      return literal;
    });
    if (words.length) {
      let i = 0;
      const ansi = highlightCode(short, shell).join("\n").replaceAll(literal, () => words[i++] ?? literal);
      if (stripTerminalSequences(ansi) === source) return ansi;
    }
  }
  return highlightCode(source, shell).join("\n");
}

/** One row owns this cache; inactive callbacks must not repopulate it. */
export function createCommandColorizer(highlight: (source: string, shell: CompactShell) => string = highlightShell) {
  let styles: { source: string; palette: string; runs: ColorRun[] } | undefined;
  let last: { source: string; palette: string; width: number; raw: string; result: string } | undefined;
  const clear = (): void => { styles = undefined; last = undefined; };
  const remember = (input: CommandSpan, palette: string, raw: string, result: string): string => {
    last = { source: input.target.command, palette, width: input.width, raw, result };
    return result;
  };
  return {
    clear,
    format(input: CommandSpan, raw: string, theme: Palette): string {
      const {target, plan} = input;
      const source = target.command, shell = target.compactSyntax();
      if (!plan.spans || !theme.getFgAnsi || !shell || source.length > COMMAND_SOURCE_LIMIT) { clear(); return raw; }

      let key = "";
      try {
        if (plan.text !== stripTerminalSequences(raw)) { clear(); return raw; }

        const fg = theme.getFgAnsi.bind(theme);
        key = shell + "|" + tokens.map(token => fg(token)).join("|");
        if (last?.source === source && last.palette === key && last.width === input.width && last.raw === raw) return last.result;
        if (styles && (styles.source !== source || styles.palette !== key)) clear();

        if (plan.spans.some(span => typeof span.origin === "number") && !styles) {
          styles = { source, palette: key, runs: colorRuns(source, highlight(source, shell)) };
        }
        return remember(input, key, raw, projectColors(source, plan, styles?.runs ?? [], fg));
      } catch {
        clear();
        return remember(input, key, raw, raw);
      }
    },
  };
}
