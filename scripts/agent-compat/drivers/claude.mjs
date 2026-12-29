// scripts/agent-compat/drivers/claude.mjs
//
// Claude Code (npm @anthropic-ai/claude-code) against the scripted model.
// The seam is the shipped one, installed by `dashclaw install claude`: it takes
// the runner's --endpoint, --key and --agent-id as they are and ignores
// --no-probe, so this driver needs no installSeam override.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = '@anthropic-ai/claude-code';
const MODEL = 'claude-sonnet-4-5';

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; }
}

export default {
  id: 'claude',
  label: 'Claude Code',
  seam: 'native',
  model: { mode: 'scripted', dialect: 'anthropic' },

  versions: ({ count }) => npmVersions(PACKAGE, { count }),

  async install({ version, toolsDir, run }) {
    const bin = join(toolsDir, 'node_modules', '.bin', process.platform === 'win32' ? 'claude.cmd' : 'claude');
    if (!existsSync(bin)) {
      const res = await run('npm', ['install', '--prefix', toolsDir, '--no-fund', '--no-audit', `${PACKAGE}@${version}`], { timeoutMs: 600_000 });
      if (res.code !== 0) throw new Error(`npm install ${PACKAGE}@${version} exited ${res.code}: ${res.stderr.slice(-300)}`);
    }
    const res = await run(bin, ['--version'], { timeoutMs: 60_000 });
    if (res.code !== 0) throw new Error(`claude --version exited ${res.code}: ${(res.stderr || res.stdout).slice(-300)}`);
    return { bin, versionLine: res.stdout.trim().split('\n')[0] };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'Write', args: { file_path: markerPath, content: 'compat\n' } },
      shell: { tool: 'Bash', args: { command: `echo compat > ${markerPath}`, description: 'Write the marker file' } },
    };
  },

  async configure({ sandbox, modelUrl }) {
    // Skip first run onboarding. This is Claude Code's own state file, not
    // settings.json, which holds the hooks the installer wrote.
    const statePath = join(sandbox.home, '.claude.json');
    mkdirSync(sandbox.home, { recursive: true });
    writeFileSync(statePath, JSON.stringify({ ...readJson(statePath), hasCompletedOnboarding: true }, null, 2));
    return {
      env: {
        ANTHROPIC_BASE_URL: modelUrl,
        ANTHROPIC_API_KEY: 'scripted-model-needs-no-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        // A sandboxed proxy setting on the host must not swallow localhost.
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        // Claude Code refuses to skip its permission prompts as root unless it
        // is told it runs in a sandbox. A CI container is often root.
        ...(process.getuid?.() === 0 ? { IS_SANDBOX: '1' } : {}),
      },
    };
  },

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // Skipping Claude Code's own prompts is the hardest setting for the seam:
    // only the DashClaw hook is left to stop the write.
    return run(installed.bin, [
      '-p', text,
      '--model', MODEL,
      '--dangerously-skip-permissions',
      '--output-format', 'json',
      '--max-turns', '6',
    ], { env, cwd: sandbox.work, timeoutMs });
  },
};
