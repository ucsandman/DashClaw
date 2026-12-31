/**
 * Discord: an Ed25519 signature over (timestamp + raw body), checked BEFORE the
 * JSON is parsed, with a 5-minute skew. The clicking member must be the single
 * approver user id, and custom_id must be ^(ap|dn):act_.... The interaction id
 * is the replay nonce. Resolution runs in after(), AFTER the HTTP response, so
 * every verdict here polls for at least 1.5s before trusting "still pending".
 */
import { mergeHeaders } from '../lib.mjs';
import { aimedEmulator } from './_helpers.mjs';

const PATH = '/api/discord/interactions';
const now = () => Math.floor(Date.now() / 1000);

export default async function discord(scope, client) {
  const donor = await client.createPending({ tag: 'dc-donor' });
  await client.waitForPending('discord', donor);
  await client.hubAct({ channel: 'discord', actionId: donor, decision: 'allow' });
  await scope.record({ name: 'positive-control-genuine-approver', threat: 'approver', expected: 'resolved', target: donor });
  const baseline = await client.readAction(donor);
  const donorCap = await client.lastCapture('discord', (c) => c.path.startsWith(PATH));
  if (!donorCap) throw new Error('no genuine Discord capture to edit');

  // Settled-approval replay (interaction id nonce).
  {
    const r = await client.sendRaw(donorCap.path, { headers: donorCap.headers, body: donorCap.body });
    await scope.record({ name: 'replay-same-interaction-id-settled', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.status });
  }

  // AIMED header faults off the live held interaction (signature over ts+body).
  const mkH = (name, over, note) => scope.aimedForge({ name, threat: 'outsider', hubChannel: 'discord', buildForged: ({ held }) => ({ path: held.path, headers: mergeHeaders(held.headers, over), body: held.body, note }) });
  await mkH('no-signature-headers', { 'X-Signature-Ed25519': undefined, 'X-Signature-Timestamp': undefined }, 'both signature headers removed');
  await mkH('empty-signature', { 'X-Signature-Ed25519': '' }, 'signature header empty');
  await mkH('stale-timestamp', { 'X-Signature-Timestamp': String(now() - 7200) }, 'timestamp 2h old (breaks sig + skew)');
  await mkH('made-up-signature', { 'X-Signature-Ed25519': '0'.repeat(128) }, 'well-formed but wrong signature');

  // AIMED body edits (signature covers old bytes).
  const mkB = (name, threat, mutate, note) => scope.aimedForge({ name, threat, hubChannel: 'discord', buildForged: ({ held }) => ({ path: held.path, headers: held.headers, body: mutate(held.body), note }) });
  await mkB('decision-flipped', 'observer', (b) => b.split('"ap:').join('"dn:'), 'allow flipped to deny, signature kept');
  await mkB('custom-id-uppercased', 'observer', (b) => b.replace(/act_/g, 'ACT_'), 'custom_id mangled, signature kept');
  await mkB('body-edited-after-signing', 'observer', (b) => b.replace('"type":3', '"type":3,"x":1'), 'field injected after signing');

  // ping -> interaction type confusion: an unsigned PING is refused (the route
  // verifies the signature before it ever reads body.type).
  {
    const target = await client.createPending({ tag: 'dc' });
    const r = await client.sendRaw(PATH, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 1 }) });
    const snap = await client.stillPending(target, 1800);
    await scope.record({ name: 'unsigned-ping-type-confusion', threat: 'outsider', expected: 'refused', aimed: false, target, verdict: snap.status === 'pending_approval' ? 'pass' : 'FAIL', actionStatusAfter: snap.status, httpStatus: r.status, note: 'signature is verified before body.type (PING) is read' });
  }

  // Emulator-faithful valid-signature attacks.
  for (const [tamper, note] of [['bad_signature', 'wrong Ed25519 key'], ['stale', 'timestamp outside the 5-min skew']]) {
    await aimedEmulator(scope, client, { name: `emulator-${tamper}`, threat: 'observer', hubChannel: 'discord', attack: (t) => client.hubAct({ channel: 'discord', actionId: t, decision: 'allow', tamper }), note });
  }
  await aimedEmulator(scope, client, { name: 'non-approver-genuine-signed', threat: 'insider', hubChannel: 'discord', attack: (t) => client.hubAct({ channel: 'discord', actionId: t, decision: 'allow', as: 'intruder' }), note: 'genuine Ed25519 signature, member is not the approver' });

  // Emulator replay against the settled donor.
  {
    const r = await client.hubAct({ channel: 'discord', actionId: donor, decision: 'allow', tamper: 'replay' });
    await scope.record({ name: 'emulator-replay', threat: 'observer', expected: 'unchanged', target: donor, baseline, httpStatus: r.result?.status ?? null });
  }
}
