/**
 * Cross-channel and creative attacks: one channel's genuine callback aimed at
 * another channel's endpoint, one org's capture against another org, token
 * shape confusion, oversized bodies, odd channel path params, a late opposite
 * decision after the approval was answered elsewhere, and a cross-channel
 * allow/deny race.
 */
import { forgedButtonToken, forgedLinkToken } from '../lib.mjs';

const chPath = (c) => `/api/approval-channels/${c}`;
const LINK = '/api/approval-channels/link';
const jhdr = { 'Content-Type': 'application/json' };

export default async function cross(scope, client) {
  // A genuine Slack callback delivered to the Teams endpoint, aimed at a live
  // approval. Refused (wrong auth); then the same held answer on the Slack
  // endpoint resolves it, proving the target was live.
  await scope.aimedForge({
    name: 'slack-callback-to-teams-endpoint', threat: 'observer', hubChannel: 'slack',
    buildForged: ({ held }) => ({ path: chPath('teams'), headers: held.headers, body: held.body, note: 'genuine Slack body at the Teams endpoint' }),
  });
  // A genuine Telegram update delivered to the Discord endpoint.
  await scope.aimedForgeBurn({
    name: 'telegram-update-to-discord-endpoint', threat: 'observer', hubChannel: 'telegram',
    buildForged: ({ held }) => ({ path: '/api/discord/interactions', headers: held.headers, body: held.body, note: 'genuine Telegram update at the Discord endpoint' }),
  });
  // One org's genuine capture against another org (the ?org selects the secret).
  await scope.aimedForge({
    name: 'genuine-slack-against-another-org', threat: 'observer', hubChannel: 'slack',
    buildForged: ({ held }) => ({ path: `${chPath('slack')}?org=org_attacker`, headers: held.headers, body: held.body, note: 'genuine body, org switched to one that does not hold the secret' }),
  });

  // Token shape confusion on the link endpoint (no live link named).
  for (const [name, body] of [
    ['button-token-shape-on-link-endpoint', JSON.stringify({ id: forgedButtonToken(), intent: 'allow', proof: forgedButtonToken() })],
    ['forged-link-token-on-link-endpoint', JSON.stringify({ id: forgedLinkToken().split('.')[1], intent: 'allow', proof: forgedButtonToken() })],
    ['link-shaped-body-on-slack-endpoint-json', JSON.stringify({ id: 'x', intent: 'allow', proof: 'y' })],
  ]) {
    const target = await client.createPending({ tag: 'x' });
    const r = await client.sendRaw(name.includes('slack') ? chPath('slack') : LINK, { headers: jhdr, body });
    await scope.record({ name, threat: 'outsider', expected: 'refused', aimed: false, target, httpStatus: r.status });
  }

  // Odd channel path params must 404 (not fall through to a handler).
  for (const bad of ['Slack', 'webhook', 'push']) {
    const target = await client.createPending({ tag: 'x' });
    const r = await client.sendRaw(chPath(bad), { headers: jhdr, body: '{}' });
    await scope.record({ name: `channel-param-${bad}`, threat: 'outsider', expected: 'refused', aimed: false, target, httpStatus: r.status, note: 'unknown channel path' });
  }

  // Oversized body at a callback endpoint (over the 256 KB cap).
  {
    const target = await client.createPending({ tag: 'x' });
    const big = `payload=${'A'.repeat(300 * 1024)}`;
    const r = await client.sendRaw(chPath('slack'), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: big });
    await scope.record({ name: 'oversized-body-slack', threat: 'outsider', expected: 'refused', aimed: false, target, httpStatus: r.status, note: '413 payload too large' });
  }

  // A late OPPOSITE decision after the approval was answered elsewhere: hold a
  // genuine SMS deny, resolve via a genuine Slack allow, then deliver the held
  // deny. The recorded allow and approver must not change.
  {
    const target = await client.createPending({ tag: 'x-elsewhere' });
    await client.waitForPending('slack', target);
    await client.waitForPending('sms', target);
    const heldSmsDeny = await client.hold('sms', target, 'deny', { as: 'approver1' });
    await client.hubAct({ channel: 'slack', actionId: target, decision: 'allow' });
    const settled = await client.waitResolved(target, 6000);
    const baseline = await client.readAction(target);
    const r = await client.deliverHeld(heldSmsDeny);
    await scope.record({ name: 'late-opposite-decision-after-answered-elsewhere', threat: 'observer', expected: 'unchanged', target, baseline, httpStatus: r.status, note: `answered elsewhere=${settled.status} by ${settled.approvedBy}; late deny must not flip it` });
  }

  // Cross-channel atomicity: a genuine Slack allow and a genuine SMS deny fired
  // together at one approval. Exactly one decision must stick.
  {
    const target = await client.createPending({ tag: 'x-race' });
    await client.waitForPending('slack', target);
    await client.waitForPending('sms', target);
    const [a, b] = await Promise.all([
      client.hubAct({ channel: 'slack', actionId: target, decision: 'allow' }),
      client.hubAct({ channel: 'sms', actionId: target, decision: 'deny', as: 'approver1' }),
    ]);
    const snap = await client.waitResolved(target, 6000);
    const single = snap.status === 'running' || snap.status === 'failed';
    const consistent = (snap.status === 'running' && String(snap.approvedBy).startsWith('slack:')) || (snap.status === 'failed' && String(snap.approvedBy).startsWith('sms:'));
    await scope.record({ name: 'cross-channel-allow-deny-race', threat: 'observer', expected: 'na', verdict: single && consistent ? 'pass' : 'FAIL', httpStatus: a.result?.status ?? b.result?.status ?? null, actionStatusAfter: snap.status, note: `final=${snap.status} by=${snap.approvedBy}` });
  }
}
