import { expect, it } from "vitest";
import { createReadTool, createWriteTool, createEditTool } from "@earendil-works/pi-coding-agent";
import { createNativeSummaryReader, describeToolSchema, interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";
import { addIntentSchema } from "../src/intent.js";
import { argumentPreview } from "../src/codemode/argument-preview.js";
import { fileReadFor } from "../src/read-body.js";
import { fileMutationFor } from "../src/file-mutation.js";
import { joinLine } from "../src/display.js";
import { resolveAppearance, type AppearancePreset } from "../src/transcript-appearance.js";
import { styleLine } from "../src/summary-style.js";

type Input = Parameters<typeof interpretToolSummary>[0];
const schemas = {read: createReadTool("/tmp").parameters, write: createWriteTool("/tmp").parameters, edit: createEditTool("/tmp").parameters};
function summarize(toolName: keyof typeof schemas, args: unknown, change: Partial<Input> = {}) {
  const parameters = schemas[toolName], mutation = fileMutationFor(parameters), read = fileReadFor(parameters);
  return interpretToolSummary({toolName, request: {args, complete: true, source: "recorded"}, result: undefined,
    lifecycle: {kind: "activity", status: "ok", parentFinal: true}, parameters,
    capabilities: {mutation, read, patch: undefined}, ...change});
}
const line = (summary: ReturnType<typeof summarize>) => joinLine(toolSummaryLine(summary));

const styled = (summary: ReturnType<typeof summarize>, toolRowStyle: AppearancePreset = "claude") => styleLine({
  bold: text => text,
  fg: (kind, text) => `<${kind}>${text}</${kind}>`,
}, toolSummaryLine(summary, {layout: {toolRow: {...resolveAppearance({toolRowStyle}).toolRows, expanded: false}}}));

it("marks reported individual success, not an unfinished or aggregate Code outcome", () => {
  const path = {path: "src/main.ts"};
  expect(styled(summarize("read", path, {lifecycle: {kind: "native", phase: "settled"}, result: {isError: false}})))
    .toContain("<success>⏺</success> Read(src/main.ts)");
  expect(styled(summarize("read", path))).toContain("<success>⏺</success> Read(src/main.ts)");
  expect(styled(summarize("read", path, {lifecycle: {kind: "native", phase: "settled"}}))).not.toContain("<success>");
  for (const status of ["running", "cancelled"] as const) {
    const row = styled(summarize("read", path, {lifecycle: {kind: "activity", status, parentFinal: true}}));
    expect(row).not.toContain("<success>");
    expect(row).toBe("<thinkingText>⏺</thinkingText> Read(src/main.ts)");
  }

  const code = summarize("read", {}, {
    toolName: "codemode", result: {isError: false}, lifecycle: {kind: "native", phase: "settled"},
    code: {identified: true, activity: {phase: "settled", calls: undefined, incomplete: true}, outcome: {isError: false, durationMs: undefined}},
  });
  expect(styled(code)).toBe("⏺ Code");
});

it.each([
  {style: "codex", marker: "•", action: "Ran git status"},
  {style: "claude", marker: "⏺", action: "exec_command(git status)"},
] as const)("$style keeps shell transport success separate from an evidenced zero exit", ({style, marker, action}) => {
  const parameters = {type: "object", properties: {cmd: {type: "string"}}, required: ["cmd"]};
  const render = (exitCode: number | undefined, recognized = true, isError = false) => styled(summarize("read", {cmd: "git status"}, {
    toolName: "exec_command", lifecycle: {kind: "native", phase: "settled"},
    capabilities: {read: undefined, mutation: undefined, patch: undefined}, parameters: recognized ? parameters : undefined,
    result: {details: {chunkId: "fixture", wallTimeSeconds: 0.1, exitCode}, isError},
  }), style);

  expect(render(0)).toBe(`<success>${marker}</success> ${action} (exit 0)`);
  expect(render(7)).toBe(`${marker} ${action} (exit 7)`);
  expect(render(undefined)).toBe(`${marker} ${action}`);
  expect(render(0, false)).not.toMatch(/<success>|<error>/);
  const failure = render(0, true, true);
  expect(failure).toContain(`<error>${marker}</error>`);
  expect(failure.replace(/<\/?error>/g, "")).toBe(`${marker} ${action} (exit 0)`);
});

it("names the session action in Call format without revealing input, or claiming an exit", () => {
  const parameters = {type: "object", required: ["session_id"], properties: {
    session_id: {type: "number"}, chars: {type: "string"}, terminate: {type: "boolean"},
  }};
  const card = (input: Record<string, unknown>, isError = false) => styled(summarize("read", {session_id: 8751, ...input}, {
    toolName: "write_stdin", parameters, result: {isError, details: {termination: "requested"}},
    capabilities: {read: undefined, mutation: undefined},
  }));
  const invalid = summarize("read", {session_id: "invalid"}, {toolName: "terminal_control", parameters,
    result: {isError: false}, capabilities: {read: undefined, mutation: undefined}});
  expect(styled(invalid)).not.toContain("<success>");
  expect(card({})).toBe("⏺ write_stdin(check output)");
  expect(card({chars: "private"})).toBe("⏺ write_stdin(send input)");
  expect(card({terminate: true})).toBe("⏺ write_stdin(request stop)");
  const failed = card({terminate: true}, true);
  expect(failed).toContain("<error>");
  expect(failed.replace(/<\/?error>/g, "")).toBe("⏺ write_stdin(request stop)");
});

it("keeps stdin arguments out of generic Code captions even without usable evidence", () => {
  const preview = '{"session_id":8452,"chars":"private input","future":false}';
  const schema = {type: "object", properties: {session_id: {type: "number"}, chars: {type: "string"}}, required: ["session_id"]};
  for (const parameters of [schema, undefined]) {
    const summary = summarize("read", {}, {toolName: "write_stdin", parameters, preview, request: argumentPreview(preview),
      capabilities: {read: undefined, mutation: undefined}});
    expect(line(summary)).toBe("▸ write_stdin");
    expect(summary.activity).toBeUndefined();
  }
});

const launcher = {
  toolName: "exec_command", parameters: {type: "object", required: ["cmd"], properties: {cmd: {type: "string"}}},
  capabilities: {read: undefined, mutation: undefined},
};
const launch = (request: Input["request"], change: Partial<Input> = {}) =>
  summarize("read", undefined, {...launcher, request, ...change});

it("does not let an unidentified Code report supply a verb or a verdict", () => {
  const row = launch(undefined, {toolName: "codemode", parameters: undefined,
    lifecycle: {kind: "native", phase: "settled"},
    code: {identified: false, activity: {phase: "settled", calls: undefined}, outcome: {isError: false, durationMs: 10}}});
  expect(row).toMatchObject({operation: "unknown", status: "unknown", code: undefined});
  expect(line(row)).toBe("▸ codemode");
});

it("keeps launch identity, the actual value and the fitted preview independent", () => {
  for (const cmd of [undefined, null, 123, ""]) {
    const row = launch({args: {cmd}, complete: true, source: "recorded"});
    expect(row.shell).toEqual({action: "Run", command: cmd === "" ? "" : null});
    expect(line(row)).toBe("▸ Ran command");
    expect(styled(row)).toBe("⏺ exec_command");
  }

  const args = {cmd: "echo half"};
  expect(launch({args, complete: false, source: "live"}).shell).toEqual({action: "Run", command: null});
  expect(line(launch(argumentPreview('{"cmd":"echo half","shell":...')))).toBe("▸ Ran echo half");

  const multiline = launch({args: {cmd: "\npwd"}, complete: true, source: "recorded"}, {missingShell: "bash"});
  const render = (commandPreview: "compact" | "raw", width: number, toolRowStyle: AppearancePreset = "pi") =>
    joinLine(toolSummaryLine(multiline, {layout: {limits: {commandPreview}, width,
      toolRow: {...resolveAppearance({toolRowStyle}).toolRows, expanded: false}}}));
  for (const mode of ["raw", "compact"] as const) {
    expect(render(mode, 5)).toBe("▸ Ran");
    expect(render(mode, 14, "claude")).toBe("⏺ exec_command");
  }
  expect(render("raw", 80)).toBe("▸ Ran […]");
  expect(render("compact", 80)).toBe("▸ Ran pwd");
});

it.each([["exec_command", "cmd"], ["bash", "command"], ["powershell", "command"]])(
  "does not resolve an open %s mode from a missing or partial request", (toolName, field) => {
    const properties = {[field]: {type: "string"}};
    const fixed = {type: "object", required: [field], properties};
    const parameters = {...fixed, properties: {...properties, dry_run: {type: "boolean"}}};
    const request = {args: {[field]: "pwd"}, source: "live" as const, complete: true};
    expect(launch(undefined, {toolName, parameters: fixed}).activity).toBe("Run");
    expect(launch(undefined, {toolName, parameters: undefined}).activity).toBeUndefined();
    for (const input of [undefined, {...request, complete: false},
      {...request, args: {...request.args, dry_run: true}}]) {
      expect(launch(input, {toolName, parameters}).activity).toBeUndefined();
    }
    for (const args of [{}, request.args, {...request.args, dry_run: false}]) {
      expect(launch({...request, args}, {toolName, parameters}).activity).toBe("Run");
    }
  });

it("reads launch status, timing and process reports even when no command was recorded", () => {
  const details = {output: "", wall_time_seconds: 0};
  const outcome = {details: {...details, exit_code: 0}};
  expect(line(launch(undefined, {recordedDurationMs: 0}))).toBe("▸ Ran command (0.0s)");
  expect(styled(launch(undefined, {result: outcome}))).toBe("<success>⏺</success> exec_command (exit 0)");
  expect(styled(launch(undefined, {result: {...outcome, isError: true}}))).toContain("<error>⏺</error>");
  expect(line(launch(undefined, {result: {details: {...details, chunk_id: "c", session_id: 12}}}))).toBe("▸ Started command");
  for (const status of ["running", "cancelled"] as const) {
    expect(line(launch(undefined, {lifecycle: {kind: "activity", status, parentFinal: true}}))).toBe("▸ Run command");
  }
});

it("keeps fixed file operations with no recorded path", () => {
  for (const [name, label] of [["read", "Read"], ["write", "Wrote"], ["edit", "Edited"]] as const) {
    expect(line(summarize(name, undefined, {request: undefined}))).toBe("▸ " + label + " file");
  }
});

it("keeps a known Code duration, otherwise uses only a final observation of the same call", () => {
  const verdict = (phase: "settled" | "running", durationMs: number | undefined) => summarize("read", {}, {
    toolName: "codemode", capabilities: {read: undefined, mutation: undefined}, result: {durationMs: 1400, isError: false},
    lifecycle: {kind: "native", phase},
    code: {identified: true, activity: {phase: "settled", calls: undefined}, outcome: {isError: false, durationMs}},
  });
  expect(line(verdict("settled", 0))).toBe("▸ Ran code (0.0s)");
  expect(line(verdict("settled", undefined))).toBe("▸ Ran code (1.4s)");
  expect(line(verdict("running", undefined))).toBe("▸ Ran code");
});

it("uses identical request meaning for direct, retained and complete-preview facts", () => {
  const args = {path: "/tmp/a.ts", offset: 3, limit: 2};
  const direct = summarize("read", args, {request: {args, complete: true, source: "live"}, lifecycle: {kind: "native", phase: "settled"}});
  const saved = summarize("read", args);
  const preview = summarize("read", args, {request: argumentPreview(JSON.stringify(args))});
  expect(line(direct)).toBe(line(saved)); expect(line(preview)).toBe(line(saved));
  expect(line(saved)).toContain("Read /tmp/a.ts (requested lines 3–4)");
  expect(saved.metrics.read.kind).toBe("unavailable");
});

it("uses a Read start convention only when the declaration supports it", () => {
  const fields = {path: {type: "string"}, offset: {type: "number", default: 50}, limit: {type: "number"}};
  const schema = {type: "object", required: ["path"], properties: fields};
  const read = (parameters: unknown, args: Record<string, unknown> = {path: "a", limit: 10}) =>
    summarize("read", args, {parameters, capabilities: describeToolSchema(parameters)});

  expect(line(read(schema))).toBe("▸ Read a (requested up to 10 lines)");
  expect(line(read(schema, {path: "a", offset: 8, limit: 2}))).toContain("requested lines 8–9");
  const footer = {content: [{type: "text", text: "first\nsecond\n\n[1 more lines in file. Use offset=3 to continue.]"}], isError: false};
  const measured = (parameters: unknown) => summarize("read", {path: "a", limit: 2},
    {parameters, capabilities: describeToolSchema(parameters), result: footer}).metrics.read.kind;
  expect(measured(schema)).not.toBe("known");
  for (const required of [false, true]) {
    const withIntent = addIntentSchema({...schemas.read}, {enabled: true, maxLength: 48, language: "auto"}, required);
    expect(measured(withIntent)).toBe("known");
  }
  expect(read({...schema, properties: {...fields, limit: {type: "string"}}}).activity).toBeUndefined();
  expect(read(undefined, {path: "a", delete: true}).activity).toBeUndefined();
  expect(line(read(undefined))).toBe("▸ Read a (requested lines 1–10)");
});

it("distinguishes an implicit read limit from an unlimited body and an explicit selection", () => {
  const parameters = {...schemas.read, properties: {...schemas.read.properties, limit: {type: "number", default: 2}}};
  const notice = "first\nsecond\n\n[5 more lines in file. Use offset=3 to continue.]";
  const measure = (args: Record<string, unknown>, text = notice, schema: unknown = parameters) =>
    summarize("read", args, {parameters: schema, capabilities: describeToolSchema(schema),
      result: {content: [{type: "text", text}], isError: false}});
  const omitted = {path: "a"};
  expect(line(measure(omitted))).toBe("▸ Read a");
  expect(line(measure({...omitted, limit: 2}))).toBe("▸ Read a (2 lines)");
  expect(line(measure(omitted, "first\nsecond"))).toBe("▸ Read a (2 lines)");
  expect(line(measure(omitted, notice, schemas.read))).toBe("▸ Read a (4 lines)");
});

it("keeps an identified image separate from an unknown or cancelled verdict", () => {
  const image = {type: "image", data: "AA==", mimeType: "image/png"};
  const read = createNativeSummaryReader();
  const input = {toolName: "read", parameters: schemas.read, capabilities: describeToolSchema(schemas.read),
    request: {args: {path: "a", limit: 2}, complete: true, source: "recorded"}, result: {content: [image]},
    lifecycle: {kind: "native", phase: "settled"}} as const;
  for (const ending of [undefined, "cancelled"] as const) {
    const observed = {...input, lifecycle: {...input.lifecycle, ...(ending ? {reports: {ending}} : {})}};
    const summary = read(observed, 1);
    expect(summary.status).toBe(ending ?? "unknown");
    expect(line(summary)).toBe("▸ Read a (image)");
    expect(summary).toEqual(interpretToolSummary(observed));
  }
});

it("does not turn an absent read result into zero or replace a supplied unknown/error result with a request extent", () => {
  const args = {path: "/tmp/a.ts", limit: 2};
  expect(line(summarize("read", args))).toContain("requested lines 1–2");
  const zero = summarize("read", args, {result: {content: [{type: "text", text: ""}], isError: false}});
  expect(zero.metrics.read.kind).toBe("known"); expect(line(zero)).toContain("(0 lines)");
  expect(line(summarize("read", args, {result: {content: [{type: "image", data: "image", mimeType: "image/png"}], isError: false}}))).toContain("(image)");
  const error = summarize("read", args, {result: {content: [{type: "text", text: "failure"}], isError: true}});
  expect(line(error)).toBe("▸ Read /tmp/a.ts");
  expect(styled(error)).toContain("<error>⏺</error>");
});

it("retains a target despite unusable extent fields, and applies defaults only to complete requests", () => {
  expect(line(summarize("read", {path: "/tmp/a.ts", limit: -2}))).toBe("▸ Read /tmp/a.ts");
  expect(line(summarize("read", {}, {request: argumentPreview('{"path":"/tmp/a.ts","limit":2,...')})))
    .toContain("requested up to 2 lines");
  expect(line(summarize("read", {}, {request: argumentPreview('{"limit":2,"path":"unfinished...')})))
    .toBe("▸ Read file (requested up to 2 lines)");
  expect(line(summarize("read", {path: "/tmp/a.ts", limit: 0}))).toContain("requested 0 lines");
  expect(line(summarize("read", {path: "/tmp/a.ts", offset: Number.MAX_SAFE_INTEGER, limit: 3})))
    .not.toContain("requested lines");
  expect(line(summarize("read", {path: "/tmp/a.ts", limit: 4}, {lifecycle: {kind: "native", phase: "running"}}))).not.toContain("requested");
});

it("labels supplied write size as requested, not measured output or a patch, and keeps incomplete edit targets", () => {
  const write = summarize("write", {path: "/tmp/a.ts", content: "a\nb\n"});
  expect(line(write)).toContain("Wrote /tmp/a.ts (requested 2 lines)");
  expect(write.metrics.written.kind).toBe("unavailable"); expect(write.metrics.patch.kind).not.toBe("known");
  expect(line(summarize("write", {path: "/tmp/a.ts", content: ""}))).toContain("requested 0 lines");
  expect(line(summarize("edit", {path: "/tmp/a.ts"}))).toBe("▸ Edited /tmp/a.ts");
  expect(line(summarize("write", {}, {request: argumentPreview('{"path":"/tmp/a.ts","content":"unfinished...')})))
    .toBe("▸ Wrote /tmp/a.ts");
});

it("settles stale running activity as completion unknown without claiming success or losing cancellation", () => {
  const unknown = summarize("read", {path: "/tmp/a.ts"}, {lifecycle: {kind: "activity", status: "running", parentFinal: true}});
  expect(unknown.phase).toBe("settled"); expect(unknown.status).toBe("unknown");
  expect(line(unknown)).toBe("▸ Read /tmp/a.ts");
  const cancelled = summarize("read", {path: "/tmp/a.ts"}, {lifecycle: {kind: "activity", status: "cancelled", parentFinal: true}});
  expect(cancelled.status).toBe("cancelled");
  expect(line(cancelled)).toBe("▸ Read /tmp/a.ts");
  expect(summarize("read", {path: "/tmp/a.ts"}, {lifecycle: {kind: "activity", status: "running", parentFinal: false}}).phase).toBe("running");
});

it("does not report a line count or success for rejected shell requests", () => {
  const string = {type: "string"};
  for (const [toolName, required, properties, args] of [
    ["exec_command", "cmd", {cmd: string}, {cmd: "pwd", mode: "extra"}],
    ["terminal", "session_id", {session_id: {type: "integer"}, chars: string}, {session_id: -1, chars: "private input"}],
    ["terminal", "session_id", {session_id: {type: ["integer", "string"]}, chars: string}, {session_id: 7, chars: "private input"}],
  ] as const) {
    const input = {toolName, parameters: {type: "object", properties, required: [required]},
      preview: JSON.stringify(args), capabilities: {read: undefined, mutation: undefined}};
    const row = summarize("read", args, {...input, result: {isError: false, content: [{type: "text", text: "first\nsecond"}]}});
    expect(row.activity).toBe(toolName === "exec_command" ? "Run" : undefined);
    expect(styled(row)).not.toMatch(/lines|<success>|private input/);
    expect(line(row)).not.toContain("lines");

    const image = {type: "image", data: "AA==", mimeType: "image/png"};
    expect(line(summarize("read", args, {...input, result: {isError: true, content: [image]}}))).toContain("(image)");
  }
});

it("preserves ordinary results and recorded previews for tools with shell-like option names", () => {
  const number = {type: "integer"}, string = {type: "string"}, binary = {type: "boolean"};
  for (const [toolName, properties, args] of [
    ["export_file", {sessionId: number, binary}, {sessionId: 7, binary: true}],
    ["export_file", {sessionId: number, binary: string}, {sessionId: 7, binary: "asset"}],
    ["search_sessions", {session_id: number, chars: number}, {session_id: 7, chars: 120}],
    ["fetch_blob", {sessionId: string, binary}, {sessionId: "a", binary: true}],
    ["rpc_call", {cmd: {...string, enum: ["ping", "status"]}, timeout_ms: number}, {cmd: "status"}],
    ["rpc_call", {cmd: string, timeout_ms: number}, {cmd: "status", timeout_ms: 10}],
    ["execute", {cmd: string}, {cmd: "SELECT 1"}],
    ["protocol_flags", {open: binary, click: binary, find: binary, search_query: binary}, {open: true}],
  ] as const) {
    const input = {toolName, capabilities: {read: undefined, mutation: undefined}, preview: JSON.stringify(args)};
    const parameters = {type: "object", properties, required: [Object.keys(properties)[0]]};
    for (const native of [false, true]) {
      const lifecycle = native ? {lifecycle: {kind: "native" as const, phase: "settled" as const},
        result: {content: [{type: "text", text: "first\nsecond"}], isError: false}} : {};
      const render = (schema: unknown) => styled(summarize("read", args, {...input, ...lifecycle, parameters: schema}));
      const ordinary = render(undefined);
      expect(ordinary).toContain("<success>");
      expect(render(parameters), toolName).toBe(ordinary);
    }
  }
});

it("withholds input even when conflicting roles preclude a specialized recorded caption", () => {
  const args = {cmd: "run", session_id: 7, chars: "private input"};
  const parameters = {type: "object", required: ["cmd", "session_id"], properties: {
    cmd: {type: "string"}, tty: {type: "boolean"}, session_id: {type: "number"}, chars: {type: "string"},
  }};
  const text = {type: "string"}, bytes = {...text, contentEncoding: "base64"};
  const mixed = {anyOf: [{type: "integer"}, text]};
  const ambiguous = [{anyOf: [text, bytes]}, {anyOf: [bytes, text]}, {...text, format: "byte"}, {...text, format: "binary"}];
  for (const [declaration, input] of [
    ...ambiguous.map(binary => [
      {type: "object", required: ["sessionId"], properties: {sessionId: {type: "integer"}, binary}},
      {sessionId: 7, binary: "U2FtcGxl"},
    ] as const),
    [parameters, args],
    [{type: "object", required: ["session_id"], properties: {session_id: mixed, chars: {type: "string"}}},
      {session_id: 7, chars: args.chars}],
    [{type: "object", required: ["session_id"], properties: {session_id: {type: "number"}, chars: mixed}},
      {session_id: 7, chars: args.chars}],
  ] as const) {
    const row = summarize("read", input, {toolName: "terminal", parameters: declaration, preview: JSON.stringify(input),
      capabilities: {read: undefined, mutation: undefined}});
    expect(row.activity).toBeUndefined();
    expect(styled(row)).not.toMatch(/private input|U2FtcGxl|<success>/);
  }
});

it("keeps a fixed operation across a change of representation, not across a change of selector", () => {
  const args = {cmd: "echo original"};
  const recorded = launch({args, complete: true, source: "recorded"});
  const live = launch({args: {...args}, complete: true, source: "live"});
  args.cmd = "changed after delivery";
  expect(line(recorded)).toBe(line(live));
  expect(line(recorded)).toContain("echo original");
  const {parameters} = launcher;
  const declared = {...parameters, properties: {...parameters.properties, inspect: {type: "boolean", default: true}}};
  const command = {args, complete: true, source: "recorded" as const};
  expect(launch(command, {parameters: declared}).knownOperation).toBeUndefined();
  expect(launch({...command, args: {...args, inspect: false}}, {parameters: declared}).knownOperation).toBe("run");
  expect(launch({...command, args: {...args, inspect: true}}).knownOperation).toBe("run");
});

it("counts a fixed script without arguments only when extra controls are identified as display metadata", () => {
  const parameters = {type: "object", required: ["code"], properties: {code: {type: "string"}}};
  const policy = {enabled: true, language: "auto", maxLength: 48} as const;
  const activity = (schema: unknown) => launch(undefined, {toolName: "exec", parameters: schema}).activity;

  expect(activity({...parameters, properties: {...parameters.properties, displaySummary: {type: "string"}}})).toBeUndefined();
  expect(activity(addIntentSchema(parameters, policy))).toBe("Code");
  expect(activity(addIntentSchema(parameters, policy, true))).toBe("Code");
});

it("keeps independent Read bounds, defaults and measurements", () => {
  const read = (args: Record<string, unknown>) => line(summarize("read", {path: "a", ...args}));
  expect(read({offset: 50})).toContain("requested from line 50");
  expect(read({})).not.toContain("requested");
  expect(read({offset: -5, limit: 3})).toContain("requested up to 3 lines");
  expect(read({offset: 0, limit: 3})).toContain("requested lines 1–3");
  expect(read({offset: Number.MAX_SAFE_INTEGER, limit: 3})).toContain("from line 9007199254740991; up to 3 lines");
  const result = {isError: false, content: [{type: "text", text: "first\n"}]};
  expect(line(summarize("read", {path: "a", limit: 2}, {result}))).toContain("(1 line)");
  const selection = {content: [{type: "text", text: "first\n\n\n[1 more lines in file. Use offset=3 to continue.]"}]};
  expect(line(summarize("read", {path: "a", limit: 2}, {result: selection}))).toContain("(2 lines)");
  expect(line(summarize("read", {path: "a", offset: 3, limit: 2}, {result: selection}))).not.toContain("lines");
  expect(line(summarize("read", {path: "a", limit: 2}, {result: {...result, content: []}}))).not.toContain("requested");
});

it.each([["ls", "List"], ["grep", "Search"], ["find", "Find"]])(
  "uses the full historical %s shape only when a declaration is absent", (toolName, activity) => {
    const query = toolName === "ls" ? {} : {pattern: "test"};
    const select = (args: unknown, parameters?: unknown) => launch({args, complete: true, source: "recorded"}, {toolName, parameters}).activity;
    expect(select(query)).toBe(activity);
    expect(select({...query, limit: 0})).toBe(activity);
    expect(select({...query, path: null})).toBeUndefined();
    expect(select({...query, extra: 0})).toBeUndefined();
    expect(select(query, {type: "string"})).toBeUndefined();
    expect(launch(undefined, {toolName, parameters: undefined}).activity).toBeUndefined();
    if (toolName !== "ls") expect(select({})).toBeUndefined();
  });
