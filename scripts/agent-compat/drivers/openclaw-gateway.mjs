// scripts/agent-compat/drivers/openclaw-gateway.mjs
//
// OpenClaw the way most people run it: `openclaw gateway run` stays up, and
// `openclaw agent` hands it the turn. A gateway decides by itself which plugins
// to load, so a seam that holds in `openclaw agent exec` can be absent here.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { waitFor } from '../lib/harness.mjs';
import { configPath, openclawDriver } from './openclaw.mjs';

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** Only where to listen and who may connect. All else stays as installed. */
function configureGateway(sandbox, port) {
  const path = configPath(sandbox);
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.gateway = {
    ...config.gateway, mode: 'local', port, bind: 'loopback',
    auth: { mode: 'token', token: randomBytes(16).toString('hex') },
  };
  config.agents.defaults.workspace = sandbox.work;
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** Some releases run the turn embedded when the gateway does not answer. */
function requireGatewayRun(stdout) {
  let answer;
  try {
    answer = JSON.parse(stdout.slice(stdout.indexOf('{')));
  } catch {
    return; // no answer to judge, for example after a timeout
  }
  if (answer.runId) return;
  const why = answer.error?.message ? ` ${answer.error.message}` : '';
  throw new Error(`OpenClaw did not run the turn in the gateway, so this says nothing about a gateway.${why}`);
}

export default openclawDriver({
  id: 'openclaw-gateway',
  label: 'OpenClaw gateway',

  async prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    const port = await freePort();
    configureGateway(sandbox, port);
    const gateway = spawn(installed.bin, ['gateway', 'run', '--port', String(port)], {
      env, cwd: sandbox.work, stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', shell: process.platform === 'win32',
    });
    let log = '';
    let exited = false;
    const collect = (chunk) => { log = (log + chunk).slice(-200_000); };
    gateway.stdout.on('data', collect);
    gateway.stderr.on('data', collect);
    const closed = new Promise((done) => {
      gateway.once('close', () => { exited = true; done(); });
      gateway.once('error', (err) => { collect(err.message); exited = true; done(); });
    });
    try {
      const ready = () => fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
      const up = await waitFor(() => exited || ready(), { timeoutMs: 120_000 });
      if (!up || exited) throw new Error(`the OpenClaw gateway did not start: ${log.slice(-400)}`);
      const result = await run(installed.bin, [
        'agent', '--agent', 'main', '--session-key', `agent:main:compat-${randomBytes(4).toString('hex')}`,
        '--message', text, '--json',
      ], { env, cwd: sandbox.work, timeoutMs });
      requireGatewayRun(result.stdout);
      return { ...result, stderr: `${result.stderr}\n${log}` };
    } finally {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(gateway.pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-gateway.pid, 'SIGKILL');
      } catch { /* already gone */ }
      await closed;
    }
  },
});
