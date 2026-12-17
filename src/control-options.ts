import { INTENT_FIELD, INTENT_SCHEMA_MARKER, isRecord } from "./intent.ts";

type Scalar = "number" | "string" | "boolean";
export type Control = Scalar | "text" | "bytes";
const kinds = {number: 1, string: 2, boolean: 4, null: 8, object: 16, array: 32};
const anyKind = Object.values(kinds).reduce((a, b) => a | b);
const operators = ["anyOf", "oneOf", "allOf"] as const;
const keywords = new Set([...operators, "type", "enum", "const", "format", "contentEncoding", "contentMediaType",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength",
  "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "$comment", "$schema", "$id", "$defs"]);

function kind(type: unknown): number {
  if (type === "integer") return kinds.number;
  return typeof type === "string" && Object.hasOwn(kinds, type) ? kinds[type as keyof typeof kinds] : 0;
}

function valueKind(value: unknown): number {
  return value === null ? kinds.null : Array.isArray(value) ? kinds.array : kind(typeof value);
}

// Only for finding possible defaults, never for proving a role or accepting a value.
// Stay in the original document; nested resources and non-pointer references are opaque.
function localTarget(root: unknown, ref: unknown): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  let path: string[];
  try { path = decodeURIComponent(ref.slice(2)).split("/", 65); }
  catch { return undefined; }
  if (path.length > 64) return undefined;

  let node = root;
  for (const part of path) {
    if ((!isRecord(node) && !Array.isArray(node)) || /~(?![01])/.test(part)) return undefined;
    const name = part.replaceAll("~1", "/").replaceAll("~0", "~");
    node = Object.getOwnPropertyDescriptor(node, name)?.value;
    if (isRecord(node) && typeof node.$id === "string") return undefined;
  }
  return node;
}

const unknownShape = {types: anyKind, intent: false, base64: false};

// Share only the interpretation of bare scalar types. Never retain a provider's
// declaration: the next display revision may reuse and edit the same object.
const bareScalars = new Map(["string", "number", "integer", "boolean"].map(type => {
  const option = analyzeOption({type});
  Object.freeze(option.defaults);
  return [type, Object.freeze(option)] as const;
}));

export function inspectOption(field: unknown, key?: string, root?: unknown) {
  if (key !== INTENT_FIELD && isRecord(field) && typeof field.type === "string" &&
      Object.getPrototypeOf(field) === Object.prototype && Object.keys(field).every(isTypeOrDescription)) {
    const option = bareScalars.get(field.type);
    if (option) return option;
  }
  return analyzeOption(field, key, root);
}

function isTypeOrDescription(name: string): boolean {
  return name === "type" || name === "description";
}

// Possible types are an upper bound. Unknown constraints can compete for a role,
// but cannot authorize a value. A tag must cover every possible string alternative.
function analyzeOption(field: unknown, key?: string, root?: unknown) {
  let remaining = 128, incomplete = false;
  let supported = true, encoded = false, unresolved = false;
  let stringChoices: string[] | undefined;
  const defaults: unknown[] = [];

  function visit(node: unknown, depth: number, document: unknown): typeof unknownShape {
    if (--remaining < 0 || depth > 4) {
      incomplete = true;
      return unknownShape;
    }
    if (typeof node === "boolean") return node ? unknownShape : {...unknownShape, types: 0};
    if (!isRecord(node) || Object.getPrototypeOf(node) !== Object.prototype && Object.getPrototypeOf(node) !== null) {
      incomplete = true;
      return unknownShape;
    }
    // Live TypeBox schemas carry non-enumerable type markers absent from their JSON declaration.
    const keys = Object.keys(node);
    let intent = key === INTENT_FIELD && typeof node.description === "string" &&
      node.description.trimStart().startsWith(INTENT_SCHEMA_MARKER);
    const direct = kind(node.type);
    if (direct && keys.every(isTypeOrDescription)) {
      return {types: direct, intent, base64: false};
    }
    if (keys.length > 64) incomplete = true;
    else if (keys.some(k => !keywords.has(k))) supported = false;
    for (const bound of [node.minimum, node.maximum, node.exclusiveMinimum, node.exclusiveMaximum]) {
      if (bound !== undefined && !Number.isFinite(bound)) supported = false;
    }
    for (const length of [node.minLength, node.maxLength]) {
      if (length !== undefined && (typeof length !== "number" || !Number.isInteger(length) || length < 0)) supported = false;
    }
    if (node.default !== undefined) defaults.push(node.default);
    if (node.format === "byte" || node.format === "binary") encoded = true;
    if (node.format !== undefined && !(key === "yield_until" && node.format === "date-time")) supported = false;
    if (node.contentMediaType !== undefined && node.contentMediaType !== "text/plain") supported = false;

    // These clauses can veto inference, but cannot supply positive type evidence.
    if (node.$id !== undefined) document = undefined;
    if (node.$ref !== undefined) {
      const target = localTarget(document, node.$ref);
      if (target === undefined) unresolved = true;
      else visit(target, depth + 1, document);
    }
    if (node.$dynamicRef !== undefined || node.$recursiveRef !== undefined) unresolved = true;
    if (node.if !== undefined) visit(node.if, depth + 1, document);
    if (node.then !== undefined) visit(node.then, depth + 1, document);
    if (node.else !== undefined) visit(node.else, depth + 1, document);
    if (node.dependentSchemas !== undefined || node.dependencies !== undefined) {
      for (const keyword of ["dependentSchemas", "dependencies"]) {
        const group = node[keyword];
        if (group === undefined) continue;
        if (!isRecord(group) || Object.keys(group).length > 64) {
          incomplete = true;
          continue;
        }
        for (const branch of Object.values(group)) {
          if (keyword === "dependencies" && Array.isArray(branch)) continue;
          visit(branch, depth + 1, document);
        }
      }
    }

    let types = anyKind;
    if (node.type !== undefined) {
      const list = Array.isArray(node.type) ? node.type : [node.type];
      if (!list.length || list.length > 64 || !list.every(type => kind(type))) supported = false;
      else types = list.reduce((mask, type) => mask | kind(type), 0);
    }
    if (node.const !== undefined) types &= valueKind(node.const);
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || !node.enum.length || node.enum.length > 64) supported = false;
      else types &= node.enum.reduce((mask, value) => mask | valueKind(value), 0);
    }
    if (types & kinds.string) {
      if (typeof node.const === "string") (stringChoices ??= []).push(node.const);
      if (Array.isArray(node.enum) && node.enum.length <= 64) {
        for (const choice of node.enum) if (typeof choice === "string") (stringChoices ??= []).push(choice);
      }
    }
    if (node.contentEncoding !== undefined) {
      encoded = true;
      if (node.contentEncoding !== "base64") supported = false;
    }
    let base64 = node.contentEncoding === "base64";

    for (const op of operators) {
      const branches = node[op];
      if (branches === undefined) continue;
      if (!Array.isArray(branches) || !branches.length || branches.length > 64) {
        incomplete = true;
        continue;
      }
      const all = op === "allOf";
      let allowed = all ? anyKind : 0;
      let tagged = !all, binary = !all;
      for (const branch of branches) {
        const child = visit(branch, depth + 1, document);
        allowed = all ? allowed & child.types : allowed | child.types;
        if (child.types & kinds.string) {
          tagged = all ? tagged || child.intent : tagged && child.intent;
          binary = all ? binary || child.base64 : binary && child.base64;
        }
      }
      types &= allowed;
      intent ||= tagged;
      base64 ||= binary;
    }
    return {types, base64, intent};
  }

  const shape = visit(field, 0, root);
  // An opaque alternative cannot add a non-null mode to a null-only intersection.
  if (unresolved && (shape.types & ~kinds.null)) incomplete = true;
  if (incomplete) supported = false;
  const possible = (type: Scalar) => !!(shape.types & kinds[type]);
  const typed = (type: Scalar) => possible(type) && !(shape.types & ~(kinds[type] | kinds.null));
  const scalar = (type: Scalar) => supported && typed(type);
  return {possible, typed, scalar, incomplete, encoded, stringChoices, base64: shape.base64, intent: shape.intent, defaults,
    accepts: (value: unknown) => supported && matchesOption(field, value) === true,
    contradicts: (value: unknown) => !incomplete && matchesOption(field, value, true) === false};
}

// A trace can disprove compatibility without supplying an option for display.
// Keep container kinds and array lengths, never their contents, for later declarations.
export function reportedOption(value: unknown) {
  return Array.isArray(value) ? {arrayLength: value.length} : isRecord(value) ? {} : value;
}

// In a report, opaque constraints leave a possible match, not a definite one.
// In particular, two possible matches do not disprove an exclusive choice.
function matchesOption(field: unknown, value: unknown, reported = false): boolean | undefined {
  if (typeof field === "boolean") return field;
  if (!isRecord(field)) return false;
  const container = reported && isRecord(value);
  const arrayLength = container && typeof value.arrayLength === "number" ? value.arrayLength : undefined;
  const actual = arrayLength === undefined ? valueKind(value) : kinds.array;
  let uncertain = reported && Object.keys(field).some(key =>
    key === "format" || !keywords.has(key) && key !== "minItems" && key !== "maxItems");

  if (field.type !== undefined) {
    const matches = (type: unknown) => kind(type) === actual && (type !== "integer" || Number.isInteger(value));
    if (Array.isArray(field.type) && field.type.length > 64) uncertain = true;
    else if (Array.isArray(field.type) ? !field.type.some(matches) : !matches(field.type)) return false;
  }
  if (field.const !== undefined) {
    if (container ? valueKind(field.const) !== actual : field.const !== value) return false;
    if (container) uncertain = true;
  }
  if (Array.isArray(field.enum)) {
    if (field.enum.length > 64) uncertain = true;
    else if (container) {
      if (!field.enum.some(choice => valueKind(choice) === actual)) return false;
      uncertain = true;
    } else if (!field.enum.includes(value)) return false;
  }

  if (arrayLength !== undefined && (typeof field.minItems === "number" && arrayLength < field.minItems ||
      typeof field.maxItems === "number" && arrayLength > field.maxItems)) return false;
  if (typeof value === "number" && (!Number.isFinite(value) ||
      typeof field.minimum === "number" && value < field.minimum || typeof field.maximum === "number" && value > field.maximum ||
      typeof field.exclusiveMinimum === "number" && value <= field.exclusiveMinimum ||
      typeof field.exclusiveMaximum === "number" && value >= field.exclusiveMaximum)) return false;
  if (typeof value === "string" && (field.minLength !== undefined || field.maxLength !== undefined)) {
    let length = 0;
    const max = typeof field.maxLength === "number" ? field.maxLength : Infinity;
    for (const _ of value) if (++length > max) return false;
    if (typeof field.minLength === "number" && length < field.minLength) return false;
  }

  for (const op of operators) {
    const branches = field[op];
    if (!Array.isArray(branches)) continue;
    let certain = 0, possible = 0;
    for (const branch of branches) {
      const match = matchesOption(branch, value, reported);
      if (match === true) certain++;
      if (match !== false) possible++;
    }
    if (op === "allOf") {
      if (possible !== branches.length) return false;
      if (certain !== branches.length) uncertain = true;
    } else {
      if (!possible || op === "oneOf" && certain > 1) return false;
      if (!certain || op === "oneOf" && possible > 1) uncertain = true;
    }
  }
  return uncertain ? undefined : true;
}

function neutral(role: Control, value: unknown): boolean {
  if (value === null) return true;
  if (role === "text" || role === "bytes") return value === "";
  if (role === "boolean") return value === false;
  return role === "number" && typeof value === "number" && Number.isFinite(value) && value >= 0;
}

type Option = ReturnType<typeof inspectOption>;
export type Controls = ReadonlyMap<string, Option>;

export function inspectControls(schema: {properties: Record<string, unknown>}, root: unknown = schema): Controls {
  const options = new Map<string, Option>();
  for (const key of Object.keys(schema.properties)) {
    options.set(key, inspectOption(Object.getOwnPropertyDescriptor(schema.properties, key)?.value, key, root));
  }
  return options;
}

export function displayMetadata(option: Option, value: unknown): boolean {
  if (value !== undefined && value !== null && typeof value !== "string") return false;
  return option.intent && option.scalar("string") && !option.encoded && option.defaults.every(option.accepts) &&
    (value === undefined || option.accepts(value));
}

// A neutral default never supplies a required field or becomes an explicit option for an exclusive stop.
export function activeControls(fields: Controls | undefined, args: Record<string, unknown>,
  roles: ReadonlyMap<string, Control>, complete = true): Record<string, string | number | boolean> | undefined {
  const active: Record<string, string | number | boolean> = {};
  for (const key of fields?.keys() ?? Object.keys(args)) {
    const supplied = Object.hasOwn(args, key);
    const value = supplied ? args[key] : undefined;
    const option = fields?.get(key);
    if (option?.incomplete) return undefined;
    if (option && displayMetadata(option, value)) continue;
    // Historical waits may have no declaration. The matching cell receipt is still mandatory.
    if (!fields && key === INTENT_FIELD && (typeof value === "string" || value === null)) continue;

    const role = roles.get(key);
    if (!role) {
      if (supplied || option?.defaults.length || !complete) return undefined;
      continue;
    }
    const type = role === "text" || role === "bytes" ? "string" : role;
    if (option && (!option.scalar(type) || option.encoded && role !== "bytes")) return undefined;
    if (value == null && option?.defaults.some(d => !neutral(role, d) || !option.accepts(d))) return undefined;
    if (value === undefined) {
      if (supplied && role !== "text" || !complete && type !== "number") return undefined;
      continue;
    }
    if (option && !option.accepts(value)) return undefined;
    if (value === null) continue;
    if (typeof value !== type || !(typeof value === "string" || typeof value === "boolean" ||
        typeof value === "number" && Number.isFinite(value) && value >= 0)) return undefined;
    active[key] = value;
  }
  if (fields && Object.keys(args).some(key => !fields.has(key))) return undefined;
  return active;
}
