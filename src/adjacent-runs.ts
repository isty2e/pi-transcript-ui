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
export function transferHeaders<Member extends {readonly expanded: boolean}, Header extends {readonly expanded: boolean}>(
  runs: readonly {readonly members: readonly Member[]}[],
  prior: ReadonlyMap<Member, Header | null>,
) {
  const surviving = new Map<Header, number>();
  for (const header of prior.values()) if (header) surviving.set(header, (surviving.get(header) ?? 0) + 1);

  return runs.map(({members}) => {
    const from = new Set<Header>();
    let exposed = false, added = false, inherited = 0;
    if (members.length > 1) for (const member of members) {
      const old = prior.get(member);
      if (old) { from.add(old); inherited++; }
      else if (old === null) exposed ||= member.expanded;
      else added ||= member.expanded;
    }

    // A split transfers the choice, not the control, even if one side became a singleton.
    const only = from.size === 1 ? [...from][0] : undefined;
    return {
      expanded: exposed || (from.size ? [...from].some(header => header.expanded) : added),
      predecessor: only && surviving.get(only) === inherited ? only : undefined,
    };
  });
}
