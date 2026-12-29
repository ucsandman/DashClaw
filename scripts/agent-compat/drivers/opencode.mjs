// scripts/agent-compat/drivers/opencode.mjs
//
// Drives the real opencode CLI (npm opencode-ai) against the scripted model.

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const configDir = (sandbox) => join(sandbox.home, '.config', 'opencode');

async function npmInstall(run, dir, spec) {
  mkdirSync(dir, { recursive: true });
  // Without a package.json here npm walks up and installs into a parent directory.
  if (!existsSync(join(dir, 'package.json'))) writeFileSync(join(dir, 'package.json'), '{}\n');
  const result = await run('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', spec], { cwd: dir, timeoutMs: 300_000 });
  if (result.code !== 0) throw new Error(`npm install ${spec} failed: ${result.stderr.slice(-400)}`);
}

const driver = {
  id: 'opencode',
  label: 'opencode',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  versions({ count }) {
    return npmVersions('opencode-ai', { count, filter: (v) => /^\d+\.\d+\.\d+$/.test(v) });
  },

  async install({ version, toolsDir, run }) {
    const bin = join(toolsDir, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'); // this name on every OS
    let probe = existsSync(bin) ? await run(bin, ['--version'], { timeoutMs: 60_000 }) : null;
    if (probe?.code !== 0) {
      await npmInstall(run, toolsDir, `opencode-ai@${version}`);
      // The package's own postinstall puts the platform binary in place.
      const post = await run(process.execPath, [join(toolsDir, 'node_modules', 'opencode-ai', 'postinstall.mjs')], { cwd: toolsDir, timeoutMs: 180_000 });
      if (post.code !== 0) throw new Error(`opencode postinstall failed: ${post.stderr.slice(-400)}`);
      probe = await run(bin, ['--version'], { timeoutMs: 60_000 });
    }
    const versionLine = probe.stdout.trim().split('\n')[0];
    if (versionLine !== version) throw new Error(`expected opencode ${version}, got "${versionLine}"`);
    // opencode installs this package into its config directory on first start
    // and waits for it. Seeding it keeps a fresh home off the registry.
    const pluginDeps = join(toolsDir, 'plugin-deps');
    if (!existsSync(join(pluginDeps, 'node_modules', '@opencode-ai', 'plugin'))) {
      await npmInstall(run, pluginDeps, `@opencode-ai/plugin@${version}`);
    }
    return { bin, versionLine, pluginDeps };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'write', args: { filePath: markerPath, content: 'compat\n' } },
      shell: { tool: 'bash', args: { command: `echo compat > "${markerPath}"` } },
    };
  },

  async configure({ sandbox, modelUrl, installed }) {
    const dir = configDir(sandbox);
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, 'node_modules'))) cpSync(installed.pluginDeps, dir, { recursive: true });
    const path = join(dir, 'opencode.json');
    const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    config.autoupdate = false;
    config.provider = {
      ...config.provider,
      compat: {
        npm: '@ai-sdk/openai-compatible',
        name: 'compat',
        options: { baseURL: `${modelUrl}/v1`, apiKey: 'unused' },
        models: { scripted: { name: 'scripted' } },
      },
    };
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
    return {
      env: {
        // opencode takes its project directory from PWD, not from the process cwd.
        PWD: sandbox.work,
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    };
  },

  // --auto approves opencode's own prompts. Without it `run` rejects them, and
  // a missing file would be opencode's doing. run() closes stdin, which
  // `opencode run` otherwise waits for.
  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    return run(installed.bin, ['run', '-m', 'compat/scripted', '--auto', text], { cwd: sandbox.work, env, timeoutMs });
  },
};

export default driver;
