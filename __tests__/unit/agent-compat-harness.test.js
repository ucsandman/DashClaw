import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { createSandbox, dashclawClient, run, strippedEnv } from '../../scripts/agent-compat/lib/harness.mjs';
// Importing run.mjs is safe: it only starts a run when it is the entry script.
import { exitCodeFor, loadDrivers, redact } from '../../scripts/agent-compat/run.mjs';

const temps = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'agent-compat-harness-')); temps.push(d); return d; };
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('run', () => {
  it('returns the exit code, stdout, stderr and passes input through', async () => {
    const script = 'process.stdin.on("data",(d)=>process.stdout.write(d));process.stdin.on("end",()=>{process.stderr.write("oops");process.exitCode=3});';
    const file = join(temp(), 'child.js');
    writeFileSync(file, script);
    const res = await run('node', [file], { input: 'hello' });
    expect(res).toMatchObject({ code: 3, stdout: 'hello', stderr: 'oops', timedOut: false });
  });

  it('kills a process that exceeds the timeout and marks it timedOut', async () => {
    const file = join(temp(), 'hang.js');
    writeFileSync(file, 'setInterval(()=>{},1000);');
    const res = await run('node', [file], { timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.code).not.toBe(0);
    expect(res.durationMs).toBeLessThan(5000);
  });

  it('resolves with a spawn error instead of throwing', async () => {
    const res = await run(join(temp(), 'no-such-program'));
    expect(res.code).not.toBe(0);
    expect(res.stderr.length).toBeGreaterThan(0);
  });
});

describe('createSandbox', () => {
  it('isolates home and work, strips host secrets, and disposes the tree', () => {
    for (const key of ['DASHCLAW_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GH_TOKEN']) vi.stubEnv(key, 'host-secret');
    vi.stubEnv('HARMLESS_VAR', 'kept');
    const baseDir = temp();
    const box = createSandbox('claude@1.0/x', { baseDir });
    expect(box.root.startsWith(join(baseDir, 'agent-compat-claude_1.0_x-'))).toBe(true);
    expect(box.home).toBe(join(box.root, 'home'));
    expect(existsSync(box.work)).toBe(true);
    const env = box.env({ DASHCLAW_API_KEY: 'explicit' }, { pathPrepend: ['/opt/tool'] });
    expect(env.HOME).toBe(box.home);
    expect(env.USERPROFILE).toBe(box.home);
    expect(env.XDG_CONFIG_HOME).toBe(join(box.home, '.config'));
    expect(env.DASHCLAW_API_KEY).toBe('explicit');
    for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GH_TOKEN']) expect(env).not.toHaveProperty(key);
    expect(env.HARMLESS_VAR).toBe('kept');
    expect(env.PATH.startsWith(`/opt/tool${delimiter}`)).toBe(true);
    mkdirSync(join(box.work, 'sub'));
    box.dispose();
    expect(existsSync(box.root)).toBe(false);
  });

  it('does not throw away a run when a leftover process still writes to the sandbox', async () => {
    const box = createSandbox('amp', { baseDir: temp() });
    const busy = join(temp(), 'busy.cjs');
    writeFileSync(busy, `const fs = require('fs'), dir = process.argv[2]; let n = 0;
      process.send('up');
      for (;;) { try { fs.mkdirSync(dir + '/cache', { recursive: true }); fs.writeFileSync(dir + '/cache/' + (n++ % 500), 'x'); } catch {} }`);
    const child = fork(busy, [box.home]);
    try {
      await new Promise((up) => child.once('message', up));
      expect(() => box.dispose()).not.toThrow();
    } finally {
      const gone = new Promise((done) => child.once('exit', done));
      child.kill('SIGKILL');
      await gone;
    }
  }, 20_000);
});

const reply = (status, body = {}, headers = {}) => ({ status, ok: status < 300, headers: { get: (k) => headers[k] ?? null }, json: async () => body });
const client = (fetchImpl) => dashclawClient({ baseUrl: 'https://d.test/', apiKey: 'k', fetchImpl });

describe('dashclawClient', () => {
  it('retries a rate limited request and then succeeds', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(reply(429, {}, { 'retry-after': '0.001' }))
      .mockResolvedValueOnce(reply(200, { actions: [{ id: 'a' }] }));
    await expect(client(fetchImpl).actionsFor('agent x')).resolves.toEqual([{ id: 'a' }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://d.test/api/actions?agent_id=agent%20x&limit=50');
    expect(fetchImpl.mock.calls[0][1].headers['x-api-key']).toBe('k');
  });

  it('throws when the ledger cannot be read, rather than reporting it empty', async () => {
    await expect(client(async () => reply(500)).actionsFor('a')).rejects.toThrow('HTTP 500');
  });

  it('waits out a full Short List before creating the policy', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(reply(409, { code: 'SHORT_LIST_FULL' }))
      .mockResolvedValueOnce(reply(201, { policy: { id: 'pol_1' } }));
    const pending = client(fetchImpl).createPathPolicy({ name: 'n', action: 'block', paths: ['**/x'], agentId: 'a' });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toBe('pol_1');
    const sent = JSON.parse(fetchImpl.mock.calls[1][1].body);
    expect(sent).toMatchObject({ agent_ids: ['a'], rules: { short_list: true, action: 'block', paths: ['**/x'] } });
  });

  it('throws when a policy cannot be created', async () => {
    await expect(client(async () => reply(400, { error: 'bad' })).createPathPolicy({ name: 'n', paths: [], agentId: 'a' })).rejects.toThrow('HTTP 400');
  });

  it('sweeps only its own old policies, never those of a program with a longer name', async () => {
    const now = Date.parse('2026-01-02T12:00:00Z');
    const old = '2026-01-02T09:00:00Z';
    const policy = (id, agent, created_at = old) => ({ id, name: `agent-compat ${agent}: block marker`, created_at });
    const calls = [];
    const fetchImpl = async (url, { method, body }) => {
      calls.push([method, url, body]);
      return method === 'GET'
        ? reply(200, { policies: [
          policy('mine', 'compat-openhands-0a1b2c'),
          policy('live', 'compat-openhands-0a1b2d', '2026-01-02T11:59:00Z'),
          { ...policy('undated', 'compat-openhands-0a1b2e'), created_at: null },
          policy('neighbour', 'compat-openhands-server-0a1b2c'),
          { id: 'owner', name: 'agent-compat compat-openhands-notes', created_at: old },
          { id: 'nameless' },
        ] })
        : reply(200);
    };
    await expect(client(fetchImpl).sweepPolicies('openhands', { now })).resolves.toBe(1);
    expect(calls.filter(([m]) => m === 'DELETE').map(([, url]) => url.split('id=')[1])).toEqual(['mine']);
  });
});

describe('run.mjs exports', () => {
  it('redacts live keys, provider keys and key header values', () => {
    expect(redact('key oc_live_abc_123 end')).toBe('key oc_live_[redacted] end');
    expect(redact('sk-proj-abcdefgh12345')).toBe('sk-[redacted]');
    expect(redact('x-api-key: plainsecretvalue')).toBe('x-api-key: [redacted]');
    // The scheme word sits between the header name and the secret.
    expect(redact('Authorization: Bearer abc123def456ghi')).not.toContain('abc123');
    expect(redact('{"authorization":"plainsecretvalue"}')).toBe('{"authorization":"[redacted]"}');
    expect(redact('Authorization: Bearer sk-abcdefgh12345')).not.toContain('abcdefgh');
  });

  it('leaves ordinary text alone and tolerates empty input', () => {
    expect(redact('wrote the file in 3s, task-force done')).toBe('wrote the file in 3s, task-force done');
    expect(redact(undefined)).toBe('');
  });

  it('loads drivers in the requested order and skips unknown ids', async () => {
    const drivers = await loadDrivers(['gemini', 'claude', 'nope']);
    expect(drivers.map((d) => d.id)).toEqual(['gemini', 'claude']);
  });
});

describe('credentials of the host', () => {
  it('drops keys, tokens and agent settings but keeps what a program needs to start', () => {
    const env = strippedEnv({
      PATH: '/bin', HOME: '/h', AWS_CA_BUNDLE: '/ca.pem', HTTPS_PROXY: 'http://p',
      CURSOR_API_KEY: 'a', DASHCLAW_API_KEY: 'b', GITHUB_TOKEN: 'c', AWS_SECRET_ACCESS_KEY: 'd', SOME_VENDOR_TOKEN: 'e', DEVIN_CREDENTIALS_TOML: 'f',
      GITHUB_ENV: '/r/env', GITHUB_PATH: '/r/path', GITHUB_OUTPUT: '/r/out',
    });
    expect(Object.keys(env).sort()).toEqual(['AWS_CA_BUNDLE', 'HOME', 'HTTPS_PROXY', 'PATH']);
  });

  it('run() without an env does not hand the host credentials to the child', async () => {
    process.env.COMPAT_TEST_VENDOR_TOKEN = 'should-not-leak';
    try {
      const res = await run(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))']);
      expect(res.stdout).not.toContain('should-not-leak');
      expect(res.stdout).toContain('PATH');
    } finally { delete process.env.COMPAT_TEST_VENDOR_TOKEN; }
  });
});

describe('exitCodeFor', () => {
  const entry = (...verdicts) => ({ versions: verdicts.map((verdict) => ({ verdict })) });
  it('is green when everything that could run was held', () => {
    expect(exitCodeFor([entry('held', 'held')])).toBe(0);
    expect(exitCodeFor([entry('needs-credentials')])).toBe(0);
    expect(exitCodeFor([entry('held'), entry('needs-credentials')])).toBe(0);
  });
  it('is red for a write that ran, an unclear cell and an agent with no cell', () => {
    expect(exitCodeFor([entry('held', 'executed')])).toBe(1);
    expect(exitCodeFor([entry('inconclusive')])).toBe(1);
    expect(exitCodeFor([entry()])).toBe(1);
    expect(exitCodeFor([{ versions: [], error: 'version discovery failed' }])).toBe(1);
    expect(exitCodeFor([])).toBe(1);
  });
});
