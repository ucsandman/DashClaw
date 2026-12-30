import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeActContentHash } from '../../app/lib/act-content-hash';

// The real sender, gate, resolver, replay guard and message clean up run here.
// Only the repositories and the outside effects are faked, so these tests prove
// what a click does to an action, not which helper the route called.
const db = vi.hoisted(() => ({
  getStatus: vi.fn(), getRecord: vi.fn(), record: vi.fn(), expire: vi.fn(),
  settings: vi.fn(), guard: vi.fn(), team: vi.fn(), checkAndRecord: vi.fn(), listOpen: vi.fn(),
  audit: vi.fn(), publish: vi.fn(), webhooks: vi.fn(), deferred: [], tracked: [],
}));
vi.mock('next/server', async (load) => ({ ...await load(), after: (work) => { db.deferred.push(work); } }));
vi.mock('../../app/lib/db.js', () => ({ getSql: () => ({}) }));
vi.mock('../../app/lib/repositories/actions.repository.js', () => ({
  getActionStatus: db.getStatus,
  getActionRecord: db.getRecord,
  getActionSummary: async (_sql, _org, id) => ({ action_id: id, agent_id: 'a', risk_score: 10 }),
  isApprovalOverdue: (row) => row.overdue === true,
  expireOverdueApproval: db.expire,
  recordApproval: db.record,
}));
vi.mock('../../app/lib/repositories/settings.repository.js', () => ({ getSettings: db.settings }));
vi.mock('../../app/lib/repositories/guardrails.repository.js', () => ({ getGuardDecisionById: db.guard }));
vi.mock('../../app/lib/repositories/orgsTeam.repository.js', () => ({ getTeamOrgAndMembers: db.team }));
vi.mock('../../app/lib/repositories/jti-replay.repository.js', () => ({ checkAndRecord: db.checkAndRecord }));
vi.mock('../../app/lib/repositories/approval-channel-tokens.repository.js', () => ({ supersedeTokensForAction: vi.fn() }));
vi.mock('../../app/lib/repositories/approval-notifications.repository.js', () => ({
  recordApprovalNotification: async (_sql, { channel, messageId, channelRef }) => {
    db.tracked.push({ id: `n${messageId}`, channel, message_id: messageId, channel_ref: channelRef });
  },
  listOpenApprovalNotifications: db.listOpen,
  markApprovalNotificationsCleared: async (_sql, _org, _action, ids) => {
    db.tracked = db.tracked.filter((row) => !ids.includes(row.id));
  },
}));
vi.mock('../../app/lib/audit.js', () => ({ logActivityStrict: db.audit }));
vi.mock('../../app/lib/events.js', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: db.publish }));
vi.mock('../../app/lib/webhooks.js', () => ({ fireWebhooksForApproval: db.webhooks }));
vi.mock('../../app/lib/guard/calibration-feedback.js', () => ({ ingestApprovalAdjudication: vi.fn(async () => {}) }));

const { POST } = await import('../../app/api/discord/interactions/route.js');
const { fireDiscordApproval } = await import('../../app/lib/discordApprovals.js');

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const provider = vi.fn();
const ACTION = 'act_550e8400-e29b-41d4-a716-446655440000';
const REVIEW_URL = 'https://dashclaw.example/approvals#approval-' + ACTION;

const act = { kind: 'shell', command: 'pwd' };
/** A request the strict rule lets a linked admin answer from a chat. */
const eligible = {
  action_id: ACTION, status: 'pending_approval', agent_id: 'codex', action_type: 'review',
  risk_score: 10, reversible: 1, declared_goal: 'Bash: pwd', act_content_hash: computeActContentHash(act),
  guard_decision_id: 'gd_1', approval_expires_at: '2099-09-01T00:00:00Z', created_by: 'usr_requester',
};
/** One the strict rule sends to the dashboard. */
const risky = {
  ...eligible, action_type: 'deploy', risk_score: 80, reversible: 0,
  declared_goal: 'Push release v0.4.2', act_content_hash: null, guard_decision_id: null,
};

const stored = (row) => { db.getStatus.mockResolvedValue(row); db.getRecord.mockResolvedValue(row); };
const answerAny = (value = 'true') => db.settings.mockResolvedValue([{ key: 'DASHCLAW_APPROVALS_ANY_DISCORD', value }]);
const linkAdmin = (role = 'admin') => {
  vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', 'usr_admin');
  db.team.mockResolvedValue({ org: null, members: [{ id: 'usr_admin', role }] });
};

// Every real interaction carries a fresh id. Send the same one twice to model a replay.
let nextId = 9000;
const click = (over = {}) => ({
  id: `int_${nextId += 1}`, type: 3, application_id: 'app_test', token: '<interaction-proof>',
  data: { component_type: 2, custom_id: 'ap:' + ACTION }, user: { id: '12' },
  message: { id: '100' }, channel_id: '200', ...over,
});

/** Discord signs the timestamp and the raw body, so the route must never read the parsed object. */
function request(data, { omitSignature, omitTimestamp, stale, invalid } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000) - (stale ? 600 : 0));
  const body = JSON.stringify(data);
  const signature = sign(null, Buffer.from(timestamp + (invalid ? '{}' : body)), privateKey).toString('hex');
  return new Request('http://localhost/api/discord/interactions', {
    method: 'POST', body,
    headers: {
      ...(!omitSignature && { 'X-Signature-Ed25519': signature }),
      ...(!omitTimestamp && { 'X-Signature-Timestamp': timestamp }),
    },
  });
}

async function flushDeferred() {
  for (const work of db.deferred.splice(0)) await work();
}
/** Click, check the immediate ack, then let the deferred work run. */
async function press(over) {
  const response = await POST(request(click(over)));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ type: 6 });
  await flushDeferred();
}
const patches = () => provider.mock.calls
  .filter(([, init]) => init.method === 'PATCH')
  .map(([url, init]) => ({ url, body: JSON.parse(init.body) }));

beforeEach(() => {
  vi.resetAllMocks();
  db.deferred.length = 0;
  db.tracked = [{ id: 'n100', channel: 'discord', message_id: '100', channel_ref: '200' }];
  vi.stubGlobal('fetch', provider);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('DISCORD_PUBLIC_KEY', publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex'));
  vi.stubEnv('DISCORD_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '12');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_discord');
  vi.stubEnv('TELEGRAM_APPROVER_DASHCLAW_USER_ID', undefined);
  vi.stubEnv('DASHCLAW_ALERTS_DISCORD', 'true');
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', undefined);
  vi.stubEnv('DASHCLAW_LOCAL_ADMIN_PASSWORD', undefined);
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  provider.mockImplementation(async (url) => ({
    ok: true, status: 200, json: async () => ({ id: url.endsWith('/users/@me/channels') ? '200' : '100' }),
  }));

  // The row stays pending unless a test says otherwise, so only the replay
  // guard can stop a second answer.
  stored(eligible);
  linkAdmin();
  db.settings.mockResolvedValue([]);
  db.guard.mockResolvedValue({ decision: 'require_approval', agent_id: 'codex', context: { act } });
  db.record.mockImplementation(async (_sql, _org, id, values) => ({ ...eligible, action_id: id, status: values.newStatus }));
  db.listOpen.mockImplementation(async () => [...db.tracked]);
  db.audit.mockResolvedValue(undefined);
  // First claim of a nonce wins, like the ON CONFLICT DO NOTHING insert.
  const nonces = new Set();
  db.checkAndRecord.mockImplementation(async (_sql, { issuer, jti }) => {
    if (nonces.has(`${issuer}|${jti}`)) return 'replayed';
    nonces.add(`${issuer}|${jti}`);
    return 'unique';
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('who may talk to the endpoint', () => {
  it.each([{ omitSignature: true }, { omitTimestamp: true }, { stale: true }, { invalid: true }])(
    'rejects missing, stale, or invalid signed request data %j',
    async (options) => {
      expect((await POST(request(click(), options))).status).toBe(401);
      expect(db.deferred).toHaveLength(0);
    },
  );

  it('returns the Discord PONG for a signed handshake only', async () => {
    const response = await POST(request({ type: 1 }));
    expect(await response.json()).toEqual({ type: 1 });
    expect((await POST(request({ type: 1 }, { invalid: true }))).status).toBe(401);
    expect(db.deferred).toHaveLength(0);
  });

  it.each([
    ['a different user', { user: { id: '13' } }],
    ['a user with no id', { user: {} }],
    ['no user', { user: undefined }],
    ['a guild interaction', { guild_id: '300' }],
    ['no message', { message: undefined }],
    ['no channel', { channel_id: undefined }],
    ['no interaction token', { token: undefined }],
  ])('rejects %s with 401, so the answer does not say the signature was right', async (_name, over) => {
    expect((await POST(request(click(over)))).status).toBe(401);
    expect(db.deferred).toHaveLength(0);
    expect(db.checkAndRecord).not.toHaveBeenCalled(); // a wrong user cannot use up a nonce
  });

  it.each([
    ['blank approver, no sender', '', undefined],
    ['blank approver, blank sender', '', { id: '' }],
    ['missing approver, no sender', undefined, undefined],
    ['non numeric approver, matching sender', 'ann', { id: 'ann' }],
  ])('never matches an unset approver: %s', async (_name, approver, user) => {
    vi.stubEnv('DISCORD_APPROVER_USER_ID', approver);
    expect((await POST(request(click({ user })))).status).toBe(401);
    expect(db.deferred).toHaveLength(0);
  });

  it.each([
    ['DISCORD_APPROVER_ORG_ID', undefined], ['DISCORD_BOT_TOKEN', undefined],
    ['DISCORD_PUBLIC_KEY', undefined], ['DASHCLAW_ALERTS_DISCORD', 'false'],
  ])('answers nobody when %s is %s', async (name, value) => {
    vi.stubEnv(name, value);
    expect((await POST(request(click()))).status).toBe(401);
    expect(db.deferred).toHaveLength(0);
  });

  it.each(['invalid', 'WAT:act_abc', 'ap:', 'ap:my-own-id', 'ap:act_with space', `ap:act_${'b'.repeat(90)}`, undefined, 42])(
    'acks unrecognized callback data %j without scheduling DB work',
    async (custom_id) => {
      const response = await POST(request(click({ data: { custom_id } })));
      expect(await response.json()).toEqual({ type: 6 });
      expect(db.deferred).toHaveLength(0);
    },
  );
});

describe('strict, the default', () => {
  it('acks first, then records an approval by the linked admin and rewrites the message that was clicked', async () => {
    const response = await POST(request(click()));
    expect(await response.json()).toEqual({ type: 6 });
    // The database is touched only after Discord has its answer.
    expect(db.checkAndRecord).not.toHaveBeenCalled();
    expect(db.getStatus).not.toHaveBeenCalled();

    await flushDeferred();
    expect(db.checkAndRecord).toHaveBeenCalledTimes(1);
    expect(db.record).toHaveBeenCalledTimes(1);
    expect(db.record).toHaveBeenCalledWith(expect.anything(), 'org_discord', ACTION, expect.objectContaining({
      decision: 'allow', newStatus: 'running', errorMessage: null, userId: 'usr_admin', separationId: 'usr_admin',
    }));
    expect(db.audit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'usr_admin', action: 'action.allowed',
      details: expect.objectContaining({ channel: 'discord', channel_actor: '12' }),
    }), expect.anything());
    expect(db.publish).toHaveBeenCalledWith('action.updated', expect.objectContaining({ orgId: 'org_discord' }));
    expect(db.webhooks).toHaveBeenCalledWith('org_discord', 'approval_granted', expect.anything(), expect.anything());
    expect(patches()).toEqual([{
      url: 'https://discord.com/api/v10/channels/200/messages/100',
      body: { content: 'Approved in DashClaw.', embeds: [], components: [], allowed_mentions: { parse: [] } },
    }]);
    expect(db.tracked).toEqual([]);
  });

  it('records a denial with its reason', async () => {
    await press({ data: { custom_id: 'dn:' + ACTION } });
    expect(db.record).toHaveBeenCalledWith(expect.anything(), 'org_discord', ACTION, expect.objectContaining({
      decision: 'deny', newStatus: 'failed', errorMessage: 'Denied via Discord', userId: 'usr_admin',
    }));
    expect(patches().map(({ body }) => body.content)).toEqual(['Denied in DashClaw.']);
  });

  it.each([
    ['the request needs a full review', () => stored(risky)],
    ['nobody is linked', () => vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined)],
    ['the linked person is no longer an admin', () => linkAdmin('member')],
    ['the linked admin created the request', () => stored({ ...eligible, created_by: 'usr_admin' })],
    ['the routing now sends it elsewhere', () => db.settings.mockResolvedValue([{ key: 'REMOTE_APPROVAL_ROUTING', value: '[]' }])],
  ])('refuses a correctly signed press when %s, and records nothing', async (_name, arrange) => {
    arrange();
    await press();
    expect(db.record).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
    expect(patches()).toEqual([{
      url: `https://discord.com/api/v10/webhooks/app_test/${encodeURIComponent('<interaction-proof>')}/messages/@original`,
      body: {
        content: 'Full review required. Open the Approvals inbox in DashClaw.\n' + REVIEW_URL,
        embeds: [], components: [], allowed_mentions: { parse: [] },
      },
    }]);
  });
});

describe('from the message that was sent to the click on it', () => {
  /** Send the request for real and return the buttons that reached the phone. */
  async function deliver(row) {
    db.tracked = [];
    stored(row);
    await fireDiscordApproval(row, {}, 'org_discord');
    const message = JSON.parse(provider.mock.calls.at(-1)[1].body);
    provider.mockClear();
    const [approve, deny] = message.components.flatMap((line) => line.components).filter((button) => button.custom_id);
    return { message, approve: { data: approve }, deny: { data: deny } };
  }

  it('switch on: an approver linked to nobody answers a request that needs a full review', async () => {
    answerAny();
    vi.stubEnv('DISCORD_APPROVER_DASHCLAW_USER_ID', undefined);
    const sent = await deliver({ ...risky, created_by: 'key_requester' });
    expect(sent.message.embeds[0].fields.at(-1).value).toBe('Push release v0.4.2');

    await press(sent.deny);
    expect(db.record).toHaveBeenCalledWith(expect.anything(), 'org_discord', ACTION, expect.objectContaining({
      decision: 'deny', userId: 'discord:12', separationId: 'discord:12',
    }));
    expect(db.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'discord:12' }), expect.anything());
    expect(patches().map(({ body }) => body.content)).toEqual(['Denied in DashClaw.']);
  });

  it.each([
    ['created the request from this account', { created_by: 'discord:12' }],
    ['is linked to the admin who created it', { created_by: 'usr_admin' }],
  ])('switch on: still nobody answers a request they created, an approver who %s', async (_name, over) => {
    answerAny();
    expect((await deliver({ ...risky, ...over })).approve.data).toBeUndefined();
    await press();
    expect(db.record).not.toHaveBeenCalled();
    expect(patches()[0].body.content).toContain('Full review required');
  });

  it('strict: the button on an eligible request works', async () => {
    await press((await deliver(eligible)).approve);
    expect(db.record).toHaveBeenCalledTimes(1);
  });

  it('strict: a request that needs a full review has only the review button', async () => {
    const { message } = await deliver(risky);
    expect(message.components.flatMap((line) => line.components)).toEqual([
      { type: 2, style: 5, label: 'Review in DashClaw', url: REVIEW_URL },
    ]);
  });

  it('refuses when the switch is turned off between the message and the click', async () => {
    answerAny();
    const sent = await deliver(risky);
    answerAny('false');
    await press(sent.approve);
    expect(db.record).not.toHaveBeenCalled();
    expect(patches()[0].body.content).toContain('Full review required');
  });

  it('refuses when the settings cannot be read at the moment of the click', async () => {
    answerAny();
    const sent = await deliver(risky);
    db.settings.mockRejectedValue(new Error('db down'));
    await press(sent.approve);
    expect(db.record).not.toHaveBeenCalled();
    expect(patches()[0].body.content).toContain('Nothing was recorded');
  });
});

describe('a request that can no longer be answered', () => {
  const CLOSED = 'This approval is closed. View the outcome in DashClaw.';

  it.each([
    ['it was already answered', () => stored({ ...eligible, status: 'completed' }), CLOSED],
    ['it does not exist', () => stored(null), CLOSED],
    ['someone else answered first', () => {
      db.record.mockResolvedValue(null);
      db.getStatus.mockResolvedValue({ ...eligible, status: 'running' }).mockResolvedValueOnce(eligible);
    }, CLOSED],
    ['it had expired', () => stored({ ...eligible, status: 'expired' }), 'This approval expired. View the outcome in DashClaw.'],
  ])('removes the buttons and links to the inbox when %s', async (_name, arrange, text) => {
    arrange();
    await press();
    expect(patches()).toHaveLength(1);
    expect(patches()[0].url).toMatch(/\/messages\/@original$/);
    expect(patches()[0].body).toEqual({ content: `${text}\n${REVIEW_URL}`, embeds: [], components: [], allowed_mentions: { parse: [] } });
    expect(db.audit).not.toHaveBeenCalled();
  });

  it('expires an overdue request instead of recording the answer', async () => {
    stored({ ...eligible, overdue: true });
    db.expire.mockResolvedValue({ ...eligible, status: 'expired' });
    await press();
    expect(db.expire).toHaveBeenCalledTimes(1);
    expect(db.record).not.toHaveBeenCalled();
    expect(patches().at(-1).body.content).toContain('This approval expired.');
  });

  it('leaves a message DashClaw is not tracking intact, and records nothing', async () => {
    for (const tracked of [
      [], [{ ...db.tracked[0], message_id: '101' }], [{ ...db.tracked[0], channel_ref: '201' }], [{ ...db.tracked[0], channel: 'telegram' }],
    ]) {
      db.tracked = tracked;
      await press();
    }
    expect(db.getStatus).not.toHaveBeenCalled();
    expect(db.record).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it('says that nothing was recorded when recording fails, and keeps the buttons for another try', async () => {
    db.record.mockRejectedValueOnce(new Error('DB down'));
    await press();
    const [{ body }] = patches();
    expect(body.content).toBe('Nothing was recorded. Open the Approvals inbox in DashClaw to answer.\n' + REVIEW_URL);
    expect(body).not.toHaveProperty('components');
    expect(body).not.toHaveProperty('embeds');
    await press();
    expect(patches().at(-1).body.content).toBe('Approved in DashClaw.');
  });
});

describe('replay', () => {
  it('a replayed interaction answers type 6 and does nothing', async () => {
    const interaction = click();
    await press(interaction);
    expect(db.record).toHaveBeenCalledTimes(1);
    provider.mockClear();
    await press(interaction);
    expect(db.record).toHaveBeenCalledTimes(1);
    expect(provider).not.toHaveBeenCalled();
  });

  it('acknowledges in time, then resolves nothing and keeps the buttons when the replay store is down', async () => {
    db.checkAndRecord.mockResolvedValue('unavailable');
    await press();
    expect(db.record).not.toHaveBeenCalled();
    expect(patches().map(({ body }) => body)).toEqual([
      { content: 'Not recorded, please press again or answer in DashClaw.', allowed_mentions: { parse: [] } },
    ]);
  });

  it('answers 503 and does not resolve when the interaction has no id', async () => {
    expect((await POST(request(click({ id: undefined })))).status).toBe(503);
    expect(db.deferred).toHaveLength(0);
  });
});

it.each([
  ['http://127.0.0.1:4010', 'http://127.0.0.1:4010/discord/api/v10'],
  ['http://evil.example:4010', 'https://discord.com/api/v10'],
])('with emulator URL %s sends the edits to %s', async (emulator, base) => {
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', emulator);
  await press();
  db.tracked = [{ id: 'n100', channel: 'discord', message_id: '100', channel_ref: '200' }];
  stored(risky);
  await press({ token: 'itoken' });
  expect(patches().map(({ url }) => url)).toEqual([
    `${base}/channels/200/messages/100`, `${base}/webhooks/app_test/itoken/messages/@original`,
  ]);
});
