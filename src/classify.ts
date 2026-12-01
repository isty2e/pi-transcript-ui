/**
 * Pure tool-activity classification for homogeneous grouping.
 *
 * Decision table (ported semantics from pi-transcript-ui G2, re-expressed
 * over Pi-native inputs instead of projection nodes):
 * - read/grep/find/ls → exploration (read/search/list)
 * - schema-proven file mutation or recognized patch request → mutation (mutate)
 * - otherwise bash and unknown tools → standalone
 * - exact-name user rules supersede capability and built-ins (read/search/list go to
 *   exploration, mutation goes to mutation, standalone forces standalone)
 * - explore/change select only a family, leaving the operation unspecified
 *
 * Fail-closed: non-string, empty, or over-long names classify standalone
 * without ever guessing a family. Grouping consumes the emitted family and
 * must not re-derive it from tool names.
 */

import type { FileMutation } from "./file-mutation.js";
import type { PatchRequest } from "./patch-request.js";

export type OperationKind = "read" | "search" | "list" | "mutate" | "execute" | "unknown";

export type ToolFamily = "exploration" | "mutation" | null;

export type GroupingEvidence = "built-in-read" | "file-mutation-schema" | "patch-request" | "user-configured" | "none";

export interface ToolClassification {
  readonly family: ToolFamily;
  readonly evidence: GroupingEvidence;
  readonly operation: OperationKind;
}

/** Exact tool-name rules; unknown names fall through to the built-ins. */
export type ToolGroupingRules = Readonly<
  Record<string, "read" | "search" | "list" | "explore" | "mutation" | "change" | "standalone">
>;

const MAX_TOOL_NAME_LENGTH = 512;

function standalone(operation: OperationKind): ToolClassification {
  return Object.freeze({ family: null, evidence: "none", operation });
}

function configured(
  rules: ToolGroupingRules | null | undefined,
  toolName: string,
): ToolClassification | null {
  if (rules == null) return null;
  let rule: unknown;
  try {
    // Own properties only: inherited entries (including __proto__ pollution)
    // never classify. A throwing proxy fails closed to standalone.
    if (Object.hasOwn(rules as object, toolName) !== true) return null;
    rule = (rules as Record<string, unknown>)[toolName];
  } catch {
    return standalone("unknown");
  }
  switch (rule) {
    case undefined:
      return null;
    case "read":
    case "search":
    case "list":
      return Object.freeze({
        family: "exploration",
        evidence: "user-configured",
        operation: rule,
      });
    case "mutation":
      return Object.freeze({
        family: "mutation",
        evidence: "user-configured",
        operation: "mutate",
      });
    case "explore":
      return Object.freeze({ family: "exploration", evidence: "user-configured", operation: "unknown" });
    case "change":
      return Object.freeze({ family: "mutation", evidence: "user-configured", operation: "unknown" });
    case "standalone":
      return standalone("unknown");
    default:
      return standalone("unknown");
  }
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

function builtIn(toolName: string): ToolClassification {
  const operation = builtInToolOperation(toolName);
  return operation === "read" || operation === "search" || operation === "list"
    ? Object.freeze({ family: "exploration", evidence: "built-in-read", operation })
    : standalone(operation);
}

/**
 * Exact preferences precede schema capability, then legacy exploration names.
 * Consumes canonical capabilities, never raw arguments, results or execution status.
 * Patch recognition belongs to its input boundary, not grouping.
 */
export function classifyTool(
  toolName: unknown,
  rules: ToolGroupingRules | null | undefined = null,
  capability?: FileMutation | PatchRequest,
): ToolClassification {
  if (typeof toolName !== "string" || toolName.length === 0 || toolName.length > MAX_TOOL_NAME_LENGTH) {
    return standalone("unknown");
  }
  return configured(rules, toolName) ?? (capability
    ? Object.freeze({ family: "mutation", evidence: "targets" in capability ? "patch-request" : "file-mutation-schema", operation: "mutate" })
    : builtIn(toolName));
}
