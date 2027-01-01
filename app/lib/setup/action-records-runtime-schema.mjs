export const ACTION_RECORDS_RUNTIME_COLUMN_DEFINITIONS = [
  { name: 'action_id', sql: 'text' },
  { name: 'swarm_id', sql: 'text' },
  { name: 'parent_action_id', sql: 'text' },
  { name: 'authorization_scope', sql: 'text' },
  { name: 'trigger', sql: 'text' },
  { name: 'input_summary', sql: 'text' },
  { name: 'reversible', sql: 'integer DEFAULT 1' },
  { name: 'recommendation_id', sql: 'text' },
  { name: 'recommendation_applied', sql: 'integer DEFAULT 0' },
  { name: 'recommendation_override_reason', sql: 'text' },
  { name: 'output_summary', sql: 'text' },
  { name: 'side_effects', sql: 'text' },
  { name: 'artifacts_created', sql: 'text' },
  { name: 'error_message', sql: 'text' },
  { name: 'timestamp_start', sql: 'text' },
  { name: 'timestamp_end', sql: 'text' },
  { name: 'duration_ms', sql: 'integer' },
  { name: 'cost_estimate', sql: 'real' },
  { name: 'tokens_in', sql: 'integer DEFAULT 0' },
  { name: 'tokens_out', sql: 'integer DEFAULT 0' },
  { name: 'signature', sql: 'text' },
  { name: 'verified', sql: 'integer DEFAULT 0' },
  { name: 'approved_by', sql: 'text' },
  { name: 'approved_at', sql: 'timestamp' },
  // Separation of duties (drizzle/0055): creating principal; approvals
  // reject approver === created_by (operator exempt).
  { name: 'created_by', sql: 'text' },
  // Single-use operator-approval grants (drizzle/0045): stamped by the
  // guard's atomic consume; NULL means the approval is still grantable.
  { name: 'approval_grant_used_at', sql: 'timestamp' },
  // Act-content grant binding (drizzle/0056): server-computed digest of the
  // act payload the row was created with; the operator-approval grant only
  // matches a retry presenting the same act. NULL keeps the tuple match.
  { name: 'act_content_hash', sql: 'text' },
  // Closure provenance (drizzle/0048, v4.2 coverage truth): 'outcome' |
  // 'stop_autoclose' | 'direct'; NULL means pre-v4.2 row.
  { name: 'close_source', sql: 'text' },
  // Containment Verdicts (drizzle/0064): staged-effect lifecycle. NULL for
  // the overwhelming majority of actions; set only when guard emitted
  // allow_contained.
  { name: 'containment_status', sql: 'text' },
  { name: 'containment_ref', sql: 'text' },
  { name: 'containment_resolved_by', sql: 'text' },
  { name: 'containment_resolved_at', sql: 'timestamp' },
  // Fleet attribution (drizzle/0049, v4.3): harness session uuid (fan-out
  // grouping key) + subagent instance uuid (leaf lineage evidence).
  { name: 'harness_session_id', sql: 'text' },
  { name: 'subagent_uuid', sql: 'text' },
  // Whether the agent stated its confidence (drizzle/0085). NULL = older row.
  { name: 'confidence_stated', sql: 'boolean' }
];

export const ACTION_RECORDS_RUNTIME_COLUMNS = ACTION_RECORDS_RUNTIME_COLUMN_DEFINITIONS.map((column) => column.name);

// Containment Verdicts (drizzle/0064): DB-layer CHECK enforcing the four
// lifecycle values. The drizzle migration path already carries this
// (DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT, idempotent) -- a DB
// provisioned via POST /api/setup/migrate got the containment_status COLUMN
// above without this CHECK (2026-07-27 pre-ship sweep, SECURITY LOW). No
// other action_records column has a runtime-reconciled constraint yet; this
// is the first, added in the same idempotent add-if-missing style as the
// columns/indexes below.
export const ACTION_RECORDS_RUNTIME_CONSTRAINT_DEFINITIONS = [
  {
    name: 'action_records_containment_status_check',
    dropSql: 'ALTER TABLE "action_records" DROP CONSTRAINT IF EXISTS "action_records_containment_status_check"',
    addSql:
      'ALTER TABLE "action_records" ADD CONSTRAINT "action_records_containment_status_check" ' +
      'CHECK ("containment_status" IS NULL OR "containment_status" IN (\'contained\', \'awaiting_promotion\', \'promoted\', \'discarded\'))',
  },
];

export const ACTION_RECORDS_RUNTIME_CONSTRAINTS = ACTION_RECORDS_RUNTIME_CONSTRAINT_DEFINITIONS.map((c) => c.name);

export const ACTION_RECORDS_RUNTIME_INDEX_DEFINITIONS = [
  {
    name: 'action_records_action_id_idx',
    sql: 'CREATE INDEX IF NOT EXISTS "action_records_action_id_idx" ON "action_records" ("action_id")',
  },
  {
    name: 'action_records_org_timestamp_idx',
    sql: 'CREATE INDEX IF NOT EXISTS "action_records_org_timestamp_idx" ON "action_records" ("org_id", "timestamp_start")',
  },
];

export const ACTION_RECORDS_RUNTIME_INDEXES = ACTION_RECORDS_RUNTIME_INDEX_DEFINITIONS.map((index) => index.name);
