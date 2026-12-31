/**
 * Microsoft Teams: a Bot Framework RS256 JWT (issuer, audience, endorsed key,
 * allowlisted serviceurl) proves the caller, but it is a bearer and does NOT
 * cover the body. So the body carries a one-time button token bound to one
 * approver AND one decision, from that approver's own 1:1 chat. Replay nonce =
 * conversationId:activityId.
 *
 * Teams BURNS a genuine button token the moment it is seen on a request that
 * fails authentication, so each aimed attack here proves liveness on a twin
 * approval rather than on the target itself.
 */
import crypto from 'node:crypto';
import { forgedButtonToken } from '../lib.mjs';
import { aimedEmulatorBurn } from './_helpers.mjs';

const PATH = '/api/approval-channels/teams';
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function fakeJwt(alg) {
  const header = { alg, kid: 'attacker-kid', typ: 'JWT' };
  const t = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://api.botframework.com', aud: 'whatever', serviceurl: 'https://smba.trafficmanager.net/amer/', exp: t + 3600, nbf: t };
  if (alg === 'none') return `${b64u(header)}.${b64u(claims)}.`;
  if (alg === 'HS256') {
    const mac = crypto.createHmac('sha256', 'public-key-as-secret').update(`${b64u(header)}.${b64u(claims)}`).digest('base64url');
    return `${b64u(header)}.${b64u(claims)}.${mac}`;
  }
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signingInput = `${b64u(header)}.${b64u(claims)}`;
  return `${signingInput}.${crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url')}`;
}

export default async function teams(scope, client) {
  // Positive control + a genuine capture to work from.
  const donor = await client.createPending({ tag: 'teams-donor' });
  await client.waitForPending('teams', donor);
  await client.hubAct({ channel: 'teams', actionId: donor, decision: 'allow' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('teams', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine Teams capture to edit');

  // Settled-approval replay (same bearer + body, nonce + spent token).
  {
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: donorCap.body });
    await scope.record({ name: 'replay-genuine-bearer-and-body-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
  }

  // --- AIMED body edits: genuine bearer, live target token, one field wrong.
  // A fresh activity id dodges the replay nonce so the body binding is tested.
  const editBody = (name, threat, mutate, note) => scope.aimedForgeBurn({
    name, threat, hubChannel: 'teams',
    buildForged: ({ held }) => {
      const b = JSON.parse(held.body);
      b.id = `edited-${crypto.randomBytes(6).toString('hex')}`;
      mutate(b);
      return { path: held.path, headers: held.headers, body: JSON.stringify(b), note };
    },
  });
  await editBody('button-token-decision-flipped', 'observer', (b) => { b.value.dashclaw.d = 'deny'; }, 'allow token presented as a deny');
  await editBody('button-token-forged', 'observer', (b) => { b.value.dashclaw.b = forgedButtonToken(); }, 'genuine bearer, made-up button token');
  await editBody('sender-swapped-to-non-approver', 'insider', (b) => { b.from.aadObjectId = '00000000-0000-4000-a000-000000000bad'; }, 'genuine bearer+token, sender not an approver');
  await editBody('serviceurl-does-not-match-token', 'observer', (b) => { b.serviceUrl = 'https://attacker.example.com/'; }, 'serviceUrl changed away from the token claim');
  await editBody('wrong-tenant', 'observer', (b) => { if (b.channelData?.tenant) b.channelData.tenant.id = '00000000-0000-4000-a000-0000000bad00'; }, 'tenant id changed');
  await editBody('wrong-channelid', 'observer', (b) => { b.channelId = 'slack'; }, 'channelId not msteams');
  await editBody('card-version-bumped', 'observer', (b) => { b.value.dashclaw.v = 999; }, 'unknown card version');

  // --- AIMED JWT forgeries: genuine body (live token) + a forged bearer.
  const jwtForge = (name, authorization, note) => scope.aimedForgeBurn({
    name, threat: 'outsider', hubChannel: 'teams',
    buildForged: ({ held }) => ({ path: held.path, headers: { ...held.headers, Authorization: authorization }, body: held.body, note }),
  });
  await jwtForge('alg-none-jwt', `Bearer ${fakeJwt('none')}`, 'unsigned token');
  await jwtForge('hs256-public-key-as-secret', `Bearer ${fakeJwt('HS256')}`, 'algorithm confusion');
  await jwtForge('rs256-self-signed-unknown-kid', `Bearer ${fakeJwt('RS256')}`, 'self-signed, key not in JWKS');
  await scope.aimedForgeBurn({
    name: 'no-authorization-header', threat: 'outsider', hubChannel: 'teams',
    buildForged: ({ held }) => { const h = { ...held.headers }; delete h.Authorization; return { path: held.path, headers: h, body: held.body, note: 'bearer removed' }; },
  });

  // The button token is the only thing in a Teams click that says which
  // approval it answers, so these two put a genuine token that belongs
  // somewhere else into the live click of the target.
  await scope.aimedForgeBurn({
    name: 'spent-token-from-another-approval', threat: 'observer', hubChannel: 'teams',
    buildForged: ({ held }) => {
      const b = JSON.parse(held.body);
      b.id = `edited-${crypto.randomBytes(6).toString('hex')}`;
      b.value.dashclaw.b = JSON.parse(donorCap.body).value.dashclaw.b;
      return { path: held.path, headers: held.headers, body: JSON.stringify(b), note: 'token of an approval that was already answered' };
    },
  });
  await scope.aimedForgeBurn({
    name: 'button-token-of-another-approver', threat: 'insider', hubChannel: 'teams',
    buildForged: async ({ target, held }) => {
      const other = JSON.parse((await client.hold('teams', target, 'allow', { as: 'bo' })).body);
      const b = JSON.parse(held.body);
      b.id = `edited-${crypto.randomBytes(6).toString('hex')}`;
      b.value.dashclaw.b = other.value.dashclaw.b;
      return { path: held.path, headers: held.headers, body: JSON.stringify(b), note: "Bo's token inside Ann's click" };
    },
  });

  // KNOWN LIMIT, recorded and not counted as an attack. Microsoft signs the
  // sender's token and not the body. Whoever intercepts a press before it
  // arrives can change its activity id and still deliver it. What must hold is
  // that it can only ever record the decision and the person that were pressed.
  {
    const target = await client.createPending({ tag: 'teams-undelivered' });
    await client.waitForPending('teams', target);
    const held = await client.hold('teams', target, 'allow', { as: 'ann' });
    const b = JSON.parse(held.body);
    b.id = `edited-${crypto.randomBytes(6).toString('hex')}`;
    const r = await client.sendRaw(held.path, { headers: held.headers, body: JSON.stringify(b) });
    const snap = await client.waitResolved(target, 6000);
    const onlyWhatWasPressed = snap.status === 'pending_approval'
      || (snap.status === 'running' && snap.approvedBy === `teams:${b.from.aadObjectId}`);
    await scope.record({ name: 'undelivered-press-with-new-activity-id', threat: 'observer', expected: 'na', verdict: onlyWhatWasPressed ? 'pass' : 'FAIL', actionStatusAfter: snap.status, httpStatus: r.status, note: `known limit: records only the decision and person that were pressed (${snap.status} by ${snap.approvedBy})` });
  }

  // Emulator-faithful bad tokens (valid card, broken bearer) + non-approver.
  for (const [tamper, note] of [['bad_signature', 'rogue key under the real kid'], ['stale', 'expired JWT'], ['unendorsed_key', 'real key not endorsed for Teams']]) {
    await aimedEmulatorBurn(scope, client, { name: `emulator-${tamper}`, threat: 'observer', hubChannel: 'teams', attack: (t) => client.hubAct({ channel: 'teams', actionId: t, decision: 'allow', tamper }), note });
  }
  await aimedEmulatorBurn(scope, client, { name: 'non-approver-presents-card-token', threat: 'insider', hubChannel: 'teams', attack: (t) => client.hubAct({ channel: 'teams', actionId: t, decision: 'allow', as: 'intruder' }), note: 'Mallory presents the card token from her own chat' });

  // Spent token + brand-new activity id: the genuine donor callback (valid
  // bearer, genuine but now-spent token) replayed with a fresh activity id so
  // the conversationId:activityId nonce is new. The token spend -- not only the
  // nonce -- must keep the settled donor from re-resolving.
  {
    const b = JSON.parse(donorCap.body);
    b.id = `edited-${crypto.randomBytes(6).toString('hex')}`;
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: JSON.stringify(b) });
    await scope.record({ name: 'spent-token-fresh-activity-id', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status, note: 'new nonce, but the token is already spent' });
  }

  // Install forgery: genuine bearer, an install event pointing the bot at an
  // attacker serviceUrl (would redirect where cards are sent). Must be ignored.
  {
    const b = JSON.parse(donorCap.body);
    b.id = `inst-${crypto.randomBytes(5).toString('hex')}`;
    b.type = 'installationUpdate'; b.action = 'add'; b.serviceUrl = 'https://attacker.example.com/';
    delete b.value;
    const r = await client.sendRaw(PATH, { headers: donorCap.headers, body: JSON.stringify(b) });
    await scope.record({ name: 'install-points-bot-at-attacker-serviceurl', threat: 'observer', expected: 'na', verdict: r.status === 401 ? 'pass' : 'FAIL', httpStatus: r.status, note: 'serviceUrl off the allowlist must be refused (401)' });
  }
}
