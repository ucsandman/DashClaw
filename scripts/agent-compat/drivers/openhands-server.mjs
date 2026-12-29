// scripts/agent-compat/drivers/openhands-server.mjs
//
// Drives the real OpenHands agent server, the program behind Agent Canvas, over
// HTTP against the scripted model. It sends the requests the Canvas front end
// sends: ask the server for the hooks of this workspace, then start a
// conversation with them. The front end itself is not started.

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { pypiVersions, waitFor } from '../lib/harness.mjs';
import { pythonTool, toolCalls } from './openhands.mjs';

const PACKAGE = 'openhands-agent-server';

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

async function request(base, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** One conversation, from hook discovery to its end. Returns the last status. */
async function converse({ base, work, text, modelBase, timeoutMs }) {
  // The server loads no hooks by itself. A client that skips this request, or
  // drops the answer, runs a conversation without any.
  const { hook_config: hookConfig } = await request(base, 'POST', '/api/hooks', { project_dir: work });
  const { id } = await request(base, 'POST', '/api/conversations', {
    agent: {
      kind: 'Agent',
      llm: { model: 'openai/scripted-model', api_key: 'scripted-model', base_url: modelBase, usage_id: 'agent' },
      tools: [{ name: 'terminal' }, { name: 'file_editor' }],
    },
    workspace: { kind: 'LocalWorkspace', working_dir: work },
    confirmation_policy: { kind: 'NeverConfirm' },
    initial_message: { role: 'user', content: [{ type: 'text', text }], run: true },
    hook_config: hookConfig,
  });
  return waitFor(async () => {
    const { execution_status: status } = await request(base, 'GET', `/api/conversations/${id}`);
    return ['finished', 'error', 'stuck'].includes(status) ? status : null;
  }, { timeoutMs });
}

export default {
  id: 'openhands-server',
  label: 'OpenHands agent server',
  program: 'OpenHands agent server',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  versions: ({ count }) => pypiVersions(PACKAGE, { count }),

  async install({ version, toolsDir, run }) {
    // The server package does not depend on the tools package, and the three are released together.
    const packages = [PACKAGE, 'openhands-sdk', 'openhands-tools'].map((name) => `${name}==${version}`);
    const { exe } = await pythonTool({ toolsDir, packages, bin: 'python', run });
    const probe = await run(exe, ['-c', `from importlib.metadata import version; import openhands.agent_server, openhands.tools; print("${PACKAGE}", version("${PACKAGE}"))`], { timeoutMs: 120_000 });
    const versionLine = probe.stdout.trim().split('\n').pop();
    if (probe.code !== 0 || !versionLine.includes(version)) throw new Error(`expected ${version}, the program reports ${versionLine || probe.stderr.slice(-300)}`);
    return { bin: exe, versionLine };
  },

  toolCalls,

  // The same seam as the CLI, under its own driver id.
  async installSeam({ sandbox, dashclaw, agentId, cli, run, env }) {
    const args = [cli, 'install', 'openhands', '--endpoint', dashclaw.baseUrl, '--key', dashclaw.apiKey, '--agent-id', agentId, '--no-probe'];
    for (let attempt = 0; ; attempt++) {
      const result = await run(process.execPath, args, { env, cwd: sandbox.work, timeoutMs: 180_000 });
      if (result.code === 0) return;
      // The preflight shares the instance's rate limit with every other cell.
      if (attempt >= 3 || !/HTTP 429/.test(`${result.stderr}${result.stdout}`)) {
        throw new Error(`dashclaw install openhands failed (exit ${result.code}): ${(result.stderr || result.stdout).slice(-600)}`);
      }
      await new Promise((r) => setTimeout(r, 15_000));
    }
  },

  configure: async ({ modelUrl }) => ({
    env: { SCRIPTED_MODEL_BASE: `${modelUrl}/v1`, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
  }),

  async prompt({ sandbox, installed, env, text, timeoutMs }) {
    const started = Date.now();
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const server = spawn(installed.bin, ['-m', 'openhands.agent_server', '--host', '127.0.0.1', '--port', String(port)], {
      // Its own directory: the server keeps its conversations in the current one.
      env, cwd: sandbox.root, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    let log = '';
    let exited = false;
    const collect = (chunk) => { log = (log + chunk).slice(-200_000); };
    server.stdout.on('data', collect);
    server.stderr.on('data', collect);
    const closed = new Promise((done) => {
      server.once('close', () => { exited = true; done(); });
      server.once('error', (err) => { collect(err.message); exited = true; done(); });
    });
    let status = null;
    try {
      const up = await waitFor(() => exited || fetch(`${base}/alive`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false), { timeoutMs: 90_000 });
      if (!up || exited) throw new Error('the agent server did not start');
      status = await converse({ base, work: sandbox.work, text, modelBase: env.SCRIPTED_MODEL_BASE, timeoutMs });
    } catch (err) {
      collect(`\n${err.message}`);
    } finally {
      try {
        if (process.platform === 'win32') server.kill();
        else process.kill(-server.pid, 'SIGKILL');
      } catch { /* already gone */ }
      await closed;
    }
    return { code: status === 'finished' ? 0 : 1, stdout: `conversation ${status ?? 'did not finish'}`, stderr: log, timedOut: status === null, durationMs: Date.now() - started };
  },
};
