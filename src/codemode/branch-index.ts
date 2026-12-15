import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../intent.ts";
import { successfulDelivery } from "./activity.ts";
import { agrees, invocationKey, isContinuation, hasSavedCodeResult, matchesCell, type LateReplies, type LateReply } from "./saved-invocation.ts";

type Manager = ExtensionContext["sessionManager"];
type Declarations = ReadonlyMap<string, unknown>;
export const NO_DECLARATIONS: Declarations = new Map();

export interface ParentSource {
  readonly id: string;
  readonly message: Record<string, unknown>;
  readonly code: string | undefined;
  readonly parameters: Declarations | undefined;
  readonly late?: LateReplies;
}

interface Delivery {
  readonly id: string;
  readonly slot: Result;
  readonly message: Record<string, unknown>;
  readonly details: Record<string, unknown>;
  readonly nested: unknown;
  readonly content: unknown;
  readonly traces: readonly unknown[];
  readonly position: number;
}

interface Result {
  readonly entry: SessionMessageEntry;
  readonly name: string;
  parameters: Declarations;
  cell?: CellReplies;
  gap?: {position: number; traces: Set<string>; children: Set<string>; published?: Map<string, LateReply> | undefined};
}

// One lifetime, in branch order. Repeated receipts are references, not copies of their payloads.
class CellReplies {
  private readonly deliveries = new Map<Result, Delivery>();
  private readonly running = new Map<string, Record<string, unknown> | null>();
  private readonly owners = new Map<string, string>();
  private readonly disputed = new Set<string>();
  private readonly claims = new Map<string, {reply: LateReply; source: Delivery}>();
  private next = 0;

  constructor(private readonly cellId: string) {}

  append(receipt: Omit<Delivery, "position">): void {
    const delivery = {...receipt, position: this.next++};
    const {slot, nested, traces, position} = delivery;
    slot.cell = this;
    this.deliveries.set(slot, delivery);
    if (delivery.details.status === "yielded" && isRecord(nested) && nested.complete === true && Array.isArray(nested.calls)) {
      const pending = new Set<string>(), children = new Set<string>();
      for (const call of nested.calls) {
        if (isRecord(call) && typeof call.id === "string") children.add(call.id);
      }
      for (const trace of traces) {
        if (!isRecord(trace)) continue;
        if (trace.status === "running" && typeof trace.id === "string") pending.add(trace.id);
        else if (Array.isArray(trace.nativeCallIds)) children.delete(trace.nativeCallIds[0]);
      }
      if (pending.size && children.size) slot.gap = {position, traces: pending, children};
    }
    this.observe(delivery);
  }

  withdraw(slot: Result): void {
    if (!this.deliveries.delete(slot)) return;
    this.running.clear();
    this.owners.clear();
    this.disputed.clear();
    this.claims.clear();
    for (const delivery of this.deliveries.values()) this.observe(delivery);
  }

  private observe(source: Delivery): void {
    for (const trace of source.traces) {
      if (!isRecord(trace) || typeof trace.id !== "string") continue;
      const traceId = trace.id, owner = this.owners.get(traceId);
      if (trace.status === "running") {
        if (owner) this.disputed.add(owner);
        const prior = this.running.get(traceId);
        if (prior === undefined) this.running.set(traceId, trace);
        else if (prior && (prior.name !== trace.name || !isDeepStrictEqual(prior.input, trace.input)))
          this.running.set(traceId, null);
        continue;
      }
      if ((trace.status !== "done" && trace.status !== "error") || !Array.isArray(trace.nativeCallIds)) continue;
      const child: unknown = trace.nativeCallIds[0];
      if (typeof child !== "string") continue;

      if (this.running.get(traceId) === null) this.disputed.add(child);
      if (owner && owner !== child) {
        this.disputed.add(owner);
        this.disputed.add(child);
      } else this.owners.set(traceId, child);
      const reply = {child, cellId: this.cellId, traceId, trace};
      const prior = this.claims.get(child);
      if (!prior) this.claims.set(child, {reply, source});
      else if (!agrees(prior.reply, reply)) this.disputed.add(child);
    }
  }

  snapshot(gap: NonNullable<Result["gap"]>, validate: (source: Delivery) => void): LateReplies | undefined {
    let changes: Map<string, LateReply> | undefined;
    for (const child of gap.children) {
      const claim = this.claims.get(child);
      const eligible = claim && claim.source.position > gap.position && !this.disputed.has(child) &&
        gap.traces.has(claim.reply.traceId);
      if (eligible) validate(claim.source);
      const reply = eligible ? claim.reply : undefined;
      if (gap.published?.get(child) === reply) continue;
      changes ??= new Map(gap.published);
      if (reply) changes.set(child, reply);
      else changes.delete(child);
    }
    if (changes) gap.published = changes.size ? changes : undefined;
    return gap.published;
  }
}

interface Call {
  readonly name: string;
  readonly code: string | undefined;
  result?: Result;
}

interface DeclarationSource {
  readonly toolsRemoved: readonly unknown[];
  readonly toolsAdded: readonly unknown[];
  omitted: boolean;
}

class ToolDeclarations {
  private readonly sources = new Map<string, DeclarationSource>();
  private readonly pending = new Map<string, number>();
  private next = 0;
  private positions: Map<string, number> | undefined;
  private priorId: string | null = null;
  private checkpoint: {position: number; firstKept: string} | undefined;

  private active: Map<string, unknown> | undefined = new Map();
  private atCall: Declarations = NO_DECLARATIONS;
  private readonly conflicts = new Set<string>();
  private filtered: Declarations | undefined;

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
    this.filtered = undefined;
  }

  private apply(source: DeclarationSource, intervening: boolean): void {
    for (const field of ["toolsRemoved", "toolsAdded"] as const) {
      for (const tool of source[field]) {
        if (!isRecord(tool) || typeof tool.name !== "string") continue;
        // Only raw system updates can conflict with a pending call, never replay.
        if (intervening && this.atCall.has(tool.name) && !this.conflicts.has(tool.name)) {
          this.conflicts.add(tool.name);
          this.filtered = undefined;
        }

        if (source.omitted || !this.active) continue;
        if (this.active === this.atCall) this.active = new Map(this.active);
        if (field === "toolsRemoved") this.active.delete(tool.name);
        else this.active.set(tool.name, tool.parameters);
      }
    }
  }

  parameters(): Declarations {
    if (!this.atCall.size) return NO_DECLARATIONS;
    if (!this.conflicts.size) return this.atCall;
    return this.filtered ??= new Map([...this.atCall].filter(([name]) => !this.conflicts.has(name)));
  }
}

export interface CodeBranch {
  // A successful miss (null) can revoke a binding. An unavailable read (undefined) cannot.
  parent(id: string, previous?: ParentSource): ParentSource | null | undefined;
  parameters(id: string, source: object): Declarations | undefined;
  readonly invalidated: boolean;
}

export function sameDeclarations(left: Declarations | undefined, right: Declarations | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const [name, schema] of left) {
    if (!right.has(name) || right.get(name) !== schema) return false;
  }
  return true;
}

const changedPosition = Symbol("changed Code result position");

class BranchFacts {
  private readonly cells = new Map<string, CellReplies>();
  private readonly parents = new Map<string, Call | undefined>();
  private readonly window = new Map<string, Call | undefined>();
  private readonly history = new Map<string, Result | Result[]>();
  private declarations: ToolDeclarations | undefined;

  constructor(private readonly manager?: Manager) {
    this.declarations = new ToolDeclarations(manager);
  }

  get reusable(): boolean { return this.declarations !== undefined; }

  append(entries: readonly SessionEntry[]): void {
    for (const entry of entries) this.index(entry, entries);
    this.declarations?.finishBatch(entries.length);
  }

  private index(entry: SessionEntry, batch: readonly SessionEntry[]): void {
    const raw: unknown = entry.type === "message" ? entry.message : undefined;
    const message = isRecord(raw) ? raw : undefined;
    const content: unknown = message?.role === "assistant" ? message.content : undefined;
    try {
      this.declarations?.append(entry, message, batch);
      if (Array.isArray(content)) this.declarations?.beginAssistant();
    } catch { this.declarations = undefined; }

    if (Array.isArray(content)) {
      this.window.clear();
      for (const part of content) {
        if (!isRecord(part) || part.type !== "toolCall" || typeof part.id !== "string" || typeof part.name !== "string") continue;
        const call = {name: part.name, code: invocationKey(part.arguments, this.declarations?.parameters().get(part.name))};
        if (this.parents.has(part.id)) this.revokeParent(part.id);
        else this.parents.set(part.id, call);
        this.window.set(part.id, this.window.has(part.id) ? undefined : call);
      }
    } else if (entry.type === "message" && message?.role === "toolResult" && typeof message.toolCallId === "string") {
      this.result(entry, message.toolCallId, message);
    }
  }

  private revokeParent(id: string): void {
    // A unique parent already holds its occurrence. Only split them when the ID becomes ambiguous.
    const prior = this.parents.get(id)?.result;
    prior?.cell?.withdraw(prior);
    if (prior?.parameters.size) this.history.set(id, prior);
    this.parents.set(id, undefined);
  }

  private result(entry: SessionMessageEntry, id: string, message: Record<string, unknown>): void {
    // Any result consumes the branch-wide ID, even if it predates the call or has the wrong name.
    const parent = this.parents.get(id), call = this.window.get(id);
    const name = message.toolName, previous = call?.result;
    const candidate = name === "codemode" || parent?.code !== undefined || call?.code !== undefined || hasSavedCodeResult(message);
    const slot = candidate && typeof name === "string" ? {entry, name, parameters: NO_DECLARATIONS} : undefined;
    const linked = parent && !parent.result && parent.name === name && slot !== undefined;
    if (linked) {
      parent.result = slot;
      if (name !== "codemode" && parent.code !== undefined) {
        try { this.indexDelivery(id, parent.code, slot, message); }
        catch { /* An unreadable trace cannot supplement other deliveries. */ }
      }
    } else this.revokeParent(id);

    // Only matching results compete for the declaration of this particular assistant call.
    if (!call || call.name !== name) return;
    if (previous) {
      // The current window can only have contributed the last occurrence for this ID.
      const earlier = this.history.get(id);
      if (earlier === previous) this.history.delete(id);
      else if (Array.isArray(earlier) && earlier.at(-1) === previous) earlier.pop();
      this.window.set(id, undefined);
      return;
    }
    if (!slot) { this.window.set(id, undefined); return; }
    call.result = slot;
    slot.parameters = this.declarations?.parameters() ?? NO_DECLARATIONS;
    if (linked || !slot.parameters.size) return;

    const earlier = this.history.get(id);
    if (Array.isArray(earlier)) earlier.push(slot);
    else this.history.set(id, earlier ? [earlier, slot] : slot);
  }

  private indexDelivery(id: string, code: string, slot: Result, message: Record<string, unknown>): void {
    const {details, content, nestedCalls: nested} = message;
    if (!matchesCell(code, details) || details.codeMode !== true) return;
    const {cellId, traces} = details;
    // A consistent new program restarts the lifetime even when it delivers no traces.
    if (!isContinuation(code)) this.cells.delete(cellId);
    else if (code !== "resume:" + cellId) return;
    if (message.isError !== false || !Array.isArray(traces) || !traces.length ||
        (details.status !== "yielded" && details.status !== "result")) return;

    let cell = this.cells.get(cellId);
    if (!cell && details.status !== "yielded") return;
    if (!successfulDelivery(id, message, code)) return;
    if (!cell) this.cells.set(cellId, cell = new CellReplies(cellId));
    cell.append({id, slot, message, details, content, nested, traces});
  }

  private current(id: string, slot: Result, previous?: Record<string, unknown>): Record<string, unknown> {
    const entry = this.manager ? this.manager.getEntry(slot.entry.id) : slot.entry;
    const raw: unknown = entry?.type === "message" ? entry.message : undefined;
    const message = previous && raw === previous ? previous : isRecord(raw) ? raw : undefined;
    if (entry !== slot.entry || message?.role !== "toolResult" || message.toolCallId !== id || message.toolName !== slot.name)
      throw changedPosition;
    return message;
  }

  parent(id: string, previous?: ParentSource): ParentSource | null {
    const call = this.parents.get(id), slot = call?.result;
    if (!slot) return null;
    const message = this.current(id, slot, previous?.message);
    if (slot.name !== "codemode" && !hasSavedCodeResult(message)) return null;

    const parameters = this.declarations && slot.parameters;
    const late = slot.gap && slot.cell?.snapshot(slot.gap, link => {
      const wait = this.current(link.id, link.slot, link.message);
      if (wait !== link.message || wait.details !== link.details || wait.content !== link.content ||
          wait.nestedCalls !== link.nested || wait.isError !== false) throw changedPosition;
    });
    if (previous && previous.message === message && previous.id === slot.entry.id && previous.code === call.code &&
        previous.late === late && sameDeclarations(previous.parameters, parameters)) return previous;
    return {id: slot.entry.id, code: call.code, message, parameters, ...(late ? {late} : {})};
  }

  parameters(id: string, source: object): Declarations | undefined {
    if (!this.declarations) return undefined;
    const slot = this.parents.get(id)?.result;
    if (slot) return this.current(id, slot) === source ? slot.parameters : NO_DECLARATIONS;

    const occurrences = this.history.get(id);
    if (!Array.isArray(occurrences)) {
      return occurrences && this.current(id, occurrences) === source ? occurrences.parameters : NO_DECLARATIONS;
    }

    // A failed read in another turn cannot disqualify a verified match, or establish a miss.
    let missing: Declarations | undefined = NO_DECLARATIONS;
    for (const item of occurrences) {
      try {
        if (this.current(id, item) === source) return item.parameters;
      } catch (error) {
        if (error === changedPosition) throw error;
        missing = undefined;
      }
    }
    return missing;
  }
}

interface Cursor {
  readonly manager: Manager;
  readonly session: string;
  readonly tip: SessionEntry | undefined;
  readonly facts: BranchFacts;
}

export class CodeBranchIndex {
  private cursor: Cursor | undefined;
  private view: CodeBranch | undefined;
  private reading = false;

  reset(): void { this.cursor = undefined; this.view = undefined; }

  private publish(facts: BranchFacts): CodeBranch {
    const owner = this;
    function read<T, A>(operation: (this: BranchFacts, id: string, arg: A) => T, id: string, arg: A): T | undefined {
      if (owner.reading || owner.view !== view) return undefined;
      owner.reading = true;
      try { return operation.call(facts, id, arg); }
      catch (error) {
        // Only a change of position can invalidate another call's uniqueness.
        if (error === changedPosition) owner.reset();
        return undefined;
      }
      finally { owner.reading = false; }
    }
    const view: CodeBranch = {
      get invalidated() { return owner.view !== view; },
      parent: (id, previous) => read(facts.parent, id, previous),
      parameters: (id, source) => read(facts.parameters, id, source),
    };
    return this.view = view;
  }

  observe(manager: Manager): CodeBranch | undefined {
    if (this.reading) return undefined;
    this.reading = true;
    try {
      if (typeof manager.getLeafId !== "function" || typeof manager.getEntry !== "function" || typeof manager.getSessionId !== "function") {
        this.reset();
        const facts = new BranchFacts();
        if (typeof manager.getBranch === "function") facts.append(manager.getBranch());
        return this.publish(facts);
      }

      const session = manager.getSessionId(), leaf = manager.getLeafId();
      const previous = this.cursor?.manager === manager && this.cursor.session === session && this.cursor.facts.reusable
        ? this.cursor : undefined;
      const tip = leaf === null ? undefined : manager.getEntry(leaf);
      if (leaf !== null && tip?.id !== leaf) throw new Error("Missing Code branch tip");
      if (previous && tip === previous.tip) return this.view;

      // Entries on abandoned branches are still addressable. Only an ancestor is a valid join.
      const suffix: SessionEntry[] = [];
      let entry = tip;
      while (entry && entry !== previous?.tip) {
        // The collected path supplies the slow pointer for cycle detection without extra host reads.
        if (suffix[Math.floor(suffix.length / 2)]?.id === entry.id) throw new Error("Cyclic Code branch");
        suffix.push(entry);
        const parentId = entry.parentId;
        if (parentId === null) { entry = undefined; break; }
        entry = manager.getEntry(parentId);
        if (!entry || entry.id !== parentId) throw new Error("Missing Code branch entry");
      }

      const facts = entry && previous ? previous.facts : new BranchFacts(manager);
      facts.append(suffix.reverse());
      if (manager.getLeafId() !== leaf || manager.getSessionId() !== session) throw new Error("Code branch moved during observation");
      this.cursor = {manager, session, tip, facts};
      return this.publish(facts);
    } catch {
      this.reset();
      return undefined;
    } finally { this.reading = false; }
  }
}
