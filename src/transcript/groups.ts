import type { Component } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, stepAdjacentRun, transferHeaders, type GroupingRole } from "../adjacent-runs.ts";
import { captionIndent } from "../caption-text.ts";
import type { CommandTarget } from "../command-preview.ts";
import type { CodemodeScope, PromotedToolRow } from "../codemode/view.ts";
import type { GroupMemberSummary } from "../group-summary.ts";
import { retainedCodeRole, type GroupingPolicy, type GroupingKey, type ToolGroupingRole } from "../grouping-policy.ts";
import type { DisclosureControls } from "../navigation.ts";
import { createCommandColorizer } from "../shell-colors.ts";
import { styleGroup, type ColorCommand } from "../summary-style.ts";
import type { TranscriptAppearance } from "../transcript-appearance.ts";
import { isTool, type NativeToolComponent } from "./native-tool.ts";
import { ToolGroup, type GroupMember, type ToolDecoration, type RowOptions } from "./rows.ts";

type PriorHeader = {readonly expanded: boolean};
type SavedHeader = {expanded: boolean; readonly key: GroupingKey; readonly size: number};
type Surface = Map<Component | symbol, SavedHeader | null>;
export type HeaderChoices = Map<string, Surface>;

interface GroupContext {
  choices?: HeaderChoices | undefined;
  layout: string;
  lastLayout?: string | undefined;
  options: RowOptions;
  policy: GroupingPolicy;
  controls: DisclosureControls;
  decorations: ReadonlyMap<Component, ToolDecoration>;
  appearance(): TranscriptAppearance;
  readAssistantRole(child: Component): GroupingRole<GroupingKey>;
  showsActivity(): boolean;
}

export function transcriptGroups({choices = new Map(), layout, lastLayout = layout, options, policy, controls, appearance, decorations, readAssistantRole, showsActivity}: GroupContext) {
  const groupingRoles = new Map<NativeToolComponent, ToolGroupingRole>();
  const promotedSlots = new Map<NativeToolComponent, readonly PromotedToolRow[]>();
  const promotedGroups = new Map<PromotedToolRow, ToolGroup | null>();
  const retainedCode = new Set<NativeToolComponent>();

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

  const renderGroup = (key: GroupingKey, members: readonly GroupMemberSummary[], expanded: boolean, width: number, indent = 0) => {
    const style = appearance();
    const columns = captionIndent(width, indent);
    const lines = styleGroup(options.getTheme(), { members, expanded, heading: policy.headings?.get(key),
      width: width - columns, appearance: style.preset, toolRows: style.toolRows, limits: options.displayLimits }, colorPreview);
    const padding = " ".repeat(columns);
    return columns ? lines.map(line => padding + line) : lines;
  };

  let run: ToolGroup | null = null;
  const newGroup = (key: GroupingKey) => new ToolGroup(key,
    (members, expanded, width) => renderGroup(key, members.map(member => member.groupMember()), expanded, width),
    controls, options);
  const advanceGroup = (role: GroupingRole<GroupingKey>, start = newGroup): ToolGroup | null => {
    const step = stepAdjacentRun(run?.key, role);
    if (step.kind === "start") run = start(step.key);
    else if (step.kind === "end") run = null;
    return run;
  };
  const presentedRole = (child: NativeToolComponent): ToolGroupingRole => {
    const role = groupingRoles.get(child) ?? GROUP_BARRIER;
    return retainedCode.has(child) ? retainedCodeRole(role, showsActivity()) : role;
  };

  const appendGroup = (child: Component) => {
    if (!isTool(child)) { advanceGroup(readAssistantRole(child)); return; }
    const binding = decorations.get(child);
    if (!binding) { advanceGroup(GROUP_BARRIER); return; }

    const group = advanceGroup(presentedRole(child));
    if (group) {
      group.addMember(binding);
      if (group.members.length === 2) {
        const first = group.members[0]!;
        if ("groupingRole" in first) first.setGroup(group, true);
        else first.setGroup(group);
        if (group.members.some(member => member.expanded)) group.inheritMemberExpansion();
      }
    }
    binding.setGroup(group);
  };

  const arrangements: HeaderChoices = policy.disabled ? new Map() : choices;
  let handedOff = false;
  let resumed = arrangements.get(layout) ?? arrangements.get(lastLayout);
  function restore(member: GroupMember, key: Component | symbol, previous: Map<GroupMember, PriorHeader | null>) {
    const prior = resumed?.get(key);
    if (prior !== undefined && !previous.has(member)) previous.set(member, prior);
  }

  const snapshot = () => {
    handedOff = true;
    if (policy.disabled) return arrangements;
    const surface: Surface = new Map();
    const headers = new Map<ToolGroup, SavedHeader>();
    const save = (key: Component | symbol, group: ToolGroup | null) => {
      if (!group?.hadHeader) { surface.set(key, null); return; }
      if (!headers.has(group)) headers.set(group, {expanded: group.expanded, key: group.key, size: group.members.length});
      surface.set(key, headers.get(group)!);
    };
    for (const [child, member] of decorations) if (isTool(child) && !promotedSlots.has(child)) save(child, member.group);
    for (const [row, group] of promotedGroups) save(row.foldKey, group);
    // Only an identical run shares its most recent choice across layouts.
    // A mixed run hidden by Original still owns its separate Flat choice.
    for (const [other, suspended] of arrangements) {
      if (other === layout) continue;
      const shared = new Map<SavedHeader, SavedHeader | null>();
      for (const [key, current] of surface) {
        if (!current) continue;
        const old = suspended.get(key);
        const same = old && old.key === current.key && old.size === current.size &&
          (!shared.has(current) || shared.get(current) === old);
        shared.set(current, same ? old : null);
      }
      for (const [current, old] of shared) if (old) old.expanded = current.expanded;
    }
    arrangements.set(layout, surface);
    return arrangements;
  };

  const rebuild = (current: readonly Component[], published: ReadonlySet<Component>) => {
    const previous = new Map<GroupMember, PriorHeader | null>();
    const remember = (member: GroupMember, group: ToolGroup | null) => {
      previous.set(member, group?.hadHeader ? group : null);
    };
    for (const [tool, binding] of decorations) if (published.has(tool)) remember(binding, binding.group);
    const priorPromotions = new Map(promotedGroups);

    const plans: {key: GroupingKey; members: GroupMember[]}[] = [];
    let tail: typeof plans[number] | undefined;
    const advance = (role: GroupingRole<GroupingKey>, member?: GroupMember) => {
      const step = stepAdjacentRun(tail?.key, role);
      if (step.kind === "end") tail = undefined;
      if (step.kind === "start") {
        tail = {key: step.key, members: []};
        plans.push(tail);
      }
      if (member && tail) tail.members.push(member);
    };

    promotedGroups.clear();
    for (const child of current) {
      const binding = decorations.get(child);
      if (!binding || !isTool(child)) { advance(readAssistantRole(child)); continue; }
      const contribution = promotedSlots.get(child);
      if (contribution) {
        binding.setGroup(null);
        for (const row of contribution) {
          if (priorPromotions.has(row)) remember(row, priorPromotions.get(row)!);
          restore(row, row.foldKey, previous);
          advance(row.groupingRole, row);
          if (!tail) promotedGroups.set(row, null);
        }
      } else {
        restore(binding, child, previous);
        advance(presentedRole(child), binding);
        if (!tail) binding.setGroup(null);
      }
    }

    const choices = transferHeaders(plans, previous);
    run = null;
    for (const [index, {key, members}] of plans.entries()) {
      const {expanded, predecessor} = choices[index]!;
      const group = predecessor instanceof ToolGroup && predecessor.key === key ? predecessor : newGroup(key);
      group.resetMembers();
      group.initialize(expanded);
      for (const member of members) group.addMember(member);
      for (const member of members) {
        if ("groupingRole" in member) promotedGroups.set(member, group);
        else member.setGroup(group);
      }
      if (tail === plans[index]) run = group;
    }
    for (const [row, group] of promotedGroups) {
      const visible = group?.hadHeader ? group : undefined;
      row.setGroup(visible, visible?.members[0] === row);
    }
    resumed = undefined;
  };

  return {
    render: renderGroup, append: appendGroup, rebuild, snapshot,
    setRole(child: NativeToolComponent, role: ToolGroupingRole) { groupingRoles.set(child, role); },
    refresh(child: NativeToolComponent, read: () => ToolGroupingRole): boolean {
      const previous = groupingRoles.get(child);
      if (previous === undefined) return false;
      const role = read();
      if (role === previous) return false;
      groupingRoles.set(child, role);
      return true;
    },
    get hasPromoted() { return promotedSlots.size > 0; },
    needsPublication(scope: CodemodeScope) {
      return showsActivity() || scope.hasNestedToolActivity !== retainedCode.has(scope.original);
    },
    publish(scopes: Iterable<CodemodeScope>): boolean {
      let changed = false;
      const admitted = showsActivity();
      for (const scope of scopes) {
        const child = scope.original;
        const rows = scope.publishActivity(admitted);
        if (rows !== promotedSlots.get(child)) {
          changed = true;
          if (rows) promotedSlots.set(child, rows);
          else promotedSlots.delete(child);
        }
        const boundary = rows === undefined && scope.hasNestedToolActivity;
        if (boundary !== retainedCode.has(child)) {
          changed = true;
          if (boundary) retainedCode.add(child);
          else retainedCode.delete(child);
        }
      }
      return changed;
    },
    withdraw(child: NativeToolComponent): boolean {
      retainedCode.delete(child);
      return promotedSlots.delete(child);
    },
    remove(child: NativeToolComponent, binding: ToolDecoration) {
      groupingRoles.delete(child);
      if (!handedOff) for (const surface of arrangements.values()) surface.delete(child);
      binding.group?.removeMember(binding);
    },
    endRun() { run = null; },
    reset() {
      run = null;
      previewColors = undefined;
      promotedSlots.clear(); promotedGroups.clear(); retainedCode.clear();
    },
  };
}
