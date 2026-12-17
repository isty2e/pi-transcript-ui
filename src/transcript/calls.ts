import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord, isRestorableIntentText, normalizeIntent, INTENT_LENGTH_LIMIT, type IntentRecord } from "../intent.ts";
import { ToolDeclarations, parametersAt, type Declarations } from "../tool-declarations.ts";
import type { SummaryRequest, SummaryResult } from "../tool-summary.ts";
import type { Reports } from "../tool-phase.ts";

export const INTENT_ENTRY = "pi-transcript-ui.intent.v1";
type ObjectData = Record<string, unknown>;
type Candidate = {command?: string; cmd?: string};
type Card = {toolName: string; toolCallId: string; args: unknown};

export interface CallObservation {
  readonly parameters: unknown;
  readonly request: SummaryRequest | undefined;
  readonly provisional: Candidate | undefined;
  readonly purpose: string | undefined;
  readonly reports: Reports;
  readonly result: SummaryResult | undefined;
}

export function normalMessage(message: ObjectData) {
  return message.stopReason === "stop" || message.stopReason === "toolUse";
}

export function effectiveArguments(message: ObjectData, part: ObjectData) {
  return normalMessage(message) && part.argumentsError == null && isRecord(part.arguments) ? part.arguments : undefined;
}

export function uniqueIds(content: readonly unknown[]) {
  const seen = new Set<string>(), unique = new Set<string>();
  for (const part of content) {
    if (!isRecord(part) || part.type !== "toolCall" || typeof part.id !== "string" || !part.id) continue;
    if (!seen.has(part.id)) unique.add(part.id);
    else unique.delete(part.id);
    seen.add(part.id);
  }
  return unique;
}

class Occurrence implements CallObservation {
  request: SummaryRequest | undefined;
  provisional: Candidate | undefined;
  purpose: string | undefined;
  reports: Reports = {};
  result: SummaryResult | undefined;
  sealed = false;
  unique = true;
  constructor(readonly id: string, readonly name: string, readonly parameters: unknown) {}

  fragment(part: ObjectData | undefined, end: boolean) {
    if (this.sealed) return;
    if (part) {
      const args = part.argumentsError == null && isRecord(part.arguments) ? part.arguments : {};
      this.provisional = {
        ...(typeof args.cmd === "string" ? {cmd: args.cmd} : {}),
        ...(typeof args.command === "string" ? {command: args.command} : {}),
      };
    }
    this.sealed = end;
  }

  close() {
    this.sealed = true;
    this.provisional = undefined;
    this.reports = {closed: true, ending: this.reports.ending};
  }

  finish(result: SummaryResult) {
    this.close();
    const ending = result.isError === true ? "error" : result.isError === false ? "ok" : "unknown";
    if (this.reports.ending && this.reports.ending !== ending) {
      this.result = undefined;
      this.reports = {ending: "unknown"};
    } else {
      this.reports = {ending};
      this.result = result;
    }
  }
}

class Batch {
  readonly calls = new Map<number, Occurrence>();
  readonly ids = new Map<string, Occurrence | null>();
  readonly dispatchable = new Set<Occurrence>();

  observe(index: number, part: ObjectData, declarations: Declarations) {
    const name = part.name, id = part.id;
    if (typeof name !== "string" || typeof id !== "string") return;
    const prior = this.calls.get(index);
    if (prior && prior.name === name && prior.id === id) return prior;
    if (prior) {
      prior.close();
      if (this.ids.get(prior.id) === prior) this.ids.delete(prior.id);
    }
    const call = new Occurrence(id, name, parametersAt(declarations, name));
    this.calls.set(index, call);
    if (id && this.ids.has(id)) {
      const other = this.ids.get(id);
      if (other) other.unique = false;
      call.unique = false;
      this.ids.set(id, null);
    } else if (id) this.ids.set(id, call);
    return call;
  }
}

function remember<K extends object, V>(map: WeakMap<K, V | null>, key: K, value: V) {
  if (!map.has(key)) map.set(key, value);
  else if (map.get(key) !== value) map.set(key, null);
}

/** Only this adapter joins Pi's delivery, session and insertion identities. */
export class CallHistory {
  private messages = new WeakMap<object, Batch | null>();
  private byEntry = new Map<string, Batch | null>();
  private arguments = new WeakMap<object, Occurrence | null>();
  private mounts = new WeakMap<object, Occurrence | null>();
  private insertions = new WeakMap<object, {message?: object; entry?: string}>();
  private known = new Set<string>();
  private response: {batch: Batch; declarations: Declarations} | undefined;
  private executing: Batch | undefined;
  private open = new Map<string, Occurrence | null>();
  private pending = new Map<string, string | null>();
  private declarations = new ToolDeclarations();
  private tip: string | undefined;
  private roleReaders = new Map<string, Set<() => void>>();

  // A request can select an operation. Progress, fragments and fitting cannot.
  watchRequest(id: string, dirty: () => void) {
    let readers = this.roleReaders.get(id);
    if (!readers) this.roleReaders.set(id, readers = new Set());
    readers.add(dirty);
    return () => {
      readers.delete(dirty);
      if (!readers.size) this.roleReaders.delete(id);
    };
  }

  private changed(id: string) {
    for (const dirty of this.roleReaders.get(id) ?? []) dirty();
  }

  hasClaimant(card: Card) { return this.known.has(card.toolCallId); }
  get awaitingExecution() { return this.executing !== undefined; }

  start(message: ObjectData, declarations: Declarations) {
    this.abandon();
    this.response = {batch: new Batch(), declarations};
    this.update(message);
  }

  update(message: {content?: unknown}, delta?: ObjectData) {
    if (!this.response || !Array.isArray(message.content)) return;
    const {batch, declarations} = this.response;
    remember(this.messages, message, batch);
    const index = delta?.contentIndex;
    const end = delta?.type === "toolcall_end";
    for (const [i, part] of message.content.entries()) {
      if (index !== undefined && i !== index || !isRecord(part) || part.type !== "toolCall") continue;
      if (batch.calls.get(i)?.sealed) continue;
      const snapshot = end && isRecord(delta.toolCall) ? delta.toolCall : part;
      const previous = batch.calls.get(i);
      const call = batch.observe(i, snapshot, declarations);
      if (!call || call.sealed) continue;
      if (previous !== call) this.changed(call.id);
      this.known.add(call.id);
      if (isRecord(part.arguments)) remember(this.arguments, part.arguments, call);
      call.fragment(end && !Object.hasOwn(snapshot, "arguments") && snapshot.argumentsError == null ? undefined : snapshot, end);
    }
  }

  abandon() {
    for (const call of this.response?.batch.calls.values() ?? []) call.close();
    this.response = undefined;
  }

  finalize(original: ObjectData, message: ObjectData, purposes: ReadonlyMap<string, string>, declarations: Declarations) {
    const {batch, declarations: offered} = this.response ?? {batch: new Batch(), declarations};
    this.response = undefined;
    this.executing = batch;
    remember(this.messages, original, batch);
    this.complete(batch, message, purposes, offered, false);
  }

  private complete(batch: Batch, message: ObjectData, purposes: ReadonlyMap<string, string | null>,
    declarations: Declarations, saved: boolean) {
    remember(this.messages, message, batch);
    for (const call of batch.calls.values()) call.close();
    if (!Array.isArray(message.content)) return;
    const unique = uniqueIds(message.content);
    const eligible = normalMessage(message) || message.stopReason === "length";
    for (const [index, part] of message.content.entries()) {
      if (!isRecord(part) || part.type !== "toolCall") continue;
      const call = batch.observe(index, part, declarations);
      if (!call) continue;
      this.known.add(call.id);
      this.changed(call.id);
      call.sealed = true;
      if (isRecord(part.arguments)) remember(this.arguments, part.arguments, call);
      const args = effectiveArguments(message, part);
      call.request = args && {args: {...args}, source: saved ? "recorded" : "live", complete: true};
      call.purpose = args && unique.has(call.id) ? purposes.get(call.id) ?? undefined : undefined;
      call.reports = saved || !eligible ? {closed: true} : {activity: "pending"};
      if (!saved && eligible && call.id && unique.has(call.id)) batch.dispatchable.add(call);
      if (saved && eligible && call.id) this.open.set(call.id, this.open.has(call.id) ? null : call);
    }
  }

  execution(event: {toolName: string; toolCallId: string; parentToolCallId?: string; args?: unknown}, result?: SummaryResult) {
    if (!this.executing || event.parentToolCallId) return;
    const call = this.executing?.ids.get(event.toolCallId);
    if (!call || call.name !== event.toolName || !this.executing.dispatchable.has(call)) return;
    if (result) call.finish(result);
    else if (!call.reports.closed && !call.reports.ending) {
      // Pi can insert notices before a card created directly from the dispatch.
      call.reports = {activity: "running"};
      if (isRecord(event.args) && this.arguments.get(event.args) !== call) {
        const added = !this.arguments.has(event.args);
        remember(this.arguments, event.args, call);
        if (added) this.changed(call.id);
      }
    }
  }

  closeTurn() {
    this.abandon();
    for (const call of this.executing?.calls.values() ?? []) call.close();
    this.executing = undefined;
  }

  restore(entries: readonly unknown[]) {
    this.closeTurn();
    for (const id of this.roleReaders.keys()) this.changed(id);
    this.messages = new WeakMap();
    this.byEntry.clear();
    this.known.clear();
    this.arguments = new WeakMap();
    this.mounts = new WeakMap();
    this.open.clear();
    this.pending.clear();
    this.tip = undefined;
    this.declarations = new ToolDeclarations();
    this.append(entries);
  }

  append(entries: readonly unknown[]) {
    const batch = entries as readonly SessionEntry[];
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.type !== "string") { this.pending.clear(); this.open.clear(); continue; }
      if (Object.hasOwn(entry, "parentId") && entry.parentId !== (this.tip ?? null)) {
        this.pending.clear();
        this.open.clear();
      }
      this.tip = typeof entry.id === "string" ? entry.id : undefined;
      const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
      this.declarations.append(entry as unknown as SessionEntry, message, batch);
      if (entry.type === "custom") {
        if (entry.customType === INTENT_ENTRY && Array.isArray(entry.data)) for (const record of entry.data) {
          if (!isRecord(record) || record.source !== "model" || typeof record.toolCallId !== "string" ||
              !isRestorableIntentText(record.text)) continue;
          const text = normalizeIntent(record.text, INTENT_LENGTH_LIMIT);
          if (!text) continue;
          const previous = this.pending.get(record.toolCallId);
          this.pending.set(record.toolCallId, previous === undefined || previous === text ? text : null);
        }
        continue;
      }
      if (["label","session_info","model_change","thinking_level_change","usage","context_edit"].includes(entry.type)) continue;
      if (message?.role === "assistant") {
        this.declarations.beginAssistant();
        const calls = new Batch();
        this.complete(calls, message, this.pending, this.declarations.parameters(), true);
        if (this.tip) this.byEntry.set(this.tip, this.byEntry.has(this.tip) ? null : calls);
      } else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
        const call = this.open.get(message.toolCallId);
        if (call?.name === message.toolName && call) {
          call.finish(message);
          this.open.delete(call.id);
        }
      } else if (!message) this.open.clear();
      this.pending.clear();
    }
    this.declarations.finishBatch(entries.length);
  }

  // Restrict the lookup to the actual assistant component at the start of
  // this insertion batch. The argument witness also works in deferred ranges.
  bind(card: Card, component?: object) {
    if (this.mounts.has(card)) return;
    if (!this.insertions.has(card)) {
      this.insertions.set(card, {
        ...(isRecord(component) && isRecord(component.lastMessage) ? {message: component.lastMessage} : {}),
        ...(isRecord(component) && typeof component.messageId === "string" ? {entry: component.messageId} : {}),
      });
    }
    const {message, entry: entryId} = this.insertions.get(card) ?? {};
    const batch = message ? this.messages.get(message) : undefined;
    const entry = entryId ? this.byEntry.get(entryId) : undefined;
    if (entry === null || batch === null || entry && batch && entry !== batch) {
      this.mounts.set(card, null);
      return;
    }
    const owner = entry ?? batch;
    const match = owner?.ids.get(card.toolCallId);
    const shared = isRecord(card.args) ? this.arguments.get(card.args) : undefined;
    if (match === null || match && shared && match !== shared ||
        shared && (!shared.unique || shared.name !== card.toolName || shared.id !== card.toolCallId)) {
      this.mounts.set(card, null);
      return;
    }
    if (owner && !match) return;
    const call = match ?? shared;
    if (call && call.id && call.id === card.toolCallId && call.name === card.toolName) {
      this.mounts.set(card, call);
      this.changed(call.id);
    }
  }

  copyWitness(source: Card, copy: Card) {
    const mounts = this.mounts, owner = mounts.get(source), witness = this.insertions.get(source);
    return () => {
      if (mounts !== this.mounts || copy.toolName !== source.toolName || copy.toolCallId !== source.toolCallId) return;
      if (witness) this.insertions.set(copy, witness);
      if (owner !== undefined) remember(mounts, copy, owner);
      this.changed(copy.toolCallId);
    };
  }

  release(card: Card) { this.mounts.delete(card); this.insertions.delete(card); }

  observation(card: Card): CallObservation | undefined {
    if (!this.mounts.has(card) && this.insertions.has(card)) this.bind(card);
    const call = this.mounts.get(card);
    return call?.unique && call.id === card.toolCallId && call.name === card.toolName ? call : undefined;
  }

  purpose(message: object, id: string): IntentRecord | undefined {
    const text = this.messages.get(message)?.ids.get(id)?.purpose;
    return text ? {toolCallId: id, source: "model", text} : undefined;
  }
}
