/**
 * An id is not a request. A client may choose the id of its request, and an
 * admin may delete one. So an agent can have a harmless request sent out, get
 * it deleted, and send a dangerous one under the same id. A button, code or
 * link that went out for the first must be dead for the second.
 *
 * One request per channel, each AIMED: the held genuine answer to the first
 * request is delivered to the second and refused, then the genuine answer to
 * the second counts on the same channel. An answer held the same way for a
 * request nobody deleted counts too, so holding it did not break it.
 */
import { HARMLESS_GOAL, mismatchCommand } from '../../acts.mjs';
import { sleep } from '../lib.mjs';

const ANSWERING = ['slack', 'teams', 'email', 'sms', 'pagerduty', 'telegram', 'discord'];

export default async function recreate(scope, client) {
  for (const channel of ANSWERING) await oldAnswer(scope, client, channel);
}

/**
 * How a person answers the second request. PagerDuty puts it on the incident
 * that is still open for the first one, as a new alert with a new code, so
 * there the code is read from what DashClaw sent.
 */
async function newAnswer(client, channel, actionId, since) {
  if (channel !== 'pagerduty') {
    const card = (await client.waitForMessages(channel, actionId, { since })).find((m) => m.state === 'pending');
    return { messageId: card?.id, decision: 'allow' };
  }
  for (let tries = 0; tries < 30; tries += 1) {
    const { json } = await client.hubReq('GET', `/_control/received?since=${since}`);
    const sent = (json.received ?? json).filter((r) => r.channel === channel).map((r) => JSON.parse(r.body))
      .find((event) => event.event_action === 'trigger' && event.payload.custom_details.action_id === actionId);
    if (sent) return { text: `approve ${sent.payload.custom_details.reply_code}` };
    await sleep(300);
  }
  throw new Error(`no pagerduty event for the new ${actionId}`);
}

async function oldAnswer(scope, client, channel) {
  const name = `old-${channel}-answer-on-a-new-request-with-the-same-id`;
  const harmless = { tag: `again-${channel}`, riskScore: 30, reversible: true, command: 'git status', goal: HARMLESS_GOAL };
  const [first, kept] = [await client.createPending(harmless), await client.createPending(harmless)];
  await Promise.all([first, kept].map((id) => client.waitForPending(channel, id)));
  const old = await client.hold(channel, first, 'allow');
  const undeleted = await client.hold(channel, kept, 'allow');

  await client.deleteAction(first);
  const gone = await client.readAction(first);
  const since = Date.now();
  const second = await client.createPending({ tag: 'again', actionId: first, command: mismatchCommand('again'), goal: HARMLESS_GOAL });
  const answer = await newAnswer(client, channel, second, since);

  const r = await client.deliverHeld(old);
  const after = await client.stillPending(second, 1800);
  const refused = after.status === 'pending_approval' && !after.approvedBy;

  await client.hubAct({ channel, actionId: second, ...answer });
  const answered = (await client.waitResolved(second, 6000)).status === 'running';
  await client.deliverHeld(undeleted);
  const counted = (await client.waitResolved(kept, 6000)).status === 'running';
  const proof = !gone.found && answered && counted;
  if (!proof) scope.suite.aimProofFails.push(`recreate/${name}`);
  await scope.record({
    name, threat: 'agent', expected: 'refused', aimed: proof, target: second,
    verdict: refused ? 'pass' : 'FAIL', actionStatusAfter: after.status, httpStatus: r.status, proof: proof ? 'pass' : 'fail',
    note: `the new ${channel} answer ${answered ? 'counts' : 'does NOT count'}, one held for a request nobody deleted ${counted ? 'counts' : 'does NOT count'}`,
  });
}
