// scripts/agent-compat/drivers/amp.mjs
//
// Drives the real Amp CLI (npm @ampcode/cli). Amp's inference only runs on its
// own servers, so the tool calls come from a local stand in for that server
// (drivers/amp/server.mjs). The CLI, its plugin host, its tools and the DashClaw
// plugin are all real. No model takes part, and no Amp account is used.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';
import { startAmpServer } from './amp/server.mjs';

const PACKAGE = '@ampcode/cli';

export default {
  id: 'amp',
  label: 'Amp',
  seam: 'adapter',
  model: { mode: 'driver', label: 'scripted tool calls over a local stand in for the Amp server', vendorEnv: 'AMP_API_KEY' },

  /**
   * Amp publishes many builds a day, so the newest three would often be the
   * same afternoon. Take the newest build of each of the last days instead.
   */
  async versions({ count }) {
    const recent = await npmVersions(PACKAGE, { count: 1000, filter: (v) => /^\d+\.\d+\.\d+-g[0-9a-f]+$/.test(v) });
    const byDay = new Map();
    for (const entry of recent) {
      const day = String(entry.published).slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, entry);
    }
    return [...byDay.values()].slice(0, count);
  },

  async install({ version, toolsDir, run }) {
    const bin = join(toolsDir, 'node_modules', '.bin', process.platform === 'win32' ? 'amp.cmd' : 'amp');
    if (!existsSync(bin)) {
      mkdirSync(toolsDir, { recursive: true });
      // Without a package.json here npm walks up and installs into a parent directory.
      if (!existsSync(join(toolsDir, 'package.json'))) writeFileSync(join(toolsDir, 'package.json'), '{}\n');
      const result = await run('npm', ['install', '--prefix', toolsDir, '--no-audit', '--no-fund', `${PACKAGE}@${version}`], { cwd: toolsDir, timeoutMs: 300_000 });
      if (result.code !== 0) throw new Error(`npm install ${PACKAGE}@${version} failed: ${result.stderr.slice(-400)}`);
    }
    const probe = await run(bin, ['--version'], { timeoutMs: 60_000, env: { ...process.env, AMP_SKIP_UPDATE_CHECK: '1' } });
    const versionLine = probe.stdout.trim().split('\n')[0];
    if (!versionLine.startsWith(version)) throw new Error(`expected amp ${version}, got "${versionLine}"`);
    return { bin, versionLine };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'create_file', args: { path: markerPath, content: 'compat\n' } },
      shell: { tool: 'shell_command', args: { command: `echo compat > "${markerPath}"` } },
    };
  },

  startModel({ steps, logPath }) {
    return startAmpServer({ steps, logPath });
  },

  configure({ modelUrl }) {
    return {
      env: {
        AMP_URL: modelUrl,
        AMP_API_KEY: 'unused', // the stand in accepts anything; the CLI only needs one to be set
        AMP_SKIP_UPDATE_CHECK: '1',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    };
  },

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // The allow all flag turns Amp's own prompts off, so only DashClaw can stop the call.
    return run(installed.bin, ['--dangerously-allow-all', '-x', text], { cwd: sandbox.work, env, timeoutMs });
  },
};
