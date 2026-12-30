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

/** How many proposals nobody has answered one org keeps. The oldest of them are dropped past this. */
export const MAX_OPEN_PROPOSALS_PER_ORG = 50;
/** What one read returns at most. Answered proposals come first, so open ones can never push them out. */
const MAX_PROPOSALS_READ = 200;

/**
 * SQL for "the owner has dealt with this one": it holds a verdict or a choice
 * now, or it held a verdict before a changed digest re-opened it. The last part
 * is the `answered` mark, kept in the proposal by every write in this file.
 */
const ANSWERED = `(status <> 'proposed' OR decided_at IS NOT NULL
         OR COALESCE(proposal->>'answered', '') = 'true'
         OR COALESCE(proposal->'choices', '{}'::jsonb) NOT IN ('{}'::jsonb, 'null'::jsonb))`;

export interface RepoPackProposalRow {
  id: string;
  org_id: string;
  root_hash: string;
  repo_name: string;
  status: RepoPackStatus;
  digest_hash: string | null;
  /** `{ pack, replay, pack_hash }` as stored; shape owned by app/lib/repo-pack/proposal.ts, except `answered` (this file). */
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
       proposal = EXCLUDED.proposal || CASE
         WHEN repo_pack_proposals.status <> 'proposed' OR repo_pack_proposals.proposal->>'answered' = 'true'
         THEN '{"answered": true}'::jsonb ELSE '{}'::jsonb END,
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
  // without limit. Only proposals nobody has answered give way, oldest first,
  // so inventing ids cannot wipe what the owner decided either. Answered ones
  // are as many as an admin clicked, so they need no bound of their own.
  await sql.query(
    `DELETE FROM repo_pack_proposals
     WHERE org_id = $1 AND id IN (
       SELECT id FROM repo_pack_proposals
       WHERE org_id = $1 AND NOT ${ANSWERED}
       ORDER BY generated_at DESC, id DESC OFFSET $2
     )`,
    [orgId, MAX_OPEN_PROPOSALS_PER_ORG],
  );
  return mapRow(rows[0] ?? {
    id, org_id: orgId, root_hash: input.rootHash, repo_name: input.repoName, status: 'proposed',
    digest_hash: input.digestHash, proposal: input.proposal, generated_at: input.generatedAt,
  });
}

/** The proposals the org holds, newest first. Answered ones are always among them. */
export async function listRepoPackProposals(sql: SqlTag, orgId: string): Promise<RepoPackProposalRow[]> {
  await ensureTable(sql);
  const rows = await sql.query(
    `SELECT * FROM repo_pack_proposals
     WHERE org_id = $1
     ORDER BY ${ANSWERED} DESC, generated_at DESC, id DESC
     LIMIT $2`,
    [orgId, MAX_PROPOSALS_READ],
  );
  return rows.map(mapRow).sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at));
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

/**
 * Record the owner's verdict. `whilePackHash` is the hash of the rows the owner
 * was looking at: when a new digest replaced them in the meantime nothing is
 * written and the answer is null, as it is when the org holds no proposal for
 * that checkout. A verdict must never land on a pack nobody has seen.
 */
export async function setRepoPackProposalStatus(
  sql: SqlTag,
  orgId: string,
  rootHash: string,
  input: { status: RepoPackStatus; decidedBy: string | null; whilePackHash: string },
): Promise<RepoPackProposalRow | null> {
  await ensureTable(sql);
  const rows = await sql.query(
    `UPDATE repo_pack_proposals
     SET status = $3::text,
         decided_at = CASE WHEN $3::text = 'proposed' THEN NULL ELSE now() END,
         decided_by = CASE WHEN $3::text = 'proposed' THEN NULL ELSE $4::text END,
         proposal = proposal || '{"answered": true}'::jsonb
     WHERE org_id = $1 AND root_hash = $2 AND proposal->>'pack_hash' = $5::text
     RETURNING *`,
    [orgId, rootHash, input.status, input.decidedBy, input.whilePackHash],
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
     SET proposal = proposal || $3::text::jsonb || '{"answered": true}'::jsonb,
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

export type SenderKind = 'user' | 'key' | 'operator' | 'unknown';

/** Who sent a digest, named as the owner knows them. */
export interface Sender {
  /** The principal middleware.js put in x-user-id: a user id, an API key id, or `operator` for DASHCLAW_API_KEY. */
  id: string;
  kind: SenderKind;
  /** The user's name or email, or the key's label. Null when there is none. */
  name: string | null;
}

/** Look up the principal behind an upload, inside the caller's org only. */
export async function describeSender(sql: SqlTag, orgId: string, principal: string): Promise<Sender> {
  const named = (kind: SenderKind, value: unknown): Sender => ({
    id: principal, kind, name: typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : null,
  });
  if (!principal) return named('unknown', null);
  if (principal === 'operator') return named('operator', null);
  const [key] = await sql.query('SELECT label, key_prefix FROM api_keys WHERE id = $1 AND org_id = $2 LIMIT 1', [principal, orgId]);
  if (key) return named('key', key.label || key.key_prefix);
  const [user] = await sql.query('SELECT name, email FROM users WHERE id = $1 AND org_id = $2 LIMIT 1', [principal, orgId]);
  if (user) return named('user', user.name || user.email);
  return named('unknown', null);
}
