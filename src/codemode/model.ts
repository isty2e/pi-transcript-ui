import { isRecord } from "../intent.ts";
import type { ShellReceipt } from "../shell-session-summary.ts";
import { toolDurationMs } from "../tool-duration.ts";
import { reconcileOutput, scriptOutput, type OutputBlock, type OutputDelivery, type OutputPart,
  type OutputWitness, type ScriptOutput } from "./output.ts";
export { scriptOutput } from "./output.ts";
export type { OutputBlock, ScriptOutput } from "./output.ts";

export type ActivityStatus = "running" | "ok" | "error" | "cancelled";
export interface ActivityRecord {
  readonly ordinal: number;
  readonly name: string;
  readonly status: ActivityStatus;
  readonly id: string | undefined;
  readonly preview: string | undefined;
  readonly durationMs: number | undefined;
  readonly error: string | undefined;
  readonly cost: number | undefined;
}

const evidenceBrand = Symbol("codemode-evidence");
const terminalBrand = Symbol("matched-codemode-terminal");
export type EvidenceHandle = Readonly<{ [evidenceBrand]: true }>;
export function evidenceHandle(): EvidenceHandle { return Object.freeze({ [evidenceBrand]: true as const }); }

export interface MatchedTerminal {
  readonly [terminalBrand]: CodemodeFacts;
  readonly id: string;
  readonly name: string;
  readonly request: EvidenceHandle;
  readonly terminal: EvidenceHandle;
}
interface Invocation {
  readonly parent: string;
  readonly name: string;
  readonly request: EvidenceHandle;
  terminal?: EvidenceHandle;
}

export interface ParentOutcome {
  readonly isError: boolean;
  readonly durationMs: number | undefined;
  readonly cell?: "continuing" | "terminated";
}

export interface RetainedChildRequest {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly durationMs: number | undefined;
}

/** Preview content is not the tool's renderer result. The request is admitted separately. */
export interface SavedActivityPreview {
  readonly kind: "saved-preview";
  readonly ordinal: number;
  readonly content: readonly OutputBlock[];
  readonly withEmittedImages?: readonly OutputBlock[];
  readonly retainedRequest?: RetainedChildRequest;
  readonly shellReceipt?: ShellReceipt;
}

export interface SavedCodeInvocation {
  readonly records: readonly ActivityRecord[] | undefined;
  readonly previews: ReadonlyMap<ActivityRecord, SavedActivityPreview>;
  readonly incomplete: boolean;
  readonly output: ScriptOutput | undefined;
  readonly outcome: ParentOutcome;
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function activityRecords(value: unknown): readonly ActivityRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records: ActivityRecord[] = [];
  for (const [ordinal, item] of value.entries()) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name || typeof item.status !== "string" ||
      !["running", "ok", "error", "cancelled"].includes(String(item.status))) return undefined;
    records.push(Object.freeze({ ordinal, name: item.name, status: item.status as ActivityStatus,
      id: typeof item.id === "string" && item.id ? item.id : undefined,
      preview: typeof item.args === "string" ? item.args : undefined,
      durationMs: nonnegative(item.durationMs), error: typeof item.error === "string" ? item.error : undefined,
      cost: nonnegative(item.cost) }));
  }
  return Object.freeze(records);
}

/** Progress slots may be refined; revised final lists can reorder or replace calls. */
export class CodemodeFacts {
  private readonly known = new Map<number, ActivityRecord>();
  private readonly invocations = new Map<string, Invocation>();
  private readonly ambiguous = new Set<string>();
  private captureClosed = false;
  private sealed = false;
  private invalid = false;
  private current: readonly ActivityRecord[] | undefined;
  private currentById = new Map<string, ActivityRecord>();
  private readonly slotKeys = new WeakMap<ActivityRecord, symbol>();
  private outputValue: OutputDelivery | undefined;
  private outcomeValue: ParentOutcome | undefined;
  private saved: SavedCodeInvocation | undefined;
  revision = 0;

  constructor(readonly parentId: string) {}
  /** A nested exec can verify flat rows without admitting a single list of nested items. */
  sealSaved(saved: SavedCodeInvocation | undefined, records: Iterable<ActivityRecord>,
    match: (record: ActivityRecord, invocation: Readonly<Invocation>) => "terminal" | "scope" | undefined): void {
    const ids = new Map<string, ActivityRecord>();
    for (const record of records) {
      const id = this.realId(record);
      if (!id) continue;
      this.inheritSlot(record, this.currentById.get(id));
      ids.set(id, record);

      const invocation = this.invocations.get(id);
      if (!invocation) continue;
      const linked = invocation.parent === this.parentId || (ids.has(invocation.parent) && this.invocations.has(invocation.parent));
      // A scope with a revoked aggregate can continue to link its children. A pending call cannot.
      const completed = invocation.terminal || this.currentById.get(id)?.status === record.status;
      const evidence = linked && completed && invocation.name === record.name ? match(record, invocation) : undefined;
      if (!evidence) this.invocations.delete(id);
      else if (evidence === "scope") delete invocation.terminal;
    }
    for (const id of this.invocations.keys()) if (!ids.has(id)) this.invocations.delete(id);

    this.currentById = ids;
    this.saved = saved;
    this.current = saved?.records;
    this.outputValue = reconcileOutput(this.outputValue, saved?.output);
    this.outcomeValue = saved?.outcome;
    this.sealed = this.captureClosed = true;
    this.ambiguous.clear();
    this.revision++;
  }

  get records(): readonly ActivityRecord[] | undefined { return this.current; }
  get hasChildToolActivity(): boolean {
    return this.current?.some(record => {
      // Pi uses this placeholder only for child tools. It does not establish an execution ID.
      if (record.id === `${this.parentId}/?`) return true;
      const id = this.realId(record);
      if (!id) return false;
      // Saved exec membership is checked against traces. Pi's native model operations have a named path segment.
      if (this.saved || this.invocations.get(id)?.name === record.name) return true;
      const prefix = this.parentId + "/";
      return id.startsWith(prefix) && /^[1-9]\d*$/.test(id.slice(prefix.length));
    }) ?? false;
  }
  get output(): OutputDelivery | undefined { return this.outputValue; }
  get outcome(): ParentOutcome | undefined { return this.outcomeValue; }
  get hasLiveEvidence(): boolean { return this.invocations.size > 0 || this.outputValue?.partition === "observed"; }
  get available(): boolean { return this.saved !== undefined || this.current !== undefined; }
  get incomplete(): boolean { return this.saved?.incomplete ?? false; }
  get faulted(): boolean { return this.invalid; }
  get final(): boolean { return this.sealed; }
  private realId(record: ActivityRecord): string | undefined {
    return record.id === `${this.parentId}/?` ? undefined : record.id;
  }

  private inheritSlot(record: ActivityRecord, predecessor: ActivityRecord | undefined): void {
    if (predecessor?.name === record.name) this.slotKeys.set(record, this.slotKey(predecessor));
  }

  slotKey(record: ActivityRecord): symbol {
    let key = this.slotKeys.get(record);
    if (!key) {
      key = Symbol();
      this.slotKeys.set(record, key);
    }
    return key;
  }

  start(id: string, name: string, request: EvidenceHandle, parent = this.parentId): boolean {
    if (this.captureClosed || this.ambiguous.has(id)) return false;
    if (this.invocations.has(id)) {
      this.invocations.delete(id); this.ambiguous.add(id); this.revision++;
      return false;
    }
    this.invocations.set(id, { parent, name, request });
    return true;
  }

  end(id: string, name: string, terminal: EvidenceHandle, parent = this.parentId): boolean {
    if (this.captureClosed) return false;
    const invocation = this.invocations.get(id);
    if (!invocation || invocation.parent !== parent || invocation.name !== name || invocation.terminal) return false;
    invocation.terminal = terminal;
    this.revision++;
    return true;
  }

  pendingRequest(id: string, name?: string): EvidenceHandle | undefined {
    const invocation = this.invocations.get(id);
    return !this.captureClosed && invocation && (name === undefined || invocation.name === name) && !invocation.terminal
      ? invocation.request : undefined;
  }

  closeCapture(): void { this.captureClosed = true; }

  discardExecutionEvidence(): void {
    this.closeCapture(); this.invocations.clear(); this.ambiguous.clear();
    this.revision++;
  }

  private fault(): void {
    this.invalid = true; this.captureClosed = true; this.invocations.clear(); this.ambiguous.clear(); this.known.clear();
    this.current = undefined; this.currentById.clear(); this.outputValue = undefined; this.outcomeValue = undefined;
    this.revision++;
  }

  observe(result: unknown, isPartial: boolean, witness?: OutputWitness): void {
    if (this.invalid || (this.sealed && isPartial)) return;
    const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
    if (details && (details.codeMode === true || details.opaqueOutputs !== undefined || details.opaqueScope !== undefined ||
        details.opaqueDeliveryId !== undefined || details.deliveryPending !== undefined || details.notification !== undefined)) {
      this.fault();
      return;
    }
    const calls = details?.calls;
    const records = activityRecords(calls);
    if (!records) {
      if (this.current !== undefined || calls !== undefined || (result !== undefined && !isPartial)) this.fault();
      else this.revision++;
      return;
    }
    const ids = new Map<string, ActivityRecord>();
    for (const record of records) {
      const previous = this.sealed ? undefined : this.known.get(record.ordinal);
      const id = this.realId(record), priorId = previous && this.realId(previous);
      if ((previous && previous.name !== record.name) || (id && priorId && id !== priorId) || (id && ids.has(id))) {
        this.fault(); return;
      }
      if (id) ids.set(id, record);

      this.inheritSlot(record, previous ?? (this.sealed && id ? this.currentById.get(id) : undefined));
      if (!this.sealed) this.known.set(record.ordinal, priorId && !id ? previous! : record);
    }
    this.current = records;
    this.currentById = ids;
    if (!isPartial) {
      this.closeCapture();
      this.sealed = true;
      this.outputValue = reconcileOutput(this.outputValue, scriptOutput(result, witness));
      this.outcomeValue = Object.freeze({ isError: isRecord(result) && result.isError === true, durationMs: toolDurationMs(result, false) });
      for (const [id, invocation] of this.invocations) if (ids.get(id)?.name !== invocation.name) this.invocations.delete(id);
      this.known.clear(); this.ambiguous.clear();
    }
    this.revision++;
  }

  withdrawChild(id: string): void {
    if (this.invocations.delete(id)) this.revision++;
  }

  matched(record: ActivityRecord): MatchedTerminal | undefined {
    if (this.invalid || this.current?.[record.ordinal] !== record) return undefined;
    return this.matchedChild(record);
  }

  matchedChild(record: ActivityRecord): MatchedTerminal | undefined {
    const id = this.realId(record);
    if (this.invalid || !id) return undefined;
    const current = this.currentById.get(id);
    if (current?.name !== record.name || current.status !== record.status) return undefined;
    const invocation = this.invocations.get(id);
    if (!invocation || invocation.name !== record.name || !invocation.terminal) return undefined;
    return Object.freeze({ [terminalBrand]: this, id, name: record.name, request: invocation.request, terminal: invocation.terminal });
  }

  owns(terminal: MatchedTerminal): boolean {
    const invocation = this.invocations.get(terminal.id);
    return !this.invalid && terminal[terminalBrand] === this && invocation?.name === terminal.name &&
      this.currentById.get(terminal.id)?.name === terminal.name &&
      invocation.request === terminal.request && invocation.terminal === terminal.terminal;
  }

  ownsOutput(output: ScriptOutput | OutputPart): boolean {
    return !this.invalid && this.sealed && (this.outputValue === output ||
      ("segments" in output && this.outputValue?.parts?.[output.ordinal] === output));
  }

  savedPreview(source: ActivityRecord | MatchedTerminal): SavedActivityPreview | undefined {
    if (!(terminalBrand in source)) return this.saved?.previews.get(source);
    const record = this.currentById.get(source.id);
    return record && this.owns(source) ? this.saved?.previews.get(record) : undefined;
  }
  ownsPreview(preview: SavedActivityPreview): boolean {
    const record = this.current?.[preview.ordinal];
    return record !== undefined && this.savedPreview(record) === preview;
  }

  retainedEvidence(): ReadonlySet<EvidenceHandle> {
    const handles = new Set<EvidenceHandle>();
    for (const call of this.invocations.values()) { handles.add(call.request); if (call.terminal) handles.add(call.terminal); }
    return handles;
  }

  dispose(): void {
    this.invalid = true; this.captureClosed = true; this.invocations.clear(); this.ambiguous.clear(); this.known.clear();
    this.current = undefined; this.outputValue = undefined; this.outcomeValue = undefined; this.saved = undefined;
    this.currentById.clear();
    this.revision++;
  }
}
