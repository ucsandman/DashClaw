import { describe, expect, it, vi } from 'vitest';
import {
  BUNDLE_TABLES,
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  MAX_BUNDLE_ROWS,
  exportedColumns,
  exportWorkspaceBundle,
  stampTrialExported,
  importWorkspaceBundle,
  BundleValidationError,
  IMPORTED_APPROVAL_EXPIRED_ERROR,
} from '@/lib/repositories/workspace-bundle.repository';
import type { SqlTag } from '@/lib/types/db';

// v7.2 graduation path. The classification test pins the exact exported
// column set per table: adding a column to schema/schema.js makes it fail
// until the new column is consciously exported or denied — the deny-list
// can't rot silently (spec decision 1).

const PINNED_EXPORTS: Record<string, string[]> = {
  guard_policies: ['id', 'name', 'policy_type', 'rules', 'active', 'agent_ids', 'created_by', 'created_at', 'updated_at'],
  // idempotency_key is EXPORTED consciously: a client retry identifier, the
  // same class as action_records.idempotency_key below (already exported) —
  // not credential-shaped, and replay lookups additionally bind on org_id +
  // a 10-minute window, so imported history cannot satisfy a live replay.
  guard_decisions: ['id', 'agent_id', 'agent_name', 'verification_status', 'replay_status', 'act_status', 'act_hash', 'decision', 'reason', 'matched_policies', 'context', 'evidence', 'risk_score', 'action_type', 'idempotency_key', 'created_at', 'degraded'],
  // signature/verified are DENIED: they attest to the source instance's
  // signing key and must never present as natively verified after import.
  // containment_ref is DENIED: it names a git worktree branch local to the
  // exporting instance's filesystem. containment_status/resolved_by/
  // resolved_at are durable governance facts and ARE exported (same class
  // as outcome_status/created_by, already exported below).
  // enforcement_mode/executed_despite (v5.7.0, F0) are EXPORTED consciously:
  // durable governance facts about whether a verdict was enforced — exactly
  // the honesty record an exported ledger must keep (same class as
  // containment_status). Neither is credential-shaped or instance-local.
  action_records: ['action_id', 'agent_id', 'agent_name', 'swarm_id', 'parent_action_id', 'action_type', 'declared_goal', 'reasoning', 'authorization_scope', 'trigger', 'systems_touched', 'input_summary', 'status', 'reversible', 'risk_score', 'confidence', 'confidence_stated', 'recommendation_id', 'recommendation_applied', 'recommendation_override_reason', 'output_summary', 'side_effects', 'artifacts_created', 'error_message', 'timestamp_start', 'timestamp_end', 'duration_ms', 'cost_estimate', 'tokens_in', 'tokens_out', 'model', 'approved_by', 'approved_at', 'created_by', 'approval_grant_used_at', 'act_content_hash', 'approval_expires_at', 'outcome_status', 'outcome_at', 'outcome_summary', 'outcome_error', 'outcome_progress', 'idempotency_key', 'session_id', 'guard_decision_id', 'close_source', 'containment_status', 'containment_resolved_by', 'containment_resolved_at', 'harness_session_id', 'subagent_uuid', 'enforcement_mode', 'executed_despite', 'created_at', 'updated_at'],
  open_loops: ['loop_id', 'action_id', 'loop_type', 'description', 'status', 'priority', 'owner', 'resolution', 'created_at', 'resolved_at'],
  assumptions: ['assumption_id', 'action_id', 'assumption', 'basis', 'validated', 'validated_at', 'invalidated', 'invalidated_reason', 'invalidated_at', 'created_at'],
  agent_identities: ['agent_id', 'public_key', 'algorithm', 'created_at', 'updated_at'],
};

/** Names that must never appear in any exported column list, by class. */
const FORBIDDEN_EVERYWHERE = ['org_id', 'jti', 'key_hash', 'value_encrypted', 'private_jwk', 'token_hash', 'code_hash'];
const SOURCE_INSTANCE_ACTION_AUTHORITY = [
  'execution_claimed_at',
  'execution_protocol',
  'execution_guard_decision_id',
  'execution_attempt_id',
  'identity_verified',
  'payload_signature_status',
];

describe('bundle column classification', () => {
  it.each(BUNDLE_TABLES.map((s) => [s.name, s] as const))(
    '"%s" exports exactly the pinned column set',
    (name, spec) => {
      expect(exportedColumns(spec)).toEqual(PINNED_EXPORTS[name]);
    },
  );

  it('no exported table carries a credential-shaped or instance-local column', () => {
    for (const spec of BUNDLE_TABLES) {
      const cols = exportedColumns(spec);
      for (const bad of FORBIDDEN_EVERYWHERE) expect(cols).not.toContain(bad);
    }
  });

  it('does not export source-instance execution authority or identity attestations', () => {
    const actions = BUNDLE_TABLES.find((spec) => spec.name === 'action_records');
    expect(actions).toBeDefined();
    const cols = exportedColumns(actions!);
    for (const column of SOURCE_INSTANCE_ACTION_AUTHORITY) expect(cols).not.toContain(column);
  });

  it('credential tables are not bundle tables at all', () => {
    const names = BUNDLE_TABLES.map((s) => s.name);
    for (const forbidden of ['api_keys', 'governed_secrets', 'oauth_access_tokens', 'server_signing_keys']) {
      expect(names).not.toContain(forbidden);
    }
  });
});

type Call = { text: string; params?: unknown[] };
function makeSql(responder: (text: string, params?: unknown[]) => unknown[]): { sql: SqlTag; calls: Call[] } {
  const calls: Call[] = [];
  const query = vi.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return responder(text, params);
  });
  return { sql: { query } as unknown as SqlTag, calls };
}

describe('exportWorkspaceBundle', () => {
  it('returns a versioned bundle with per-table org-scoped rows and counts', async () => {
    const { sql, calls } = makeSql((text) => {
      if (text.includes('FROM organizations')) return [{ id: 'org_a', name: 'Acme' }];
      if (text.includes('FROM guard_policies')) return [{ id: 'gp_1', name: 'p' }];
      return [];
    });
    const bundle = await exportWorkspaceBundle(sql, 'org_a');
    expect(bundle.format).toBe(BUNDLE_FORMAT);
    expect(bundle.version).toBe(BUNDLE_VERSION);
    expect(bundle.org).toEqual({ id: 'org_a', name: 'Acme' });
    expect(bundle.counts.guard_policies).toBe(1);
    expect(bundle.counts.action_records).toBe(0);
    expect(bundle.tables.guard_policies).toEqual([{ id: 'gp_1', name: 'p' }]);
    // Every table SELECT is org-scoped and never SELECT *.
    for (const call of calls.filter((c) => !c.text.includes('FROM organizations'))) {
      expect(call.text).toContain('WHERE org_id = $1');
      expect(call.text).not.toContain('SELECT *');
      expect(call.params).toEqual(['org_a']);
    }
  });

  it('throws on unknown org', async () => {
    const { sql } = makeSql(() => []);
    await expect(exportWorkspaceBundle(sql, 'org_missing')).rejects.toThrow('org not found');
  });
});

describe('stampTrialExported', () => {
  it('stamps hosted trials idempotently (earliest wins) and skips non-hosted orgs', async () => {
    const { sql, calls } = makeSql(() => [{ trial_exported_at: '2026-07-05' }]);
    expect(await stampTrialExported(sql, 'org_a')).toBe(true);
    expect(calls[0]!.text).toContain('COALESCE(trial_exported_at, NOW())');
    expect(calls[0]!.text).toContain('hosted_mode = TRUE');

    const notHosted = makeSql(() => []);
    expect(await stampTrialExported(notHosted.sql, 'org_b')).toBe(false);
  });
});

const emptyBundle = (tables: Record<string, unknown[]> = {}) => ({
  format: BUNDLE_FORMAT,
  version: BUNDLE_VERSION,
  exported_at: '2026-07-05T00:00:00.000Z',
  org: { id: 'org_src', name: 'src' },
  counts: {},
  tables,
});

describe('importWorkspaceBundle validation', () => {
  const { sql } = makeSql(() => []);

  it('rejects non-objects, wrong format, and wrong version', async () => {
    await expect(importWorkspaceBundle(sql, 'org_t', null)).rejects.toThrow(BundleValidationError);
    await expect(importWorkspaceBundle(sql, 'org_t', { ...emptyBundle(), format: 'nope' })).rejects.toThrow(/format/);
    await expect(importWorkspaceBundle(sql, 'org_t', { ...emptyBundle(), version: 99 })).rejects.toThrow(/version/);
  });

  it('rejects a non-array table and oversized bundles', async () => {
    await expect(
      importWorkspaceBundle(sql, 'org_t', emptyBundle({ guard_policies: 'x' as unknown as unknown[] })),
    ).rejects.toThrow(/must be an array/);
    const rows = new Array(MAX_BUNDLE_ROWS + 1).fill({ id: 'gp' });
    await expect(importWorkspaceBundle(sql, 'org_t', emptyBundle({ guard_policies: rows }))).rejects.toThrow(/rows/);
  });
});

describe('importWorkspaceBundle inserts', () => {
  it('drops a system principal: an edited bundle cannot pass a row off as the built-in demo', async () => {
    const { sql, calls } = makeSql(() => [1] as unknown[]);
    const row = { agent_id: 'dashclaw-demo', action_type: 'demo.first_hold', status: 'pending_approval' };
    await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      action_records: [
        { ...row, action_id: 'act_1', created_by: 'system:demo-hold' },
        { ...row, action_id: 'act_2', created_by: 'key_1' },
      ],
    }));
    expect(calls[0]!.params).not.toContain('system:demo-hold');
    expect(calls[1]!.params).toContain('key_1');
  });

  it('global-unique tables use ON CONFLICT DO NOTHING; imported vs skipped follows RETURNING', async () => {
    let first = true;
    const { sql, calls } = makeSql(() => {
      const rows = first ? [1] : [];
      first = false;
      return rows as unknown[];
    });
    const { counts } = await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      guard_policies: [
        { id: 'gp_1', name: 'a', policy_type: 't', rules: '{}' },
        { id: 'gp_1', name: 'a', policy_type: 't', rules: '{}' },
      ],
    }));
    expect(counts.guard_policies).toEqual({ imported: 1, skipped: 1 });
    expect(calls[0]!.text).toContain('ON CONFLICT (id) DO NOTHING');
    expect(calls[0]!.params?.[0]).toBe('org_t'); // re-scoped to the TARGET org
  });

  it('guard_policies also guards on the org-scoped name — a same-name policy under a foreign id is skipped, not a 23505', async () => {
    // Regression (2026-07-07 hosted drill): the trial's default pack rides the
    // bundle with fresh UUIDs but the SAME names the target org already has;
    // ON CONFLICT (id) never fires and the insert died on
    // guard_policies_org_name_unique. The insert must carry a NOT EXISTS on
    // (org_id, name) alongside the id conflict target.
    const { sql, calls } = makeSql(() => []); // no row returned = skipped by NOT EXISTS
    const { counts } = await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      guard_policies: [{ id: 'gp_foreign', name: 'Block Mass-Destructive Operations', policy_type: 't', rules: '{}' }],
    }));
    expect(counts.guard_policies).toEqual({ imported: 0, skipped: 1 });
    expect(calls[0]!.text).toContain('ON CONFLICT (id) DO NOTHING');
    expect(calls[0]!.text).toMatch(/WHERE NOT EXISTS[\s\S]*org_id = \$1 AND "name" = \$\d+/);
    expect(calls[0]!.params?.at(-1)).toBe('Block Mass-Destructive Operations');
  });

  it('serial-PK tables fall back to org-scoped WHERE NOT EXISTS on the dedupe key', async () => {
    const { sql, calls } = makeSql(() => [1]);
    const { counts } = await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      open_loops: [{ loop_id: 'loop_1', action_id: 'act_1', loop_type: 'followup', description: 'd' }],
    }));
    expect(counts.open_loops).toEqual({ imported: 1, skipped: 0 });
    expect(calls[0]!.text).toContain('WHERE NOT EXISTS');
    expect(calls[0]!.text).toContain('org_id = $1 AND "loop_id" = $2');
    expect(calls[0]!.params?.slice(0, 2)).toEqual(['org_t', 'loop_1']);
  });

  it('rows missing their dedupe key are skipped, never inserted', async () => {
    const { sql, calls } = makeSql(() => [1]);
    const { counts } = await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      action_records: [{ declared_goal: 'no action_id' }],
    }));
    expect(counts.action_records).toEqual({ imported: 0, skipped: 1 });
    expect(calls).toHaveLength(0);
  });

  it('unknown row keys are dropped — only schema-classified columns are inserted', async () => {
    const { sql, calls } = makeSql(() => [1]);
    await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      agent_identities: [{ agent_id: 'ag_1', public_key: 'pk', evil_column: 'x' }],
    }));
    expect(calls[0]!.text).not.toContain('evil_column');
    expect(calls[0]!.text).toContain('ON CONFLICT (org_id, agent_id) DO NOTHING');
  });

  it('drops source execution state and attestations when importing action history', async () => {
    const { sql, calls } = makeSql(() => [1]);
    await importWorkspaceBundle(sql, 'org_t', emptyBundle({
      action_records: [{
        action_id: 'act_source',
        execution_claimed_at: '2026-07-05T00:00:00.000Z',
        execution_protocol: 1,
        execution_guard_decision_id: 'gd_source',
        execution_attempt_id: 'attempt_source',
        identity_verified: true,
        payload_signature_status: 'valid',
      }],
    }));

    for (const column of SOURCE_INSTANCE_ACTION_AUTHORITY) expect(calls[0]!.text).not.toContain(column);
    expect(calls[0]!.params).toEqual(['org_t', 'act_source']);
  });
});

// An imported row is history: nobody on this instance is waiting on it, so it
// must never arrive in a state somebody here could answer. The full attacks
// run through the route handlers against PostgreSQL in
// __tests__/integration/workspace-import-approvals.test.ts.
describe('importWorkspaceBundle never imports something a person could answer', () => {
  /** Import one row and return what was bound for each column. */
  async function importOne(table: string, row: Record<string, unknown>) {
    const { sql, calls } = makeSql(() => [1]);
    const { counts } = await importWorkspaceBundle(sql, 'org_t', emptyBundle({ [table]: [row] }));
    expect(counts[table]).toEqual({ imported: 1, skipped: 0 });
    const columns = /\(([^)]*)\)/.exec(calls[0]!.text)![1]!.split(', ').map((c) => c.replaceAll('"', ''));
    return Object.fromEntries(columns.map((c, i) => [c, calls[0]!.params![i]]));
  }
  const action = (over: Record<string, unknown>) =>
    importOne('action_records', { action_id: 'act_1', agent_id: 'ag_1', action_type: 'deploy', ...over });

  it.each([
    ['system:approval-channel-test', null],
    ['system:', null],
    [['system:approval-channel-test'], null],
    [{ toString: 'x' }, null],
    ['key_abc', 'key_abc'],
    ['operator', 'operator'],
    ['ecosystem:bot', 'ecosystem:bot'],
    [null, null],
  ])('created_by %j is stored as %j', async (given, stored) => {
    expect((await action({ created_by: given })).created_by).toBe(stored);
    // guard_policies is the other bundle table that carries a created_by.
    const policy = await importOne('guard_policies', { id: 'gp_1', name: 'p', policy_type: 't', rules: '{}', created_by: given });
    expect(policy.created_by).toBe(stored);
  });

  it('a pending_approval row lands expired, with a reason, and keeps the rest of the record', async () => {
    const row = await action({ status: 'pending_approval', created_by: 'key_agent', declared_goal: 'ship it' });
    expect(row).toMatchObject({
      status: 'expired',
      error_message: IMPORTED_APPROVAL_EXPIRED_ERROR,
      created_by: 'key_agent',
      declared_goal: 'ship it',
    });
    // No expiry stamp on the source row (legacy) means none is invented.
    expect(row).not.toHaveProperty('approval_expires_at');
  });

  it('a non-string status never reaches the driver, which could flatten it to pending_approval', async () => {
    expect((await action({ status: ['pending_approval'] })).status).toBeNull();
  });

  it('the wait window of an expired import never ends in the future', async () => {
    const past = '2026-07-05T00:00:00.000Z';
    expect((await action({ status: 'pending_approval', approval_expires_at: past })).approval_expires_at).toBe(past);
    for (const open of ['2999-01-01T00:00:00.000Z', 'infinity']) {
      const row = await action({ status: 'pending_approval', approval_expires_at: open });
      expect(Date.parse(String(row.approval_expires_at))).toBeLessThanOrEqual(Date.now());
    }
  });

  it.each(['running', 'pending', 'blocked', 'completed', 'failed', 'cancelled', 'expired', 'unknown'])(
    'status "%s" is not a live approval and imports unchanged',
    async (status) => {
      const row = await action({ status, error_message: 'as exported', approval_expires_at: '2999-01-01T00:00:00.000Z' });
      expect(row).toMatchObject({ status, error_message: 'as exported', approval_expires_at: '2999-01-01T00:00:00.000Z' });
    },
  );

  it.each([
    ['contained', null],
    ['awaiting_promotion', null],
    [['contained'], null],
    ['promoted', 'promoted'],
    ['discarded', 'discarded'],
  ])('containment_status %j is stored as %j', async (given, stored) => {
    expect((await action({ status: 'running', containment_status: given })).containment_status).toBe(stored);
  });

  it('a resolved approval keeps who approved it and when', async () => {
    const approval = {
      status: 'completed', approved_by: 'usr_1',
      approved_at: '2026-07-05T00:00:00.000Z', approval_grant_used_at: '2026-07-05T00:01:00.000Z',
    };
    expect(await action(approval)).toMatchObject(approval);
  });

  it('an approval that was not used yet counts as used here', async () => {
    const stored = await action({ status: 'running', approved_by: 'operator', approved_at: '2026-07-05T00:00:00.000Z' });
    expect(stored.approved_by).toBe('operator');
    expect(Date.parse(String(stored.approval_grant_used_at))).toBeGreaterThan(Date.now() - 60_000);
    expect((await action({ status: 'running' })).approval_grant_used_at ?? null).toBeNull();
  });
});

describe('importWorkspaceBundle refuses a policy that hands out what POST /api/policies withholds', () => {
  const later = '2999-01-01T00:00:00.000Z';
  const grant = { action_type: 'api', target_prefix: 'example.test', expires_at: later };

  /** Import one policy and report what was stored, if anything, and what the caller is told. */
  async function importPolicy(policy: Record<string, unknown>) {
    const { sql, calls } = makeSql(() => [1]);
    const row = { id: 'gp_1', name: 'p', active: 1, ...policy };
    const result = await importWorkspaceBundle(sql, 'org_t', emptyBundle({ guard_policies: [row] }));
    return { ...result, stored: calls.length };
  }

  it.each([
    ['a scoped permission', { policy_type: 'allow_grant', rules: JSON.stringify({ ...grant, mode: 'duration' }) }],
    ['a scoped permission stored switched off', { policy_type: 'allow_grant', active: 0, rules: JSON.stringify({ ...grant, mode: 'task' }) }],
    ['a grant that names no target', { policy_type: 'allow_grant', rules: JSON.stringify({ action_type: 'api', expires_at: later }) }],
    ['a learned precedent', { policy_type: 'allow_grant', rules: JSON.stringify({ action_type: 'cleanup', precedent_flags: ['destructive', 'regenerable_artifact'], expires_at: later }) }],
    ['a grant whose rules are not JSON', { policy_type: 'allow_grant', rules: '{' }],
    ['a grant whose rules the driver would flatten', { policy_type: 'allow_grant', rules: [JSON.stringify(grant)] }],
    ['a type the driver would flatten', { policy_type: ['allow_grant'], rules: JSON.stringify(grant) }],
    ['a policy with no type', { rules: '{}' }],
    ['a webhook to a private address', { policy_type: 'webhook_check', rules: JSON.stringify({ url: 'https://169.254.169.254/latest' }) }],
    ['a webhook whose rules the driver would flatten', { policy_type: 'webhook_check', rules: ['{"url":"https://hooks.example.com/x"}'] }],
  ])('%s', async (_label, policy) => {
    const { counts, refused, stored } = await importPolicy(policy);
    expect(stored).toBe(0);
    expect(counts.guard_policies).toEqual({ imported: 0, skipped: 1 });
    expect(refused).toEqual([{ id: 'gp_1', name: 'p', reasons: expect.arrayContaining([expect.any(String)]) }]);
  });

  it.each([
    ['a grant with a target', { policy_type: 'allow_grant', rules: JSON.stringify({ ...grant, max_risk: 60, _grant: true }) }],
    // The policy form writes this on_timeout by default.
    ['a webhook that asks on timeout', { policy_type: 'webhook_check', rules: '{"url":"https://hooks.example.com/x","on_timeout":"require_approval"}' }],
    // Dropping either of these would loosen the workspace.
    ['a tightening policy today\'s validator refuses', { policy_type: 'require_approval', rules: '{"action_types":"deploy"}' }],
    ['a policy type this version does not know', { policy_type: 'from_the_future', rules: '{}' }],
  ])('but imports %s', async (_label, policy) => {
    const { counts, refused, stored } = await importPolicy(policy);
    expect(stored).toBe(1);
    expect(counts.guard_policies).toEqual({ imported: 1, skipped: 0 });
    expect(refused).toEqual([]);
  });

  it('holds a webhook to WEBHOOK_ALLOWED_DOMAINS, which nothing checks after the write', async () => {
    vi.stubEnv('WEBHOOK_ALLOWED_DOMAINS', 'allowed.example');
    try {
      const to = (host: string) => importPolicy({ policy_type: 'webhook_check', rules: JSON.stringify({ url: `https://${host}/x` }) });
      expect((await to('hooks.allowed.example')).refused).toEqual([]);
      expect((await to('elsewhere.example')).refused[0]?.reasons).toEqual(['URL domain is not on the trusted allowlist']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
