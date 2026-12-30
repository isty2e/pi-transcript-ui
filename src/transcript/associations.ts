import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../intent.ts";
import { parametersAt, type Declarations, ToolDeclarations } from "../tool-declarations.ts";
import type { SummaryRequest } from "../tool-summary.ts";

type ObjectData = Record<string, unknown>;
export type Occurrence = {readonly id: string; readonly name: string | undefined};

export function slot(part: unknown): Occurrence | undefined {
  if (!isRecord(part) || part.type !== "toolCall") return;
  const {id, name} = part;
  // A malformed sibling can still dispute an otherwise valid call ID.
  if (typeof id === "string") return {id, name: typeof name === "string" ? name : undefined};
}

export function admission(stopReason: unknown) {
  const normal = stopReason === "stop" || stopReason === "toolUse";
  return {normal, eligible: normal || stopReason === "length"};
}

const unreadable = Symbol();

// A recorded position can outlive many reads. Its arguments can be shared
// with a mounted card and are sampled only within the current observation.
export class CallSlot {
  constructor(readonly index: number, readonly identity: Occurrence, readonly parameters: unknown,
    private readonly part: ObjectData, private readonly normal: boolean) {}

  sample(inputs: CallInputs) {
    let input = inputs.get(this);
    if (!input) inputs.set(this, input = new CallInput(this.part, this.normal));
    return input;
  }
}

export type CallInputs = WeakMap<CallSlot, CallInput>;

export class CallInput {
  private args: ObjectData | null | typeof unreadable | undefined;
  private sound: boolean | typeof unreadable | undefined;

  constructor(private readonly part: ObjectData, normal: boolean) {
    if (!normal) this.sound = false;
  }

  get unavailable() { return this.args === unreadable; }

  witness() {
    if (this.args === undefined) {
      try {
        const args = this.part.arguments;
        this.args = isRecord(args) ? args : null;
      } catch { this.args = unreadable; }
    }
    return this.args === unreadable ? undefined : this.args ?? undefined;
  }

  effectiveArguments() {
    if (this.sound === undefined) {
      try { this.sound = this.part.argumentsError == null; }
      catch { this.sound = unreadable; }
    }
    if (!this.sound) return;
    if (this.sound === unreadable) throw unreadable;
    const args = this.witness();
    if (this.args === unreadable) throw unreadable;
    return args;
  }

  request(source: "live" | "recorded"): SummaryRequest | undefined {
    try {
      const args = this.effectiveArguments();
      if (args) return {args, source, complete: true};
    } catch { /* A failed check cannot establish a valid request. */ }
    return;
  }
}

export interface AssistantKeys {
  readonly kind: "assistant";
  readonly normal: boolean;
  readonly message: ObjectData;
  readonly slots: readonly CallSlot[] | undefined;
}

// Keep just the position between batches. A later replay can bind the same
// position to an already accepted attempt rather than the new slot object.
type Position = {entry: object; index: number; name: string};
type MessageKeys = AssistantKeys | {
  readonly kind: "result";
  readonly entry: SessionMessageEntry;
  readonly message: ObjectData;
  readonly id: string;
  readonly name: string | undefined;
  readonly parameters: Declarations | null;
  readonly owner: Position | undefined;
} | {readonly kind: "other"} | undefined;
const otherMessage = {kind: "other"} as const;

function transparentEntry(type: string) {
  return ["custom", "label", "session_info", "model_change", "thinking_level_change", "usage", "context_edit"].includes(type);
}

export const INTENT_ENTRY = "pi-transcript-ui.intent.v1";

function intentLinks(entry: SessionEntry) {
  const links: {id: string; record: ObjectData}[] = [];
  if (entry.type === "custom" && entry.customType === INTENT_ENTRY) {
    const records = entry.data;
    if (Array.isArray(records)) for (const record of records) {
      if (!isRecord(record)) continue;
      const id = record.toolCallId;
      if (typeof id === "string") links.push({id, record});
    }
  }
  return links;
}

interface EntryLinks {
  readonly id: string | undefined;
  readonly continues: boolean;
  readonly transparent: boolean;
  readonly keys: MessageKeys;
  readonly intents?: ReturnType<typeof intentLinks>;
}

export interface CallPath {
  readonly inputs: CallInputs;
  readonly messages: readonly EntryLinks[];
  readonly declarationsAvailable: boolean;
}

export class CallIndex {
  private readonly discovery = new CallDiscovery();
  private readonly messages: EntryLinks[] = [];

  get reusable() { return this.discovery.declarations?.incomplete === false; }

  observe(entries: readonly SessionEntry[]): CallPath {
    const {discovery, messages} = this;
    let previous = messages.at(-1)?.id;
    for (let i = messages.length; i < entries.length; i++) {
      const entry = entries[i]!;
      const links = discovery.read(entry, previous);
      messages.push(links);
      previous = links.id;
    }
    return {messages, declarationsAvailable: !!discovery.declarations, inputs: new WeakMap()};
  }
}

// Capture mutable keys once. Direct calls can claim their first matching
// reply; consumers with stricter uniqueness rules get the same keys.
export class CallDiscovery {
  declarations: ToolDeclarations | undefined = new ToolDeclarations();
  readonly open = new Map<string, Position | null>();

  private claim(entry: object, slot: CallSlot) {
    const {id, name} = slot.identity;
    if (id) this.open.set(id, !name || this.open.has(id) ? null : {entry, index: slot.index, name});
  }

  private reply(entry: SessionMessageEntry, message: ObjectData, id: string): MessageKeys {
    const name = message.toolName;
    const open = this.open.get(id);
    const owner = open && open.name === name ? open : undefined;
    if (owner) this.open.delete(id);
    return {kind: "result", entry, message, id, name: typeof name === "string" ? name : undefined,
      parameters: this.declarations?.parameters() ?? null, owner};
  }

  read(entry: SessionEntry, previous: string | undefined): EntryLinks {
    const continues = !Object.hasOwn(entry, "parentId") || entry.parentId === (previous ?? null);
    if (!continues) this.open.clear();
    const id = entry.id;
    const transparent = transparentEntry(entry.type);
    const keys = this.keys(entry);
    if (!keys && !transparent) this.open.clear();
    return {id: typeof id === "string" ? id : undefined, continues, transparent, keys,
      ...(entry.type === "custom" && {intents: intentLinks(entry)})};
  }

  private keys(entry: SessionEntry): MessageKeys {
    const raw: unknown = entry.type === "message" ? entry.message : undefined;
    const message = isRecord(raw) ? raw : undefined;
    const role = message?.role;
    try { this.declarations?.append(entry, role === "system" ? message : undefined); }
    catch { this.declarations = undefined; }
    if (!message) return;
    if (role === "assistant") {
      const {content, stopReason} = message, {normal, eligible} = admission(stopReason);
      if (!Array.isArray(content)) return {kind: "assistant", normal, message, slots: undefined};
      this.declarations?.beginAssistant();
      const declarations = this.declarations?.parameters(), slots: CallSlot[] = [];
      for (const [index, part] of content.entries()) {
        const identity = slot(part);
        if (!identity) continue;
        const parameters = identity.name === undefined ? undefined : parametersAt(declarations, identity.name);
        const item = new CallSlot(index, identity, parameters, part, normal);
        if (eligible) this.claim(entry, item);
        slots.push(item);
      }
      return {kind: "assistant", normal, message, slots};
    }
    if (role === "toolResult" && entry.type === "message") {
      const id = message.toolCallId;
      if (typeof id === "string") return this.reply(entry, message, id);
    }
    return otherMessage;
  }
}
