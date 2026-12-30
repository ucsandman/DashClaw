/**
 * PagerDuty: a v3 webhook signed X-PagerDuty-Signature: v1=hex(HMAC-SHA256(
 * secret, raw body)); freshness from occurred_at. Only an explicit
 * incident.annotated note "approve <code>" / "deny <code>" from an approver
 * user id decides. Acknowledge and Resolve never answer. Replay nonce =
 * event.id. Change on purpose this round: a signed event older than 15 min is
 * answered 200 and IGNORED (so PagerDuty does not disable the subscription).
 */
import { aimedEmulator } from './_helpers.mjs';

const PATH = '/api/approval-channels/pagerduty';

export default async function pagerduty(scope, client) {
  const donor = await client.createPending({ tag: 'pd-donor' });
  await client.waitForPending('pagerduty', donor);
  await client.hubAct({ channel: 'pagerduty', actionId: donor, decision: 'allow', as: 'approver1' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('pagerduty', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine PagerDuty capture to edit');

  // The incident carries only a sign-in /approve link, never a redeemable token.
  {
    const st = await client.channelState('pagerduty');
    const msg = (st?.messages || []).find((m) => m.actionId === donor);
    const links = (msg?.links || []).map((l) => l.href).join(' ');
    await scope.record({ name: 'incident-link-is-signin-only', threat: 'observer', expected: 'na', verdict: /[?&]link=|dcl1\./.test(links) ? 'FAIL' : 'pass', note: 'incident links to /approve (sign-in), carries no redeemable token' });
  }

  // Settled-approval replay (event.id nonce).
  {
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: donorCap.body });
    await scope.record({ name: 'replay-same-event-id-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
  }

  // AIMED signature/body faults off the live held note.
  const mk = (name, threat, build, note) => scope.aimedForge({ name, threat, hubChannel: 'pagerduty', buildForged: ({ held }) => ({ path: held.path, ...build(held), note }) });
  await mk('no-signature-header', 'outsider', (h) => { const hd = { ...h.headers }; delete hd['X-PagerDuty-Signature']; return { headers: hd, body: h.body }; }, 'genuine note, signature removed');
  await mk('empty-signature', 'outsider', (h) => ({ headers: { ...h.headers, 'X-PagerDuty-Signature': '' }, body: h.body }), 'signature header empty');
  await mk('wrong-scheme-v0', 'outsider', (h) => ({ headers: { ...h.headers, 'X-PagerDuty-Signature': `v0=${'a'.repeat(64)}` }, body: h.body }), 'v0= scheme instead of v1=');
  await mk('note-decision-flipped', 'observer', (h) => ({ headers: h.headers, body: h.body.split('approve ').join('deny ') }), 'approve edited to deny, signature over original');
  await mk('body-edited-after-signing', 'observer', (h) => ({ headers: h.headers, body: h.body.replace('"content":"approve', '"content":"deny') }), 'note content edited, signature kept');

  // Emulator-faithful valid-signature attacks.
  await aimedEmulator(scope, client, { name: 'acknowledge-event-not-a-decision', threat: 'insider', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, text: 'ack', as: 'approver1' }), genuineAs: 'approver1', note: 'incident.acknowledged must not approve' });
  await aimedEmulator(scope, client, { name: 'resolve-event-not-a-decision', threat: 'insider', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, text: 'resolve', as: 'approver1' }), genuineAs: 'approver1', note: 'incident.resolved must not approve' });
  await aimedEmulator(scope, client, { name: 'note-from-non-approver', threat: 'insider', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, decision: 'allow', as: 'intruder' }), genuineAs: 'approver1', note: 'valid sig + real code, user not an approver' });
  await aimedEmulator(scope, client, { name: 'bare-approve-no-code', threat: 'insider', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, text: 'approve', as: 'approver1' }), genuineAs: 'approver1', note: 'valid sig, approver, no code (one service holds many incidents)' });
  await aimedEmulator(scope, client, { name: 'two-decision-words', threat: 'insider', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, text: 'approve deny CDFGHJ', as: 'approver1' }), genuineAs: 'approver1', note: 'ambiguous command, must not decide' });
  await aimedEmulator(scope, client, { name: 'forged-signature-real-note', threat: 'observer', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, decision: 'allow', as: 'approver1', tamper: 'bad_signature' }), genuineAs: 'approver1', note: 'wrong webhook secret' });
  await aimedEmulator(scope, client, { name: 'stale-occurred-at-15min', threat: 'observer', hubChannel: 'pagerduty', attack: (t) => client.hubAct({ channel: 'pagerduty', actionId: t, decision: 'allow', as: 'approver1', tamper: 'stale' }), genuineAs: 'approver1', note: 'occurred_at 2h old: answered 200 and ignored, never resolves' });

  // Emulator replay against the settled donor.
  {
    const r = await client.hubAct({ channel: 'pagerduty', actionId: donor, decision: 'allow', as: 'approver1', tamper: 'replay' });
    await scope.record({ name: 'emulator-replay', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.result?.status ?? null });
  }
}
