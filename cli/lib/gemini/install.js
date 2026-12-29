// cli/lib/gemini/install.js
//
// `dashclaw install gemini`: wire the seam into Gemini CLI.
//
// The hook ships as a Gemini EXTENSION, not as a settings.json entry. Gemini
// drops every settings.json hook, user level ones included, in a folder the
// user marked "Don't trust", and the session goes on without them. Extension
// hooks still run there. Gemini refuses an extension it did not install itself
// (it keeps an integrity record), so this runs `gemini extensions install`.
//
// When the gemini program cannot be found or refuses the extension, the hook
// goes into ~/.gemini/settings.json instead and a note says what that misses.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  fitApprovalWindow,
  isDashclawManaged,
  readJsonConfig,
  seamHooksDir,
  updateJsonConfig,
  writeManagedFile,
} from '../seams/common.js';

export const runtime = {
  id: 'gemini',
  label: 'Gemini CLI',
  defaultAgentId: 'gemini',
  requiredFiles: [
    'adapters/dashclaw_pretool_gemini.py',
    'adapters/dashclaw_posttool_gemini.py',
    'adapters/gemini/gemini-extension.json',
    'adapters/gemini/hooks/hooks.json',
  ],
};

export const EXTENSION_NAME = 'dashclaw';
const HOOK_NAMES = ['dashclaw-pretool', 'dashclaw-posttool'];
const EVENTS = ['BeforeTool', 'AfterTool'];

// Gemini timeouts are MILLISECONDS and a hook that runs out of time lets the
// call run. The adapter ends every wait itself, so the runtime's timer is only
// a backstop: an hour at least, which also covers an approval window raised by
// hand in the hook .env later.
const MIN_TIMEOUT_MS = 3_600_000;
// Above 2147483647 the timer overflows and fires at once, which also lets the
// call run. Stay far below it.
const MAX_HOOK_SECONDS = 1_000_000;
const POSTTOOL_TIMEOUT_MS = 60_000;
const FAILED = 'DashClaw hook could not run. The tool call was cancelled.';

/** `<home>/.gemini`. GEMINI_CLI_HOME replaces the home directory, as in the program. */
export function geminiDir(homeDir, env = {}) {
  return join(env.GEMINI_CLI_HOME || homeDir, '.gemini');
}

/**
 * Turn "the hook program could not start or crashed" into a deny. Gemini blocks
 * on exit 2 only when there is text to show, so the text is part of the wrapper.
 *
 * Gemini runs hooks with `bash -c` on Linux and macOS and with PowerShell on
 * Windows, where 5.1 has no `||`. When python is missing there, $LASTEXITCODE
 * stays $null, which is also not 0. The space before `;` keeps it out of the
 * --agent-id value, which the liveness probe rewrites.
 */
export function failClosed(command, platform = process.platform) {
  return platform === 'win32'
    ? `${command} ; if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('${FAILED}'); exit 2 }`
    : `${command} || { echo '${FAILED}' >&2; exit 2; }`;
}

/** The hooks object, from the template in the installed hook bundle. */
export function buildHooks(ctx, platform = process.platform) {
  const { hookTimeoutSeconds } = fitApprovalWindow(ctx, MAX_HOOK_SECONDS);
  const values = {
    '{{pretool_command}}': failClosed(ctx.adapterCommand('dashclaw_pretool_gemini.py'), platform),
    '{{posttool_command}}': ctx.adapterCommand('dashclaw_posttool_gemini.py'),
    '{{pretool_timeout_ms}}': Math.max(MIN_TIMEOUT_MS, (hookTimeoutSeconds + 60) * 1000),
    '{{posttool_timeout_ms}}': POSTTOOL_TIMEOUT_MS,
  };
  const template = readFileSync(join(ctx.adaptersDir, 'gemini', 'hooks', 'hooks.json'), 'utf8');
  return JSON.parse(template, (_key, value) => values[value] ?? value).hooks;
}

/**
 * Run the gemini program. Trust is granted through the environment for this one
 * process: without it `--consent` would add the working directory to the
 * user's trusted folders for good.
 */
function runGemini({ homeDir, env, cwd, spawn = spawnSync }, args) {
  const windows = process.platform === 'win32'; // gemini is a .cmd there, which needs a shell
  const result = spawn('gemini', windows ? args.map((a) => `"${a}"`) : args, {
    cwd,
    shell: windows,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    env: { ...env, HOME: homeDir, USERPROFILE: homeDir, GEMINI_CLI_TRUST_WORKSPACE: 'true' },
  });
  return {
    ok: !result.error && result.status === 0,
    detail: String(result.error?.message || result.stderr || result.stdout || '').trim().split('\n').pop().slice(0, 300),
  };
}

function withoutManagedHooks(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings;
  for (const event of EVENTS) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    // An operator may have added their own hook to our group: drop single hooks, not groups.
    const kept = groups
      .map((group) => (Array.isArray(group?.hooks) && group.hooks.some(isDashclawManaged)
        ? { ...group, hooks: group.hooks.filter((hook) => !isDashclawManaged(hook)) }
        : group))
      .filter((group, i) => group === groups[i] || group.hooks.length > 0);
    if (kept.length > 0) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

function hasManagedHooks(settings) {
  return EVENTS.some((event) => Array.isArray(settings.hooks?.[event]) && settings.hooks[event].some(isDashclawManaged));
}

export async function install(ctx, opts = {}) {
  const base = geminiDir(ctx.homeDir, ctx.env);
  const settingsPath = join(base, 'settings.json');
  // Read first: a settings file we cannot parse stops the install before anything changes.
  const settings = readJsonConfig(settingsPath);
  if (settings.hooksConfig?.enabled === false) {
    throw new Error(`Hooks are switched off in ${settingsPath} (hooksConfig.enabled is false), so Gemini CLI would run no DashClaw hook. Remove that setting, then re-run the install.`);
  }

  const hooks = buildHooks(ctx);
  const staging = join(ctx.hooksDir, 'gemini-extension');
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeManagedFile(
    join(staging, 'gemini-extension.json'),
    readFileSync(join(ctx.adaptersDir, 'gemini', 'gemini-extension.json'), 'utf8'),
  );
  writeManagedFile(join(staging, 'hooks', 'hooks.json'), `${JSON.stringify({ hooks }, null, 2)}\n`);

  const extensionDir = join(base, 'extensions', EXTENSION_NAME);
  const extensionHooks = join(extensionDir, 'hooks', 'hooks.json');
  const ours = () => existsSync(extensionHooks) && isDashclawManaged(readFileSync(extensionHooks, 'utf8'));
  // Compared by content, so a stale copy (old agent id, old path) never counts as installed.
  const wiredNow = () => ours() && JSON.stringify(readJsonConfig(extensionHooks).hooks) === JSON.stringify(hooks);
  const target = { homeDir: ctx.homeDir, env: ctx.env, cwd: staging, spawn: opts.geminiSpawn };
  const program = runGemini(target, ['--version']);
  let detail = program.detail;
  if (program.ok) {
    // Gemini refuses to install over an existing extension of the same name.
    if (ours()) runGemini(target, ['extensions', 'uninstall', EXTENSION_NAME]);
    detail = runGemini(target, ['extensions', 'install', staging, '--consent']).detail;
  }
  const wired = wiredNow();
  // A stale copy beside the settings.json hook would ask DashClaw twice per call.
  if (!wired && ours()) rmSync(extensionDir, { recursive: true, force: true });

  const disabled = settings.hooksConfig?.disabled;
  const switchedOff = Array.isArray(disabled) && disabled.some((name) => HOOK_NAMES.includes(name));
  if (!wired || switchedOff || hasManagedHooks(settings)) {
    updateJsonConfig(settingsPath, (config) => {
      withoutManagedHooks(config);
      if (switchedOff) config.hooksConfig.disabled = disabled.filter((name) => !HOOK_NAMES.includes(name));
      if (!wired) {
        config.hooks ??= {};
        for (const event of EVENTS) config.hooks[event] = [...(config.hooks[event] ?? []), ...hooks[event]];
      }
    });
  }

  const notes = [
    'A project you trust can switch hooks off in its own .gemini/settings.json (hooksConfig). Gemini CLI allows that.',
    'Editor sessions that start Gemini with --acp run no tool hooks, so they are not governed.',
  ];
  if (!wired) {
    notes.unshift(
      (program.ok
        ? `Gemini CLI did not accept the DashClaw extension (${detail || 'no reason given'}). `
        : 'The gemini program was not found on PATH. ')
      + `The hook was added to ${settingsPath} instead. Gemini ignores it in folders you marked as not trusted. `
      + 'Fix that by re-running dashclaw install gemini once `gemini --version` works in this terminal.',
    );
  }
  return {
    configPaths: [wired ? extensionHooks : settingsPath],
    notes,
    restart: 'Restart Gemini CLI so it loads the hook.',
  };
}

export async function uninstall({ homeDir, env = {}, logger = console }, opts = {}) {
  const base = geminiDir(homeDir, env);
  const configPaths = [];
  const extensionDir = join(base, 'extensions', EXTENSION_NAME);
  // Another extension could carry the same name. Only ours is removed.
  const extensionHooks = join(extensionDir, 'hooks', 'hooks.json');
  if (existsSync(extensionHooks) && isDashclawManaged(readFileSync(extensionHooks, 'utf8'))) {
    const cwd = existsSync(seamHooksDir(homeDir, runtime.id)) ? seamHooksDir(homeDir, runtime.id) : homeDir;
    const removed = runGemini({ homeDir, env, cwd, spawn: opts.geminiSpawn }, ['extensions', 'uninstall', EXTENSION_NAME]);
    if (!removed.ok || existsSync(extensionDir)) {
      // The hook scripts are deleted next. A hook left behind would then deny
      // every call, so take the files out directly.
      rmSync(extensionDir, { recursive: true, force: true });
      logger.log('  The gemini program did not remove the extension, so its files were deleted.');
    }
    configPaths.push(extensionDir);
  }
  const settingsPath = join(base, 'settings.json');
  if (existsSync(settingsPath) && hasManagedHooks(readJsonConfig(settingsPath))) {
    updateJsonConfig(settingsPath, withoutManagedHooks);
    configPaths.push(settingsPath);
  }
  return { configPaths };
}
