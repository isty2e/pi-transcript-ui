import { expect, it, vi } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { displayFor, joinLine, runningLine, settledLine } from "../src/display.js";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";
import { resolveAppearance, type FailureHighlightPart } from "../src/transcript-appearance.js";
import { styleLine } from "../src/summary-style.js";

const purpose = "같은 — 목적";
const display = displayFor("bash", { command: `echo '${purpose}'` });
const theme = {
  bold: (text: string) => text,
  fg: (kind: string, text: string) => `\x1b[${kind === "thinkingText" ? 90 : kind === "error" ? 31 : 32}m${text}\x1b[39m`,
};

it.each(["running", "success", "error"] as const)("colors only the intent and its dash for %s", (state) => {
  const parts = state === "running" ? runningLine("bash", display, purpose)
    : settledLine({ toolName: "bash", display, outputLines: 0, isError: state === "error", intent: purpose, metrics: NO_SUMMARY_METRICS });
  const shown = styleLine(theme, parts);
  expect(shown).toContain(theme.fg("thinkingText", ` — ${purpose}`));
  expect(shown).toContain(`echo '${purpose}'`);
  expect(stripTerminalSequences(shown)).toBe(joinLine(parts));
  if (state === "running") expect(shown).toMatch(/\x1b\[39m…$/);
  if (state === "error") expect(shown).toContain(theme.fg("error", `▸ Ran echo '${purpose}' — error`));
});

it("colors only the real failure label and marker without overriding the command or purpose", () => {
  const command = "echo '— error'";
  const parts = settledLine({toolName: "bash", display: displayFor("bash", {command}),
    outputLines: undefined, isError: true, intent: purpose, metrics: NO_SUMMARY_METRICS,
    layout: {toolRow: {...resolveAppearance({toolRowStyle: "claude"}).toolRows, expanded: false}}});
  const formatCommand = vi.fn((_span, text: string) => `\x1b[94m${text}\x1b[39m`);
  const fg = vi.fn(theme.fg);
  const shown = styleLine({...theme, fg}, parts, formatCommand);

  expect(fg.mock.calls.filter(([kind]) => kind === "error").map(([, text]) => text).sort()).toEqual(["— error", "⏺"]);
  expect(formatCommand).toHaveBeenCalledWith(parts.command, command, expect.anything());
  expect(shown).toContain(theme.fg("thinkingText", ` — ${purpose}`));
  expect(stripTerminalSequences(shown)).toBe(`⏺ Bash(${command}) — error — ${purpose}`);
});

it.each([
  {selection: ["icon"], painted: ["⏺"]},
  {selection: ["icon", "name"], painted: ["⏺", "Bash"]},
  {selection: ["icon", "name", "arguments"], painted: ["⏺", "Bash", "(npm test)"]},
  {selection: ["error-text"], painted: ["— error"]},
  {selection: [], painted: []},
] satisfies {selection: FailureHighlightPart[]; painted: string[]}[])("paints just $selection without changing the caption", ({selection, painted}) => {
  const parts = settledLine({toolName: "bash", display: displayFor("bash", {command: "npm test"}),
    outputLines: undefined, isError: true, intent: purpose, durationMs: 1200, metrics: NO_SUMMARY_METRICS,
    layout: {toolRow: {...resolveAppearance({toolRowStyle: "claude", toolFailureEmphasis: selection}).toolRows, expanded: false}}});
  const formatCommand = vi.fn((_span, text: string) => `\x1b[94m${text}\x1b[39m`);
  const fg = vi.fn(theme.fg);
  const shown = styleLine({...theme, fg}, parts, formatCommand);

  expect(stripTerminalSequences(shown)).toBe(`⏺ Bash(npm test) — error (1.2s) — ${purpose}`);
  expect(fg.mock.calls.filter(([kind]) => kind === "error").map(([, text]) => text).sort()).toEqual([...painted].sort());
  expect(formatCommand).toHaveBeenCalledTimes(selection.some(part => part === "arguments") ? 0 : 1);
});

it("keeps a failure visible even when there is no room for the tool name and no highlight is selected", () => {
  const parts = settledLine({toolName: "bash", display, outputLines: undefined, isError: true,
    metrics: NO_SUMMARY_METRICS, layout: {width: 5,
      toolRow: {...resolveAppearance({toolRowStyle: "claude", toolFailureEmphasis: []}).toolRows, expanded: false}}});
  const fg = vi.fn(theme.fg);

  expect(styleLine({...theme, fg}, parts)).toBe("error");
  expect(fg).not.toHaveBeenCalled();
});

it.each([undefined, "", "   "])("does not request intent coloring when purpose is absent: %s", (intent) => {
  const fg = vi.fn(theme.fg);
  const parts = runningLine("bash", display, intent);
  expect(stripTerminalSequences(styleLine({ ...theme, fg }, parts))).toBe(joinLine(parts));
  expect(fg).not.toHaveBeenCalled();
});

it("preserves clipping and does not leave a colored dash when intent cannot fit", () => {
  for (let width = 0; width <= 120; width++) {
    const fg = vi.fn(theme.fg);
    const parts = runningLine("bash", display, "목적 👩‍💻 ".repeat(30), { width });
    const shown = styleLine({ ...theme, fg }, parts);
    expect(stripTerminalSequences(shown)).toBe(stripTerminalSequences(joinLine(parts)));
    expect(visibleWidth(shown)).toBe(visibleWidth(joinLine(parts)));
    if (!parts.intent) expect(fg).not.toHaveBeenCalled();
    for (const [kind, text] of fg.mock.calls) {
      if (kind === "thinkingText") expect(text).toBe(stripTerminalSequences(text));
    }
  }
});

it("uses the supplied theme on each render, without caching a color", () => {
  const parts = runningLine("bash", display, purpose);
  const alternate = { ...theme, fg: (_kind: string, text: string) => `\x1b[94m${text}\x1b[39m` };
  const first = styleLine(theme, parts);
  const second = styleLine(alternate, parts);
  expect(first).toContain(theme.fg("thinkingText", ` — ${purpose}`));
  expect(second).toContain(alternate.fg("thinkingText", ` — ${purpose}`));
  expect(second).not.toContain("\x1b[90m");
  expect(stripTerminalSequences(first)).toBe(stripTerminalSequences(second));
});
