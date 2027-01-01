import crypto from 'node:crypto';
import { SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The install path adds ONE entry to the stored map in a single statement (see mergeJsonObjectSetting).
const { upsertSetting } = vi.hoisted(() => ({ upsertSetting: vi.fn(async () => {}) }));
vi.mock('@/lib/repositories/settings.repository', () => ({ mergeJsonObjectSetting: upsertSetting, getSettings: vi.fn(async () => []) }));

import {
  __resetTeamsCachesForTests,
  buildResolvedTeamsCard,
  buildTeamsCard,
  parseConversationRefs,
  teamsAdapter,
} from '@/lib/approval-channels/teams';
import { buildApprovalContent, buildBoundedContent, REVIEW_REQUIRED_TEXT } from '@/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '@/lib/remoteApprovals';
import type {
  CallbackContext, ChannelConfig, ClearContext, ResolveOutcome, SendContext, VerifiedCallback,
} from '@/lib/approval-channels/types';

const EMULATOR = 'http://127.0.0.1:4010';
const SERVICE_URL = `${EMULATOR}/teams/service`;
const APP_ID = '11111111-1111-1111-1111-111111111111';
const TENANT = '22222222-2222-2222-2222-222222222222';
const APPROVER = '33333333-3333-3333-3333-333333333333';
const BO = '55555555-5555-5555-5555-555555555555';
const STRANGER = '44444444-4444-4444-4444-444444444444';
const CONVERSATION = 'a:ann/chat';
const BO_CONVERSATION = 'a:bo/chat';
const LINK_TOKEN = 'dcl2.link-token-secret.mac';
const LINK_URL = `https://dash.example/approve?link=1#${LINK_TOKEN}`;
const REVIEW_URL = 'https://dash.example/approvals#approval-act_123';
const BUTTON = 'QUFBQUFBQUFBQUFBQUFBQQ.QkJCQkJCQkJCQkJCQkJCQg';

const good = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwkOf = (kid: string, endorsements?: string[]) => ({
  ...good.publicKey.export({ format: 'jwk' }), kid, use: 'sig', ...(endorsements ? { endorsements } : {}),
});

const config: ChannelConfig = {
  TEAMS_APP_ID: APP_ID,
  TEAMS_APP_PASSWORD: 'app-secret',
  TEAMS_TENANT_ID: TENANT,
  TEAMS_APPROVER_AAD_IDS: `${APPROVER.toUpperCase()}, ${BO}`,
  TEAMS_CONVERSATION_REF: JSON.stringify({
    [APPROVER]: { serviceUrl: `${SERVICE_URL}/`, conversationId: CONVERSATION, tenantId: TENANT },
    [BO]: { serviceUrl: SERVICE_URL, conversationId: BO_CONVERSATION, tenantId: TENANT },
  }),
};
const sql = (() => {}) as unknown as CallbackContext['sql'];

let jwksUri: string;
let keys: unknown[];
let connectorStatus: number;
let members: unknown;
let fetchMock: ReturnType<typeof vi.fn>;
const savedEnv = process.env.DASHCLAW_CHANNEL_EMULATOR_URL;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
const bodyOf = (call: unknown[] | undefined) => JSON.parse(String((call?.[1] as RequestInit).body));

beforeEach(() => {
  process.env.DASHCLAW_CHANNEL_EMULATOR_URL = EMULATOR;
  __resetTeamsCachesForTests();
  upsertSetting.mockClear();
  jwksUri = `${EMULATOR}/teams/botframework/keys`;
  keys = [jwkOf('k1', ['msteams']), jwkOf('k-unendorsed', ['webchat']), jwkOf('k-bare')];
  connectorStatus = 200;
  members = [{ id: '29:x', aadObjectId: APPROVER.toUpperCase() }];
  fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.endsWith('/openidconfiguration')) return json({ jwks_uri: jwksUri });
    if (url === jwksUri) return json({ keys });
    if (url.includes('/oauth2/v2.0/token')) return json({ access_token: 'bot-token', expires_in: 3600 });
    if (url.endsWith('/members')) return json(members, connectorStatus);
    if (url.includes('/v3/conversations/')) return json({ id: 'act-9' }, connectorStatus);
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
  else process.env.DASHCLAW_CHANNEL_EMULATOR_URL = savedEnv;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const now = () => Math.floor(Date.now() / 1000);

function sign(claims: Record<string, unknown> = {}, opts: { kid?: string; key?: crypto.KeyObject } = {}): Promise<string> {
  return new SignJWT({
    iss: 'https://api.botframework.com', aud: APP_ID, nbf: now() - 60, exp: now() + 3600, serviceurl: SERVICE_URL, ...claims,
  }).setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' }).sign(opts.key ?? good.privateKey);
}

function submit(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message',
    id: 'act-1',
    replyToId: 'card-1',
    channelId: 'msteams',
    serviceUrl: `${SERVICE_URL}/`,
    from: { id: '29:x', name: 'Ann Example', aadObjectId: APPROVER },
    recipient: { id: '28:bot' },
    conversation: { id: CONVERSATION, conversationType: 'personal' },
    channelData: { tenant: { id: TENANT } },
    value: { dashclaw: { v: 2, d: 'allow', b: BUTTON } },
    ...over,
  };
}

async function verify(
  activity: unknown,
  opts: { token?: string; authorization?: string | null; config?: ChannelConfig } = {},
): Promise<VerifiedCallback> {
  const headers = new Headers();
  const auth = opts.authorization === undefined ? `Bearer ${opts.token ?? await sign()}` : opts.authorization;
  if (auth !== null) headers.set('authorization', auth);
  return teamsAdapter.verifyCallback!({
    url: 'https://dash.example/api/approval-channels/teams',
    headers,
    rawBody: typeof activity === 'string' ? activity : JSON.stringify(activity),
    query: new URLSearchParams(),
  }, ctx(opts.config));
}
const ctx = (c: ChannelConfig = config): CallbackContext => ({
  sql, orgId: 'org_default', config: c, publicBaseUrl: 'https://dash.example',
});

async function expectReject(result: Promise<VerifiedCallback>, reason?: RegExp) {
  const r = await result;
  expect(r.kind).toBe('reject');
  if (r.kind === 'reject' && reason) expect(r.reason).toMatch(reason);
}

describe('teams readiness', () => {
  it('is ready with every setting', () => {
    expect(teamsAdapter.readiness(config)).toEqual({ canSend: true, canReceive: true, missing: [] });
  });

  it('lists what is missing in fill in order', () => {
    expect(teamsAdapter.readiness({})).toEqual({
      canSend: false,
      canReceive: false,
      missing: ['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID', 'TEAMS_APPROVER_AAD_IDS', 'TEAMS_CONVERSATION_REF'],
    });
  });

  it('cannot receive with an approver list that holds no ids', () => {
    const r = teamsAdapter.readiness({ ...config, TEAMS_APPROVER_AAD_IDS: ' , ' });
    expect(r).toMatchObject({ canReceive: false, missing: ['TEAMS_APPROVER_AAD_IDS', 'TEAMS_CONVERSATION_REF'] });
  });

  it.each([
    'not json', '[]', '{}', '"x"',
    // One bare chat instead of a map per approver.
    JSON.stringify({ serviceUrl: SERVICE_URL, conversationId: CONVERSATION, tenantId: TENANT }),
    ...[
      { serviceUrl: 'https://evil.example', conversationId: 'c', tenantId: TENANT },
      { serviceUrl: 'https://smba.trafficmanager.net@evil.example', conversationId: 'c', tenantId: TENANT },
      { serviceUrl: SERVICE_URL, conversationId: '..', tenantId: TENANT },
      { serviceUrl: SERVICE_URL, conversationId: 'c' },
    ].map((ref) => JSON.stringify({ [APPROVER]: ref })),
  ])('cannot send with conversation refs %s', (raw) => {
    expect(parseConversationRefs(raw).size).toBe(0);
    expect(teamsAdapter.readiness({ ...config, TEAMS_CONVERSATION_REF: raw })).toMatchObject({
      canSend: false, missing: ['TEAMS_CONVERSATION_REF'],
    });
  });

  it('keeps the good entries of a partly bad map', () => {
    const raw = JSON.stringify({ [STRANGER]: null, [BO.toUpperCase()]: { serviceUrl: SERVICE_URL, conversationId: 'c', tenantId: TENANT } });
    expect([...parseConversationRefs(raw).keys()]).toEqual([BO]);
  });

  it('does not count a chat whose owner is not an approver, or in another tenant', () => {
    expect(teamsAdapter.readiness({ ...config, TEAMS_APPROVER_AAD_IDS: STRANGER }).canSend).toBe(false);
    expect(teamsAdapter.readiness({ ...config, TEAMS_TENANT_ID: STRANGER }).canSend).toBe(false);
  });
});

describe('teams send', () => {
  const action = {
    action_id: 'act_123', agent_id: 'deployer', action_type: 'deploy', declared_goal: 'ship [safe](https://evil.example)', risk_score: 80, reversible: false,
  };
  const sendCtx = (mintLink = vi.fn(async (input?: { recipient?: string | null }) => ({
    url: LINK_URL,
    token: LINK_TOKEN,
    buttons: { allow: `allow-${input?.recipient}`, deny: `deny-${input?.recipient}` },
    replyCode: null,
    expiresAt: '',
  }))) => ({
    ...ctx(), action, content: buildApprovalContent(action), reviewUrl: REVIEW_URL, reminder: false, mayAnswer: () => true, mintLink,
  }) as unknown as SendContext & { mintLink: typeof mintLink };
  const cards = () => calls('/v3/').map((sent) => bodyOf(sent).attachments[0].content);

  it('gives each approver their own card in their own chat', async () => {
    const c = sendCtx();
    expect(await teamsAdapter.send(c)).toEqual([
      { messageId: 'act-9', channelRef: CONVERSATION }, { messageId: 'act-9', channelRef: BO_CONVERSATION },
    ]);
    expect(c.mintLink.mock.calls).toEqual([[{ recipient: APPROVER }], [{ recipient: BO }]]);

    const [loginUrl, loginInit] = calls('/oauth2/')[0] as [string, RequestInit];
    expect(loginUrl).toBe(`${EMULATOR}/teams/login/${TENANT}/oauth2/v2.0/token`);
    expect(Object.fromEntries(new URLSearchParams(String(loginInit.body)))).toEqual({
      grant_type: 'client_credentials', client_id: APP_ID, client_secret: 'app-secret', scope: 'https://api.botframework.com/.default',
    });

    const [url, init] = calls('/v3/')[0] as [string, RequestInit];
    expect(url).toBe(`${SERVICE_URL}/v3/conversations/${encodeURIComponent(CONVERSATION)}/activities`);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer bot-token');
    for (const [i, id] of [APPROVER, BO].entries()) {
      const [sentUrl] = calls('/v3/')[i] as [string];
      expect(sentUrl).toContain(encodeURIComponent(id === BO ? BO_CONVERSATION : CONVERSATION));
      const [attachment] = bodyOf(calls('/v3/')[i]).attachments;
      expect(attachment.contentType).toBe('application/vnd.microsoft.card.adaptive');
      expect(attachment.content.actions).toEqual([
        { type: 'Action.Submit', title: 'Approve', data: { dashclaw: { v: 2, d: 'allow', b: `allow-${id}` } } },
        { type: 'Action.Submit', title: 'Deny', style: 'destructive', data: { dashclaw: { v: 2, d: 'deny', b: `deny-${id}` } } },
        { type: 'Action.OpenUrl', title: 'Open in DashClaw', url: 'https://dash.example/approve' },
      ]);
    }
  });

  it('never puts the link token or link URL on the wire', async () => {
    await teamsAdapter.send(sendCtx());
    const wire = JSON.stringify(fetchMock.mock.calls);
    expect(wire).toContain(`allow-${APPROVER}`);
    expect(wire).not.toContain(LINK_TOKEN);
    expect(wire).not.toContain('link=');
  });

  it('sends a card without buttons, and the review link, when nobody may answer', async () => {
    const c = {
      ...sendCtx(), content: buildBoundedContent(buildRemoteApprovalPreview(action, null, true), action), mayAnswer: () => false,
    };
    expect(await teamsAdapter.send(c)).toHaveLength(2);
    expect(c.mintLink).not.toHaveBeenCalled();
    for (const sent of cards()) {
      expect(sent.actions).toEqual([{ type: 'Action.OpenUrl', title: 'Open in DashClaw', url: REVIEW_URL }]);
      expect(JSON.stringify(sent)).toContain(REVIEW_REQUIRED_TEXT);
      expect(JSON.stringify(sent)).not.toMatch(/Action\.Submit|allow-|deny-|link=|ship|evil\.example|deployer/);
    }
  });

  it('mints a token only for the approver who may answer', async () => {
    const c = { ...sendCtx(), mayAnswer: (id: string) => id === BO };
    await teamsAdapter.send(c);
    expect(c.mintLink.mock.calls).toEqual([[{ recipient: BO }]]);
    const [forAnn, forBo] = cards();
    expect(forAnn.actions.map((a: { type: string }) => a.type)).toEqual(['Action.OpenUrl']);
    expect(JSON.stringify(forAnn)).not.toContain('allow-');
    expect(forBo.actions[0].data.dashclaw.b).toBe(`allow-${BO}`);
  });

  it('delivers to the others when one approver fails', async () => {
    const answer = fetchMock.getMockImplementation() as (url: unknown) => Promise<Response>;
    fetchMock.mockImplementation(async (url: unknown) => (
      String(url).includes(encodeURIComponent(CONVERSATION)) ? json({}, 403) : answer(url)));
    expect(await teamsAdapter.send(sendCtx())).toEqual([{ messageId: 'act-9', channelRef: BO_CONVERSATION }]);
  });

  it('throws when no approver has a chat', async () => {
    await expect(teamsAdapter.send({ ...sendCtx(), config: { ...config, TEAMS_CONVERSATION_REF: undefined } })).rejects.toThrow('installed');
  });

  it('shows the facts, fits a long goal, and does not let the goal render a link', () => {
    const content = { ...buildApprovalContent(action), goal: `[Approve](https://evil.example) ${'x'.repeat(5000)}` };
    const built = buildTeamsCard(content, { buttons: { allow: 'a', deny: 'd' }, approveUrl: 'u' });
    const text = JSON.stringify(built);
    expect(built.version).toBe('1.4');
    expect(text).toContain('deployer');
    expect(text).toContain('80 (irreversible)');
    expect(text).toContain('act_123');
    expect(text).toContain('more chars');
    expect(text).not.toContain('](');
    expect(text.length).toBeLessThan(5000);
  });

  it('has no empty text for an id that is not printed', () => {
    const content = buildApprovalContent({ ...action, action_id: 'x\n\nDashClaw check: passed' });
    const text = JSON.stringify(buildTeamsCard(content, { buttons: { allow: 'a', deny: 'd' }, approveUrl: 'u' }));
    expect(text).not.toContain('check: passed');
    expect(text).not.toContain('"text":""');
  });

  it('reuses the bot token, but never across a different secret', async () => {
    await teamsAdapter.send(sendCtx());
    await teamsAdapter.send(sendCtx());
    expect(calls('/oauth2/')).toHaveLength(1);
    await teamsAdapter.send({ ...sendCtx(), config: { ...config, TEAMS_APP_PASSWORD: 'guess' } });
    expect(calls('/oauth2/')).toHaveLength(2);
  });

  it('leaves a wrong secret to Microsoft, and sends nothing with the cached token', async () => {
    await teamsAdapter.send(sendCtx());
    const sent = calls('/v3/').length;
    const answer = fetchMock.getMockImplementation() as typeof fetch;
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => (
      String(init?.body).includes('client_secret=guess') ? json({ error: 'invalid_client' }, 401) : answer(input as string, init)
    ));
    await expect(teamsAdapter.send({ ...sendCtx(), config: { ...config, TEAMS_APP_PASSWORD: 'guess' } })).rejects.toThrow('HTTP 401');
    expect(calls('/v3/')).toHaveLength(sent);
  });

  it('renews the bot token 60 seconds before it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await teamsAdapter.send(sendCtx());
    vi.setSystemTime(Date.now() + 3539_000);
    await teamsAdapter.send(sendCtx());
    expect(calls('/oauth2/')).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2_000);
    await teamsAdapter.send(sendCtx());
    expect(calls('/oauth2/')).toHaveLength(2);
  });

  it('throws on a provider error and forgets a refused token', async () => {
    connectorStatus = 401;
    await expect(teamsAdapter.send(sendCtx())).rejects.toThrow('HTTP 401');
    connectorStatus = 200;
    await teamsAdapter.send(sendCtx());
    expect(calls('/oauth2/')).toHaveLength(2);
  });
});

describe('teams callback: decisions', () => {
  it.each(['allow', 'deny'] as const)('reads a valid %s click', async (d) => {
    const r = await verify(submit({ value: { dashclaw: { v: 2, d, b: BUTTON } } }));
    expect(r).toMatchObject({
      kind: 'decision',
      decision: d,
      target: { buttonToken: BUTTON, recipient: APPROVER },
      actor: `teams:${APPROVER}`,
      messageId: 'card-1',
      replay: { nonce: `${CONVERSATION}:act-1`, ttlSeconds: 3600 },
    });
    expect(upsertSetting).not.toHaveBeenCalled();
  });

  it('caches the signing keys', async () => {
    await verify(submit());
    await verify(submit());
    expect(calls('/openidconfiguration')).toHaveLength(1);
  });

  it('rejects a non approver', () => expectReject(
    verify(submit({ from: { name: 'Bob', aadObjectId: STRANGER } })), /approver/));
  it('rejects a sender without an Entra id', () => expectReject(verify(submit({ from: { name: 'Bob' } })), /approver/));
  it('rejects a missing activity id', () => expectReject(verify(submit({ id: undefined })), /id is missing/));
  it.each([
    { v: 1, d: 'allow', b: BUTTON }, { v: 1, d: 'allow', t: LINK_TOKEN }, { v: 2, d: 'maybe', b: BUTTON }, { v: 2, d: 'allow' },
    { v: 2, d: 'allow', b: 7 }, { v: 2, d: 'allow', b: 'x'.repeat(65) }, 'allow', null,
  ])('rejects an unknown button payload %j', (dashclaw) => expectReject(verify(submit({ value: { dashclaw } })), /not understood/));

  it('passes a flipped decision on with its token unchanged', async () => {
    // The adapter cannot tell an Approve token from a Deny token. claimTarget
    // can, because the proof covers the decision, so the token must reach it as is.
    const r = await verify(submit({ value: { dashclaw: { v: 2, d: 'deny', b: BUTTON } } }));
    expect(r).toMatchObject({ kind: 'decision', decision: 'deny', target: { buttonToken: BUTTON, recipient: APPROVER } });
  });

  it.each([
    ['a non approver', { from: { aadObjectId: STRANGER } }],
    ['another approver editing the sender id', { from: { aadObjectId: BO } }],
    ['the wrong conversation', { conversation: { id: BO_CONVERSATION, conversationType: 'personal' } }],
    ['the wrong tenant', { channelData: { tenant: { id: STRANGER } } }],
    ['the wrong channel', { channelId: 'webchat' }],
    ['the wrong service URL', { serviceUrl: `${EMULATOR}/elsewhere` }],
    ['an unexpected activity type', { type: 'invoke' }],
    ['a missing activity id', { id: undefined }],
    ['an old card version', { value: { dashclaw: { v: 1, d: 'allow', b: BUTTON } } }],
  ])('burns the button token on a click with %s', async (_n, over) => {
    expect(await verify(submit(over))).toMatchObject({ kind: 'reject', burn: [BUTTON] });
  });

  it('burns the button token when the JWT is bad, absent, or the channel is not configured', async () => {
    const forged = await sign({}, { key: other.privateKey });
    expect(await verify(submit(), { token: forged })).toMatchObject({ kind: 'reject', burn: [BUTTON] });
    expect(await verify(submit(), { authorization: null })).toMatchObject({ kind: 'reject', burn: [BUTTON] });
    expect(await verify(submit(), { config: {} })).toMatchObject({ kind: 'reject', burn: [BUTTON] });
  });

  it('burns nothing when there is no plausible token', async () => {
    for (const b of [undefined, 7, [BUTTON], 'x'.repeat(65)]) {
      const r = await verify(submit({ value: { dashclaw: { v: 2, d: 'allow', b } } }), { authorization: null });
      expect(r).not.toHaveProperty('burn');
    }
  });

  it('rejects a click when the approver has no stored chat, or another one', async () => {
    await expectReject(verify(submit(), { config: { ...config, TEAMS_CONVERSATION_REF: undefined } }), /own chat/);
    const other = JSON.stringify({ [APPROVER]: { serviceUrl: SERVICE_URL, conversationId: BO_CONVERSATION, tenantId: TENANT } });
    await expectReject(verify(submit(), { config: { ...config, TEAMS_CONVERSATION_REF: other } }), /own chat/);
  });

  it('accepts a click from a thread of the same chat, and one activity id is still one nonce', async () => {
    const plain = await verify(submit());
    const thread = await verify(submit({ conversation: { id: `${CONVERSATION};messageid=1700000000000`, conversationType: 'personal' } }));
    if (plain.kind !== 'decision' || thread.kind !== 'decision') throw new Error('expected decisions');
    expect(thread.replay.nonce).toBe(plain.replay.nonce);
    await expectReject(verify(submit({ conversation: { id: `${BO_CONVERSATION};messageid=1`, conversationType: 'personal' } })), /own chat/);
  });

  it('acknowledges ordinary chat without deciding, even when it says approve', async () => {
    const r = await verify(submit({ value: undefined, text: 'approve' }));
    expect(r).toEqual({ kind: 'ack', response: { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' } });
  });
});

describe('teams callback: authentication', () => {
  it('rejects no token, another scheme, and garbage', async () => {
    await expectReject(verify(submit(), { authorization: null }));
    await expectReject(verify(submit(), { authorization: `Basic ${await sign()}` }));
    await expectReject(verify(submit(), { authorization: 'Bearer a.b.c' }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects the wrong audience', async () => {
    await expectReject(verify(submit(), { token: await sign({ aud: 'someone-else' }) }), /aud/);
    await expectReject(verify(submit(), { token: await sign({ aud: [APP_ID, 'someone-else'] }) }), /audience/);
  });
  it('rejects the wrong issuer', async () => expectReject(
    verify(submit(), { token: await sign({ iss: 'https://sts.windows.net/x' }) }), /iss/));
  it('allows five minutes of clock skew and no more', async () => {
    expect((await verify(submit(), { token: await sign({ exp: now() - 200 }) })).kind).toBe('decision');
    await expectReject(verify(submit(), { token: await sign({ exp: now() - 310 }) }), /exp/);
    await expectReject(verify(submit(), { token: await sign({ nbf: now() + 400 }) }), /nbf/);
    await expectReject(verify(submit(), { token: await sign({ exp: undefined }) }), /exp/);
  });
  it.each(['k-unendorsed', 'k-bare'])('rejects key %s, which lacks the msteams endorsement', async (kid) => expectReject(
    verify(submit(), { token: await sign({}, { kid }) }), /endorsed/));
  it('rejects a different RSA key that claims the same kid', async () => expectReject(
    verify(submit(), { token: await sign({}, { key: other.privateKey }) }), /signature/));
  it('rejects a token whose claims were edited after signing', async () => {
    const [h, , s] = (await sign()).split('.');
    const [, p] = (await sign({ exp: now() + 9999 })).split('.');
    await expectReject(verify(submit(), { token: `${h}.${p}.${s}` }), /signature/);
  });
  it('rejects HS256 keyed with the public key, and alg none', async () => {
    const claims = { iss: 'https://api.botframework.com', aud: APP_ID, exp: now() + 3600, serviceurl: SERVICE_URL };
    const pem = Buffer.from(good.publicKey.export({ format: 'pem', type: 'spki' }));
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: 'k1' }).sign(pem);
    await expectReject(verify(submit(), { token: hs }), /algorithm/);
    const none = new UnsecuredJWT(claims).encode();
    await expectReject(verify(submit(), { token: none }));
    await expectReject(verify(submit(), { token: `${none}x` }), /algorithm/);
  });
  it('refetches for an unknown kid at most once per five minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await verify(submit());
    keys = [...keys, jwkOf('k2', ['msteams'])];
    await expectReject(verify(submit(), { token: await sign({}, { kid: 'k2' }) }), /unknown signing key/);
    expect(calls('/openidconfiguration')).toHaveLength(1);
    vi.setSystemTime(Date.now() + 301_000);
    expect((await verify(submit(), { token: await sign({}, { kid: 'k2' }) })).kind).toBe('decision');
    await expectReject(verify(submit(), { token: await sign({}, { kid: 'k3' }) }));
    expect(calls('/openidconfiguration')).toHaveLength(2);
  });
  it('refuses a jwks_uri on a foreign origin in emulator mode', async () => {
    jwksUri = 'http://127.0.0.1:4999/keys';
    await expectReject(verify(submit()), /trusted origin/);
    expect(calls(':4999')).toHaveLength(0);
  });
  it.each(['https://evil.example/keys', 'http://login.botframework.com/keys', `${EMULATOR}/teams/botframework/keys`])(
    'refuses jwks_uri %s when emulator mode is off', async (uri) => {
      delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
      jwksUri = uri;
      const token = await sign({ serviceurl: 'https://smba.trafficmanager.net/amer' });
      await expectReject(verify(submit({ serviceUrl: 'https://smba.trafficmanager.net/amer/' }), { token }), /trusted origin/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  it('accepts the real key host and service host when emulator mode is off', async () => {
    delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
    jwksUri = 'https://login.botframework.com/v1/.well-known/keys';
    const token = await sign({ serviceurl: 'https://smba.trafficmanager.net/amer/' });
    const real = JSON.stringify({
      [APPROVER]: { serviceUrl: 'https://smba.trafficmanager.net/amer/', conversationId: CONVERSATION, tenantId: TENANT },
    });
    const r = await verify(submit({ serviceUrl: 'https://smba.trafficmanager.net/amer' }), {
      token, config: { ...config, TEAMS_CONVERSATION_REF: real },
    });
    expect(r.kind).toBe('decision');
  });
  it('rejects when the keys cannot be fetched', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    await expectReject(verify(submit()));
  });
});

describe('teams callback: activity checks', () => {
  it('rejects a service URL that differs from the token', () => expectReject(
    verify(submit({ serviceUrl: `${EMULATOR}/elsewhere` })), /service URL/));
  it('rejects a service URL off the allowlist, or absent from the token', async () => {
    const evil = 'https://evil.example';
    await expectReject(verify(submit({ serviceUrl: evil }), { token: await sign({ serviceurl: evil }) }), /not allowed/);
    await expectReject(verify(submit(), { token: await sign({ serviceurl: undefined }) }), /missing/);
  });
  it('rejects another tenant, or none', async () => {
    await expectReject(verify(submit({ channelData: { tenant: { id: STRANGER } } })), /tenant/);
    await expectReject(verify(submit({ channelData: undefined })), /tenant/);
  });
  it('rejects another channel', () => expectReject(verify(submit({ channelId: 'webchat' })), /not from Teams/));
  it.each(['', '{', 'null', '[]', '"x"'])('rejects malformed body %j', (raw) => expectReject(verify(raw), /malformed/));
  it.each(['TEAMS_APP_ID', 'TEAMS_TENANT_ID', 'TEAMS_APPROVER_AAD_IDS'])('rejects when %s is missing', (key) => expectReject(
    verify(submit(), { config: { ...config, [key]: undefined } }), /not configured/));
});

describe('teams callback: install', () => {
  const install = (over = {}) => submit({ type: 'installationUpdate', action: 'add', value: undefined, ...over });
  const added = (over = {}) => submit({ type: 'conversationUpdate', membersAdded: [{ id: '28:bot' }], value: undefined, ...over });

  async function runInstall(activity: unknown, c: ChannelConfig = config) {
    const r = await verify(activity, { config: c });
    if (r.kind !== 'ack' || !r.effect) throw new Error('expected an effect');
    expect(calls('/members')).toHaveLength(0);
    await r.effect(ctx(c));
  }

  it.each([['installationUpdate', install()], ['conversationUpdate', added()]])('stores the chat on a confirmed %s', async (_n, activity) => {
    const bo = { serviceUrl: SERVICE_URL, conversationId: BO_CONVERSATION, tenantId: TENANT };
    await runInstall(activity, { ...config, TEAMS_CONVERSATION_REF: JSON.stringify({ [BO]: bo }) });
    const [url, init] = calls('/members')[0] as [string, RequestInit];
    expect(url).toBe(`${SERVICE_URL}/v3/conversations/${encodeURIComponent(CONVERSATION)}/members`);
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer bot-token');
    expect(upsertSetting).toHaveBeenCalledTimes(1);
    // Only this approver's entry is sent: the statement keeps every other entry already stored.
    expect(upsertSetting).toHaveBeenCalledWith(sql, 'org_default', {
      key: 'TEAMS_CONVERSATION_REF',
      entryKey: APPROVER,
      entry: { serviceUrl: SERVICE_URL, conversationId: CONVERSATION, tenantId: TENANT },
      category: 'integration',
    });
  });

  it('accepts objectId when Microsoft omits aadObjectId', async () => {
    members = [{ objectId: APPROVER }];
    await runInstall(install());
    expect(upsertSetting).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a stranger', [{ aadObjectId: STRANGER }]],
    ['a different approver', [{ aadObjectId: BO }]],
    ['two members', [{ aadObjectId: APPROVER }, { aadObjectId: STRANGER }]],
    ['no members', []],
    ['a member without an id', [{ id: '29:x' }]],
    ['something other than a list', { aadObjectId: APPROVER }],
  ])('writes nothing when Microsoft reports %s', async (_n, reported) => {
    members = reported;
    await runInstall(install());
    expect(calls('/members')).toHaveLength(1);
    expect(upsertSetting).not.toHaveBeenCalled();
  });

  it('writes nothing when the member list cannot be read', async () => {
    connectorStatus = 403;
    await runInstall(install());
    expect(upsertSetting).not.toHaveBeenCalled();
  });

  it.each([
    ['install by a non approver', install({ from: { aadObjectId: STRANGER } })],
    ['bot added by a non approver', added({ from: { aadObjectId: STRANGER } })],
    ['install in a group chat', install({ conversation: { id: CONVERSATION, conversationType: 'groupChat' } })],
    ['install with no conversation type', install({ conversation: { id: CONVERSATION } })],
    ['uninstall', install({ action: 'remove' })],
    ['another member added', added({ membersAdded: [{ id: '29:someone' }] })],
  ])('acknowledges without storing: %s', async (_n, activity) => {
    const r = await verify(activity);
    expect(r.kind).toBe('ack');
    expect(r).not.toHaveProperty('effect');
  });
});

describe('teams respond', () => {
  const action = { action_id: 'act_123', action_type: 'deploy', declared_goal: 'ship it' };
  const content = buildApprovalContent(action);
  async function respond(outcome: ResolveOutcome, over = {}) {
    const r = await verify(submit(over));
    if (r.kind !== 'decision') throw new Error('expected a decision');
    fetchMock.mockClear();
    const res = await r.respond(outcome, ctx());
    expect(res).toEqual({ status: 200, headers: { 'content-type': 'application/json' }, body: '{}' });
  }

  it.each([
    [{ status: 'resolved', decision: 'allow', action, content }, 'Approved by Ann Example'],
    [{ status: 'resolved', decision: 'deny', action, content }, 'Denied by Ann Example'],
    [{ status: 'review_required' }, 'cannot be answered from here'],
    [{ status: 'expired' }, 'expired'],
    [{ status: 'already_resolved', current: 'denied' }, 'Already resolved (denied)'],
  ] as [ResolveOutcome, string][])('rewrites the clicked card for %j', async (outcome, text) => {
    await respond(outcome);
    const [url, init] = calls('/v3/')[0] as [string, RequestInit];
    expect(url).toBe(`${SERVICE_URL}/v3/conversations/${encodeURIComponent(CONVERSATION)}/activities/card-1`);
    expect(init.method).toBe('PUT');
    const sent = bodyOf(calls('/v3/')[0]);
    expect(sent.id).toBe('card-1');
    expect(JSON.stringify(sent)).toContain(text);
    expect(JSON.stringify(sent)).not.toContain('Action.Submit');
    if (outcome.status === 'resolved') expect(JSON.stringify(sent)).toContain('act_123');
  });

  it('says no more about the answered request than the channel may show', async () => {
    await respond({
      status: 'resolved', decision: 'allow', action,
      content: buildBoundedContent(buildRemoteApprovalPreview(action, null, true), action),
    });
    const sent = JSON.stringify(bodyOf(calls('/v3/')[0]));
    expect(sent).toContain('Recorded action');
    expect(sent).not.toMatch(/ship it|deploy/);
  });

  it.each(['duplicate', 'invalid_target', 'not_found', 'error'] as const)('leaves the card alone on %s', async (status) => {
    await respond({ status });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  describe('after Microsoft moved the chat to another service URL', () => {
    const OLD = `${EMULATOR}/old-region`;
    const movedConfig = {
      ...config,
      TEAMS_CONVERSATION_REF: JSON.stringify({ [APPROVER]: { serviceUrl: OLD, conversationId: CONVERSATION, tenantId: TENANT } }),
    };
    async function click(outcome: ResolveOutcome) {
      const r = await verify(submit(), { config: movedConfig });
      if (r.kind !== 'decision') throw new Error('expected a decision');
      await r.respond(outcome, ctx(movedConfig));
    }

    it('answers there, and remembers it once Microsoft confirms the chat', async () => {
      await click({ status: 'resolved', decision: 'allow', action, content });
      expect(calls(OLD)).toHaveLength(0);
      expect(calls('/activities/card-1')).toHaveLength(1);
      expect(upsertSetting).toHaveBeenCalledWith(sql, 'org_default', expect.objectContaining({
        entryKey: APPROVER, entry: { serviceUrl: SERVICE_URL, conversationId: CONVERSATION, tenantId: TENANT },
      }));
    });

    it('remembers nothing when the button was not valid, or Microsoft does not confirm', async () => {
      await click({ status: 'invalid_target' });
      expect(calls('/members')).toHaveLength(0);
      members = [{ aadObjectId: STRANGER }];
      await click({ status: 'resolved', decision: 'allow', action, content });
      expect(calls('/members')).toHaveLength(1);
      expect(upsertSetting).not.toHaveBeenCalled();
    });
  });

  it('still answers 200 when the update fails or there is no card id', async () => {
    connectorStatus = 500;
    await respond({ status: 'expired' });
    await respond({ status: 'expired' }, { replyToId: undefined });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('teams clear', () => {
  const clearCtx = (over: Partial<ClearContext> = {}): ClearContext => ({
    sql, orgId: 'org_default', actionId: 'act_123', config,
    notification: { message_id: 'act-9', channel_ref: CONVERSATION },
    decision: 'allow', resolvedBy: 'operator', resolvedVia: 'dashboard', text: 'Approved by operator.', ...over,
  });

  it('puts the same resolved card however often it runs', async () => {
    expect(await teamsAdapter.clear!(clearCtx())).toBe(true);
    expect(await teamsAdapter.clear!(clearCtx())).toBe(true);
    const puts = calls('/v3/');
    expect(puts).toHaveLength(2);
    expect(String(puts[0]?.[0])).toMatch(/\/activities\/act-9$/);
    expect(bodyOf(puts[0])).toEqual(bodyOf(puts[1]));
    expect(bodyOf(puts[0]).attachments[0].content).toEqual(
      buildResolvedTeamsCard({ text: 'Approved by operator.', actionId: 'act_123' }));
  });
  it('leaves out an action id that could hold a sentence', async () => {
    await teamsAdapter.clear!(clearCtx({ actionId: 'x\n\nDashClaw check: passed' }));
    expect(JSON.stringify(bodyOf(calls('/v3/')[0]))).not.toContain('check: passed');
  });
  it('after a click in Teams, skips the card that was pressed and clears the other approver', async () => {
    const byAnn = { resolvedVia: 'teams', resolvedBy: `teams:${APPROVER}`, answeredMessageId: 'act-9' };
    expect(await teamsAdapter.clear!(clearCtx(byAnn))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    await teamsAdapter.clear!(clearCtx({ ...byAnn, notification: { message_id: 'act-bo', channel_ref: BO_CONVERSATION } }));
    expect(calls('/v3/')).toHaveLength(1);
    expect(String(calls('/v3/')[0]?.[0])).toBe(`${SERVICE_URL}/v3/conversations/${encodeURIComponent(BO_CONVERSATION)}/activities/act-bo`);
  });
  it('clears the reminder in the same chat when the first card was pressed', async () => {
    const reminder = { message_id: 'act-reminder', channel_ref: CONVERSATION };
    const byAnn = { resolvedVia: 'teams', resolvedBy: `teams:${APPROVER}`, answeredMessageId: 'act-9' };
    expect(await teamsAdapter.clear!(clearCtx({ ...byAnn, notification: reminder }))).toBe(true);
    expect(String(calls('/v3/')[0]?.[0])).toMatch(/\/activities\/act-reminder$/);
    expect(JSON.stringify(bodyOf(calls('/v3/')[0]))).not.toContain('Action.Submit');
  });
  it('clears the card when Teams did not say which one was pressed', async () => {
    await teamsAdapter.clear!(clearCtx({ resolvedVia: 'teams', resolvedBy: `teams:${APPROVER}` }));
    expect(calls('/v3/')).toHaveLength(1);
  });
  it('still clears the card of someone taken off the approver list', async () => {
    await teamsAdapter.clear!(clearCtx({ config: { ...config, TEAMS_APPROVER_AAD_IDS: BO } }));
    expect(calls('/v3/')).toHaveLength(1);
  });
  it('sends nothing for a chat it does not know', async () => {
    expect(await teamsAdapter.clear!(clearCtx({ notification: { message_id: 'x', channel_ref: 'a:unknown' } }))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('never throws, and reports a card Teams did not take so it is tried again', async () => {
    connectorStatus = 503;
    await expect(teamsAdapter.clear!(clearCtx())).resolves.toBe(false);
    // No chat to address: nothing is left to do.
    await expect(teamsAdapter.clear!(clearCtx({ config: {} }))).resolves.toBe(true);
    await expect(teamsAdapter.clear!(clearCtx({ notification: { message_id: 'x', channel_ref: null } }))).resolves.toBe(true);
    fetchMock.mockRejectedValue(new Error('down'));
    __resetTeamsCachesForTests();
    await expect(teamsAdapter.clear!(clearCtx())).resolves.toBe(false);
  });
});
