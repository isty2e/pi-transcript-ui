import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../intent.ts";
import { CallIndex, type CallPath, type CallSlot } from "../transcript/associations.ts";
import { inspectSavedRoot, type SavedInspection } from "./activity.ts";
import { mergeLateReplies, readInvocationKey, possibleInvocation, isContinuation, savedCodeMetadata, savedRecording, matchesCell, agreesWithCell,
  possibleTraceAddresses, type LateReplies, type LateReply, type TraceClaim, type UncheckedTraces, type SavedInvocationRead } from "./saved-invocation.ts";
import { deliveryRestriction, lateReplyStatus } from "./model.ts";
import { NO_DECLARATIONS, type DeclarationMatch, type Declarations } from "../tool-declarations.ts";
export { NO_DECLARATIONS };

type Manager = ExtensionContext["sessionManager"];

export interface ParentSource {
  readonly id: string;
  readonly name: string;
  readonly programUnreadable?: true;
  readonly message: Record<string, unknown>;
  readonly callParameters: unknown;
  readonly code: string | undefined;
  readonly parameters: DeclarationMatch;
}

interface Delivery {
  readonly id: string;
  readonly slot: Result;
  readonly message: Record<string, unknown>;
  readonly details: Record<string, unknown>;
  readonly nested: unknown;
  readonly content: unknown;
  readonly position: number;
}

interface Address {
  readonly entry: SessionMessageEntry;
  readonly message: Record<string, unknown>;
  readonly name: string;
  parameters: Declarations | null;
  cellId?: string | null;
}

interface Result extends Address {
  unplaced?: ReceiptLocation;
  membership?: {cell: CellReplies; position: number};
  previous?: ReturnType<CellReplies["earlier"]>;
  recording?: ReturnType<typeof savedRecording>;
  root?: SavedInspection | null | typeof unreadable;
}

// One lifetime, in branch order. Repeated receipts are references, not copies of their payloads.
class CellReplies {
  private unassigned = new Map<string, {trace: Record<string, unknown>; position: number}>();
  private readonly running = new Map<string, Record<string, unknown> | null>();
  private readonly owners = new Map<string, string>();
  private readonly disputed = new Map<string, number>();
  private readonly claims = new Map<string, {reply: LateReply; source: Delivery | undefined; since: number}>();
  private readonly uncertainTraces = new Map<string, number>();
  private uncheckedFrom = Infinity;
  private since = 0;
  hasYield = false;

  constructor(private readonly cellId: string) {}

  // A possible restart breaks proof of continuity, but cannot erase a dispute.
  possibleRestart(position: number) {
    this.hasYield = false;
    this.since = position;
    this.unassigned = new Map();
  }

  // A wait can contradict any reply in the lifetime. A possible program
  // can affect only yields from its position onward.
  uncertain(claims: UncheckedTraces, from: number) {
    if (claims === "all") this.uncheckedFrom = Math.min(this.uncheckedFrom, from);
    else for (const {id, child} of claims) {
      this.uncertainTraces.set(id, Math.min(this.uncertainTraces.get(id) ?? Infinity, from));
      if (child) this.disputed.set(child, Math.min(this.disputed.get(child) ?? Infinity, from));
    }
  }

  // Capture the boundary, not a copy of the cell. A rewrapped message cannot
  // count its own trace or a later delivery as previously shown.
  earlier(end: number) {
    const {unassigned} = this;
    if (!unassigned.size) return;
    return (id: string) => {
      const prior = unassigned.get(id);
      return prior && prior.position < end ? prior.trace : undefined;
    };
  }

  // A stopped or failed wait can repeat activity, but cannot supply or
  // dispute late replies. Keep that history independent of claim admission.
  remember(position: number, claims: readonly TraceClaim[]) {
    for (const {id, child, pending, trace} of claims) {
      if (!child && !pending && !this.unassigned.has(id)) this.unassigned.set(id, {trace, position});
    }
  }

  append(claims: readonly TraceClaim[], delivery?: Delivery): void {
    if (delivery) {
      const {slot, position} = delivery;
      if (slot.recording?.inventory?.membershipKnown) slot.membership = {cell: this, position};
    }
    for (const {trace, id: traceId, child, pending} of claims) {
      const owner = this.owners.get(traceId);
      if (owner && (child && owner !== child || this.claims.has(owner) && (pending || !child))) {
        this.disputed.set(owner, 0);
        if (child) this.disputed.set(child, 0);
      }
      if (child) this.owners.set(traceId, child);
      if (pending) {
        const prior = this.running.get(traceId);
        if (prior === undefined) this.running.set(traceId, trace);
        else if (prior) {
          try {
            if (prior.name === trace.name && isDeepStrictEqual(prior.input, trace.input)) continue;
          } catch { /* Agreement could not be checked. */ }
          this.running.set(traceId, null);
        }
        continue;
      }
      if (!child) {
        this.running.set(traceId, null);
        continue;
      }
      if (this.running.get(traceId) === null) this.disputed.set(child, 0);
      const part = {child, cellId: this.cellId, traceId, trace};
      const prior = this.claims.get(child);
      if (prior?.source) {
        const merged = mergeLateReplies(prior.reply, part);
        if (merged) prior.reply = merged;
        else this.disputed.set(child, 0);
      } else {
        const reply = prior ? mergeLateReplies(part, prior.reply) : part;
        if (reply) this.claims.set(child, {reply, source: delivery, since: this.since});
        else this.disputed.set(child, 0);
      }
    }
  }

  snapshot(position: number, gap: NonNullable<SavedInvocationRead["gap"]>, validate: (source: Delivery) => boolean): LateReplies | undefined {
    if (position >= this.uncheckedFrom) return;
    const replies = new Map<string, LateReply>();
    for (const {record: {id: child, status}} of gap.missing) {
      const claim = this.claims.get(child);
      if (claim?.source && claim.since <= position && claim.source.position > position &&
          (claim.reply.repeatedError === undefined || claim.reply.repeatedError === (status === "error")) &&
          position < (this.disputed.get(child) ?? Infinity) && position < (this.uncertainTraces.get(claim.reply.traceId) ?? Infinity) &&
          gap.pending.has(claim.reply.traceId) && validate(claim.source)) replies.set(child, claim.reply);
    }
    return replies.size ? replies : undefined;
  }
}

interface Call {
  readonly slot: CallSlot;
  result?: Address;
}

export interface CodeBranch {
  current(): boolean;
  readonly entries: readonly SessionEntry[];
  readonly calls: CallPath;
  // A successful miss (null) can revoke a binding. An unavailable read (undefined) cannot.
  parent(id: string): ParentSource | null | undefined;
  saved(id: string, entry: ParentSource): (SavedInspection & {readonly late?: LateReplies}) | null | undefined;
  parameters(id: string, source: object): DeclarationMatch;
}

const unreadable = Symbol("unreadable Code delivery");
const changedPosition = Symbol("changed Code result position");

function matchesAddress(message: Record<string, unknown>, id: string, slot: Address) {
  return message.role === "toolResult" && message.toolCallId === id && message.toolName === slot.name;
}

interface Candidate { readonly id: string; readonly slot: Address; readonly position: number }

interface ReceiptLocation {
  readonly details: Record<string, unknown> | undefined;
  readonly marked: boolean;
  readonly cellId: string | undefined;
}

// A readable identifier can rule out a cell without proving this is a Code receipt.
function locateReceipt(message: unknown): ReceiptLocation | undefined {
  const value = isRecord(message) ? message.details : undefined;
  let marked = false;
  try {
    const metadata = savedCodeMetadata(value);
    if (metadata === undefined) return;
    marked = !!metadata;
  } catch { /* The marker is unresolved. */ }
  const details = isRecord(value) ? value : undefined;
  let cellId;
  try { cellId = details?.cellId; } catch { /* No known cell. */ }
  return {details, marked, cellId: typeof cellId === "string" && cellId || undefined};
}

class CodeLocations {
  private readonly pending = new Set<Candidate>();
  private readonly byCell = new Map<string, Candidate[]>();
  readonly parents = new Map<string, Call | undefined>();
  readonly history = new WeakMap<object, Address>();
  private readonly window = new Map<string, Call | undefined>();
  readonly selected = new Map<Address, string>();
  private length = 0;

  // Open delivery metadata only when a yield or continuation needs it. Store
  // addresses, never the trace evidence or permission to use a reply.
  classify(retry: (call: Call, slot: Address, receipt: ReceiptLocation) => boolean) {
    for (const candidate of this.pending) {
      const {slot, id, position} = candidate;
      const call = this.parents.get(id);
      if (call?.result === slot) {
        let receipt;
        try { receipt = locateReceipt(slot.entry.message); }
        catch { continue; }
        if (receipt && (!receipt.marked || !receipt.cellId)) {
          if (retry(call, slot, receipt)) continue;
          receipt = undefined;
        }
        slot.cellId = receipt?.cellId ?? null;
        if (slot.cellId) {
          let list = this.byCell.get(slot.cellId);
          if (!list) this.byCell.set(slot.cellId, list = []);
          // A temporarily unreadable address may rejoin before newer ones.
          const end = list.at(-1);
          if (end && end.position > position) list.splice(list.findIndex(item => item.position > position), 0, candidate);
          else list.push(candidate);
        }
      }
      this.pending.delete(candidate);
    }
  }

  // A position without a readable cell can lie on either side of a known
  // delivery. Keep it in branch order until classification succeeds.
  *candidates(cellId: string) {
    const known = this.byCell.get(cellId) ?? [];
    let i = 0;
    for (const candidate of this.pending) {
      while (i < known.length && known[i]!.position < candidate.position) yield known[i++]!;
      yield candidate;
    }
    while (i < known.length) yield known[i++]!;
  }

  // A previously selected result can itself be the competitor. Check these
  // positions together before a new read admits any of their siblings.
  aligned() {
    for (const [slot, id] of this.selected) {
      if (slot.entry.message !== slot.message || !matchesAddress(slot.message, id, slot)) return false;
    }
    this.selected.clear();
    return true;
  }

  // Code requires a unique named pair on the branch. Declaration scope
  // starts again at each assistant, even when the branch-wide match fails.
  extend(calls: CallPath) {
    const {window} = this;
    for (; this.length < calls.messages.length; this.length++) {
      const {keys} = calls.messages[this.length]!;
      if (keys?.kind === "assistant" && keys.slots) {
        window.clear();
        if (!keys.normal) continue;
        for (const slot of keys.slots) {
          const {id, name} = slot.identity;
          if (name === undefined) continue;
          const call = {slot};
          this.parents.set(id, this.parents.has(id) ? undefined : call);
          window.set(id, window.has(id) ? undefined : call);
        }
      }
      if (keys?.kind !== "result") continue;
      const {id, name, entry, message} = keys;
      const parent = this.parents.get(id), local = window.get(id);
      const previous = local?.result;
      const reply: Address | undefined = name === undefined ? undefined : {entry, name, message, parameters: null};
      // Even an earlier or differently named reply disputes branch uniqueness.
      if (reply && parent && !parent.result && parent.slot.identity.name === name) {
        parent.result = reply;
        if (name !== "codemode") this.pending.add({id, slot: reply, position: this.length});
      } else this.parents.set(id, undefined);

      if (!reply || !local || local.slot.identity.name !== name) continue;
      if (previous) {
        this.history.delete(previous.message);
        window.set(id, undefined);
      } else {
        local.result = reply;
        reply.parameters = keys.parameters;
        this.history.set(message, reply);
      }
    }
  }
}

class BranchFacts {
  private readonly cells = new Map<string, CellReplies | undefined>();
  private readonly programs = new Map<Call, string | undefined | typeof unreadable>();
  private readonly results = new Map<Address, Result>();

  constructor(private readonly calls: CallPath, private readonly locations: CodeLocations,
    private readonly manager?: Manager) {
    locations.extend(calls);
  }

  private result(address: Address) {
    let slot = this.results.get(address);
    if (!slot) this.results.set(address, slot = {...address});
    return slot;
  }

  private program(call: Call) {
    if (!this.programs.has(call)) {
      const {slot} = call;
      try { this.programs.set(call, readInvocationKey(slot.sample(this.calls.inputs).effectiveArguments(), slot.parameters)); }
      catch { this.programs.set(call, unreadable); }
    }
    return this.programs.get(call);
  }

  private indexReplies(cellId: string): void {
    if (this.cells.has(cellId)) return;
    if (!this.cells.size) this.locations.classify((call, slot, receipt) => {
      // Null or primitive metadata alone is no reason to keep scanning a
      // completed request that we know was neither a program nor a wait.
      if (!receipt.details && call.slot.parameters !== null && this.program(call) === undefined) return false;
      this.result(slot).unplaced = receipt;
      return true;
    });
    this.cells.set(cellId, undefined);
    for (const candidate of this.locations.candidates(cellId)) {
      const {id, slot} = candidate;
      // A new competitor anywhere on the branch can disqualify an old
      // address, including a restart that used to split this cell.
      const call = this.locations.parents.get(id);
      if (call?.result !== slot) continue;
      const code = this.program(call);
      if (code === undefined && (call.slot.parameters !== null || !call.slot.sample(this.calls.inputs).effectiveArguments())) continue;
      const key = typeof code === "string" ? code : undefined;
      const possible = key ? undefined : possibleInvocation(call.slot.sample(this.calls.inputs).witness(), call.slot.parameters, cellId);
      if (possible && !possible.start && !possible.wait) continue;
      this.indexDelivery(cellId, candidate, key, possible);
    }
  }

  // Cell evidence does not depend on a successful display projection. It
  // must also be available while a wait is checking its own earlier traces.
  private recording(slot: Result, code: string | undefined) {
    if (!("recording" in slot)) slot.recording = savedRecording(slot.message, code);
    return slot.recording;
  }

  private root(id: string, slot: Result, message: Record<string, unknown>, code: string, cellId?: string) {
    const previous = cellId && isContinuation(code) ? (trace: string) => {
      this.indexReplies(cellId);
      return slot.previous?.(trace);
    } : undefined;
    if (slot.message !== message) return inspectSavedRoot(id, message, code, savedRecording(message, code), previous);
    if (!("root" in slot)) {
      try { slot.root = inspectSavedRoot(id, message, code, this.recording(slot, code), previous); }
      catch (error) { slot.root = unreadable; throw error; }
    }
    if (slot.root === unreadable) throw unreadable;
    return slot.root;
  }

  saved(id: string, entry: ParentSource) {
    const address = this.locations.parents.get(id)?.result;
    if (!address || entry.code === undefined) return null;
    const {message, code} = entry;
    const details = savedCodeMetadata(message.details);
    const cellId = matchesCell(code, details) && (isContinuation(code) || details.status === "yielded") ? details.cellId : undefined;
    if (cellId && address.cellId !== undefined && address.cellId !== cellId) throw changedPosition;
    const slot = this.result(address);
    const inspection = this.root(id, slot, message, code, cellId);
    const gap = inspection?.root?.delivery.gap;
    if (!gap || !cellId || message !== slot.message) return inspection;
    this.indexReplies(cellId);
    const member = slot.membership;
    const late = member?.cell.snapshot(member.position, gap, link => {
      try {
        const wait = this.current(link.id, link.slot, link.message);
        return wait === link.message && wait.details === link.details && wait.content === link.content &&
          wait.nestedCalls === link.nested && wait.isError === false;
      } catch (error) {
        // Only a structural change invalidates the rest of this branch.
        if (error === changedPosition) throw error;
        return false;
      }
    });
    return late ? {...inspection, late} : inspection;
  }

  private cell(cellId: string) {
    let cell = this.cells.get(cellId);
    if (!cell) this.cells.set(cellId, cell = new CellReplies(cellId));
    return cell;
  }

  private indexDelivery(cellId: string, {id, slot: address, position}: Candidate, key: string | undefined,
      possible: ReturnType<typeof possibleInvocation> | undefined): void {
    const continuation = isContinuation(key);
    if (continuation && key !== "resume:" + cellId && key !== "stop:" + cellId) return;
    const wait = possible?.wait ?? continuation;
    const from = wait ? 0 : position;
    const slot = this.result(address);
    let message: Record<string, unknown> | undefined, location = slot.unplaced, details;
    try {
      message = address.entry.message === address.message ? address.message : this.current(id, address);
      if (address.cellId) {
        location = locateReceipt(message);
        if (!location) return;
      }
      if (location?.cellId && location.cellId !== cellId) return;
      if (location?.details && !agreesWithCell(location.details, cellId)) return;
      if (location?.marked && location.cellId) details = location.details;
    } catch (error) { if (error === changedPosition) throw error; }
    const actual = location?.details;
    if (continuation) {
      if (details) slot.previous = this.cells.get(cellId)?.earlier(position);
    } else if (details && key) {
      // A confirmed program starts a lifetime even if it failed.
      this.cells.set(cellId, undefined);
    } else if (possible?.start !== false) this.cells.get(cellId)?.possibleRestart(position);

    const status = lateReplyStatus(message, actual);
    const excluded = key === "stop:" + cellId || status === "excluded";
    let recording;
    try {
      if (message?.terminate === true || actual && deliveryRestriction(actual)) return;
      if (!message || !details || status === "unknown" || details.trace_truncated === true) {
        if (excluded) return;
        this.cell(cellId).uncertain(possibleTraceAddresses(actual), from);
        return;
      }
      recording = message === slot.message ? this.recording(slot, key) : savedRecording(message, key);
      if (!recording || wait && recording.inventory?.activities.some(({record}) => !record.id.startsWith(id + "/"))) return;
      const {envelope, partial, damaged} = recording;
      const cell = this.cell(cellId);
      // A wait can contradict later claims even if the original yield is
      // unreadable. Only a verified yield lets us link deliveries positively.
      const receipt = envelope ?? partial?.receipt;
      const verified = key && receipt && !damaged;
      if (verified && status === "yielded" && !excluded) cell.hasYield = true;
      if (verified && envelope && cell.hasYield) cell.remember(position, envelope.claims);
      if (excluded || status === "result" && !wait) return;

      const claims = envelope?.claims ?? partial?.claims;
      if (!claims) return;
      if (partial) cell.uncertain(partial.unchecked, from);
      if (possible && !wait) {
        cell.uncertain(claims, from);
        return;
      }
      const supply = cell.hasYield && verified && !receipt.outcome.isError;
      cell.append(claims, supply ? {id, slot, position, message, details, content: message.content, nested: message.nestedCalls} : undefined);
    } catch {
      if (!excluded) this.cell(cellId).uncertain(recording?.envelope?.claims ?? possibleTraceAddresses(actual), from);
    }
  }

  private current(id: string, slot: Address, previous?: Record<string, unknown>): Record<string, unknown> {
    const entry = this.manager ? this.manager.getEntry(slot.entry.id) : slot.entry;
    const raw: unknown = entry?.type === "message" ? entry.message : undefined;
    const message = previous && raw === previous ? previous : isRecord(raw) ? raw : undefined;
    if (entry !== slot.entry || !message || !matchesAddress(message, id, slot)) throw changedPosition;
    this.locations.selected.set(slot, id);
    return message;
  }

  parent(id: string): ParentSource | null {
    const call = this.locations.parents.get(id), slot = call?.result;
    if (!slot) return null;
    const message = this.current(id, slot);
    if (slot.name !== "codemode") {
      const details = savedCodeMetadata(message.details);
      if (details === undefined) return null;
      if (details === null) throw unreadable;
    }

    const parameters = this.calls.declarationsAvailable ? slot.parameters : undefined;
    const source = {id: slot.entry.id, name: slot.name, callParameters: call.slot.parameters, message, parameters};
    const code = this.program(call);
    if (code !== unreadable) return {...source, code};
    // A native program gates Flat promotion, not the direct list or its recorder.
    if (slot.name !== "codemode") throw unreadable;
    return {...source, code: undefined, programUnreadable: true};
  }

  parameters(id: string, source: object): DeclarationMatch {
    if (!this.calls.declarationsAvailable) return undefined;
    // A standalone delivery has no branch declaration. A competing claimant is a miss instead.
    if (!this.locations.parents.has(id)) return NO_DECLARATIONS;
    const slot = this.locations.parents.get(id)?.result;
    if (slot) return this.current(id, slot) === source ? slot.parameters : null;

    const occurrence = this.locations.history.get(source);
    return occurrence && this.current(id, occurrence) === source ? occurrence.parameters : null;
  }
}

interface Cursor {
  readonly manager: Manager;
  readonly session: string;
  readonly tip: SessionEntry | undefined;
  readonly entries: SessionEntry[];
  readonly index: CallIndex;
  readonly locations: CodeLocations;
}

export class CodeBranchIndex {
  private cursor: Cursor | undefined;
  // Invalidate old views without retaining their decoded deliveries between observations.
  private publication: symbol | undefined;
  private reading = false;

  reset(): void { this.cursor = undefined; this.publication = undefined; }

  private publish(calls: CallPath, entries: readonly SessionEntry[], locations: CodeLocations, manager?: Manager): CodeBranch {
    let facts: BranchFacts | undefined;
    const owner = this, publication = this.publication = Symbol();
    const current = () => owner.publication === publication;
    function read<T>(select: (facts: BranchFacts) => T): T | undefined {
      if (owner.reading || !current()) return undefined;
      owner.reading = true;
      try { return select(facts ??= new BranchFacts(calls, locations, manager)); }
      catch (error) {
        // Only a change of position can invalidate another call's uniqueness.
        if (error === changedPosition) owner.reset();
        return undefined;
      }
      finally { owner.reading = false; }
    }
    return {
      entries, calls, current,
      parent: id => read(facts => facts.parent(id)),
      saved: (id, entry) => read(facts => facts.saved(id, entry)),
      parameters: (id, source) => read(facts => facts.parameters(id, source)),
    };
  }

  observe(manager: Manager): CodeBranch | undefined {
    if (this.reading) return undefined;
    this.publication = undefined;
    this.reading = true;
    try {
      if (typeof manager.getLeafId !== "function" || typeof manager.getEntry !== "function" || typeof manager.getSessionId !== "function") {
        this.reset();
        const entries = typeof manager.getBranch === "function" ? manager.getBranch() : [];
        return this.publish(new CallIndex().observe(entries), entries, new CodeLocations());
      }

      const session = manager.getSessionId(), leaf = manager.getLeafId();
      const previous = this.cursor?.manager === manager && this.cursor.session === session
        ? this.cursor : undefined;
      const tip = leaf === null ? undefined : manager.getEntry(leaf);
      if (leaf !== null && tip?.id !== leaf) throw new Error("Missing Code branch tip");

      // Entries on abandoned branches are still addressable. Only an ancestor is a valid join.
      const suffix: SessionEntry[] = [];
      let entry = tip, firstKept: string | undefined, pastKept = false;
      while (entry && entry !== previous?.tip) {
        // The collected path supplies the slow pointer for cycle detection without extra host reads.
        if (suffix[Math.floor(suffix.length / 2)]?.id === entry.id) throw new Error("Cyclic Code branch");
        suffix.push(entry);
        const parentId = entry.parentId;
        if (entry.type === "compaction") {
          if (pastKept) { entry = undefined; break; }
          firstKept ??= entry.firstKeptEntryId;
        }
        if (entry.id === firstKept) pastKept = true;
        if (parentId === null) { entry = undefined; break; }
        entry = manager.getEntry(parentId);
        if (!entry || entry.id !== parentId) throw new Error("Missing Code branch entry");
      }

      // Pi appends to a branch. Only the same ancestor object in this session
      // can extend the structural index; payload reads belong to the new view.
      const ancestor = entry ? previous : undefined;
      const entries = ancestor?.entries ?? [];
      const {index, locations} = ancestor?.locations.aligned() ? ancestor :
        {index: new CallIndex(), locations: new CodeLocations()};
      for (let i = suffix.length - 1; i >= 0; i--) entries.push(suffix[i]!);
      const calls = index.observe(entries);
      if (manager.getLeafId() !== leaf || manager.getSessionId() !== session) throw new Error("Code branch moved during observation");
      this.cursor = index.reusable ? {manager, session, tip, entries, index, locations} : undefined;
      return this.publish(calls, entries, locations, manager);
    } catch {
      this.reset();
      return undefined;
    } finally { this.reading = false; }
  }
}
