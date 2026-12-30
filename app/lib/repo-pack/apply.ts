// The owner's click on "Turn on this pack" (/policies/packs) lands here, through
// POST /api/policies/import { repo_pack: { root_hash, policies } }.
//
// The click sends the rows the owner was looking at, so what is written is what
// was reviewed. They must be the rows of the stored proposal: anything else (a
// pack that was replaced while it was being read, an edited body) is refused.
// Every row is validated exactly as a hand-written policy would be, the Short
// List cap is checked before anything is written, and only then is the proposal
// marked applied.
//
// Kept apart from proposal.ts on purpose: applying needs neither the profiler
// nor the guard engine, and the import route should not load them.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { importRepoPack, repoPackHash, type RepoPackRow } from '../guardrails/import-pack';
import { validatePolicy } from '../validate.js';
import {
  ROOT_HASH_RE,
  getRepoPackProposal,
  setRepoPackProposalStatus,
} from '../repositories/repo-pack.repository';
import type { SqlTag } from '../types/db';

/** A generated pack is at most the Short List cap plus the lines kept from the default pack. */
const MAX_PACK_ROWS = 25;

export interface ApplyRepoPackOutcome {
  status: 201 | 400 | 404 | 409;
  body: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function readRows(raw: unknown, rootHash: string): { rows: RepoPackRow[]; errors: string[] } {
  const errors: string[] = [];
  const rows: RepoPackRow[] = [];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PACK_ROWS) {
    return { rows, errors: [`repo_pack.policies must be a list of 1 to ${MAX_PACK_ROWS} rows`] };
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim()
      || typeof item.policy_type !== 'string' || !isObject(item.rules)) {
      errors.push('each row needs a name, a policy_type and a rules object');
      continue;
    }
    const name = item.name.trim();
    if (seen.has(name)) { errors.push(`"${name}" appears twice`); continue; }
    seen.add(name);
    // A row marked for another checkout would be written under this one's name
    // and then never updated again. Refuse it instead of guessing.
    if (item.rules._repo !== undefined && item.rules._repo !== rootHash) {
      errors.push(`"${name}" is marked for a different repository`);
      continue;
    }
    const checked = validatePolicy({ name, policy_type: item.policy_type, rules: item.rules }) as { valid: boolean; errors: string[] };
    if (!checked.valid) {
      for (const message of checked.errors) errors.push(`"${name}": ${message}`);
      continue;
    }
    rows.push({ name, policy_type: item.policy_type, rules: item.rules });
  }
  return { rows, errors };
}

export async function applyRepoPack(
  sql: SqlTag,
  orgId: string,
  raw: unknown,
  decidedBy: string | null,
): Promise<ApplyRepoPackOutcome> {
  if (!isObject(raw) || typeof raw.root_hash !== 'string' || !ROOT_HASH_RE.test(raw.root_hash)) {
    return { status: 400, body: { error: 'repo_pack.root_hash must be 16 lowercase hex characters' } };
  }
  const rootHash = raw.root_hash;
  const { rows, errors } = readRows(raw.policies, rootHash);
  if (errors.length > 0) {
    return { status: 400, body: { error: 'Validation failed', details: errors } };
  }

  const proposal = await getRepoPackProposal(sql, orgId, rootHash);
  if (!proposal) {
    return { status: 404, body: { error: 'No pack has been written for this repository.' } };
  }
  // The pack on screen may have been replaced while the owner was reading it
  // (another session started in the repository). Writing rows that are no
  // longer the proposal, and then marking the NEW proposal applied, would
  // record a review that never happened. Compared by content, not by date: a
  // weekly rewrite that says the same thing is still what the owner read.
  if (repoPackHash(rows) !== proposal.proposal.pack_hash) {
    return {
      status: 409,
      body: {
        error: 'A newer pack was written for this repository while you were reading this one. Nothing was changed. Review the newer pack and turn it on.',
        code: 'STALE_REPO_PACK',
      },
    };
  }

  const result = await importRepoPack(sql, orgId, rootHash, rows);
  if (!result.ok) {
    return {
      status: 409,
      body: {
        error: result.error,
        code: result.code,
        over_by: result.plan.slots.over_by,
        turn_off_candidates: result.plan.slots.candidates,
      },
    };
  }

  // Marked applied only when every row landed: a half-written pack must keep
  // saying "proposed" so the owner sees there is still something to turn on.
  // And only on the pack that was applied. An upload that landed while the rows
  // were being written is a pack nobody has read: it stays "proposed".
  let status = proposal.status;
  if (result.errors.length === 0) {
    const row = await setRepoPackProposalStatus(sql, orgId, rootHash, {
      status: 'applied', decidedBy, whilePackHash: repoPackHash(rows),
    });
    status = row?.status ?? 'proposed';
  }

  return {
    status: 201,
    body: {
      repo_pack: { root_hash: rootHash, status },
      added: result.added,
      updated: result.updated,
      unchanged: result.unchanged,
      // Same name, not written by this repository (the default pack's lines,
      // the shared machine line, a rule the owner wrote): left as it was.
      kept: result.kept,
      kept_off: result.kept_off,
      // This repository's older lines the pack no longer contains. Still on.
      stale: result.plan.stale.map((s) => s.name),
      watched: result.watched,
      short_listed: result.short_listed,
      dormant: result.dormant,
      errors: result.errors,
    },
  };
}
