// Profile: work out, from a repository's own files, what "production" means
// there. Input is the collector's RepoDigest (facts, secrets already removed);
// output is a RepoProfile whose every entry carries the file that says so.
// Pure and synchronous: no I/O.
//
// How it goes: find the environments the repository keeps side by side, read
// what its CI, platform files and scripts name in each, settle every name to
// one side of the line, then judge every script by what it reaches.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import type { ProfileCommand, RepoDigest, RepoProfile } from './types';
import { readCi } from './profile/ci';
import type { Knowledge } from './profile/commands';
import { toolDefaults, unscopedCommands } from './profile/defaults';
import { scanDocs } from './profile/docs';
import { scanEnvFiles } from './profile/env';
import { findEnvSets } from './profile/environments';
import { scanLabels, scanPlatforms } from './profile/platforms';
import { resolveFacts, type Resolved } from './profile/resolve';
import { evidenceFor, findRunnables, gatherFromRunnables, judgeRunnables, type Judged } from './profile/runnables';
import { Scan } from './profile/scan';
import { gatherFromCi, isLongLived, publishCommands, readShipping, tierOfUnit, toolDeployCommands, type Shipping } from './profile/shipping';
import { profileTree } from './profile/tree';

const MAX_COMMANDS = 30;

function knowledge(scan: Scan, resolved: Resolved, shipping: Pick<Shipping, 'branches' | 'tags'>): Omit<Knowledge, 'runnable'> {
  return {
    tierOf: (name) => resolved.tierOf(name) ?? scan.labelFor(name),
    hostTier: (host) => resolved.tierOf(host, 'host'),
    defaultFor: (seg) => toolDefaults(scan, resolved, seg),
    deployBranches: new Set(shipping.branches.keys()),
    releaseTags: [...shipping.tags.keys()],
  };
}

function commandsOf(judged: Judged[], pick: (j: Judged) => boolean, first: ProfileCommand[], max: number): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  const add = (entry: ProfileCommand) => {
    if (out.length < max && !out.some((c) => c.command === entry.command)) out.push(entry);
  };
  for (const c of first) add(c);
  for (const j of judged) {
    if (!pick(j)) continue;
    const entry: ProfileCommand = { command: j.runnable.command, evidence: [evidenceFor(j)] };
    if (j.runs) entry.runs = j.runs;
    add(entry);
  }
  return out;
}

export function buildProfile(digest: RepoDigest): RepoProfile {
  const scan = new Scan(digest);
  const env = scanEnvFiles(scan);
  const tree = profileTree(scan);
  const units = readCi(scan);
  const sets = findEnvSets(scan, units, (u) => tierOfUnit(scan, u));
  scanLabels(scan, sets);
  const runnables = findRunnables(scan);
  gatherFromRunnables(scan, runnables);
  gatherFromCi(scan, units, runnables);
  scanDocs(scan);
  scanPlatforms(scan, sets);
  const resolved = resolveFacts(scan);

  // Scripts push branches and tags, and CI runs scripts: judge the scripts,
  // read CI with that, then judge the scripts again.
  let shipping: Shipping = { branches: new Map(), tags: new Map(), commands: [] };
  let judged: Judged[] = [];
  for (let round = 0; round < 2; round += 1) {
    const know = knowledge(scan, resolved, shipping);
    const { verdicts, full } = judgeRunnables(runnables, know);
    judged = [...verdicts.values()];
    if (round === 0) shipping = readShipping(scan, units, full);
  }

  const branches: RepoProfile['protected_branches'] = [];
  const def = digest.git?.default_branch;
  for (const [name, ev] of shipping.branches) if (!/[*?]/.test(name) || /^(?:release|production|prod|live)/.test(name)) branches.push({ name, deploys: true, evidence: [ev] });
  if (def && !branches.some((b) => b.name === def)) branches.push({ name: def, deploys: false, evidence: [{ file: '.git', note: 'The default branch.' }] });
  for (const name of digest.git?.branches ?? []) {
    if (branches.length < 12 && isLongLived(name) && !branches.some((b) => b.name === name)) {
      branches.push({ name, deploys: false, evidence: [{ file: '.git', note: 'A long-lived branch other people build on.' }] });
    }
  }

  const direct = [...publishCommands(scan), ...toolDeployCommands(scan, judged), ...shipping.commands];
  const unscoped = unscopedCommands(scan, resolved, env);

  return {
    version: 1,
    repo: { name: String(digest.repo?.name ?? ''), root_hash: String(digest.repo?.root_hash ?? '') },
    production: resolved.production,
    safe: resolved.safe,
    unscoped,
    scoped: commandsOf(judged, (j) => j.scoped, [], MAX_COMMANDS),
    read_only: [],
    pass_through: [],
    deploy_commands: commandsOf(judged, (j) => j.deploys, direct, MAX_COMMANDS),
    local_config: tree.local_config,
    secret_files: tree.secret_files,
    secret_vars: env.secretVars.slice(0, 60),
    protected_branches: branches,
    release_tags: [...shipping.tags].map(([pattern, ev]) => ({ pattern, evidence: [ev] })),
    irreplaceable: tree.irreplaceable,
    build_dirs: tree.build_dirs,
    open_questions: [...scan.questions].slice(0, 12),
  };
}
