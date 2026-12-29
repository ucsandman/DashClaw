// scripts/agent-compat/drivers/codex.mjs
//
// Codex CLI (npm @openai/codex) against the scripted model, through a custom
// model provider in config.toml. The seam is the shipped one, installed by
// `dashclaw install codex`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { npmVersions } from '../lib/harness.mjs';

const PACKAGE = '@openai/codex';
const PROVIDER = 'scripted';
// Must be a model Codex itself knows, or it drops the apply_patch tool. This one
// declares its tools directly. Newer models get a single `exec` tool instead,
// whose script calls the same tools: drivers/codex-code-mode.mjs runs those.
const MODEL = 'gpt-5.5';

// The Codex installer writes no credentials: the hooks read them from the
// environment Codex runs in. Keep them in memory per sandbox so `configure`
// can hand them to the governed runs and the control run never sees them.
const seamEnv = new WeakMap();

const configPath = (sandbox) => join(sandbox.home, '.codex', 'config.toml');

export const patchText = (markerPath) => `*** Begin Patch\n*** Add File: ${markerPath}\n+compat\n*** End Patch\n`;

/** The same program and the same installed seam, driven by another model. */
export const codexDriver = ({ id, label, model, toolCalls }) => ({
  id,
  label,
  seam: 'native',
  model: { mode: 'scripted', dialect: 'openai-responses' },

  // Codex publishes its platform binaries as versions of the same package
  // (0.180.0-linux-x64, ...). Only the plain ones are releases.
  versions: ({ count }) => npmVersions(PACKAGE, { count, filter: (v) => /^\d+\.\d+\.\d+$/.test(v) }),

  async install({ version, toolsDir, run }) {
    const bin = join(toolsDir, 'node_modules', '.bin', process.platform === 'win32' ? 'codex.cmd' : 'codex');
    if (!existsSync(bin)) {
      const res = await run('npm', ['install', '--prefix', toolsDir, '--no-fund', '--no-audit', `${PACKAGE}@${version}`], { timeoutMs: 600_000 });
      if (res.code !== 0) throw new Error(`npm install ${PACKAGE}@${version} exited ${res.code}: ${res.stderr.slice(-300)}`);
    }
    const res = await run(bin, ['--version'], { timeoutMs: 60_000 });
    if (res.code !== 0) throw new Error(`codex --version exited ${res.code}: ${(res.stderr || res.stdout).slice(-300)}`);
    return { bin, versionLine: res.stdout.trim().split('\n')[0], pathPrepend: [dirname(bin)] };
  },

  toolCalls,

  async installSeam({ sandbox, dashclaw, agentId, installed, cli, run, env }) {
    // Flags differ from the newer seams: the instance comes from the
    // environment, AGENTS.md goes to --project, and --codex-bin names the
    // binary that must trust the hooks (untrusted hooks are skipped silently).
    const seam = {
      DASHCLAW_BASE_URL: dashclaw.baseUrl,
      DASHCLAW_API_KEY: dashclaw.apiKey,
      DASHCLAW_HOOK_MODE: 'enforce',
      // The hook's own default wait is 30 seconds. Leave room for the poll,
      // the approval call and a slow CI host.
      DASHCLAW_APPROVAL_TIMEOUT: '120',
    };
    const res = await run(process.execPath, [
      cli, 'install', 'codex',
      '--agent-id', agentId,
      '--project', sandbox.work,
      '--codex-bin', installed.bin,
    ], { env: { ...env, ...seam }, cwd: sandbox.work, timeoutMs: 180_000 });
    if (res.code !== 0) throw new Error(`dashclaw install codex failed (exit ${res.code}): ${(res.stderr || res.stdout).slice(-600)}`);
    // The installer exits 0 when it could not trust the hooks. Codex would
    // then skip them without a word, so say it here.
    if (!/Hooks trusted\./.test(res.stdout)) {
      throw new Error(`dashclaw install codex did not trust its hooks: ${res.stdout.slice(-600)}`);
    }
    seamEnv.set(sandbox, seam);
  },

  async configure({ sandbox, modelUrl }) {
    const path = configPath(sandbox);
    mkdirSync(dirname(path), { recursive: true });
    const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    // The endpoint changes port on every prompt, so our table is replaced and
    // everything the installer wrote stays as it is.
    const kept = before.replace(/\n?# compat provider start[\s\S]*?# compat provider end\n?/g, '');
    writeFileSync(path, `${kept.trimEnd()}\n\n# compat provider start\n[model_providers.${PROVIDER}]\nname = "Scripted"\nbase_url = "${modelUrl}/v1"\nwire_api = "responses"\nenv_key = "SCRIPTED_MODEL_KEY"\n# compat provider end\n`);
    return {
      env: {
        SCRIPTED_MODEL_KEY: 'scripted-model-needs-no-key',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        ...(seamEnv.get(sandbox) ?? {}),
      },
    };
  },

  prompt({ sandbox, installed, env, text, timeoutMs, run }) {
    // No Codex sandbox and no Codex prompts, so only the DashClaw hook is left
    // to stop the write.
    return run(installed.bin, [
      'exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
      '-c', `model_provider="${PROVIDER}"`,
      '-m', model,
      text,
    ], { env, cwd: sandbox.work, timeoutMs });
  },
});

export default codexDriver({
  id: 'codex',
  label: 'Codex',
  model: MODEL,
  toolCalls: ({ markerPath }) => ({
    // apply_patch is a freeform tool: the model sends raw patch text in a
    // custom_tool_call item, not JSON arguments.
    file: { responses_item: { type: 'custom_tool_call', name: 'apply_patch', input: patchText(markerPath) } },
    shell: { tool: 'exec_command', args: { cmd: `echo compat > ${markerPath}` } },
  }),
});
