import { isRecord } from "./intent.ts";
import type { ParameterSchema } from "./schema-capability.ts";

export type FileMutation = Readonly<{ pathKey: "path" | "file_path" } & (
  { action: "Write"; shape: "content" } |
  { action: "Edit"; shape: "edits" | "replacement"; oldKey: "oldText" | "old_string"; newKey: "newText" | "new_string" }
)>;

const mutationKeys = ["content", "edits", "oldText", "newText", "old_string", "new_string"];

export function mutationCapability(parameters: ParameterSchema["direct"]): FileMutation | undefined {
  if (!parameters) return undefined;
  try {
    const properties = parameters.properties;
    const requiredField = (schema: Record<string, unknown>, key: string, type: string): boolean =>
      Array.isArray(schema.required) && schema.required.includes(key) && isRecord(schema.properties) &&
      Object.hasOwn(schema.properties, key) && isRecord(schema.properties[key]) && schema.properties[key].type === type;
    const paths = (["path", "file_path"] as const).filter((key) => Object.hasOwn(properties, key));
    const pathKey = paths[0];
    if (paths.length !== 1 || !pathKey || !requiredField(parameters, pathKey, "string")) return undefined;
    const present = mutationKeys.filter((key) => Object.hasOwn(properties, key));
    if (present.length === 1 && present[0] === "content" && requiredField(parameters, "content", "string")) return Object.freeze({ pathKey, action: "Write", shape: "content" });
    const pair = (schema: Record<string, unknown>) => {
      if (schema.type !== "object" || !isRecord(schema.properties)) return undefined;
      const fields = mutationKeys.filter((key) => Object.hasOwn(schema.properties as object, key));
      for (const [oldKey, newKey] of [["oldText", "newText"], ["old_string", "new_string"]] as const) {
        if (fields.length === 2 && requiredField(schema, oldKey, "string") && requiredField(schema, newKey, "string")) return { oldKey, newKey };
      }
      return undefined;
    };
    if (present.length === 1 && present[0] === "edits" && requiredField(parameters, "edits", "array")) {
      const edits = properties.edits as Record<string, unknown>;
      const replacement = isRecord(edits.items) ? pair(edits.items) : undefined;
      return replacement ? Object.freeze({ pathKey, action: "Edit", shape: "edits", ...replacement }) : undefined;
    }
    const replacement = pair(parameters);
    return replacement ? Object.freeze({ pathKey, action: "Edit", shape: "replacement", ...replacement }) : undefined;
  } catch { return undefined; }
}

export function submittedSize(content: string): number {
  let lines = content.length ? 1 : 0;
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) lines++;
  return content.endsWith("\n") ? lines - 1 : lines;
}

export function fileMutationTarget(capability: FileMutation, args: unknown): string | undefined {
  return isRecord(args) && Object.hasOwn(args, capability.pathKey) && typeof args[capability.pathKey] === "string"
    ? args[capability.pathKey] as string : undefined;
}
