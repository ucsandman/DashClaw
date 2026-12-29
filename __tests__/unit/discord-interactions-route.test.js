import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { resolveRemoteApproval, deferred } = vi.hoisted(() => ({ resolveRemoteApproval: vi.fn(), deferred: [] }));
vi.mock('next/server', async (load) => ({
  ...await load(), after: (callback) => deferred.push(callback),
}));
vi.mock('../../app/lib/db.js', () => ({ getSql: () => ({}) }));
vi.mock('../../app/lib/remoteApprovalCallback', async (load) => ({
  ...await load(), resolveRemoteApproval,
}));

const { POST } = await import('../../app/api/discord/interactions/route.js');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const providerFetch = vi.fn();
const actionId = 'act_550e8400-e29b-41d4-a716-446655440000';
const interaction = {
  type: 3, application_id: 'app_test', token: '<interaction-proof>',
  data: { custom_id: 'ap:' + actionId }, user: { id: '12' },
  message: { id: '100' }, channel_id: '200',
};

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

beforeEach(() => {
  vi.resetAllMocks();
  deferred.length = 0;
  vi.stubGlobal('fetch', providerFetch);
  vi.stubEnv('DISCORD_PUBLIC_KEY', publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex'));
  vi.stubEnv('DISCORD_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('DISCORD_APPROVER_USER_ID', '12');
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_discord');
  vi.stubEnv('DASHCLAW_ALERTS_DISCORD', 'true');
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  providerFetch.mockResolvedValue({ ok: true });
  resolveRemoteApproval.mockResolvedValue('approved');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([{ omitSignature: true }, { omitTimestamp: true }, { stale: true }, { invalid: true }])(
  'rejects missing, stale, or invalid signed request data %j',
  async (options) => {
    expect((await POST(request(interaction, options))).status).toBe(401);
    expect(deferred).toHaveLength(0);
  },
);

it('returns the Discord PONG for a signed handshake', async () => {
  const response = await POST(request({ type: 1 }));
  expect(await response.json()).toEqual({ type: 1 });
  expect(deferred).toHaveLength(0);
});

it('rejects a different user, guild interaction or missing organization', async () => {
  expect((await POST(request({ ...interaction, user: { id: '13' } }))).status).toBe(401);
  expect((await POST(request({ ...interaction, guild_id: '300' }))).status).toBe(401);
  vi.stubEnv('DISCORD_APPROVER_ORG_ID', undefined);
  expect((await POST(request(interaction))).status).toBe(401);
  expect(deferred).toHaveLength(0);
});

it('acks unrecognized callback data without scheduling DB work', async () => {
  const response = await POST(request({ ...interaction, data: { custom_id: 'invalid' } }));
  expect(await response.json()).toEqual({ type: 6 });
  expect(deferred).toHaveLength(0);
});

it.each([['ap', 'allow'], ['dn', 'deny']])('delegates %s after an immediate ack', async (verb, decision) => {
  const response = await POST(request({ ...interaction, data: { custom_id: verb + ':' + actionId } }));
  expect(await response.json()).toEqual({ type: 6 });
  expect(resolveRemoteApproval).not.toHaveBeenCalled();
  await deferred[0]();
  expect(resolveRemoteApproval).toHaveBeenCalledWith(expect.anything(), {
    actionId, orgId: 'org_discord', channel: 'discord', providerUserId: '12',
    decision, channelRef: '200', messageId: '100',
  });
});

it.each(['review', 'closed', 'expired'])('removes stale buttons with an inbox link for %s', async (outcome) => {
  resolveRemoteApproval.mockResolvedValue(outcome);
  expect((await POST(request(interaction))).status).toBe(200);
  await deferred[0]();
  const [url, edit] = providerFetch.mock.calls[0];
  expect(url).toMatch(/\/messages\/@original$/);
  expect(edit.method).toBe('PATCH');
  expect(JSON.parse(edit.body)).toMatchObject({
    content: expect.stringContaining('/approvals#approval-' + actionId),
    embeds: [], components: [], allowed_mentions: { parse: [] },
  });
});

it('leaves an untracked message intact', async () => {
  resolveRemoteApproval.mockResolvedValue('untracked');
  expect((await POST(request(interaction))).status).toBe(200);
  await deferred[0]();
  expect(providerFetch).not.toHaveBeenCalled();
});
