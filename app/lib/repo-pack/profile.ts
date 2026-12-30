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
import { readAliases } from './profile/aliases';
import { readCi } from './profile/ci';
import type { Knowledge, ToolDefault } from './profile/commands';
import { readContexts } from './profile/context';
import { productionInDefaultEnv, toolDefaults, toolsOnEnv, unprovenDatabase, unscopedCommands } from './profile/defaults';
import { scanDocs } from './profile/docs';
import { noteSaid, readSaid } from './profile/said';
import { scanEnvFiles, type EnvResult } from './profile/env';
import { findEnvSets, memberOf, type EnvSet } from './profile/environments';
import { scanGeneric } from './profile/generic';
import { gitDeploys, scanRemotes } from './profile/gitdeploy';
import { askedCommands, documentedCommands } from './profile/guide';
import { tierOfLabel, tierOfName } from './profile/labels';
import { landsSafely, safeDefaults } from './profile/lands';
import { scanLabels, scanPlatforms } from './profile/platforms';
import { learnFromPromotion, learnFromVariants } from './profile/promote';
import { resolveFacts, type Resolved } from './profile/resolve';
import { evidenceFor, findRunnables, gatherFromRunnables, judgeRunnables, type Judged } from './profile/runnables';
import { Scan } from './profile/scan';
import { gatherFromCi, isLongLived, publishCommands, readShipping, tierOfUnit, toolDeployCommands, type Shipping } from './profile/shipping';
import { packageCommands, pipelinePublishes, sayProduction, shipCommands, usedStacks } from './profile/stacks';
import { profileTree } from './profile/tree';
import { findTunnels } from './profile/tunnels';

const MAX_COMMANDS = 40;

function knowledge(scan: Scan, sets: EnvSet[], resolved: Resolved, shipping: Pick<Shipping, 'branches' | 'tags'>, held: ToolDefault[], env: EnvResult): Omit<Knowledge, 'runnable'> {
  const hit = productionInDefaultEnv(scan, resolved, env);
  return {
    tierOf: (name) => resolved.tierOf(name) ?? scan.labelFor(name),
    tierOfPiece: (name) => (name.length >= 5 && /[-_.\d]/.test(name) ? resolved.tierOf(name) : resolved.tierOf(name, 'stage')) ?? scan.labelFor(name),
    hostTier: (host) => resolved.tierOf(host, 'host'),
    defaultFor: (seg) => toolDefaults(scan, resolved, seg, held),
    envIsProduction: hit ? `${hit.file} points it at production (${hit.value}).` : null,
    deployBranches: new Set(shipping.branches.keys()),
    releaseTags: [...shipping.tags.keys()],
    envFileTier: (path) => {
      const p = path.replace(/^\.\//, '').toLowerCase();
      const hit = memberOf(sets, p);
      if (hit) return hit.member.tier;
      const word = p.split('/').pop()?.replace(/^\.?env[.-]?|\.?env$|\.local$/g, '') ?? '';
      return word ? scan.tierOfWord(word, true) ?? scan.tierInName(word) : null;
    },
  };
}

/** The repository's own scripts sit between what its files settle outright (`first`) and what its platforms are known for (`last`). */
function commandsOf(judged: Judged[], pick: (j: Judged) => boolean, first: ProfileCommand[], max: number, last: ProfileCommand[] = []): ProfileCommand[] {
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
  for (const c of last) add(c);
  return out;
}

export function buildProfile(digest: RepoDigest): RepoProfile {
  const scan = new Scan(digest);
  readSaid(scan);
  readAliases(scan);
  const env = scanEnvFiles(scan);
  const tree = profileTree(scan);
  const units = readCi(scan);
  learnFromPromotion(scan, units);
  learnFromVariants(scan);
  const sets = findEnvSets(scan, units, (u) => tierOfUnit(scan, u));
  scanLabels(scan, sets);
  const runnables = findRunnables(scan);
  runnables.push(...documentedCommands(scan, runnables));
  runnables.push(...askedCommands(scan, runnables));
  gatherFromRunnables(scan, runnables);
  gatherFromCi(scan, units, runnables);
  scanDocs(scan);
  noteSaid(scan);
  scanPlatforms(scan, sets);
  readContexts(scan);
  scanGeneric(scan, sets);
  scanRemotes(scan, (name) => tierOfLabel(name, true) ?? tierOfName(name));
  scan.tunnels.push(...findTunnels(scan, runnables));
  const resolved = resolveFacts(scan);

  const used = usedStacks(scan);
  const outright = sayProduction(used);
  // What is held when typed by hand is held inside a script too.
  const held: ToolDefault[] = [
    ...shipCommands(used, scan).map((c) => ({ signature: c.command, evidence: c.evidence[0] })),
    ...outright,
    ...toolsOnEnv(scan, resolved, env).map((c) => ({ signature: c.command, evidence: c.evidence[0] })),
  ].flatMap((o) => (o.evidence ? [{ tool: o.signature.split(' ')[0] ?? '', signature: o.signature, tier: 'prod' as const, evidence: o.evidence }] : []));

  // Scripts push branches and tags, and CI runs scripts: judge the scripts,
  // read CI with that, then judge the scripts again.
  let shipping: Shipping = { branches: new Map(), tags: new Map(), commands: [] };
  let judged: Judged[] = [];
  let known: Knowledge | null = null;
  for (let round = 0; round < 2; round += 1) {
    const know = knowledge(scan, sets, resolved, shipping, held, env);
    const { verdicts, full } = judgeRunnables(runnables, know);
    judged = [...verdicts.values()];
    known = full;
    if (round === 0) {
      shipping = readShipping(scan, units, full);
      for (const d of gitDeploys(scan, units, new Set(shipping.branches.keys()))) shipping.branches.set(d.branch, d.evidence);
    }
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

  const deployCommands = commandsOf(
    judged, (j) => j.deploys && j.ships,
    [...toolDeployCommands(scan, judged), ...shipping.commands, ...publishCommands(scan), ...pipelinePublishes(scan), ...packageCommands(scan)], MAX_COMMANDS,
    shipCommands(used, scan).flatMap((c) => (!landsSafely(scan, resolved, c.command) ? [c] : c.command === 'gcloud builds submit' ? [{ ...c, command: 'gcloud builds submit --substitutions' }] : [])),
  );
  const listed = new Set(deployCommands.map((c) => c.command));
  // A script that always changes production without shipping belongs with the tools that do.
  // The scripts come first: they are the most specific, and the list is cut from its end.
  const defaults = [...unscopedCommands(scan, resolved, env), ...outright.map((o) => ({ command: o.signature, evidence: [o.evidence] }))];
  const unscoped = commandsOf(judged, (j) => j.deploys && !j.ships, [], MAX_COMMANDS, defaults)
    .filter((c) => !listed.has(c.command));
  const lands = known ? safeDefaults(scan, resolved, judged, known, new Set([...listed, ...unscoped.map((c) => c.command)])) : [];
  const flagged = (j: Judged) => (j.dry?.length ?? 0) > 0 && !(j.reads && j.reads.unless.length === 0);
  const readOnly = judged
    .filter((j) => (j.reads && (j.reads.remote || j.reads.unless.length > 0)) || (flagged(j) && (j.deploys || j.scoped || j.unknown)))
    .slice(0, MAX_COMMANDS)
    .map((j) => {
      const unless = j.reads?.unless.slice(0, 8) ?? [];
      const dry = flagged(j) ? (j.dry ?? []).slice(0, 8) : [];
      const says = [
        unless.length > 0 ? `Changes nothing until ${unless.join(' or ')} is given.` : '',
        dry.length > 0 ? `Changes nothing while ${dry.join(' or ')} is given.` : '',
      ].filter(Boolean).join(' ');
      return {
        command: j.runnable.command,
        ...(unless.length > 0 ? { unless } : {}),
        ...(dry.length > 0 ? { only_with: dry } : {}),
        evidence: [{ ...evidenceFor(j), note: says || 'Every command in it only reads or stays on this machine.' }],
      };
    });
  const passThrough = judged
    .filter((j) => j.pass)
    .slice(0, MAX_COMMANDS)
    .map((j) => ({
      command: j.runnable.command, as: j.pass?.as ?? '', skip: j.pass?.skip ?? 0,
      evidence: [{ file: j.runnable.file, note: `Hands its arguments to ${j.pass?.as}${j.pass?.skip ? `, after the first ${j.pass.skip === 1 ? 'one' : j.pass.skip}` : ''}.` }],
    }));

  return {
    version: 1,
    repo: { name: String(digest.repo?.name ?? ''), root_hash: String(digest.repo?.root_hash ?? '') },
    production: resolved.production,
    safe: resolved.safe,
    unscoped,
    scoped: commandsOf(judged, (j) => j.scoped && !(j.deploys && !j.ships), [], MAX_COMMANDS),
    read_only: readOnly,
    pass_through: passThrough,
    ...(lands.length > 0 ? { safe_default: lands } : {}),
    deploy_commands: deployCommands,
    local_config: tree.local_config,
    secret_files: tree.secret_files,
    secret_vars: env.secretVars.slice(0, 60),
    protected_branches: branches,
    release_tags: [...shipping.tags].map(([pattern, ev]) => ({ pattern, evidence: [ev] })),
    irreplaceable: tree.irreplaceable,
    build_dirs: tree.build_dirs,
    ...(unprovenDatabase(scan, resolved, env) ? { unproven_database: true } : {}),
    open_questions: [...scan.questions].slice(0, 12),
  };
}
