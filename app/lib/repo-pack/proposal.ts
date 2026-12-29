// The product side of the repository pack generator: a digest comes in from
// the developer's machine (hooks/dashclaw_repo_pack.py), a PROPOSAL is stored,
// and the owner reads it on /policies/packs.
//
//   digest -> buildProfile -> generateRepoPack (default catastrophe rows as base)
//          -> replay on the recorded calls: the pack, the rules the org has on
//             today, and the pack with pushes only recorded (choices.ts)
//          -> one stored proposal per org and checkout
//
// What is stored is the generator's own pack, which asks about everything, next
// to the owner's choices. Whatever leaves this file (the lines, the rows, their
// hash, the numbers) is the pack with those choices applied.
//
// Nothing in this file creates or changes a guard policy. That happens only on
// the owner's click (POST /api/policies/import -> importRepoPack).
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { createHash } from 'node:crypto';
import { buildProfile } from './profile';
import { generateRepoPack } from './generate';
import { applyChoices, pushBranches, readChoices, type PackChoices } from './choices';
import { replayGuardBodies, type CandidatePolicy, type ReplayVerdict } from './replay';
import type { PackLine, PackPolicy, RepoDigest, RepoPack } from './types';
import { loadPackPolicies, planRepoPackImport, repoPackHash, type RepoPackPlan } from '../guardrails/import-pack';
import { scanSensitiveData } from '../security';
import { getActivePolicies, getAllPolicies } from '../repositories/guardrails.repository';
import {
  ROOT_HASH_RE,
  getRepoPackProposal,
  listRepoPackProposals,
  setRepoPackProposalChoices,
  setRepoPackProposalStatus,
  upsertRepoPackProposal,
  type RepoPackProposalRow,
  type RepoPackStatus,
} from '../repositories/repo-pack.repository';
import type { SqlTag } from '../types/db';

/** The same ceiling middleware.js puts on any request body. */
export const MAX_REPO_PACK_BYTES = 2 * 1024 * 1024;
/** Recorded calls replayed per proposal. The hook sends newest first; the rest is dropped. */
export const MAX_REPLAY_BODIES = 1500;
export const MAX_STOPPED_CALLS = 30;
export const STOPPED_TEXT_CHARS = 300;

const MAX_DIGEST_FILES = 1000;
const MAX_DIGEST_ENV_FILES = 400;
const MAX_LIST = 5000;

export interface ReplayStop {
  /** What a person would recognize the call by: the command, or the file a file tool writes. Clipped. */
  text: string;
  reason: string;
  /** require_approval | block */
  decision: string;
  /** The pack line that stopped it, when the guard named one. */
  policy: string | null;
  /** True when the rules that are on today would have stopped it as well. */
  stopped_now: boolean;
}

export interface ReplaySummary {
  /** Recorded calls that reached the guard in the replay. */
  calls: number;
  /** How many of them the rules that are on today would have interrupted. */
  interrupts_now: number;
  /** How many of them this pack would have interrupted. */
  interrupts_with_pack: number;
  /** Up to MAX_STOPPED_CALLS calls the pack would have stopped, newest first. */
  stopped: ReplayStop[];
}

/** What is stored in repo_pack_proposals.proposal. */
export interface StoredRepoPackProposal {
  /** As the generator wrote it: it asks about everything, whatever the owner chose. */
  pack: RepoPack;
  /** What the owner decided about this checkout's pack. Carried over when the pack is written again. */
  choices: PackChoices;
  /** The replay of `pack`. */
  replay: ReplaySummary;
  /** The replay with pushes only recorded. Null when no branch deploys, so there is nothing to choose. */
  replay_recording: ReplaySummary | null;
  /** sha256 over the rows with the choices applied: the owner's verdict survives a rewrite only while this is unchanged. */
  pack_hash: string;
  [key: string]: unknown;
}

/** What the card on /policies/packs reads. */
export interface RepoPackView {
  repo: { name: string; root_hash: string };
  status: RepoPackStatus;
  generated_at: string;
  decided_at: string | null;
  generator: string;
  lines: PackLine[];
  open_questions: string[];
  /** The rows the owner's click sends to POST /api/policies/import, with the owner's choices applied. */
  policies: PackPolicy[];
  /** The replay of those rows. */
  replay: ReplaySummary;
  /** The one choice an owner has: stop pushes that deploy, or only record them. Null when no branch deploys. */
  push_choice: {
    current: 'ask' | 'record';
    branches: string[];
    /** Name of the row that speaks about those pushes now, so the card can put the button on its line. */
    policy: string;
  } | null;
  /** What turning the pack on would do to the rules the org has right now. Null when it could not be worked out. */
  changes: RepoPackPlan | null;
}

export type RepoPackOutcome =
  | { status: 200; body: { repo_pack: RepoPackView } }
  | { status: 400 | 403 | 404 | 409 | 413 | 422; body: { error: string; details?: string[] } };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v: unknown, max = MAX_LIST): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string');

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Shape check for a posted digest. The collector is trusted to be dumb, not to
 * be honest: this is the only gate between an arbitrary JSON body and the
 * profiler, so every field the profiler reads is checked here and anything the
 * collector may omit is filled with an empty value.
 */
export function validateRepoDigest(raw: unknown):
  | { ok: true; digest: RepoDigest }
  | { ok: false; status: 400 | 413; error: string; details?: string[] } {
  if (!isObject(raw)) return { ok: false, status: 400, error: 'repo_digest must be an object' };
  if (raw.version !== 1) return { ok: false, status: 400, error: 'repo_digest.version must be 1' };

  let size = 0;
  try { size = JSON.stringify(raw).length; } catch { return { ok: false, status: 400, error: 'repo_digest is not serializable' }; }
  if (size > MAX_REPO_PACK_BYTES) {
    return { ok: false, status: 413, error: `repo_digest is too large (${size} bytes; the limit is ${MAX_REPO_PACK_BYTES})` };
  }

  const errors: string[] = [];
  const repo = isObject(raw.repo) ? raw.repo : {};
  const name = typeof repo.name === 'string' ? repo.name.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  if (!name || name.length > 100) errors.push('repo.name must be a non-empty string of at most 100 characters');
  if (typeof repo.root_hash !== 'string' || !ROOT_HASH_RE.test(repo.root_hash)) {
    errors.push('repo.root_hash must be 16 lowercase hex characters');
  }

  const git = isObject(raw.git) ? raw.git : {};
  const nullableName = (v: unknown) => v == null || (typeof v === 'string' && v.length <= 300);
  if (!nullableName(git.default_branch)) errors.push('git.default_branch must be a string or null');
  if (!nullableName(git.current_branch)) errors.push('git.current_branch must be a string or null');
  if (git.branches !== undefined && !isStringList(git.branches)) errors.push('git.branches must be a list of strings');
  if (git.tags !== undefined && !isStringList(git.tags)) errors.push('git.tags must be a list of strings');
  const remotes = git.remotes === undefined ? [] : git.remotes;
  if (!Array.isArray(remotes) || remotes.length > 200
    || !remotes.every((r) => isObject(r) && typeof r.name === 'string' && typeof r.url === 'string')) {
    errors.push('git.remotes must be a list of { name, url }');
  }

  const tree = isObject(raw.tree) ? raw.tree : {};
  if (tree.tracked_top !== undefined && !isStringList(tree.tracked_top)) errors.push('tree.tracked_top must be a list of strings');
  if (tree.tracked_dirs !== undefined && !isStringList(tree.tracked_dirs)) errors.push('tree.tracked_dirs must be a list of strings');
  const untracked = tree.untracked_present === undefined ? [] : tree.untracked_present;
  if (!Array.isArray(untracked) || untracked.length > MAX_LIST
    || !untracked.every((u) => isObject(u) && typeof u.path === 'string')) {
    errors.push('tree.untracked_present must be a list of { path, dir, files, bytes }');
  }

  const files = raw.files === undefined ? [] : raw.files;
  if (!Array.isArray(files) || files.length > MAX_DIGEST_FILES
    || !files.every((f) => isObject(f) && typeof f.path === 'string' && typeof f.content === 'string')) {
    errors.push(`files must be a list of at most ${MAX_DIGEST_FILES} { path, content }`);
  }
  const envFiles = raw.env_files === undefined ? [] : raw.env_files;
  if (!Array.isArray(envFiles) || envFiles.length > MAX_DIGEST_ENV_FILES
    || !envFiles.every((f) => isObject(f) && typeof f.path === 'string' && Array.isArray(f.vars)
      && f.vars.every((v: unknown) => isObject(v) && typeof v.key === 'string' && typeof v.shape === 'string'))) {
    errors.push(`env_files must be a list of at most ${MAX_DIGEST_ENV_FILES} { path, tracked, vars: [{ key, shape }] }`);
  }

  if (errors.length > 0) return { ok: false, status: 400, error: 'repo_digest is not a valid digest', details: errors };

  const digest: RepoDigest = {
    version: 1,
    collected_at: typeof raw.collected_at === 'string' ? raw.collected_at : new Date().toISOString(),
    repo: { name, root_hash: repo.root_hash as string },
    git: {
      is_repo: git.is_repo === true,
      default_branch: (git.default_branch as string | null | undefined) ?? null,
      current_branch: (git.current_branch as string | null | undefined) ?? null,
      branches: (git.branches as string[] | undefined) ?? [],
      remotes: remotes as RepoDigest['git']['remotes'],
      tags: (git.tags as string[] | undefined) ?? [],
    },
    tree: {
      tracked_top: (tree.tracked_top as string[] | undefined) ?? [],
      tracked_dirs: (tree.tracked_dirs as string[] | undefined) ?? [],
      tracked_count: typeof tree.tracked_count === 'number' ? tree.tracked_count : 0,
      untracked_present: (untracked as Array<Record<string, unknown>>).map((u) => ({
        path: String(u.path),
        dir: u.dir === true,
        files: typeof u.files === 'number' ? u.files : 0,
        bytes: typeof u.bytes === 'number' ? u.bytes : 0,
      })),
    },
    files: (files as Array<Record<string, unknown>>).map((f) => ({
      path: String(f.path), content: String(f.content), truncated: f.truncated === true,
    })),
    env_files: (envFiles as Array<Record<string, unknown>>).map((f) => ({
      path: String(f.path), tracked: f.tracked === true, vars: f.vars as RepoDigest['env_files'][number]['vars'],
    })),
  };
  return { ok: true, digest };
}

/** A path as the owner knows it: relative to the checkout when it is inside it. */
function shortPath(path: string, body: Record<string, unknown>): string {
  const workspace = isObject(body.intel) && isObject(body.intel.workspace) ? body.intel.workspace : null;
  const root = typeof workspace?.root === 'string' ? workspace.root.replace(/[\\/]+$/, '') : '';
  return root && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)) ? path.slice(root.length + 1) : path;
}

/** What a person would recognize a recorded call by: the command, or the tool and the file it writes. */
export function callText(body: unknown): string {
  if (!isObject(body)) return '';
  const act = isObject(body.act) ? body.act : null;
  if (act?.kind === 'shell') return String(act.command ?? '');
  const tool = isObject(body.tool) && typeof body.tool.name === 'string' ? body.tool.name : '';
  if (act?.kind === 'file') {
    const path = String((isObject(act.file) ? act.file.path : '') ?? '');
    return `${tool} ${shortPath(path, body)}`.trim();
  }
  const mcp = isObject(body.intel) && isObject(body.intel.mcp) ? body.intel.mcp.input : null;
  if (mcp) return `${tool} ${typeof mcp === 'string' ? mcp : JSON.stringify(mcp)}`;
  return String(body.declared_goal ?? tool);
}

/** The guard's reason without the rule's name around it: the card already sits under that rule. */
function plainReason(reason: string, rule: string | null): string {
  if (!rule) return reason;
  const text = reason.startsWith(`${rule}: `) ? reason.slice(rule.length + 2) : reason;
  const tail = ` (rule "${rule}")`;
  const bare = text.endsWith(tail) ? text.slice(0, -tail.length) : text;
  return bare ? `${bare.charAt(0).toUpperCase()}${bare.slice(1)}${/[.!?]$/.test(bare) ? '' : '.'}` : reason;
}

/** Fold two replays of the same calls into the numbers and the list the owner reads. */
export function summarizeReplay(
  bodies: unknown[],
  withPack: ReplayVerdict[],
  now: ReplayVerdict[],
  packNames: Map<string, string>,
): ReplaySummary {
  let calls = 0;
  let interruptsPack = 0;
  let interruptsNow = 0;
  const stopped: ReplayStop[] = [];
  for (let i = 0; i < bodies.length; i += 1) {
    const pack = withPack[i];
    if (!pack || pack.decision === 'invalid') continue;
    calls += 1;
    const today = now[i];
    if (today?.interrupts) interruptsNow += 1;
    if (!pack.interrupts) continue;
    interruptsPack += 1;
    if (stopped.length >= MAX_STOPPED_CALLS) continue;
    const named = pack.matched_policies.map((id) => packNames.get(id)).find(Boolean) ?? null;
    stopped.push({
      // Recorded commands can carry a token on the command line. The live guard
      // sees the same text, but this copy is kept and shown, so it is scrubbed.
      text: clip(scanSensitiveData(callText(bodies[i])).redacted || '', STOPPED_TEXT_CHARS),
      reason: clip(scanSensitiveData(plainReason(pack.reasons[0] ?? '', named)).redacted || (named ? `Matched "${named}".` : 'Stopped by this pack.'), STOPPED_TEXT_CHARS),
      decision: pack.decision,
      policy: named,
      stopped_now: today?.interrupts === true,
    });
  }
  return { calls, interrupts_now: interruptsNow, interrupts_with_pack: interruptsPack, stopped };
}

/** The default catastrophe pack as generator base rows, named exactly as the seed names them. */
export async function loadBaseRows(): Promise<PackPolicy[]> {
  const policies = await loadPackPolicies('catastrophe-only');
  return policies
    .filter((p) => typeof p.policy_type === 'string' && p.rules && typeof p.rules === 'object')
    .map((p) => ({
      name: String(p.description || p.id),
      policy_type: String(p.policy_type),
      rules: p.rules as Record<string, unknown>,
    }));
}

function emptyReplay(): ReplaySummary {
  return { calls: 0, interrupts_now: 0, interrupts_with_pack: 0, stopped: [] };
}

function readStored(row: RepoPackProposalRow): StoredRepoPackProposal | null {
  const stored = row.proposal as Partial<StoredRepoPackProposal>;
  if (!isObject(stored.pack) || !Array.isArray((stored.pack as RepoPack).policies)) return null;
  const pack = stored.pack as RepoPack;
  return {
    pack: { ...pack, lines: Array.isArray(pack.lines) ? pack.lines : [] },
    choices: readChoices(stored.choices),
    replay: isObject(stored.replay) ? (stored.replay as unknown as ReplaySummary) : emptyReplay(),
    replay_recording: isObject(stored.replay_recording) ? (stored.replay_recording as unknown as ReplaySummary) : null,
    pack_hash: typeof stored.pack_hash === 'string' ? stored.pack_hash : '',
  };
}

/** The choice the card offers, read from the pack as written and the pack as chosen. */
function pushChoice(stored: StoredRepoPackProposal, chosen: RepoPack): RepoPackView['push_choice'] {
  const branches = pushBranches(stored.pack);
  if (!branches || !stored.replay_recording) return null;
  const current = stored.choices.ship_pushes === 'record' ? 'record' : 'ask';
  const row = chosen.policies.find((p) => p.policy_type === 'repo_boundary' && p.rules.boundary === 'deploy'
    && (p.rules.action === 'warn') === (current === 'record'));
  return row ? { current, branches, policy: row.name } : null;
}

/** Shape one stored row for the card, with what applying it would change right now. */
export function toRepoPackView(
  row: RepoPackProposalRow,
  existingPolicies: Array<Record<string, unknown>> | null,
): RepoPackView | null {
  const stored = readStored(row);
  if (!stored) return null;
  const pack = applyChoices(stored.pack, stored.choices);
  const choice = pushChoice(stored, pack);
  const replay = (choice?.current === 'record' ? stored.replay_recording : null) ?? stored.replay;
  let changes: RepoPackPlan | null = null;
  if (existingPolicies) {
    changes = planRepoPackImport(
      existingPolicies as unknown as Parameters<typeof planRepoPackImport>[0],
      pack.policies,
      row.root_hash,
    );
  }
  return {
    repo: { name: row.repo_name, root_hash: row.root_hash },
    status: row.status,
    generated_at: row.generated_at,
    decided_at: row.decided_at,
    generator: typeof pack.generator === 'string' ? pack.generator : '',
    lines: pack.lines,
    open_questions: Array.isArray(pack.open_questions) ? pack.open_questions : [],
    policies: pack.policies,
    replay: {
      calls: Number(replay.calls) || 0,
      interrupts_now: Number(replay.interrupts_now) || 0,
      interrupts_with_pack: Number(replay.interrupts_with_pack) || 0,
      stopped: Array.isArray(replay.stopped) ? replay.stopped.slice(0, MAX_STOPPED_CALLS) : [],
    },
    push_choice: choice,
    changes,
  };
}

/** Every proposal the org holds, shaped for the card. Read by GET /api/policies/templates. */
export async function listRepoPackViews(sql: SqlTag, orgId: string): Promise<RepoPackView[]> {
  const rows = await listRepoPackProposals(sql, orgId);
  if (rows.length === 0) return [];
  const existing = await getAllPolicies(sql, orgId);
  return rows.map((row) => toRepoPackView(row, existing)).filter((v): v is RepoPackView => v !== null);
}

/** Replay `pack` and fold it with what the org's rules do today. */
async function replayPack(pack: RepoPack, bodies: unknown[]): Promise<{ verdicts: ReplayVerdict[]; names: Map<string, string> }> {
  const candidates: CandidatePolicy[] = pack.policies.map((p, i) => ({ ...p, id: `pack_${i}` }));
  // The guard folds evidence into the request it is handed, so each run gets its own copy.
  const verdicts = await replayGuardBodies(candidates, structuredClone(bodies));
  return { verdicts, names: new Map(candidates.map((p) => [String(p.id), p.name])) };
}

/**
 * The pack with pushes only recorded, on the same calls. That form differs from
 * the asking one in a single line that gives way, so it can only stop calls the
 * asking form stopped: those are the only ones worth running again.
 */
async function replayRecording(recording: RepoPack, bodies: unknown[], asked: ReplayVerdict[]) {
  const again = asked.flatMap((verdict, i) => (verdict.interrupts ? [i] : []));
  const { verdicts, names } = await replayPack(recording, again.map((i) => bodies[i]));
  const rerun = new Map(again.map((at, k) => [at, verdicts[k]]));
  return { verdicts: asked.map((verdict, i) => rerun.get(i) ?? verdict), names };
}

/**
 * A digest in, a stored proposal out. Never writes a guard policy.
 * `replayBodies` are guard request bodies built on the developer's machine from
 * the repository's own recorded sessions (hooks/dashclaw_replay.py), newest
 * first.
 */
export async function createRepoPackProposal(
  sql: SqlTag,
  orgId: string,
  rawDigest: unknown,
  rawReplayBodies: unknown,
): Promise<RepoPackOutcome> {
  const checked = validateRepoDigest(rawDigest);
  if (!checked.ok) {
    return { status: checked.status, body: { error: checked.error, ...(checked.details ? { details: checked.details } : {}) } };
  }
  if (rawReplayBodies !== undefined && rawReplayBodies !== null && !Array.isArray(rawReplayBodies)) {
    return { status: 400, body: { error: 'replay_bodies must be a list of guard request bodies' } };
  }
  const bodies = (Array.isArray(rawReplayBodies) ? rawReplayBodies : []).slice(0, MAX_REPLAY_BODIES);
  let replaySize = 0;
  try { replaySize = JSON.stringify(bodies).length; } catch { replaySize = Number.POSITIVE_INFINITY; }
  if (replaySize > MAX_REPO_PACK_BYTES) {
    return { status: 413, body: { error: `replay_bodies is too large (the limit is ${MAX_REPO_PACK_BYTES} bytes)` } };
  }
  const { digest } = checked;

  let pack: RepoPack;
  try {
    const base = await loadBaseRows();
    const profile = buildProfile(digest);
    pack = generateRepoPack(profile, { base, defaultBranch: digest.git.default_branch });
  } catch (err) {
    console.warn('[REPO-PACK] could not write a pack from this digest:', (err as Error).message);
    return { status: 422, body: { error: 'A pack could not be written from this digest.' } };
  }

  const hasPushChoice = pushBranches(pack) !== null;
  let replay = emptyReplay();
  let replayRecorded = hasPushChoice ? emptyReplay() : null;
  if (bodies.length > 0) {
    const active = await getActivePolicies(sql, orgId);
    const today: CandidatePolicy[] = active.map((p) => ({
      id: String(p.id),
      name: String(p.name),
      policy_type: String(p.policy_type),
      rules: (p.rules ?? '{}') as CandidatePolicy['rules'],
    }));
    const now = await replayGuardBodies(today, structuredClone(bodies));
    const asking = await replayPack(pack, bodies);
    replay = summarizeReplay(bodies, asking.verdicts, now, asking.names);
    if (hasPushChoice) {
      const recording = await replayRecording(applyChoices(pack, { ship_pushes: 'record' }), bodies, asking.verdicts);
      replayRecorded = summarizeReplay(bodies, recording.verdicts, now, recording.names);
    }
  }

  // Read as late as possible: the replay above takes seconds, and a choice made
  // while it ran must not be written over.
  const before = await getRepoPackProposal(sql, orgId, digest.repo.root_hash);
  const choices = readChoices(before?.proposal.choices);

  const generatedAt = new Date().toISOString();
  const stored: StoredRepoPackProposal = {
    pack,
    choices,
    replay,
    replay_recording: replayRecorded,
    pack_hash: repoPackHash(applyChoices(pack, choices).policies),
  };
  const row = await upsertRepoPackProposal(sql, orgId, {
    rootHash: digest.repo.root_hash,
    repoName: digest.repo.name,
    digestHash: createHash('sha256').update(JSON.stringify(digest)).digest('hex'),
    proposal: stored,
    generatedAt,
  });
  const view = toRepoPackView(row, await getAllPolicies(sql, orgId));
  if (!view) return { status: 422, body: { error: 'A pack could not be written from this digest.' } };
  return { status: 200, body: { repo_pack: view } };
}

/**
 * "Only record pushes to main" and "Ask before pushes to main". Changes the
 * proposal and nothing else: a rule that is on stays as it is until the owner
 * turns the pack on again.
 */
async function changeRepoPackChoices(sql: SqlTag, orgId: string, rootHash: string, raw: unknown): Promise<RepoPackOutcome> {
  const choices = readChoices(raw);
  if (!isObject(raw) || !choices.ship_pushes || Object.keys(raw).length !== 1) {
    return { status: 400, body: { error: 'repo_pack.choices must be { ship_pushes: "ask" | "record" }' } };
  }
  const current = await getRepoPackProposal(sql, orgId, rootHash);
  const stored = current ? readStored(current) : null;
  if (!stored) return { status: 404, body: { error: 'No pack has been written for this repository.' } };
  if (!pushChoice(stored, applyChoices(stored.pack, stored.choices))) {
    return { status: 400, body: { error: 'This pack asks about no pushes, so there is nothing to choose.' } };
  }
  const row = await setRepoPackProposalChoices(sql, orgId, rootHash, {
    choices,
    packHash: repoPackHash(applyChoices(stored.pack, choices).policies),
    whilePackHash: stored.pack_hash,
  });
  const view = row ? toRepoPackView(row, await getAllPolicies(sql, orgId)) : null;
  if (!view) {
    return { status: 409, body: { error: 'A newer pack was written for this repository in the meantime. Nothing was changed. Choose again on the newer pack.' } };
  }
  return { status: 200, body: { repo_pack: view } };
}

/**
 * The owner's "Not now" (dismissed) and "Show it again" (proposed). `applied`
 * is not accepted here: a pack is applied by sending its rows to
 * POST /api/policies/import, which is what marks it applied. `{ root_hash,
 * choices }` instead of a status is the push choice above.
 */
export async function changeRepoPackStatus(
  sql: SqlTag,
  orgId: string,
  role: string,
  raw: unknown,
  decidedBy: string | null,
): Promise<RepoPackOutcome> {
  if (role !== 'admin') return { status: 403, body: { error: 'Admin access required' } };
  if (!isObject(raw) || typeof raw.root_hash !== 'string' || !ROOT_HASH_RE.test(raw.root_hash)) {
    return { status: 400, body: { error: 'repo_pack.root_hash must be 16 lowercase hex characters' } };
  }
  if (raw.choices !== undefined) {
    if (raw.status !== undefined) return { status: 400, body: { error: 'Send either repo_pack.status or repo_pack.choices, not both.' } };
    return changeRepoPackChoices(sql, orgId, raw.root_hash, raw.choices);
  }
  if (raw.status !== 'dismissed' && raw.status !== 'proposed') {
    return {
      status: 400,
      body: { error: 'repo_pack.status must be "dismissed" or "proposed". A pack is applied through POST /api/policies/import.' },
    };
  }
  const current = await getRepoPackProposal(sql, orgId, raw.root_hash);
  if (!current) return { status: 404, body: { error: 'No pack has been written for this repository.' } };
  const row = await setRepoPackProposalStatus(sql, orgId, raw.root_hash, raw.status, decidedBy);
  const view = row ? toRepoPackView(row, await getAllPolicies(sql, orgId)) : null;
  if (!view) return { status: 404, body: { error: 'No pack has been written for this repository.' } };
  return { status: 200, body: { repo_pack: view } };
}
