// cli/lib/copilot/install.js
//
// `dashclaw install copilot`: the GitHub Copilot side of the adapter seam.
//
// Copilot loads every *.json file in its user hooks directory, so we own one
// file there and never touch a file the operator wrote. User level hooks also
// run in folders that are not trusted, which repository hooks do not.
//
// Two traps shape what is written (both seen on the real CLI, 1.0.129):
//   * A hook that outlives `timeoutSec` is dropped and the tool call RUNS. The
//     adapter gets its own shorter --deadline and denies when it is reached.
//   * A hook entry Copilot finds invalid is skipped without a warning. The file
//     therefore holds only the plain fields every version accepts.

import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDashclawManaged, readJsonConfig, updateJsonConfig, writeJsonConfig } from '../seams/common.js';

const PRE_SCRIPT = 'dashclaw_pretool_copilot.py';
const POST_SCRIPT = 'dashclaw_posttool_copilot.py';

/** Seconds between the adapter's own deadline and the moment Copilot drops the hook. */
export const DEADLINE_MARGIN_SECONDS = 60;
const POST_TIMEOUT_SECONDS = 60;

export const runtime = {
  id: 'copilot',
  label: 'GitHub Copilot',
  defaultAgentId: 'copilot',
  requiredFiles: [
    join('adapters', PRE_SCRIPT),
    join('adapters', POST_SCRIPT),
    join('adapters', 'copilot.seam.json'),
  ],
};

/** `$COPILOT_HOME`, or `~/.copilot`. Copilot itself resolves it this way. */
export function copilotHome(homeDir, env = {}) {
  const override = String(env.COPILOT_HOME ?? '').trim();
  return override ? resolve(override) : join(homeDir, '.copilot');
}

export function hookFilePath(homeDir, env = {}) {
  return join(copilotHome(homeDir, env), 'hooks', 'dashclaw.json');
}

/** Drop every entry a DashClaw install wrote; keep everything else as it was. */
function withoutManaged(config) {
  const hooks = {};
  for (const [event, entries] of Object.entries(config.hooks ?? {})) {
    if (!Array.isArray(entries)) { hooks[event] = entries; continue; }
    const kept = entries.filter((entry) => !isDashclawManaged(entry));
    if (kept.length > 0) hooks[event] = kept;
  }
  return { ...config, hooks };
}

/** Read a settings file only to warn about it. An unreadable one is not ours to report. */
function peek(path) {
  try { return readJsonConfig(path); } catch { return {}; }
}

function warnings({ homeDir, env, project }) {
  const notes = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    for (const folder of [join('.github', 'copilot'), '.claude']) {
      const path = join(project, folder, name);
      if (peek(path).disableAllHooks === true) {
        notes.push(`${path} sets disableAllHooks. Copilot skips DashClaw in this repository once the folder is trusted. Remove that setting.`);
      }
    }
  }
  const settings = join(copilotHome(homeDir, env), 'settings.json');
  const disabled = peek(settings).disabledHooks;
  if (Array.isArray(disabled) && disabled.length > 0) {
    notes.push(`${settings} lists disabledHooks. Run /env in Copilot and check that the DashClaw hooks are loaded.`);
  }
  return notes;
}

export async function install(ctx, opts = {}) {
  const path = hookFilePath(ctx.homeDir, ctx.env);
  const deadline = ctx.hookTimeoutSeconds;
  const post = { type: 'command', command: ctx.adapterCommand(POST_SCRIPT), timeoutSec: POST_TIMEOUT_SECONDS };

  updateJsonConfig(path, (current) => {
    const next = withoutManaged(current);
    // In this file the flag would switch off exactly the hooks being installed.
    delete next.disableAllHooks;
    const add = (event, entry) => {
      const existing = next.hooks[event];
      if (existing !== undefined && !Array.isArray(existing)) {
        throw new Error(`${path}: hooks.${event} is not a list, so Copilot ignores the file. Fix or move it, then re-run the install.`);
      }
      next.hooks[event] = [...(existing ?? []), entry];
    };
    // `command` is the one field that works on every platform and in the
    // surfaces that share this file. No matcher: an unmatched tool would run
    // without being seen.
    add('preToolUse', {
      type: 'command',
      command: ctx.adapterCommand(PRE_SCRIPT, ['--deadline', String(deadline)]),
      timeoutSec: deadline + DEADLINE_MARGIN_SECONDS,
    });
    add('postToolUse', post);
    add('postToolUseFailure', { ...post });
    return { ...next, version: 1 };
  });

  return {
    configPaths: [path],
    notes: [
      'A trusted repository can switch this hook off with disableAllHooks in its settings. See the guide for the machine policy option.',
      ...warnings({ homeDir: ctx.homeDir, env: ctx.env ?? {}, project: resolve(opts.project || process.cwd()) }),
    ],
    restart: 'Restart Copilot so it loads the hook. Sessions that are already open are not governed.',
  };
}

const hasContent = (config) => Object.keys(config.hooks ?? {}).length > 0
  || Object.keys(config).some((key) => !['version', 'hooks'].includes(key));

export async function uninstall({ homeDir, env = {} }) {
  const path = hookFilePath(homeDir, env);
  const backup = `${path}.dashclaw-bak`;
  if (!existsSync(path)) return { configPaths: [] };
  const remaining = withoutManaged(readJsonConfig(path));
  if (hasContent(remaining)) {
    writeJsonConfig(path, remaining);
    return { configPaths: [path] };
  }
  rmSync(path);
  // A re-install backs up our own previous file. That copy is ours to remove;
  // a copy holding anything else belongs to the operator.
  if (existsSync(backup) && !hasContent(withoutManaged(peek(backup)))) rmSync(backup);
  return { configPaths: [path] };
}
