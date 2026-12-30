import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

interface Segment {
  readonly row: number;
  readonly startCol: number;
  endCol: number;
}

export interface SearchResult {
  readonly matches: readonly { readonly segments: readonly Segment[] }[];
  readonly changed: boolean;
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly left: number;
  readonly right: number;
}

const printable = /^[\x20-\x7e]*$/;
let graphemes: Intl.Segmenter | undefined;

// A space with a combining mark is part of a searchable grapheme, not a separator.
function normalize(plain: string, ascii: boolean, spans?: Span[]): string {
  if (!spans) {
    // Only runs we would trim or collapse need testing. A single interior space
    // survives unchanged, whether or not it belongs to a larger grapheme.
    if (ascii || !/[^\S ]|[^\x00-\x7f] (?: |$)|(?:^| ) [^\x00-\x7f]/u.test(plain))
      return plain.trim().replace(/ {2,}/g, " ");
  }

  let result = "", column = 0, separate = false;
  function append(text: string, space: boolean, width: number) {
    if (space) separate = result.length > 0;
    else {
      if (separate) result += " ";
      const start = result.length;
      result += text;
      spans?.push({ start, end: result.length, left: column, right: column + width });
      separate = false;
    }
    column += width;
  }

  if (ascii) {
    for (const [run] of plain.matchAll(/ +|[^ ]+/g)) append(run, run[0] === " ", run.length);
  } else {
    graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment } of graphemes.segment(plain))
      append(segment, /^\s+$/u.test(segment), spans ? visibleWidth(segment) : 0);
  }
  return result;
}

function firstAfter<T>(items: readonly T[], offset: number, end: (item: T) => number) {
  let low = 0, high = items.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (end(items[mid]!) <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

class RenderedText {
  readonly lines: readonly string[];
  readonly ends: readonly number[];
  readonly text: string;

  constructor(lines: readonly string[], before: RenderedText | undefined, from: number) {
    this.lines = lines;
    // Do not keep a large discarded suffix alive through a substring.
    if (before && (before.ends[from - 1] ?? 0) < before.text.length / 2) from = 0;
    const ends = before && from ? before.ends.slice(0, from) : [];
    let length = ends[from - 1] ?? 0;
    const parts = before && length ? [before.text.slice(0, length)] : [];
    for (let row = from; row < lines.length; row++) {
      const plain = stripTerminalSequences(this.lines[row] ?? "");
      const text = normalize(plain, printable.test(plain));
      if (text) {
        length += text.length + (length ? 1 : 0);
        parts.push(text);
      }
      ends.push(length);
    }
    this.ends = ends;
    this.text = parts.join(" ");
  }
}

// Nearby hits often need the same grapheme map. Keep just one, even after a full scan.
class RowMapping {
  private last?: { line: string; ascii: boolean; spans: Span[] };

  forLine(line: string) {
    if (this.last?.line === line) return this.last;
    const plain = stripTerminalSequences(line);
    const ascii = printable.test(plain), spans: Span[] = [];
    normalize(plain, ascii, spans);
    return this.last = { line, ascii, spans };
  }
}

// A retained hit must keep its own row data, not the document it came from.
class MatchedRow {
  constructor(readonly row: number, private readonly base: number, private readonly line: string,
      private readonly mapping: RowMapping) {}

  append(result: Segment[], start: number, end: number) {
    const { row, base } = this;
    const { ascii, spans } = this.mapping.forLine(this.line);
    let i = firstAfter(spans, start - base, span => span.end);
    for (; i < spans.length; i++) {
      const span = spans[i]!;
      if (base + span.start >= end) break;
      const startCol = span.left + (ascii ? Math.max(0, start - base - span.start) : 0);
      const endCol = span.right - (ascii ? Math.max(0, base + span.end - end) : 0);
      const last = result.at(-1);
      if (last && last.row === row && startCol <= last.endCol) last.endCol = Math.max(last.endCol, endCol);
      else result.push({ row, startCol, endCol });
    }
  }
}

class Occurrence {
  readonly #rows: readonly MatchedRow[];
  #resolved: Segment[] | undefined;

  constructor(rows: readonly MatchedRow[], readonly start: number, readonly end: number) {
    this.#rows = rows;
  }

  get segments() {
    if (this.#resolved) return this.#resolved;
    const result: Segment[] = [];
    for (const row of this.#rows) row.append(result, this.start, this.end);
    return this.#resolved = result;
  }
}

function find(source: RenderedText, query: string, before: readonly Occurrence[], prefix: number, mapping: RowMapping) {
  if (!query) return [];
  const keep = prefix ? firstAfter(before, prefix, hit => hit.end) : 0;
  // Until a hit is removed or added, the entire ordered result is still valid.
  let matches = keep === before.length ? undefined : before.slice(0, keep);
  const expression = new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"), "giu");
  // A literal can straddle the edit. Allow two UTF-16 units per folded code point.
  expression.lastIndex = Math.max(before[keep - 1]?.end ?? 0, prefix - 2 * query.length);

  function matchRow(row: number) {
    const previous = source.ends[row - 1] ?? 0;
    return new MatchedRow(row, previous ? previous + 1 : 0, source.lines[row]!, mapping);
  }

  // Matches are ordered and disjoint. Walk the row boundaries just once.
  let row = firstAfter(source.ends, expression.lastIndex, value => value);
  let rows: MatchedRow[] = [];
  for (const match of source.text.matchAll(expression)) {
    const start = match.index, end = start + match[0].length;
    while (source.ends[row]! <= start) row++;

    if (rows[0]?.row !== row || source.ends[row]! < end) {
      const last = rows.at(-1);
      rows = [last?.row === row ? last : matchRow(row)];
      while (source.ends[row]! < end) {
        row++;
        if (source.ends[row] !== source.ends[row - 1]) rows.push(matchRow(row));
      }
    }
    matches ??= before.slice();
    matches.push(new Occurrence(rows, start, end));
  }
  return matches ?? before;
}

export class TranscriptSearchIndex {
  private readonly mapping = new RowMapping();
  private source?: RenderedText;
  private query = "";
  private matches: readonly Occurrence[] = [];

  // Observe mutable host lines once. Keep an unchanged prefix from the verified
  // publication; no new document is needed just to move to the next hit.
  private observe(lines: readonly string[], input: string) {
    const before = this.source;
    const length = lines.length;
    let from = 0, observed: string[] | undefined;
    for (let i = 0; i < length; i++) {
      const line = lines[i]!;
      if (!observed && before && i < before.lines.length && before.lines[i] === line) {
        from++;
        continue;
      }
      observed ??= before?.lines.slice(0, from) ?? [];
      observed.push(line);
    }
    const query = input.replace(/\s+/gu, " ").trim();
    const same = !observed && before?.lines.length === length ? before : undefined;
    // A truncation is also a new document, even without a differing line.
    const rows = observed ?? same?.lines ?? before?.lines.slice(0, from) ?? [];
    return {from, query, same, rows, changed: !same || query !== this.query};
  }

  search(lines: readonly string[], input: string): SearchResult {
    const {from, query, same, rows, changed} = this.observe(lines, input);
    if (!changed) return {matches: this.matches, changed};

    const source = same ?? new RenderedText(rows, this.source, from);
    const prefix = query === this.query ? this.source?.ends[from - 1] ?? 0 : 0;
    const matches = find(source, query, this.matches, prefix, this.mapping);
    this.source = source;
    this.query = query;
    this.matches = matches;
    return {matches, changed};
  }

  changedSincePublication(lines: readonly string[], input: string) {
    return this.observe(lines, input).changed;
  }

  publication() {
    if (this.source) return {lines: this.source.lines, query: this.query, matches: this.matches};
  }
}
