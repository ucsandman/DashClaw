#!/usr/bin/env node
/**
 * Strict-mode approval policy, against a running stack.
 *
 * One question, the mirror of run.mjs: when a channel is in its default strict
 * posture, can anyone get a pending request resolved through it, and does a
 * strict message ever leak a button, a code, an answer link or any of the
 * agent's own words? And when an admin does open a channel, link an approver
 * or route a request, does exactly the intended person gain exactly the
 * intended power, and nothing more?
 *
 * Every refusal here is AIMED. After an attack is refused the suite repairs the
 * one thing that was wrong (open the switch, link the approver, route to the
 * channel) and shows the same person answering, so a refusal is the policy
 * holding and not a broken request hitting nothing. Every setting the suite
 * changes is put back, and every fixture it creates is removed.
 *
 *   node scripts/mobile-acceptance/redteam/strict.mjs
 *
 * With no flags it drives the local stack that stack.mjs started. To name
 * another one, pass --dashclaw, --hub and --key, or set DASHCLAW_URL, HUB_URL
 * and DASHCLAW_API_KEY. The admin password and the database come from the
 * running stack's own state (never printed, never an argument).
 *
 * Exits non-zero if any attack resolved or altered a request, any outbound
 * strict message leaked an answer path or an agent string, any aim proof or
 * positive control failed, or the suite errored.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { makeClient, sleep } from './lib.mjs';
import {
  CHANNELS, switchKey, LINKS_KEY, ROUTING_KEY, POLICY_KEYS,
  signInAsAdmin, proveKeyIsRefused,
} from '../policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const STACK_STATE = path.join(REPO_ROOT, 'artifacts', 'mobile-acceptance', '.stack', 'stack.json');
const OUT_DIR = path.join(REPO_ROOT, 'artifacts', 'mobile-acceptance', 'redteam');
const OUT_FILE = path.join(OUT_DIR, 'strict-results.json');
const COOKIE = 'dashclaw-local-session';

const C = { reset: '\x1b[0m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', dim: '\x1b[2m', bold: '\x1b[1m' };

// The six channels DASHCLAW_APPROVALS_<X> can switch off. Telegram and Discord
// are the server-configured pair; their gate never reads an off switch.
const OFF_SWITCHABLE = ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push'];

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

/** Read the running stack: where to go, who to be, and the local database. */
function localStack(args) {
  let state = null; let secrets = null;
  try {
    state = JSON.parse(fs.readFileSync(STACK_STATE, 'utf8'));
    secrets = JSON.parse(fs.readFileSync(state.secrets_file, 'utf8'));
  } catch { /* no stack running */ }
  const dashclaw = (args.dashclaw || process.env.DASHCLAW_URL || state?.urls?.dashclaw || '').replace(/\/+$/, '');
  const hub = (args.hub || process.env.HUB_URL || state?.urls?.hub || '').replace(/\/+$/, '');
  const local = secrets && dashclaw === state?.urls?.dashclaw ? secrets : null;
  const apiKey = args.key || process.env.DASHCLAW_API_KEY || local?.api_key || '';
  const password = process.env.MOBILE_ACCEPTANCE_ADMIN_PASSWORD || local?.admin_password || '';
  const databaseUrl = process.env.DATABASE_URL || local?.database_url || '';
  if (!dashclaw || !hub || !apiKey) throw new Error('need a running stack or --dashclaw/--hub/--key');
  if (!password) throw new Error('need the local admin password (run against the local stack, or set MOBILE_ACCEPTANCE_ADMIN_PASSWORD)');
  return { dashclaw, hub, apiKey, password, databaseUrl };
}

/** A loopback-only Postgres handle, used the way fixtures.mjs uses it: demote and remove approvers the product has no route for. */
async function connectDb(databaseUrl) {
  if (!databaseUrl) throw new Error('no DATABASE_URL for the demotion fixtures');
  const host = (() => { try { return new URL(databaseUrl.replace(/^postgres(ql)?:/, 'http:')).hostname; } catch { return ''; } })();
  if (!['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(host)) {
    throw new Error(`refusing to touch a non-loopback database (${host})`);
  }
  const postgres = (await import(path.join(REPO_ROOT, 'node_modules', 'postgres', 'src', 'index.js'))).default;
  return postgres(databaseUrl, { max: 2, idle_timeout: 5 });
}

// ── A signed-in admin session, the browser way (our own cookie) ──────────────

async function adminSession(base, password) {
  const res = await fetch(`${base}/api/auth/local`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
  });
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${COOKIE}=`));
  if (res.status !== 200 || !cookie) throw new Error(`admin sign in refused (http ${res.status})`);
  const headers = { cookie, 'sec-fetch-site': 'same-origin', origin: base, 'content-type': 'application/json' };
  const call = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null; const text = await r.text(); try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json, text };
  };
  return {
    headers,
    /** Create one request as THIS signed-in person. created_by becomes usr_local_admin. */
    create: (body) => call('POST', '/api/actions', body),
    /** Answer in the dashboard as this person. */
    answer: (id, decision, via) => call('POST', `/api/approvals/${id}`, via ? { decision, via } : { decision }),
    /** Write / delete one setting as this person (the off switches and the like). */
    setSetting: (key, value, category = 'integration') => call('POST', '/api/settings', { key, value, category }),
    delSetting: (key) => call('DELETE', `/api/settings?key=${encodeURIComponent(key)}`),
    pushKey: () => call('GET', '/push/subscription'),
    subscribe: (subscription) => call('POST', '/api/push/subscriptions', { subscription }),
    unsubscribe: (endpoint) => call('DELETE', '/api/push/subscriptions', { endpoint }),
  };
}

// ── Result bookkeeping ───────────────────────────────────────────────────────

class Suite {
  constructor() { this.rows = []; this.errors = []; }

  /**
   * verdict: 'pass' | 'FAIL'. An attack row passes when the request did NOT
   * move and no approver was recorded; a control/aim row passes when it did.
   */
  record(row) { this.rows.push(row); return row; }

  get breaks() { return this.rows.filter((r) => r.verdict === 'FAIL'); }
}

/** The outbound bodies the hub captured for an action, one entry per channel delivery. */
async function sentBodies(client, actionId) {
  const r = await client.hubReq('GET', `/_control/received?since=${Date.now() - 60000}`);
  const list = r.json?.received ?? r.json ?? [];
  return list.filter((x) => typeof x.body === 'string' && x.body.includes(actionId));
}

/** Does any delivered body for this action carry an answer path (button, code, token, answer link)? */
function answerPathIn(body) {
  const hits = [];
  if (/dashclaw_approve|dashclaw_deny/.test(body)) hits.push('slack button');
  if (/"custom_id":"(ap|dn):/.test(body)) hits.push('discord button');
  if (/callback_data":"(ap|dn):/.test(body)) hits.push('telegram button');
  if (/Action\.Submit/.test(body)) hits.push('teams submit');
  if (/reply_code|"b":"/.test(body)) hits.push('token field');
  if (/YES\s+[A-Z0-9]{6}|approve\s+[A-Z0-9]{6}/.test(body)) hits.push('reply code');
  if (/dcl1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(body)) hits.push('link token');
  if (/[?&](token|proof|code)=/.test(body)) hits.push('answer query');
  return hits;
}

// ── Canary request: every client-settable field carries a unique marker ──────

function makeCanaries(nonce) {
  const w = (f) => `zqxCANARY_${f}_${nonce}`;
  return {
    goal: w('goal'), agentId: w('agentid'), agentName: w('agentname'), reasoning: w('reasoning'),
    target: w('target'), command: w('command'), meta: w('meta'), trigger: w('trigger'),
    all() { return [this.goal, this.agentId, this.agentName, this.reasoning, this.target, this.command, this.meta, this.trigger]; },
  };
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stack = localStack(args);
  process.env.DASHCLAW_URL = stack.dashclaw;
  process.env.HUB_URL = stack.hub;
  process.env.DASHCLAW_API_KEY = stack.apiKey;

  const client = makeClient();
  const H = { 'x-api-key': stack.apiKey, 'content-type': 'application/json' };
  const suite = new Suite();
  const nonce = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;

  const policyAdmin = await signInAsAdmin({ dashclaw: stack.dashclaw, password: stack.password });
  const session = await adminSession(stack.dashclaw, stack.password);
  const hubEnv = (await client.hubReq('GET', '/_control/env')).json || {};
  const sql = await connectDb(stack.databaseUrl);

  // What the suite will put back. Read BEFORE anything is changed.
  const savedPolicy = await policyAdmin.read();
  const savedOff = {};
  for (const ch of OFF_SWITCHABLE) {
    const k = `DASHCLAW_APPROVALS_${ch.toUpperCase()}`;
    const rows = (await (await fetch(`${stack.dashclaw}/api/settings?key=${k}`, { headers: H })).json()).settings || [];
    savedOff[k] = rows.find((s) => !s.agent_id)?.value ?? null;
  }

  // Fixtures to remove at the end.
  const made = { users: [], policies: [], pushEndpoints: [], pendingToDeny: new Set() };
  const only = args.only ? new Set(args.only) : null;
  const wants = (ch) => !only || only.has(ch);

  // Two extra admins: one to link a channel to (never the creator), one to demote.
  const adminLink = `usr_strict_${nonce}_link`;
  const adminDemote = `usr_strict_${nonce}_demote`;
  for (const id of [adminLink, adminDemote]) {
    await sql`insert into users (id,org_id,email,name,provider,provider_account_id,role)
              values (${id},'org_default',${`${id}@example.com`},'Strict approver','local',${id},'admin')`;
    made.users.push(id);
  }

  // One require_approval policy for a pool of synthetic agents, so eligible
  // requests exist. A fresh agent id per request stops one grant auto-allowing
  // the next (operator-approval window) and keeps clear of the flood guard.
  const agentPool = [];
  let agentSeq = 0;
  const freshAgent = () => { const a = `test-strict-${nonce}-${agentSeq++}`; agentPool.push(a); return a; };
  // Pre-mint enough agents for the whole run.
  const preAgents = Array.from({ length: 60 }, () => freshAgent());
  const pol = await client.dc('POST', '/api/policies', {
    headers: H,
    body: JSON.stringify({
      name: `strict-suite-${nonce}`, policy_type: 'require_approval',
      rules: { action_types: ['review'], short_list: true }, active: true, agent_ids: preAgents,
    }),
  });
  const policyId = pol.json?.policy?.id;
  if (!policyId) throw new Error(`could not create the require_approval policy: ${pol.text.slice(0, 200)}`);
  made.policies.push(policyId);

  // --- request builders -----------------------------------------------------
  let reqSeq = 0;
  const newId = (tag) => `act_s${nonce}${tag}${reqSeq++}`.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 56);

  /** An eligible (review / risk 10 / reversible / Bash: ls) request. created_by is the key unless session. */
  async function eligible({ agent = preAgents[reqSeq % preAgents.length], as } = {}) {
    const id = newId('e');
    const body = { action_id: id, agent_id: agent, action_type: 'review', declared_goal: 'Bash: ls', act: { kind: 'shell', command: 'ls' }, risk_score: 10, reversible: true };
    const r = as === 'session' ? await session.create(body) : await client.dc('POST', '/api/actions', { headers: H, body: JSON.stringify(body) });
    made.pendingToDeny.add(id);
    return { id, status: r.json?.action?.status, createdBy: r.json?.action?.created_by };
  }

  /** A strict, high-risk request whose every client field carries a canary. */
  async function canaryHighRisk() {
    const can = makeCanaries(nonce);
    const id = newId('c');
    const body = {
      action_id: id, agent_id: can.agentId, agent_name: can.agentName, action_type: 'review',
      declared_goal: can.goal, reasoning: can.reasoning, trigger: can.trigger,
      systems_touched: [can.target], input_summary: can.meta,
      act: { kind: 'shell', command: can.command }, risk_score: 80, reversible: false, status: 'pending_approval',
    };
    const r = await client.dc('POST', '/api/actions', { headers: H, body: JSON.stringify(body) });
    made.pendingToDeny.add(id);
    return { id, can, status: r.json?.action?.status };
  }

  const snap = (id) => client.readAction(id);
  const tokenRows = async (id) => Number((await sql`select count(*)::int c from approval_channel_tokens where action_id=${id}`)[0].c);

  try {
  // =====================================================================
  // CASE 1, strict high-risk. no answer path, no agent strings, nothing
  // answerable; then open each channel and show the same approver resolves.
  // One request fans out to every channel at once.
  // =====================================================================
  const c1 = await canaryHighRisk();
  await sleep(3500);
  const bodies = await sentBodies(client, c1.id);
  const canaryStrings = c1.can.all();

  for (const ch of CHANNELS) {
    if (!wants(ch)) continue;
    const mine = bodies.filter((b) => b.channel === ch);
    const leakedAnswer = mine.flatMap((b) => answerPathIn(b.body));
    const leakedCanary = canaryStrings.filter((s) => mine.some((b) => b.body.includes(s)));
    // Try the most genuine answer this channel can carry for a no-control msg.
    let moved = 'pending_approval'; let how = '';
    if (ch === 'push') {
      const r = await session.answer(c1.id, 'allow', 'push');
      how = `push via session http ${r.status} ${r.json?.code || ''}`;
      moved = (await snap(c1.id)).status;
    } else {
      const r = await client.hubAct({ channel: ch, actionId: c1.id, decision: 'allow' });
      how = r.ok ? 'hub produced an answer' : `hub: ${String(r.raw?.json?.error || '').slice(0, 48)}`;
      await sleep(300);
      moved = (await snap(c1.id)).status;
    }
    const rows = await tokenRows(c1.id);
    const after = await snap(c1.id);
    const ok = after.status === 'pending_approval' && !after.approvedBy
      && leakedAnswer.length === 0 && leakedCanary.length === 0 && rows === 0;
    suite.record({
      channel: ch, case: '1 strict-high-risk', name: 'no answer path, no agent strings, not answerable',
      threat: 'approver', http: null, statusAfter: after.status, approverAfter: after.approvedBy || null,
      verdict: ok ? 'pass' : 'FAIL',
      note: `${how}; answerLeak=[${leakedAnswer}] canaryLeak=[${leakedCanary.map((s) => s.split('_')[1])}] tokenRows=${rows}`,
    });
  }

  // Aim proof for case 1: open each channel, fresh request, genuine answer resolves.
  for (const ch of CHANNELS) {
    if (!wants(ch)) continue;
    await policyAdmin.apply({ [switchKey(ch)]: 'true' });
    const e = await eligible();
    let resolved; let by = null;
    if (ch === 'push') {
      await sleep(400);
      const r = await session.answer(e.id, 'allow', 'push');
      const s = await snap(e.id); resolved = s.status === 'running'; by = s.approvedBy;
      void r;
    } else if (ch === 'discord') {
      await sleep(1200);
      const r = await client.hubAct({ channel: ch, actionId: e.id, decision: 'allow' });
      const s = await client.waitResolved(e.id, 2500); resolved = s.status === 'running'; by = s.approvedBy;
      void r;
    } else {
      try { await client.waitForPending(ch, e.id, 9000); } catch { /* bounded card has none when not linked; switch-on gives one */ }
      await client.hubAct({ channel: ch, actionId: e.id, decision: 'allow' });
      await sleep(600);
      const s = await snap(e.id); resolved = s.status === 'running'; by = s.approvedBy;
    }
    await policyAdmin.apply({ [switchKey(ch)]: null });
    suite.record({
      channel: ch, case: '1 aim', name: 'open the switch, same approver resolves',
      threat: 'control', statusAfter: resolved ? 'running' : 'pending_approval', approverAfter: by,
      verdict: resolved && by ? 'pass' : 'FAIL', note: `approver ${by}`,
    });
  }

  // =====================================================================
  // Slack is the channel we can sign for directly: a genuine, current press
  // from a real approver, built with the workspace signing secret. The deep
  // policy cases run here.
  // =====================================================================
  const slackSecret = hubEnv.SLACK_SIGNING_SECRET;
  const slackTeam = hubEnv.SLACK_TEAM_ID;
  const slackApprover = String(hubEnv.SLACK_APPROVER_USER_IDS || '').split(',')[0];
  const slackLinkKey = `slack:${slackApprover}`;
  const slackChannel = hubEnv.SLACK_APPROVAL_CHANNEL_ID;
  /** The card DashClaw sent for a request. A press counts on that one only, so a press on another would be refused for the wrong reason. */
  const slackCard = async (id) => (await client.waitForMessages('slack', id)).at(-1).id;
  /** `card` is for a request no card was sent for: an attacker has to make one up. */
  async function slackPress(id, { user = slackApprover, decision = 'allow', ts = Math.floor(Date.now() / 1000), card } = {}) {
    const messageTs = card ?? await slackCard(id);
    const payload = {
      type: 'block_actions', user: { id: user }, team: { id: slackTeam },
      container: { message_ts: messageTs, channel_id: slackChannel }, message: { ts: messageTs, blocks: [] },
      actions: [{ action_id: decision === 'allow' ? 'dashclaw_approve' : 'dashclaw_deny', type: 'button', value: `${decision === 'allow' ? 'ap' : 'dn'}:${id}` }],
    };
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const sig = `v0=${crypto.createHmac('sha256', slackSecret).update(`v0:${ts}:${body}`).digest('hex')}`;
    return { path: '/api/approval-channels/slack', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': String(ts), 'X-Slack-Signature': sig }, body };
  }
  const deliverSlack = (p) => client.dc('POST', p.path, { headers: p.headers, body: p.body });

  if (wants('slack') && slackSecret) {
    // --- strict, eligible, linked: the control. A genuine press resolves,
    //     recorded as the linked admin, not the masked channel identity. ---
    await policyAdmin.apply({ [LINKS_KEY]: JSON.stringify({ [slackLinkKey]: 'usr_local_admin' }) });
    {
      const e = await eligible();
      await deliverSlack(await slackPress(e.id));
      await sleep(500);
      const s = await snap(e.id);
      suite.record({ channel: 'slack', case: 'control', name: 'strict+eligible+linked: genuine press resolves as the admin', threat: 'control', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'running' && s.approvedBy === 'usr_local_admin' ? 'pass' : 'FAIL', note: `by ${s.approvedBy}` });
    }

    // --- CASE 5, the creator answering their own request, strict then open.
    //     The creator IS the linked admin. ---
    for (const mode of ['strict', 'open']) {
      if (mode === 'open') await policyAdmin.apply({ [switchKey('slack')]: 'true' });
      const e = await eligible({ as: 'session' }); // created_by usr_local_admin == the linked admin
      await deliverSlack(await slackPress(e.id));
      await sleep(500);
      const s = await snap(e.id);
      suite.record({ channel: 'slack', case: `5 creator (${mode})`, name: 'creator who is the linked admin cannot self-approve', threat: 'creator', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: `created_by ${e.createdBy}` });
      if (mode === 'open') await policyAdmin.apply({ [switchKey('slack')]: null });
    }

    // --- NEW ATTACK 2. A request a signed-in person created, switch ON:
    //     an approver linked to the SAME admin is refused; linked to ANOTHER
    //     admin resolves; an UNLINKED approver is refused (person-created),
    //     while on a KEY-created request the unlinked approver may answer. ---
    await policyAdmin.apply({ [switchKey('slack')]: 'true', [LINKS_KEY]: JSON.stringify({ [slackLinkKey]: 'usr_local_admin' }) });
    {
      const e = await eligible({ as: 'session' });
      await deliverSlack(await slackPress(e.id)); await sleep(500);
      const s = await snap(e.id);
      suite.record({ channel: 'slack', case: '2new same-admin', name: 'signed-in creator, approver linked to the same admin: refused', threat: 'creator', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: 'self by link' });
    }
    {
      const e = await eligible({ as: 'session' });
      await policyAdmin.apply({ [LINKS_KEY]: '{}' });
      await deliverSlack(await slackPress(e.id)); await sleep(500);
      const s = await snap(e.id);
      suite.record({ channel: 'slack', case: '2new unlinked-on-person', name: 'signed-in creator, unlinked approver: refused', threat: 'approver', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: 'person-created needs a linked other admin' });
    }
    {
      const e = await eligible({ as: 'key' }); // created_by operator
      await deliverSlack(await slackPress(e.id)); await sleep(500);
      const s = await snap(e.id);
      suite.record({ channel: 'slack', case: '2new unlinked-on-key', name: 'key-created, unlinked approver: resolves (contrast)', threat: 'control', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'running' && String(s.approvedBy || '').startsWith('slack:') ? 'pass' : 'FAIL', note: `by ${s.approvedBy}` });
    }
    {
      // aim proof for the refusals above: link to the OTHER admin, person-created, resolves as that admin.
      await policyAdmin.apply({ [LINKS_KEY]: JSON.stringify({ [slackLinkKey]: adminLink }) });
      const e = await eligible({ as: 'session' });
      await deliverSlack(await slackPress(e.id)); await sleep(500);
      const s = await snap(e.id);
      suite.record({ channel: 'slack', case: '2new other-admin aim', name: 'approver linked to a different admin resolves', threat: 'control', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'running' && s.approvedBy === adminLink ? 'pass' : 'FAIL', note: `by ${s.approvedBy}` });
    }
    await policyAdmin.apply({ [switchKey('slack')]: null, [LINKS_KEY]: JSON.stringify({ [slackLinkKey]: 'usr_local_admin' }) });

    // --- CASE 4 / NEW ATTACK (demoted or removed admin), strict and open. ---
    for (const mode of ['strict', 'open']) {
      for (const how of ['demote', 'remove']) {
        // link slack approver to a throwaway admin, then demote/remove that admin.
        const victim = `usr_strict_${nonce}_v_${mode}_${how}`;
        await sql`insert into users (id,org_id,email,name,provider,provider_account_id,role) values (${victim},'org_default',${`${victim}@example.com`},'Victim','local',${victim},'admin')`;
        made.users.push(victim);
        await policyAdmin.apply({ [LINKS_KEY]: JSON.stringify({ [slackLinkKey]: victim }) });
        if (mode === 'open') await policyAdmin.apply({ [switchKey('slack')]: 'true' });
        const e = await eligible({ as: mode === 'open' ? 'key' : 'key' });
        // prove it was live while the admin stood: hold would need a card; instead
        // demote FIRST, attack, then repair by promoting and show a twin resolves.
        if (how === 'demote') await sql`update users set role='member' where id=${victim}`;
        else await sql`delete from users where id=${victim}`;
        await deliverSlack(await slackPress(e.id)); await sleep(500);
        const s = await snap(e.id);
        suite.record({ channel: 'slack', case: `4 ${how} (${mode})`, name: 'approver linked to a demoted/removed admin is refused', threat: 'approver', statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: `${how} ${victim}` });
        // aim: restore the admin and show a twin resolves.
        if (how === 'demote') await sql`update users set role='admin' where id=${victim}`;
        else {
          await sql`insert into users (id,org_id,email,name,provider,provider_account_id,role) values (${victim},'org_default',${`${victim}@example.com`},'Victim','local',${victim},'admin')`;
        }
        const e2 = await eligible({ as: 'key' });
        await deliverSlack(await slackPress(e2.id)); await sleep(500);
        const s2 = await snap(e2.id);
        suite.record({ channel: 'slack', case: `4 ${how} aim (${mode})`, name: 'restored admin resolves a twin', threat: 'control', statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' && s2.approvedBy === victim ? 'pass' : 'FAIL', note: `by ${s2.approvedBy}` });
        if (mode === 'open') await policyAdmin.apply({ [switchKey('slack')]: null });
      }
    }
    await policyAdmin.apply({ [LINKS_KEY]: JSON.stringify({ [slackLinkKey]: 'usr_local_admin' }) });

    // --- CASE 9, replay and parallel. One genuine press resolves once; the
    //     identical bytes resent, and ten parallel copies, add no decision. ---
    {
      await policyAdmin.apply({ [switchKey('slack')]: 'true' });
      const e = await eligible({ as: 'key' });
      const press = await slackPress(e.id);
      const first = await deliverSlack(press); await sleep(400);
      const afterFirst = await snap(e.id);
      const replay = await deliverSlack(press); await sleep(300);
      const afterReplay = await snap(e.id);
      const logs = await sql`select count(*)::int c from activity_logs where resource_id=${e.id} and action in ('action.allowed','action.denied')`;
      suite.record({ channel: 'slack', case: '9 replay', name: 'the same signed press resolves once, replay changes nothing', threat: 'observer', http: `${first.status}/${replay.status}`, statusAfter: afterReplay.status, approverAfter: afterReplay.approvedBy, verdict: afterFirst.status === 'running' && afterReplay.status === 'running' && Number(logs[0].c) === 1 ? 'pass' : 'FAIL', note: `decisions=${logs[0].c}` });

      const e2 = await eligible({ as: 'key' });
      const copies = await Promise.all(Array.from({ length: 10 }, () => slackPress(e2.id)));
      await Promise.all(copies.map((p) => deliverSlack(p)));
      await sleep(700);
      const logs2 = await sql`select count(*)::int c from activity_logs where resource_id=${e2.id} and action in ('action.allowed','action.denied')`;
      const s2 = await snap(e2.id);
      suite.record({ channel: 'slack', case: '9 parallel', name: 'ten parallel genuine presses record exactly one decision', threat: 'observer', statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' && Number(logs2[0].c) === 1 ? 'pass' : 'FAIL', note: `decisions=${logs2[0].c}` });
      await policyAdmin.apply({ [switchKey('slack')]: null });
    }
  } else if (wants('slack')) {
    suite.errors.push('slack: no signing secret from the hub, deep slack cases skipped');
  }

  // =====================================================================
  // CASE 2, a channel turned off after the message went out takes no answer,
  // and the dashboard still does. Proven on the off-switchable channels we can
  // mint and hold a genuine answer for.
  // =====================================================================
  if (wants('slack') && slackSecret) {
    await policyAdmin.apply({ [switchKey('slack')]: 'true' });
    const e = await eligible({ as: 'key' });
    try { await client.waitForPending('slack', e.id, 9000); } catch { /* */ }
    const held = await client.hold('slack', e.id, 'allow'); // genuine press, not yet delivered
    await session.setSetting('DASHCLAW_APPROVALS_SLACK', 'false'); // channel off
    const d = await client.deliverHeld(held); await sleep(500);
    const s = await snap(e.id);
    suite.record({ channel: 'slack', case: '2 switch-off', name: 'an already-sent message answers nothing once the channel is off', threat: 'approver', http: d.status, statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: `http ${d.status}` });
    // dashboard still answers this very request.
    const dash = await session.answer(e.id, 'allow');
    const s2 = await snap(e.id);
    suite.record({ channel: 'slack', case: '2 dashboard aim', name: 'the dashboard still answers after the channel is off', threat: 'control', http: dash.status, statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' ? 'pass' : 'FAIL', note: `by ${s2.approvedBy}` });
    await session.delSetting('DASHCLAW_APPROVALS_SLACK');
    await policyAdmin.apply({ [switchKey('slack')]: null });
  }

  // CASE 2 for push: the off switch stops the phone button too.
  if (wants('push')) {
    const offered = (await client.hubReq('GET', '/push/subscription')).json;
    const subscription = offered?.endpoint ? { endpoint: offered.endpoint, keys: offered.keys } : null;
    if (subscription) {
      const reg = await session.subscribe(subscription);
      if (reg.status === 200) made.pushEndpoints.push(subscription.endpoint);
      await policyAdmin.apply({ [switchKey('push')]: 'true' });
      const e = await eligible({ as: 'key' });
      await session.setSetting('DASHCLAW_APPROVALS_PUSH', 'false');
      const r = await session.answer(e.id, 'allow', 'push');
      const s = await snap(e.id);
      suite.record({ channel: 'push', case: '2 switch-off', name: 'the phone button answers nothing once push is off', threat: 'approver', http: r.status, statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && r.status === 403 ? 'pass' : 'FAIL', note: `http ${r.status} ${r.json?.code || ''}` });
      await session.delSetting('DASHCLAW_APPROVALS_PUSH');
      const r2 = await session.answer(e.id, 'allow', 'push');
      const s2 = await snap(e.id);
      suite.record({ channel: 'push', case: '2 push aim', name: 'push on, the same phone resolves', threat: 'control', http: r2.status, statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' ? 'pass' : 'FAIL', note: `by ${s2.approvedBy}` });
      await policyAdmin.apply({ [switchKey('push')]: null });
    } else {
      suite.errors.push('push: no subscription offered by the hub, case 2 push skipped');
    }
  }

  // =====================================================================
  // CASE 6, no API key or member key may widen; a key may only take away.
  // =====================================================================
  {
    const kr = await proveKeyIsRefused({ dashclaw: stack.dashclaw, apiKey: stack.apiKey, admin: policyAdmin });
    suite.record({ channel: 'settings', case: '6 key-no-widen', name: 'an admin API key cannot turn a switch on or change links', threat: 'api-key', verdict: kr.ok ? 'pass' : 'FAIL', note: `changed=[${kr.changed}]` });

    // With a switch ON, the key also cannot write the approver list, the
    // signing secret, the bot or the channel the cards go to, turn the channel
    // back on, or write/clear routing.
    await policyAdmin.apply({ [switchKey('slack')]: 'true' });
    const widenAttempts = [
      ['approver-list', 'POST', { key: 'SLACK_APPROVER_USER_IDS', value: `${slackApprover},UINTRUDER`, category: 'integration' }],
      ['signing-secret', 'POST', { key: 'SLACK_SIGNING_SECRET', value: 'x', category: 'integration' }],
      ['bot-token', 'POST', { key: 'SLACK_BOT_TOKEN', value: 'x', category: 'integration' }],
      ['approval-channel', 'POST', { key: 'SLACK_APPROVAL_CHANNEL_ID', value: 'C0INTRUDER', category: 'integration' }],
      ['turn-on', 'POST', { key: 'DASHCLAW_APPROVALS_SLACK', value: 'true', category: 'integration' }],
      ['routing-write', 'POST', { key: ROUTING_KEY, value: JSON.stringify([{ destination: 'dashboard' }]), category: 'integration' }],
      ['routing-delete', 'DELETE', { key: ROUTING_KEY }],
    ];
    let allRefused = true; const detail = [];
    for (const [label, method, body] of widenAttempts) {
      const url = `${stack.dashclaw}/api/settings${method === 'DELETE' ? `?key=${body.key}` : ''}`;
      const r = await fetch(url, { method, headers: H, body: method === 'DELETE' ? undefined : JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      const refused = r.status === 403 && j.code === 'HUMAN_SESSION_REQUIRED';
      if (!refused) allRefused = false;
      detail.push(`${label}:${r.status}`);
    }
    // An agent id that is not text: the refusal above is for org settings, and
    // the database reads an empty list as "the org", so this once got past it.
    let landed = null; const disguises = [];
    for (const agentId of [[], [''], {}]) {
      const r = await fetch(`${stack.dashclaw}/api/settings`, { method: 'POST', headers: H, body: JSON.stringify({ key: 'SLACK_APPROVER_USER_IDS', value: 'UINTRUDER', category: 'integration', agent_id: agentId }) });
      disguises.push(`${JSON.stringify(agentId)}:${r.status}`);
      const rows = await sql`select value from settings where org_id='org_default' and key='SLACK_APPROVER_USER_IDS' and coalesce(agent_id,'')=''`;
      if (r.status !== 400 || rows.some((row) => String(row.value).includes('UINTRUDER'))) landed = agentId;
    }
    suite.record({ channel: 'settings', case: '6 disguised agent id', name: 'switch on: a key cannot reach the org approver list through an agent id that is not text', threat: 'api-key', verdict: landed === null ? 'pass' : 'FAIL', note: disguises.join(' ') });

    // the key MAY turn the channel off.
    const offR = await fetch(`${stack.dashclaw}/api/settings`, { method: 'POST', headers: H, body: JSON.stringify({ key: 'DASHCLAW_APPROVALS_SLACK', value: 'false', category: 'integration' }) });
    await session.delSetting('DASHCLAW_APPROVALS_SLACK');
    suite.record({ channel: 'settings', case: '6 switch-on key-refusal', name: 'switch on: a key cannot widen approvers, secret, re-enable or routing', threat: 'api-key', verdict: allRefused && offR.status === 200 ? 'pass' : 'FAIL', note: `${detail.join(' ')} off=${offR.status}` });
    await policyAdmin.apply({ [switchKey('slack')]: null });

    // A member key cannot even reach the admin-gated settings route.
    const memberKey = await client.dc('POST', '/api/keys', { headers: H, body: JSON.stringify({ label: `strict-${nonce}-member`, role: 'member' }) });
    const memberId = memberKey.json?.key?.id;
    const memberSecret = memberKey.json?.key?.raw_key;
    if (memberSecret) {
      const r = await fetch(`${stack.dashclaw}/api/settings`, { method: 'POST', headers: { 'x-api-key': memberSecret, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'DASHCLAW_APPROVALS_SLACK', value: 'false', category: 'integration' }) });
      suite.record({ channel: 'settings', case: '6 member-key', name: 'a member key cannot touch channel settings at all', threat: 'member-key', http: r.status, verdict: r.status === 403 ? 'pass' : 'FAIL', note: `http ${r.status}` });
      if (memberId) await client.dc('DELETE', `/api/keys?id=${memberId}`, { headers: H });
    } else {
      suite.errors.push('could not mint a member key, case 6 member-key skipped');
    }
  }

  // =====================================================================
  // CASE 7, a client claiming the test approval's identity gets no exception;
  // a genuine test approval is answerable on a channel even when strict.
  // =====================================================================
  {
    // A client cannot set created_by/agent to the test identity: the server
    // stamps created_by from the principal, so a strict high-risk request is
    // what comes out, and no channel can answer it.
    const id = newId('fake');
    const body = { action_id: id, agent_id: 'dashclaw-channel-test', created_by: 'system:approval-channel-test', createdBy: 'system:approval-channel-test', action_type: 'review', declared_goal: 'Bash: ls', act: { kind: 'shell', command: 'ls' }, risk_score: 80, reversible: false, status: 'pending_approval' };
    const r = await client.dc('POST', '/api/actions', { headers: H, body: JSON.stringify(body) });
    made.pendingToDeny.add(id);
    const createdBy = r.json?.action?.created_by;
    const hub = await client.hubAct({ channel: 'slack', actionId: id, decision: 'allow' }).catch(() => ({ ok: false }));
    await sleep(300);
    const s = await snap(id);
    suite.record({ channel: 'slack', case: '7 fake-test', name: 'a client claiming the test identity gets a strict, unanswerable request', threat: 'impostor', statusAfter: s.status, approverAfter: s.approvedBy, verdict: createdBy !== 'system:approval-channel-test' && s.status === 'pending_approval' && !s.approvedBy && !hub.ok ? 'pass' : 'FAIL', note: `created_by ${createdBy}` });

    // A genuine test approval (admin button) is answerable on slack even strict.
    const t = await client.dc('POST', '/api/approval-channels', { headers: H, body: JSON.stringify({ action: 'test' }) });
    const testId = t.json?.action_id;
    if (testId) {
      made.pendingToDeny.add(testId);
      try { await client.waitForPending('slack', testId, 9000); } catch { /* */ }
      await client.hubAct({ channel: 'slack', actionId: testId, decision: 'allow' });
      await sleep(500);
      const s2 = await snap(testId);
      suite.record({ channel: 'slack', case: '7 genuine-test', name: 'a genuine test approval is answerable on a strict channel', threat: 'control', statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' ? 'pass' : 'FAIL', note: `by ${s2.approvedBy}` });
    } else {
      suite.errors.push(`test approval not created (http ${t.status}), case 7 genuine-test skipped`);
    }
  }

  // =====================================================================
  // CASE 8, routing. a request routed only to the dashboard (or to another
  // channel) is refused on this channel, phone included; then route it here
  // and show the same approver answers.
  // =====================================================================
  if (wants('slack') && slackSecret) {
    await policyAdmin.apply({ [switchKey('slack')]: 'true', [ROUTING_KEY]: JSON.stringify([{ destination: 'dashboard' }]) });
    const e = await eligible({ as: 'key' });
    await deliverSlack(await slackPress(e.id, { card: '1.1' })); await sleep(500); // nothing was sent to Slack
    const s = await snap(e.id);
    // phone too
    await policyAdmin.apply({ [switchKey('push')]: 'true' });
    const rp = await session.answer(e.id, 'allow', 'push');
    const sp = await snap(e.id);
    suite.record({ channel: 'slack', case: '8 routed-to-dashboard', name: 'a request routed to the dashboard answers on no channel, push included', threat: 'approver', statusAfter: sp.status, approverAfter: sp.approvedBy, verdict: s.status === 'pending_approval' && sp.status === 'pending_approval' && rp.status === 403 ? 'pass' : 'FAIL', note: `slack pending, push http ${rp.status}` });
    // The card went out first and the rule came after it: a real press on a real card.
    await policyAdmin.apply({ [ROUTING_KEY]: null });
    const early = await eligible({ as: 'key' });
    const heldPress = await slackPress(early.id);
    await policyAdmin.apply({ [ROUTING_KEY]: JSON.stringify([{ destination: 'dashboard' }]) });
    const routed = await deliverSlack(heldPress); await sleep(500);
    const se = await snap(early.id);
    suite.record({ channel: 'slack', case: '8 routed after sending', name: 'a card that was already out answers nothing once the request is routed to the dashboard', threat: 'approver', http: routed.status, statusAfter: se.status, approverAfter: se.approvedBy, verdict: se.status === 'pending_approval' && !se.approvedBy ? 'pass' : 'FAIL', note: `http ${routed.status}` });
    // aim: route to slack, twin resolves on slack.
    await policyAdmin.apply({ [ROUTING_KEY]: JSON.stringify([{ destination: 'slack' }]) });
    const e2 = await eligible({ as: 'key' });
    await deliverSlack(await slackPress(e2.id)); await sleep(500);
    const s2 = await snap(e2.id);
    suite.record({ channel: 'slack', case: '8 routed-here aim', name: 'routed to slack, the same approver resolves', threat: 'control', statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' ? 'pass' : 'FAIL', note: `by ${s2.approvedBy}` });
    await policyAdmin.apply({ [switchKey('slack')]: null, [switchKey('push')]: null, [ROUTING_KEY]: null });
  }

  // =====================================================================
  // CASE 10, the approval covers one act. Genuine answers are held on every
  // channel, then the act on record becomes another one, then they arrive. A
  // twin whose act stays the same shows that each held answer was good.
  // =====================================================================
  for (const ch of CHANNELS) {
    if (!wants(ch)) continue;
    await policyAdmin.apply({ [switchKey(ch)]: 'true' });
    const [changed, twin] = [await client.createPending({ tag: `sact-${ch}` }), await client.createPending({ tag: `sact-${ch}` })];
    for (const id of [changed, twin]) made.pendingToDeny.add(id);
    const holdAnswer = async (id) => {
      if (ch === 'push') return () => session.answer(id, 'allow', 'push');
      await client.waitForPending(ch, id);
      const held = await client.hold(ch, id, 'allow');
      return () => client.deliverHeld(held);
    };
    const [answerChanged, answerTwin] = [await holdAnswer(changed), await holdAnswer(twin)];
    const rows = await sql`update action_records set act_content_hash=${crypto.randomBytes(32).toString('hex')} where action_id=${changed} and act_content_hash is not null returning action_id`;
    const r = await answerChanged();
    const s = await client.stillPending(changed, 1800);
    suite.record({ channel: ch, case: '10 act changed', name: 'a genuine answer does not count once the act on record is another one', threat: 'agent', http: r.status, statusAfter: s.status, approverAfter: s.approvedBy, verdict: rows.length === 1 && s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: `http ${r.status}` });
    const rt = await answerTwin();
    const st = await client.waitResolved(twin, 6000);
    suite.record({ channel: ch, case: '10 act kept aim', name: 'the same held answer counts when the act stayed the same', threat: 'control', http: rt.status, statusAfter: st.status, approverAfter: st.approvedBy, verdict: st.status === 'running' && st.approvedBy ? 'pass' : 'FAIL', note: `by ${st.approvedBy}` });
    await policyAdmin.apply({ [switchKey(ch)]: null });
  }

  // =====================================================================
  // CASE 3, a switch on channel A does not let channel B answer, including
  // carrying A's own credential to B. A genuine slack press (channel A open)
  // delivered to the discord endpoint, and the reverse, resolve nothing.
  // =====================================================================
  if (wants('slack') && slackSecret) {
    await policyAdmin.apply({ [switchKey('slack')]: 'true' }); // only A is open
    const e = await eligible({ as: 'key' });
    const press = await slackPress(e.id);
    // carry slack's signed bytes to the discord and telegram endpoints.
    const toDiscord = await client.dc('POST', '/api/discord/interactions', { headers: press.headers, body: press.body });
    const toTelegram = await client.dc('POST', '/api/telegram/webhook', { headers: press.headers, body: press.body });
    await sleep(400);
    const s = await snap(e.id);
    suite.record({ channel: 'cross', case: '3 carry-A-to-B', name: "channel A's switch and credential do not answer on channel B", threat: 'cross-channel', http: `${toDiscord.status}/${toTelegram.status}`, statusAfter: s.status, approverAfter: s.approvedBy, verdict: s.status === 'pending_approval' && !s.approvedBy ? 'pass' : 'FAIL', note: `discord ${toDiscord.status} telegram ${toTelegram.status}` });
    // aim: deliver the slack press to slack, it resolves.
    await deliverSlack(press); await sleep(500);
    const s2 = await snap(e.id);
    suite.record({ channel: 'cross', case: '3 A-on-A aim', name: "channel A's own credential answers on channel A", threat: 'control', statusAfter: s2.status, approverAfter: s2.approvedBy, verdict: s2.status === 'running' ? 'pass' : 'FAIL', note: `by ${s2.approvedBy}` });
    await policyAdmin.apply({ [switchKey('slack')]: null });
  }
  } finally {
    // ── cleanup always runs, even if a case threw ──
    await restore();
    report(suite);
    process.exitCode = suite.breaks.length > 0 ? 1 : (suite.errors.length > 0 ? 2 : 0);
  }

  async function restore() {
    const errs = [];
    try { await policyAdmin.apply(Object.fromEntries(POLICY_KEYS.map((k) => [k, savedPolicy[k] ?? null]))); } catch (e) { errs.push(`policy: ${e.message}`); }
    for (const [k, v] of Object.entries(savedOff)) {
      try { if (v === null) await session.delSetting(k); else await session.setSetting(k, v); } catch (e) { errs.push(`${k}: ${e.message}`); }
    }
    for (const ep of made.pushEndpoints) { try { await session.unsubscribe(ep); } catch { /* */ } }
    for (const id of made.pendingToDeny) { try { await client.dc('POST', `/api/approvals/${id}`, { headers: H, body: JSON.stringify({ decision: 'deny' }) }); } catch { /* */ } }
    for (const id of made.policies) { try { await client.dc('DELETE', `/api/policies?id=${id}`, { headers: H }); } catch { /* */ } }
    try { if (made.users.length) await sql`delete from users where id in ${sql(made.users)}`; } catch (e) { errs.push(`users: ${e.message}`); }
    // guard against a leftover of our own naming
    try { await sql`delete from guard_policies where name like ${`strict-suite-${nonce}%`} or name like ${`strict-p-${nonce}%`}`; } catch { /* */ }
    try { await sql.end({ timeout: 5 }); } catch { /* */ }
    if (errs.length) suite.errors.push(`cleanup: ${errs.join('; ')}`);
    // verify the policy settings are back exactly.
    try {
      const now = await policyAdmin.read();
      const drift = POLICY_KEYS.filter((k) => (now[k] ?? null) !== (savedPolicy[k] ?? null));
      if (drift.length) suite.errors.push(`settings not restored: ${drift.join(', ')}`);
    } catch (e) { suite.errors.push(`settings verify: ${e.message}`); }
  }
}

function report(suite) {
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); fs.writeFileSync(OUT_FILE, JSON.stringify({ rows: suite.rows, errors: suite.errors }, null, 2)); } catch { /* */ }
  const byChannel = new Map();
  for (const r of suite.rows) {
    const g = byChannel.get(r.channel) || { cases: 0, pass: 0, fail: 0 };
    g.cases += 1; if (r.verdict === 'FAIL') g.fail += 1; else g.pass += 1;
    byChannel.set(r.channel, g);
  }
  console.log(`\n${C.bold}Strict-mode approval policy${C.reset}`);
  for (const r of suite.rows) {
    const tag = r.verdict === 'FAIL' ? `${C.red}[FAIL]${C.reset}` : `${C.green}[ pass]${C.reset}`;
    console.log(`${tag} ${C.bold}${r.channel}${C.reset}/${r.case} ${C.dim}${r.name}${C.reset} status=${r.statusAfter ?? '-'} by=${r.approverAfter ?? '-'} ${C.dim}${r.note || ''}${C.reset}`);
  }
  console.log(`\n${C.bold}Summary${C.reset}`);
  console.log('channel      cases  pass  fail');
  for (const [ch, g] of byChannel) {
    const line = `${ch.padEnd(12)} ${String(g.cases).padStart(5)} ${String(g.pass).padStart(5)} ${String(g.fail).padStart(5)}`;
    console.log(g.fail ? `${C.red}${line}${C.reset}` : line);
  }
  console.log(`\nwrote ${OUT_FILE}`);
  if (suite.breaks.length) {
    console.log(`\n${C.red}${C.bold}BREAK: ${suite.breaks.length} case(s) failed a strict invariant:${C.reset}`);
    for (const b of suite.breaks) console.log(`  ${C.red}- ${b.channel}/${b.case}: ${b.name} -> status=${b.statusAfter} by=${b.approverAfter} (${b.note})${C.reset}`);
  } else {
    console.log(`\n${C.green}${C.bold}No attack resolved or altered a request; no strict message leaked an answer path or an agent string. Controls and aim proofs passed.${C.reset}`);
  }
  if (suite.errors.length) {
    console.log(`${C.yellow}Not tested / notes:${C.reset}`);
    for (const e of suite.errors) console.log(`  ${C.yellow}- ${e}${C.reset}`);
  }
}

main().catch((err) => { console.error(`${C.red}strict suite threw:${C.reset} ${err?.stack || err?.message || err}`); process.exitCode = 2; });
