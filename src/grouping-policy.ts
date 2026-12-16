import { GROUP_BARRIER } from "./adjacent-runs.ts";
import { relatedGroupingRole, validGroupingName,
  type KnownToolOperation, type ToolFamily, type ToolGroupingRules } from "./classify.ts";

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

export interface RuleHeading {
  readonly inProgress?: string;
  readonly completed?: string;
}

export interface GroupingRule {
  readonly matchAny: Readonly<{ tools?: readonly string[]; operations?: readonly OperationSelector[] }>;
  readonly heading?: RuleHeading;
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
export interface GroupingPolicy {
  readonly disabled?: boolean;
  select(toolName: string, operation: KnownToolOperation | undefined): ToolGroupingRole;
  readonly headings?: ReadonlyMap<GroupingKey, RuleHeading>;
}

/** A retained Code parent is a boundary in flat layout; nested layouts still honor explicit rules. */
export function retainedCodeRole(role: ToolGroupingRole, flat: boolean): ToolGroupingRole {
  const execution = role === "execution" || typeof role === "string" && role.startsWith("operation:execution:");
  return flat || execution ? GROUP_BARRIER : role;
}

const ruleKey = (index: number): GroupingKey => `rule:${index}`;

export function relatedGroupingPolicy(rules?: ToolGroupingRules) {
  return { select: (toolName: string, operation: KnownToolOperation | undefined) => relatedGroupingRole({toolName, operation}, rules) };
}

/** Resolve configured rules before the legacy family policy. */
export function groupingPolicy(settings: GroupingSettings): GroupingPolicy {
  const style = settings.style ?? "related";
  if (style === "none") return {disabled: true, select: () => GROUP_BARRIER};

  const standalone = new Set(settings.standalone);
  const families: Record<string, ToolGroupingRules[string]> = Object.create(null);
  for (const name of ["read", "grep", "find", "ls", "edit", "write"]) families[name] = "standalone";
  for (const name of settings.exploration) families[name] = "explore";
  for (const name of settings.mutation) families[name] = "change";
  const {select: related} = relatedGroupingPolicy(families);

  const headings = new Map<GroupingKey, RuleHeading>();
  const byName = new Map<string, number>(), byOperation = new Map<KnownToolOperation, number>();
  settings.rules?.forEach(({matchAny, heading}, index) => {
    if (heading) headings.set(ruleKey(index), {...heading});
    for (const name of matchAny.tools ?? []) if (!byName.has(name)) byName.set(name, index);
    for (const selector of matchAny.operations ?? []) {
      for (const operation of selectorOperations[selector]) {
        if (!byOperation.has(operation)) byOperation.set(operation, index);
      }
    }
  });

  return { headings, select(toolName, operation) {
    if (!validGroupingName(toolName) || standalone.has(toolName)) return GROUP_BARRIER;
    const nameRule = byName.get(toolName);
    const operationRule = operation === undefined ? undefined : byOperation.get(operation);
    const rule = nameRule === undefined ? operationRule : Math.min(nameRule, operationRule ?? nameRule);
    if (rule !== undefined) return ruleKey(rule);
    if (style === "rules-only") return GROUP_BARRIER;

    const family = related(toolName, operation);
    if (style !== "same-operation" || family === GROUP_BARRIER) return family;
    return operation === undefined ? GROUP_BARRIER : `operation:${family}:${operation}`;
  } };
}
