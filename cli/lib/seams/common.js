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
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  rmSync,
  cpSync,
  chmodSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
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
const BUNDLE_SKIP_DIRS = new Set(['__pycache__', '.pytest_cache', 'tests']);
const BUNDLE_SKIP_FILES = new Set(['settings.json']);
export const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 120;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** `~/.dashclaw/<runtime>-hooks` */
export function seamHooksDir(homeDir, runtimeId) {
  return join(homeDir, '.dashclaw', `${runtimeId}-hooks`);
}

/**
 * Quote one argument so the SAME string works in sh, cmd.exe and PowerShell.
 * Double quotes are the only quoting all three agree on. Paths under a home
 * directory never contain a double quote, so embedded quotes are refused
 * instead of guessed at.
 */
export function quoteArg(value) {
  const text = String(value);
  if (text.includes('"')) throw new Error(`Cannot safely quote an argument containing a double quote: ${text}`);
  return /^[\w\-.:/@=+,]+$/.test(text) ? text : `"${text}"`;
}

/** `python "<script>" --agent-id "<id>" ...` as one shell safe string. */
export function hookCommand(python, scriptPath, args = []) {
  return [python, `"${scriptPath}"`, ...args.map(quoteArg)].join(' ');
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

/** Write a JSON config, keeping a one time `.dashclaw-bak` copy of the original. */
export function writeJsonConfig(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const backup = `${path}.dashclaw-bak`;
  if (existsSync(path) && !existsSync(backup)) copyFileSync(path, backup);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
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
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (executable && process.platform !== 'win32') chmodSync(path, 0o755);
}

function readConfigForHome(homeDir) {
  try {
    return JSON.parse(readFileSync(join(homeDir, '.dashclaw', 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

function writeConfigForHome(homeDir, config) {
  const dir = join(homeDir, '.dashclaw');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'config.json');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows: best effort */ }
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
    const workDir = join(tmpdir(), `dashclaw-hooks-${process.pid}-${Date.now()}`);
    mkdirSync(workDir, { recursive: true });
    try {
      const zipPath = join(workDir, 'hooks.zip');
      writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
      extractZip(zipPath, workDir);
      const extracted = join(workDir, 'hooks');
      if (!existsSync(join(extracted, 'dashclaw_pretool.py'))) {
        throw new Error('Hook bundle had an unexpected layout (no hooks/dashclaw_pretool.py).');
      }
      mkdirSync(hooksDst, { recursive: true });
      cpSync(extracted, hooksDst, { recursive: true });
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
  endpoint = String(endpoint).replace(/\/+$/, '');
  agentId = (agentId || runtime.defaultAgentId || runtime.id).trim();

  logger.log(`  Preflight: ${endpoint}/api/health ...`);
  await preflight(endpoint, apiKey, { fetchImpl });
  logger.log('  Preflight OK. Instance reachable, key accepted.');

  const python = resolvePythonCommand(pythonProbe);
  if (!python) {
    throw new Error('Python 3 was not found on PATH (tried python3, python). Install Python 3.10 or newer, then re-run.');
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
  writeFileSync(
    hookEnvPath,
    buildHookEnv({ endpoint, apiKey, agentId, hookMode, approvalTimeout })
      .replace('`dashclaw install claude`', `\`dashclaw install ${runtime.id}\``),
    { mode: 0o600 },
  );
  try { chmodSync(hookEnvPath, 0o600); } catch { /* Windows: best effort */ }

  // The saved agentId is the OPERATOR's CLI identity; an agent install never writes its own id there.
  writeConfigForHome(homeDir, { ...saved, baseUrl: endpoint, apiKey });

  const adaptersDir = join(hooksDir, 'adapters');
  return {
    runtime,
    endpoint,
    apiKey,
    agentId,
    homeDir,
    env,
    logger,
    python,
    hooksDir,
    adaptersDir,
    hookEnvPath,
    hookMode,
    approvalTimeout,
    /** Seconds the runtime must let the pre tool hook run: the approval window plus guard time. */
    hookTimeoutSeconds: approvalTimeout + 60,
    /** `python "<adaptersDir>/<script>" --agent-id <id> ...` */
    adapterCommand: (script, extraArgs = []) => hookCommand(python, join(adaptersDir, script), ['--agent-id', agentId, ...extraArgs]),
    /** `python "<hooksDir>/<script>" ...` for the canonical scripts (probe, stop). */
    canonicalCommand: (script, extraArgs = []) => hookCommand(python, join(hooksDir, script), extraArgs),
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
  writeFileSync(ctx.hookEnvPath, text, { mode: 0o600 });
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

/**
 * Run the enforcement liveness probe once against the freshly wired seam and
 * return its verdict. This is the installer's proof: it feeds the runtime's
 * native payload through the command the runtime will run and checks a
 * forbidden write is refused. Never throws; an install is not undone by it.
 */
export function runSeamProbe({ ctx, extraArgs = [], spawn = spawnSync }) {
  const probe = join(ctx.hooksDir, 'enforcement_liveness_probe.py');
  if (!existsSync(probe)) return { verdict: 'unprovable', detail: 'enforcement_liveness_probe.py is not in this hook bundle' };
  const result = spawn(ctx.python, [probe, '--runtime', ctx.runtime.id, '--source', 'install', '--json', ...extraArgs], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...ctx.env, HOME: ctx.homeDir, USERPROFILE: ctx.homeDir },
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
