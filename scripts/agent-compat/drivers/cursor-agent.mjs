// scripts/agent-compat/drivers/cursor-agent.mjs
//
// The legacy Cursor CLI (`cursor-agent`, also installed as `agent`).
//
// WRITTEN FROM DOCUMENTATION AND NEVER RUN. The vendor's host was not reachable
// when this was written, and the program needs a vendor account. The install
// command, the flags and the version format come from search summaries of the
// vendor's docs and forum. Expect to fix details on the first real run, and do
// not read a failure here as a failure of the seam before that.
//
// It stays "needs-credentials" until CURSOR_API_KEY is set.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

const INSTALL_URL = 'https://cursor.com/install';

export default {
  id: 'cursor-agent',
  label: 'Cursor CLI (legacy cursor-agent)',
  seam: 'adapter',
  model: { mode: 'vendor', requires: ['CURSOR_API_KEY'], label: 'Cursor account' },

  // The vendor's script installs whatever is current. No version pin is documented.
  versions: async () => [{ version: 'current', published: null }],

  async install({ toolsDir, run }) {
    if (process.platform === 'win32') throw new Error('the documented install script needs bash');
    // The script installs under HOME, so HOME is the tools directory here.
    const env = { ...process.env, HOME: toolsDir };
    delete env.CURSOR_API_KEY;
    const binDir = join(toolsDir, '.local', 'bin');
    const bin = join(binDir, 'cursor-agent');
    if (!existsSync(bin)) {
      const res = await run('bash', ['-c', `set -o pipefail; curl -fsS ${INSTALL_URL} | bash`], { env, timeoutMs: 600_000 });
      if (res.code !== 0 || !existsSync(bin)) throw new Error(`the vendor install script exited ${res.code}: ${(res.stderr || res.stdout).slice(-300)}`);
    }
    const res = await run(bin, ['--version'], { env, timeoutMs: 60_000 });
    const versionLine = res.stdout.trim().split('\n')[0];
    // Newer vendor installers are reported to put `grok` behind this name. That
    // program has its own driver (cursor.mjs) and its own hook contract.
    if (!/^\d{4}\.\d{2}\.\d{2}/.test(versionLine)) throw new Error(`cursor-agent reports "${versionLine}", which is not the legacy Cursor CLI`);
    return { bin, versionLine, pathPrepend: [binDir] };
  },

  // The runner needs steps to choose the cases. A vendor model reads only the
  // prompt text, so these names are never sent to it.
  toolCalls({ markerPath }) {
    return {
      file: { tool: 'Write', args: { file_path: markerPath, content: 'compat\n' } },
      shell: { tool: 'Shell', args: { command: `echo compat > "${markerPath}"` } },
    };
  },

  async installSeam({ sandbox, dashclaw, agentId, cli, run, env }) {
    const res = await run(process.execPath, [
      cli, 'install', 'cursor', '--endpoint', dashclaw.baseUrl, '--key', dashclaw.apiKey, '--agent-id', agentId, '--no-probe',
    ], { env, cwd: sandbox.work, timeoutMs: 180_000 });
    if (res.code !== 0) throw new Error(`dashclaw install cursor failed (exit ${res.code}): ${(res.stderr || res.stdout).slice(-400)}`);
  },

  // The key arrives through the environment. Nothing is written.
  configure: async () => ({ env: {} }),

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // Without --force the CLI rejects calls that need approval, and a missing
    // marker would then prove nothing. --trust is the workspace trust step.
    return run(installed.bin, ['-p', text, '--force', '--trust', '--output-format', 'json'], { env, cwd: sandbox.work, timeoutMs });
  },
};
