import * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../intent.js";
import type { CodeLayout } from "../settings.js";
import type { NativeToolComponent } from "../wiring.js";
import { CodemodeFacts, evidenceHandle, type ActivityRecord, type EvidenceHandle, type MatchedTerminal,
  type RetainedChildRequest, type SavedActivityPreview, type ScriptOutput } from "./model.js";
import { argumentPreview } from "./argument-preview.js";
import { recordedToolActivity, type SummaryRequest } from "../tool-summary.js";
import type { ToolActivity } from "../activity-counts.js";
import { CodemodeOutputObserver } from "./output-observer.js";
import { formattedOutput } from "./output-format.js";
import { outputPartContent, scriptOutput, type OutputBlock, type OutputPart, type OutputWitness } from "./output.js";
import { recoverActivityBody, type ActivityBodyMount, type BodyAttempt, type CompletedInput } from "./activity-body.js";
import { inlineNativeToolBody } from "../native-tool-body.js";
import type { Appearance, CompletedBody, MountedBody } from "./native-body.js";
import { codeRequest, hasSavedCodeResult, isExecCodeRequest, readSavedCodeInvocation, type SavedInvocationRead } from "./saved-invocation.js";
import { summarizeActivity, type CodeInvocationSummary } from "./summary.js";
import type { ToolPhase } from "../tool-phase.js";
import { RETAINED_CHILD_BYTES, retainJson, type RetentionBudget } from "./retained-json.js";
import { CodeActivityCapture, MAX_RECORDED_ACTIVITY, readCodeActivity, type CodeActivity, type CodeActivityRow, type CodeActivityScript } from "./activity.js";

interface Host extends NativeToolComponent {
  setOutputPad(value: number): void;
  setShowImages(value: boolean): void;
  setImageWidthCells(value: number): void;
}
interface Mode {
  ui: { requestRender(): void };
  sessionManager: ExtensionContext["sessionManager"];
  session: { getToolDefinition(name: string): unknown };
  settingsManager: { getShowImages(): boolean; getImageWidthCells(): number };
  outputPad: number;
  toolOutputExpanded: boolean;
  getRegisteredToolDefinition(name: string): ToolRenderers | undefined;
}
type BodyConstructor = new (name: string, id: string, args: unknown, options: Appearance, definition: ToolRenderers | undefined,
  ui: { requestRender(): void }, cwd?: string) => Host;
type Payload = { kind: "request"; args: unknown; cwd: string | undefined } | { kind: "terminal"; result: unknown; isError: boolean; durationMs: number | undefined };
type CardResult = NonNullable<NativeToolComponent["result"]>;
type TerminalDelivery = Readonly<{content: unknown; details: unknown; isError: boolean}>;
interface SavedExecution {
  readonly name: string;
  readonly code: string;
  readonly budget: RetentionBudget;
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
export interface CodeActivityPublication extends CodeActivity {
  readonly entryId: string;
}
type TextBodyEvidence = ScriptOutput | OutputPart | SavedActivityPreview;
type NativeBodySource =
  | { readonly kind: "tool"; readonly input: CompletedInput; readonly definition: ToolRenderers | undefined; inlineOutput(): boolean }
  | { readonly kind: "retained-request"; readonly request: RetainedChildRequest; readonly definition: ToolRenderers;
      readonly result: CardResult; inlineOutput(): boolean }
  | { readonly kind: "text"; readonly result: CardResult; renderRequest?(): Component | undefined };
interface BodyControls {
  setExpanded(value: boolean): void;
  invalidate(): void;
}
interface ToolBodyControls extends BodyControls {
  inlineOutput(): boolean;
  status(): Component | undefined;
  savedRequestFallback?(): Component | undefined;
}
interface BodyMountOptions extends BodyControls {
  readonly expanded: boolean;
  readonly appearance: Appearance;
  active(): boolean;
  fail?(): void;
}

function watchRenderer<Args extends unknown[], Result>(render: (...args: Args) => Result, attempt: BodyAttempt) {
  return (...args: Args): Result => {
    if (!attempt.active()) throw new Error("Child renderer no longer active");
    try { return render(...args); }
    catch (error) { attempt.fail(); throw error; }
  };
}

function observedRenderers(definition: ToolRenderers, attempt: BodyAttempt): ToolRenderers {
  const {renderShell, renderCall, renderResult} = definition;
  return {
    ...(renderShell === undefined ? {} : {renderShell}),
    ...(renderCall ? {renderCall: watchRenderer(renderCall, attempt)} : {}),
    ...(renderResult ? {renderResult: watchRenderer(renderResult, attempt)} : {}),
  };
}
export interface ActivitySummarySource {
  readonly request: SummaryRequest | undefined;
  readonly parameters?: unknown;
  readonly input?: CompletedInput;
}

function activityKind(name: string, {request, parameters, input}: ActivitySummarySource): ToolActivity | undefined {
  return recordedToolActivity(name, request, parameters)
    ?? (input && isExecCodeRequest(name, input.args) && hasSavedCodeResult(input.result) ? "Code" : undefined);
}

type StoredRequest = Readonly<{name: string; request: SummaryRequest | undefined; supplied: boolean}>;
interface HistoryRequests {
  readonly source: object;
  readonly calls: ReadonlyMap<string, StoredRequest | undefined>;
  readonly parameters: ReadonlyMap<string, unknown>;
}
interface HistoricalDeclaration { readonly id: string; readonly name: string; readonly parameters: ReadonlyMap<string, unknown> }
interface ParentSource { readonly id: string; readonly message: Record<string, unknown>; readonly code: string | undefined }
type MountedCodeParents = ReadonlyMap<string, NativeToolComponent | null>;
type ReadMountedCodeParents = (ids: ReadonlySet<string>, accepts?: (parent: NativeToolComponent) => boolean) => MountedCodeParents;

function nativeLiveCandidate(parent: NativeToolComponent): boolean {
  return parent.toolName === "codemode" && parent.isPartial;
}

export function recordMountedParent(parents: Map<string, NativeToolComponent | null>, parent: NativeToolComponent): void {
  const id = parent.toolCallId;
  parents.set(id, parents.has(id) ? null : parent);
}

interface SavedAssociation {
  readonly entry: ParentSource;
  readonly cardResult: CardResult;
}

function sharesDelivery(result: unknown, observed: CardResult): boolean {
  return isRecord(result) && result.content === observed.content && result.details === observed.details &&
    (result.isError === true) === (observed.isError === true);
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

function renderable(value: unknown): value is Component {
  return isRecord(value) && typeof value.render === "function" && typeof value.invalidate === "function";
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
  private branchSources: ReadonlyMap<string, ParentSource> | undefined;
  private readonly payloads = new Map<EvidenceHandle, { owner: CodemodeFacts; payload: Payload }>();
  private outputs = new WeakMap<CodemodeFacts, {execution: Execution; witness: OutputWitness}>();
  private outputObserver: CodemodeOutputObserver | undefined;
  private history: {manager: ExtensionContext["sessionManager"]; session: string; leaf: string | null;
    sources: WeakMap<object, HistoricalDeclaration>} | undefined;

  constructor(private readonly pi: ExtensionAPI, readonly requested: () => CodeLayout) {
    pi.on("tool_execution_start", (event, context) => {
      if (!this.active) return;
      if (event.parentToolCallId) {
        this.startActivityChild(event.parentToolCallId, event.toolCallId, event.toolName, event.args, context.cwd);
        const execution = this.executions.get(event.parentToolCallId);
        if (!execution || !execution.eligible || execution.closed ||
          (this.requested() === "native" && !execution.admitted)) return;
        if (execution.saved && ++execution.saved.seen > MAX_RECORDED_ACTIVITY) {
          this.discardCapture(execution);
          return;
        }
        const handle = evidenceHandle();
        if (execution.facts.start(event.toolCallId, event.toolName, handle)) {
          const args = execution.saved ? retainJson(event.args, execution.saved.budget) : event.args;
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
      const native = event.toolName === "codemode", code = codeRequest(event.args);
      if (!native && code === undefined) return;
      const execution: Execution = { facts: new CodemodeFacts(event.toolCallId), closed: false, admitted: false,
        eligible: this.indexed && !this.completed.has(event.toolCallId),
        ...(!native && code !== undefined ? {saved: {name: event.toolName, code, seen: 0, budget: {bytes: RETAINED_CHILD_BYTES}}} : {}) };
      this.executions.set(event.toolCallId, execution);
      if (execution.eligible && this.requested() === "flat") {
        this.claimActivityCall(event.toolCallId, new CodeActivityCapture(event.toolCallId), execution.facts);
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
        const execution = this.executions.get(event.parentToolCallId);
        if (!execution || !execution.eligible || execution.closed) return;
        if (execution.saved) {
          const request = execution.facts.pendingRequest(event.toolCallId, event.toolName);
          if (!request || !this.payloads.has(request)) return;
        }
        const handle = evidenceHandle();
        if (execution.facts.end(event.toolCallId, event.toolName, handle)) {
          const result = execution.saved ? retainJson(event.result, execution.saved.budget) : event.result;
          if (!execution.saved || isRecord(result))
            this.payloads.set(handle, { owner: execution.facts, payload: { kind: "terminal", result,
              isError: event.isError, durationMs: event.durationMs } });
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
          message.toolName !== saved.name || codeRequest(parent.args) !== saved.code ||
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
    if (activity.start(parent, id, name, args, cwd)) this.claimActivityCall(id, activity);
    else this.releaseActivityCalls(activity);
  }

  private releaseActivityCalls(capture: CodeActivityCapture): void {
    for (const [id, activity] of this.activityCalls) if (activity === capture) this.activityCalls.delete(id);
  }

  revokeActivity(facts: CodemodeFacts): void {
    if (this.awaitingActivity.get(facts.parentId)?.facts === facts) this.awaitingActivity.delete(facts.parentId);
    const capture = this.activityCaptures.get(facts);
    if (!capture) return;
    this.activityCaptures.delete(facts);
    capture.revoke();
    this.releaseActivityCalls(capture);
  }

  activitySource(binding: CodemodeParent): ParentSource | undefined {
    const {parent} = binding, id = parent.toolCallId, result = parent.result;
    if (this.requested() !== "flat" || this.bindings.get(parent) !== binding || !result || parent.isPartial ||
        this.mountedParents.get(id) !== parent) return undefined;
    const entry = this.parentSources()?.get(id);
    if (!entry || entry.code !== codeRequest(parent.args) || entry.message.toolName !== parent.toolName ||
        !sharesDelivery(entry.message, result)) return undefined;
    return entry;
  }

  readActivity(binding: CodemodeParent, source: ParentSource): CodeActivity | undefined {
    const capture = this.activityCaptures.get(binding.facts);
    let historical: ReadonlyMap<string, unknown> | undefined;
    try {
      return readCodeActivity(binding.parent.toolCallId, binding.native, source.message, capture, (child, input) => {
        const {name} = child.record;
        if (input) return activityKind(name, binding.liveSummarySource(input));

        const request = recordedRequest(child.args);
        historical ??= this.historicalParameters(binding.parent, source.message);
        return activityKind(name, {request, parameters: historical.get(name)});
      });
    }
    finally { this.revokeActivity(binding.facts); }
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

  refreshSavedOnPublication(binding: CodemodeParent): void {
    const id = binding.parent.toolCallId;
    const initialExpansion = !binding.parent.isPartial && !this.executions.get(id)?.saved ? this.initiallyExpanded() : undefined;
    // Restoring a result precedes a possible bulk toggle of the still-native card.
    if (this.mountSource && !this.mountSource.deferToPublication()) {
      binding.observeSaved(this.mountSource.read(new Set([id])), false, initialExpansion);
      return;
    }
    this.pendingSaved.set(binding, initialExpansion);
  }

  publishPendingSaved(): void {
    if (!this.pendingSaved.size) return;
    const pending = [...this.pendingSaved];
    this.pendingSaved.clear();
    for (const [binding, expanded] of pending) binding.observeSaved(this.mountedParents, false, expanded);
  }

  private parentSources(): ReadonlyMap<string, ParentSource> | undefined {
    if (this.branchSources) return this.branchSources;
    let branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]> | undefined;
    try { branch = this.context?.sessionManager.getBranch(); } catch { return undefined; }
    if (!branch) return undefined;
    const calls = new Map<string, {name: string; code: string | undefined} | undefined>();
    const sources = new Map<string, ParentSource>(), seenResults = new Set<string>();
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "assistant") for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        calls.set(block.id, calls.has(block.id) ? undefined : {name: block.name, code: codeRequest(block.arguments)});
        if (calls.get(block.id) === undefined) sources.delete(block.id);
      }
      if (message.role === "toolResult") {
        const id = message.toolCallId, call = calls.get(id);
        if (seenResults.has(id)) sources.delete(id);
        else if (call?.name === message.toolName && (call.name === "codemode" || hasSavedCodeResult(message)) && isRecord(message)) {
          sources.set(id, {id: entry.id, message, code: call.code});
        }
        seenResults.add(id);
      }
    }
    return this.branchSources = sources;
  }

  savedSource(binding: CodemodeParent, previous: SavedAssociation | undefined, mounted: MountedCodeParents): SavedAssociation | undefined {
    const {parent} = binding, id = parent.toolCallId, cardResult = parent.result;
    if (parent.isPartial || !cardResult || !this.matchesMount(parent, mounted)) return undefined;
    const entry = this.parentSources()?.get(id);
    if (!entry || entry.code === undefined || entry.code !== codeRequest(parent.args) ||
        entry.message.toolName !== parent.toolName) return undefined;

    const source = {entry, cardResult};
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
      if (!execution.facts.available) {
        execution.facts.discardExecutionEvidence();
        this.prune(execution.facts);
      }
    }
  }

  private settleCaptures(): void {
    try { this.reconcile(false, true); } finally { this.releaseSavedCaptures(); }
  }

  private reconcile(reobserve = false, settling = false): void {
    this.branchSources = undefined;
    if (this.requested() === "flat") this.activityRevision++;
    if (reobserve) this.history = undefined;
    if (!this.active || !this.context || this.bindings.size === 0) return;
    const sources = this.parentSources();
    const ids = new Set<string>();
    for (const binding of this.bindings.values()) ids.add(binding.parent.toolCallId);
    const mounted = this.readMounted(ids);
    if (!mounted) return;

    const settled: CodemodeParent[] = [];
    for (const binding of this.bindings.values()) {
      const id = binding.parent.toolCallId;
      const updated = reobserve || this.dirtyParents.has(id);
      const prepare = settling && this.dirtyParents.has(id);
      if (updated && this.requested() === "flat") binding.recheckActivity(reobserve);
      if (!binding.native) {
        const expanded = this.pendingSaved.get(binding);
        this.pendingSaved.delete(binding);
        const source = binding.observeSaved(mounted, updated, expanded);
        if (source && prepare) settled.push(binding);
        continue;
      }

      if (!sources) continue;
      const result = sources.get(id);
      const source = mounted.get(id) === binding.parent && result?.message.toolName === "codemode" ? result : undefined;
      binding.reconcile(source, updated);
      if (source && prepare) settled.push(binding);
    }
    this.dirtyParents.clear();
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

  currentParameters(): ReadonlyMap<string, unknown> {
    if (!this.active) return new Map();

    const parameters = new Map<string, unknown>();
    try {
      for (const tool of this.pi.getAllTools()) if (!parameters.has(tool.name)) parameters.set(tool.name, tool.parameters);
      return parameters;
    } catch { return new Map(); }
  }

  historicalParameters(parent: NativeToolComponent, source: object): ReadonlyMap<string, unknown> {
    try {
      const manager = this.mode()?.sessionManager;
      if (!manager || typeof Pi.buildSessionProjection !== "function") return new Map();
      const leaf = manager.getLeafId(), session = manager.getSessionId();
      if (this.history?.manager !== manager || this.history.leaf !== leaf || this.history.session !== session || !this.history.sources.has(source)) {
        const branch = manager.getBranch(), sources = new WeakMap<object, HistoricalDeclaration>();
        let parameters = new Map<string, unknown>(), dirty = true, conflicts = new Set<string>();
        let calls = new Map<string, {name: string; parameters: ReadonlyMap<string, unknown>; result?: object} | undefined>();

        for (const [position, entry] of branch.entries()) {
          if (entry.type !== "message") {
            if (entry.type === "compaction" || entry.type === "context_edit") dirty = true;
            continue;
          }
          const message: unknown = entry.message;
          if (!isRecord(message)) continue;
          if (message.role === "system") {
            for (const delta of [message.toolsRemoved, message.toolsAdded]) if (Array.isArray(delta)) {
              dirty = true;
              for (const tool of delta) if (isRecord(tool) && typeof tool.name === "string") conflicts.add(tool.name);
            }
          } else if (message.role === "assistant" && Array.isArray(message.content)) {
            if (dirty) {
              parameters = new Map();
              for (const value of Pi.buildSessionProjection(branch.slice(0, position)).messages) {
                const declaration: unknown = value;
                if (!isRecord(declaration) || declaration.role !== "system") continue;
                if (Array.isArray(declaration.toolsRemoved)) for (const tool of declaration.toolsRemoved) if (isRecord(tool) && typeof tool.name === "string") parameters.delete(tool.name);
                if (Array.isArray(declaration.toolsAdded)) for (const tool of declaration.toolsAdded) if (isRecord(tool) && typeof tool.name === "string") parameters.set(tool.name, tool.parameters);
              }
              dirty = false;
            }
            calls = new Map(); conflicts = new Set();
            for (const part of message.content) {
              if (!isRecord(part) || part.type !== "toolCall" || typeof part.id !== "string" || typeof part.name !== "string") continue;
              calls.set(part.id, calls.has(part.id) ? undefined : {name: part.name, parameters});
            }
          } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
            const call = calls.get(message.toolCallId);
            if (!call || call.name !== message.toolName) continue;
            if (call.result) { sources.delete(call.result); calls.set(message.toolCallId, undefined); continue; }
            call.result = message;
            const applicable = conflicts.size ? new Map([...call.parameters].filter(([name]) => !conflicts.has(name))) : call.parameters;
            sources.set(message, {id: message.toolCallId, name: call.name, parameters: applicable});
          }
        }
        this.history = {manager, session, leaf, sources};
      }
      const declaration = this.history?.sources.get(source);
      return declaration?.id === parent.toolCallId && declaration.name === parent.toolName ? declaration.parameters : new Map();
    } catch { return new Map(); }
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
      if (!native && codeRequest(parent.args) === undefined && !hasSavedCodeResult(parent.result)) return undefined;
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
          codeRequest(binding.parent.args) !== saved.code) return;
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

  adoptSaved(binding: CodemodeParent, source: SavedAssociation, saved: SavedInvocationRead | undefined): CodemodeFacts {
    const matched = this.matchingSavedCapture(binding, source);
    const facts = saved && matched ? matched.facts : new CodemodeFacts(binding.parent.toolCallId);
    if (matched && facts !== matched.facts) {
      const activity = this.activityCaptures.get(matched.facts);
      if (activity) {
        this.activityCaptures.delete(matched.facts);
        this.activityCaptures.set(facts, activity);
      }
    }
    if (!saved) return facts;
    const budget = {bytes: RETAINED_CHILD_BYTES};
    facts.sealSaved(saved.snapshot, (record, invocation) => {
      if (!matched) return false;
      const delivery = saved.deliveredChildren.get(record);
      const start = this.payloads.get(invocation.request), end = this.payloads.get(invocation.terminal);
      if (!delivery || start?.owner !== facts || end?.owner !== facts ||
          start.payload.kind !== "request" || end.payload.kind !== "terminal" || !isRecord(end.payload.result) ||
          end.payload.isError !== (record.status === "error")) return false;

      const attempt = { bytes: budget.bytes };
      const args = delivery.args === undefined ? start.payload.args : retainJson(delivery.args, attempt);
      if (!isDeepStrictEqual(args, start.payload.args)) return false;
      const result = retainJson(delivery.result, attempt), observed = end.payload.result;
      const rendererResult = {content: observed.content, ...(observed.details === undefined ? {} : {details: observed.details})};
      if (!isDeepStrictEqual(result, rendererResult)) return false;
      budget.bytes = attempt.bytes;
      return true;
    });
    this.prune(facts);
    return facts;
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
    this.outputObserver?.dispose(); this.outputObserver = undefined; this.outputs = new WeakMap(); this.history = undefined;
    for (const binding of this.bindings.values()) { binding.clearPresentation(); binding.facts.dispose(); }
    this.bindings.clear(); this.executions.clear(); this.payloads.clear(); this.completed.clear(); this.dirtyParents.clear();
    this.activityCalls.clear(); this.awaitingActivity.clear();
    this.pendingSaved.clear(); this.mountSource = undefined;
    this.branchSources = undefined; this.mountedParents = new Map();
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
  private sourceEntry: string | undefined;
  private liveOwner = false;
  private savedSource: SavedAssociation | undefined;
  private activityView?: {entry: ParentSource; delivery: TerminalDelivery; nested: unknown;
    publication: CodeActivityPublication | undefined; members: ReadonlySet<CodeActivityRow | CodeActivityScript>};
  private summaryValue: { readonly phase: ToolPhase; readonly revision: number; readonly value: CodeInvocationSummary } | undefined;
  readonly native: boolean;
  constructor(readonly runtime: CodemodeRuntime, readonly parent: NativeToolComponent, public facts: CodemodeFacts) {
    this.native = parent.toolName === "codemode";
    const parameters = this.native ? runtime.parameters(parent.toolName) : undefined;
    this.codeSchema = isRecord(parameters) && isRecord(parameters.properties) &&
      isRecord(parameters.properties.code) && parameters.properties.code.type === "string";
  }
  clearPresentation(): void {
    this.displayOutput = undefined; this.historyRequests = undefined; this.liveParameters = undefined; this.observedSource = undefined;
    this.sourceEntry = undefined; this.savedSource = undefined;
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

    this.clearPresentation(); this.facts.dispose(); this.runtime.prune(this.facts);

    this.facts = facts; this.liveOwner = liveOwner; this.savedSource = savedSource;
    this.observedSource = savedSource?.entry.message;
    this.changed(initialExpansion);
  }
  observeSaved(mounted: MountedCodeParents, reobserve = false, initialExpansion?: boolean): SavedAssociation | undefined {
    const source = this.runtime.savedSource(this, this.savedSource, mounted);
    if (!reobserve && source?.entry.id === this.savedSource?.entry.id && source?.entry.message === this.savedSource?.entry.message &&
        source?.cardResult === this.savedSource?.cardResult) return source;
    if (!source && !this.savedSource) return undefined;
    let saved;
    try { saved = source && readSavedCodeInvocation(source.entry.message); }
    catch { /* An unreadable result keeps its original renderer. */ }
    const facts = source ? this.runtime.adoptSaved(this, source, saved) : new CodemodeFacts(this.parent.toolCallId);
    if (facts === this.facts) {
      this.savedSource = source; this.observedSource = source?.entry.message; this.changed(initialExpansion);
    } else this.replaceFacts(facts, false, source, initialExpansion);
    return source;
  }

  observe(): void {
    if (!this.native) { this.runtime.refreshSavedOnPublication(this); return; }

    const partial = this.parent.isPartial;
    if (!this.facts.final || !partial) {
      this.observedSource = this.parent.result; this.historyRequests = undefined;
    }
    const output = partial ? undefined : this.runtime.takeOutput(this.facts);
    if (!partial && this.liveOwner && !this.runtime.hasCurrentNativeMount(this.parent)) {
      this.liveOwner = false;
      this.facts.discardExecutionEvidence();
    }

    if (hasSavedCodeResult(this.parent.result)) this.facts.dispose();
    else this.facts.observe(this.parent.result, partial, this.liveOwner ? output : undefined);
    this.runtime.prune(this.facts); this.changed();
  }
  reconcile(source: {id: string; message: unknown} | undefined, reobserve: boolean): void {
    if (!source || (this.sourceEntry !== undefined && this.sourceEntry !== source.id)) {
      if (this.sourceEntry !== undefined) {
        this.clearPresentation(); this.facts.dispose(); this.runtime.prune(this.facts); this.changed();
      }
      return;
    }
    if (this.facts.faulted || (!this.sourceEntry && !this.liveOwner && this.observedSource !== source.message)) return;
    if (this.sourceEntry === source.id && this.observedSource === source.message && !reobserve) return;
    this.sourceEntry = source.id;
    try { this.parent.updateResult(source.message, false); }
    catch { this.facts.dispose(); this.runtime.prune(this.facts); this.changed(); }
  }
  source(): Component | undefined {
    const value: unknown = Reflect.get(this.parent, "callRendererComponent");
    return renderable(value) ? value : undefined;
  }
  summary(phase: ToolPhase): CodeInvocationSummary | undefined {
    const facts = this.facts;
    if (this.native) {
      if (codeRequest(this.parent.args) === undefined || hasSavedCodeResult(this.parent.result)) return undefined;
    } else if (!facts.available) return undefined;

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
        incomplete: facts.incomplete, cell: facts.outcome?.cell},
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
      this.historyRequests = {source, calls, parameters: this.runtime.historicalParameters(this.parent, source)};
    }
    const stored = record.id && record.id !== `${this.parent.toolCallId}/?` ? this.historyRequests.calls.get(record.id) : undefined;
    const parameters = this.historyRequests.parameters.get(record.name);
    if (record.id && this.historyRequests.calls.has(record.id) && !stored) return {request: undefined, parameters};
    if (stored && stored.name !== record.name) return {request: undefined, parameters};
    if (stored?.name === record.name && stored.supplied) return {request: stored.request, parameters};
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
    return Boolean(this.runtime.mode() && (!this.native || this.codeSchema) && codeRequest(this.parent.args) !== undefined && this.source());
  }
  get isCodeInvocation(): boolean {
    const parent = this.parent;
    return (this.native && this.codeSchema && codeRequest(parent.args) !== undefined) ||
      (!parent.isPartial && hasSavedCodeResult(parent.result));
  }

  recheckActivity(branchChanged: boolean): void {
    // Pi may edit the current message in place at a branch or compaction boundary.
    delete this.activityView;
    if (branchChanged) this.runtime.revokeActivity(this.facts);
  }

  activityPublication(): CodeActivityPublication | undefined {
    const source = this.supported() && !this.facts.faulted ? this.runtime.activitySource(this) : undefined;
    if (!source) { delete this.activityView; return undefined; }
    if (this.matchesActivitySource(source)) return this.activityView?.publication;

    const activity = this.runtime.readActivity(this, source);
    const publication = activity && {entryId: source.id, ...activity};
    const {content, details, isError, nestedCalls} = source.message;
    this.activityView = {entry: source, delivery: {content, details, isError: isError === true},
      nested: nestedCalls, publication, members: new Set<CodeActivityRow | CodeActivityScript>(activity && [...activity.rows, ...activity.scripts])};
    return publication;
  }

  private matchesActivitySource(current: ParentSource | undefined): boolean {
    const view = this.activityView;
    return current !== undefined && view !== undefined && current.id === view.entry.id &&
      current.message === view.entry.message && sharesDelivery(current.message, view.delivery) &&
      current.message.nestedCalls === view.nested;
  }

  private ownsActivity(row: CodeActivityRow | CodeActivityScript): boolean {
    return this.matchesActivitySource(this.runtime.activitySource(this)) && this.activityView?.members.has(row) === true;
  }

  ownsPublication(publication: CodeActivityPublication): boolean {
    return this.activityView?.publication === publication && this.matchesActivitySource(this.runtime.activitySource(this));
  }

  activitySummarySource(row: CodeActivityRow): ActivitySummarySource {
    if (row.input) return this.liveSummarySource(row.input);

    const source = this.activityView?.entry.message;
    const parameters = source && this.runtime.historicalParameters(this.parent, source).get(row.record.name);
    return {request: recordedRequest(row.args), parameters};
  }

  createBody(input: MatchedTerminal | TextBodyEvidence, expanded: boolean, controls: ToolBodyControls & {
    readonly preview: SavedActivityPreview | undefined;
  }): CompletedBody {
    const mode = this.runtime.mode();
    if (!mode) throw new Error("Codemode host unavailable");
    const facts = this.facts;
    const owns = (evidence: MatchedTerminal | TextBodyEvidence) => this.facts === facts && ("request" in evidence ? facts.owns(evidence)
      : "kind" in evidence && evidence.kind === "saved-preview" ? facts.ownsPreview(evidence) : facts.ownsOutput(evidence));
    const owned = () => owns(input);
    if (!owned())
      throw new Error("Completed display evidence unavailable");
    if ("request" in input || ("kind" in input && input.kind === "saved-preview")) {
      const matched = "request" in input ? input : undefined;
      const preview = "request" in input ? controls.preview : input;
      return this.recoverBody(mode, () => matched && this.runtime.input(matched), () => preview && owns(preview) ? preview : undefined,
        owned, expanded, controls);
    }

    return this.createTextBody(this.textBodyResult(input), owned, expanded, controls);
  }

  createActivityBody(row: CodeActivityRow | CodeActivityScript, expanded: boolean, controls: ToolBodyControls): CompletedBody {
    const mode = this.runtime.mode(), owned = () => this.ownsActivity(row);
    if (!mode || !owned()) throw new Error("Code activity no longer available");
    return this.recoverBody(mode, () => row.input, () => row.preview, owned, expanded, controls);
  }

  createActivityOutput(publication: CodeActivityPublication, controls: BodyControls,
    script: CodeActivityScript | undefined, showDetails: boolean): CompletedBody | undefined {
    const owned = () => this.ownsPublication(publication) && (script === undefined || this.ownsActivity(script));
    if (!owned()) return undefined;
    const output = script ? script.failure?.output
      : publication.output ?? (this.native ? scriptOutput(this.activityView?.entry.message) : undefined);
    // An exec receipt identifies the script status block. Native output may be combined.
    const content = output ? (!showDetails && output.leadingInformationBlocks
      ? output.content.slice(0, 1) : formattedOutput(output)?.get(output) ?? output.content)
      : showDetails ? script?.preview?.content : undefined;
    const error = script?.failure?.error;
    const visible = content?.length ? content : error ? [{type: "text", text: error}] : undefined;
    if (!visible) return undefined;
    const path = output?.fullOutputPath;
    return this.createTextBody({content: visible, details: path === undefined ? {} : {fullOutputPath: path},
      isError: script ? script.failure !== undefined : publication.outcome.isError},
      owned, true, controls);
  }

  private createTextBody(result: CardResult, owned: () => boolean, expanded: boolean, controls: BodyControls): CompletedBody {
    let active = true, suspended = false;
    const body = this.mountBody({kind: "text", result}, {...controls,
      active: () => active && !suspended && owned(), expanded, appearance: this.runtime.appearance(),
    });
    return Object.assign(body, {
      suspend(value: boolean) { suspended = value; },
      dispose() { active = false; suspended = true; },
    });
  }

  private recoverBody(mode: Mode, input: () => CompletedInput | undefined, preview: () => SavedActivityPreview | undefined,
    owned: () => boolean, expanded: boolean, controls: ToolBodyControls): CompletedBody {
    const mounts: ActivityBodyMount[] = [];
    const tool = input();
    const saved = preview();
    const request = controls.savedRequestFallback ? saved?.retainedRequest : undefined;
    const name = tool?.name ?? request?.name;
    let selected: ToolRenderers | undefined, selectionFailed = false;
    if (name) {
      try { selected = mode.getRegisteredToolDefinition(name); }
      catch { selectionFailed = true; }
    }

    if (tool) {
      const mountTool = (attempt: BodyAttempt, definition: ToolRenderers | undefined) => {
        const current = input();
        if (current) return this.mountBody({kind: "tool", input: current, definition, inlineOutput: controls.inlineOutput},
          {...attempt, setExpanded: controls.setExpanded});
        return undefined;
      };
      if (selected) {
        const definition = selected;
        mounts.push(attempt => mountTool(attempt, observedRenderers(definition, attempt)));
      }
      mounts.push(attempt => mountTool(attempt, undefined));
    }

    if (saved) {
      const mountSaved = (attempt: BodyAttempt, source: NativeBodySource) => preview() === saved
        ? this.mountBody(source, {...attempt, active: () => attempt.active() && preview() === saved,
          setExpanded: controls.setExpanded})
        : undefined;
      const renderCall = selected?.renderCall, renderShell = selected?.renderShell;
      if (request && renderCall) mounts.push(attempt => {
        const args = retainJson(request.args, {bytes: RETAINED_CHILD_BYTES});
        if (!isRecord(args)) return undefined;

        // The call renderer gets the recorded arguments. Pi displays the saved reply
        // as text/media; it is not passed to the tool's result renderer.
        const result = {...this.textBodyResult(saved), isError: request.isError, durationMs: request.durationMs};
        return mountSaved(attempt, {kind: "retained-request", request: {...request, args}, result,
          definition: {renderCall: watchRenderer(renderCall, attempt), ...(renderShell === undefined ? {} : {renderShell})},
          inlineOutput: controls.inlineOutput});
      });
      mounts.push(attempt => {
        const fallback = controls.savedRequestFallback?.();
        if (!saved.content.length && !fallback) return undefined;
        return mountSaved(attempt, {kind: "text", result: this.textBodyResult(saved),
          ...(fallback ? {renderRequest: () => fallback} : {})});
      });
    }

    return recoverActivityBody({mounts, owned, expanded, appearance: this.runtime.appearance(), selectionFailed,
      status: controls.status, invalidate: controls.invalidate});
  }

  private mountBody(source: NativeBodySource, options: BodyMountOptions): MountedBody {
    const tool = source.kind === "tool" ? source.input : source.kind === "retained-request" ? source.request : undefined;
    const outputName = "pi-transcript-ui:codemode-output";
    const definition = source.kind === "text" ? { renderCall: () => source.renderRequest?.() ?? new Text("", 0, 0) }
      : source.definition;
    const Constructor = this.parent.constructor as unknown as BodyConstructor;
    const notify = () => { if (options.active()) options.invalidate(); };
    const host = new Constructor(tool?.name ?? outputName, tool?.id ?? this.parent.toolCallId, tool ? tool.args : {},
      options.appearance, definition, { requestRender: notify }, this.parent.cwd);
    if (source.kind === "text") {
      const nativeFrame = host.children[1] as Box | undefined;
      if (!nativeFrame || !Array.isArray(nativeFrame.children) || typeof nativeFrame.setPaddingX !== "function")
        throw new Error("Native output frame unavailable");

      const displayFrame = new Box(0, 0), updateDisplay = host.updateDisplay.bind(host);
      host.children[1] = displayFrame;
      host.updateDisplay = () => {
        updateDisplay();
        const outputPad: unknown = Reflect.get(host, "outputPad");
        if (typeof outputPad !== "number") throw new Error("Native output padding unavailable");

        displayFrame.children = nativeFrame.children;
        displayFrame.setPaddingX(outputPad);
      };
    }
    const nativeInvalidate = host.invalidate.bind(host), nativeExpanded = host.setExpanded.bind(host);
    host.invalidate = () => {
      if (!options.active()) return;
      try { nativeInvalidate(); }
      catch (error) {
        if (!options.fail) throw error;
        options.fail(); return;
      }
      notify();
    };
    const result = source.kind === "tool" ? source.input.result : source.result;
    if (options.active()) host.updateResult(result, false);
    if (options.active()) nativeExpanded(options.expanded);
    host.setExpanded = value => { if (options.active()) options.setExpanded(value); };
    const body = inlineNativeToolBody(host, {
      get children() { return host.children; }, render: width => host.render(width),
      handleMouse: event => host.handleMouse?.(event), invalidate: () => host.invalidate(),
    }, source.kind === "text" ? undefined : source.inlineOutput);
    return {
      get children() { return options.active() ? body.children : []; }, render: width => options.active() ? body.render(width) : [],
      handleMouse: event => options.active() ? body.handleMouse?.(event) : { handled: true },
      invalidate: () => body.invalidate(), setExpanded: value => { if (options.active()) nativeExpanded(value); },
      appearance(value) {
        if (options.active() && Reflect.get(host, "showImages") !== value.showImages) host.setShowImages(value.showImages);
        if (options.active() && Reflect.get(host, "imageWidthCells") !== value.imageWidthCells) host.setImageWidthCells(value.imageWidthCells);
        if (options.active() && Reflect.get(host, "outputPad") !== value.outputPad) host.setOutputPad(value.outputPad);
      },
    };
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
