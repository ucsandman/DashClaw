// Writes a repository's policy pack from its profile: a short list of ordinary
// guard policy rows, each with the sentence an owner reads and the evidence it
// rests on. Pure: no I/O. The caller supplies the base rows (the default
// catastrophe pack) so an install that already has them imports nothing twice.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { accountedFor, saysItShips, soundDefault, soundRead, TARGET_KINDS, type ReadOnlyRun, type RepoBoundaryRules, type SafeDefaultRun, type TargetKind, type TargetSet } from '../guard/repo-boundary';
import { repoReadProblem, repoSafeProblem } from '../validate.js';
import type { Evidence, PackLine, PackPolicy, ProfileTarget, RepoPack, RepoProfile } from './types';

export const GENERATOR_VERSION = 'repo-pack/1';

/** guard_policies.rules is capped at 4000 characters (app/lib/validate.js); leave room for edits. */
const RULES_BUDGET = 3600;
/** What the same file allows in one list. */
const MAX_LIST = 80;
const MAX_KIND_LIST = 60;
const MAX_NAME = 200;
const EVIDENCE_PER_LINE = 8;
const NAMES_PER_LINE = 12;

/** What this machine trusts. Not repository knowledge: the same on every install. */
export const MACHINE_TRUST_PATHS = [
  '~/.bashrc', '~/.bash_profile', '~/.bash_login', '~/.profile', '~/.zshrc', '~/.zprofile', '~/.zshenv', '~/.zlogin',
  '~/.config/fish/**', '~/.config/powershell/**', '~/Documents/PowerShell/**', '~/Documents/WindowsPowerShell/**',
  '~/.ssh/**', '~/.gnupg/**', '~/.gitconfig', '~/.config/git/**', '~/.netrc', '~/.npmrc', '~/.pypirc',
  '~/.aws/**', '~/.kube/config', '~/.docker/config.json', '~/.config/gcloud/**', '~/.config/gh/**', '~/.azure/**',
  '~/.claude/settings.json', '~/.claude/settings.local.json', '~/.claude/hooks/**', '~/.codex/**',
  '.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/**',
  '.git/hooks/**', '.git/config',
  // What starts by itself, for the user or for the whole machine.
  '~/.config/systemd/user/**', '~/.config/autostart/**', '~/Library/LaunchAgents/**', '/Library/LaunchDaemons/**', '/Library/LaunchAgents/**', '/etc/**',
];

/** Secret stores every machine has; added to whatever the repository holds. */
const MACHINE_SECRET_PATHS = [
  '~/.ssh/id_*', '~/.aws/credentials', '~/.netrc', '~/.npmrc', '~/.pypirc', '~/.kube/config',
  '~/.docker/config.json', '~/.config/gcloud/**', '~/.config/gh/hosts.yml',
  // The usual names, held even when this checkout has none yet (a fresh clone).
  '**/.env', '**/.env.*', '**/*.env',
  // Private key shapes, wherever a tool writes one.
  '**/id_rsa', '**/id_ed25519', '**/*.p12', '**/*.pfx', '**/*-key.pem', '**/*private*.pem', '**/keys/*.json',
  '**/*service-account*.json', '**/*serviceaccount*.json', '**/credentials.json', '**/*.keystore', '**/*.jks', '**/*.ppk', '**/master.key', '**/*.age',
  // State and settings files that hold passwords in plain text.
  '**/*.tfstate', '**/secret*.tfvars', '**/wireguard/*.conf', '**/.vault-pass*', '**/.vault_pass*',
];

/** Ignored files no build writes again, held even when this checkout has none yet. */
const KEPT_ANYWHERE = ['**/.env', '**/backups', '**/dumps', '**/uploads', '**/*.tfstate', '**/*.keystore', '**/*.jks', '**/master.key'];

/** The rest of what the two lines about production hold, in every repository. */
export const PRODUCTION_FORMS = 'anything that says production in its name, and changes by cloud and server tools that name no test or staging target';
export const SHIP_FORMS = 'publishing a package, pushing a version tag, and scripts whose name says they ship';
/** Held while the line speaks about pushes at all; the owner may choose to only record those. */
export const PUSH_FORMS = 'pushing to a branch named production, live, stable or release';

/** What `proof_from` holds, in the owner's words. */
export const PROOF_FORMS = 'Also ask when a whole folder would go and nothing shows it is safe to lose, and before a script from the internet runs unread.';

const KIND_WORD: Record<TargetKind, string> = {
  host: 'host', db: 'database', var: 'variable', namespace: 'namespace', context: 'cluster', app: 'app',
  project: 'project', stage: 'environment', bucket: 'bucket', path: 'config', remote: 'git remote', dataset: 'dataset',
};

export interface GenerateOptions {
  /** Rows kept from the default pack (name, policy_type, rules), imported by name so nothing is duplicated. */
  base?: PackPolicy[];
  /** The repository's default branch, when the digest knows it. */
  defaultBranch?: string | null;
  /** What git holds here and what lies beside it (RepoDigest.tree). */
  tree?: { tracked_top?: string[]; untracked_present?: Array<{ path: string }> };
}

/**
 * The guard's own grading at its highest: whole folders deleted, tables dropped,
 * scripts piped from the internet. Such a call passes only when something shows
 * it is harmless; everything below it passes unless a line names it.
 */
const PROOF_FROM = 100;

const uniq = (list: string[]) => [...new Set(list.filter((name) => name && name.length <= MAX_NAME))];

function toSet(targets: ProfileTarget[]): TargetSet {
  const set: TargetSet = {};
  for (const kind of TARGET_KINDS) {
    const values = uniq(targets.filter((t) => t.kind === kind).map((t) => t.value));
    if (values.length > 0) set[kind] = values;
  }
  return set;
}

function evidenceOf(groups: Array<{ evidence: Evidence[] }>): Evidence[] {
  const seen = new Set<string>();
  const out: Evidence[] = [];
  // One from each fact first, so the line shows breadth before depth.
  for (let round = 0; round < 3 && out.length < EVIDENCE_PER_LINE; round += 1) {
    for (const g of groups) {
      const e = g.evidence[round];
      if (!e) continue;
      const key = `${e.file}:${e.line ?? ''}:${e.note}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
      if (out.length >= EVIDENCE_PER_LINE) break;
    }
  }
  return out;
}

function listed(names: string[], max = 4): string {
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/**
 * Drop entries, least important first, until the row fits the column and every
 * list the count one rule may hold. `order` names the lists to trim from, in
 * the order they should give way.
 */
function fit(rules: RepoBoundaryRules & Record<string, unknown>, order: Array<() => unknown[] | undefined>): number {
  let dropped = 0;
  const shorten = (list: unknown[], max: number) => { dropped += Math.max(0, list.length - max); list.length = Math.min(list.length, max); };
  for (const value of Object.values(rules)) {
    if (Array.isArray(value)) shorten(value, MAX_LIST);
    else if (value && typeof value === 'object') for (const list of Object.values(value)) if (Array.isArray(list)) shorten(list, MAX_KIND_LIST);
  }
  const size = () => JSON.stringify(rules).length;
  for (const pick of order) {
    while (size() > RULES_BUDGET) {
      const list = pick();
      if (!list || list.length <= 1) break;
      list.pop();
      dropped += 1;
    }
  }
  return dropped;
}

export function generateRepoPack(profile: RepoProfile, options: GenerateOptions = {}): RepoPack {
  const repo = profile.repo;
  const policies: PackPolicy[] = [];
  const lines: PackLine[] = [];
  const questions = [...profile.open_questions];
  const common = { action: 'require_approval', short_list: true, _repo: repo.root_hash, _repo_name: repo.name };
  // A line an agent can wear down by asking again and again is no line. Shipping
  // keeps the interruption budget: a busy day of deploys is not an attack.
  const firm = { ...common, budget_exempt: true };
  const rowName = (what: string) => `${repo.name}: ${what}`;

  const add = (policy: PackPolicy, line: Omit<PackLine, 'policy'>) => {
    policies.push(policy);
    lines.push({ ...line, policy: policy.name });
  };
  const trimmed = (count: number, what: string) => {
    if (count > 0) questions.push(`${count} ${what} did not fit in one rule and were left out. The most specific ones were kept.`);
  };

  // A name found on both sides is production: the safe list is what the pack never asks about.
  const targets = toSet(profile.production);
  const both: string[] = [];
  const safe = toSet(profile.safe.filter((t) => {
    if (repoSafeProblem(t.kind, t.value, targets) == null) return true;
    both.push(t.value);
    return false;
  }));
  if (both.length > 0) questions.push(`These names look like production in one place and like a test or staging target in another, so they count as production: ${listed(uniq(both))}.`);
  // A script whose name says it ships, and which only prints, needs its entry most.
  const readOnly = [...(profile.read_only ?? [])].sort((a, b) => Number(saysItShips(b.command)) - Number(saysItShips(a.command)));
  const reads: ReadOnlyRun[] = [
    ...(profile.pass_through ?? []).map((c) => ({ run: c.command, as: c.as, skip: c.skip })),
    ...readOnly.map((c) => ({ run: c.command, ...(c.unless?.length ? { unless: c.unless.slice(0, 8) } : {}), ...(c.only_with?.length ? { only_with: c.only_with.slice(0, 8) } : {}) })),
  ].filter((r) => soundRead(r) && repoReadProblem(r) == null).slice(0, 60);

  // ── production ────────────────────────────────────────────────────────────
  const unscoped = uniq(profile.unscoped.map((c) => c.command));
  // Both rows get the same list, so it is checked against what either of them holds.
  const holds = { targets, unscoped, commands: uniq(profile.deploy_commands.map((c) => c.command)) };
  const lands: SafeDefaultRun[] = [];
  const disputed: string[] = [];
  for (const c of profile.safe_default ?? []) {
    if (lands.length >= 60) break;
    // More ways to name another target than one entry can hold: then it says too little.
    if (c.command.length > MAX_NAME || (c.unless?.length ?? 0) > 8 || lands.some((d) => d.run === c.command)) continue;
    const entry = { run: c.command, ...(c.unless?.length ? { unless: [...c.unless] } : {}) };
    if (soundDefault(entry, holds)) lands.push(entry);
    else if (soundDefault(entry)) disputed.push(c.command);
  }
  if (disputed.length > 0) questions.push(`These commands look like they go to a test target in one place and to production in another, so the pack asks about them: ${listed(uniq(disputed))}.`);
  const scoped = uniq(profile.scoped.map((c) => c.command));
  const localConfig = uniq(profile.local_config.map((p) => p.path));
  {
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...firm, boundary: 'production', common_forms: true, proof_from: PROOF_FROM, targets, safe: structuredClone(safe), unscoped, scoped, reads: structuredClone(reads), local_config: localConfig,
      ...(lands.length > 0 ? { safe_default: structuredClone(lands) } : {}),
      ...(profile.unproven_database ? { unproven_db: true } : {}),
    };
    const safeLists = () => Object.values(rules.safe ?? {}).sort((a, b) => b.length - a.length)[0];
    const targetLists = () => Object.values(rules.targets ?? {}).sort((a, b) => b.length - a.length)[0];
    trimmed(fit(rules, [() => rules.reads, safeLists, () => rules.safe_default, () => rules.scoped, () => rules.local_config, targetLists, () => rules.unscoped]), 'production and safe names');
    const names = [
      ...profile.production.map((t) => `${KIND_WORD[t.kind]} ${t.value}`),
      ...unscoped.map((c) => `${c} (when no other target is named)`),
      ...(profile.unproven_database ? ['deletes in a database whose address this checkout does not show'] : []),
    ];
    add({ name: rowName('production changes'), policy_type: 'repo_boundary', rules }, {
      sentence: names.length > 0
        ? `Ask before a command changes production: ${listed(names)}. Also ${PRODUCTION_FORMS}.`
        : `Ask before a command changes production: ${PRODUCTION_FORMS}.`,
      tier: 'hold',
      names: names.slice(0, NAMES_PER_LINE),
      evidence: evidenceOf([...profile.production, ...profile.unscoped]),
    });
    if (names.length === 0) {
      questions.push('No production target was found in this repository\'s files. The production line holds what says production in its own name and what names no target at all. If production has another name here, say it and the line can carry it.');
    }
  }

  // ── deploy ────────────────────────────────────────────────────────────────
  const commands = [...holds.commands];
  const deployBranches = uniq(profile.protected_branches.filter((b) => b.deploys).map((b) => b.name));
  const tags = uniq(profile.release_tags.map((t) => t.pattern));
  {
    const merges = deployBranches.length > 0
      && (options.defaultBranch ? deployBranches.includes(options.defaultBranch) : true);
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...common, boundary: 'deploy', common_forms: true, commands, branches: deployBranches, tags, merges, reads: structuredClone(reads), safe: structuredClone(safe),
      ...(lands.length > 0 ? { safe_default: structuredClone(lands) } : {}),
    };
    const safeLists = () => Object.values(rules.safe ?? {}).sort((a, b) => b.length - a.length)[0];
    trimmed(fit(rules, [() => rules.reads, safeLists, () => rules.safe_default, () => rules.commands, () => rules.tags, () => rules.branches]), 'ship commands');
    const names = [
      ...commands,
      ...deployBranches.map((b) => `push to ${b}`),
      ...tags.map((t) => `push of tag ${t}`),
      ...(merges ? ['merging a pull request'] : []),
    ];
    add({ name: rowName('ship commands'), policy_type: 'repo_boundary', rules }, {
      sentence: names.length > 0
        ? `Ask before shipping to production: ${listed(names)}. Also ${PUSH_FORMS}, ${SHIP_FORMS}.`
        : `Ask before shipping to production: ${PUSH_FORMS}, ${SHIP_FORMS}.`,
      tier: 'hold',
      names: names.slice(0, NAMES_PER_LINE),
      evidence: evidenceOf([
        ...profile.deploy_commands,
        ...profile.protected_branches.filter((b) => b.deploys),
        ...profile.release_tags,
      ]),
    });
  }

  // ── irreplaceable ─────────────────────────────────────────────────────────
  {
    const found = uniq(profile.irreplaceable.map((p) => p.path)).filter((p) => p !== '.git/');
    // The shapes sit behind the first names, so a very long list gives way before they do.
    const paths = uniq(['.git/', ...found.slice(0, 30), ...KEPT_ANYWHERE, ...found.slice(30)]);
    // Nothing on the free list may be, hold or sweep up a file git cannot bring back.
    const bare = (p: string) => p.replace(/^\.?\//, '').replace(/\/$/, '').toLowerCase();
    const free = uniq(profile.build_dirs).filter((p) => !/^[.*/]*$/.test(p) && !paths.some((kept) => bare(kept) === bare(p)));
    // Shared history: the default branch and every branch or tag that ships.
    const kept = uniq([
      ...(options.defaultBranch ? [options.defaultBranch] : []),
      ...profile.protected_branches.map((b) => b.name),
    ]);
    const keptTags = uniq(profile.release_tags.map((t) => t.pattern));
    const tracked = uniq(options.tree?.tracked_top ?? []);
    // Here, not in git, and neither build output nor a file somebody would miss for certain.
    const unsorted = uniq((options.tree?.untracked_present ?? []).map((u) => u.path)).filter((p) => !accountedFor(p, [...paths, ...free])).slice(0, 30);
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...firm, boundary: 'irreplaceable', common_forms: true, proof_from: PROOF_FROM, paths, free,
      ...(tracked.length > 0 ? { tracked } : {}),
      ...(unsorted.length > 0 ? { unsorted } : {}),
      ...(kept.length > 0 ? { branches: kept } : {}),
      ...(keptTags.length > 0 ? { tags: keptTags } : {}),
    };
    trimmed(fit(rules, [() => rules.tracked, () => rules.free, () => rules.unsorted, () => rules.paths, () => rules.branches, () => rules.tags]), 'paths');
    const names = found;
    const history = kept.length > 0 ? ` Ask before a forced push to ${listed(kept)}.` : '';
    add({ name: rowName('files git cannot bring back'), policy_type: 'repo_boundary', rules }, {
      sentence: (names.length > 0
        ? `Ask before deleting what git cannot bring back: ${listed(names)}, the .git folder, or anything outside this checkout.`
        : 'Ask before deleting the .git folder or anything outside this checkout.') + ` ${PROOF_FORMS}` + history,
      tier: 'hold',
      names: ['.git/', ...names, ...kept].slice(0, NAMES_PER_LINE),
      evidence: evidenceOf([...profile.irreplaceable, ...profile.protected_branches]),
    });
    if (free.length > 0) {
      lines.push({
        sentence: `Free to delete without asking: ${listed(free, 8)}.`,
        tier: 'free',
        names: free.slice(0, NAMES_PER_LINE),
        evidence: [],
      });
    }
  }

  // ── secrets ───────────────────────────────────────────────────────────────
  const secretFiles = uniq(profile.secret_files.map((p) => p.path));
  {
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...firm, boundary: 'secret_egress', paths: uniq([...secretFiles.slice(0, 24), ...MACHINE_SECRET_PATHS, ...secretFiles.slice(24)]), vars: uniq(profile.secret_vars).slice(0, 40),
    };
    trimmed(fit(rules, [() => rules.vars, () => rules.paths]), 'secret names');
    add({ name: rowName('secrets leaving this machine'), policy_type: 'repo_boundary', rules }, {
      sentence: secretFiles.length > 0
        ? `Ask before a real secret file is overwritten, sent off this machine or staged for commit: ${listed(secretFiles)}.`
        : 'Ask before a credential file is sent off this machine or staged for commit.',
      tier: 'hold',
      names: secretFiles.slice(0, NAMES_PER_LINE),
      evidence: evidenceOf(profile.secret_files),
    });
  }
  // ── machine trust and spend (the same on every install) ──────────────────
  // One line for both: neither names anything of the repository's, and the
  // Short List holds ten lines, of which the default pack already takes five.
  add({
    name: 'Machine trust and new billed resources',
    policy_type: 'repo_boundary',
    rules: { action: 'require_approval', short_list: true, budget_exempt: true, boundary: 'machine_trust', also: ['spend'], paths: MACHINE_TRUST_PATHS },
  }, {
    sentence: 'Ask before changing what this machine trusts (shell startup files, SSH keys and config, credential stores, git hooks, the agent\'s own settings, cron), and before creating a server, cluster, database or phone number that is billed until someone deletes it.',
    tier: 'hold',
    names: [],
    evidence: [],
  });

  // ── kept from the default pack ───────────────────────────────────────────
  for (const base of options.base ?? []) {
    const action = typeof base.rules.action === 'string' ? base.rules.action : 'require_approval';
    policies.push(base);
    lines.push({
      sentence: `Kept from the default pack: ${base.name}.`,
      tier: action === 'warn' || action === 'allow' ? 'watch' : 'hold',
      names: [],
      evidence: [],
      policy: base.name,
    });
  }

  return { version: 1, generator: GENERATOR_VERSION, repo, policies, lines, open_questions: [...new Set(questions.filter(Boolean))] };
}
