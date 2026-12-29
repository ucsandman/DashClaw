// scripts/agent-compat/drivers/cursor.mjs
//
// The `grok` terminal agent from npm (@xai-official/grok), the successor of the
// Cursor CLI per the vendor forum post of 2026-11-30 (seen through a search
// summary). It runs against the scripted model with no account.
//
// Not covered by this driver, so never call an npm version "latest":
//   * the 2.0.x line. It is distributed only from the vendor's own host, and
//     npm carries no 2.x version.
//   * the Cursor desktop agent, which reads ~/.cursor/hooks.json.
//   * the legacy `cursor-agent` CLI. See cursor-agent.mjs.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = '@xai-official/grok';
/** Older versions ignore failClosed on a hook, so they cannot hold when a hook crashes. */
const FLOOR = [1, 0, 71];

function atOrAboveFloor(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (parts[i] !== FLOOR[i]) return parts[i] > FLOOR[i];
  return true;
}

export default {
  id: 'cursor',
  label: 'Cursor',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'openai-chat', label: 'Grok Build CLI (the Cursor CLI successor), scripted model' },

  versions: ({ count }) => npmVersions(PACKAGE, { count, filter: atOrAboveFloor }),

  async install({ version, toolsDir, run }) {
    const exe = process.platform === 'win32' ? 'grok.exe' : 'grok';
    const bin = join(toolsDir, exe);
    if (!existsSync(bin)) {
      // --ignore-scripts: the package's install script only unpacks the binary,
      // which is done here without running code from the registry.
      const platformPackage = `${PACKAGE}-${process.platform}-${process.arch}`;
      const res = await run('npm', ['install', '--prefix', toolsDir, '--no-fund', '--no-audit', '--ignore-scripts', `${platformPackage}@${version}`], { timeoutMs: 600_000 });
      if (res.code !== 0) throw new Error(`npm install ${platformPackage}@${version} exited ${res.code}: ${res.stderr.slice(-300)}`);
      const binDir = join(toolsDir, 'node_modules', ...platformPackage.split('/'), 'bin');
      const packed = join(binDir, `${exe}.br`);
      const bytes = existsSync(packed) ? brotliDecompressSync(readFileSync(packed)) : readFileSync(join(binDir, exe));
      writeFileSync(`${bin}.partial`, bytes);
      chmodSync(`${bin}.partial`, 0o755);
      renameSync(`${bin}.partial`, bin);
    }
    // Asking for the version must not create state in the real home.
    const home = join(toolsDir, 'version-home');
    mkdirSync(home, { recursive: true });
    const res = await run(bin, ['--version'], { env: { ...process.env, HOME: home, USERPROFILE: home, GROK_HOME: join(home, '.grok') }, timeoutMs: 60_000 });
    const versionLine = res.stdout.trim().split('\n')[0];
    if (!versionLine.startsWith(`grok ${version} `)) {
      throw new Error(`expected grok ${version}, the program reports "${versionLine || res.stderr.trim().slice(0, 200)}"`);
    }
    return { bin, versionLine };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'write', args: { file_path: markerPath, content: 'compat\n' } },
      shell: { tool: 'run_terminal_command', args: { command: `echo compat > "${markerPath}"`, description: 'Write the marker file' } },
    };
  },

  async configure({ sandbox, modelUrl }) {
    // config.toml is not a file the DashClaw installer touches: hooks live in
    // their own files under .grok/hooks.
    const grokHome = join(sandbox.home, '.grok');
    mkdirSync(grokHome, { recursive: true });
    writeFileSync(join(grokHome, 'config.toml'), [
      '[models]',
      'default = "scripted"',
      '[model.scripted]',
      'model = "scripted"',
      `base_url = "${modelUrl}/v1"`,
      'api_key = "scripted-model-needs-no-key"',
      'api_backend = "chat_completions"',
      'context_window = 128000',
      '',
    ].join('\n'));
    return { env: { GROK_HOME: grokHome, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' } };
  },

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // --always-approve silences the agent's own prompts, so only the DashClaw
    // hook is left to stop the write. The exit code is 0 even when it does.
    return run(installed.bin, ['--no-auto-update', '-p', text, '--always-approve'], { env, cwd: sandbox.work, timeoutMs });
  },
};
