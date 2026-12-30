import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROWS } from '../../scripts/agent-compat/publish.mjs';
import { loadDrivers } from '../../scripts/agent-compat/run.mjs';
import { run } from '../../scripts/agent-compat/lib/harness.mjs';
import gateway from '../../scripts/agent-compat/drivers/openclaw-gateway.mjs';
import embedded from '../../scripts/agent-compat/drivers/openclaw.mjs';

describe('the programs of the compatibility table', () => {
  it('each have a driver and a nightly job', async () => {
    const programs = ROWS.flatMap((row) => row.programs).sort();
    expect((await loadDrivers()).map((driver) => driver.id).sort()).toEqual(programs);
    const workflow = readFileSync(new URL('../../.github/workflows/agent-compat.yml', import.meta.url), 'utf8');
    const matrix = /matrix:\s+agent:\n((?: +- [\w-]+\n)+)/.exec(workflow)[1].match(/[\w-]+(?=\n)/g);
    expect(matrix.sort()).toEqual(programs);
  });

  it('OpenClaw runs embedded and in a gateway, with one installed seam', () => {
    expect(gateway.label).toBe('OpenClaw gateway');
    expect(gateway.installSeam.toString()).toBe(embedded.installSeam.toString());
    expect(gateway.prompt).not.toBe(embedded.prompt);
  });
});

// A stand in for the program: `gateway run` serves /readyz until it is killed
// and notes its process id, `agent` prints what the test wants.
const PROGRAM = `#!/usr/bin/env node
const { writeFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'gateway') {
  writeFileSync('gateway.pid', String(process.pid));
  if (process.env.FAKE_GATEWAY === 'dies') { console.error('bad config'); process.exit(1); }
  require('node:http').createServer((q, r) => r.end('{}')).listen(Number(args[3]), '127.0.0.1');
} else {
  writeFileSync('gateway.json', readFileSync('../home/.openclaw/openclaw.json'));
  console.log(process.env.FAKE_ANSWER);
}
`;

describe.skipIf(process.platform === 'win32')('the gateway driver', () => {
  const roots = [];
  afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

  function prompt(fake) {
    const root = mkdtempSync(join(tmpdir(), 'oc-gateway-'));
    roots.push(root);
    const sandbox = { root, home: join(root, 'home'), work: join(root, 'work') };
    mkdirSync(join(sandbox.home, '.openclaw'), { recursive: true });
    mkdirSync(sandbox.work);
    writeFileSync(join(sandbox.home, '.openclaw', 'openclaw.json'), JSON.stringify({ agents: { defaults: { model: {} } }, plugins: { allow: ['dashclaw-governance'] } }));
    const bin = join(root, 'openclaw');
    writeFileSync(bin, PROGRAM);
    chmodSync(bin, 0o755);
    const outcome = gateway.prompt({ sandbox, installed: { bin }, env: { ...process.env, ...fake }, text: 'go', timeoutMs: 20_000, run })
      .then((result) => ({ result }), (error) => ({ error }));
    return { sandbox, outcome };
  }
  const isRunning = (sandbox) => {
    try { process.kill(Number(readFileSync(join(sandbox.work, 'gateway.pid'), 'utf8')), 0); return true; } catch { return false; }
  };

  it('hands the turn to a gateway, leaves the installed plugin alone, and stops the gateway', async () => {
    const { sandbox, outcome } = prompt({ FAKE_ANSWER: '{"runId":"r1","status":"ok"}' });
    const { result } = await outcome;
    expect(result.code).toBe(0);
    const config = JSON.parse(readFileSync(join(sandbox.work, 'gateway.json'), 'utf8'));
    expect(config.gateway).toMatchObject({ mode: 'local', bind: 'loopback', auth: { mode: 'token' } });
    expect(config.plugins).toEqual({ allow: ['dashclaw-governance'] });
    expect(isRunning(sandbox)).toBe(false);
  });

  it('does not take an embedded turn for a gateway result, and still stops the gateway', async () => {
    const { sandbox, outcome } = prompt({ FAKE_ANSWER: '{"payloads":[],"meta":{"transport":"embedded"}}' });
    expect((await outcome).error.message).toMatch(/did not run the turn in the gateway/);
    expect(existsSync(join(sandbox.work, 'gateway.pid'))).toBe(true);
    expect(isRunning(sandbox)).toBe(false);
  });

  it('passes on the reason when OpenClaw refuses the turn', async () => {
    const { outcome } = prompt({ FAKE_ANSWER: '{"ok":false,"error":{"message":"No model is configured."}}' });
    expect((await outcome).error.message).toMatch(/says nothing about a gateway\. No model is configured\./);
  });

  it('says why a gateway did not start', async () => {
    expect((await prompt({ FAKE_GATEWAY: 'dies' }).outcome).error.message).toMatch(/did not start: bad config/);
  });
});
