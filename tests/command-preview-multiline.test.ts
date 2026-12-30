import { expect, it } from "vitest";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { COMMAND_SOURCE_LIMIT, CommandTarget, commandPreview, commandPreviewPlan } from "../src/command-preview.js";
import { displayFor } from "./fixtures/tool-display.js";
import { joinLine, settledLine } from "../src/display.js";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";

it("keeps shell setup visible when the sequence fits", () => {
  expect(commandPreview("set -euo pipefail\nnpm test\ngit diff --check", 120))
    .toBe("set -euo pipefail ↵ npm test ↵ git diff --check");
  expect(commandPreview("set -- one two\nset +e\nprintf '%s' x", 120))
    .toBe("set -- one two ↵ set +e ↵ printf '%s' x");
});

it.each(["bash", "zsh"] as const)("does not displace %s commands by padding their operators", shell => {
  const work = "git status; npm test; git diff";
  expect(commandPreview(work + " --stat", visibleWidth(work), shell)).toBe(work);

  const width = visibleWidth("cd a&&ls|rg|wc");
  expect(commandPreview("cd /workspace/project&&ls|rg|wc", width, shell)).toMatch(/^cd.*&&ls\|rg\|wc$/);
});

it("collapses only separating blanks and skips line continuations around operators", () => {
  const source = "echo 'x ; y'  &&git diff|\t\thead\t||  pwd  ;ls";
  const exact = source.replaceAll("\t", " ");
  const target = new CommandTarget(source);
  expect(target.fit(visibleWidth(exact) - 1).text).toBe("echo 'x ; y' &&git diff| head || pwd;ls");
  expect(target.fit(visibleWidth(exact)).text).toBe(exact);

  expect(commandPreview("echo x\\ &&pwd\\\n|\\\nhead \\\n||\\\n  tail\n", 80)).toBe("echo x\\ &&pwd|head || tail");
});

it.each(["bash", "zsh"] as const)("keeps %s assignment runs that are no wider than [env]", shell => {
  const source = "CI=1 make\nA=123 run\nA= B= pwd\nA=1 B=2 ls\nA=한글 wc\nA=ééé git diff";
  expect(commandPreview(source, 100, shell)).toBe("CI=1 make ↵ A=123 run ↵ A= B= pwd ↵ [env] ls ↵ [env] wc ↵ A=ééé git diff");
  expect(commandPreview("A='…' pwd\nB='x\ny' run\nC=$(cmd) D=1", 80, shell)).toBe("A='…' pwd ↵ [env] run ↵ C=$(…) D=1");
});

it("does not pay for a wider marker when a short assignment leaves room for more names", () => {
  const inline = "cd . && A=1 git status && B=2 npm test && C=3 git diff";
  const longer = inline.replace("cd .", "cd /workspace/project");
  expect(commandPreview(longer, visibleWidth(inline))).toMatch(/A=1 git status && B=2 npm test && C=3 git diff$/);

  const work = "A=1; pwd; ls";
  const target = new CommandTarget(work + " --all");
  const full = target.fit(visibleWidth(work));
  expect(full.text).toBe(work);
  expect(full.spans?.[0]?.origin).toBe(0);
  expectStableNames(target, ["pwd", "ls"], visibleWidth(target.command));
});

it.each(["bash", "zsh"] as const)("folds simple %s bindings by outer command and separates computed values", shell => {
  const source = "A=1; export B=2 C=3; REV=$(revision); D=4; E='$(…)'\nF=6 npm test";
  expect(commandPreview(source, 100, shell)).toBe("[env×2]; REV=$(…); [env×2] ↵ F=6 npm test");
  expect(commandPreview("A=1; B=2; npm test", 100, shell)).toBe("A=1; B=2; npm test");
  expect(commandPreview("A=1\nB=2", 100, shell)).toBe("[env×2]");
});

it("does not fold through operators, export queries, redirections or computed exports", () => {
  const source = "A=1 && B=2 || C=3 | D=4; export -p; export E=5 >out; export F=$(revision)\nG=7";
  expect(commandPreview(source, 120)).toBe("A=1 && B=2 || C=3 | D=4; export -p; export E=5 >out; export F=$(…) ↵ G=7");
});

it.each(["&&", "||", "|"])("keeps both operands of %s outside an adjacent binding run", operator => {
  const source = `make ${operator} A=1; B=2\nC=3; D=4 ${operator} next`;
  expect(commandPreview(source, 80)).toBe(`make ${operator} A=1; [env×2]; D=4 ${operator} next`);
});

it.each(["bash", "zsh"] as const)("preserves each computed %s assignment in a single command", shell => {
  const source = `A=$(one) B="$(two)" L=literal M='$(…)' C=prefix$(three)$(four)\nrun`;
  const {text, spans} = new CommandTarget(source, shell).fit(80);
  expect(text).toBe('A=$(…) B="$(…)" [env] C=…$(…)…$(…)… ↵ run');
  if (shell === "bash") {
    const c = text.indexOf("C=");
    const span = spans?.find(s => s.start <= c && c < s.end);
    expect(typeof span?.origin === "number" && span.origin + c - span.start).toBe(source.indexOf("C="));
  }
});

function expectStableNames(target: CommandTarget, names: string[], maxWidth: number) {
  const shown = new Set<string>();
  for (let width = 1; width <= maxWidth; width++) {
    const {text} = target.fit(width);
    expect(visibleWidth(text)).toBeLessThanOrEqual(width);
    for (const name of names) {
      if (text.includes(name)) shown.add(name);
      else expect(shown.has(name), `${width}: ${text}`).toBe(false);
    }
  }
  expect(shown.size).toBe(names.length);
}

it("keeps the work and known end as setup and longer arguments come into view", () => {
  const setup = ["set -eo pipefail", ...Array.from({length: 18}, (_, i) => `export V${i}=value`)];
  const work = '"$chem" -m pytest -q --collect-only tests; sed -n 1,20p tests/conftest.py; rg -n fixtures tests | head -20';
  const source = [...setup, work].join("\n");
  const target = new CommandTarget(source);
  expectStableNames(target, ['"$chem" -m pytest', "sed", "rg", "head"], 180);
  expect(target.fit(40).text).toMatch(/^\[\+19\] ↵ "\$chem" -m pytest.*; \[\+2\] \| head/);
  expect(target.fit(65).text).toMatch(/pytest.*; sed.*; rg.* \| head/);
  expect(target.fit(65).text).toBe(commandPreview(source, 65, "zsh"));
  expect(target.fit(120).text).toContain("rg -n fixtures tests");
  expect(target.fit(130).text).toContain("[env×18]");
});

it.each([
  ["cd /repo && python -m pytest -q tests/test_x.py 2>&1 | tail -30", 60, "Run the focused tests", /cd.* && python.* \| tail/],
  ["set -eu\ntmp=$(mktemp -d)\ntrap 'rm -rf \"$tmp\"' EXIT\nnpm ci\nnpm run build --production\nnpm test",
    80, "Build the release bundle", /trap.* ↵ npm ci.* ↵ npm test/],
] as const)("fits command names before context arguments in a caption: %s", (command, width, intent, expected) => {
  const text = joinLine(settledLine({toolName: "bash", display: displayFor("bash", {command}), outputLines: 0,
    isError: false, metrics: NO_SUMMARY_METRICS, durationMs: 2300, intent, layout: {width}}));
  expect(text).toMatch(expected);
  expect(visibleWidth(text)).toBeLessThanOrEqual(width);
});

it("keeps source visible without guessing what the script does", () => {
  expect(commandPreview("source ./build.sh && npm test", 18)).toBe("source && npm test");
  const source = "source ./build.sh && npm ci && npm run build && npm test";
  expect(commandPreview(source, 46)).toContain("npm run build");
});

it("does not trade visible work arguments for earlier setup on widening", () => {
  const source = "set -euo pipefail\nexport CI=1\nLANG=C\npython -m pytest -q; sed -n 1,20p tests/conftest.py; rg -n fixtures tests | head -20";
  const target = new CommandTarget(source);
  for (let width = 59; width <= 120; width++) {
    expect(target.fit(width).text, `width ${width}`).toContain("sed -n 1,20p");
  }
  expect(target.fit(120).text).toContain("set -euo pipefail");
});

it("does not retract a long command name when a gap gains its count or another command", () => {
  const names = ["first_command_with_a_long_name", "next_command_with_a_long_name", "last_command_with_a_long_name"];
  expectStableNames(new CommandTarget(names.join("\n")), names, 120);
});

it.each([["; ", " | "], [";", "|"]])("counts commands and traces the gap between %s and %s", (left, right) => {
  const source = `runinput${left}A=1; B=2; middle${right}tail\n`;
  const expected = `runinput${left}[+3]${right}tail`;
  const {text, spans} = commandPreviewPlan(source, visibleWidth(expected));
  expect(text).toBe(expected);
  for (const symbol of [";", "|", "tail", "[+3]"]) {
    const at = text.indexOf(symbol);
    const span = spans!.find(s => s.start <= at && at < s.end)!;
    expect(span.origin === "marker" ? span.origin : span.origin + at - span.start)
      .toBe(symbol === "[+3]" ? "marker" : source.indexOf(symbol));
  }
});

it("marks a missing suffix even when the count would displace the command", () => {
  expect(commandPreview("pwd && false", 4)).toBe("pwd…");
  expect(commandPreview("pwd && false", 3)).toBe("pw…");
  expect(commandPreview("pwd x\nlast-command", 9)).toBe("pwd… [+1]");
});

it.each(["&&", "||", "|"])("keeps %s across blank lines rather than inventing another stage", (operator) => {
  expect(commandPreview(`npm test ${operator}\n\n  git diff --check\n`, 120))
    .toBe(`npm test ${operator} git diff --check`);
});

it("ignores empty boundary lines and permits a final newline", () => {
  expect(commandPreview("\n  \nnpm test\n\n  git diff --check\n\n", 120))
    .toBe("npm test ↵ git diff --check");
  expect(commandPreview("\n\n", 120)).toBe("");
});

it("joins escaped newlines without splitting words or arguments", () => {
  expect(commandPreview("np\\\nm test \\\n --runInBand\ngit diff --check", 120))
    .toBe("npm test --runInBand ↵ git diff --check");
  expect(commandPreview('echo "a\\\nb"\ngit status', 120))
    .toBe('echo "ab" ↵ git status');
});

it("normalizes tabs the same way in first-line and parsed command previews", () => {
  const first = "echo 'a\tb' \"c\td\" e\\\tf";
  const source = first + "\npwd";
  const normalized = "echo 'a b' \"c d\" e\\ f";
  const expected = normalized + " ↵ pwd";
  for (const shell of ["bash", "zsh"] as const) {
    expect(commandPreview(first, 40, shell)).toBe(normalized);
    expect(commandPreview(source, 40, shell)).toBe(expected);
  }

  const plan = commandPreviewPlan(source, 40);
  expect(plan.text).toBe(expected);
  const originals = plan.spans?.flatMap(({start, end, origin}) => typeof origin === "number"
    ? [{shown: plan.text.slice(start, end), original: source.slice(origin, origin + end - start)}] : []);
  expect(originals).toContainEqual({shown: "pwd", original: "pwd"});
  for (const {shown, original} of originals ?? []) expect(shown).toBe(original);
});

it.each([
  "echo 'payload\nhidden_command\ngit status",
  'echo "payload\nhidden_command\ngit status',
  "echo 'payload\\\nhidden_command\ngit status",
  "python - <<$'PY'\nhidden_command()\nPY\ngit status",
  "if true; then\nhidden_command\ngit status",
  "if true; then\nhidden_command &&\nfi\ngit status",
  "if true; then\nprintf x\nelse\nelif true; then\nhidden_command\nfi\ngit status",
  "if true; then\nwhile false; do\nhidden_command\nfi\ngit status",
  "if true; then\ncat <<'DOC'\nfi\ngit status",
  "if true; then\nhidden_command\n'fi'\ngit status",
  "if true; then\nprintf '%s' value > # no target\nfi\ngit status",
  "{ hidden_command; echo '}' # }\ngit status",
  "{ hidden_command; } extra\ngit status",
  "while ready; do hidden_command; check &&\ndone\ngit status",
  "until ready; do if check; then hidden_command; done\ngit status",
  "for item in done do; hidden_command; done\ngit status",
  "for item in a; do cat <<DOC\ndone\nhidden_command\nDOC\ngit status",
  "for ((i=0; i<2; i++)); do hidden_command; done\ngit status",
  "for item in {a, b}; do hidden_command; done\ngit status",
  "echo {a; hidden_command; echo b}\ngit status",
  "echo {fd}>out\nhidden_command\ngit status",
  "echo a}b\nhidden_command\ngit status",
  "echo $(printf x\nhidden_command)\ngit status",
  "echo $(ca\\\nse x in x) echo hidden_command;; esac)\ngit status",
])("retains only known outer boundaries before an opaque multiline remainder: %s", (tail) => {
  const line = commandPreview(`npm test\n${tail}`, 120);
  expect(line).toMatch(/^npm test ↵ .*\[…\]$/);
  expect(line).not.toContain("hidden_command");
  expect(line).not.toContain("git status");
  expect(line.match(/↵/g)).toHaveLength(1);
  expect(commandPreview(tail, 120)).toContain("[…]");
});

it("does not mistake an escaped backslash for a line continuation", () => {
  expect(commandPreview("echo \\\\\ngit status", 120)).toBe("echo \\\\ ↵ git status");
});

it.each(["bash", "zsh"] as const)("keeps outer commands after comments, assignments, and multiline words (%s)", shell => {
  const source = "set -euo pipefail\n# ignored && /SHELL_BODY\nREPORT=" + '"${TMPDIR:-/tmp}/report.txt"' +
    "\nprintf '%s' 'quoted fi\nnot_a_command' 2>&1 # body\nnpm test | # comment\nhead -c 42\ngit diff --check";
  const expected = "set -euo pipefail ↵ [env] ↵ printf '%s' '…' 2>&1 ↵ npm test | head -c 42 ↵ git diff --check";
  expect(commandPreview(source, 120, shell)).toBe(expected);
  if (shell === "bash") expect(commandPreviewPlan(source, 120).text).toBe(expected);
  expect(commandPreview("pwd\nprintf '%s' 'a#b' a#b\nnpm test", 120, shell)).toBe("pwd ↵ printf '%s' 'a#b' a#b ↵ npm test");
});

it.each(["bash", "zsh"] as const)("keeps only the verified outer shape of nested conditionals (%s)", shell => {
  const source = "set -euo pipefail\nif test -f package.json; then\n  cat <<'DOC' # fi\nfi\nBODY | NEVER_A_STAGE\nDOC\n" +
    "  if test -n \"${FLAG:-none}\"; then\n    printf 'fi'\n  else\n    printf 'inner'\n  fi\n" +
    "elif false; then printf 'elif'; else printf 'else'; fi && npm test\ngit diff --check";
  const expected = "set -euo pipefail ↵ if […] && npm test ↵ git diff --check";
  expect(commandPreview(source, 120, shell)).toBe(expected);
  for (const width of [1, 12, 24, 40, 60, 120]) {
    const preview = commandPreview(source, width, shell);
    expect(visibleWidth(preview)).toBeLessThanOrEqual(width);
    expect(preview).not.toMatch(/BODY|printf|DOC|NEVER_A_STAGE|\[more\]/);
    if (shell === "bash") {
      const plan = commandPreviewPlan(source, width);
      expect(plan.text).toBe(preview);
      for (const span of plan.spans ?? []) if (typeof span.origin === "number") {
        expect(source.slice(span.origin, span.origin + span.end - span.start)).toBe(plan.text.slice(span.start, span.end));
      }
    }
  }
});

it.each(["bash", "zsh"] as const)("folds complete groups and loops without losing surrounding operators (%s)", shell => {
  const cases = [
    ["for item in done do if 'a b'; do printf '%s' \"$item\"; done", "for […]"],
    ["for item in {1..3} src/{lib,bin}; do echo {a,b}; done", "for […]"],
    ["for item; do printf '%s' \"$item\"; done", "for […]"],
    ["for item\nin a b\ndo printf '%s' \"$item\"\ndone", "for […]"],
    ["while read line; do { echo done; } >out; done <in", "while […]"],
    ["until ready; do if check; then break; fi; done", "until […]"],
    ["if ready; then for item do printf '%s' \"$item\"; done; fi", "if […]"],
    ["{ for f in *.ts; do cat <<'DOC' # done; }\ndone\n}\nDOC\nprintf '}'; done; } 2>&1", "{ […] }"],
  ] as const;
  for (const [block, marker] of cases) {
    const source = `pwd && ${block} | wc -l\ngit status`;
    expect(commandPreview(source, 100, shell)).toBe(`pwd && ${marker} | wc -l ↵ git status`);
    expect(commandPreview(source, 10, shell)).toBe("pwd [+3]");
  }
});

it("keeps braces inside arguments distinct from group boundaries and traces the outer copy", () => {
  const argument = "src/{lib/{a,b},bin}/*.ts";
  const source = `{ rg needle ${argument}; }\nrg needle ${argument} | wc -l`;
  const expected = `{ […] } ↵ rg needle ${argument} | wc -l`;
  const plan = commandPreviewPlan(source, 100);
  expect(plan.text).toBe(expected);
  expect(commandPreview(source, 100, "zsh")).toBe(expected);

  const at = expected.indexOf(argument);
  const span = plan.spans?.find(s => s.start <= at && at < s.end);
  const origin = typeof span?.origin === "number" ? span.origin + at - span.start : undefined;
  expect(origin).toBe(source.lastIndexOf(argument));
});

it("publishes a group only after all nested lists and pending heredocs have closed", () => {
  const nested = (depth: number) => "pwd\n" + "{ ".repeat(depth) + "echo ok" + "; }".repeat(depth) + "\ngit status";
  expect(commandPreview(nested(8), 100)).toBe("pwd ↵ { […] } ↵ git status");
  expect(commandPreview(nested(9), 100)).toBe("pwd ↵ […]");
  expect(commandPreview("pwd\ncat <<DOC; { echo ok; }\nUNFINISHED\ngit status", 100)).toBe("pwd ↵ cat […]");
});

it("keeps known prefixes when source, word, or stage budgets are reached", () => {
  const prefix = "set -euo pipefail\nnpm test\n";
  for (const body of ["x".repeat(COMMAND_SOURCE_LIMIT), "printf " + "arg ".repeat(257), "pwd;\n".repeat(64),
    "for item in " + "arg ".repeat(257) + "; do echo ok; done"]) {
    const preview = commandPreview(prefix + body + "\nNOT_SCANNED", 60);
    expect(preview).toContain("↵ npm test");
    expect(preview).toMatch(/\[…\]|\[more\]/);
    expect(preview).not.toMatch(/NOT_SCANNED|\[\+\d+\]/);
    expect(visibleWidth(preview)).toBeLessThanOrEqual(60);
  }
});

it.each(["bash", "zsh"] as const)("retains a known pipeline after a closed conditional with its own heredoc (%s)", shell => {
  const source = "set -e\nif true; then cat; fi 2>&1 <<'DOC' | head -n 1\nfi\nBODY_ONLY\nDOC\nnpm test";
  expect(commandPreview(source, 120, shell)).toBe("set -e ↵ if […] | head -n 1 ↵ npm test");
  expect(commandPreview("pwd\nif true; then printf x; fi > # no target\nnpm test", 120, shell))
    .toBe("pwd ↵ if […]");
});

it("does not mistake a heredoc delimiter at a scan cutoff for a whole line", () => {
  const header = "npm test\ncat <<EOF | pwd\n";
  const body = "x".repeat(COMMAND_SOURCE_LIMIT - header.length - "\nEOF".length);
  expect(commandPreview(header + body + "\nEOF_NOT_A_DELIMITER\nAFTER", 100)).toBe("npm test ↵ cat […]");
});

it("marks unknown omitted syntax without counting its body lines", () => {
  const source = "npm test\ngit diff --check\npython - <<'PY'\nprint('body')";
  const previews = Array.from({ length: 121 }, (_, width) => commandPreview(source, width));
  expect(previews.some((preview) => preview.includes("[more]"))).toBe(true);
  for (const [width, preview] of previews.entries()) {
    expect(visibleWidth(preview)).toBeLessThanOrEqual(width);
    expect(preview).not.toMatch(/\[\+\d+\]/);
    expect(preview).not.toContain("print");
    expect(preview).not.toContain("\n");
  }
});

it("counts known omitted multiline stages and preserves Unicode width limits", () => {
  const source = Array.from({ length: 12 }, (_, i) => `command${i} '가나다 👩‍💻'`).join("\n");
  expect(commandPreview(source, 60)).toMatch(/\[\+\d+\]/);
  for (const width of [0, 1, 8, 24, 60, 120]) {
    expect(visibleWidth(commandPreview(source, width))).toBeLessThanOrEqual(width);
  }
});

it("fits a command head with combining marks attached to its separator across resizes", () => {
  const marks = "\u094c\u0301";
  for (const source of ["x\n" + marks + "y", "x | " + marks.repeat(3) + "y".repeat(40) + "\npwd", "x|" + marks + "y\npwd"]) {
    const target = new CommandTarget(source);
    const full = source.replace("\n", " ↵ ");
    const exact = visibleWidth(full);
    for (let width = exact; width >= 0; width--) {
      expect(visibleWidth(target.fit(width).text)).toBeLessThanOrEqual(width);
    }
    expect(target.fit(exact).text).toBe(full);
  }
});

it("keeps the independent command limit when a leading modifier takes fewer columns on a delimiter", () => {
  const target = new CommandTarget("\u{1f3fb}abc\npwd");
  const text = target.fit(7, "raw", "attached").text;
  expect(visibleWidth(text)).toBeLessThanOrEqual(7);
  expect(text).toContain("[…]");
});

it("distinguishes omitted source from incomplete first-line operators", () => {
  expect(commandPreview("echo x\r\ngit status", 80)).toBe("echo x […]");
  expect(commandPreview("npm test &&\n", 80)).toBe("npm test &&");
  expect(commandPreviewPlan("npm test &&\n", 80).text).toBe("npm test &&");
});

it.each(["\n", "\n\n  \n", "\r\n", "\r\n \t\r\n"])("does not claim omitted source for a blank suffix: %j", suffix => {
  const source = "npm test" + suffix;
  for (const width of [0, 1, 4, 8, 12, 80, 120]) {
    const expected = stripTerminalSequences(truncateToWidth("npm test", width, "…"));
    expect(commandPreview(source, width, "bash", "raw")).toBe(expected);
    expect(commandPreview(source, width, "powershell", "raw")).toBe(expected);
    expect(commandPreview(source, width, "powershell")).toBe(expected);
  }
  expect(commandPreview(source, 120)).toBe("npm test");
  expect(commandPreviewPlan(source, 120).text).toBe("npm test");
});

it("omits whitespace-only tails when the Compact scanner refuses oversized source", () => {
  const first = "x".repeat(COMMAND_SOURCE_LIMIT + 1);
  const source = first + "\n \t\n";
  for (const width of [0, 1, 8, 80]) {
    const expected = stripTerminalSequences(truncateToWidth(first, width, "…"));
    expect(commandPreview(source, width)).toBe(expected);
    expect(commandPreviewPlan(source, width).text).toBe(expected);
  }
});

it("strips only the first CRLF separator before marking meaningful omitted source", () => {
  const source = "npm test\r\n \tgit status\r\n";
  expect(commandPreview(source, 120, "bash", "raw")).toBe("npm test […]");
  expect(commandPreview(source, 120, "powershell")).toBe("npm test […]");
  expect(commandPreview(source, 120)).toBe("npm test […]");
  expect(commandPreview("printf a\rb", 120, "bash", "raw")).toBe("printf a b");
});

it("marks omitted Raw and PowerShell lines without interpreting them at every width", () => {
  const source = "set -euo pipefail\nnpm test\ngit diff --check";
  const markerWidth = visibleWidth(" […]");
  for (let width = 0; width <= 120; width++) {
    const firstLine = width <= markerWidth ? truncateToWidth("[…]", width, "…")
      : truncateToWidth("set -euo pipefail", width - markerWidth, "…") + " […]";
    const expected = stripTerminalSequences(firstLine);
    expect(commandPreview(source, width, "bash", "raw")).toBe(expected);
    expect(commandPreview(source, width, "powershell")).toBe(expected);
  }
});

it.each(["cd repo\nrm -rf build\nnpm test", "python <<'PY'\nprint('body')\nPY", "Write-Output @'\nbody\n'@"])(
  "shows only the unparsed first line plus an omission marker for %j", source => {
    const expected = source.split("\n", 1)[0] + " […]";
    expect(commandPreview(source, 120, "bash", "raw")).toBe(expected);
    expect(commandPreview(source, 120, "powershell")).toBe(expected);
  },
);

it("uses multiline previews in final summaries without changing original arguments", () => {
  const command = "set -euo pipefail\nnpm test\ngit diff --check";
  const display = displayFor("bash", { command })!;
  const line = joinLine(settledLine({ toolName: "bash", display, outputLines: 0, isError: false,
    layout: { width: 120 }, metrics: NO_SUMMARY_METRICS }));
  expect(line).toContain("npm test ↵ git diff --check");
  expect(visibleWidth(line)).toBeLessThanOrEqual(120);
  expect(display.target).toEqual({ kind: "command", command });
});
