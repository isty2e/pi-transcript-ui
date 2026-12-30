import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./intent.ts";
import { inspectControls, type Controls } from "./control-options.ts";

export type Declarations = ReadonlyMap<string, unknown>;
// An empty map establishes absence. A miss (null) and a failed read (undefined) do not.
export type DeclarationMatch = Declarations | null | undefined;
export const NO_DECLARATIONS: Declarations = new Map();

export interface ToolMetadata { name: string; parameters: unknown }

function captureParameters(tool: {parameters?: unknown}, failed?: () => void): unknown {
  try { return structuredClone(tool.parameters) ?? null; }
  catch { failed?.(); return null; }
}

export function declarationsFor(tools: readonly ToolMetadata[], selected?: ReadonlySet<string>) {
  const declarations = new Map<string, unknown>();
  for (const tool of tools) {
    const name = tool.name;
    if (selected && !selected.has(name)) continue;
    declarations.set(name, declarations.has(name) ? null : captureParameters(tool));
  }
  return declarations;
}

// Only an observed absence permits the historical request-shape fallback.
export function parametersAt(declarations: DeclarationMatch, name: string): unknown {
  if (!declarations) return null;
  return declarations.has(name) ? declarations.get(name) ?? null : undefined;
}

interface Change {
  // Undefined removes the name. Null declares it without a usable schema.
  readonly updates: ReadonlyMap<string, unknown>;
  omitted: boolean;
}

// Only the history index owns these cloned declarations. A live definition can
// change in place, and two requests under one declaration can select different controls.
const recordedControls = new WeakMap<object, Controls | null>();

export function declarationControls(schema: {properties: Record<string, unknown>}): Controls {
  const saved = recordedControls.get(schema);
  if (saved) return saved;
  const fields = inspectControls(schema);
  if (saved === null) recordedControls.set(schema, fields);
  return fields;
}

function declarationUpdates(message: Record<string, unknown>, failed: () => void): ReadonlyMap<string, unknown> {
  const updates = new Map<string, unknown>();
  const {toolsRemoved, toolsAdded} = message;
  if (Array.isArray(toolsRemoved)) for (const tool of toolsRemoved) {
    const name = isRecord(tool) ? tool.name : undefined;
    if (typeof name === "string") updates.set(name, undefined);
  }
  if (Array.isArray(toolsAdded)) for (const tool of toolsAdded) {
    if (!isRecord(tool)) continue;
    const name = tool.name;
    if (typeof name !== "string") continue;
    const parameters = captureParameters(tool, failed);
    if (isRecord(parameters)) recordedControls.set(parameters, null);
    updates.set(name, parameters);
  }
  return updates;
}

export class ToolDeclarations {
  incomplete = false;
  private readonly changes = new Map<string, Change>();
  private readonly pending = new Map<string, number>();
  private readonly positions = new Map<string, number>();
  private firstKept = 0;
  private active: Map<string, unknown> | undefined = new Map();
  private atCall: Declarations = NO_DECLARATIONS;
  private readonly conflicts = new Set<string>();
  private resolved: Declarations | undefined;

  append(entry: SessionEntry, systemMessage: Record<string, unknown> | undefined): void {
    const position = this.positions.size;
    this.positions.set(entry.id, position);
    if (entry.type === "context_edit") {
      const {targetId, replacement} = entry;
      const change = this.changes.get(targetId);
      const omitted = replacement === null;
      if (change) {
        if (change.omitted !== omitted) {
          change.omitted = omitted;
          this.active = undefined;
        }
      } else if (omitted && !this.positions.has(targetId)) this.pending.set(targetId, position);
      else this.pending.delete(targetId);
      return;
    }

    if (entry.type === "compaction") {
      // Even a hidden checkpoint supersedes earlier declarations. Imported
      // forward edits survive only inside its retained part of the path.
      this.firstKept = this.positions.get(entry.firstKeptEntryId) ?? position;
      this.changes.clear();
      this.active = new Map();
      const system: unknown = entry.systemMessage;
      systemMessage = isRecord(system) && system.role === "system" ? system : undefined;
    }
    const edit = this.pending.get(entry.id);
    this.pending.delete(entry.id);
    if (!systemMessage) return;
    const updates = declarationUpdates(systemMessage, () => { this.incomplete = true; });
    if (!updates.size) return;
    const change = {updates, omitted: edit !== undefined && edit >= this.firstKept};
    this.changes.set(entry.id, change);
    if (entry.type === "message") {
      for (const name of updates.keys()) this.conflicts.add(name);
      this.resolved = undefined;
    }
    if (this.active) this.apply(change);
  }

  private apply({updates, omitted}: Change) {
    if (omitted || !this.active) return;
    if (this.active === this.atCall) this.active = new Map(this.active);
    for (const [name, parameters] of updates) {
      if (parameters === undefined) this.active.delete(name);
      else this.active.set(name, parameters);
    }
  }

  beginAssistant(): void {
    if (!this.active) {
      this.active = new Map();
      for (const change of this.changes.values()) this.apply(change);
    }
    this.atCall = this.active;
    this.conflicts.clear();
    this.resolved = undefined;
  }

  parameters(): Declarations {
    if (!this.conflicts.size) return this.atCall.size ? this.atCall : NO_DECLARATIONS;
    if (!this.resolved) {
      const resolved = new Map(this.atCall);
      for (const name of this.conflicts) resolved.set(name, null);
      this.resolved = resolved;
    }
    return this.resolved;
  }
}
