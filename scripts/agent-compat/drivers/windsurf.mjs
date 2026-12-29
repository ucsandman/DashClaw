// scripts/agent-compat/drivers/windsurf.mjs
//
// Drives Devin CLI (npm package `devin`). It is the agent program behind Devin
// Desktop, the current form of Windsurf, and the part of that product that runs
// without a window. A row from this driver says nothing about the desktop app
// having been started.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';
import { startModel } from './windsurf/model.mjs';

const quote = (path) => `'${path.replaceAll("'", "'\\''")}'`;

const driver = {
  id: 'windsurf',
  label: 'Windsurf (Devin CLI, the agent in Devin Desktop)',
  seam: 'adapter',
  // vendorEnv names the secret a run against the vendor's own model would
  // need: the text of ~/.local/share/devin/credentials.toml after a login.
  // This driver never reads it.
  model: { mode: 'driver', label: 'real program, scripted model stand in', vendorEnv: 'DEVIN_CREDENTIALS_TOML' },

  startModel,

  // The package also publishes one version per platform, such as
  // 3000.18.13-linux-x64. Those are the binaries, not releases.
  versions: ({ count }) => npmVersions('devin', { count, filter: (v) => /^\d+\.\d+\.\d+$/.test(v) }),

  async install({ version, toolsDir, run }) {
    const binDir = join(toolsDir, 'node_modules', '.bin');
    const bin = join(binDir, process.platform === 'win32' ? 'devin.cmd' : 'devin');
    if (!existsSync(bin)) {
      const result = await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', toolsDir, `devin@${version}`], { cwd: toolsDir, timeoutMs: 600_000 });
      if (result.code !== 0) throw new Error(`npm install devin@${version} exited ${result.code}: ${result.stderr.slice(-300)}`);
    }
    const home = join(toolsDir, 'home');
    mkdirSync(home, { recursive: true });
    const probe = await run(bin, ['--version'], { env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home }, cwd: toolsDir, timeoutMs: 60_000 });
    const versionLine = probe.stdout.trim().split('\n')[0];
    if (!versionLine.startsWith(`devin ${version} `)) throw new Error(`expected devin ${version}, got "${versionLine}"`);
    return { bin, versionLine, pathPrepend: [binDir] };
  },

  toolCalls: ({ markerPath }) => ({
    file: { tool: 'write', args: { file_path: markerPath, content: 'compat\n' } },
    shell: { tool: 'exec', args: { command: `echo compat > ${quote(markerPath)}`, shell_id: 'main' } },
  }),

  async configure({ sandbox, modelUrl }) {
    const credentials = join(sandbox.home, '.local', 'share', 'devin', 'credentials.toml');
    mkdirSync(dirname(credentials), { recursive: true });
    writeFileSync(credentials, [
      'windsurf_api_key = "scripted-model-no-account"',
      `api_server_url = "${modelUrl}"`,
      `devin_api_url = "${modelUrl}"`,
      '',
    ].join('\n'), { mode: 0o600 });

    // The installer owns the hooks in this file, so only add to it.
    const config = join(sandbox.home, '.config', 'devin', 'config.json');
    const current = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')) : {};
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, `${JSON.stringify({ ...current, auto_update: false }, null, 2)}\n`);
    return { env: { NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } };
  },

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // Nothing the host has set for this program may reach the case.
    const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(DEVIN_|WINDSURF_|CODEIUM_)/.test(key)));
    // `dangerous` approves the program's own prompts. In `normal` mode it
    // refuses the write by itself, and the file would be absent for a reason
    // that has nothing to do with the hook.
    return run(installed.bin, [
      '--process-model', 'in-process', '--permission-mode', 'dangerous', '--respect-workspace-trust', 'false', '-p', text,
    ], { env: clean, cwd: sandbox.work, timeoutMs });
  },
};

export default driver;
