import { GROUP_BARRIER } from "./adjacent-runs.js";
import { operationKind, relatedGroupingRole, validGroupingName,
  type KnownToolOperation, type ToolFamily, type ToolGroupingRules } from "./classify.js";

const selectorOperations = {
  read: ["read"],
  search: ["content-search", "path-search"],
  list: ["list"],
  "file-change": ["write", "edit", "patch"],
  write: ["write"],
  edit: ["edit"],
  patch: ["patch"],
} as const satisfies Readonly<Record<string, readonly KnownToolOperation[]>>;

export type OperationSelector = keyof typeof selectorOperations;
export function isOperationSelector(value: unknown): value is OperationSelector {
  return typeof value === "string" && Object.hasOwn(selectorOperations, value);
}

export type GroupingStyle = "related" | "same-operation" | "rules-only" | "none";

export interface GroupingRule {
  readonly matchAny: Readonly<{ tools?: readonly string[]; operations?: readonly OperationSelector[] }>;
}

export interface GroupingSettings {
  exploration: string[];
  mutation: string[];
  standalone?: string[];
  style?: GroupingStyle;
  rules?: readonly GroupingRule[];
}

export type GroupingKey = ToolFamily | `rule:${number}` | `operation:${ToolFamily}:${KnownToolOperation}`;
export type ToolGroupingRole = GroupingKey | typeof GROUP_BARRIER;
export type GroupingPolicy = (toolName: string, operation: KnownToolOperation | undefined) => ToolGroupingRole;

export function relatedGroupingPolicy(rules?: ToolGroupingRules) {
  return (toolName: string, operation: KnownToolOperation | undefined) =>
    relatedGroupingRole({toolName, hasFileMutationEvidence: operationKind(operation) === "mutate"}, rules);
}

/** Resolve configured rules before the legacy family policy. */
export function groupingPolicy(settings: GroupingSettings): GroupingPolicy {
  const style = settings.style ?? "related";
  if (style === "none") return () => GROUP_BARRIER;

  const standalone = new Set(settings.standalone);
  const families: Record<string, ToolGroupingRules[string]> = Object.create(null);
  for (const name of ["read", "grep", "find", "ls", "edit", "write"]) families[name] = "standalone";
  for (const name of settings.exploration) families[name] = "explore";
  for (const name of settings.mutation) families[name] = "change";
  const related = relatedGroupingPolicy(families);

  const byName = new Map<string, number>(), byOperation = new Map<KnownToolOperation, number>();
  settings.rules?.forEach(({matchAny}, index) => {
    for (const name of matchAny.tools ?? []) if (!byName.has(name)) byName.set(name, index);
    for (const selector of matchAny.operations ?? []) {
      for (const operation of selectorOperations[selector]) {
        if (!byOperation.has(operation)) byOperation.set(operation, index);
      }
    }
  });

  return (toolName, operation) => {
    if (!validGroupingName(toolName) || standalone.has(toolName)) return GROUP_BARRIER;
    const nameRule = byName.get(toolName);
    const operationRule = operation === undefined ? undefined : byOperation.get(operation);
    const rule = nameRule === undefined ? operationRule : Math.min(nameRule, operationRule ?? nameRule);
    if (rule !== undefined) return `rule:${rule}`;
    if (style === "rules-only") return GROUP_BARRIER;

    const family = related(toolName, operation);
    if (style !== "same-operation" || family === GROUP_BARRIER) return family;
    return operation === undefined ? GROUP_BARRIER : `operation:${family}:${operation}`;
  };
}
