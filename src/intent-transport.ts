import { INTENT_FIELD, addIntentSchema, hasIntentParameter, normalizeIntent, isRecord, type IntentPolicy, type IntentRecord } from "./intent.ts";

import { declarationsFor, type ToolMetadata } from "./tool-declarations.ts";
import type { SummaryPathBase } from "./tool-summary.ts";
import { CallHistory } from "./transcript/calls.ts";
export { INTENT_ENTRY } from "./transcript/calls.ts";

interface Offer {
  readonly owned: ReadonlyMap<string, number>;
  readonly declarations: ReadonlyMap<string, unknown>;
}

/** Owns only model-request additions; native tool definitions and validators are untouched. */
export class IntentTransport {
  readonly calls = new CallHistory();
  private pending: Offer | undefined;
  private response: Offer | undefined;
  private finished = new WeakMap<object, object>();
  private readonly additions = new WeakMap<object, {tool: string; required: boolean; properties: boolean}>();
  constructor(private readonly persist: (records: readonly IntentRecord[]) => void,
    private readonly onPersistenceError: (error: unknown) => void = (error) => console.error("transcript-ui intent was not persisted:", error)) {}

  resetRun() {
    this.pending = this.response = undefined;
    this.calls.closeTurn();
  }

  restore(entries?: readonly unknown[]) {
    this.resetRun();
    this.finished = new WeakMap();
    this.calls.restore(entries);
  }

  start(message: unknown, tools: readonly ToolMetadata[] = [], pathBase?: SummaryPathBase) {
    if (!isRecord(message) || message.role !== "assistant") return;
    this.response = this.pending ?? {owned: new Map(), declarations: declarationsFor(tools)};
    this.pending = undefined;
    this.finished.delete(message);
    this.calls.start(message, this.response.declarations, pathBase);
  }

  preparePayload(payload: unknown, tools: readonly ToolMetadata[], policy: IntentPolicy, warn: (message: string) => void): unknown {
    const declarations = declarationsFor(tools);
    if (!this.response) this.pending = {owned: new Map(), declarations};
    const blocked = new Set<string>();
    const owned = new Map<string, number>();
    const candidates: {name: string; output: Record<string, unknown>; key: string; replacement: unknown}[] = [];
    const foldedNames = new Map<string, string | undefined>();
    for (const name of declarations.keys()) {
      const folded = name.toLowerCase();
      foldedNames.set(folded, foldedNames.has(folded) ? undefined : name);
    }
    const decorate = (item: unknown): unknown => {
      if (!isRecord(item)) return item;
      if (isRecord(item.function)) return { ...item, function: decorate(item.function) };
      if (Array.isArray(item.functionDeclarations)) return { ...item, functionDeclarations: item.functionDeclarations.map(decorate) };
      if (isRecord(item.toolSpec)) return { ...item, toolSpec: decorate(item.toolSpec) };
      const name = item.name ?? (item.type === "custom" && isRecord(item.custom) ? item.custom.name : undefined);
      if (typeof name !== "string") return item;
      const tool = declarations.has(name) ? name : foldedNames.get(name.toLowerCase());
      if (!tool) return item;
      const skip = () => { blocked.add(tool); return item; };
      const parameters = declarations.get(tool);
      if (!parameters || hasIntentParameter(parameters)) return skip();

      let key: "parameters" | "input_schema" | "parametersJsonSchema" | "inputSchema" | undefined;
      if (isRecord(item.parameters)) key = "parameters";
      else if (isRecord(item.input_schema)) key = "input_schema";
      else if (isRecord(item.parametersJsonSchema)) key = "parametersJsonSchema";
      else if (isRecord(item.inputSchema) && isRecord(item.inputSchema.json)) key = "inputSchema";
      const outer = key ? item[key] : undefined;
      const received = key === "inputSchema" && isRecord(outer) ? outer.json : outer;
      if (!key || !isRecord(received)) {
        if (policy.enabled && item.type !== "custom") warn(`Intent schema not injected for ${name}: no recognized object schema`);
        return skip();
      }
      // A retry can reuse the augmented object with new provider options.
      // Remove our addition from the current input, never restore an old schema.
      const field = isRecord(received.properties) ? received.properties[INTENT_FIELD] : undefined;
      const previous = isRecord(field) ? this.additions.get(field) : undefined;
      const addition = previous?.tool === tool ? previous : undefined;
      let schema = received;
      if (addition) {
        schema = {...received};
        if (isRecord(schema.properties)) {
          const {[INTENT_FIELD]: _intent, ...properties} = schema.properties;
          if (addition.properties || Object.keys(properties).length) schema.properties = properties;
          else delete schema.properties;
        }
        if (Array.isArray(schema.required)) {
          const required = schema.required.filter(name => name !== INTENT_FIELD);
          if (addition.required || required.length) schema.required = required;
          else delete schema.required;
        }
      }
      const wrap = (value: unknown) => key === "inputSchema" ? {...outer as Record<string, unknown>, json: value} : value;
      const output = addition ? {...item, [key]: wrap(schema)} : item;
      if (!policy.enabled || blocked.has(tool)) return output;
      if (hasIntentParameter(schema)) { blocked.add(tool); return output; }
      const rootConstraints = ["$ref", "$dynamicRef", "$recursiveRef", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "dependentSchemas", "dependentRequired", "dependencies", "propertyNames", "patternProperties", "minProperties", "maxProperties", "enum", "const", "unevaluatedProperties"];
      if (rootConstraints.some((key) => Object.hasOwn(schema, key)) ||
          (schema.type !== undefined && schema.type !== "object") || (schema.type === undefined && !isRecord(schema.properties))) {
        blocked.add(tool);
        return output;
      }
      // Responses defaults to strict normalization (including Pi Codex's null).
      // Completions and untyped provider declarations do not share that default.
      const nullableRequired = item.strict === true || (item.type === "function" && key === "parameters" && item.strict == null);
      const next = addIntentSchema(schema, policy, nullableRequired);
      this.additions.set(next.properties[INTENT_FIELD], {
        tool, required: Object.hasOwn(schema, "required"), properties: Object.hasOwn(schema, "properties"),
      });
      const copy = {...output};
      candidates.push({name: tool, output: copy, key, replacement: wrap(next)});
      return copy;
    };
    if (!isRecord(payload)) {
      if (policy.enabled) warn("Intent injection unavailable: unsupported provider payload");
      return payload;
    }
    const prepare = () => {
      let next = payload;
      if (Array.isArray(payload.tools)) next = { ...next, tools: payload.tools.map(decorate) };
      if (isRecord(payload.config) && Array.isArray(payload.config.tools)) {
        next = { ...next, config: { ...payload.config, tools: payload.config.tools.map(decorate) } };
      }
      if (isRecord(payload.context) && Array.isArray(payload.context.tools)) {
        next = { ...next, context: { ...payload.context, tools: payload.context.tools.map(decorate) } };
      }
      if (isRecord(payload.toolConfig) && Array.isArray(payload.toolConfig.tools)) {
        next = { ...next, toolConfig: { ...payload.toolConfig, tools: payload.toolConfig.tools.map(decorate) } };
      }
      if (Array.isArray(payload.input)) next = { ...next, input: payload.input.map((item) =>
        isRecord(item) && item.type === "tool_search_output" && Array.isArray(item.tools) ? { ...item, tools: item.tools.map(decorate) } : item) };
      if (Array.isArray(payload.messages)) next = { ...next, messages: payload.messages.map((item) =>
        isRecord(item) && item.role === "system" && Array.isArray(item.tools) ? { ...item, tools: item.tools.map(decorate) } : item) };
      return next;
    };
    const next = prepare();
    for (const {name, output, key, replacement} of candidates) {
      if (blocked.has(name)) continue;
      output[key] = replacement;
      owned.set(name, policy.maxLength);
    }
    if (!this.response) this.pending = {owned, declarations};
    return next;
  }

  /** Pi awaits message_end before native argument preparation and validation. */
  prepareMessage(message: unknown): unknown {
    if (!isRecord(message)) return message;
    const prior = this.finished.get(message);
    if (prior) return prior;
    if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
    const offer = this.response;
    this.pending = this.response = undefined;
    const purposes = new Map<string, string>();
    let changed = false;
    const content = message.content.map((part: unknown) => {
      if (!isRecord(part) || part.type !== "toolCall" || typeof part.name !== "string") return part;
      const maxLength = offer?.owned.get(part.name);
      if (maxLength === undefined) return part;
      const args = part.arguments;
      if (!isRecord(args) || !Object.hasOwn(args, INTENT_FIELD)) return part;
      const {[INTENT_FIELD]: candidate, ...clean} = args;
      const text = normalizeIntent(candidate, maxLength);
      if (text && typeof part.id === "string") purposes.set(part.id, text);
      changed = true;
      return {...part, arguments: clean};
    });

    const prepared = changed ? {...message, content} : message;
    this.finished.set(message, prepared);
    this.finished.set(prepared, prepared);
    const accepted = this.calls.finalize(message, prepared, purposes, offer?.declarations ?? new Map());
    if (accepted.length) {
      try { this.persist(accepted); }
      catch (error) {
        try { this.onPersistenceError(error); } catch { /* The handoff still belongs to Pi. */ }
      }
    }
    return prepared;
  }
}
