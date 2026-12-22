import { CallBatch } from "./transcript/observation.ts";
import { contentDraw, withExit } from "./transcript/draw.ts";
import type { Component } from "@earendil-works/pi-tui";
import { relatedGroupingPolicy, type GroupingPolicy } from "./grouping-policy.ts";
import { DEFAULT_DISPLAY_LIMITS } from "./display.ts";
import { prepareCheckpoints, withCheckpointDisplay } from "./compaction/pi.ts";
import { DisclosureClock, disclosureMouse, indexDisclosureTargets, interruptedTargets, observeDisclosure, type DisclosureControls, type DisclosureTarget, type Labels, type ReadTargets } from "./navigation.ts";
import type { CodemodePresentation, ItemToolkit } from "./codemode/view.ts";
import type { CodemodeParent } from "./codemode/pi.ts";
import type { CallPath } from "./transcript/associations.ts";
import { failureEmphasisKey, resolveAppearance, type TranscriptAppearance } from "./transcript-appearance.ts";
import { attemptCleanup, combineCleanup, COMPLETE, reportSafely, type CleanupIncomplete, type CleanupOutcome } from "./transcript/hooks.ts";
import { captureChat, messageWindow, type WindowedChat } from "./transcript/native-chat.ts";
import { isTool, matchesToolId, type NativeToolComponent } from "./transcript/native-tool.ts";
import { observeMessages, type AssistantPresentationHandoff } from "./transcript/messages.ts";
import { transcriptOrder, type OrderChange } from "./transcript/order.ts";
import { transcriptGroups, type HeaderChoices } from "./transcript/groups.ts";
import { CallContracts, createSummaryRow, decorateTool, DisclosureGroup, emptyLayoutPlan, MenuLabels, selectHeading, ToolGroup,
  type DecorationAttempt, type LayoutPlan, type RowOptions, type SummaryView, type ToolDecoration } from "./transcript/rows.ts";

export { UnsupportedTranscriptContainerError } from "./transcript/native-chat.ts";
export type { NativeToolComponent } from "./transcript/native-tool.ts";

type Preparation =
  | {kind: "publish"; order: OrderChange; labels: Labels | MenuLabels}
  | {kind: "labels"; owners: ToolDecoration[]};

type CleanupSource = { readonly kind: "tool"; readonly toolName: string } | { readonly kind: "attachment" };

export interface PresentationOptions extends RowOptions {
  grouping?: GroupingPolicy;
  appearance?: TranscriptAppearance;
  showCodeSections?: boolean;
  codemode?: CodemodePresentation;
  onClear?(): void;
  onUnsupported?(toolName: string, error: unknown): void;
  onCleanupIncomplete?(source: CleanupSource, failure: CleanupIncomplete): void;
}
export interface PresentationAttachment {
  (): void;
  replace(options: PresentationOptions): PresentationAttachment;
  bulk(assign: () => void): void;
  delivered(): void;
  orderChanged(): void;
  measuring(): boolean;
  requestRender(): void;
  menuRendered(complete: boolean): void;
  targets: ReadTargets;
  setAppearance(appearance: TranscriptAppearance): void;
}

/** Attach to the actual chat container without owning the editor or footer. */
export function attachTranscriptPresentation(root: unknown, options: PresentationOptions): PresentationAttachment {
  return bindTranscriptPresentation(root, options);
}

interface PresentationHandoff {
  readonly clock: DisclosureClock;
  readonly choices: HeaderChoices;
  readonly layout: string;
  readonly messages: AssistantPresentationHandoff;
  readonly window: WindowedChat | undefined;
}

function bindTranscriptPresentation(root: unknown, options: PresentationOptions, handoff?: PresentationHandoff): PresentationAttachment {
  const chat = captureChat(root, handoff?.window);
  const { container, canWrapDraw, publishesOnDraw } = chat;
  const releases = new Map<Component, () => CleanupOutcome>();
  const declined = new WeakSet<Component>();
  const decorations = new Map<Component, ToolDecoration>();
  // An ID can over-invalidate, but never supplies identity or ownership.
  const due = new Set<ToolDecoration>();
  const displays = new Map<string, Set<ToolDecoration>>();
  const invalidate = (id?: string) => {
    const family = id === undefined ? decorations.values() : displays.get(id);
    if (family) for (const binding of family) due.add(binding);
  };
  let recorded: {messages: CallPath["messages"]; length: number} | undefined;
  const policy: GroupingPolicy = options.grouping ?? relatedGroupingPolicy();
  const { select: selectGroup } = policy;
  let appearance = options.appearance ?? resolveAppearance();
  const wantsActivity = () => canWrapDraw && options.codemode?.runtime.requested() === "flat";
  const showsActivity = () => wantsActivity() && publishesOnDraw();
  let indexed: readonly DisclosureTarget[] | undefined;
  const changedFrame = () => {
    indexed = undefined;
    if (showsActivity()) chat.activityChanged();
  };
  let reconciling = false, placementPending = false;
  let preview: LayoutPlan | undefined;
  const measuring = (): boolean => !!preview || chat.drawing && !frame.drawing;

  let assigning: {superseded: boolean} | undefined;
  let updating = 0;
  const frame = contentDraw(() => options.requestRender(), publishesOnDraw, () => chat.drawing || !!assigning || reconciling);
  function request() { frame.input(); frame.request(); }
  function input() { frame.input(); }
  const reportUnsupported = (name: string, error: unknown) => reportSafely(() => options.onUnsupported?.(name, error));
  const reportCleanup = (source: CleanupSource, outcome: CleanupOutcome) => {
    if (outcome.kind === "cleanup-incomplete") reportSafely(() => options.onCleanupIncomplete?.(source, outcome));
  };
  const readTargets: ReadTargets = (labels, act) => {
    if (!frame.isActive()) return [];
    if (reconciling || updating) return interruptedTargets;
    if (act) {
      const visible = commandTargets();
      if (!visible) return [];
      act(visible);
      return visible;
    }
    const demand = typeof labels === "function" ? new MenuLabels(labels) : labels;
    const current = project(demand);
    if (!current) return interruptedTargets;
    if (demand instanceof MenuLabels && demand.targets) return indexed = demand.targets;
    return visibleTargets(current);
  };
  const controls: DisclosureControls = {
    clock: options.codemode?.clock ?? handoff?.clock ?? new DisclosureClock(),
    readOrder: labels => { readPendingOrder(labels); },
    onDisclosure(reportInput = true) {
      indexed = undefined;
      if (reportInput) frame.input();
    },
    requestRender: request,
    hitDisclosure(path, eligible) {
      const current = commandTargets();
      const hit = current && observeDisclosure(current, path);
      return hit && eligible?.() !== false ? hit : undefined;
    },
    ...disclosureMouse(readTargets, request),
  };
  const messages = observeMessages(container, handoff?.messages, {
    active: frame.isActive, appearance: () => appearance, getTheme: options.getTheme,
    updated: replyUpdated, unsupported: reportUnsupported,
    cleanup: outcome => reportCleanup({ kind: "attachment" }, outcome),
    failed(child, error, rollback) {
      declined.add(child);
      const cleanup = rollback ?? combineCleanup([releaseChild(child), attemptCleanup("group reconciliation", reconcileGroups)]);
      if (cleanup.kind === "complete") reportUnsupported("assistant", error);
      else reportCleanup({ kind: "attachment" }, cleanup);
    },
  });
  const order = transcriptOrder(container, decorations, measuring, messages.isWindowBarrier);
  const layout = options.codemode?.runtime.requested() ?? "native";
  const groups = transcriptGroups({
    layout, choices: handoff?.choices, lastLayout: handoff?.layout,
    options, policy, controls, decorations, showsActivity, measuring, readSummary, appearance: () => appearance,
  });
  const reconcileGroups = () => {
    order.invalidate();
    if (!reconciling) project();
  };

  const toolkit: ItemToolkit = {
    ...controls, measuring, checkReceiver, mountedReceiver: order.mountedReceiver, readSummary,
    row: read => createSummaryRow(read, options, measuring),
    getTheme: () => options.getTheme(),
    get appearance() { return appearance; },
    showScriptSections: options.showCodeSections === true,
    get limits() { return options.displayLimits ?? DEFAULT_DISPLAY_LIMITS; },
    placementFailed() {
      placementPending = true;
      chat.placementFailed();
    },
    activityChanged() { indexed = undefined; },
    selectGroup,
    group(key, source, members, parent, indent) {
      const header: DisclosureGroup = new DisclosureGroup((width, plan) => {
        const span = plan?.menu?.nested.get(header);
        const view = plan ? "layout" : readSummary(source);
        const facts = selectHeading(span?.members ?? members(), view, plan);
        const columns = plan?.menu ? plan.menu.parent(parent()) ? 4 : 2 : indent();
        return facts ? groups.render(key, facts, span?.expanded ?? header.expanded, width, columns) : ["Tool calls"];
      }, controls, options, parent, measuring);
      return header;
    },
  };

  const unpublishTool = (child: NativeToolComponent, binding: ToolDecoration, id: string): CleanupOutcome => {
    if (decorations.get(child) !== binding) return COMPLETE;
    order.invalidate();
    releases.delete(child);
    decorations.delete(child);
    const family = displays.get(id)!;
    family.delete(binding);
    due.delete(binding);
    invalidate(id);
    if (!family.size) displays.delete(id);
    options.calls?.release(child);
    indexed = undefined;
    order.retireScope(child);
    groups.withdraw(child);
    return combineCleanup([
      attemptCleanup("group membership", () => groups.remove(child)),
      attemptCleanup("Code controls", () => { if (frame.isActive()) options.codemode?.retire(child); }),
    ]);
  };
  const releaseChild = (child: Component): CleanupOutcome => {
    const appearance = messages.releaseAppearance(child);
    const release = releases.get(child);
    if (!release) return appearance;
    order.invalidate();
    releases.delete(child);
    return combineCleanup([appearance, attemptCleanup("component release", release)]);
  };

  const observe = (child: Component, acquiring: () => boolean): void => {
    if (!isTool(child)) {
      if (!acquiring()) return;
      const release = messages.observe(child);
      if (release && acquiring()) releases.set(child, release);
      else if (release) reportCleanup({kind: "attachment"}, attemptCleanup("message binding", release));
      return;
    }
    if (!acquiring()) return;

    const name = child.toolName;
    const id = child.toolCallId;
    // Even an unsupported native card can share an ID with a displayed call.
    invalidate(id);
    let decorated: ToolDecoration | undefined;
    const attachCodeScope = () => {
      if (!decorated || !options.codemode) return;
      const binding = decorated, parent = options.codemode.runtime.bind(child);
      if (!parent || !owns(binding)) return;
      binding.setCode(parent);
      if (!canWrapDraw || !owns(binding) || order.scopeOf(child)) return;
      const scope = options.codemode.attach(parent, binding.target, toolkit,
        () => binding.group?.header?.expanded ?? true);
      order.attach(scope);
      binding.setProjection(scope);
    };
    const failed = (error: unknown, cleanup: CleanupOutcome) => {
      const published = decorated !== undefined && decorations.get(child) === decorated;
      if (published || acquiring()) declined.add(child);
      const outcomes = [cleanup, decorated ? unpublishTool(child, decorated, id) : COMPLETE];
      if (published) outcomes.push(attemptCleanup("group reconciliation", reconcileGroups));
      const outcome = combineCleanup(outcomes);
      if (outcome.kind === "complete") reportUnsupported(name, error);
      else reportCleanup({ kind: "tool", toolName: name }, outcome);
    };
    let attempt: DecorationAttempt;
    try {
      attempt = decorateTool(child, {
        controls, options, readSummary, checkReceiver, acquiring,
        appearance: () => appearance, copied: order.copied, onFailure: failed,
        plan: () => preview, measuring,
        onCodeChange() {
          indexed = undefined;
          if (!options.codemode?.runtime.observingMounts && owns(decorated)) due.add(decorated);
        },
        changing() {
          updating++;
          return () => { updating--; };
        },
        invalidated() {
          invalidate(id);
          if (frame.drawing && !reconciling) frame.changed();
        },
        onUpdate(data) {
          attachCodeScope();
          if (data) {
            input();
            if (!decorated?.code && (!options.calls || measuring() && !decorated?.installed?.occurrence)) frame.changed();
          }
        },
      });
    }
    catch (error) {
      if (acquiring()) declined.add(child);
      reportUnsupported(name, error);
      return;
    }
    if (attempt.kind === "cancelled") return;
    if (attempt.kind !== "decorated") {
      failed(attempt.error, attempt.kind === "native" ? COMPLETE : attempt.cleanup);
      return;
    }
    const binding = attempt.binding;
    if (!acquiring()) {
      reportCleanup({kind: "tool", toolName: name}, binding.release());
      return;
    }
    decorated = binding;
    try {
      const family = displays.get(id) ?? new Set();
      displays.set(id, family);
      family.add(binding);
      invalidate(id);
      decorations.set(child, binding);
      releases.set(child, () => combineCleanup([binding.release(), unpublishTool(child, binding, id)]));
      attachCodeScope();
      if (options.codemode && canWrapDraw && owns(binding)) order.expose(child, controls.clock, checkReceiver, () => !assigning?.superseded);
    } catch (error) { failed(error, binding.isActive() ? binding.release() : COMPLETE); }
  };

  // Reserve this mount before reading the host. Removal consumes the reservation
  // just like an installed release; a remount gets its own, independent owner.
  const observeSafely = (child: Component) => {
    if (!frame.isActive() || releases.has(child) || declined.has(child)) return;
    const reservation = () => COMPLETE;
    releases.set(child, reservation);
    const acquiring = () => frame.isActive() && releases.get(child) === reservation;
    try { discover(() => observe(child, acquiring)); }
    catch (error) {
      if (acquiring()) declined.add(child);
      reportUnsupported("component", error);
    } finally {
      if (releases.get(child) === reservation) releases.delete(child);
    }
  };

  function replyUpdated(roleChanged: boolean) {
    if (!roleChanged) return;
    placementPending = true;
    if (!publishesOnDraw()) project();
    request();
  }
  function readPendingOrder(labels: Labels = "all") {
    if (!frame.drawing && !chat.drawing && !reconciling && !assigning)
      return project(labels);
    return;
  }
  function commandTargets() {
    if (!frame.isActive() || reconciling || updating) return;
    const current = project("none");
    if (current) return indexed ?? visibleTargets(current);
  }
  function checkReceiver(source: NativeToolComponent) {
    if (!frame.isActive()) return false;
    if (!frame.drawing && !chat.drawing && !reconciling && !assigning && !project("none")) return false;
    return order.mountedReceiver(source);
  }

  function discover<T>(read: () => T, failed?: () => void): T {
    const outer = reconciling;
    reconciling = true;
    try { return read(); }
    catch (error) {
      failed?.();
      throw error;
    } finally {
      reconciling = outer;
    }
  }

  function owns(owner: ToolDecoration | undefined): owner is ToolDecoration {
    return !!owner && owner.isActive() && decorations.get(owner.source) === owner;
  }

  // Pi publishes the session entry after delivering the card. An append can
  // settle an earlier yield as well as the call named in the new record.
  function noticeEntries(batch: CallBatch, path: CallPath) {
    const {messages} = path;
    const previous = recorded;
    if (!previous || messages !== previous.messages) {
      if (!previous || previous.length || messages.length) invalidate();
    } else if (messages.length > previous.length) {
      for (let i = previous.length; i < messages.length; i++) {
        const keys = messages[i]!.keys;
        if (keys?.kind === "result") invalidate(keys.id);
        if (keys?.kind === "assistant") for (const slot of keys.slots ?? []) invalidate(slot.identity.id);
      }
      for (const scope of order.scopes()) if (scope.binding.awaitingReply) invalidate(scope.binding.facts.parentId);
    } else return;
    const length = messages.length;
    batch.stage(() => { recorded = {messages, length}; });
  }

  function readSummary(target: NativeToolComponent | ToolGroup): SummaryView | undefined {
    if (reconciling || updating) return;
    if (!frame.isActive() || frame.drawing || chat.drawing) return "layout";
    if (!assigning) {
      if (!due.size && !placementPending && order.drawOrder()) return "layout";
      return project() ? "layout" : undefined;
    }
    const owners = target instanceof ToolGroup
      ? target.members.map(member => decorations.get(member.source))
      : [decorations.get(target)];
    if (!owners.every(owns)) return;
    const changed = new Set<ToolDecoration>();
    for (const owner of owners) {
      if (!due.has(owner) || changed.has(owner)) continue;
      changed.add(owner);
      // A shared ID marks candidates. Only copies of the same call share this label read.
      const call = owner.installed?.occurrence;
      if (call) for (const copy of displays.get(owner.source.toolCallId)!)
        if (due.has(copy) && copy.installed?.occurrence === call) changed.add(copy);
    }
    if (!changed.size) return "current";
    return discover(() => prepare({kind: "labels", owners: [...changed]}) ? "current" : undefined);
  }

  const retireMissing = (present: ReadonlySet<Component>) => {
    for (const child of [...releases.keys(), ...messages.styled()]) {
      if (!present.has(child)) reportCleanup({ kind: "attachment" }, releaseChild(child));
    }
  };

  type Replies = ReturnType<typeof messages.prepare>;

  function arrange(current: readonly Component[], layout: LayoutPlan, replies: Replies,
      batch: CallBatch, owners: readonly ToolDecoration[], change: OrderChange, menu?: MenuLabels) {
    if (menu) layout.menu = menu;
    preview = layout;
    let targets: readonly DisclosureTarget[] | undefined;
    try {
      const changed = owners.flatMap(owner => order.scopeOf(owner.source) ?? []);
      const rebuild = change.kind === "rebuild" || batch.regroup || placementPending ||
        groups.placementChanged(changed, batch);
      for (const scope of rebuild || menu ? order.scopes() : changed) {
        if (!batch.current()) return;
        scope.planPlacement(showsActivity(), batch, layout);
      }
      if (rebuild || change.added.length) {
        groups.plan(current, layout, batch, replies.role, rebuild ? undefined : change.added);
        batch.after(changedFrame);
      }
      batch.stage(() => { placementPending = false; });
      if (menu && batch.current()) targets = visibleTargets(current, layout);
    } finally {
      preview = undefined;
    }
    if (menu && targets && batch.current()) menu.supply(targets, batch, layout);
  }

  function prepare(request: Preparation, start?: CallBatch) {
    const change = request.kind === "publish" ? request.order : undefined;
    const current = change?.current ?? order.sourceChildren();
    const focused = request.kind === "labels";
    const mounts = options.codemode?.runtime.observeMounts(current, frame.isActive);
    const active = () => frame.isActive() && (!mounts || mounts.current());
    const history = options.calls?.prepare(mounts?.entries, mounts?.calls, active);
    const batch = start ?? new CallBatch(frame.isActive);
    const valid = history?.current ?? active;
    batch.require(valid);
    if (!valid()) return;
    if (mounts?.calls) noticeEntries(batch, mounts.calls);
    const owners = focused ? request.owners : [...due];
    const contracts = new CallContracts();
    const ready: (() => void)[] = [];
    const parents: CodemodeParent[] = [];
    const demand = focused ? "all" : request.labels;
    // Consume only this batch. Deliveries during paint belong to the next one.
    for (const owner of owners) due.delete(owner);
    let published = false;
    try {
      for (const owner of owners) {
        if (!owns(owner)) continue;
        const pending = owner.observe(history, contracts, batch, demand);
        if (pending) ready.push(pending.finish);
        if (owner.code) parents.push(owner.code);
      }
      if (mounts && !mounts.refresh(batch, parents)) return;
      for (const finish of ready) finish();
      if (!valid()) return;
      if (focused) {
        if (batch.regroup || parents.length) batch.stage(() => { placementPending = true; });
      } else {
        const replies = messages.prepare(batch);
        if (replies.changed) batch.regroup = true;
        arrange(current, batch.layout!, replies, batch, owners, request.order,
          demand instanceof MenuLabels ? demand : undefined);
      }
      if (change && !change.matches()) return;
      published = batch.publish() === "current";
      return published ? current : undefined;
    } finally {
      for (const owner of owners)
        if ((!published || owner.summaryPending) && owns(owner)) due.add(owner);
    }
  }

  let retiring: CleanupSource | undefined;
  function project(labels: Labels | MenuLabels = "all") {
    if (!frame.isActive() || reconciling) return;
    const cleanup = retiring;
    retiring = undefined;
    try {
      return withExit(() => discover(publish), () => frame.flush());
    } catch (error) {
      order.invalidate();
      if (cleanup) reportCleanup(cleanup, {kind: "cleanup-incomplete", failures: [{slot: "transcript reconciliation", error}]});
      throw error;
    }

    function publish() {
      const batch = new CallBatch(frame.isActive);
      batch.layout = emptyLayoutPlan();
      prepareCheckpoints(container);
      const change = order.drawOrder() ?? order.reconcile(batch, (child, insertion) => {
        if (options.calls && isTool(child)) options.calls.bind(child, insertion, frame.isActive);
        observeSafely(child);
      }, retireMissing, groups.withdraw);
      if (change?.kind === "rebuild" && options.codemode)
        options.codemode.prune(new Set(change.current.filter(isTool).filter(child => decorations.has(child))));
      const current = change && prepare({kind: "publish", order: change, labels}, batch);
      if (!current) {
        order.invalidate();
        if (frame.drawing) frame.changed();
      }
      return current;
    }
  }

  function draw<T>(paint: () => T): T {
    if (!frame.isActive() || frame.drawing || chat.drawing) return paint();
    frame.begin();
    try {
      project();
      return withCheckpointDisplay(container, paint);
    } finally { frame.finish(); }
  }

  function measureLayout<T>(read: () => T): T {
    if (!frame.isActive() || frame.drawing || chat.drawing || reconciling) return read();
    if (due.size || placementPending || messages.pending || !order.drawOrder()) project();
    try { return chat.preparing(() => withCheckpointDisplay(container, read)); }
    finally { frame.flush(); }
  }

  const clearDecorations = () => {
    recorded = undefined;
    const outcomes: CleanupOutcome[] = [];
    for (const child of [...releases.keys(), ...messages.styled()])
      outcomes.push(attemptCleanup("component release", () => releaseChild(child)));
    groups.endRun();
    return combineCleanup(outcomes);
  };
  // Bulk disclosure can address a newly mounted row before the next frame.
  const didMount = (child: Component, replacement?: () => Component | undefined) => {
    input();
    const adopt = order.mounted(child, replacement);
    observeSafely(child);
    adopt?.();
    if (!publishesOnDraw()) project();
  };
  const removed = (child: Component) => {
    input();
    child = order.sourceOf(child);
    if (isTool(child)) invalidate(child.toolCallId);
    order.removeSlot(child);
    const binding = decorations.get(child);
    const source: CleanupSource = binding ? { kind: "tool", toolName: binding.toolName } : { kind: "attachment" };
    const cleanup = releaseChild(child);
    const deferred = publishesOnDraw();
    if (deferred) retiring = retiring ? {kind: "attachment"} : source;
    const reconciled = deferred ? COMPLETE : attemptCleanup("transcript reconciliation", () => { project(); });
    reportCleanup(source, combineCleanup([cleanup, reconciled]));
    frame.changed();
  };
  const clear = (nativeClear: () => void) => {
    input();
    options.onClear?.();
    const cleanup = combineCleanup([attemptCleanup("projected slots", order.unproject), clearDecorations()]);
    try { nativeClear(); }
    finally {
      const reconciled = attemptCleanup("transcript reconciliation", () => { project(); });
      reportCleanup({ kind: "attachment" }, combineCleanup([cleanup, reconciled]));
    }
  };

  let releaseMountReader: (() => void) | undefined;
  const unmount = () => {
    if (!frame.isActive()) return COMPLETE;
    indexed = undefined;
    if (options.calls?.onChange === invalidate) options.calls.onChange = undefined;
    frame.detach();
    order.reset();
    groups.reset();
    const cleanup = combineCleanup([
      attemptCleanup("Code mount reader", () => releaseMountReader?.()),
      attemptCleanup("projected slots", order.unproject),
      attemptCleanup("Code presentation", () => options.codemode?.suspend()),
      clearDecorations(),
      chat.release(),
    ]);
    reportCleanup({ kind: "attachment" }, cleanup);
    return cleanup;
  };
  const release = () => chat.retireOutput(unmount);
  try {
    if (options.calls) options.calls.onChange = invalidate;
    releaseMountReader = options.codemode?.runtime.observeCurrentMounts((ids, collect) => {
      const current = order.sourceChildren();
      return collect(current.filter((child): child is NativeToolComponent => matchesToolId(child, ids)));
    });
    chat.install({
      active: frame.isActive, mounted: didMount, slot: order.slot, sourceOf: order.sourceOf, removed, clear, project, draw,
      measureLayout,
      materialized(child) { order.orderChanged(); observeSafely(child); },
      measure(child, width) {
        const height = messages.measure(child, width);
        if (height !== undefined) return height;

        // Unrecognized factories still need the same binding and render as a mounted row.
        const release = messages.observe(child);
        try { return child.render(width).length; }
        finally {
          reportCleanup({ kind: "attachment" }, combineCleanup([
            messages.releaseAppearance(child), attemptCleanup("message measurement", () => release?.()),
          ]));
        }
      },
      windowMoved() { order.windowMoved(retireMissing); },
      tracksActivity: showsActivity, requestRender: request,
    }, wantsActivity());
    project();
  } catch (error) {
    release();
    throw error;
  }

  function visibleTargets(current: readonly Component[] = order.sourceChildren(), plan?: LayoutPlan): readonly DisclosureTarget[] {
    const visible: DisclosureTarget[] = [];
    const seenGroups = new Set<DisclosureTarget>();
    const add = (target: DisclosureTarget) => {
      if (target.kind === "group") {
        if (seenGroups.has(target)) return;
        seenGroups.add(target);
      }
      visible.push(target);
    };
    const include = (member: import("./transcript/rows.ts").GroupMember, target: DisclosureTarget) => {
      const proposed = plan?.groups.get(member);
      const group = proposed === undefined ? target.parent : proposed;
      const decision = group instanceof ToolGroup ? plan?.headers.get(group) : undefined;
      const parent = decision && !decision.prefix && decision.members.length < 2 ? undefined : group;
      plan?.menu?.parents.set(target, parent ?? undefined);
      if (parent) add(parent);
      if (parent && !(decision?.expanded ?? parent.expanded)) return false;
      add(target);
      return true;
    };
    for (const child of current) {
      const scope = order.scopeOf(child);
      const promoted = plan?.promoted.get(child);
      if (promoted) {
        for (const row of promoted) if (include(row, row)) for (const section of plan!.sections.get(row) ?? []) {
          plan?.menu?.parents.set(section, plan.menu.parent(row));
          add(section);
        }
        continue;
      }
      if (!plan && scope?.hasPromotedActivity) {
        for (const target of scope.targets()) add(target);
        continue;
      }
      const member = decorations.get(child);
      if (!member || !include(member, member.target)) continue;
      if (plan) {
        if (member.expanded) visible.push(...plan.details.get(child) ?? []);
      } else visible.push(...scope?.targets() ?? []);
    }
    if (indexed?.length === visible.length && visible.every((target, i) => indexed![i] === target)) return indexed;
    const next = indexDisclosureTargets(visible);
    if (!measuring()) indexed = next;
    return next;
  }

  return Object.assign(() => { release(); }, {
    orderChanged() { order.orderChanged(); invalidate(); },
    measuring, requestRender: frame.request, menuRendered: frame.menu,
    delivered() {
      if (frame.isActive()) frame.delivered();
    },
    bulk(assign: () => void) {
      if (!frame.isActive()) return assign();
      const outer = assigning;
      if (outer) outer.superseded = true;
      input();
      assigning = {superseded: false};
      withExit(() => {
        project("none");
        assign();
      }, () => {
        assigning = outer;
        if (frame.isActive() && !outer) project("none");
      });
    },
    replace(next: PresentationOptions): PresentationAttachment {
      if (!frame.isActive()) throw new Error("Cannot replace a detached transcript presentation");
      const successor = { clock: controls.clock, choices: groups.snapshot(), layout, messages: messages.handoff(), window: messageWindow(container) };
      return chat.retireOutput(() => {
        const cleanup = unmount();
        return bindTranscriptPresentation(root, next, cleanup.kind === "complete" ? successor : undefined);
      });
    },
    setAppearance(next: TranscriptAppearance): void {
      const before = appearance.layout, after = next.layout;
      const messagesChanged = next.preset !== appearance.preset || before.userMessageBackground !== after.userMessageBackground ||
        before.userMessagePadding !== after.userMessagePadding || before.blockSpacing !== after.blockSpacing;
      if (!frame.isActive() || !messagesChanged && before.toolOutputSpacing === after.toolOutputSpacing && next.toolRows.style === appearance.toolRows.style &&
        next.toolRows.captionFormat === appearance.toolRows.captionFormat &&
        failureEmphasisKey(next.toolRows.failureEmphasis) === failureEmphasisKey(appearance.toolRows.failureEmphasis)) return;
      appearance = next;
      if (messagesChanged) messages.repaint(order.sourceChildren());
      changedFrame();
      request();
    },
    targets: readTargets,
  });
}
