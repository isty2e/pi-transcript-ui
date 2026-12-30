import { INTENT_FIELD, isRecord } from "./intent.ts";
import { displayMetadata, inspectControls, inspectOption, reportedOption, type Controls } from "./control-options.ts";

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

interface ShellDeclaration {
  kind: "session" | "launch";
  fields: Controls;
  schema: {properties: Record<string, unknown>; required: string[]};
  closed: boolean;
}

export type RequestDeclaration = {kind: "web" | "unresolved-session"} | ShellDeclaration;

export function isShellSessionTool(name: string): boolean {
  return name === "exec_command" || name === "write_stdin";
}

const webActions = ["search_query", "image_query", "open", "click", "find"] as const;
const namedWeb = (name: string) => name === "web.run" || name === "web_run" || name === "web__run";

/** A declaration can justify withholding input even when no action can be attributed. */
export function requestDeclaration(name: string, {source: parameters, controls}: ParameterSchema): RequestDeclaration | undefined {
  const web = namedWeb(name);
  const historical = isShellSessionTool(name) ? {kind: "unresolved-session"} as const
    : web ? {kind: "web"} as const : undefined;
  try {
    if (!isRecord(parameters) || !isRecord(parameters.properties)) return historical;
    const fields = parameters.properties;
    const compound = (Object.hasOwn(fields, "search_query") || Object.hasOwn(fields, "image_query")) &&
      Object.hasOwn(fields, "open") && Object.hasOwn(fields, "click") && Object.hasOwn(fields, "find") &&
      webActions.some(key =>
        Object.hasOwn(fields, key) && directObject(optionShape(fields[key], "array")?.node.items));
    const required = parameters.required;
    if (Array.isArray(required) && required.length <= 64 &&
        (required.includes("cmd") || required.includes("session_id") || required.includes("sessionId")) &&
        Object.keys(fields).length <= 64) {
      const options = inspectControls({properties: fields}, parameters);
      const session = sessionEvidence(required, options);
      const launch = required.includes("cmd") && declaresLaunch(name, options);
      if (session || launch) {
        if (compound || session === "conflict" || session && launch || !controls) return {kind: "unresolved-session"};
        return {kind: session ? "session" : "launch", fields: options, schema: {properties: fields, required},
          closed: parameters.additionalProperties === false};
      }
    }
    if (historical?.kind === "unresolved-session" &&
        ["cmd", "session_id", "sessionId", "chars", "chars_b64", "binary"].some(key => Object.hasOwn(fields, key))) return historical;
    if (compound || web && webActions.some(key => Object.hasOwn(fields, key))) return {kind: "web"};
  } catch {
    return historical;
  }
}

// Only a declared choice needs selector evidence. Validation of unrelated
// options (including undeclared keys) cannot change a fixed operation.
function selectsLaunch(fields: Controls, required: readonly string[], command: "cmd" | "command",
    args: Record<string, unknown>, complete: boolean) {
  const role = fields.get(command);
  if (!role?.scalar("string") || role.encoded || role.stringChoices || !required.includes(command)) return false;
  if (role.accepts(null) && (!Object.hasOwn(args, command) || typeof args[command] !== "string")) return false;
  if (required.some(key => !fields.has(key))) return false;

  for (const [key, field] of fields) {
    if (key === command || displayMetadata(field, undefined)) continue;
    if (field.incomplete || (key === "cmd" || key === "command") && field.possible("string")) return false;
    if (command === "cmd" ? key === "shell" || launchOption(fields, key) : key === "timeout" && field.scalar("number")) continue;

    const supplied = Object.hasOwn(args, key);
    const inspection = (key === "dry_run" || key === "inspect") && field.scalar("boolean");
    if (supplied && inspection && args[key] === false && field.accepts(false)) continue;
    if (supplied || !complete || required.includes(key)) return false;
    if (field.defaults.some(value => !inspection || value !== false || !field.accepts(value))) return false;
  }
  return command !== "cmd" || !launchRoles.some(group => group.length > 1 && group.every(key => launchOption(fields, key)) &&
    (!complete || group.some(key => Object.hasOwn(args, key))));
}

export function launchRequest(fields: Controls, args: Record<string, unknown>, required: string[], complete: boolean) {
  if (!selectsLaunch(fields, required, "cmd", args, complete)) return undefined;
  const value = Object.getOwnPropertyDescriptor(args, "cmd")?.value;
  return {command: typeof value === "string" && fields.get("cmd")!.accepts(value) ? value : null};
}

// The trace is a possible contradiction, never a source of arguments.
export function launchReportGuard(input: Record<string, unknown>) {
  const keys = Object.keys(input);
  const options: Record<string, unknown> = {};
  for (const key of keys) {
    if (key !== "cmd" && key !== INTENT_FIELD && !launchOptions.has(key)) continue;
    options[key] = reportedOption(input[key]);
  }
  const size = keys.length;

  return ({fields, schema, closed}: ShellDeclaration) => {
    if (closed && size !== Object.keys(options).filter(key => fields.has(key)).length) return false;
    const effective = effectiveOptions(schema, options);
    if (schema.required.some(key => !Object.hasOwn(effective, key))) return false;
    for (const [key, field] of fields) {
      if (Object.hasOwn(effective, key) && field.contradicts(effective[key])) return false;
    }
    return true;
  };
}

export function fixedScript(name: string, parameters: unknown): boolean {
  return scriptInterface(name, () => parameterSchema(parameters)).fixed;
}

export function scriptInterface(name: string, read: () => ParameterSchema) {
  if (name !== "exec" && name !== "codemode") return {fixed: false, nativeInput: false};
  const {direct, controls} = read();
  if (!controls) return {fixed: false, nativeInput: name === "codemode"};
  const {properties, required} = controls;
  if (!Object.hasOwn(properties, "code")) return {fixed: false, nativeInput: false};
  const code = properties.code;
  const fixed = !!direct && !!required?.includes("code") && required.every(key => Object.hasOwn(properties, key)) &&
    isRecord(code) && code.type === "string" && Object.entries(properties).every(([key, field]) =>
      key === "code" || displayMetadata(inspectOption(field, key, controls), undefined));
  const nativeInput = name === "codemode" && (fixed || inspectOption(code, "code", controls).possible("string"));
  return {fixed, nativeInput};
}

export function nativeScript(name: string, parameters: unknown, args: unknown, complete: boolean,
  fixed: boolean): boolean {
  if (name !== "codemode") return false;
  if (parameters !== undefined) return fixed;
  return complete && isRecord(args) && typeof args.code === "string" && Object.hasOwn(args, "code") &&
    Object.keys(args).every(key => key === "code");
}

const exploreOptions = {path: "string", limit: "number"} as const;
const conventional = {
  bash: {operation: "run", options: {command: "string", timeout: "number"}},
  powershell: {operation: "run", options: {command: "string", timeout: "number"}},
  grep: {operation: "content-search", options: {...exploreOptions, pattern: "string", glob: "string", ignoreCase: "boolean", literal: "boolean", context: "number"}},
  find: {operation: "path-search", options: {...exploreOptions, pattern: "string"}},
  ls: {operation: "list", options: exploreOptions},
} as const;

const text = {type: "string"}, number = {type: "number"};
const object = (properties: Record<string, unknown>, ...required: string[]) => ({type: "object", properties, required});
const standard = new Map([
  ["read", object({path: text, offset: number, limit: number}, "path")],
  ["write", object({path: text, content: text}, "path", "content")],
  ["edit", object({path: text, edits: {type: "array", items: object({oldText: text, newText: text}, "oldText", "newText")}}, "path", "edits")],
  ["apply_patch", object({input: text}, "input")],
  ["exec_command", object({cmd: text, shell: text}, "cmd")],
  ["write_stdin", object({session_id: number, chars: text, chars_b64: text, terminate: {type: "boolean"},
    yield_time_ms: number, yield_until: text, max_output_tokens: number, max_output_bytes: number}, "session_id")],
]);
for (const [name, {options, operation}] of Object.entries(conventional)) {
  const fields = Object.fromEntries(Object.entries(options).map(([key, type]) => [key, {type}]));
  standard.set(name, object(fields, ...operation === "run" ? ["command"] : operation === "list" ? [] : ["pattern"]));
}

export function standardParameters(name: string, web: unknown) {
  return namedWeb(name) ? web : standard.get(name);
}

export function conventionalOperation(name: string, {controls: parameters}: ParameterSchema) {
  if (!Object.hasOwn(conventional, name)) return undefined;
  const {operation, options: fieldsByName} = conventional[name as keyof typeof conventional];
  const options: Readonly<Record<string, string>> = fieldsByName;
  const launch = operation === "run";
  const target = launch ? "command" : operation === "list" ? undefined : "pattern";
  if (!parameters) return undefined;
  const required = parameters.required ?? [];
  const fields = inspectControls(parameters);
  if (launch) return fields.get("command")?.possible("string") ? {operation, selected: (args: Record<string, unknown>, complete: boolean) =>
    selectsLaunch(fields, required, "command", args, complete)} : undefined;

  if (target && !required.includes(target) || required.some(key => !fields.has(key)) ||
      !fields.has(target ?? "path") || required.some(key => key !== target && !fields.get(key)?.intent)) return undefined;
  for (const [key, option] of fields) {
    if (displayMetadata(option, undefined)) continue;
    if (!Object.hasOwn(options, key) || !option.scalar(options[key] as "string" | "number" | "boolean") ||
        option.encoded || option.accepts(null) || key === "path" && option.defaults.some(value => value !== ".")) return undefined;
  }
  return {operation, selected: () => true};
}

const objectKeywords = new Set([...keywords, "$defs"]);

function parameterObject(schema: unknown): schema is Record<string, unknown> & {properties: Record<string, unknown>} {
  return isRecord(schema) && schema.type === "object" && isRecord(schema.properties);
}

export function directObject(schema: unknown): schema is {
  properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean; $defs?: unknown;
} {
  return directSchemaNode(schema, objectKeywords) && parameterObject(schema);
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
  properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean;
} {
  return directSchemaNode(schema, controlKeys) && parameterObject(schema);
}

// A usable option list need not have a fully understood subtree, and a
// supported file declaration need not satisfy the narrower control-key set.
export function parameterSchema(source: unknown) {
  const direct = directParameters(source);
  try {
    return {source, direct, controls: controlObject(source) ? source : undefined};
  } catch {
    return {source, direct, controls: undefined};
  }
}

export type ParameterSchema = ReturnType<typeof parameterSchema>;

/** Bounded direct object; no references, compositions or unknown validation keywords. */
export function directParameters(parameters: unknown) {
  try {
    let remaining = 128;
    const supported = (schema: unknown, depth: number): boolean => {
      if (--remaining < 0 || depth > 4 || !directSchemaNode(schema)) return false;
      if (isRecord(schema.properties) && !Object.values(schema.properties).every(field => supported(field, depth + 1))) return false;
      return schema.items === undefined || supported(schema.items, depth + 1);
    };
    return supported(parameters, 0) && parameterObject(parameters) ? parameters : undefined;
  } catch { return undefined; }
}
