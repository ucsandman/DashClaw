// The product side of the repository pack generator: a digest comes in from
// the developer's machine (hooks/dashclaw_repo_pack.py), a PROPOSAL is stored,
// and the owner reads it on /policies/packs.
//
//   digest -> buildProfile -> generateRepoPack (default catastrophe rows as base)
//          -> replay on the recorded calls, twice: the pack, and the rules the
//             org has on today
//          -> one stored proposal per org and checkout
//
// Nothing in this file creates or changes a guard policy. That happens only on
// the owner's click (POST /api/policies/import -> importRepoPack).
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { createHash } from 'node:crypto';
import { buildProfile } from './profile';
import { generateRepoPack } from './generate';
import { replayGuardBodies, type CandidatePolicy, type ReplayVerdict } from './replay';
import type { PackLine, PackPolicy, RepoDigest, RepoPack } from './types';
import { loadPackPolicies, planRepoPackImport, repoPackHash, type RepoPackPlan } from '../guardrails/import-pack';
import { scanSensitiveData } from '../security';
import { getActivePolicies, getAllPolicies } from '../repositories/guardrails.repository';
import {
  ROOT_HASH_RE,
  getRepoPackProposal,
  listRepoPackProposals,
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
  pack: RepoPack;
  replay: ReplaySummary;
  /** sha256 over the pack's rows: the owner's verdict survives a rewrite only while this is unchanged. */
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
  /** The rows the owner's click sends to POST /api/policies/import. */
  policies: PackPolicy[];
  replay: ReplaySummary;
  /** What turning the pack on would do to the rules the org has right now. Null when it could not be worked out. */
  changes: RepoPackPlan | null;
}

export type RepoPackOutcome =
  | { status: 200; body: { repo_pack: RepoPackView } }
  | { status: 400 | 403 | 404 | 413 | 422; body: { error: string; details?: string[] } };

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
  return {
    pack: stored.pack as RepoPack,
    replay: isObject(stored.replay) ? (stored.replay as unknown as ReplaySummary) : emptyReplay(),
    pack_hash: typeof stored.pack_hash === 'string' ? stored.pack_hash : '',
  };
}

/** Shape one stored row for the card, with what applying it would change right now. */
export function toRepoPackView(
  row: RepoPackProposalRow,
  existingPolicies: Array<Record<string, unknown>> | null,
): RepoPackView | null {
  const stored = readStored(row);
  if (!stored) return null;
  const { pack, replay } = stored;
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
    lines: Array.isArray(pack.lines) ? pack.lines : [],
    open_questions: Array.isArray(pack.open_questions) ? pack.open_questions : [],
    policies: pack.policies,
    replay: {
      calls: Number(replay.calls) || 0,
      interrupts_now: Number(replay.interrupts_now) || 0,
      interrupts_with_pack: Number(replay.interrupts_with_pack) || 0,
      stopped: Array.isArray(replay.stopped) ? replay.stopped.slice(0, MAX_STOPPED_CALLS) : [],
    },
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

  let replay = emptyReplay();
  if (bodies.length > 0) {
    const candidates: CandidatePolicy[] = pack.policies.map((p, i) => ({ ...p, id: `pack_${i}` }));
    const names = new Map(candidates.map((p) => [String(p.id), p.name]));
    const active = await getActivePolicies(sql, orgId);
    const today: CandidatePolicy[] = active.map((p) => ({
      id: String(p.id),
      name: String(p.name),
      policy_type: String(p.policy_type),
      rules: (p.rules ?? '{}') as CandidatePolicy['rules'],
    }));
    // The guard folds evidence into the request it is handed, so each run gets its own copy.
    const withPack = await replayGuardBodies(candidates, structuredClone(bodies));
    const now = await replayGuardBodies(today, structuredClone(bodies));
    replay = summarizeReplay(bodies, withPack, now, names);
  }

  const generatedAt = new Date().toISOString();
  const stored: StoredRepoPackProposal = { pack, replay, pack_hash: repoPackHash(pack.policies) };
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
 * The owner's "Not now" (dismissed) and "Show it again" (proposed). `applied`
 * is not accepted here: a pack is applied by sending its rows to
 * POST /api/policies/import, which is what marks it applied.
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
