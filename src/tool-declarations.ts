import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./intent.ts";

type Manager = ExtensionContext["sessionManager"];
export type Declarations = ReadonlyMap<string, unknown>;
// An empty map establishes absence. A miss (null) and a failed read (undefined) do not.
export type DeclarationMatch = Declarations | null | undefined;
export const NO_DECLARATIONS: Declarations = new Map();

export interface ToolMetadata { name: string; parameters: unknown }

// Pi's live registry exposes the extension's schema by reference, unlike a saved tool declaration.
export function declarationsFor(tools: readonly ToolMetadata[], selected?: ReadonlySet<string>) {
  const declarations = new Map<string, unknown>();
  for (const tool of tools) {
    const name = tool.name;
    if (selected && !selected.has(name)) continue;
    try { declarations.set(name, declarations.has(name) ? null : structuredClone(tool.parameters)); }
    catch { declarations.set(name, null); }
  }
  return declarations;
}

// Only an observed absence permits the historical request-shape fallback.
export function parametersAt(declarations: DeclarationMatch, name: string): unknown {
  if (!declarations) return null;
  return declarations.has(name) ? declarations.get(name) ?? null : undefined;
}

interface DeclarationSource {
  readonly toolsRemoved: readonly unknown[];
  readonly toolsAdded: readonly unknown[];
  omitted: boolean;
}

export class ToolDeclarations {
  private readonly sources = new Map<string, DeclarationSource>();
  private readonly pending = new Map<string, number>();
  private next = 0;
  private positions: Map<string, number> | undefined;
  private priorId: string | null = null;
  private checkpoint: {position: number; firstKept: string} | undefined;

  private active: Map<string, unknown> | undefined = new Map();
  private atCall: Declarations = NO_DECLARATIONS;
  private readonly conflicts = new Set<string>();
  private resolved: Declarations | undefined;

  constructor(private readonly manager?: Manager) {}

  private possibleDeclaration(id: string): boolean {
    // Normal Pi edits only target content. An imported edit can precede its target.
    try {
      const target = this.manager?.getEntry(id);
      return !target || target.type === "compaction" ||
        target.type === "message" && target.message.role === "system";
    } catch { return true; }
  }

  append(entry: SessionEntry, message: Record<string, unknown> | undefined, batch: readonly SessionEntry[]): void {
    const position = this.next++;
    this.positions?.set(entry.id, position);
    if (entry.type === "context_edit") {
      const source = this.sources.get(entry.targetId);
      const omitted = entry.replacement === null;
      if (!source) {
        if (omitted && this.possibleDeclaration(entry.targetId)) this.pending.set(entry.targetId, position);
        else this.pending.delete(entry.targetId);
      } else if (source.omitted !== omitted) {
        source.omitted = omitted;
        this.active = undefined;
      }
      return;
    }

    if (entry.type === "compaction") {
      // Even a hidden checkpoint supersedes every earlier declaration.
      this.checkpoint = {position, firstKept: entry.firstKeptEntryId};
      this.sources.clear();
      this.active = new Map();
      const system: unknown = entry.systemMessage;
      message = isRecord(system) ? system : undefined;
    }
    if (message?.role !== "system") return;

    const {toolsRemoved, toolsAdded} = message;
    const removed = Array.isArray(toolsRemoved) ? toolsRemoved : [];
    const added = Array.isArray(toolsAdded) ? toolsAdded : [];
    if (!removed.length && !added.length) return;

    const source = {toolsRemoved: removed, toolsAdded: added, omitted: this.takeOmission(entry, batch)};
    this.sources.set(entry.id, source);
    this.apply(source, entry.type === "message");
  }

  private takeOmission(entry: SessionEntry, batch: readonly SessionEntry[]): boolean {
    const edit = this.pending.get(entry.id);
    if (edit === undefined) return false;
    this.pending.delete(entry.id);
    if (!this.checkpoint || edit > this.checkpoint.position) return true;

    // Only an imported forward edit spanning a checkpoint needs branch positions.
    if (!this.positions) {
      this.positions = new Map();
      let position = this.next;
      for (let i = batch.indexOf(entry); i >= 0; i--) this.positions.set(batch[i]!.id, --position);
      this.priorId = batch[0]!.parentId;
    }

    // A later checkpoint can widen retention into an earlier observation.
    // Extend the contiguous suffix only as far back as the requested boundary.
    const boundary = this.checkpoint.firstKept;
    while (!this.positions.has(boundary) && this.priorId !== null && this.manager) {
      const position = this.next - this.positions.size - 1;
      if (this.priorId === boundary) return edit >= position;
      const parent = this.manager.getEntry(this.priorId);
      if (position < 0 || !parent || parent.id !== this.priorId || this.positions.has(parent.id))
        throw new Error("Missing Code history boundary");
      this.positions.set(parent.id, position);
      this.priorId = parent.parentId;
    }
    const kept = this.positions.get(boundary);
    return kept !== undefined && edit >= kept;
  }

  finishBatch(size: number): void {
    // Keep the suffix only if we had to walk into a previous batch. This
    // amortizes older reads without retaining a cold replay's temporary map.
    if (this.positions?.size === size) {
      this.positions = undefined;
      this.priorId = null;
    }
    if (!this.manager) this.pending.clear();
  }

  beginAssistant(): void {
    if (!this.active) {
      this.active = new Map();
      for (const source of this.sources.values()) {
        if (!source.omitted) this.apply(source, false);
      }
    }

    this.atCall = this.active;
    this.conflicts.clear();
    this.resolved = undefined;
  }

  private apply(source: DeclarationSource, intervening: boolean): void {
    for (const field of ["toolsRemoved", "toolsAdded"] as const) {
      for (const tool of source[field]) {
        if (!isRecord(tool) || typeof tool.name !== "string") continue;
        // Only raw system updates can conflict with a pending call, never replay.
        if (intervening && !this.conflicts.has(tool.name)) {
          this.conflicts.add(tool.name);
          this.resolved = undefined;
        }

        if (source.omitted || !this.active) continue;
        if (this.active === this.atCall) this.active = new Map(this.active);
        if (field === "toolsRemoved") this.active.delete(tool.name);
        else this.active.set(tool.name, tool.parameters);
      }
    }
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
