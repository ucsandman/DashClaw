// What a rule written from a repository lets through, in the words an owner
// reads on /policies/packs.
//
// A `repo_boundary` rule holds commands, and some of its fields do the opposite:
// they take a command out of the rule. Those fields come from the uploaded
// digest like all the others, so a wrong name in one of them is a hole in the
// pack. The owner turns the pack on, so the owner has to be able to read them.
// The meaning of each field is written down beside RepoBoundaryRules in
// app/lib/guard/repo-boundary.ts; a unit test pins the two together.

/** Names a rule lets through for the same reason. No names: the reason is the whole statement. */
export interface NeverAsked {
  what: string;
  names: string[];
}

/** Rule fields that let something through. namedEntries (import-pack.ts) leaves these to this file. */
export const EXEMPTING_FIELDS = new Set(['safe', 'reads', 'scoped', 'safe_default', 'free', 'tracked']);

const KINDS: Record<string, string> = {
  host: 'Hosts',
  db: 'Databases',
  var: 'Variables',
  namespace: 'Namespaces',
  context: 'Clusters',
  app: 'Apps',
  project: 'Cloud projects',
  stage: 'Environments',
  bucket: 'Buckets',
  path: 'Config files',
  remote: 'Git remotes',
  dataset: 'Datasets',
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);

/** "`--apply`", "`--apply` or `APPLY`", "`--apply`, `APPLY` or `run`". */
function either(words: string[]): string {
  const quoted = words.map((w) => `\`${w}\``);
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`;
}

/** Why a command in `reads` is let through. */
function readsWhat(entry: Record<string, unknown>): string {
  if (typeof entry.as === 'string' && entry.as) {
    const skip = typeof entry.skip === 'number' && entry.skip > 0 ? entry.skip : 0;
    const after = skip === 0 ? '' : skip === 1 ? ', after their first word' : `, after their first ${skip} words`;
    return `Commands judged only by what they hand to \`${entry.as}\`${after}`;
  }
  const unless = texts(entry.unless);
  const flags = texts(entry.only_with);
  if (flags.length > 0) return `Commands taken as changing nothing while ${either(flags)} is given${unless.length > 0 ? `, until ${either(unless)} is` : ''}`;
  return `Commands taken as changing nothing${unless.length > 0 ? ` until ${either(unless)} is given` : ''}`;
}

/** Everything one rule lets through, grouped by the reason, in a fixed order. */
export function neverAsked(rules: Record<string, unknown>): NeverAsked[] {
  const groups = new Map<string, Set<string>>();
  const add = (what: string, names: string[]) => {
    const group = groups.get(what) ?? new Set<string>();
    for (const name of names) group.add(name);
    groups.set(what, group);
  };

  if (isObject(rules.safe)) {
    for (const [kind, list] of Object.entries(rules.safe)) {
      const names = texts(list);
      if (names.length > 0) add(`${KINDS[kind] ?? `Names (${kind})`} taken as not production`, names);
    }
  }
  if (Array.isArray(rules.reads)) {
    for (const entry of rules.reads) {
      if (isObject(entry) && typeof entry.run === 'string') add(readsWhat(entry), [entry.run]);
    }
  }
  const scoped = texts(rules.scoped);
  if (scoped.length > 0) add('Commands asked about only when they are given production', scoped);
  if (Array.isArray(rules.safe_default)) {
    for (const entry of rules.safe_default) {
      if (!isObject(entry) || typeof entry.run !== 'string') continue;
      const unless = texts(entry.unless);
      add(`Commands that go to a test target unless another is named${unless.length > 0 ? `, for instance with ${either(unless)}` : ''}`, [entry.run]);
    }
  }
  const free = texts(rules.free);
  if (free.length > 0) add('Folders and files free to delete', free);
  const tracked = texts(rules.tracked);
  if (tracked.length > 0) add('Files and folders git holds, so a delete can be undone', tracked);
  // A hold that is absent. The commands under `unscoped` are held whatever they name.
  if (rules.boundary === 'production' && rules.unproven_db !== true) {
    add('Deletes that name no database, except with a command this pack takes as production by default', []);
  }
  return [...groups].map(([what, names]) => ({ what, names: [...names] }));
}

/** The same for a whole pack: one list, each name once per reason. */
export function packNeverAsked(rows: Array<{ policy_type: string; rules: Record<string, unknown> }>): NeverAsked[] {
  const all = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.policy_type !== 'repo_boundary') continue;
    for (const { what, names } of neverAsked(row.rules)) {
      const group = all.get(what) ?? new Set<string>();
      for (const name of names) group.add(name);
      all.set(what, group);
    }
  }
  return [...all].map(([what, names]) => ({ what, names: [...names] }));
}

/** What `now` lets through that `before` did not. */
export function newlyNeverAsked(before: NeverAsked[], now: NeverAsked[]): NeverAsked[] {
  const known = new Map(before.map((group) => [group.what, new Set(group.names)]));
  return now.flatMap(({ what, names }) => {
    const had = known.get(what);
    if (!had) return [{ what, names }];
    const added = names.filter((name) => !had.has(name));
    return added.length > 0 ? [{ what, names: added }] : [];
  });
}
