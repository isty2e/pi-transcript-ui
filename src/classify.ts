import { GROUP_BARRIER } from "./adjacent-runs.js";

export type OperationKind = "read" | "search" | "list" | "mutate" | "execute" | "unknown";

export type ToolFamily = "exploration" | "mutation";
export type ToolGroupingRole = ToolFamily | typeof GROUP_BARRIER;

interface GroupingFacts {
  readonly toolName: unknown;
  readonly hasFileMutationEvidence?: boolean;
}

/** Exact tool-name rules; unknown names fall through to the built-ins. */
export type ToolGroupingRules = Readonly<
  Record<string, "read" | "search" | "list" | "explore" | "mutation" | "change" | "standalone">
>;

const MAX_TOOL_NAME_LENGTH = 512;

/** The related-activity policy consumes request evidence, not summary labels. */
export function relatedGroupingRole({ toolName, hasFileMutationEvidence }: GroupingFacts,
  rules?: ToolGroupingRules | null): ToolGroupingRole {
  if (typeof toolName !== "string" || toolName.length === 0 || toolName.length > MAX_TOOL_NAME_LENGTH) return GROUP_BARRIER;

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

  if (hasFileMutationEvidence) return "mutation";
  const operation = builtInToolOperation(toolName);
  return operation === "read" || operation === "search" || operation === "list" ? "exploration" : GROUP_BARRIER;
}

export function builtInToolOperation(toolName: string): OperationKind {
  switch (toolName) {
    case "read":
      return "read";
    case "grep":
    case "find":
      return "search";
    case "ls":
      return "list";
    case "bash":
    case "powershell":
      return "execute";
    default:
      return "unknown";
  }
}
