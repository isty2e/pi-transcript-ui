import { expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { shellSessionSummary } from "../src/shell-session-summary.js";
import { displayFor, joinLine, runningLine, shellSessionLine, targetText } from "../src/display.js";

const schema = (name: string, extras: Record<string, unknown> = {}) => ({ type: "object",
  properties: { [name === "exec_command" ? "cmd" : "session_id"]: { type: name === "exec_command" ? "string" : "number" },
    chars: { type: "string" }, ...extras }, required: [name === "exec_command" ? "cmd" : "session_id"] });
const summarize = (name = "write_stdin", args: unknown = { session_id: 73 }, details?: unknown, parameters: unknown = schema(name)) =>
  shellSessionSummary({ toolName: name, parameters, args, result: { details }, isPartial: false });

it.each([
  ["conversion/mkaros", { shell: { type: "string" }, login: { type: "boolean" }, tty: { type: "boolean" }, max_output_tokens: { type: "number" } }, {}],
  ["iamwrm", { on_exit: { type: "string", enum: ["none", "wake"] }, cols: { type: "number" }, rows: { type: "number" } }, { chars_b64: { type: "string" }, yield_until: { type: "string" } }],
  ["chensl/2h2d", { workdir: { type: "string" }, yield_time_ms: { type: "number" }, max_output_tokens: { type: "number" } }, { max_output_tokens: { type: "number" } }],
  ["capyup", { tty: { type: "boolean" }, max_output_bytes: { type: "number" } }, { max_output_bytes: { type: "number" } }],
] as const)("admits the common direct request fields with %s options", (_provider, execExtras, stdinExtras) => {
  expect(summarize("exec_command", { cmd: "npm test" }, undefined, { ...schema("exec_command", execExtras), additionalProperties: false })?.action).toBe("Run");
  expect(summarize("write_stdin", { session_id: 73, chars: "\n" }, undefined, { ...schema("write_stdin", stdinExtras), additionalProperties: false })?.action).toBe("Send input");
});

it("projects common requests without assuming shell language or process lifetime", () => {
  expect(summarize("exec_command", { cmd: "npm test", shell: "/bin/fish" })).toEqual({ action: "Run", command: "npm test" });
  for (const chars of [undefined, ""]) expect(summarize("write_stdin", { session_id: 1, chars })).toEqual({ action: "Check output" });
  for (const chars of ["\n", " ", "\u0003", "help\n", "\\x03"]) expect(summarize("write_stdin", { session_id: 1, chars })).toEqual({ action: "Send input" });
});

it("does not treat missing truncated stdin alternatives as an empty polling request", () => {
  const partial = (args: unknown, parameters: unknown = schema("write_stdin")) => shellSessionSummary({
    toolName: "write_stdin", parameters, args, result: undefined, isPartial: false, completeRequest: false,
  });
  expect(partial({session_id: 1})).toBeUndefined();
  expect(partial({session_id: 1, chars: ""})?.action).toBe("Check output");
  expect(partial({session_id: 1, chars: "\n"})?.action).toBe("Send input");
  expect(partial({session_id: 1, chars: ""}, schema("write_stdin", {chars_b64: {type: "string"}}))).toBeUndefined();
  expect(partial({session_id: 1, chars: "", chars_b64: ""}, schema("write_stdin", {chars_b64: {type: "string"}}))?.action).toBe("Check output");
});

const chain = "cd /workspace/a/long/project/directory && npm run build --configuration lengthy-development-profile || printf '%s' fallback | head -n 20";
const rawExecLine = (command: string, width = 120) => runningLine("exec_command",
  { action: "Run", target: { kind: "opaque-command", command } }, undefined, { width });

it.each(["bash", "/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash", "/nix/store/custom-package/bin/bash",
  "/Volumes/Custom Tools/bin/bash", "bash.exe", "C:\\Program Files\\Git\\bin\\bash.exe"])(
  "shares the Bash Compact behavior for an explicit executable %j", shell => {
    const args = Object.freeze({ cmd: chain, shell });
    const summary = summarize("exec_command", args, undefined, schema("exec_command", { shell: { type: "string" } }))!;
    const layout = { width: 72 };
    const actual = shellSessionLine(summary, false, "running", { layout });
    const expected = runningLine("bash", displayFor("bash", { command: chain }), undefined, layout);
    expect(actual).toEqual(expected);
    expect(joinLine(actual)).toMatch(/&&.*\|\|.*\|/);
    expect(args).toEqual({ cmd: chain, shell });
  },
);

it("honors Raw rather than forcing Compact for a known Bash executable", () => {
  const summary = summarize("exec_command", { cmd: chain, shell: "/usr/local/bin/bash" }, undefined,
    schema("exec_command", { shell: { type: "string" } }))!;
  const limits = { commandPreview: "compact" as "compact" | "raw" };
  const layout = { width: 72, limits };
  expect(shellSessionLine(summary, false, "running", { layout })).toEqual(
    runningLine("bash", displayFor("bash", { command: chain }), undefined, layout));
  limits.commandPreview = "raw";
  expect(shellSessionLine(summary, false, "running", { layout })).toEqual(
    runningLine("bash", displayFor("bash", { command: chain }), undefined, layout));
});

it.each(["zsh", "/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh", "/nix/store/custom/bin/zsh",
  "/Volumes/Custom Tools/bin/zsh", "zsh.exe", "C:\\Program Files\\zsh\\zsh.exe"])(
  "selects zsh highlighting only in Compact mode for explicit executable %j", shell => {
    const summary = summarize("exec_command", { cmd: chain, shell }, undefined, schema("exec_command", { shell: { type: "string" } }))!;
    const layout = { width: 72 };
    const parts = shellSessionLine(summary, false, "running", { layout });
    expect(joinLine(parts)).toMatch(/&&.*\|\|.*\|/);
    expect(parts.command?.target.compactSyntax()).toBe("zsh");
    expect(shellSessionLine(summary, false, "running", { layout: { ...layout, limits: { commandPreview: "raw" } } }))
      .toEqual(rawExecLine(chain, 72));
  },
);

it("borrows preview syntax only for a complete request without a shell field", () => {
  const parameters = schema("exec_command", { shell: { type: "string" } });
  const cmd = "npm test\nrepeat 2 printf x\nprintf after";
  const preview = (args: unknown, completeRequest = true) => {
    const summary = shellSessionSummary({ toolName: "exec_command", parameters, args, isPartial: false,
      completeRequest, missingShell: "zsh" })!;
    return shellSessionLine(summary, false, "settled");
  };
  const omitted = Object.freeze({ cmd });
  expect(preview(omitted)).toEqual(preview({ cmd, shell: "/bin/zsh" }));
  expect(joinLine(preview(omitted))).toContain("npm test ↵ repeat […]");
  expect(joinLine(preview({ cmd, shell: "bash" }))).toContain("printf after");
  expect(joinLine(preview(omitted, false))).toContain("npm test […]");
});

it.each([undefined, "", "/bin/fish", "sh", "pwsh", "cmd.exe", "/bin/mybash", "/bin/bash-wrapper",
  "/bin/bash -lc", "/usr/bin/env bash", "/bin/bash/", "/bin/bash\n", "/bin/myzsh", "/bin/zsh -fc", "/bin/zsh/", "/bin/zsh\n", 12])(
  "keeps unavailable or unsupported shell evidence opaque: %j", shell => {
    const summary = shellSessionSummary({ toolName: "exec_command", args: { cmd: chain, shell }, isPartial: false,
      parameters: schema("exec_command", { shell: { type: "string", default: "/bin/bash" } }), missingShell: "bash" })!;
    for (const width of [24, 72]) {
      expect(shellSessionLine(summary, false, "running", { layout: { width } })).toEqual(rawExecLine(chain, width));
    }
  },
);

it.each(["bash", "zsh"])("does not infer %s from an undeclared shell, schema default or command prefix", shell => {
  for (const parameters of [schema("exec_command"), schema("exec_command", { shell: { type: "number" } })]) {
    const summary = summarize("exec_command", { cmd: chain, shell: `/bin/${shell}` }, undefined, parameters)!;
    expect(shellSessionLine(summary, false, "running")).toEqual(rawExecLine(chain));
  }
  const command = `${shell} -lc '${chain}'`;
  const summary = summarize("exec_command", { cmd: command }, undefined,
    schema("exec_command", { shell: { type: "string", default: `/bin/${shell}` } }))!;
  expect(shellSessionLine(summary, false, "running")).toEqual(rawExecLine(command));
});

it("does not promote inherited or accessor shell evidence to a Bash command", () => {
  const parameters = schema("exec_command", { shell: { type: "string" } });
  const inherited = { cmd: chain };
  Object.setPrototypeOf(inherited, { shell: "/bin/bash" });
  let reads = 0;
  const accessor = Object.defineProperty({ cmd: chain }, "shell", { get() { reads++; return "/bin/bash"; } });
  for (const args of [inherited, accessor]) {
    const summary = shellSessionSummary({ toolName: "exec_command", parameters, args, isPartial: false, missingShell: "zsh" })!;
    expect(shellSessionLine(summary, false, "running")).toEqual(rawExecLine(chain));
  }
  expect(reads).toBe(0);

  const undeclared = schema("exec_command");
  Object.setPrototypeOf(undeclared.properties, { shell: { type: "string" } });
  const summary = summarize("exec_command", { cmd: chain, shell: "/bin/bash" }, undefined, undeclared)!;
  expect(shellSessionLine(summary, false, "running")).toEqual(rawExecLine(chain));
});

it.each(["exec_command", "write_stdin"])("requires every declared input before projecting %s", name => {
  const key = name === "exec_command" ? "workdir" : "chars";
  const base = name === "exec_command" ? { cmd: "npm test" } : { session_id: 1 };
  const value = name === "exec_command" ? "/tmp" : "";
  const parameters = { ...schema(name, { [key]: { type: "string" } }),
    required: [name === "exec_command" ? "cmd" : "session_id", key] };
  const inherited = { ...base }; Object.setPrototypeOf(inherited, { [key]: value });
  for (const args of [base, { ...base, [key]: undefined }, inherited]) {
    for (const isPartial of [true, false]) {
      expect(shellSessionSummary({ toolName: name, parameters, args, isPartial })).toBeUndefined();
    }
  }
  expect(summarize(name, { ...base, [key]: value }, undefined, parameters)?.action)
    .toBe(name === "exec_command" ? "Run" : "Check output");
});

it("does not fill missing required inputs from schema defaults", () => {
  for (const name of ["exec_command", "write_stdin"]) {
    const key = name === "exec_command" ? "workdir" : "chars";
    const args = name === "exec_command" ? { cmd: "npm test" } : { session_id: 1 };
    const parameters = { ...schema(name, { [key]: { type: "string", default: name === "exec_command" ? "/tmp" : "" } }),
      required: [name === "exec_command" ? "cmd" : "session_id", key] };
    expect(summarize(name, args, undefined, parameters)).toBeUndefined();
  }
});

it("retains defined empty, zero and false required inputs", () => {
  const parameters = { ...schema("exec_command", { workdir: { type: "string" }, tty: { type: "boolean" }, yield_time_ms: { type: "number" } }),
    required: ["cmd", "workdir", "tty", "yield_time_ms"] };
  expect(summarize("exec_command", { cmd: "npm test", workdir: "", tty: false, yield_time_ms: 0 }, undefined, parameters))
    .toEqual({ action: "Run", command: "npm test" });
  expect(summarize("write_stdin", { session_id: 0, chars: "" }, undefined, { ...schema("write_stdin"), required: ["session_id", "chars"] }))
    .toEqual({ action: "Check output" });
});

it("marks omitted command lines before the whole-script exit code", () => {
  const summary = summarize("exec_command", { cmd: "cd repo\nrm -rf build\nnpm test" },
    { output: "", wall_time_seconds: 1, exit_code: 0 })!;
  expect(joinLine(shellSessionLine(summary, false, "settled"))).toBe("▸ Ran cd repo […] (exit 0)");
});

it.each(["bash", "zsh"] as const)("shares a verified multiline preview between Started and Ran (%s)", shell => {
  const cmd = "set -e\n# setup\nif true; then printf '%s' 'body'; fi\nnpm test";
  const parameters = schema("exec_command", {shell: {type: "string"}});
  const receipt = {chunk_id: "fixture", output: "", wall_time_seconds: 0.3};
  const render = (explicitShell: string | undefined, details: unknown) => {
    const args = {cmd, ...(explicitShell ? {shell: explicitShell} : {})};
    const summary = summarize("exec_command", args, details, parameters)!;
    return joinLine(shellSessionLine(summary, false, "settled", {layout: {width: 60}}));
  };
  expect(render(shell, {...receipt, session_id: 12})).toBe("▸ Started set -e ↵ if […] ↵ npm test");
  expect(render(shell, {...receipt, exit_code: 0})).toBe("▸ Ran set -e ↵ if […] ↵ npm test (exit 0)");
  expect(render(undefined, {...receipt, session_id: 12})).toBe("▸ Started set -e […]");
});

it.each(["\n", "\n\n  \n", "\r\n", "\r\n \t\r\n"])("keeps trailing whitespace out of the omission claim and exit label: %j", suffix => {
  const args = { cmd: "npm test" + suffix };
  const summary = summarize("exec_command", args, { output: "", wall_time_seconds: 1, exit_code: 0 })!;
  expect(joinLine(shellSessionLine(summary, false, "settled"))).toBe("▸ Ran npm test (exit 0)");
  expect(args.cmd).toBe("npm test" + suffix);
});

it.each(["\nnpm test", " \t\nnpm test", "\r\nnpm test"])("refuses an empty first command line: %j", cmd => {
  expect(summarize("exec_command", { cmd })).toBeUndefined();
});

it.each([
  ["conversion and mkaros", { output: "", wall_time_seconds: 0, exit_code: 0 }, 0],
  ["unified-exec", { operation: "write_stdin", status: "exited", running: false, output: "x", wall_time_seconds: 0.2, exit_code: 7, command: "npm test" }, 7],
  ["chensl", { output: "x", wall_time_seconds: 0.2, exit_code: 2, cancelled: true }, 2],
  ["2h2d", { chunkId: "abc", wallTimeSeconds: 0.2, exitCode: -1, fullOutputPath: "/tmp/log" }, -1],
  ["capyup", { tool: "write_stdin", status: "exited", durationMs: 12, output: "", exitCode: 0, sessionId: 73 }, 0],
] as const)("reads only established exit facts from %s receipts", (_provider, details, exit) => {
  expect(summarize("write_stdin", { session_id: 73 }, details)).toEqual({ action: "Check output", exitCode: exit });
});

it.each([undefined, {}, { exit_code: 0 }, { exitCode: 0 },
  { output: "", wall_time_seconds: 0, session_id: 73 },
  { output: "", wall_time_seconds: 0, exit_code: null },
  { output: "", wall_time_seconds: 0, exit_code: NaN },
  { output: "", wall_time_seconds: -1, exit_code: 0 },
  { output: "", wall_time_seconds: 0, exit_code: 0, exitCode: 7 },
  { tool: "write_stdin", status: "running", output: "", durationMs: 0, exitCode: 7 },
])("does not manufacture exit success or merge incompatible receipt interpretations", details => {
  expect(summarize("write_stdin", { session_id: 73 }, details)?.exitCode).toBeUndefined();
});

it("refuses other input channels rather than treating their missing chars as a poll", () => {
  const binary = schema("write_stdin", { chars_b64: { type: "string" }, yield_until: { type: "string" } });
  for (const chars_b64 of ["bHMK", "  ", null, 12]) {
    expect(summarize("write_stdin", { session_id: 1, chars_b64 }, undefined, binary)).toBeUndefined();
  }
  expect(summarize("write_stdin", { session_id: 1, chars_b64: "" }, undefined, binary)?.action).toBe("Check output");
  expect(summarize("write_stdin", { session_id: 1, data: "input" })).toBeUndefined();
  expect(summarize("write_stdin", { session_id: 1 }, undefined, schema("write_stdin", { data: { type: "string", default: "input" } }))).toBeUndefined();
  for (const field of ["chars", "chars_b64"]) {
    const defaults = schema("write_stdin", { [field]: { type: "string", default: "input" } });
    expect(summarize("write_stdin", { session_id: 1 }, undefined, defaults)).toBeUndefined();
  }
});

it("omits exit metadata from partial updates without losing the request", () => {
  expect(shellSessionSummary({ toolName: "exec_command", parameters: schema("exec_command"), args: { cmd: "npm test" },
    result: { details: { output: "", wall_time_seconds: 1, exit_code: 0 } }, isPartial: true })).toEqual({ action: "Run", command: "npm test" });
});

it("refuses unknown names, schema meanings and malformed requests", () => {
  expect(summarize("other", { cmd: "x" })).toBeUndefined();
  expect(shellSessionSummary({ toolName: "exec_command", parameters: undefined, args: { cmd: "x" }, isPartial: false })).toBeUndefined();
  for (const parameters of [{ ...schema("exec_command"), required: [] },
    { ...schema("exec_command"), anyOf: [] }, schema("write_stdin"),
    { type: "object", properties: { cmd: { type: "number" } }, required: ["cmd"] }]) {
    expect(summarize("exec_command", { cmd: "x" }, undefined, parameters)).toBeUndefined();
  }
  for (const args of [{}, { cmd: " " }, { cmd: 1 }, { command: "alias not declared" }]) expect(summarize("exec_command", args)).toBeUndefined();
  for (const args of [{ session_id: "1" }, { session_id: -1 }, { session_id: 1, chars: 2 }]) expect(summarize("write_stdin", args)).toBeUndefined();
  expect(summarize("exec_command", Object.defineProperty({}, "cmd", { get() { throw new Error("getter"); } }))).toBeUndefined();
});

it("keeps opaque commands raw, uncolored, bounded and independent from exit/error status", () => {
  const command = "echo 'quoted' && fish-specific $argv[1]\nsecond command";
  const summary = summarize("exec_command", { cmd: command }, { output: "x", wall_time_seconds: 1, exit_code: 7 })!;
  const parts = shellSessionLine(summary, false, "settled", { intent: "Check tests", layout: { width: 80 } });
  expect(joinLine(parts)).toContain("Ran echo 'quoted' && fish-specific $argv[1]");
  expect(joinLine(parts)).toContain("(exit 7)");
  expect(parts.command).toBeUndefined();
  expect(joinLine(parts)).not.toContain("— error");
  const failed = shellSessionLine(summary, true, "settled");
  expect(failed.accent).toEqual({kind: "failed-summary"});
  expect(joinLine(failed)).not.toContain("— error");
  for (const width of [0, 1, 5, 24]) expect(visibleWidth(targetText({ kind: "opaque-command", command }, {}, width))).toBeLessThanOrEqual(width);
});
