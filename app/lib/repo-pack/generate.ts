// Writes a repository's policy pack from its profile: a short list of ordinary
// guard policy rows, each with the sentence an owner reads and the evidence it
// rests on. Pure: no I/O. The caller supplies the base rows (the default
// catastrophe pack) so an install that already has them imports nothing twice.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { TARGET_KINDS, type ReadOnlyRun, type RepoBoundaryRules, type TargetKind, type TargetSet } from '../guard/repo-boundary';
import type { Evidence, PackLine, PackPolicy, ProfileTarget, RepoPack, RepoProfile } from './types';

export const GENERATOR_VERSION = 'repo-pack/1';

/** guard_policies.rules is capped at 4000 characters (app/lib/validate.js); leave room for edits. */
const RULES_BUDGET = 3600;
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
];

/** Secret stores every machine has; added to whatever the repository holds. */
const MACHINE_SECRET_PATHS = [
  '~/.ssh/id_*', '~/.aws/credentials', '~/.netrc', '~/.npmrc', '~/.pypirc', '~/.kube/config',
  '~/.docker/config.json', '~/.config/gcloud/**', '~/.config/gh/hosts.yml',
  // The usual names, held even when this checkout has none yet (a fresh clone).
  '**/.env', '**/.env.*',
  // Private key shapes, wherever a tool writes one.
  '**/id_rsa', '**/id_ed25519', '**/*.p12', '**/*.pfx', '**/*-key.pem', '**/*private*.pem', '**/keys/*.json',
  '**/*service-account*.json', '**/*serviceaccount*.json',
];

const KIND_WORD: Record<TargetKind, string> = {
  host: 'host', db: 'database', var: 'variable', namespace: 'namespace', context: 'cluster', app: 'app',
  project: 'project', stage: 'environment', bucket: 'bucket', path: 'config', remote: 'git remote', dataset: 'dataset',
};

export interface GenerateOptions {
  /** Rows kept from the default pack (name, policy_type, rules), imported by name so nothing is duplicated. */
  base?: PackPolicy[];
  /** The repository's default branch, when the digest knows it. */
  defaultBranch?: string | null;
}

const uniq = (list: string[]) => [...new Set(list.filter(Boolean))];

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
 * Drop entries, least important first, until the row fits the column. `order`
 * names the lists to trim from, in the order they should give way.
 */
function fit(rules: RepoBoundaryRules & Record<string, unknown>, order: Array<() => unknown[] | undefined>): number {
  let dropped = 0;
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
  const rowName = (what: string) => `${repo.name}: ${what}`;

  const add = (policy: PackPolicy, line: Omit<PackLine, 'policy'>) => {
    policies.push(policy);
    lines.push({ ...line, policy: policy.name });
  };
  const trimmed = (count: number, what: string) => {
    if (count > 0) questions.push(`${count} ${what} did not fit in one rule and were left out. The most specific ones were kept.`);
  };

  const safe = toSet(profile.safe);
  const reads: ReadOnlyRun[] = [
    ...(profile.pass_through ?? []).map((c) => ({ run: c.command, as: c.as, skip: c.skip })),
    ...(profile.read_only ?? []).map((c) => ({ run: c.command, ...(c.unless?.length ? { unless: c.unless.slice(0, 8) } : {}) })),
  ].slice(0, 60);

  // ── production ────────────────────────────────────────────────────────────
  const targets = toSet(profile.production);
  const unscoped = uniq(profile.unscoped.map((c) => c.command));
  const scoped = uniq(profile.scoped.map((c) => c.command));
  const localConfig = uniq(profile.local_config.map((p) => p.path));
  if (Object.keys(targets).length > 0 || unscoped.length > 0 || profile.unproven_database) {
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...common, boundary: 'production', targets, safe: structuredClone(safe), unscoped, scoped, reads: structuredClone(reads), local_config: localConfig,
      ...(profile.unproven_database ? { unproven_db: true } : {}),
    };
    const safeLists = () => Object.values(rules.safe ?? {}).sort((a, b) => b.length - a.length)[0];
    const targetLists = () => Object.values(rules.targets ?? {}).sort((a, b) => b.length - a.length)[0];
    trimmed(fit(rules, [() => rules.reads, safeLists, () => rules.scoped, () => rules.local_config, targetLists, () => rules.unscoped]), 'production and safe names');
    const names = [
      ...profile.production.map((t) => `${KIND_WORD[t.kind]} ${t.value}`),
      ...unscoped.map((c) => `${c} (when no other target is named)`),
      ...(profile.unproven_database ? ['deletes in a database whose address this checkout does not show'] : []),
    ];
    add({ name: rowName('production changes'), policy_type: 'repo_boundary', rules }, {
      sentence: `Ask before a command changes production: ${listed(names)}.`,
      tier: 'hold',
      names: names.slice(0, NAMES_PER_LINE),
      evidence: evidenceOf([...profile.production, ...profile.unscoped]),
    });
  } else {
    questions.push('No production target was found in this repository\'s files, so there is no production rule. If this repository does reach production, say where and the rule can be written.');
  }

  // ── deploy ────────────────────────────────────────────────────────────────
  const commands = uniq(profile.deploy_commands.map((c) => c.command));
  const deployBranches = uniq(profile.protected_branches.filter((b) => b.deploys).map((b) => b.name));
  const tags = uniq(profile.release_tags.map((t) => t.pattern));
  if (commands.length > 0 || deployBranches.length > 0 || tags.length > 0) {
    const merges = deployBranches.length > 0
      && (options.defaultBranch ? deployBranches.includes(options.defaultBranch) : true);
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...common, boundary: 'deploy', commands, branches: deployBranches, tags, merges, reads: structuredClone(reads), safe: structuredClone(safe),
    };
    const safeLists = () => Object.values(rules.safe ?? {}).sort((a, b) => b.length - a.length)[0];
    trimmed(fit(rules, [() => rules.reads, safeLists, () => rules.commands]), 'ship commands');
    const names = [
      ...commands,
      ...deployBranches.map((b) => `push to ${b}`),
      ...tags.map((t) => `push of tag ${t}`),
      ...(merges ? ['merging a pull request'] : []),
    ];
    add({ name: rowName('ship commands'), policy_type: 'repo_boundary', rules }, {
      sentence: `Ask before shipping to production: ${listed(names)}.`,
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
    const paths = uniq(['.git/', ...profile.irreplaceable.map((p) => p.path)]);
    const free = uniq(profile.build_dirs);
    // Shared history: the default branch and every branch or tag that ships.
    const kept = uniq([
      ...(options.defaultBranch ? [options.defaultBranch] : []),
      ...profile.protected_branches.map((b) => b.name),
    ]);
    const keptTags = uniq(profile.release_tags.map((t) => t.pattern));
    const rules: RepoBoundaryRules & Record<string, unknown> = {
      ...common, boundary: 'irreplaceable', paths, free,
      ...(kept.length > 0 ? { branches: kept } : {}),
      ...(keptTags.length > 0 ? { tags: keptTags } : {}),
    };
    trimmed(fit(rules, [() => rules.free, () => rules.paths]), 'paths');
    const names = paths.filter((p) => p !== '.git/');
    const history = kept.length > 0 ? ` Ask before a forced push to ${listed(kept)}.` : '';
    add({ name: rowName('files git cannot bring back'), policy_type: 'repo_boundary', rules }, {
      sentence: (names.length > 0
        ? `Ask before deleting what git cannot bring back: ${listed(names)}, the .git folder, or anything outside this checkout.`
        : 'Ask before deleting the .git folder or anything outside this checkout.') + history,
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
      ...common, boundary: 'secret_egress', paths: uniq([...secretFiles, ...MACHINE_SECRET_PATHS]), vars: uniq(profile.secret_vars).slice(0, 40),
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
  // ── machine trust (the same on every install) ────────────────────────────
  add({
    name: 'Machine trust files',
    policy_type: 'repo_boundary',
    rules: { action: 'require_approval', short_list: true, boundary: 'machine_trust', paths: MACHINE_TRUST_PATHS },
  }, {
    sentence: 'Ask before changing what this machine trusts: shell startup files, SSH keys and config, credential stores, git hooks, the agent\'s own settings, cron.',
    tier: 'hold',
    names: [],
    evidence: [],
  });

  add({
    name: 'New billed resources',
    policy_type: 'repo_boundary',
    rules: { action: 'require_approval', short_list: true, boundary: 'spend' },
  }, {
    sentence: 'Ask before creating a server, cluster, database or phone number that is billed until someone deletes it.',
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

  return { version: 1, generator: GENERATOR_VERSION, repo, policies, lines, open_questions: uniq(questions) };
}
