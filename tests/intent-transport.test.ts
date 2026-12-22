import { describe, expect, it, vi } from "vitest";
import { NO_SUMMARY_METRICS } from "../src/tool-metrics.js";
import { IntentTransport, INTENT_ENTRY } from "../src/intent-transport.js";
import { defaultSettings } from "../src/settings.js";
import { normalizeIntent } from "../src/intent.js";
import { interpretToolSummary } from "../src/tool-summary.js";

const policy = defaultSettings().intent;
const schema = Object.freeze({ type: "object", properties: Object.freeze({ value: Object.freeze({ type: "string" }) }), required: Object.freeze(["value"]), additionalProperties: false });
const tools = [{ name: "custom", parameters: schema }];
const call = (args: unknown, id = "c1", name = "custom") => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] });
function deliver(transport: IntentTransport, message: ReturnType<typeof call>) {
  transport.start(message);
  return transport.prepareMessage(message);
}

function purpose(transport: IntentTransport, message: ReturnType<typeof call>, id: string) {
  const part = message.content.find(item => item.id === id);
  if (!part) return;
  const card = {toolCallId: id, toolName: part.name, args: part.arguments};
  transport.calls.bind(card, {lastMessage: message});
  return transport.calls.prepare(undefined).observation(card)?.purpose;
}

const envelopes = [
  (s: unknown) => ({ tools: [{ type: "function", function: { name: "custom", parameters: s, strict: true } }] }),
  (s: unknown) => ({ tools: [{ type: "function", name: "custom", parameters: s, strict: true }] }),
  (s: unknown) => ({ tools: [{ name: "custom", input_schema: s, defer_loading: true }] }),
  (s: unknown) => ({ config: { tools: [{ functionDeclarations: [{ name: "custom", parametersJsonSchema: s }] }] } }),
  (s: unknown) => ({ toolConfig: { tools: [{ toolSpec: { name: "custom", inputSchema: { json: s } } }] } }),
  (s: unknown) => ({ input: [{ type: "tool_search_output", tools: [{ name: "custom", parameters: s }] }] }),
  (s: unknown) => ({ messages: [{ role: "system", tools: [{ type: "function", function: { name: "custom", parameters: s } }] }] }),
  (s: unknown) => ({ context: { tools: [{ name: "custom", parameters: s }] } }),
  (s: unknown) => ({ config: { tools: [{ functionDeclarations: [{ name: "custom", parameters: s }] }] } }),
  (s: unknown) => ({ tools: [{ type: "custom", name: "custom", input_schema: s }] }),
];
describe("model-only intent transport", () => {
  it.each([
    ["grammar", "codemode", { type: "grammar", syntax: "lark", definition: "start: /.+/" }],
    ["text", "script", { type: "text" }],
    ["default text", "script", undefined],
  ] as const)("passes through %s custom tools without warnings or intent ownership", (_kind, name, format) => {
    const persist = vi.fn(), transport = new IntentTransport(persist), warn = vi.fn();
    const declaration = Object.freeze({ type: "custom", name, ...(format === undefined ? {} : { format: Object.freeze(format) }) });
    const payload = Object.freeze({ tools: Object.freeze([declaration]) });

    expect(transport.preparePayload(payload, [{ name, parameters: schema }], policy, warn)).toEqual(payload);
    expect(warn).not.toHaveBeenCalled();

    const message = call({ value: "native", displaySummary: "Provider-owned value" }, "c1", name);
    expect(deliver(transport, message)).toBe(message);
    expect(purpose(transport, message, "c1")).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });
  it.each([
    ["grammar", { type: "grammar", grammar: { syntax: "lark", definition: "start: /.+/" } }],
    ["text", { type: "text" }],
    ["default text", undefined],
  ] as const)("recognizes a sole Completions %s custom tool without acquiring intent", (_kind, format) => {
    const persist = vi.fn(), transport = new IntentTransport(persist), warn = vi.fn();
    const custom = Object.freeze({ name: "codemode", ...(format === undefined ? {} : { format }) });
    const payload = Object.freeze({ tools: Object.freeze([Object.freeze({ type: "custom", custom })]) });

    expect(transport.preparePayload(payload, [{ name: "codemode", parameters: schema }], policy, warn)).toEqual(payload);
    expect(warn).not.toHaveBeenCalled();

    const message = call({ code: "return 42;", displaySummary: "Provider-owned value" }, "c1", "codemode");
    expect(deliver(transport, message)).toBe(message);
    expect(purpose(transport, message, "c1")).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });
  it.each([
    ["no tool declarations", { unfamiliar: [] }],
    ["an unmatched tool", { tools: [{ type: "custom", custom: { name: "unknown", format: { type: "text" } } }] }],
  ] as const)("passes through an object payload with %s without warning", (_description, payload) => {
    const persist = vi.fn(), transport = new IntentTransport(persist), warn = vi.fn();
    transport.preparePayload(envelopes[0]!(schema), tools, policy, warn);

    expect(transport.preparePayload(payload, tools, policy, warn)).toEqual(payload);
    expect(warn).not.toHaveBeenCalled();
    const message = call({ value: "native", displaySummary: "Not ours for this request" });
    expect(deliver(transport, message)).toBe(message);
    expect(persist).not.toHaveBeenCalled();
  });
  it.each([undefined, "function", "unrecognized"])("retains missing-schema warnings for declaration type %s", (type) => {
    const transport = new IntentTransport(vi.fn()), warn = vi.fn();
    const declaration = Object.freeze({ name: "codemode", ...(type === undefined ? {} : { type }) });
    const payload = { tools: [declaration] };

    expect(transport.preparePayload(payload, [{ name: "codemode", parameters: schema }], policy, warn)).toEqual(payload);
    expect(warn).toHaveBeenCalledOnce();
    const message = call({ value: "native", displaySummary: "Not ours" }, "c1", "codemode");
    expect(deliver(transport, message)).toBe(message);
  });
  it("adds intent to a JSON function named codemode", () => {
    const transport = new IntentTransport(vi.fn()), warn = vi.fn();
    const payload = { tools: [{ type: "function", name: "codemode", parameters: schema }] };

    expect(transport.preparePayload(payload, [{ name: "codemode", parameters: schema }], policy, warn)).toMatchObject({
      tools: [{ parameters: { properties: { displaySummary: { type: ["string", "null"] } } } }],
    });
    expect(warn).not.toHaveBeenCalled();
    const message = deliver(transport, call({ value: "native", displaySummary: "Explain the operation" }, "c1", "codemode")) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
  });
  it("silently preserves unsupported JSON schemas under a custom type label", () => {
    const persist = vi.fn(), transport = new IntentTransport(persist), warn = vi.fn();
    const payload = { tools: [{ type: "custom", name: "custom", input_schema: { ...schema, maxProperties: 1 } }] };

    expect(transport.preparePayload(payload, tools, policy, warn)).toEqual(payload);
    expect(warn).not.toHaveBeenCalled();
    const message = call({ value: "native", displaySummary: "Not ours" });
    expect(deliver(transport, message)).toBe(message);
    expect(persist).not.toHaveBeenCalled();
  });
  it("keeps custom pass-through, JSON injection and missing-schema warnings item-local", () => {
    const transport = new IntentTransport(vi.fn()), warn = vi.fn();
    const custom = Object.freeze({ type: "custom", name: "codemode", format: { type: "text" } });
    const missing = Object.freeze({ type: "function", name: "broken" });
    const payload = { tools: [custom, { type: "function", name: "custom", parameters: schema }, missing] };
    const metadata = ["codemode", "custom", "broken"].map(name => ({ name, parameters: schema }));
    const prepared = transport.preparePayload(payload, metadata, policy, warn) as { tools: unknown[] };

    expect(prepared.tools[0]).toBe(custom);
    expect(prepared.tools[1]).toMatchObject({ parameters: { properties: { displaySummary: { type: ["string", "null"] } } } });
    expect(prepared.tools[2]).toBe(missing);
    expect(warn).toHaveBeenCalledOnce();

    const message = deliver(transport, call({ value: "native", displaySummary: "Explain the JSON tool" })) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
    expect(purpose(transport, message, "c1")).toBe("Explain the JSON tool");
  });
  it("does not retain JSON intent ownership when a request switches to custom and back", () => {
    const persist = vi.fn(), transport = new IntentTransport(persist), warn = vi.fn();
    const json = { tools: [{ type: "function", name: "custom", parameters: schema }] };
    transport.preparePayload(json, tools, policy, warn);

    const custom = { tools: [{ type: "custom", custom: { name: "custom", format: { type: "text" } } }] };
    expect(transport.preparePayload(custom, tools, policy, warn)).toEqual(custom);
    const untouched = call({ value: "native", displaySummary: "Provider-owned value" });
    expect(deliver(transport, untouched)).toBe(untouched);
    expect(persist).not.toHaveBeenCalled();

    transport.preparePayload({ tools: [{ type: "custom", name: "custom", input_schema: schema }] }, tools, policy, warn);
    const message = deliver(transport, call({ value: "native", displaySummary: "Owned again" }, "c2")) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
    expect(purpose(transport, message, "c2")).toBe("Owned again");
    expect(persist).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
  it("recognizes deferred custom tools without a missing-schema or whole-payload warning", () => {
    const transport = new IntentTransport(vi.fn()), warn = vi.fn();
    const payload = { input: [{ type: "tool_search_output", tools: [{ type: "custom", name: "custom", format: { type: "text" } }] }] };

    expect(transport.preparePayload(payload, tools, policy, warn)).toEqual(payload);
    expect(warn).not.toHaveBeenCalled();
  });
  for (const [index, envelope] of envelopes.entries()) it(`augments provider envelope ${index}, never native schema`, () => {
    const persist = vi.fn(), transport = new IntentTransport(persist), warn = vi.fn();
    const payload = envelope(schema);
    const result = transport.preparePayload(payload, tools, policy, warn);
    expect(JSON.stringify(result)).toContain('"displaySummary"');
    expect(JSON.stringify(result)).not.toContain('"minLength"');
    expect(JSON.stringify(result)).toContain('"maxLength":48');
    expect(JSON.stringify(payload)).not.toContain("displaySummary");
    const original = Object.freeze({ value: "native", displaySummary: "Explain why this matters" });
    const message = deliver(transport, call(original)) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
    expect(original.displaySummary).toBe("Explain why this matters");
    expect(purpose(transport, message, "c1")).toBe("Explain why this matters");
    expect(persist).toHaveBeenCalledTimes(1);
    const restored = new IntentTransport(vi.fn());
    restored.restore([{ type: "custom", customType: INTENT_ENTRY, data: persist.mock.calls[0]![0] }, {type: "message", message}]);
    expect(purpose(restored, message, "c1")).toEqual(purpose(transport, message, "c1"));
    expect(warn).not.toHaveBeenCalled();
  });
  it("creates no records for omitted/empty/null summaries without modifying native input", () => {
    const persist = vi.fn(), transport = new IntentTransport(persist);
    transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
    const message = call({ value: "native" });
    expect(deliver(transport, message)).toBe(message);
    expect(purpose(transport, message, "c1")).toBeUndefined();
    transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
    const c2 = deliver(transport, call({ value: "native", displaySummary: " \n" }, "c2")) as ReturnType<typeof call>;
    expect(c2.content[0]!.arguments).toEqual({ value: "native" });
    expect(purpose(transport, c2, "c2")).toBeUndefined();
    transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
    const c3 = deliver(transport, call({ value: "native", displaySummary: null }, "c3")) as ReturnType<typeof call>;
    expect(c3.content[0]!.arguments).toEqual({ value: "native" });
    expect(purpose(transport, c3, "c3")).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });
  it("separates intent from proxy arguments without writing through the proxy", () => {
    const transport = new IntentTransport(vi.fn());
    transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
    const args = new Proxy({ value: "native", displaySummary: "Verify proxied arguments" }, {
      set() { throw new Error("writes forbidden"); },
      deleteProperty() { throw new Error("deletes forbidden"); },
    });
    const message = deliver(transport, call(args)) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
    expect(args.displaySummary).toBe("Verify proxied arguments");
  });
  it("does not acquire foreign displaySummary or alter unknown calls", () => {
    const transport = new IntentTransport(vi.fn());
    const foreign = { ...schema, properties: { value: { type: "string" }, displaySummary: { type: "number" } } };
    const payload = envelopes[0]!(foreign);
    expect(transport.preparePayload(payload, [{ name: "custom", parameters: foreign }], policy, vi.fn())).toEqual(payload);
    const message = call({ value: "native", displaySummary: 42 });
    expect(deliver(transport, message)).toBe(message);
    expect(purpose(transport, message, "c1")).toBeUndefined();
  });
  it("supports native provider casing and removes owned fields before native prep", () => {
    const transport = new IntentTransport(vi.fn());
    transport.preparePayload({ tools: [{ name: "Read", input_schema: schema }] }, [{ name: "read", parameters: schema }], policy, vi.fn());
    const message = deliver(transport, call({ value: "native", displaySummary: "Inspect package dependencies" }, "c1", "read")) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
  });
  it("retains ownership when a provider retries with the already-decorated payload", () => {
    const transport = new IntentTransport(vi.fn());
    const original = envelopes[0]!(schema);
    const first = transport.preparePayload(original, tools, policy, vi.fn());
    const second = transport.preparePayload(first, tools, policy, vi.fn());
    expect(second).toEqual(first);
    expect((deliver(transport, call({ value: "native", displaySummary: "Retry safely" })) as ReturnType<typeof call>).content[0]!.arguments).toEqual({ value: "native" });
    expect(transport.preparePayload(second, tools, { ...policy, enabled: false }, vi.fn())).toEqual(original);
  });
  it("handles disabled requests without stripping unrelated arguments", () => {
    const transport = new IntentTransport(vi.fn());
    const payload = envelopes[0]!(schema);
    expect(transport.preparePayload(payload, tools, { ...policy, enabled: false }, vi.fn())).toEqual(payload);
    const message = call({ displaySummary: "not ours" });
    expect(deliver(transport, message)).toBe(message);
  });
  it("silently preserves schemas with unsupported whole-object constraints", () => {
    const transport = new IntentTransport(vi.fn()), warn = vi.fn();
    const alternative = { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false };
    const unsupportedSchemas = [
      { ...schema, maxProperties: 1 },
      { ...schema, propertyNames: { pattern: "^[a-z]+$" } },
      { ...schema, allOf: [schema] },
      { type: "object", properties: { ...schema.properties, ...alternative.properties }, additionalProperties: false, oneOf: [schema, alternative] },
    ];

    for (const unsupported of unsupportedSchemas) {
      const original = envelopes[0]!(unsupported);
      const expected = structuredClone(original);
      expect(transport.preparePayload(original, [{ name: "custom", parameters: unsupported }], policy, warn)).toEqual(expected);
      const message = call({ value: "native", displaySummary: "Not ours" });
      expect(deliver(transport, message)).toBe(message);
      expect(purpose(transport, message, "c1")).toBeUndefined();
    }
    expect(warn).not.toHaveBeenCalled();
  });
  it("warns on a non-object provider payload and preserves it", () => {
    const transport = new IntentTransport(vi.fn()), warn = vi.fn();
    const payload = "opaque request";
    expect(transport.preparePayload(payload, tools, policy, warn)).toEqual(payload);
    expect(warn).toHaveBeenCalledOnce();
  });
  it("keeps request ownership after settings change and reports storage failure without leaking UI args", () => {
    const error = new Error("disk full"), warn = vi.fn();
    const transport = new IntentTransport(() => { throw error; }, warn);
    const mutable = { ...policy };
    transport.preparePayload(envelopes[0]!(schema), tools, mutable, vi.fn());
    mutable.enabled = false; mutable.language = "zh-CN";
    const message = deliver(transport, call({ value: "native", displaySummary: "Genuine purpose" })) as ReturnType<typeof call>;
    expect(message.content[0]!.arguments).toEqual({ value: "native" });
    expect(purpose(transport, message, "c1")).toBe("Genuine purpose");
    expect(warn).toHaveBeenCalledWith(error);
  });
  it("retains only the selected branch and sanitizes restored records", () => {
    const transport = new IntentTransport(vi.fn());
    const message = call({});
    transport.restore([{ type: "custom", customType: INTENT_ENTRY, data: [{ toolCallId: "c1", text: "\x1b[31mSafe text\x1b[0m", source: "model" }] }, {type: "message", message}]);
    expect(purpose(transport, message, "c1")).toBe("Safe text");
    transport.restore([]);
    expect(purpose(transport, message, "c1")).toBeUndefined();
  });
  it("strips terminal escapes instead of rendering their fragments", () => {
    expect(normalizeIntent("\x1b[31mFind dependencies\x1b[0m\x1b]0;hidden\x07")).toBe("Find dependencies");
    expect(normalizeIntent("\x1b]8;;https://example.com\x1b\\Find dependencies\x1b]8;;\x1b\\")).toBe("Find dependencies");
  });
});

it("hides historical fallback, upgrades retries to genuine intent, and restores model records without wording blacklists", () => {
  const persist = vi.fn(), transport = new IntentTransport(persist);
  const fallback = { toolCallId: "c1", text: "Run custom", source: "fallback" };
  const message = call({ value: "native", displaySummary: "Run custom" });
  const entries = [{ type: "custom", customType: INTENT_ENTRY, data: [fallback] }];
  transport.restore(entries);
  expect(purpose(transport, message, "c1")).toBeUndefined();
  transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
  deliver(transport, message);
  expect(persist).toHaveBeenCalledWith([{...fallback, source: "model"}]);
  expect(purpose(transport, message, "c1")).toBe("Run custom");
  deliver(transport, call({ value: "native" }));
  expect(persist).toHaveBeenCalledOnce();
  expect(entries[0]!.data[0]).toBe(fallback);
  transport.restore([...entries, { type: "custom", customType: INTENT_ENTRY, data: persist.mock.calls[0]![0] }, ...entries, {type: "message", message}]);
  expect(purpose(transport, message, "c1")).toBe("Run custom");
  transport.restore(entries);
  expect(purpose(transport, message, "c1")).toBeUndefined();
  transport.restore([]);
  expect(purpose(transport, message, "c1")).toBeUndefined();
});

it("executes validation of optional/nullable purpose for actual Completions and Responses strict variants", async () => {
  const { getPackageDir } = await import("@earendil-works/pi-coding-agent");
  const { join } = await import("node:path");
  const { findPackageJSON } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const aiPackage = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")));
  if (!aiPackage) throw new Error("Host Pi AI package was not found");
  const { validateToolArguments } = await import(new URL("./dist/utils/validation.js", pathToFileURL(aiPackage)).href);
  for (const nested of [true, false]) for (const strict of [undefined, false, true, null]) {
    const transport = new IntentTransport(vi.fn());
    const declaration = { name: "custom", parameters: schema, ...(strict === undefined ? {} : { strict }) };
    const payload = { tools: [nested ? { type: "function", function: declaration } : { type: "function", ...declaration }] };
    const prepared = transport.preparePayload(payload, tools, policy, vi.fn()) as { tools: any[] };
    const tool = nested ? prepared.tools[0].function : prepared.tools[0];
    const nullable = strict === true || (!nested && strict == null);
    expect(tool.strict).toBe(strict);
    expect(Object.hasOwn(tool, "strict")).toBe(strict !== undefined);
    expect(tool.parameters.required).toEqual(nullable ? ["value", "displaySummary"] : ["value"]);
    expect(tool.parameters.properties.displaySummary.type).toEqual(nullable ? ["string", "null"] : "string");
    expect(tool.parameters.properties.displaySummary.description).toContain("Omit when redundant");
    expect(tool.parameters.properties.displaySummary.description).toContain("use null");
    const validate = (arguments_: unknown) => validateToolArguments({ name: "custom", parameters: tool.parameters }, { name: "custom", arguments: arguments_ });
    for (const displaySummary of ["", "Run command", ...(nullable ? [null] : [])]) {
      const args = { value: "native", displaySummary };
      expect(() => validate(args)).not.toThrow();
      transport.preparePayload(payload, tools, policy, vi.fn());
      const message = deliver(transport, call(args, `c-${String(displaySummary)}`)) as ReturnType<typeof call>;
      expect(message.content[0]!.arguments).toEqual({ value: "native" });
      expect(() => validateToolArguments({ name: "custom", parameters: schema }, { name: "custom", arguments: message.content[0]!.arguments })).not.toThrow();
    }
    if (nullable) expect(() => validate({ value: "native" })).toThrow();
    else expect(() => validate({ value: "native" })).not.toThrow();
    expect(() => validate({ displaySummary: "valid purpose" })).toThrow();
    expect(() => validate({ value: {}, displaySummary: "valid purpose" })).toThrow();
    expect(() => validate({ value: "native", displaySummary: {} })).toThrow();
    expect(() => validate({ value: "native", displaySummary: "x".repeat(49) })).toThrow();
    expect(tool.parameters.properties.value).toBe(schema.properties.value);
  }
  // Untyped flat Google/Pi declarations do not inherit Responses defaults.
  const transport = new IntentTransport(vi.fn());
  const result = transport.preparePayload({ tools: [{ name: "custom", parameters: schema }] }, tools, policy, vi.fn()) as any;
  expect(result.tools[0].parameters.required).toEqual(["value"]);
});

it("reclaims the actual description budget when intent is omitted or a restored fallback is hidden", async () => {
  const { displayFor } = await import("./fixtures/tool-display.js");
  const { joinLine, settledLine } = await import("../src/display.js");
  const transport = new IntentTransport(vi.fn());
  transport.restore([{ type: "custom", customType: INTENT_ENTRY, data: [{ toolCallId: "c1", text: "Run command", source: "fallback" }] }]);
  const args = { command: "printf abcdefghijklmnopqrstuvwxyz0123456789" };
  const row = (intent: string | undefined) => joinLine(settledLine({ toolName: "bash", display: displayFor("bash", args), outputLines: 1, isError: false, intent, layout: { width: 60 }, metrics: NO_SUMMARY_METRICS }));
  const absent = row(purpose(transport, call({}), "c1"));
  expect(absent).toBe(row(undefined));
  expect(absent).toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  expect(row("Explain the specific investigation")).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
});

it("binds the offered declaration by value and isolates an unreadable neighbor", () => {
  const transport = new IntentTransport(vi.fn());
  const inspection = {type: "boolean", default: true};
  const parameters = {type: "object", properties: {command: {type: "string"}, dry_run: inspection}, required: ["command"]};
  const offered = [{name: "bash", parameters}, {name: "read", parameters: {get properties() { throw new Error("unavailable"); }}}];
  const payload = {tools: [{name: "bash", parameters: structuredClone(parameters)}]};
  transport.preparePayload(payload, offered, policy, vi.fn());
  inspection.default = false;

  const assistant = call({command: "echo one"}, "first", "bash");
  assistant.content.push(call({path: "a"}, "other", "read").content[0]!);
  transport.start(assistant, offered);
  transport.prepareMessage(assistant);
  const retry = call({command: "echo two"}, "next", "bash");
  transport.start(retry, offered);
  transport.prepareMessage(retry);

  const activity = (part: typeof assistant.content[number]) => {
    const card = {toolCallId: part.id, toolName: part.name, args: part.arguments};
    transport.calls.bind(card);
    const observed = transport.calls.prepare(undefined).observation(card)!;
    return interpretToolSummary({...observed, toolName: part.name, lifecycle: {kind: "native", phase: "pending"}}).operation;
  };
  expect(activity(assistant.content[0]!)).toBeUndefined();
  expect(activity(assistant.content[1]!)).toBeUndefined();
  expect(activity(retry.content[0]!)).toBe("run");
});


it("uses the response's offer for the whole batch and never retries a failed append or notification", () => {
  const save = vi.fn(() => { throw new Error("append"); });
  const notify = vi.fn(() => { throw new Error("notify"); });
  const transport = new IntentTransport(save, notify);
  const payload = envelopes[0]!(schema);
  const args = {value: {displaySummary: "nested input"}, displaySummary: "Inspect configuration"};
  const valid = call(args);
  const bad = {...call(args, "bad").content[0]!, argumentsError: "Invalid: Inspect config"};
  const message = {...valid, content: [...valid.content, bad]};
  transport.preparePayload(payload, tools, policy, vi.fn());
  transport.start(message);
  transport.preparePayload(payload, tools, {...policy, enabled: false}, vi.fn());

  const prepared = transport.prepareMessage(message) as typeof message;
  expect(prepared.content).toEqual(message.content.map(part => ({...part, arguments: {value: args.value}})));
  expect(transport.prepareMessage(message)).toBe(prepared);
  expect(transport.prepareMessage(prepared)).toBe(prepared);
  expect(save).toHaveBeenCalledExactlyOnceWith([{toolCallId: "c1", text: args.displaySummary, source: "model"}]);
  expect(notify).toHaveBeenCalledOnce();
  expect(purpose(transport, prepared, "c1")).toBe(args.displaySummary);
  expect(purpose(transport, prepared, "bad")).toBeUndefined();

  const native = {...schema, properties: {...schema.properties, displaySummary: {type: "string"}}};
  transport.preparePayload(envelopes[0]!(native), [{name: "custom", parameters: native}], policy, vi.fn());
  const retry = call(args);
  expect(deliver(transport, retry)).toBe(retry);
  expect(purpose(transport, retry, "c1")).toBeUndefined();
});

it.each(["aborted", "error", "length"])("cleans a %s response without accepting its partial purpose", stopReason => {
  const save = vi.fn(), transport = new IntentTransport(save);
  const message = {...call({value: 1, displaySummary: "Inspect config"}), stopReason};
  transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
  expect(deliver(transport, message)).toEqual({...call({value: 1}), stopReason});
  expect(save).not.toHaveBeenCalled();
  expect(purpose(transport, message, "c1")).toBeUndefined();
});

it("leaves mixed-ownership declarations unmodified without preparing another tool twice", () => {
  const save = vi.fn(), transport = new IntentTransport(save), warn = vi.fn();
  const payload = {tools: [
    {name: "custom", parameters: schema},
    {name: "other", parameters: schema},
    {name: "custom", type: "custom", format: {type: "text"}},
  ]};
  const prepared = transport.preparePayload(payload, [...tools, {name: "other", parameters: schema}], policy, warn) as typeof payload;
  expect(prepared.tools[0]).toEqual(payload.tools[0]);
  expect(prepared.tools[1]).toMatchObject({parameters: {properties: {displaySummary: {type: "string"}}}});
  expect(prepared.tools[2]).toEqual(payload.tools[2]);
  const assistant = call({displaySummary: "belongs to the tool"});
  assistant.content.push(call({displaySummary: "our purpose"}, "c2", "other").content[0]!);
  const clean = deliver(transport, assistant) as typeof assistant;
  expect(clean.content.map(part => part.arguments)).toEqual([{displaySummary: "belongs to the tool"}, {}]);
  expect(purpose(transport, clean, "c1")).toBeUndefined();
  expect(purpose(transport, clean, "c2")).toBe("our purpose");
  expect(save).toHaveBeenCalledExactlyOnceWith([{toolCallId: "c2", source: "model", text: "our purpose"}]);
});

it("uses current provider constraints on retry and does not take ownership of a replacement field", () => {
  const transport = new IntentTransport(vi.fn());
  const payload = {tools: [{name: "custom", parameters: {type: "object", properties: {}}}]};
  const prepared = transport.preparePayload(payload, tools, policy, vi.fn()) as {tools: {parameters: {properties: Record<string, unknown>}}[]};
  const properties = prepared.tools[0]!.parameters.properties;
  properties.extra = {type: "number"};
  expect(transport.preparePayload(prepared, tools, {...policy, enabled: false}, vi.fn())).toEqual({
    tools: [{name: "custom", parameters: {type: "object", properties: {extra: {type: "number"}}}}],
  });
  properties.displaySummary = {type: "number"};
  expect(transport.preparePayload(prepared, tools, policy, vi.fn())).toEqual(prepared);
  const assistant = call({displaySummary: 1});
  expect(deliver(transport, assistant)).toBe(assistant);
});

it("strips owned keys even for disputed, missing and inherited values without accepting a purpose", () => {
  const save = vi.fn(), transport = new IntentTransport(save);
  transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
  const assistant = call({displaySummary: "first"});
  const inherited = Object.create({displaySummary: "inherited"});
  assistant.content.push(call({displaySummary: "other"}).content[0]!, call({displaySummary: "anonymous"}, "").content[0]!,
    call(inherited, "inherited").content[0]!);
  const cleaned = deliver(transport, assistant) as typeof assistant;
  expect(cleaned.content.map(item => item.arguments)).toEqual([{}, {}, {}, inherited]);
  expect(cleaned.content[3]!.arguments).toBe(inherited);
  expect(save).not.toHaveBeenCalled();
  for (const id of ["c1", "", "inherited"]) expect(purpose(transport, cleaned, id)).toBeUndefined();
});

it("does not attribute a purpose when even a malformed sibling disputes the call ID", () => {
  const save = vi.fn(), transport = new IntentTransport(save);
  transport.preparePayload(envelopes[0]!(schema), tools, policy, vi.fn());
  const assistant = call({displaySummary: "first"});
  const sibling = {type: "toolCall", id: "c1"};
  const message = {...assistant, content: [...assistant.content, sibling]};
  transport.start(message);
  expect(transport.prepareMessage(message)).toEqual({...assistant, content: [...call({}).content, sibling]});
  expect(save).not.toHaveBeenCalled();
});
