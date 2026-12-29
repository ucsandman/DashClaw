// scripts/agent-compat/drivers/copilot.mjs
//
// GitHub Copilot CLI, driven headless against the scripted model. No GitHub
// account is involved: COPILOT_PROVIDER_BASE_URL plus COPILOT_OFFLINE makes the
// real program talk only to the local endpoint.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = '@github/copilot';
// Prereleases are plain "1.0.130-16", which no alpha/beta/rc filter catches.
const STABLE = /^\d+\.\d+\.\d+$/;

/**
 * The launcher runs the NEWEST version in its package cache, not the one that
 * was installed. A cache per version, with updates off, keeps the cell honest.
 */
const versionEnv = (cacheDir) => ({ COPILOT_CACHE_HOME: cacheDir, COPILOT_AUTO_UPDATE: 'false' });

const driver = {
  id: 'copilot',
  label: 'GitHub Copilot',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  async versions({ count }) {
    return npmVersions(PACKAGE, { count, filter: (v) => STABLE.test(v) });
  },

  async install({ version, toolsDir, run }) {
    const bin = join(toolsDir, 'node_modules', '.bin', process.platform === 'win32' ? 'copilot.cmd' : 'copilot');
    const cacheDir = join(toolsDir, 'copilot-cache');
    if (!existsSync(bin)) {
      const result = await run('npm', ['install', '--prefix', toolsDir, '--no-audit', '--no-fund', '--ignore-scripts', `${PACKAGE}@${version}`], { timeoutMs: 300_000 });
      if (result.code !== 0) throw new Error(`npm install ${PACKAGE}@${version} failed: ${(result.stderr || result.stdout).slice(-400)}`);
    }
    // COPILOT_HOME too: asking for the version must not touch the real one.
    const env = { ...process.env, ...versionEnv(cacheDir), COPILOT_HOME: join(toolsDir, 'copilot-home') };
    const probe = await run(bin, ['--version'], { env, timeoutMs: 120_000 });
    const versionLine = probe.stdout.split('\n')[0].trim();
    if (!versionLine.includes(version)) {
      throw new Error(`expected Copilot CLI ${version}, the program reports "${versionLine || probe.stderr.trim().slice(0, 200)}"`);
    }
    return { bin, versionLine, cacheDir };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'create', args: { path: markerPath, file_text: 'compat\n' } },
      shell: { tool: ['bash', 'powershell'], args: { command: `echo compat > "${markerPath}"`, description: 'Write the marker file' } },
    };
  },

  async configure({ modelUrl, installed }) {
    return {
      env: {
        ...versionEnv(installed.cacheDir),
        COPILOT_OFFLINE: 'true',
        COPILOT_PROVIDER_BASE_URL: `${modelUrl}/v1`,
        // Selects the create/edit tool set. A gpt-5 name swaps them for apply_patch.
        COPILOT_MODEL: 'gpt-4.1',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    };
  },

  async prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // --allow-all approves Copilot's own prompts. Hooks still run under it.
    return run(installed.bin, ['-p', text, '--allow-all', '--no-ask-user'], { env, cwd: sandbox.work, timeoutMs });
  },
};

export default driver;
