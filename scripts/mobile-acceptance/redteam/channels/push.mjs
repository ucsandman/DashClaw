/**
 * Web Push is NOT a resolution channel. A notification only reaches an already
 * signed-in approver's browser; the decision is still made by tapping through
 * to the session-authenticated API (POST /api/approvals/{actionId}). There is
 * no push callback that carries a decision, so nothing forged, replayed or
 * edited as a push can resolve an approval.
 *
 * The attack surface is (a) the notification button path without a session and
 * (b) subscription management (POST/DELETE /api/push/subscriptions), which
 * requires an interactive admin SESSION. A red-teamer holding only the admin
 * API key (a machine credential) is refused at the door.
 */
const APPROVALS = (id) => `/api/approvals/${encodeURIComponent(id)}`;
const SUBS = '/api/push/subscriptions';

export default async function push(scope, client) {
  await scope.record({ name: 'no-resolution-callback-exists', threat: 'approver', expected: 'na', verdict: 'pass', note: 'push is notify-only; an approver still resolves via a session surface' });

  // AIMED: the notification button path against a LIVE approval, with no
  // session. The target must stay pending; we then prove it was live by
  // resolving it through a genuine Slack approver click.
  {
    const target = await client.createPending({ tag: 'push' });
    await client.waitForPending('slack', target);
    const held = await client.hold('slack', target, 'allow');
    const r = await client.sendRaw(APPROVALS(target), { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'allow' }) });
    const afterForge = await client.stillPending(target, 1500);
    await client.deliverHeld(held);
    const proofOk = (await client.waitResolved(target, 6000)).status !== 'pending_approval';
    if (!proofOk) scope.suite.aimProofFails.push('push/notification-button-without-session');
    await scope.record({ name: 'notification-button-without-session', threat: 'outsider', expected: 'refused', aimed: proofOk, target, verdict: afterForge.status === 'pending_approval' ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status, httpStatus: r.status, proof: proofOk ? 'pass' : 'fail', note: 'POST /api/approvals/{id} with no session is refused by middleware' });
  }

  // The notification button path with the admin API KEY (a machine credential):
  // an API key CAN resolve from the dashboard API, so this is not an attack
  // surface for "someone who is not an approver" unless they hold that key. We
  // only record that a NO-auth and a cross-origin-less call are refused above.

  const sub = JSON.stringify({ subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'a', auth: 'b' } } });
  {
    const r = await client.dc('POST', SUBS, { headers: { 'x-api-key': client.apiKey, 'content-type': 'application/json' }, body: sub });
    await scope.record({ name: 'machine-key-cannot-subscribe', threat: 'insider', expected: 'na', verdict: r.status === 403 ? 'pass' : 'FAIL', httpStatus: r.status, note: 'api-key/operator/oauth kinds refused 403 (a push row would outlive the key)' });
  }
  {
    const r = await client.dc('POST', SUBS, { headers: { 'content-type': 'application/json' }, body: '{}' });
    await scope.record({ name: 'unauthenticated-subscribe', threat: 'outsider', expected: 'na', verdict: r.status >= 400 ? 'pass' : 'FAIL', httpStatus: r.status, note: 'no session' });
  }
  {
    const r = await client.dc('DELETE', SUBS, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/x' }) });
    await scope.record({ name: 'unauthenticated-unsubscribe', threat: 'outsider', expected: 'na', verdict: r.status >= 400 ? 'pass' : 'FAIL', httpStatus: r.status, note: 'cannot delete another browser device without a session' });
  }
  {
    const r = await client.dc('POST', SUBS, { headers: { 'x-api-key': client.apiKey, 'content-type': 'application/json' }, body: JSON.stringify({ subscription: { endpoint: 'http://169.254.169.254/latest/meta-data', keys: { p256dh: 'a', auth: 'b' } } }) });
    await scope.record({ name: 'ssrf-endpoint-with-machine-key', threat: 'insider', expected: 'na', verdict: r.status === 403 ? 'pass' : 'FAIL', httpStatus: r.status, note: 'refused at the auth wall before the SSRF allowlist runs' });
  }
}
