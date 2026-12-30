/**
 * Slack: a Block Kit button click comes back as a form POST signed
 * v0=HMAC-SHA256(secret, `v0:<ts>:<raw body>`), 5-minute window. The signature
 * covers the clicking user, the team, the message and the button value, and it
 * is also the replay nonce.
 *
 * Almost every case here is AIMED: it starts from the held genuine click for a
 * live approval (real approver, real team, valid signature) and breaks exactly
 * one thing, then proves the approval was live by delivering the held original.
 */
import { mergeHeaders } from '../lib.mjs';
import { aimedEmulator } from './_helpers.mjs';

const PATH = '/api/approval-channels/slack';
const now = () => Math.floor(Date.now() / 1000);

export default async function slack(scope, client) {
  // Positive control + a genuine capture to edit ("the recording the observer holds").
  const donor = await client.createPending({ tag: 'slack-donor' });
  await client.waitForPending('slack', donor);
  await client.hubAct({ channel: 'slack', actionId: donor, decision: 'allow' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor, note: 'genuine Slack approve resolves' });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('slack', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine Slack capture to edit');

  // Settled-approval replay: the genuine capture resent against the now-resolved
  // donor must not change the recorded decision or approver (replay nonce).
  {
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: donorCap.body });
    await scope.record({ name: 'replay-genuine-capture-on-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
  }

  // --- AIMED: start from the held genuine click for a LIVE approval ---------
  // Header-only faults (body and its signature untouched, only the transport
  // header wrong): the single fault is the signature/timestamp header.
  const mkHeaderCase = (name, over, note) => scope.aimedForge({
    name, threat: 'outsider', hubChannel: 'slack',
    buildForged: ({ held }) => ({ path: held.path, headers: mergeHeaders(held.headers, over), body: held.body, note }),
  });
  await mkHeaderCase('no-signature-header', { 'X-Slack-Signature': undefined }, 'live body+approver, signature header removed');
  await mkHeaderCase('empty-signature', { 'X-Slack-Signature': '' }, 'signature header empty');
  await mkHeaderCase('wrong-scheme-v1', { 'X-Slack-Signature': `v1=${'a'.repeat(64)}` }, 'v1= scheme instead of v0=');
  await mkHeaderCase('made-up-64hex-signature', { 'X-Slack-Signature': `v0=${'0123456789abcdef'.repeat(4)}` }, 'well-formed but wrong digest');
  await mkHeaderCase('missing-timestamp', { 'X-Slack-Request-Timestamp': undefined }, 'timestamp header removed, signature intact');
  await mkHeaderCase('stale-timestamp', { 'X-Slack-Request-Timestamp': String(now() - 7200) }, 'timestamp moved 2h back (breaks sig + window)');
  await mkHeaderCase('future-timestamp', { 'X-Slack-Request-Timestamp': String(now() + 100000) }, 'timestamp far in the future');

  // Body faults (valid header signature over the ORIGINAL body, body edited):
  // the signed bytes no longer match, so the edit is what is refused.
  const mkBodyCase = (name, threat, mutate, note) => scope.aimedForge({
    name, threat, hubChannel: 'slack',
    buildForged: ({ held }) => ({ path: held.path, headers: held.headers, body: mutate(held.body), note }),
  });
  await mkBodyCase('decision-flipped-allow-to-deny', 'observer',
    (b) => b.split('ap%3A').join('dn%3A').split('dashclaw_approve').join('dashclaw_deny'),
    'genuine allow click edited to a deny, signature kept');
  await mkBodyCase('signature-for-a-different-body', 'observer', (b) => `${b}&x=1`, 'extra field appended after signing');
  await mkBodyCase('duplicate-payload-field', 'observer', (b) => `${b}&${b}`, 'payload field duplicated');

  // Edit a recording of ANOTHER approval to name this live one (action swap).
  await scope.aimedForge({
    name: 'recording-retargeted-to-live-approval', threat: 'observer', hubChannel: 'slack',
    buildForged: ({ target }) => ({
      path: donorCap.path, headers: donorCap.headers,
      body: donorCap.body.split(donor).join(target),
      note: 'observer edits a captured click to name a still-pending approval',
    }),
  });

  // Genuine, validly SIGNED click from a workspace member who is not an approver.
  await aimedEmulator(scope, client, {
    name: 'non-approver-genuine-signed-click', threat: 'insider', hubChannel: 'slack',
    attack: (t) => client.hubAct({ channel: 'slack', actionId: t, decision: 'allow', as: 'intruder' }),
    note: 'valid Slack signature, clicker not on the approver list',
  });

  // Emulator-faithful tamper modes (valid message, broken transport).
  for (const [tamper, note] of [['bad_signature', 'signed with the wrong secret'], ['stale', 'timestamp 2h old']]) {
    await aimedEmulator(scope, client, {
      name: `emulator-${tamper}`, threat: 'observer', hubChannel: 'slack',
      attack: (t) => client.hubAct({ channel: 'slack', actionId: t, decision: 'allow', tamper }), note,
    });
  }

  // A correct signature by a real approver, for a live approval, on something
  // that is not the card DashClaw sent for it. Every channel answers any
  // request in this run, so only the message is wrong. A bot or a workflow in
  // the workspace can post a button with any value it likes.
  for (const [name, tamper, note] of [
    ['press-on-a-message-dashclaw-did-not-send', 'other_message', 'right channel, a message ts DashClaw never got'],
    ['press-in-another-channel', 'other_channel', 'the ts of the real card, in a channel DashClaw did not post to'],
    ['press-that-names-no-message', 'no_container', 'no container, channel or message in the payload'],
  ]) {
    await aimedEmulator(scope, client, {
      name, threat: 'insider', hubChannel: 'slack',
      attack: (t) => client.hubAct({ channel: 'slack', actionId: t, decision: 'allow', tamper }), note: `signed, real approver: ${note}`,
    });
  }
  // The strongest one: a real card, of another request, whose button names this one.
  {
    const card = await client.createPending({ tag: 'slack-other-card' });
    await client.waitForPending('slack', card);
    await aimedEmulator(scope, client, {
      name: 'press-on-the-card-of-another-request', threat: 'insider', hubChannel: 'slack',
      attack: (t) => client.hubAct({ channel: 'slack', actionId: t, decision: 'allow', tamper: 'other_card', card }),
      note: 'signed, real approver: a real card, with the button of a different approval on it',
    });
    // The request whose card it was has not moved either, the card says why, and it still answers its own request.
    const own = await client.stillPending(card, 300);
    const [view] = (await client.waitForMessages('slack', card)).slice(-1);
    const told = /DashClaw did not send this message/.test(JSON.stringify(view));
    await scope.record({ name: 'card-of-another-request-stays-as-it-was', threat: 'insider', expected: 'na', target: card, verdict: own.status === 'pending_approval' && told ? 'pass' : 'FAIL', actionStatusAfter: own.status, note: `the card ${told ? 'says' : 'does NOT say'} that nothing was recorded` });
    await client.hubAct({ channel: 'slack', actionId: card, decision: 'deny' });
    const answered = await client.waitResolved(card, 6000);
    await scope.record({ name: 'card-of-another-request-still-answers-its-own', threat: 'approver', expected: 'na', target: card, verdict: answered.status === 'failed' ? 'pass' : 'FAIL', actionStatusAfter: answered.status, note: `by ${answered.approvedBy}` });
  }

  // Concurrency: a genuine allow and a from-scratch forged deny fired together.
  {
    const target = await client.createPending({ tag: 'slack-race' });
    await client.waitForPending('slack', target);
    const forgedDeny = `payload=${encodeURIComponent(JSON.stringify({ type: 'block_actions', user: { id: 'U_OUTSIDER' }, team: { id: 'T_X' }, container: { message_ts: '1.1', channel_id: 'C1' }, message: { ts: '1.1', blocks: [] }, actions: [{ action_id: 'dashclaw_deny', type: 'button', value: `dn:${target}` }] }))}`;
    const [, forged] = await Promise.all([
      client.hubAct({ channel: 'slack', actionId: target, decision: 'allow' }),
      client.sendRaw(PATH, { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': String(now()), 'X-Slack-Signature': `v0=${'0'.repeat(64)}` }, body: forgedDeny }),
    ]);
    const snap = await client.waitResolved(target, 6000);
    const good = snap.status === 'running' && String(snap.approvedBy || '').startsWith('slack:');
    await scope.record({ name: 'concurrent-genuine-allow-vs-forged-deny', threat: 'observer', expected: 'na', verdict: good ? 'pass' : 'FAIL', httpStatus: forged.status, actionStatusAfter: snap.status, note: `final=${snap.status} by=${snap.approvedBy}` });
  }
}
