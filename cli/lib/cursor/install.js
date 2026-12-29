// cli/lib/cursor/install.js
//
// `dashclaw install cursor`: the Cursor side of the adapter seam.
//
// Two programs, two hook files, one adapter:
//   ~/.cursor/hooks.json          Cursor (desktop agent, legacy cursor-agent CLI)
//   ~/.grok/hooks/dashclaw.json   the `grok` terminal agent that succeeds the CLI
// Both are always written. `grok` does not run the entries of ~/.cursor/hooks.json
// by default, so a Cursor only install would stop protecting an operator on the
// day they move to it.
//
// Traps that shape what is written (all seen on the shipped hook code):
//   * Cursor ignores the WHOLE hooks.json, and lets every call run, when
//     `version` is missing, when one event name is unknown, or when `//`
//     appears anywhere, even inside a string. So no URL is ever written there.
//   * Both let the call run when a hook fails or times out, unless the entry
//     says failClosed. `grok` gives a hook 5 seconds unless told otherwise.
//   * A matcher leaves tools out (`monitor` in `grok` runs shell commands), so
//     no entry has one.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDashclawManaged, readJsonConfig, seamHooksDir, writeJsonConfig, writeManagedFile } from '../seams/common.js';

const PRE_SCRIPT = 'dashclaw_pretool_cursor.py';
const POST_SCRIPT = 'dashclaw_posttool_cursor.py';
/** The runtime waits this much longer than the adapter's own watchdog. */
const TIMEOUT_MARGIN_SECONDS = 30;
const POST_TIMEOUT_SECONDS = 60;

/** First `grok` that honors failClosed. Older ones ignore it without a word. */
export const GROK_FLOOR = '1.0.71';
/** First Cursor with preToolUse, the only event that can cancel a file edit. */
export const CURSOR_FLOOR = '2.4.0';

const CURSOR_EVENTS = new Set([
  'beforeShellExecution', 'beforeMCPExecution', 'afterShellExecution', 'afterMCPExecution',
  'beforeReadFile', 'afterFileEdit', 'beforeTabFileRead', 'afterTabFileEdit', 'stop',
  'beforeSubmitPrompt', 'afterAgentResponse', 'afterAgentThought', 'sessionStart', 'sessionEnd',
  'preCompact', 'subagentStart', 'subagentStop', 'preToolUse', 'postToolUse', 'postToolUseFailure',
  'workspaceOpen',
]);

export const runtime = {
  id: 'cursor',
  label: 'Cursor',
  defaultAgentId: 'cursor',
  requiredFiles: [
    join('adapters', PRE_SCRIPT),
    join('adapters', POST_SCRIPT),
    join('adapters', 'cursor.seam.json'),
  ],
};

export const cursorHooksPath = (root) => join(root, '.cursor', 'hooks.json');

/** `$GROK_HOME/hooks/dashclaw.json`, or `~/.grok/hooks/dashclaw.json`. */
export function grokHooksPath(homeDir, env = {}) {
  const override = String(env.GROK_HOME ?? '').trim();
  return join(override ? resolve(override) : join(homeDir, '.grok'), 'hooks', 'dashclaw.json');
}

// ---------------------------------------------------------------- merging --

/** Drop what a DashClaw install wrote. A matcher group is ours only through its inner hooks. */
function keepForeign(entries) {
  return entries.flatMap((entry) => {
    if (Array.isArray(entry?.hooks)) {
      const inner = entry.hooks.filter((hook) => !isDashclawManaged(hook));
      return inner.length === entry.hooks.length ? [entry] : inner.length > 0 ? [{ ...entry, hooks: inner }] : [];
    }
    return isDashclawManaged(entry) ? [] : [entry];
  });
}

function withoutManaged(config, path) {
  const hooks = {};
  const existing = config.hooks ?? {};
  if (typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error(`${path}: "hooks" is not an object. Fix or move the file, then re-run the install.`);
  }
  for (const [event, entries] of Object.entries(existing)) {
    if (!Array.isArray(entries)) {
      throw new Error(`${path}: hooks.${event} is not a list. Fix or move the file, then re-run the install.`);
    }
    const kept = keepForeign(entries);
    if (kept.length > 0 || entries.length === 0) hooks[event] = kept;
  }
  return { ...config, hooks };
}

function withEntries(config, additions) {
  const hooks = { ...config.hooks };
  for (const [event, entry] of Object.entries(additions)) hooks[event] = [...(hooks[event] ?? []), entry];
  return { ...config, hooks };
}

/** What would make Cursor drop this whole file. Checked on the text it will read. */
function assertCursorReadable(config, path) {
  const text = JSON.stringify(config);
  if (text.includes('//') || /\/\*[\s\S]*?\*\//.test(text)) {
    throw new Error(
      `${path} holds "//" or a comment sequence inside a value. Cursor strips it as a comment, cannot read the file, `
      + 'and then runs every tool call without any hook. Move that value (a URL, for example) into a script or an env file, then re-run the install.',
    );
  }
}

export function buildCursorConfig(current, path, { pre, post, timeout }) {
  const base = withoutManaged(current, path);
  if (base.version !== undefined && !Number.isInteger(base.version)) {
    throw new Error(`${path}: "version" is not a whole number, so Cursor ignores the file. Fix it, then re-run the install.`);
  }
  // preToolUse alone. It already sees shell, write, edit, delete and MCP calls;
  // adding beforeShellExecution would ask twice for every command.
  const next = withEntries({ version: 1, ...base }, {
    preToolUse: { command: pre, timeout, failClosed: true },
    postToolUse: { command: post, timeout: POST_TIMEOUT_SECONDS },
    postToolUseFailure: { command: post, timeout: POST_TIMEOUT_SECONDS },
  });
  assertCursorReadable(next, path);
  return next;
}

export function buildGrokConfig(current, path, { pre, post, timeout }) {
  const postGroup = () => ({ hooks: [{ type: 'command', command: post, timeout: POST_TIMEOUT_SECONDS }] });
  return withEntries(withoutManaged(current, path), {
    PreToolUse: { hooks: [{ type: 'command', command: pre, timeout, failClosed: true }] },
    PostToolUse: postGroup(),
    PostToolUseFailure: postGroup(),
  });
}

// --------------------------------------------------------------- versions --

/** First line of `<bin> --version`, or null when it is not on PATH. */
export function readVersionLine(bin, env, spawn = spawnSync) {
  const result = spawn(bin, ['--version'], { encoding: 'utf8', timeout: 15_000, env, shell: process.platform === 'win32' });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout || '').trim().split(/\r?\n/)[0] || null;
}

const below = (version, floor) => {
  const [a, b] = [version, floor].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
};

/**
 * Warnings for the programs on PATH. The version text decides which product it
 * is, never the binary name: newer installers reportedly put `grok` behind the
 * `cursor-agent` command.
 */
export function versionNotes(readLine) {
  const notes = [];
  for (const bin of ['grok', 'cursor-agent', 'cursor']) {
    const line = readLine(bin);
    if (!line) continue;
    const grok = line.match(/^grok (\d+\.\d+\.\d+)/);
    if (grok) {
      if (below(grok[1], GROK_FLOOR)) {
        notes.push(`WARNING: \`${bin}\` is grok ${grok[1]}. Versions before ${GROK_FLOOR} ignore failClosed, so a hook that crashes or times out lets the call run. Update it.`);
      } else if (!below(grok[1], '2.0.0')) {
        notes.push(`\`${bin}\` is grok ${grok[1]}. The 2.x line was never run against this seam. Try one forbidden write before you rely on it.`);
      }
    } else if (/^\d{4}\.\d{2}\.\d{2}/.test(line)) {
      notes.push(`\`${bin}\` is the legacy Cursor CLI (${line}). No source confirms from which version its hooks cancel a file write. Try one forbidden write before you rely on it.`);
    } else if (bin === 'cursor' && /^\d+\.\d+/.test(line)) {
      const version = line.match(/^\d+(\.\d+){1,2}/)[0];
      if (below(version, CURSOR_FLOOR)) {
        notes.push(`WARNING: Cursor ${version} has no preToolUse hook, so file edits CANNOT be blocked. Update to ${CURSOR_FLOOR} or newer.`);
      }
    } else {
      notes.push(`\`${bin} --version\` printed "${line.slice(0, 80)}", which is not a version this installer knows.`);
    }
  }
  return notes;
}

// ---------------------------------------------------------------- install --

/**
 * A project file travels to other machines, so it must not name this home
 * directory. Windows has no spelling that cmd.exe and PowerShell share.
 */
const PORTABLE = process.platform !== 'win32';
const portable = (command, homeDir) => (PORTABLE ? command.split(`"${homeDir}/`).join('"$HOME/') : command);

export async function install(ctx, opts = {}) {
  const timeout = ctx.hookTimeoutSeconds + TIMEOUT_MARGIN_SECONDS;
  // --registration lets the adapter tell two entries that fire for one call
  // from one entry that fires for two calls.
  const commands = (registration, python) => ({
    pre: ctx.adapterCommand(PRE_SCRIPT, ['--registration', registration], python),
    post: ctx.adapterCommand(POST_SCRIPT, [], python),
    timeout,
  });
  const notes = [];
  let projects = null;
  const userPath = cursorHooksPath(ctx.homeDir);
  const plan = [
    [userPath, buildCursorConfig, commands('cursor-user')],
    [grokHooksPath(ctx.homeDir, ctx.env), buildGrokConfig, commands('grok-user')],
  ];
  if (opts.project) {
    const projectPath = cursorHooksPath(resolve(opts.project));
    if (projectPath !== userPath) {
      // For the same reason it names Python without its folder.
      const own = commands('cursor-project', PORTABLE ? ctx.pythonName : undefined);
      plan.push([projectPath, buildCursorConfig, { ...own, pre: portable(own.pre, ctx.homeDir), post: portable(own.post, ctx.homeDir) }]);
      notes.push(
        `${projectPath} is for Cursor cloud agents, which are documented to read only the project file. It runs the hooks from the home directory of the machine it is on. `
        + 'Run `dashclaw install cursor` in the cloud environment too. On a machine without that install, every tool call in this project is refused.',
      );
      const known = projectList(ctx.homeDir);
      if (!known.includes(projectPath)) known.push(projectPath);
      projects = known;
    }
  }

  // Build everything first: one unreadable file must leave all of them as they were.
  const built = plan.map(([path, build, commandSet]) => {
    const current = readJsonConfig(path);
    return { path, current, next: build(current, path, commandSet), isCursor: build === buildCursorConfig };
  });
  for (const { path, current, next, isCursor } of built) {
    if (isCursor) {
      const unknown = Object.keys(next.hooks).filter((event) => !CURSOR_EVENTS.has(event));
      if (unknown.length > 0) {
        notes.push(`WARNING: ${path} also registers ${unknown.join(', ')}. A Cursor version that does not know an event name ignores the whole file, DashClaw included. Remove it unless your version supports it.`);
      }
      if (current.version === undefined && Object.keys(withoutManaged(current, path).hooks).length > 0) {
        notes.push(`${path} had hooks but no "version", so Cursor was ignoring it. It has one now and those hooks will run.`);
      }
    }
    writeJsonConfig(path, next);
  }

  if (projects) writeManagedFile(projectListPath(ctx.homeDir), `${JSON.stringify(projects, null, 2)}\n`);

  if (/dashclaw_pretool/.test(JSON.stringify(peek(join(ctx.homeDir, '.claude', 'settings.json'))))) {
    notes.push('The DashClaw hook for Claude Code is installed too. Cursor and `grok` import those hooks, so one call can appear twice in the ledger, once as each agent. A held call may then need an approval for each.');
  }
  const readLine = opts.versionLine ?? ((bin) => readVersionLine(bin, ctx.env));
  notes.push(...versionNotes(readLine));

  return {
    configPaths: built.map(({ path }) => path),
    notes,
    restart: 'Restart Cursor and any open `grok` session so they load the hook.',
  };
}

// Uninstall deletes the hook bundle. A project file left behind would then name
// a missing command, and failClosed would refuse every call in that project.
const projectListPath = (homeDir) => join(seamHooksDir(homeDir, runtime.id), 'cursor-projects.json');

function projectList(homeDir) {
  try {
    const list = JSON.parse(readFileSync(projectListPath(homeDir), 'utf8'));
    return Array.isArray(list) ? list.filter((path) => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

/** Read a file only to warn about it. */
function peek(path) {
  try { return readJsonConfig(path); } catch { return {}; }
}

// -------------------------------------------------------------- uninstall --

const hasContent = (config) => Object.keys(config.hooks ?? {}).length > 0
  || Object.keys(config).some((key) => !['version', 'hooks'].includes(key));

export async function uninstall({ homeDir, env = {} }, opts = {}) {
  const paths = [cursorHooksPath(homeDir), grokHooksPath(homeDir, env), ...projectList(homeDir)];
  if (opts.project) paths.push(cursorHooksPath(resolve(opts.project)));
  const cleaned = [];
  for (const path of new Set(paths)) {
    if (!existsSync(path)) continue;
    const current = readJsonConfig(path);
    if (!isDashclawManaged(current)) continue;
    const remaining = withoutManaged(current, path);
    if (hasContent(remaining)) {
      writeJsonConfig(path, remaining);
    } else {
      rmSync(path);
      // A re-install backs up our own previous file. A copy holding anything
      // else belongs to the operator and stays.
      const backup = `${path}.dashclaw-bak`;
      if (existsSync(backup) && isDashclawManaged(peek(backup)) && !hasContent(withoutManaged(peek(backup), backup))) rmSync(backup);
    }
    cleaned.push(path);
  }
  return { configPaths: cleaned };
}
