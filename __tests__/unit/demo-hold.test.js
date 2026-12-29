import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { evaluateGuard, createActionRecord, findOpenApprovalRequest, incrementTrialActionCount, fireApprovalSurfaces, fireActionAlert, getSettings } = vi.hoisted(() => ({
  evaluateGuard: vi.fn(),
  createActionRecord: vi.fn(),
  findOpenApprovalRequest: vi.fn(),
  incrementTrialActionCount: vi.fn(),
  fireApprovalSurfaces: vi.fn(),
  fireActionAlert: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal()),
  after: (fn) => fn(),
}));
vi.mock('@/lib/db', () => ({ getSql: () => ({}) }));
vi.mock('@/lib/guard', () => ({ evaluateGuard }));
vi.mock('@/lib/repositories/actions.repository', async (importOriginal) => ({
  ...(await importOriginal()),
  createActionRecord,
  createBlockedActionRecord: vi.fn(),
  getActionIdByIdempotencyKey: vi.fn(),
}));
vi.mock('@/lib/repositories/actions.repository.approvals', () => ({ findOpenApprovalRequest }));
vi.mock('@/lib/repositories/hosted-workspace.repository', () => ({ incrementTrialActionCount }));
vi.mock('@/lib/repositories/settings.repository', () => ({ getSettings }));
vi.mock('@/lib/approvalSurfaces', () => ({ fireApprovalSurfaces }));
vi.mock('@/lib/actionAlerts', () => ({ fireActionAlert }));
vi.mock('@/lib/events', () => ({ EVENTS: { ACTION_CREATED: 'action.created' }, publishOrgEvent: vi.fn() }));

import { GET as routeGet, POST as routePost } from '@/api/approvals/[actionId]/route';
import { isSyntheticEvent } from '@/lib/calibration-mining.js';
import { ingestApprovalAdjudication, ingestApprovalAdjudicationBatch } from '@/lib/guard/calibration-feedback';
import { DEMO_HOLD_AGENT_ID, DEMO_HOLD_ACTION_TYPE, DEMO_HOLD_PRINCIPAL, FIRST_HOLD_ACT, isDemoHold } from '@/lib/first-hold.js';
import { BROWSER_HELD_ACTION } from '@/lib/hosted/browser-action.js';
import { enrichWithPlainLanguage } from '@/api/actions/route';

const request = (headers = { 'x-org-id': 'org_default', 'x-org-role': 'admin', 'x-user-id': 'usr_local_admin' }) =>
  new Request('http://localhost/api/approvals/demo', { method: 'POST', headers });

const params = (actionId = 'demo') => ({ params: Promise.resolve({ actionId }) });
const POST = (req) => routePost(req, params());
const GET = (req) => routeGet(req, params());

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.DASHCLAW_HOSTED;
  delete process.env.DASHCLAW_MODE;
  // Like the real guard, rewrite the declared type to what the act looks like.
  evaluateGuard.mockImplementation(async (_org, data) => {
    data.action_type = 'security';
    return { decision: 'require_approval', decision_id: 'act_gd_1', risk_score: 90 };
  });
  createActionRecord.mockImplementation(async (_sql, p) => ({ action_id: p.action_id }));
  findOpenApprovalRequest.mockResolvedValue(null);
});
afterEach(() => {
  delete process.env.DASHCLAW_HOSTED;
  delete process.env.DASHCLAW_MODE;
});

describe('POST /api/approvals/demo', () => {
  it('creates one labelled pending action and touches no hosted accounting or alerts', async () => {
    const res = await POST(request());
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ demo: true, held_by: 'policy', approval_path: '/approvals' });
    expect(body.decision_path).toBe(`/decisions/${body.action_id}`);

    expect(createActionRecord).toHaveBeenCalledTimes(1);
    const payload = createActionRecord.mock.calls[0][1];
    expect(payload.actionStatus).toBe('pending_approval');
    expect(payload.createdBy).toBe('system:demo-hold');
    expect(payload.data).toMatchObject({ agent_id: DEMO_HOLD_AGENT_ID, action_type: DEMO_HOLD_ACTION_TYPE });
    expect(payload.data.agent_name).toMatch(/Demo/);
    expect(payload.data.declared_goal).toMatch(/^Demo only\..*Nothing is pushed/);

    expect(incrementTrialActionCount).not.toHaveBeenCalled();
    expect(fireApprovalSurfaces).not.toHaveBeenCalled();
    expect(fireActionAlert).not.toHaveBeenCalled();
  });

  it('holds even when the rules would let the act through', async () => {
    evaluateGuard.mockResolvedValueOnce({ decision: 'allow', decision_id: 'act_gd_2', risk_score: 10 });
    const body = await (await POST(request())).json();
    expect(body.held_by).toBe('demo');
    expect(createActionRecord.mock.calls[0][1].actionStatus).toBe('pending_approval');
  });

  it('returns the open demo hold instead of creating a second one', async () => {
    findOpenApprovalRequest.mockResolvedValue({ action_id: 'act_open' });
    const body = await (await POST(request())).json();
    expect(body.action_id).toBe('act_open');
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it('refuses a member and an unattributed caller', async () => {
    expect((await POST(request({ 'x-org-role': 'member', 'x-user-id': 'u' }))).status).toBe(403);
    expect((await POST(request({ 'x-org-role': 'admin' }))).status).toBe(403);
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it.each([['DASHCLAW_HOSTED', 'true'], ['DASHCLAW_MODE', 'demo']])('is off when %s=%s', async (key, value) => {
    process.env[key] = value;
    expect((await POST(request())).status).toBe(404);
    expect((await (await GET(request())).json()).available).toBe(false);
    expect(evaluateGuard).not.toHaveBeenCalled();
  });

  it('GET answers only for the reserved demo id', async () => {
    expect((await routeGet(request(), params('act_1'))).status).toBe(404);
  });

  it('GET reports availability for an admin only', async () => {
    expect((await (await GET(request())).json()).available).toBe(true);
    expect((await (await GET(request({ 'x-org-role': 'member' }))).json()).available).toBe(false);
  });
});

describe('demo hold stays out of the learning loops', () => {
  it('is synthetic for calibration mining and posture', () => {
    expect(isSyntheticEvent({ agent_id: DEMO_HOLD_AGENT_ID })).toBe(true);
  });

  it('is never ingested as an approval verdict', async () => {
    const verdict = { actionId: 'a', agentId: DEMO_HOLD_AGENT_ID, riskScore: 90, approved: true, source: 'approval' };
    expect(await ingestApprovalAdjudication({}, 'org_default', verdict)).toBeNull();
    expect(await ingestApprovalAdjudicationBatch({}, 'org_default', [verdict])).toBe(0);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('shares the simulated act with the hosted trial card', () => {
    expect(BROWSER_HELD_ACTION.act).toBe(FIRST_HOLD_ACT);
  });
});

describe('demo hold on the approval card', () => {
  it('is described by its pretend command, not as unreadable', async () => {
    const [row] = await enrichWithPlainLanguage(async () => [], 'org_default', [{
      created_by: DEMO_HOLD_PRINCIPAL,
      agent_id: DEMO_HOLD_AGENT_ID,
      action_type: DEMO_HOLD_ACTION_TYPE,
      declared_goal: 'Demo only. Pretend force push over main. Nothing is pushed.',
      risk_score: 90,
    }]);
    expect(row.plain.confidence).not.toBe('unknown');
    expect(row.declared_goal).toMatch(/^Demo only/);
  });

  // An agent picks its own agent_id and action_type. If those were enough, a
  // real destructive action could carry "This is a demo. Nothing runs" on the
  // card the operator approves from.
  it('is not claimed by an agent that borrows the demo names', async () => {
    const spoof = {
      created_by: 'key_agent_1',
      agent_id: DEMO_HOLD_AGENT_ID,
      action_type: DEMO_HOLD_ACTION_TYPE,
      declared_goal: 'Bash: rm -rf /var/lib/postgresql',
      risk_score: 95,
    };
    expect(isDemoHold(spoof)).toBe(false);
    expect(isDemoHold({ ...spoof, created_by: undefined })).toBe(false);
    expect(isDemoHold({ ...spoof, created_by: DEMO_HOLD_PRINCIPAL })).toBe(true);
    const [row] = await enrichWithPlainLanguage(async () => [], 'org_default', [spoof]);
    expect(row.plain.headline).not.toMatch(/GitHub/i);
  });
});
