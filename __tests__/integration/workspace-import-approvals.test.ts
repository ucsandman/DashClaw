/**
 * Real PostgreSQL coverage for what a workspace import may turn into.
 *
 * An imported row is history. Nothing on this instance is waiting on it, so it
 * must never be answerable as a live approval, whatever the bundle claims. The
 * suite drives the real route handlers, because the approval routes decide
 * from the STORED row: a mocked driver would hide any value the driver coerces
 * on the way in.
 *
 * Needs a migrated database (CI: hosted-integration). It writes only under one
 * random org id and deletes those rows in teardown.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { makeRequest } from '../helpers.js';
import { BUNDLE_FORMAT, BUNDLE_VERSION } from '../../app/lib/repositories/workspace-bundle.repository';
import { newAccumulator } from '../../app/lib/guard/evaluate.accumulator';
import { applyAllowGrants, applyOperatorApprovalGrant, applyScopedAllowGrants } from '../../app/lib/guard/evaluate.grants';
import { getActivePolicies } from '../../app/lib/repositories/guardrails.repository';
import { permissionBinding } from '../../app/lib/guard/scoped-permissions';
import { GRANT_DEFAULT_TTL_DAYS } from '../../app/lib/policy-shapes';
import type { GuardEvalContext, GuardSql, PolicyRow } from '../../app/lib/guard/types';
import type { SqlTag } from '../../app/lib/types/db';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;

// after() needs a Next request scope; the notification fan-out is not under test.
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}));

type Handler = (request: Request, ctx?: unknown) => Promise<Response>;
type Row = Record<string, unknown>;

describe.runIf(Boolean(DATABASE_URL))('workspace import never creates a live approval (PostgreSQL)', () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgId = `org_import_${run}`;
  /** The admin API key running the import, and later trying to approve. */
  const importer = `key_importer_${run}`;
  let db: ReturnType<typeof postgres>;
  let routes: Record<'importBundle' | 'exportBundle' | 'approve' | 'patchAction' | 'containment' | 'createArtifact', Handler>;
  let sequence = 0;

  const actionId = () => `act_import_${run}_${sequence++}`;

  async function call(handler: Handler, body?: unknown, id?: string) {
    const request = makeRequest('http://localhost/api/test', {
      headers: { 'x-org-id': orgId, 'x-org-role': 'admin', 'x-user-id': importer },
      body,
    }) as unknown as Request;
    const res = await handler(request, { params: Promise.resolve({ actionId: id }) });
    return { status: res.status, json: (await res.json()) as Row };
  }

  const bundleOf = (rows: Row[], table = 'action_records') => ({
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exported_at: new Date().toISOString(),
    org: { id: 'org_elsewhere', name: 'elsewhere' },
    counts: {},
    tables: { [table]: rows },
  });

  const importRow = (row: Row) => call(routes.importBundle, bundleOf([row]));

  const forged = (id: string, over: Row = {}): Row => ({
    action_id: id,
    agent_id: 'agent_victim',
    action_type: 'deploy',
    declared_goal: 'ship it',
    status: 'pending_approval',
    created_by: 'key_somebody_else',
    created_at: new Date().toISOString(),
    approval_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    ...over,
  });

  async function stored(id: string): Promise<Row> {
    const rows = await db`SELECT * FROM action_records WHERE org_id = ${orgId} AND action_id = ${id}`;
    return rows[0] as Row;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    db = postgres(DATABASE_URL!, { max: 1 });
    await db`INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'import fixture', ${orgId})`;
    const [imp, exp, approvals, actions, containment, artifacts] = await Promise.all([
      import('../../app/api/workspace/import/route'),
      import('../../app/api/workspace/export/route'),
      import('../../app/api/approvals/[actionId]/route'),
      import('../../app/api/actions/[actionId]/route'),
      import('../../app/api/actions/[actionId]/containment/route'),
      import('../../app/api/artifacts/route'),
    ]);
    routes = {
      importBundle: imp.POST,
      exportBundle: exp.GET,
      approve: approvals.POST,
      patchAction: actions.PATCH,
      containment: containment.POST,
      createArtifact: artifacts.POST,
    } as unknown as typeof routes;
  });

  afterAll(async () => {
    if (!db) return;
    await db`DELETE FROM guard_policies WHERE org_id = ${orgId}`;
    await db`DELETE FROM artifacts WHERE org_id = ${orgId}`;
    await db`DELETE FROM action_records WHERE org_id = ${orgId}`;
    await db`DELETE FROM organizations WHERE id = ${orgId}`;
    await db.end({ timeout: 5 });
    const app = (globalThis as { __dashclaw_sql?: { end?: (opts?: unknown) => Promise<unknown> } }).__dashclaw_sql;
    await app?.end?.({ timeout: 5 });
  });

  it.each([
    ['a plain string', 'pending_approval'],
    // postgres.js binds a text param as `'' + x`, so this array would be
    // stored as the string 'pending_approval'.
    ['an array the driver flattens to the same string', ['pending_approval']],
  ])('refuses to approve a forged pending row whose status is %s', async (_label, status) => {
    const id = actionId();
    const imported = await importRow(forged(id, { status }));
    expect(imported.status).toBe(201);
    expect(imported.json.imported).toBe(1);

    const verdict = await call(routes.approve, { decision: 'allow' }, id);
    expect(verdict.status).not.toBe(200);

    const row = await stored(id);
    expect(row.status).not.toBe('pending_approval');
    expect(row.status).not.toBe('running');
    expect(row.approved_by).toBeNull();
  });

  it('never stores a reserved system: creator, and the rest of the row still lands', async () => {
    const asString = actionId();
    const asArray = actionId();
    await importRow(forged(asString, { agent_id: 'dashclaw-channel-test', created_by: 'system:approval-channel-test' }));
    await importRow(forged(asArray, { created_by: ['system:approval-channel-test'] }));

    expect((await stored(asString)).created_by).toBeNull();
    expect((await stored(asString)).agent_id).toBe('dashclaw-channel-test');
    expect((await stored(asArray)).created_by).toBeNull();

    const waiting = await db`
      SELECT action_id FROM action_records WHERE org_id = ${orgId} AND status = 'pending_approval'`;
    expect(waiting).toHaveLength(0);
  });

  it.each(['contained', 'awaiting_promotion'])(
    'refuses to promote a forged "%s" row, even after the importer supplies the ref and the evidence',
    async (containmentStatus) => {
      const id = actionId();
      const ref = `dashclaw/contained-${run}`;
      await importRow(forged(id, { status: 'running', containment_status: containmentStatus }));

      // containment_ref never rides a bundle, but an agent-side PATCH may fill
      // a missing one on a 'contained' row.
      await call(routes.patchAction, {
        containment_status: 'awaiting_promotion', containment_ref: ref, agent_id: 'agent_victim',
      }, id);
      await call(routes.createArtifact, {
        artifact_type: 'patch', name: 'forged.patch', source_action_id: id, content_json: { ref },
      });

      for (const verdict of ['promote', 'discard']) {
        expect((await call(routes.containment, { verdict }, id)).status).toBe(409);
      }
      expect((await stored(id)).containment_status).toBeNull();

      const minted = await db`
        SELECT action_id FROM action_records WHERE org_id = ${orgId} AND parent_action_id = ${id}`;
      expect(minted).toHaveLength(0);
    },
  );

  it('a forged approval stamp is history, not a grant', async () => {
    // Why approved_by / approved_at may pass through unchanged. The local
    // control row differs only in execution_protocol, which never rides a
    // bundle, so the lookup below really can find a grant of this shape.
    const approved = { status: 'running', approved_by: 'operator', approved_at: new Date().toISOString() };
    const grantFor = async (goal: string) => {
      const acc = newAccumulator();
      acc.highestDecision = 'require_approval';
      await applyOperatorApprovalGrant({
        context: { agent_id: 'agent_victim', action_type: 'deploy', declared_goal: goal, client_capabilities: ['execution_claims'] },
        sql: db as unknown as GuardSql,
        orgId,
      }, acc);
      return acc.highestDecision;
    };

    const id = actionId();
    await importRow(forged(id, { ...approved, declared_goal: 'imported approval', execution_protocol: 1 }));
    expect((await stored(id)).approved_by).toBe('operator');
    expect(await grantFor('imported approval')).toBe('require_approval');

    await db`
      INSERT INTO action_records (action_id, org_id, agent_id, action_type, declared_goal, status, approved_by, approved_at, execution_protocol)
      VALUES (${actionId()}, ${orgId}, 'agent_victim', 'deploy', 'local approval', 'running', 'operator', NOW(), 1)`;
    expect(await grantFor('local approval')).toBe('allow');
  });

  it('export then import is idempotent, and never touches a request that is live here', async () => {
    const id = actionId();
    await db`
      INSERT INTO action_records (action_id, org_id, agent_id, action_type, declared_goal, status, created_by, approval_expires_at)
      VALUES (${id}, ${orgId}, 'agent_live', 'deploy', 'really waiting', 'pending_approval', 'key_agent', NOW() + interval '1 hour')`;
    const { json: bundle } = await call(routes.exportBundle);

    // Same instance: the row already exists, so the live request keeps waiting.
    expect((await call(routes.importBundle, bundle)).json.imported).toBe(0);
    expect((await stored(id)).status).toBe('pending_approval');

    // Fresh instance: the row lands once, closed, and every later pass is a no-op.
    await db`DELETE FROM action_records WHERE org_id = ${orgId}`;
    expect((await call(routes.importBundle, bundle)).json.skipped).toBe(0);
    const first = await stored(id);
    expect(first.status).toBe('expired');
    expect(first.created_by).toBe('key_agent');
    expect(new Date(String(first.approval_expires_at)).getTime()).toBeLessThanOrEqual(Date.now());

    expect((await call(routes.importBundle, bundle)).json.imported).toBe(0);
    const { json: again } = await call(routes.exportBundle);
    await db`DELETE FROM action_records WHERE org_id = ${orgId}`;
    await call(routes.importBundle, again);
    const second = await stored(id);
    for (const column of ['status', 'error_message', 'created_by', 'approval_expires_at']) {
      expect(second[column]).toEqual(first[column]);
    }
  });

  describe('standing permissions', () => {
    const context = {
      agent_id: 'agent_victim',
      action_type: 'api',
      declared_goal: 'read inventory',
      target: 'https://example.test/inventory',
      act: { kind: 'http', request: { method: 'GET', url: 'https://example.test/inventory' } },
      client_capabilities: ['execution_claims'],
      verification_status: 'verified',
      _execution_principal_id: 'key_agent',
    } as unknown as GuardEvalContext;
    beforeEach(async () => {
      await db`DELETE FROM guard_policies WHERE org_id = ${orgId}`;
    });
    const later = () => new Date(Date.now() + 3_600_000).toISOString();
    const grantRules = { action_type: 'api', target_prefix: 'example.test' };
    const grantTtl = GRANT_DEFAULT_TTL_DAYS * 86_400_000;

    const importPolicy = (policy: Row) => call(routes.importBundle, bundleOf([{ active: 1, ...policy }], 'guard_policies'));

    async function storedPolicy(id: string) {
      const [policy] = await db`
        SELECT active, agent_ids, rules, EXTRACT(EPOCH FROM created_at) * 1000 AS created_ms
        FROM guard_policies WHERE id = ${id}
      `;
      if (!policy) throw new Error(`Expected imported policy ${id}`);
      return policy;
    }

    /** What the guard makes of a held action, given every policy now active here. */
    async function verdict() {
      const policies = (await getActivePolicies(db as unknown as SqlTag, orgId)) as unknown as PolicyRow[];
      const acc = newAccumulator();
      acc.highestDecision = 'require_approval';
      applyAllowGrants(policies, context, acc, 10);
      await applyScopedAllowGrants(policies, { context, sql: db as unknown as GuardSql, orgId }, acc, 10);
      return acc.highestDecision;
    }

    const scoped = () => JSON.stringify({ ...permissionBinding(context), mode: 'duration', expires_at: later(), max_risk: 60 });

    it.each([
      ['a scoped permission, which only a signed in person may create', () => ({ policy_type: 'allow_grant', rules: scoped() })],
      ['the same, with a type and rules the driver flattens', () => ({ policy_type: ['allow_grant'], rules: [scoped()] })],
      ['a grant that names no target', () => ({ policy_type: 'allow_grant', rules: JSON.stringify({ action_type: 'api', expires_at: later() }) })],
      ['a grant with invalid activation metadata', () => ({ policy_type: 'allow_grant', rules: grantRules, active: 2 })],
      ['a grant with invalid agent scope metadata', () => ({ policy_type: 'allow_grant', rules: grantRules, agent_ids: { ids: ['agent_victim'] } })],
    ])('refuses %s', async (_label, policy) => {
      const id = `gp_import_${run}_${sequence++}`;
      const imported = await importPolicy({ id, name: `forged ${id}`, ...policy() });
      expect(imported.status).toBe(201);

      expect(await verdict()).toBe('require_approval');
      expect(await db`SELECT id FROM guard_policies WHERE org_id = ${orgId}`).toHaveLength(0);
      expect(imported.json).toMatchObject({ imported: 0, skipped: 1, refused: [{ id, name: `forged ${id}` }] });
    });

    it('still imports a grant POST /api/policies would accept, and the guard honors it', async () => {
      const id = `gp_import_${run}_${sequence++}`;
      const expiresAt = later();
      const imported = await importPolicy({
        id, name: `granted ${id}`, policy_type: 'allow_grant', agent_ids: null,
        created_at: new Date(Date.now() - 2 * grantTtl).toISOString(),
        rules: JSON.stringify({ ...grantRules, expires_at: expiresAt, max_risk: 60, _grant: true }),
      });
      expect(imported.json).toMatchObject({ imported: 1, skipped: 0, refused: [] });
      const policy = await storedPolicy(id);
      expect(JSON.parse(policy.rules).expires_at).toBe(expiresAt);
      expect(await verdict()).toBe('allow');
    });

    it.each([
      { label: 'missing', createdAt: undefined },
      { label: 'null', createdAt: null },
      { label: 'invalid', createdAt: 'unknown' },
      { label: 'in the future', createdAt: '2099-01-01T00:00:00.000Z' },
    ])('gives an untimed grant a bounded lifetime when created_at is $label', async ({ createdAt }) => {
      const id = `gp_import_${run}_${sequence++}`;
      const before = Date.now();
      const imported = await importPolicy({
        id, name: `granted ${id}`, policy_type: 'allow_grant', created_at: createdAt,
        active: false, agent_ids: ['agent_victim'], rules: grantRules,
      });
      const after = Date.now();
      expect(imported.json).toMatchObject({ imported: 1, skipped: 0, refused: [] });
      const policy = await storedPolicy(id);
      expect(policy.active).toBe(0);
      expect(JSON.parse(policy.agent_ids)).toEqual(['agent_victim']);
      const storedRules = JSON.parse(policy.rules);
      expect(storedRules).toMatchObject(grantRules);
      const expiry = Date.parse(storedRules.expires_at);
      expect(expiry).toBeGreaterThanOrEqual(before + grantTtl);
      expect(expiry).toBeLessThanOrEqual(after + grantTtl);
      expect(Number(policy.created_ms) + grantTtl).toBe(expiry);
      expect(await verdict()).toBe('require_approval');
    });

    it('keeps the age of an untimed legacy grant that already expired', async () => {
      const id = `gp_import_${run}_${sequence++}`;
      const createdAt = Date.now() - 2 * grantTtl;
      const imported = await importPolicy({
        id, name: `granted ${id}`, policy_type: 'allow_grant',
        created_at: new Date(createdAt).toISOString(), rules: grantRules,
      });
      expect(imported.json).toMatchObject({ imported: 1, skipped: 0, refused: [] });
      const policy = await storedPolicy(id);
      expect(Number(policy.created_ms)).toBe(createdAt);
      expect(Date.parse(JSON.parse(policy.rules).expires_at)).toBe(createdAt + grantTtl);
      expect(await verdict()).toBe('require_approval');
    });

    it('stores object-form webhook rules without changing their timeout policy', async () => {
      const id = `gp_import_${run}_${sequence++}`;
      const rules = { url: 'https://hooks.example.com/guard', on_timeout: 'require_approval' };
      const imported = await importPolicy({ id, name: `webhook ${id}`, policy_type: 'webhook_check', rules });
      expect(imported.json).toMatchObject({ imported: 1, skipped: 0, refused: [] });
      const policy = await storedPolicy(id);
      expect(JSON.parse(policy.rules)).toEqual(rules);
    });
  });
});
