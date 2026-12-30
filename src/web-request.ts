import { INTENT_FIELD, isRecord } from "./intent.ts";
import { displayMetadata, inspectControls, inspectOption } from "./control-options.ts";
import { directObject, effectiveOptions, optionShape, provesNoDefault } from "./schema-capability.ts";

interface Section { readonly required: string[]; readonly options: string[] }
const query = {required: ["q"], options: ["recency", "domains"]};
const sections = {
  search_query: query,
  image_query: query,
  open: {required: ["ref_id"], options: ["lineno"]},
  click: {required: ["ref_id", "id"], options: []},
  find: {required: ["ref_id", "pattern"], options: []},
} satisfies Record<string, Section>;

export const standardWeb = {type: "object", properties: Object.fromEntries(
  Object.entries(sections).map(([key, {required}]) => [key, {type: "array", items: {type: "object", required,
    properties: Object.fromEntries(required.map(name => [name, {type: name === "id" ? "number" : "string"}]))}}]))};

export type WebAction = keyof typeof sections;
export interface WebRequest {
  readonly actions: readonly {kind: WebAction; count: number}[];
  readonly otherInput: boolean;
  readonly incomplete?: true;
  readonly query: string | undefined;
}

function webIndex(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validLength(node: Record<string, unknown> | undefined, length: number): boolean {
  return (node?.minItems === undefined || typeof node.minItems === "number" && Number.isInteger(node.minItems) &&
      node.minItems >= 0 && length >= node.minItems) &&
    (node?.maxItems === undefined || typeof node.maxItems === "number" && Number.isInteger(node.maxItems) && length <= node.maxItems);
}

function sectionItem(key: WebAction, field: unknown, root: unknown) {
  const shape = optionShape(field, "array");
  const item = shape?.node.items;
  if (!shape || !directObject(item)) return undefined;
  const options = inspectControls(item, shape.node.$id === undefined && !Object.hasOwn(item, "$id") ? root : null);
  return sections[key].required.every(name => {
    const option = options.get(name);
    return option?.scalar(name === "id" ? "number" : "string") && !option.encoded;
  }) ? {shape, item, options} : undefined;
}

function scalarOption(option: ReturnType<typeof inspectOption> | undefined, type: "string" | "number", value: unknown) {
  if (typeof value === "number" && value < 0) return false;
  if (!option) return type === "string" ? typeof value === "string" : Number.isFinite(value);
  return option.scalar(type) && !option.encoded && option.accepts(value);
}

// Pi walks literal properties and items when omitting nulls, not a chosen union branch.
// The concrete branch proves the action shape, but not omission of its nested inputs.
function knownOption(key: string, field: unknown, value: unknown, root: unknown, implicit: boolean,
  section: ReturnType<typeof sectionItem>): boolean {
  if (key === INTENT_FIELD) return displayMetadata(inspectOption(field, key, root), value);
  if (Object.hasOwn(sections, key)) {
    if (value !== null && (!Array.isArray(value) || value.length)) return false;
    return !!section && (value === null ? section.shape.nullable : validLength(section.shape.node, 0));
  }
  switch (key) {
    case "response_length":
    case "max_output_tokens": {
      const option = field === undefined ? undefined : inspectOption(field);
      return scalarOption(option, key === "response_length" ? "string" : "number", value);
    }
    case "settings": {
      const shape = optionShape(field, "object");
      if (value === null) return shape?.nullable === true;
      if (!isRecord(value) || !shape || !isRecord(shape.node.properties)) return false;
      const properties = shape.node.properties;
      const supplied = {...value};
      const settings = shape.node === field ? effectiveOptions({properties, required: shape.node.required}, supplied) : supplied;
      const size = "search_context_size";
      const option = Object.hasOwn(properties, size) ? inspectOption(properties[size]) : undefined;

      // Strict conversion can add required nullable keys without rewriting an empty default.
      if (shape.node.required?.some(name => !Object.hasOwn(settings, name) &&
          !(implicit && name === size && scalarOption(option, "string", null))) ||
          Object.keys(settings).some(name => name !== size)) return false;
      if (Object.hasOwn(settings, size) && (shape.node.additionalProperties === false && !option ||
          !scalarOption(option, "string", settings[size]))) return false;
      return !otherDefaults(properties, settings, shape.node.$id === undefined ? root : null,
        (name, input) => name === size && scalarOption(option, "string", input));
    }
    default: return false;
  }
}

function overridesDefault(args: Record<string, unknown>, key: string) {
  return Object.hasOwn(args, key) && args[key] !== null;
}

function otherDefaults(fields: Record<string, unknown>, args: Record<string, unknown>, root: unknown,
  known: (key: string, value: unknown, implicit: boolean) => boolean) {
  for (const key of Object.keys(fields)) {
    if (overridesDefault(args, key)) continue;
    const field = fields[key];
    if (provesNoDefault(field)) continue;
    const option = inspectOption(field, key, root);
    if (option.incomplete || option.defaults.some(value => !known(key, value, true))) return true;
  }
  return false;
}

/** A compound web interface can identify a call before its action list arrives. */
export function webInterface(parameters: unknown) {
  if (!directObject(parameters)) return undefined;
  const admitted = new Map<string, NonNullable<ReturnType<typeof sectionItem>>>();
  let onlyActions = true;
  for (const [key, field] of Object.entries(parameters.properties)) {
    if (Object.hasOwn(sections, key)) {
      const section = sectionItem(key as WebAction, field, parameters);
      if (section) admitted.set(key, section);
      else onlyActions = false;
    } else if (!["response_length", "max_output_tokens", "settings"].includes(key) &&
        !displayMetadata(inspectOption(field, key, parameters), undefined)) onlyActions = false;
  }
  return {parameters, admitted, fixed: onlyActions && admitted.size > 0};
}

/** Each section contributes independently; unknown input never becomes an action or a target. */
export function webActions(declaration: ReturnType<typeof webInterface>, args: Record<string, unknown> | undefined): WebRequest | undefined {
  if (!declaration || !args) return undefined;
  const {parameters, admitted} = declaration;
  try {
    const fields = parameters.properties;
    const actions: {kind: WebAction; count: number}[] = [];
    const known = (key: string, value: unknown, implicit = false) =>
      (parameters.additionalProperties !== false || Object.hasOwn(fields, key)) &&
      knownOption(key, fields[key], value, parameters, implicit, admitted.get(key));
    let otherInput = !!parameters.required?.some(key => !Object.hasOwn(args, key)) ||
      otherDefaults(fields, args, parameters, known);
    let queryText: string | undefined;

    for (const key of Object.keys(args)) {
      if (known(key, args[key])) continue;
      if (!Object.hasOwn(sections, key)) {
        otherInput = true;
        continue;
      }
      const kind = key as WebAction;
      const values = args[kind];
      const field = fields[kind];
      const section = admitted.get(kind);
      if (!section || !Array.isArray(values)) {
        otherInput = true;
        continue;
      }

      const {item, options: modifiers} = section;
      const {required, options}: Section = sections[kind];
      if (!validLength(section.shape.node, values.length)) otherInput = true;

      let domains: ReturnType<typeof optionShape>;
      let domain: ReturnType<typeof inspectOption> | undefined;
      const validOption = (name: string, value: unknown) => {
        if (!options.includes(name) || item.additionalProperties === false && !modifiers.has(name)) return false;
        if (name !== "domains") {
          return (name !== "lineno" || value === null || webIndex(value)) && scalarOption(modifiers.get(name), "number", value);
        }

        domains ??= optionShape(item.properties.domains, "array");
        if (value === null) return domains?.nullable === true;
        if (!Array.isArray(value) || !domains && modifiers.has(name)) return false;
        if (!validLength(domains?.node, value.length) ||
            domains?.node.uniqueItems === true && value.length > 1 && new Set(value).size !== value.length) return false;
        if (domains?.node.items !== undefined) domain ??= inspectOption(domains.node.items);
        return value.every(entry => typeof entry === "string" && entry.trim() && scalarOption(domain, "string", entry));
      };

      const distinct = section.shape.node.uniqueItems === true && values.length > 1 ? new Set<string>() : undefined;
      let count = 0;
      for (const raw of values) {
        if (!isRecord(raw)) { otherInput = true; continue; }
        const entry = {...raw};
        const value = isRecord(field) && field.items === item ? effectiveOptions(item, entry) : entry;
        if (item.required?.some(name => !Object.hasOwn(value, name)) ||
            !required.every(name => Object.hasOwn(value, name) && modifiers.get(name)?.accepts(value[name]) &&
              (name === "id" ? webIndex(value[name])
              : typeof value[name] === "string" && value[name].trim()))) {
          otherInput = true;
          continue;
        }

        count++;
        if ((kind === "search_query" || kind === "image_query") && typeof value.q === "string") queryText = value.q;
        for (const name of Object.keys(value)) {
          if (!required.includes(name) && !validOption(name, value[name])) otherInput = true;
        }
        for (const [name, option] of modifiers) {
          if (!overridesDefault(value, name) && (option.incomplete || option.defaults.some(input => !validOption(name, input)))) otherInput = true;
        }

        // Recognized items have scalar fields and ordered domain lists. Object key order is immaterial.
        if (distinct && !otherInput) distinct.add(JSON.stringify(value, [...required, ...options]));
      }
      if (distinct && distinct.size !== count) otherInput = true;
      if (count) actions.push({kind, count});
    }

    if (!actions.length) return undefined;
    return {actions, otherInput, query: actions.length === 1 && actions[0]?.count === 1 ? queryText : undefined};
  } catch { return undefined; }
}
