import * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../intent.ts";
import type { CodeLayout } from "../settings.ts";
import { nativeCall, type NativeToolAppearance as Appearance, type NativeToolComponent } from "../transcript/native-tool.ts";
import { CodemodeFacts, evidenceHandle, type ActivityRecord, type EvidenceHandle, type MatchedTerminal,
  type SavedActivityPreview, type ScriptOutput } from "./model.ts";
import { CodeBranchIndex, NO_DECLARATIONS, type CodeBranch, sameDeclarations, type ParentSource } from "./branch-index.ts";
import { argumentPreview } from "./argument-preview.ts";
import { recordedToolActivity, type SummaryRequest } from "../tool-summary.ts";
import type { ToolActivity } from "../activity-counts.ts";
import { CodemodeOutputObserver } from "./output-observer.ts";
import { formattedOutput } from "./output-format.ts";
import { outputPartContent, scriptOutput, type OutputBlock, type OutputPart, type OutputWitness } from "./output.ts";
import type { CompletedBody, CompletedInput } from "./activity-body.ts";
import { NativeCodeBodies, type RendererRegistry, type BodyControls, type ToolBodyControls } from "./native-body.ts";
import { codeRequest, invocationKey, hasSavedCodeResult, isContinuation, matchesCell, type DeliveredChild } from "./saved-invocation.ts";
import { continuationCaption, hasNewOutput, summarizeActivity, type CodeInvocationSummary } from "./summary.ts";
import type { ToolPhase } from "../tool-phase.ts";
import { ChildRetention, inspectChildResult, RETAINED_CHILD_BYTES, retainJson, type RetentionBudget } from "./retained-json.ts";
import { CodeActivityCapture, MAX_RECORDED_ACTIVITY, readCodeActivity, readSavedActivity,
  type ActivityRevision, type CodeActivity, type CodeActivityRow, type CodeActivityScript, type SavedActivity } from "./activity.ts";

const supportsDeclarations = typeof Pi.buildSessionProjection === "function";

interface Mode extends RendererRegistry {
  ui: { requestRender(): void };
  sessionManager: ExtensionContext["sessionManager"];
  session: { getToolDefinition(name: string): unknown };
  settingsManager: { getShowImages(): boolean; getImageWidthCells(): number };
  outputPad: number;
  toolOutputExpanded: boolean;
}
type Payload =
  | { kind: "request"; args: unknown; cwd: string | undefined }
  | { kind: "terminal"; result: unknown; isError: boolean; durationMs: number | undefined }
  | { kind: "scope"; isError: boolean };
type CardResult = NonNullable<NativeToolComponent["result"]>;
type TerminalDelivery = Readonly<{content: unknown; details: unknown; isError: boolean}>;
interface SavedExecution {
  readonly name: string;
  readonly parameters: unknown;
  readonly code: string;
  readonly retention: ChildRetention<EvidenceHandle>;
  seen: number;
  finished?: TerminalDelivery;
  publication?: Readonly<{message: object; cardResult: CardResult}>;
}
interface Execution {
  facts: CodemodeFacts;
  eligible: boolean;
  closed: boolean;
  admitted: boolean;
  owner?: CodemodeParent;
  readonly saved?: SavedExecution;
}
type TextBodyEvidence = ScriptOutput | OutputPart | SavedActivityPreview;
export interface ActivitySummarySource {
  readonly request: SummaryRequest | undefined;
  readonly parameters?: unknown;
  readonly input?: CompletedInput;
  readonly savedPoll?: boolean | undefined;
}

function activityKind(name: string, {request, parameters, input}: ActivitySummarySource): ToolActivity | undefined {
  return recordedToolActivity(name, request, parameters)
    ?? (input && codeRequest(input.args, parameters) !== undefined && hasSavedCodeResult(input.result) ? "Code" : undefined);
}

type StoredRequest = Readonly<{name: string; request: SummaryRequest | undefined; supplied: boolean}>;
interface HistoryRequests {
  readonly source: object;
  readonly calls: ReadonlyMap<string, StoredRequest | undefined>;
}
type MountedCodeParents = ReadonlyMap<string, NativeToolComponent | null>;
type ReadMountedCodeParents = (ids: ReadonlySet<string>, accepts?: (parent: NativeToolComponent) => boolean) => MountedCodeParents;

function nativeLiveCandidate(parent: NativeToolComponent): boolean {
  return parent.toolName === "codemode" && parent.isPartial;
}

export function recordMountedParent(parents: Map<string, NativeToolComponent | null>, parent: NativeToolComponent): void {
  const id = parent.toolCallId;
  parents.set(id, parents.has(id) ? null : parent);
}

interface EntryRevision {
  readonly entry: ParentSource;
  readonly delivery: TerminalDelivery;
  readonly nested: unknown;
}
interface SavedAssociation extends EntryRevision {
  readonly cardResult: CardResult;
  readonly controls: Record<string, unknown> | undefined;
}

function sharesDelivery(result: CardResult | Record<string, unknown>, observed: CardResult): boolean {
  return result.content === observed.content && result.details === observed.details &&
    (result.isError === true) === (observed.isError === true);
}

function entryRevision(entry: ParentSource): EntryRevision {
  const {content, details, isError, nestedCalls} = entry.message;
  return {entry, delivery: {content, details, isError: isError === true}, nested: nestedCalls};
}

function matchesRevision(current: ParentSource | null | undefined, observed: EntryRevision | undefined): boolean {
  return !!current && observed !== undefined && current.id === observed.entry.id &&
    current.code === observed.entry.code && current.message === observed.entry.message && current.late === observed.entry.late &&
    sharesDelivery(current.message, observed.delivery) && current.message.nestedCalls === observed.nested;
}

function matchesPublication(publication: NonNullable<SavedExecution["publication"]>, source: SavedAssociation): boolean {
  return publication.message === source.entry.message && publication.cardResult === source.cardResult;
}

function disqualifyExecution(execution: Execution): void {
  execution.eligible = false;
  delete execution.owner;
  if (execution.saved) delete execution.saved.publication;
}

function recordedRequest(args: unknown): SummaryRequest | undefined {
  try {
    if (!isRecord(args) || ![null, Object.prototype].includes(Object.getPrototypeOf(args))) return undefined;
    const descriptors = Object.getOwnPropertyDescriptors(args);
    if (Object.values(descriptors).some(field => !("value" in field))) return undefined;
    const copy = Object.create(null) as Record<string, unknown>;
    for (const [key, field] of Object.entries(descriptors)) Object.defineProperty(copy, key, {value: field.value, enumerable: true});
    return {args: Object.freeze(copy), complete: true, source: "recorded"};
  } catch { return undefined; }
}

export class CodemodeRuntime {
  private captured: unknown;
  private root: unknown;
  private context: ExtensionContext | undefined;
  private active = false;
  private readonly completed = new Set<string>();
  private indexed = false;
  private readonly executions = new Map<string, Execution>();
  private readonly activityCaptures = new WeakMap<CodemodeFacts, CodeActivityCapture>();
  private readonly activityCalls = new Map<string, CodeActivityCapture>();
  private readonly awaitingActivity = new Map<string, CodemodeParent>();
  activityRevision = 0;
  private readonly bindings = new Map<NativeToolComponent, CodemodeParent>();
  private readonly dirtyParents = new Set<string>();
  private readonly pendingSaved = new Map<CodemodeParent, boolean | undefined>();
  private mountedParents = new Map<string, NativeToolComponent | null>();
  private mountSource: {read: ReadMountedCodeParents; deferToPublication: () => boolean} | undefined;
  private readonly branchIndex = new CodeBranchIndex();
  private readonly payloads = new Map<EvidenceHandle, { owner: CodemodeFacts; payload: Payload }>();
  private outputs = new WeakMap<CodemodeFacts, {execution: Execution; witness: OutputWitness}>();
  private outputObserver: CodemodeOutputObserver | undefined;

  constructor(private readonly pi: ExtensionAPI, readonly requested: () => CodeLayout) {
    pi.on("tool_execution_start", (event, context) => {
      if (!this.active) return;
      if (event.parentToolCallId) {
        this.startActivityChild(event.parentToolCallId, event.toolCallId, event.toolName, event.args, context.cwd);
        const execution = this.childExecution(event.parentToolCallId);
        if (!execution || !execution.eligible || execution.closed ||
          (this.requested() === "native" && !execution.admitted)) return;
        if (execution.saved && ++execution.saved.seen > MAX_RECORDED_ACTIVITY) {
          this.discardCapture(execution);
          return;
        }
        const handle = evidenceHandle();
        if (execution.facts.start(event.toolCallId, event.toolName, handle, event.parentToolCallId)) {
          const args = execution.saved ? execution.saved.retention.request(event.args) : event.args;
          if (!execution.saved || isRecord(args))
            this.payloads.set(handle, { owner: execution.facts, payload: { kind: "request", args, cwd: context.cwd } });
        }
        this.changed(execution.facts);
        return;
      }
      const prior = this.executions.get(event.toolCallId);
      if (prior) {
        this.discardCapture(prior);
        this.changed(prior.facts);
        return;
      }
      const native = event.toolName === "codemode";
      const parameters = this.continuationParameters(event.toolName, event.args);
      const code = invocationKey(event.args, parameters);
      if (!native && code === undefined) return;
      const execution: Execution = { facts: new CodemodeFacts(event.toolCallId), closed: false, admitted: false,
        eligible: this.indexed && !this.completed.has(event.toolCallId),
        ...(!native && code !== undefined ? {saved: {name: event.toolName, code, parameters, seen: 0,
          retention: new ChildRetention<EvidenceHandle>(handle => this.releaseSavedResult(handle))}} : {}) };
      this.executions.set(event.toolCallId, execution);
      const layout = this.requested();
      if (execution.eligible && (layout === "flat" || (native && layout === "items"))) {
        const {facts} = execution;
        const nativeChild = (record: ActivityRecord) => {
          const matched = facts.matchedChild(record);
          const input = matched && this.input(matched);
          return input && {...input, matched};
        };
        this.claimActivityCall(event.toolCallId, new CodeActivityCapture(event.toolCallId, native ? nativeChild : undefined), facts);
      }
      this.bindMountedExecution(event.toolCallId, execution);
    });
    pi.on("tool_execution_end", event => {
      if (!this.active) return;
      if (event.parentToolCallId) {
        const activity = this.activityCalls.get(event.toolCallId);
        if (activity) {
          activity.end(event.parentToolCallId, event.toolCallId, event.toolName, event.result, event.isError);
          this.activityCalls.delete(event.toolCallId);
        }
        const execution = this.childExecution(event.parentToolCallId);
        if (!execution || !execution.eligible || execution.closed) return;
        if (execution.saved) {
          const request = execution.facts.pendingRequest(event.toolCallId, event.toolName);
          if (!request || !this.payloads.has(request)) return;
        }
        const handle = evidenceHandle();
        if (execution.facts.end(event.toolCallId, event.toolName, handle, event.parentToolCallId)) {
          const result = execution.saved ? execution.saved.retention.result(handle, event.result) : event.result;
          if (!execution.saved || isRecord(result)) {
            this.payloads.set(handle, { owner: execution.facts, payload: { kind: "terminal", result,
              isError: event.isError, durationMs: event.durationMs } });
          } else if (hasSavedCodeResult(inspectChildResult(event.result))) {
            this.payloads.set(handle, { owner: execution.facts, payload: { kind: "scope", isError: event.isError } });
          }
          this.changed(execution.facts);
        }
        return;
      }
      this.completed.add(event.toolCallId);
      const execution = this.executions.get(event.toolCallId);
      if (execution) {
        if (execution.closed) { this.discardCapture(execution); return; }
        const activity = this.activityCaptures.get(execution.facts);
        if (activity) {
          activity.finish(event.result, event.isError);
          this.releaseActivityCalls(activity);
          if (execution.owner) this.awaitingActivity.set(event.toolCallId, execution.owner);
        }
        execution.closed = true; execution.facts.closeCapture();
        if (execution.saved) {
          if (event.toolName === execution.saved.name && isRecord(event.result)) {
            const {content, details} = event.result;
            execution.saved.finished = {content, details, isError: event.isError};
          }
          return;
        }
        this.executions.delete(event.toolCallId);
        if (![...this.bindings.values()].some(binding => binding.facts === execution.facts)) {
          this.revokeActivity(execution.facts); execution.facts.dispose(); this.prune(execution.facts);
        }
      }
    });
    pi.on("message_start", ({message}) => {
      if (!this.active || message.role !== "toolResult") return;
      const id = message.toolCallId;
      const activityOwner = this.awaitingActivity.get(id);
      if (activityOwner) {
        this.awaitingActivity.delete(id);
        const capture = this.activityCaptures.get(activityOwner.facts);
        const card = activityOwner.parent;
        const mounted = this.readMounted(new Set([id]));
        if (capture && mounted?.get(id) === card && card.toolName === message.toolName && !card.isPartial &&
            isRecord(message) && card.result && sharesDelivery(message, card.result)) capture.publish(message);
        else this.revokeActivity(activityOwner.facts);
      }
      const execution = this.executions.get(id);
      const saved = execution?.saved, finished = saved?.finished;
      const parent = execution?.owner?.parent, cardResult = parent?.result;
      if (!execution || !saved || !finished || !parent || parent.isPartial || !cardResult ||
          parent.toolCallId !== message.toolCallId || parent.toolName !== saved.name ||
          message.toolName !== saved.name || invocationKey(parent.args, saved.parameters) !== saved.code ||
          !sharesDelivery(message, finished) || !sharesDelivery(cardResult, finished)) return;

      const mounted = this.readMounted(new Set([message.toolCallId]));
      if (!mounted || !this.matchesMount(parent, mounted)) return;

      // Pi saves this message object after applying any message_end replacement.
      if (saved.publication && saved.publication.message !== message) this.discardCapture(execution);
      else saved.publication = {message, cardResult};
    });
    pi.on("message_end", event => {
      const message = event.message;
      if (this.active && message.role === "toolResult" &&
        [...this.bindings.values()].some(binding => binding.parent.toolCallId === message.toolCallId)) this.dirtyParents.add(message.toolCallId);
    });
    pi.on("turn_end", () => this.settleCaptures());
    pi.on("agent_end", () => this.settleCaptures());
    pi.on("session_tree", () => { this.releaseSavedCaptures(); this.reconcile(true); });
    pi.on("session_compact", () => { this.releaseSavedCaptures(); this.reconcile(true); });
  }

  private childExecution(parent: string): Execution | undefined {
    let owner = this.executions.get(parent);
    for (const execution of this.executions.values()) {
      if (!execution.saved || !execution.facts.pendingRequest(parent)) continue;
      if (owner) return undefined;
      owner = execution;
    }
    return owner;
  }

  private claimActivityCall(id: string, capture: CodeActivityCapture, facts?: CodemodeFacts): void {
    const previous = this.activityCalls.get(id);
    if (previous) {
      previous.revoke(); this.releaseActivityCalls(previous);
      if (capture !== previous) { capture.revoke(); this.releaseActivityCalls(capture); }
      return;
    }
    this.activityCalls.set(id, capture);
    if (facts) this.activityCaptures.set(facts, capture);
  }

  private startActivityChild(parent: string, id: string, name: string, args: unknown, cwd: string): void {
    const activity = this.activityCalls.get(parent);
    if (!activity) return;
    if (activity.start(parent, id, name, args, cwd, this.continuationParameters(name, args))) this.claimActivityCall(id, activity);
    else this.releaseActivityCalls(activity);
  }

  private releaseActivityCalls(capture: CodeActivityCapture): void {
    for (const [id, activity] of this.activityCalls) if (activity === capture) this.activityCalls.delete(id);
  }

  hasNativePublication(facts: CodemodeFacts): boolean {
    return this.activityCaptures.get(facts)?.publishedNative === true;
  }

  revokeActivity(facts: CodemodeFacts): void {
    if (this.awaitingActivity.get(facts.parentId)?.facts === facts) this.awaitingActivity.delete(facts.parentId);
    const capture = this.activityCaptures.get(facts);
    if (!capture) return;
    this.activityCaptures.delete(facts);
    capture.revoke();
    this.releaseActivityCalls(capture);
  }

  activitySource(binding: CodemodeParent): ParentSource | null | undefined {
    return this.requested() === "flat" ? this.linkedActivity(binding, this.mountedParents) : null;
  }

  linkedActivity(binding: CodemodeParent, mounted?: MountedCodeParents, checked?: ParentSource | null): ParentSource | null | undefined {
    const {parent} = binding, id = parent.toolCallId, result = parent.result;
    if (this.bindings.get(parent) !== binding || !result || parent.isPartial) return null;
    if (binding.historyUnavailable) return undefined;
    const current = mounted ?? this.readMounted(new Set([id]));
    if (current?.get(id) !== parent) return null;
    const entry = checked === undefined ? this.branch()?.parent(id, binding.appliedEntry) : checked;
    if (!entry) return entry;
    if (entry.message.toolName !== parent.toolName || !binding.matchesRequest(entry)) return null;
    const linked = binding.native ? sharesDelivery(entry.message, result) : binding.ownsSavedEntry(entry, result);
    return linked ? entry : null;
  }

  readActivity(binding: CodemodeParent, source: ParentSource, previous?: ActivityRevision["disclosures"]): ActivityRevision | undefined {
    // A stop request is an action even if the cell finished before it arrived.
    if (binding.stopRequested) return undefined;
    const {facts} = binding;
    const capture = this.activityCaptures.get(facts);
    const budget = {bytes: RETAINED_CHILD_BYTES};
    const savedChild = (record: ActivityRecord, delivery: DeliveredChild | undefined) => {
      const matched = facts.matchedChild(record);
      if (!matched || this.savedEvidence(facts, record, matched, delivery, budget) !== "terminal") return undefined;
      const input = this.input(matched);
      return input && {...input, matched};
    };

    const historical = this.declarations(source.parameters);
    let revision: ActivityRevision | undefined;
    try {
      revision = readCodeActivity(binding.parent.toolCallId, binding.native, source.message, capture, {
        previous, late: source.late, key: source.code, declarations: historical,
        savedChild: !binding.native && facts.final ? savedChild : undefined,
        describe: (child, input) => {
          const {name} = child.record;
          if (input) return activityKind(name, binding.liveSummarySource(input));

          const request = recordedRequest(child.args);
          return activityKind(name, {request, parameters: historical?.get(name)});
        },
      });
      return revision;
    } finally {
      if (!revision?.witnessed || !capture?.publishedNative) this.revokeActivity(facts);
    }
  }

  observeCurrentMounts(read: ReadMountedCodeParents, deferToPublication: () => boolean): () => void {
    const source = {read, deferToPublication};
    this.mountSource = source;
    return () => { if (this.mountSource === source) this.mountSource = undefined; };
  }

  private readMounted(ids: ReadonlySet<string>, accepts?: (parent: NativeToolComponent) => boolean): MountedCodeParents | undefined {
    return this.mountSource?.read(ids, accepts);
  }

  private discardCapture(execution: Execution): void {
    this.revokeActivity(execution.facts);
    if (!execution.eligible && !execution.owner && !execution.saved?.publication) return;
    disqualifyExecution(execution);
    this.outputs.delete(execution.facts);
    execution.facts.discardExecutionEvidence();
    this.prune(execution.facts);
  }

  private matchesMount(parent: NativeToolComponent, mounted: MountedCodeParents): boolean {
    const card = mounted.get(parent.toolCallId);
    if (card === parent) return true;
    const execution = this.executions.get(parent.toolCallId);
    if (execution?.saved && (card === null || execution.owner?.parent === parent)) this.discardCapture(execution);
    return false;
  }

  hasCurrentNativeMount(parent: NativeToolComponent): boolean {
    const mounted = this.readMounted(new Set([parent.toolCallId]), card => card === parent || nativeLiveCandidate(card));
    return mounted?.get(parent.toolCallId) === parent;
  }

  observeSavedUpdate(binding: CodemodeParent, linked: boolean): void {
    const id = binding.parent.toolCallId;
    const initialExpansion = !binding.parent.isPartial && !this.executions.get(id)?.saved ? this.initiallyExpanded() : undefined;
    // Initial restoration can wait for a bulk toggle. Subsequent updates may replace a pressed row twice before a draw.
    if (this.mountSource && (linked || !this.mountSource.deferToPublication())) {
      const entry = this.branch()?.parent(id);
      if (entry !== undefined) {
        this.pendingSaved.delete(binding);
        binding.observeSaved(this.mountSource.read(new Set([id])), entry, true, initialExpansion);
        return;
      }
      binding.suspendHistory();
    }
    this.pendingSaved.set(binding, initialExpansion);
  }

  publishPendingSaved(): void {
    this.refresh(this.mountedParents);
  }

  branch(): CodeBranch | undefined {
    return this.context && this.branchIndex.observe(this.context.sessionManager);
  }

  savedSource(binding: CodemodeParent, previous: SavedAssociation | undefined, mounted: MountedCodeParents,
    entry: ParentSource | null): SavedAssociation | undefined {
    const {parent} = binding, id = parent.toolCallId, cardResult = parent.result;
    if (parent.isPartial || !cardResult || !this.matchesMount(parent, mounted)) return undefined;
    if (!entry || entry.code === undefined || entry.code !== invocationKey(parent.args, entry.parameters?.get(parent.toolName)) ||
        entry.message.toolName !== parent.toolName) return undefined;

    if (!matchesCell(entry.code, entry.message.details)) return undefined;

    // Only admitted continuations have a flat scalar request. Pi may mutate a mounted args object.
    const controls = isContinuation(entry.code) && isRecord(parent.args) ? {...parent.args} : undefined;
    const source = {...entryRevision(entry), cardResult, controls};
    if (previous?.cardResult === cardResult) return previous.entry.id === entry.id ? source : undefined;
    const execution = this.executions.get(id), publication = execution?.saved?.publication;
    if (execution?.owner === binding && publication) return matchesPublication(publication, source) ? source : undefined;
    return sharesDelivery(entry.message, cardResult) ? source : undefined;
  }

  observeMounts(parents: readonly NativeToolComponent[]): void {
    const next = new Map<string, NativeToolComponent | null>();
    for (const parent of parents) recordMountedParent(next, parent);
    const previous = this.mountedParents;
    this.mountedParents = next;
    for (const [id, execution] of this.executions) if (execution.saved && next.get(id) === null) this.discardCapture(execution);
    for (const binding of this.bindings.values()) {
      const id = binding.parent.toolCallId;
      if (!binding.native && previous.get(id) !== next.get(id) && !this.pendingSaved.has(binding)) this.pendingSaved.set(binding, undefined);
    }
    this.publishPendingSaved();
  }

  appendMounts(parents: readonly NativeToolComponent[]): void {
    for (const parent of parents) {
      const id = parent.toolCallId, previous = this.mountedParents.get(id);
      recordMountedParent(this.mountedParents, parent);
      if (!previous) continue;

      const binding = this.bindings.get(previous), execution = this.executions.get(id);
      if (binding && !binding.native && !this.pendingSaved.has(binding)) this.pendingSaved.set(binding, undefined);
      if (execution?.saved) this.discardCapture(execution);
    }
    this.publishPendingSaved();
  }

  private releaseSavedCaptures(): void {
    for (const [id, execution] of this.executions) if (execution.saved) {
      this.executions.delete(id);
      if (!execution.facts.final) {
        execution.facts.discardExecutionEvidence();
        this.prune(execution.facts);
      }
    }
  }

  private settleCaptures(): void {
    try { this.reconcile(false, true); } finally { this.releaseSavedCaptures(); }
  }

  private reconcile(reobserve = false, settling = false): void {
    if (reobserve) this.branchIndex.reset();
    if (this.requested() === "flat") this.activityRevision++;
    if (!this.active || !this.context || this.bindings.size === 0) return;
    const ids = new Set<string>();
    for (const binding of this.bindings.values()) ids.add(binding.parent.toolCallId);
    const mounted = this.readMounted(ids);
    if (!mounted) return;

    const dirty = new Set(this.dirtyParents);
    this.dirtyParents.clear();
    this.refresh(mounted, {dirty, reobserve, settling});
  }

  private refresh(mounted: MountedCodeParents, event?: {dirty: ReadonlySet<string>; reobserve: boolean; settling: boolean}): void {
    if (!this.bindings.size) return;
    const hasMode = !!this.mode();
    const changes: {binding: CodemodeParent; entry: ParentSource | null | undefined;
      parameters: ParentSource["parameters"]; forced: boolean}[] = [];

    // A changed key can also revoke an earlier sibling. Validate the pass before applying it.
    for (let retry = false; ; retry = true) {
      let branch: CodeBranch | null | undefined;
      for (const binding of this.bindings.values()) {
        const pending = this.pendingSaved.has(binding);
        if (!event && !binding.needsPublication && !pending) continue;
        if (branch === undefined) branch = this.branch() ?? null;

        const {parent} = binding, id = parent.toolCallId;
        const forced = binding.historyUnavailable || !!event && (event.reobserve || event.dirty.has(id));
        const entry = branch?.parent(id, binding.appliedEntry);
        let parameters = this.declarations(entry?.parameters, hasMode);
        if (!forced && !pending) {
          if (entry && binding.matchesApplied(entry, mounted, parameters)) continue;
          if (!binding.native && entry !== undefined && entry?.code === undefined && !binding.appliedEntry) continue;
        }

        // Reused IDs can still have a declaration for a particular raw result.
        if (binding.native) {
          if (!parent.result || entry && !binding.observes(entry)) parameters = NO_DECLARATIONS;
          else if (entry === null && branch) parameters = this.historicalParameters(parent, parent.result, branch);
        }
        if (branch?.invalidated) break;
        changes.push({binding, entry, parameters, forced});
      }

      if (!branch?.invalidated) break;
      changes.length = 0;
      if (retry) {
        for (const binding of this.bindings.values()) binding.suspendHistory();
        if (event) for (const id of event.dirty) this.dirtyParents.add(id);
        return;
      }
    }

    const settled: CodemodeParent[] = [];
    for (const {binding, entry, parameters, forced} of changes) {
      const {parent} = binding, id = parent.toolCallId;
      if (event?.reobserve && !this.hasNativePublication(binding.facts)) this.revokeActivity(binding.facts);
      if (entry === undefined) {
        if (event?.dirty.has(id)) this.dirtyParents.add(id);
        binding.suspendHistory();
        continue;
      }

      const prepare = event?.settling && event.dirty.has(id);
      if (!binding.native) {
        const expanded = this.pendingSaved.get(binding);
        this.pendingSaved.delete(binding);
        const source = binding.observeSaved(mounted, entry, forced, expanded);
        if (source && prepare) settled.push(binding);
        continue;
      }

      const source = mounted.get(id) === parent && entry?.message.toolName === "codemode" ? entry : undefined;
      if (!event) {
        binding.retryHistory(source, parameters);
        if (forced) binding.followActivity(mounted, entry);
        continue;
      }
      const applied = binding.reconcile(source, forced, parameters);
      if (forced || applied) binding.followActivity(mounted, entry);
      if (source && prepare) settled.push(binding);
    }
    for (const binding of settled) binding.onSettled();
  }

  captureMode(mode: unknown): void { this.captured = mode; this.watchOutput(); }

  start(context: ExtensionContext): void {
    this.stop();
    this.context = context;
    if (context.mode !== "tui") return;
    this.active = true;
    this.outputObserver = new CodemodeOutputObserver(id => {
      const execution = this.executions.get(id);
      if (!this.active || !execution?.eligible || execution.closed ||
        (this.requested() === "native" && !execution.admitted)) return undefined;
      return witness => {
        if (witness && this.active && execution.eligible && !execution.closed && !execution.facts.final &&
          this.executions.get(id) === execution) this.outputs.set(execution.facts, {execution, witness});
      };
    });
    try {
      for (const entry of context.sessionManager.getEntries()) {
        if (entry.type === "message" && entry.message.role === "toolResult") this.completed.add(entry.message.toolCallId);
      }
      this.indexed = true;
    } catch { this.indexed = false; }
    this.watchOutput();
  }
  setRoot(root: unknown): void { this.root = root; this.watchOutput(); }

  private watchOutput(): void {
    try {
      const definition = this.mode()?.session.getToolDefinition("codemode");
      if (isRecord(definition)) this.outputObserver?.watch(definition);
    } catch { /* Output observation is optional; the native result remains authoritative. */ }
  }
  takeOutput(facts: CodemodeFacts): OutputWitness | undefined {
    const value = this.outputs.get(facts);
    this.outputs.delete(facts);
    return this.active && value?.execution.eligible && value.execution.facts === facts ? value.witness : undefined;
  }

  mode(): Mode | undefined {
    if (!this.active || !this.context || !isRecord(this.captured)) return undefined;
    const value = this.captured;
    if (value.ui !== this.root || value.sessionManager !== this.context.sessionManager ||
      typeof value.getRegisteredToolDefinition !== "function" || !isRecord(value.settingsManager) ||
      typeof value.settingsManager.getShowImages !== "function" || typeof value.settingsManager.getImageWidthCells !== "function" ||
      typeof value.outputPad !== "number" || typeof value.toolOutputExpanded !== "boolean" || !isRecord(value.session) ||
      typeof value.session.getToolDefinition !== "function") return undefined;
    return value as unknown as Mode;
  }

  parameters(name: string): unknown {
    if (!this.active) return undefined;
    return this.pi.getAllTools().find(tool => tool.name === name)?.parameters;
  }

  private continuationParameters(name: string, args: unknown): unknown {
    if (!isRecord(args) || !Object.hasOwn(args, "cell_id")) return undefined;
    try { return this.parameters(name); }
    catch { return null; }
  }

  currentParameters(): ReadonlyMap<string, unknown> {
    if (!this.active) return new Map();

    const parameters = new Map<string, unknown>();
    try {
      for (const tool of this.pi.getAllTools()) if (!parameters.has(tool.name)) parameters.set(tool.name, tool.parameters);
      return parameters;
    } catch { return new Map(); }
  }

  declarations(parameters: ParentSource["parameters"], hasMode = !!this.mode()): ParentSource["parameters"] {
    if (!supportsDeclarations) return NO_DECLARATIONS;
    return hasMode ? parameters : undefined;
  }

  historicalParameters(parent: NativeToolComponent, source: object, branch?: CodeBranch): ParentSource["parameters"] {
    if (!supportsDeclarations || !isRecord(source) || source.toolName !== parent.toolName ||
        source.toolCallId !== parent.toolCallId) return NO_DECLARATIONS;
    return this.mode() ? (branch ?? this.branch())?.parameters(parent.toolCallId, source) : undefined;
  }

  appearance(): Appearance {
    const mode = this.mode();
    if (!mode) throw new Error("Codemode host unavailable");
    return { showImages: mode.settingsManager.getShowImages(), imageWidthCells: mode.settingsManager.getImageWidthCells(), outputPad: mode.outputPad };
  }
  initiallyExpanded(): boolean { return this.mode()?.toolOutputExpanded ?? false; }

  bind(parent: NativeToolComponent): CodemodeParent | undefined {
    let binding = this.bindings.get(parent);
    if (!binding) {
      const native = parent.toolName === "codemode";
      // A mounting candidate alone cannot authorize capture or publication.
      if (!native && !hasSavedCodeResult(parent.result)) {
        if (!parent.isPartial && parent.result) return undefined;
        if (invocationKey(parent.args, this.continuationParameters(parent.toolName, parent.args)) === undefined) return undefined;
      }
      const execution = this.executions.get(parent.toolCallId);
      binding = new CodemodeParent(this, parent, new CodemodeFacts(parent.toolCallId));
      this.bindings.set(parent, binding);

      if (execution && parent.isPartial) this.bindMountedExecution(parent.toolCallId, execution);
      binding.observe();
    }
    return binding;
  }
  private bindMountedExecution(id: string, execution: Execution): void {
    const observed = this.readMounted(new Set([id]), execution.saved ? undefined : nativeLiveCandidate);
    if (!observed) return;
    const parent = observed.get(id);
    if (parent === null || execution.owner && execution.owner.parent !== parent) {
      this.discardCapture(execution);
      if (!execution.saved) this.changed(execution.facts);
      return;
    }
    const binding = parent && this.bindings.get(parent);
    if (!binding || !binding.parent.isPartial || execution.owner || !execution.eligible) return;

    const saved = execution.saved;
    if (saved) {
      if (binding.native || binding.parent.toolName !== saved.name ||
          invocationKey(binding.parent.args, saved.parameters) !== saved.code) return;
    } else if (!binding.native) return;
    execution.owner = binding;
    binding.replaceFacts(execution.facts, true);
  }

  private matchingSavedCapture(binding: CodemodeParent, source: SavedAssociation): Execution | undefined {
    const id = binding.parent.toolCallId;
    const execution = this.executions.get(id), capture = execution?.saved, finished = capture?.finished;
    return execution?.owner === binding && execution.eligible && execution.closed && capture &&
      execution.facts === binding.facts && finished && source.entry.code === capture.code &&
      (capture.publication ? matchesPublication(capture.publication, source) : sharesDelivery(source.entry.message, finished)) ? execution : undefined;
  }

  adoptSaved(binding: CodemodeParent, source: SavedAssociation, saved: SavedActivity | undefined): CodemodeFacts {
    const matched = this.matchingSavedCapture(binding, source);
    const facts = saved && (matched || binding.continuesSavedEntry(source.entry))
      ? binding.facts : new CodemodeFacts(binding.parent.toolCallId);
    if (matched && facts !== matched.facts) {
      const activity = this.activityCaptures.get(matched.facts);
      if (activity) {
        this.activityCaptures.delete(matched.facts);
        this.activityCaptures.set(facts, activity);
      }
    }
    if (!saved) return facts;
    const budget = {bytes: RETAINED_CHILD_BYTES};
    facts.sealSaved(saved.snapshot, saved.children.keys(), (record, invocation) => {
      const child = saved.children.get(record);
      if (child?.parent !== invocation.parent) return undefined;
      const evidence = this.savedEvidence(facts, record, invocation, child.delivery, budget);
      return evidence === "scope" && !child.scope ? undefined : evidence;
    });
    this.prune(facts);
    return facts;
  }

  private releaseSavedResult(handle: EvidenceHandle): void {
    const entry = this.payloads.get(handle);
    if (entry?.payload.kind !== "terminal") return;
    if (hasSavedCodeResult(entry.payload.result)) entry.payload = {kind: "scope", isError: entry.payload.isError};
    else this.payloads.delete(handle);
  }

  private savedEvidence(facts: CodemodeFacts, record: ActivityRecord, invocation: {request: EvidenceHandle; terminal?: EvidenceHandle},
    delivery: DeliveredChild | undefined, budget: RetentionBudget): "scope" | "terminal" | undefined {
    const start = this.payloads.get(invocation.request);
    if (!delivery || start?.owner !== facts || start.payload.kind !== "request") return undefined;
    const attempt = { bytes: budget.bytes };
    const args = delivery.args === undefined ? start.payload.args : retainJson(delivery.args, attempt);
    if (!isDeepStrictEqual(args, start.payload.args)) return undefined;
    // A changed inner result can still link its independently verified children, never its old body.
    if (!invocation.terminal) return "scope";
    const end = this.payloads.get(invocation.terminal);
    if (end?.owner !== facts || end.payload.kind === "request" || end.payload.isError !== (record.status === "error")) return undefined;
    if (end.payload.kind === "scope") return "scope";
    if (!isRecord(end.payload.result)) return undefined;
    const result = retainJson(delivery.result, attempt), observed = end.payload.result;
    const rendererResult = {content: observed.content, ...(observed.details === undefined ? {} : {details: observed.details})};
    if (!isDeepStrictEqual(result, rendererResult)) return hasSavedCodeResult(observed) ? "scope" : undefined;
    budget.bytes = attempt.bytes;
    return "terminal";
  }

  admit(facts: CodemodeFacts): void {
    const execution = this.executions.get(facts.parentId);
    if (execution?.facts === facts) execution.admitted = true;
  }
  input(matched: MatchedTerminal): CompletedInput | undefined {
    const requestValue = this.payloads.get(matched.request), endValue = this.payloads.get(matched.terminal);
    if (!requestValue || requestValue.owner !== endValue?.owner || !requestValue.owner.owns(matched)) return undefined;
    const request = requestValue.payload, end = endValue.payload;
    if (request?.kind !== "request" || end?.kind !== "terminal" || !isRecord(end.result)) return undefined;
    return { name: matched.name, id: matched.id, args: request.args, cwd: request.cwd,
      result: { ...end.result, isError: end.isError, durationMs: end.durationMs } };
  }
  private changed(facts: CodemodeFacts): void {
    this.prune(facts);
    for (const binding of this.bindings.values()) if (binding.facts === facts) binding.changed();
  }
  prune(facts: CodemodeFacts): void {
    if (facts.final || facts.faulted || this.outputs.get(facts)?.execution.eligible === false) this.outputs.delete(facts);
    const retained = facts.retainedEvidence();
    for (const [handle, value] of this.payloads) if (value.owner === facts && !retained.has(handle)) this.payloads.delete(handle);
  }
  retainParents(parents: ReadonlySet<NativeToolComponent>): void {
    for (const parent of this.bindings.keys()) if (!parents.has(parent)) this.retire(parent);
  }
  private retire(parent: NativeToolComponent): void {
    const binding = this.bindings.get(parent);
    if (!binding) return;
    this.bindings.delete(parent);
    this.pendingSaved.delete(binding);
    this.outputs.delete(binding.facts);
    binding.clearPresentation(); binding.facts.dispose(); this.prune(binding.facts);
    const execution = this.executions.get(parent.toolCallId);
    if (execution && (execution.facts === binding.facts || execution.owner === binding)) {
      this.discardCapture(execution); execution.facts.closeCapture();
    }
  }
  stop(): void {
    this.active = false;
    this.outputObserver?.dispose(); this.outputObserver = undefined; this.outputs = new WeakMap(); this.branchIndex.reset();
    for (const binding of this.bindings.values()) { binding.clearPresentation(); binding.facts.dispose(); }
    this.bindings.clear(); this.executions.clear(); this.payloads.clear(); this.completed.clear(); this.dirtyParents.clear();
    this.activityCalls.clear(); this.awaitingActivity.clear();
    this.pendingSaved.clear(); this.mountSource = undefined;
    this.mountedParents = new Map();
    this.context = undefined; this.root = undefined; this.indexed = false;
  }
  shutdown(): void { this.stop(); this.captured = undefined; }
}

export class CodemodeParent {
  onChange: (initialExpansion?: boolean) => void = () => {};
  onSummaryChange: () => void = () => {};
  onSettled: () => void = () => {};
  private readonly codeSchema: boolean;
  private displayOutput: {source: ScriptOutput; content: ReturnType<typeof formattedOutput>} | undefined;
  private historyRequests: HistoryRequests | undefined;
  private liveParameters: ReadonlyMap<string, unknown> | undefined;
  private observedSource: unknown;
  private sourceEntry: EntryRevision | undefined;
  private historyParameters: ParentSource["parameters"] = NO_DECLARATIONS;
  private suspended = false;
  private liveOwner = false;
  private savedSource: SavedAssociation | undefined;
  private applyingSource = false;
  private continuity: {id: string; code: string | undefined; disclosures: ActivityRevision["disclosures"]} | undefined;
  private activityView?: EntryRevision & {
    publication: CodeActivity | undefined; members: ReadonlySet<CodeActivityRow | CodeActivityScript>};
  private summaryValue: { readonly phase: ToolPhase; readonly revision: number; readonly value: CodeInvocationSummary } | undefined;
  readonly native: boolean;
  private readonly bodies: NativeCodeBodies;
  constructor(readonly runtime: CodemodeRuntime, readonly parent: NativeToolComponent, public facts: CodemodeFacts) {
    this.bodies = new NativeCodeBodies(parent, () => runtime.appearance(), preview => this.textBodyResult(preview));
    this.native = parent.toolName === "codemode";
    const parameters = this.native ? runtime.parameters(parent.toolName) : undefined;
    this.codeSchema = isRecord(parameters) && isRecord(parameters.properties) &&
      isRecord(parameters.properties.code) && parameters.properties.code.type === "string";
  }
  clearPresentation(next?: SavedAssociation): void {
    if (!next || !this.continuesSavedEntry(next.entry)) this.continuity = undefined;
    this.displayOutput = undefined; this.historyRequests = undefined; this.liveParameters = undefined; this.observedSource = undefined;
    this.sourceEntry = undefined; this.savedSource = undefined;
    this.suspended = false; this.historyParameters = NO_DECLARATIONS;
    this.summaryValue = undefined;
    delete this.activityView;
    this.runtime.revokeActivity(this.facts);
  }
  changed(initialExpansion?: boolean): void {
    if (this.displayOutput?.source !== this.facts.output) this.displayOutput = undefined;
    if (this.historyRequests?.source !== this.observedSource) this.historyRequests = undefined;
    this.liveParameters = undefined;
    this.summaryValue = undefined;
    this.onSummaryChange();
    this.onChange(initialExpansion);
  }
  replaceFacts(facts: CodemodeFacts, liveOwner = false, savedSource?: SavedAssociation, initialExpansion?: boolean): void {
    if (this.facts === facts) return;

    this.clearPresentation(savedSource); this.facts.dispose(); this.runtime.prune(this.facts);

    this.facts = facts; this.liveOwner = liveOwner; this.savedSource = savedSource;
    this.observedSource = savedSource?.entry.message;
    if (savedSource) this.historyParameters = this.runtime.declarations(savedSource.entry.parameters);
    this.changed(initialExpansion);
  }

  get needsPublication(): boolean {
    if (!this.native) return !!this.savedSource || !this.parent.isPartial && hasSavedCodeResult(this.parent.result);
    return this.suspended || this.historyParameters === undefined;
  }

  get appliedEntry(): ParentSource | undefined {
    return (this.native ? this.sourceEntry : this.savedSource)?.entry;
  }

  observes(entry: ParentSource): boolean {
    return entry.message === this.observedSource ||
      this.suspended && this.sourceEntry?.entry.id === entry.id && this.observedSource === this.sourceEntry.entry.message;
  }

  matchesRequest(entry: ParentSource): boolean {
    const {args, toolName} = this.parent;
    const saved = this.savedSource;
    if (saved?.entry === entry && saved.controls && isRecord(args)) {
      const keys = Object.keys(args);
      if (keys.length !== Object.keys(saved.controls).length) return false;
      for (const key of keys) if (!Object.hasOwn(saved.controls, key) || args[key] !== saved.controls[key]) return false;
      return true;
    }
    return (this.native || entry.code !== undefined) && entry.code === invocationKey(args, entry.parameters?.get(toolName));
  }

  matchesApplied(entry: ParentSource, mounted: MountedCodeParents, parameters: ParentSource["parameters"]): boolean {
    const {parent} = this;
    if (mounted.get(parent.toolCallId) !== parent || parent.isPartial || parent.toolName !== entry.message.toolName ||
        entry !== this.appliedEntry || this.historyParameters !== parameters) return false;
    if (this.native) return parent.result === entry.message && this.observedSource === entry.message && matchesRevision(entry, this.sourceEntry);
    return this.matchesRequest(entry) && !!parent.result && this.ownsSavedEntry(entry, parent.result);
  }

  continuesSavedEntry(entry: ParentSource): boolean {
    return this.savedSource?.entry.id === entry.id && this.savedSource.entry.code === entry.code;
  }

  ownsSavedEntry(entry: ParentSource, cardResult: CardResult): boolean {
    return this.savedSource?.cardResult === cardResult && matchesRevision(entry, this.savedSource);
  }

  get historyUnavailable(): boolean { return this.suspended; }

  suspendHistory(): void {
    if (this.suspended || !this.facts.final) return;
    this.suspended = true;
    delete this.activityView;
    this.changed();
  }

  observeSaved(mounted: MountedCodeParents, entry: ParentSource | null, reobserve: boolean,
    initialExpansion?: boolean): SavedAssociation | undefined {
    const source = this.runtime.savedSource(this, this.savedSource, mounted, entry);
    if (!source && !this.savedSource) return undefined;
    const parameters = source ? this.runtime.declarations(source.entry.parameters) : NO_DECLARATIONS;
    if (!reobserve && !this.suspended && source && this.matchesRequest(source.entry) && this.ownsSavedEntry(source.entry, source.cardResult) &&
        sameDeclarations(this.historyParameters, parameters)) return source;
    this.suspended = false;
    this.historyParameters = parameters;

    let saved: SavedActivity | undefined;
    try {
      if (source) saved = readSavedActivity(this.parent.toolCallId, source.entry.message, this.facts.hasLiveEvidence, source.entry.late, source.entry.code, parameters);
    }
    catch { /* An unreadable result keeps its original renderer. */ }
    const facts = source ? this.runtime.adoptSaved(this, source, saved) : new CodemodeFacts(this.parent.toolCallId);
    if (facts === this.facts) {
      delete this.activityView;
      this.savedSource = source; this.observedSource = source?.entry.message;
      this.historyRequests = undefined;
      this.changed(initialExpansion);
    } else this.replaceFacts(facts, false, source, initialExpansion);
    this.followActivity(mounted, entry);
    return source;
  }

  observe(): void {
    if (!this.native) { this.runtime.observeSavedUpdate(this, this.savedSource !== undefined); return; }

    const partial = this.parent.isPartial;
    if (!this.facts.final || !partial) {
      this.observedSource = this.parent.result; this.historyRequests = undefined;
      if (!this.applyingSource) {
        this.historyParameters = !partial && isRecord(this.observedSource)
          ? this.runtime.historicalParameters(this.parent, this.observedSource) : NO_DECLARATIONS;
      }
    }
    const output = partial ? undefined : this.runtime.takeOutput(this.facts);
    if (!partial && this.liveOwner && !this.runtime.hasCurrentNativeMount(this.parent)) {
      this.liveOwner = false;
      this.facts.discardExecutionEvidence();
    }

    this.observeNative(this.parent.result, partial, this.liveOwner ? output : undefined);
    if (!this.applyingSource) this.followActivity();
    this.changed();
  }

  private observeNative(result: unknown, partial: boolean, output?: OutputWitness): void {
    if (hasSavedCodeResult(result)) this.facts.dispose();
    else this.facts.observe(result, partial, output);
    this.runtime.prune(this.facts);
  }

  private withdrawNative(): void {
    this.clearPresentation();
    this.facts.dispose();
    this.runtime.prune(this.facts);
    this.changed();
  }

  // Refresh an already settled record without delivering a new result to Pi on a draw.
  retryHistory(source: ParentSource | undefined, parameters: ParentSource["parameters"]): void {
    if (this.suspended) {
      if (this.sourceEntry && this.sourceEntry.entry.id !== source?.id) {
        this.withdrawNative();
        return;
      }

      if (source && !this.parent.isPartial && this.observes(source)) {
        if (this.sourceEntry) this.sourceEntry = entryRevision(source);
        this.observedSource = source.message;
        this.observeNative(source.message, false);
      }
      this.suspended = false;
      this.historyRequests = undefined;
    } else if (sameDeclarations(parameters, this.historyParameters)) return;

    this.historyParameters = parameters;
    this.changed();
  }

  // Settlement can apply a new result even when Pi sent no message event for this call.
  reconcile(source: ParentSource | undefined, reobserve: boolean, parameters: ParentSource["parameters"]): boolean {
    const recovered = this.suspended;
    this.suspended = false;
    if (this.sourceEntry && this.sourceEntry.entry.id !== source?.id) {
      this.withdrawNative();
      return false;
    }
    if (this.facts.faulted) {
      if (recovered) this.changed();
      return false;
    }
    if (!source || (!this.sourceEntry && !this.liveOwner && this.observedSource !== source.message)) {
      if (!sameDeclarations(this.historyParameters, parameters) || recovered || (reobserve && this.historyRequests)) {
        this.historyRequests = undefined;
        this.historyParameters = parameters;
        this.changed();
      }
      return false;
    }

    this.sourceEntry = entryRevision(source);
    this.historyParameters = this.runtime.declarations(source.parameters);
    this.applyingSource = true;
    try { this.parent.updateResult(source.message, false); }
    catch { this.withdrawNative(); return false; }
    finally { this.applyingSource = false; }
    return true;
  }

  get hasLiveEvidence(): boolean { return this.facts.hasLiveEvidence; }
  source(): Component | undefined { return nativeCall(this.parent); }
  summary(phase: ToolPhase): CodeInvocationSummary | undefined {
    const facts = this.facts;
    if (this.native) {
      if (codeRequest(this.parent.args) === undefined || hasSavedCodeResult(this.parent.result)) return undefined;
    } else if (!facts.available) return undefined;

    if (this.suspended) return undefined;
    const settledPhase = facts.final ? "settled" : phase;
    if (this.summaryValue?.revision === facts.revision && this.summaryValue.phase === settledPhase) return this.summaryValue.value;

    const confirmed = new Map<number, boolean>(), kinds = new Map<number, ToolActivity>();
    for (const record of facts.records ?? []) {
      const source = this.summarySource(record), {input} = source;
      if (input && record.status === "running") confirmed.set(record.ordinal, input.result.isError);
      if (!facts.incomplete) {
        const kind = activityKind(record.name, source);
        if (kind) kinds.set(record.ordinal, kind);
      }
    }
    const value = {
      activity: {...summarizeActivity(facts.records, settledPhase, confirmed, record => kinds.get(record.ordinal)),
        incomplete: facts.incomplete, cell: facts.outcome?.cell,
        receipt: this.continuation ? this.receiptCaption : undefined},
      outcome: facts.outcome,
      identified: this.isCodeInvocation,
    };
    this.summaryValue = { revision: facts.revision, phase: settledPhase, value };
    return value;
  }
  summarySource(record: ActivityRecord): ActivitySummarySource {
    if (this.facts.records?.[record.ordinal] !== record) return {request: undefined};

    const matched = this.facts.matched(record);
    const input = matched && this.runtime.input(matched);
    if (input) return this.liveSummarySource(input);

    const source: unknown = this.observedSource;
    const preview = () => argumentPreview(record.preview);
    if (!isRecord(source) || source.role !== "toolResult") {
      return {request: preview(), parameters: this.liveOwner ? this.liveSchema(record.name) : undefined};
    }
    if (source.toolCallId !== this.parent.toolCallId || source.toolName !== this.parent.toolName || !this.facts.final) {
      return {request: undefined};
    }
    if (this.historyRequests?.source !== source) {
      const calls = new Map<string, StoredRequest | undefined>();
      const nested = isRecord(source.nestedCalls) ? source.nestedCalls.calls : undefined;
      if (Array.isArray(nested)) for (const call of nested) {
        if (!isRecord(call) || typeof call.id !== "string" || typeof call.name !== "string") continue;
        if (calls.has(call.id)) { calls.set(call.id, undefined); continue; }
        calls.set(call.id, {name: call.name, request: recordedRequest(call.arguments), supplied: Object.hasOwn(call, "arguments")});
      }
      this.historyRequests = {source, calls};
    }
    const stored = record.id && record.id !== `${this.parent.toolCallId}/?` ? this.historyRequests.calls.get(record.id) : undefined;
    const parameters = this.historyParameters?.get(record.name);
    if (record.id && this.historyRequests.calls.has(record.id) && !stored) return {request: undefined, parameters};
    if (stored && stored.name !== record.name) return {request: undefined, parameters};
    if (stored?.name === record.name && stored.supplied)
      return {request: stored.request, parameters, savedPoll: this.facts.savedPreview(record)?.pollOutput};
    return {request: preview(), parameters};
  }

  private liveSchema(name: string): unknown {
    this.liveParameters ??= this.runtime.currentParameters();
    return this.liveParameters.get(name);
  }

  liveSummarySource(input: CompletedInput): ActivitySummarySource {
    return {request: {args: input.args, complete: true, source: "live"}, parameters: this.liveSchema(input.name), input};
  }
  supported(): boolean {
    return Boolean(this.runtime.mode() && (!this.native || this.codeSchema) && (this.appliedEntry?.code !== undefined || this.isCodeInvocation) && this.source());
  }

  get continuation(): boolean { return this.facts.available && isContinuation(this.appliedEntry?.code); }
  get stopRequested(): boolean {
    return this.appliedEntry?.code?.startsWith("stop:") === true;
  }

  get hasNewOutput(): boolean { return hasNewOutput(this.facts.output); }

  get receiptCaption(): string {
    return continuationCaption(this.facts.outcome, this.stopRequested, this.facts.output);
  }

  get isCodeInvocation(): boolean {
    const parent = this.parent;
    return codeRequest(parent.args, this.appliedEntry?.parameters?.get(parent.toolName)) !== undefined && ((this.native && this.codeSchema) ||
      (!parent.isPartial && hasSavedCodeResult(parent.result)));
  }

  get tracksActivity(): boolean { return this.continuity !== undefined; }

  // An in-place update can both remove and restore a call between draws, even from an empty projection.
  followActivity(mounted?: MountedCodeParents, checked?: ParentSource | null): void {
    delete this.activityView;
    if (!this.continuity && !this.runtime.hasNativePublication(this.facts)) return;
    try { this.readActivity(this.runtime.linkedActivity(this, mounted, checked)); }
    catch { this.continuity = undefined; this.runtime.revokeActivity(this.facts); }
  }

  activityPublication(): CodeActivity | undefined {
    if (this.suspended) return undefined;
    const source = this.supported() && !this.facts.faulted ? this.runtime.activitySource(this) : null;
    if (source && matchesRevision(source, this.activityView) && sameDeclarations(source.parameters, this.activityView?.entry.parameters))
      return this.activityView?.publication;
    return this.readActivity(source);
  }

  private readActivity(source: ParentSource | null | undefined): CodeActivity | undefined {
    if (source === undefined) {
      this.suspendHistory();
      return undefined;
    }
    const prior = this.continuity;
    this.continuity = undefined;
    delete this.activityView;
    if (!source || this.facts.faulted) {
      if (this.runtime.hasNativePublication(this.facts)) this.runtime.revokeActivity(this.facts);
      return undefined;
    }

    const {id, code} = source;
    const previous = prior?.id === id && prior.code === code ? prior.disclosures : undefined;
    const revision = this.runtime.readActivity(this, source, previous);
    if (revision) this.continuity = {id, code, disclosures: revision.disclosures};
    const publication = revision?.publication;
    if (this.runtime.requested() === "flat") {
      this.activityView = {...entryRevision(source), publication,
        members: new Set<CodeActivityRow | CodeActivityScript>(publication && [...publication.rows, ...publication.scripts])};
    }
    return publication;
  }

  private ownsActivity(row: CodeActivityRow | CodeActivityScript): boolean {
    return this.activityView?.members.has(row) === true && matchesRevision(this.runtime.activitySource(this), this.activityView);
  }

  ownsPublication(publication: CodeActivity): boolean {
    return this.activityView?.publication === publication && matchesRevision(this.runtime.activitySource(this), this.activityView);
  }

  activitySummarySource(row: CodeActivityRow): ActivitySummarySource {
    if (row.input) return this.liveSummarySource(row.input);

    const parameters = this.activityView && this.runtime.declarations(this.activityView.entry.parameters)?.get(row.record.name);
    return {request: recordedRequest(row.args), parameters, savedPoll: row.preview?.pollOutput};
  }

  createBody(input: MatchedTerminal | TextBodyEvidence, expanded: boolean, controls: ToolBodyControls): CompletedBody {
    const mode = this.runtime.mode();
    if (!mode) throw new Error("Codemode host unavailable");
    const facts = this.facts;
    const owned = () => !this.suspended && this.facts === facts && ("request" in input ? facts.owns(input)
      : "kind" in input && input.kind === "saved-preview" ? facts.ownsPreview(input) : facts.ownsOutput(input));
    if (!owned()) throw new Error("Completed display evidence unavailable");
    if ("request" in input || ("kind" in input && input.kind === "saved-preview")) {
      const matched = "request" in input ? input : undefined;
      const preview = () => "request" in input ? facts.savedPreview(input) : input;
      return this.bodies.child(mode, () => matched && this.runtime.input(matched), preview, owned, expanded, controls);
    }

    return this.bodies.text(this.textBodyResult(input), owned, expanded, controls);
  }

  createActivityBody(current: () => CodeActivityRow | CodeActivityScript | undefined, expanded: boolean, controls: ToolBodyControls): CompletedBody {
    const mode = this.runtime.mode();
    const owned = () => {
      const row = current();
      if (!row || !this.ownsActivity(row)) return false;
      const matched = "record" in row && row.input?.matched;
      return !matched || this.facts.owns(matched);
    };
    if (!mode || !owned()) throw new Error("Code activity no longer available");
    return this.bodies.child(mode, () => current()?.input, () => current()?.preview, owned, expanded, controls);
  }

  createActivityOutput(publication: CodeActivity, controls: BodyControls,
    script: CodeActivityScript | undefined): CompletedBody | undefined {
    const owned = () => this.ownsPublication(publication) && (script === undefined || this.ownsActivity(script));
    if (!owned()) return undefined;
    const output = script ? script.failure?.output
      : publication.output ?? (this.native ? scriptOutput(this.activityView?.entry.message) : undefined);
    const content = output ? formattedOutput(output)?.get(output) ?? output.content : undefined;
    const error = script?.failure?.error;
    const visible = content?.length ? content : error ? [{type: "text", text: error}] : undefined;
    if (!visible) return undefined;
    const path = output?.fullOutputPath;
    return this.bodies.text({content: visible, details: path === undefined ? {} : {fullOutputPath: path},
      isError: script ? script.failure !== undefined : publication.outcome.isError},
      owned, true, controls);
  }

  private textBodyResult(input: TextBodyEvidence): CardResult {
    const output = this.facts.output;
    const details = output?.fullOutputPath === undefined ? {} : {fullOutputPath: output.fullOutputPath};
    if ("kind" in input && input.kind === "saved-preview")
      return {content: input.content, details, isError: this.facts.records?.[input.ordinal]?.status === "error"};

    let content: readonly OutputBlock[] | undefined;
    if (output) {
      if (this.displayOutput?.source !== output) this.displayOutput = {source: output, content: formattedOutput(output)};
      content = this.displayOutput.content?.get(input) ?? ("segments" in input ? outputPartContent(output, input) : output.content);
    }
    return {content, details, isError: this.facts.outcome?.isError === true};
  }
}
