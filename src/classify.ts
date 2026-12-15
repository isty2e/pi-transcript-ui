import { GROUP_BARRIER } from "./adjacent-runs.ts";
import type { FileMutation } from "./file-mutation.ts";
import type { PatchRequest } from "./patch-request.ts";
import type { FileRead } from "./read-body.ts";

export type OperationKind = "read" | "search" | "list" | "mutate" | "execute" | "web" | "unknown";
export type KnownToolOperation = "read" | "content-search" | "path-search" | "list" | "write" | "edit" | "patch" | "run" | "script" | "web";

export interface FileCapabilities {
  readonly mutation: FileMutation | undefined;
  readonly read: FileRead | undefined;
  readonly patch?: PatchRequest | undefined;
}

export type ToolFamily = "exploration" | "mutation" | "execution" | "web";

interface GroupingFacts {
  readonly toolName: unknown;
  readonly operation?: KnownToolOperation | undefined;
}

/** Exact tool-name rules; unknown names fall through to the built-ins. */
export type ToolGroupingRules = Readonly<
  Record<string, "read" | "search" | "list" | "explore" | "mutation" | "change" | "standalone">
>;

const MAX_TOOL_NAME_LENGTH = 512;

export function validGroupingName(toolName: unknown): toolName is string {
  return typeof toolName === "string" && toolName.length > 0 && toolName.length <= MAX_TOOL_NAME_LENGTH;
}

/** The related-activity policy consumes request evidence, not summary labels. */
export function relatedGroupingRole({ toolName, operation }: GroupingFacts,
  rules?: ToolGroupingRules | null): ToolFamily | typeof GROUP_BARRIER {
  if (!validGroupingName(toolName)) return GROUP_BARRIER;

  let rule: unknown;
  try {
    if (rules && Object.hasOwn(rules, toolName)) rule = rules[toolName];
  } catch {
    return GROUP_BARRIER;
  }
  switch (rule) {
    case undefined:
      break;
    case "read":
    case "search":
    case "list":
    case "explore":
      return "exploration";
    case "mutation":
    case "change":
      return "mutation";
    default:
      return GROUP_BARRIER;
  }

  if (operation === "web") return "web";
  const kind = operationKind(operation);
  if (kind === "mutate") return "mutation";
  if (kind === "execute") return "execution";
  const builtIn = builtInToolOperation(toolName);
  return builtIn === "read" || builtIn === "search" || builtIn === "list" ? "exploration" : GROUP_BARRIER;
}

function namedOperation(toolName: string): KnownToolOperation | undefined {
  switch (toolName) {
    case "grep":
      return "content-search";
    case "find":
      return "path-search";
    case "ls":
      return "list";
    case "bash":
    case "powershell":
      return "run";
    default:
      return undefined;
  }
}

export function recognizedToolOperation(toolName: string, capabilities: FileCapabilities): KnownToolOperation | undefined {
  if (capabilities.mutation) return capabilities.mutation.action === "Write" ? "write" : "edit";
  if (capabilities.patch) return "patch";
  if (capabilities.read) return "read";
  return namedOperation(toolName);
}

export function operationKind(operation: KnownToolOperation | undefined): OperationKind {
  switch (operation) {
    case "content-search":
    case "path-search":
      return "search";
    case "write":
    case "edit":
    case "patch":
      return "mutate";
    case "run":
    case "script":
      return "execute";
    default:
      return operation ?? "unknown";
  }
}

export function builtInToolOperation(toolName: string): OperationKind {
  return toolName === "read" ? "read" : operationKind(namedOperation(toolName));
}
