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
import type { EnvVarFact, PackLine, PackPolicy, RepoDigest, RepoPack } from './types';
import { loadPackPolicies, planRepoPackImport, repoPackHash, type RepoPackPlan } from '../guardrails/import-pack';
import { packNeverAsked, type NeverAsked } from '../guardrails/repo-pack-exemptions';
import { scrubCommandText } from './scrub';
import { getActivePolicies, getAllPolicies } from '../repositories/guardrails.repository';
import {
  ROOT_HASH_RE,
  describeSender,
  getRepoPackProposal,
  listRepoPackProposals,
  setRepoPackProposalChoices,
  setRepoPackProposalStatus,
  upsertRepoPackProposal,
  type RepoPackProposalRow,
  type RepoPackStatus,
  type Sender,
} from '../repositories/repo-pack.repository';
import type { SqlTag } from '../types/db';

/** The same ceiling middleware.js puts on any request body. */
export const MAX_REPO_PACK_BYTES = 2 * 1024 * 1024;
/** Recorded calls replayed per proposal. The hook sends newest first; the rest is dropped. */
export const MAX_REPLAY_BODIES = 1500;
export const MAX_STOPPED_CALLS = 30;
export const STOPPED_TEXT_CHARS = 300;

/**
 * What one digest may hold. The profiler runs many patterns over every string
 * in it, on the server's one thread, so each size here is a bound on how long a
 * member can keep the server busy. Files: exactly what the collector sends at
 * most, with twice its size per file. The rest: a little over the collector's
 * own caps (hooks/dashclaw_repo_digest.py), which a unit test reads from there.
 */
export const DIGEST_LIMITS = {
  /** The whole digest as JSON. The collector stays near 700 KB. */
  bytes: 1024 * 1024,
  files: 400,
  file_chars: 48 * 1024,
  branches: 100,
  tags: 40,
  remotes: 40,
  tracked_top: 400,
  tracked_dirs: 500,
  untracked: 300,
  env_files: 50,
  env_vars: 500,
  /** A repository's own name. */
  repo_name: 100,
  /** The name of a remote or a variable, a URL scheme, a plain value. */
  name_chars: 200,
  /** A path, a branch, a tag, a URL, a host. */
  path_chars: 1024,
} as const;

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
  /** Who sent the digest this pack was written from. Null on a proposal stored before this was kept. */
  sent_by: Sender | null;
  [key: string]: unknown;
}

/** What the card on /policies/packs reads. */
export interface RepoPackView {
  repo: { name: string; root_hash: string };
  status: RepoPackStatus;
  /** When the digest arrived; the pack is written in the same request. */
  generated_at: string;
  /** Who sent that digest. The id stays on the server. */
  sent_by: Pick<Sender, 'kind' | 'name'> | null;
  decided_at: string | null;
  generator: string;
  /** Identity of `policies`. A verdict or a choice sent back with it lands on this pack or on none. */
  pack_hash: string;
  lines: PackLine[];
  open_questions: string[];
  /** What these rows let through without asking, in plain words: the other half of what the owner approves. */
  never_asked: NeverAsked[];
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
  | { status: 400 | 403 | 404 | 409 | 413 | 422; body: { error: string; details?: string[]; code?: string } };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const isList = (v: unknown, max: number, item: (x: unknown) => boolean): v is unknown[] =>
  Array.isArray(v) && v.length <= max && v.every(item);
const amount = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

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

  const L = DIGEST_LIMITS;
  let size = 0;
  try { size = JSON.stringify(raw).length; } catch { return { ok: false, status: 400, error: 'repo_digest is not serializable' }; }
  if (size > L.bytes) {
    return { ok: false, status: 413, error: `repo_digest is too large (${size} characters; the limit is ${L.bytes})` };
  }

  // Sizes first, and with their own status: nothing below this line reads a
  // file that is too long, and the sender can tell "too big" from "malformed".
  const files = raw.files === undefined ? [] : raw.files;
  if (Array.isArray(files)) {
    if (files.length > L.files) {
      return { ok: false, status: 413, error: `repo_digest holds ${files.length} files; the limit is ${L.files}` };
    }
    const long = files.find((f) => isObject(f) && typeof f.content === 'string' && f.content.length > L.file_chars);
    if (long) {
      return { ok: false, status: 413, error: `repo_digest holds a file of more than ${L.file_chars / 1024} KB of text: ${clip(String((long as Record<string, unknown>).path ?? ''), 200)}` };
    }
  }

  const errors: string[] = [];
  const isPath = (v: unknown) => isText(v, L.path_chars);
  const isName = (v: unknown) => isText(v, L.name_chars);

  const repo = isObject(raw.repo) ? raw.repo : {};
  const name = typeof repo.name === 'string' ? repo.name.slice(0, L.path_chars).replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  if (!name || name.length > L.repo_name) errors.push(`repo.name must be a non-empty string of at most ${L.repo_name} characters`);
  if (typeof repo.root_hash !== 'string' || !ROOT_HASH_RE.test(repo.root_hash)) {
    errors.push('repo.root_hash must be 16 lowercase hex characters');
  }

  const paths = (value: unknown, field: string, max: number) => {
    if (value !== undefined && !isList(value, max, isPath)) {
      errors.push(`${field} must be a list of at most ${max} strings of at most ${L.path_chars} characters`);
    }
  };
  const git = isObject(raw.git) ? raw.git : {};
  if (git.default_branch != null && !isPath(git.default_branch)) errors.push('git.default_branch must be a string or null');
  if (git.current_branch != null && !isPath(git.current_branch)) errors.push('git.current_branch must be a string or null');
  paths(git.branches, 'git.branches', L.branches);
  paths(git.tags, 'git.tags', L.tags);
  const remotes = git.remotes === undefined ? [] : git.remotes;
  if (!isList(remotes, L.remotes, (r) => isObject(r) && isName(r.name) && isPath(r.url))) {
    errors.push(`git.remotes must be a list of at most ${L.remotes} { name, url }`);
  }

  const tree = isObject(raw.tree) ? raw.tree : {};
  paths(tree.tracked_top, 'tree.tracked_top', L.tracked_top);
  paths(tree.tracked_dirs, 'tree.tracked_dirs', L.tracked_dirs);
  const untracked = tree.untracked_present === undefined ? [] : tree.untracked_present;
  if (!isList(untracked, L.untracked, (u) => isObject(u) && isPath(u.path))) {
    errors.push(`tree.untracked_present must be a list of at most ${L.untracked} { path, dir, files, bytes }`);
  }

  if (!isList(files, L.files, (f) => isObject(f) && isPath(f.path) && isText(f.content, L.file_chars))) {
    errors.push(`files must be a list of at most ${L.files} { path, content }`);
  }
  const envFiles = raw.env_files === undefined ? [] : raw.env_files;
  if (!isList(envFiles, L.env_files, (f) => isObject(f) && isPath(f.path) && isList(f.vars, L.env_vars, (v) => readEnvVar(v) !== null))) {
    errors.push(`env_files must be a list of at most ${L.env_files} { path, tracked, vars }, each with at most ${L.env_vars} { key, shape }`);
  }

  if (errors.length > 0) return { ok: false, status: 400, error: 'repo_digest is not a valid digest', details: errors };

  // Copied field by field: a field nobody checked does not reach the profiler.
  const digest: RepoDigest = {
    version: 1,
    collected_at: isText(raw.collected_at, 40) ? raw.collected_at : new Date().toISOString(),
    repo: { name, root_hash: repo.root_hash as string },
    git: {
      is_repo: git.is_repo === true,
      default_branch: (git.default_branch as string | null | undefined) ?? null,
      current_branch: (git.current_branch as string | null | undefined) ?? null,
      branches: (git.branches as string[] | undefined) ?? [],
      remotes: (remotes as Array<{ name: string; url: string }>).map((r) => ({ name: r.name, url: r.url })),
      tags: (git.tags as string[] | undefined) ?? [],
    },
    tree: {
      tracked_top: (tree.tracked_top as string[] | undefined) ?? [],
      tracked_dirs: (tree.tracked_dirs as string[] | undefined) ?? [],
      tracked_count: amount(tree.tracked_count),
      untracked_present: (untracked as Array<Record<string, unknown>>).map((u) => ({
        path: String(u.path), dir: u.dir === true, files: amount(u.files), bytes: amount(u.bytes),
      })),
    },
    files: (files as Array<Record<string, unknown>>).map((f) => ({
      path: String(f.path), content: String(f.content), truncated: f.truncated === true,
    })),
    env_files: (envFiles as Array<Record<string, unknown>>).map((f) => ({
      path: String(f.path), tracked: f.tracked === true, vars: (f.vars as unknown[]).map((v) => readEnvVar(v)!),
    })),
  };
  return { ok: true, digest };
}

/** One variable as the collector describes it, or null when it is anything else. */
function readEnvVar(raw: unknown): EnvVarFact | null {
  const { name_chars: short, path_chars: long } = DIGEST_LIMITS;
  if (!isObject(raw) || !isText(raw.key, short)) return null;
  const { key } = raw;
  switch (raw.shape) {
    case 'empty': return { key, shape: 'empty' };
    case 'secret': return { key, shape: 'secret', length: amount(raw.length) };
    case 'plain': return isText(raw.value, short) ? { key, shape: 'plain', value: raw.value } : null;
    case 'url':
      return isText(raw.scheme, short) && isText(raw.host, long) && isText(raw.path ?? '', long)
        ? { key, shape: 'url', scheme: raw.scheme, host: raw.host, port: typeof raw.port === 'number' ? raw.port : null, path: (raw.path as string | undefined) ?? '' }
        : null;
    default: return null;
  }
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
      // Recorded commands can carry a password on the command line. The live
      // guard sees the same text, but this copy is kept and every member can
      // read it, so it is scrubbed. Before the clip: a cut through a secret
      // would leave a piece no pattern knows.
      text: clip(scrubCommandText(callText(bodies[i])), STOPPED_TEXT_CHARS),
      reason: clip(scrubCommandText(plainReason(pack.reasons[0] ?? '', named)) || (named ? `Matched "${named}".` : 'Stopped by this pack.'), STOPPED_TEXT_CHARS),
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
    sent_by: isObject(stored.sent_by) ? (stored.sent_by as unknown as Sender) : null,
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
    sent_by: stored.sent_by ? { kind: stored.sent_by.kind, name: stored.sent_by.name ?? null } : null,
    decided_at: row.decided_at,
    generator: typeof pack.generator === 'string' ? pack.generator : '',
    pack_hash: stored.pack_hash,
    lines: pack.lines,
    open_questions: Array.isArray(pack.open_questions) ? pack.open_questions : [],
    never_asked: packNeverAsked(pack.policies),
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
 * first. `sender` is the principal behind the request: a digest decides what the
 * pack lets through, so the owner is told whose it is.
 */
export async function createRepoPackProposal(
  sql: SqlTag,
  orgId: string,
  rawDigest: unknown,
  rawReplayBodies: unknown,
  sender: string,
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
    pack = generateRepoPack(profile, { base, defaultBranch: digest.git.default_branch, tree: digest.tree });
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

  const sentBy = await describeSender(sql, orgId, sender).catch((err): Sender => {
    console.warn('[REPO-PACK] could not look up who sent a digest:', (err as Error).message);
    return { id: sender, kind: 'unknown', name: null };
  });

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
    sent_by: sentBy,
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

const REPLACED: RepoPackOutcome = {
  status: 409,
  body: {
    error: 'A newer pack was written for this repository while you were reading this one. Nothing was changed. Read the newer pack and decide again.',
    code: 'STALE_REPO_PACK',
  },
};

/**
 * "Only record pushes to main" and "Ask before pushes to main". Changes the
 * proposal and nothing else: a rule that is on stays as it is until the owner
 * turns the pack on again.
 */
async function changeRepoPackChoices(sql: SqlTag, orgId: string, stored: StoredRepoPackProposal, rootHash: string, raw: unknown): Promise<RepoPackOutcome> {
  const choices = readChoices(raw);
  if (!isObject(raw) || !choices.ship_pushes || Object.keys(raw).length !== 1) {
    return { status: 400, body: { error: 'repo_pack.choices must be { ship_pushes: "ask" | "record" }' } };
  }
  if (!pushChoice(stored, applyChoices(stored.pack, stored.choices))) {
    return { status: 400, body: { error: 'This pack asks about no pushes, so there is nothing to choose.' } };
  }
  const row = await setRepoPackProposalChoices(sql, orgId, rootHash, {
    choices,
    packHash: repoPackHash(applyChoices(stored.pack, choices).policies),
    whilePackHash: stored.pack_hash,
  });
  const view = row ? toRepoPackView(row, await getAllPolicies(sql, orgId)) : null;
  return view ? { status: 200, body: { repo_pack: view } } : REPLACED;
}

/**
 * The owner's "Not now" (dismissed) and "Show it again" (proposed). `applied`
 * is not accepted here: a pack is applied by sending its rows to
 * POST /api/policies/import, which is what marks it applied. `{ root_hash,
 * choices }` instead of a status is the push choice above.
 *
 * `pack_hash` is the hash of the pack the owner was reading (`repo_packs` on
 * GET /api/policies/templates carries it). With it, an answer lands on that
 * pack or on none. Without it, only an upload that arrives while this request
 * runs is caught.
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
  if (raw.pack_hash !== undefined && !isText(raw.pack_hash, 64)) {
    return { status: 400, body: { error: 'repo_pack.pack_hash must be the pack_hash the pack was read with' } };
  }
  const { status } = raw;
  if (raw.choices !== undefined) {
    if (status !== undefined) return { status: 400, body: { error: 'Send either repo_pack.status or repo_pack.choices, not both.' } };
  } else if (status !== 'dismissed' && status !== 'proposed') {
    return {
      status: 400,
      body: { error: 'repo_pack.status must be "dismissed" or "proposed". A pack is applied through POST /api/policies/import.' },
    };
  }
  const current = await getRepoPackProposal(sql, orgId, raw.root_hash);
  const stored = current ? readStored(current) : null;
  if (!stored) return { status: 404, body: { error: 'No pack has been written for this repository.' } };
  if (raw.pack_hash !== undefined && raw.pack_hash !== stored.pack_hash) return REPLACED;
  if (raw.choices !== undefined) return changeRepoPackChoices(sql, orgId, stored, raw.root_hash, raw.choices);
  const row = await setRepoPackProposalStatus(sql, orgId, raw.root_hash, {
    status: status as RepoPackStatus, decidedBy, whilePackHash: stored.pack_hash,
  });
  const view = row ? toRepoPackView(row, await getAllPolicies(sql, orgId)) : null;
  return view ? { status: 200, body: { repo_pack: view } } : REPLACED;
}
