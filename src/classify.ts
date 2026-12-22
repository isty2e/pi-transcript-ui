import { GROUP_BARRIER } from "./adjacent-runs.ts";
export type KnownToolOperation = "read" | "content-search" | "path-search" | "list" | "write" | "edit" | "run" | "script" | "web" | "check-output" | "send-input" | "request-stop";

export type ToolFamily = "exploration" | "mutation" | "execution" | "web";

interface GroupingFacts {
  readonly toolName: unknown;
  readonly operation?: KnownToolOperation | undefined;
}

/** Exact tool-name rules; unknown names fall through to the built-ins. */
export type ToolGroupingRules = Readonly<
  Record<string, "read" | "search" | "list" | "explore" | "mutation" | "change" | "standalone">
>;

export const DEFAULT_EXPLORATION = ["read", "grep", "find", "ls"] as const;
export const DEFAULT_MUTATION = ["edit", "write"] as const;

const MAX_TOOL_NAME_LENGTH = 512;

export function validGroupingName(toolName: unknown): toolName is string {
  return typeof toolName === "string" && toolName.length > 0 && toolName.length <= MAX_TOOL_NAME_LENGTH;
}

/** The related-activity policy consumes request evidence, not summary labels. */
export function relatedGroupingRole({ toolName, operation }: GroupingFacts,
  rules?: ToolGroupingRules | null): ToolFamily | typeof GROUP_BARRIER {
  return validGroupingName(toolName) ? relatedFamily(toolName, operation, rules) : GROUP_BARRIER;
}

export function relatedFamily(toolName: string, operation: KnownToolOperation | undefined,
  rules?: ToolGroupingRules | null): ToolFamily | typeof GROUP_BARRIER {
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

  if (DEFAULT_EXPLORATION.some(name => name === toolName)) return "exploration";
  if (DEFAULT_MUTATION.some(name => name === toolName)) return "mutation";
  switch (operation) {
    case "edit": case "write": return "mutation";
    case "web": return "web";
    case "run": case "script": return "execution";
    default: return GROUP_BARRIER;
  }
}
