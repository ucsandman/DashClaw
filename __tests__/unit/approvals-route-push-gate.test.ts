/**
 * POST /api/approvals/[actionId] with via: 'push': a button on a phone
 * notification answers only what the phone channel may answer right now. The
 * real gate runs. Only the repositories are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  guard: null as Record<string, unknown> | null,
  settings: {} as Record<string, string>,
  failSettings: false,
  record: vi.fn(),
  audit: vi.fn(),
  after: [] as Array<() => unknown>,
  getSettings: vi.fn(),
}));

vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: (work: () => unknown) => { h.after.push(work); } }));
vi.mock('@/lib/audit', () => ({ logActivity: h.audit }));
vi.mock('@/lib/db', () => ({ getSql: () => () => { throw new Error('unexpected direct SQL'); } }));
vi.mock('@/lib/repositories/actions.repository', async (original) => ({
  ...(await original<typeof import('@/lib/repositories/actions.repository')>()),
  getActionStatus: vi.fn(async () => h.action && { ...h.action }),
  getActionRecord: vi.fn(async () => h.action && { ...h.action }),
  getActionSummary: vi.fn(async () => null),
  expireOverdueApproval: vi.fn(async () => h.action && { ...h.action, status: 'expired' }),
  recordApproval: h.record,
}));
vi.mock('@/lib/repositories/settings.repository', () => ({ getSettings: h.getSettings, upsertSetting: vi.fn() }));
vi.mock('@/lib/repositories/guardrails.repository', () => ({ getGuardDecisionById: vi.fn(async () => h.guard) }));
vi.mock('@/lib/repositories/orgsTeam.repository', () => ({ getTeamOrgAndMembers: vi.fn(async () => ({ org: null, members: [] })) }));
vi.mock('@/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: vi.fn(async () => {}) }));

import { POST } from '@/api/approvals/[actionId]/route';
import { computeActContentHash } from '@/lib/act-content-hash';
import { ANSWER_ANY_KEYS, answerAnyKey } from '@/lib/approval-channels/policy-settings';
import { REMOTE_APPROVAL_ROUTING_KEY } from '@/lib/remoteApprovalRouting';

const ACTION = 'act_push_0001';
const answer = async (body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
  const res = await POST(new Request(`https://dash.test/api/approvals/${ACTION}`, {
    method: 'POST',
    headers: { 'x-org-id': 'org_1', 'x-org-role': 'admin', 'x-user-id': 'usr_ann', 'x-auth-kind': 'session', ...headers },
    body: JSON.stringify({ decision: 'allow', ...body }),
  }), { params: Promise.resolve({ actionId: ACTION }) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
const fromPhone = (body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => answer({ via: 'push', ...body }, headers);
const REVIEW = { status: 403, body: { code: 'REVIEW_REQUIRED', error: 'Open this request in DashClaw to review and answer it.' } };

/** The one kind of request a strict channel answers. */
function eligible(over: Record<string, unknown> = {}) {
  const act = { kind: 'shell', command: 'ls' };
  h.action = {
    action_id: ACTION, status: 'pending_approval', agent_id: 'codex', action_type: 'review', declared_goal: 'Bash: ls',
    risk_score: 10, reversible: 1, act_content_hash: computeActContentHash(act), guard_decision_id: 'gd_1',
    approval_expires_at: new Date(Date.now() + 600_000).toISOString(), created_by: 'key_agent', ...over,
  };
  h.guard = { id: 'gd_1', decision: 'require_approval', agent_id: 'codex', context: { act } };
}
const risky = (over: Record<string, unknown> = {}) => eligible({ risk_score: 90, action_type: 'deploy', declared_goal: 'Ship it', ...over });
const route = (destination: string) => { h.settings[REMOTE_APPROVAL_ROUTING_KEY] = JSON.stringify([{ destination }]); };

beforeEach(() => {
  h.settings = {};
  h.failSettings = false;
  h.after = [];
  h.audit.mockReset();
  h.record.mockReset().mockImplementation(async (_sql, _org, actionId, data) => ({ action_id: actionId, status: data.newStatus }));
  h.getSettings.mockReset().mockImplementation(async () => {
    if (h.failSettings) throw new Error('settings are down');
    return Object.entries(h.settings).map(([key, value]) => ({ key, value, encrypted: false }));
  });
  for (const key of [...ANSWER_ANY_KEYS, REMOTE_APPROVAL_ROUTING_KEY]) vi.stubEnv(key, undefined);
  vi.stubEnv('NEXTAUTH_URL', 'https://dash.test');
  vi.stubEnv('DASHCLAW_APPROVAL_CHANNEL_ORG_ID', undefined);
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  eligible();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('strict, the default', () => {
  it.each([['allow', 'running'], ['deny', 'failed']])('%s on an eligible request lands as the signed in admin', async (decision, newStatus) => {
    expect((await fromPhone({ decision })).status).toBe(200);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith(expect.anything(), 'org_1', ACTION, expect.objectContaining({ decision, newStatus, userId: 'usr_ann' }));
  });

  it.each(['allow', 'deny'])('%s on any other request is refused and records nothing', async (decision) => {
    risky();
    expect(await fromPhone({ decision })).toEqual(REVIEW);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('is refused when nobody is recorded as the creator', async () => {
    eligible({ created_by: null });
    expect(await fromPhone()).toEqual(REVIEW);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('the same request is still answered from the dashboard, which asks the gate nothing', async () => {
    risky();
    expect((await answer()).status).toBe(200);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.getSettings).not.toHaveBeenCalled();
  });

  it('an environment variable does not switch it on', async () => {
    vi.stubEnv('DASHCLAW_APPROVAL_CHANNEL_ORG_ID', 'org_1');
    vi.stubEnv(answerAnyKey('push'), 'true');
    risky();
    expect(await fromPhone()).toEqual(REVIEW);
  });
});

describe('with "answer any request" on for the phone', () => {
  beforeEach(() => { h.settings[answerAnyKey('push')] = 'true'; });

  it('any request is answered, until it is switched off again', async () => {
    risky();
    expect((await fromPhone()).status).toBe(200);
    h.record.mockClear();
    h.settings[answerAnyKey('push')] = 'false';
    expect(await fromPhone()).toEqual(REVIEW);
    expect(h.record).not.toHaveBeenCalled();
  });

  it('nobody answers their own request', async () => {
    risky({ created_by: 'usr_ann' });
    expect(await fromPhone()).toMatchObject({ status: 403, body: { code: 'SELF_APPROVAL_FORBIDDEN' } });
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each(['member', 'viewer', ''])('someone who is signed in as %j is refused, whatever their phone shows', async (role) => {
    expect((await fromPhone({}, { 'x-org-role': role })).status).toBe(403);
    expect(h.record).not.toHaveBeenCalled();
  });
});

it('the switch of another channel changes nothing here', async () => {
  for (const key of ANSWER_ANY_KEYS) if (key !== answerAnyKey('push')) h.settings[key] = 'true';
  risky();
  expect(await fromPhone()).toEqual(REVIEW);
});

describe('routing', () => {
  it.each(['dashboard', 'slack', 'both'])('rules that send the request to %s refuse a phone answer, switched on or not', async (destination) => {
    route(destination);
    expect(await fromPhone()).toEqual(REVIEW);
    h.settings[answerAnyKey('push')] = 'true';
    expect(await fromPhone()).toEqual(REVIEW);
    expect(h.record).not.toHaveBeenCalled();
    // The rules are about channels. The dashboard is always open.
    expect((await answer()).status).toBe(200);
  });

  it.each(['push', 'all'])('rules that send the request to %s leave it answerable', async (destination) => {
    route(destination);
    expect((await fromPhone()).status).toBe(200);
  });

  it('rules that cannot be read refuse it', async () => {
    h.settings[REMOTE_APPROVAL_ROUTING_KEY] = '[{"destination":';
    expect(await fromPhone()).toEqual(REVIEW);
    expect(h.record).not.toHaveBeenCalled();
  });
});

it('records nothing when the policy cannot be read', async () => {
  h.failSettings = true;
  expect((await fromPhone()).status).toBeGreaterThanOrEqual(500);
  expect(h.record).not.toHaveBeenCalled();
});

it('an expired request says so, and an answered one is not reopened', async () => {
  risky({ approval_expires_at: new Date(Date.now() - 1000).toISOString() });
  expect(await fromPhone()).toMatchObject({ status: 410, body: { code: 'APPROVAL_EXPIRED' } });
  eligible({ status: 'failed' });
  expect(await fromPhone()).toMatchObject({ status: 400, body: { current: 'failed' } });
  expect(h.record).not.toHaveBeenCalled();
});

it('the audit entry says when an answer came from a phone notification', async () => {
  expect((await fromPhone()).status).toBe(200);
  h.after[0]!();
  expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
    actorId: 'usr_ann', details: expect.objectContaining({ decision: 'allow', channel: 'push', channel_actor: 'push:usr_ann' }),
  }), expect.anything());

  h.after = [];
  expect((await answer()).status).toBe(200);
  h.after[0]!();
  expect(h.audit.mock.calls[1]![0].details).not.toHaveProperty('channel');
});
