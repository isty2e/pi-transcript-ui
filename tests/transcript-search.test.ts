import { Container } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { observeReading } from "../src/transcript/reading.js";
import { TranscriptSearchIndex } from "../src/transcript/search-index.js";
import { fullscreenInput } from "./fixtures/native-fullscreen.js";
import { compareSearchIndex } from "./fixtures/search-index.js";

function nativeIndex() {
  const { act, state, stop } = fullscreen();
  try {
    act("toggleSearch");
    return state()!.index;
  } finally { stop(); }
}

it("matches native search order, changes and coordinates even when accessed after later revisions", () => {
  compareSearchIndex(nativeIndex());
});

it("reuses complete hits but remaps a multiline match crossing the edit", () => {
  const index = new TranscriptSearchIndex();
  const lines = ["a b a", "", "b a", "b"];
  const before = index.search(lines, "a b");
  const first = before.matches[0]!.segments;
  lines.push("unrelated");
  const appended = index.search(lines, "a b");
  expect(appended.changed).toBe(true);
  expect(appended.matches).toBe(before.matches);

  lines[3] = "    b";
  const after = index.search(lines, "a b");
  expect(after.matches[0]).toBe(before.matches[0]);
  expect(after.matches[1]).toBe(before.matches[1]);
  expect(after.matches[0]!.segments).toEqual(first);
  lines.length = 0;
  index.search(lines, "a b");
  expect(after.matches[1]!.segments).toEqual([
    { row: 0, startCol: 4, endCol: 5 }, { row: 2, startCol: 0, endCol: 1 },
  ]);
  expect(after.matches[2]!.segments.at(-1)).toEqual({ row: 3, startCol: 4, endCol: 5 });
  expect(before.matches[2]!.segments.at(-1)).toEqual({ row: 3, startCol: 0, endCol: 1 });
});

it("keeps separate occurrences at identical cells through append and handback", () => {
  const index = new TranscriptSearchIndex(), native = nativeIndex();
  const lines = ["👨‍👨‍👧‍👧"];
  const first = index.search(lines, "👨");
  expect(first.matches).toHaveLength(2);
  const cells = first.matches[1]!.segments;
  lines.push("👨");
  const next = index.search(lines, "👨");
  expect(first.matches).toHaveLength(2);
  expect(next.matches).toHaveLength(3);
  expect(next.matches[0]!.segments).toEqual(cells);
  expect(next.matches[1]!.segments).toEqual(cells);
  const published = index.publication()!;
  native.search(published.lines, published.query);
  expect(native.search(lines, " 👨 ").changed).toBe(false);
});

function fullscreen(paint = true) {
  const document = new Container();
  const rows = ["👨‍👨‍👧‍👧", ...Array.from({length: 90}, (_, i) => "line " + i), "end 🧑"];
  document.addChild({ render: () => rows.slice(), invalidate() {} });
  const { tui, view, stop } = fullscreenInput(document);
  const mode = {
    renderer: tui, documentContainer: document, chatContainer: document, transcriptScrollView: view, isShuttingDown: false,
    fullscreenLayoutRoot: Reflect.get(tui, "layoutRoot"),
    setToolsExpanded() {}, switchTuiMode() { return false; },
  };
  const errors: unknown[] = [];
  const attach = () => observeReading(mode, e => errors.push(e))!;
  const state = () => Reflect.get(tui, "activeSearch") as {
    index: Pick<TranscriptSearchIndex, "search">;
    component: { resultIndex: number; resultCount: number };
    selectedIndex: number; selectedKey?: string; matches: readonly unknown[];
  } | undefined;
  const act = (method?: string, arg?: string | number) => {
    if (method) Reflect.get(tui, method).call(tui, arg);
    tui.requestRender();
    tui.renderNow();
    return state()?.selectedIndex;
  };
  if (paint) act();
  return { tui, mode, attach, rows, errors, act, state, stop };
}

it("keeps the primary search through first paint and a forced layout reset", () => {
  const { tui, attach, errors, act, stop } = fullscreen(false);
  const reading = attach();
  const lookup = vi.spyOn(TranscriptSearchIndex.prototype, "search");
  try {
    act("toggleSearch");
    act("updateSearchQuery", "line");
    expect(lookup).toHaveBeenCalledWith(expect.any(Array), "line");
    lookup.mockClear();
    tui.requestRender(true);
    act();
    expect(lookup).toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally { lookup.mockRestore(); reading.dispose(); stop(); }
});

it("keeps native query edits, streaming and reveal independent of window support", () => {
  function run(optimized: boolean) {
    const { tui, attach, rows, errors, act, state, stop } = fullscreen();
    const reading = optimized ? attach() : undefined;
    const frames: { selected: number | undefined; key: string | undefined; count: number | undefined; screen: string[] }[] = [];
    try {
      function capture(method?: string, arg?: string | number) {
        const selected = act(method, arg);
        const screen = tui.getScreenLines?.() ?? [...Reflect.get(tui, "previousScreen")];
        frames.push({ selected, key: state()?.selectedKey, count: state()?.matches.length, screen });
      }
      capture("toggleSearch");
      capture("updateSearchQuery", "line");
      capture("navigateSearch", 1);
      rows.push("line");
      capture("navigateSearch", 1);
      rows.push("line");
      capture("navigateSearch", -1);
      rows.push("line");
      capture();
      rows.unshift("line", "other");
      capture("navigateSearch", -1);
      capture("updateSearchQuery", "line 8");
      capture("updateSearchQuery", "  ");
      capture("updateSearchQuery", "👨");
      capture("navigateSearch", 1);
      rows.push("changed");
      capture();
      capture("closeSearch");
      capture("toggleSearch");
      capture("updateSearchQuery", "line 0");
      capture("navigateSearch", -1);
      expect(errors).toEqual([]);
      return frames;
    } finally { reading?.dispose(); stop(); }
  }
  const reference = run(false);
  const lookup = vi.spyOn(TranscriptSearchIndex.prototype, "search");
  try {
    expect(run(true)).toEqual(reference);
    expect(lookup).toHaveBeenCalledWith(expect.any(Array), "line 8");
  } finally { lookup.mockRestore(); }
});

it.each(["dispose", "replacement", "failure", "signal"])("hands back a repeated match on %s without moving selection", reason => {
  const { tui, mode, attach, errors, act, stop } = fullscreen();
  const reading = attach();
  const lookup = vi.spyOn(TranscriptSearchIndex.prototype, "search");
  try {
    act("toggleSearch");
    lookup.mockClear();
    expect(act("updateSearchQuery", "👨")).toBe(0);
    expect(act("navigateSearch", 1)).toBe(1);
    expect(lookup).toHaveBeenCalled();
    if (reason === "signal") mode.isShuttingDown = true;
    if (reason === "dispose" || reason === "signal") reading.dispose();
    if (reason === "replacement") Reflect.set(tui, "navigateSearch", Reflect.get(tui, "navigateSearch").bind(tui));
    if (reason === "failure") lookup.mockImplementationOnce(() => { throw new Error("index failed"); });

    expect(act()).toBe(1);
    lookup.mockClear();
    expect(act("navigateSearch", -1)).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(errors).toHaveLength(reason === "failure" ? 1 : 0);
  } finally { lookup.mockRestore(); reading.dispose(); stop(); }
});

it("publishes a changed count on the first native refresh if the selection check fails", () => {
  const native = vi.spyOn(Object.getPrototypeOf(nativeIndex()), "search");
  const { attach, rows, state, errors, act, stop } = fullscreen();
  const reading = attach();
  try {
    act("toggleSearch");
    act("updateSearchQuery", "👨");
    expect(act("navigateSearch", 1)).toBe(1);
    const search = state()!;
    const fault = new Error("selection failed");
    const cells = vi.spyOn(Object.getPrototypeOf(search.matches[1]!), "segments", "get");
    native.mockClear();
    rows[0] += " 👨";
    try {
      cells.mockImplementationOnce(() => { throw fault; });
      expect(act()).toBe(0);
    } finally { cells.mockRestore(); }

    expect(errors).toEqual([fault]);
    expect(search.component).toMatchObject({ resultIndex: 0, resultCount: 3 });
    expect(native).toHaveBeenCalledTimes(1);
    expect(act("navigateSearch", -1)).toBe(2);
  } finally { native.mockRestore(); reading.dispose(); stop(); }
});

it("falls back on a changed document without first indexing the old one", () => {
  const native = vi.spyOn(Object.getPrototypeOf(nativeIndex()), "search");
  const { tui, attach, rows, errors, act, state, stop } = fullscreen();
  const reading = attach();
  try {
    act("toggleSearch");
    act("updateSearchQuery", "line");
    native.mockClear();
    rows.push("line");
    Reflect.set(tui, "navigateSearch", Reflect.get(tui, "navigateSearch").bind(tui));
    act();
    expect(native).toHaveBeenCalledTimes(1);
    expect(state()!.matches).toHaveLength(91);
    expect(errors).toEqual([]);
  } finally { native.mockRestore(); reading.dispose(); stop(); }
});

it("keeps the live search native when the disposable probe rejects the host", () => {
  const native = vi.spyOn(Object.getPrototypeOf(nativeIndex()), "search");
  const { attach, errors, act, state, stop } = fullscreen();
  const reading = attach();
  try {
    native.mockImplementationOnce(() => { throw new Error("unsupported probe"); });
    act("toggleSearch");
    native.mockClear();
    act("updateSearchQuery", "line");
    expect(native).toHaveBeenCalled();
    expect(state()!.matches).toHaveLength(90);
    expect(errors).toEqual([]);
  } finally { native.mockRestore(); reading.dispose(); stop(); }
});

it.each(["matching", "highlighting", "multiplicity", "refresh"])("keeps native search when selection agrees but %s differs", difference => {
  const prototype = Object.getPrototypeOf(nativeIndex()) as ReturnType<typeof nativeIndex>;
  const search = prototype.search;
  const native = vi.spyOn(prototype, "search").mockImplementation(function (this: typeof prototype, lines, query) {
    const result = search.call(this, lines, query);
    if (difference === "refresh") return { ...result, changed: result.changed || /\S\s{2,}\S/u.test(query) };

    const matches = result.matches.flatMap(({ segments }, i) => {
      const first = segments[0]!, prior = result.matches[i - 1]?.segments[0];
      if (difference === "multiplicity" && first.row === prior?.row && first.startCol === prior.startCol) return [];
      if (difference === "matching" && first.row !== segments.at(-1)!.row) return [];
      if (difference === "highlighting") return [{ segments: segments.filter(cell => cell.row === first.row) }];
      return [{ segments }];
    });
    return { ...result, matches };
  });

  const { attach, rows, errors, act, state, stop } = fullscreen();
  const reading = attach();
  try {
    rows.splice(0, rows.length, "abc", "def", "👨‍👨‍👧‍👧");
    act("toggleSearch");
    native.mockClear();
    act("updateSearchQuery", "abc def");
    expect(native).toHaveBeenCalled();
    if (difference === "matching") expect(state()!.matches).toHaveLength(0);
    if (difference === "highlighting") expect(state()!.selectedKey).toBe("0:0:0:3");

    act("updateSearchQuery", "👨");
    expect(state()!.matches).toHaveLength(difference === "multiplicity" ? 1 : 2);
    expect(errors).toEqual([]);
  } finally { native.mockRestore(); reading.dispose(); stop(); }
});

it("leaves an existing overlay and replaced hooks alone", () => {
  const { tui, attach, act, stop } = fullscreen();
  const lookup = vi.spyOn(TranscriptSearchIndex.prototype, "search");
  act("toggleSearch");
  const reading = attach();
  try {
    expect(act("updateSearchQuery", "👨")).toBe(0);
    act("closeSearch");
    const toggle = Reflect.get(tui, "toggleSearch").bind(tui);
    Reflect.set(tui, "toggleSearch", toggle);
    act("toggleSearch");
    expect(act("updateSearchQuery", "👨")).toBe(0);
    reading.dispose();
    expect(act("navigateSearch", 1)).toBe(1);
    expect(Reflect.get(tui, "toggleSearch")).toBe(toggle);
    expect(lookup).not.toHaveBeenCalled();
  } finally { lookup.mockRestore(); reading.dispose(); stop(); }
});

it.each(["draining", "blank", "stopped"])("avoids an unused native rebuild while %s", phase => {
  const native = vi.spyOn(Object.getPrototypeOf(nativeIndex()), "search");
  const { mode, attach, act, stop } = fullscreen();
  const reading = attach();
  let stopped = false;
  try {
    act("toggleSearch");
    act("updateSearchQuery", "👨");
    expect(act("navigateSearch", 1)).toBe(1);
    native.mockClear();
    if (phase === "blank") act("updateSearchQuery", "   ");
    else mode.isShuttingDown = true;
    if (phase === "draining") expect(act()).toBe(1);
    if (phase !== "blank") {
      stop();
      stopped = true;
    }
    reading.dispose();
    expect(native).not.toHaveBeenCalled();
  } finally {
    native.mockRestore();
    reading.dispose();
    if (!stopped) stop();
  }
});

it("observes each rendered line once and resolves offscreen highlights from that observation", () => {
  const index = new TranscriptSearchIndex();
  const rows = ["first", ...Array<string>(200).fill("other"), "last"];
  index.search(rows, "target");
  rows[125] = "  target";
  const reads = new Map<string, number>();
  const observed = new Proxy(rows, {get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads.set(key, (reads.get(key) ?? 0) + 1);
    return Reflect.get(target, key, receiver);
  }});
  const hits = index.search(observed, "target");
  rows.splice(125, 1);
  expect(index.search(rows, "target").matches).toHaveLength(0);
  expect(hits.matches[0]?.segments).toEqual([{row: 125, startCol: 2, endCol: 8}]);
  expect(reads.size).toBe(202);
  expect(Math.max(...reads.values())).toBe(1);
});
