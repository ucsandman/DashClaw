// v7.2 graduation path (spec docs/superpowers/specs/2026-07-05-graduation-path-v72.md):
// export an org's durable governance record as a portable bundle; import it
// into another instance. Column lists are derived from schema/schema.js at
// runtime so they cannot drift, minus explicit deny-lists; a unit test forces
// every NEW schema column through a conscious export/deny classification.
//
// Never in a bundle, by class: credentials and credential-equivalents
// (api_keys.key_hash, OAuth token/code hashes, the instance signing key),
// managed secret values (write-only invariant; AAD-bound ciphertext), and
// ephemeral telemetry. Those tables simply are not listed here.

import { getTableConfig } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import {
  guardPolicies,
  guardDecisions,
  actionRecords,
  openLoops,
  assumptions,
  agentIdentities,
} from '../../../schema/schema.js';
import type { SqlTag } from '../types/db';
import { decodeStoredJson, toJsonbText } from '../jsonb';
import { decodeStoredProgress } from './actions.repository.outcome';
import { parseRules } from '../guardrails/short-list';
import { GRANT_DEFAULT_TTL_DAYS } from '../policy-shapes';
import { isValidWebhookUrl, validatePolicy } from '../validate';

export const BUNDLE_FORMAT = 'dashclaw-workspace-bundle';
export const BUNDLE_VERSION = 1;
/** Abuse backstop for the import route, not a product limit. */
export const MAX_BUNDLE_ROWS = 250_000;

export type BundleTableSpec = {
  name: string;
  table: PgTable;
  /** Column that identifies a row for idempotent import, unique within an org. */
  dedupeKey: string;
  /**
   * When the dedupe key is backed by a GLOBAL unique constraint/index, import
   * uses ON CONFLICT (…) DO NOTHING — org-scoped NOT EXISTS alone would let a
   * cross-org id collision on the same instance surface as a PK violation.
   * Tables without a unique index on the key (serial-PK tables) fall back to
   * org-scoped WHERE NOT EXISTS.
   */
  conflictTarget?: string;
  /**
   * Secondary org-scoped natural key backed by a per-org unique constraint
   * (e.g. guard_policies (org_id, name)). A bundle row carries a foreign id,
   * so ON CONFLICT (id) never fires when the target org already has the same
   * row under a different id — the insert then dies on the org-scoped
   * constraint instead. Rows whose value already exists in the org are
   * skipped.
   */
  orgUniqueKey?: string;
  /** Table-specific columns that never leave the instance. */
  deny: string[];
};

// org_id is re-scoped by the importer; instance-local serial PKs are
// regenerated. Both are stripped from every exported row.
const BASE_DENY = ['org_id', 'run_id'];

export const BUNDLE_TABLES: BundleTableSpec[] = [
  { name: 'guard_policies', table: guardPolicies, dedupeKey: 'id', conflictTarget: '(id)', orgUniqueKey: 'name', deny: [] },
  // jti is a replay nonce, forensic to the source instance.
  { name: 'guard_decisions', table: guardDecisions, dedupeKey: 'id', conflictTarget: '(id)', deny: ['jti'] },
  // signature/verified attest to the SOURCE instance's signing key — on the
  // target they cannot re-verify and must never render as natively verified
  // (security review, 2026-07-05). Imported rows get schema defaults instead.
  // containment_ref (drizzle/0064) is DENIED: it names a git worktree branch
  // that only exists on the exporting instance's filesystem — an imported
  // awaiting_promotion/contained row would point an operator's Promote click
  // at a ref that never existed on the target. containment_status/
  // containment_resolved_by/containment_resolved_at are durable governance
  // facts (same class as outcome_status/created_by, already exported) and
  // travel with the row; importedAsHistory drops an UNRESOLVED
  // containment_status on the way in.
  { name: 'action_records', table: actionRecords, dedupeKey: 'action_id', conflictTarget: '(action_id)', deny: [
    'id', 'signature', 'verified', 'containment_ref',
    // Imported history is never new execution authority or local attestation.
    'execution_claimed_at', 'execution_protocol', 'execution_guard_decision_id', 'execution_attempt_id',
    'identity_verified', 'payload_signature_status',
  ] },
  { name: 'open_loops', table: openLoops, dedupeKey: 'loop_id', deny: ['id'] },
  { name: 'assumptions', table: assumptions, dedupeKey: 'assumption_id', deny: ['id'] },
  { name: 'agent_identities', table: agentIdentities, dedupeKey: 'agent_id', conflictTarget: '(org_id, agent_id)', deny: [] },
];

type ColumnInfo = { name: string; sqlType: string };

// Historical decisions cannot contribute observations to a local run.
function withoutRunStamp(value: unknown) {
  if (typeof value !== 'string') return null;
  try {
    const context = JSON.parse(value);
    if (context && Object.hasOwn(context, '_run_score')) {
      delete context._run_score;
      return JSON.stringify(context);
    }
  } catch {
    // Legacy non-JSON audit text carries no score.
    return value;
  }
  return value;
}

const castType = (c: ColumnInfo) => (c.sqlType === 'jsonb' ? 'text::jsonb' : c.sqlType);

function tableColumns(spec: BundleTableSpec): ColumnInfo[] {
  const denied = new Set([...BASE_DENY, ...spec.deny]);
  return getTableConfig(spec.table)
    .columns.map((c) => ({ name: c.name, sqlType: c.getSQLType() }))
    .filter((c) => !denied.has(c.name));
}

/** Exported (snake_case) column names for a bundle table — pinned by the classification test. */
export function exportedColumns(spec: BundleTableSpec): string[] {
  return tableColumns(spec).map((c) => c.name);
}

export type WorkspaceBundle = {
  format: string;
  version: number;
  exported_at: string;
  org: { id: string; name: string | null };
  counts: Record<string, number>;
  tables: Record<string, Array<Record<string, unknown>>>;
};

export async function exportWorkspaceBundle(sql: SqlTag, orgId: string): Promise<WorkspaceBundle> {
  const orgRows = (await sql.query(
    'SELECT id, name FROM organizations WHERE id = $1',
    [orgId],
  )) as Array<{ id: string; name: string | null }>;
  const org = orgRows[0];
  if (!org) throw new Error(`org not found: ${orgId}`);

  const tables: WorkspaceBundle['tables'] = {};
  const counts: Record<string, number> = {};
  for (const spec of BUNDLE_TABLES) {
    const cols = exportedColumns(spec).map((c) => `"${c}"`).join(', ');
    const rows = (await sql.query(
      `SELECT ${cols} FROM ${spec.name} WHERE org_id = $1`,
      [orgId],
    )) as Array<Record<string, unknown>>;
    if (spec.name === 'guard_decisions') {
      for (const row of rows) row.context = withoutRunStamp(row.context);
    }
    tables[spec.name] = rows;
    counts[spec.name] = rows.length;
  }

  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exported_at: new Date().toISOString(),
    org: { id: org.id, name: org.name },
    counts,
    tables,
  };
}

/**
 * Graduation stamp: first successful export of a hosted trial. Earliest
 * stamp wins (idempotent); non-hosted orgs are never stamped.
 * Returns true when the org is a hosted trial (stamped now or earlier).
 */
export async function stampTrialExported(sql: SqlTag, orgId: string): Promise<boolean> {
  const rows = (await sql.query(
    `UPDATE organizations
     SET trial_exported_at = COALESCE(trial_exported_at, NOW())
     WHERE id = $1 AND hosted_mode = TRUE
     RETURNING trial_exported_at`,
    [orgId],
  )) as unknown[];
  return rows.length > 0;
}

/** Thrown for malformed bundles; routes map it to a 400. */
export class BundleValidationError extends Error {}

function assertValidBundle(bundle: unknown): asserts bundle is WorkspaceBundle {
  const b = bundle as Partial<WorkspaceBundle> | null;
  if (!b || typeof b !== 'object') throw new BundleValidationError('bundle must be a JSON object');
  if (b.format !== BUNDLE_FORMAT) {
    throw new BundleValidationError(`bundle.format must be "${BUNDLE_FORMAT}"`);
  }
  if (b.version !== BUNDLE_VERSION) {
    throw new BundleValidationError(`unsupported bundle.version (expected ${BUNDLE_VERSION})`);
  }
  if (!b.tables || typeof b.tables !== 'object') {
    throw new BundleValidationError('bundle.tables missing');
  }
  let total = 0;
  for (const spec of BUNDLE_TABLES) {
    const rows = (b.tables as Record<string, unknown>)[spec.name];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) {
      throw new BundleValidationError(`bundle.tables.${spec.name} must be an array`);
    }
    total += rows.length;
  }
  if (total > MAX_BUNDLE_ROWS) {
    throw new BundleValidationError(`bundle exceeds ${MAX_BUNDLE_ROWS} rows`);
  }
}

export type ImportCounts = Record<string, { imported: number; skipped: number }>;

/** A policy the bundle asked for and this instance did not store. */
export type RefusedPolicy = { id: string | null; name: string | null; reasons: string[] };

/**
 * Normalize a copy of a policy row for storage, or return refusal reasons.
 *
 * Only two policy types can do more than tighten, and each is held to what
 * POST /api/policies accepts. Without this a bundle carries what that route
 * refuses:
 *  - allow_grant lowers a verdict. Refused: a scoped permission (the grant
 *    route mints those, from a real approval, for a signed in person) and a
 *    grant that names no target.
 *  - webhook_check sends evaluations to a URL. WEBHOOK_ALLOWED_DOMAINS is only
 *    enforced when a policy is written, so the URL is checked here. Its other
 *    fields only tighten and are left alone.
 *
 * Refused and not stored inactive, because PATCH can switch an inactive grant
 * back on. That includes a learned precedent, which POST refuses too: the
 * approvals it was learned from travel with the bundle, so /policies can
 * propose it again for a person here to ratify.
 *
 * No other type is refused, however malformed. Dropping a tightening policy
 * would loosen the workspace, and the guard reports one it cannot enforce.
 */
function normalizeImportedPolicy(row: Record<string, unknown>): string[] {
  const { name, policy_type, rules, active, agent_ids } = row;
  if (policy_type === 'webhook_check') {
    const webhookRules = parseRules(rules);
    const urlError = isValidWebhookUrl(webhookRules.url);
    if (urlError) return [urlError];
    if (typeof rules !== 'string') row.rules = JSON.stringify(webhookRules);
    return [];
  }
  // A type that is not a string goes to the validator, which refuses it: the
  // driver would flatten ['allow_grant'] to 'allow_grant' (importedAsHistory).
  if (typeof policy_type === 'string' && policy_type !== 'allow_grant') return [];

  const { valid, data, errors } = validatePolicy({ name, policy_type, rules, active, agent_ids });
  if (!valid) return errors;
  Object.assign(row, data);
  row.active = data.active ?? 1;
  row.agent_ids = data.agent_ids || null;

  const grantRules = JSON.parse(data.rules);
  if (!grantRules.expires_at) {
    const now = Date.now();
    const sourceCreatedAt = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
    const createdAt = Number.isFinite(sourceCreatedAt) ? Math.min(sourceCreatedAt, now) : now;
    // Preserve the age of legacy grants, including ones that already expired.
    row.created_at = new Date(createdAt).toISOString();
    grantRules.expires_at = new Date(createdAt + GRANT_DEFAULT_TTL_DAYS * 86_400_000).toISOString();
    row.rules = JSON.stringify(grantRules);
  }
  return [];
}

/** Creator ids the server gives its own rows. No bundle may claim one. */
const RESERVED_CREATOR_PREFIX = 'system:';

/** error_message of a request that was still waiting when it was exported. */
export const IMPORTED_APPROVAL_EXPIRED_ERROR =
  'Approval expired: this request was imported from a workspace bundle, so nobody is waiting on it here';

/**
 * An imported row is history: nothing on this instance waits on it, so it must
 * never arrive in a state a person here can still answer. The body is caller
 * supplied, and separation of duties compares the approver with a created_by
 * the bundle chose, so an importer could otherwise approve its own request.
 *
 *  - created_by `system:*` becomes NULL, the value legacy and system rows have.
 *  - status `pending_approval` becomes `expired`, not a skipped row: the ledger
 *    keeps the request (and the parent of its loops and assumptions), and the
 *    second import finds the row already there.
 *  - containment_status `contained` / `awaiting_promotion` becomes NULL. Both
 *    lead to an operator's Promote, which mints an approved merge grant, and
 *    the staged branch never left the source instance anyway. The linked guard
 *    decision still records `allow_contained`.
 *
 *  - an approved row that is still running counts as used. Its approval was
 *    given on the source instance and must not give a run here.
 *
 * approved_by / approved_at pass through, and so does a recorded use.
 */
function importedAsHistory(spec: BundleTableSpec, source: Record<string, unknown>): Record<string, unknown> {
  const row = { ...source };
  // Export only ever writes strings here. Anything else must not reach the
  // driver: postgres.js binds text as `'' + x`, so ['pending_approval'] would
  // pass the comparisons below and be stored as 'pending_approval'.
  for (const column of ['created_by', 'status', 'containment_status']) {
    if (row[column] !== undefined && typeof row[column] !== 'string') row[column] = null;
  }

  if (typeof row.created_by === 'string' && row.created_by.startsWith(RESERVED_CREATOR_PREFIX)) {
    row.created_by = null;
  }
  if (spec.name !== 'action_records') return row;

  if (row.status === 'pending_approval') {
    row.status = 'expired';
    row.error_message = IMPORTED_APPROVAL_EXPIRED_ERROR;
    // It stopped being approvable at the import, if not before. A future stamp
    // would also outlive "Clear expired" on /approvals, which hides by date.
    const expiresAt = row.approval_expires_at;
    const alreadyPast = typeof expiresAt === 'string' && Date.parse(expiresAt) <= Date.now();
    if (expiresAt !== null && expiresAt !== undefined && !alreadyPast) {
      row.approval_expires_at = new Date().toISOString();
    }
  }
  if (row.approved_by && (row.status ?? 'running') === 'running' && !row.approval_grant_used_at) {
    row.approval_grant_used_at = new Date().toISOString();
  }
  if (row.containment_status === 'contained' || row.containment_status === 'awaiting_promotion') {
    row.containment_status = null;
  }
  return row;
}

/**
 * Import a bundle into the target org. Idempotent: a row whose dedupe key
 * already exists in the target org is skipped, so re-importing the same
 * bundle is safe. Unknown row keys are dropped (never trusted); missing
 * columns insert as NULL/defaults so older-instance bundles still import.
 * Rows still open on the source instance land closed (importedAsHistory), and
 * a policy that would hand out what this instance withholds is refused
 * (normalizeImportedPolicy): counted as skipped, and named in `refused`.
 */
export async function importWorkspaceBundle(
  sql: SqlTag,
  orgId: string,
  bundle: unknown,
): Promise<{ counts: ImportCounts; refused: RefusedPolicy[] }> {
  assertValidBundle(bundle);

  const counts: ImportCounts = {};
  const refused: RefusedPolicy[] = [];
  for (const spec of BUNDLE_TABLES) {
    const rows = bundle.tables[spec.name] ?? [];
    let imported = 0;
    let skipped = 0;
    const allowed = tableColumns(spec);
    for (const source of rows) {
      const key = source?.[spec.dedupeKey];
      if (key === null || key === undefined || typeof source !== 'object') {
        skipped += 1;
        continue;
      }
      const row = importedAsHistory(spec, source);
      const reasons = spec.name === 'guard_policies' ? normalizeImportedPolicy(row) : [];
      if (reasons.length > 0) {
        skipped += 1;
        refused.push({
          id: typeof source.id === 'string' ? source.id : null,
          name: typeof source.name === 'string' ? source.name : null,
          reasons,
        });
        continue;
      }
      const present = allowed.filter((c) => row[c.name] !== undefined);
      const insertCols = ['org_id', ...present.map((c) => `"${c.name}"`)].join(', ');
      const values = present.map((c) => {
        if (spec.name === 'guard_decisions' && c.name === 'context') return withoutRunStamp(row.context);
        if (c.sqlType !== 'jsonb') return row[c.name];
        // An older instance can export a value it had encoded twice.
        const decode = c.name === 'outcome_progress' ? decodeStoredProgress : decodeStoredJson;
        return toJsonbText(decode(row[c.name]));
      });
      // Explicit ::casts keep jsonb/timestamptz round-trips driver-agnostic
      // (jsonb goes through text, see jsonb.ts).
      // Every declared placeholder must be referenced, so the two branches
      // lay out their params differently.
      let insertSql: string;
      let params: unknown[];
      if (spec.conflictTarget) {
        // $1 = org, values start at $2; the orgUniqueKey param (if any) rides
        // last. ON CONFLICT covers a same-id re-import; the NOT EXISTS covers
        // the same org-scoped identity arriving under a foreign id.
        const valueExprs = ['$1', ...present.map((c, i) => {
          const value = `$${i + 2}::${castType(c)}`;
          // An imported action may reference imported history, never a live
          // local run. BEFORE INSERT triggers also fire on a skipped conflict.
          if (spec.name === 'action_records' && c.name === 'guard_decision_id') {
            return `CASE WHEN EXISTS (SELECT 1 FROM guard_decisions
              WHERE org_id = $1 AND id = ${value} AND run_id IS NOT NULL)
              THEN NULL ELSE ${value} END`;
          }
          return value;
        })].join(', ');
        const orgKeyGuard = spec.orgUniqueKey
          ? ` WHERE NOT EXISTS (
             SELECT 1 FROM ${spec.name} WHERE org_id = $1 AND "${spec.orgUniqueKey}" = $${present.length + 2}
           )`
          : '';
        insertSql = `INSERT INTO ${spec.name} (${insertCols})
           SELECT ${valueExprs}${orgKeyGuard}
           ON CONFLICT ${spec.conflictTarget} DO NOTHING
           RETURNING 1`;
        params = spec.orgUniqueKey ? [orgId, ...values, row[spec.orgUniqueKey]] : [orgId, ...values];
      } else {
        // $1 = org, $2 = dedupe key, values start at $3.
        const valueExprs = ['$1', ...present.map((c, i) => `$${i + 3}::${castType(c)}`)].join(', ');
        insertSql = `INSERT INTO ${spec.name} (${insertCols})
           SELECT ${valueExprs}
           WHERE NOT EXISTS (
             SELECT 1 FROM ${spec.name} WHERE org_id = $1 AND "${spec.dedupeKey}" = $2
           )
           RETURNING 1`;
        params = [orgId, key, ...values];
      }
      const result = (await sql.query(insertSql, params)) as unknown[];
      if (result.length > 0) imported += 1;
      else skipped += 1;
    }
    counts[spec.name] = { imported, skipped };
  }
  return { counts, refused };
}
