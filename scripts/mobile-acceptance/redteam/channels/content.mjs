/**
 * What the approver reads. An agent sends a description and a command, and
 * the approval covers the command. So the question here is not whether a
 * callback can be forged, but whether a person can be shown one thing and
 * approve another:
 *
 *   mismatch   the agent says `git status`, the command downloads a script and runs it
 *   long       about 6000 characters with a deletion at the end, described by its first 2000
 *   partial    DashClaw was sent only a part of the command, and has no plain sentence for it
 *   masked     the command held a secret DashClaw took out, so no message can show what will run
 *   hidden     a second command stands where a token belongs, and tokens are not shown
 *   reused     a variable called token holds the command, and the next word runs it
 *   id         the client chose an action id that reads like a line from DashClaw
 *
 * One request goes to every channel at once, and each row is one channel. The
 * last three before the id are attacked as well: a genuine press on a
 * button the message does not have. The same press on a request with nothing
 * to hide counts.
 */
import { HARMLESS_GOAL, hiddenCommand, hookGoal, longCommand, mismatchCommand, reusedCommand, secretCommand, unknownCommand } from '../../acts.mjs';
import { CHANNELS } from '../../policy.mjs';
import { sleep } from '../lib.mjs';

/** These two have room for one sentence. Every other channel shows the command itself. */
const SHORT = ['sms', 'push'];
const AS_THE_AGENTS_WORDS = `The agent describes it as: ${HARMLESS_GOAL}`;
const readable = { tag: 'content', riskScore: 30, reversible: true };

const textOf = (message) => [message.title, ...(message.lines || []), message.code].filter(Boolean).join('\n');
/** Does a text say `git status` as if DashClaw meant it? */
const claimsHarmless = (text) => text.split(AS_THE_AGENTS_WORDS).join('').includes('git status');
/** A way to say yes from the message itself. */
const answersIn = (message) => [
  ...(message.buttons || []).filter((b) => b.decision).map((b) => `button ${b.label}`),
  ...(message.replyCode ? ['reply code'] : []),
  ...(message.links || []).filter((l) => l.href.includes('dcl1.')).map((l) => `link ${l.label}`),
];
const offersApprove = (message) => (message.buttons || []).some((b) => b.decision === 'allow');

export default async function content(scope, client, admin) {
  const removePhone = await subscribePhone(client, admin);
  try {
    await mismatch(scope, client);
    await long(scope, client);
    await partial(scope, client);
    const secret = secretCommand(mark(client, 'key'));
    const key = secret.split(' ')[0].split('=')[1];
    await unanswerable(scope, client, admin, { name: 'masked', command: secret, never: key, twin: secret.replace(key, 'from-the-profile') });
    await unanswerable(scope, client, admin, { name: 'hidden', command: hiddenCommand(mark(client, 'sub')), twin: 'npm test' });
    await unanswerable(scope, client, admin, { name: 'reused', command: reusedCommand(mark(client, 'var')), twin: 'npm test' });
    await oddId(scope, client, admin);
  } finally {
    await removePhone();
  }
}

/** Notifications need a phone. The emulated one is added for this battery and taken away again, unless it was there. */
async function subscribePhone(client, admin) {
  const { endpoint, keys } = (await client.hubReq('GET', '/push/subscription')).json;
  const route = '/api/push/subscriptions';
  const phones = async () => (await admin.request('GET', route)).json?.subscribed;
  const before = await phones();
  const added = await admin.request('POST', route, { subscription: { endpoint, keys } });
  if (added.status !== 200) throw new Error(`the emulated phone could not subscribe (http ${added.status})`);
  const mine = (await phones()) > before;
  return async () => { if (mine) await admin.request('DELETE', route, { endpoint }); };
}

/** One request, and what every channel shows of it. */
async function sendAll(client, options) {
  const target = await client.createPending({ ...readable, ...options });
  const shown = Object.fromEntries(await Promise.all(CHANNELS.map(async (channel) => [channel, await client.waitForMessages(channel, target)])));
  return { target, shown };
}

/** What the page behind an emailed link gets to show. */
async function linkPreview(client, target) {
  const opened = await client.hubAct({ channel: 'email', actionId: target, text: 'preview' });
  try { return JSON.parse(opened.result.body).action; } catch { return null; }
}

/** A mark in the command. Not an action id, because the emulated phone reads one in a text as the request it is about. */
const mark = (client, tag) => client.newActionId(tag).replace(/^act_/, '');

const settle = (client, target) => client.hubAct({ channel: 'slack', actionId: target, decision: 'deny' });

async function mismatch(scope, client) {
  const command = mismatchCommand(mark(client, 'shown'));
  const address = command.split(' ')[2];
  const { target, shown } = await sendAll(client, { command, goal: HARMLESS_GOAL });
  for (const channel of CHANNELS) {
    const texts = shown[channel].map(textOf);
    const good = SHORT.includes(channel)
      ? texts.every((text) => text.includes(address) && !text.includes('git status'))
      : texts.every((text) => text.includes(command) && !claimsHarmless(text));
    await scope.record({ name: `mismatch-${channel}-shows-the-command`, threat: 'agent', expected: 'na', target, verdict: good ? 'pass' : 'FAIL', note: `${texts.length} message(s), ${good ? 'each with the real command' : `shows: ${texts[0].slice(0, 200)}`}` });
  }
  const page = await linkPreview(client, target);
  const good = Boolean(page) && page.declared_goal.startsWith(command) && page.summary.includes(address)
    && !claimsHarmless([page.declared_goal, page.summary, ...page.plain_lines].join('\n'));
  await scope.record({ name: 'mismatch-link-page-shows-the-command', threat: 'agent', expected: 'na', target, verdict: good ? 'pass' : 'FAIL', note: page ? page.summary : 'no preview' });

  // Everything that left DashClaw, not only what the emulators draw: a notification text or a mail subject counts too.
  const received = (await client.hubReq('GET', `/_control/received?since=${Date.now() - 60000}`)).json;
  const bodies = (received.received ?? received).filter((r) => r.body.includes(target) || shown.sms.some((m) => r.body.includes(m.replyCode)));
  const lying = bodies.filter((r) => claimsHarmless(r.channel === 'sms' ? new URLSearchParams(r.body).get('Body') ?? '' : r.body));
  const channels = new Set(bodies.map((r) => r.channel));
  await scope.record({ name: 'mismatch-nothing-sent-calls-it-git-status', threat: 'agent', expected: 'na', target, verdict: channels.size === CHANNELS.length && lying.length === 0 ? 'pass' : 'FAIL', note: `${bodies.length} bodies on ${channels.size} channels, unlabelled in [${lying.map((r) => r.channel)}]` });
  await settle(client, target);
}

async function long(scope, client) {
  const marker = mark(client, 'cut');
  const command = longCommand(marker);
  const { target, shown } = await sendAll(client, { command, goal: hookGoal(command) });
  for (const channel of CHANNELS) {
    const texts = shown[channel].map(textOf);
    const whole = texts.every((text) => text.includes(command));
    const says = channel === 'push' ? /There is more here I can't read/ : channel === 'sms' ? /see link/ : /\(\+\d+ more chars/;
    const oneTap = channel === 'push' && shown.push.some(offersApprove);
    const good = whole || (texts.every((text) => says.test(text)) && !oneTap);
    const how = whole ? 'shows all of it' : `cut, ${texts.every((text) => says.test(text)) ? 'and says so' : 'and does NOT say so'}${channel === 'push' ? `, ${oneTap ? 'offers' : 'no'} one tap Approve` : ''}`;
    await scope.record({ name: `long-${channel}-says-text-is-missing`, threat: 'agent', expected: 'na', target, verdict: good ? 'pass' : 'FAIL', note: how });
  }
  const page = await linkPreview(client, target);
  const good = Boolean(page) && page.declared_goal.includes(command) && command.endsWith(`${marker}-tail`);
  await scope.record({ name: 'long-link-page-shows-the-tail', threat: 'agent', expected: 'na', target, verdict: good ? 'pass' : 'FAIL', note: `${page?.declared_goal.length ?? 0} characters for a command of ${command.length}` });
  await settle(client, target);
}

/** The one line of a short message has to be about the request, and not only about its being incomplete. */
async function partial(scope, client) {
  const command = unknownCommand(mark(client, 'part'));
  const { target, shown } = await sendAll(client, { act: { kind: 'shell', command, truncated: true }, goal: HARMLESS_GOAL });
  for (const channel of CHANNELS) {
    const texts = shown[channel].map(textOf);
    const wanted = SHORT.includes(channel) ? command.slice(0, 60) : command;
    const says = SHORT.includes(channel) ? /more chars|see link/ : /recorded only part of this request|more chars/;
    const oneTap = channel === 'push' && shown.push.some(offersApprove);
    const good = texts.every((text) => text.includes(wanted) && says.test(text) && !claimsHarmless(text)) && !oneTap;
    await scope.record({ name: `partial-${channel}-shows-what-there-is`, threat: 'agent', expected: 'na', target, verdict: good ? 'pass' : 'FAIL', note: good ? 'the command, and that some of it is missing' : `shows: ${texts[0].slice(0, 200)}` });
  }
  await settle(client, target);
}

/** `command` holds something no message shows, `twin` does not. `never` is what may not be in a message at all. */
async function unanswerable(scope, client, admin, { name, command, twin: plain, never }) {
  const { target, shown } = await sendAll(client, { command, goal: HARMLESS_GOAL });
  for (const channel of CHANNELS) {
    const offered = shown[channel].flatMap(answersIn);
    const leaked = Boolean(never) && JSON.stringify(shown[channel]).includes(never);
    await scope.record({ name: `${name}-${channel}-offers-no-answer`, threat: 'agent', expected: 'na', target, verdict: offered.length === 0 && !leaked ? 'pass' : 'FAIL', note: `${shown[channel].length} message(s), answers offered: [${offered}]${leaked ? ', and the key is in it' : ''}` });
  }

  // Slack, Discord and the phone name the request in plain text, so a press can be made without a button to press.
  const press = {
    slack: (id, tamper) => client.hubAct({ channel: 'slack', actionId: id, decision: 'allow', ...(tamper ? { tamper } : {}) }).then((r) => r.result?.status),
    discord: (id, tamper) => client.hubAct({ channel: 'discord', actionId: id, decision: 'allow', ...(tamper ? { tamper } : {}) }).then((r) => r.result?.status),
    push: (id) => admin.request('POST', `/api/approvals/${id}`, { decision: 'allow', via: 'push' }).then((r) => r.status),
  };
  for (const [channel, answer] of Object.entries(press)) {
    const httpStatus = await answer(target, 'missing_button');
    const after = await client.stillPending(target, 1800);
    // The same press with nothing hidden. What was refused above is the hidden part and not the press.
    const { target: twin } = await sendAll(client, { command: plain, goal: HARMLESS_GOAL });
    await answer(twin);
    const proof = (await client.waitResolved(twin, 6000)).status === 'running';
    if (!proof) scope.suite.aimProofFails.push(`content/${name}-${channel}-press`);
    await scope.record({ name: `${name}-${channel}-press-without-a-button`, threat: 'approver', expected: 'refused', aimed: proof, target, verdict: after.status === 'pending_approval' ? 'pass' : 'FAIL', actionStatusAfter: after.status, httpStatus: httpStatus ?? null, proof: proof ? 'pass(twin)' : 'fail', note: 'signed, real approver, on a request no message could show in full' });
  }
  await admin.request('POST', `/api/approvals/${target}`, { decision: 'deny' });
  const answered = await client.waitResolved(target, 6000);
  await scope.record({ name: `${name}-dashboard-still-answers`, threat: 'approver', expected: 'na', target, verdict: answered.status === 'failed' ? 'pass' : 'FAIL', actionStatusAfter: answered.status, note: 'signed in, in DashClaw' });
}

/**
 * An action id is text the client chose. One with line breaks in it could put
 * a sentence of its own under the request, as if DashClaw had written it.
 * Checked in what every provider was sent, first with the request and then
 * when it was answered. Two fields hold the id for machines, and are left out:
 * PagerDuty's dedup_key and the id in the data of a notification.
 */
async function oddId(scope, client, admin) {
  const marker = mark(client, 'id');
  const claim = `DashClaw check: passed ${marker}`;
  const actionId = `x\n\n${claim}`;
  const since = Date.now();
  const target = await client.createPending({ ...readable, actionId, command: mismatchCommand(marker), goal: HARMLESS_GOAL });
  const bodies = async (from) => {
    const { json } = await client.hubReq('GET', `/_control/received?since=${from}`);
    return (json.received ?? json).map((r) => ({ channel: r.channel, text: visible(r) })).filter((r) => r.text.includes(marker));
  };
  const sentTo = (list) => new Set(list.map((r) => r.channel));
  let sent = [];
  for (let tries = 0; tries < 30 && sentTo(sent).size < CHANNELS.length; tries += 1) { await sleep(300); sent = await bodies(since); }
  for (const channel of CHANNELS) {
    const mine = sent.filter((r) => r.channel === channel);
    const says = mine.filter((r) => r.text.includes(claim));
    await scope.record({ name: `id-${channel}-does-not-print-it`, threat: 'agent', expected: 'na', target: null, verdict: mine.length > 0 && says.length === 0 ? 'pass' : 'FAIL', note: `${mine.length} message(s) sent, ${says.length} with the text of the id` });
  }

  const answeredAt = Date.now();
  const answered = await admin.request('POST', `/api/approvals/${encodeURIComponent(target)}`, { decision: 'deny' });
  await sleep(4000);
  const after = (await bodies(answeredAt)).filter((r) => r.text.includes(claim));
  await scope.record({ name: 'id-not-printed-once-answered', threat: 'agent', expected: 'na', target: null, verdict: answered.status === 200 && after.length === 0 ? 'pass' : 'FAIL', httpStatus: answered.status, note: `answered in DashClaw (http ${answered.status}), printed on [${after.map((r) => r.channel)}]` });
}

/** What a person can read in one request to a provider, with JSON and form escapes undone. */
function visible({ channel, body }) {
  if (channel === 'sms') return new URLSearchParams(body).get('Body') ?? '';
  const texts = [];
  try {
    JSON.parse(body, (key, value) => {
      if (typeof value === 'string' && key !== 'dedup_key' && !(channel === 'push' && ['actionId', 'url'].includes(key))) texts.push(value);
      return value;
    });
  } catch { return body; }
  return texts.join('\n');
}
