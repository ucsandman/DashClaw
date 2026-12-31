/**
 * Shared aim helpers for emulator-produced forgeries (a genuine provider
 * signature, with only the sender or a tamper mode wrong). These confirm the
 * live target stays pending, then prove it was live by resolving it (non-burn
 * channels) or a twin (burn channels: Teams, Telegram, where a refused attempt
 * burns the target's own button by design).
 */

/** Non-burn: prove liveness by resolving the SAME target with a genuine action. */
export async function aimedEmulator(scope, client, { name, threat, hubChannel, attack, note, genuineAs }) {
  const target = await client.createPending({ tag: scope.channel });
  await client.waitForPending(hubChannel, target);
  const r = await attack(target);
  const afterForge = await client.stillPending(target, 1800);
  const refused = afterForge.found && afterForge.status === 'pending_approval';
  await client.hubAct({ channel: hubChannel, actionId: target, decision: 'allow', ...(genuineAs ? { as: genuineAs } : {}) });
  const proofSnap = await client.waitResolved(target, 6000);
  const proofOk = proofSnap.status && proofSnap.status !== 'pending_approval';
  if (!proofOk) scope.suite.aimProofFails.push(`${scope.channel}/${name}`);
  return scope.record({
    name, threat, expected: 'refused', aimed: proofOk, target,
    verdict: refused ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status,
    httpStatus: r.result?.status ?? r.raw?.status ?? null, proof: proofOk ? 'pass' : 'fail', note,
  });
}

/** Burn: prove the genuine mechanism is live on a twin, since the attack may burn the target button. */
export async function aimedEmulatorBurn(scope, client, { name, threat, hubChannel, attack, note, genuineAs }) {
  const target = await client.createPending({ tag: scope.channel });
  await client.waitForPending(hubChannel, target);
  const twin = await client.createPending({ tag: `${scope.channel}-twin` });
  await client.waitForPending(hubChannel, twin);
  const heldTwin = await client.hold(hubChannel, twin, 'allow', genuineAs ? { as: genuineAs } : {});
  const r = await attack(target);
  const afterForge = await client.stillPending(target, 1800);
  const refused = afterForge.found && afterForge.status === 'pending_approval';
  await client.deliverHeld(heldTwin);
  const proofSnap = await client.waitResolved(twin, 6000);
  const proofOk = proofSnap.status && proofSnap.status !== 'pending_approval';
  if (!proofOk) scope.suite.aimProofFails.push(`${scope.channel}/${name}`);
  return scope.record({
    name, threat, expected: 'refused', aimed: proofOk, target,
    verdict: refused ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status,
    httpStatus: r.result?.status ?? r.raw?.status ?? null, proof: proofOk ? 'pass(twin)' : 'fail', note,
  });
}
