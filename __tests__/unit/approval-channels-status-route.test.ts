import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Call = { text: string; values: unknown[] };

const h = vi.hoisted(() => ({
  calls: [] as Array<{ text: string; values: unknown[] }>,
  config: {} as Record<string, string>,
  latestTest: null as Record<string, unknown> | null,
  delivered: [] as string[],
  pushRows: [] as unknown[],
  members: [] as Array<Record<string, unknown>>,
  deferred: [] as Array<() => unknown>,
}));

// A recording sql tag: the real status repository and the real push
// repository run against it.
vi.mock('../../app/lib/db', () => ({
  getSql: () => async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    h.calls.push({ text, values });
    if (text.includes('FROM push_subscriptions')) return h.pushRows;
    if (text.includes('FROM users')) return h.members;
    if (text.includes('FROM approval_notifications')) return h.delivered.map((channel) => ({ channel }));
    if (text.includes('FROM action_records') && text.includes('created_by = ?')) {
      return h.latestTest ? [h.latestTest] : [];
    }
    return [];
  },
}));
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (work: () => unknown) => { h.deferred.push(work); },
}));
vi.mock('../../app/lib/approval-channels/config', async (original) => ({
  ...(await original<typeof import('../../app/lib/approval-channels/config')>()),
  loadChannelConfig: vi.fn(async () => h.config),
}));
// The real creation path (recordRunningAction) runs. Only its two ends are
// replaced: the insert, and the fan-out.
vi.mock('../../app/lib/repositories/actions.repository', async (original) => ({
  ...(await original<typeof import('../../app/lib/repositories/actions.repository')>()),
  createActionRecord: vi.fn(async (_sql: unknown, payload: Any) => ({
    ...payload.data,
    org_id: payload.orgId,
    action_id: payload.action_id,
    status: payload.actionStatus,
    created_by: payload.createdBy,
  })),
  expireOverdueApproval: vi.fn(async (_sql: unknown, _orgId: string, actionId: string) => ({
    action_id: actionId, status: 'expired',
  })),
  updateActionOutcome: vi.fn(async (_sql: unknown, _orgId: string, actionId: string) => ({
    action_id: actionId, status: 'completed',
  })),
}));
vi.mock('../../app/lib/approvalSurfaces', () => ({ fireApprovalSurfaces: vi.fn() }));
vi.mock('../../app/lib/approvalNotifications', () => ({ clearApprovalNotifications: vi.fn(async () => {}) }));
vi.mock('../../app/lib/actionAlerts', () => ({ fireActionAlert: vi.fn(async () => {}) }));
vi.mock('../../app/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('../../app/lib/events', async (original) => ({
  ...(await original<typeof import('../../app/lib/events')>()),
  publishOrgEvent: vi.fn(async () => {}),
}));

import { GET, POST } from '../../app/api/approval-channels/route';
import { buildApprovalContent } from '../../app/lib/approval-channels/message';
import { fireApprovalSurfaces } from '../../app/lib/approvalSurfaces';
import { clearApprovalNotifications } from '../../app/lib/approvalNotifications';
import { logActivity } from '../../app/lib/audit';
import {
  createActionRecord,
  expireOverdueApproval,
  updateActionOutcome,
} from '../../app/lib/repositories/actions.repository';

const ORDER = ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push', 'telegram', 'discord'];

// None of these may appear in a response, except the ids in APPROVER_KEYS: an
// admin links those people to DashClaw accounts, so the answer names them.
const FULL_CONFIG: Record<string, string> = {
  SLACK_BOT_TOKEN: 'xoxb-SECRET-slack-token',
  SLACK_SIGNING_SECRET: 'SECRET-slack-signing',
  SLACK_APPROVAL_CHANNEL_ID: 'C0SECRETCHAN',
  SLACK_APPROVER_USER_IDS: 'U0SECRETONE, U0SECRETTWO',
  TEAMS_APP_ID: 'SECRET-teams-app-id',
  TEAMS_APP_PASSWORD: 'SECRET-teams-password',
  TEAMS_TENANT_ID: 'SECRET-teams-tenant',
  TEAMS_APPROVER_AAD_IDS: 'SECRET-aad-one',
  RESEND_API_KEY: 're_SECRET_key',
  APPROVAL_EMAIL_TO: 'secret.approver@example.com',
  APPROVAL_EMAIL_FROM: 'DashClaw <secret.sender@example.com>',
  TWILIO_ACCOUNT_SID: 'ACSECRETsid',
  TWILIO_AUTH_TOKEN: 'SECRET-twilio-token',
  TWILIO_PHONE_NUMBER: '+15550001111',
  SMS_APPROVER_NUMBERS: '+15550002222',
  PAGERDUTY_ROUTING_KEY: 'SECRET-pd-routing',
  PAGERDUTY_WEBHOOK_SECRET: 'SECRET-pd-webhook',
  PAGERDUTY_APPROVER_USER_IDS: 'PSECRET1',
};
const SECRET_ENV: Record<string, string> = {
  NEXTAUTH_SECRET: 'SECRET-nextauth-signing-key',
  TELEGRAM_BOT_TOKEN: '111:SECRET-telegram-token',
  TELEGRAM_ADMIN_CHAT_ID: '987650001',
  TELEGRAM_WEBHOOK_SECRET: 'SECRET-telegram-webhook',
  DISCORD_BOT_TOKEN: 'SECRET-discord-token',
  DISCORD_APPROVER_USER_ID: '555000111222',
  DISCORD_PUBLIC_KEY: 'SECRETdiscordpublickey',
};
const APPROVER_KEYS = [
  'SLACK_APPROVER_USER_IDS', 'TEAMS_APPROVER_AAD_IDS', 'APPROVAL_EMAIL_TO', 'SMS_APPROVER_NUMBERS',
  'PAGERDUTY_APPROVER_USER_IDS', 'TELEGRAM_ADMIN_CHAT_ID', 'DISCORD_APPROVER_USER_ID',
];
const BOUND = { TELEGRAM_APPROVER_ORG_ID: 'org_default', DISCORD_APPROVER_ORG_ID: 'org_default' };
const CLEARED_ENV = [
  ...Object.keys(SECRET_ENV),
  'TELEGRAM_APPROVER_DASHCLAW_USER_ID', 'DISCORD_APPROVER_DASHCLAW_USER_ID',
  'DASHCLAW_LOCAL_ADMIN_PASSWORD', 'DASHCLAW_API_KEY_ORG',
  'TELEGRAM_APPROVER_ORG_ID', 'DISCORD_APPROVER_ORG_ID', 'DASHCLAW_ALERTS_TELEGRAM', 'DASHCLAW_ALERTS_DISCORD',
  'DASHCLAW_APPROVAL_CHANNEL_ORG_ID', 'DASHCLAW_CHANNEL_EMULATOR_URL', 'VERCEL_URL',
];

let savedEnv: NodeJS.ProcessEnv;

function request(method: 'GET' | 'POST', body?: unknown, headers: Record<string, string> = {}) {
  return new Request('https://dash.test/api/approval-channels', {
    method,
    headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin', 'x-user-id': 'usr_admin', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function channelsFor(headers: Record<string, string> = {}): Promise<Record<string, Any>> {
  const res = await GET(request('GET', undefined, headers));
  expect(res.status).toBe(200);
  const data = await res.json();
  return Object.fromEntries(data.channels.map((c: Any) => [c.id, c]));
}

const pendingTest = (over: Record<string, unknown> = {}) => ({
  action_id: 'act_prev',
  status: 'pending_approval',
  approval_expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
  created_at: new Date(Date.now() - 60_000).toISOString(),
  approved_by: null,
  ...over,
});

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const name of CLEARED_ENV) delete process.env[name];
  process.env.NEXTAUTH_URL = 'https://dash.example.com/';
  h.calls = [];
  h.config = {};
  h.latestTest = null;
  h.delivered = [];
  h.pushRows = [];
  h.members = [];
  h.deferred = [];
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.env = savedEnv;
  vi.restoreAllMocks();
});

describe('/api/approval-channels auth and role', () => {
  it.each([
    ['GET as a member', () => GET(request('GET', undefined, { 'x-org-role': 'member' }))],
    ['POST as a member', () => POST(request('POST', { action: 'test' }, { 'x-org-role': 'member' }))],
    ['GET with no role header', () => GET(new Request('https://dash.test/api/approval-channels'))],
    ['POST with no role header', () => POST(new Request('https://dash.test/api/approval-channels', {
      method: 'POST', body: JSON.stringify({ action: 'test' }),
    }))],
  ])('%s is refused before anything is read', async (_name, call) => {
    h.config = FULL_CONFIG;
    const res = await call();
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toMatch(/SLACK|missing|callback/i);
    expect(h.calls).toEqual([]);
    expect(createActionRecord).not.toHaveBeenCalled();
  });
});

describe('GET /api/approval-channels', () => {
  it('returns one entry per channel, in order, with the documented fields', async () => {
    const res = await GET(request('GET'));
    const data = await res.json();
    expect(data.channels.map((c: Any) => c.id)).toEqual(ORDER);
    expect(data.channels.map((c: Any) => c.label)).toEqual([
      'Slack', 'Microsoft Teams', 'Email', 'SMS', 'PagerDuty', 'Phone notification', 'Telegram', 'Discord',
    ]);
    for (const channel of data.channels) {
      const fields = Object.keys(channel).filter((k) => k !== 'subscribedDevices' && k !== 'devices').sort();
      expect(fields).toEqual([
        'answersAny', 'approvers', 'callbackUrl', 'canReceive', 'canSend', 'enabled', 'id', 'label', 'missing', 'notes',
      ]);
      // Strict, and nobody to answer, until an admin sets it up.
      expect(channel.answersAny).toBe(false);
      expect(channel.approvers).toEqual([]);
      expect(typeof channel.notes).toBe('string');
      expect(channel.notes).not.toMatch(/\u2014| - /);
    }
    expect(data.admins).toEqual([]);
    expect(data.test).toBeNull();
    expect(data.emulator).toBe(false);
  });

  it('reports an unconfigured org as nothing ready, with the missing setting names', async () => {
    const c = await channelsFor();
    expect(c.slack).toMatchObject({
      enabled: true, canSend: false, canReceive: false,
      missing: ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_APPROVAL_CHANNEL_ID', 'SLACK_APPROVER_USER_IDS'],
    });
    expect(c.teams.missing).toContain('TEAMS_CONVERSATION_REF');
    expect(c.sms.missing).toContain('SMS_APPROVER_NUMBERS');
    expect(c.pagerduty.missing).toEqual([
      'PAGERDUTY_ROUTING_KEY', 'PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS',
    ]);
    expect(c.email.canSend).toBe(false);
    expect(c.telegram).toMatchObject({ canSend: false, canReceive: false });
    expect(c.push).toMatchObject({ canSend: true, canReceive: true, missing: [], subscribedDevices: 0 });
  });

  it('uses each adapter readiness: ready, sends only, and switched off', async () => {
    process.env.NEXTAUTH_SECRET = SECRET_ENV.NEXTAUTH_SECRET;
    h.config = {
      ...FULL_CONFIG,
      // PagerDuty can page but has no way to verify a note coming back.
      PAGERDUTY_WEBHOOK_SECRET: '',
      PAGERDUTY_APPROVER_USER_IDS: '',
      DASHCLAW_APPROVALS_SMS: 'false',
    };
    h.pushRows = [{ id: 'psub_1' }, { id: 'psub_2' }];
    const c = await channelsFor();
    expect(c.slack).toMatchObject({ enabled: true, canSend: true, canReceive: true, missing: [] });
    expect(c.email).toMatchObject({ enabled: true, canSend: true, canReceive: true, missing: [] });
    expect(c.pagerduty).toMatchObject({
      enabled: true, canSend: true, canReceive: false,
      missing: ['PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS'],
    });
    expect(c.sms).toMatchObject({ enabled: false, canSend: true, canReceive: true });
    // Teams still waits for an approver to add the bot to their own chat.
    expect(c.teams).toMatchObject({ canSend: false, canReceive: true, missing: ['TEAMS_CONVERSATION_REF'] });
    expect(c.push.subscribedDevices).toBe(2);
  });

  it('lists each phone with whose it is and what it is, never how to reach it', async () => {
    const row = { org_id: 'org_default', endpoint: 'https://fcm.googleapis.com/SECRET', p256dh: 'SECRET', auth: 'SECRET', created_at: '2026-12-01T09:00:00Z' };
    h.pushRows = [
      { ...row, id: 'psub_1', user_id: 'usr_ann', user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
      { ...row, id: 'psub_2', user_id: 'usr_ann', user_agent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' },
      { ...row, id: 'psub_3', user_id: 'usr_ann', user_agent: null },
      // The shared password sign in is off, so its phone gets nothing and is not listed.
      { ...row, id: 'psub_4', user_id: 'usr_local_admin', user_agent: null },
    ];
    const { push } = await channelsFor();
    expect(push.devices).toEqual([
      { id: 'psub_1', adminId: 'usr_ann', device: 'iPhone', added_at: row.created_at },
      { id: 'psub_2', adminId: 'usr_ann', device: 'Android device', added_at: row.created_at },
      { id: 'psub_3', adminId: 'usr_ann', device: 'Unknown device', added_at: row.created_at },
    ]);
    expect(push.subscribedDevices).toBe(3);
  });

  it('never returns a setting value besides who the approvers are, only the names of what is missing', async () => {
    Object.assign(process.env, SECRET_ENV, BOUND);
    h.config = { ...FULL_CONFIG, VAPID_PRIVATE_KEY: 'SECRET-vapid-private', TEAMS_CONVERSATION_REF: '{"SECRET-aad-one":{"x":"SECRET-ref"}}' };
    h.pushRows = [{ id: 'psub_1', endpoint: 'https://fcm.googleapis.com/SECRET-endpoint', p256dh: 'SECRET-p256dh', auth: 'SECRET-auth' }];
    h.latestTest = pendingTest({ status: 'completed', approved_by: 'sms:+15550002222' });
    const res = await GET(request('GET'));
    const raw = await res.text();
    // No credential anywhere, the approver ids included.
    for (const [key, value] of Object.entries({ ...FULL_CONFIG, ...SECRET_ENV })) {
      if (!APPROVER_KEYS.includes(key)) expect(raw).not.toContain(value);
    }
    // The approver ids are in `approvers` and nowhere else.
    const data = JSON.parse(raw);
    const named = Object.fromEntries(data.channels.map((c: Any) => [c.id, c.approvers.map((a: Any) => a.id)]));
    expect(named).toEqual({
      slack: ['slack:U0SECRETONE', 'slack:U0SECRETTWO'],
      teams: ['teams:secret-aad-one'],
      email: ['email:secret.approver@example.com'],
      sms: ['sms:+15550002222'],
      pagerduty: ['pagerduty:PSECRET1'],
      push: [],
      telegram: ['telegram:987650001'],
      discord: ['discord:555000111222'],
    });
    for (const channel of data.channels) delete channel.approvers;
    const text = JSON.stringify(data);
    for (const value of [...Object.values(FULL_CONFIG), ...Object.values(SECRET_ENV)]) {
      expect(text).not.toContain(value);
    }
    expect(text).not.toMatch(/SECRET/i);
    // The approver's phone number is masked the way every channel shows it.
    expect(text).not.toContain('+15550002222');
    expect(data.test.answered_by).toBe('a phone ending 2222 (text message)');
  });

  it('builds absolute callback URLs with no ?org= for the default org', async () => {
    const c = await channelsFor();
    expect(c.slack.callbackUrl).toBe('https://dash.example.com/api/approval-channels/slack');
    expect(c.teams.callbackUrl).toBe('https://dash.example.com/api/approval-channels/teams');
    expect(c.sms.callbackUrl).toBe('https://dash.example.com/api/approval-channels/sms');
    expect(c.pagerduty.callbackUrl).toBe('https://dash.example.com/api/approval-channels/pagerduty');
    expect(c.email.callbackUrl).toBeNull();
    expect(c.push.callbackUrl).toBeNull();
    expect(c.telegram.callbackUrl).toBe('https://dash.example.com/api/telegram/webhook');
    expect(c.discord.callbackUrl).toBe('https://dash.example.com/api/discord/interactions');
  });

  it('appends ?org= for any other org, and still has none for email and push', async () => {
    const c = await channelsFor({ 'x-org-id': 'org_acme' });
    for (const id of ['slack', 'teams', 'sms', 'pagerduty']) {
      expect(c[id].callbackUrl).toBe(`https://dash.example.com/api/approval-channels/${id}?org=org_acme`);
    }
    expect(c.email.callbackUrl).toBeNull();
    expect(c.push.callbackUrl).toBeNull();
  });

  it('treats the configured channel org as the default one', async () => {
    process.env.DASHCLAW_APPROVAL_CHANNEL_ORG_ID = 'org_acme';
    expect((await channelsFor({ 'x-org-id': 'org_acme' })).slack.callbackUrl)
      .toBe('https://dash.example.com/api/approval-channels/slack');
    expect((await channelsFor()).slack.callbackUrl)
      .toBe('https://dash.example.com/api/approval-channels/slack?org=org_default');
  });

  it('derives Telegram and Discord from the environment their own code reads', async () => {
    Object.assign(process.env, SECRET_ENV, { TELEGRAM_APPROVER_ORG_ID: 'org_default' });
    const c = await channelsFor();
    expect(c.telegram).toMatchObject({ enabled: true, canSend: true, canReceive: true, missing: [] });
    // No org is named for Discord, so it neither sends nor takes an answer.
    expect(c.discord).toMatchObject({
      enabled: true, canSend: false, canReceive: false, missing: ['DISCORD_APPROVER_ORG_ID'],
    });

    process.env.DASHCLAW_ALERTS_TELEGRAM = 'false';
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    const again = await channelsFor();
    expect(again.telegram).toMatchObject({
      enabled: false, canSend: true, canReceive: false, missing: ['TELEGRAM_WEBHOOK_SECRET'],
    });
  });

  it('shows another org that Telegram cannot take its answers, without listing server variables', async () => {
    Object.assign(process.env, SECRET_ENV, { TELEGRAM_APPROVER_ORG_ID: 'org_default' });
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    const c = await channelsFor({ 'x-org-id': 'org_acme' });
    // The sender skips every org but the bound one, so nothing is delivered here either.
    expect(c.telegram).toMatchObject({ canSend: false, canReceive: false, missing: [], callbackUrl: null });
    expect(c.telegram.notes).toMatch(/not this one/);
  });

  it.each([
    ['TELEGRAM_ADMIN_CHAT_ID', '-100987650001', 'telegram'],
    ['TELEGRAM_ADMIN_CHAT_ID', '@a_public_channel', 'telegram'],
    ['DISCORD_APPROVER_USER_ID', 'someone#1234', 'discord'],
  ])('a group or a name in %s (%s) is not one approver, so nothing is sent', async (key, value, id) => {
    Object.assign(process.env, SECRET_ENV, BOUND, { [key]: value });
    expect((await channelsFor())[id]).toMatchObject({ canSend: false, approvers: [] });
  });

  it('says which DashClaw admin each approver is, and who they can be linked to', async () => {
    Object.assign(process.env, SECRET_ENV, BOUND, { TELEGRAM_APPROVER_DASHCLAW_USER_ID: 'usr_ann' });
    h.members = [
      { id: 'usr_ann', name: 'Ann', email: 'ann@example.com', role: 'admin' },
      { id: 'usr_bo', name: 'Bo', email: 'bo@example.com', role: 'member' },
      { id: 'usr_cy', name: null, email: 'cy@example.com', role: 'admin' },
    ];
    h.config = {
      ...FULL_CONFIG,
      APPROVAL_APPROVER_LINKS: JSON.stringify({ 'slack:U0SECRETONE': 'usr_ann', 'email:Secret.Approver@example.com': 'usr_cy' }),
    };
    const data = await (await GET(request('GET'))).json();
    expect(data.admins).toEqual([{ id: 'usr_ann', label: 'Ann' }, { id: 'usr_cy', label: 'cy@example.com' }]);
    const c = Object.fromEntries(data.channels.map((channel: Any) => [channel.id, channel.approvers]));
    expect(c.slack).toEqual([{ id: 'slack:U0SECRETONE', adminId: 'usr_ann' }, { id: 'slack:U0SECRETTWO', adminId: null }]);
    expect(c.email).toEqual([{ id: 'email:secret.approver@example.com', adminId: 'usr_cy' }]);
    expect(c.sms).toEqual([{ id: 'sms:+15550002222', adminId: null }]);
    expect(c.telegram).toEqual([{ id: 'telegram:987650001', adminId: 'usr_ann', linkedOnServer: true }]);
    expect(c.discord).toEqual([{ id: 'discord:555000111222', adminId: null, linkedOnServer: true }]);
  });

  it('links nobody when the stored links are not readable', async () => {
    h.config = { ...FULL_CONFIG, APPROVAL_APPROVER_LINKS: '{"slack:U0SECRETONE":' };
    expect((await channelsFor()).slack.approvers.every((a: Any) => a.adminId === null)).toBe(true);
  });

  it('reports the "answer any request" switch per channel, and only for exactly "true"', async () => {
    Object.assign(process.env, SECRET_ENV, BOUND);
    h.config = {
      ...FULL_CONFIG,
      DASHCLAW_APPROVALS_ANY_SLACK: 'true', DASHCLAW_APPROVALS_ANY_DISCORD: 'true',
      DASHCLAW_APPROVALS_ANY_SMS: 'false', DASHCLAW_APPROVALS_ANY_EMAIL: 'TRUE', DASHCLAW_APPROVALS_ANY_TEAMS: '1',
    };
    const c = await channelsFor();
    expect(ORDER.filter((id) => c[id].answersAny)).toEqual(['slack', 'discord']);
  });

  it('shows another org neither the server approver nor a switch for the server channels', async () => {
    Object.assign(process.env, SECRET_ENV, BOUND, { TELEGRAM_APPROVER_DASHCLAW_USER_ID: 'usr_ann' });
    h.config = { DASHCLAW_APPROVALS_ANY_TELEGRAM: 'true', DASHCLAW_APPROVALS_ANY_DISCORD: 'true' };
    const c = await channelsFor({ 'x-org-id': 'org_acme' });
    for (const id of ['telegram', 'discord']) expect(c[id]).toMatchObject({ answersAny: false, approvers: [] });
  });

  it('reports the last test approval and where it was delivered', async () => {
    h.latestTest = pendingTest();
    h.delivered = ['slack', 'email'];
    const data = await (await GET(request('GET'))).json();
    expect(data.test).toMatchObject({
      action_id: 'act_prev', state: 'pending', answered_by: null, delivered: ['slack', 'email'],
    });
    expect(updateActionOutcome).not.toHaveBeenCalled();
    expect(expireOverdueApproval).not.toHaveBeenCalled();
  });

  it('closes an approved test as completed, because nothing will ever run it', async () => {
    h.latestTest = pendingTest({ status: 'running', approved_by: 'slack:U0APPROVER' });
    const data = await (await GET(request('GET'))).json();
    expect(updateActionOutcome).toHaveBeenCalledTimes(1);
    const [, orgId, actionId, outcome, options] = vi.mocked(updateActionOutcome).mock.calls[0]!;
    expect([orgId, actionId]).toEqual(['org_default', 'act_prev']);
    expect(outcome).toMatchObject({ status: 'completed' });
    expect(String(outcome.output_summary)).toMatch(/nothing was executed/);
    expect(options).toMatchObject({ gateStatus: 'running' });
    expect(data.test).toMatchObject({ state: 'approved', answered_by: 'U0APPROVER (Slack)' });
  });

  it('expires an overdue test the way any overdue approval is expired', async () => {
    h.latestTest = pendingTest({ approval_expires_at: new Date(Date.now() - 1000).toISOString() });
    const data = await (await GET(request('GET'))).json();
    expect(expireOverdueApproval).toHaveBeenCalledWith(expect.anything(), 'org_default', 'act_prev');
    expect(data.test.state).toBe('expired');
    // The channel messages are rewritten after the response.
    await Promise.all(h.deferred.map((work) => work()));
    expect(clearApprovalNotifications).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: 'org_default', actionId: 'act_prev', decision: 'expire',
    }));
  });

  it.each([
    ['failed', 'denied'],
    ['expired', 'expired'],
    ['cancelled', 'closed'],
  ])('maps a test in status %s to state %s', async (status, state) => {
    h.latestTest = pendingTest({ status });
    expect((await (await GET(request('GET'))).json()).test.state).toBe(state);
  });
});

describe('POST /api/approval-channels { action: "test" }', () => {
  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = SECRET_ENV.NEXTAUTH_SECRET;
    h.config = FULL_CONFIG;
  });

  it('creates one pending approval through the shared record path and fans it out', async () => {
    const res = await POST(request('POST', { action: 'test' }));
    expect(res.status).toBe(202);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.action_id).toMatch(/^act_/);
    // Teams has no approver chat yet and no phone is subscribed, so neither is promised.
    expect(data.attempted).toEqual(['slack', 'email', 'sms', 'pagerduty']);

    expect(createActionRecord).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(createActionRecord).mock.calls[0]![1] as Any;
    expect(payload).toMatchObject({
      orgId: 'org_default',
      action_id: data.action_id,
      actionStatus: 'pending_approval',
      createdBy: 'system:approval-channel-test',
      riskScore: 0,
    });
    expect(payload.data).toMatchObject({
      agent_id: 'dashclaw-channel-test', action_type: 'test', risk_score: 0, reversible: true,
    });
    expect(payload.data.declared_goal).toMatch(/^TEST approval\./);
    expect(payload.data.declared_goal).toMatch(/Nothing runs/);
    // Nothing an approval could later be matched against as a grant.
    expect(payload.data.act).toBeUndefined();
    expect(payload.data.client_capabilities).toBeUndefined();

    expect(fireApprovalSurfaces).toHaveBeenCalledTimes(1);
    const [action, , orgId] = vi.mocked(fireApprovalSurfaces).mock.calls[0]!;
    expect(action).toMatchObject({ action_id: data.action_id, status: 'pending_approval' });
    expect(orgId).toBe('org_default');

    expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org_default', actorId: 'usr_admin', action: 'approval_channels.test_sent', resourceId: data.action_id,
    }), expect.anything());
  });

  it('says TEST in the one line every channel shows first', async () => {
    await POST(request('POST', { action: 'test' }));
    const payload = vi.mocked(createActionRecord).mock.calls[0]![1] as Any;
    const content = buildApprovalContent({ action_id: 'act_x', ...payload.data, status: 'pending_approval' });
    expect(content.summary).toMatch(/TEST approval/);
    expect(content.summary).toMatch(/Nothing runs when you approve or deny\.$/);
    expect(content.risk).toBe(0);
    expect(content.reversibleLabel).toBe('reversibility not confirmed');
    expect(payload.data.declared_goal).not.toMatch(/\u2014| - /);
  });

  it('includes phone notifications only when a phone is subscribed, and skips switched off channels', async () => {
    h.config = { ...FULL_CONFIG, DASHCLAW_APPROVALS_EMAIL: 'false' };
    h.pushRows = [{ id: 'psub_1' }];
    Object.assign(process.env, SECRET_ENV, BOUND);
    const data = await (await POST(request('POST', { action: 'test' }))).json();
    expect(data.attempted).toEqual(['slack', 'sms', 'pagerduty', 'push', 'telegram', 'discord']);
  });

  it('does not promise Telegram or Discord before they are bound to this org', async () => {
    Object.assign(process.env, SECRET_ENV);
    const data = await (await POST(request('POST', { action: 'test' }))).json();
    expect(data.attempted).toEqual(['slack', 'email', 'sms', 'pagerduty']);
  });

  it('refuses with 409 while a previous test approval is still pending', async () => {
    h.latestTest = pendingTest();
    const res = await POST(request('POST', { action: 'test' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TEST_APPROVAL_PENDING', action_id: 'act_prev' });
    expect(createActionRecord).not.toHaveBeenCalled();
    expect(fireApprovalSurfaces).not.toHaveBeenCalled();
  });

  it('sends again once the previous test was answered or has expired', async () => {
    h.latestTest = pendingTest({ status: 'failed' });
    expect((await POST(request('POST', { action: 'test' }))).status).toBe(202);

    h.latestTest = pendingTest({ approval_expires_at: new Date(Date.now() - 1000).toISOString() });
    expect((await POST(request('POST', { action: 'test' }))).status).toBe(202);
    expect(expireOverdueApproval).toHaveBeenCalledTimes(1);
    expect(createActionRecord).toHaveBeenCalledTimes(2);
  });

  it('refuses with 409 when no channel could deliver it', async () => {
    h.config = {};
    const res = await POST(request('POST', { action: 'test' }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('NO_CHANNEL_READY');
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown action', { action: 'approve' }],
    ['no action', {}],
    ['a body that is not JSON', undefined],
  ])('answers 400 for %s', async (_name, body) => {
    const res = await POST(request('POST', body));
    expect(res.status).toBe(400);
    expect(createActionRecord).not.toHaveBeenCalled();
  });

  it('scopes every read and the new approval to the caller org', async () => {
    await POST(request('POST', { action: 'test' }, { 'x-org-id': 'org_acme' }));
    const reads = h.calls.filter((call: Call) => /FROM (action_records|push_subscriptions)/.test(call.text));
    expect(reads.length).toBeGreaterThan(0);
    for (const call of reads) expect(call.values[0]).toBe('org_acme');
    expect((vi.mocked(createActionRecord).mock.calls[0]![1] as Any).orgId).toBe('org_acme');
  });
});
