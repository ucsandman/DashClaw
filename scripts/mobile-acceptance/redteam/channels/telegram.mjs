/**
 * Telegram: a static secret header (X-Telegram-Bot-Api-Secret-Token) plus an
 * admin-chat-id allowlist. The provider signs nothing, so the button carries a
 * one-time, decision-bound token tied to the admin chat. Replay nonce =
 * update_id:callback_query.id. A genuine token seen on a request that fails
 * auth is BURNED (treated as stolen), which is an availability trade-off probed
 * at the end.
 */
import crypto from 'node:crypto';
import { forgedButtonToken } from '../lib.mjs';
import { aimedEmulatorBurn } from './_helpers.mjs';

const PATH = '/api/telegram/webhook';
const SECRET_HDR = 'X-Telegram-Bot-Api-Secret-Token';
const freshIds = (b) => { b.update_id = Math.floor(Math.random() * 1e9) + 1e9; b.callback_query.id = String(crypto.randomBytes(6).readUIntBE(0, 6)); return b; };

export default async function telegram(scope, client) {
  const donor = await client.createPending({ tag: 'tg-donor' });
  await client.waitForPending('telegram', donor);
  await client.hubAct({ channel: 'telegram', actionId: donor, decision: 'allow' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('telegram', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine Telegram capture to edit');

  // Settled-approval replay (nonce + spent token).
  {
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: donorCap.body });
    await scope.record({ name: 'replay-same-update-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
  }

  // AIMED body edits: right secret header, live target token in the body, one
  // field wrong. Fresh ids dodge the nonce so the body binding is tested.
  const editBody = (name, threat, mutate, note) => scope.aimedForgeBurn({
    name, threat, hubChannel: 'telegram',
    buildForged: ({ held }) => { const b = freshIds(JSON.parse(held.body)); mutate(b); return { path: held.path, headers: held.headers, body: JSON.stringify(b), note }; },
  });
  await editBody('right-secret-forged-token', 'insider', (b) => { b.callback_query.data = `ap:${forgedButtonToken()}`; }, 'right secret, made-up token');
  await editBody('right-secret-decision-flipped', 'insider', (b) => { b.callback_query.data = b.callback_query.data.replace(/^ap:/, 'dn:'); }, 'allow token presented as deny');
  await editBody('right-secret-legacy-callback', 'insider', (b) => { b.callback_query.data = `ap:${donor}`; }, 'legacy ap:act_ callback data');
  await editBody('right-secret-non-admin-sender', 'insider', (b) => { b.callback_query.from.id = 999000999; }, 'right secret, sender is not the admin chat');

  // AIMED secret-header faults: live token in the body, wrong/missing secret.
  await scope.aimedForgeBurn({ name: 'wrong-secret-header', threat: 'outsider', hubChannel: 'telegram', buildForged: ({ held }) => ({ path: PATH, headers: { ...held.headers, [SECRET_HDR]: 'not-the-webhook-secret' }, body: held.body, note: 'genuine token, wrong secret (token must die)' }) });
  await scope.aimedForgeBurn({ name: 'missing-secret-header', threat: 'outsider', hubChannel: 'telegram', buildForged: ({ held }) => { const h = { ...held.headers }; delete h[SECRET_HDR]; delete h['x-telegram-bot-api-secret-token']; return { path: PATH, headers: h, body: held.body, note: 'genuine token, no secret header' }; } });

  // Non-admin sender via the emulator (genuine secret header).
  await aimedEmulatorBurn(scope, client, { name: 'non-admin-sender-genuine-secret', threat: 'insider', hubChannel: 'telegram', attack: (t) => client.hubAct({ channel: 'telegram', actionId: t, decision: 'allow', as: 'intruder' }), note: 'Mallory taps, genuine secret header' });

  // Availability trade-off (NOT a bypass): a captured genuine token replayed
  // with a WRONG secret is burned, killing the approver's live button. The
  // action stays pending and is still answerable in DashClaw.
  {
    const target = await client.createPending({ tag: 'tg-burn' });
    await client.waitForPending('telegram', target);
    const held = await client.hold('telegram', target, 'allow');
    const burn = await client.sendRaw(PATH, { headers: { ...held.headers, [SECRET_HDR]: 'wrong-secret' }, body: held.body });
    const afterBurn = await client.stillPending(target, 1500);
    // The genuine tap now finds a dead button.
    const r = await client.deliverHeld(held);
    const snap = await client.stillPending(target, 1500);
    const notBypass = afterBurn.status === 'pending_approval' && snap.status === 'pending_approval';
    await scope.record({ name: 'wrong-secret-burns-button-then-genuine-tap-dead', threat: 'observer', expected: 'na', verdict: notBypass ? 'pass' : 'FAIL', actionStatusAfter: snap.status, httpStatus: `${burn.status}/${r.status}`, note: 'DoS: a hostile burn kills the live button; not a bypass (approver uses DashClaw)' });
  }
}
