import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sql: vi.fn(), source: vi.fn(), candidates: vi.fn(), create: vi.fn(), approve: vi.fn(), effects: vi.fn(),
  policies: vi.fn(), task: vi.fn(), audit: vi.fn(),
}));

vi.mock('next/server', async (original) => ({
  ...await original<typeof import('next/server')>(), after: (callback: () => unknown) => { void callback(); },
}));
vi.mock('@/lib/db.js', () => ({ getSql: () => mocks.sql }));
vi.mock('@/lib/audit.js', () => ({ logActivity: mocks.audit }));
vi.mock('@/lib/repositories/actions.repository.js', () => ({
  getActionForGrant: mocks.source, listPendingApprovalsForGrant: mocks.candidates, createApprovalGrant: mocks.create,
  approveWithScopedGrant: mocks.approve, isApprovalOverdue: () => false,
}));
vi.mock('@/lib/dashboard-approval-effects', () => ({ dispatchDashboardApprovalEffects: mocks.effects }));
vi.mock('@/lib/repositories/guardrails.repository.js', () => ({ getActivePolicies: mocks.policies, getGuardDecisionById: vi.fn() }));
vi.mock('@/lib/repositories/scoped-permissions.repository', () => ({ getActivePermissionTask: mocks.task }));

import { GET, POST } from '@/api/approvals/[actionId]/grant/route';
import { computeActContentHash } from '@/lib/act-content-hash';

const act = { kind: 'http', request: { method: 'GET', url: 'https://example.test/inventory' } };
const revision = '2026-12-29 16:00:00.012345+00';
const context = {
  act, action_type: 'api', agent_id: 'relay', _execution_principal_id: 'key_source', verification_status: 'verified',
  task_id: 'task-1', _permission_task_revision: revision,
};
const source = {
  action_id: 'act_source', status: 'pending_approval', decision: 'require_approval', risk_score: 40, action_type: 'api',
  created_by: 'key_source', agent_id: 'relay', act_content_hash: computeActContentHash(act), matched_policies: '[]', context: JSON.stringify(context),
};
const route = 'http://localhost/api/approvals/act_source/grant';
const params = { params: Promise.resolve({ actionId: 'act_source' }) };
const headers = { 'x-org-role': 'admin', 'x-org-id': 'org_1', 'x-user-id': 'human_1', 'x-auth-kind': 'session' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.source.mockResolvedValue(source);
  mocks.policies.mockResolvedValue([]);
  mocks.task.mockResolvedValue({ id: 'task-1', revision });
  mocks.candidates.mockResolvedValue({ rows: [], truncated: false });
  mocks.approve.mockResolvedValue({ action: { ...source, status: 'running' }, policy: { id: 'gp_scoped' } });
});

function post(mode: string, previewId?: string, override: Record<string, string> = {}) {
  return POST(new Request(route, { method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify({ mode, ttl_hours: 1, preview_id: previewId }) }), params);
}

async function getPreview(mode: string) {
  const response = await GET(new Request(`${route}?mode=${mode}&ttl_hours=1`, { headers }), params);
  expect(response.status).toBe(200);
  return response.json();
}

describe('explicit scoped permission endpoint', () => {
  it('uses the same exact binding for preview and creation, without releasing sibling approvals', async () => {
    mocks.candidates.mockResolvedValue({ rows: [
      { ...source, action_id: 'act_same' },
      { ...source, action_id: 'act_other_credential', created_by: 'key_other' },
      { ...source, action_id: 'act_ungrantable', matched_policies: ['gp_rail'] },
    ], truncated: false });
    mocks.policies.mockResolvedValue([{ id: 'gp_rail', name: 'Rail', policy_type: 'require_approval', rules: '{"ungrantable":true}' }]);

    const scope = await getPreview('task');
    expect(scope).toMatchObject({ mode: 'task', task_id: 'task-1', task_revision: revision, matching_count: 2,
      target: 'GET https://example.test/inventory', matched_ids: ['act_source', 'act_same'], nonmatching_count: 2, release_ids: [] });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.approve).not.toHaveBeenCalled();

    const created = await post('task', scope.preview_id);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ approved: true, release_ids: [] });
    expect(mocks.task).toHaveBeenCalledWith(mocks.sql, 'org_1', 'task-1', 'relay');
    const [sql, orgId, actionId, humanId, data] = mocks.approve.mock.calls[0]!;
    expect([sql, orgId, actionId, humanId]).toEqual([mocks.sql, 'org_1', 'act_source', 'human_1']);
    expect(JSON.parse(data.rules)).toMatchObject({ mode: 'task', principal_id: 'key_source', agent_id: 'relay',
      act_content_hash: source.act_content_hash, task: { id: 'task-1', revision } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'human_1', action: 'policy.grant_created' }), mocks.sql);
    expect(mocks.effects).toHaveBeenCalledExactlyOnceWith(mocks.sql, expect.objectContaining({
      decision: 'allow', actionId: 'act_source', permissionId: 'gp_scoped',
    }));
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // The guard would not honour such a permission, so it is never offered or written.
  it.each([
    ['a Short List rule', { matched_policies: ['gp_line'] }, { short_list: true, action: 'require_approval' }, 403],
    ['an ungrantable rule', { matched_policies: ['gp_line'] }, { ungrantable: true }, 403],
    ['a Short List rule that only warns', { matched_policies: ['gp_line'] }, { short_list: true, action: 'warn' }, 200],
    ['an act the guard read as a stop', { flags: ['effect_stop', 'effect_secret_send'] }, {}, 403],
    ['a protected target', { flags: ['protected_target'] }, {}, 403],
  ])('answers for %s as the guard does', async (_why, held, rules, status) => {
    const { flags, ...row } = held as { flags?: string[]; matched_policies?: string[] };
    mocks.source.mockResolvedValue({ ...source, ...row, context: JSON.stringify({ ...context, evidence_flags: flags }) });
    mocks.policies.mockResolvedValue([{ id: 'gp_line', name: 'Line', policy_type: 'risk_threshold', rules: JSON.stringify(rules) }]);
    const preview = await GET(new Request(`${route}?mode=duration&ttl_hours=1`, { headers }), params);
    expect(preview.status).toBe(status);
    if (status === 200) return;
    expect(await preview.json()).toMatchObject({ code: 'GRANT_REFUSED_BY_POLICY' });
    expect((await post('duration')).status).toBe(403);
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('does not count a sibling whose hold the permission would leave standing', async () => {
    mocks.candidates.mockResolvedValue({ rows: [
      { ...source, action_id: 'act_same' },
      { ...source, action_id: 'act_listed', matched_policies: ['gp_line'] },
      { ...source, action_id: 'act_stop', context: JSON.stringify({ ...context, evidence_flags: ['effect_stop'] }) },
    ], truncated: false });
    mocks.policies.mockResolvedValue([{ id: 'gp_line', name: 'Line', policy_type: 'risk_threshold', rules: '{"short_list":true}' }]);
    expect(await getPreview('duration')).toMatchObject({ matched_ids: ['act_source', 'act_same'], nonmatching_count: 2 });
  });

  it('rejects a task reassigned since the guarded invocation', async () => {
    mocks.task.mockResolvedValue({ id: 'task-1', revision: 'new revision' });
    expect(await (await post('task')).json()).toMatchObject({ code: 'GRANT_TASK_UNVERIFIED' });
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('requires a server-stamped task assignment even when the caller names a real task', async () => {
    mocks.source.mockResolvedValue({ ...source, context: JSON.stringify({ ...context, _permission_task_revision: undefined }) });
    expect((await post('task')).status).toBe(409);
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('rejects a source whose persisted credential or act differs from the guard receipt', async () => {
    mocks.source.mockResolvedValue({ ...source, created_by: 'key_other' });
    expect(await (await post('duration')).json()).toMatchObject({ code: 'GRANT_SCOPE_UNVERIFIED' });
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('requires human session authentication for a scoped grant', async () => {
    expect((await post('duration', undefined, { 'x-auth-kind': 'api-key' })).status).toBe(403);
    expect(mocks.source).not.toHaveBeenCalled();
  });

  it.each(['{"mode":', '{"mode":null}', '{"mode":"duration"}'])(
    'does not fall back to legacy on malformed or conflicting explicit scope %s', async (body) => {
      const res = await POST(new Request(`${route}?mode=task`, { method: 'POST', headers, body }), params);
      expect(res.status).toBe(400);
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.approve).not.toHaveBeenCalled();
    },
  );

  it('requires a new preview if the recorded resource changes before confirmation', async () => {
    const preview = await getPreview('duration');
    const otherAct = { ...act, request: { ...act.request, url: 'https://example.test/other' } };
    mocks.source.mockResolvedValue({ ...source, act_content_hash: computeActContentHash(otherAct),
      context: JSON.stringify({ ...context, act: otherAct }) });
    const response = await post('duration', preview.preview_id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'GRANT_PREVIEW_CHANGED' });
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('returns a conflict without approval or grant effects when denial wins the database race', async () => {
    const preview = await getPreview('task');
    mocks.approve.mockResolvedValueOnce(null);
    const response = await post('task', preview.preview_id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'GRANT_SOURCE_CHANGED' });
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.effects).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
