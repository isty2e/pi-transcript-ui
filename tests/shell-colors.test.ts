import { expect, it, vi } from "vitest";
import { initTheme, highlightCode } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { theme } from "./fixtures/pi-theme.js";
import { CommandTarget, commandPreview, commandPreviewPlan } from "../src/command-preview.js";
import { createCommandColorizer } from "../src/shell-colors.js";

function commandSpan(source: string | CommandTarget, width: number) {
  const target = typeof source === "string" ? new CommandTarget(source) : source;
  const plan = target.fit(width);
  return {target, width, plan, offset: 0, length: plan.text.length};
}

function characterColors(ansi: string, expected: string): string[] {
  let offset = 0, text = "", color = "";
  const colors: string[] = [];
  const append = (part: string) => { text += part; colors.push(...Array<string>(part.length).fill(color)); };
  for (const match of ansi.matchAll(/\x1b\[([0-9;]*)m/g)) {
    append(ansi.slice(offset, match.index));
    color = ["", "0", "39"].includes(match[1]!) ? "" : match[0];
    offset = match.index + match[0].length;
  }
  append(ansi.slice(offset));
  expect(text).toBe(expected);
  return colors;
}

it("preserves the actual occurrence behind duplicate text and distinguishes literal markers", () => {
  const plan = commandPreviewPlan('X="pwd" pwd', 8);
  expect(plan.text).toBe("[env] p…");
  expect(plan.spans?.filter(span => typeof span.origin === "number")).toEqual([{ start: 6, end: 7, origin: 8 }]);
  const literal = commandPreviewPlan("echo '[env]'\npwd", 80);
  expect(literal.spans?.some(span => span.origin === 5 && literal.text.slice(span.start, span.end) === "'[env]'" )).toBe(true);
  const long = commandPreviewPlan('echo "' + 'x'.repeat(1000) + '"\npwd', 80);
  expect(long.spans!.length).toBeLessThan(10);
});

it("keeps literal and generated markers distinct as a single line changes width and mode", () => {
  const source = 'for f in a b; do echo "$f"; done | printf\t"[…]"';
  const target = new CommandTarget(source);
  const wide = target.fit(80);
  expect(wide.text).toBe(source.replace("\t", " "));
  expect(wide.spans?.some(span => span.origin === "marker")).toBe(false);

  const narrow = target.fit(28);
  expect(narrow.text).toBe('for […] | printf "[…]"');
  const originAt = (index: number) => {
    const span = narrow.spans?.find(span => span.start <= index && index < span.end);
    return typeof span?.origin === "number" ? span.origin + index - span.start : span?.origin;
  };
  expect(originAt(narrow.text.indexOf("[…]"))).toBe("marker");
  expect(originAt(narrow.text.lastIndexOf("[…]"))).toBe(source.indexOf("[…]"));

  expect(target.fit(80, "raw")).toEqual({text: wide.text, spans: undefined});
  expect(target.fit(80)).toEqual(wide);
  expect(target.fit(28)).toEqual(narrow);
});

it.each(["bash", "zsh"] as const)("colors only outer %s separators across resizes and folds", shell => {
  const operator = "\x1b[34m", muted = "\x1b[90m", source = "\x1b[32m";
  const palette = {getFgAnsi: (key: string) => key === "syntaxOperator" ? operator : muted};
  const colorizer = createCommandColorizer(text => source + text);
  const paint = (target: CommandTarget, width: number, expected: string) => {
    const input = commandSpan(target, width);
    return characterColors(colorizer.format(input, input.plan.text, palette), expected);
  };

  const chain = new CommandTarget("A=1;B=2;echo 'a|b'\t&& cat x||echo $(a|b);echo foo\\|bar | head; # a | b", shell);
  const line = chain.command.replace("\t", " ");
  const full = paint(chain, 100, line);
  expect([...line].filter((_, i) => full[i] === operator).join("")).toBe(";;&&||;|;");
  for (const literal of ["a|b", "$(a|b)", "foo\\|bar", "# a | b"]) {
    expect(full[line.indexOf(literal) + literal.indexOf("|")]).toBe(source);
  }
  const shortened = chain.fit(27).text;
  const narrow = paint(chain, 27, shortened);
  expect(narrow[shortened.indexOf(";")]).toBe(operator);
  expect(paint(chain, 100, line)).toEqual(full);

  const gapText = "first; [+2] | last";
  const gap = paint(new CommandTarget("first; middle1; middle2 | last", shell), 19, gapText);
  expect(gap[gapText.indexOf(";")]).toBe(operator);
  expect(gap[gapText.indexOf("|")]).toBe(operator);
  expect(gap.slice(gapText.indexOf("["), gapText.indexOf("]") + 1)).toEqual(Array(4).fill(muted));

  const folded = "[env×2];echo '↵' ↵ pwd";
  const colors = paint(new CommandTarget("A=1;B=2;echo '↵'\npwd", shell), 80, folded);
  expect(colors[0]).toBe(muted);
  expect(colors[folded.indexOf("↵")]).toBe(source);
  expect(colors[folded.lastIndexOf("↵")]).toBe(operator);

  for (const suffix of ["&&", "|| # pending", "|", ";;", ";&", ";;&", ";|"]) {
    const incomplete = new CommandTarget("echo a " + suffix, shell);
    expect(paint(incomplete, 80, incomplete.command), suffix).toEqual(Array(incomplete.command.length).fill(source));
  }

  const partial = new CommandTarget("echo a ;& echo b", shell);
  const preview = partial.fit(12).text;
  expect(preview).toContain(";");
  expect(paint(partial, 12, preview)).not.toContain(operator);
});

it("restores native zsh string colors after switching to Raw and back with identical text", () => {
  initTheme("dark");
  const target = new CommandTarget('echo "a|b" | head', "zsh");
  const compact = commandSpan(target, 40);
  const raw = {...compact, plan: target.fit(compact.width, "raw")};
  const colorizer = createCommandColorizer();

  const painted = colorizer.format(compact, compact.plan.text, theme);
  const colors = characterColors(painted, target.command);
  expect(colors[target.command.indexOf("|")]).toBe(theme.getFgAnsi("syntaxString"));
  expect(colors[target.command.lastIndexOf("|")]).toBe(theme.getFgAnsi("syntaxOperator"));
  expect(colorizer.format(raw, raw.plan.text, theme)).toBe(target.command);
  expect(colorizer.format(compact, compact.plan.text, theme)).toBe(painted);
});

it("uses the selected shell when repainting identical command text", () => {
  initTheme("dark");
  const colorizer = createCommandColorizer((text, language) => theme.fg(language === "zsh" ? "syntaxString" : "syntaxType", text));
  for (const shell of ["bash", "zsh"] as const) {
    const input = commandSpan(new CommandTarget("echo ok", shell), 30);
    expect(colorizer.format(input, input.plan.text, theme)).toBe(theme.fg(shell === "zsh" ? "syntaxString" : "syntaxType", "echo ok"));
  }
});

it("maps projections to original native colors or the unchanged plain fallback", () => {
  const sources = [
    'A=1; B= C= git diff|D=한글 head\n',
    'cd a&&git diff|head;echo "x ; y"||pwd\n',
    'echo "pwd" && pwd', 'X="pwd" pwd; echo "$HOME"', 'echo "$HOME"\npwd',
    'printf "%s" $(echo "$HOME")\npwd', 'pri\\\nntf "%s" "$HOME"\npwd',
    'echo "e\\\n\u0301"\npwd', 'echo "👩‍💻 한글 é"\npwd',
    'x | \u094c\u0301' + 'y'.repeat(40) + '\npwd',
    'echo "[env] $(…) ↵ […]"\npwd', 'echo "first\npwd\nlast"\necho done',
    'python - <<\'PY\'\nprint("x")\nPY', 'echo hi\n# comment\npwd',
    'cat <<\'EOF\' | grep bar\ngrep bar\npwd\nEOF\npwd',
    'cat <<-"END-OF"\n\techo "pwd"\n\tEND-OF\npwd',
    'cat <<EOF\npayload\\\nEOF\npwd\nEOF\npwd',
    'cat <<A | cat <<B\nfirst\nA\nsecond\nB\necho "[…]"',
    '{ for item in a b; do cd "$item"; done; } | head\ncd /tmp',
    'for item in a b; do pwd; done &&\ncd /tmp',
    'cat <<A |\nbody\nA\npri\\\nntf "%s" "$HOME"',
    'echo "$HOME" &&\npwd', 'set -- foo bar\npwd', 'echo\t\t"  a\t b  "\npwd',
    'cmd /a/repeated/repeated/result.txt /b/repeated/repeated/result.txt',
    'echo "unterminated', 'pwd() { printf x; }', 'pwd long_argument',
    'echo "\x1b[31m"', 'echo "' + 'x'.repeat(1000) + ' $HOME"\npwd',
  ];
  for (const palette of ["dark", "light"]) {
    initTheme(palette);
    for (const source of sources) {
      const target = new CommandTarget(source);
      const colorizer = createCommandColorizer();
      try {
        for (const width of [1, 2, 3, 8, 12, 16, 24, 40, 80, 120]) {
          const raw = commandPreview(source, width), input = commandSpan(target, width);
          const {plan} = input;
          const rendered = colorizer.format(input, raw, theme);
          expect(stripTerminalSequences(rendered)).toBe(stripTerminalSequences(raw));
          if (!plan.spans) { expect(rendered).toBe(raw); continue; }
          const native = characterColors(highlightCode(source, "bash").join("\n"), source);
          const expected = Array<string>(plan.text.length).fill("");
          let previousEnd = 0;
          for (const span of plan.spans) {
            if (typeof span.origin === "number") {
              expect(span.origin).toBeGreaterThanOrEqual(previousEnd);
              previousEnd = span.origin + span.end - span.start;
              expect(plan.text.slice(span.start, span.end)).toBe(source.slice(span.origin, previousEnd));
            }
            for (let i = span.start; i < span.end; i++) expected[i] = span.separator ? theme.getFgAnsi("syntaxOperator")
              : span.origin === "marker" ? theme.getFgAnsi("muted") : native[span.origin + i - span.start]!;
          }
          expect(characterColors(rendered, plan.text)).toEqual(expected);
        }
      } finally { colorizer.clear(); }
    }
  }
});

it("mutes the generated omission but leaves the uncertain command name plain", () => {
  initTheme("dark");
  const source = 'echo "[…]"\ncat <<EOF\nbody';
  const input = commandSpan(source, 80);
  const colorizer = createCommandColorizer(text => theme.fg("syntaxString", text));
  const output = colorizer.format(input, input.plan.text, theme);
  const preview = 'echo "[…]" ↵ cat […]';
  const colors = characterColors(output, preview);
  const marker = preview.lastIndexOf("[…]");
  expect(colors[preview.indexOf("[…]")]).toBe(theme.getFgAnsi("syntaxString"));
  expect(colors.slice(preview.indexOf("cat"), marker)).toEqual(Array("cat ".length).fill(""));
  expect(colors.slice(marker)).toEqual(Array("[…]".length).fill(theme.getFgAnsi("muted")));
});

it("colors confirmed regions without interpreting opaque tails, including long clipped names", () => {
  const prefixes = ['set -e\ncd /tmp\n', 'echo "cd"\ncd /tmp\n', 'pri\\\nntf x\ncd /tmp\n'];
  const tails = ["node <<$'JS'\ncd fake\nJS\npwd", "very_long_opaque_program_name <<EOF\ncd fake", 'echo "first\ncd\nlast', 'for x in a; do cd /tmp;', 'echo `pwd`'];
  for (const palette of ["dark", "light"]) {
    initTheme(palette);
    for (const prefix of prefixes) for (const tail of tails) {
      const source = prefix + tail;
      const colorizer = createCommandColorizer();
      try {
        for (const width of [1, 8, 24, 80, 120]) {
          const raw = commandPreview(source, width), input = commandSpan(source, width);
          const {plan} = input;
          const actual = colorizer.format(input, raw, theme);
          expect(stripTerminalSequences(actual)).toBe(stripTerminalSequences(raw));
          if (width === 120) expect(actual).toContain(theme.fg("syntaxType", "cd"));
          const native = characterColors(highlightCode(source, "bash").join("\n"), source);
          const expected = Array<string>(plan.text.length).fill("");
          for (const span of plan.spans ?? []) {
            if (typeof span.origin === "number") expect(span.origin + span.end - span.start).toBeLessThanOrEqual(prefix.length);
            for (let i = span.start; i < span.end; i++) expected[i] = span.separator ? theme.getFgAnsi("syntaxOperator")
              : span.origin === "marker" ? theme.getFgAnsi("muted") : native[span.origin + i - span.start]!;
          }
          expect(characterColors(actual, plan.text)).toEqual(expected);
        }
      } finally { colorizer.clear(); }
    }
  }
});

it.each(["bash", "zsh"] as const)("keeps Pi's %s colors around long words across resizes", shell => {
  initTheme("dark");
  const word = "Ab_9".repeat(256);
  const native = createCommandColorizer((source, lang) => highlightCode(source, lang).join("\n"));
  const compact = createCommandColorizer();
  for (const source of ["echo " + word + " pwd " + "0".repeat(512), "echo __PI_LONG_WORD__ " + word,
    "echo \"$HOME\" " + word, word + " () { echo ok; }"]) {
    const target = new CommandTarget(source, shell);
    for (const width of [80, source.length + 1]) {
      const input = commandSpan(target, width);
      expect(compact.format(input, input.plan.text, theme)).toBe(native.format(input, input.plan.text, theme));
    }
  }
});

it("retains bounds and cache invalidation for partially colored requests", () => {
  initTheme("dark");
  const highlight = vi.fn((source: string) => highlightCode(source, "bash").join("\n"));
  const colorizer = createCommandColorizer(highlight);
  const render = (source: string, width = 80) => colorizer.format(commandSpan(source, width), commandPreview(source, width), theme);
  const source = 'cd /tmp\nnode <<EOF\nx\nEOF';
  try {
    expect(render(source)).toContain(theme.fg("syntaxType", "cd"));
    render(source, 120); render(source, 120);
    expect(highlight).toHaveBeenCalledTimes(1);
    initTheme("light"); render(source);
    expect(highlight).toHaveBeenCalledTimes(2);
    render(source.replace('/tmp', '/other'));
    expect(highlight).toHaveBeenCalledTimes(3);
    for (const refused of ['cd /tmp\nnode <<EOF\n' + 'x'.repeat(17000) + '\nEOF', 'cd /tmp\nnode <<EOF\n\x1b[31m\nEOF']) expect(render(refused)).toBe(commandPreview(refused, 80));
    expect(highlight).toHaveBeenCalledTimes(3);
    render(source);
    expect(highlight).toHaveBeenCalledTimes(4);
  } finally { colorizer.clear(); }
});

it("reuses source styles across widths and invalidates by source/palette value or clear", () => {
  initTheme("dark");
  const highlight = vi.fn((source: string) => highlightCode(source, "bash").join("\n"));
  const colorizer = createCommandColorizer(highlight);
  const input = { source: 'echo "' + 'x'.repeat(1000) + ' $HOME"\npwd', width: 20 };
  const render = () => colorizer.format(commandSpan(input.source, input.width), commandPreview(input.source, input.width), theme);
  try {
    for (const width of [20, 80, 120]) { input.width = width; render(); render(); }
    expect(highlight).toHaveBeenCalledTimes(1);
    const proxy = theme;
    initTheme("light");
    expect(theme).toBe(proxy);
    expect(render()).toContain(theme.fg("syntaxType", "echo"));
    expect(highlight).toHaveBeenCalledTimes(2);
    input.source = 'echo "$PATH"'; render();
    expect(highlight).toHaveBeenCalledTimes(3);
    colorizer.clear(); render();
    expect(highlight).toHaveBeenCalledTimes(4);
  } finally { colorizer.clear(); }
});

it("does not conflate identical clipped previews with different original contexts", () => {
  initTheme("dark");
  const colorizer = createCommandColorizer();
  try {
    const render = (source: string) => colorizer.format(commandSpan(source, 2), commandPreview(source, 2), theme);
    const declaration = render('pwd() { printf x; }'), command = render('pwd long_argument');
    expect(stripTerminalSequences(declaration)).toBe(stripTerminalSequences(command));
    expect(declaration).not.toBe(command);
  } finally { colorizer.clear(); }
});

it("mutes only the marker on an opaque body and skips highlighting for unsafe or oversized input", () => {
  initTheme("dark");
  const highlight = vi.fn(() => { throw new Error("must not be called"); });
  const colorizer = createCommandColorizer(highlight);
  try {
    const opaque = "python - <<$'PY'\n" + 'print("hello")\n'.repeat(700) + "PY";
    expect(colorizer.format(commandSpan(opaque, 80), commandPreview(opaque, 80), theme))
      .toBe("python " + theme.fg("muted", "[…]"));

    for (const source of ['echo "\x1b[31m"', 'echo ' + 'x'.repeat(16384)]) {
      const raw = commandPreview(source, 80);
      expect(colorizer.format(commandSpan(source, 80), raw, theme)).toBe(raw);
    }
    expect(highlight).not.toHaveBeenCalled();
  } finally { colorizer.clear(); }
});

it.each(["throw", "unsupported SGR", "changed source"])("contains %s highlighter failure and retries after clear", failure => {
  initTheme("dark");
  let fail = true;
  const highlight = vi.fn((source: string) => {
    if (fail && failure === "throw") throw new Error("injected failure");
    if (fail) return failure === "unsupported SGR" ? '\x1b[1m' + source : source + "changed";
    return highlightCode(source, "bash").join("\n");
  });
  const colorizer = createCommandColorizer(highlight);
  const source = 'echo "$HOME"', raw = commandPreview(source, 80);
  const input = commandSpan(source, 80);
  try {
    expect(colorizer.format(input, raw, theme)).toBe(raw);
    expect(colorizer.format(input, raw, theme)).toBe(raw);
    expect(highlight).toHaveBeenCalledTimes(1);
    colorizer.clear(); fail = false;
    expect(colorizer.format(input, raw, theme)).not.toBe(raw);
    expect(highlight).toHaveBeenCalledTimes(2);
  } finally { colorizer.clear(); }
});
