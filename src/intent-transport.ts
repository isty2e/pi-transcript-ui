import { INTENT_FIELD, addIntentSchema, hasIntentParameter, intentFromArgs, isRecord, type IntentPolicy, type IntentRecord } from "./intent.ts";

import { declarationsFor, type ToolMetadata } from "./tool-declarations.ts";
import { CallHistory, effectiveArguments, uniqueIds } from "./transcript/calls.ts";
export { INTENT_ENTRY } from "./transcript/calls.ts";

interface Offer {
  readonly owned: ReadonlyMap<string, IntentPolicy>;
  readonly declarations: ReadonlyMap<string, unknown>;
}

/** Owns only model-request additions; native tool definitions and validators are untouched. */
export class IntentTransport {
  readonly calls = new CallHistory();
  private pending: Offer | undefined;
  private response: Offer | undefined;
  private finished = new WeakMap<object, object>();
  private augmentedSchemas = new WeakMap<object, Record<string, unknown>>();
  constructor(private readonly persist: (records: readonly IntentRecord[]) => void,
    private readonly onPersistenceError: (error: unknown) => void = (error) => console.error("transcript-ui intent was not persisted:", error)) {}

  resetRun() {
    this.pending = this.response = undefined;
    this.calls.closeTurn();
  }

  restore(entries: readonly unknown[]) {
    this.resetRun();
    this.finished = new WeakMap();
    this.calls.restore(entries);
  }

  start(message: unknown, tools: readonly ToolMetadata[] = []) {
    if (!isRecord(message) || message.role !== "assistant") return;
    this.response = this.pending ?? {owned: new Map(), declarations: declarationsFor(tools)};
    this.pending = undefined;
    this.calls.start(message, this.response.declarations);
  }

  preparePayload(payload: unknown, tools: readonly ToolMetadata[], policy: IntentPolicy, warn: (message: string) => void): unknown {
    const declarations = declarationsFor(tools);
    if (!this.response) this.pending = {owned: new Map(), declarations};
    const blocked = new Set<string>();
    const owned = new Map<string, IntentPolicy>();
    const known = new Map(tools.map((tool) => [tool.name, tool]));
    const foldedNames = new Map<string, ToolMetadata | undefined>();
    for (const tool of tools) {
      const folded = tool.name.toLowerCase();
      foldedNames.set(folded, foldedNames.has(folded) ? undefined : tool);
    }
    const decorate = (item: unknown): unknown => {
      if (!isRecord(item)) return item;
      if (isRecord(item.function)) return { ...item, function: decorate(item.function) };
      if (Array.isArray(item.functionDeclarations)) return { ...item, functionDeclarations: item.functionDeclarations.map(decorate) };
      if (isRecord(item.toolSpec)) return { ...item, toolSpec: decorate(item.toolSpec) };
      const name = item.name ?? (item.type === "custom" && isRecord(item.custom) ? item.custom.name : undefined);
      if (typeof name !== "string") return item;
      const tool = known.get(name) ?? foldedNames.get(name.toLowerCase());
      if (!tool) return item;
      if (blocked.has(tool.name)) return item;
      const skip = () => { blocked.add(tool.name); return item; };
      if (!declarations.get(tool.name) || hasIntentParameter(tool.parameters)) return skip();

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
      const schema = this.augmentedSchemas.get(received) ?? received;
      const replaceSchema = (replacement: Record<string, unknown>) => ({ ...item,
        [key]: key === "inputSchema" ? { ...(outer as Record<string, unknown>), json: replacement } : replacement });
      if (!policy.enabled) return schema === received ? item : replaceSchema(schema);
      if (hasIntentParameter(schema)) return skip();
      const rootConstraints = ["$ref", "$dynamicRef", "$recursiveRef", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "dependentSchemas", "dependentRequired", "dependencies", "propertyNames", "patternProperties", "minProperties", "maxProperties", "enum", "const", "unevaluatedProperties"];
      if (rootConstraints.some((key) => Object.hasOwn(schema, key)) ||
          (schema.type !== undefined && schema.type !== "object") || (schema.type === undefined && !isRecord(schema.properties))) {
        return skip();
      }
      // Responses defaults to strict normalization (including Pi Codex's null).
      // Completions and untyped provider declarations do not share that default.
      const nullableRequired = item.strict === true || (item.type === "function" && key === "parameters" && item.strict == null);
      const next = addIntentSchema(schema, policy, nullableRequired);
      this.augmentedSchemas.set(next, schema);
      owned.set(tool.name, { ...policy });
      return replaceSchema(next);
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
    let next = prepare();
    if ([...owned.keys()].some(name => blocked.has(name))) {
      owned.clear();
      next = prepare();
    }
    if (!this.response) this.pending = {owned, declarations};
    return next;
  }

  /** Pi awaits message_end before native argument preparation and validation. */
  prepareMessage(message: unknown): unknown {
    if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return message;
    const prior = this.finished.get(message);
    if (prior) return prior;
    const offer = this.response;
    this.pending = this.response = undefined;
    const unique = uniqueIds(message.content);
    const purposes = new Map<string, string>();
    let changed = false;
    const content = message.content.map((part: unknown) => {
      if (!isRecord(part) || part.type !== "toolCall" || typeof part.name !== "string") return part;
      const policy = offer?.owned.get(part.name);
      if (!policy || !isRecord(part.arguments) || !Object.hasOwn(part.arguments, INTENT_FIELD)) return part;
      const args = effectiveArguments(message, part);
      if (args && typeof part.id === "string" && unique.has(part.id)) {
        const text = intentFromArgs(args, policy.maxLength);
        if (text) purposes.set(part.id, text);
      }
      const {[INTENT_FIELD]: _purpose, ...clean} = part.arguments;
      changed = true;
      return {...part, arguments: clean};
    });

    const prepared = changed ? {...message, content} : message;
    this.finished.set(message, prepared);
    this.finished.set(prepared, prepared);
    this.calls.finalize(message, prepared, purposes, offer?.declarations ?? new Map());
    if (purposes.size) {
      try { this.persist(Array.from(purposes, ([toolCallId, text]) => ({toolCallId, text, source: "model"}))); }
      catch (error) {
        try { this.onPersistenceError(error); } catch { /* The handoff still belongs to Pi. */ }
      }
    }
    return prepared;
  }
}
