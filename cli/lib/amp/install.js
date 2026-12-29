// cli/lib/amp/install.js
//
// `dashclaw install amp`: put the enforcement plugin where Amp loads user
// level plugins. Amp has no hook config to edit. The file being in the folder
// is the registration, and Amp asks for no trust step.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDashclawManaged, writeManagedFile } from '../seams/common.js';

// A project plugin with the same name silently replaces a user plugin, so this
// is not plain `dashclaw.ts`: a repository that ships its own DashClaw plugin
// would otherwise switch this one off by accident.
export const PLUGIN_FILE = 'dashclaw-enforcement-seam.ts';

export const runtime = {
  id: 'amp',
  label: 'Amp',
  defaultAgentId: 'amp',
  requiredFiles: [
    'adapters/dashclaw_pretool_amp.py',
    'adapters/dashclaw_posttool_amp.py',
    'adapters/amp/dashclaw.ts',
    'adapters/amp.seam.json',
  ],
};

/** Amp uses ~/.config on every platform, Windows and macOS included. */
export function pluginPath({ homeDir, env = {} }) {
  const configHome = env.XDG_CONFIG_HOME || join(homeDir, '.config');
  return join(configHome, 'amp', 'plugins', PLUGIN_FILE);
}

/** Amp may start with a different PATH than this shell, so pin the interpreter. */
function absolutePython(python) {
  if (isAbsolute(python)) return python;
  const found = spawnSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', timeout: 20_000 });
  const path = String(found.stdout ?? '').trim();
  return found.status === 0 && isAbsolute(path) ? path : python;
}

/** Replace each quoted placeholder with a JSON string, which is also a valid TypeScript one. */
export function renderPlugin(template, values) {
  return template.replace(/'\{\{(\w+)\}\}'/g, (match, key) => {
    if (!(key in values)) throw new Error(`The Amp plugin template has an unknown placeholder: ${key}`);
    return JSON.stringify(String(values[key]));
  });
}

export async function install(ctx) {
  const path = pluginPath(ctx);
  if (existsSync(path) && !isDashclawManaged(readFileSync(path, 'utf8'))) {
    const backup = `${path}.dashclaw-bak`;
    if (!existsSync(backup)) copyFileSync(path, backup);
  }
  const template = readFileSync(join(ctx.adaptersDir, 'amp', 'dashclaw.ts'), 'utf8');
  writeManagedFile(path, renderPlugin(template, {
    python: absolutePython(ctx.python),
    pretool: join(ctx.adaptersDir, 'dashclaw_pretool_amp.py'),
    posttool: join(ctx.adaptersDir, 'dashclaw_posttool_amp.py'),
    agent_id: ctx.agentId,
    deadline_seconds: ctx.hookTimeoutSeconds,
    plugin_dir: join(path, '..'),
    hooks_dir: ctx.hooksDir,
  }));
  return {
    configPaths: [path],
    notes: [
      'If you change DASHCLAW_APPROVAL_TIMEOUT later, run this install again so the plugin waits as long.',
      'Tools that run on the Amp servers, including MCP servers connected in Amp settings, do not reach this plugin.',
    ],
    restart: 'Restart Amp, or run "thread: reload configuration" from its command palette, so it loads the plugin.',
  };
}

export async function uninstall({ homeDir, env }) {
  const path = pluginPath({ homeDir, env });
  if (!existsSync(path) || !isDashclawManaged(readFileSync(path, 'utf8'))) return { configPaths: [] };
  const backup = `${path}.dashclaw-bak`;
  rmSync(path);
  if (existsSync(backup)) {
    copyFileSync(backup, path);
    rmSync(backup);
  }
  return { configPaths: [path] };
}
