import type { CallBatch } from "./observation.ts";
import type { Component } from "@earendil-works/pi-tui";
import { stepAdjacentRun, transferHeaders, type GroupingRole } from "../adjacent-runs.ts";
import { captionIndent } from "../caption-text.ts";
import type { CommandTarget } from "../command-preview.ts";
import type { CodemodeScope, PromotedToolRow } from "../codemode/view.ts";
import { foldMembers, type HeadingContribution } from "../group-summary.ts";
import { retainedCodeRole, type GroupingPolicy, type GroupingKey, type ToolGroupingRole } from "../grouping-policy.ts";
import { type DisclosureControls, MemberChoice } from "../navigation.ts";
import { createCommandColorizer } from "../shell-colors.ts";
import { styleGroup, type ColorCommand } from "../summary-style.ts";
import type { TranscriptAppearance } from "../transcript-appearance.ts";
import type { NativeToolComponent } from "./native-tool.ts";
import { ToolGroup, type GroupMember, type SummaryView, type ToolDecoration, type RowOptions, type LayoutPlan } from "./rows.ts";

type PriorHeader = {readonly expanded: boolean; readonly lastClose: number; readonly foldOrder: number};
type SavedHeader = {expanded: boolean; readonly key: GroupingKey; readonly size: number; lastClose: number; foldOrder: number};
type MemberKey = Component | symbol;
type Surface = Map<MemberKey, {header: SavedHeader | null | undefined; lastClose: number}>;
export interface HeaderChoices {
  readonly surfaces: Map<string, Surface>;
  readonly members: WeakMap<MemberKey, MemberChoice>;
}

interface GroupContext {
  choices?: HeaderChoices | undefined;
  layout: string;
  lastLayout?: string | undefined;
  options: RowOptions;
  policy: GroupingPolicy;
  controls: DisclosureControls;
  decorations: ReadonlyMap<Component, ToolDecoration>;
  appearance(): TranscriptAppearance;
  showsActivity(): boolean;
  measuring(): boolean;
  readSummary(group: ToolGroup): SummaryView | undefined;
}

export function transcriptGroups({choices = {surfaces: new Map(), members: new WeakMap()}, layout, lastLayout = layout, options, policy, controls, appearance, decorations, showsActivity, measuring, readSummary}: GroupContext) {
  let promotedSlots = new Map<Component, readonly PromotedToolRow[]>();
  const promotedGroups = new Map<PromotedToolRow, ToolGroup | null>();
  let retainedCode = new Set<Component>();

  let previewColors: WeakMap<CommandTarget, ReturnType<typeof createCommandColorizer>> | undefined = new WeakMap();
  const colorPreview: ColorCommand = (command, text, theme) => {
    if (!previewColors) return text;
    let colors = previewColors.get(command.target);
    if (!colors) {
      colors = createCommandColorizer();
      previewColors.set(command.target, colors);
    }
    return colors.format(command, text, theme);
  };

  const renderGroup = (key: GroupingKey, members: readonly HeadingContribution[], expanded: boolean, width: number, indent = 0,
      contributions?: ReturnType<typeof foldMembers>) => {
    const style = appearance();
    const columns = captionIndent(width, indent);
    const lines = styleGroup(options.getTheme(), { members, contributions, expanded, heading: policy.headings?.get(key),
      width: width - columns, appearance: style.preset, toolRows: style.toolRows, limits: options.displayLimits }, colorPreview);
    const padding = " ".repeat(columns);
    return columns ? lines.map(line => padding + line) : lines;
  };

  let run: ToolGroup | null = null;
  const newGroup = (key: GroupingKey) => {
    let last: {members: readonly HeadingContribution[]; fold: ReturnType<typeof foldMembers>} | undefined;
    return new ToolGroup(key, (facts, expanded, width) => {
      if (last?.members === facts)
        return renderGroup(key, facts, expanded, width, 0, last.fold);
      const fold = foldMembers(facts);
      if (!measuring()) last = {members: facts, fold};
      return renderGroup(key, facts, expanded, width, 0, fold);
    }, controls, options, measuring, () => { last = undefined; }, readSummary);
  };
  function advance<T extends {key: GroupingKey}>(tail: T | null, role: GroupingRole<GroupingKey>, start: (key: GroupingKey) => T): T | null {
    const step = stepAdjacentRun(tail?.key, role);
    if (step.kind === "start") return start(step.key);
    return step.kind === "end" ? null : tail;
  }

  const {surfaces: arrangements, members: intents} = choices;
  let handedOff = false;
  let resumed = arrangements.get(layout) ?? arrangements.get(lastLayout);
  const snapshot = () => {
    handedOff = true;
    const remember = (key: MemberKey, member: GroupMember) => {
      let intent = intents.get(key);
      if (!intent) intents.set(key, intent = new MemberChoice());
      intent.merge(member.choice);
    };
    const surface: Surface = new Map(resumed);
    const headers = new Map<ToolGroup, SavedHeader>();
    const save = (key: Component | symbol, member: GroupMember, group: ToolGroup | null) => {
      let header: SavedHeader | null = null;
      if (group?.header) {
        if (!headers.has(group)) headers.set(group, {expanded: group.expanded, key: group.key,
          size: group.members.length, lastClose: group.lastClose, foldOrder: group.foldOrder});
        header = headers.get(group)!;
      }
      surface.set(key, {header, lastClose: Math.max(member.choice.lastClose, header?.lastClose ?? 0)});
    };
    for (const [child, member] of decorations) {
      remember(child, member);
      if (member.published) save(child, member, member.group);
      else {
        const prior = surface.get(child);
        surface.set(child, {header: prior?.header, lastClose: Math.max(prior?.lastClose ?? 0, member.choice.lastClose)});
      }
    }
    for (const [row, group] of promotedGroups) {
      remember(row.foldKey, row);
      save(row.foldKey, row, group);
    }
    for (const [other, suspended] of arrangements) {
      if (other === layout) continue;
      const shared = new Map<SavedHeader, SavedHeader | null>();
      for (const [key, {header: current}] of surface) {
        if (!current) continue;
        const old = suspended.get(key)?.header;
        const same = old && old.key === current.key && old.size === current.size &&
          (!shared.has(current) || shared.get(current) === old);
        shared.set(current, same ? old : null);
      }
      for (const [current, old] of shared) if (old) {
        if (current.foldOrder >= old.foldOrder) {
          old.expanded = current.expanded;
          old.foldOrder = current.foldOrder;
        }
        old.lastClose = Math.max(old.lastClose, current.lastClose);
      }
    }
    arrangements.set(layout, surface);
    return choices;
  };

  function restore(member: GroupMember, key: Component | symbol) {
    const saved = resumed?.get(key);
    const intent = intents.get(key);
    if (intent) member.choice.merge(intent);
    member.choice.lastClose = Math.max(member.choice.lastClose, saved?.lastClose ?? 0);
    return saved?.header;
  }

  // The plan holds the actual controls and their next membership. A chooser
  // can use them before installation without mutating a retained header.
  function plan(current: readonly Component[], draft: LayoutPlan, batch: CallBatch,
      messageRole: (child: Component) => GroupingRole<GroupingKey>, added?: readonly Component[]) {
    const previous = new Map<GroupMember, PriorHeader | null>();
    const promoted = new Map<symbol, ToolGroup | null>();
    for (const [row, group] of promotedGroups) promoted.set(row.foldKey, group?.header ?? null);
    type Span = {key: GroupingKey; members: GroupMember[]; prefix?: ToolGroup};
    const plans: Span[] = [];
    const start = (key: GroupingKey) => {
      const span: Span = {key, members: []};
      plans.push(span);
      return span;
    };
    const priorTail = added && run;
    let tail: Span | null = priorTail ? start(priorTail.key) : null;
    const place = (member: GroupMember, group: ToolGroup | null, visible = true) => {
      draft.groups.set(member, group);
      const install = () => {
        if ("foldKey" in member) {
          const header = group?.header;
          promotedGroups.set(member, group);
          member.setGroup(header, header?.members[0] === member);
        } else member.setGroup(group, visible);
        if (visible) {
          member.choice.lastClose = Math.max(member.choice.lastClose, previous.get(member)?.lastClose ?? 0, group?.lastClose ?? 0);
          member.choice.pending = 0;
        }
      };
      batch.stage(install);
    };
    const include = (member: GroupMember, role: ToolGroupingRole) => {
      tail = advance(tail, role, start);
      if (tail) tail.members.push(member);
      else place(member, null);
    };

    if (!added) batch.stage(() => {
      promotedGroups.clear();
      promotedSlots = draft.promoted;
      retainedCode = draft.retained;
    });
    for (const child of added ?? current) {
      if (!batch.current()) return;
      const binding = decorations.get(child);
      if (!binding) { tail = advance(tail, messageRole(child), start); continue; }
      const contribution = draft.promoted.get(child);
      if (contribution) {
        place(binding, null, false);
        for (const row of contribution) {
          const prior = promoted.has(row.foldKey) ? promoted.get(row.foldKey) : restore(row, row.foldKey);
          if (prior !== undefined) previous.set(row, prior);
          include(row, draft.roles.get(row) ?? row.groupingRole);
        }
      } else {
        const prior = binding.published ? binding.group?.header ?? null : restore(binding, child);
        if (prior !== undefined) previous.set(binding, prior);
        const placement = binding.placement;
        const role = policy.select(binding.toolName, placement?.operation);
        include(binding, !binding.code && placement?.code?.calls?.total ? retainedCodeRole(role, false)
          : draft.retained.has(child) ? retainedCodeRole(role, showsActivity()) : role);
      }
    }

    // A stable prefix contributes its last run only if the suffix joins it.
    const extension = priorTail && plans[0]!;
    if (extension && extension.members.length) {
      if (priorTail.header) extension.prefix = priorTail.header;
      else {
        const singleton = priorTail.members[0]!;
        previous.set(singleton, null);
        extension.members.unshift(singleton);
      }
    }
    const decisions = transferHeaders(plans, previous);
    let next: ToolGroup | null = null;
    for (const [i, span] of plans.entries()) {
      const {key, members} = span;
      if (!members.length) {
        if (span === tail && priorTail) next = priorTail;
        continue;
      }
      const {expanded, predecessor, lastClose, foldOrder} = decisions[i]!;
      const prior = predecessor instanceof ToolGroup && predecessor.key === key ? predecessor : undefined;
      const group = prior ?? newGroup(key);
      draft.headers.set(group, {members, prefix: span.prefix?.members, expanded});
      const install = () => {
        group.initialize(expanded, prior);
        group.lastClose = lastClose;
        group.foldOrder = foldOrder;
        group.installMembers(members, span.prefix ? "append" : "replace");
      };
      batch.stage(install);
      const folded = !expanded && (span.prefix !== undefined || members.length > 1);
      for (const member of members) {
        // A new member can request reveal while deferred labels are read,
        // even if its own output was already open by default.
        if (folded && "target" in member && !member.published && member.expanded)
          batch.require(() => member.choice.pending <= lastClose);
        place(member, group);
      }
      if (tail === span) next = group;
    }
    batch.stage(() => { run = next; resumed = undefined; });
  }

  return {
    render: renderGroup, plan, snapshot,
    placementChanged(scopes: Iterable<CodemodeScope>, batch: CallBatch): boolean {
      const admitted = showsActivity();
      for (const scope of scopes) {
        if (!scope.samePlacement(admitted, batch) || scope.hasPromotedActivity !== promotedSlots.has(scope.original) ||
            (!scope.hasPromotedActivity && scope.hasNestedToolActivity(batch)) !== retainedCode.has(scope.original)) return true;
      }
      return false;
    },
    withdraw(child: NativeToolComponent): boolean {
      retainedCode.delete(child);
      return promotedSlots.delete(child);
    },
    remove(child: NativeToolComponent) {
      if (!handedOff) {
        intents.delete(child);
        for (const surface of arrangements.values()) surface.delete(child);
      }
    },
    endRun() { run = null; },
    reset() {
      run = null;
      previewColors = undefined;
      promotedSlots.clear(); promotedGroups.clear(); retainedCode.clear();
    },
  };
}
