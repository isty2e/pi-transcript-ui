import { expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { CompactShell } from "../src/command-preview.js";
import { shellReport } from "../src/shell-session-summary.js";
import { captureSubmission, deliveredFacts, interpretToolSummary, summaryActivity, type SummaryResult } from "../src/tool-summary.js";
import { addIntentSchema } from "../src/intent.js";
import { displayFor, shellSessionLine } from "./fixtures/tool-display.js";
import { joinLine, runningLine, targetText } from "../src/display.js";

function sessionReport({toolName, parameters, args, result, completeRequest = true, missingShell}: {
  toolName: string; parameters: unknown; args: unknown; completeRequest?: boolean;
  result?: SummaryResult | undefined; missingShell?: CompactShell;
}) {
  const request = captureSubmission({toolName, parameters, request: {args, complete: completeRequest, source: "recorded"}});
  const receipt = result ? deliveredFacts(toolName, result, request.replies).shell : undefined;
  return shellReport(request.facts.shell, receipt, undefined, missingShell);
}

const schema = (name: string, extras: Record<string, unknown> = {}) => ({ type: "object",
  properties: { [name === "exec_command" ? "cmd" : "session_id"]: { type: name === "exec_command" ? "string" : "number" },
    ...(name === "write_stdin" ? {chars: {type: "string"}} : {}), ...extras }, required: [name === "exec_command" ? "cmd" : "session_id"] });
const summarize = (name = "write_stdin", args: unknown = { session_id: 73 }, details?: unknown, parameters: unknown = schema(name)) =>
  sessionReport({ toolName: name, parameters, args, result: { details } });

it.each([
  ["conversion/mkaros", { shell: { type: "string" }, login: { type: "boolean" }, tty: { type: "boolean" }, max_output_tokens: { type: "number" } }, {}],
  ["iamwrm", { on_exit: { type: "string", enum: ["none", "wake"] }, cols: { type: "number" }, rows: { type: "number" } }, { chars_b64: { type: "string" }, yield_until: { type: "string" } }],
  ["chensl/2h2d", { workdir: { type: "string" }, yield_time_ms: { type: "number" }, max_output_tokens: { type: "number" } }, { max_output_tokens: { type: "number" } }],
  ["capyup", { tty: { type: "boolean" }, max_output_bytes: { type: "number" } }, { max_output_bytes: { type: "number" } }],
] as const)("admits the common direct request fields with %s options", (_provider, execExtras, stdinExtras) => {
  expect(summarize("exec_command", { cmd: "npm test" }, undefined, { ...schema("exec_command", execExtras), additionalProperties: false })?.action).toBe("Run");
  expect(summarize("write_stdin", { session_id: 73, chars: "\n" }, undefined, { ...schema("write_stdin", stdinExtras), additionalProperties: false })?.action).toBe("Send input");
});

it("keeps fixed, renamed and strict launchers distinct from unresolved modes when input is absent", () => {
  const string = {type: "string"};
  const options = {workdir: string, tty: {type: "boolean"}, on_exit: {...string, enum: ["none", "wake"]}};
  const parameters = schema("exec_command", options);
  const strict = {...parameters, additionalProperties: false, required: ["cmd", "workdir", "tty", "on_exit", "displaySummary"],
    properties: {...parameters.properties, workdir: {type: ["string", "null"]},
      displaySummary: {description: "[pi-transcript-ui intent]", type: ["string", "null"]}}};
  const missing = (declaration: unknown) => sessionReport({toolName: "terminal", parameters: declaration,
    args: undefined, completeRequest: false, missingShell: "bash"});
  expect(missing(strict)).toEqual({action: "Run", command: null});
  expect(summarize("terminal", {cmd: "pwd", tty: "yes"}, undefined, parameters)?.action).toBe("Run");
  expect(missing(schema("exec_command", {...options, cwd: string}))).toBeUndefined();
  expect(missing(schema("exec_command", {...options, cmd: {type: ["string", "null"]}}))).toBeUndefined();
  expect(missing(schema("exec_command", {...options, dry_run: {type: "boolean", default: true}}))).toBeUndefined();
});

it("uses declared session and command roles independently of the exported name", () => {
  const marker = "[pi-transcript-ui intent]";
  const session = schema("write_stdin", {session_id: {type: "integer"}, terminate: {type: "boolean"},
    displaySummary: {description: marker, anyOf: [{type: "null"}, {type: "string"}]}});
  expect(summarize("terminal", {session_id: 0, terminate: true, displaySummary: null}, undefined, session))
    .toEqual({action: "Request stop"});
  const launch = (shell: string | null) => sessionReport({toolName: "terminal", args: {cmd: "pwd", shell},
    parameters: schema("exec_command", {cmd: {type: "string", description: "Shell command to run"},
      shell: {oneOf: [{type: "null"}, {type: "string"}]}}), missingShell: "bash"});
  expect(launch("/bin/zsh")).toMatchObject({commandSyntax: "zsh"});
  expect(launch(null)).toMatchObject({commandSyntax: "bash"});
  const receipt = {tool: "write_stdin", status: "exited", output: "", exitCode: 7, durationMs: 2};
  const renamed = (tool: string) => summarize("terminal", {session_id: 0}, {...receipt, tool}, session);
  expect(renamed(receipt.tool)?.exitCode).toBe(7);
  expect(renamed("exec_command")?.exitCode).toBeUndefined();
  const marked = {anyOf: [{type: "string", description: marker}, {type: "null"}]};
  expect(summarize("terminal", {session_id: 0, displaySummary: null}, undefined,
    {...session, properties: {...session.properties, displaySummary: marked}})?.action).toBe("Check output");
  expect(summarize("diagnostic", {cmd: "pwd"}, undefined, schema("exec_command"))).toBeUndefined();
  expect(summarize("exec_command", {cmd: "pwd", session_id: 0}, undefined,
    {...session, required: ["cmd", "session_id"], properties: {...session.properties, cmd: {type: "string"}}})).toBeUndefined();
});

it("projects common requests without assuming shell language or process lifetime", () => {
  expect(summarize("exec_command", { cmd: "npm test", shell: "/bin/fish" })).toEqual({ action: "Run", command: "npm test" });
  for (const chars of [undefined, ""]) expect(summarize("write_stdin", { session_id: 1, chars })).toEqual({ action: "Check output" });
  for (const chars of ["\n", " ", "\u0003", "help\n", "\\x03"]) expect(summarize("write_stdin", { session_id: 1, chars })).toEqual({ action: "Send input" });
});

it("keeps a launch when an unused option has alternatives, without guessing the command or shell type", () => {
  const choice = {anyOf: [{type: "string"}, {type: "boolean"}]};
  const args = {cmd: "npm test", shell: "zsh"};
  const launch = (fields: Record<string, unknown>) => summarize("exec_command", args, undefined, schema("exec_command", fields));
  expect(launch({shell: {type: "string"}, future: choice})).toMatchObject({action: "Run", commandSyntax: "zsh"});
  expect(launch({cmd: choice})).toBeUndefined();
  expect(launch({shell: choice})).toEqual({action: "Run", command: "npm test"});
});

it("distinguishes an unused declaration, an explicit mode and conflicting input", () => {
  const parameters = schema("write_stdin", {
    terminate: {type: "boolean", default: false}, yield_time_ms: {type: "number"}, yield_until: {type: "string", format: "date-time"},
    max_output_tokens: {type: "number"}, extra: {anyOf: [{type: "boolean"}, {type: "string"}]},
  });
  const action = (input: Record<string, unknown>) =>
    summarize("write_stdin", {session_id: 7, ...input}, {termination: "already-exited"}, parameters)?.action;
  expect(action({})).toBe("Check output");
  expect(action({chars: "", terminate: false, yield_time_ms: 0})).toBe("Check output");
  expect(action({chars: " ", terminate: false})).toBe("Send input");
  expect(action({terminate: true})).toBe("Request stop");
  const yield_until = "2026-03-21T12:00:00Z";
  expect(action({yield_until})).toBe("Check output");
  for (const other of [{chars: ""}, {yield_time_ms: 0}, {max_output_tokens: 1}, {extra: false}]) {
    expect(action({terminate: true, ...other})).toBe("Use shell session");
  }
  for (const input of [{extra: false}, {terminate: "false"}, {yield_time_ms: "0"}, {unknown: "x"},
    {yield_time_ms: -1}, {yield_until: "2026-02-29T12:00:00Z"}, {yield_until, chars: "x"}, {yield_until, yield_time_ms: 0}, {yield_until: "tomorrow"}]) {
    expect(action(input)).toBe("Use shell session");
  }
});

it("separates the requested action from whether a provider accepts it", () => {
  const fields = {chars: {type: ["string", "null"]}, terminate: {anyOf: [{type: "boolean"}, {type: "null"}]},
    yield_time_ms: {type: ["number", "null"]}};
  const parameters = {...schema("write_stdin", fields), required: ["session_id", ...Object.keys(fields)]};
  const action = (args: unknown) => summarize("write_stdin", args, undefined, parameters)?.action;
  const poll = {session_id: 7, chars: null, terminate: null, yield_time_ms: null};
  expect(action(poll)).toBe("Check output");
  expect(action({...poll, chars: " "})).toBe("Send input");
  const stop = {...poll, terminate: true};
  expect(action(stop)).toBe("Request stop");
  const strict = schema("write_stdin", {...fields, terminate: {...fields.terminate, description: "Omit other options."}});
  expect(summarize("write_stdin", stop, undefined, strict)).toEqual({action: "Request stop"});
  const optional = schema("write_stdin", {terminate: {type: "boolean", description: "No other options."}});
  expect(summarize("write_stdin", {session_id: 7, chars: null, terminate: true}, undefined, optional)?.action).toBe("Request stop");
  expect(action({...stop, chars: ""})).toBe("Use shell session");
  expect(action({...stop, yield_time_ms: 0})).toBe("Use shell session");
  expect(action({...poll, future: null})).toBe("Use shell session");
  expect(action({session_id: 7})).toBeUndefined();
  const exited = {session_id: null, exit_code: 7, output: "", wall_time_seconds: 1};
  expect(summarize("write_stdin", {session_id: 7, terminate: true}, exited, schema("write_stdin", fields)))
    .toEqual({action: "Request stop", exitCode: 7});
});

it("excludes only marked display metadata from a stop request", () => {
  const args = {session_id: 7, terminate: true, displaySummary: null};
  const parameters = schema("write_stdin", {terminate: {type: "boolean"}});
  const marked = addIntentSchema(parameters, {enabled: true, language: "en", maxLength: 64}, true);
  expect(sessionReport({toolName: "write_stdin", args, parameters: marked})?.action).toBe("Request stop");
  expect(summarize("write_stdin", {...args, displaySummary: "input"}, undefined,
    schema("write_stdin", {terminate: {type: "boolean"}, displaySummary: {type: "string"}}))?.action).toBe("Use shell session");
});

it("does not infer a mode from an unobserved alternative, a default or an undeclared flag", () => {
  const args = {session_id: 7};
  const parameters = schema("write_stdin", {terminate: {type: "boolean", default: true}});
  expect(summarize("write_stdin", args, undefined, parameters)?.action).toBe("Use shell session");
  expect(summarize("write_stdin", {...args, terminate: true})?.action).toBe("Use shell session");
  for (const extra of [
    {data: {type: "string"}}, {stdin: {type: ["string", "null"]}}, {input: {$ref: "#/$defs/text"}},
    {sessionId: {type: "integer"}}, {sessionId: {$ref: "#/$defs/id"}},
    {chars_b64: {$ref: "#/$defs/bytes"}}, {binary: {type: "string"}},
    {chars: {type: "string", contentEncoding: "base64"}},
    {chars_b64: {type: "string", contentEncoding: "utf-8"}},
  ]) {
    expect(summarize("write_stdin", args, undefined, schema("write_stdin", extra))?.action).toBe("Use shell session");
  }
  expect(summarize("write_stdin", args, undefined, {...parameters, required: ["session_id", "terminate"]})).toBeUndefined();
  for (const partial of [{chars: ""}, {chars: "x"}, {terminate: true}]) {
    expect(sessionReport({toolName: "write_stdin", parameters, args: {...args, ...partial},
      completeRequest: false})?.action).toBe("Use shell session");
  }
});

it("uses command and input roles rather than help text", () => {
  const cmd = {type: "string", description: "Shell command to run."};
  const launch = (fields: Record<string, unknown>) => summarize("lookup", {cmd: "pwd"}, undefined, schema("exec_command", fields));
  expect(launch({cmd})).toBeUndefined();
  expect(launch({cmd, tty: {anyOf: [{type: "boolean"}, {type: "string"}]}})).toBeUndefined();
  expect(launch({tty: {type: "boolean"}})).toEqual({action: "Run", command: "pwd"});
  expect(launch({cmd: {...cmd, enum: ["pwd"]}, tty: {type: "boolean"}})).toBeUndefined();

  const parameters = schema("write_stdin", {
    chars: {type: "string", description: "Base64 is not supported."},
    alternate: {type: "string", description: "Send input to the process."},
  });
  const action = (input: Record<string, unknown>) => summarize("terminal", {session_id: 7, ...input}, undefined, parameters)?.action;
  expect(action({})).toBe("Check output");
  expect(action({chars: "AA=="})).toBe("Send input");
  expect(action({alternate: "AA=="})).toBe("Use shell session");
});

it("distinguishes a non-selecting option error from an ambiguous launch", () => {
  const fields = {cmd: {type: "string"}, tty: {type: "boolean"}};
  const launch = (options: Record<string, unknown>, args = {}, name = "terminal") =>
    summarize(name, {cmd: "pwd", ...args}, undefined, schema("exec_command", {...fields, ...options}));
  expect(launch({future: {type: "boolean"}}, {tty: false})?.action).toBe("Run");
  for (const name of ["terminal", "exec_command"]) expect(launch({}, {tty: "yes"}, name)).toEqual({action: "Run", command: "pwd"});
  expect(launch({pty: fields.tty})).toBeUndefined();
  expect(launch({pty: {type: "null"}})?.action).toBe("Run");
  expect(launch({pty: fields.tty, cwd: fields.cmd}, {tty: false})).toBeUndefined();
  const deadline = {timeout_ms: {type: "number"}};
  expect(launch(deadline, {timeout_ms: 20, timeout: 1})?.action).toBe("Run");
  expect(launch(deadline, {timeout: -1})?.action).toBe("Run");
  expect(launch({command: fields.cmd})).toBeUndefined();
  expect(launch({mode: {type: "string", default: "inspect"}})).toBeUndefined();
  expect(launch({}, {mode: "inspect"})?.action).toBe("Run");
  expect(launch({mode: {type: "string"}}, {mode: "inspect"})).toBeUndefined();
});

it("only counts plausible competing roles, including through nested schema alternatives", () => {
  const either = {oneOf: [{$ref: "#/$defs/other"}, {type: "null"}]};
  const action = (key: string, field: unknown) =>
    summarize("terminal", {session_id: 7}, undefined, schema("write_stdin", {[key]: field}))?.action;
  for (const key of ["sessionId", "data", "chars_b64"]) {
    expect(action(key, either)).toBe("Use shell session");
    expect(action(key, {allOf: [either, {type: "null"}]})).toBe("Check output");
    expect(action(key, {anyOf: [either, {type: "null"}]})).toBe("Use shell session");
    expect(action(key, {...either, enum: [null]})).toBe("Check output");
  }
});

it("checks whole control values and distinguishes explicit overrides from inactive defaults", () => {
  const field = {anyOf: [{type: "boolean", default: true}, {type: "null"}]};
  const action = (fields: Record<string, unknown>, args = {}) =>
    summarize("terminal", {session_id: 7, ...args}, undefined, schema("write_stdin", fields))?.action;
  expect(action({terminate: field})).toBe("Use shell session");
  expect(action({terminate: field}, {terminate: null})).toBe("Use shell session");
  expect(action({terminate: field}, {terminate: false})).toBe("Check output");
  expect(action({terminate: field}, {terminate: true})).toBe("Request stop");
  expect(action({terminate: {...field, const: false}}, {terminate: true})).toBe("Use shell session");
  expect(action({terminate: {oneOf: [{type: "boolean"}, {const: true}]}}, {terminate: true})).toBe("Use shell session");
  expect(action({session_id: {type: "number", enum: [8]}})).toBe("Use shell session");
  expect(action({yield_time_ms: {type: "integer", maximum: 100}}, {yield_time_ms: 101})).toBe("Use shell session");
  expect(action({future: {anyOf: [{type: "number", default: 0}, {type: "null"}]}})).toBe("Use shell session");
  let hidden: unknown = {type: "boolean", default: true};
  for (let i = 0; i < 8; i++) hidden = {anyOf: [hidden, {type: "null"}]};
  expect(action({future: hidden})).toBe("Use shell session");
  expect(action({yield_time_ms: {type: "integer", maximum: "100"}}, {yield_time_ms: 101})).toBe("Use shell session");
});

it("recognizes a declared session alias and distinguishes absent bytes from a binary submission", () => {
  const parameters = {type: "object", required: ["sessionId"], properties: {
    sessionId: {type: "integer"}, binary: {anyOf: [{type: "string", contentEncoding: "base64"}, {type: "null"}]},
  }};
  const check = (binary: string | null, session_id = 7) =>
    summarize("terminal", {sessionId: 7, binary}, {output: "reply", session_id}, parameters);
  expect(check(null)).toEqual({action: "Check output", outputReceived: true});
  expect(check("", 8)).toEqual({action: "Check output"});
  expect(check("QQ==")).toEqual({action: "Use shell session"});
});

it("does not treat missing truncated stdin alternatives as an empty polling request", () => {
  const partial = (args: unknown, parameters: unknown = schema("write_stdin")) => sessionReport({
    toolName: "write_stdin", parameters, args, result: undefined, completeRequest: false,
  });
  expect(partial({session_id: 1})).toEqual({action: "Use shell session"});
  expect(partial({session_id: 1, chars: ""})?.action).toBe("Check output");
  expect(partial({session_id: 1, chars: "\n"})?.action).toBe("Send input");
  expect(partial({session_id: 1, chars: ""}, schema("write_stdin", {chars_b64: {type: "string"}}))).toEqual({action: "Use shell session"});
  expect(partial({session_id: 1, chars: "", chars_b64: ""}, schema("write_stdin", {chars_b64: {type: "string"}}))?.action).toBe("Check output");
  const timed = schema("write_stdin", {yield_until: {type: "string"}, yield_time_ms: {type: "number"}});
  expect(partial({session_id: 1, chars: "text"}, timed)?.action).toBe("Use shell session");
  expect(partial({session_id: 1, chars: "", yield_until: "2026-03-21T12:00:00Z"}, timed)?.action).toBe("Use shell session");
});

it("does not read an action from prototype fields outside the submitted request", () => {
  const parameters = schema("write_stdin", {terminate: {type: "boolean"}});
  const args = Object.assign(Object.create({terminate: true}), {session_id: 1, chars: "text"});
  expect(summarize("write_stdin", args, undefined, parameters)?.action).toBe("Send input");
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
    const summary = sessionReport({ toolName: "exec_command", parameters, args,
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
    const summary = sessionReport({ toolName: "exec_command", args: { cmd: chain, shell },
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
  const enumerable = {cmd: chain, get shell() { reads++; return "/bin/bash"; }};
  for (const args of [inherited, accessor, enumerable]) {
    const summary = sessionReport({ toolName: "exec_command", parameters, args, missingShell: "zsh" })!;
    expect(shellSessionLine(summary, false, "running")).toEqual(rawExecLine(chain));
  }
  expect(reads).toBe(0);

  const undeclared = schema("exec_command");
  Object.setPrototypeOf(undeclared.properties, { shell: { type: "string" } });
  const summary = summarize("exec_command", { cmd: chain, shell: "/bin/bash" }, undefined, undeclared)!;
  expect(shellSessionLine(summary, false, "running")).toEqual(rawExecLine(chain));
});

it.each(["exec_command", "write_stdin"])("distinguishes required launch options from missing %s mode evidence", name => {
  const key = name === "exec_command" ? "workdir" : "chars";
  const base = name === "exec_command" ? { cmd: "npm test" } : { session_id: 1 };
  const value = name === "exec_command" ? "/tmp" : "";
  const parameters = { ...schema(name, { [key]: { type: "string" } }),
    required: [name === "exec_command" ? "cmd" : "session_id", key] };
  const inherited = { ...base }; Object.setPrototypeOf(inherited, { [key]: value });
  for (const args of [base, { ...base, [key]: undefined }, inherited]) {
    for (const phase of ["running", "settled"] as const) {
      const call = interpretToolSummary({toolName: name, parameters, request: {args, complete: true, source: "recorded"},
        result: undefined, lifecycle: {kind: "native", phase}});
      expect(summaryActivity(call)).toBe(name === "exec_command" ? "Run" : undefined);
      expect(!!call.shell).toBe(name === "exec_command");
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
    expect(summarize(name, args, undefined, parameters)).toEqual(name === "exec_command" ? {action: "Run", command: "npm test"} : undefined);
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

it.each(["\nnpm test", " \t\nnpm test", "\r\nnpm test"])("marks later source after a blank first line: %j", cmd => {
  const summary = summarize("exec_command", { cmd })!;
  expect(summary.command).toBe(cmd);
  expect(joinLine(shellSessionLine(summary, false, "settled"))).toBe("▸ Ran […]");
});

it.each([
  ["conversion and mkaros", { output: "", wall_time_seconds: 0, exit_code: 0 }, 0],
  ["unified-exec", { operation: "write_stdin", status: "exited", running: false, output: "x", wall_time_seconds: 0.2, exit_code: 7, command: "npm test" }, 7],
  ["chensl", { output: "x", wall_time_seconds: 0.2, exit_code: 2, cancelled: true }, 2],
  ["2h2d", { chunkId: "abc", wallTimeSeconds: 0.2, exitCode: -1, fullOutputPath: "/tmp/log" }, -1],
  ["capyup", { tool: "write_stdin", status: "exited", durationMs: 12, output: "", exitCode: 0, sessionId: 73 }, 0],
] as const)("reads only established exit facts from %s receipts", (_provider, details, exit) => {
  expect(summarize("write_stdin", { session_id: 73 }, details)).toMatchObject({ action: "Check output", exitCode: exit });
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

it("withholds both exit and output when any reported session conflicts with the request", () => {
  const details = {tool: "write_stdin", status: "exited", durationMs: 12, exitCode: 7, output: "late"};
  for (const conflict of [{sessionId: 42}, {session_id: 42, sessionId: 73}, {session_id: 73, sessionId: "73"}]) {
    const result = {...details, ...conflict};
    expect(summarize("write_stdin", {session_id: 73}, result)).toEqual({action: "Check output"});
    expect(summarize("write_stdin", {session_id: 73, chars: "x"}, result)).toEqual({action: "Send input"});
  }
});

it("allows null terminal identifiers but never uses inconsistent launch or session receipts", () => {
  for (const sessionId of [null, 73, 42]) {
    const result = {output: "ok", wall_time_seconds: 1, exit_code: 0, session_id: 73, sessionId};
    const exit = sessionId === 42 ? undefined : 0;
    expect(summarize("exec_command", {cmd: "true"}, result)?.exitCode).toBe(exit);
    expect(summarize("write_stdin", {session_id: 73}, result)?.exitCode).toBe(exit);
  }
});

it("compares concrete reports before reducing a poll to an output claim", () => {
  const empty = {session_id: 0, output: "", wall_time_seconds: 1, exit_code: 0};
  const check = (a: unknown, b: unknown, facts: object) => {
    for (const result of [{details: a, structuredContent: b}, {details: b, structuredContent: a}]) {
      expect(sessionReport({toolName: "write_stdin", parameters: schema("write_stdin"), args: {session_id: 0},
        result})).toEqual({action: "Check output", ...facts});
    }
  };
  check({output: " "}, {session_id: null, output: null}, {outputReceived: true});
  check(empty, {sessionId: 0, output: ""}, {outputReceived: false, exitCode: 0});
  check(empty, {output: "new"}, {exitCode: 0});
  check({output: "a"}, {output: "b"}, {});
  check(empty, {output: 0}, {exitCode: 0});
  check(empty, {sessionId: 1}, {});
  check(empty, {session_id: "0"}, {});
  check(empty, "not a session report", {outputReceived: false, exitCode: 0});
  check({...empty, trace_truncated: true}, undefined, {outputReceived: false, exitCode: 0});
  const foreign = {sessionId: 1, failureMessage: "foreign"};
  check(empty, foreign, {});
  check({failure_message: "local"}, foreign, {failed: true});
  check({...empty, failure_message: "local"}, foreign, {failed: true});
  check(empty, {...foreign, session_id: 0}, {});
  check(empty, {exitCode: 1}, {outputReceived: false});
  check(empty, {state: "running"}, {outputReceived: false});
  check({...empty, signal: "INT"}, {signal: "TERM"}, {outputReceived: false});
  check({output: "", wall_time_seconds: 1}, {exit_code: 0}, {outputReceived: false});
});

it("uses one observation of the receipt for attribution, output and exit even across aliases", () => {
  const reads = new Map<string, number>();
  const details = new Proxy({session_id: 3, wall_time_seconds: 1, output: "x", exit_code: 0}, {
    get(target, key, receiver) {
      if (typeof key === "string") reads.set(key, (reads.get(key) ?? 0) + 1);
      return Reflect.get(target, key, receiver);
    },
  });
  expect(sessionReport({toolName: "write_stdin", parameters: schema("write_stdin"), args: {session_id: 3},
    result: {details, structuredContent: details}})).toEqual({action: "Check output", outputReceived: true, exitCode: 0});
  expect(Math.max(...reads.values())).toBe(1);
});

it("does not infer a continuing launch across conflicting reports", () => {
  const started = {chunk_id: "a", output: "", wall_time_seconds: 1, session_id: 4};
  const launch = (details: unknown) => sessionReport({toolName: "exec_command",
    parameters: schema("exec_command"), args: {cmd: "pwd"}, result: {details, structuredContent: started}});
  expect(launch(undefined)).toMatchObject({action: "Run", continuing: true});
  expect(launch({failureMessage: "rejected", sessionId: 7})).toEqual({action: "Run", command: "pwd"});
  for (const contrary of [{sessionId: 7}, {running: false}, {exitCode: 0}, {signal: "TERM"}, {state: "stopped"}, {status: "failed"}]) {
    expect(launch(contrary)).toEqual({action: "Run", command: "pwd"});
  }
});

it("distinguishes empty, absent and mismatched poll output from send and failure", () => {
  const poll = (details: unknown, failed = false, chars = "") =>
    joinLine(shellSessionLine(summarize("write_stdin", {session_id: 73, chars}, details)!, failed, "settled"));
  expect(poll({output: "", wall_time_seconds: 1, exit_code: 0})).toBe("▸ No new output (exit 0)");
  expect(poll({output: " ", session_id: 73})).toBe("▸ Received output");
  expect(poll({output: "", session_id: 42})).toBe("▸ Checked output");
  expect(poll({})).toBe("▸ Checked output");
  expect(poll({output: "failure"}, true)).not.toContain("Received output");
  expect(poll({output: ""}, false, " ")).toBe("▸ Sent input");
});

it("refuses other input channels rather than treating their missing chars as a poll", () => {
  const binary = schema("write_stdin", { chars_b64: { type: "string" }, yield_until: { type: "string" } });
  for (const chars_b64 of ["bHMK", 12]) {
    expect(summarize("write_stdin", { session_id: 1, chars_b64 }, undefined, binary)).toEqual({action: "Use shell session"});
  }
  for (const chars_b64 of ["", "  ", null]) {
    expect(summarize("write_stdin", { session_id: 1, chars_b64 }, undefined, binary)?.action).toBe("Check output");
  }
  expect(summarize("write_stdin", { session_id: 1, data: "input" })).toEqual({action: "Use shell session"});
  expect(summarize("write_stdin", { session_id: 1 }, undefined, schema("write_stdin", { data: { type: "string", default: "input" } }))).toEqual({action: "Use shell session"});
  for (const field of ["chars", "chars_b64"]) {
    const defaults = schema("write_stdin", { [field]: { type: "string", default: "input" } });
    expect(summarize("write_stdin", { session_id: 1 }, undefined, defaults)).toEqual({action: "Use shell session"});
  }
});

it("omits exit metadata from partial updates without losing the request", () => {
  const details = {output: "", wall_time_seconds: 1, exit_code: 0};
  for (const phase of ["running", "settled"] as const) {
    const call = interpretToolSummary({toolName: "exec_command", parameters: schema("exec_command"),
      request: {args: {cmd: "npm test"}, complete: true, source: "recorded"},
      result: {details, isError: false}, lifecycle: {kind: "native", phase}});
    expect(call).toMatchObject({operation: "run", target: {command: "npm test"},
      shell: {exitCode: phase === "settled" ? 0 : undefined}});
  }
});

it("refuses unknown names, schema meanings and malformed requests", () => {
  expect(summarize("other", { cmd: "x" })).toBeUndefined();
  expect(sessionReport({ toolName: "exec_command", parameters: undefined, args: { cmd: "x" } })).toMatchObject({action: "Run", command: "x"});
  for (const parameters of [{ ...schema("exec_command"), required: [] },
    { ...schema("exec_command"), anyOf: [] }, schema("write_stdin"),
    { type: "object", properties: { cmd: { type: "number" } }, required: ["cmd"] }]) {
    expect(summarize("exec_command", { cmd: "x" }, undefined, parameters)).toBeUndefined();
  }
  expect(summarize("exec_command", { command: "alias not declared" })).toEqual({action: "Run", command: null});
  for (const args of [{ session_id: "1" }, { session_id: -1 }]) expect(summarize("write_stdin", args)).toBeUndefined();
  expect(summarize("write_stdin", {session_id: 1, chars: 2})).toEqual({action: "Use shell session"});
  expect(summarize("exec_command", Object.defineProperty({}, "cmd", { get() { throw new Error("getter"); } }))).toEqual({action: "Run", command: null});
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

it("distinguishes structured media and format constraints from free strings", () => {
  const string = {type: "string"};
  for (const annotation of [{format: "byte"}, {contentMediaType: "application/sql"}]) {
    const encoded = {anyOf: [{...string, ...annotation}, {type: "null"}]};
    expect(summarize("exec_command", {cmd: "SELECT 1"}, undefined, schema("exec_command", {cmd: encoded}))).toBeUndefined();
    expect(summarize("write_stdin", {session_id: 7, chars: "QQ=="}, undefined,
      schema("write_stdin", {chars: encoded}))?.action).toBe("Use shell session");
    const displaySummary = {...string, ...annotation, description: "[pi-transcript-ui intent] note"};
    expect(summarize("write_stdin", {session_id: 7, displaySummary: "QQ=="}, undefined,
      schema("write_stdin", {displaySummary}))?.action).toBe("Use shell session");
  }
  expect(summarize("terminal", {session_id: 7, chars: "typed"}, undefined,
    schema("write_stdin", {chars: {...string, contentMediaType: "text/plain"}}))?.action).toBe("Send input");
});

it("does not grant a request mode via omitted defaults in references or conditionals", () => {
  const ref = {$ref: "#/$defs/flag"};
  for (const kind of ["write_stdin", "exec_command"]) {
    const args = kind === "write_stdin" ? {session_id: 7} : {cmd: "pwd"};
    const action = (future: unknown, flag: unknown) => summarize(kind, args, undefined,
      {...schema(kind, {future}), $defs: {flag}})?.action;
    const blocked = kind === "write_stdin" ? "Use shell session" : undefined;
    expect(action(ref, {type: "boolean"})).toBe(kind === "write_stdin" ? "Check output" : "Run");
    expect(action(ref, {type: "boolean", default: true})).toBe(blocked);
    expect(action({$ref: "#/$defs/flag/properties/mode"}, {properties: {mode: {default: true}}})).toBe(blocked);
    expect(action({$ref: kind === "write_stdin" ? "#/properties/chars" : "#/properties/cmd"}, {})).toBe(kind === "write_stdin" ? "Check output" : "Run");
    for (const opaque of [{$ref: "#/$defs/missing"}, {$ref: "https://example.org/mode"},
      {$dynamicRef: "#flag"}, {dependentSchemas: {mode: {default: true}}}]) {
      expect(action(opaque, {})).toBe(blocked);
    }
    expect(action(ref, ref)).toBe(blocked);
    expect(action({if: {const: 1}, then: {default: true}}, {})).toBe(blocked);
    expect(action({if: {const: 1}, else: ref}, {default: true})).toBe(blocked);
  }
});

it("keeps required interpreter evidence separate from optional preview syntax", () => {
  const cmd = "repeat 2 pwd";
  const launch = (shell: unknown, input: Record<string, unknown>, required = ["cmd"]) =>
    sessionReport({toolName: "exec_command", args: {cmd, ...input}, missingShell: "bash",
      parameters: {...schema("exec_command", {shell}), required}});
  const interpreter = {type: "string"};
  for (const choice of [{const: "/bin/fish"}, {enum: ["pwsh"]}, {enum: ["/bin/zsh"]}]) {
    expect(launch({...interpreter, ...choice}, {})).toEqual({action: "Run", command: cmd});
  }

  const path = {...interpreter, minLength: 5};
  expect(launch(path, {})).toEqual({action: "Run", command: cmd});
  expect(launch(path, {shell: "/bin/bash"})).toMatchObject({commandSyntax: "bash"});

  const choices = {...interpreter, enum: ["/bin/bash", "/bin/zsh"]};
  expect(launch(choices, {})).toMatchObject({commandSyntax: "bash"});
  expect(launch(choices, {shell: "/bin/zsh"})).toMatchObject({commandSyntax: "zsh"});
  const withDefault = {anyOf: [{...interpreter, default: "fish"}, {type: "null"}]};
  for (const input of [{}, {shell: null}]) expect(launch(withDefault, input)).toEqual({action: "Run", command: cmd});
  expect(launch(withDefault, {shell: "zsh"})).toMatchObject({commandSyntax: "zsh"});
  for (const shell of [null, 123]) expect(launch(interpreter, {shell}, ["cmd", "shell"])).toEqual({action: "Run", command: cmd});
  expect(launch({...interpreter, type: ["string", "null"]}, {shell: null}, ["cmd", "shell"])).toMatchObject({commandSyntax: "bash"});
});
