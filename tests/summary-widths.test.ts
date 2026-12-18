import { expect, it, vi } from "vitest";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { fitStyledCaption } from "../src/caption-text.js";
import { displayFor, joinLine, runningLine, settledLine, targetText } from "../src/display.js";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { defaultSettings, parseSettings, SettingsFile } from "../src/settings.js";
import { editSingleProfile as editSettings, loadSelectedSettings } from "./fixtures/single-profile-settings.js";

it("gives the command space before intent in running, completed and error rows", () => {
  const command = "npm run integration -- " + "x".repeat(200);
  const display = displayFor("bash", { command })!;
  for (const width of [40, 64, 100, 180]) {
    const layout = { width, limits: { rowMaxWidth: 120, commandMaxWidth: 120, intentMaxWidth: 24 } };
    for (const error of [false, true]) {
      const row = settledLine({ toolName: "bash", display, outputLines: 3, isError: error,
        intent: "Purpose ".repeat(20), layout, metrics: NO_SUMMARY_METRICS });
      const line = joinLine(row);
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      expect(line).toContain("npm run");
      expect(line).not.toContain("(3 lines)");
      expect(row.accent?.kind === "failed-summary").toBe(error);
      expect(visibleWidth(line)).toBeLessThanOrEqual(120);
    }
    const running = joinLine(runningLine("bash", display, "Purpose ".repeat(20), layout));
    expect(visibleWidth(running)).toBeLessThanOrEqual(width);
    expect(running.endsWith("…")).toBe(true);
  }
  expect(display.target).toEqual({ kind: "command", command });
  const short = displayFor("bash", { command: "npm test && git diff --check" });
  expect(joinLine(settledLine({ toolName: "bash", display: short, outputLines: 3, isError: false, intent: "한글 확인", layout: { width: 10 }, metrics: NO_SUMMARY_METRICS }))).not.toContain(" — ");
});

it("honors independently configured command and intent ceilings", () => {
  const display = displayFor("bash", { command: "npm run " + "x".repeat(200) })!;
  const layout = { width: 160, limits: { commandMaxWidth: 36, intentMaxWidth: 8 } };
  expect(visibleWidth(targetText(display.target, layout.limits))).toBe(36);
  const line = joinLine(settledLine({ toolName: "bash", display, outputLines: 3, isError: false, intent: "통합 테스트와 타입 검사 실행", layout, metrics: NO_SUMMARY_METRICS }));
  expect(visibleWidth(line.split(" — ")[1]!)).toBeLessThanOrEqual(8);
  expect(visibleWidth(targetText(display.target))).toBe(120);
});

it("uses extra viewport columns for Auto targets without reserving them for commands or purpose", () => {
  const path = "/package/" + "긴".repeat(78) + "/index.ts";
  const pattern = "한글é🧪".repeat(64);
  for (const [toolName, display] of [["read", displayFor("read", {path})], ["grep", displayFor("grep", {pattern})]] as const) {
    const render = (width: number, rowMaxWidth: 120 | "auto") => joinLine(runningLine(toolName, display, undefined, {
      width, limits: {rowMaxWidth},
    }));
    expect(visibleWidth(render(220, 120))).toBeLessThanOrEqual(120);
    expect(visibleWidth(render(220, "auto"))).toBeGreaterThan(120);
    expect(render(40, "auto")).toBe(render(40, 120));
  }
  const display = displayFor("bash", {command: "printf " + "x".repeat(230)})!;
  expect(visibleWidth(targetText(display.target, {rowMaxWidth: "auto", commandMaxWidth: 36}, 220))).toBe(36);
});

it("clips CJK, combining characters and emoji at grapheme boundaries", () => {
  const command = "한글 é 👨‍👩‍👧‍👦 🧪 done";
  const prefixes = new Set([""]);
  let prefix = "";
  for (const { segment } of new Intl.Segmenter().segment(command)) { prefix += segment; prefixes.add(prefix); }
  const target = displayFor("bash", {command})!.target;
  for (let width = 1; width <= 35; width++) {
    const shown = targetText(target, { commandMaxWidth: width, intentMaxWidth: 48 });
    expect(visibleWidth(shown)).toBeLessThanOrEqual(width);
    expect(prefixes.has(stripTerminalSequences(shown).replace(/…$/, ""))).toBe(true);
  }
  const colored = targetText(displayFor("bash", {command: "\x1b[31m한글 명령어\x1b[0m"})!.target, { commandMaxWidth: 5, intentMaxWidth: 48 });
  expect(visibleWidth(colored)).toBeLessThanOrEqual(5);
});

it("keeps provisional commands and styled captions intact when grapheme lookups miss", () => {
  const command = "\u094c\u0301echo 👩‍💻\npwd";
  const summary = interpretToolSummary({toolName: "bash", request: undefined, result: undefined,
    parameters: {type: "object", properties: {command: {type: "string"}}, required: ["command"]},
    capabilities: {read: undefined, mutation: undefined}, provisional: {command}, lifecycle: {kind: "native", phase: "unconfirmed"}});
  const render = (width: number) => joinLine(toolSummaryLine(summary, {layout: {width}}));
  const full = render(80);
  expect(full).toContain("\u094c\u0301echo 👩‍💻 […]");
  const exact = visibleWidth(full);
  const narrow = render(exact - 1);
  const segments = Object.getPrototypeOf(new Intl.Segmenter().segment(""));
  const lookup = vi.spyOn(segments, "containing").mockReturnValue(undefined);
  try {
    expect(render(exact)).toBe(full);
    expect(render(exact - 1)).toBe(narrow);
    expect(visibleWidth(narrow)).toBeLessThan(exact);

    const red = "\x1b[31m", reset = "\x1b[0m";
    expect(fitStyledCaption("e" + red + "\u0301👩" + reset + "\u200d💻!", 20)).toBe("e\u0301" + red + "👩‍💻" + reset + "!");
  } finally {
    lookup.mockRestore();
  }
});

it("keeps a joined emoji in its starting color and applies pending styles to the next character", () => {
  const red = "\x1b[31m", reset = "\x1b[0m", blue = "\x1b[34m";
  const line = red + "👩" + reset + "\u200d" + blue + "💻x" + reset;
  expect(fitStyledCaption(line, visibleWidth(line))).toBe(red + "👩‍💻" + reset + blue + "x" + reset);
});

it.each(["activity", "call"] as const)("counts leading marks with the %s delimiter without clipping the running status", captionFormat => {
  const toolRow = {style: "pi", expanded: false, failureEmphasis: "whole-summary", captionFormat} as const;
  const marks = "\u094c\u0301";
  const path = marks + "notes.txt";
  const move = {kind: "update", path, moveTo: marks + "draft.txt", lines: []} as const;
  for (const [name, display, expected] of [
    ["bash", displayFor("bash", {command: marks + "y"}), marks + "y"],
    ["read", displayFor("read", {path}), path],
    ["apply_patch", displayFor("apply_patch", {}, undefined, undefined, {targets: [move], delta: undefined}), path + " → " + move.moveTo],
  ] as const) {
    const render = (width: number) => joinLine(runningLine(name, display, undefined, {width, toolRow}));
    const full = render(80), exact = visibleWidth(full);
    expect(full).toContain(expected);
    for (let width = exact - 1; width >= 4; width--) {
      const narrow = render(width);
      expect(visibleWidth(narrow)).toBeLessThanOrEqual(width);
      expect(narrow.endsWith("…")).toBe(true);
    }
    expect(render(exact)).toBe(full);
  }
});

it("budgets a saved preview, tool label and purpose where each joins the row", () => {
  const value = "\u094c\u0301".repeat(3) + "notes";
  const saved = interpretToolSummary({toolName: "tool", request: undefined, result: undefined, parameters: undefined,
    capabilities: {read: undefined, mutation: undefined}, preview: value, lifecycle: {kind: "activity", status: "ok", parentFinal: true}});
  for (const render of [
    (width: number) => joinLine(toolSummaryLine(saved, {layout: {width}})),
    (width: number) => joinLine(runningLine(value, null, undefined, {width})),
    (width: number) => joinLine(runningLine("tool", null, value, {width})),
  ]) {
    const full = render(80), exact = visibleWidth(full);
    expect(full).toContain(value);
    expect(render(exact)).toBe(full);
    expect(visibleWidth(render(exact - 1))).toBeLessThan(exact);
  }
});

it("reserves the Raw omission marker before fitting a cluster attached to the row delimiter", () => {
  const marks = "\u094c\u0301".repeat(8);
  const display = displayFor("bash", {command: marks + "\npwd"});
  const render = (width: number) => joinLine(runningLine("bash", display, undefined, {width, limits: {commandPreview: "raw"}}));
  const full = render(80);
  const exact = visibleWidth(full);
  expect(full).toContain(marks + " […]");
  const narrow = render(exact - 1);
  expect(visibleWidth(narrow)).toBeLessThan(exact);
  expect(narrow).toContain("[…]");
  expect(render(exact)).toBe(full);
});

it("loads old files without rewriting or replacing explicit intent limits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "summary-legacy-"));
  try {
    const store = new SettingsFile(join(dir, "settings.json"));
    const { display: _display, ...legacy } = defaultSettings();
    legacy.intent.maxLength = 96;
    const original = JSON.stringify({version: 1, ...legacy});
    await writeFile(store.path, original);
    const loaded = await loadSelectedSettings(store);
    expect(loaded.settings.intent.maxLength).toBe(96);
    expect(loaded.settings.display).toMatchObject({ rowMaxWidth: "auto", commandMaxWidth: 120, intentMaxWidth: 48 });
    expect(await readFile(store.path, "utf8")).toBe(original);
    expect(defaultSettings().intent.maxLength).toBe(48);
    expect(parseSettings({ ...legacy, display: { commandMaxWidth: 200 } }).display)
      .toMatchObject({ rowMaxWidth: "auto", commandMaxWidth: 200, intentMaxWidth: 48 });
    for (const width of [0, -1, 2.5, NaN, Infinity, "40", null]) {
      expect(() => parseSettings({ ...legacy, display: { commandMaxWidth: width } })).toThrow();
      expect(() => parseSettings({ ...legacy, display: { rowMaxWidth: width } })).toThrow();
    }
    for (const key of ["commandMaxWidth", "intentMaxWidth"]) {
      expect(() => parseSettings({...legacy, display: {[key]: "auto"}})).toThrow();
    }
    for (const display of [null, [], { typo: 80 }]) expect(() => parseSettings({ ...legacy, display })).toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("saves generation and all display limits and discards cancelled width changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "summary-settings-"));
  try {
    const store = new SettingsFile(join(dir, "settings.json"));
    const ui = { custom: vi.fn(), select: vi.fn(), input: vi.fn(), editor: vi.fn(), notify: vi.fn() };
    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Command display width: 120").mockResolvedValueOnce("Purpose display width: 48").mockResolvedValueOnce("Back")
      .mockResolvedValueOnce("Tool purpose").mockResolvedValueOnce("Generation length: 48").mockResolvedValueOnce("Back")
      .mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Total row width: Auto").mockResolvedValueOnce("Back").mockResolvedValueOnce("Save");
    ui.input.mockResolvedValueOnce("160").mockResolvedValueOnce("32").mockResolvedValueOnce("24").mockResolvedValueOnce("100");
    const saved = await editSettings(ui, store);
    expect(saved?.display).toEqual({ ...defaultSettings().display, rowMaxWidth: 100, commandMaxWidth: 160, intentMaxWidth: 32 });
    expect(saved?.intent.maxLength).toBe(24);
    expect((await loadSelectedSettings(store)).settings).toEqual(saved);
    const original = await readFile(store.path, "utf8");
    ui.select.mockResolvedValueOnce("Summary details").mockResolvedValueOnce("Command display width: 160").mockResolvedValueOnce("Back").mockResolvedValueOnce("Cancel");
    ui.input.mockResolvedValueOnce("200");
    expect(await editSettings(ui, store)).toBeUndefined();
    expect(await readFile(store.path, "utf8")).toBe(original);
    expect(saved?.display.commandMaxWidth).toBe(160);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
