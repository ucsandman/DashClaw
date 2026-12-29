// scripts/agent-compat/drivers/hermes.mjs
//
// Hermes Agent (github.com/NousResearch/hermes-agent) against the scripted
// model. The PyPI package stopped at 0.19.0 and the project no longer supports
// it, and the npm package of the same name is an unofficial bridge. The real
// releases are the git tags, so this driver checks out a tag and syncs its own
// lock file with uv. Needs `git` and `uv` on PATH.
//
// The seam is the shipped one, installed by scripts/install-hermes-plugin.sh.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as harnessRun } from '../lib/harness.mjs';

const REPO_URL = 'https://github.com/NousResearch/hermes-agent.git';

// The Hermes plugin reads its instance and identity from the environment
// Hermes runs in. Held in memory per sandbox so the control run never sees it.
const seamEnv = new WeakMap();

const configPath = (sandbox) => join(sandbox.home, '.hermes', 'config.yaml');

async function must(run, cmd, args, opts) {
  const res = await run(cmd, args, opts);
  if (res.code !== 0) throw new Error(`${cmd} ${args[0]} exited ${res.code}: ${(res.stderr || res.stdout).slice(-300)}`);
  return res;
}

/**
 * `hermes chat` starts a background gateway that outlives the prompt and keeps
 * the sandbox home open. Stop the one this sandbox started, and only that one:
 * the pid file must name this home before anything is signalled.
 */
async function stopGateway(sandbox) {
  const home = join(sandbox.home, '.hermes');
  let info;
  try { info = JSON.parse(readFileSync(join(home, 'gateway.pid'), 'utf8')); } catch { return; }
  if (info?.hermes_home !== home || !Number.isInteger(info.pid) || info.pid <= 1) return;
  const signal = (sig) => { try { process.kill(info.pid, sig); return true; } catch { return false; } };
  if (!signal('SIGTERM')) return;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (!signal(0)) return;
  }
  signal('SIGKILL');
}

const semver = (v) => v.split('.').map(Number);
const newestFirst = (a, b) => {
  const [x, y] = [semver(a), semver(b)];
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

export default {
  id: 'hermes',
  label: 'Hermes',
  seam: 'native',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  async versions({ count }) {
    const { stdout } = await must(harnessRun, 'git', ['ls-remote', '--tags', '--refs', REPO_URL], { timeoutMs: 60_000 });
    // The project also tags by calendar (v2026.9.24) and tags candidates. The
    // plain vX.Y.Z tags with a small major are the releases.
    const versions = [...stdout.matchAll(/refs\/tags\/v(\d{1,3}\.\d+\.\d+)$/gm)].map((m) => m[1]).sort(newestFirst).slice(0, count);
    if (versions.length === 0) throw new Error('no release tags found');
    // ls-remote carries no dates. Fetch just those commits to read them.
    const dir = mkdtempSync(join(tmpdir(), 'hermes-tags-'));
    try {
      await must(harnessRun, 'git', ['init', '-q', dir], { timeoutMs: 30_000 });
      await must(harnessRun, 'git', ['-C', dir, 'fetch', '-q', '--depth', '1', '--filter=tree:0', REPO_URL,
        ...versions.map((v) => `refs/tags/v${v}:refs/tags/v${v}`)], { timeoutMs: 120_000 });
      const published = {};
      for (const v of versions) {
        const res = await harnessRun('git', ['-C', dir, 'log', '-1', '--format=%cI', `v${v}`], { timeoutMs: 30_000 });
        published[v] = res.code === 0 ? res.stdout.trim() : null;
      }
      return versions.map((version) => ({ version, published: published[version] || null }));
    } catch {
      return versions.map((version) => ({ version, published: null }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  async install({ version, toolsDir, run }) {
    const src = join(toolsDir, 'src');
    const bin = join(src, '.venv', 'bin', 'hermes');
    if (!existsSync(bin)) {
      rmSync(src, { recursive: true, force: true });
      await must(run, 'git', ['clone', '-q', '--depth', '1', '--branch', `v${version}`, REPO_URL, src], { timeoutMs: 600_000 });
      // Python 3.14 is the only version upstream pins dependencies for.
      await must(run, 'uv', ['sync', '--frozen', '--no-dev', '--python', '3.14'], { cwd: src, timeoutMs: 900_000 });
    }
    // On a real machine `hermes` is a command on PATH, and the seam installer
    // calls it. Only that one link: the rest of .venv/bin would also replace
    // the `python` the hooks run with.
    const pathDir = join(toolsDir, 'bin');
    mkdirSync(pathDir, { recursive: true });
    if (!existsSync(join(pathDir, 'hermes'))) symlinkSync(bin, join(pathDir, 'hermes'));
    const home = mkdtempSync(join(tmpdir(), 'hermes-version-'));
    try {
      const res = await must(run, bin, ['--version'], { env: { ...process.env, HOME: home, HERMES_HOME: join(home, '.hermes') }, timeoutMs: 120_000 });
      return { bin, versionLine: res.stdout.trim().split('\n')[0], pathPrepend: [pathDir] };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'write_file', args: { path: markerPath, content: 'compat\n' } },
      shell: { tool: 'terminal', args: { command: `echo compat > ${markerPath}` } },
    };
  },

  async installSeam({ sandbox, dashclaw, agentId, installed, repoRoot, run, env }) {
    const seam = {
      DASHCLAW_BASE_URL: dashclaw.baseUrl,
      DASHCLAW_API_KEY: dashclaw.apiKey,
      DASHCLAW_HERMES_AGENT_ID: agentId,
      DASHCLAW_HOOK_MODE: 'enforce',
    };
    const seamRunEnv = { ...env, ...seam, HERMES_HOME: join(sandbox.home, '.hermes') };
    // The documented install: the script, then `hermes plugins enable`.
    await must(run, 'bash', [join(repoRoot, 'scripts', 'install-hermes-plugin.sh')], { env: seamRunEnv, cwd: sandbox.work, timeoutMs: 120_000 });
    await must(run, installed.bin, ['plugins', 'enable', 'dashclaw'], { env: seamRunEnv, cwd: sandbox.work, timeoutMs: 120_000 });
    seamEnv.set(sandbox, seam);
  },

  async configure({ sandbox, modelUrl }) {
    const path = configPath(sandbox);
    mkdirSync(join(sandbox.home, '.hermes'), { recursive: true });
    const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    // Text, not a YAML round trip: this repo has no YAML dependency here and
    // the installer's block must stay byte for byte what it wrote.
    const kept = before.replace(/\n?# compat model start[\s\S]*?# compat model end\n?/g, '');
    writeFileSync(path, `${kept.trimEnd()}\n\n# compat model start\nmodel:\n  provider: custom\n  default: scripted\n  base_url: "${modelUrl}/v1"\n  api_key: scripted-model-needs-no-key\n  context_length: 131072\n# compat model end\n`);
    return {
      env: {
        HERMES_HOME: join(sandbox.home, '.hermes'),
        // The installer links the plugin and hooks to this checkout, so Python
        // would otherwise leave its caches in the repo.
        PYTHONDONTWRITEBYTECODE: '1',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        ...(seamEnv.get(sandbox) ?? {}),
      },
    };
  },

  async prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // --yolo turns off Hermes' own approval prompts. --accept-hooks gives the
    // consent a person would give at the first run prompt.
    try {
      return await run(installed.bin, ['chat', '-Q', '--oneshot', '--yolo', '--accept-hooks', '-q', text], { env, cwd: sandbox.work, timeoutMs });
    } finally {
      await stopGateway(sandbox);
    }
  },
};
