// cli/lib/openhands/install.js
//
// `dashclaw install openhands`: wire the seam into OpenHands.
//
// The OpenHands CLI and the agent server behind Agent Canvas both read
// ~/.openhands/hooks.json. They differ on a project's own .openhands/hooks.json:
// the agent server runs both files, the CLI runs ONLY the project file. A
// project with its own hooks would therefore drop ours without a word, so the
// hook is also merged into the project file of the directory the install is run
// for, when that project has one.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  isDashclawManaged,
  readJsonConfig,
  seamHooksDir,
  writeJsonConfig,
  writeManagedFile,
} from '../seams/common.js';

export const runtime = {
  id: 'openhands',
  label: 'OpenHands',
  defaultAgentId: 'openhands',
  requiredFiles: [
    'adapters/dashclaw_pretool_openhands.py',
    'adapters/dashclaw_posttool_openhands.py',
  ],
};

const EVENTS = ['PreToolUse', 'PostToolUse'];
// Every event OpenHands knows. One unknown name makes it reject the whole file.
const KNOWN_EVENTS = [...EVENTS, 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Stop'];

// OpenHands timeouts are SECONDS and a hook that runs out of time lets the call
// run. The adapter ends every wait itself, so the runtime's timer is only a
// backstop: an hour at least, which also covers an approval window raised by
// hand in the hook .env later.
const MIN_TIMEOUT_SECONDS = 3600;
const POSTTOOL_TIMEOUT_SECONDS = 60;
const FAILED = 'DashClaw cancelled this tool call.';
// Which files besides ~/.openhands/hooks.json carry our hook. The hook scripts
// are deleted on uninstall, and an entry left behind would then cancel every
// call in that project.
const WIRED_FILES = 'openhands-wired-files.json';

/**
 * OpenHands blocks only on exit 2 and lets the call run on every other failure:
 * no python (127), a killed hook (137), a crash (1). Turn all of them into 2.
 * Stdout is dropped because JSON on it can overrule exit 2.
 *
 * The hook runs in sh on Linux and macOS and in cmd.exe on Windows. The space
 * after the command keeps the redirect out of the --agent-id value, which the
 * liveness probe rewrites.
 */
export function failClosed(command, platform = process.platform) {
  return platform === 'win32'
    ? `${command} >NUL || (echo ${FAILED} 1>&2 & exit /b 2)`
    : `${command} >/dev/null || { echo '${FAILED}' >&2; exit 2; }`;
}

/** Our two matcher groups, keyed by event. */
export function buildHooks(ctx, { allowSubagents = false } = {}, platform = process.platform) {
  const group = (command, timeout) => ({ matcher: '*', hooks: [{ type: 'command', command, timeout }] });
  return {
    PreToolUse: group(
      failClosed(ctx.adapterCommand('dashclaw_pretool_openhands.py', allowSubagents ? ['--allow-subagents'] : []), platform),
      Math.max(MIN_TIMEOUT_SECONDS, ctx.hookTimeoutSeconds + 60),
    ),
    PostToolUse: group(ctx.adapterCommand('dashclaw_posttool_openhands.py'), POSTTOOL_TIMEOUT_SECONDS),
  };
}

const toSnake = (name) => name.replace(/(?<!^)(?=[A-Z])/g, '_').toLowerCase();

/**
 * The file as `{ hooks: { PreToolUse: [...] } }`. OpenHands also accepts
 * snake_case names and a file without the "hooks" wrapper, but giving one event
 * in both spellings is an error, so ours cannot simply be added beside them.
 *
 * A file OpenHands itself would reject is refused here. Its CLI ends the session
 * on one and its agent server runs without any hook, so an install into it
 * would claim enforcement that never happens.
 */
export function readHooksFile(path) {
  const raw = readJsonConfig(path);
  const events = Object.hasOwn(raw, 'hooks') ? raw.hooks : raw;
  const refuse = (why) => { throw new Error(`OpenHands would reject ${path}: ${why}. Fix it, then re-run the install.`); };
  if (events === null || typeof events !== 'object' || Array.isArray(events)) refuse('"hooks" is not an object');
  const hooks = {};
  for (const [name, groups] of Object.entries(events)) {
    const known = KNOWN_EVENTS.find((event) => event === name || toSnake(event) === name);
    if (!known) refuse(`"${name}" is not an event it knows`);
    if (Object.hasOwn(hooks, known)) refuse(`"${known}" is given twice, in two spellings`);
    if (!Array.isArray(groups)) refuse(`"${name}" is not a list`);
    hooks[known] = groups;
  }
  return Object.hasOwn(raw, 'hooks') ? { ...raw, hooks } : { hooks };
}

function withoutOurs(config) {
  for (const event of Object.keys(config.hooks)) {
    // An operator may have added their own hook to our group: drop single hooks, not groups.
    const kept = config.hooks[event].flatMap((group) => {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(isDashclawManaged)) return [group];
      const hooks = group.hooks.filter((hook) => !isDashclawManaged(hook));
      return hooks.length > 0 ? [{ ...group, hooks }] : [];
    });
    if (kept.length > 0 || !EVENTS.includes(event)) config.hooks[event] = kept;
    else delete config.hooks[event];
  }
  return config;
}

/** The user level files. The agent server moves its copy with OH_PERSISTENCE_DIR; the CLI does not. */
function userFiles(homeDir, env = {}) {
  const files = [join(homeDir, '.openhands', 'hooks.json')];
  if (env.OH_PERSISTENCE_DIR) files.push(resolve(env.OH_PERSISTENCE_DIR, 'hooks.json'));
  return [...new Set(files)];
}

function readWiredFiles(hooksDir) {
  try {
    const list = JSON.parse(readFileSync(join(hooksDir, WIRED_FILES), 'utf8'));
    return Array.isArray(list) ? list.filter((path) => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

export async function install(ctx, opts = {}) {
  const users = userFiles(ctx.homeDir, ctx.env);
  const projectFile = join(resolve(opts.project || process.cwd()), '.openhands', 'hooks.json');
  const hasProjectFile = !users.includes(projectFile) && existsSync(projectFile);
  const targets = hasProjectFile ? [...users, projectFile] : users;

  // Read every file first: one that cannot be merged stops the install before anything changes.
  const configs = targets.map((path) => withoutOurs(readHooksFile(path)));
  writeManagedFile(
    join(ctx.hooksDir, WIRED_FILES),
    `${JSON.stringify([...new Set([...readWiredFiles(ctx.hooksDir), ...targets])], null, 2)}\n`,
  );
  const ours = buildHooks(ctx, opts);
  targets.forEach((path, i) => {
    for (const event of EVENTS) configs[i].hooks[event] = [...(configs[i].hooks[event] ?? []), ours[event]];
    writeJsonConfig(path, configs[i]);
  });

  const notes = [];
  if (hasProjectFile) {
    notes.push(
      `This project has its own ${projectFile}, which the OpenHands CLI reads instead of your user file, so the hook was added there too. `
      + 'Do not commit that change. On a machine without these hook scripts it would cancel every tool call.',
    );
  }
  notes.push(
    'The OpenHands CLI ignores your user hooks in any project that has its own .openhands/hooks.json. '
    + 'Run dashclaw install openhands --project <path> for each of those.',
    opts.allowSubagents
      ? 'Sub agents are allowed. OpenHands runs no hooks for their tool calls, so nothing a sub agent does is checked or recorded.'
      : 'Sub agents are switched off, because OpenHands runs no hooks for their tool calls. Re-run with --allow-subagents to let them run unchecked.',
  );
  return {
    configPaths: targets,
    notes,
    restart: 'Start a new OpenHands session so it loads the hook. Restart Agent Canvas if you use it.',
  };
}

export async function uninstall({ homeDir, env = {} }, opts = {}) {
  const candidates = [
    ...userFiles(homeDir, env),
    ...readWiredFiles(seamHooksDir(homeDir, runtime.id)),
    join(resolve(opts.project || process.cwd()), '.openhands', 'hooks.json'),
  ];
  const configPaths = [];
  for (const path of new Set(candidates)) {
    if (!existsSync(path) || !isDashclawManaged(readFileSync(path, 'utf8'))) continue;
    const config = withoutOurs(readHooksFile(path));
    const empty = Object.keys(config).length === 1 && Object.keys(config.hooks).length === 0;
    // No backup means the installer created this file.
    if (empty && !existsSync(`${path}.dashclaw-bak`)) rmSync(path);
    else writeJsonConfig(path, config);
    configPaths.push(path);
  }
  return { configPaths };
}
