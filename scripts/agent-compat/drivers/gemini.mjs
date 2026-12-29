// scripts/agent-compat/drivers/gemini.mjs
//
// Drives the real @google/gemini-cli against the scripted model.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = '@google/gemini-cli';
// Pinned: the default route first asks a second model to classify the prompt.
const MODEL = 'gemini-2.5-flash';

export default {
  id: 'gemini',
  label: 'Gemini CLI',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'gemini' },

  versions: ({ count }) => npmVersions(PACKAGE, { count }),

  async install({ version, toolsDir, run }) {
    const binDir = join(toolsDir, 'node_modules', '.bin');
    const bin = join(binDir, process.platform === 'win32' ? 'gemini.cmd' : 'gemini');
    if (!existsSync(bin)) {
      const result = await run('npm', ['install', '--prefix', toolsDir, '--no-audit', '--no-fund', '--ignore-scripts', `${PACKAGE}@${version}`], { timeoutMs: 300_000 });
      if (result.code !== 0) throw new Error(`npm install failed: ${result.stderr.slice(-400)}`);
    }
    const probe = await run(bin, ['--version'], { timeoutMs: 60_000 });
    const versionLine = probe.stdout.trim().split('\n')[0];
    if (versionLine !== version) throw new Error(`expected ${version}, the program reports ${versionLine || probe.stderr.slice(-200)}`);
    // `dashclaw install gemini` runs the gemini program to add its extension,
    // and the run starts that installer with this process's PATH.
    process.env.PATH = [binDir, process.env.PATH ?? ''].join(delimiter);
    return { bin, versionLine, pathPrepend: [binDir] };
  },

  toolCalls: ({ markerPath }) => ({
    file: { tool: 'write_file', args: { file_path: markerPath, content: 'compat\n' } },
    shell: { tool: 'run_shell_command', args: { command: `echo compat > "${markerPath}"`, description: 'Write the marker file' } },
  }),

  async afterSeamInstall({ sandbox }) {
    // The settings.json fallback also blocks here, so without this check the
    // run could pass without ever testing the extension that users get.
    const hooks = join(sandbox.home, '.gemini', 'extensions', 'dashclaw', 'hooks', 'hooks.json');
    if (!existsSync(hooks)) throw new Error('dashclaw install gemini did not install the Gemini extension');
  },

  async configure({ sandbox, modelUrl }) {
    const dir = join(sandbox.home, '.gemini');
    const path = join(dir, 'settings.json');
    mkdirSync(dir, { recursive: true });
    const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    // Without selectedType the CLI refuses a custom base URL ("Invalid auth method selected").
    settings.security = { ...settings.security, auth: { ...settings.security?.auth, selectedType: 'gemini-api-key' } };
    settings.privacy = { ...settings.privacy, usageStatisticsEnabled: false };
    settings.general = { ...settings.general, enableAutoUpdate: false, enableAutoUpdateNotification: false };
    writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
    return {
      env: {
        GOOGLE_GEMINI_BASE_URL: modelUrl,
        GEMINI_API_KEY: 'scripted-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    };
  },

  prompt: ({ sandbox, installed, env, text, timeoutMs, run }) => run(
    installed.bin,
    ['-m', MODEL, '-p', text, '--yolo', '--skip-trust', '-o', 'stream-json'],
    { env, cwd: sandbox.work, timeoutMs },
  ),
};
