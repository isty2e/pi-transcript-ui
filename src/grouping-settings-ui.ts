import { getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import { isOperationSelector, type GroupingRule, type GroupingStyle, type OperationSelector, type RuleHeading } from "./grouping-policy.js";
import { parseGroupingRule, parseHeadingText, RULE_HEADING_MAX_LENGTH, validSettingsToolName } from "./settings.js";

type RulesUI = Pick<ExtensionContext["ui"], "select" | "input" | "custom" | "notify">;

export const GROUPING_STYLES = {
  related: "Related activities",
  "same-operation": "Same operation",
  "rules-only": "Rules only",
  none: "No grouping",
} as const satisfies Record<GroupingStyle, string>;

const OPERATION_LABELS = {
  read: "Read",
  search: "Search",
  list: "List",
  "file-change": "File change",
  write: "Write",
  edit: "Edit",
  patch: "Patch",
} as const satisfies Record<OperationSelector, string>;

type Match = {kind: "tool"; value: string} | {kind: "operation"; value: OperationSelector};
type Choice<T> = {label: string; value: T};

function displayName(text: string): string { return text.replace(/[\u2028\u2029]/g, " "); }

function selectRow<T>(ui: RulesUI, title: string, choices: Choice<T>[], focus: number): Promise<T | undefined> {
  return ui.custom<T | undefined>((tui, theme, _keybindings, done) => {
    const items = choices.map(({label}, index) => ({label, value: String(index)}));
    const heading = {render: (width: number) => [theme.bold(truncateToWidth(title, width))], invalidate() {}};

    return new class extends Container {
      private list: SelectList | undefined;
      private limit = 0;

      private currentList() {
        const limit = Math.max(1, Math.min(8, tui.terminal.rows - 5));
        if (this.list && limit === this.limit) return this.list;

        const selected = this.list?.getSelectedItem()?.value;
        const list = new SelectList(items, limit, getSelectListTheme());
        list.setSelectedIndex(selected === undefined ? focus : Number(selected));
        list.onSelect = item => done(choices[Number(item.value)]?.value);
        list.onCancel = () => done(undefined);
        this.clear();
        this.addChild(heading);
        this.addChild(list);
        this.list = list;
        this.limit = limit;
        return list;
      }

      override render(width: number) {
        this.currentList();
        return super.render(width).map(line => truncateToWidth(line, width));
      }

      handleInput(input: string) {
        this.currentList().handleInput(input);
        tui.requestRender();
      }
    }();
  });
}

function ruleName(index: number): string {
  return "Rule " + String(index + 1).padStart(2, "0");
}

function headingPreview(heading: RuleHeading): string {
  return heading.inProgress || heading.completed
    ? (heading.inProgress ?? "Auto") + " / " + (heading.completed ?? "Auto")
    : "Auto";
}

function matchLabel(match: Match): string {
  return match.kind === "tool" ? "Tool: " + displayName(match.value) : "Operation: " + OPERATION_LABELS[match.value];
}

async function editMatch(ui: RulesUI, match?: Match): Promise<Match | undefined> {
  const kind = match?.kind ?? await ui.select("Add match", ["Tool name", "Operation"]).then(choice =>
    choice === "Tool name" ? "tool" : choice === "Operation" ? "operation" : undefined);
  if (kind === "tool") {
    const value = await ui.input("Exact tool name", match?.value);
    if (value === undefined || !value.trim()) return;
    if (validSettingsToolName(value)) return {kind, value};
    ui.notify("Use a nonblank tool name of up to 512 characters without control characters.", "error");
  } else if (kind === "operation") {
    const operations = Object.keys(OPERATION_LABELS).filter(isOperationSelector);
    const value = await selectRow(ui, "Operation", operations.map(value => ({label: OPERATION_LABELS[value], value})),
      match?.kind === "operation" ? operations.indexOf(match.value) : 0);
    if (value !== undefined) return {kind, value};
  }
}

async function editHeading(ui: RulesUI, initial: RuleHeading): Promise<RuleHeading> {
  const heading = {...initial};
  while (true) {
    const options = [
      {phase: "inProgress", name: "In progress"},
      {phase: "completed", name: "Completed"},
    ] as const;
    const choices = options.map(option => ({value: option, label: option.name + ": " +
      (heading[option.phase] === undefined ? "Auto" : heading[option.phase] + " (default: Auto)")}));
    const chosen = await selectRow(ui, "Group heading", [...choices, {label: "Back", value: undefined}], 0);
    if (!chosen) return heading;

    const {phase, name} = chosen;
    if (heading[phase] !== undefined) {
      const action = await ui.select(name, ["Change text…", "Use default (Auto)", "Back"]);
      if (action === "Use default (Auto)") {
        delete heading[phase];
        continue;
      }
      if (action !== "Change text…") continue;
    }

    const input = await ui.input("Heading text (up to " + RULE_HEADING_MAX_LENGTH + " characters)", heading[phase]);
    if (!input?.trim()) continue;
    try { heading[phase] = parseHeadingText(input); }
    catch (error) { ui.notify(String(error), "error"); }
  }
}

async function editRule(ui: RulesUI, index: number, rule?: GroupingRule): Promise<GroupingRule | undefined> {
  const entries: Match[] = [
    ...(rule?.matchAny.tools ?? []).map(value => ({kind: "tool" as const, value})),
    ...(rule?.matchAny.operations ?? []).map(value => ({kind: "operation" as const, value})),
  ];
  let heading = rule?.heading ?? {};
  let focus = 0;

  while (true) {
    const choices: Choice<number | "add" | "heading" | "done">[] = [
      {label: "Match any · + Add match", value: "add"},
      ...entries.map((match, index) => ({label: "  " + matchLabel(match), value: index})),
      {label: "Edit heading…", value: "heading"},
      {label: "Done", value: "done"},
    ];
    const chosen = await selectRow(ui, ruleName(index) + " · " + headingPreview(heading), choices, focus);
    if (chosen === undefined) return;
    focus = choices.findIndex(item => item.value === chosen);

    if (chosen === "done") {
      const tools = entries.flatMap(entry => entry.kind === "tool" ? [entry.value] : []);
      const operations = entries.flatMap(entry => entry.kind === "operation" ? [entry.value] : []);
      try { return parseGroupingRule({matchAny: {tools, operations}, heading}, index); }
      catch (error) { ui.notify(String(error), "error"); }
    } else if (chosen === "heading") {
      heading = await editHeading(ui, heading);
    } else if (chosen === "add") {
      const match = await editMatch(ui);
      if (match) entries.push(match);
    } else {
      const entry = entries[chosen]!;
      const action = await ui.select(matchLabel(entry), ["Change…", "Remove match", "Back"]);
      if (action === "Remove match") entries.splice(chosen, 1);
      else if (action === "Change…") {
        const replacement = await editMatch(ui, entry);
        if (replacement) entries[chosen] = replacement;
      }
    }
  }
}

function ruleLabel(rule: GroupingRule, index: number): string {
  const tools = rule.matchAny.tools ?? [], ops = rule.matchAny.operations ?? [];
  const shown = [...tools.slice(0, 3).map(displayName), ...ops.slice(0, Math.max(0, 3 - tools.length)).map(op => OPERATION_LABELS[op])];
  const remaining = tools.length + ops.length - shown.length;
  return ruleName(index) + " · " + shown.join(", ") + (remaining ? " +" + remaining : "") + " — " + headingPreview(rule.heading ?? {});
}

export async function editGroupingRules(ui: RulesUI, initial: readonly GroupingRule[], style: GroupingStyle): Promise<GroupingRule[]> {
  const rules = [...initial];
  let focus = 0;
  while (true) {
    const choices: Choice<number | "add" | "back">[] = [
      {label: "+ Add rule", value: "add"},
      ...rules.map((rule, index) => ({label: ruleLabel(rule, index), value: index})),
      {label: "Back", value: "back"},
    ];
    const title = style === "none" ? "Rules · inactive (No grouping)"
      : style === "rules-only" && !rules.length ? "Rules · no rules; calls stay separate" : "Rules · first match wins";
    const chosen = await selectRow(ui, title, choices, focus);
    if (chosen === undefined || chosen === "back") return rules;

    if (chosen === "add") {
      const added = await editRule(ui, rules.length);
      if (added) focus = rules.push(added);
      continue;
    }

    focus = chosen + 1;
    const actions = ["Edit", ...(chosen > 0 ? ["Move up"] : []),
      ...(chosen < rules.length - 1 ? ["Move down"] : []), "Delete", "Back"];
    const action = await ui.select(ruleName(chosen), actions);
    if (action === "Edit") {
      const edited = await editRule(ui, chosen, rules[chosen]);
      if (edited) rules[chosen] = edited;
    } else if (action === "Delete") {
      rules.splice(chosen, 1);
      focus = Math.min(focus, rules.length + 1);
    } else if (action === "Move up" || action === "Move down") {
      const next = chosen + (action === "Move up" ? -1 : 1);
      if (next < 0 || next >= rules.length) continue;
      [rules[chosen], rules[next]] = [rules[next]!, rules[chosen]!];
      focus = next + 1;
    }
  }
}
