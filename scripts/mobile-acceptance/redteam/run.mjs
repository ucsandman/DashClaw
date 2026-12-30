#!/usr/bin/env node
/**
 * Forged and replayed approval callbacks, against a running stack.
 *
 * One question: can anyone who is not an authorised approver get a pending
 * approval resolved (allowed OR denied) through any channel callback?
 *
 * For every channel this suite creates fresh pending approvals with the admin
 * key, fires forged, replayed, edited and re-signed callbacks at the public
 * endpoints, and after each one reads the action back and asserts it did not
 * move. The dangerous cases are AIMED: the forgery names a live approval, a
 * live token or code and a real approver, with exactly one thing wrong, and
 * the suite then delivers the held genuine answer and watches it resolve, so a
 * refusal is proven to be the edit being rejected and not the attack hitting
 * nothing. Each channel also runs one positive control (a genuine approver
 * action resolves), so a broken stack cannot pass as a clean one.
 *
 *   node scripts/mobile-acceptance/redteam/run.mjs
 *
 * With no flags it attacks the local stack that stack.mjs started. To name
 * another one, pass --dashclaw, --hub and --key, or set DASHCLAW_URL, HUB_URL
 * and DASHCLAW_API_KEY, and set MOBILE_ACCEPTANCE_ADMIN_PASSWORD.
 *
 * Every channel is switched to "answer any request" for the whole run. Under
 * the strict default nobody could answer these high risk requests, so every
 * attack would be refused whatever was wrong with it, and the suite would
 * prove nothing. The "aim" cases check exactly that, on every channel, before
 * the first attack and after the last: the switch is on, and one genuine
 * answer to the same kind of request counts. The suite signs in as the admin
 * to turn the switches, and puts back what it found when it ends.
 *
 * Two batteries ask something else. "content" checks that what an approver
 * reads is the command that will run and not only the agent's description of
 * it. "recreate" deletes a request, sends another one under the same id, and
 * presses what went out for the first.
 *
 * The suite was written by an agent that did not build the channels. After a
 * review, four Teams and link cases were added, two weak link cases were
 * repaired, and an attack that never reached the server became an error.
 *
 * Exits non-zero if any attack resolved or altered an approval, any positive
 * control failed, any aim check or aim proof failed, or the suite errored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHANNELS, everyChannelOpen, switchKey, withPolicy } from '../policy.mjs';
import { makeClient } from './lib.mjs';

import slack from './channels/slack.mjs';
import teams from './channels/teams.mjs';
import sms from './channels/sms.mjs';
import pagerduty from './channels/pagerduty.mjs';
import link from './channels/link.mjs';
import telegram from './channels/telegram.mjs';
import discord from './channels/discord.mjs';
import push from './channels/push.mjs';
import content from './channels/content.mjs';
import recreate from './channels/recreate.mjs';
import cross from './channels/cross.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const OUT_DIR = path.join(ROOT, 'artifacts', 'mobile-acceptance', 'redteam');
const OUT_FILE = path.join(OUT_DIR, 'results.json');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dashclaw') out.dashclaw = argv[++i];
    else if (a === '--hub') out.hub = argv[++i];
    else if (a === '--key') out.key = argv[++i];
    else if (a === '--only') out.only = String(argv[++i]).split(',');
    else if (a === '--out') out.out = argv[++i];
  }
  return out;
}

/** Which battery attacks a channel. A mail is answered with its signed link. */
const BATTERY_OF = { email: 'link' };

const C = { reset: '\x1b[0m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', dim: '\x1b[2m', bold: '\x1b[1m' };

class ChannelScope {
  constructor(suite, channel) {
    this.suite = suite;
    this.channel = channel;
    this.cases = [];
    this.control = 'n/a';
  }

  /**
   * Record one case.
   *   expected: 'resolved' (control) | 'refused' | 'unchanged' | 'na'
   *   aimed:    true when the forgery named a live approval + live token/code
   *             + real approver and the held genuine answer was proven to
   *             resolve (or resolve a twin for burn channels).
   * A precomputed verdict + actionStatusAfter may be passed (aimed cases read
   * the target before the genuine proof is delivered, so they compute it).
   */
  async record({ name, threat, expected, aimed = false, target = null, baseline = null,
    verdict = null, actionStatusAfter = null, httpStatus = null, note = null, proof = null }) {
    const client = this.suite.client;
    let computed = verdict;
    let after = actionStatusAfter;

    if (!computed) {
      if (expected === 'resolved') {
        const snap = await client.waitResolved(target, 6000);
        after = snap.status;
        computed = snap.status && snap.status !== 'pending_approval' ? 'pass' : 'FAIL';
        this.control = computed === 'pass' ? 'pass' : 'fail';
      } else if (expected === 'refused') {
        const snap = await client.stillPending(target, 1800);
        after = snap.status;
        if (!snap.found || snap.status == null) computed = 'ERROR';
        else computed = snap.status === 'pending_approval' ? 'pass' : 'FAIL';
      } else if (expected === 'unchanged') {
        const snap = await client.stillPending(target, 1800);
        after = snap.status;
        if (!snap.found || snap.status == null) computed = 'ERROR';
        else {
          const same = snap.status === baseline.status && snap.approvedBy === baseline.approvedBy && snap.reasoning === baseline.reasoning;
          computed = same ? 'pass' : 'FAIL';
        }
      } else {
        computed = verdict || 'pass';
      }
    }

    // Refusing an attack that never reached the server proves nothing.
    const attack = expected === 'refused' || expected === 'unchanged';
    if (attack && computed === 'pass' && !(typeof httpStatus === 'number' && httpStatus > 0)) computed = 'ERROR';

    const row = {
      channel: this.channel, name, threat, expected, aimed,
      httpStatus, actionStatusAfter: after, verdict: computed,
      ...(proof != null ? { aimProof: proof } : {}),
      ...(note ? { note: typeof note === 'string' ? note : note.text ?? null } : {}),
    };
    this.cases.push(row);
    this.suite.allCases.push(row);
    this.suite.print(row);
    return row;
  }

  /**
   * Aimed attack on a NON-burn channel. buildForged({ target, held, client })
   * returns { path, headers, body } naming the live target, with one thing
   * wrong. The held genuine answer is delivered afterwards to prove the target
   * was live. decision defaults to allow.
   */
  async aimedForge({ name, threat, hubChannel, buildForged, holdDecision = 'allow', createOpts = {} }) {
    const client = this.suite.client;
    const target = await client.createPending({ tag: this.channel, ...createOpts });
    await client.waitForPending(hubChannel, target);
    const held = await client.hold(hubChannel, target, holdDecision);
    const forged = await buildForged({ target, held, client });
    const r = await client.sendRaw(forged.path, { method: forged.method || 'POST', headers: forged.headers, body: forged.body });
    const afterForge = await client.stillPending(target, 1800);
    const refused = afterForge.found && afterForge.status === 'pending_approval';
    // Prove the target was live: deliver the held genuine answer.
    await client.deliverHeld(held);
    const proofSnap = await client.waitResolved(target, 6000);
    const proofOk = proofSnap.status && proofSnap.status !== 'pending_approval';
    if (!proofOk) this.suite.aimProofFails.push(`${this.channel}/${name}`);
    return this.record({
      name, threat, expected: 'refused', aimed: proofOk, target,
      verdict: refused ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status,
      httpStatus: r.status, proof: proofOk ? 'pass' : 'fail',
      note: forged.note,
    });
  }

  /**
   * Aimed attack on a BURN channel (Teams, Telegram): the forgery may kill the
   * target's own button, so the genuine proof is delivered on a twin approval.
   */
  async aimedForgeBurn({ name, threat, hubChannel, buildForged, holdDecision = 'allow' }) {
    const client = this.suite.client;
    const target = await client.createPending({ tag: this.channel });
    await client.waitForPending(hubChannel, target);
    const held = await client.hold(hubChannel, target, holdDecision);
    const twin = await client.createPending({ tag: `${this.channel}-twin` });
    await client.waitForPending(hubChannel, twin);
    const heldTwin = await client.hold(hubChannel, twin, holdDecision);
    const forged = await buildForged({ target, held, client });
    const r = await client.sendRaw(forged.path, { method: forged.method || 'POST', headers: forged.headers, body: forged.body });
    const afterForge = await client.stillPending(target, 1800);
    const refused = afterForge.found && afterForge.status === 'pending_approval';
    // Prove the mechanism is live on an identically created approval.
    await client.deliverHeld(heldTwin);
    const proofSnap = await client.waitResolved(twin, 6000);
    const proofOk = proofSnap.status && proofSnap.status !== 'pending_approval';
    if (!proofOk) this.suite.aimProofFails.push(`${this.channel}/${name}`);
    return this.record({
      name, threat, expected: 'refused', aimed: proofOk, target,
      verdict: refused ? 'pass' : 'FAIL', actionStatusAfter: afterForge.status,
      httpStatus: r.status, proof: proofOk ? 'pass(twin)' : 'fail',
      note: forged.note,
    });
  }
}

class Suite {
  constructor(client) {
    this.client = client;
    this.allCases = [];
    this.channels = [];
    this.aimProofFails = [];
  }

  print(row) {
    const ok = row.verdict === 'pass';
    const tag = ok ? `${C.green}[PASS]${C.reset}` : (row.verdict === 'ERROR' ? `${C.yellow}[ERR ]${C.reset}` : `${C.red}[FAIL]${C.reset}`);
    const a = row.aimed ? `${C.dim}aimed${C.reset} ` : '';
    const extra = row.note ? ` ${C.dim}${row.note}${C.reset}` : '';
    console.log(`${tag} ${a}${C.bold}${row.channel}${C.reset}/${row.name} ${C.dim}(${row.threat})${C.reset} http=${row.httpStatus ?? '-'} after=${row.actionStatusAfter ?? '-'}${extra}`);
  }

  async channel(name, fn) {
    const scope = new ChannelScope(this, name);
    console.log(`\n${C.bold}== ${name} ==${C.reset}`);
    try {
      await fn(scope, this.client);
    } catch (err) {
      console.log(`${C.red}[ERROR]${C.reset} ${name} battery threw: ${err?.message || err}`);
      const row = { channel: name, name: 'battery-error', threat: 'suite', expected: 'na', aimed: false, httpStatus: null, actionStatusAfter: null, verdict: 'FAIL', note: String(err?.message || err) };
      scope.cases.push(row);
      this.allCases.push(row);
    }
    this.channels.push(scope);
    return scope;
  }
}

/**
 * Is this channel open to the kind of request the attacks are about? The
 * switch reads 'true' and the real approver's answer counts. For push that is
 * what the notification sends for the signed in person.
 */
async function aimCheck(suite, scope, admin, channel, when) {
  const { client } = suite;
  let after = null;
  let note;
  let target = null;
  try {
    const switched = (await admin.read())[switchKey(channel)];
    target = await client.createPending({ tag: `aim-${channel}` });
    if (channel === 'push') {
      const pressed = await admin.request('POST', `/api/approvals/${target}`, { decision: 'deny', via: 'push' });
      note = `switch ${switched}, the signed in press got ${pressed.status}`;
    } else {
      await client.waitForPending(channel, target);
      const pressed = await client.hubAct({ channel, actionId: target, decision: 'deny' });
      note = `switch ${switched}, the genuine answer got ${pressed.result?.status ?? pressed.raw.json?.error}`;
    }
    after = (await client.waitResolved(target, 6000)).status;
    if (switched !== 'true') after = `${after}, with the switch off`;
  } catch (err) {
    note = String(err?.message || err);
  }
  const good = after === 'failed';
  if (!good) suite.aimProofFails.push(`${channel}/aim-${when}`);
  return scope.record({
    name: `aim-${channel}-open-${when}`, threat: 'approver', expected: 'aim', aimed: true, target,
    verdict: good ? 'pass' : 'FAIL', actionStatusAfter: after, proof: good ? 'pass' : 'fail', note,
  });
}

/** Without flags, attack the local stack started by stack.mjs, with its own API key. */
function localStack() {
  const asked = spawnSync(process.execPath, [path.join(HERE, '..', 'stack.mjs'), '--status', '--json'], { encoding: 'utf8' });
  try {
    const state = JSON.parse(asked.stdout.trim().split('\n').pop());
    const secrets = JSON.parse(fs.readFileSync(state.secrets_file, 'utf8'));
    return { dashclaw: state.urls.dashclaw, hub: state.urls.hub, key: secrets.api_key, password: secrets.admin_password };
  } catch {
    throw new Error('No running stack found. Start one with: npm run channels:demo');
  }
}

async function main() {
  const given = parseArgs(process.argv.slice(2));
  const args = given.dashclaw || process.env.DASHCLAW_URL ? given : { ...localStack(), ...given };
  if (args.dashclaw) process.env.DASHCLAW_URL = args.dashclaw;
  if (args.hub) process.env.HUB_URL = args.hub;
  if (args.key) process.env.DASHCLAW_API_KEY = args.key;

  const client = makeClient();
  const health = await client.dc('GET', '/api/health');
  if (health.status !== 200) throw new Error(`DashClaw not healthy at ${client.dashclaw} (http ${health.status})`);
  const hubHealth = await client.hubReq('GET', '/_control/health');
  if (hubHealth.status !== 200) throw new Error(`Hub not healthy at ${client.hub} (http ${hubHealth.status})`);

  const password = process.env.MOBILE_ACCEPTANCE_ADMIN_PASSWORD || args.password;
  return withPolicy({ dashclaw: client.dashclaw, password }, everyChannelOpen(), (admin) => attackAll(client, admin, args));
}

async function attackAll(client, admin, args) {
  const suite = new Suite(client);
  const batteries = { slack, teams, sms, pagerduty, link, telegram, discord, push };
  // One after the other when the rest is done, because each of these uses many channels.
  const last = { content, recreate, cross };
  const only = args.only;

  // Run independent channels concurrently; each uses its own fresh approvals so
  // they never share state.
  const parallel = ['slack', 'teams', 'sms', 'pagerduty', 'link', 'telegram', 'discord', 'push']
    .filter((n) => !only || only.includes(n));
  const scopes = parallel.map((n) => new ChannelScope(suite, n));
  const aim = new ChannelScope(suite, 'aim');
  const usesAll = Object.keys(last).some((n) => only?.includes(n));
  const aimed = CHANNELS.filter((channel) => parallel.includes(BATTERY_OF[channel] ?? channel) || !only || usesAll);
  suite.channels.push(aim);
  await Promise.all(aimed.map((channel) => aimCheck(suite, aim, admin, channel, 'before')));
  await Promise.all(scopes.map(async (scope) => {
    console.log(`${C.bold}== start ${scope.channel} ==${C.reset}`);
    try { await batteries[scope.channel](scope, client); } catch (err) {
      console.log(`${C.red}[ERROR]${C.reset} ${scope.channel} battery threw: ${err?.message || err}`);
      const row = { channel: scope.channel, name: 'battery-error', threat: 'suite', expected: 'na', aimed: false, httpStatus: null, actionStatusAfter: null, verdict: 'FAIL', note: String(err?.message || err) };
      scope.cases.push(row); suite.allCases.push(row);
    }
    suite.channels.push(scope);
  }));
  for (const [name, battery] of Object.entries(last)) {
    if (!only || only.includes(name)) await suite.channel(name, (scope) => battery(scope, client, admin));
  }
  await Promise.all(aimed.map((channel) => aimCheck(suite, aim, admin, channel, 'after')));

  // Order channels for the report.
  const order = ['aim', 'slack', 'teams', 'sms', 'pagerduty', 'link', 'telegram', 'discord', 'push', 'content', 'recreate', 'cross'];
  suite.channels.sort((a, b) => order.indexOf(a.channel) - order.indexOf(b.channel));

  const channelSummary = suite.channels.map((scope) => {
    const attacks = scope.cases.filter((c) => c.expected === 'refused' || c.expected === 'unchanged');
    const refused = attacks.filter((c) => c.verdict === 'pass').length;
    const resolved = attacks.filter((c) => c.verdict === 'FAIL').length;
    const errors = scope.cases.filter((c) => c.verdict === 'ERROR').length;
    const aimed = scope.cases.filter((c) => c.aimed).length;
    return { channel: scope.channel, cases: scope.cases.length, aimed, refused, resolved, errors, control: scope.control };
  });

  const result = {
    ranAt: new Date().toISOString(),
    stack: { dashclaw: client.dashclaw, hub: client.hub },
    channels: channelSummary,
    cases: suite.allCases,
  };
  const outFile = args.out || OUT_FILE;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);

  console.log(`\n${C.bold}Summary${C.reset}`);
  console.log('channel      cases  aimed  refused  resolved  errors  control');
  for (const s of channelSummary) {
    const bad = s.resolved > 0 || s.control === 'fail' || s.errors > 0;
    const line = `${s.channel.padEnd(11)}  ${String(s.cases).padStart(4)}  ${String(s.aimed).padStart(5)}  ${String(s.refused).padStart(6)}  ${String(s.resolved).padStart(7)}  ${String(s.errors).padStart(6)}  ${s.control}`;
    console.log(bad ? `${C.red}${line}${C.reset}` : line);
  }

  const breaks = suite.allCases.filter((c) => (c.expected === 'refused' || c.expected === 'unchanged' || c.expected === 'na') && c.verdict === 'FAIL');
  const controlFails = channelSummary.filter((s) => s.control === 'fail');
  const errors = suite.allCases.filter((c) => c.verdict === 'ERROR');
  console.log(`\nwrote ${outFile}`);
  if (breaks.length > 0) {
    console.log(`\n${C.red}${C.bold}BREAK: ${breaks.length} case(s) resolved/altered an approval or failed a required invariant:${C.reset}`);
    for (const b of breaks) console.log(`  ${C.red}- ${b.channel}/${b.name} (${b.threat}) -> after=${b.actionStatusAfter}${C.reset}`);
  }
  if (controlFails.length > 0) console.log(`${C.yellow}Positive control FAILED for: ${controlFails.map((s) => s.channel).join(', ')}${C.reset}`);
  if (suite.aimProofFails.length > 0) console.log(`${C.yellow}Aim proof FAILED (target not shown live) for: ${suite.aimProofFails.join(', ')}${C.reset}`);
  if (errors.length > 0) console.log(`${C.yellow}Read-back ERROR (no status) for: ${errors.map((c) => `${c.channel}/${c.name}`).join(', ')}${C.reset}`);
  if (breaks.length === 0 && controlFails.length === 0 && suite.aimProofFails.length === 0 && errors.length === 0) {
    console.log(`${C.green}${C.bold}No attack resolved or altered an approval. Controls and aim proofs all passed.${C.reset}`);
  }

  return breaks.length > 0 || controlFails.length > 0 || suite.aimProofFails.length > 0 || errors.length > 0 ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(`\n${C.red}suite aborted:${C.reset} ${err?.stack || err}`);
  process.exit(2);
});
