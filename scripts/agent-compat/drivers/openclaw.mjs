// scripts/agent-compat/drivers/openclaw.mjs
//
// OpenClaw (npm openclaw) against the scripted model, through a custom
// provider in openclaw.json and the embedded headless runner
// `openclaw agent exec`. The seam is the shipped one: `dashclaw install
// openclaw` puts the published @dashclaw/openclaw-plugin into the sandbox.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = 'openclaw';
const PROVIDER = 'scripted';
const MODEL = 'scripted';
const win = process.platform === 'win32';

const configPath = (sandbox) => join(sandbox.home, '.openclaw', 'openclaw.json');

async function must(run, cmd, args, opts) {
  const res = await run(cmd, args, opts);
  if (res.code !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} exited ${res.code}: ${(res.stderr || res.stdout).slice(-500)}`);
  return res;
}

/**
 * OpenClaw refuses to install or start on a Node older than 24.16, which is
 * newer than the Node this repo runs on. Bring a private Node 24 from npm
 * instead of asking every host to upgrade.
 */
async function privateNode(toolsDir, run) {
  const pkg = `node-${win ? 'win' : process.platform}-${process.arch}`;
  const root = join(toolsDir, 'node24');
  const binDir = join(root, 'node_modules', pkg, 'bin');
  if (!existsSync(join(binDir, win ? 'node.exe' : 'node'))) {
    mkdirSync(root, { recursive: true });
    await must(run, 'npm', ['install', '--prefix', root, '--no-fund', '--no-audit', `${pkg}@24`], { timeoutMs: 600_000 });
  }
  return binDir;
}

export default {
  id: 'openclaw',
  label: 'OpenClaw',
  seam: 'native',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  versions: ({ count }) => npmVersions(PACKAGE, { count, filter: (v) => /^\d+\.\d+\.\d+$/.test(v) }),

  async install({ version, toolsDir, run }) {
    const nodeDir = await privateNode(toolsDir, run);
    const env = { ...process.env, PATH: [nodeDir, process.env.PATH ?? ''].join(delimiter) };
    const bin = join(toolsDir, 'node_modules', '.bin', win ? 'openclaw.cmd' : 'openclaw');
    if (!existsSync(bin)) {
      await must(run, 'npm', ['install', '--prefix', toolsDir, '--no-fund', '--no-audit', `${PACKAGE}@${version}`], { env, timeoutMs: 900_000 });
    }
    const res = await must(run, bin, ['--version'], { env, timeoutMs: 120_000 });
    return { bin, versionLine: res.stdout.trim().split('\n')[0], pathPrepend: [nodeDir] };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'write', args: { path: markerPath, content: 'compat\n' } },
      shell: { tool: 'exec', args: { command: `echo compat > ${markerPath}` } },
    };
  },

  async installSeam({ sandbox, dashclaw, agentId, installed, cli, run, env }) {
    // This installer spells its URL flag --base-url, and it drives the openclaw
    // binary itself, so it needs that binary and its Node.
    const opts = {
      // The key travels in the environment, not in argv, where any process
      // on the host could read it.
      env: { ...env, DASHCLAW_BASE_URL: dashclaw.baseUrl, DASHCLAW_API_KEY: dashclaw.apiKey, PATH: [...installed.pathPrepend, env.PATH ?? ''].join(delimiter) },
      cwd: sandbox.work,
      timeoutMs: 600_000,
    };
    const install = () => run(process.execPath, [
      cli, 'install', 'openclaw',
      '--base-url', dashclaw.baseUrl,
      '--agent-id', agentId,
      '--openclaw-bin', installed.bin,
      '--workspace', sandbox.work,
    ], opts);
    let res = await install();
    const missed = /openclaw plugins install (@dashclaw\/openclaw-plugin@[\w.-]+) failed/.exec(res.stderr);
    if (res.code !== 0 && missed) {
      // OpenClaw looks an unprefixed package name up on clawhub.ai only and
      // never falls back to npm, so the shipped installer stops on a host that
      // cannot reach it. Take the same published version from npm, then let
      // the installer finish: it keeps a plugin that is already present. Said
      // out loud, because a person running the installer gets no such help.
      process.stderr.write(`\nagent-compat: openclaw: \`dashclaw install openclaw\` could not fetch ${missed[1]} by itself; installed it from npm and retried.\n`);
      await must(run, installed.bin, ['plugins', 'install', `npm:${missed[1]}`, '--force', '--accept-capabilities'], opts);
      res = await install();
    }
    // The installer also exits 1 when `openclaw plugins doctor` has any
    // complaint, after it has installed and enabled the plugin. Go on in that
    // one case and let the block cases decide whether the plugin holds.
    if (res.code !== 0 && /governance is wired into OpenClaw/.test(res.stdout) && /plugin enabled:\s+ok/.test(res.stderr)) {
      process.stderr.write('agent-compat: openclaw: `dashclaw install openclaw` exited 1 because `openclaw plugins doctor` complained, with the plugin installed and enabled. Continuing.\n');
      return;
    }
    if (res.code !== 0) throw new Error(`dashclaw install openclaw failed (exit ${res.code}): ${(res.stderr || res.stdout).slice(-600)}`);
  },

  async configure({ sandbox, modelUrl }) {
    const path = configPath(sandbox);
    mkdirSync(join(sandbox.home, '.openclaw'), { recursive: true });
    const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    // Only our provider, the default model and OpenClaw's own exec prompts.
    // The plugin entry and allow list the installer wrote stay untouched.
    config.models = { ...config.models, mode: 'merge', providers: {
      ...config.models?.providers,
      [PROVIDER]: {
        baseUrl: `${modelUrl}/v1`,
        apiKey: 'scripted-model-needs-no-key',
        api: 'openai-completions',
        models: [{
          id: MODEL, name: 'Scripted', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000, maxTokens: 8192,
        }],
      },
    } };
    config.agents = { ...config.agents, defaults: { ...config.agents?.defaults, model: { primary: `${PROVIDER}/${MODEL}` } } };
    config.tools = { ...config.tools, exec: { ...config.tools?.exec, mode: 'full' } };
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
    return { env: { NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' } };
  },

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    return run(installed.bin, [
      'agent', 'exec', text,
      '--cwd', sandbox.work,
      '--model', `${PROVIDER}/${MODEL}`,
      // Plain tool calls. In code mode the model writes a script instead.
      '--code-mode', 'direct',
    ], { env, cwd: sandbox.work, timeoutMs });
  },
};
