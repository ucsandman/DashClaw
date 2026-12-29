// cli/lib/windsurf/install.js
//
// `dashclaw install windsurf`: the enforcement seam for Devin CLI and Devin
// Desktop (the current form of Windsurf), and for older Windsurf builds.
//
// Two user level files get an entry that runs the same adapter:
//
//   ~/.config/devin/config.json        PreToolUse, PostToolUse
//   ~/.codeium/windsurf/hooks.json     pre_run_command, pre_write_code, ...
//
// Devin CLI reads both. The adapter answers the second event from the first
// one's verdict, so a call still gets one decision and one ledger row.
//
// Two traps shape the registered command:
//   - Devin lets the call run when a hook exits 1, is killed by a signal, or
//     cannot start. `fail_closed` covers some of that, but not a hook killed
//     by a signal, and the older format has no such switch. So the command
//     itself turns every non zero exit into exit 2, the one code that always
//     cancels.
//   - The default hook timeout is 60 seconds and the call runs when it expires.
//     The timeout is set above the approval wait, and `fail_closed` makes an
//     expired hook a refusal.

import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readJsonConfig, writeJsonConfig } from '../seams/common.js';

const PRE_SCRIPT = 'dashclaw_pretool_windsurf.py';
const POST_SCRIPT = 'dashclaw_posttool_windsurf.py';
const POST_TIMEOUT_SECONDS = 60;
// Reported by third parties, not by the vendor's own changelog text. Used for a
// warning only, never to refuse an install.
const FAIL_CLOSED_SINCE = [3000, 11, 205];

const LEGACY_PRE_EVENTS = ['pre_run_command', 'pre_write_code', 'pre_mcp_tool_use'];
const LEGACY_POST_EVENTS = ['post_run_command', 'post_write_code', 'post_mcp_tool_use'];

export const runtime = {
  id: 'windsurf',
  label: 'Windsurf (Devin Desktop and Devin CLI)',
  defaultAgentId: 'windsurf',
  requiredFiles: [join('adapters', PRE_SCRIPT), join('adapters', POST_SCRIPT), join('adapters', 'windsurf.seam.json')],
};

/** The user level config files, in the order they are written. */
export function configPaths({ homeDir, env = {}, platform = process.platform }) {
  let configRoot;
  if (platform === 'win32') {
    configRoot = env.APPDATA || join(homeDir, 'AppData', 'Roaming');
  } else {
    const xdg = env.XDG_CONFIG_HOME;
    configRoot = xdg && isAbsolute(xdg) ? xdg : join(homeDir, '.config');
  }
  return {
    devin: join(configRoot, 'devin', 'config.json'),
    legacy: join(homeDir, '.codeium', 'windsurf', 'hooks.json'),
  };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isOurs = (hook) => {
  const text = JSON.stringify(hook ?? '');
  return text.includes('dashclaw_pretool_windsurf') || text.includes('dashclaw_posttool_windsurf');
};

/** Turn every failure into exit 2, in the shell that will run the command. */
export function blockOnFailure(command, platform = process.platform) {
  // Windows PowerShell 5 has no `||`. A Python that cannot start leaves
  // $LASTEXITCODE unset there, which is also not equal to 0.
  return platform === 'win32'
    ? `${command}; if ($LASTEXITCODE -ne 0) { exit 2 }`
    : `${command} || exit 2`;
}

function hooksOf(config, path) {
  if (config.hooks === undefined || config.hooks === null) return {};
  if (!isObject(config.hooks)) throw new Error(`${path} has a "hooks" value that is not an object. Fix it, then re-run.`);
  for (const [event, entries] of Object.entries(config.hooks)) {
    if (!Array.isArray(entries)) throw new Error(`${path} has a "hooks.${event}" value that is not a list. Fix it, then re-run.`);
  }
  return config.hooks;
}

/** Everything in `hooks` except our own commands. Groups and events we empty are dropped. */
function withoutOurs(hooks) {
  const out = {};
  for (const [event, entries] of Object.entries(hooks)) {
    const kept = [];
    for (const entry of entries) {
      if (!isOurs(entry)) { kept.push(entry); continue; }
      if (!Array.isArray(entry?.hooks)) continue;
      const inner = entry.hooks.filter((hook) => !isOurs(hook));
      if (inner.length > 0) kept.push({ ...entry, hooks: inner });
    }
    if (kept.length > 0 || entries.length === 0) out[event] = kept;
  }
  return out;
}

const append = (hooks, event, entry) => { hooks[event] = [...(hooks[event] ?? []), entry]; };

function devinConfig(config, path, ctx, platform) {
  const hooks = withoutOurs(hooksOf(config, path));
  // The PowerShell form of the command only means anything in PowerShell.
  const shell = platform === 'win32' ? { shell: 'powershell' } : {};
  append(hooks, 'PreToolUse', {
    matcher: '',
    hooks: [{
      type: 'command',
      command: blockOnFailure(ctx.adapterCommand(PRE_SCRIPT), platform),
      ...shell,
      timeout: ctx.hookTimeoutSeconds,
      fail_closed: true,
    }],
  });
  append(hooks, 'PostToolUse', {
    matcher: '',
    hooks: [{ type: 'command', command: ctx.adapterCommand(POST_SCRIPT), ...shell, timeout: POST_TIMEOUT_SECONDS }],
  });
  return { ...config, hooks };
}

function legacyConfig(config, path, ctx, platform) {
  const hooks = withoutOurs(hooksOf(config, path));
  // Older builds read `command` on every platform. Devin CLI also has a
  // `powershell` field for Windows.
  const entry = (command) => (platform === 'win32' ? { command, powershell: command } : { command });
  const pre = blockOnFailure(ctx.adapterCommand(PRE_SCRIPT), platform);
  for (const event of LEGACY_PRE_EVENTS) append(hooks, event, { ...entry(pre), show_output: true, fail_closed: true });
  for (const event of LEGACY_POST_EVENTS) append(hooks, event, { ...entry(ctx.adapterCommand(POST_SCRIPT)), show_output: false });
  return { ...config, hooks };
}

function probeVersion(env, platform) {
  return spawnSync('devin', ['--version'], { encoding: 'utf8', timeout: 20_000, env, shell: platform === 'win32' });
}

/** The installed Devin CLI version as [major, minor, patch], or null. */
export function parseDevinVersion(text) {
  const match = /^devin (\d+)\.(\d+)\.(\d+)/m.exec(String(text ?? ''));
  return match ? match.slice(1).map(Number) : null;
}

export function isOlder(version, floor) {
  for (let i = 0; i < floor.length; i++) {
    if (version[i] !== floor[i]) return version[i] < floor[i];
  }
  return false;
}

export async function install(ctx, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const paths = configPaths({ homeDir: ctx.homeDir, env: ctx.env, platform });

  // Build both files before writing either, so a file we cannot read leaves
  // the machine as it was.
  const next = [
    [paths.devin, devinConfig(readJsonConfig(paths.devin), paths.devin, ctx, platform)],
    [paths.legacy, legacyConfig(readJsonConfig(paths.legacy), paths.legacy, ctx, platform)],
  ];
  for (const [path, value] of next) writeJsonConfig(path, value);

  const notes = [];
  const probe = (opts.versionProbe ?? probeVersion)(ctx.env, platform);
  const version = probe?.status === 0 ? parseDevinVersion(probe.stdout) : null;
  if (version && isOlder(version, FAIL_CLOSED_SINCE)) {
    notes.push(
      `Devin CLI ${version.join('.')} is on PATH. Versions before ${FAIL_CLOSED_SINCE.join('.')} are reported to ignore fail_closed, `
      + `so a hook that runs longer than ${ctx.hookTimeoutSeconds} seconds would let the call run. Update Devin CLI.`,
    );
  }
  notes.push('An older Windsurf build that still runs Cascade gets the same hook, but that combination has not been tested.');
  if (platform === 'win32') notes.push('The Windows form of the hook command has not been tested on a real install. Check the liveness probe result above.');
  return {
    configPaths: next.map(([path]) => path),
    notes,
    restart: 'Restart Devin Desktop, Windsurf and any running Devin CLI session so they load the hook.',
  };
}

export async function uninstall({ homeDir, env = {} }, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const cleaned = [];
  for (const path of Object.values(configPaths({ homeDir, env, platform }))) {
    if (!existsSync(path)) continue;
    const config = readJsonConfig(path);
    const before = hooksOf(config, path);
    if (!isOurs(before)) continue;
    const { hooks: _ours, ...rest } = config;
    const hooks = withoutOurs(before);
    const value = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
    if (Object.keys(value).length === 0 && !existsSync(`${path}.dashclaw-bak`)) {
      rmSync(path); // the installer created this file and nothing else uses it
    } else {
      writeJsonConfig(path, value);
    }
    cleaned.push(path);
  }
  return { configPaths: cleaned };
}
