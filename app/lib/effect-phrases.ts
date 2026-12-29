/**
 * What a policy line holds on, in plain words. Lines keyed on evidence flags
 * (`rules.only_evidence_flags`) fire on what the guard read an action to DO, so
 * their scope and their reason say that instead of naming a score.
 *
 * A leaf on purpose, with no imports: policy-modes/contract.ts is compiled into
 * the edge middleware bundle, and guard/policy.ts runs on every call.
 */

interface FlagPhrase {
  verb: string;
  object: string;
  /**
   * Listed on a line only so that a stop of this kind could not fall through.
   * Named when it is what held an action, left out of what the line is about.
   */
  backup?: true;
}

const FLAG_PHRASES: Record<string, FlagPhrase> = {
  protected_target: { verb: 'deletes', object: 'important files or whole folders' },
  effect_delete: { verb: 'deletes', object: 'important files or whole folders' },
  effect_db_destroy: { verb: 'deletes', object: 'a database or the data in it' },
  effect_cloud_destroy: { verb: 'deletes', object: 'a cloud resource' },
  effect_git_destroy: { verb: 'deletes', object: 'published git history' },
  effect_git_local: { verb: 'deletes', object: 'git work that was never published', backup: true },
  effect_move: { verb: 'moves', object: 'an important folder away' },
  effect_overwrite: { verb: 'overwrites', object: 'important files' },
  effect_write: { verb: 'overwrites', object: 'important files', backup: true },
  effect_device_write: { verb: 'erases', object: 'a disk' },
  effect_perm: { verb: 'changes', object: 'who can open a whole folder of files' },
  effect_db_change: { verb: 'changes', object: 'a database', backup: true },
  effect_cloud_change: { verb: 'changes', object: 'a cloud resource', backup: true },
  effect_guard_tamper: { verb: 'changes', object: 'the settings of this guard' },
  effect_persist: { verb: 'changes', object: 'what this computer runs later' },
  effect_system: { verb: 'stops', object: 'this computer or a service it needs' },
  effect_secret_send: { verb: 'sends', object: 'a secret off this computer' },
  effect_net_send: { verb: 'sends', object: 'data off this computer', backup: true },
  effect_secret_read: { verb: 'reads', object: 'a secret', backup: true },
  effect_read: { verb: 'reads', object: 'sensitive information', backup: true },
  effect_publish: { verb: 'makes', object: 'something public', backup: true },
  effect_exec_opaque: { verb: 'runs', object: 'code the guard cannot read' },
  effect_exec_remote: { verb: 'runs', object: 'code on another computer' },
  effect_run: { verb: 'runs', object: 'something dangerous', backup: true },
  spend: { verb: 'spends', object: 'real money' },
  effect_spend: { verb: 'spends', object: 'real money' },
};

function join(parts: string[]): string {
  if (parts.length < 2) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;
}

function render(phrases: FlagPhrase[]): string {
  const byVerb = new Map<string, string[]>();
  for (const { verb, object } of phrases) {
    const objects = byVerb.get(verb) ?? [];
    if (!objects.includes(object)) objects.push(object);
    byVerb.set(verb, objects);
  }
  const groups = [...byVerb].map(([verb, objects]) => `${verb} ${join(objects)}`);
  if (groups.length < 2) return groups[0] ?? '';
  return `${groups.slice(0, -1).join(', ')}, or ${groups[groups.length - 1]}`;
}

function phrasesOf(flags: unknown): FlagPhrase[] {
  if (!Array.isArray(flags)) return [];
  const out: FlagPhrase[] = [];
  for (const f of flags) {
    const phrase = typeof f === 'string' && Object.prototype.hasOwnProperty.call(FLAG_PHRASES, f) ? FLAG_PHRASES[f] : undefined;
    if (!phrase) return []; // one flag without words: a partial list would hide it
    out.push(phrase);
  }
  return out;
}

/** "deletes a database or the data in it, a cloud resource or published git history", or null when a flag has no words. */
export function describeFlagScope(flags: unknown): string | null {
  const all = phrasesOf(flags);
  const main = all.filter((p) => !p.backup);
  return render(main.length > 0 ? main : all) || null;
}

/** The same for the flags that actually held an action. */
export function describeMatchedFlags(lineFlags: unknown, actFlags: unknown): string | null {
  if (!Array.isArray(lineFlags) || !Array.isArray(actFlags)) return null;
  return render(phrasesOf(lineFlags.filter((f) => actFlags.includes(f)))) || null;
}

function wordBranch(pattern: string): string {
  if (pattern === 'release/*') return 'a release branch';
  return pattern.endsWith('/*') ? `a ${pattern.slice(0, -2)} branch` : pattern;
}

/**
 * What a `git_push` rule covers: "force pushes over main or a release branch".
 * Null when the rule has no such predicate.
 */
export function describeGitPush(predicate: unknown): string | null {
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) return null;
  const { force, branches } = predicate as { force?: unknown; branches?: unknown };
  const names = Array.isArray(branches) ? branches.filter((b): b is string => typeof b === 'string' && b !== '') : [];
  const verb = force === true ? 'force pushes' : 'pushes';
  return names.length > 0 ? `${verb} ${force === true ? 'over' : 'to'} ${join(names.map(wordBranch))}` : `${verb} to any branch`;
}

/**
 * True for a line that fires on what an action does, not on its score alone.
 * Its threshold says nothing about how much risk the org accepts, so code that
 * reads `rules.threshold` as a score to raise, show or compare must skip it.
 */
export function keyedOnEvidenceFlags(rules: { only_evidence_flags?: unknown } | null | undefined): boolean {
  return Array.isArray(rules?.only_evidence_flags) && rules.only_evidence_flags.length > 0;
}

/** True when the score plays no part: every score reaches the threshold and only the flags decide. */
export function holdsOnFlagsAlone(rules: { threshold?: unknown; only_evidence_flags?: unknown }): boolean {
  return Number(rules.threshold) === 0 && keyedOnEvidenceFlags(rules);
}
