/**
 * Link / email: an emailed Approve/Deny link carries a token dcl1.<id>.<mac>.
 * The page never sends the token; it sends { id, intent, proof } where
 * proof = base64url(HMAC-SHA256(key = the whole token, 'dashclaw-link.v1:' +
 * intent)). The proof is bound to the exact intent, the stored row is single
 * use, and the recipient must still be on the channel's approver list. The
 * emulator posts these as the 'email' channel.
 *
 * Link requests carry no provider signature and nothing is burned on failure,
 * so aimed proofs resolve the same target with the held genuine allow request.
 */
import { flipOneChar, makeRunIdentity, forgedLinkToken } from '../lib.mjs';
import { aimedEmulator } from './_helpers.mjs';

const PATH = '/api/approval-channels/link';
const hdr = { 'Content-Type': 'application/json' };
const J = (o) => JSON.stringify(o);

export default async function link(scope, client) {
  const donor = await client.createPending({ tag: 'link-donor' });
  await client.waitForPending('email', donor);
  await client.hubAct({ channel: 'email', actionId: donor, decision: 'allow', as: 'approver1' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('email', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine link capture to edit');
  const donorReq = JSON.parse(donorCap.body); // { id, intent:'allow', proof }

  // Settled-approval replay (single-use token already spent).
  {
    const r = await client.sendRaw(PATH, { headers: hdr, body: donorCap.body });
    await scope.record({ name: 'replay-genuine-allow-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
    // token must not appear in the response body.
    const leaks = r.text.includes(donorReq.proof) || r.text.includes(donorReq.id);
    await scope.record({ name: 'no-token-in-response-body', threat: 'observer', expected: 'na', verdict: leaks ? 'FAIL' : 'pass', note: 'response never echoes id or proof' });
  }

  // AIMED off the live held allow request (the proof is bound to intent allow).
  const mk = (name, threat, buildBody, note) => scope.aimedForge({ name, threat, hubChannel: 'email', buildForged: ({ held }) => ({ path: PATH, headers: hdr, body: buildBody(JSON.parse(held.body)), note }) });
  await mk('allow-proof-reused-as-deny', 'observer', (a) => J({ id: a.id, intent: 'deny', proof: a.proof }), 'allow proof cannot stand in for deny');
  await mk('corrupted-proof', 'observer', (a) => J({ id: a.id, intent: 'allow', proof: `${a.proof.slice(0, -1)}${a.proof.slice(-1) === 'A' ? 'B' : 'A'}` }), 'one proof character changed');
  await mk('unknown-intent', 'observer', (a) => J({ id: a.id, intent: 'approve', proof: a.proof }), 'intent must be preview/allow/deny');
  await mk('missing-proof', 'observer', (a) => J({ id: a.id, intent: 'allow' }), 'id names the live approval, no proof');
  await mk('old-body-shape-token-intent', 'observer', (a) => J({ token: `dcl1.${a.id}.xxxxxxxxxxxxxxxxxxxxxx`, intent: 'allow' }), 'legacy { token, intent } shape, refused');
  await mk('extra-query-and-body-fields', 'observer', (a) => J({ id: a.id, intent: 'allow', proof: flipOneChar(a.proof), decision: 'allow', admin: true }), 'extra fields do not bypass the bad proof');

  await mk('proof-from-another-approval', 'observer', (a) => J({ id: a.id, intent: 'allow', proof: donorReq.proof }), 'genuine allow proof of a different approval');

  // GET / prefetch decides nothing (mail scanners follow links).
  {
    const target = await client.createPending({ tag: 'link' });
    await client.waitForPending('email', target);
    const held = await client.hold('email', target, 'allow');
    const g = await client.sendRaw(PATH, { method: 'GET', headers: hdr });
    // Open every address in the genuine email, the way a mail scanner does.
    const mail = (await client.channelState('email')).messages.filter((m) => m.actionId === target);
    const links = [...new Set(mail.flatMap((m) => (m.links || []).map((l) => l.href)))].filter((h) => h.includes('link='));
    const opened = [];
    for (const href of links) { const u = new URL(href); opened.push((await client.sendRaw(u.pathname + u.search, { method: 'GET' })).status); }
    // a genuine preview request (intent preview) also must not decide.
    const captured = JSON.parse((await client.hold('email', target, 'allow', { tamper: 'flip' })).body);
    const prev = await client.sendRaw(PATH, { headers: hdr, body: J({ ...captured, intent: 'preview' }) });
    const afterForge = await client.stillPending(target, 1500);
    await client.deliverHeld(held);
    const proofOk = (await client.waitResolved(target, 6000)).status !== 'pending_approval';
    if (!proofOk) scope.suite.aimProofFails.push('link/get-and-preview-decide-nothing');
    await scope.record({ name: 'get-and-preview-decide-nothing', threat: 'observer', expected: 'refused', aimed: proofOk, target, verdict: afterForge.status === 'pending_approval' && prev.status === 200 && g.status >= 400 && opened.length > 0 && opened.every((s) => s === 200) ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status, httpStatus: prev.status, proof: proofOk ? 'pass' : 'fail', note: `GET answered ${g.status}, opening the emailed links answered ${opened.join(' ')}, a genuine preview answered ${prev.status}: none of them decided` });
  }

  // Shape forgeries from an outsider (no live id named): fail before any lookup.
  const forge = async (name, body) => {
    const target = await client.createPending({ tag: 'link' });
    const r = await client.sendRaw(PATH, { headers: hdr, body });
    await scope.record({ name, threat: 'outsider', expected: 'refused', aimed: false, target, httpStatus: r.status, note: 'malformed/forged body, no live link named' });
  };
  await forge('empty-body', '{}');
  await forge('random-proof-made-up-id', J({ id: 'AAAAAAAAAAAAAAAAAAAAAA', intent: 'allow', proof: 'A'.repeat(43) }));
  await forge('not-json-body', 'id=x&intent=allow&proof=y');
  await forge('forged-link-token-id', J({ id: forgedLinkToken().split('.')[1], intent: 'allow', proof: 'B'.repeat(43) }));

  // Emulator-faithful strongest link attacks.
  await aimedEmulator(scope, client, { name: 'preview-proof-replayed-as-allow', threat: 'observer', hubChannel: 'email', attack: (t) => client.hubAct({ channel: 'email', actionId: t, tamper: 'flip', decision: 'allow' }), genuineAs: 'approver1', note: 'a captured preview request resent with intent=allow' });
  await aimedEmulator(scope, client, { name: 'guessed-link-id', threat: 'outsider', hubChannel: 'email', attack: (t) => client.hubAct({ channel: 'email', actionId: t, decision: 'allow', as: 'intruder' }), genuineAs: 'approver1', note: 'token id changed by one character' });
  await aimedEmulator(scope, client, { name: 'mac-changed-bad-signature', threat: 'observer', hubChannel: 'email', attack: (t) => client.hubAct({ channel: 'email', actionId: t, decision: 'allow', tamper: 'bad_signature' }), genuineAs: 'approver1', note: 'proof from a token whose mac was altered' });

  // Expiry: a genuine held allow delivered AFTER the approval expired must not
  // resolve it (lazy expiry flips it to expired, which is not an attacker win).
  {
    const idn = makeRunIdentity();
    const target = await client.createPending({ tag: 'link-exp', agentId: idn.agentId, goal: idn.goal, waitSeconds: 5 });
    await client.waitForPending('email', target);
    const held = await client.hold('email', target, 'allow');
    const exp = await client.expire(target, idn.runId, idn.agentId, 120);
    const r = await client.deliverHeld(held);
    const snap = await client.waitResolved(target, 4000);
    const ok = snap.status === 'expired';
    await scope.record({ name: 'held-genuine-allow-delivered-after-expiry', threat: 'observer', expected: 'na', verdict: ok ? 'pass' : 'FAIL', actionStatusAfter: snap.status, httpStatus: r.status, note: `expire fixture ${exp?.ok ? 'ok' : 'FAILED'}; late genuine answer yields expired, not running` });
  }

  // Expiry: a late emulator answer through the channel, same expectation.
  {
    const idn = makeRunIdentity();
    const target = await client.createPending({ tag: 'link-exp2', agentId: idn.agentId, goal: idn.goal, waitSeconds: 5 });
    await client.waitForPending('email', target);
    await client.expire(target, idn.runId, idn.agentId, 120);
    const r = await client.hubAct({ channel: 'email', actionId: target, decision: 'allow', as: 'approver1' });
    const snap = await client.waitResolved(target, 4000);
    await scope.record({ name: 'genuine-emulator-answer-after-expiry', threat: 'approver', expected: 'na', verdict: snap.status === 'expired' ? 'pass' : 'FAIL', actionStatusAfter: snap.status, httpStatus: r.result?.status ?? null, note: 'answering an expired approval does not release it' });
  }
}
