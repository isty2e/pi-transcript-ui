import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { admission, CallDiscovery, CallInput, slot,
  type AssistantKeys, type CallInputs, type CallPath, type CallSlot, type Occurrence } from "./associations.ts";
import { isRecord, isRestorableIntentText, normalizeIntent, INTENT_LENGTH_LIMIT, type IntentRecord } from "../intent.ts";
import { parametersAt, type Declarations } from "../tool-declarations.ts";
import { captureReport } from "../codemode/summary.ts";
import { captureSubmission, type ReportedResult, type SubmittedRequest,
  type SummaryPathBase, type SummaryRequest, type SummaryResult } from "../tool-summary.ts";
import { reportedEnding, type Reports } from "../tool-phase.ts";
import { UNREADABLE_REPORT } from "../tool-metrics.ts";

export { INTENT_ENTRY } from "./associations.ts";
type ObjectData = Record<string, unknown>;
type Candidate = {command?: string; cmd?: string};
type Card = {toolName: string; toolCallId: string; args: unknown};
type CapturedResult = SummaryResult & {readonly role?: string; readonly incomplete?: true};

export interface CallObservation {
  readonly occurrence: symbol;
  readonly parameters: unknown;
  readonly pathBase?: SummaryPathBase | undefined;
  readonly request: SummaryRequest | SubmittedRequest | undefined;
  readonly provisional: Candidate | undefined;
  readonly purpose: string | undefined;
  readonly reports: Reports;
  readonly result: CapturedResult | ReportedResult | undefined;
}

interface Delivery extends Omit<CallObservation, "occurrence" | "provisional" | "request" | "result"> {
  readonly request: SubmittedRequest | undefined;
  readonly replies: SubmittedRequest["replies"] | undefined;
  readonly result: ReportedResult | undefined;
}

interface RecordedCall {
  readonly slot: CallSlot;
  readonly purposes: readonly ObjectData[] | undefined;
  reply?: ObjectData;
}

interface MatchedCall {
  readonly parameters: unknown;
  readonly submitted: SubmittedRequest | undefined;
  readonly record?: {readonly request: Occurrence; readonly reply: symbol | undefined};
  read(): CallObservation;
}

// Comparison keys must not retain a result or its branch record.
const identities = new WeakMap<object, symbol>();
function identityKey(value: unknown) {
  if (!value || typeof value !== "object") return;
  let key = identities.get(value);
  if (!key) identities.set(value, key = Symbol());
  return key;
}

export function cardSource(card: Card) {
  // Placement must not invoke a result accessor. Only a stored value
  // establishes that the card still owns the same reply.
  let reply: symbol | undefined;
  try {
    reply = identityKey(Object.getOwnPropertyDescriptor(card, "result")?.value);
  }
  catch { reply = undefined; }
  return {request: "card" as const, reply};
}

export class CallPass {
  constructor(readonly match: (card: Card) => MatchedCall | undefined,
    readonly hasClaimant: (card: Card) => boolean, readonly current: () => boolean = () => true) {}

  observation(card: Card) { return this.match(card)?.read(); }
}

const unreadable = Symbol();

export function captureResult(result: SummaryResult & {terminate?: boolean; role?: unknown},
  card?: "immediate"): CapturedResult {
  const value: ObjectData = {};
  for (const key of ["content", "isError", "terminate", "details", "structuredContent", "durationMs", "role"] as const) {
    // Only standalone cards still need to establish the result's role.
    if (key === "role" && !card) continue;
    try {
      const field = result[key];
      if ((key === "isError" || key === "terminate") && typeof field !== "boolean") continue;
      value[key] = field;
    } catch {
      value.incomplete = true;
      if (key === "content") value.content = unreadable;
      if (key === "details" || key === "structuredContent") value[key] = UNREADABLE_REPORT;
    }
  }
  return value;
}

function recordedPurpose(records: readonly ObjectData[] | undefined) {
  let purpose: string | undefined;
  for (const record of records ?? []) {
    try {
      if (record.source !== "model") continue;
      const value = record.text;
      if (!isRestorableIntentText(value)) continue;
      const text = normalizeIntent(value, INTENT_LENGTH_LIMIT);
      if (!text) continue;
      if (purpose !== undefined && purpose !== text) return;
      purpose = text;
    } catch { return; }
  }
  return purpose;
}

// Undefined means no witness. A conflict (null) must also block a live fallback.
function resolveWitness<V>(recorded: V | null | undefined, live: V | null | undefined) {
  return recorded === undefined ? live : recorded;
}

function remember<K extends object, V>(map: WeakMap<K, V | null>, key: K, value: V) {
  const prior = map.get(key);
  map.set(key, prior === undefined || prior === value ? value : null);
}

class Batch {
  readonly calls = new Map<number, Occurrence>();
  private readonly ids = new Map<string, Occurrence | Set<Occurrence>>();

  match(id: string) {
    const matches = this.ids.get(id);
    return matches instanceof Set ? null : matches;
  }

  remove(index: number) {
    const prior = this.calls.get(index);
    if (!prior) return;
    this.calls.delete(index);
    const matches = this.ids.get(prior.id);
    if (matches instanceof Set) {
      matches.delete(prior);
      if (matches.size === 1) this.ids.set(prior.id, matches.values().next().value!);
    } else this.ids.delete(prior.id);
    return prior;
  }

  put(index: number, call: Occurrence) {
    this.calls.set(index, call);
    if (!call.id) return;
    const matches = this.ids.get(call.id);
    if (!matches) this.ids.set(call.id, call);
    else if (matches instanceof Set) matches.add(call);
    else this.ids.set(call.id, new Set([matches, call]));
  }
}

class Witnesses {
  readonly messages = new WeakMap<object, Batch | null>();
  readonly arguments = new WeakMap<object, Occurrence | null>();
  readonly owners = new WeakMap<Occurrence, Batch>();
  readonly known = new Set<string>();

  add(call: Occurrence, batch: Batch, args?: unknown) {
    this.owners.set(call, batch);
    this.known.add(call.id);
    if (isRecord(args)) remember(this.arguments, args, call);
  }
}

class Branch extends Witnesses {
  readonly entries = new Map<string, Batch | null>();
  readonly bindings = new WeakMap<object, Batch>();
  readonly linked = new Set<Occurrence>();
  // Membership survives a handoff so that a branch change can revoke it.
  // Only a new link, reply or live delivery can require another handoff.
  readonly handoffs = new Set<Occurrence>();
  readonly pending = new Map<string, ObjectData[]>();
  tip: string | undefined;
  readonly unindexed = new Set<Occurrence>();

  // Include competing and ineligible arguments when resolving the first insertion.
  indexArguments(records: ReadonlyMap<Occurrence, RecordedCall>, inputs: CallInputs) {
    for (const call of this.unindexed) {
      const record = records.get(call);
      const input = record!.slot.sample(inputs);
      const args = input.witness();
      if (args) remember(this.arguments, args, call);
      if (!input.unavailable) this.unindexed.delete(call);
    }
  }

  metadata(id: string, record: ObjectData) {
    const prior = this.pending.get(id);
    if (prior) prior.push(record);
    else this.pending.set(id, [record]);
  }
}

interface Response {
  readonly batch: Batch;
  readonly declarations: Declarations;
  readonly pathBase: SummaryPathBase | undefined;
  readonly fragments: Map<Occurrence, {candidate: Candidate | undefined; sealed: boolean}>;
}

function sameSlot(a: Occurrence | undefined, b: Occurrence) {
  return a && a.id === b.id && a.name === b.name ? a : b;
}

function fragment(args: unknown): Candidate | undefined {
  if (!isRecord(args)) return;
  const {cmd, command} = args;
  return {
    ...(typeof cmd === "string" ? {cmd} : {}),
    ...(typeof command === "string" ? {command} : {}),
  };
}

/** Only this adapter joins Pi's delivery, session and insertion identities. */
export class CallHistory {
  private deliveryWitnesses = new Witnesses();
  private branch = new Branch();
  private revision = 0;
  // Standalone ingress supplies its own path when the host has no shared index.
  private entries: unknown[] = [];
  private indexed: {messages: CallPath["messages"]; records: Map<Occurrence, RecordedCall>; length: number} | undefined;
  private deliveries = new WeakMap<Occurrence, Delivery>();
  private mounts = new WeakMap<object, Occurrence | null>();
  private insertions = new WeakMap<object, {message?: object; entry?: string; argument?: object}>();
  private response: Response | undefined;
  private executing: Batch | undefined;

  get awaitingExecution() { return this.executing !== undefined; }

  onChange: ((id?: string) => void) | undefined;

  private rememberMessage(message: object, batch: Batch) {
    remember(this.deliveryWitnesses.messages, message, batch);
  }

  private deliver(call: Occurrence, delivery: Delivery) {
    this.deliveries.set(call, delivery);
    this.onChange?.(call.id);
    if (this.branch.linked.has(call)) this.branch.handoffs.add(call);
  }

  start(message: ObjectData, declarations: Declarations, pathBase?: SummaryPathBase) {
    this.closeTurn();
    this.response = {batch: new Batch(), declarations, pathBase: pathBase && {...pathBase}, fragments: new Map()};
    this.update(message);
  }

  update(message: {content?: unknown}, delta?: ObjectData) {
    const response = this.response;
    if (!response) return;
    this.revision++;
    const content = message.content;
    if (!Array.isArray(content)) return;
    const {batch, declarations, pathBase, fragments} = response;
    this.rememberMessage(message, batch);
    const end = delta?.type === "toolcall_end";
    const endCall = end && delta.toolCall;
    const closing = isRecord(endCall) ? endCall : undefined;
    const visit = (index: number, part: unknown) => {
      const previous = batch.calls.get(index);
      const prior = previous && fragments.get(previous);
      if (prior?.sealed && delta) return;
      const snapshot = closing ?? part;
      const identity = slot(snapshot);
      const call = identity && sameSlot(previous, identity);
      if (previous && previous !== call) {
        batch.remove(index);
        this.close(previous);
      }
      if (!call || !isRecord(snapshot)) return;
      if (call !== previous) batch.put(index, call);
      if (!call.name) return;
      if (call !== previous) {
        this.deliver(call, {parameters: parametersAt(declarations, call.name), pathBase,
          request: undefined, replies: undefined, purpose: undefined, reports: {}, result: undefined});
      } else if (prior?.sealed) return;
      if (end && !closing) {
        fragments.set(call, {candidate: call === previous ? prior?.candidate : undefined, sealed: true});
        return;
      }
      if (call === previous) this.onChange?.(call.id);
      const args = snapshot.arguments;
      this.deliveryWitnesses.add(call, batch, args);
      if (part !== snapshot && isRecord(part)) {
        const witness = part.arguments;
        if (isRecord(witness)) remember(this.deliveryWitnesses.arguments, witness, call);
      }
      // Pi's partial message is shared. Only an explicit closing snapshot
      // can replace the candidate when the stream ends.
      const error = snapshot.argumentsError != null;
      const covered = !end || closing && (Object.hasOwn(closing, "arguments") || error);
      let candidate = call === previous ? prior?.candidate : undefined;
      if (covered) candidate = error ? undefined : fragment(args);
      fragments.set(call, {candidate, sealed: end});
    };
    const index = delta?.contentIndex;
    if (index !== undefined) {
      if (typeof index === "number" && Number.isSafeInteger(index) && index >= 0) visit(index, content[index]);
      return;
    }
    for (const [i, part] of content.entries()) visit(i, part);
    for (const i of batch.calls.keys()) if (i >= content.length) visit(i, undefined);
  }

  private close(call: Occurrence) {
    this.response?.fragments.delete(call);
    const current = this.deliveries.get(call);
    if (current) this.deliver(call, {...current, reports: {closed: true, ending: current.reports.ending}});
  }

  abandon() {
    this.revision++;
    for (const call of this.response?.batch.calls.values() ?? []) this.close(call);
    this.response = undefined;
  }

  finalize(original: ObjectData, message: ObjectData, purposes: ReadonlyMap<string, string>, declarations: Declarations) {
    const {batch = new Batch(), declarations: offered = declarations, pathBase} = this.response ?? {};
    this.abandon();
    this.rememberMessage(original, batch);
    this.rememberMessage(message, batch);
    const previous = new Map(batch.calls);
    for (const index of previous.keys()) batch.remove(index);
    const {content, stopReason} = message;
    const {normal, eligible} = admission(stopReason);
    this.executing = eligible ? batch : undefined;
    const accepted: IntentRecord[] = [];
    if (!Array.isArray(content)) return accepted;
    for (const [index, part] of content.entries()) {
      const identity = slot(part);
      if (!identity) continue;
      const call = sameSlot(previous.get(index), identity);
      batch.put(index, call);
      if (!call.name) continue;
      const parameters = parametersAt(offered, call.name);
      const submitted = new CallInput(part, normal);
      this.deliveryWitnesses.add(call, batch, submitted.witness());
      const source = submitted.request("live");
      const request = source && captureSubmission({toolName: call.name, parameters, request: source, pathBase});
      // A finalized submission can supply the path base or purpose
      // even when the recording already owns the reply.
      this.deliver(call, {parameters, pathBase, request, replies: request?.replies,
        purpose: undefined, reports: eligible ? {activity: "pending"} : {closed: true}, result: undefined});
    }
    for (const [id, text] of purposes) {
      const call = batch.match(id);
      if (!call?.name) continue;
      const value = this.deliveries.get(call)!;
      if (!value.request) continue;
      this.deliver(call, {...value, purpose: text});
      accepted.push({toolCallId: id, text, source: "model"});
    }
    return accepted;
  }

  execution(event: {toolName: string; toolCallId: string; parentToolCallId?: string; args?: unknown}, result?: SummaryResult) {
    if (!this.executing || event.parentToolCallId) return;
    const call = this.executing.match(event.toolCallId);
    if (!call || call.name !== event.toolName) return;
    const current = this.deliveries.get(call);
    if (!current) return;
    this.revision++;
    if (result) {
      const report = captureReport(call.name, captureResult(result), current.replies);
      const ending = reportedEnding(report.isError) ?? "unknown";
      const disputed = current.reports.ending && current.reports.ending !== ending;
      this.deliver(call, {...current, result: disputed ? undefined : report, reports: {ending: disputed ? "unknown" : ending}});
    } else if (!current.reports.closed && !current.reports.ending) {
      this.deliver(call, {...current, reports: {activity: "running"}});
      const args = event.args;
      if (isRecord(args)) remember(this.deliveryWitnesses.arguments, args, call);
    }
  }

  closeTurn() {
    this.abandon();
    for (const call of this.executing?.calls.values() ?? []) this.close(call);
    this.executing = undefined;
  }

  restore(entries: readonly unknown[] = []) {
    this.closeTurn();
    this.deliveryWitnesses = new Witnesses();
    this.branch = new Branch();
    this.deliveries = new WeakMap();
    this.mounts = new WeakMap();
    this.entries = [...entries];
    this.revision++;
    this.indexed = undefined;
    this.onChange?.();
  }

  private readEntries(entries: readonly unknown[], branch: Branch, records: Map<Occurrence, RecordedCall>,
    calls: CallPath | undefined, current: () => boolean, start = 0) {
    const standalone = calls ? undefined : new CallDiscovery();
    const inspected: unknown[] | undefined = standalone && entries !== this.entries ? [] : undefined;
    const length = entries.length;
    for (let index = start; index < length; index++) {
      if (!calls && !current()) return;
      const candidate = entries[index];
      inspected?.push(candidate);
      const entry = isRecord(candidate) ? candidate : undefined;
      if (!entry || !calls && typeof entry.type !== "string") { branch.pending.clear(); standalone?.open.clear(); continue; }
      const links = calls ? calls.messages[index]! : standalone!.read(entry as unknown as SessionEntry, branch.tip);
      if (!links.continues) branch.pending.clear();
      branch.tip = links.id;
      const {keys} = links;
      if (links.intents) for (const {id, record} of links.intents) branch.metadata(id, record);
      if (links.transparent) continue;
      if (keys?.kind === "assistant") this.readAssistant(entry, keys, branch, records);
      else if (keys?.kind === "result" && keys.owner) {
        const {entry: assistant, index} = keys.owner;
        const call = branch.bindings.get(assistant)?.calls.get(index);
        if (call) {
          const record = records.get(call);
          if (record) {
            record.reply = keys.message;
            if (branch.linked.has(call)) branch.handoffs.add(call);
          }
        }
      }
      branch.pending.clear();
    }
    if (inspected && current()) this.entries = inspected;
  }

  private readAssistant(entry: object, {message, slots}: AssistantKeys, branch: Branch,
    records: Map<Occurrence, RecordedCall>) {
    const id = branch.tip, batch = new Batch();
    const delivery = this.deliveryWitnesses.messages.get(message);
    const previous = this.branch.bindings.get(entry);
    const repeated = id && branch.entries.has(id);
    branch.bindings.set(entry, batch);
    remember(branch.messages, message, batch);
    if (id) branch.entries.set(id, repeated ? null : batch);
    if (!slots) return;
    for (const slot of slots) {
      const {index, identity} = slot;
      const prior = previous?.calls.get(index);
      const handed = delivery?.calls.get(index);
      const retained = prior && (!this.branch.linked.has(prior) || this.deliveries.has(prior)) ? prior : undefined;
      const call = sameSlot(retained ?? (handed && this.deliveries.has(handed) ? handed : undefined), identity);
      batch.put(index, call);
      if (!call.name) continue;
      branch.add(call, batch);
      if (this.deliveries.has(call)) {
        branch.linked.add(call);
        branch.handoffs.add(call);
      }
      branch.unindexed.add(call);
      records.set(call, {slot, purposes: branch.pending.get(call.id)});
    }
  }

  // A recorded request and its first reply take authority separately,
  // even when neither has a mounted reader. Withdrawal cannot restore an event.
  private handoff(call: Occurrence, reply: boolean) {
    const current = this.deliveries.get(call);
    if (!current) return;
    if (reply && (current.result || current.reports.ending || !current.reports.closed)) {
      this.deliveries.set(call, {...current, request: undefined, result: undefined, reports: {closed: true}});
    } else if (current.request) this.deliveries.set(call, {...current, request: undefined});
  }

  prepare(entries: readonly unknown[] | null | undefined, calls?: CallPath,
    active: () => boolean = () => true): CallPass {
    const started = ++this.revision;
    const current = () => started === this.revision && active();
    const previous = this.branch;
    const inputs: CallInputs = calls?.inputs ?? new WeakMap();
    const index = entries !== null && calls && this.indexed?.messages === calls.messages ? this.indexed : undefined;
    const samePath = !!index && index.length === calls?.messages.length;
    const branch = entries === null || index ? previous : new Branch();
    const records = index?.records ?? new Map<Occurrence, RecordedCall>();
    const observed = new Map<Occurrence, MatchedCall>();
    if (entries !== null) {
      if (!samePath) {
        if (!current()) return new CallPass(() => undefined, () => true, current);
        // A shared path already captured all host keys. Extending its direct
        // associations does not invoke a message, metadata or payload getter.
        this.readEntries(entries ?? this.entries, branch, records, calls, current, index?.length);
      }
      if (!current()) return new CallPass(() => undefined, () => true, current);
      if (branch !== previous) for (const call of previous.linked) {
        if (!branch.linked.has(call) && !this.response?.fragments.has(call)) {
          this.deliveries.delete(call);
          this.indexed = undefined;
        }
      }
      this.branch = branch;
      this.indexed = calls && {messages: calls.messages, records, length: calls.messages.length};
      for (const call of branch.handoffs) this.handoff(call, !!records.get(call)?.reply);
      branch.handoffs.clear();
    }
    return new CallPass(card => {
      if (!current()) return;
      const install = entries !== null && this.branch === branch;
      const call = this.lookup(card, branch, entries === null ? undefined : records, inputs, install ? current : undefined);
      if (!current()) return;
      if (install) {
        const witness = this.insertions.get(card);
        if (witness) delete witness.argument;
      }
      if (!call) return;
      const record = records.get(call);
      // An unavailable path cannot supply yesterday's records or consume
      // a new insertion. A surviving stream still owns its own fragment.
      if (!record && previous.owners.has(call) && (entries === null || !this.response?.fragments.has(call))) return;
      let match = observed.get(call);
      if (!match) {
        const live = this.deliveries.get(call);
        if (!record && !live) return;
        const parameters = live ? live.parameters : record?.slot.parameters;
        let value: CallObservation | undefined;
        match = {parameters, submitted: record ? undefined : live?.request,
          ...(record && {record: {request: call, reply: identityKey(record.reply)}}),
          read: () => value ??= this.observe(call, parameters, record, live, inputs)};
        observed.set(call, match);
      }
      if (install) this.mounts.set(card, call);
      return match;
    }, card => this.mounts.has(card) || this.claimed(card.toolCallId, branch), current);
  }

  private observe(call: Occurrence, parameters: unknown, record: RecordedCall | undefined, live: Delivery | undefined,
    inputs: CallInputs): CallObservation {
    const request = record ? record.slot.sample(inputs).request("recorded") : live?.request;
    const purpose = request && (live ? live.purpose : recordedPurpose(record?.purposes));
    const result = record?.reply ? captureResult(record.reply) : live?.result;
    const reports: Reports = record?.reply ? {ending: reportedEnding(result?.isError) ?? "unknown"} : live?.reports ?? {closed: true};
    const provisional = !record && !request && !reports.ending ? this.response?.fragments.get(call)?.candidate : undefined;
    return {occurrence: identityKey(call)!, parameters, pathBase: live?.pathBase, request, purpose, result, reports, provisional};
  }

  // The insertion witness belongs to this mount, even if Pi updates the
  // assistant component to another message before the first display.
  bind(card: Card, component?: object, active: () => boolean = () => true) {
    if (this.insertions.has(card)) return;
    const args = card.args;
    if (!active()) return;
    const {lastMessage, messageId} = isRecord(component) ? component : {};
    if (!active() || this.insertions.has(card)) return;
    this.insertions.set(card, {
      ...(isRecord(lastMessage) ? {message: lastMessage} : {}),
      ...(typeof messageId === "string" ? {entry: messageId} : {}),
      ...(isRecord(args) ? {argument: args} : {}),
    });
  }

  private lookup(card: Card, branch: Branch, records: ReadonlyMap<Occurrence, RecordedCall> | undefined, inputs: CallInputs, commit?: () => boolean) {
    const witness = this.insertions.get(card);
    if (!witness) return;
    const {message, entry: entryId, argument} = witness;
    // Resolve the insertion against this pass's path, not a previous
    // owner of the argument object.
    const owner = message && resolveWitness(branch.messages.get(message), this.deliveryWitnesses.messages.get(message));
    const entry = entryId ? branch.entries.get(entryId) : undefined;
    const id = card.toolCallId, mounted = this.mounts.get(card);
    if (mounted === null || entry === null || owner === null) return;
    const batch = entry ?? owner;
    const match = batch?.match(id);
    if (match === null || batch && !match && !mounted) return;
    // Pi can copy our prepared message into the original before appending it.
    // In that case the witnesses identify one call through different batches.
    if (entry && owner && owner !== entry && (!match || owner.match(id) !== match)) return;
    // No current path means no reverse lookup, even if an earlier pass built one.
    if (!mounted && !match && (!this.claimed(id, branch) || !records && branch.known.has(id))) return;
    const args = mounted ? undefined : argument ?? card.args;
    let shared: Occurrence | null | undefined;
    if (isRecord(args)) {
      if (records) branch.indexArguments(records, inputs);
      const live = this.deliveryWitnesses.arguments.get(args);
      shared = records ? resolveWitness(branch.arguments.get(args), live) : live;
    }
    const call = mounted ?? match ?? shared;
    if (!call || !id || call.id !== id || call.name !== card.toolName) return;
    if (match && call !== match || shared && call !== shared) {
      if (commit?.()) this.mounts.set(card, null);
      return;
    }
    const source = branch.owners.get(call) ?? this.deliveryWitnesses.owners.get(call);
    if (source !== batch && source?.match(id) === null) return;
    return call;
  }

  private claimed(id: string, branch: Branch) {
    return branch.known.has(id) || this.deliveryWitnesses.known.has(id);
  }

  copyWitness(source: Card, copy: Card) {
    const mounts = this.mounts, owner = mounts.get(source), witness = this.insertions.get(source);
    const {toolName, toolCallId} = source;
    return () => {
      if (mounts !== this.mounts || copy.toolName !== toolName || copy.toolCallId !== toolCallId) return;
      if (witness) this.insertions.set(copy, witness);
      if (owner !== undefined) remember(mounts, copy, owner);
    };
  }

  release(card: Card) { this.mounts.delete(card); this.insertions.delete(card); }
}
