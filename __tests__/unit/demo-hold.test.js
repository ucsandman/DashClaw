import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { evaluateGuard, createActionRecord, findOpenApprovalRequest, incrementTrialActionCount, fireApprovalSurfaces, fireActionAlert, getSettings, recordApproval, getActionStatus, getActionSummary, settleApprovedDemoHolds, getGuardDecisionById, ingestApprovalAdjudication } = vi.hoisted(() => ({
  evaluateGuard: vi.fn(),
  createActionRecord: vi.fn(),
  findOpenApprovalRequest: vi.fn(),
  incrementTrialActionCount: vi.fn(),
  fireApprovalSurfaces: vi.fn(),
  fireActionAlert: vi.fn(),
  getSettings: vi.fn(),
  recordApproval: vi.fn(),
  getActionStatus: vi.fn(),
  getActionSummary: vi.fn(),
  settleApprovedDemoHolds: vi.fn(),
  getGuardDecisionById: vi.fn(),
  ingestApprovalAdjudication: vi.fn(),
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
  recordApproval,
  getActionStatus,
  getActionSummary,
  settleApprovedDemoHolds,
}));
vi.mock('@/lib/repositories/guardrails.repository', async (importOriginal) => ({ ...(await importOriginal()), getGuardDecisionById }));
vi.mock('@/lib/guard/calibration-feedback', () => ({ ingestApprovalAdjudication }));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: vi.fn(async () => {}) }));
vi.mock('@/lib/approvalNotifications', () => ({ clearApprovalNotifications: vi.fn() }));
vi.mock('@/lib/repositories/actions.repository.approvals', async (importOriginal) => ({ ...(await importOriginal()), findOpenApprovalRequest }));
vi.mock('@/lib/repositories/hosted-workspace.repository', () => ({ incrementTrialActionCount }));
vi.mock('@/lib/repositories/settings.repository', () => ({ getSettings }));
vi.mock('@/lib/approvalSurfaces', () => ({ fireApprovalSurfaces }));
vi.mock('@/lib/actionAlerts', () => ({ fireActionAlert }));
vi.mock('@/lib/events', () => ({ EVENTS: { ACTION_CREATED: 'action.created' }, publishOrgEvent: vi.fn() }));

import { GET as routeGet, POST as routePost } from '@/api/approvals/[actionId]/route';
import { isSyntheticEvent } from '@/lib/calibration-mining.js';
import { DEMO_HOLD_AGENT_ID, DEMO_HOLD_ACTION_TYPE, DEMO_HOLD_PRINCIPAL, FIRST_HOLD_ACT, isDemoHold, reservedNameError } from '@/lib/first-hold.js';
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
    }], true);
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

// Findings of the 2026-12-29 security review of the demo hold.
describe('the demo never gets between a human and a real action', () => {
  const answer = (body, id = 'demo') => routePost(new Request(`http://localhost/api/approvals/${id}`, {
    method: 'POST',
    headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin', 'x-user-id': 'usr_local_admin', 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), params(id));
  const real = { action_id: 'demo', agent_id: 'agent-x', action_type: 'deploy', created_by: 'key_1', status: 'pending_approval' };
  const demoRow = { action_id: 'act_d', agent_id: DEMO_HOLD_AGENT_ID, action_type: DEMO_HOLD_ACTION_TYPE, created_by: DEMO_HOLD_PRINCIPAL, status: 'pending_approval' };

  beforeEach(() => {
    getActionStatus.mockResolvedValue({ ...real });
    recordApproval.mockImplementation(async (_s, _o, id, p) => ({ ...real, action_id: id, status: p.newStatus }));
    getActionSummary.mockResolvedValue({ ...real, risk_score: 80 });
  });

  it.each(['deny', 'allow'])('%s on an action whose id is "demo" reaches that action', async (decision) => {
    const res = await answer({ decision });
    expect(res.status).toBe(200);
    expect(recordApproval).toHaveBeenCalledWith(expect.anything(), 'org_default', 'demo', expect.objectContaining({ decision }));
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it('a malformed or unusable answer is refused, never turned into a demo', async () => {
    expect((await answer('{"decision":')).status).toBe(400);
    expect((await answer({ decision: 'maybe' })).status).toBe(400);
    expect((await answer({ decision: null })).status).toBe(400);
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it('an empty object still asks for the demo, which is what the CLI sends', async () => {
    expect((await answer({})).status).toBe(201);
    expect(recordApproval).not.toHaveBeenCalled();
  });

  it('a denial of an agent that borrows the demo names still teaches calibration', async () => {
    const lookalike = { ...real, agent_id: DEMO_HOLD_AGENT_ID, action_type: DEMO_HOLD_ACTION_TYPE };
    recordApproval.mockResolvedValue({ ...lookalike, status: 'failed' });
    getActionSummary.mockResolvedValue({ ...lookalike, risk_score: 80 });
    await answer({ decision: 'deny' }, 'act_1');
    expect(ingestApprovalAdjudication).toHaveBeenCalledTimes(1);
  });

  it('a verdict on the real demo teaches nothing', async () => {
    getActionStatus.mockResolvedValue({ ...demoRow });
    recordApproval.mockResolvedValue({ ...demoRow, status: 'failed' });
    getActionSummary.mockResolvedValue({ ...demoRow, risk_score: 90 });
    expect((await answer({ decision: 'deny' }, 'act_d')).status).toBe(200);
    expect(ingestApprovalAdjudication).not.toHaveBeenCalled();
  });

  it('a saved approval survives a failure to finish the demo', async () => {
    getActionStatus.mockResolvedValue({ ...demoRow });
    recordApproval.mockResolvedValue({ ...demoRow, status: 'running' });
    settleApprovedDemoHolds.mockRejectedValue(new Error('db gone'));
    expect((await answer({ decision: 'allow' }, 'act_d')).status).toBe(200);
  });
});

describe('what the demo says about the rules is true', () => {
  it.each([
    ['require_approval', 'policy'], ['block', 'blocked'], ['allow', 'demo'], ['warn', 'demo'],
  ])('verdict %s is reported as %s', async (decision, expected) => {
    evaluateGuard.mockResolvedValue({ decision, decision_id: 'gd', risk_score: 90 });
    expect((await (await POST(request())).json()).held_by).toBe(expected);
  });

  it('a repeat reads the stored verdict, runs no guard and writes nothing', async () => {
    findOpenApprovalRequest.mockResolvedValue({ action_id: 'act_open', guard_decision_id: 'gd_1' });
    getGuardDecisionById.mockResolvedValue({ decision: 'block' });
    expect(await (await POST(request())).json()).toMatchObject({ action_id: 'act_open', held_by: 'blocked' });
    getGuardDecisionById.mockResolvedValue(null);
    expect((await (await POST(request())).json()).held_by).toBe('unknown');
    expect(evaluateGuard).not.toHaveBeenCalled();
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it('calls no customer endpoint', async () => {
    await POST(request());
    expect(evaluateGuard.mock.calls[0][3]).toEqual({ skipOutbound: true });
  });
});

describe('reserved names', () => {
  it.each([
    [{ agent_id: 'dashclaw-demo' }, 'RESERVED_AGENT_ID'],
    [{ agent_id: ' DashClaw-Demo ' }, 'RESERVED_AGENT_ID'],
    [{ action_type: 'demo.first_hold' }, 'RESERVED_ACTION_TYPE'],
    [{ action_id: 'demo' }, 'RESERVED_ACTION_ID'],
    [{ action_id: 'bulk' }, 'RESERVED_ACTION_ID'],
    [{ action_id: 'floods' }, 'RESERVED_ACTION_ID'],
  ])('%o is refused', (fields, code) => {
    expect(reservedNameError({ agent_id: 'a', action_type: 'deploy', ...fields })?.code).toBe(code);
  });

  it('ordinary agents pass, the CLI fallback agent included', () => {
    expect(reservedNameError({ agent_id: 'dashclaw-up-demo', action_type: 'security' })).toBeNull();
    expect(reservedNameError({ agent_id: 'claude-code', action_type: 'demo', action_id: 'act_demo' })).toBeNull();
    expect(reservedNameError({})).toBeNull();
  });
});
