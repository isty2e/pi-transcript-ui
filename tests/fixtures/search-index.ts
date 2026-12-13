import assert from "node:assert/strict";
import { TranscriptSearchIndex, type SearchResult } from "../../src/transcript/search-index.js";

export function compareSearchIndex(native: { search(lines: readonly string[], query: string): SearchResult }) {
  const index = new TranscriptSearchIndex();
  const late: Array<() => void> = [];
  const lines = ["\x1b]133;A\x07\x1b[31mAaA\x1b[0m   aaa", "   ", "\t🔥한글\u3000e\u0301", "👨‍👨‍👧‍👧 👨", "  .+[x]", " "];
  function check(query: string) {
    const expected = native.search(lines, query);
    const actual = index.search(lines, query);
    assert.equal(actual.changed, expected.changed, query);
    const cells = expected.matches.map(hit => hit.segments);
    late.push(() => assert.deepEqual(actual.matches.map(hit => hit.segments), cells, query));
  }

  for (const q of ["", "  ", "a", "aa", " AA ", "aaa   🔥한", "👨", ".+[x]", "한글 e", "\u0301"]) check(q);
  lines.push("   end  ", "", "next");
  check("end next");
  check(" end   next ");
  lines.pop();
  check("end next");
  lines.push("Next", "end", "NEXT", "end next");
  check("end next");
  lines[1] = "\x1b]8;;https://example.org\x1b\\end\tNext\x1b]8;;\x1b\\";
  check("end next");
  lines[1] = " ";
  check("end next");
  lines.length = 0;
  check("end next");

  lines.push("aa".repeat(256), "a  \u0301a  \u200dA", "K k 𐐀 𐐨 İ Σςσ", "a\u00a0a", "\u0301", " \u0301abc");
  for (const q of ["a", "aa", "aaa", "a a", "\u200d", "k", "𐐨", "σ", "i", "\u0301", "abc", ""]) check(q);
  for (let i = 0; i < 35; i++) {
    lines[1 + i % 4] = "aaaa🔥".repeat(i);
    check("aaa");
  }
  for (const read of late.reverse()) read();
}
