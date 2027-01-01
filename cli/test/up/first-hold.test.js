// cli/test/up/first-hold.test.js
//
// Tests for cli/lib/up/first-hold.js: the one simulated, held action `up`
// sends through the real guard. The server is a fake fetch throughout.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFirstHoldRequest, fireFirstHold, firstHoldState, watchFirstHold,
  DEMO_AGENT_ID, DEMO_AGENT_NAME, DEMO_COMMAND, DEMO_NOTE,
} from '../../lib/up/first-hold.js';

// Mirror of SYNTHETIC_AGENT_RE in app/lib/synthetic-agents.js. The demo id must
// stay outside it: "show test agents" toggles and test-data cleanup hide or
// delete those families, and this row is meant to be seen.
const SYNTHETIC_AGENT_RE = /^(smoke-|ci-smoke$|sdk-live-test-agent|demo-e2e-verifier$|guide-capture-agent$|test$|test-|loadtest-|bench-agent-|analytics-agent$|openai-deployer-1$|rogue-agent$)/;

const PACK = { policies: [{ id: 'gp_1', name: 'Catastrophe Pack', active: 1 }] };

// A fake server: `routes` maps "METHOD path" to a response or a function.
function fakeServer(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const key = `${init.method || 'GET'} ${pathname}${search}`;
    calls.push({ key, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, signal: init.signal });
    // A server from before the demo route existed answers 404 there.
    const route = routes[key] ?? (key === 'POST /api/approvals/demo' ? { status: 404, json: { error: 'Action not found' } } : undefined);
    if (!route) throw new Error(`unexpected request ${key}`);
    const { status = 200, json } = typeof route === 'function' ? route(calls) : route;
    return { status, json: async () => json };
  };
  return { fetchImpl, calls };
}

const opts = { baseUrl: 'http://localhost:3999', apiKey: 'oc_live_test' };

describe('buildFirstHoldRequest', () => {
  const request = buildFirstHoldRequest();

  test('is shaped like the hook request for a Bash force-push over main', () => {
    assert.strictEqual(request.action_type, 'security');
    assert.strictEqual(request.risk_score, 100);
    assert.strictEqual(request.reversible, false);
    assert.deepStrictEqual(request.systems_touched, ['shell']);
    assert.deepStrictEqual(request.tool, { name: 'Bash', category: 'execution', required_permission: 'danger' });
    assert.deepStrictEqual(request.act, { kind: 'shell', command: 'git push --force origin main' });
    assert.strictEqual(request.intel.bash.intent, 'destructive');
    assert.strictEqual(DEMO_COMMAND, 'git push --force origin main');
  });

  // The card's plain language sentence is built from the goal. Anything beyond
  // the hook form (a comment line carried the note once) made the first card
  // a new operator sees say "There is more here I can't read."
  test('the goal is exactly the hook form, so the approval card can read all of it', () => {
    assert.strictEqual(request.declared_goal, 'Bash: git push --force origin main');
  });

  test('agent id, agent name and the note all say it is a demonstration from dashclaw up', () => {
    assert.strictEqual(request.agent_id, 'dashclaw-up-demo');
    assert.match(request.agent_name, /dashclaw up/);
    assert.match(request.agent_name, /demonstration/);
    assert.strictEqual(request.reasoning, DEMO_NOTE);
    assert.match(DEMO_NOTE, /demonstration from dashclaw up/);
    assert.match(DEMO_NOTE, /nothing is pushed/);
    assert.strictEqual(request.agent_name, DEMO_AGENT_NAME);
  });

  test('the agent id is not one of the hidden synthetic test families', () => {
    assert.strictEqual(SYNTHETIC_AGENT_RE.test(DEMO_AGENT_ID), false);
  });

  test('stays within the guard input limits', () => {
    assert.ok(request.agent_id.length <= 128);
    assert.ok(request.agent_name.length <= 256);
    assert.ok(request.declared_goal.length <= 2000);
    assert.ok(request.approval_wait_seconds >= 5 && request.approval_wait_seconds <= 86400);
  });
});

describe('fireFirstHold', () => {
  test('the server demo route comes first, and the guard is not called as well', async () => {
    const { fetchImpl, calls } = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/approvals/demo': { status: 201, json: { action_id: 'act_9', held_by: 'policy', demo: true } },
    });
    assert.deepStrictEqual(await fireFirstHold({ ...opts, fetchImpl }), {
      outcome: 'held', actionId: 'act_9', reason: null, command: DEMO_COMMAND, heldBy: 'policy',
    });
    assert.deepStrictEqual(calls.map((c) => c.key), ['GET /api/policies', 'POST /api/approvals/demo']);
    assert.strictEqual(calls[1].headers['x-api-key'], 'oc_live_test');
  });

  test('says so when the rules would have let the act through', async () => {
    const { fetchImpl } = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/approvals/demo': { status: 201, json: { action_id: 'act_9', held_by: 'demo', demo: true } },
    });
    assert.strictEqual((await fireFirstHold({ ...opts, fetchImpl })).heldBy, 'demo');
  });

  test('without the demo route: one plain guard call, authenticated with the instance key, returns the recorded action', async () => {
    const { fetchImpl, calls } = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/guard': { json: { decision: 'require_approval', recorded: true, action_id: 'act_1', reason: 'Force-push over "main" requires approval' } },
    });

    const result = await fireFirstHold({ ...opts, fetchImpl });

    assert.deepStrictEqual(result, {
      outcome: 'held', actionId: 'act_1', reason: 'Force-push over "main" requires approval', command: DEMO_COMMAND, heldBy: 'policy',
    });
    assert.deepStrictEqual(calls.map((c) => c.key), ['GET /api/policies', 'POST /api/approvals/demo', 'POST /api/guard']);
    for (const call of calls) assert.strictEqual(call.headers['x-api-key'], 'oc_live_test');
    assert.deepStrictEqual(calls[2].body, buildFirstHoldRequest());
    assert.ok(calls[2].signal, 'the request must carry a timeout signal');
  });

  test('no policies: nothing is sent to the guard', async () => {
    const { fetchImpl, calls } = fakeServer({ 'GET /api/policies': { json: { policies: [] } } });
    assert.deepStrictEqual(await fireFirstHold({ ...opts, fetchImpl }), { outcome: 'no_policies' });
    assert.deepStrictEqual(calls.map((c) => c.key), ['GET /api/policies']);
  });

  test('only inactive policies count as none', async () => {
    const { fetchImpl } = fakeServer({ 'GET /api/policies': { json: { policies: [{ id: 'gp_1', active: 0 }] } } });
    assert.deepStrictEqual(await fireFirstHold({ ...opts, fetchImpl }), { outcome: 'no_policies' });
  });

  test('not held: reports the decision and never asks the server to record it', async () => {
    const { fetchImpl, calls } = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/guard': { json: { decision: 'allow' } },
    });
    assert.deepStrictEqual(await fireFirstHold({ ...opts, fetchImpl }), { outcome: 'not_held', decision: 'allow' });
    assert.strictEqual(calls.length, 3);
  });

  test('an evaluate-only action_id (no recorded flag) is not taken for an approval request', async () => {
    // A server that only grades echoes the decision id as action_id.
    const { fetchImpl, calls } = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/guard': { json: { decision: 'require_approval', action_id: 'act_gd_1' } },
      'POST /api/guard?record=true': { json: { decision: 'require_approval', recorded: true, action_id: 'act_2' } },
    });
    const result = await fireFirstHold({ ...opts, fetchImpl });
    assert.strictEqual(result.outcome, 'held');
    assert.strictEqual(result.actionId, 'act_2');
    assert.strictEqual(calls[3].key, 'POST /api/guard?record=true');
  });

  test('a hold that is never recorded is an error, not a success', async () => {
    const { fetchImpl } = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/guard': { json: { decision: 'require_approval' } },
      'POST /api/guard?record=true': { json: { decision: 'require_approval', recorded: false, recorded_error: 'quota' } },
    });
    await assert.rejects(() => fireFirstHold({ ...opts, fetchImpl }), /did not open an approval request/);
  });

  test('a rejected key or a failing guard throws with the HTTP status', async () => {
    const denied = fakeServer({ 'GET /api/policies': { status: 401, json: { error: 'Invalid or missing API key' } } });
    await assert.rejects(() => fireFirstHold({ ...opts, fetchImpl: denied.fetchImpl }), /policy list answered HTTP 401/);

    const broken = fakeServer({
      'GET /api/policies': { json: PACK },
      'POST /api/guard': { status: 503, json: { error: 'SCHEMA_NOT_INITIALIZED' } },
    });
    await assert.rejects(() => fireFirstHold({ ...opts, fetchImpl: broken.fetchImpl }), /guard answered HTTP 503/);
  });

  test('an unreachable server rejects', async () => {
    const fetchImpl = async () => { throw new Error('connect ECONNREFUSED'); };
    await assert.rejects(() => fireFirstHold({ ...opts, fetchImpl }), /ECONNREFUSED/);
  });
});

describe('firstHoldState', () => {
  test('maps the action lifecycle onto what the human did', () => {
    assert.strictEqual(firstHoldState('pending_approval'), 'pending');
    assert.strictEqual(firstHoldState('running'), 'approved');
    assert.strictEqual(firstHoldState('completed'), 'finished');
    assert.strictEqual(firstHoldState('failed'), 'denied');
    for (const status of ['expired', 'cancelled', undefined]) {
      assert.strictEqual(firstHoldState(status), 'closed');
    }
  });
});

describe('watchFirstHold', () => {
  // Statuses the action reports on successive looks; the last one repeats.
  function watched(statuses, extra = {}) {
    let looks = 0;
    const server = fakeServer({
      'GET /api/actions/act_1': () => {
        const status = statuses[Math.min(looks++, statuses.length - 1)];
        return typeof status === 'number' ? { status, json: {} } : { json: { action: { action_id: 'act_1', status } } };
      },
      'POST /api/actions/act_1/cancel': { json: { ok: true, status: 'cancelled' } },
      ...extra,
    });
    const lines = [];
    const settled = [];
    const watcher = watchFirstHold({
      ...opts, actionId: 'act_1', fetchImpl: server.fetchImpl,
      logger: { log: (l) => lines.push(l) }, onSettled: (how) => settled.push(how),
      sleep: async () => {}, delayFor: () => 0,
    });
    return { watcher, lines, settled, calls: server.calls };
  }

  test('approved: says so and closes the record as never executed', async () => {
    const { watcher, lines, settled, calls } = watched(['pending_approval', 'pending_approval', 'running']);
    await watcher.done;
    assert.deepStrictEqual(settled, ['approved']);
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /^\[ok\] Demonstration approved\..*nothing was run\.$/);
    const cancel = calls.find((c) => c.key === 'POST /api/actions/act_1/cancel');
    assert.ok(cancel, 'the approved action must be cancelled, not left running');
    assert.match(cancel.body.reason, /demonstration from dashclaw up.*Nothing was run/);
    assert.strictEqual(cancel.headers['x-api-key'], 'oc_live_test');
  });

  test('approved on a server that completes its own demo: says so and cancels nothing', async () => {
    const { watcher, lines, settled, calls } = watched(['pending_approval', 'completed']);
    await watcher.done;
    assert.deepStrictEqual(settled, ['approved']);
    assert.match(lines[0], /^\[ok\] Demonstration approved\./);
    assert.ok(!calls.some((c) => c.key.includes('/cancel')));
  });

  test('denied: says so and cancels nothing', async () => {
    const { watcher, lines, settled, calls } = watched(['pending_approval', 'failed']);
    await watcher.done;
    assert.deepStrictEqual(settled, ['denied']);
    assert.match(lines[0], /^\[ok\] Demonstration denied\./);
    assert.ok(!calls.some((c) => c.key.includes('/cancel')));
  });

  test('expired or deleted: settles quietly', async () => {
    const expired = watched(['expired']);
    await expired.watcher.done;
    assert.deepStrictEqual(expired.settled, ['closed']);
    assert.deepStrictEqual(expired.lines, []);

    const gone = watched([404]);
    await gone.watcher.done;
    assert.deepStrictEqual(gone.settled, ['closed']);
  });

  test('a server that is not answering is asked again, not given up on', async () => {
    const { watcher, settled } = watched([503, 503, 'failed']);
    await watcher.done;
    assert.deepStrictEqual(settled, ['denied']);
  });

  test('a failed close is retried and the approval is announced only once', async () => {
    let attempts = 0;
    const { watcher, lines, settled } = watched(['running'], {
      'POST /api/actions/act_1/cancel': () => (++attempts < 3 ? { status: 500, json: {} } : { json: { ok: true } }),
    });
    await watcher.done;
    assert.strictEqual(attempts, 3);
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual(settled, ['approved']);
  });

  test('stop() ends the watch without settling', async () => {
    let watcher;
    const { fetchImpl } = fakeServer({ 'GET /api/actions/act_1': () => { watcher.stop(); return { json: { action: { status: 'pending_approval' } } }; } });
    const settled = [];
    watcher = watchFirstHold({ ...opts, actionId: 'act_1', fetchImpl, onSettled: (h) => settled.push(h), sleep: async () => {}, delayFor: () => 0 });
    await watcher.done;
    assert.deepStrictEqual(settled, []);
  });
});
