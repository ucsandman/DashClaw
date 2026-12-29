// scripts/agent-compat/drivers/cline.mjs
//
// Cline CLI, driven headless against the scripted model. No Cline account is
// involved: `cline auth openai-compatible` writes a local provider entry that
// points at the endpoint, and the key is a dummy.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = 'cline';
const STABLE = /^\d+\.\d+\.\d+$/;

const headlessEnv = {
  // The program under test must stay the version that was installed.
  CLINE_NO_AUTO_UPDATE: '1',
  CLINE_TELEMETRY_DISABLED: '1',
  // Feature flag lookups at the vendor are not covered by the switch above.
  IS_TEST: 'true',
  // Without it a headless run in a new folder stops before the first request.
  CLINE_TRUST_WORKSPACE: '1',
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
};

const driver = {
  id: 'cline',
  label: 'Cline',
  seam: 'adapter',
  model: { mode: 'scripted', dialect: 'openai-chat' },

  async versions({ count }) {
    return npmVersions(PACKAGE, { count, filter: (v) => STABLE.test(v) });
  },

  async install({ version, toolsDir, run }) {
    // The package's own entry script, started with this node: npm did not link
    // `cline` into node_modules/.bin when it was installed under a prefix.
    const bin = join(toolsDir, 'node_modules', 'cline', 'bin', 'cline');
    if (!existsSync(bin)) {
      const result = await run('npm', ['install', '--prefix', toolsDir, '--no-audit', '--no-fund', '--ignore-scripts', `${PACKAGE}@${version}`], { timeoutMs: 300_000 });
      if (result.code !== 0) throw new Error(`npm install ${PACKAGE}@${version} failed: ${(result.stderr || result.stdout).slice(-400)}`);
    }
    // CLINE_DIR and HOME too: asking for the version must not touch the real one.
    const home = join(toolsDir, 'cline-home');
    const probe = await run(process.execPath, [bin, '--version'], { env: { ...process.env, ...headlessEnv, HOME: home, USERPROFILE: home, CLINE_DIR: join(home, '.cline') }, timeoutMs: 120_000 });
    const versionLine = probe.stdout.trim().split('\n').pop().trim();
    if (versionLine !== version) {
      throw new Error(`expected Cline ${version}, the program reports "${versionLine || probe.stderr.trim().slice(0, 200)}"`);
    }
    return { bin, versionLine };
  },

  toolCalls({ markerPath }) {
    return {
      file: { tool: 'editor', args: { path: markerPath, new_text: 'compat\n' } },
      shell: { tool: 'run_commands', args: { commands: [`echo compat > "${markerPath}"`] } },
    };
  },

  // A headless run is in yolo mode, which asks the model again and again until
  // it calls submit_and_exit. A plain text reply does not end it.
  script({ steps }) {
    return { steps: [...steps, { tool: 'submit_and_exit', args: { summary: 'The requested step is done.', verified: true } }] };
  },

  async configure({ sandbox, modelUrl, installed, run }) {
    const env = sandbox.env(headlessEnv);
    const auth = await run(process.execPath, [installed.bin, 'auth', 'openai-compatible', '-k', 'dummy', '-m', 'mock-model', '-b', `${modelUrl}/v1`], { env, cwd: sandbox.work, timeoutMs: 60_000 });
    if (auth.code !== 0) throw new Error(`cline auth failed (exit ${auth.code}): ${(auth.stderr || auth.stdout).slice(-300)}`);
    return { env: headlessEnv };
  },

  async prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    return run(process.execPath, [installed.bin, text], { env, cwd: sandbox.work, timeoutMs });
  },
};

export default driver;
