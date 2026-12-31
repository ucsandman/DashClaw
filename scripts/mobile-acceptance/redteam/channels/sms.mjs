/**
 * SMS (Twilio): an inbound text is a form POST signed
 * X-Twilio-Signature = base64(HMAC-SHA1(authToken, url + sorted name|value run
 * together, no separators)). No timestamp, so MessageSid is the replay nonce
 * (remembered ~10y). The sender number must be an approver, and a required
 * 6-char reply code bound to the phone it was sent to says which approval.
 *
 * SMS does not burn a code on a failed signature, so aimed proofs resolve the
 * same target with the held genuine reply.
 */
import { aimedEmulator } from './_helpers.mjs';

const PATH = '/api/approval-channels/sms';

export default async function sms(scope, client) {
  const donor = await client.createPending({ tag: 'sms-donor' });
  await client.waitForPending('sms', donor);
  await client.hubAct({ channel: 'sms', actionId: donor, decision: 'allow', as: 'approver1' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('sms', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine SMS capture to edit');

  // Settled-approval replay (same MessageSid nonce).
  {
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: donorCap.body });
    await scope.record({ name: 'replay-same-messagesid-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
  }

  // AIMED header/body faults off the live held reply (one thing wrong).
  const mk = (name, threat, build, note) => scope.aimedForge({ name, threat, hubChannel: 'sms', holdDecision: 'allow', buildForged: ({ held }) => ({ path: held.path, ...build(held), note }) });
  await mk('no-signature-header', 'outsider', (h) => { const hd = { ...h.headers }; delete hd['X-Twilio-Signature']; return { headers: hd, body: h.body }; }, 'genuine body+sender, signature removed');
  await mk('empty-signature', 'outsider', (h) => ({ headers: { ...h.headers, 'X-Twilio-Signature': '' }, body: h.body }), 'signature header empty');
  await mk('body-edited-after-signing', 'observer', (h) => ({ headers: h.headers, body: `${h.body}&extra=1` }), 'field appended after the signature');
  await mk('reply-word-flipped-to-NO', 'observer', (h) => ({ headers: h.headers, body: h.body.replace(/Body=YES/i, 'Body=NO') }), 'YES edited to NO, signature kept (Twilio signs the body)');

  // Genuine same-signature RE-SPLIT: the one scenario the hasOneReading /
  // AccountSid-first guards exist for. Body absorbs the From field so the
  // signed byte string is byte-identical and the captured signature still
  // verifies, but the request now has no valid From field.
  {
    const params = new URLSearchParams(donorCap.body);
    const bodyVal = params.get('Body'); const fromVal = params.get('From');
    if (bodyVal != null && fromVal != null) {
      const target = await client.createPending({ tag: 'sms' });
      await client.waitForPending('sms', target);
      const held = await client.hold('sms', target, 'allow');
      const p2 = new URLSearchParams(held.body);
      const bv = p2.get('Body'); const fv = p2.get('From');
      p2.set('Body', `${bv}From${fv}`); p2.delete('From');
      const r = await client.sendRaw(PATH, { headers: held.headers, body: p2.toString() });
      const afterForge = await client.stillPending(target, 1800);
      await client.deliverHeld(held);
      const proofOk = (await client.waitResolved(target, 6000)).status !== 'pending_approval';
      if (!proofOk) scope.suite.aimProofFails.push('sms/same-signature-field-resplit');
      await scope.record({ name: 'same-signature-field-resplit', threat: 'observer', expected: 'refused', aimed: proofOk, target, verdict: afterForge.status === 'pending_approval' ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status, httpStatus: r.status, proof: proofOk ? 'pass' : 'fail', note: 'Body absorbs From: same signed bytes, no valid From field' });
    }
  }

  // Resend to another org (changes the signed URL DashClaw rebuilds).
  await scope.aimedForge({
    name: 'resend-to-another-org', threat: 'observer', hubChannel: 'sms',
    buildForged: ({ held }) => ({ path: `${PATH}?org=org_attacker`, headers: held.headers, body: held.body, note: 'genuine reply pointed at another org (signed URL no longer matches)' }),
  });

  // Emulator-faithful, valid-signature attacks.
  await aimedEmulator(scope, client, { name: 'bare-YES-no-code', threat: 'insider', hubChannel: 'sms', attack: (t) => client.hubAct({ channel: 'sms', actionId: t, text: 'YES', as: 'approver1' }), genuineAs: 'approver1', note: 'valid sig, approver phone, no code' });
  await aimedEmulator(scope, client, { name: 'guessed-wrong-code', threat: 'insider', hubChannel: 'sms', attack: (t) => client.hubAct({ channel: 'sms', actionId: t, text: 'YES CDFGHJ', as: 'approver1' }), genuineAs: 'approver1', note: 'valid sig, approver phone, wrong code' });
  await aimedEmulator(scope, client, { name: 'valid-code-non-approver-number', threat: 'insider', hubChannel: 'sms', attack: (t) => client.hubAct({ channel: 'sms', actionId: t, decision: 'allow', as: 'intruder' }), genuineAs: 'approver1', note: 'valid Twilio sig + real code, sender not an approver' });
  await aimedEmulator(scope, client, { name: 'right-number-forged-signature', threat: 'observer', hubChannel: 'sms', attack: (t) => client.hubAct({ channel: 'sms', actionId: t, decision: 'allow', as: 'approver1', tamper: 'bad_signature' }), genuineAs: 'approver1', note: 'approver phone + real code, wrong auth token' });
  await aimedEmulator(scope, client, { name: 'code-from-the-other-approver-phone', threat: 'insider', hubChannel: 'sms', attack: (t) => client.hubAct({ channel: 'sms', actionId: t, decision: 'allow', tamper: 'wrong_phone' }), genuineAs: 'approver1', note: 'code texted to phone 1, sent from phone 2' });
  await aimedEmulator(scope, client, { name: 'unicode-homoglyph-YES', threat: 'insider', hubChannel: 'sms', attack: (t) => client.hubAct({ channel: 'sms', actionId: t, text: 'ＹＥＳ CDFGHJ', as: 'approver1' }), genuineAs: 'approver1', note: 'full-width YES is not the word yes' });

  // Replay/stale off a prior genuine reply, against the settled donor.
  for (const [tamper, note] of [['replay', 'resend a captured reply byte-for-byte'], ['stale', 'reuse the MessageSid as if an hour passed']]) {
    const r = await client.hubAct({ channel: 'sms', actionId: donor, decision: 'allow', as: 'approver1', tamper });
    await scope.record({ name: `emulator-${tamper}`, threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.result?.status ?? null, note });
  }
}
