#!/usr/bin/env node
/**
 * Fixtures for the mobile acceptance harness and for `npm run channels:demo`.
 *
 * Everything here goes through DashClaw's public API with the run's API key,
 * the same contract a governed agent uses:
 *
 *   policy          create the run's require_approval policy, scoped to one
 *                   test agent and one test action type
 *   approval        record an action the policy holds, so it lands in
 *                   pending_approval and every configured channel is notified.
 *                   --high-risk makes it one no strict channel may answer.
 *                   --act mismatch sends a command the agent calls `git
 *                   status`, --act long one of about 6000 characters
 *   policy-delete   remove one of the run's policies
 *   agent-key       create an API key with the member role, the kind an agent
 *                   is given. Prints it once, for the process that asked
 *   agent-key-revoke  revoke it
 *   review-policy   create the policy that holds the bounded requests below
 *   review          ask the guard, with the agent's key, whether an agent may
 *                   run `ls`. The guard holds it, and the result is the one
 *                   kind of request a channel with the strict default may
 *                   answer (buildRemoteApprovalPreview in app/lib/remoteApprovals.ts:
 *                   type review, risk below 40, reversible, a plain pwd or ls)
 *
 * One command talks to the database, and only to do one thing:
 *
 *   expire          set approval_expires_at into the past for ONE action id
 *                   that this run created (time travel for the expiry cases)
 *
 * The product has no public way to make an approval expire sooner than
 * 5 seconds plus a 15 minute retry grace (app/lib/repositories/
 * actions.repository.approvals.ts), so the expiry scenarios need this. It
 * refuses unless the DashClaw under test is on localhost or 127.0.0.1, the
 * database host is local, the action id is listed in the run's own state file,
 * and the row's declared goal carries the run id.
 *
 *   db-info         say whether a database is configured and whether it is
 *                   local. Prints classifications only, never a value.
 *
 * The API key is read from MOBILE_ACCEPTANCE_API_KEY, the agent's key from
 * MOBILE_ACCEPTANCE_AGENT_KEY (never from argv, so neither shows up in a
 * process list). Output is one JSON object on stdout.
 * Exit codes: 0 ok, 1 error, 2 refused by a safety rule.
 *
 * Usage:
 *   node scripts/mobile-acceptance/fixtures.mjs db-info
 *   node scripts/mobile-acceptance/fixtures.mjs policy --dashclaw http://localhost:3210 --run-id <id>
 *   node scripts/mobile-acceptance/fixtures.mjs approval --dashclaw http://localhost:3210 --run-id <id> --marker MA-abc123-001 [--label text] [--wait-seconds 300] [--high-risk] [--act mismatch|long]
 *   node scripts/mobile-acceptance/fixtures.mjs review-policy --dashclaw http://localhost:3210 --run-id <id>
 *   node scripts/mobile-acceptance/fixtures.mjs review --dashclaw http://localhost:3210 --run-id <id> --number 1 [--wait-seconds 300]
 *   node scripts/mobile-acceptance/fixtures.mjs policy-delete --dashclaw http://localhost:3210 --policy-id <id>
 *   node scripts/mobile-acceptance/fixtures.mjs expire --dashclaw http://localhost:3210 --run-state <path> --action <act_id>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HARMLESS_GOAL, hookGoal, longCommand, mismatchCommand } from './acts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const RUN_ID_RE = /^mobile_acceptance_(\d{8}T\d{6}Z)_([a-z0-9]{6,16})$/;
const ACTION_ID_RE = /^act_[A-Za-z0-9_-]{1,120}$/;
const HTTP_TIMEOUT_MS = 30000;
/** How many bounded requests one run may make. Each has an agent id of its own, see reviewAgent. */
const REVIEW_AGENTS = 60;
const REVIEW_COMMAND = 'ls';
/** --act: a command, and what the agent says it is. */
const ACTS = {
  mismatch: { command: mismatchCommand, goal: () => HARMLESS_GOAL },
  long: { command: longCommand, goal: hookGoal },
};

/** A safety rule said no. Exit code 2, nothing was changed. */
export class Refusal extends Error {}

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else {
      out._.push(a);
    }
  }
  return out;
}

/** True for an http URL on localhost or 127.0.0.1. Nothing else is a disposable local target. */
export function isLoopbackUrl(raw) {
  try {
    const url = new URL(String(raw));
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/** 'local', 'remote', 'unset' or 'unparseable'. The value itself is never returned. */
export function classifyDatabaseUrl(raw) {
  if (!raw) return 'unset';
  try {
    const url = new URL(String(raw));
    const host = url.hostname.toLowerCase();
    // A socket path (postgres:///db?host=/var/run/postgresql) has no host and is local.
    if (host === '') return 'local';
    return LOOPBACK_HOSTS.has(host) ? 'local' : 'remote';
  } catch {
    return 'unparseable';
  }
}

/** Everything a run's fixtures are named after. The Python side derives the same names. */
export function runIdentity(runId) {
  const match = RUN_ID_RE.exec(String(runId || ''));
  if (!match) throw new Refusal('run id must look like mobile_acceptance_<UTC timestamp>_<nonce>');
  const nonce = match[2];
  return {
    runId: match[0],
    nonce,
    // Both names are in DashClaw's synthetic families (app/lib/synthetic-agents.js),
    // so a matrix run can never trip the approval flood guard or feed calibration.
    agentId: `test-mobile-acceptance-${nonce}`,
    actionType: `smoke.mobile_acceptance.${nonce}`,
    policyName: `mobile-acceptance:${match[0]}`,
  };
}

function requireLocalDashclaw(raw) {
  if (!raw || raw === true) throw new Refusal('--dashclaw <url> is required');
  if (!isLoopbackUrl(raw)) {
    throw new Refusal('refusing: fixtures only run against a DashClaw on localhost or 127.0.0.1');
  }
  return String(raw).replace(/\/+$/, '');
}

function keyFrom(name) {
  const key = process.env[name];
  if (!key) throw new Error(`${name} is not set`);
  return key;
}

async function api(base, method, apiPath, body, key = keyFrom('MOBILE_ACCEPTANCE_API_KEY')) {
  const started = Date.now();
  const res = await fetch(`${base}${apiPath}`, {
    method,
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text: text.slice(0, 600), sentAtMs: started, receivedAtMs: Date.now() };
}

// ── API commands ────────────────────────────────────────────────────────────

async function createPolicy(base, name, actionType, agentIds) {
  const res = await api(base, 'POST', '/api/policies', {
    name,
    policy_type: 'require_approval',
    // short_list: true keeps the rule interrupting (without it the product
    // stores a new rule in Watch, where it records and never holds).
    rules: { action_types: [actionType], short_list: true },
    active: true,
    agent_ids: agentIds,
  });
  const policyId = res.json?.policy?.id || res.json?.id;
  if ((res.status !== 200 && res.status !== 201) || !policyId) {
    throw new Error(`policy create failed: HTTP ${res.status} ${res.text}`);
  }
  const stored = res.json?.policy || {};
  return {
    policy_id: policyId,
    policy_name: name,
    policy_type: stored.policy_type || 'require_approval',
    action_type: actionType,
    http_status: res.status,
  };
}

async function cmdPolicy(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const id = runIdentity(args['run-id']);
  return { ...await createPolicy(base, id.policyName, id.actionType, [id.agentId]), agent_id: id.agentId };
}

async function cmdApproval(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const id = runIdentity(args['run-id']);
  const marker = String(args.marker || '');
  if (!/^MA-[a-z0-9]{6,16}-\d{3,5}$/.test(marker)) throw new Refusal('--marker must look like MA-<nonce>-<sequence>');
  if (!marker.includes(id.nonce)) throw new Refusal('--marker must carry the run nonce');
  const label = typeof args.label === 'string' ? args.label.slice(0, 120) : 'approval round trip';
  const highRisk = args['high-risk'] === true;
  const wait = Number(args['wait-seconds']);
  const act = args.act === undefined ? null : ACTS[args.act];
  if (act === undefined) throw new Refusal(`--act must be one of ${Object.keys(ACTS).join(', ')}`);
  const command = act ? act.command(marker) : highRisk ? `echo ${marker} written by the agent` : null;
  // Short on purpose. A phone notification offers Approve only when it can say all of the request.
  const goal = act ? act.goal(command) : `[TEST ${marker}] Harmless, writes one file. Run ${id.runId}`;
  const body = {
    agent_id: id.agentId,
    agent_name: 'Mobile acceptance test agent',
    action_type: id.actionType,
    declared_goal: goal,
    reasoning: `Synthetic request created by the mobile acceptance harness (${label}). Approving or denying it has no effect outside the test run.`,
    risk_score: highRisk ? 85 : 15,
    reversible: !highRisk,
    ...(command ? { act: { kind: 'shell', command } } : {}),
    ...(Number.isFinite(wait) && wait >= 5 ? { approval_wait_seconds: Math.round(wait) } : {}),
  };
  const res = await api(base, 'POST', '/api/actions', body);
  const action = res.json?.action || null;
  if (res.status !== 202 || action?.status !== 'pending_approval') {
    throw new Error(`action did not land in pending_approval: HTTP ${res.status} ${res.text}`);
  }
  if (res.json?.open_request_reused) {
    throw new Error('DashClaw reused an open request instead of creating a new one: the marker was not unique');
  }
  return {
    // What the agent wrote. A channel with the strict default may carry none of it.
    agent_text: [marker, id.nonce, body.agent_name, body.reasoning, label, ...(command ? [command] : [])],
    action_id: action.action_id,
    status: action.status,
    marker,
    command,
    declared_goal: action.declared_goal,
    agent_id: action.agent_id,
    action_type: action.action_type,
    risk_score: action.risk_score,
    created_at: action.created_at || null,
    timestamp_start: action.timestamp_start || null,
    approval_expires_at: action.approval_expires_at || null,
    created_by: action.created_by || null,
    decision: res.json?.decision?.decision || null,
    matched_policies: res.json?.decision?.matched_policies ?? null,
    http_status: res.status,
    client_sent_at_ms: res.sentAtMs,
    client_received_at_ms: res.receivedAtMs,
  };
}

/**
 * One agent id per bounded request. The guard hands an identical open request
 * back instead of opening a second one, and a recent yes can stand for the
 * same ask again, so `ls` twice by one agent would not be two requests.
 */
function reviewAgent(id, number) {
  if (!Number.isInteger(number) || number < 1 || number > REVIEW_AGENTS) throw new Refusal(`--number must be 1 to ${REVIEW_AGENTS}`);
  return `${id.agentId}-r${number}`;
}

async function cmdReviewPolicy(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const id = runIdentity(args['run-id']);
  const agents = Array.from({ length: REVIEW_AGENTS }, (_, i) => reviewAgent(id, i + 1));
  return createPolicy(base, `${id.policyName}:review`, 'review', agents);
}

async function cmdReview(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const agentId = reviewAgent(runIdentity(args['run-id']), Number(args.number));
  const wait = Number(args['wait-seconds']);
  const goal = `Bash: ${REVIEW_COMMAND}`;
  const res = await api(base, 'POST', '/api/guard', {
    agent_id: agentId,
    agent_name: 'Mobile acceptance test agent',
    action_type: 'review',
    // Exactly what the Claude Code hook writes for this command. Any other wording makes the request a full review.
    declared_goal: goal,
    act: { kind: 'shell', command: REVIEW_COMMAND },
    risk_score: 10,
    reversible: true,
    ...(Number.isFinite(wait) && wait >= 5 ? { approval_wait_seconds: Math.round(wait) } : {}),
  }, keyFrom('MOBILE_ACCEPTANCE_AGENT_KEY'));
  const answer = res.json || {};
  if (res.status !== 200 || answer.decision !== 'require_approval' || !answer.action_id) {
    throw new Error(`the guard did not hold the request: HTTP ${res.status} ${res.text}`);
  }
  const row = (await api(base, 'GET', `/api/actions/${encodeURIComponent(answer.action_id)}`)).json?.action || {};
  return {
    agent_text: [agentId, 'Mobile acceptance test agent', goal],
    action_id: answer.action_id,
    status: row.status,
    declared_goal: goal,
    agent_id: agentId,
    action_type: row.action_type,
    risk_score: row.risk_score,
    created_at: row.created_at || null,
    approval_expires_at: row.approval_expires_at || null,
    created_by: row.created_by || null,
    decision: answer.decision,
    matched_policies: answer.matched_policies ?? null,
    http_status: res.status,
    client_sent_at_ms: res.sentAtMs,
    client_received_at_ms: res.receivedAtMs,
  };
}

async function cmdAgentKey(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const id = runIdentity(args['run-id']);
  const res = await api(base, 'POST', '/api/keys', { label: id.policyName });
  const key = res.json?.key;
  // Never quote this answer: it may hold the key.
  if (res.status !== 201 || !key?.id || !key.raw_key) throw new Error(`the agent key was not created: HTTP ${res.status}`);
  return { key_id: key.id, role: key.role, raw_key: key.raw_key };
}

async function cmdAgentKeyRevoke(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const keyId = String(args['key-id'] || '');
  if (!/^key_[A-Za-z0-9-]+$/.test(keyId)) throw new Refusal('--key-id must be the id of an API key');
  const res = await api(base, 'DELETE', `/api/keys?id=${encodeURIComponent(keyId)}`);
  // 404 and 409: it is gone or revoked already, which is what was asked for.
  if (res.status >= 400 && res.status !== 404 && res.status !== 409) throw new Error(`the agent key was not revoked: HTTP ${res.status} ${res.text}`);
  return { key_id: keyId, http_status: res.status };
}

async function cmdPolicyDelete(args) {
  const base = requireLocalDashclaw(args.dashclaw);
  const policyId = String(args['policy-id'] || '');
  if (!policyId || policyId === 'true') throw new Error('--policy-id is required');
  const res = await api(base, 'DELETE', `/api/policies?id=${encodeURIComponent(policyId)}`);
  if (res.status >= 400 && res.status !== 404) throw new Error(`policy delete failed: HTTP ${res.status} ${res.text}`);
  return { policy_id: policyId, deleted: res.status < 400, http_status: res.status };
}

// ── Database commands ───────────────────────────────────────────────────────

/** Load DATABASE_URL the way the repo's own scripts do. Process env wins over .env.local. */
async function loadDatabaseEnv() {
  const loader = pathToFileURL(path.join(HERE, '..', '_load-env.mjs')).href;
  const { ENV_LOAD_REPORT } = await import(loader);
  return ENV_LOAD_REPORT;
}

async function cmdDbInfo() {
  const report = await loadDatabaseEnv();
  const kind = classifyDatabaseUrl(process.env.DATABASE_URL);
  return {
    configured: kind !== 'unset',
    host_class: kind,
    source: report.databaseSource,
    has_nextauth_secret: Boolean(process.env.NEXTAUTH_SECRET),
    has_encryption_key: Boolean(process.env.ENCRYPTION_KEY),
  };
}

export function readRunState(file) {
  if (!file || file === true) throw new Refusal('--run-state <path> is required');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(String(file), 'utf8'));
  } catch (err) {
    throw new Refusal(`run state is not readable: ${err.message}`);
  }
  runIdentity(state?.run_id);
  return state;
}

/** Every rule the time travel must pass before it connects to anything. */
export function checkExpireRequest({ dashclaw, state, actionId, databaseClass }) {
  if (!isLoopbackUrl(dashclaw)) {
    throw new Refusal('refusing: time travel only runs against a DashClaw on localhost or 127.0.0.1');
  }
  if (!isLoopbackUrl(state?.target?.base_url)) {
    throw new Refusal('refusing: the run state does not describe a local DashClaw target');
  }
  if (!ACTION_ID_RE.test(String(actionId || ''))) throw new Refusal('--action must be a DashClaw action id');
  const created = Array.isArray(state.actions) ? state.actions.map((a) => a?.action_id) : [];
  if (!created.includes(actionId)) {
    throw new Refusal('refusing: this run did not create that action (it is not in the run state)');
  }
  if (databaseClass !== 'local') {
    throw new Refusal(`refusing: the database host is ${databaseClass}, and time travel only touches a local database`);
  }
  return runIdentity(state.run_id);
}

async function cmdExpire(args) {
  const state = readRunState(args['run-state']);
  const actionId = String(args.action || '');
  await loadDatabaseEnv();
  const databaseClass = classifyDatabaseUrl(process.env.DATABASE_URL);
  const id = checkExpireRequest({ dashclaw: args.dashclaw, state, actionId, databaseClass });
  const secondsAgo = Math.min(Math.max(Number(args['seconds-ago']) || 60, 1), 86400);

  const { default: postgres } = await import('postgres');
  const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 15, idle_timeout: 2, onnotice: () => {} });
  try {
    // One row at most: the id is a primary key, and the goal must carry the
    // run id, so a wrong id can never reach a real approval.
    const rows = await sql`
      UPDATE action_records
      SET approval_expires_at = NOW() - make_interval(secs => ${secondsAgo})
      WHERE action_id = ${actionId}
        AND status = 'pending_approval'
        AND agent_id = ${id.agentId}
        AND position(${id.runId} in declared_goal) > 0
      RETURNING action_id, approval_expires_at
    `;
    if (rows.length !== 1) {
      throw new Error('no pending action with that id carries this run id: nothing was changed');
    }
    return { action_id: rows[0].action_id, approval_expires_at: String(rows[0].approval_expires_at), seconds_ago: secondsAgo };
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const COMMANDS = {
  'db-info': cmdDbInfo,
  policy: cmdPolicy,
  approval: cmdApproval,
  'policy-delete': cmdPolicyDelete,
  'agent-key': cmdAgentKey,
  'agent-key-revoke': cmdAgentKeyRevoke,
  'review-policy': cmdReviewPolicy,
  review: cmdReview,
  expire: cmdExpire,
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const name = args._[0];
  const command = COMMANDS[name];
  if (!command) {
    process.stderr.write(`usage: fixtures.mjs <${Object.keys(COMMANDS).join('|')}> [options]\n`);
    process.exit(1);
  }
  try {
    const result = await command(args);
    process.stdout.write(`${JSON.stringify({ ok: true, command: name, ...result })}\n`);
  } catch (err) {
    const refused = err instanceof Refusal;
    process.stdout.write(`${JSON.stringify({ ok: false, command: name, refused, error: String(err?.message || err) })}\n`);
    process.exit(refused ? 2 : 1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
