// app/lib/repositories/repo-pack.repository.ts
// Repository pack proposals (drizzle/0080, spec
// docs/superpowers/specs/2026-12-29-repo-pack-generator.md).
//
// One row per org and checkout (`RepoDigest.repo.root_hash`). A row is a
// PROPOSAL: the pack the generator wrote from the repository's digest, the
// replay that proves it, and the owner's verdict. Nothing in this file touches
// guard_policies; a policy is only created or changed by the owner's click
// (POST /api/policies/import -> importRepoPack in guardrails/import-pack.ts).

import { randomUUID } from 'node:crypto';
import type { SqlTag } from '../types/db';

export type RepoPackStatus = 'proposed' | 'applied' | 'dismissed';
export const REPO_PACK_STATUSES: RepoPackStatus[] = ['proposed', 'applied', 'dismissed'];

/** A checkout id as the collector writes it: first 16 hex chars of sha256(root path). */
export const ROOT_HASH_RE = /^[0-9a-f]{16}$/;

/** How many checkouts one org keeps a proposal for. The oldest are dropped past this. */
export const MAX_PROPOSALS_PER_ORG = 50;

export interface RepoPackProposalRow {
  id: string;
  org_id: string;
  root_hash: string;
  repo_name: string;
  status: RepoPackStatus;
  digest_hash: string | null;
  /** `{ pack, replay, pack_hash }` as stored; shape owned by app/lib/repo-pack/proposal.ts. */
  proposal: Record<string, unknown>;
  generated_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export interface RepoPackProposalInput {
  rootHash: string;
  repoName: string;
  digestHash: string | null;
  /** Must carry `pack_hash`: the verdict survives a rewrite only while it is unchanged. */
  proposal: Record<string, unknown> & { pack_hash: string };
  generatedAt: string;
}

// ensureTable mirrors the signal-dismissals / identities pattern: an install
// that pulled this code but has not run `npm run db:migrate` yet still works.
// The DDL is byte-for-byte the migration's.
let _tableChecked = false;

async function ensureTable(sql: SqlTag): Promise<void> {
  if (_tableChecked) return;
  await sql`
    CREATE TABLE IF NOT EXISTS repo_pack_proposals (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      root_hash TEXT NOT NULL,
      repo_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'proposed',
      digest_hash TEXT,
      proposal JSONB NOT NULL,
      generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided_at TIMESTAMPTZ,
      decided_by TEXT,
      CONSTRAINT repo_pack_proposals_org_root_unique UNIQUE (org_id, root_hash)
    )
  `;
  _tableChecked = true;
}

/** Test seam: forget that the table was checked. */
export function _resetRepoPackTableCheck(): void {
  _tableChecked = false;
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapRow(row: Record<string, unknown>): RepoPackProposalRow {
  let proposal: unknown = row.proposal;
  if (typeof proposal === 'string') {
    try { proposal = JSON.parse(proposal); } catch { proposal = {}; }
  }
  const status = REPO_PACK_STATUSES.includes(row.status as RepoPackStatus)
    ? (row.status as RepoPackStatus)
    : 'proposed';
  return {
    id: String(row.id),
    org_id: String(row.org_id),
    root_hash: String(row.root_hash),
    repo_name: String(row.repo_name),
    status,
    digest_hash: row.digest_hash == null ? null : String(row.digest_hash),
    proposal: proposal && typeof proposal === 'object' ? (proposal as Record<string, unknown>) : {},
    generated_at: iso(row.generated_at) ?? '',
    decided_at: iso(row.decided_at),
    decided_by: row.decided_by == null ? null : String(row.decided_by),
  };
}

/**
 * Store the proposal for one checkout, replacing the previous one.
 *
 * The owner's verdict (`applied` / `dismissed`) is kept only while the pack's
 * rows are unchanged (`proposal.pack_hash`): a weekly re-upload of the same
 * repository must not re-open a pack the owner already answered, and a pack
 * whose rows did change must be put in front of them again.
 */
export async function upsertRepoPackProposal(
  sql: SqlTag,
  orgId: string,
  input: RepoPackProposalInput,
): Promise<RepoPackProposalRow> {
  await ensureTable(sql);
  // ::text::jsonb, not ::jsonb: given a jsonb parameter the local Postgres
  // driver encodes the text a second time, the column holds a JSON string, and
  // `proposal->>'pack_hash'` below never matches.
  const id = `rpp_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const rows = await sql.query(
    `INSERT INTO repo_pack_proposals
       (id, org_id, root_hash, repo_name, status, digest_hash, proposal, generated_at)
     VALUES ($1, $2, $3, $4, 'proposed', $5, $6::text::jsonb, $7::timestamptz)
     ON CONFLICT (org_id, root_hash) DO UPDATE SET
       repo_name = EXCLUDED.repo_name,
       digest_hash = EXCLUDED.digest_hash,
       status = CASE
         WHEN repo_pack_proposals.proposal->>'pack_hash' = $8::text THEN repo_pack_proposals.status
         ELSE 'proposed' END,
       decided_at = CASE
         WHEN repo_pack_proposals.proposal->>'pack_hash' = $8::text THEN repo_pack_proposals.decided_at
         ELSE NULL END,
       decided_by = CASE
         WHEN repo_pack_proposals.proposal->>'pack_hash' = $8::text THEN repo_pack_proposals.decided_by
         ELSE NULL END,
       proposal = EXCLUDED.proposal,
       generated_at = EXCLUDED.generated_at
     RETURNING *`,
    [
      id,
      orgId,
      input.rootHash,
      input.repoName,
      input.digestHash,
      JSON.stringify(input.proposal),
      input.generatedAt,
      input.proposal.pack_hash,
    ],
  );
  // Bound the table per org: a caller that invents checkout ids cannot grow it
  // without limit. The newest proposals win.
  await sql.query(
    `DELETE FROM repo_pack_proposals
     WHERE org_id = $1 AND id NOT IN (
       SELECT id FROM repo_pack_proposals WHERE org_id = $1
       ORDER BY generated_at DESC, id DESC LIMIT $2
     )`,
    [orgId, MAX_PROPOSALS_PER_ORG],
  );
  return mapRow(rows[0] ?? {
    id, org_id: orgId, root_hash: input.rootHash, repo_name: input.repoName, status: 'proposed',
    digest_hash: input.digestHash, proposal: input.proposal, generated_at: input.generatedAt,
  });
}

/** Every proposal the org holds, newest first. */
export async function listRepoPackProposals(sql: SqlTag, orgId: string): Promise<RepoPackProposalRow[]> {
  await ensureTable(sql);
  const rows = await sql.query(
    `SELECT * FROM repo_pack_proposals
     WHERE org_id = $1
     ORDER BY generated_at DESC, id DESC
     LIMIT $2`,
    [orgId, MAX_PROPOSALS_PER_ORG],
  );
  return rows.map(mapRow);
}

export async function getRepoPackProposal(
  sql: SqlTag,
  orgId: string,
  rootHash: string,
): Promise<RepoPackProposalRow | null> {
  await ensureTable(sql);
  const rows = await sql.query(
    `SELECT * FROM repo_pack_proposals WHERE org_id = $1 AND root_hash = $2 LIMIT 1`,
    [orgId, rootHash],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/** Record the owner's verdict. Returns null when the org holds no proposal for that checkout. */
export async function setRepoPackProposalStatus(
  sql: SqlTag,
  orgId: string,
  rootHash: string,
  status: RepoPackStatus,
  decidedBy: string | null = null,
): Promise<RepoPackProposalRow | null> {
  await ensureTable(sql);
  const rows = await sql.query(
    `UPDATE repo_pack_proposals
     SET status = $3::text,
         decided_at = CASE WHEN $3::text = 'proposed' THEN NULL ELSE now() END,
         decided_by = CASE WHEN $3::text = 'proposed' THEN NULL ELSE $4::text END
     WHERE org_id = $1 AND root_hash = $2
     RETURNING *`,
    [orgId, rootHash, status, decidedBy],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * Save the owner's choices for one checkout, with the hash of the rows they
 * lead to. The verdict is kept only when those rows are unchanged, exactly as
 * in upsertRepoPackProposal: a choice changes what is offered, so it has to be
 * turned on again. `whilePackHash` is the hash the choice was made on; when a
 * new digest replaced the pack in the meantime nothing is written and the
 * answer is null.
 */
export async function setRepoPackProposalChoices(
  sql: SqlTag,
  orgId: string,
  rootHash: string,
  input: { choices: object; packHash: string; whilePackHash: string },
): Promise<RepoPackProposalRow | null> {
  await ensureTable(sql);
  const rows = await sql.query(
    `UPDATE repo_pack_proposals
     SET proposal = proposal || $3::text::jsonb,
         status = CASE WHEN $4::text = $5::text THEN status ELSE 'proposed' END,
         decided_at = CASE WHEN $4::text = $5::text THEN decided_at ELSE NULL END,
         decided_by = CASE WHEN $4::text = $5::text THEN decided_by ELSE NULL END
     WHERE org_id = $1 AND root_hash = $2 AND proposal->>'pack_hash' = $5::text
     RETURNING *`,
    [
      orgId,
      rootHash,
      JSON.stringify({ choices: input.choices, pack_hash: input.packHash }),
      input.packHash,
      input.whilePackHash,
    ],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}
