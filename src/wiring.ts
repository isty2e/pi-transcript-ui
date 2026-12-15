import type { Component } from "@earendil-works/pi-tui";
import { recognizedToolOperation, type FileCapabilities } from "./classify.ts";
import { relatedGroupingPolicy, type GroupingPolicy } from "./grouping-policy.ts";
import { DEFAULT_DISPLAY_LIMITS } from "./display.ts";
import { describeToolSchema, interpretToolSummary, toolSummaryLine } from "./tool-summary.ts";
import { disclosureMouse, type DisclosureControls, type DisclosureTarget } from "./navigation.ts";
import type { CodemodePresentation, ItemToolkit } from "./codemode/view.ts";
import { codemodeSummary } from "./codemode/summary.ts";
import { recordMountedParent, type CodemodeParent } from "./codemode/pi.ts";
import { failureEmphasisKey, resolveAppearance, type TranscriptAppearance } from "./transcript-appearance.ts";
import { requestDeclaration } from "./schema-capability.ts";
import { attemptCleanup, combineCleanup, COMPLETE, reportSafely, type CleanupIncomplete, type CleanupOutcome } from "./transcript/hooks.ts";
import { captureChat, messageWindow, orderedChat, type WindowedChat } from "./transcript/native-chat.ts";
import { isTool, matchesToolId, type NativeToolComponent } from "./transcript/native-tool.ts";
import { observeMessages, type AssistantPresentationHandoff } from "./transcript/messages.ts";
import { transcriptOrder } from "./transcript/order.ts";
import { transcriptGroups } from "./transcript/groups.ts";
import { createSummaryRow, decorateTool, DisclosureGroup, livePathBase,
  type DecorationAttempt, type RowOptions, type ToolDecoration } from "./transcript/rows.ts";

export { UnsupportedTranscriptContainerError } from "./transcript/native-chat.ts";
export type { NativeToolComponent } from "./transcript/native-tool.ts";

type CleanupSource = { readonly kind: "tool"; readonly toolName: string } | { readonly kind: "attachment" };

export interface PresentationOptions extends RowOptions {
  grouping?: GroupingPolicy;
  appearance?: TranscriptAppearance;
  showCodeSections?: boolean;
  resolveParameters?(toolName: string): unknown;
  codemode?: CodemodePresentation;
  onClear?(): void;
  onUnsupported?(toolName: string, error: unknown): void;
  onCleanupIncomplete?(source: CleanupSource, failure: CleanupIncomplete): void;
}
export interface PresentationAttachment {
  (): void;
  replace(options: PresentationOptions): PresentationAttachment;
  targets(): readonly DisclosureTarget[];
  setAppearance(appearance: TranscriptAppearance): void;
}

/** Attach to the actual chat container without owning the editor or footer. */
export function attachTranscriptPresentation(root: unknown, options: PresentationOptions): PresentationAttachment {
  return bindTranscriptPresentation(root, options);
}

interface PresentationHandoff {
  readonly messages: AssistantPresentationHandoff;
  readonly window: WindowedChat | undefined;
}

function bindTranscriptPresentation(root: unknown, options: PresentationOptions, handoff?: PresentationHandoff): PresentationAttachment {
  const chat = captureChat(root, handoff?.window);
  const { container, canWrapDraw, publishesOnDraw } = chat;
  const releases = new Map<Component, () => CleanupOutcome>();
  const declined = new WeakSet<Component>();
  const decorations = new Map<Component, ToolDecoration>();
  const order = transcriptOrder(container, decorations);
  const policy: GroupingPolicy = options.grouping ?? relatedGroupingPolicy();
  const { select: selectGroup } = policy;
  let appearance = options.appearance ?? resolveAppearance();
  const wantsActivity = () => canWrapDraw && options.codemode?.runtime.requested() === "flat";
  const showsActivity = () => wantsActivity() && publishesOnDraw();
  const changedFrame = () => { if (showsActivity()) chat.activityChanged(); };
  let active = true, reconciling = false;
  let activityDirty = true;
  let roleChangedDuringProjection = false;
  let publishedActivityRevision: number | undefined;

  const reportUnsupported = (name: string, error: unknown) => reportSafely(() => options.onUnsupported?.(name, error));
  const reportCleanup = (source: CleanupSource, outcome: CleanupOutcome) => {
    if (outcome.kind === "cleanup-incomplete") reportSafely(() => options.onCleanupIncomplete?.(source, outcome));
  };
  const controls: DisclosureControls = {
    readOrder: () => readPendingOrder(),
    requestRender: options.requestRender,
    disclose: disclosureMouse(targets, options.requestRender),
  };
  const messages = observeMessages(container, handoff?.messages, {
    active: () => active, appearance: () => appearance, getTheme: options.getTheme,
    regroup: () => reconcile(), unsupported: reportUnsupported,
    cleanup: outcome => reportCleanup({ kind: "attachment" }, outcome),
    failed(child, error, rollback) {
      declined.add(child);
      const cleanup = rollback ?? combineCleanup([releaseChild(child), attemptCleanup("group reconciliation", reconcileGroups)]);
      if (cleanup.kind === "complete") reportUnsupported("assistant", error);
      else reportCleanup({ kind: "attachment" }, cleanup);
    },
  });
  const groups = transcriptGroups({
    options, policy, controls, decorations, showsActivity, appearance: () => appearance, readAssistantRole: messages.role,
  });
  const reconcileGroups = (current: readonly Component[] = order.sourceChildren(), published: ReadonlySet<Component> = order.publishedSources()) => {
    groups.rebuild(current, published);
    changedFrame();
  };

  const toolkit: ItemToolkit = {
    ...controls,
    row: read => createSummaryRow(read, options),
    getTheme: () => options.getTheme(),
    get appearance() { return appearance; },
    showScriptSections: options.showCodeSections === true,
    activityChanged(scope) {
      if (groups.needsPublication(scope)) activityDirty = true;
    },
    describe(record, {input, request, parameters: schema, savedPoll}, parentFinal, activity, previousTarget) {
      const args = request?.args;
      const result = activity?.code
        ? input && record.status !== "running" ? {...input.result, isError: record.status === "error"} : undefined
        : input?.result;
      const {mutation, read, patchParser} = describeToolSchema(schema);
      const patch = request?.complete ? patchParser?.(args) : undefined;
      const caps: FileCapabilities = { mutation, read, patch };
      const nativeCode = !mutation && !read && !patch ? codemodeSummary({toolName: record.name, args, result,
        phase: record.status === "running" && !parentFinal && !result ? "running" : "settled"}) : undefined;
      const summary = interpretToolSummary({toolName: record.name, request, result, savedPoll, parameters: schema, capabilities: caps, previousTarget,
        missingShell: options.missingShell,
        code: activity?.code ?? (nativeCode ? {activity: nativeCode, outcome: undefined} : undefined), recordedDurationMs: record.durationMs,
        pathBase: input && (read || mutation || record.name === "read") ? livePathBase(input.cwd) : undefined,
        lifecycle: {kind: "activity", status: record.status, parentFinal}, preview: record.preview,
        declaredAction: mutation?.action ?? (read ? "Read" : patchParser ? "Patch" : undefined)});
      const groupingRole = selectGroup(record.name, summary.knownOperation);
      return { groupingRole, member: summary, patchRequest: patch, line(width, expanded) {
        const layout = { limits: options.displayLimits ?? DEFAULT_DISPLAY_LIMITS, toolRow: { ...appearance.toolRows, expanded }, width };
        const id = input?.id ?? record.id;
        const intent = id ? options.resolveIntent?.(id) : undefined;
        return toolSummaryLine(summary, { intent, layout });
      } };
    },
    group(key, members, parent, indent) {
      const header: DisclosureGroup = new DisclosureGroup(width => groups.render(key, members(), header.expanded, width, indent()),
        controls, options, parent);
      return header;
    },
  };

  const unpublishTool = (child: NativeToolComponent, binding: ToolDecoration): CleanupOutcome => {
    if (decorations.get(child) !== binding) return COMPLETE;
    order.invalidate();
    releases.delete(child);
    decorations.delete(child);
    if (groups.withdraw(child)) order.scopeOf(child)?.suspend();
    return attemptCleanup("group membership", () => groups.remove(child, binding));
  };
  const releaseChild = (child: Component): CleanupOutcome => {
    const appearance = messages.releaseAppearance(child);
    const release = releases.get(child);
    if (!release) return appearance;
    order.invalidate();
    releases.delete(child);
    return combineCleanup([appearance, attemptCleanup("component release", release)]);
  };

  const observe = (child: Component): void => {
    if (!active || releases.has(child) || declined.has(child)) return;
    if (!isTool(child)) {
      const release = messages.observe(child);
      if (release) releases.set(child, release);
      return;
    }

    let parameters: unknown;
    let capability: FileCapabilities = { mutation: undefined, read: undefined };
    let parsePatch: ReturnType<typeof describeToolSchema>["patchParser"];
    try {
      parameters = options.resolveParameters?.(child.toolName) ?? child.toolDefinition?.parameters;
      const {mutation, read, patchParser} = describeToolSchema(parameters);
      parsePatch = patchParser;
      capability = { mutation, read, get patch() { return parsePatch?.(child.args); } };
    } catch {
      // Opaque definitions retain native fallback.
    }
    let codeBinding: CodemodeParent | undefined;
    const family = requestDeclaration(child.toolName, parameters)?.kind;
    const readGroupingRole = () => {
      const operation = family === "web" || family === "launch" ? decorated?.groupMember().knownOperation
        : recognizedToolOperation(child.toolName, capability);
      return selectGroup(child.toolName, operation ?? (codeBinding?.isCodeInvocation ? "script" : undefined));
    };
    const refresh = () => {
      if (!active || !groups.refresh(child, readGroupingRole)) return;
      if (reconciling) roleChangedDuringProjection = true;
      else reconcile();
    };
    const name = child.toolName;
    let decorated: ToolDecoration | undefined;
    const attachCodeScope = () => {
      if (!decorated || !options.codemode) return;
      const binding = decorated, parent = options.codemode.runtime.bind(child);
      if (!parent) return;
      codeBinding = parent;
      binding.setCode(parent);
      if (!canWrapDraw || order.scopeOf(child)) return;
      const scope = options.codemode.attach(parent, binding.target, toolkit,
        () => !binding.group || binding.group.members.length < 2 || binding.group.expanded);
      order.attach(scope);
      binding.setProjection(scope);
      activityDirty = true;
    };
    const failed = (error: unknown, cleanup: CleanupOutcome) => {
      declined.add(child);
      parsePatch = undefined;
      const published = decorated !== undefined && decorations.get(child) === decorated;
      const outcomes = [cleanup, decorated ? unpublishTool(child, decorated) : COMPLETE];
      if (published) outcomes.push(attemptCleanup("group reconciliation", reconcileGroups));
      const outcome = combineCleanup(outcomes);
      if (outcome.kind === "complete") reportUnsupported(name, error);
      else reportCleanup({ kind: "tool", toolName: name }, outcome);
    };
    let attempt: DecorationAttempt;
    try {
      attempt = decorateTool(child, {
        controls, options, parameters, family, capabilities: capability,
        appearance: () => appearance, copied: order.copied, onFailure: failed,
        onCodeChange: refresh,
        onUpdate() {
          attachCodeScope();
          if (parsePatch || codeBinding || family === "launch" || family === "web") refresh();
        },
      });
    }
    catch (error) {
      declined.add(child);
      reportUnsupported(name, error);
      return;
    }
    if (attempt.kind !== "decorated") {
      failed(attempt.error, attempt.kind === "native" ? COMPLETE : attempt.cleanup);
      return;
    }
    const binding = attempt.binding;
    decorated = binding;
    try {
      decorations.set(child, binding);
      attachCodeScope();
      groups.setRole(child, readGroupingRole());
      releases.set(child, () => {
        parsePatch = undefined;
        return combineCleanup([binding.release(), unpublishTool(child, binding)]);
      });
    } catch (error) { failed(error, binding.release()); }
  };
  const observeSafely = (child: Component) => {
    try { observe(child); }
    catch (error) {
      declined.add(child);
      const cleanup = releaseChild(child);
      if (cleanup.kind === "complete") reportUnsupported("component", error);
      else reportCleanup({ kind: "attachment" }, cleanup);
    }
  };

  const reconcile = () => {
    order.invalidate();
    if (!publishesOnDraw()) project();
    options.requestRender();
  };
  const activityPending = () => options.codemode !== undefined && (activityDirty ||
    (showsActivity() ? publishedActivityRevision !== options.codemode.runtime.activityRevision : groups.hasPromoted));
  const readPendingOrder = (): void => {
    // A direct child read or disclosure action can precede the next chat draw.
    if (!chat.drawing && (order.pending || activityPending())) project();
  };
  const publishActivity = () => {
    activityDirty = false;
    publishedActivityRevision = options.codemode?.runtime.activityRevision;
    return groups.publish(order.scopes());
  };
  const retireMissing = (present: ReadonlySet<Component>) => {
    for (const child of [...releases.keys(), ...messages.styled()]) {
      if (!present.has(child)) reportCleanup({ kind: "attachment" }, releaseChild(child));
    }
  };

  const project = () => {
    if (!active || reconciling) return;
    // A viewport can start inside a group. Reconcile against Pi's complete order, even on lazy hosts.
    const code = options.codemode;
    reconciling = true;
    roleChangedDuringProjection = false;
    try {
      const change = order.reconcile(observeSafely, retireMissing, groups.withdraw);
      if (change.kind === "append") {
        const {added} = change;
        if (code) {
          const mounted = added.filter(isTool);
          if (mounted.length) code.runtime.appendMounts(mounted);
          else code.runtime.publishPendingSaved();
        }
        const activityChanged = activityPending() && publishActivity();
        if (activityChanged || roleChangedDuringProjection) {
          reconcileGroups(order.sourceChildren(), change.previous());
        } else {
          for (const source of added) groups.append(source);
          if (added.length) changedFrame();
        }
        return;
      }

      const {current, published} = change;
      if (code) {
        const mounted = current.filter(isTool);
        code.prune(new Set(mounted.filter(parent => decorations.has(parent))));
        code.runtime.observeMounts(mounted);
      }
      if (showsActivity() || activityPending()) publishActivity();
      reconcileGroups(current, published);
    } catch (error) {
      order.invalidate();
      throw error;
    } finally { reconciling = false; }
  };

  const clearDecorations = () => {
    const outcomes: CleanupOutcome[] = [];
    for (const child of [...releases.keys(), ...messages.styled()])
      outcomes.push(attemptCleanup("component release", () => releaseChild(child)));
    groups.endRun();
    return combineCleanup(outcomes);
  };
  // Bulk disclosure can address a newly mounted row before the next frame.
  const didMount = (child: Component) => {
    order.mounted();
    observeSafely(child);
    if (!publishesOnDraw()) project();
  };
  const removed = (child: Component) => {
    const binding = decorations.get(child);
    const source: CleanupSource = binding ? { kind: "tool", toolName: binding.toolName } : { kind: "attachment" };
    const cleanup = releaseChild(child);
    const reconciled = attemptCleanup("transcript reconciliation", project);
    reportCleanup(source, combineCleanup([cleanup, reconciled]));
    try { options.requestRender(); }
    catch { /* A failed redraw does not mean restoration failed. */ }
  };
  const clear = (nativeClear: () => void) => {
    options.onClear?.();
    const cleanup = combineCleanup([attemptCleanup("projected slots", order.unproject), clearDecorations()]);
    try { nativeClear(); }
    finally {
      const reconciled = attemptCleanup("transcript reconciliation", project);
      reportCleanup({ kind: "attachment" }, combineCleanup([cleanup, reconciled]));
    }
  };

  let releaseMountReader: (() => void) | undefined;
  const release = () => {
    if (!active) return COMPLETE;
    active = false;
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
  try {
    releaseMountReader = options.codemode?.runtime.observeCurrentMounts((ids, accepts) => {
      const mounted = new Map<string, NativeToolComponent | null>();
      if (active) for (const physical of orderedChat(container)) {
        const source = order.sourceOf(physical);
        if (matchesToolId(source, ids) && (!accepts || accepts(source)))
          recordMountedParent(mounted, source);
      }
      return mounted;
    }, () => reconciling || publishesOnDraw());
    chat.install({
      active: () => active, mounted: didMount, slot: order.slot, removed, clear, project, prepare: order.prepare,
      materialized: observeSafely,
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
      windowMoved: () => order.windowMoved(retireMissing),
      tracksActivity: showsActivity, requestRender: () => options.requestRender(),
    }, wantsActivity());
    project();
  } catch (error) {
    release();
    throw error;
  }

  function targets(): readonly DisclosureTarget[] {
    if (!active) return [];
    project();
    const visible: DisclosureTarget[] = [];
    const seenGroups = new Set<DisclosureTarget>();
    for (const child of order.sourceChildren()) {
      const scope = order.scopeOf(child);
      if (scope?.hasPromotedActivity) {
        for (const target of scope.targets()) {
          if (target.kind === "group") {
            if (seenGroups.has(target)) continue;
            seenGroups.add(target);
          }
          visible.push(target);
        }
        continue;
      }
      const target = decorations.get(child)?.target;
      if (!target) continue;
      const parent = target.parent;
      if (parent && !seenGroups.has(parent)) { seenGroups.add(parent); visible.push(parent); }
      if (!parent || parent.expanded) { visible.push(target); visible.push(...scope?.targets() ?? []); }
    }
    return visible;
  }

  return Object.assign(() => { release(); }, {
    replace(next: PresentationOptions): PresentationAttachment {
      if (!active) throw new Error("Cannot replace a detached transcript presentation");
      const successor = { messages: messages.handoff(), window: messageWindow(container) };
      const cleanup = release();
      return bindTranscriptPresentation(root, next, cleanup.kind === "complete" ? successor : undefined);
    },
    setAppearance(next: TranscriptAppearance): void {
      const before = appearance.layout, after = next.layout;
      const messagesChanged = next.preset !== appearance.preset || before.userMessageBackground !== after.userMessageBackground ||
        before.userMessagePadding !== after.userMessagePadding || before.blockSpacing !== after.blockSpacing;
      if (!active || !messagesChanged && before.toolOutputSpacing === after.toolOutputSpacing && next.toolRows.style === appearance.toolRows.style &&
        next.toolRows.captionFormat === appearance.toolRows.captionFormat &&
        failureEmphasisKey(next.toolRows.failureEmphasis) === failureEmphasisKey(appearance.toolRows.failureEmphasis)) return;
      appearance = next;
      if (messagesChanged) messages.repaint(order.sourceChildren());
      changedFrame();
      options.requestRender();
    },
    targets,
  });
}
