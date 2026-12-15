import type { Component } from "@earendil-works/pi-tui";
import { GROUP_BARRIER, stepAdjacentRun, type GroupingRole } from "../adjacent-runs.ts";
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

interface GroupContext {
  options: RowOptions;
  policy: GroupingPolicy;
  controls: DisclosureControls;
  decorations: ReadonlyMap<Component, ToolDecoration>;
  appearance(): TranscriptAppearance;
  readAssistantRole(child: Component): GroupingRole<GroupingKey>;
  showsActivity(): boolean;
}

export function transcriptGroups({options, policy, controls, appearance, decorations, readAssistantRole, showsActivity}: GroupContext) {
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
    binding.setGroup(group);
    if (group) {
      group.addMember(binding);
      if (group.members.length === 2) {
        const first = group.members[0]!;
        if ("groupingRole" in first) first.setGroup(group, true);
        if (group.members.some(member => member.expanded)) group.inheritMemberExpansion();
      }
    }
  };

  const rebuild = (current: readonly Component[], published: ReadonlySet<Component>) => {
    const available = new Set<GroupMember>();
    const previous = new Map<GroupMember, ToolGroup | null>();
    for (const [tool, binding] of decorations) {
      previous.set(binding, binding.group);
      if (published.has(tool)) available.add(binding);
    }
    for (const [row, group] of promotedGroups) { previous.set(row, group); available.add(row); }
    const visibleExpanded = new Set([...available].filter(member => {
      const group = previous.get(member);
      return member.expanded && (!group?.hadHeader || group.expanded);
    }));
    const oldGroups = new Set(previous.values());
    const oldFolded = new Set([...oldGroups].filter(group => group?.hadHeader && !group.expanded));
    for (const group of oldGroups) group?.resetMembers();
    const used = new Set<ToolGroup>();
    const visibleMemberGroups = new Set<ToolGroup>();
    const inheritedFold = new Set<ToolGroup>();
    const expandedNewMembers = new Set<ToolGroup>();
    run = null;
    const include = (member: GroupMember, role: ToolGroupingRole): ToolGroup | null => {
      const old = previous.get(member);
      const group = advanceGroup(role, key => {
        const next = old && !used.has(old) && old.key === key ? old : newGroup(key);
        used.add(next);
        return next;
      });
      if (group && old) group.inheritExpansion(old);
      if (group) {
        group.addMember(member);
        if (visibleExpanded.has(member)) visibleMemberGroups.add(group);
        if (old && oldFolded.has(old)) inheritedFold.add(group);
        if (!available.has(member) && member.expanded) expandedNewMembers.add(group);
      }
      return group;
    };
    promotedGroups.clear();
    for (const child of current) {
      const binding = decorations.get(child);
      if (!binding || !isTool(child)) { advanceGroup(readAssistantRole(child)); continue; }
      const contribution = promotedSlots.get(child);
      if (contribution) {
        binding.setGroup(null);
        for (const row of contribution) promotedGroups.set(row, include(row, row.groupingRole));
      } else {
        binding.setGroup(include(binding, presentedRole(child)));
      }
    }
    for (const [row, group] of promotedGroups) {
      const visibleGroup = group && group.members.length > 1 ? group : undefined;
      row.setGroup(visibleGroup, visibleGroup?.members[0] === row);
    }
    for (const group of expandedNewMembers) if (!inheritedFold.has(group)) group.inheritMemberExpansion();
    for (const group of visibleMemberGroups) group.inheritMemberExpansion();
  };

  return {
    render: renderGroup, append: appendGroup, rebuild,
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
