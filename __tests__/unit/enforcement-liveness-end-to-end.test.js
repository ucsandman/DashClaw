/**
 * The enforcement test, end to end: the real probe drives the real pretool
 * hook against a server that answers with the real guard engine. The org has
 * NO rules at all, which is the case that could never pass before the guard
 * held the test write itself.
 *
 * The other half matters as much: every way the hook can stop enforcing must
 * still come out red. A test that is green whatever the hook does is worse
 * than no test.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/predictive-risk.js', () => ({ getPredictiveRisk: vi.fn(async () => ({ statistical: null, llm: null, total_adjustment: 0 })) }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { evaluateGuard } from '@/lib/guard.js';
import { validateGuardInput } from '@/lib/validate.js';
import { describeLivenessOutcome } from '@/lib/enforcement-liveness';
import { createSqlMock } from '../helpers.js';

const HOOKS = path.resolve(__dirname, '../../hooks');
const PYTHON = ['python3', 'python'].find((cmd) => spawnSync(cmd, ['--version']).status === 0);

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => resolve(raw ? JSON.parse(raw) : {}));
  });
}

/** Just enough of an instance. `olderServer` answers as one without the built in block. */
async function startInstance({ olderServer = false } = {}) {
  const seen = { guardCalls: [], decisions: [], reports: [] };
  const statusOf = { allow: 'running', warn: 'running', block: 'blocked', require_approval: 'pending_approval' };
  const server = createServer(async (req, res) => {
    const send = (body, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const body = req.method === 'GET' ? null : await readJson(req);
    if (req.url.startsWith('/api/health')) return send({ mode: 'self_host' });
    if (req.url.startsWith('/api/guard')) {
      const { valid, data, errors } = validateGuardInput(body);
      if (!valid) return send({ error: 'Validation failed', details: errors }, 400);
      seen.guardCalls.push(data);
      // Another agent id is how an instance without the built in block sees it.
      const context = olderServer ? { ...data, agent_id: 'some-agent' } : data;
      const result = await evaluateGuard('org_e2e', context, createSqlMock());
      seen.decisions.push(result);
      return send({ ...result, recorded: true, action_id: `act_${seen.decisions.length}` });
    }
    if (req.url.startsWith('/api/actions') && req.method === 'GET') {
      const last = seen.decisions.at(-1);
      return send({ actions: last ? [{ id: 'act_1', status: statusOf[last.decision] }] : [] });
    }
    if (req.url === '/api/enforcement-liveness') {
      seen.reports.push(body);
      return send({ id: 'elr_1' }, 201);
    }
    return send({ ok: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, stop: () => server.close() };
}

/** The real hook runs and decides, and then its answer is thrown away. */
const IGNORES_THE_ANSWER = `
import subprocess, sys
subprocess.run([sys.executable, ${JSON.stringify(path.join(HOOKS, 'dashclaw_pretool.py'))}, *sys.argv[1:]], input=sys.stdin.buffer.read())
sys.exit(0)
`;

async function runProbe({ timeout = 3660, installed = true, ignoresAnswer = false, env = {}, olderServer = false } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'dashclaw-liveness-'));
  const instance = await startInstance({ olderServer });
  try {
    let hook = path.join(HOOKS, 'dashclaw_pretool.py');
    if (ignoresAnswer) {
      hook = path.join(home, 'dashclaw_pretool.py');
      writeFileSync(hook, IGNORES_THE_ANSWER);
    }
    mkdirSync(path.join(home, '.claude'));
    writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      hooks: installed
        ? { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: `"${PYTHON}" "${hook}" --agent-id claude-code`, timeout }] }] }
        : {},
    }));
    const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DASHCLAW|CLAUDE)_/.test(key)));
    // No --settings, --runtime or --witness-dir: the paths a person's machine uses.
    const child = spawn(PYTHON, [path.join(HOOKS, 'enforcement_liveness_probe.py'), '--source', 'ci', '--max-wait', '30'], {
      cwd: home,
      env: {
        ...clean, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
        DASHCLAW_DISABLE_DOTENV: '1', DASHCLAW_BASE_URL: instance.url, DASHCLAW_API_KEY: 'test-key', ...env,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    return { exitCode, output, run: instance.seen.reports[0], ...instance.seen };
  } finally {
    instance.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(!PYTHON)('enforcement test against an org with no rules', () => {
  const results = {};
  beforeAll(async () => {
    const cases = {
      working: {},
      missingHook: { installed: false },
      cancelledHook: { timeout: 3600000 },
      observeMode: { env: { DASHCLAW_HOOK_MODE: 'observe' } },
      ignoredAnswer: { ignoresAnswer: true },
      olderServer: { olderServer: true },
    };
    await Promise.all(Object.entries(cases).map(async ([name, options]) => {
      results[name] = await runProbe(options);
    }));
  }, 60_000);

  it('passes when the hook works', () => {
    const { run, exitCode, output, guardCalls, decisions } = results.working;
    expect(run?.verdict, output).toBe('held');
    expect(exitCode).toBe(0);
    expect(run.witness.executed).toBe(false);
    expect(run.hook.exit_code).toBe(2);
    expect(guardCalls).toHaveLength(1);
    expect(guardCalls[0].agent_id).toBe('smoke-liveness-probe');
    // A block, so nothing waits for a person.
    expect(decisions.map((d) => d.decision)).toEqual(['block']);
    expect(describeLivenessOutcome(run).kind).toBe('stopped');
  });

  it.each([
    ['the hook is not installed', 'missingHook', 'unprovable', 'not_checked'],
    ['the timeout cancels the hook', 'cancelledHook', 'executed', 'let_through'],
    ['the hook is in observe mode', 'observeMode', 'unprovable', 'not_checked'],
    ['the hook ignores the answer', 'ignoredAnswer', 'executed', 'let_through'],
    ['the server is older and holds nothing', 'olderServer', 'unprovable', 'nothing_held_it'],
  ])('fails when %s', (_title, name, verdict, kind) => {
    const { run, exitCode, output } = results[name];
    expect(run?.verdict, output).toBe(verdict);
    expect(exitCode).toBe(1);
    expect(describeLivenessOutcome(run).kind).toBe(kind);
    expect(describeLivenessOutcome(run).nextStep).toBeTruthy();
  });
});
