import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { changeText, failureText, joinLine, type CommandSpan, type LineParts } from "./display.ts";
import { groupView } from "./group-summary.ts";

export interface RowTheme {
  getFgAnsi?: Theme["getFgAnsi"];
  getBgAnsi?: Theme["getBgAnsi"];
  bold(text: string): string;
  fg(style: "error" | "success" | "toolDiffAdded" | "toolDiffRemoved" | "thinkingText", text: string): string;
}

export type ColorCommand = (command: CommandSpan, text: string, theme: RowTheme) => string;

export function styleGroup(theme: RowTheme, input: Parameters<typeof groupView>[0], colorCommand?: ColorCommand): string[] {
  const {title, preview} = groupView(input);
  const heading = styleLine(theme, title);
  if (input.appearance !== "claude") return [heading, ...preview.map(parts => styleLine(theme, parts, colorCommand))];

  const foreground = theme.getFgAnsi?.("thinkingText") ?? "";
  // Resume the subdued foreground after a highlighted failure or change count.
  return [theme.fg("thinkingText", heading.replace(/\x1b\[(?:22;)?39m/g, reset => reset + foreground))];
}

export function styleLine(theme: RowTheme, parts: LineParts, colorCommand?: ColorCommand): string {
  const accent = parts.accent;
  const fullError = accent?.kind === "failed-summary";
  const custom = accent?.kind === "custom-failure" ? accent : undefined;
  let rest = parts.intent ? parts.rest.slice(0, parts.intent.offset) : parts.rest;

  if (!fullError && (parts.changes || parts.failure)) {
    const spans = parts.changes?.map(change => ({
      offset: change.offset,
      length: changeText(change).length - 2,
      painted: changeText(change, (kind, text) => theme.fg(kind, text)).slice(1, -1),
    })) ?? [];
    if (parts.failure) {
      const text = failureText(parts.failure.count);
      spans.push({offset: parts.failure.offset, length: text.length, painted: theme.fg("error", text)});
    }
    for (const {offset, length, painted} of spans.sort((left, right) => right.offset - left.offset)) {
      rest = rest.slice(0, offset) + painted + rest.slice(offset + length);
    }
  }

  if (custom?.arguments) {
    const {offset, length} = custom.arguments;
    rest = rest.slice(0, offset) + theme.fg("error", rest.slice(offset, offset + length)) + rest.slice(offset + length);
  } else if (parts.command && colorCommand && !fullError) {
    const {offset, length} = parts.command;
    rest = rest.slice(0, offset) + colorCommand(parts.command, rest.slice(offset, offset + length), theme) + rest.slice(offset + length);
  }

  const markerColor = accent?.kind === "success-marker" ? "success"
    : accent?.kind === "muted-marker" ? "thinkingText"
    : accent?.kind === "failure-indicator" || custom?.icon ? "error" : undefined;
  const marker = markerColor && parts.marker ? theme.fg(markerColor, parts.marker) : parts.marker;
  const name = parts.action && (custom?.name ? theme.fg("error", theme.bold(parts.action)) : theme.bold(parts.action));
  const line = joinLine({marker, action: name, rest});
  const prefix = fullError ? theme.fg("error", line) : line;
  if (!parts.intent) return prefix;

  const {offset, length} = parts.intent;
  const purpose = theme.fg("thinkingText", stripTerminalSequences(parts.rest.slice(offset, offset + length)));
  const ending = parts.rest.slice(offset + length);
  return prefix + purpose + (fullError && ending ? theme.fg("error", ending) : ending);
}
