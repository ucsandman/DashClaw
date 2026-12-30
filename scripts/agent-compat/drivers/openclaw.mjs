// scripts/agent-compat/drivers/openclaw.mjs
//
// OpenClaw (npm openclaw) against the scripted model, through a custom
// provider in openclaw.json and the embedded headless runner
// `openclaw agent exec`. The seam is installed by `dashclaw install openclaw`
// from this checkout, with the plugin packed from this checkout the way a
// release packs it, so the run tests the code in the repository and not the
// last published version. AGENT_COMPAT_OPENCLAW_PLUGIN=published tests the
// published one instead, and AGENT_COMPAT_OPENCLAW_FLAGS adds installer flags,
// for example --no-conversation-access.
//
// OpenClaw loads plugins by other rules in a gateway than in `agent exec`, so
// a result here says nothing about a gateway: drivers/openclaw-gateway.mjs.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = 'openclaw';
const PLUGIN = '@dashclaw/openclaw-plugin';
const PROVIDER = 'scripted';
const MODEL = 'scripted';
const win = process.platform === 'win32';

export const configPath = (sandbox) => join(sandbox.home, '.openclaw', 'openclaw.json');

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

let packed = null;

/**
 * Build and pack the plugin of this checkout, once per run, outside the tree.
 * The build folder is large and goes at once, the package when the run ends.
 */
function packPlugin(repoRoot, run) {
  packed ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashclaw-openclaw-plugin-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, 'plugin');
    try {
      cpSync(join(repoRoot, 'packages', 'openclaw-plugin'), source, {
        recursive: true,
        filter: (path) => !/[\\/]node_modules$/.test(path),
      });
      // `npm pack` runs the package's own prepack build, as `npm publish` does.
      const opts = { cwd: source, timeoutMs: 600_000 };
      await must(run, 'npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'], opts);
      await must(run, 'npm', ['pack', '--pack-destination', dir], opts);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
    return join(dir, readdirSync(dir).find((name) => name.endsWith('.tgz')));
  })();
  return packed;
}

/** The same program and the same installed seam, driven another way. */
export const openclawDriver = ({ id, label, prompt }) => ({
  id,
  label,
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

  async installSeam({ sandbox, dashclaw, agentId, installed, cli, repoRoot, run, env }) {
    const published = process.env.AGENT_COMPAT_OPENCLAW_PLUGIN === 'published';
    const [release] = published ? await npmVersions(PLUGIN, { count: 1 }) : [];
    const spec = published ? `npm:${PLUGIN}@${release.version}` : `npm-pack:${await packPlugin(repoRoot, run)}`;
    const extra = (process.env.AGENT_COMPAT_OPENCLAW_FLAGS ?? '').split(/\s+/).filter(Boolean);
    // This installer spells its URL flag --base-url, and it drives the openclaw
    // binary itself, so it needs that binary and its Node.
    const res = await run(process.execPath, [
      cli, 'install', 'openclaw',
      '--base-url', dashclaw.baseUrl,
      '--agent-id', agentId,
      '--openclaw-bin', installed.bin,
      '--workspace', sandbox.work,
      // Consent is a person's to give. This sandbox is ours.
      '--accept-capabilities',
      ...extra,
    ], {
      // The key travels in the environment, not in argv, where any process
      // on the host could read it.
      env: {
        ...env,
        DASHCLAW_BASE_URL: dashclaw.baseUrl,
        DASHCLAW_API_KEY: dashclaw.apiKey,
        DASHCLAW_OPENCLAW_PLUGIN_SPEC: spec,
        PATH: [...installed.pathPrepend, env.PATH ?? ''].join(delimiter),
      },
      cwd: sandbox.work,
      timeoutMs: 600_000,
    });
    if (res.code !== 0) throw new Error(`dashclaw install openclaw failed (exit ${res.code}): ${(res.stderr || res.stdout).slice(-600)}`);
    const source = published ? `Published plugin ${release.version}.` : 'Plugin built from this checkout.';
    return { note: extra.length ? `${source} Installed with ${extra.join(' ')}.` : source };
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

  prompt,
});

export default openclawDriver({
  id: 'openclaw',
  label: 'OpenClaw',
  prompt: ({ sandbox, installed, env, text, timeoutMs, run }) => run(installed.bin, [
    'agent', 'exec', text,
    '--cwd', sandbox.work,
    '--model', `${PROVIDER}/${MODEL}`,
    // Plain tool calls. In code mode the model writes a script instead.
    '--code-mode', 'direct',
  ], { env, cwd: sandbox.work, timeoutMs }),
});
