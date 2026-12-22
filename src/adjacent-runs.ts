export const GROUP_BARRIER = Symbol("group barrier");
export const GROUP_BRIDGE = Symbol("group bridge");
export type GroupingRole<Key extends string> = Key | typeof GROUP_BARRIER | typeof GROUP_BRIDGE;

type RunStep<Key extends string> =
  | { readonly kind: "start"; readonly key: Key }
  | { readonly kind: "join" }
  | { readonly kind: "pass" }
  | { readonly kind: "end" };

export function stepAdjacentRun<Key extends string>(active: Key | undefined, role: GroupingRole<Key>): RunStep<Key> {
  if (role === GROUP_BRIDGE) return { kind: "pass" };
  if (role === GROUP_BARRIER) return { kind: "end" };
  return role === active ? { kind: "join" } : { kind: "start", key: role };
}

interface AdjacentRun<Key extends string, Item> {
  readonly key: Key;
  readonly members: readonly Item[];
}

/** Includes eligible singletons; adapters decide whether a run needs a header. */
export function* adjacentRuns<Key extends string, Item>(items: Iterable<Item>,
  roleOf: (item: Item) => GroupingRole<Key>): Iterable<AdjacentRun<Key, Item>> {
  let run: { key: Key; members: Item[] } | undefined;
  for (const item of items) {
    const step = stepAdjacentRun(run?.key, roleOf(item));
    if (step.kind === "pass") continue;
    if (step.kind === "join") {
      run!.members.push(item);
      continue;
    }

    if (run) yield run;
    run = step.kind === "start" ? { key: step.key, members: [item] } : undefined;
  }
  if (run) yield run;
}

/** Resolve the entire replacement at once. A singleton has a choice but no header. */
export function transferHeaders<Member extends {readonly expanded: boolean; readonly choice: {pending: number; lastClose: number}},
    Header extends {readonly expanded: boolean; readonly lastClose: number; readonly foldOrder?: number}>(
  runs: readonly {readonly members: readonly Member[]; readonly prefix?: Header}[],
  prior: ReadonlyMap<Member, Header | null>,
) {
  const surviving = new Map<Header, number>();
  for (const header of prior.values()) if (header) surviving.set(header, (surviving.get(header) ?? 0) + 1);

  return runs.map(({members, prefix}) => {
    const from = new Set<Header>();
    // A surviving header at an unchanged prefix already accounts for all of its members.
    if (prefix) from.add(prefix);
    let exposed = false, added = false, inherited = 0;
    let lastClose = prefix?.lastClose ?? 0, reveal = 0;
    for (const member of members) {
      const old = prior.get(member);
      lastClose = Math.max(lastClose, old?.lastClose ?? 0, member.choice.lastClose);
      if (member.expanded) reveal = Math.max(reveal, member.choice.pending);
      if (!prefix && members.length < 2) continue;
      if (old) { from.add(old); inherited++; }
      else if (old === null) exposed ||= member.expanded;
      else added ||= member.expanded;
    }

    // A split transfers the choice, not the control, even if one side became a singleton.
    const only = from.size === 1 ? [...from][0] : undefined;
    let foldOrder = reveal > lastClose ? reveal : 0;
    for (const header of from) foldOrder = Math.max(foldOrder, header.foldOrder ?? 0);
    return {
      lastClose, foldOrder,
      expanded: reveal > lastClose || exposed || (from.size ? [...from].some(header => header.expanded) : added),
      predecessor: only && (only === prefix || surviving.get(only) === inherited) ? only : undefined,
    };
  });
}
