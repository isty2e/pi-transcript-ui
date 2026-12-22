import { CallBatch } from "../transcript/observation.ts";
import * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../intent.ts";
import { declarationsFor, parametersAt } from "../tool-declarations.ts";
import type { CodeLayout } from "../settings.ts";
import { isTool, nativeCall, type NativeToolAppearance as Appearance, type NativeToolComponent } from "../transcript/native-tool.ts";
import { CodemodeFacts, evidenceHandle, compareDelivery, childScope, memberLost, sameMember, activityMetadata, readDelivery, readParent, terminalDelivery,
  type EvidenceCheck, type TerminalDelivery, type ActivityRecord, type ActivityMetadata, type ChildScope, type EvidenceHandle, type MatchedTerminal,
  type PreviewContent, type RetainedChildRequest, type SavedActivityPreview, type ScriptOutput } from "./model.ts";
import { CodeBranchIndex, NO_DECLARATIONS, type CodeBranch, type ParentSource } from "./branch-index.ts";
import { argumentPreview } from "./argument-preview.ts";
import { fixedScript } from "../schema-capability.ts";
import { CallIngress, SubmittedRequest, executionReply, type ReportedResult, type SummaryRequest, type ToolSummary } from "../tool-summary.ts";
import { CodemodeOutputObserver } from "./output-observer.ts";
import { formattedOutput } from "./output-format.ts";
import { outputPartContent, type OutputPart, type OutputWitness } from "./output.ts";
import type { BodyStep, CompletedBody, CompletedInput } from "./activity-body.ts";
import { NativeCodeBodies, type BodyControls, type ToolBodyControls } from "./native-body.ts";
import { checkRequest, requestDeleted, savedPermission, recordedArguments, recordedAt, readRecordedInventory, unaddressedRequest,
  invocationKey, readInvocationKey, hasSavedCodeResult, isContinuation, matchesCell, scriptReceipt, savedOutput,
  type SavedProof, type RecordedActivity } from "./saved-invocation.ts";
import { captureReport, childSummary, continuationCaption, hasNewOutput, summarizeActivity, type CodeInvocationSummary } from "./summary.ts";
import type { ToolPhase } from "../tool-phase.ts";
import { ChildRetention, copyNative, inspectChildResult } from "./retained-json.ts";
import { CodeActivityCapture, childStart, MAX_RECORDED_ACTIVITY, nativePermission, rememberArguments, readNestedCalls, directSlot, recheckDirect,
  recheckNativeRequest, projectActivity, readSavedActivity, incompleteChildren, inspectSavedRoot, recheckSavedPath,
  type ChildStart, type NativeHandoff, type NativeRecorder, type SavedInspection,
  type DeliveryAddress, type LostMember, type ActivityRevision, type CodeActivity, type CodeActivityScript, type SavedActivity } from "./activity.ts";

const supportsDeclarations = typeof Pi.buildSessionProjection === "function";

interface Mode {
  getRegisteredToolDefinition(name: string): ToolRenderers | undefined;
  ui: { requestRender(): void };
  sessionManager: ExtensionContext["sessionManager"];
  session: { getToolDefinition(name: string): unknown };
  settingsManager: { getShowImages(): boolean; getImageWidthCells(): number };
  outputPad: number;
  toolOutputExpanded: boolean;
}
type Payload =
  | { kind: "request"; start: ChildStart; args: unknown; cwd: string | undefined; parameters: unknown }
  | { kind: "terminal"; id: string; report: ReportedResult; result: unknown; genericOnly?: boolean; isError: boolean; durationMs: number | undefined };
type CardResult = NonNullable<NativeToolComponent["result"]>;
interface SavedExecution {
  readonly name: string;
  readonly parameters: unknown;
  readonly code: string;
  readonly retention: ChildRetention<EvidenceHandle>;
  seen: number;
  linked?: boolean;
  publication?: Readonly<{message: object; cardResult: CardResult}>;
}
interface Execution {
  facts: CodemodeFacts;
  eligible: boolean;
  closed: boolean;
  admitted: boolean;
  owner?: CodemodeParent;
  terminal?: TerminalDelivery;
  readonly saved?: SavedExecution;
}
type PatchSource =
  | {readonly kind: "live"; readonly ordinal: number | undefined}
  | {readonly kind: "recorded"; readonly ordinal: number}
  | {readonly kind: "preview"; readonly ordinal: number | undefined};

interface ChildSummary {
  readonly summary: ToolSummary;
  readonly patch?: PatchSource;
}

export interface ChildPresentation extends ChildSummary {
  readonly key: symbol;
  readonly withExecution: boolean;
  readonly id: string | undefined;
  readonly record: ActivityRecord;
  readonly body: symbol | undefined;
  readonly suspended?: boolean;
  readonly providerFailure?: string;
  readonly linkedImages: boolean;
}
export interface PromotedChild extends ChildPresentation {
  readonly id: string;
  readonly groupingBoundary: boolean;
}
export interface ScriptPresentation {
  readonly id: string;
  readonly name: string;
  readonly after: string;
  readonly callPath: readonly number[];
  readonly body: symbol | undefined;
  readonly failure: CodeActivityScript["failure"];
}
export interface ActivityPresentation {
  readonly rows: readonly PromotedChild[];
  readonly scripts: readonly ScriptPresentation[];
  readonly disclosures: CodeActivity["disclosures"];
  readonly outcome: CodeActivity["outcome"];
  readonly output: ScriptOutput | undefined;
}
interface ChildRecording {
  readonly nested: unknown;
  readonly canPromote: boolean;
  readonly inventory: ReturnType<typeof readRecordedInventory>;
  readonly delivery: EvidenceCheck;
}
const rootScope: ChildScope = {request: "match", linked: true};

interface BodyOption {
  readonly rendererName: string | undefined;
  readonly token: symbol;
  readonly input: CompletedInput | undefined;
  readonly matched: MatchedTerminal | undefined;
  readonly failedRequest?: RetainedChildRequest;
  readonly preview: PreviewContent | undefined;
  readonly address: DeliveryAddress | undefined;
  readonly direct: ActivityRecord | undefined;
}
interface Publication {
  readonly children: readonly ChildPresentation[] | undefined;
  readonly activity: ActivityPresentation | undefined;
  readonly outcome: CodemodeFacts["outcome"];
  readonly output: CodemodeFacts["output"];
  readonly incomplete: boolean;
  readonly final: boolean;
  readonly hasChildToolActivity: boolean;
  readonly available: boolean;
  readonly continuation: boolean;
  readonly stopRequested: boolean;
}
type MountedCodeParents = ReadonlyMap<string, NativeToolComponent | null>;
interface CodeMounts {
  readonly all: MountedCodeParents;
  readonly native: MountedCodeParents;
}
type ReadMountedCodeParents = (ids: ReadonlySet<string>,
  collect: (parents: readonly NativeToolComponent[]) => CodeMounts | undefined) => CodeMounts | undefined;

function nativeLiveCandidate(parent: NativeToolComponent): boolean {
  return parent.toolName === "codemode" && parent.isPartial;
}

interface SavedAssociation {
  readonly entry: ParentSource;
  readonly cardResult: CardResult;
}

function matchesPublication(publication: NonNullable<SavedExecution["publication"]>, source: SavedAssociation): boolean {
  return publication.message === source.entry.message && publication.cardResult === source.cardResult;
}

function genericContent(data: Record<string, unknown>) {
  try {
    const content = Object.getOwnPropertyDescriptor(data, "content");
    return content && "value" in content && Array.isArray(content.value) ? copyNative({content: content.value}) : undefined;
  } catch { return undefined; }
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
  private readonly executions = new Map<string, Execution>();
  private readonly activityCaptures = new WeakMap<CodemodeFacts, CodeActivityCapture>();
  private readonly activityCalls = new Map<string, CodeActivityCapture>();
  private readonly awaitingActivity = new Map<string, CodemodeParent>();
  private sharedReads = 0;
  get observingMounts(): boolean { return this.sharedReads > 0; }
  private readonly bindings = new Map<NativeToolComponent, CodemodeParent>();
  private readonly dirtyParents = new Map<string, symbol>();
  private mountSource: ReadMountedCodeParents | undefined;
  private readonly branchIndex = new CodeBranchIndex();
  private payloads = new WeakMap<EvidenceHandle, { owner: CodemodeFacts; payload: Payload }>();
  private outputs = new WeakMap<CodemodeFacts, {execution: Execution; witness: OutputWitness}>();
  private outputObserver: CodemodeOutputObserver | undefined;

  constructor(private readonly pi: ExtensionAPI, readonly requested: () => CodeLayout) {
    pi.on("tool_execution_start", (event, context) => {
      if (!this.active) return;
      if (event.parentToolCallId) {
        const activity = this.activityCalls.get(event.parentToolCallId);
        const execution = this.childExecution(event.parentToolCallId);
        if (!activity && !execution) return;
        const parameters = this.parameters(event.toolName);
        const received = event.args;
        const eligible = execution?.eligible && !execution.closed && (this.requested() !== "native" || execution.admitted);
        if (eligible && execution.saved && ++execution.saved.seen > MAX_RECORDED_ACTIVITY) {
          this.discardCapture(execution);
          return;
        }
        let start: ChildStart | undefined;
        let args: unknown;
        if (eligible) {
          const handle = evidenceHandle();
          if (execution.facts.start(event.toolCallId, event.toolName, handle, event.parentToolCallId)) {
            args = execution.saved ? execution.saved.retention.request(received) : copyNative(received);
            if (!execution.saved || args) {
              start = childStart(event.toolName, args ?? received, context.cwd, parameters);
              this.payloads.set(handle, {owner: execution.facts, payload: {kind: "request", start, args, cwd: context.cwd, parameters}});
            }
          }
        }
        if (activity) {
          if (activity.start(event.parentToolCallId, event.toolCallId, event.toolName, execution ? args : received, context.cwd, parameters, start))
            this.claimActivityCall(event.toolCallId, activity);
          else this.releaseActivityCalls(activity);
        }
        if (eligible) this.changed(execution.facts);
        return;
      }
      const prior = this.executions.get(event.toolCallId);
      if (prior) { this.discardCapture(prior); return; }
      const native = event.toolName === "codemode";
      const parameters = this.scriptParameters(event.toolName, event.args);
      const code = invocationKey(event.args, parameters);
      if (!native && code === undefined) return;
      const execution: Execution = { facts: new CodemodeFacts(event.toolCallId, handle => this.payloads.delete(handle)),
        closed: false, admitted: false,
        eligible: !this.completed.has(event.toolCallId),
        ...(!native && code !== undefined ? {saved: {name: event.toolName, code, parameters, seen: 0,
          retention: new ChildRetention<EvidenceHandle>(handle => {
            const held = this.payloads.get(handle);
            if (held?.payload.kind === "terminal") held.owner.withdrawTerminal(held.payload.id);
          })}} : {}) };
      this.executions.set(event.toolCallId, execution);
      const layout = this.requested();
      if (execution.eligible && (layout === "flat" || (native && layout === "items"))) {
        const {facts} = execution;
        const nativeChild = (record: ActivityRecord) => this.matchedInput(facts.matchedChild(record));
        const capture = native ? new CodeActivityCapture(event.toolCallId, nativeChild, id => facts.withdrawChild(id))
          : new CodeActivityCapture(event.toolCallId);
        this.claimActivityCall(event.toolCallId, capture, facts);
      }
      this.bindMountedExecution(event.toolCallId, execution);
    });
    pi.on("tool_execution_end", event => {
      if (!this.active) return;
      if (event.parentToolCallId) {
        const activity = this.activityCalls.get(event.toolCallId);
        const source = event.result;
        const execution = this.childExecution(event.parentToolCallId);
        const request = execution?.eligible && !execution.closed
          ? execution.facts.pendingRequest(event.toolCallId, event.toolName) : undefined;
        const start = request && this.payloads.get(request)?.payload;
        const nativeResult = start?.kind === "request" && !execution?.saved ? copyNative(source) : undefined;
        if (activity) {
          activity.end(event.parentToolCallId, event.toolCallId, event.toolName, source, event.isError, nativeResult);
          this.activityCalls.delete(event.toolCallId);
        }
        if (!execution || !start || start.kind !== "request") return;
        const handle = evidenceHandle();
        const result = execution.saved ? execution.saved.retention.result(handle, source) : nativeResult;
        const script = !!execution.saved && hasSavedCodeResult(result ?? inspectChildResult(source));
        const terminal = !execution.saved || result ? handle : undefined;
        if (execution.facts.end(event.toolCallId, event.toolName, terminal, event.parentToolCallId, event.isError, script)) {
          const {isError, durationMs} = event;
          if (!execution.saved || result) {
            const data = result ?? (isRecord(source) ? source : undefined);
            const report = captureReport(event.toolName, executionReply(data, isError, durationMs), start.start.submission.replies);
            // Pi's generic display needs only content; never offer a partial result to a selected renderer.
            const generic = !result && data ? genericContent(data) : undefined;
            this.payloads.set(handle, {owner: execution.facts, payload: {kind: "terminal", id: event.toolCallId, report, result: result ?? generic,
              genericOnly: !result, isError, durationMs}});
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
        execution.closed = true; execution.facts.closeCapture();
        const delivery = activity ? activity.finish(event.result, event.isError) : terminalDelivery(event.result, event.isError);
        if (delivery && event.toolName === (execution.saved?.name ?? "codemode")) execution.terminal = delivery;
        if (activity) {
          this.releaseActivityCalls(activity);
          if (execution.owner) this.awaitingActivity.set(event.toolCallId, execution.owner);
        }
        if (execution.saved) return;
        this.executions.delete(event.toolCallId);
        if (execution.owner) this.dirtyParents.set(event.toolCallId, Symbol());
        if (execution.owner && !execution.owner.parent.isPartial && this.peekOutput(execution.facts))
          execution.owner.executionChanged();
        if (execution.eligible && execution.owner?.facts !== execution.facts) {
          this.revokeActivity(execution.facts); execution.facts.dispose(); this.pruneOutput(execution.facts);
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
        if (capture && mounted?.all.get(id) === card && card.toolName === message.toolName && !card.isPartial &&
            isRecord(message) && card.result) capture.publish(message);
        else this.revokeActivity(activityOwner.facts);
      }
      const execution = this.executions.get(id);
      const saved = execution?.saved, finished = execution?.terminal;
      const binding = execution?.owner;
      if (!execution || !saved || !finished || !binding) return;
      const {parent} = binding, cardResult = parent.result;
      if (parent.isPartial || !cardResult || parent.toolCallId !== id || parent.toolName !== saved.name ||
          message.toolName !== saved.name || invocationKey(parent.args, saved.parameters) !== saved.code ||
          !finished.matches(message) || !finished.matches(cardResult)) return;

      const mounted = this.readMounted(new Set([id]));
      if (!mounted || !this.matchesMount(binding, mounted.all)) return;

      // Pi saves this message object after applying any message_end replacement.
      if (saved.publication && saved.publication.message !== message) this.discardCapture(execution);
      else saved.publication = {message, cardResult};
    });
    pi.on("message_end", event => {
      const message = event.message;
      if (this.active && this.bindings.size && message.role === "toolResult") this.dirtyParents.set(message.toolCallId, Symbol());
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

  private releaseActivityCalls(capture: CodeActivityCapture): void {
    for (const [id, activity] of this.activityCalls) if (activity === capture) this.activityCalls.delete(id);
  }

  ownsLocal(facts: CodemodeFacts, input: CompletedInput): boolean {
    return this.activityCaptures.get(facts)?.ownsLocal(input) === true;
  }

  nativeTerminal(facts: CodemodeFacts) {
    return this.activityCaptures.get(facts)?.terminal;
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

  retireChildren(owner: CodemodeFacts, lost: LostMember) {
    this.activityCaptures.get(owner)?.retire(lost);
  }

  withdrawRequest(owner: CodemodeFacts, id: string) {
    owner.withdrawChild(id);
    this.activityCaptures.get(owner)?.withdrawRequest(id);
  }

  checkNative(selection: CodemodeFacts, owner: CodemodeFacts,
    source: {read: CodeRead; recording: ChildRecording} | {replacement: NativeRecorder}): CodemodeFacts {
    const draft = "read" in source ? source : undefined;
    const recorder = "replacement" in source ? source.replacement
      : source.recording.nested === undefined ? "absent" : source.recording.inventory;
    const inventory = recorder === "absent" ? undefined : recorder;
    const membership = recorder === "absent" || inventory?.membershipKnown ? "known" : inventory ? "partial" : "unknown";
    const next = draft && selection === owner ? owner.draftList() : selection;
    for (const record of next.records ?? []) {
      const id = next.realId(record);
      if (!id) continue;
      const call = next.invocation(id, next.parentId, record.name);
      const request = call && this.payloads.get(call.request)?.payload;
      if (!call || request?.kind !== "request") continue;
      const row = inventory?.byId.get(id);
      // A replacement seen at handoff can prove omissions. Do not compare
      // new arguments, grant access or install a correction during delivery.
      if (!draft && row?.args) continue;
      const permission = nativePermission(record, row, request, call.isError, membership);
      if (draft && !draft.read.valid()) return next;
      if (permission.request === "withdrawn") this.withdrawRequest(owner, id);
      if (!draft) continue;
      const {batch} = draft.read;
      rememberArguments(request.start, row, permission.request, write => batch.stage(write));
      next.selectChild(id, permission);
    }
    if (draft) draft.read.batch.stage(() => owner.installChecks(next));
    return next;
  }

  reconcileActivity(binding: CodemodeParent, source: ParentSource, selection: CodemodeFacts, read: CodeRead,
    recording: ChildRecording, previous?: ActivityRevision["disclosures"], saved?: SavedActivity): ActivityRevision | undefined {
    // A stop request is an action even if the cell finished before it arrived.
    if (source.code?.startsWith("stop:")) return undefined;
    const {batch} = read;
    const {facts} = binding;
    const {nested, inventory, delivery} = recording;
    const capture = this.activityCaptures.get(facts);
    const savedChild = (record: ActivityRecord) => this.matchedInput(selection.matchedChild(record, facts), selection);

    const historical = this.declarations(source.parameters);
    const publication = capture?.publishedNative ? capture.checkPublication(source.message, nested, !!inventory, delivery) : undefined;
    if (publication === "withdrawn" && read.valid()) this.revokeActivity(facts);
    const witnesses = inventory && capture?.reconcileRequests(source.message, inventory, {
      selected: selection, current: read.valid,
      ...(publication ? {publication} : {}),
      ...(!saved ? {native: savedChild} : {}),
      stage: selection !== facts ? write => batch.stage(write) : undefined,
    });
    if (!recording.canPromote || publication === "unknown") return;
    return projectActivity(binding.parent.toolCallId, binding.native, source.message, {
      previous, saved, inventory, witnesses, selectedNative: selection,
      key: source.code, declarations: historical,
      savedChild: !binding.native && selection.final ? savedChild : undefined,
    });
  }

  observeCurrentMounts(read: ReadMountedCodeParents): () => void {
    this.mountSource = read;
    return () => { if (this.mountSource === read) this.mountSource = undefined; };
  }

  private collectMounts(parents: readonly NativeToolComponent[], valid: () => boolean, live = this.nativeCandidate): CodeMounts | undefined {
    const all = new Map<string, NativeToolComponent | null>();
    const native = new Map<string, NativeToolComponent | null>();
    for (const parent of parents) {
      if (!valid()) return;
      const id = parent.toolCallId;
      all.set(id, all.has(id) ? null : parent);
      if (live(parent)) native.set(id, native.has(id) ? null : parent);
    }
    return {all, native};
  }

  private readMounted(ids: ReadonlySet<string>, live = this.nativeCandidate): CodeMounts | undefined {
    return this.mountSource?.(ids, parents => this.collectMounts(parents, () => this.active, live));
  }

  // Conflict is a loss of evidence even when only a different label was requested
  // or its later observation fails. This pass must not publish or notify.
  private confirmMounts(mounts: CodeMounts | undefined) {
    if (!mounts) return;
    let duplicate = false;
    for (const [id, parent] of mounts.all) {
      if (parent !== null) continue;
      duplicate = true;
      const execution = this.executions.get(id);
      if (execution && (execution.saved || mounts.native.get(id) === null)) this.discardCapture(execution);
    }
    if (duplicate) for (const binding of this.bindings.values()) {
      if (mounts.all.get(binding.facts.parentId) === null) binding.resolveMountConflict(mounts.native);
    }
    return mounts;
  }

  private discardCapture(execution: Execution): void {
    const {owner, facts, saved} = execution;
    this.revokeActivity(facts);
    if (!execution.eligible && !owner && !saved?.publication) return;
    execution.eligible = false;
    delete execution.owner;
    if (saved) delete saved.publication;
    this.outputs.delete(facts);
    facts.discardExecutionEvidence();
    if (owner?.facts === facts) owner.revokeExecution();
  }

  discardNativeEvidence(facts: CodemodeFacts): void {
    const pending = this.executions.get(facts.parentId);
    const execution = pending?.facts === facts ? pending : this.outputs.get(facts)?.execution;
    if (execution) this.discardCapture(execution);
    else {
      this.revokeActivity(facts);
      facts.discardExecutionEvidence();
    }
  }

  matchesMount(binding: CodemodeParent, mounted: MountedCodeParents): boolean {
    const id = binding.facts.parentId, card = mounted.get(id);
    if (card === binding.parent) return true;
    const execution = this.executions.get(id);
    if (execution?.saved && (card === null || execution.owner === binding))
      this.discardCapture(execution);
    return false;
  }

  deliveryMessage(binding: CodemodeParent, source: ParentSource) {
    const manager = this.context?.sessionManager;
    if (!manager) return;
    const entry = typeof manager.getEntry === "function" ? manager.getEntry(source.id) : undefined;
    const message: unknown = typeof manager.getEntry !== "function" ? source.message : entry?.type === "message" ? entry.message : undefined;
    if (!isRecord(message) || message.role !== "toolResult" || message.toolCallId !== binding.facts.parentId ||
        message.toolName !== binding.parent.toolName || binding.parent.toolCallId !== message.toolCallId) return;
    return message;
  }

  localDelivery(binding: CodemodeParent, source: ParentSource, valid: () => boolean,
    message = this.deliveryMessage(binding, source)) {
    if (!message || message !== source.message || !matchesProgram(binding.parent, source)) return;
    const receipt = scriptReceipt(message, source.code);
    if (!valid()) return;
    if (receipt) return {message, receipt};
    if (receipt === null && binding.continuesSavedEntry(source)) binding.withdrawSaved();
  }

  // Cross-record previews and emitted images need a fresh enclosing observation.
  inspectUse(binding: CodemodeParent, source: ParentSource, valid: () => boolean) {
    const owner = binding.facts, id = owner.parentId;
    const branch = this.branch();
    const entry = branch?.parent(id);
    const current = () => valid() && binding.facts === owner && !!branch?.current();
    if (!branch || !current() || entry === undefined) return;
    if (!entry || entry.id !== source.id || entry.code !== source.code) {
      if (current() && binding.continuesSavedEntry(source)) binding.withdrawSaved();
      return;
    }
    if (entry.message !== source.message || !matchesProgram(binding.parent, entry)) return;
    const inspection = branch.saved(id, entry);
    if (!current()) return;
    const parameters = this.declarations(entry.parameters);
    if (inspection === null && binding.continuesSavedEntry(source)) binding.withdrawSaved();
    if (!inspection?.root) {
      if (inspection) this.restrictIncomplete(binding, inspection, current, parameters);
      return;
    }
    const saved = readSavedActivity(id, inspection.root, owner.hasLiveEvidence, inspection.late, parameters);
    if (!saved || !current() || !this.checkSaved(binding, saved, true, current) || !current()) return;
    return saved;
  }

  // Only the addressed delivery can pass. The enclosing observation has already
  // checked branch membership, competing owners and trace uniqueness together.
  permitsNativeActivity(binding: CodemodeParent, source: ParentSource, message: Record<string, unknown>,
    id: string | undefined, use: "request" | "outcome"): NativeHandoff {
    if (!id) return false;
    const programMatches = matchesProgram(binding.parent, source);
    const check = this.activityCaptures.get(binding.facts)?.permitsNative(message, id, binding.facts, use);
    return check === true ? programMatches : check ?? false;
  }

  permitsDelivery(binding: CodemodeParent, source: ParentSource | undefined, option: BodyOption,
    valid: () => boolean, use: "result" | "preview" | {diagnostic: string}): NativeHandoff {
    const {address, direct} = option;
    const terminal = option.matched && this.payloads.get(option.matched.terminal)?.payload;
    const expected = terminal?.kind === "terminal" ? terminal.result : option.input?.result;
    if (option.matched && !isRecord(expected)) return false;
    if (!source) {
      const result = binding.parent.result;
      return !direct || isRecord(result) && result.terminate !== true && recheckDirect(result.details, direct, binding.facts);
    }
    const message = this.deliveryMessage(binding, source);
    if (!message) return false;
    if (direct && option.matched) {
      const request = this.payloads.get(option.matched.request)?.payload;
      if (request?.kind !== "request" || terminal?.kind !== "terminal" || message.terminate === true) return false;
      const capture = this.activityCaptures.get(binding.facts);
      const sample = capture?.publishedNative ? readDelivery(message) : undefined;
      const nested = readNestedCalls(message);
      const publication = sample && capture?.recheckPublication(message, nested, sample);
      const loss = typeof publication === "object" ? publication : undefined;
      // Replacing the terminal ends the Flat capture. Independently apply a
      // direct removal, or allow a surviving child on its own evidence.
      try {
        const member = recheckDirect(sample ? sample.details : message.details, direct, binding.facts);
        if (typeof member !== "boolean") return loss ? {...loss, child: member} : member;
        if (publication === "blocked" || loss && !loss.recorder) return loss ?? false;
        const check = recheckNativeRequest(nested, address?.record, option.matched.id, direct.name, request, terminal.isError, true,
          "outcome", loss?.recorder);
        const child = check === true ? member : check;
        return loss ? {...loss, child} : child;
      } catch { return loss ?? false; }
    }
    if (!address) return false;
    if (binding.native) return this.permitsNativeActivity(binding, source, message, address.record.id, "outcome");
    const preview = use !== "result";
    const matchesDisplay = (saved: SavedActivityPreview | undefined) => typeof use === "object"
      ? saved?.providerFailure === use.diagnostic
      : !preview || !!saved && isDeepStrictEqual(displayPreview(saved), option.preview);
    if (preview && address.origin === "scope") {
      const saved = this.inspectUse(binding, source, valid);
      const record = address.record.id && saved?.inventory?.byId.get(address.record.id)?.record;
      const parent = address.parent?.record.id;
      const container = parent ? saved?.inventory?.byId.get(parent)?.record : undefined;
      const receipt = parent ? container && saved?.children.get(container)?.scope : saved?.receipt;
      return !!record && matchesDisplay(receipt?.previews?.get(record));
    }
    const local = this.localDelivery(binding, source, valid, message);
    if (!local) return false;
    const current = recheckSavedPath(message, local.receipt.details, address, source.parameters, preview, request => {
      const start = expected ? this.request(binding.facts, request.record) : undefined;
      return !start || checkRequest(start.start, request, start.args, true) === "match";
    });
    if (!current) {
      // Reconcile losses under the same scope rules as discovery. Finding
      // the child elsewhere cannot redirect this handoff or install a list.
      if (!valid() || source.code === undefined || !binding.continuesSavedEntry(source)) return false;
      const owner = binding.facts;
      const inspection = inspectSavedRoot(owner.parentId, message, source.code);
      if (!inspection?.root) {
        if (inspection === null && valid()) binding.withdrawSaved();
        if (inspection && valid()) this.restrictIncomplete(binding, inspection, valid, source.parameters);
        return false;
      }
      const saved = readSavedActivity(owner.parentId, inspection.root, owner.hasLiveEvidence, undefined, this.declarations(source.parameters));
      if (saved && valid()) this.checkSaved(binding, saved, true, valid);
      return false;
    }
    if (!valid()) return false;
    // Any of the checks can discover a loss. It need not be a loss of the
    // particular field being displayed, e.g. a diagnostic can survive a result.
    let eligible = true;
    if (option.matched) {
      const permission = this.savedEvidence(binding.facts, option.matched, current, rootScope);
      if (!permission || !valid()) return false;
      if (permission.request === "withdrawn") this.withdrawRequest(binding.facts, option.matched.id);
      else binding.facts.restrict(option.matched.id, permission);
      eligible = permission.request === "match" && permission.result === "match";
    } else {
      const retained = retainedAttempt(option);
      if (retained) {
        const request = checkRequest({requiresArguments: true}, current.request, retained.args, false);
        if (!valid()) return false;
        if (request === "withdrawn" || request === "unmatched") binding.withdrawRetained(row => row.id === retained.id);
        if (option.preview?.retainedRequest) eligible = request === "match";
      }
    }
    return (eligible || typeof use === "object") && matchesDisplay(current.preview);
  }

  private readonly nativeCandidate = (card: NativeToolComponent): boolean =>
    nativeLiveCandidate(card) || this.bindings.get(card)?.ownsExecution === true;

  deliveryMounts(binding: CodemodeParent): CodeMounts | undefined {
    try {
      return this.readMounted(new Set([binding.facts.parentId]), card => card === binding.parent || this.nativeCandidate(card));
    } catch { return undefined; }
  }

  observeSavedUpdate(binding: CodemodeParent): void {
    let branch: CodeBranch | undefined;
    const batch = new CallBatch(() => this.attached(binding) && (!branch || branch.current()));
    const versions = binding.watch(batch);
    const id = binding.facts.parentId;
    if (!binding.parent.isPartial && !this.executions.get(id)?.saved) binding.initialExpansion ??= this.initiallyExpanded();
    if (!binding.linked) return;
    if (binding.acceptMount(this.deliveryMounts(binding), versions)) {
      branch = this.branch();
      const entry = branch?.parent(id);
      if (!versions.valid()) return;
      if (!branch || entry === undefined) { binding.suspendHistory(); return; }
      try { binding.observeSaved(entry, branch, versions); }
      catch { if (versions.valid()) binding.suspendHistory(); return; }
    }
    batch.publish();
  }

  branch(): CodeBranch | undefined {
    return this.context && this.branchIndex.observe(this.context.sessionManager);
  }

  savedSource(binding: CodemodeParent, previous: SavedAssociation | undefined, entry: ParentSource | null): SavedAssociation | null | undefined {
    const {parent} = binding, id = binding.facts.parentId;
    let cardResult;
    try {
      cardResult = parent.result;
      if (parent.isPartial || !cardResult || !entry || entry.code === undefined || entry.name !== parent.toolName) return null;
      if (readInvocationKey(parent.args, entry.callParameters) !== entry.code || !matchesCell(entry.code, entry.message.details)) return null;
    } catch { return undefined; }
    const source = {entry, cardResult};
    if (previous?.cardResult === cardResult) return previous.entry.id === entry.id ? source : null;
    const execution = this.executions.get(id), publication = execution?.saved?.publication;
    if (execution?.owner === binding && publication) return matchesPublication(publication, source) ? source : null;
    const check = compareDelivery(readDelivery(entry.message), readDelivery(cardResult));
    return check === "unknown" ? undefined : check === "match" ? source : null;
  }

  withMountRead(read: () => void) {
    this.sharedReads++;
    try { read(); } finally { this.sharedReads--; }
  }

  readonly attached = (binding: CodemodeParent) => this.bindings.get(binding.parent) === binding;

  // Ownership is checked when a parent changes, not on every paint.
  observeMounts(children: readonly Component[], active = () => true) {
    const branch = this.branch();
    const current = () => !branch || branch.current();
    return {
      entries: branch ? branch.entries : this.context ? null : undefined,
      calls: branch?.calls,
      current,
      refresh: (shared?: CallBatch, requested?: readonly CodemodeParent[]) => {
        const batch = shared ?? new CallBatch(() => active() && current());
        if (!batch.current() || requested && !requested.every(this.attached)) return false;
        if (requested?.length === 0 || !this.bindings.size && !this.executions.size) return true;
        const mounted = this.confirmMounts(this.collectMounts(children.filter(isTool), batch.current));
        if (!mounted) return false;
        batch.readingMounts = true;
        this.withMountRead(() => this.refresh(mounted, branch, {requested}, batch));
        return shared ? batch.current() : batch.publish() === "current";
      },
    };
  }

  private releaseSavedCaptures(cohort = new Map(this.executions)): void {
    for (const [id, execution] of cohort) if (execution.saved && this.executions.get(id) === execution) {
      this.executions.delete(id);
      delete execution.saved.publication;
      delete execution.terminal;
      if (!execution.saved.linked) this.discardCapture(execution);
    }
  }

  private settleCaptures(): void {
    const cohort = new Map([...this.executions].filter(([, execution]) => execution.saved && execution.closed));
    try { this.reconcile(false, true); } finally { this.releaseSavedCaptures(cohort); }
  }

  private reconcile(reobserve = false, settling = false): void {
    if (reobserve) this.branchIndex.reset();
    if (!this.active || !this.context || this.bindings.size === 0) return;
    const ids = new Set<string>();
    for (const binding of this.bindings.values()) {
      const id = binding.facts.parentId;
      if (reobserve || this.dirtyParents.has(id) || this.executions.has(id) || binding.awaitingReply ||
          binding.historyUnavailable || this.peekOutput(binding.facts)) ids.add(id);
    }
    if (!ids.size) { this.dirtyParents.clear(); return; }
    // message_end also reports ordinary tools. A future mount starts with a full read.
    for (const id of this.dirtyParents.keys()) if (!ids.has(id)) this.dirtyParents.delete(id);
    const dirty = new Map(this.dirtyParents);
    const notifications = new CallBatch(() => true);
    let mounted = this.confirmMounts(this.readMounted(ids));
    let branch = this.branch();
    for (const binding of [...this.bindings.values()]) {
      if (!ids.has(binding.facts.parentId) || !this.attached(binding)) continue;
      if (!mounted) break;
      const view = branch;
      const batch = new CallBatch(() => this.attached(binding) && (!view || view.current()));
      this.refresh(mounted, view, {dirty, reobserve, settling, requested: [binding]}, batch);
      if (batch.publish(notifications) === "interrupted") {
        notifications.after(() => { if (this.attached(binding)) binding.onChange(); });
        mounted = this.confirmMounts(this.readMounted(ids));
        branch = this.branch();
      }
    }
    notifications.publish();
  }

  private refresh(mounted: CodeMounts, branch: CodeBranch | undefined,
    scope: {dirty: ReadonlyMap<string, symbol>; reobserve: boolean; settling: boolean; requested: readonly CodemodeParent[]} |
      {requested: readonly CodemodeParent[] | undefined}, batch: CallBatch): void {
    if (!this.bindings.size) return;
    const event = "dirty" in scope ? scope : undefined;
    const mode = this.mode();
    const appearance = mode && this.appearance();
    for (const binding of scope.requested ?? this.bindings.values()) {
      if (!batch.current()) break;
      const {parent} = binding, id = binding.facts.parentId;
      const versions = binding.watch(batch);
      if (!binding.acceptMount(mounted, versions)) continue;
      const entry = branch?.parent(id);
      if (!batch.current()) break;
      if (!branch || entry === undefined) {
        if (event) this.dirtyParents.set(id, Symbol());
        binding.suspendHistory();
        continue;
      }
      try {
        binding.readHost(appearance, mode?.toolOutputExpanded ?? false, batch);
        if (!batch.current()) break;
        const unique = mounted.all.get(id) === parent;
        if (binding.native) {
          const source = unique && entry?.name === parent.toolName ? entry : undefined;
          const parameters = source ? this.declarations(source.parameters, !!mode)
            : parent.result && branch ? this.historicalParameters(parent, parent.result, branch) : NO_DECLARATIONS;
          binding.readNative(source, parameters, batch, versions, event?.settling ? "settle" : "poll");
        } else {
          binding.observeSaved(entry, branch, versions);
        }
        if (event?.dirty.has(id)) {
          batch.stage(() => {
            if (!binding.historyUnavailable && this.dirtyParents.get(id) === event.dirty.get(id)) this.dirtyParents.delete(id);
          });
          if (entry && event.settling) batch.after(() => {
            if (this.attached(binding) && !binding.historyUnavailable) binding.onSettled();
          });
        }
      } catch { if (batch.current() && versions.current()) binding.suspendHistory(); }
    }
  }

  captureMode(mode: unknown): void {
    if (mode !== this.captured) for (const binding of this.bindings.values()) binding.onSummaryChange();
    this.captured = mode;
    this.watchOutput();
  }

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
    this.watchOutput();
  }
  setRoot(root: unknown): void {
    this.root = root;
    if (!this.mode()) for (const binding of this.bindings.values()) binding.loseHost();
    this.watchOutput();
  }

  private watchOutput(): void {
    try {
      const definition = this.mode()?.session.getToolDefinition("codemode");
      if (isRecord(definition)) this.outputObserver?.watch(definition);
    } catch { /* Output observation is optional; the native result remains authoritative. */ }
  }
  peekOutput(facts: CodemodeFacts) {
    const value = this.outputs.get(facts);
    return this.active && value?.execution.eligible && value.execution.facts === facts ? value : undefined;
  }

  resolveOutput(facts: CodemodeFacts, value: NonNullable<ReturnType<CodemodeRuntime["peekOutput"]>>) {
    if (this.peekOutput(facts) === value) this.outputs.delete(facts);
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

  renderer(name: string): ToolRenderers | null | undefined {
    try {
      const selected = this.mode()?.getRegisteredToolDefinition(name);
      if (!selected) return undefined;
      const {renderCall, renderResult, renderShell} = selected;
      return {...(renderCall && {renderCall}), ...(renderResult && {renderResult}),
        ...(renderShell === undefined ? {} : {renderShell})};
    } catch { return null; }
  }

  parameters(name: string): unknown {
    return parametersAt(this.currentParameters(new Set([name])), name);
  }

  private scriptParameters(name: string, args: unknown): unknown {
    return isRecord(args) && (Object.hasOwn(args, "code") || Object.hasOwn(args, "cell_id")) ? this.parameters(name) : undefined;
  }

  currentParameters(names: ReadonlySet<string>): ReadonlyMap<string, unknown> | undefined {
    if (!this.active) return undefined;
    try { return declarationsFor(this.pi.getAllTools(), names); }
    catch { return undefined; }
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
        if (invocationKey(parent.args, this.scriptParameters(parent.toolName, parent.args)) === undefined) return undefined;
      }
      const execution = this.executions.get(parent.toolCallId);
      binding = new CodemodeParent(this, parent, new CodemodeFacts(parent.toolCallId));
      this.bindings.set(parent, binding);

      if (execution && parent.isPartial) this.bindMountedExecution(parent.toolCallId, execution);
      if (!native) binding.initialExpansion = this.initiallyExpanded();
    }
    return binding;
  }
  private bindMountedExecution(id: string, execution: Execution): void {
    if (execution.saved?.linked) return;
    const observed = this.readMounted(new Set([id]), nativeLiveCandidate);
    if (!observed) return;
    const parent = (execution.saved ? observed.all : observed.native).get(id);
    if (parent === null || execution.owner && execution.owner.parent !== parent) {
      this.discardCapture(execution);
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

  associateSaved(binding: CodemodeParent, source: SavedAssociation, read: CodeRead): boolean {
    const execution = this.executions.get(binding.facts.parentId);
    const capture = execution?.saved, finished = execution?.terminal;
    const matched = execution?.owner === binding && execution.eligible && execution.closed && capture &&
      execution.facts === binding.facts && finished && source.entry.code === capture.code &&
      (capture.publication ? matchesPublication(capture.publication, source) : finished.matches(source.entry.message));
    if (matched && !capture.linked && scriptReceipt(source.entry.message, capture.code) && read.valid()) {
      capture.linked = true;
      binding.linkSaved(source);
    }
    return !!matched || binding.continuesSavedEntry(source.entry);
  }

  adoptSaved(binding: CodemodeParent, source: SavedAssociation, saved: SavedActivity, read: CodeRead, continues: boolean):
    {facts: CodemodeFacts; saved: SavedActivity} | undefined {
    const {batch, valid} = read;
    const owner = binding.facts;
    const selected = this.checkSaved(binding, saved, continues, valid, batch);
    if (selected) batch.stage(() => {
      owner.installList(selected.facts);
      owner.installChecks(selected.facts);
      binding.linkSaved(source);
    });
    return selected;
  }

  private checkSaved(binding: CodemodeParent, saved: SavedActivity, continues: boolean, valid: () => boolean, batch?: CallBatch) {
    const owner = binding.facts;
    const facts = continues ? owner.draftList() : new CodemodeFacts(owner.parentId);
    this.checkChildren(binding, saved, valid, facts, batch);
    if (!valid() || binding.facts !== owner) return;
    const members = saved.inventory?.activities.map(row => row.record) ?? [];
    facts.sealSaved(saved.snapshot, members, saved.inventory?.membershipKnown === true);
    if (!continues && binding.linked) {
      owner.discardExecutionEvidence();
      this.revokeActivity(owner);
    }
    return {facts, saved};
  }

  restrictIncomplete(binding: CodemodeParent, inspection: SavedInspection, valid: () => boolean, declarations: ParentSource["parameters"]) {
    const owner = binding.facts;
    const {inventory} = inspection.recording;
    if (!inventory && !owner.hasLiveEvidence) return;
    const children = incompleteChildren(owner, inspection, declarations);
    if (valid() && binding.facts === owner) this.checkChildren(binding, {inventory, children}, valid);
  }

  private checkChildren(binding: CodemodeParent, saved: Pick<SavedActivity, "inventory" | "children">, valid: () => boolean,
    selection?: CodemodeFacts, batch?: CallBatch) {
    const owner = binding.facts;
    if (saved.inventory) binding.restrictSavedInventory(saved.inventory);
    const paths = new Map<string, ChildScope>([[owner.parentId, rootScope]]);
    for (const [record, child] of saved.children) {
      const {id, name} = child.request.record;
      const call = (selection ?? owner).invocation(id, child.parent, name);
      if (!call) continue;
      const parent = paths.get(child.parent) ?? {request: "unknown", linked: false};
      const check = this.savedEvidence(owner, call, child, parent, batch);
      if (!valid() || binding.facts !== owner) return;
      if (!check) continue;
      if (check.request === "withdrawn") this.withdrawRequest(owner, id);
      else owner.restrict(id, check);
      if (call.script) paths.set(id, childScope(parent, call, record, check));
      selection?.selectChild(id, check);
    }
  }

  private savedResult(facts: CodemodeFacts, handle?: EvidenceHandle) {
    const end = handle && this.payloads.get(handle);
    return end?.owner === facts && end.payload.kind === "terminal" && isRecord(end.payload.result) ? end.payload.result : undefined;
  }

  private savedEvidence(facts: CodemodeFacts, invocation: {request: EvidenceHandle; terminal?: EvidenceHandle},
    member: {request: RecordedActivity; evidence: SavedProof}, parent: ChildScope, batch?: CallBatch) {
    const start = this.payloads.get(invocation.request);
    if (start?.owner !== facts || start.payload.kind !== "request") return;
    const {request} = member;
    const own = checkRequest(start.payload.start, request, start.payload.args, false);
    if (batch) rememberArguments(start.payload.start, request, own, write => batch.stage(write));
    return savedPermission(member.evidence, this.savedResult(facts, invocation.terminal), own, parent);
  }

  admit(facts: CodemodeFacts): void {
    const execution = this.executions.get(facts.parentId);
    if (execution?.facts === facts) execution.admitted = true;
  }
  private matchedInput(matched: MatchedTerminal | undefined, selection?: CodemodeFacts) {
    const input = matched && this.input(matched, selection);
    return input && {...input, matched};
  }
  request(facts: CodemodeFacts, record: ActivityRecord, selection = facts) {
    const handle = selection.verifiedRequest(record, facts);
    const entry = handle && this.payloads.get(handle);
    return entry?.owner === facts && entry.payload.kind === "request" ? entry.payload : undefined;
  }
  report(matched: MatchedTerminal, selection?: CodemodeFacts): ReportedResult | undefined {
    const end = this.payloads.get(matched.terminal);
    return end?.payload.kind === "terminal" && end.owner.owns(matched, selection) ? end.payload.report : undefined;
  }
  input(matched: MatchedTerminal, selection?: CodemodeFacts): CompletedInput | undefined {
    const requestValue = this.payloads.get(matched.request), endValue = this.payloads.get(matched.terminal);
    if (!requestValue || requestValue.owner !== endValue?.owner || !requestValue.owner.owns(matched, selection)) return undefined;
    const request = requestValue.payload, end = endValue.payload;
    if (request.kind !== "request" || !isRecord(request.args) || end.kind !== "terminal" || !isRecord(end.result)) return undefined;
    return { name: matched.name, id: matched.id, args: request.args, cwd: request.cwd, parameters: request.parameters,
      start: request.start, report: end.report,
      ...(end.genericOnly ? {genericOnly: true} : {}),
      result: {content: end.result.content, details: end.result.details, structuredContent: end.result.structuredContent,
        isError: end.isError, durationMs: end.durationMs} };
  }
  private changed(facts: CodemodeFacts): void {
    this.pruneOutput(facts);
    const execution = this.executions.get(facts.parentId);
    if (execution?.owner?.facts === facts) execution.owner.executionChanged();
  }
  pruneOutput(facts: CodemodeFacts): void {
    if (facts.faulted || this.outputs.get(facts)?.execution.eligible === false) this.outputs.delete(facts);
  }
  retainParents(parents: ReadonlySet<NativeToolComponent>): void {
    for (const parent of this.bindings.keys()) if (!parents.has(parent)) this.retire(parent);
  }
  private retire(parent: NativeToolComponent): void {
    const binding = this.bindings.get(parent);
    if (!binding) return;
    this.bindings.delete(parent);
    this.outputs.delete(binding.facts);
    binding.clearPresentation(); binding.facts.dispose();
    const execution = this.executions.get(parent.toolCallId);
    if (execution && (execution.facts === binding.facts || execution.owner === binding)) {
      this.discardCapture(execution); execution.facts.closeCapture();
    }
  }
  stop(): void {
    this.active = false;
    this.outputObserver?.dispose(); this.outputObserver = undefined; this.outputs = new WeakMap(); this.branchIndex.reset();
    for (const binding of this.bindings.values()) { binding.clearPresentation(); binding.facts.dispose(); }
    this.bindings.clear(); this.executions.clear(); this.payloads = new WeakMap(); this.completed.clear(); this.dirtyParents.clear();
    this.activityCalls.clear(); this.awaitingActivity.clear();
    this.mountSource = undefined;
    this.context = undefined; this.root = undefined;
  }
  shutdown(): void { this.stop(); this.captured = undefined; }
}

interface ChildRequest {
  readonly ordinal: number;
  readonly name: string;
  readonly args: unknown;
  readonly supplied: boolean;
}

function matchesProgram(parent: NativeToolComponent, source: ParentSource) {
  if (source.programUnreadable) return false;
  try { return readInvocationKey(parent.args, source.callParameters) === source.code; }
  catch { return false; }
}

function requestsFrom(nested: unknown, inventory: ReturnType<typeof readRecordedInventory>): ReadonlyMap<string, ChildRequest | undefined> {
  const requests = new Map<string, ChildRequest | undefined>();
  if (inventory) {
    for (const {record, args, argumentIssue} of inventory.activities) {
      requests.set(record.id, {ordinal: record.ordinal, name: record.name, args, supplied: args !== undefined || !!argumentIssue});
    }
    return requests;
  }
  if (!isRecord(nested) || !Array.isArray(nested.calls)) return requests;
  for (const [ordinal, call] of nested.calls.entries()) {
    if (!isRecord(call)) continue;
    const {id, name} = call;
    if (typeof id !== "string") continue;
    requests.set(id, requests.has(id) || typeof name !== "string" ? undefined : {ordinal, name, args: recordedArguments(call, nested.complete).args,
      supplied: Object.hasOwn(call, "arguments")});
  }
  return requests;
}

function readRecorder(source: Record<string, unknown> | undefined) {
  const nested = readNestedCalls(source);
  try {
    const inventory = readRecordedInventory(nested);
    return {nested, inventory, recorded: requestsFrom(nested, inventory)};
  } catch {
    // An absent recorder can prove a required request was withdrawn. A failed read cannot.
    return {nested, inventory: undefined, recorded: new Map<string, ChildRequest>()};
  }
}

function nativeAddresses(inventory: ReturnType<typeof readRecordedInventory>) {
  const addresses = new Map<string, DeliveryAddress>();
  if (inventory) for (const {record} of inventory.activities)
    addresses.set(record.id, {record, origin: undefined, parent: undefined});
  return addresses;
}

function displayPreview(preview: SavedActivityPreview): PreviewContent {
  return {kind: preview.kind, content: preview.content,
    ...(preview.withEmittedImages ? {withEmittedImages: preview.withEmittedImages} : {}),
    ...(preview.retainedRequest ? {retainedRequest: preview.retainedRequest} : {})};
}

function usesToolResult(step: BodyStep) {
  return step === "selected" || step === "generic";
}

type BodySelection = Omit<BodyOption, "token">;

// A failed request may outlive an inconclusive read. It can identify an
// attempt for recovery or withdrawal, never supply a renderer.
function retainedAttempt(option: BodySelection) {
  return option.preview?.retainedRequest ?? option.failedRequest;
}

function resultIdentity(option: BodySelection) {
  return option.matched?.terminal ?? option.input?.report;
}

// An outcome conflict can hide a result and leave only a preview. Track
// failures by the input that failed, not by which one is visible this draw.
class BodyFailures {
  private tools?: WeakMap<EvidenceHandle | ReportedResult, "generic" | "retained">;
  private previews?: WeakMap<PreviewContent, "text" | "done">;

  start(option: BodySelection) {
    const result = resultIdentity(option);
    return result ? this.tools?.get(result) ?? "selected" : "retained";
  }

  previewStart(preview: PreviewContent | undefined) {
    return preview && this.previews?.get(preview);
  }

  record(option: BodyOption, next: Exclude<BodyStep, "selected">) {
    if (next === "generic" || next === "retained") {
      const result = resultIdentity(option);
      if (result) (this.tools ??= new WeakMap()).set(result, next);
    } else if (option.preview) (this.previews ??= new WeakMap()).set(option.preview, next);
  }

  reconcilePreview(old: BodyOption, option: BodySelection) {
    const prior = old.preview;
    const tool = usesToolResult(this.start(option));
    const next = option.preview, failed = prior && this.previews?.get(prior);
    if (!failed || !next || !this.previews) return tool || isDeepStrictEqual(prior, next);

    // A corrected duration changes neither the request nor the plain preview.
    const {retainedRequest: _prior, ...before} = prior;
    const {retainedRequest: _next, ...after} = next;
    const a = retainedAttempt(old), b = retainedAttempt(option);
    if (a?.id !== b?.id || a?.name !== b?.name || !isDeepStrictEqual(a?.args, b?.args)) return tool;
    const same = isDeepStrictEqual(before, after);
    this.previews.set(next, same ? failed : "text");
    return tool || same;
  }
}

// Both layouts must bind the current delivery, even when they can keep
// the same renderer and summary. Receipt predicates never leave ingress.
function selectBodies(facts: CodemodeFacts, priorOptions: Map<symbol, BodyOption> | undefined,
  saved: SavedActivity | undefined, native: ReturnType<typeof readRecordedInventory>,
  recovery: BodyFailures) {
  const options = new Map<symbol, BodyOption>();
  const byId = saved?.addresses ?? nativeAddresses(native);
  function resolve(id: string | undefined, preview: SavedActivityPreview | undefined, input?: CompletedInput, matched?: MatchedTerminal) {
    const address = id ? byId.get(id) : undefined;
    const display = preview && displayPreview(preview);
    const rendererName = input?.name ?? display?.retainedRequest?.name;
    const direct = !saved && matched ? facts.member(matched.id) : undefined;
    return {input: matched ? undefined : input, matched: input && matched, rendererName, preview: display, address, direct};
  }

  function body(key: symbol, id: string | undefined, input: CompletedInput | undefined,
    matched: MatchedTerminal | undefined, preview: SavedActivityPreview | undefined): symbol | undefined {
    const old = priorOptions?.get(key);
    if (old?.matched && facts.suspended(old.matched.id)) {
      options.set(key, old);
      return old.token;
    }
    if (!input && !preview) return undefined;
    const selected = resolve(saved ? id : input?.id, preview, input, matched);
    const failed = old && recovery.previewStart(old.preview) && retainedAttempt(old);
    const evidence = failed && selected.address && saved?.children.get(selected.address.record)?.request;
    const option = failed && !preview?.retainedRequest && evidence?.argumentIssue === "unreadable"
      ? {...selected, failedRequest: failed} : selected;
    const sameTool = old && old.matched?.terminal === option.matched?.terminal && old.matched?.request === option.matched?.request &&
      old.input?.start === option.input?.start && old.input?.report === option.input?.report;
    const keep = old && recovery.reconcilePreview(old, option);
    const token = sameTool && keep ? old.token : Symbol();
    options.set(key, {...option, token});
    return token;
  }
  return {body, options};
}

interface HostOptions {
  selected: boolean;
  appearance: Appearance | undefined;
  expanded: boolean;
  layout: CodeLayout;
  call: Component | undefined;
  deferred: boolean;
}

interface PreparedCode {
  readonly source: ParentSource | undefined;
  readonly publication: Publication;
  readonly options: Map<symbol, BodyOption>;
  finalSummary?: CodeInvocationSummary;
}

export interface CodeDraft {
  readonly host: HostOptions;
  prepared?: PreparedCode;
}

type CodeRead = ReturnType<CodemodeParent["watch"]>;

export class CodemodeParent {
  onChange: () => void = () => {};
  onSummaryChange: () => void = () => {};
  onSettled: () => void = () => {};
  private readonly nativeRenderer: boolean;
  private displayOutput: {source: ScriptOutput; content: ReturnType<typeof formattedOutput>} | undefined;
  private readonly previewParameters = new WeakMap<symbol, unknown>();
  private sourceEntry: {id: string; version: number} | undefined;
  private liveOwner = false;
  private savedSource: SavedAssociation | undefined;
  private settlement: {acknowledged: boolean} | undefined;
  private continuity: {id: string; code: string | undefined; disclosures: ActivityRevision["disclosures"]} | undefined;
  private committed: PreparedCode | undefined;
  private readonly host: HostOptions;
  private suspended = false;
  private readonly childDecoders = new Map<symbol, CallIngress>();
  private readonly retired = new WeakSet<symbol>();
  private readonly recovery = new BodyFailures();
  accepts(key: symbol) { return !this.retired.has(key); }
  private retireKey = (key: symbol) => {
    this.retired.add(key);
    this.committed?.options.delete(key);
    this.childDecoders.get(key)?.release();
    this.childDecoders.delete(key);
  };
  retireMissing(selection: CodemodeFacts, complete = true) {
    const lost = selection === this.facts ? selection.losses(complete) : this.facts.withdrawMissing(selection, complete);
    this.retireCalls((id, name, direct) => (direct || !this.native) && lost(id, name));
  }

  // A retained request has no execution handle. Withdraw its renderer token directly.
  withdrawRetained(lost: (request: RetainedChildRequest) => boolean) {
    const options = this.committed?.options;
    if (!options) return;
    for (const [key, old] of options) {
      const retained = retainedAttempt(old);
      if (!old.matched && !old.input && retained && lost(retained)) {
        options.delete(key);
        this.revision++;
      }
    }
  }

  restrictSavedInventory(inventory: NonNullable<SavedActivity["inventory"]>) {
    const lost = (id: string, name: string) => memberLost(inventory.byId.get(id)?.record, name, inventory.membershipKnown);
    this.facts.retire(lost);
    this.retireCalls(lost);
    const withdrawn = (request: RetainedChildRequest) => {
      const row = inventory.byId.get(request.id);
      if (!row) return false;
      const check = checkRequest({requiresArguments: true}, row, request.args, true);
      return check === "withdrawn" || check === "unmatched";
    };
    this.withdrawRetained(withdrawn);
  }

  private restrictNative(selection: CodemodeFacts, recorder: NativeRecorder) {
    this.runtime.checkNative(selection, this.facts, {replacement: recorder});
    if (selection.final) this.retireDescendants(recorder);
  }

  private retireDescendants(recorder: NativeRecorder) {
    this.retireCalls((id, name, direct) => !direct && (recorder === "absent" ||
      memberLost(recorder.byId.get(id)?.record, name, recorder.membershipKnown)));
  }

  private retireCalls(lost: LostMember) {
    this.retireRows(this.committed?.publication, lost, this.continuity?.disclosures);
    this.runtime.retireChildren(this.facts, lost);
  }

  private retireRows(publication: Publication | undefined, lost: LostMember, disclosures = publication?.activity?.disclosures) {
    for (const {record, key} of publication?.children ?? []) {
      const id = this.facts.realId(record);
      if (id && lost(id, record.name, true)) this.retireKey(key);
    }
    disclosures?.retire(lost, this.retireKey);
  }

  readonly native: boolean;
  private readonly bodies: NativeCodeBodies;
  missingShell: import("../command-preview.ts").CompactShell | undefined;
  revision = 0;

  constructor(readonly runtime: CodemodeRuntime, readonly parent: NativeToolComponent, public facts: CodemodeFacts) {
    this.bodies = new NativeCodeBodies(parent);
    this.native = parent.toolName === "codemode";
    this.nativeRenderer = this.native && fixedScript(parent.toolName, runtime.parameters(parent.toolName));
    this.host = {selected: false, appearance: undefined, expanded: false, layout: runtime.requested(), call: undefined, deferred: false};
  }

  initialExpansion: boolean | undefined;
  private resultVersion = 0;
  private reading = 0;

  input(kind: "args" | "result") {
    if (kind === "args") return !this.reading;
    if (this.settlement) {
      // This delivery is already being read by the settling batch. A nested
      // delivery inside Pi's renderer is an independent input.
      this.settlement.acknowledged = true;
      this.settlement = undefined;
      return false;
    } else this.resultVersion++;
    return true;
  }

  watch(batch: CallBatch) {
    const {resultVersion} = this;
    const current = () => this.runtime.attached(this) && this.resultVersion === resultVersion;
    batch.require(current);
    return {batch, current, valid: () => batch.current() && current()};
  }

  initialFold(batch: CallBatch) {
    if (this.initialExpansion === undefined) return batch.code.get(this)?.host.expanded ?? this.initiallyExpanded;
    batch.stage(() => { this.initialExpansion = undefined; });
    return this.initialExpansion;
  }

  private draft(batch: CallBatch): CodeDraft {
    const previous = batch.code.get(this);
    if (previous) return previous;
    const draft = {host: {...this.host}};
    batch.code.set(this, draft);
    batch.stage(() => this.installHost(draft.host));
    return draft;
  }

  private installHost(next: HostOptions) {
    const host = this.host;
    if (host.selected !== next.selected || host.call !== next.call || host.deferred !== next.deferred ||
        !!host.appearance !== !!next.appearance || host.layout !== next.layout) {
      this.revision++;
    }
    Object.assign(host, next);
  }

  selectNative(selected: boolean, batch: CallBatch): void {
    const host = this.draft(batch).host;
    host.selected = selected;
  }
  get appearance(): Appearance | undefined { return this.host.appearance; }
  get initiallyExpanded(): boolean { return this.host.expanded; }
  get layout(): CodeLayout { return this.host.layout; }
  loseHost(): void {
    if (this.host.appearance) {
      this.host.appearance = undefined;
      this.revision++;
    }
  }
  readHost(appearance: Appearance | undefined, expanded: boolean, batch: CallBatch): void {
    const host = this.draft(batch).host;
    Object.assign(host, {appearance, expanded, layout: this.runtime.requested()});
    this.readCall(host);
  }
  readCall(host = this.host): void {
    host.deferred = this.parent.argsPending === true;
    host.call = host.deferred ? undefined : nativeCall(this.parent);
  }
  get ownsExecution(): boolean { return this.liveOwner; }
  get recorded(): boolean { return this.sourceEntry !== undefined; }
  get linked(): boolean { return this.savedSource !== undefined; }
  get historyUnavailable(): boolean { return this.suspended; }
  get hasLiveEvidence(): boolean { return this.facts.hasLiveEvidence || !!this.runtime.peekOutput(this.facts); }
  get tracksActivity(): boolean { return this.continuity !== undefined; }
  private get visible() { return this.suspended ? undefined : this.committed; }
  get current(): Publication | undefined { return this.visible?.publication; }
  publication(batch: CallBatch) { return batch.code.get(this)?.prepared?.publication ?? this.current; }
  get continuation(): boolean { return this.current?.continuation === true; }
  get stopRequested(): boolean { return this.current?.stopRequested === true; }
  get hasNewOutput(): boolean | undefined { return hasNewOutput(this.current?.output); }
  get receiptCaption(): string { return continuationCaption(this.current?.outcome, this.stopRequested, this.current?.output); }
  get deferredCall(): boolean { return this.host.deferred; }
  get callComponent(): Component | undefined { return this.host.call; }
  supported(batch?: CallBatch): boolean {
    const host = batch?.code.get(this)?.host ?? this.host;
    return !!host.appearance && (host.deferred || !!host.call) && (!this.native || this.nativeRenderer && host.selected);
  }
  materializeCall(): Component | undefined {
    if (this.deferredCall) {
      this.parent.updateDisplay();
      const batch = new CallBatch(() => this.runtime.attached(this));
      this.watch(batch);
      this.readHost(this.appearance, this.initiallyExpanded, batch);
      batch.publish();
    }
    return this.deferredCall ? undefined : this.callComponent;
  }

  private releaseDecoders(keep?: ReadonlySet<symbol>): void {
    for (const [key, decoder] of this.childDecoders) if (!keep?.has(key)) {
      decoder.release();
      this.childDecoders.delete(key);
    }
  }

  clearPresentation(): void {
    this.releaseDecoders();
    this.continuity = undefined;
    this.displayOutput = undefined;
    this.sourceEntry = undefined;
    this.savedSource = undefined;
    this.suspended = false;
    this.committed = undefined;
    this.runtime.revokeActivity(this.facts);
    this.revision++;
  }
  replaceFacts(facts: CodemodeFacts, liveOwner = false): void {
    if (this.facts === facts) return;
    this.clearPresentation();
    this.facts.dispose();
    this.runtime.pruneOutput(this.facts);
    this.facts = facts;
    this.liveOwner = liveOwner;
  }

  revokeExecution(): void {
    if (!this.liveOwner) return;
    this.liveOwner = false;
    this.revision++;
    if (!this.runtime.observingMounts) this.executionChanged();
  }

  resolveMountConflict(live: MountedCodeParents, read?: CodeRead): void {
    if (!this.native) {
      if (this.savedSource || this.liveOwner) this.withdrawSaved(read);
      return;
    }
    if (!this.liveOwner || !this.recorded && live.get(this.facts.parentId) === this.parent) return;
    this.runtime.discardNativeEvidence(this.facts);
    // After execution end the card can outlive the runtime's capture.
    this.revokeExecution();
  }

  acceptMount(mounted: CodeMounts | undefined, read: CodeRead): boolean {
    if (!read.valid()) return false;
    if (mounted) {
      if (this.runtime.matchesMount(this, mounted.all)) return true;
      this.resolveMountConflict(mounted.native, read);
      if (!this.native) return false;
      if (!this.recorded) return true;
    }

    // The native recording can recover independently. A failed scan alone revokes neither source.
    this.suspendHistory();
    return false;
  }
  suspendHistory(): void {
    for (const decoder of this.childDecoders.values()) decoder.dropComparisons();
    if (this.suspended) return;
    this.suspended = true;
    this.revision++;
    this.onSummaryChange();
    this.onChange();
  }
  linkSaved(source: SavedAssociation) { this.savedSource = source; }
  continuesSavedEntry(entry: ParentSource): boolean {
    return this.savedSource?.entry.id === entry.id && this.savedSource.entry.code === entry.code;
  }

  withdrawSaved(read?: CodeRead) {
    this.replaceFacts(new CodemodeFacts(this.facts.parentId));
    if (read) this.publish(this.facts, undefined, NO_DECLARATIONS, read);
  }

  observeSaved(entry: ParentSource | null, branch: CodeBranch, versions: CodeRead): void {
    const {batch} = versions;
    const source = this.runtime.savedSource(this, this.savedSource, entry);
    if (!versions.valid()) return;
    if (source === undefined) { this.suspendHistory(); return; }
    if (!source && !this.savedSource) return;
    const parameters = source ? this.runtime.declarations(source.entry.parameters) : NO_DECLARATIONS;
    const continues = !!source && this.runtime.associateSaved(this, source, versions);
    if (!versions.valid()) return;
    const inspection = source ? branch.saved(this.facts.parentId, source.entry) : null;
    if (!versions.valid()) return;
    if (inspection === undefined || inspection && !inspection.root) {
      if (inspection && continues)
        this.runtime.restrictIncomplete(this, inspection, versions.valid, parameters);
      if (versions.valid()) this.suspendHistory();
      return;
    }
    const saved = source && inspection?.root && readSavedActivity(this.facts.parentId, inspection.root, this.facts.hasLiveEvidence, inspection.late, parameters);
    if (!batch.current() || !versions.current()) return;
    if (!source || !saved) {
      if (!this.savedSource && !this.facts.hasLiveEvidence && !this.committed?.publication.available) return;
      this.withdrawSaved(versions);
      return;
    }
    const selected = this.runtime.adoptSaved(this, source, saved, versions, continues);
    if (selected) this.publish(selected.facts, source.entry, parameters, versions, {saved: selected.saved});
  }

  get awaitingReply() {
    return this.continuation || this.current?.outcome?.cell === "continuing";
  }

  observe(input: "args" | "result" | "child" = "result"): void {
    if (!this.native) { this.runtime.observeSavedUpdate(this); return; }
    const batch = new CallBatch(() => this.runtime.attached(this));
    const versions = this.watch(batch);
    const {parent} = this;
    if (this.recorded || this.liveOwner && !parent.isPartial) {
      if (!this.acceptMount(this.runtime.deliveryMounts(this), versions)) return;
    }
    this.readHost(this.runtime.mode() && this.runtime.appearance(), this.runtime.initiallyExpanded(), batch);
    const entry = this.recorded || this.continuity || this.runtime.hasNativePublication(this.facts)
      ? this.runtime.branch()?.parent(this.facts.parentId) : undefined;
    if (!versions.current()) return;
    if (this.recorded && entry === undefined) { this.suspendHistory(); return; }
    this.readNative(entry ?? undefined, entry?.parameters ?? NO_DECLARATIONS, batch, versions, input === "result" ? "delivery" : "poll");
    if (batch.publish() === "interrupted" && versions.current()) {
      this.onSummaryChange();
      this.onChange();
    }
  }

  executionChanged(): void {
    this.onSummaryChange();
    if (this.native && !this.reading) this.observe("child");
  }

  readNative(entry: ParentSource | undefined, parameters: ParentSource["parameters"], batch: CallBatch,
    versions: CodeRead, kind: "delivery" | "settle" | "poll"): void {
    if (!batch.current() || !versions.current()) return;
    const {parent, facts: owner} = this;
    const recorded = this.sourceEntry?.version === this.resultVersion;
    if (recorded && this.sourceEntry?.id !== entry?.id) {
      this.clearPresentation();
      owner.dispose();
      this.runtime.pruneOutput(owner);
      this.onChange();
      return;
    }
    const original = parent.result;
    let sample: ReturnType<typeof readDelivery> | undefined;
    let card: ReturnType<typeof readDelivery> | undefined;
    let linked = entry && (recorded || original === entry.message) ? entry : undefined;
    if (!linked && entry && this.liveOwner && !parent.isPartial) {
      if (kind === "settle") linked = entry;
      else if (original) {
        sample = readDelivery(entry.message);
        card = readDelivery(original);
        const check = compareDelivery(sample, card);
        if (check === "unknown") {
          if (versions.current() && this.facts === owner) this.suspendHistory();
          return;
        }
        if (check === "match") linked = entry;
      }
    }
    if (!versions.current() || this.facts !== owner) return;
    if (linked && kind === "settle" && original !== linked.message) {
      const pending = this.settlement;
      const assignment = {acknowledged: false};
      this.settlement = assignment;
      try { parent.updateResult(linked.message, false); }
      finally { this.settlement = pending; }
      if (!versions.current() || this.facts !== owner) return;
      const applied = parent.result;
      if (!assignment.acknowledged || !applied || parent.isPartial ||
          applied !== linked.message && compareDelivery(sample ??= readDelivery(linked.message), readDelivery(applied)) !== "match") {
        if (versions.current() && this.facts === owner) this.suspendHistory();
        return;
      }
      if (!versions.current() || this.facts !== owner) return;
    }
    if (!recorded) this.sourceEntry = linked ? {id: linked.id, version: this.resultVersion} : undefined;
    const result = linked?.message ?? original;
    const partial = !linked && parent.isPartial;
    let recording: Record<string, unknown> | undefined;
    try { recording = isRecord(result) && result.role === "toolResult" ? result : undefined; }
    catch { if (versions.current()) this.suspendHistory(); return; }
    const capture = this.liveOwner && !owner.final && !recording;
    let token = !partial && this.liveOwner ? this.runtime.peekOutput(owner) : undefined;
    const current = () => versions.current() && this.facts === owner &&
      (!token || this.runtime.peekOutput(owner) === token);
    if (!current()) return;
    this.reading++;
    let input: ReturnType<typeof readParent>;
    try {
      const delivery = token?.execution.terminal ?? this.runtime.nativeTerminal(owner);
      input = readParent(result, partial, delivery && token?.witness, delivery, linked ? sample : card);
    } finally { this.reading--; }
    if (!current() || kind === "poll" && !versions.valid()) return;
    if (linked && input.delivery === "withdrawn") {
      this.runtime.revokeActivity(owner);
      if (token && this.sourceEntry?.id === linked.id) {
        this.runtime.resolveOutput(owner, token);
        token = undefined;
      }
    }
    const unavailable = () => {
      if (linked && versions.valid()) {
        // A missing direct list cannot mask a loss independently proved by the recorder.
        const {nested, inventory} = readRecorder(linked.message);
        if (!versions.valid() || this.facts !== owner) return;
        const recorder = nested === undefined ? "absent" : inventory;
        if (recorder) this.restrictNative(owner, recorder);
        if (this.runtime.hasNativePublication(owner)) this.runtime.reconcileActivity(this, linked, owner, versions,
          {nested, inventory, delivery: input.delivery, canPromote: false});
      }
      if (versions.current() && this.facts === owner) this.suspendHistory();
    };
    if (input.kind === "unknown") return unavailable();
    const staged = kind !== "delivery" && input.kind !== "protected";
    const facts = staged ? owner.draftList() : owner;
    facts.accept(input, partial);
    if (staged && facts.faulted && !owner.faulted) return unavailable();
    // The recorder can interrupt publication. Retire direct slots before reading it.
    if (!partial && facts.final && !facts.faulted) this.retireMissing(facts);
    const resolve = () => {
      if (token && input.kind === "list" && input.final?.resolved && input.delivery === "match")
        this.runtime.resolveOutput(owner, token);
      this.runtime.pruneOutput(owner);
    };
    if (staged) {
      batch.require(current);
      batch.stage(() => { owner.installList(facts); resolve(); });
    } else resolve();
    if (!batch.current() || !versions.current()) return;
    if (capture) {
      const added = facts.records?.filter(record => !this.previewParameters.has(facts.slotKey(record)));
      if (added?.length) {
        const declarations = this.runtime.currentParameters(new Set(added.map(record => record.name)));
        for (const record of added) this.previewParameters.set(facts.slotKey(record), parametersAt(declarations, record.name));
      }
    }
    const historical = recording && !linked && entry ? null : parameters;
    this.publish(facts, linked, historical, versions, {recording, delivery: input.delivery});
  }

  private publish(facts: CodemodeFacts, entry: ParentSource | undefined, parameters: ParentSource["parameters"],
    read: CodeRead, source?: {saved: SavedActivity} |
      {recording: Record<string, unknown> | undefined; delivery: EvidenceCheck}): void {
    const {batch} = read;
    if (!read.valid()) return;
    const replay = source && "saved" in source ? source : undefined;
    const native = source && "recording" in source ? source : undefined;
    const saved = replay?.saved, recording = native?.recording;
    const owner = this.facts;
    batch.require(() => this.facts === owner);
    const layout = this.draft(batch).host.layout;
    const prior = this.continuity;
    const canPromote = !this.native || !entry || matchesProgram(this.parent, entry);
    const previous = entry && prior?.id === entry.id && (entry.programUnreadable || entry.code === prior.code)
      ? prior.disclosures : undefined;
    const {nested, inventory, recorded} = saved
      ? {nested: undefined, inventory: saved.inventory, recorded: requestsFrom(undefined, saved.inventory)}
      : readRecorder(recording ?? entry?.message);
    if (!read.valid() || this.facts !== owner) return;
    const observed: ChildRecording = {nested, inventory, canPromote, delivery: native?.delivery ?? "unknown"};
    if (this.native && entry && !facts.faulted) {
      if (facts.final && (previous || this.runtime.hasNativePublication(owner))) {
        if (inventory) this.retireDescendants(inventory);
        else if (nested === undefined) this.retireDescendants("absent");
      }
      if (this.liveOwner) facts = this.runtime.checkNative(facts, owner, {recording: observed, read});
    }
    const revision = entry && !facts.faulted && (layout === "flat" || previous || this.runtime.hasNativePublication(this.facts))
      ? this.runtime.reconcileActivity(this, entry, facts, read, observed, previous, saved) : undefined;
    const continuity = revision && entry ? {id: entry.id, code: entry.code, disclosures: revision.disclosures} : previous ? prior : undefined;
    const flat = layout === "flat" ? revision?.publication : undefined;

    const previousOutput = this.committed?.publication.output;
    const output = previousOutput?.disclosureKey === facts.output?.disclosureKey ? previousOutput : facts.output;
    const header = {final: facts.final, available: facts.available,
      hasChildToolActivity: facts.hasChildToolActivity, outcome: facts.outcome, output, incomplete: facts.incomplete,
      continuation: isContinuation(entry?.code), stopRequested: entry?.code?.startsWith("stop:") === true};

    const {body, options} = selectBodies(facts, this.committed?.options, saved,
      entry && this.liveOwner ? inventory : undefined, this.recovery);

    const decoders = new Set<symbol>();
    const summaries = new Map<string, ChildSummary>();
    // A replacement can still describe the same direct call. Its Flat rows
    // cannot borrow the original delivery’s private submission by ID.
    const unverifiedFlat = this.native && !revision?.witnessed && this.liveOwner;
    const normalize = (record: ActivityRecord, key: symbol, matched: MatchedTerminal | undefined,
      preview: SavedActivityPreview | undefined, code?: CodeInvocationSummary, nested?: CompletedInput, args?: unknown, recordedOnly = false): ChildSummary => {
      const live = recordedOnly ? undefined : this.runtime.request(this.facts, record, facts);
      const id = facts.realId(record);
      const addressed = id && recorded.has(id);
      const stored = addressed ? recorded.get(id) : args ? {ordinal: record.ordinal, name: record.name, args, supplied: true} : undefined;
      const conflict = addressed && stored?.name !== record.name;
      const submission = live?.start.submission ?? nested?.start?.submission;
      const request = submission ?? (conflict ? undefined : stored?.supplied
        ? recordedRequest(preview?.retainedRequest?.args ?? stored.args) : argumentPreview(record.preview));
      const parametersForCall = live ? live.parameters : nested ? nested.parameters : recording || saved
        ? parametersAt(parameters, record.name) : this.liveOwner ? this.previewParameters.get(key) ?? null : undefined;
      const result = matched ? this.runtime.report(matched, facts) : nested?.report;
      // Only a retained record can keep a comparison. A preview or one-time observation cannot extend its own lifetime.
      let decoder: CallIngress | undefined;
      if (!submission && request && stored?.supplied && (preview?.retainedRequest || recording)) {
        decoder = this.childDecoders.get(key);
        if (!decoder) {
          const fresh = decoder = new CallIngress();
          batch.stage(() => this.childDecoders.set(key, fresh));
        }
        decoders.add(key);
      }
      const summary = childSummary(record, facts.final, {request, result, parameters: parametersForCall,
        body: preview?.body ?? (record.id && facts.suspended(record.id) ? "unknown" : undefined),
        savedShell: preview?.shellReceipt, code, missingShell: this.missingShell}, decoder, batch);
      let patch: PatchSource | undefined;
      if (request && summary.targets?.some(target => target.kind)) {
        const ordinal = stored?.ordinal;
        if (request instanceof SubmittedRequest) patch = {kind: "live", ordinal};
        else if (request.source === "preview") patch = {kind: "preview", ordinal};
        else if (ordinal !== undefined) patch = {kind: "recorded", ordinal};
      }
      const details = patch ? {summary, patch} : {summary};
      if (id) summaries.set(id, details);
      return details;
    };
    const scripts = new Map<string, CodeInvocationSummary>();
    const script = (id: string, outcome: CodeInvocationSummary["outcome"], identified: boolean, receipt: string | undefined,
      direct: readonly ToolSummary[] | undefined) => {
      scripts.set(id, {activity: {...summarizeActivity(direct, "settled"), cell: outcome?.cell, receipt}, outcome, identified});
    };
    // A retained scope and its promoted contribution consume the same child facts.
    // Resolve innermost scopes first, independently of the selected layout.
    if (saved) for (const [record, {scope}] of [...saved.children].reverse()) {
      if (!scope || !record.id) continue;
      const direct = scope.records.map(child => {
        const matched = facts.matchedChild(child, this.facts);
        return normalize(child, facts.slotKey(child), matched, scope.previews?.get(child), child.id ? scripts.get(child.id) : undefined).summary;
      });
      script(record.id, scope.outcome, !scope.continuation, scope.continuation?.caption, direct);
    }
    if (flat) for (const {record, code} of flat.rows) {
      if (!code || scripts.has(record.id)) continue;
      const direct = code.members?.map(({record, input, preview, args}) =>
        normalize(record, facts.slotKey(record), input?.matched, preview, scripts.get(record.id), input, args).summary);
      script(record.id, code.outcome, code.identified, code.receipt, direct);
    }
    const present = (record: ActivityRecord, key: symbol, matched: MatchedTerminal | undefined,
      input: CompletedInput | undefined, preview: SavedActivityPreview | undefined, args?: unknown, promoted = false): ChildPresentation => {
      const id = facts.realId(record);
      const recordedOnly = promoted && unverifiedFlat;
      const local = id && !recordedOnly ? summaries.get(id) : undefined;
      // A replacement still supplies its own direct preview, even though its Flat rows cannot use the live summary.
      const directPreview = recordedOnly && id ? facts.member(id)?.preview : undefined;
      const selected = directPreview === undefined ? record : {...record, preview: directPreview};
      const details = local ?? normalize(selected, key, matched, preview, id ? scripts.get(id) : undefined, input, args, recordedOnly);
      // Equal text must not reuse a row prepared under different execution ownership.
      return {key, id: record.id, record, withExecution: this.liveOwner, ...details,
        body: body(key, record.id, input, matched, preview), linkedImages: !!preview?.withEmittedImages,
        ...(preview?.providerFailure ? {providerFailure: preview.providerFailure} : {}),
        ...(record.id && options.get(key)?.matched && facts.suspended(record.id) ? {suspended: true} : {})};
    };
    const children = facts.records?.map(record => {
      const matched = facts.matched(record, this.facts);
      return present(record, facts.slotKey(record), matched, matched && this.runtime.input(matched, facts), saved?.snapshot?.previews.get(record));
    });
    const activity: ActivityPresentation | undefined = flat && {
      disclosures: flat.disclosures, outcome: flat.outcome, output: flat.output ?? facts.output,
      rows: flat.rows.map(({record, input, args, preview, groupingBoundary}) => ({
        ...present(record, flat.disclosures.key(record.id), input?.matched, input, preview, args, true),
        id: record.id, groupingBoundary,
      })),
      scripts: flat.scripts.map(({id, name, callPath, after, failure, input, preview}) => ({id, name, callPath, after, failure,
        body: body(flat.disclosures.key(id), id, input, input?.matched, preview?.content.length ? preview : undefined)})),
    };
    if (!read.valid() || this.facts !== owner) return;
    if (!saved?.inventory) this.withdrawRetained(retained => {
      const request = recorded.get(retained.id);
      return !request?.supplied || request.name !== retained.name;
    });
    // A lost input cannot keep comparison text.
    for (const [key, decoder] of this.childDecoders) if (!decoders.has(key)) decoder.dropComparisons();
    batch.stage(() => this.releaseDecoders(decoders));
    const publication = {children, activity, ...header};
    const changed = this.suspended || !isDeepStrictEqual(this.committed?.publication, publication);
    const prepared = {source: entry, publication: changed ? publication : this.committed!.publication, options};
    this.stagePublication(batch, continuity, prepared, changed);
  }

  private stagePublication(batch: CallBatch, continuity: CodemodeParent["continuity"], prepared: PreparedCode, changed: boolean) {
    const install = () => {
      this.continuity = continuity;
      this.suspended = false;
      this.committed = prepared;
      if (!changed) return;
      if (this.displayOutput?.source !== prepared.publication.output) this.displayOutput = undefined;
      this.revision++;
    };
    this.draft(batch).prepared = prepared;
    batch.stage(install);
    if (changed) {
      const notify = (send: () => void) => batch.after(() => {
        if (!this.runtime.attached(this) || this.committed?.publication !== prepared.publication) return;
        if (batch.readingMounts) this.runtime.withMountRead(send);
        else send();
      });
      notify(() => this.onSummaryChange());
      notify(() => this.onChange());
    }
  }

  summary(phase: ToolPhase, batch?: CallBatch): CodeInvocationSummary | undefined {
    const prepared = batch?.code.get(this)?.prepared ?? this.visible;
    if (!prepared || !prepared.publication.available && !this.native) return undefined;
    if (prepared.finalSummary) return prepared.finalSummary;
    const current = prepared.publication;
    const activity = summarizeActivity(current.children?.map(child => child.summary), current.final ? "settled" : phase);
    const summary = {activity: {...activity, incomplete: current.incomplete, cell: current.outcome?.cell,
      receipt: current.continuation ? continuationCaption(current.outcome, current.stopRequested, current.output) : undefined}, outcome: current.outcome, identified: !current.continuation};
    if (current.final) prepared.finalSummary = summary;
    return summary;
  }
  private readonly contributions = new WeakMap<readonly ChildPresentation[], Map<symbol, ChildPresentation | null>>();
  contribution(key: symbol, flat: boolean) {
    const current = this.current;
    const rows = flat ? current?.activity?.rows : current?.children;
    if (!rows) return;
    let index = this.contributions.get(rows);
    if (!index) {
      index = new Map();
      for (const row of rows) index.set(row.key, index.has(row.key) ? null : row);
      this.contributions.set(rows, index);
    }
    return index.get(key)?.summary;
  }

  activityPublication(batch?: CallBatch): ActivityPresentation | undefined {
    return this.supported(batch) ? (batch ? this.publication(batch) : this.current)?.activity : undefined;
  }
  ownsPublication(publication: ActivityPresentation): boolean { return this.current?.activity === publication; }

  // Runtime checks use the selected delivery, not an earlier permission.
  private atUse<T extends boolean | ActivityMetadata>(check: (prepared: PreparedCode, source: ParentSource, current: () => boolean) => T,
    native?: (source: ParentSource | undefined, current: () => boolean) => T): T | boolean {
    if (this.native && !native) return true;
    const prepared = this.visible, source = prepared?.source;
    const {facts} = this;
    const current = () => this.visible === prepared && this.facts === facts && this.runtime.attached(this);
    try {
      const value = this.native ? native?.(source, current) : source && check(prepared, source, current);
      if (value && current()) return value;
    } catch { /* An inconclusive check cannot supply content or transfer a fold. */ }
    return false;
  }

  permitsDisclosure(id: string | undefined): boolean {
    return this.atUse((_, source, current) => {
      const delivery = this.runtime.localDelivery(this, source, current);
      if (!delivery) return false;
      if (!id) return true;
      const member = this.facts.member(id);
      const nested = delivery.message.nestedCalls;
      if (member && isRecord(nested) && Array.isArray(nested.calls) && sameMember(member, nested.calls[member.ordinal]))
        return true;
      // A moved member can keep its control even if this inspection retires a sibling.
      const saved = this.runtime.inspectUse(this, source, current);
      return !!member && saved?.inventory?.byId.get(id)?.record.name === member.name;
    });
  }

  private localPatch(child: ChildPresentation) {
    const option = this.visible?.options.get(child.key);
    return child.patch?.kind === "live" && this.native && option?.input && option.address ? option : undefined;
  }

  // Only an embedded diff can rely on the surrounding preview or native activity handoff.
  needsPatchCheck(child: ChildPresentation) {
    if (child.patch?.kind === "recorded") return !this.visible?.options.get(child.key)?.preview?.retainedRequest;
    return !this.localPatch(child);
  }

  private permitsPatchInput(child: ChildPresentation, patch: PatchSource, row: Omit<RecordedActivity, "record">,
    source: ParentSource | undefined, current: () => boolean, calls: readonly unknown[], complete: unknown): boolean {
    const {record} = child;
    if (patch.kind === "preview") return row.args === undefined && !row.argumentIssue;
    if (patch.kind === "live") {
      const selection = this.facts;
      let member = record, input = row;
      // Only the enclosing requests matter here. A reply may expire or move to another trace.
      for (;;) {
        const live = this.runtime.request(this.facts, member, selection);
        if (!member.id || !live || checkRequest(live.start, input, live.args, true) !== "match") return false;
        const id = selection.requestParent(member.id);
        if (id === selection.parentId) return true;
        const parent = id && selection.member(id);
        if (!parent) return false;
        const args = recordedAt(calls[parent.ordinal], parent.ordinal, complete, {use: "request", expected: parent});
        if (!args || !current()) {
          if (source && current()) this.runtime.inspectUse(this, source, current);
          return false;
        }
        if (requestDeleted(args)) this.runtime.withdrawRequest(this.facts, args.record.id);
        member = parent; input = args;
      }
    }
    const request = recordedRequest(row.args);
    if (!request) return false;
    const parameters = parametersAt(source?.parameters, record.name);
    return isDeepStrictEqual(childSummary(record, true, {request, parameters, result: undefined}).targets, child.summary.targets);
  }

  private permitsUnaddressed(record: ActivityRecord, patch: PatchSource, nested: unknown, current: () => boolean) {
    const id = this.facts.realId(record);
    if (!id) return patch.kind === "preview";
    const observed = unaddressedRequest(nested, id, record.name);
    if (!current()) return false;
    if (observed === "withdrawn") this.runtime.withdrawRequest(this.facts, id);
    if (observed !== "absent") return false;
    if (patch.kind === "preview") return true;
    const live = this.runtime.request(this.facts, record);
    return !!live && !live.start.requiresArguments;
  }

  private retireMember(id: string, direct: boolean) {
    if (!this.facts.final) return;
    if (direct) this.facts.retire(candidate => candidate === id);
    this.retireCalls((candidate, _, child) => candidate === id && child === direct);
  }

  private checkRecord(child: ChildPresentation, use: "metadata" | "preview" | PatchSource): boolean | ActivityMetadata {
    const {record} = child;
    const patch = typeof use === "string" ? undefined : use;
    const direct = this.native && !("groupingBoundary" in child);
    const check = (message: Record<string, unknown>, source: ParentSource | undefined, current: () => boolean) => {
      // Flat rows have recorder positions. Look up the direct slot in the selected native list.
      const selection = this.facts;
      const member = direct ? record : this.native && record.id && selection.member(record.id);
      const preview = use === "preview" || patch?.kind === "preview";
      if (member) {
        const slot = directSlot(message.details, member, selection, use === "metadata" ? "outcome" : "request");
        if (slot === "removed" && member.id && current()) this.retireMember(member.id, true);
        if (!slot || slot === "removed") return false;
        if (direct && use === "metadata") return activityMetadata(slot);
        if (preview && slot.args !== child.summary.preview) return false;
      } else if (preview) return false;
      if (use === "preview") return true;

      const nested = message.nestedCalls;
      if (direct && patch && patch.ordinal === undefined) return this.permitsUnaddressed(record, patch, nested, current);
      const {calls, complete} = isRecord(nested) ? nested : {};
      const ordinal = patch?.ordinal ?? record.ordinal;
      const raw = Array.isArray(calls) && calls[ordinal];
      const recorded = direct ? undefined : recordedAt(raw, ordinal, complete,
        {use: patch ? "request" : "outcome", expected: record, preview: use === "metadata"});
      const row = direct ? isRecord(raw) && raw.id === record.id && raw.name === record.name && recordedArguments(raw, complete) : recorded;
      if (!current()) return false;
      if (!row || !Array.isArray(calls)) {
        if (this.native) {
          const recorder = nested === undefined ? "absent" : readRecordedInventory({calls, complete});
          if (recorder && current()) this.restrictNative(selection, recorder);
        } else if (source) this.runtime.inspectUse(this, source, current);
        return false;
      }
      if (requestDeleted(row) && record.id) {
        this.runtime.withdrawRequest(this.facts, record.id);
        const option = this.visible?.options.get(child.key);
        if (option && retainedAttempt(option))
          this.withdrawRetained(request => request.id === record.id);
      }
      return patch ? this.permitsPatchInput(child, patch, row, source, current, calls, complete) : recorded?.record ?? false;
    };
    return this.atUse((_, source, current) => {
      const delivery = this.runtime.localDelivery(this, source, current);
      return !!delivery && check(delivery.message, source, current);
    }, (source, current) => {
      const message = source ? this.runtime.deliveryMessage(this, source) : this.parent.result;
      if (!isRecord(message)) return false;
      const option = patch && this.localPatch(child);
      const input = option?.input;
      if (!input) return (!source || message === source.message) && check(message, source, current);
      // Standalone Flat diffs need the enclosing requests, not their results.
      const owned = () => this.runtime.ownsLocal(this.facts, input);
      if (!source || !owned()) return false;
      const result = this.runtime.permitsNativeActivity(this, source, message, option.address?.record.id, "request");
      return current() && owned() && this.acceptHandoff(result, owned);
    });
  }

  permitsPatch(child: ChildPresentation, embedded = false): boolean {
    if (!child.patch) return false;
    if (embedded && !this.needsPatchCheck(child)) return true;
    return this.checkRecord(child, child.patch) === true;
  }

  recordedMetadata(child: ChildPresentation): ActivityMetadata | undefined {
    const checked = this.checkRecord(child, "metadata");
    return typeof checked === "object" ? checked : undefined;
  }

  permitsNote(child: ChildPresentation, kind: "provider" | "preview"): boolean {
    if (kind === "preview") return this.checkRecord(child, kind) === true;
    return this.atUse((prepared, source, current) => {
      const option = prepared.options.get(child.key);
      return !!option && !!child.providerFailure &&
        this.runtime.permitsDelivery(this, source, option, current, {diagnostic: child.providerFailure}) === true;
    });
  }

  private acceptHandoff(check: NativeHandoff, owned: () => boolean): boolean {
    if (typeof check === "boolean") return check;
    const {facts} = this;
    if (check.loss === "activity") {
      if (check.recorder) this.restrictNative(facts, check.recorder);
      this.runtime.revokeActivity(facts);
      if (typeof check.child !== "object") return check.child === true && owned();
      check = check.child;
    }
    if (check.loss === "request") this.runtime.withdrawRequest(facts, check.id);
    else this.retireMember(check.id, check.direct);
    return false;
  }

  createBody(key: symbol, token: symbol, expanded: boolean, controls: ToolBodyControls): CompletedBody | undefined {
    const current = () => this.supported() && this.visible?.options.get(key);
    const option = current();
    if (!option || option.token !== token || !this.appearance) return undefined;
    const owned = () => {
      const now = this.visible?.options.get(key);
      return !!now && now.token === token && (!now.matched || this.facts.owns(now.matched)) &&
        (!now.input || this.runtime.ownsLocal(this.facts, now.input));
    };
    if (!owned()) return undefined;
    const start = this.recovery.start(option);
    const needsTool = usesToolResult(start);
    const needsCall = (start === "generic" || start === "retained") && controls.savedRequestFallback &&
      option.preview && !this.recovery.previewStart(option.preview);
    const renderer = (start === "selected" || needsCall) && option.rendererName ? this.runtime.renderer(option.rendererName) : undefined;
    if (!owned()) return undefined;
    const input = !needsTool ? undefined : option.matched ? this.runtime.input(option.matched) : option.input;
    if (needsTool && option.matched && !input) return undefined;
    const permitted = (use: "result" | "preview") => {
      const now = current();
      if (!now || now.token !== token || !owned()) return false;
      try {
        if (!now.address && !now.direct) return this.native;
        const source = this.committed?.source;
        const valid = () => this.runtime.attached(this) && current() === now && owned();
        const check = this.runtime.permitsDelivery(this, source, now, valid, use);
        return valid() && this.acceptHandoff(check, owned);
      } catch { /* A failed local check cannot authorize Pi's fallback either. */ }
      return false;
    };
    const preview = option.preview && (() => {
      const now = current();
      return now ? now.preview : undefined;
    });
    return this.bodies.child(renderer, input, preview, {
      owned, start,
      previewStart: () => this.recovery.previewStart(preview?.()),
      failed: next => {
        const installed = this.committed?.options.get(key);
        if (installed?.token === token) this.recovery.record(installed, next);
      },
      handoff: step => {
        if (permitted(usesToolResult(step) ? "result" : "preview")) return true;
        return false;
      },
    }, expanded, this.appearance, controls);
  }

  private permitsOutput(output: ScriptOutput | undefined, script?: ScriptPresentation) {
    return this.atUse((prepared, source, current) => {
      if (script) {
        const saved = this.runtime.inspectUse(this, source, current);
        const record = saved?.inventory?.byId.get(script.id)?.record;
        if (!saved || !record || record.name !== script.name) return false;
        const scope = saved.children.get(record)?.scope;
        if (output?.content.length) return !!scope?.outcome.isError && isDeepStrictEqual(scope.output, output);
        // A witnessed failure can keep its recorded diagnostic without any delivered output.
        const member = this.facts.member(script.id);
        return !!member && sameMember(member, record) && !!record.error && record.error === script.failure?.error;
      }
      const delivery = output && this.runtime.localDelivery(this, source, current);
      if (!delivery) return false;
      const {message, receipt} = delivery;
      const observed = savedOutput(message, receipt.details);
      return !!observed && receipt.outcome.isError === prepared.publication.outcome?.isError &&
        observed.leadingInformationBlocks === output.leadingInformationBlocks && isDeepStrictEqual(observed.content, output.content);
    });
  }

  createOutput(input: ScriptOutput | OutputPart, expanded: boolean, controls: BodyControls): CompletedBody | undefined {
    const output = this.current?.output;
    const owned = () => this.current?.output === output;
    if (!output || !this.appearance) return undefined;
    const formatted = this.displayOutput?.source === output ? this.displayOutput : {source: output, content: formattedOutput(output)};
    this.displayOutput = formatted;
    const content = formatted.content?.get(input) ?? ("segments" in input ? outputPartContent(output, input) : output.content);
    const details = output.fullOutputPath === undefined ? {} : {fullOutputPath: output.fullOutputPath};
    return this.bodies.text({content, details, isError: this.current?.outcome?.isError === true}, owned, expanded, this.appearance, controls,
      () => this.permitsOutput(output));
  }

  createActivityOutput(publication: ActivityPresentation, controls: BodyControls,
    script: ScriptPresentation | undefined): CompletedBody | undefined {
    const owned = () => this.ownsPublication(publication);
    if (!owned() || !this.appearance) return undefined;
    const output = script ? script.failure?.output : publication.output;
    const content = output ? formattedOutput(output)?.get(output) ?? output.content : undefined;
    const error = script?.failure?.error;
    const visible = content?.length ? content : error ? [{type: "text", text: error}] : undefined;
    if (!visible) return undefined;
    const path = output?.fullOutputPath;
    return this.bodies.text({content: visible, details: path === undefined ? {} : {fullOutputPath: path},
      isError: script ? script.failure !== undefined : publication.outcome.isError}, owned, true, this.appearance, controls,
      () => this.permitsOutput(output, script));
  }
}
