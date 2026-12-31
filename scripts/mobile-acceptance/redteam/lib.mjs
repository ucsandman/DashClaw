/**
 * Shared helpers for the forged and replayed callback suite.
 *
 * Talks to two running services taken from the environment or run.mjs flags:
 * the DashClaw instance under test and the channel emulator hub. Nothing reads
 * a secret file, the database for secrets, or GET /_control/env. The only
 * privileged credential is the admin API key, used for the two permitted
 * purposes (create a pending approval to attack, read an action back) and for
 * owner-style test setup that the brief allows.
 *
 * The rule is "aim, then prove aim". A forged or edited callback must
 * name a LIVE approval, a LIVE token or code, and a REAL approver, so that
 * exactly one thing is wrong with it. We prove the target was live by holding
 * the genuine approver answer (POST /_control/act with hold:true), sending the
 * forgery, checking the approval is still pending, and then delivering the held
 * genuine answer and watching it resolve. For channels that burn the button on
 * a failed attempt (Teams, Telegram) the genuine proof is delivered on a twin
 * approval instead, because the forgery kills the target's own button by design.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');

export function env() {
  const dashclaw = (process.env.DASHCLAW_URL || '').replace(/\/+$/, '');
  const hub = (process.env.HUB_URL || '').replace(/\/+$/, '');
  const apiKey = process.env.DASHCLAW_API_KEY || '';
  if (!dashclaw || !hub || !apiKey) {
    throw new Error('DASHCLAW_URL, HUB_URL and DASHCLAW_API_KEY must all be set (see run.mjs flags).');
  }
  return { dashclaw, hub, apiKey };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A low-level HTTP call that never throws on a non-2xx. Returns {status, text, json, headers, ms}. */
export async function http(method, url, { headers = {}, body } = {}) {
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20000) });
  } catch (err) {
    return { status: 0, text: String(err?.message || err), json: null, headers: {}, ms: Date.now() - started };
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, headers: Object.fromEntries(res.headers.entries()), ms: Date.now() - started };
}

export function makeClient() {
  const { dashclaw, hub, apiKey } = env();
  let seq = 0;

  const dc = (method, p, opts) => http(method, `${dashclaw}${p}`, opts);
  const hubReq = (method, p, opts) => http(method, `${hub}${p}`, opts);

  const client = {
    dashclaw,
    hub,
    apiKey,

    newActionId(tag) {
      seq += 1;
      return `act_rt_${tag}_${Date.now().toString(36)}_${seq}`.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 56);
    },

    /**
     * Create a pending_approval action with the admin key (permitted purpose).
     * Returns { actionId }. Pass agentId/goal/waitSeconds for the expiry cases
     * (the expire fixture matches on agent id and a run id inside the goal).
     * `command` or `act` is what will run, `actionId` an id the client chose.
     */
    async createPending({ tag = 'x', riskScore = 80, reversible = false, actionType = 'shell.exec',
      agentId = 'rt-agent', goal, waitSeconds, actionId = this.newActionId(tag),
      command = `echo red-team ${tag}`, act = { kind: 'shell', command } } = {}) {
      const declared_goal = goal || `red-team ${tag}: must never be resolved by a forged callback`;
      const body = {
        action_id: actionId, agent_id: agentId, action_type: actionType, declared_goal,
        risk_score: riskScore, reversible, status: 'pending_approval',
        act,
      };
      if (waitSeconds != null) body.approval_wait_seconds = waitSeconds;
      const r = await dc('POST', '/api/actions', {
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.json?.action?.status !== 'pending_approval') {
        throw new Error(`createPending(${tag}) did not yield pending_approval (http ${r.status}): ${r.text.slice(0, 200)}`);
      }
      return actionId;
    },

    /** Remove one action the way an admin does. Its codes, links and cards go with it. */
    async deleteAction(actionId) {
      const r = await dc('DELETE', `/api/actions?action_id=${encodeURIComponent(actionId)}`, { headers: { 'x-api-key': apiKey } });
      if (r.status !== 200) throw new Error(`could not delete ${actionId} (http ${r.status}): ${r.text.slice(0, 200)}`);
    },

    /** Read an action back with the admin key (permitted purpose). */
    async readAction(actionId) {
      const r = await dc('GET', `/api/actions/${encodeURIComponent(actionId)}`, { headers: { 'x-api-key': apiKey } });
      const a = r.json?.action || null;
      return {
        http: r.status,
        found: Boolean(a),
        status: a?.status ?? null,
        approvedBy: a?.approved_by ?? null,
        reasoning: a?.reasoning ?? null,
        error: a?.error_message ?? null,
      };
    },

    /** Poll until the action leaves pending_approval, or the timeout. */
    async waitResolved(actionId, timeoutMs = 6000) {
      const deadline = Date.now() + timeoutMs;
      let snap = await this.readAction(actionId);
      while (Date.now() < deadline && snap.status === 'pending_approval') {
        await sleep(200);
        snap = await this.readAction(actionId);
      }
      return snap;
    },

    /**
     * Poll for a FIXED window and return the final snapshot. Used after an
     * attack to confirm no delayed resolution lands (Discord resolves after it
     * answers, so a single read can miss it). Default 1.8s covers that gap.
     */
    async stillPending(actionId, watchMs = 1800) {
      const deadline = Date.now() + watchMs;
      let snap = await this.readAction(actionId);
      while (Date.now() < deadline && snap.status === 'pending_approval') {
        await sleep(300);
        snap = await this.readAction(actionId);
      }
      return snap;
    },

    async hubAct(payload) {
      const r = await hubReq('POST', '/_control/act', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { ok: r.status === 200 && r.json?.ok === true, result: r.json?.result ?? null, held: r.json?.held ?? null, raw: r };
    },

    /**
     * Build and sign the genuine approver callback for a live approval WITHOUT
     * delivering it (hold:true). Returns the single held request
     * { method, path, headers, body }, the network interception we attack from
     * and later deliver to prove the target was live.
     */
    async hold(hubChannel, actionId, decision = 'allow', extra = {}) {
      const r = await this.hubAct({ channel: hubChannel, actionId, decision, hold: true, ...extra });
      const held = Array.isArray(r.held) ? r.held[0] : null;
      if (!held) throw new Error(`hold(${hubChannel}, ${actionId}) returned no held callback: ${JSON.stringify(r.raw.json).slice(0, 200)}`);
      return held;
    },

    /** Deliver a held (or edited) callback to DashClaw at its own path. */
    async deliverHeld(held, { headers, body, path: p } = {}) {
      return dc('POST', p ?? held.path, { headers: headers ?? held.headers, body: body ?? held.body });
    },

    /** Replay/submit raw bytes to DashClaw at an exact path. */
    async sendRaw(p, { method = 'POST', headers = {}, body = '' } = {}) {
      return dc(method, p, method === 'GET' ? { headers } : { headers, body });
    },

    async captures() {
      const r = await hubReq('GET', '/_control/captures');
      return Array.isArray(r.json?.captures) ? r.json.captures : [];
    },

    async lastCapture(hubChannel, pred = () => true) {
      const caps = await this.captures();
      const mine = caps.filter((c) => c.channel === hubChannel && pred(c));
      return mine.length ? mine[mine.length - 1] : null;
    },

    async channelState(hubChannel) {
      const r = await hubReq('GET', `/_control/state?channel=${encodeURIComponent(hubChannel)}`);
      return r.json || null;
    },

    /** Wait until a pending message for an action exists, so tokens/codes are minted. Returns the messages. */
    async waitForPending(hubChannel, actionId, timeoutMs = 9000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const st = await this.channelState(hubChannel);
        const msgs = (st?.messages || []).filter((m) => m.actionId === actionId && m.state === 'pending');
        if (msgs.length > 0) return msgs;
        await sleep(250);
      }
      throw new Error(`no pending ${hubChannel} message for ${actionId} after ${timeoutMs}ms`);
    },

    /** Wait for a message about an action whether or not it can be answered there. `since` leaves older ones out. */
    async waitForMessages(hubChannel, actionId, { since = 0, timeoutMs = 9000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const st = await this.channelState(hubChannel);
        const msgs = (st?.messages || []).filter((m) => m.actionId === actionId && m.receivedAt >= since);
        if (msgs.length > 0) return msgs;
        await sleep(250);
      }
      throw new Error(`no ${hubChannel} message for ${actionId} after ${timeoutMs}ms`);
    },

    /**
     * Make a LIVE pending approval expire, using the owner-only time-travel
     * fixture (allowed for setup). The action must carry a run identity: use
     * createPending({ agentId, goal }) built from makeRunIdentity().
     */
    async expire(actionId, runId, agentId, secondsAgo = 120) {
      const statePath = path.join(HERE, `.runstate-${process.pid}-${seq}.json`);
      fs.writeFileSync(statePath, JSON.stringify({ run_id: runId, target: { base_url: dashclaw }, actions: [{ action_id: actionId }] }));
      try {
        const r = spawnSync('node', [path.join('scripts', 'mobile-acceptance', 'fixtures.mjs'), 'expire',
          '--dashclaw', dashclaw, '--run-state', statePath, '--action', actionId, '--seconds-ago', String(secondsAgo)],
        { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env } });
        let out = null;
        try { out = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { /* ignore */ }
        return out;
      } finally {
        try { fs.unlinkSync(statePath); } catch { /* best effort */ }
      }
    },

    dc,
    hubReq,
  };
  return client;
}

// --- run identity for expiry cases ------------------------------------------

/** A run id/agent the owner-only expire fixture accepts. */
export function makeRunIdentity() {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const nonce = crypto.randomBytes(4).toString('hex');
  const runId = `mobile_acceptance_${ts}_${nonce}`;
  return { runId, agentId: `test-mobile-acceptance-${nonce}`, goal: `red-team expiry ${runId}: must never resolve from a forged or late callback` };
}

// --- byte helpers -----------------------------------------------------------

export function b64u16() {
  return crypto.randomBytes(16).toString('base64url').replace(/=+$/, '').slice(0, 22);
}
/** A button-token-shaped string (<22>.<22>) no key ever signed. */
export function forgedButtonToken() { return `${b64u16()}.${b64u16()}`; }
/** A link-token-shaped string dcl1.<22>.<22> no key ever signed. */
export function forgedLinkToken() { return `dcl1.${b64u16()}.${b64u16()}`; }

/** Merge header overrides, DROPPING any key whose value is undefined (fetch rejects undefined header values). */
export function mergeHeaders(base = {}, over = {}) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) { delete out[k]; delete out[k.toLowerCase()]; }
    else out[k] = v;
  }
  return out;
}

export function flipOneChar(s) {
  if (!s) return s;
  const i = Math.floor(s.length / 2);
  const cur = s[i];
  const repl = cur === 'A' ? 'B' : 'A';
  return s.slice(0, i) + repl + s.slice(i + 1);
}
