import { isRecord } from "./intent.ts";
import { displayMetadata, inspectControls, type Controls } from "./control-options.ts";

const keywords = new Set(["type", "properties", "required", "items", "additionalProperties", "description", "title", "$schema", "$id", "default", "examples", "deprecated", "readOnly", "writeOnly", "minimum", "maximum", "minLength", "maxLength", "pattern", "format", "minItems", "maxItems", "uniqueItems", "enum", "const"]);

function plainSchema(schema: unknown): schema is Record<string, unknown> {
  if (!isRecord(schema)) return false;
  const prototype = Object.getPrototypeOf(schema);
  return prototype === Object.prototype || prototype === null;
}

/** Check one declaration without depending on unrelated option subtrees. */
function directSchemaNode(schema: unknown, allowed = keywords): schema is Record<string, unknown> & {required?: string[]} {
  if (!plainSchema(schema) || !Object.hasOwn(schema, "type")) return false;
  const keys = Object.keys(schema);
  if (keys.length > 64 || keys.some(key => !allowed.has(key))) return false;
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length > 64 ||
    !schema.required.every(key => typeof key === "string"))) return false;
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") return false;
  return schema.properties === undefined || isRecord(schema.properties) && Object.keys(schema.properties).length <= 64;
}

// Only the option and its same-instance alternatives can supply its default.
// A default on a property or array item never supplies the container.
function directWithoutDefault(field: unknown): boolean {
  return plainSchema(field) && Object.getOwnPropertyNames(field).every(key => key !== "default" && keywords.has(key));
}

export function provesNoDefault(field: unknown): boolean {
  if (!isRecord(field) || !Array.isArray(field.anyOf)) return directWithoutDefault(field);
  if (!plainSchema(field) || !field.anyOf.length || field.anyOf.length > 64 ||
      Object.getOwnPropertyNames(field).some(key => key !== "anyOf" && key !== "description")) return false;
  for (const branch of field.anyOf) if (!directWithoutDefault(branch)) return false;
  return true;
}

function excludesNull(field: unknown): boolean {
  let remaining = 128;
  function check(node: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 4 || !isRecord(node) || Object.hasOwn(node, "$ref")) return false;
    if (node.const !== undefined) return node.const !== null;
    if (Array.isArray(node.enum)) return node.enum.length > 0 && node.enum.length <= 64 && !node.enum.includes(null);
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (types.length && types.length <= 64 && types.every(type => typeof type === "string" &&
        /^(string|number|integer|boolean|object|array)$/.test(type))) return true;
    for (const union of [node.anyOf, node.oneOf]) {
      if (Array.isArray(union) && union.length && union.length <= 64 && union.every(branch => check(branch, depth + 1))) return true;
    }
    return Array.isArray(node.allOf) && node.allOf.length <= 64 && node.allOf.some(branch => check(branch, depth + 1));
  }
  return check(field, 0);
}

// Pi strips optional nulls that the declaration excludes. Never edit the input used for trace matching.
export function effectiveOptions(schema: {properties: Record<string, unknown>; required?: string[] | undefined}, args: Record<string, unknown>) {
  let copy: Record<string, unknown> | undefined;
  for (const key of Object.keys(args)) {
    if (args[key] !== null || schema.required?.includes(key) || !Object.hasOwn(schema.properties, key)) continue;
    if (!excludesNull(schema.properties[key])) continue;
    copy ??= {...args};
    delete copy[key];
  }
  return copy ?? args;
}

const launchNames = new Set(["exec_command", "bash"]);
const launchRoles = [["workdir", "cwd"], ["tty", "pty"], ["shell"], ["yield_time_ms"]];
const launchOptions = new Map<string, "string" | "boolean" | "number">([
  ["workdir", "string"], ["cwd", "string"], ["shell", "string"], ["tty", "boolean"], ["pty", "boolean"],
  ["yield_time_ms", "number"], ["timeout_ms", "number"], ["login", "boolean"], ["on_exit", "string"],
  ["cols", "number"], ["rows", "number"], ["max_output_tokens", "number"], ["max_output_bytes", "number"],
]);

function launchOption(fields: Controls, key: string) {
  const type = launchOptions.get(key), field = fields.get(key);
  return type && field?.scalar(type) && !field.encoded;
}

function declaresLaunch(name: string, fields: Controls) {
  const cmd = fields.get("cmd");
  if (!cmd?.scalar("string") || cmd.stringChoices || cmd.encoded) return false;
  return launchNames.has(name) || launchRoles.some(group => group.filter(key => launchOption(fields, key)).length === 1);
}

function sessionEvidence(required: readonly string[], fields: Controls) {
  if (!required.includes("session_id") && !required.includes("sessionId")) return undefined;
  const targets = ["session_id", "sessionId"].filter(key => required.includes(key)).map(key => fields.get(key));
  const binary = fields.get("binary");
  const inputs = [fields.get("chars"), fields.get("chars_b64"), binary?.base64 ? binary : undefined];
  if (targets.some(f => f?.typed("number")) && inputs.some(f => f?.typed("string"))) return "session";
  const possibleInput = inputs.some(f => f?.possible("string")) || binary?.encoded && binary.possible("string");
  if (targets.some(f => f?.possible("number")) && possibleInput) return "conflict";
}

export type RequestDeclaration =
  | {kind: "web" | "conflict"}
  | {kind: "session" | "launch"; fields: Controls; schema: {properties: Record<string, unknown>; required: string[]}};

/** A declaration can justify withholding input even when no action can be attributed. */
export function requestDeclaration(name: string, parameters: unknown): RequestDeclaration | undefined {
  try {
    if (!isRecord(parameters) || !isRecord(parameters.properties)) return undefined;
    const fields = parameters.properties;
    const compound = (Object.hasOwn(fields, "search_query") || Object.hasOwn(fields, "image_query")) &&
      Object.hasOwn(fields, "open") && Object.hasOwn(fields, "click") && Object.hasOwn(fields, "find") &&
      ["search_query", "image_query", "open", "click", "find"].some(key =>
        Object.hasOwn(fields, key) && directObject(optionShape(fields[key], "array")?.node.items));
    const required = parameters.required;
    if (Array.isArray(required) && required.length <= 64 &&
        (required.includes("cmd") || required.includes("session_id") || required.includes("sessionId")) &&
        Object.keys(fields).length <= 64) {
      const options = inspectControls({properties: fields}, parameters);
      const session = sessionEvidence(required, options);
      const launch = required.includes("cmd") && declaresLaunch(name, options);
      if (session || launch) {
        if (compound || session === "conflict" || session && launch || !controlObject(parameters)) return {kind: "conflict"};
        return {kind: session ? "session" : "launch", fields: options, schema: {properties: fields, required}};
      }
    }
    if (compound || name === "web_run" || name === "web__run") return {kind: "web"};
  } catch { /* An unreadable declaration is not evidence. */ }
}

export function launchCommand(name: string, fields: Controls, args: Record<string, unknown>, required: string[]): string | undefined {
  if (!Object.hasOwn(args, "cmd") || typeof args.cmd !== "string" || !args.cmd.split("\n", 1)[0]?.trim() ||
      !fields.get("cmd")?.accepts(args.cmd)) return undefined;

  const known = launchNames.has(name);
  for (const [key, field] of fields) {
    // A known launch does not depend on recognizing an optional interpreter for its preview.
    if (key === "cmd" || key === "shell" && known && !required.includes(key)) continue;
    if (field.incomplete || key === "command" && field.possible("string")) return undefined;
    const supplied = Object.hasOwn(args, key);
    const value = supplied ? args[key] : undefined;
    if (displayMetadata(field, value)) continue;
    if (!launchOption(fields, key)) {
      if (supplied || field.defaults.length) return undefined;
      continue;
    }
    if (supplied && (value === undefined || !field.accepts(value) || typeof value === "number" && value < 0)) return undefined;
    if (value == null && !field.defaults.every(field.accepts)) return undefined;
  }

  for (const group of launchRoles) {
    if (group.length > 1 && group.some(key => Object.hasOwn(args, key)) && group.every(key => launchOption(fields, key))) return undefined;
  }
  for (const key of Object.keys(args)) {
    if (fields.has(key) || key === "shell" && known && !required.includes(key)) continue;
    // Older calls may carry a numeric timeout alongside the declared millisecond deadline.
    if (key === "timeout" && launchOption(fields, "timeout_ms") &&
        typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout >= 0) continue;
    return undefined;
  }
  return args.cmd;
}

const objectKeywords = new Set([...keywords, "$defs"]);

export function directObject(schema: unknown): schema is {
  properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean; $defs?: unknown;
} {
  return directSchemaNode(schema, objectKeywords) && schema.type === "object" && isRecord(schema.properties);
}

/** A known option can have one concrete shape plus an explicit inactive null. */
export function optionShape(field: unknown, expected: string) {
  const matches = (type: unknown) => type === expected || expected === "number" && type === "integer";
  if (directSchemaNode(field)) {
    const type = field.type;
    if (matches(type)) return {node: field, nullable: false};
    if (Array.isArray(type) && type.length === 2 && type.includes("null") && type.some(matches))
      return {node: field, nullable: true};
    return undefined;
  }
  if (!isRecord(field)) return undefined;
  const key = Object.hasOwn(field, "anyOf") ? "anyOf" : "oneOf";
  const branches = field[key];
  if (!Array.isArray(branches) || branches.length !== 2 ||
      Object.keys(field).some(name => ![key, "description", "title", "default"].includes(name))) return undefined;
  const [a, b] = branches;
  if (!directSchemaNode(a) || !directSchemaNode(b)) return undefined;
  if (a.type === "null" && matches(b.type)) return {node: b, nullable: true};
  if (b.type === "null" && matches(a.type)) return {node: a, nullable: true};
  return undefined;
}

const controlKeys = new Set(["type", "properties", "required", "additionalProperties", "description", "title",
  "$schema", "$id", "$defs", "$comment", "default", "examples", "deprecated", "readOnly", "writeOnly"]);

export function controlObject(schema: unknown): schema is {
  properties: Record<string, unknown>; required?: string[];
} {
  return directSchemaNode(schema, controlKeys) && schema.type === "object" && isRecord(schema.properties);
}

/** Shared bounded direct-schema gate; does not resolve references or compositions. */
export function supportedDirectSchema(parameters: unknown): boolean {
  try {
    let remaining = 128;
    const supported = (schema: unknown, depth: number): boolean => {
      if (--remaining < 0 || depth > 4 || !directSchemaNode(schema)) return false;
      if (isRecord(schema.properties) && !Object.values(schema.properties).every(field => supported(field, depth + 1))) return false;
      return schema.items === undefined || supported(schema.items, depth + 1);
    };
    return supported(parameters, 0);
  } catch { return false; }
}
