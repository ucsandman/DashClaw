// cli/lib/seams/common.js
//
// Shared machinery for `dashclaw install <runtime>` on the adapter seams
// (Cursor, Copilot, Gemini CLI, Cline, Windsurf, opencode, Amp, OpenHands).
//
// Every one of those installs does the same five things before it touches the
// runtime's own config, and they are the dangerous five, so they live here:
//
//   1. Resolve endpoint + key (flags, env, saved config, or the hosted trial).
//   2. Preflight. Nothing is written until the instance answers and the key is
//      accepted, so a failed install never leaves a half wired hook.
//   3. Put the COMPLETE hook bundle in ~/.dashclaw/<runtime>-hooks/ (canonical
//      hook, intel module, adapters). A partial bundle is the classic fail
//      open: the adapter is there, its delegate is not.
//   4. Resolve a Python that actually runs.
//   5. Write credentials beside the scripts (mode 600), never into the
//      runtime's config. A fresh install defaults to enforce; a re-install
//      keeps the operator's mode and approval window.
//
// The runtime module (cli/lib/<runtime>/install.js) then only edits its own
// config file with the helpers below.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  chmodSync,
  chownSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  resolvePythonCommand,
  preflight,
  findRepoHooksDir,
  buildHookEnv,
  readExistingHookEnv,
} from '../claude/install.js';
import { DEFAULT_HOSTED_TRIAL_URL, promptTrialKey, mustPrompt, defaultOpenUrl } from '../trial.js';

const HOOKS_BUNDLE_PATH = '/downloads/dashclaw-claude-code-hooks.zip';
const BUNDLE_SKIP_DIRS = new Set(['__pycache__', '.pytest_cache', '.seam-state', 'tests']);
// A developer's own hooks/.env must not decide the mode of an install.
const BUNDLE_SKIP_FILES = new Set(['settings.json', '.seam-env-token', '.env', '.env.local']);
// Both lists are also in hooks/adapters/dashclaw_seam.py.
const PYTHON_FLAGS = ['-E', '-s'];
const ROUTE_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
export const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 120;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** `~/.dashclaw/<runtime>-hooks` */
export function seamHooksDir(homeDir, runtimeId) {
  return join(homeDir, '.dashclaw', `${runtimeId}-hooks`);
}

// Double quotes do not stop any of these: sh runs $(...) and `...` inside them,
// PowerShell expands $name, cmd.exe expands %NAME%, and a line break ends the
// command. A backslash at the end would escape the closing quote.
const UNQUOTABLE = [
  ['"', 'a double quote (")'], ['$', 'a dollar sign ($)'], ['`', 'a backtick (`)'], ['%', 'a percent sign (%)'],
  ['\n', 'a line break'], ['\r', 'a line break'],
];

function doubleQuoted(text) {
  const found = UNQUOTABLE.find(([char]) => text.includes(char))?.[1] ?? (text.endsWith('\\') ? 'a backslash at the end' : null);
  if (found) {
    throw new Error(`Cannot write ${JSON.stringify(text)} into a hook command: it contains ${found}, which a shell acts on even inside quotes. `
      + 'If this is your home folder, run the install with HOME (USERPROFILE on Windows) set to a folder without that character.');
  }
  return `"${text}"`;
}

/**
 * Quote one argument so the SAME string works in sh, cmd.exe and PowerShell.
 * Double quotes are the only quoting all three agree on. What they do not make
 * safe is refused.
 */
export function quoteArg(value) {
  const text = String(value);
  return /^[\w\-.:/@=+,]+$/.test(text) ? text : doubleQuoted(text);
}

/**
 * The first word of a hook command: a full path, or a bare name with its own
 * flags (`py -3`). cmd.exe and PowerShell share no quoting for a program, since
 * PowerShell prints a quoted first word instead of running it. So a Windows
 * path must be one that needs no quotes.
 */
function programWord(python) {
  if (/^[A-Za-z]:[\\/]/.test(python)) {
    if (/^[\p{L}\p{N}_\-.:~\\/]+$/u.test(python)) return python;
    throw new Error(`Cannot start a Windows hook command with ${python}: the path would need quotes.`);
  }
  if (/^[\w.-]+( -[\w.]+)*$/.test(python)) return python;
  return quoteArg(python);
}

/**
 * `<python> -E -s "<script>" --agent-id <id> ...` as one shell safe string.
 *
 * -E ignores PYTHONPATH. Hooks run in the workspace, and with PYTHONPATH=. a
 * file named uuid.py in the repository would be imported in place of the real
 * module and could answer "allow". -s ignores the per user packages folder,
 * which HOME can point into the repository.
 */
export function hookCommand(python, scriptPath, args = []) {
  return [programWord(python), ...PYTHON_FLAGS, doubleQuoted(scriptPath), ...args.map(quoteArg)].join(' ');
}

// The base interpreter, not that of an active virtual environment: that one may
// live in a repository, where an agent can replace it. The short form of a
// Windows path has no spaces, so it needs no quotes in a hook command.
const PRINT_PYTHON_PATH = `
import os, sys
path = getattr(sys, '_base_executable', None) or ''
path = path if os.path.isfile(path) else sys.executable
if os.name == 'nt' and ' ' in path:
    import ctypes
    short = ctypes.create_unicode_buffer(1024)
    if ctypes.windll.kernel32.GetShortPathNameW(path, short, 1024):
        path = short.value
print(path)
`;

/**
 * The full path of a Python command, or null. Registered commands name the full
 * path because a bare name is looked up again at every call: on Windows first
 * in the current directory, where a repository can put its own python3.bat, and
 * under pyenv through a .python-version file in the repository.
 */
export function pythonPath(python, { spawn = spawnSync, env = process.env, cwd } = {}) {
  if (isAbsolute(python)) return python;
  const [command, ...flags] = python.split(' ');
  const result = spawn(command, [...flags, '-I', '-X', 'utf8', '-c', PRINT_PYTHON_PATH], {
    encoding: 'utf8', timeout: 20_000, env, cwd, windowsHide: true,
  });
  const path = result.error || result.status !== 0 ? '' : String(result.stdout ?? '').trim();
  return isAbsolute(path) || win32.isAbsolute(path) ? path : null;
}

/** True when a config entry (any JSON value) was written by a DashClaw installer. */
export function isDashclawManaged(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.includes('dashclaw_pretool') || text.includes('dashclaw_posttool')
    || text.includes('enforcement_liveness_probe') || text.includes('dashclaw-seam');
}

/**
 * Read a JSON config file. Missing file: `{}`. Present but unparseable: throw,
 * naming the file. Overwriting a config we could not read would destroy the
 * operator's settings, so that is never done silently.
 */
export function readJsonConfig(path) {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('top level value is not an object');
    }
    return parsed;
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err.message}). Fix or move it, then re-run the install.`);
  }
}

/** The file a path stands for, through links, also when it does not exist yet. */
function realTarget(path) {
  try {
    return realpathSync(path);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  let link;
  try { link = readlinkSync(path); } catch { return path; }
  return realTarget(resolve(dirname(path), link));
}

/**
 * Write a file in one step, so no program reads half of it and a full disk does
 * not empty it. A link stays a link (dotfile managers use them) and the file it
 * points to is replaced. An existing file keeps its mode unless one is given.
 */
function replaceFile(path, content, mode) {
  const target = realTarget(path);
  mkdirSync(dirname(target), { recursive: true });
  const existing = existsSync(target) ? statSync(target) : null;
  const wanted = mode ?? (existing ? existing.mode & 0o777 : undefined);
  const partial = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(partial, content, { flag: 'wx', ...(wanted !== undefined ? { mode: wanted } : {}) });
    if (process.platform !== 'win32') {
      if (wanted !== undefined) chmodSync(partial, wanted); // the umask may have taken bits away
      if (existing) {
        // Run with sudo, the operator must still own their file afterwards.
        try { chownSync(partial, existing.uid, existing.gid); } catch { /* not ours to give away */ }
      }
    }
    renameSync(partial, target);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

/** Write a JSON config, keeping a one time `.dashclaw-bak` copy of the original. */
export function writeJsonConfig(path, value) {
  const backup = `${path}.dashclaw-bak`;
  if (existsSync(path) && !existsSync(backup)) copyFileSync(path, backup);
  replaceFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** read, mutate (in place or by return value), write. Returns the written value. */
export function updateJsonConfig(path, mutate) {
  const current = readJsonConfig(path);
  const next = mutate(current) ?? current;
  writeJsonConfig(path, next);
  return next;
}

/** Write a text file (a hook script, a plugin shim), optionally executable. */
export function writeManagedFile(path, content, { executable = false } = {}) {
  replaceFile(path, content, executable ? 0o755 : undefined);
}

function readConfigForHome(homeDir) {
  try {
    return JSON.parse(readFileSync(join(homeDir, '.dashclaw', 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * What this machine needs to reach DashClaw. An adapter drops the proxy and
 * certificate variables it inherits, because an agent or a repository can set
 * them, so they are copied from the shell that runs the install.
 */
function routeSettings(env) {
  const values = ROUTE_ENV.map((name) => [name, String(env[name.toLowerCase()] || env[name] || '').trim()]);
  return Object.fromEntries(values.filter(([, value]) => value));
}

/** The text of the hook's own .env, its only source of settings. */
function seamHookEnv(runtimeId, settings, route) {
  const text = buildHookEnv(settings)
    .replace('`dashclaw install claude` \u2014 credentials', `\`dashclaw install ${runtimeId}\`: credentials`)
    .replace('env vars override it.', 'variables in a shell or a project do not change it.');
  const lines = Object.entries(route).map(([name, value]) => `${name}=${value}\n`);
  return lines.length > 0 ? `${text}# How to reach DashClaw, copied from the shell that ran the install.\n${lines.join('')}` : text;
}

function writeConfigForHome(homeDir, config) {
  replaceFile(join(homeDir, '.dashclaw', 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

// ---------------------------------------------------------------------------
// Hook bundle
// ---------------------------------------------------------------------------

function copyBundleDir(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (BUNDLE_SKIP_DIRS.has(entry.name)) continue;
      copyBundleDir(join(src, entry.name), join(dst, entry.name));
    } else if (entry.isFile()) {
      if (BUNDLE_SKIP_FILES.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      copyFileSync(join(src, entry.name), join(dst, entry.name));
    }
  }
}

function extractZip(zipPath, destDir) {
  const attempts = process.platform === 'linux'
    ? [['unzip', ['-o', zipPath, '-d', destDir]], ['tar', ['-xf', zipPath, '-C', destDir]]]
    : [['tar', ['-xf', zipPath, '-C', destDir]], ['unzip', ['-o', zipPath, '-d', destDir]]];
  for (const [cmd, args] of attempts) {
    const result = spawnSync(cmd, args, { stdio: 'ignore' });
    if (!result.error && result.status === 0) return;
  }
  throw new Error(
    'Could not extract the hooks bundle (need `tar` with zip support or `unzip` on PATH). '
    + 'Alternative: clone https://github.com/ucsandman/DashClaw and re-run from the checkout.',
  );
}

/**
 * Install the complete hook bundle into hooksDst and verify the pieces this
 * runtime needs are really there.
 *
 * Source: a repo checkout when the CLI runs from one, otherwise the instance's
 * own /downloads bundle (version matched to the server).
 *
 * @returns {'repo'|'download'}
 */
export async function installHookBundle({
  endpoint, hooksDst, runtimeId, requiredFiles = [], fetchImpl = fetch, repoHooksDir = findRepoHooksDir(),
}) {
  let source;
  if (repoHooksDir) {
    copyBundleDir(repoHooksDir, hooksDst);
    source = 'repo';
  } else {
    const res = await fetchImpl(`${endpoint}${HOOKS_BUNDLE_PATH}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Hook bundle download failed (HTTP ${res.status} from ${HOOKS_BUNDLE_PATH}).`);
    // mkdtemp: a name another user can guess in the shared temp folder would let
    // them put files there first, and those would be installed as hooks.
    const workDir = mkdtempSync(join(tmpdir(), 'dashclaw-hooks-'));
    try {
      const zipPath = join(workDir, 'hooks.zip');
      writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
      extractZip(zipPath, workDir);
      const extracted = join(workDir, 'hooks');
      if (!existsSync(join(extracted, 'dashclaw_pretool.py'))) {
        throw new Error('Hook bundle had an unexpected layout (no hooks/dashclaw_pretool.py).');
      }
      copyBundleDir(extracted, hooksDst);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
    source = 'download';
  }

  const required = [
    'dashclaw_pretool.py',
    'dashclaw_posttool.py',
    join('dashclaw_agent_intel', '__init__.py'),
    join('adapters', 'dashclaw_seam.py'),
    ...requiredFiles,
  ];
  const missing = required.filter((rel) => !existsSync(join(hooksDst, rel)));
  if (missing.length > 0) {
    const hint = source === 'download'
      ? `The instance at ${endpoint} serves a hook bundle without the ${runtimeId} seam. Update that DashClaw instance, then re-run.`
      : 'The repo checkout is missing hook files; pull the latest main and re-run.';
    throw new Error(`Hook bundle is incomplete for ${runtimeId}: missing ${missing.join(', ')}. ${hint}`);
  }
  return source;
}

// ---------------------------------------------------------------------------
// The shared front half of every seam install
// ---------------------------------------------------------------------------

/**
 * @param {object} opts
 * @param {object} opts.runtime          { id, label, defaultAgentId, requiredFiles }
 * @param {string} [opts.endpoint]       --endpoint
 * @param {string} [opts.apiKey]         --key
 * @param {string} [opts.agentId]        --agent-id
 * @param {boolean} [opts.trial]         --trial
 * @param {boolean} [opts.observe]       --observe
 * @param {string} [opts.homeDir]
 * @param {object} [opts.env]
 * @returns {Promise<object>} install context handed to the runtime module
 */
export async function prepareSeamInstall({
  runtime,
  endpoint,
  apiKey,
  agentId,
  trial = false,
  observe = false,
  homeDir = homedir(),
  env = process.env,
  fetchImpl = fetch,
  pythonProbe,
  pythonSpawn = spawnSync,
  prompt,
  promptSecret,
  openUrl = defaultOpenUrl,
  repoHooksDir,
  logger = console,
}) {
  const saved = readConfigForHome(homeDir);
  endpoint = endpoint || env.DASHCLAW_BASE_URL || env.DASHCLAW_URL || (trial ? undefined : saved.baseUrl);
  apiKey = apiKey || env.DASHCLAW_API_KEY || (trial ? undefined : saved.apiKey);

  if (trial && !apiKey) {
    const hostedBase = endpoint || DEFAULT_HOSTED_TRIAL_URL;
    mustPrompt(prompt, promptSecret);
    const minted = await promptTrialKey({ hostedBase, prompt, promptSecret, openUrl, logger });
    endpoint = endpoint || minted.baseUrl;
    apiKey = minted.apiKey;
  }
  if (!endpoint || !apiKey) {
    throw new Error(
      `dashclaw install ${runtime.id} needs a DashClaw instance and key. `
      + 'Pass --endpoint <url> --key <oc_live_...>, set DASHCLAW_BASE_URL and DASHCLAW_API_KEY, '
      + 'or add --trial to use the hosted trial.',
    );
  }
  endpoint = String(endpoint).trim().replace(/\/+$/, '');
  apiKey = String(apiKey).trim();
  agentId = (agentId || runtime.defaultAgentId || runtime.id).trim();
  // The id becomes part of a shell command, and all of these become lines of the
  // hook's .env file, where a line break would add a setting of its own.
  if (!/^[\w.:@-]{1,128}$/.test(agentId)) {
    throw new Error(`The agent id ${JSON.stringify(agentId)} cannot be used. Use 1 to 128 letters, digits, or any of . _ : @ - (no spaces).`);
  }
  const route = routeSettings(env);
  for (const [name, value] of Object.entries({ endpoint, 'API key': apiKey, ...route })) {
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(value)) {
      throw new Error(`The ${name} contains a line break or another control character. Check the value and re-run the install.`);
    }
  }

  logger.log(`  Preflight: ${endpoint}/api/health ...`);
  await preflight(endpoint, apiKey, { fetchImpl });
  logger.log('  Preflight OK. Instance reachable, key accepted.');

  // Look Python up from the home folder: Windows searches the current one first,
  // and that may be a repository with its own python3.exe.
  const cwd = existsSync(homeDir) ? homeDir : undefined;
  const pythonName = resolvePythonCommand(pythonProbe ?? ((cmd, args) => spawnSync(cmd, args, { stdio: 'ignore', cwd })));
  if (!pythonName) {
    throw new Error('Python 3 was not found on PATH (tried python3, python). Install Python 3.10 or newer, then re-run.');
  }
  const fullPath = pythonPath(pythonName, { spawn: pythonSpawn, cwd });
  if (!fullPath) {
    // Plugins start one program by name, so a name with flags cannot be kept.
    if (pythonName.includes(' ')) throw new Error(`Could not find the full path of \`${pythonName}\`. Check that it runs, then re-run the install.`);
    logger.log(`  Note: could not find the full path of ${pythonName}. The hook will run whichever ${pythonName} is first on PATH at the time.`);
  }
  let commandPython = fullPath ?? pythonName;
  try { programWord(commandPython); } catch {
    commandPython = pythonName;
  }

  const hooksDir = seamHooksDir(homeDir, runtime.id);
  const source = await installHookBundle({
    endpoint, hooksDst: hooksDir, runtimeId: runtime.id,
    requiredFiles: runtime.requiredFiles ?? [], fetchImpl,
    ...(repoHooksDir !== undefined ? { repoHooksDir } : {}),
  });
  logger.log(source === 'repo'
    ? `  Installed hooks from repo checkout -> ${hooksDir}`
    : `  Downloaded hooks bundle from ${endpoint} -> ${hooksDir}`);

  const hookEnvPath = join(hooksDir, '.env');
  const previous = readExistingHookEnv(hookEnvPath);
  const hookMode = previous.hookMode || (observe ? 'observe' : 'enforce');
  const approvalTimeout = previous.approvalTimeout || DEFAULT_APPROVAL_TIMEOUT_SECONDS;
  replaceFile(
    hookEnvPath,
    seamHookEnv(runtime.id, { endpoint, apiKey, agentId, hookMode, approvalTimeout }, route),
    0o600,
  );
  if (Object.keys(route).length > 0) {
    // Names only: a proxy address can hold a password.
    logger.log(`  Copied from this shell into the hook's .env: ${Object.keys(route).join(', ')}`);
  }

  // The saved agentId is the OPERATOR's CLI identity; an agent install never writes its own id there.
  writeConfigForHome(homeDir, { ...saved, baseUrl: endpoint, apiKey });

  const adaptersDir = join(hooksDir, 'adapters');
  let saidWhy = false;
  /** The interpreter for a shell command, with a line in the output when it cannot be pinned. */
  const pinned = () => {
    if (fullPath && commandPython !== fullPath && !saidWhy) {
      saidWhy = true;
      logger.log(`  Note: the hook command names ${pythonName} without its folder, because ${fullPath} cannot be written into one safely.`);
    }
    return commandPython;
  };
  return {
    runtime,
    endpoint,
    apiKey,
    agentId,
    homeDir,
    env,
    logger,
    /** Full path of the interpreter, for a program that starts it without a shell. The bare name when it is not known. */
    python: fullPath ?? pythonName,
    /** The bare name, for a file that is used on other machines too. */
    pythonName,
    hooksDir,
    adaptersDir,
    hookEnvPath,
    hookMode,
    approvalTimeout,
    /** Seconds the runtime must let the pre tool hook run: the approval window plus guard time. */
    hookTimeoutSeconds: approvalTimeout + 60,
    /** `<python> -E -s "<adaptersDir>/<script>" --agent-id <id> ...` */
    adapterCommand: (script, extraArgs = [], python = pinned()) => hookCommand(python, join(adaptersDir, script), ['--agent-id', agentId, ...extraArgs]),
    /** `<python> -E -s "<hooksDir>/<script>" ...` for the canonical scripts (probe, stop). */
    canonicalCommand: (script, extraArgs = []) => hookCommand(pinned(), join(hooksDir, script), extraArgs),
  };
}

/**
 * Some runtimes cap how long a hook may run, and most of them let the tool call
 * PROCEED when the hook is cut off. The approval wait must therefore end (with
 * a block) before the runtime's cap does. Call this from a runtime module with
 * the cap in seconds: it lowers DASHCLAW_APPROVAL_TIMEOUT in the hook .env when
 * the current window would not fit, and returns the timeout to register.
 *
 * @returns {{ hookTimeoutSeconds: number, approvalTimeout: number, lowered: boolean }}
 */
export function fitApprovalWindow(ctx, runtimeMaxHookSeconds, { marginSeconds = 45 } = {}) {
  const cap = Math.floor(Number(runtimeMaxHookSeconds));
  if (!Number.isFinite(cap) || cap <= 0) {
    return { hookTimeoutSeconds: ctx.hookTimeoutSeconds, approvalTimeout: ctx.approvalTimeout, lowered: false };
  }
  if (ctx.approvalTimeout + marginSeconds <= cap) {
    return { hookTimeoutSeconds: Math.min(cap, ctx.approvalTimeout + 60), approvalTimeout: ctx.approvalTimeout, lowered: false };
  }
  const approvalTimeout = Math.max(5, cap - marginSeconds);
  const text = readFileSync(ctx.hookEnvPath, 'utf8')
    .replace(/^DASHCLAW_APPROVAL_TIMEOUT=.*$/m, `DASHCLAW_APPROVAL_TIMEOUT=${approvalTimeout}`);
  replaceFile(ctx.hookEnvPath, text, 0o600);
  ctx.approvalTimeout = approvalTimeout;
  ctx.hookTimeoutSeconds = cap;
  ctx.logger.log(`  ${ctx.runtime.label} cuts hooks off after ${cap}s, so the approval window is set to ${approvalTimeout}s.`);
  return { hookTimeoutSeconds: cap, approvalTimeout, lowered: true };
}

/** The shared back half of an uninstall: remove the hook bundle directory. */
export function removeSeamHooks({ homeDir = homedir(), runtimeId, logger = console }) {
  const hooksDir = seamHooksDir(homeDir, runtimeId);
  if (existsSync(hooksDir)) {
    rmSync(hooksDir, { recursive: true, force: true });
    logger.log(`  Removed ${hooksDir}`);
  }
  return hooksDir;
}

/** True when `path` is `folder` or lies inside it. */
function contains(folder, path) {
  const real = (name) => { try { return realpathSync(name); } catch { return resolve(name); } };
  const rest = relative(real(folder), real(path));
  return rest === '' || (rest.split(sep)[0] !== '..' && !isAbsolute(rest));
}

/**
 * Run the enforcement liveness probe once against the freshly wired seam and
 * return its verdict. This is the installer's proof: it feeds the runtime's
 * native payload through the command the runtime will run and checks a
 * forbidden write is refused. Never throws; an install is not undone by it.
 */
export function runSeamProbe({ ctx, extraArgs = [], spawn = spawnSync, cwd = process.cwd() }) {
  const probe = join(ctx.hooksDir, 'enforcement_liveness_probe.py');
  if (!existsSync(probe)) return { verdict: 'unprovable', detail: 'enforcement_liveness_probe.py is not in this hook bundle' };
  const result = spawn(ctx.python, [...PYTHON_FLAGS, probe, '--runtime', ctx.runtime.id, '--source', 'install', '--json', ...extraArgs], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...ctx.env, HOME: ctx.homeDir, USERPROFILE: ctx.homeDir },
    // The probe takes its folder for a project, and does not run a hook that a
    // project supplies. Seen from the home folder, that would be our own.
    cwd: contains(cwd, ctx.homeDir) ? ctx.hooksDir : cwd,
  });
  if (result.error) return { verdict: 'unprovable', detail: `probe could not run: ${result.error.message}` };
  // The probe prints its check lines, then the report as one pretty printed
  // object, then a "verdict reported" line. Take the object by its outermost
  // braces, which are the only ones that sit alone at column zero.
  const lines = String(result.stdout || '').split(/\r?\n/);
  const start = lines.indexOf('{');
  const end = lines.lastIndexOf('}');
  try {
    if (start < 0 || end <= start) throw new Error('no report');
    const parsed = JSON.parse(lines.slice(start, end + 1).join('\n'));
    return { verdict: parsed.verdict || 'unprovable', detail: parsed.detail || '', report: parsed };
  } catch {
    return { verdict: 'unprovable', detail: (String(result.stderr || '').trim().split('\n').pop() || 'probe printed no verdict').slice(0, 300) };
  }
}
