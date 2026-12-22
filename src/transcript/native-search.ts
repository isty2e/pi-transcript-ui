import { isDeepStrictEqual } from "node:util";
import * as Tui from "@earendil-works/pi-tui";
import { isRecord } from "../intent.ts";
import { NativeMethods, reportSafely, type CleanupOutcome } from "./hooks.ts";
import { TranscriptSearchIndex, type SearchResult } from "./search-index.ts";

type Search = (lines: readonly string[], query: string) => SearchResult;

const prototype = Tui.TuiAltScreen?.prototype;
const operations = ["toggleSearch", "closeSearch", "refreshSearch", "updateSearchQuery", "navigateSearch",
  "getPrimaryScrollView"] as const;
const native = operations.map(key => [key, prototype && Object.getOwnPropertyDescriptor(prototype, key)?.value] as const);

// Exercise the private index without touching the open query or scroll view.
function supportsSearch(index: object, lookup: Search) {
  const type = Object.getPrototypeOf(index)?.constructor;
  if (typeof type !== "function" || type === Object || type.prototype !== Object.getPrototypeOf(index)) return false;
  const probe: { search: Search } = new type();
  if (probe === index || probe.search !== lookup) return false;

  const lines = ["a", "\x1b[31m  A\x1b[0m"];
  const view = { viewportHeight: 0 };
  const layout = { primaryScrollView: view, root: { scrollView: view, scrollContentLines: lines } };
  const search = {
    index: probe, query: "a", matches: [], selectedIndex: 0, selectedKey: undefined as string | undefined,
    anchorRow: 1, selectionMode: "query", component: { setResult() {} },
  };
  const refresh = Reflect.get(prototype, "refreshSearch");
  function refreshIndex() {
    refresh.call({ activeSearch: search }, layout);
    return search.selectedIndex;
  }
  if (refreshIndex() !== 1 || search.selectedKey !== "1:2:1:3" || search.selectionMode !== "retain" ||
      probe.search(lines, " a ").changed !== false) return false;
  lines[0] = "a a";
  if (refreshIndex() !== 2 || search.matches.length !== 3) return false;
  for (const [mode, expected] of [["retain", 2], ["next", 3], ["previous", 2]] as const) {
    lines.push("a");
    search.selectedKey = undefined;
    search.selectionMode = mode;
    if (refreshIndex() !== expected) return false;
  }

  // The first two queries must give the same literal match across a blank row.
  // Repeated Hangul jamo give two hits at the same cells without Pi’s first-use emoji width cost.
  const sample = [
    "\x1b[31mς.a\x1b[0m   한\t글",
    "",
    "\x1b]8;;https://example.org\x1b\\e\u0301\x1b]8;;\x1b\\ \u1100\u1100",
    "Σxa 한 글 e \u1100",
  ];
  const accelerated = new TranscriptSearchIndex();
  const cells = (result: SearchResult) => result.matches.map(hit => hit.segments);
  for (const query of ["Σ.a 한 글 e", " Σ.a   한\u00a0글 e ", "\u1100"]) {
    const expected = probe.search(sample, query);
    const actual = accelerated.search(sample, query);
    if (expected.changed !== actual.changed || !isDeepStrictEqual(cells(expected), cells(actual))) return false;
  }
  return true;
}

function observeSelection(search: Record<string, unknown>) {
  const {selectionMode: mode, selectedIndex: index, selectedKey: key} = search;
  if (mode !== "query" && mode !== "retain" && mode !== "previous" && mode !== "next") return;
  if (typeof index !== "number" || !Number.isInteger(index) || key !== undefined && typeof key !== "string") return;
  return {mode, index, key};
}

// Native lookup chooses the first occurrence at this key, even if several hits
// share a grapheme. The no-key fallback uses the old ordinal.
function sameFirstHit(matches: SearchResult["matches"], index: number, key: string | undefined) {
  if (!key) return false;
  const cells = matches[index]?.segments, first = cells?.[0], last = cells?.at(-1);
  if (!first || !last || key !== [first.row, first.startCol, last.row, last.endCol].join(":")) return false;
  if (index === 0) return true;
  const prior = matches[index - 1]?.segments[0];
  return !!prior && (prior.row < first.row || prior.row === first.row && prior.startCol < first.startCol);
}

export function observeSearch(screen: { readonly activeSearch?: unknown; readonly stopped?: boolean }, current: () => boolean,
    release: (result: CleanupOutcome) => void, report: (error: unknown) => void) {
  if (!prototype || Object.getPrototypeOf(screen) !== prototype || !Object.isExtensible(screen) ||
      native.some(([key, method]) => typeof method !== "function" || Object.hasOwn(screen, key) ||
        Reflect.get(screen, key) !== method)) return;

  const hooks = new NativeMethods(screen, ["toggleSearch", "closeSearch"]);
  const toggle = Reflect.get(screen, "toggleSearch"), close = Reflect.get(screen, "closeSearch");
  let active: { search: object; detach: (handover: boolean) => void } | undefined;
  let alive = true;

  function available() {
    return alive && current() && native.every(([key, method]) =>
      Reflect.get(prototype, key) === method && Reflect.get(screen, key) ===
        (key === "toggleSearch" ? toggleSearch : key === "closeSearch" ? closeSearch : method));
  }

  function bind(value: unknown) {
    if (!isRecord(value)) return;
    const search = value;
    if (search.query !== "" || search.selectionMode !== "query" ||
        search.selectedIndex !== -1 || !Array.isArray(search.matches) || search.matches.length ||
        !Object.hasOwn(search, "index") || !isRecord(search.index) || !available()) return;
    const index = search.index;
    const method = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(index), "search");
    if (!Object.isExtensible(index) || Object.hasOwn(index, "search") || !method?.writable ||
        typeof method.value !== "function") return;
    const lookupNative: Search = method.value;
    try { if (!supportsSearch(index, lookupNative)) return; }
    catch { return; } // An incompatible private index stays native.

    const original = lookupNative.bind(index);
    const accelerated = new TranscriptSearchIndex();
    const owner = new NativeMethods(index, ["search"]);

    function detach(handover: boolean) {
      if (active?.detach !== detach) return;
      active = undefined;
      release(owner.release());
      if (!handover || screen.stopped || search.index !== index || index.search !== lookupNative) return;

      // A cold refresh can move a later occurrence in the same grapheme to the first.
      const selection = observeSelection(search), published = accelerated.publication();
      const query = search.query;
      if (selection && selection.mode !== "query" && selection.key && typeof query === "string" && query.trim() &&
          published && !sameFirstHit(published.matches, selection.index, selection.key))
        original(published.lines, published.query);
    }

    function lookup(this: object, lines: readonly string[], query: string): SearchResult {
      if (this !== index || active?.detach !== detach) return lookupNative.call(this, lines, query);
      let result: SearchResult | undefined;
      try {
        const selection = observeSelection(search);
        if (selection && screen.activeSearch === search && search.index === index && index.search === lookup &&
            Object.getPrototypeOf(index).search === lookupNative && available()) {
          result = accelerated.search(lines, query);
          if (result.changed && Object.getOwnPropertyDescriptor(search, "selectedKey")?.writable &&
              (selection.mode === "query" || sameFirstHit(result.matches, selection.index, selection.key)))
            search.selectedKey = undefined;
          return result;
        }
      } catch (error) { reportSafely(() => report(error)); }

      detach(false);
      const changed = result?.changed ?? accelerated.changedSincePublication(lines, query);
      const {matches} = original(lines, query);
      return {matches, changed};
    }
    owner.install("search", lookup);
    active = { search, detach };
  }

  function toggleSearch(this: object) {
    const opening = this === screen && !screen.activeSearch;
    const result = toggle.call(this);
    if (opening) {
      active?.detach(false);
      try { bind(screen.activeSearch); }
      catch (error) { reportSafely(() => report(error)); }
    }
    return result;
  }

  function closeSearch(this: object) {
    try { return close.call(this); }
    finally { if (this === screen && active && screen.activeSearch !== active.search) active.detach(false); }
  }

  function dispose(handover: boolean) {
    alive = false;
    release(hooks.release());
    try { active?.detach(handover && screen.activeSearch === active.search); }
    catch (error) { reportSafely(() => report(error)); }
  }

  try {
    hooks.install("toggleSearch", toggleSearch);
    hooks.install("closeSearch", closeSearch);
    return dispose;
  } catch (error) {
    dispose(false);
    reportSafely(() => report(error));
    return;
  }
}
