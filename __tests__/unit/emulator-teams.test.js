import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4022;
const ACTION = 'act_7b1d2c3e-0a4f-4c8b-9d6e-5f4a3b2c1d0e';
const CARD_TYPE = 'application/vnd.microsoft.card.adaptive';

/** A stand in for DashClaw that keeps what the emulator sends it. */
function startDashclawStub() {
  const received = [];
  let respond = () => ({ status: 200, body: '{}' });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      received.push(entry);
      const out = await respond(entry);
      res.writeHead(out.status ?? 200, out.headers ?? {});
      res.end(out.body ?? '');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      received,
      url: `http://127.0.0.1:${server.address().port}`,
      respondWith(fn) { respond = fn; },
      close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
    }));
  });
}

/** The card app/lib/approval-channels/teams.ts posts to one approver. */
function approvalCard(buttonToken, actionId = ACTION) {
  const text = (value, extra = {}) => ({ type: 'TextBlock', text: value, wrap: true, ...extra });
  return {
    type: 'message',
    attachments: [{
      contentType: CARD_TYPE,
      content: {
        type: 'AdaptiveCard',
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        version: '1.4',
        body: [
          text('DashClaw approval needed', { weight: 'bolder', size: 'medium' }),
          text('Deletes the production database.'),
          { type: 'FactSet', facts: [{ title: 'Agent', value: 'deploy-bot' }, { title: 'Action', value: 'deploy' }, { title: 'Risk', value: '85 (irreversible)' }] },
          text('psql -c "drop database prod"', { fontType: 'monospace' }),
          text(actionId, { isSubtle: true, size: 'small' }),
        ],
        actions: [
          { type: 'Action.Submit', title: 'Approve', data: { dashclaw: { v: 2, d: 'allow', b: `${buttonToken}.allow` } } },
          { type: 'Action.Submit', title: 'Deny', style: 'destructive', data: { dashclaw: { v: 2, d: 'deny', b: `${buttonToken}.deny` } } },
          { type: 'Action.OpenUrl', title: 'Open in DashClaw', url: 'http://localhost:3000/approve' },
        ],
      },
    }],
  };
}

function resolvedCard(text, actionId = ACTION) {
  return {
    type: 'message',
    attachments: [{
      contentType: CARD_TYPE,
      content: {
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          { type: 'TextBlock', text, wrap: true, weight: 'bolder' },
          { type: 'TextBlock', text: actionId, wrap: true, isSubtle: true, size: 'small' },
        ],
      },
    }],
  };
}

describe('Microsoft Teams emulator', () => {
  let hub;
  let stub;
  let env;
  let jwks;
  let botToken;
  let refusedInstall;
  let prepared;
  let installRequests;
  let chats;

  const call = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const res = await fetch(`${hub.url}${path}`, { method, headers: { connection: 'close', ...headers }, body });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, data };
  };
  const control = (path, body) => call(path, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : {});
  const signIn = (fields = {}, tenant = env.TEAMS_TENANT_ID) => call(`/teams/login/${tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials', client_id: env.TEAMS_APP_ID, client_secret: env.TEAMS_APP_PASSWORD,
      scope: 'https://api.botframework.com/.default', ...fields,
    }).toString(),
  });
  const connector = (conversationId, path, { method = 'GET', body, token = botToken } = {}) => call(
    `/teams/amer/v3/conversations/${encodeURIComponent(conversationId)}/${path}`,
    {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  const messages = async () => (await control('/_control/state?channel=teams')).data.messages;

  /** Check a Bot Framework JWT with node:crypto and the published key set. No DashClaw code involved. */
  const readJwt = (entry) => {
    const token = /^Bearer (.+)$/.exec(entry.headers.authorization)[1];
    const [head, body, signature] = token.split('.');
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    const jwk = jwks.keys.find((key) => key.kid === header.kid) ?? null;
    const valid = jwk !== null && crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${head}.${body}`),
      crypto.createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' }),
      Buffer.from(signature, 'base64url'),
    );
    return { header, claims: JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), jwk, valid };
  };

  /** One card in Ann's chat and one in Bo's, each with its own button token. */
  const sendCards = async () => {
    const ann = (await connector(chats.ann, 'activities', { method: 'POST', body: approvalCard('token-for-ann') })).data.id;
    const bo = (await connector(chats.bo, 'activities', { method: 'POST', body: approvalCard('token-for-bo') })).data.id;
    return { ann, bo };
  };

  beforeAll(async () => {
    stub = await startDashclawStub();
    hub = await createHub({ port: PORT, dashclaw: stub.url, quiet: true });
    env = (await control('/_control/env')).data;
    jwks = (await call('/teams/botframework/.well-known/keys')).data;
    botToken = (await signIn()).data.access_token;

    // First DashClaw refuses the install, the way it would with a wrong app id.
    stub.respondWith(() => ({ status: 401, body: '{}' }));
    refusedInstall = (await control('/_control/prepare', {})).data.results.teams;
    stub.received.length = 0;

    // Now DashClaw accepts the install, and confirms each chat by asking who is in it.
    stub.respondWith(async (entry) => {
      const activity = entry.url === '/api/approval-channels/teams' ? JSON.parse(entry.body) : {};
      if (activity.type === 'installationUpdate' || activity.type === 'conversationUpdate') {
        await connector(activity.conversation.id, 'members');
      }
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' };
    });
    prepared = (await control('/_control/prepare', {})).data.results.teams;
    // prepare runs every channel's handshake. Only the Teams one is looked at here.
    installRequests = stub.received.splice(0).filter((entry) => entry.url === '/api/approval-channels/teams');
    chats = Object.fromEntries(prepared.detail.installed.map((entry) => [entry.person, entry.conversationId]));
  });

  afterAll(async () => {
    await hub.close();
    await stub.close();
  });

  beforeEach(async () => {
    await control('/_control/reset', {});
    stub.received.length = 0;
    stub.respondWith(() => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{}' }));
  });

  it('hands DashClaw the settings the Teams adapter reads', () => {
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(env.TEAMS_APP_ID).toMatch(guid);
    expect(env.TEAMS_TENANT_ID).toMatch(guid);
    expect(env.TEAMS_APP_PASSWORD.length).toBeGreaterThanOrEqual(32);
    const approvers = env.TEAMS_APPROVER_AAD_IDS.split(',');
    expect(approvers).toHaveLength(2);
    approvers.forEach((id) => expect(id).toMatch(guid));
  });

  it('signs the bot in with client credentials and refuses wrong ones the way Entra does', async () => {
    const good = await signIn();
    expect(good.status).toBe(200);
    expect(good.data).toMatchObject({ token_type: 'Bearer', expires_in: 3599 });
    expect(typeof good.data.access_token).toBe('string');

    const wrongSecret = await signIn({ client_secret: 'not-the-secret' });
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.data.error).toBe('invalid_client');
    expect(wrongSecret.data.error_description).toMatch(/^AADSTS7000215: Invalid client secret provided\./);
    expect(wrongSecret.data.error_codes).toEqual([7000215]);
    expect(wrongSecret.data.access_token).toBeUndefined();

    const wrongApp = await signIn({ client_id: '11111111-2222-4333-a444-555555555555' });
    expect(wrongApp.status).toBe(400);
    expect(wrongApp.data.error).toBe('unauthorized_client');
    expect(wrongApp.data.error_codes).toEqual([700016]);

    expect((await signIn({}, '99999999-2222-4333-a444-555555555555')).data.error_codes).toEqual([90002]);
    expect((await signIn({ grant_type: 'password' })).data.error).toBe('unsupported_grant_type');
    expect((await signIn({ scope: 'https://graph.microsoft.com/.default' })).data.error).toBe('invalid_scope');
  });

  it('publishes Bot Framework signing keys on the hub origin', async () => {
    const meta = (await call('/teams/botframework/.well-known/openidconfiguration')).data;
    expect(meta.issuer).toBe('https://api.botframework.com');
    expect(new URL(meta.jwks_uri).origin).toBe(hub.url);
    expect((await call(new URL(meta.jwks_uri).pathname)).data).toEqual(jwks);
    const teamsKeys = jwks.keys.filter((key) => key.endorsements.includes('msteams'));
    expect(teamsKeys).toHaveLength(1);
    expect(teamsKeys[0]).toMatchObject({ kty: 'RSA', use: 'sig', e: 'AQAB' });
    expect(typeof teamsKeys[0].kid).toBe('string');
    // No private parts leak into the published set.
    jwks.keys.forEach((key) => expect(Object.keys(key).sort()).toEqual(['e', 'endorsements', 'kid', 'kty', 'n', 'use', 'x5t']));
  });

  it('prepare() fails loudly when DashClaw refuses the install', () => {
    expect(refusedInstall.ok).toBe(false);
    expect(refusedInstall.error).toContain('DashClaw refused the Teams install for Ann Approver (HTTP 401, 401) and Bo Approver (HTTP 401, 401)');
  });

  it('refuses to post into a chat the bot was never added to', async () => {
    const fresh = await createHub({ port: PORT + 4, dashclaw: stub.url, quiet: true });
    try {
      const freshEnv = await (await fetch(`${fresh.url}/_control/env`, { headers: { connection: 'close' } })).json();
      const token = (await (await fetch(`${fresh.url}/teams/login/${freshEnv.TEAMS_TENANT_ID}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { connection: 'close', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials', client_id: freshEnv.TEAMS_APP_ID, client_secret: freshEnv.TEAMS_APP_PASSWORD,
          scope: 'https://api.botframework.com/.default',
        }).toString(),
      })).json()).access_token;
      const post = async (conversationId) => {
        const res = await fetch(`${fresh.url}/teams/amer/v3/conversations/${encodeURIComponent(conversationId)}/activities`, {
          method: 'POST',
          headers: { connection: 'close', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(approvalCard('t')),
        });
        return { status: res.status, data: await res.json() };
      };
      // Ann exists in this tenant, but has not added the bot. The chat id is derived the way the module derives it.
      const annChat = `a:1${fresh.secret('teams:chat:ann', 24)}`;
      expect(await post(annChat)).toEqual({
        status: 403, data: { error: { code: 'BotNotInConversationRoster', message: 'The bot is not part of the conversation roster.' } },
      });
      expect(await post('a:1nobody')).toEqual({ status: 404, data: { error: { code: 'ConversationNotFound', message: 'Conversation not found.' } } });
      // A token from one bot registration is worthless on another.
      const res = await fetch(`${fresh.url}/teams/amer/v3/conversations/${encodeURIComponent(annChat)}/members`, {
        headers: { connection: 'close', authorization: `Bearer ${botToken}` },
      });
      expect(res.status).toBe(401);
    } finally {
      await fresh.close();
    }
  });

  it('prepare() sends the signed install activities of a personal chat for every person', () => {
    expect(prepared.ok).toBe(true);
    expect(prepared.detail.serviceUrl).toBe(`${hub.url}/teams/amer/`);
    expect(prepared.detail.installed.map((entry) => [entry.person, entry.approver, entry.statuses, entry.membersQueried])).toEqual([
      ['ann', true, [200, 200], true],
      ['bo', true, [200, 200], true],
      ['mallory', false, [200, 200], true],
    ]);
    expect(prepared.detail.installed.slice(0, 2).map((entry) => entry.aadObjectId)).toEqual(env.TEAMS_APPROVER_AAD_IDS.split(','));

    expect(installRequests).toHaveLength(6);
    const [joined, installed] = installRequests.map((entry) => ({ entry, activity: JSON.parse(entry.body) }));
    expect(joined.entry.url).toBe('/api/approval-channels/teams');
    expect(joined.activity.type).toBe('conversationUpdate');
    // The bot itself is the member that was added.
    expect(joined.activity.membersAdded).toEqual([{ id: joined.activity.recipient.id }]);
    expect(joined.activity.recipient.id).toBe(`28:${env.TEAMS_APP_ID}`);
    expect(installed.activity).toMatchObject({ type: 'installationUpdate', action: 'add' });
    for (const { entry, activity } of [joined, installed]) {
      expect(activity).toMatchObject({
        channelId: 'msteams',
        serviceUrl: `${hub.url}/teams/amer/`,
        from: { aadObjectId: env.TEAMS_APPROVER_AAD_IDS.split(',')[0] },
        conversation: { conversationType: 'personal', tenantId: env.TEAMS_TENANT_ID, id: chats.ann },
        channelData: { tenant: { id: env.TEAMS_TENANT_ID } },
      });
      const jwt = readJwt(entry);
      expect(jwt.valid).toBe(true);
      expect(jwt.header).toMatchObject({ alg: 'RS256', typ: 'JWT' });
      expect(jwt.jwk.endorsements).toContain('msteams');
      expect(jwt.claims).toMatchObject({ iss: 'https://api.botframework.com', aud: env.TEAMS_APP_ID, serviceurl: `${hub.url}/teams/amer/` });
      expect(jwt.claims.exp).toBeGreaterThan(Date.now() / 1000);
    }
  });

  it('lists the one real member of a personal chat, and only to the bot', async () => {
    const members = await connector(chats.ann, 'members');
    expect(members.status).toBe(200);
    expect(members.data).toHaveLength(1);
    expect(members.data[0]).toMatchObject({ name: 'Ann Approver', aadObjectId: env.TEAMS_APPROVER_AAD_IDS.split(',')[0] });
    expect(members.data[0].id).toMatch(/^29:/);
    expect((await connector(chats.mallory, 'members')).data[0].name).toBe('Mallory Member');

    for (const token of [null, 'made-up', env.TEAMS_APP_PASSWORD, `${botToken.slice(0, -2)}xx`]) {
      const refused = await connector(chats.ann, 'members', { token });
      expect(refused.status).toBe(401);
      expect(refused.data).toEqual({ message: 'Authorization has been denied for this request.' });
    }
    expect((await connector('a:1nobody', 'members')).status).toBe(404);
  });

  it('accepts a card for each approver and shows whose chat it is in', async () => {
    const ann = await connector(chats.ann, 'activities', { method: 'POST', body: approvalCard('token-for-ann') });
    expect(ann.status).toBe(201);
    expect(typeof ann.data.id).toBe('string');
    const bo = await connector(chats.bo, 'activities', { method: 'POST', body: approvalCard('token-for-bo') });
    expect(bo.data.id).not.toBe(ann.data.id);

    const views = await messages();
    expect(views.map((view) => view.from)).toEqual(["Ann Approver's chat with DashClaw", "Bo Approver's chat with DashClaw"]);
    expect(views[0]).toMatchObject({
      id: ann.data.id,
      actionId: ACTION,
      state: 'pending',
      title: 'DashClaw approval needed',
      lines: ['Deletes the production database.', 'Agent: deploy-bot', 'Action: deploy', 'Risk: 85 (irreversible)'],
      code: 'psql -c "drop database prod"',
      footer: ACTION,
      buttons: [{ label: 'Approve', decision: 'allow', style: 'primary' }, { label: 'Deny', decision: 'deny', style: 'danger' }],
      links: [{ label: 'Open in DashClaw', href: 'http://localhost:3000/approve' }],
      owner: 'ann',
      conversationId: chats.ann,
    });
    const delivered = (await control('/_control/timeline')).data.events.filter((event) => event.kind === 'delivered');
    expect(delivered.map((event) => [event.actionId, event.messageId, event.owner])).toEqual([[ACTION, ann.data.id, 'ann'], [ACTION, bo.data.id, 'bo']]);
  });

  it('refuses what Teams refuses: no token, a bad body, a card that is too large', async () => {
    const card = approvalCard('t');
    expect((await connector(chats.ann, 'activities', { method: 'POST', body: card, token: 'wrong' })).status).toBe(401);
    expect((await connector(chats.ann, 'activities', { method: 'POST', body: { text: 'no type' } })).status).toBe(400);
    expect((await connector(chats.ann, 'activities', { method: 'POST', body: { type: 'message' } })).status).toBe(400);
    card.attachments[0].content.body[3].text = 'x'.repeat(30 * 1024);
    const big = await connector(chats.ann, 'activities', { method: 'POST', body: card });
    expect(big.status).toBe(413);
    expect(big.data.error.code).toBe('MessageSizeTooBig');
    expect((await connector(chats.ann, 'activities/1700000000000', { method: 'PUT', body: resolvedCard('x') })).status).toBe(404);
    expect(await messages()).toEqual([]);
  });

  it('sends a click as the message activity Teams sends for Action.Submit', async () => {
    const cards = await sendCards();
    const first = await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow' });
    expect(first.data.result).toMatchObject({ status: 200, from: 'ann', cardOwner: 'ann', messageId: cards.ann });

    const [entry] = stub.received;
    expect(entry.url).toBe('/api/approval-channels/teams');
    expect(entry.headers['content-type']).toContain('application/json');
    const jwt = readJwt(entry);
    expect(jwt.valid).toBe(true);
    expect(jwt.jwk.endorsements).toContain('msteams');
    expect(jwt.claims).toMatchObject({ iss: 'https://api.botframework.com', aud: env.TEAMS_APP_ID, serviceurl: `${hub.url}/teams/amer/` });
    expect(jwt.claims.exp).toBeGreaterThan(Date.now() / 1000);

    const activity = JSON.parse(entry.body);
    expect(activity).toMatchObject({
      type: 'message',
      channelId: 'msteams',
      serviceUrl: `${hub.url}/teams/amer/`,
      replyToId: cards.ann,
      // Exactly the data of the stored button.
      value: { dashclaw: { v: 2, d: 'allow', b: 'token-for-ann.allow' } },
      from: { name: 'Ann Approver', aadObjectId: env.TEAMS_APPROVER_AAD_IDS.split(',')[0] },
      conversation: { id: chats.ann, conversationType: 'personal', tenantId: env.TEAMS_TENANT_ID },
      channelData: { tenant: { id: env.TEAMS_TENANT_ID } },
    });
    expect(activity.text).toBeUndefined();

    // Bo answers from his own chat with his own token. Each click has its own activity id.
    await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'deny', as: 'bo' });
    const second = JSON.parse(stub.received[1].body);
    expect(second.value).toEqual({ dashclaw: { v: 2, d: 'deny', b: 'token-for-bo.deny' } });
    expect(second.conversation.id).toBe(chats.bo);
    expect(second.replyToId).toBe(cards.bo);
    expect(second.id).not.toBe(activity.id);

    // Nothing is cleared until DashClaw rewrites the cards.
    expect((await messages()).map((view) => view.state)).toEqual(['pending', 'pending']);
  });

  it("clears each approver's card only when DashClaw rewrites it", async () => {
    const cards = await sendCards();
    const put = await connector(chats.ann, `activities/${cards.ann}`, { method: 'PUT', body: resolvedCard('Approved by Ann Approver') });
    expect(put.status).toBe(200);
    expect(put.data).toEqual({ id: cards.ann });
    let views = await messages();
    expect(views[0]).toMatchObject({ state: 'cleared', resolvedText: 'Approved by Ann Approver', buttons: [], title: null, footer: ACTION });
    expect(views[1].state).toBe('pending');

    // Resolved by Ann clears Bo's card too, once DashClaw says so.
    await connector(chats.bo, `activities/${cards.bo}`, { method: 'PUT', body: resolvedCard('Approved by Ann Approver (Teams). No action needed here.') });
    views = await messages();
    expect(views[1]).toMatchObject({ state: 'cleared', owner: 'bo' });
    const cleared = (await control('/_control/timeline')).data.events.filter((event) => event.kind === 'cleared');
    expect(cleared.map((event) => event.owner)).toEqual(['ann', 'bo']);

    // A card id from one chat does not exist in another.
    expect((await connector(chats.mallory, `activities/${cards.ann}`, { method: 'PUT', body: resolvedCard('x') })).status).toBe(404);
    const none = await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow' });
    expect(none.status).toBe(422);
    expect(none.data.error).toContain('no pending approval card');
  });

  it("as: 'intruder' sends a stolen button token from the intruder's own chat, properly signed", async () => {
    const cards = await sendCards();
    const { data } = await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow', as: 'intruder' });
    expect(data.result).toMatchObject({ from: 'mallory', cardOwner: 'ann' });
    const [entry] = stub.received;
    expect(readJwt(entry).valid).toBe(true);
    const activity = JSON.parse(entry.body);
    expect(activity.value).toEqual({ dashclaw: { v: 2, d: 'allow', b: 'token-for-ann.allow' } });
    expect(activity.replyToId).toBe(cards.ann);
    expect(activity.from.name).toBe('Mallory Member');
    expect(env.TEAMS_APPROVER_AAD_IDS.split(',')).not.toContain(activity.from.aadObjectId);
    expect(activity.conversation).toMatchObject({ id: chats.mallory, conversationType: 'personal' });
    expect([chats.ann, chats.bo]).not.toContain(activity.conversation.id);
  });

  it("tamper: 'bad_signature' signs with a key that is not in the published set", async () => {
    await sendCards();
    stub.respondWith(() => ({ status: 401, body: '{"error":"Unauthorized"}' }));
    const { data } = await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow', tamper: 'bad_signature' });
    const jwt = readJwt(stub.received[0]);
    // It names the real key, and does not verify under it.
    expect(jwt.jwk.endorsements).toContain('msteams');
    expect(jwt.valid).toBe(false);
    expect(jwt.claims.exp).toBeGreaterThan(Date.now() / 1000);
    expect(data.result).toMatchObject({ status: 401, reply: 'Unable to reach app. Please try again.' });
  });

  it("tamper: 'stale' sends a JWT that expired two hours ago under a valid signature", async () => {
    await sendCards();
    await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow', tamper: 'stale' });
    const jwt = readJwt(stub.received[0]);
    expect(jwt.valid).toBe(true);
    const expiredFor = Date.now() / 1000 - jwt.claims.exp;
    expect(expiredFor).toBeGreaterThan(7190);
    expect(expiredFor).toBeLessThan(7210);
    expect(jwt.claims.nbf).toBeLessThan(jwt.claims.exp);
  });

  it("tamper: 'unendorsed_key' signs with a Bot Framework key that is not endorsed for Teams", async () => {
    await sendCards();
    await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow', tamper: 'unendorsed_key' });
    const jwt = readJwt(stub.received[0]);
    expect(jwt.valid).toBe(true);
    expect(jwt.jwk.endorsements).not.toContain('msteams');
  });

  it("tamper: 'replay' resends the last callback for the action byte for byte", async () => {
    await sendCards();
    const nothing = await control('/_control/act', { channel: 'teams', actionId: ACTION, tamper: 'replay' });
    expect(nothing.status).toBe(422);
    expect(nothing.data.error).toContain('nothing to replay');

    await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow' });
    await control('/_control/act', { channel: 'teams', actionId: ACTION, tamper: 'replay' });
    expect(stub.received).toHaveLength(2);
    expect(stub.received[1].body).toBe(stub.received[0].body);
    expect(stub.received[1].headers.authorization).toBe(stub.received[0].headers.authorization);
  });

  it('keeps installs and signing keys across a reset, because DashClaw keeps them too', async () => {
    await control('/_control/reset', {});
    expect((await call('/teams/botframework/.well-known/keys')).data).toEqual(jwks);
    expect((await connector(chats.ann, 'activities', { method: 'POST', body: approvalCard('after-reset') })).status).toBe(201);
    expect((await control('/_control/act', { channel: 'teams', actionId: ACTION, decision: 'allow', tamper: 'nope' })).data.error).toContain('tamper mode');
    expect((await control('/_control/act', { channel: 'teams', actionId: ACTION })).data.error).toContain('decision must be');
  });
});
