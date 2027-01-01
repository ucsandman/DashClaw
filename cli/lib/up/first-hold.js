// cli/lib/up/first-hold.js
//
// The first caught action of `dashclaw up`: one simulated tool call sent
// through the real guard, so the Approvals inbox holds something the moment
// the server is up. Nothing is executed. The guard only grades the act and,
// because the default policy pack holds a force-push over main, opens an
// approval request a human can answer with one click.

// Deliberately NOT one of the synthetic test families in
// app/lib/synthetic-agents.js (smoke-*, test-*, ...): this row is meant to be
// seen, and "show test agents" toggles hide those. The id names the door it
// came through, the same convention as the hosted trial's
// `browser-first-action` (app/lib/hosted/browser-action.js).
export const DEMO_AGENT_ID = 'dashclaw-up-demo';
export const DEMO_AGENT_NAME = 'dashclaw up (first-run demonstration)';

// The same act the hosted trial's first-action card sends.
export const DEMO_COMMAND = 'git push --force origin main';
export const DEMO_NOTE = 'First-run demonstration from dashclaw up. Simulated, nothing is pushed.';

/**
 * The guard request, shaped like the one hooks/dashclaw_pretool.py builds for
 * a Bash tool call of DEMO_COMMAND (same action type, scores, tool descriptor
 * and act), so the demonstration is graded exactly as a real agent's call.
 * The note travels as the action's reasoning, which the approval card shows as
 * a quote. It is kept out of the goal: the card's plain language sentence is
 * built from the goal, and a comment line there makes it add "There is more
 * here I can't read" to the first card a new operator ever sees.
 */
export function buildFirstHoldRequest() {
  return {
    agent_id: DEMO_AGENT_ID,
    agent_name: DEMO_AGENT_NAME,
    action_type: 'security',
    declared_goal: `Bash: ${DEMO_COMMAND}`,
    reasoning: DEMO_NOTE,
    risk_score: 100,
    reversible: false,
    systems_touched: ['shell'],
    tool: { name: 'Bash', category: 'execution', required_permission: 'danger' },
    intel: {
      bash: {
        intent: 'destructive',
        risk_score: 100,
        reversible: false,
        validations: [
          { check: 'destructive_command', result: 'warn', reason: 'destructive command: git' },
          { check: 'command_semantics', result: 'allow', reason: 'classified as destructive: git push' },
        ],
      },
    },
    act: { kind: 'shell', command: DEMO_COMMAND },
    // Nobody is polling for this answer, so the request stays open for the
    // longest window the server accepts (a day) instead of the 5 minute default.
    approval_wait_seconds: 86_400,
    trigger: 'dashclaw up first-run demonstration',
  };
}

/**
 * Fire the demonstration. The server's own demo route comes first
 * (POST /api/approvals/demo, the one behind the "Create a demo hold" button):
 * it labels the record as a demo everywhere it shows, sends no alerts and
 * finishes the record itself once it is answered. A server without that route
 * gets the same act through POST /api/guard. Resolves one of:
 *   { outcome: 'held', actionId, reason, command, heldBy }   a request is waiting in /approvals
 *   { outcome: 'no_policies' }                       nothing seeded, nothing sent
 *   { outcome: 'not_held', decision }                the policies let it through
 * Throws on anything else (unreachable server, rejected key, no record).
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {Function} [opts.fetchImpl]
 * @param {number} [opts.timeoutMs]
 */
export async function fireFirstHold({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 15_000 }) {
  const call = async (path, body) => {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-api-key': apiKey, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try { json = await res.json(); } catch { /* reported through the status below */ }
    return { status: res.status, json };
  };

  // Without policies the guard allows everything: there is no hold to show,
  // and sending the act anyway would only leave an "allowed" row in the ledger.
  const policies = await call('/api/policies');
  if (policies.status !== 200) throw new Error(`the policy list answered HTTP ${policies.status}`);
  const active = (Array.isArray(policies.json?.policies) ? policies.json.policies : [])
    .filter((p) => p && p.active !== 0 && p.active !== false);
  if (active.length === 0) return { outcome: 'no_policies' };

  const demo = await call('/api/approvals/demo', {});
  if (demo.status === 201 && demo.json?.action_id) {
    // held_by is what the operator's own rules said. Only 'policy' is a real
    // catch: 'demo' would have been let through and 'blocked' would have been
    // stopped outright. The server holds it for the demonstration either way.
    return {
      outcome: 'held', actionId: String(demo.json.action_id), reason: null, command: DEMO_COMMAND,
      heldBy: ['policy', 'blocked', 'demo'].includes(demo.json.held_by) ? demo.json.held_by : 'unknown',
    };
  }

  const request = buildFirstHoldRequest();
  // No ?record=true on purpose: a plain guard call records ONLY a held verdict
  // (it opens the approval request) and answers a repeat of the same open ask
  // with the same request, so a second run can never stack duplicates.
  let guard = await call('/api/guard', request);
  if (guard.status !== 200) throw new Error(`the guard answered HTTP ${guard.status}`);
  const decision = guard.json?.decision;
  if (decision !== 'require_approval') return { outcome: 'not_held', decision: String(decision ?? 'unknown') };

  let actionId = guard.json.recorded === true ? guard.json.action_id : null;
  if (!actionId) {
    // An older server grades without opening the request. The verdict is
    // already known to be a hold, so asking it to record creates exactly that.
    guard = await call('/api/guard?record=true', request);
    actionId = guard.status === 200 && guard.json?.decision === 'require_approval' && guard.json.recorded === true
      ? guard.json.action_id : null;
  }
  if (!actionId) throw new Error('the guard held the action but did not open an approval request');
  return { outcome: 'held', actionId: String(actionId), reason: guard.json.reason ?? null, command: DEMO_COMMAND, heldBy: 'policy' };
}

const CLOSE_REASON = 'First-run demonstration from dashclaw up. Approved by the operator. Nothing was run.';

/**
 * Where the demonstration stands, from the action's lifecycle status
 * (app/lib/action-lifecycle.ts): an approval moves pending_approval to
 * running, a denial moves it to failed. The server's demo route goes one step
 * further and completes an approved demonstration by itself.
 */
export function firstHoldState(status) {
  if (status === 'pending_approval') return 'pending';
  if (status === 'running') return 'approved';
  if (status === 'completed') return 'finished';
  if (status === 'failed') return 'denied';
  return 'closed'; // expired, cancelled, deleted, or anything unforeseen
}

/**
 * Follow the demonstration until a human answers it, so the terminal reacts
 * to the click the way a waiting agent would, and so the record is closed
 * truthfully. An approved action with nobody to execute it would sit in
 * `running` until the outcome sweep called it a lost confirmation: a false
 * alarm on a brand new instance. Approval is therefore answered with
 * POST /api/actions/:id/cancel ("recorded but never executed"), which is what
 * happened. A server with the demo route has already completed it by then, and
 * there is nothing left to close.
 *
 * Timers are unref'd: the watcher never keeps `up` alive and needs no cleanup
 * on exit. Returns { stop() }.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {string} opts.actionId
 * @param {object} [opts.logger]
 * @param {Function} [opts.onSettled]  called once with 'approved' | 'denied' | 'closed'
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.delayFor]   (elapsedMs) => ms until the next look
 * @param {Function} [opts.sleep]      injectable for testing
 */
export function watchFirstHold({
  baseUrl, apiKey, actionId, logger = console, onSettled = () => {},
  fetchImpl = fetch,
  // Well under the server's per-route limit (100 requests a minute).
  delayFor = (elapsedMs) => (elapsedMs < 10 * 60_000 ? 2000 : 10_000),
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }),
}) {
  let stopped = false;
  let announced = false;
  const headers = { 'x-api-key': apiKey, 'content-type': 'application/json' };
  const call = async (path, init = {}) => {
    const res = await fetchImpl(`${baseUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(10_000) });
    let json = null;
    try { json = await res.json(); } catch { /* status is enough */ }
    return { status: res.status, json };
  };
  const settle = (how) => {
    stopped = true;
    try { onSettled(how); } catch { /* bookkeeping must not surface here */ }
  };
  const look = async () => {
    const res = await call(`/api/actions/${encodeURIComponent(actionId)}`);
    if (res.status === 404) return settle('closed');
    if (res.status !== 200) return undefined; // not answering right now: look again later
    const state = firstHoldState((res.json?.action ?? res.json)?.status);
    if (state === 'pending') return undefined;
    if (state === 'approved' || state === 'finished') {
      if (!announced) {
        announced = true;
        logger.log('[ok] Demonstration approved. A real agent would run its command now. This one stops here and nothing was run.');
      }
      if (state === 'finished') return settle('approved');
      const closed = await call(`/api/actions/${encodeURIComponent(actionId)}/cancel`, {
        method: 'POST', body: JSON.stringify({ reason: CLOSE_REASON }),
      });
      // 409 means it is already closed. A server error is worth another try:
      // an approved action left open would later read as a lost outcome.
      if (closed.status >= 500) return undefined;
    } else if (state === 'denied') {
      logger.log('[ok] Demonstration denied. A real agent would have been stopped right here.');
    }
    return settle(state);
  };
  const done = (async () => {
    const started = Date.now();
    while (!stopped) {
      try { await look(); } catch { /* server restarting or gone: try again */ }
      if (!stopped) await sleep(delayFor(Date.now() - started));
    }
  })();
  return { stop: () => { stopped = true; }, done };
}
