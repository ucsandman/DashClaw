// scripts/agent-compat/drivers/openhands.mjs
//
// Drives the real OpenHands CLI, headless, against the scripted model.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pypiVersions } from '../lib/harness.mjs';

const WINDOWS = process.platform === 'win32';

/**
 * A virtual environment with `packages` in it. OpenHands needs Python 3.12
 * exactly for the CLI. uv finds or fetches one; without uv the machine's own
 * python has to be the right version.
 */
export async function pythonTool({ toolsDir, packages, bin, run }) {
  const binDir = join(toolsDir, 'venv', WINDOWS ? 'Scripts' : 'bin');
  const exe = join(binDir, WINDOWS ? `${bin}.exe` : bin);
  if (existsSync(exe)) return { exe, binDir };
  const python = join(binDir, WINDOWS ? 'python.exe' : 'python');
  const uv = (await run('uv', ['--version'], { timeoutMs: 20_000 })).code === 0;
  const steps = uv
    ? [['uv', ['venv', '--clear', '--python', '3.12', join(toolsDir, 'venv')]], ['uv', ['pip', 'install', '--python', python, ...packages]]]
    : [[WINDOWS ? 'python' : 'python3', ['-m', 'venv', '--clear', join(toolsDir, 'venv')]], [python, ['-m', 'pip', 'install', '--quiet', ...packages]]];
  for (const [cmd, args] of steps) {
    const result = await run(cmd, args, { timeoutMs: 900_000 });
    if (result.code !== 0) throw new Error(`${cmd} ${args[0]} failed: ${(result.stderr || result.stdout).slice(-400)}`);
  }
  return { exe, binDir };
}

/** Both OpenHands programs offer the same two tools under the same names. */
export const toolCalls = ({ markerPath }) => ({
  file: { tool: 'file_editor', args: { command: 'create', path: markerPath, file_text: 'compat\n', security_risk: 'LOW' } },
  shell: { tool: 'terminal', args: { command: `echo compat > "${markerPath}"`, security_risk: 'LOW' } },
});

export default {
  id: 'openhands',
  label: 'OpenHands CLI',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  versions: ({ count }) => pypiVersions('openhands', { count }),

  async install({ version, toolsDir, run }) {
    // authlib is a missing dependency, not an extra: openhands 1.16.0 pins an
    // old fastmcp that imports it, and a fresh install of openhands alone stops
    // with "No module named 'authlib'".
    const { exe } = await pythonTool({ toolsDir, packages: [`openhands==${version}`, 'authlib'], bin: 'openhands', run });
    const probe = await run(exe, ['--version'], { timeoutMs: 120_000, env: { ...process.env, OPENHANDS_SUPPRESS_BANNER: '1' } });
    const versionLine = probe.stdout.trim().split('\n').pop();
    if (!versionLine.includes(version)) throw new Error(`expected ${version}, the program reports ${versionLine || probe.stderr.slice(-300)}`);
    return { bin: exe, versionLine };
  },

  toolCalls,

  configure: async ({ modelUrl }) => ({
    env: {
      OPENHANDS_SUPPRESS_BANNER: '1',
      LLM_API_KEY: 'scripted-model',
      LLM_MODEL: 'openai/scripted-model',
      LLM_BASE_URL: `${modelUrl}/v1`,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    },
  }),

  prompt: ({ sandbox, installed, env, text, timeoutMs, run }) => run(
    installed.bin,
    ['--headless', '--json', '--override-with-envs', '-t', text],
    { env, cwd: sandbox.work, timeoutMs },
  ),
};
