// cli/lib/opencode/install.js
//
// `dashclaw install opencode [--strict]`.
//
// opencode cancels a tool call only from inside: a plugin whose
// `tool.execute.before` throws. So this writes one plugin file into the user
// level plugin directory, with the Python command and hook paths filled in.
// opencode loads every file there at startup, for every project, with no trust
// step and no entry in opencode.json.
//
// --strict closes the one hole that leaves. opencode skips a plugin it cannot
// load, prints nothing, and runs ungoverned. Strict adds a deny rule for every
// tool to the global config, and the plugin removes it in memory when it loads.
// No plugin, no tools. The rule has its own key ("**"), so the operator's
// permission rules stay where they are and removing ours restores the file.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonConfig, writeJsonConfig, writeManagedFile, isDashclawManaged } from '../seams/common.js';

export const PLUGIN_FILE = 'dashclaw.ts';
export const HEARTBEAT_FILE = 'opencode-plugin.heartbeat';
export const STRICT_KEY = '**';

export const runtime = {
  id: 'opencode',
  label: 'opencode',
  defaultAgentId: 'opencode',
  requiredFiles: [
    join('adapters', 'dashclaw_pretool_opencode.py'),
    join('adapters', 'dashclaw_posttool_opencode.py'),
    join('adapters', 'opencode', PLUGIN_FILE),
  ],
};

/** opencode uses the XDG layout on every OS, Windows included. */
export function opencodeConfigDir(homeDir, env = {}) {
  return join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'opencode');
}

/** Global config files in the order opencode merges them. The last one wins. */
function globalConfigFiles(configDir) {
  return ['config.json', 'opencode.json', 'opencode.jsonc'].map((name) => join(configDir, name)).filter((path) => existsSync(path));
}

/**
 * The plugin is spawned from inside opencode, which may have been started from
 * a desktop launcher with a shorter PATH than this shell. Pin the interpreter.
 */
function absolutePython(python, spawn) {
  const result = spawn(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  const path = String(result?.stdout ?? '').trim();
  return result?.status === 0 && path ? path : python;
}

/** Fill the shim template. Values go in as JSON strings, so Windows backslashes survive. */
export function renderPlugin(template, { python, hooksDir, agentId }) {
  const values = { __DASHCLAW_PYTHON__: python, __DASHCLAW_HOOKS_DIR__: hooksDir, __DASHCLAW_AGENT_ID__: agentId };
  let text = template;
  for (const [token, value] of Object.entries(values)) {
    if (!text.includes(`"${token}"`)) throw new Error(`opencode plugin template is missing ${token}. Update the hook bundle and re-run.`);
    text = text.replace(`"${token}"`, () => JSON.stringify(String(value)));
  }
  return text;
}

function addStrictRule(configDir) {
  const files = globalConfigFiles(configDir);
  const target = files.at(-1) ?? join(configDir, 'opencode.json');
  let config;
  try {
    config = readJsonConfig(target);
  } catch (err) {
    throw new Error(`--strict must add a rule to ${target}, and that file is not plain JSON (${err.message}) `
      + 'The plugin itself is installed. Remove the comments, or run without --strict.');
  }
  // opencode reads a bare string as {"*": value}. Use that form so our key fits beside it.
  const current = typeof config.permission === 'string' ? { '*': config.permission } : (config.permission ?? {});
  const { [STRICT_KEY]: _ours, ...rules } = current;
  // Last: opencode lets the last matching rule win.
  config.permission = { ...rules, [STRICT_KEY]: 'deny' };
  writeJsonConfig(target, config);
  return target;
}

function removeStrictRule(configDir) {
  const cleaned = [];
  for (const path of globalConfigFiles(configDir)) {
    if (!readFileSync(path, 'utf8').includes(`"${STRICT_KEY}"`)) continue;
    const config = readJsonConfig(path);
    if (config.permission?.[STRICT_KEY] !== 'deny') continue;
    delete config.permission[STRICT_KEY];
    const keys = Object.keys(config.permission);
    if (keys.length === 0) delete config.permission;
    else if (keys.length === 1 && keys[0] === '*' && typeof config.permission['*'] === 'string') config.permission = config.permission['*'];
    writeJsonConfig(path, config);
    cleaned.push(path);
  }
  return cleaned;
}

export async function install(ctx, opts = {}) {
  const configDir = opencodeConfigDir(ctx.homeDir, ctx.env);
  const pluginPath = join(configDir, 'plugins', PLUGIN_FILE);
  if (existsSync(pluginPath) && !isDashclawManaged(readFileSync(pluginPath, 'utf8'))) {
    throw new Error(`${pluginPath} exists and was not written by DashClaw. Move it, then re-run the install.`);
  }
  const template = readFileSync(join(ctx.adaptersDir, 'opencode', PLUGIN_FILE), 'utf8');
  writeManagedFile(pluginPath, renderPlugin(template, {
    python: absolutePython(ctx.python, opts.spawn ?? spawnSync),
    hooksDir: ctx.hooksDir,
    agentId: ctx.agentId,
  }));
  // A heartbeat from an earlier install would vouch for a file opencode has not loaded yet.
  rmSync(join(ctx.hooksDir, HEARTBEAT_FILE), { force: true });

  const configPaths = [pluginPath];
  const notes = [];
  if (opts.strict) {
    configPaths.push(addStrictRule(configDir));
    notes.push('Strict mode is on. If the DashClaw plugin does not load, opencode has no tools. Remove it with the uninstall command, not by deleting the plugin file.');
  } else {
    notes.push(`opencode prints nothing when a plugin fails to load, and then runs without it. After a restart, ${join(ctx.hooksDir, HEARTBEAT_FILE)} appears once the plugin has loaded. Use --strict to leave opencode without tools when it has not.`);
  }
  notes.push('opencode --pure and OPENCODE_PURE=1 skip all plugins, this one included.');
  return { configPaths, notes, restart: 'Restart opencode. It loads plugins only at startup.' };
}

export async function uninstall({ homeDir, env }) {
  const configDir = opencodeConfigDir(homeDir, env);
  // The rule goes first. If it cannot be removed this throws with the plugin
  // still in place, instead of leaving opencode with no tools and no plugin.
  const configPaths = removeStrictRule(configDir);
  const pluginPath = join(configDir, 'plugins', PLUGIN_FILE);
  if (existsSync(pluginPath) && isDashclawManaged(readFileSync(pluginPath, 'utf8'))) {
    rmSync(pluginPath);
    configPaths.push(pluginPath);
  }
  return { configPaths };
}
