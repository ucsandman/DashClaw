// cli/lib/cline/install.js
//
// `dashclaw install cline`: the Cline side of the adapter seam (CLI and VS Code
// extension).
//
// Cline has no hook registration. A file named after the event, in a folder it
// scans, IS the hook, and every matching file in every folder runs. So the
// installer's job is to pick folders such that each program finds the guard
// exactly once:
//
//   * CLI: reads ~/Documents/Cline/Hooks and ~/.cline/hooks, and never follows a
//     moved Documents folder.
//   * Extension: reads only <Documents>/Cline/Hooks, where <Documents> is
//     whatever the OS says it is.
//
// Linux and macOS: one file in ~/Documents/Cline/Hooks serves both. When the
// extension's Documents folder is elsewhere, it gets a second copy there, which
// the CLI does not read.
// Windows: the two need different file types. The extension accepts only
// PreToolUse.ps1; the CLI starts a .ps1 without an execution policy override,
// which a default machine refuses, and a refused hook lets the call run. So the
// CLI gets PreToolUse.js in ~/.cline/hooks, and the .ps1 stands aside when it
// sees a CLI payload.
//
// Cline cuts a hook off after 120 seconds (CLI) or 30 (extension), both hard
// coded, and then RUNS the call. The approval window is fitted below that.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fitApprovalWindow, isDashclawManaged, readJsonConfig, writeManagedFile } from '../seams/common.js';

/** Cline CLI: DEFAULT_COMMAND_TIMEOUT in its hook runner. Not configurable. */
export const CLI_HOOK_LIMIT_SECONDS = 120;
/** Leaves the adapter's own 112 second budget room for the guard round trip. */
export const APPROVAL_MARGIN_SECONDS = 20;

const EVENTS = [
  { event: 'PreToolUse', script: 'dashclaw_pretool_cline.py' },
  { event: 'PostToolUse', script: 'dashclaw_posttool_cline.py' },
];
const template = (name) => join('adapters', 'cline', name);

export const runtime = {
  id: 'cline',
  label: 'Cline',
  defaultAgentId: 'cline',
  requiredFiles: [
    ...EVENTS.map(({ script }) => join('adapters', script)),
    join('adapters', 'cline.seam.json'),
    ...EVENTS.flatMap(({ event }) => ['', '.js', '.ps1'].map((ext) => template(`${event}${ext}`))),
  ],
};

const shQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const psQuote = (text) => `'${text.replaceAll("'", "''")}'`;
const QUOTERS = { '': shQuote, '.js': (text) => JSON.stringify(text), '.ps1': psQuote };

const isFile = (path) => existsSync(path);
const isOurs = (path) => isFile(path) && isDashclawManaged(readFileSync(path, 'utf8'));

/** The Documents folder the VS Code extension resolves, found the way it does. */
function extensionDocuments({ homeDir, env, platform, spawn }) {
  const fallback = join(homeDir, 'Documents');
  const childEnv = { ...env, HOME: homeDir, USERPROFILE: homeDir };
  const ask = (command, args) => {
    const result = spawn(command, args, { encoding: 'utf8', timeout: 20_000, env: childEnv, windowsHide: true });
    const path = result.error || result.status !== 0 ? '' : String(result.stdout ?? '').trim();
    return { path, missing: result.error?.code === 'ENOENT' };
  };
  if (platform === 'linux') {
    const { path, missing } = ask('xdg-user-dir', ['DOCUMENTS']);
    // Without the tool the extension uses ~/Documents too, so that is certain.
    return { path: path || fallback, sure: Boolean(path) || missing };
  }
  if (platform === 'win32') {
    const { path } = ask('powershell', ['-NoProfile', '-Command',
      '[System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::MyDocuments)']);
    return { path: path || fallback, sure: Boolean(path) };
  }
  return { path: fallback, sure: true };
}

const clineDir = (homeDir, env) => {
  const override = String(env.CLINE_DIR ?? '').trim();
  return override ? resolve(override) : join(homeDir, '.cline');
};

/** Where the guard goes: [{ dir, ext, serves }], plus the folders Cline scans. */
export function planTargets({ homeDir, env = {}, platform = process.platform, spawn = spawnSync }) {
  const documents = extensionDocuments({ homeDir, env, platform, spawn });
  const cliDocs = join(homeDir, 'Documents', 'Cline', 'Hooks');
  const cliHome = join(clineDir(homeDir, env), 'hooks');
  const extension = join(documents.path, 'Cline', 'Hooks');
  const targets = platform === 'win32'
    ? [{ dir: cliHome, ext: '.js', serves: 'Cline CLI' }, { dir: extension, ext: '.ps1', serves: 'VS Code extension' }]
    : [{ dir: cliDocs, ext: '', serves: extension === cliDocs ? 'Cline CLI and VS Code extension' : 'Cline CLI' }];
  if (platform !== 'win32' && extension !== cliDocs) targets.push({ dir: extension, ext: '', serves: 'VS Code extension' });
  return { targets, scanned: [...new Set([cliDocs, cliHome, extension])], documents, cliHome };
}

/** The guard must start without PATH: VS Code opened from a dock has a short one. */
function absolutePython(ctx, spawn) {
  const result = spawn(ctx.python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', timeout: 20_000, env: ctx.env });
  const path = result.error || result.status !== 0 ? '' : String(result.stdout).trim();
  if (!path) throw new Error(`Could not find the full path of ${ctx.python}. Check that it runs, then re-run the install.`);
  return path;
}

const eventFiles = (dir) => (existsSync(dir) ? readdirSync(dir) : [])
  .filter((name) => /^(pre|post)tooluse(\.(sh|bash|zsh|[cm]?js|[cm]?ts|py|ps1))?$/i.test(name))
  .map((name) => join(dir, name));

/** Remove every hook file a DashClaw install wrote. Returns what was removed. */
function removeManaged(dirs) {
  const removed = [];
  for (const path of dirs.flatMap(eventFiles)) {
    if (!isOurs(path)) continue;
    rmSync(path);
    removed.push(path);
  }
  return removed;
}

export async function install(ctx, opts = {}) {
  const { homeDir, env = {}, logger } = ctx;
  const platform = opts.platform ?? process.platform;
  const spawn = opts.spawn ?? spawnSync;
  const { targets, scanned, documents, cliHome } = planTargets({ homeDir, env, platform, spawn });
  const notes = [];

  // Checked before anything is written. Cline accepts one file per name, and
  // running someone else's hook from inside ours could let its answer replace
  // the verdict, so an existing hook is never wrapped and never overwritten.
  for (const { dir, ext } of targets) {
    const path = join(dir, `PreToolUse${ext}`);
    if (isFile(path) && !isOurs(path)) {
      throw new Error(
        `${path} already exists and is not a DashClaw hook. Cline runs one file with this name, so DashClaw did not replace it. `
        + 'Move your hook to another name (the Cline CLI also runs PreToolUse.sh, .js and .py in the same folder; the VS Code extension runs only this one), then re-run the install.',
      );
    }
  }

  const python = absolutePython(ctx, spawn);
  const window = fitApprovalWindow(ctx, CLI_HOOK_LIMIT_SECONDS, { marginSeconds: APPROVAL_MARGIN_SECONDS });
  removeManaged(scanned);

  const configPaths = [];
  for (const { dir, ext, serves } of targets) {
    mkdirSync(dir, { recursive: true });
    for (const { event, script } of EVENTS) {
      const path = join(dir, `${event}${ext}`);
      if (isFile(path)) {
        notes.push(`${path} is your own hook and was kept. DashClaw still blocks calls, but the ledger will not show how allowed calls ended.`);
        continue;
      }
      const values = {
        __DASHCLAW_PYTHON__: python,
        __DASHCLAW_ADAPTER__: join(ctx.adaptersDir, script),
        __DASHCLAW_AGENT_ID__: ctx.agentId,
        __DASHCLAW_CLI_HOOK__: join(cliHome, `${event}.js`),
      };
      let text = readFileSync(join(ctx.hooksDir, template(`${event}${ext}`)), 'utf8');
      for (const [name, value] of Object.entries(values)) text = text.replaceAll(name, () => QUOTERS[ext](value));
      // Windows PowerShell reads a file without a BOM in the ANSI code page,
      // which would garble a home directory with non ASCII letters.
      writeManagedFile(path, ext === '.ps1' ? `\uFEFF${text.replace(/\r?\n/g, '\r\n')}` : text, { executable: true });
      configPaths.push(path);
      logger.log(`  Wrote ${path} (${serves})`);
    }
  }

  notes.push(`Cline cuts hooks off and then runs the call, so an approval must arrive within about ${window.approvalTimeout} seconds in the CLI and 17 seconds in the VS Code extension. After that the call is cancelled; approve it at /approvals and ask again.`);
  notes.push('A blocked call ends the whole Cline run. The CLI does not show the reason; it is in ~/.cline/data/logs/cline.log and in DashClaw.');
  if (!documents.sure) {
    notes.push(`Could not ask the system for your Documents folder, so ${documents.path} was assumed. If yours is elsewhere, the VS Code extension will not find the hook.`);
  }
  notes.push(...settingsNotes(homeDir, env));
  return { configPaths, notes, restart: 'Start a new Cline session. In VS Code, run "Developer: Reload Window".' };
}

function settingsNotes(homeDir, env) {
  const path = join(clineDir(homeDir, env), 'data', 'globalState.json');
  let state = {};
  try { state = readJsonConfig(path); } catch { return []; }
  return state.hooksEnabled === false
    ? [`Hooks are switched off in ${path}, so the VS Code extension skips DashClaw. Turn on Hooks in the Cline settings.`]
    : [];
}

export async function uninstall({ homeDir, env = {} }, opts = {}) {
  const { scanned } = planTargets({ homeDir, env, platform: opts.platform ?? process.platform, spawn: opts.spawn ?? spawnSync });
  const configPaths = removeManaged(scanned);
  // Remove only folders this left empty; a missing or filled one stays as it is.
  for (const dir of new Set(configPaths.map((path) => dirname(path)))) {
    for (const folder of [dir, ...(dirname(dir).endsWith('Cline') ? [dirname(dir)] : [])]) {
      try { rmdirSync(folder); } catch { break; }
    }
  }
  return { configPaths };
}
