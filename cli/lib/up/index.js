// cli/lib/up/index.js
//
// Orchestrator for `npx dashclaw up` — composes the up/ primitives into the
// full pipeline (fetch and db together → deps → setup → build → start → connect → open),
// checkpointed and resumable via instance.json.
//
// Three operating modes fall out of the same loop:
//   fresh   — no instance.json: run every step.
//   resume  — partial completed[]: skip done steps, continue from the first gap.
//   boot    — all six steps done: skip everything up to start, then start+open.
//
// Every effect is injectable via `deps` so the orchestrator is unit-testable
// without touching the network, Docker, or a real Next server.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { STEPS, loadInstance, saveInstance, checkpoint } from './instance.js';
import { resolveAppVersion, downloadAndExtract } from './fetch-app.js';
import { loadBinaries } from './pg-runtime.js';
import { dockerStatusSync, chooseDbMode, embeddedFirst, embeddedUnsupported, ownDatabaseUrl, provisionDatabase } from './db.js';
import { stopRecordedEmbedded } from './embedded.js';
import {
  installDeps, buildApp, startServer, waitForHealth, probeServerHealth, openBrowser, winSafeSpawnArgs, choosePort,
} from './run.js';
import { fireFirstHold, watchFirstHold } from './first-hold.js';
import {
  fetchPrebuiltApp, detectPrebuilt, prebuiltSetupCommand, commandLooksLikePrebuiltServer, satisfiesNodeRange,
} from './prebuilt.js';
import { appPlatformVersion } from '../version.js';
import { installClaude } from '../claude/install.js';
import { parseUpArgs } from './args.js';
import { ask } from '../config.js';

/**
 * Every process on a Linux or macOS machine as { pid, ppid, pgid }. Linux reads
 * /proc (slim container images ship no `ps`); everything else asks `ps`.
 */
export function listPosixProcesses() {
  const table = [];
  if (process.platform === 'linux') {
    try {
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
          // "pid (comm) state ppid pgrp ...": comm may hold spaces or ")".
          const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
          const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          table.push({ pid: Number(name), ppid: Number(rest[1]), pgid: Number(rest[2]) });
        } catch { /* exited while we were reading */ }
      }
      if (table.length) return table;
    } catch { /* no /proc: fall through to ps */ }
  }
  const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 10_000 });
  if (result.status !== 0) return table;
  for (const line of String(result.stdout).split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (Number.isSafeInteger(pid) && pid > 0) table.push({ pid, ppid, pgid });
  }
  return table;
}

/** Every descendant of rootPid, as { pid, pgid } rows. */
export function posixDescendants(rootPid, table = listPosixProcesses()) {
  const found = [];
  const queue = [Number(rootPid)];
  const seen = new Set(queue);
  while (queue.length) {
    const parent = queue.shift();
    for (const row of table) {
      if (row.ppid !== parent || seen.has(row.pid)) continue;
      seen.add(row.pid);
      found.push(row);
      queue.push(row.pid);
    }
  }
  return found;
}

/**
 * Signal a process and everything under it.
 *
 * Windows: `process.kill` only reaches the one pid, taskkill /T walks the tree.
 *
 * Linux and macOS: the server is started as the leader of its own process
 * group (see startServer), so one signal to the group reaches all of it. A pid
 * that leads no group (a server recorded by an older CLI was an npx wrapper
 * inside the caller's group, and the real Next process lived two levels below
 * it) is signalled together with each of its descendants instead. The
 * descendants are listed BEFORE the first signal: a child whose parent has
 * died is re-parented and can no longer be found from the root.
 *
 * Throws when nothing could be signalled (code ESRCH when nothing was there).
 */
export function killTree(pid, signal = 'SIGTERM', {
  platform = process.platform,
  kill = (target, sig) => process.kill(target, sig),
  taskkill = (args) => spawnSync('taskkill', args, { stdio: 'ignore' }),
  descendants = posixDescendants,
} = {}) {
  const root = Number(pid);
  // -1 addresses every process the user may signal, and 0 or 1 are never ours.
  if (!Number.isSafeInteger(root) || root <= 1) throw new Error(`Refusing to signal pid ${pid}.`);
  if (platform === 'win32') {
    const result = taskkill(['/pid', String(root), '/T', '/F']);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`taskkill failed for pid ${root} (exit ${result.status}).`);
    return;
  }
  const below = descendants(root);
  let delivered = false;
  let refused = null;
  const send = (target) => {
    try { kill(target, signal); delivered = true; return true; } catch (e) {
      if (e.code !== 'ESRCH') refused = e;
      return false;
    }
  };
  const groupSignalled = send(-root);
  if (!groupSignalled) send(root);
  for (const row of below) {
    if (!(groupSignalled && row.pgid === root)) send(row.pid);
  }
  if (!delivered) throw refused ?? Object.assign(new Error(`No process ${root} to stop.`), { code: 'ESRCH' });
}

/** First line of a message, for one-line warnings. */
function firstLine(text) {
  return String(text ?? '').split(/\r?\n/)[0].trim();
}

/**
 * Resolve the base state directory from parsed args.
 * Exported so upCommand + cmdDown can unit-test the wiring without spawning.
 */
export function resolveBaseDir(args) {
  return args.dir ?? join(homedir(), '.dashclaw');
}

// Watchdog for the setup child. The child only runs migrations + a status
// check here (install and build are the orchestrator's steps), so 10 minutes
// is far beyond any healthy run.
export const SETUP_TIMEOUT_MS = 10 * 60_000;

/**
 * Mask secrets the setup child prints for interactive users before its lines
 * reach any log — CI uploads up.log as an artifact on failure, and operators
 * paste `dashclaw up` scrollback into issues.
 */
export function scrubSetupLine(line) {
  return String(line)
    .replace(/oc_live_[A-Za-z0-9]+/g, 'oc_live_***')
    .replace(/(password[^:\n]*:\s*)\S+/gi, '$1***');
}

/** Shared success/failure interpretation of the finished setup child. */
function parseSetupResult({ status, stdout, stderrTail }) {
  const lines = String(stdout).split('\n').map((l) => l.trim()).filter(Boolean);
  let parsed = null;
  if (lines.length) {
    try { parsed = JSON.parse(lines[lines.length - 1]); } catch {
      throw new Error(`Setup output was not parseable JSON. Last line: ${lines[lines.length - 1]}`);
    }
  }
  if (status !== 0 || parsed?.ok === false) {
    const detail = parsed?.error
      || scrubSetupLine(String(stderrTail || '').slice(-2000).trim())
      || `setup exited ${status}`;
    throw new Error(`Setup failed: ${detail}`);
  }
  if (!parsed) throw new Error('Setup produced no parseable JSON output.');
  return parsed;
}

/**
 * Which lines of setup's output `up` repeats. Setup also serves people who run
 * it by hand from a checkout, so it closes with a summary, "Start the app:
 * npm run dev" and a key snippet. Inside `up` that is 40 lines of wrong advice
 * right above the one line that matters. Progress, warnings and failures all
 * stay, and so does the whole closing report when setup did not finish.
 *
 * @returns {(line: string) => boolean} stateful: feed it every line in order
 */
export function setupLineFilter() {
  let finished = false;
  let migrating = false;
  return (line) => {
    const text = line.trim();
    if (/^Setup Complete$/.test(text)) finished = true;
    if (/^\[(warn|fail|error)\]|\b(error|failed)\b/i.test(text)) return true;
    if (finished) return false;
    if (/^=+$/.test(text) || text === 'DashClaw Setup') return false;
    if (/^(API Key|API key|Dashboard URL)\b|^oc_live_|^DashClaw needs a dashboard sign-in method/.test(text)) return false;
    if (/Running database migrations/.test(text)) migrating = true;
    else if (/All migrations completed/.test(text)) migrating = false;
    // One line per migration is noise when they pass. A stuck one is named by
    // the watchdog, a failed one by its own line.
    else if (migrating && /^\[ok\] /.test(text)) return false;
    return true;
  };
}

/**
 * Run the app's setup script as a streamed async child, contract:
 *   node --import tsx scripts/setup.mjs --yes --json --database-url <url>
 * prints EXACTLY ONE JSON line on stdout: {ok:true, apiKey, adminPassword} or
 * {ok:false, error} with a non-zero exit. We parse the LAST stdout line.
 *
 * The child's stderr (its progress output) streams through to the logger as
 * it happens. The spawnSync predecessor buffered it until exit, which turned
 * a hung migration into a silent 20-minute mystery (observed live on macOS
 * CI: up.log ended at "Running setup" with zero evidence of which step hung).
 * A watchdog kills the child after timeoutMs and reports the last activity —
 * a stuck spinner frame names the exact migration that wedged.
 *
 * @param {object} opts
 * @param {string} opts.appDir
 * @param {string} opts.databaseUrl
 * @param {number} [opts.port]        server port; passed on as --port when it is not 3000
 * @param {object} [opts.logger]
 * @param {Function} [opts.spawn]     injectable async spawn for testing (default: spawn)
 * @param {number}   [opts.timeoutMs] watchdog (default SETUP_TIMEOUT_MS)
 * @param {Function} [opts.kill]      injectable process killer (default killTree)
 * @returns {Promise<object>} the parsed JSON result
 */
export function runSetupScriptReal({
  appDir, databaseUrl, port = null, logger = console,
  spawn: spawnFn = spawn, timeoutMs = SETUP_TIMEOUT_MS, kill = killTree,
  prebuilt = detectPrebuilt(appDir),
}) {
  logger.error('-> Running setup (migrations + first admin) ...');
  // Windows shell handling (npm-style .cmd resolution + DEP0190 avoidance)
  // lives in winSafeSpawnArgs.
  // A prebuilt bundle carries setup as plain JavaScript: no tsx loader.
  const safe = winSafeSpawnArgs('node', prebuilt?.ok ? prebuiltSetupCommand({ manifest: prebuilt.manifest, databaseUrl, port }).args : [
    '--import', 'tsx', 'scripts/setup.mjs',
    '--yes', '--json', '--database-url', databaseUrl,
    // The orchestrator owns install (step 2) and build (step 5); skip them
    // inside setup.mjs to avoid doing both twice on a fresh install.
    '--skip-install', '--skip-build',
    // Off the default port, setup has to write the matching local URL
    // (NEXTAUTH_URL) into .env.local.
    ...(port && Number(port) !== 3000 ? ['--port', String(port)] : []),
  ]);
  return new Promise((resolve, reject) => {
    let child;
    try {
      // stdin MUST be 'ignore': the default open pipe makes any stray readline
      // prompt in the child hang forever (observed: 12-minute silent hang).
      child = spawnFn(safe.cmd, safe.args, {
        cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'], ...safe.opts,
      });
    } catch (e) {
      reject(e);
      return;
    }

    let stdout = '';
    let stderrTail = '';
    let pending = '';
    const wanted = setupLineFilter();
    const logStderr = (data) => {
      stderrTail = (stderrTail + data).slice(-4000);
      pending += data;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const raw of lines) {
        // A carriage return without a newline is a spinner frame updating in
        // place; only the part after the last \r is what a terminal shows.
        const line = raw.slice(raw.lastIndexOf('\r') + 1).trimEnd();
        if (line && wanted(line)) logger.error(`   ${scrubSetupLine(line)}`);
      }
    };
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => logStderr(String(d)));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // The pending fragment is the evidence: a stuck spinner frame names the
      // migration that hung (e.g. "/ Running auto-migrate... (600s)").
      const lastFrame = pending.slice(pending.lastIndexOf('\r') + 1).trim();
      try { kill(child.pid); } catch { /* already gone */ }
      reject(new Error(
        `Setup did not finish within ${Math.round(timeoutMs / 60_000)} minutes — killed. `
        + (lastFrame
          ? `Last activity: ${scrubSetupLine(lastFrame)}`
          : 'It produced no output at the moment it was killed.'),
      ));
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      if (!timedOut) reject(e);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      if (timedOut) return; // already rejected by the watchdog
      if (pending) logStderr('\n'); // flush the final unterminated line
      try {
        resolve(parseSetupResult({ status, stdout, stderrTail }));
      } catch (e) {
        reject(e);
      }
    });
  });
}

/**
 * Every version lives in its own folder. Without the previous .env.local, setup
 * mints a new ENCRYPTION_KEY, and settings saved with the old one can no longer
 * be read. A file already in the new folder is never replaced.
 */
export function carryEnvFile(previousAppDir, appDir) {
  if (!previousAppDir) return;
  const from = join(previousAppDir, '.env.local');
  const to = join(appDir, '.env.local');
  if (existsSync(from) && !existsSync(to)) copyFileSync(from, to);
}

/**
 * Rewrites the DATABASE_URL line in the app's .env.local after the local DB
 * legitimately moved ports. Best-effort: a missing file or line is left alone
 * (setup will write it on its next run).
 */
export function rewriteEnvDatabaseUrl(appDir, databaseUrl, logger = console) {
  const envPath = join(appDir, '.env.local');
  try {
    if (!existsSync(envPath)) return;
    const src = readFileSync(envPath, 'utf8');
    if (!/^DATABASE_URL=.*$/m.test(src)) return;
    writeFileSync(envPath, src.replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${databaseUrl}`));
    logger.error(`[ok] Updated DATABASE_URL in ${envPath}`);
  } catch (e) {
    logger.error(`[warn] Could not update ${envPath}: ${e.message} — update DATABASE_URL manually.`);
  }
}

/**
 * Keep the app's local URL (NEXTAUTH_URL in .env.local) on the port the server
 * really uses. Setup writes it for the port it was given, so this only acts
 * when the port moved afterwards (the saved one was taken on a later run) or
 * the app's setup script predates its --port flag. Only a localhost URL is
 * ever rewritten: a deployment URL the operator set is theirs. Returns true
 * when the file changed.
 */
export function syncEnvLocalPort(appDir, port, logger = console) {
  const envPath = join(appDir, '.env.local');
  try {
    if (!existsSync(envPath)) return false;
    const src = readFileSync(envPath, 'utf8');
    const match = src.match(/^NEXTAUTH_URL=(["']?)http:\/\/(localhost|127\.0\.0\.1)(?::(\d+))?\/?\1\s*$/m);
    if (!match || Number(match[3] ?? 80) === Number(port)) return false;
    writeFileSync(envPath, src.replace(match[0], `NEXTAUTH_URL=http://${match[2]}:${port}`));
    logger.error(`[ok] Updated NEXTAUTH_URL in ${envPath} to port ${port}`);
    return true;
  } catch (e) {
    logger.error(`[warn] Could not update NEXTAUTH_URL in ${envPath}: ${e.message}`);
    return false;
  }
}

/**
 * Mint a one-time browser sign-in token into the app's .env.local, BEFORE the
 * server starts (Next reads .env.local at boot). The server consumes it on
 * first use (app/api/auth/local); the 15-minute expiry bounds replay. This is
 * what lets `dashclaw up` open a browser that lands already signed in instead
 * of a login form asking for a password the user never saw.
 * Best-effort: returns null (→ fall back to /setup) when .env.local is absent.
 */
export function mintLoginToken(appDir, logger = console) {
  try {
    const envPath = join(appDir, '.env.local');
    if (!existsSync(envPath)) return null;
    const token = randomBytes(24).toString('base64url');
    const line = `DASHCLAW_LOGIN_OTT=${token}.${Date.now() + 15 * 60_000}`;
    const src = readFileSync(envPath, 'utf8');
    const out = /^DASHCLAW_LOGIN_OTT=.*$/m.test(src)
      ? src.replace(/^DASHCLAW_LOGIN_OTT=.*$/m, line)
      : `${src}${src.endsWith('\n') || src === '' ? '' : '\n'}${line}\n`;
    writeFileSync(envPath, out);
    return token;
  } catch (e) {
    logger.error(`[warn] Could not mint a browser sign-in link: ${e.message} — sign in with the admin password instead.`);
    return null;
  }
}

/** Default process-liveness probe: signal 0 succeeds iff the pid exists. */
export function defaultProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Liveness of a server and anything left of its process group: on Linux and
 * macOS a group outlives its leader while any member remains.
 */
export function defaultTreeAlive(pid) {
  if (process.platform !== 'win32' && Number(pid) > 1) {
    try { process.kill(-pid, 0); return true; } catch { /* no such group: ask about the pid itself */ }
  }
  return defaultProcessAlive(pid);
}

/** Read the recorded process command without executing through a shell. */
export function readProcessCommand(pid) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return '';
  if (process.platform === 'win32') {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${numericPid}'; if ($p) { [Console]::Out.Write($p.CommandLine) }`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    return result.status === 0 ? String(result.stdout || '').trim() : '';
  }
  if (process.platform === 'linux') {
    // /proc first: slim container images ship no `ps`.
    try {
      const raw = readFileSync(`/proc/${numericPid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      if (raw) return raw;
    } catch { /* fall through to ps */ }
  }
  const result = spawnSync('ps', ['-p', String(numericPid), '-o', 'command='], {
    encoding: 'utf8', timeout: 10_000,
  });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

/** Working directory of a process, or '' where it cannot be read (Windows). */
export function readProcessCwd(pid) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return '';
  if (process.platform === 'linux') {
    try { return readlinkSync(`/proc/${numericPid}/cwd`); } catch { return ''; }
  }
  if (process.platform === 'darwin') {
    const result = spawnSync('lsof', ['-a', '-d', 'cwd', '-p', String(numericPid), '-Fn'], {
      encoding: 'utf8', timeout: 10_000,
    });
    const line = String(result.stdout || '').split('\n').find((l) => l.startsWith('n'));
    return result.status === 0 && line ? line.slice(1).trim() : '';
  }
  return '';
}

// Once it is listening, Next replaces its command line with this title on
// Linux and macOS, so the launch arguments (and the port) are no longer there.
const NEXT_SERVER_TITLE = /^next-server(?:\s|$)/;

/**
 * Does this command line belong to a DashClaw server on `port`? Two shapes:
 * the launch form (`next start -p <port>`, through node, npx or cmd.exe), which
 * must name the exact recorded port, and the `next-server (v...)` title Next
 * gives the running process. The title carries no port, so callers pair it
 * with the working directory (serverOwnershipProblem) or the health check.
 */
export function commandLooksLikeDashClawServer(command, port) {
  const text = String(command || '').trim();
  if (NEXT_SERVER_TITLE.test(text)) return true;
  // A prebuilt bundle starts through its own entry file (Windows keeps the launch line).
  if (commandLooksLikePrebuiltServer(text, port)) return true;
  if (!/(?:^|[\\/\s"'])next(?:\.cmd)?(?:[\\/][^\s"']*)?["']?\s+start(?:\s|$)/i.test(text)) return false;
  const escapedPort = String(port).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)(?:-p|--port)(?:=|\\s+)${escapedPort}(?=$|[\\s"'])`, 'i').test(text);
}

function samePath(a, b) {
  const real = (p) => { try { return realpathSync(p); } catch { return String(p); } };
  return real(a) === real(b);
}

/**
 * Why a live pid should NOT be treated as this install's server, or null when
 * the evidence agrees. `allowUnreadable` accepts a pid whose command cannot be
 * read at all (no ps, no /proc): `down` would otherwise stop nothing there.
 */
export function serverOwnershipProblem({
  pid, port, appDir, allowUnreadable = false,
  processCommand = readProcessCommand,
  processCwd = readProcessCwd,
}) {
  const command = processCommand(pid);
  if (!command && allowUnreadable) return null;
  if (!commandLooksLikeDashClawServer(command, port)) {
    return `its command does not match the recorded DashClaw server on port ${port}`;
  }
  if (NEXT_SERVER_TITLE.test(String(command).trim()) && appDir) {
    const cwd = processCwd(pid);
    if (cwd && !samePath(cwd, appDir)) return `it runs from ${cwd}, not from the recorded app directory ${appDir}`;
  }
  return null;
}

async function waitForProcessExit(pid, processAlive, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (processAlive(pid)) throw new Error(`Process ${pid} did not stop within ${timeoutMs}ms.`);
}

/**
 * Stop a process we have already established belongs to this CLI invocation:
 * ask first (SIGTERM lets Next close its listener), and if it is still there
 * when the grace period ends, end it for certain. A server that ignores the
 * polite signal must not keep the port.
 */
export async function stopProcess(pid, {
  kill = killTree,
  processAlive = defaultTreeAlive,
  timeoutMs = 5000,
  forceTimeoutMs = 3000,
} = {}) {
  if (!processAlive(pid)) return;
  try { kill(pid); } catch (error) {
    if (processAlive(pid)) throw error;
  }
  try {
    await waitForProcessExit(pid, processAlive, timeoutMs);
  } catch {
    try { kill(pid, 'SIGKILL'); } catch { /* it went away in between */ }
    await waitForProcessExit(pid, processAlive, forceTimeoutMs);
  }
}

/**
 * Stop a previously recorded server only after command and health evidence
 * agree with instance.json. A recycled pid or unrelated process is refused.
 */
export async function stopOwnedServer({
  pid,
  appDir,
  port,
  expectedVersion,
  baseUrl,
  processAlive = defaultProcessAlive,
  processCommand = readProcessCommand,
  processCwd = readProcessCwd,
  healthProbe = probeServerHealth,
  kill = killTree,
}) {
  if (!processAlive(pid)) return;
  const problem = serverOwnershipProblem({ pid, port, appDir, processCommand, processCwd });
  if (problem) throw new Error(`Refusing to stop pid ${pid}: ${problem}.`);
  if (!expectedVersion) {
    throw new Error(`Refusing to stop pid ${pid}: the served version for ${appDir || 'the recorded app'} cannot be verified.`);
  }
  let health;
  try {
    health = await healthProbe({ baseUrl });
  } catch (error) {
    throw new Error(`Refusing to stop pid ${pid}: ${baseUrl}/api/health could not verify ownership (${error.message}).`);
  }
  const servedVersion = health?.body?.version;
  if (servedVersion !== expectedVersion) {
    throw new Error(
      `Refusing to stop pid ${pid}: ${baseUrl} serves version ${servedVersion ?? 'unknown'}, expected ${expectedVersion}.`,
    );
  }
  await stopProcess(pid, { kill, processAlive });
}

/**
 * Stop a recorded server that is alive but no longer answering on the port
 * this run uses (hung, or left on a port we are moving away from). A pid that
 * is not provably ours is left alone.
 */
export async function stopStaleServer({ pid, port, appDir }) {
  if (serverOwnershipProblem({ pid, port, appDir })) return false;
  await stopProcess(pid);
  return true;
}

function instanceServedVersion(inst) {
  if (inst?.version && inst.version !== 'source') return inst.version;
  if (!inst?.appDir) return null;
  // A source build keeps serving the version it was built with, even after the
  // checkout moves on, so the number recorded at build time wins.
  return inst.builtVersion ?? appPlatformVersion(inst.appDir);
}

/** The real effect wiring — swapped wholesale by tests. */
export function realDeps() {
  return {
    resolveAppVersion,
    fetchPrebuiltApp,
    detectPrebuilt,
    downloadAndExtract,
    installDeps,
    chooseDbMode,
    provisionDatabase,
    embeddedUnsupported,
    ownDatabaseUrl,
    runSetupScript: runSetupScriptReal,
    mintLoginToken,
    buildApp,
    startServer,
    waitForHealth,
    installClaude,
    openBrowser,
    promptFn: ask,
    logger: console,
    dockerStatus: dockerStatusSync,
    embeddedFirst,
    processAlive: defaultProcessAlive,
    stopServer: stopOwnedServer,
    stopStartedServer: stopProcess,
    stopEmbedded: stopRecordedEmbedded,
    stopStaleServer,
    choosePort,
    syncEnvLocalPort,
    fireFirstHold,
    watchFirstHold,
  };
}

/**
 * Settings in the shell win over the ones an install writes, so keys left over
 * from another DashClaw send this machine's agents there. One line that says
 * so, or null.
 */
export function shellSettingsNote({ baseUrl, apiKey, env = process.env }) {
  const differs = (value, own) => value && own && value.trim().replace(/\/+$/, '') !== own;
  const names = [
    differs(env.DASHCLAW_BASE_URL, baseUrl) && 'DASHCLAW_BASE_URL',
    differs(env.DASHCLAW_API_KEY, apiKey) && 'DASHCLAW_API_KEY',
  ].filter(Boolean);
  return names.length === 0 ? null
    : `[note] Your shell sets ${names.join(' and ')} for another DashClaw, and agents follow the shell. Remove ${names.length > 1 ? 'them' : 'it'} there, or your agents will not reach this one.`;
}

/**
 * The closing lines of `up`: what was caught, where to answer it, what to do
 * next. Kept short. The last line keeps its "Done. First steps" opening
 * because scripts wait for it to know `up` has finished.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {object|null} opts.firstHold   the demonstration held in THIS run, or null
 * @param {string|null} opts.signInUrl   one-time sign-in link to print, or null
 * @param {boolean} opts.browserOpened   the browser is being opened on the same page
 * @param {'installed'|'already'|'none'} opts.claude  state of the Claude Code hooks
 */
export function closingLines({ baseUrl, firstHold = null, signInUrl = null, browserOpened = false, claude = 'none' }) {
  const lines = [];
  if (firstHold) {
    lines.push('');
    const what = `a simulated \`${firstHold.command}\` is waiting for your decision.`;
    const ownRules = {
      demo: ' Your own rules would have let it through.',
      blocked: ' Your own rules block this outright, so a real agent would be stopped without asking you.',
      unknown: '',
    }[firstHold.heldBy];
    lines.push(ownRules === undefined
      ? `Caught: ${what} Nothing was run.`
      : `Held as a demonstration: ${what}${ownRules} Nothing was run.`);
    lines.push(`Allow or deny it: ${baseUrl}/approvals${browserOpened ? '   (opening in your browser now)' : ''}`);
  }
  if (signInUrl) lines.push(`Sign in (link valid ~15 min, single use): ${signInUrl}`);
  const others = `Other agents connect at ${baseUrl}/connect`;
  if (claude === 'installed') {
    lines.push(`Done. First steps: restart Claude Code and its risky commands are held the same way. ${others}`);
  } else if (claude === 'already') {
    lines.push(`Done. First steps: Claude Code is already connected. ${others}`);
  } else {
    lines.push(`Done. First steps: connect your agent at ${baseUrl}/connect`);
  }
  return lines;
}

/**
 * Run (or resume, or boot) a local DashClaw instance.
 *
 * @param {object} opts
 * @param {object} opts.args      parsed up args (yes, noBrowser, noDemo, db, port, sourceDir, update)
 * @param {string} [opts.baseDir] state + data dir (default ~/.dashclaw)
 * @param {object} [opts.deps]    injected effects (default realDeps())
 * @returns {Promise<{ child, stopDb, baseUrl, reusedServer }>}
 */
export async function runUp({ args, baseDir = join(homedir(), '.dashclaw'), deps = realDeps() }) {
  const { logger } = deps;
  if (!satisfiesNodeRange(deps.nodeVersion ?? process.version, '>=20.9.0')) {
    throw new Error(`DashClaw needs Node 20.9 or newer, and this is Node ${deps.nodeVersion ?? process.version}. Install a current one from https://nodejs.org and run this again.`);
  }

  let inst = loadInstance(baseDir) ?? { completed: [] };
  let updatePrevious = null;
  // Set once this run has started a database nothing else uses yet, cleared
  // when the server it was started for is healthy. A failure in between must
  // not leave a Postgres running that the user never saw start.
  let stopUnusedDb = null;
  if (args.update) {
    const previousPort = inst.port ?? 3000;
    if (inst.pid && deps.processAlive(inst.pid)) {
      await deps.stopServer({
        pid: inst.pid,
        appDir: inst.appDir,
        port: previousPort,
        expectedVersion: instanceServedVersion(inst),
        baseUrl: `http://localhost:${previousPort}`,
      });
      // The terminal that ran that server now stops its database. Finish that
      // here, or this run could find the database up and lose it a moment later.
      if (inst.embedded) deps.stopEmbedded?.(inst.embedded);
    }
    updatePrevious = inst.appDir ? {
      previousVersion: inst.version ?? null,
      previousAppDir: inst.appDir,
    } : null;
    inst = saveInstance(baseDir, {
      completed: [],
      pid: null,
      update: updatePrevious ? { state: 'in_progress', ...updatePrevious } : null,
    });
  }
  const done = (step) => inst.completed.includes(step);

  // The port is settled before anything is written with it (instance.json,
  // NEXTAUTH_URL, the hook endpoint, every printed link). A port another
  // program holds is never fought over: see choosePort. Our own recorded
  // server on that port is not "another program": the start step reuses it.
  const savedPort = inst.port ?? null;
  let port = args.port ?? savedPort ?? 3000;
  let baseUrl = `http://localhost:${port}`;
  const ownServerOnPort = () => Boolean(inst.pid && deps.processAlive(inst.pid)
    && (inst.process?.port ?? savedPort ?? 3000) === port);
  const claimPort = async () => {
    if (!deps.choosePort || ownServerOnPort()) return;
    port = await deps.choosePort({ port, explicit: args.port != null, logger });
    baseUrl = `http://localhost:${port}`;
  };
  await claimPort();
  if (inst.appDir && inst.port !== port) inst = saveInstance(baseDir, { port });
  // Hooks installed for the old address would keep calling it.
  const portMovedFromSaved = savedPort !== null && savedPort !== port;

  try {

  // Asking Docker is slow, so it is asked only when the answer picks the database.
  const picksDb = !inst.dbMode && !args.db && !deps.ownDatabaseUrl?.();
  const dockerStatus = picksDb && !deps.embeddedFirst?.() ? deps.dockerStatus() : 'not_asked';
  const dockerAvailable = dockerStatus === 'ready';

  // 0. Say so now, not after the download, when no database could be started.
  if (!done('db_ready') && !inst.dbMode && (args.db === 'embedded' || (picksDb && !dockerAvailable))) {
    const cannotRun = deps.embeddedUnsupported?.();
    if (cannotRun) throw new Error(cannotRun);
  }

  // 1. app_fetched ----------------------------------------------------------
  let appDir = inst.appDir;
  const fetchApp = async () => {
    if (done('app_fetched')) return;
    const version = args.sourceDir ? 'source' : await deps.resolveAppVersion();
    // A prebuilt bundle of this release comes first: it is already installed
    // and built. null (none published, wrong checksum, does not fit this
    // machine, opted out) means the source tarball, as before.
    const pre = args.sourceDir ? null : await deps.fetchPrebuiltApp?.({ version, baseDir, logger });
    appDir = args.sourceDir ?? pre?.appDir ?? await deps.downloadAndExtract({ version, baseDir, logger });
    // inst.update covers an update that was interrupted and resumed by a plain `up`.
    carryEnvFile(updatePrevious?.previousAppDir ?? inst.update?.previousAppDir, appDir);
    inst = saveInstance(baseDir, { version, appDir, port });
    inst = checkpoint(baseDir, 'app_fetched');
  };

  // 2. db_ready -------------------------------------------------------------
  // provisionDatabase is idempotent and restarts a stopped DB, so we call it
  // every run (including boot) for docker/embedded — but url-mode has no DB
  // process to start, and re-prompting on every resume (or under --yes/non-TTY)
  // is both wrong and hangs. Reuse the saved URL when db_ready is already
  // checkpointed and inst.databaseUrl is set.
  let dbMode = inst.dbMode ?? await deps.chooseDbMode({
    flagDb: args.db, dockerAvailable, dockerStatus,
    yes: args.yes, promptFn: deps.promptFn, logger,
  });
  const provision = (mode) => deps.provisionDatabase({
    mode, baseDir, promptFn: deps.promptFn, logger, update: Boolean(args.update),
    savedDatabaseUrl: inst.databaseUrl,
    // The built in Postgres runs detached, so it outlives this process when that
    // is stopped at any moment from here on; `dashclaw down` needs this to stop it.
    onStart: (embedded) => { inst = saveInstance(baseDir, { embedded }); },
  });
  // Docker was picked FOR the user (first run, --yes, no --db flag): if it
  // cannot start a container after all (image pull blocked, socket
  // permissions, a daemon that died since the probe) the promise is still one
  // command, so carry on with embedded Postgres. A mode the user chose, or one
  // a previous run saved (its data lives in that Docker volume), is never
  // swapped silently.
  const dockerWasAutoPicked = dbMode === 'docker' && !inst.dbMode && !args.db && Boolean(args.yes);
  let db;
  const startDb = async () => {
    if (dbMode === 'url' && done('db_ready') && inst.databaseUrl) {
      db = { databaseUrl: inst.databaseUrl, stop: async () => {} };
    } else {
      try {
        db = await provision(dbMode);
      } catch (e) {
        if (dockerWasAutoPicked) {
          logger.error(`[warn] Docker Postgres could not start (${firstLine(e.message)}). Using embedded Postgres instead.`);
          dbMode = 'embedded';
          db = await provision(dbMode);
        } else if (dbMode === 'docker') {
          throw new Error(
            `${e.message}\nDocker could not start the database. Start Docker and run this again, `
            + 'or run it with --db embedded to use the built-in Postgres (no Docker needed).',
          );
        } else {
          throw e;
        }
      }
    }
    if (!done('db_ready')) {
      inst = saveInstance(baseDir, { dbMode, databaseUrl: db.databaseUrl });
      inst = checkpoint(baseDir, 'db_ready');
    }
  };

  // The database does not need the app, so it starts while the app downloads.
  // Questions come before either: no prompt appears between progress lines, and
  // someone who has answered can walk away.
  const starting = startDb();
  if (dbMode === 'url') await starting; // it may ask for the address
  const both = await Promise.allSettled([fetchApp(), starting]);
  // A server from an earlier run that is still alive shares this database, so
  // then it stays up whatever happens here.
  if (db && !(inst.pid && deps.processAlive(inst.pid))) stopUnusedDb = db.stop;
  const failed = both.find((step) => step.status === 'rejected');
  if (failed) throw failed.reason;
  // One that was already running may be recorded by an older CLI, or not at all.
  if (db.embedded && JSON.stringify(db.embedded) !== JSON.stringify(inst.embedded ?? null)) {
    inst = saveInstance(baseDir, { embedded: db.embedded });
  }
  // Provisioning is authoritative: if the DB legitimately moved ports (its old
  // port got taken and the container was recreated), chase the move — update
  // the saved URL and the app's .env.local so the server doesn't point at a
  // stranger's Postgres.
  if (db.databaseUrl && inst.databaseUrl && db.databaseUrl !== inst.databaseUrl) {
    logger.error(`[warn] Database URL changed (${inst.databaseUrl} -> ${db.databaseUrl}) — updating saved config.`);
    inst = saveInstance(baseDir, { databaseUrl: db.databaseUrl });
    if (done('setup_done') && appDir) rewriteEnvDatabaseUrl(appDir, db.databaseUrl, logger);
  }
  const databaseUrl = db.databaseUrl ?? inst.databaseUrl;

  // Asked of the folder itself on every run, so a resume, a rollback to an
  // older folder (--source-dir) and a bundle given through
  // DASHCLAW_APP_TARBALL all take the same path.
  const prebuilt = deps.detectPrebuilt?.(appDir) ?? null;
  if (prebuilt && !prebuilt.ok) {
    throw new Error(`The prebuilt app at ${appDir} cannot run on this machine: ${prebuilt.reason}.`);
  }
  if ((inst.prebuilt ?? null) !== (prebuilt?.manifest.target ?? null)) {
    inst = saveInstance(baseDir, { prebuilt: prebuilt?.manifest.target ?? null });
  }

  // 3. deps_installed -------------------------------------------------------
  if (!done('deps_installed')) {
    if (!prebuilt) deps.installDeps(appDir, logger);
    inst = checkpoint(baseDir, 'deps_installed');
  }

  // 4. setup_done -----------------------------------------------------------
  let apiKey = inst.apiKey;
  if (!done('setup_done')) {
    const out = await deps.runSetupScript({ appDir, databaseUrl, port, logger });
    if (out.ok === false) throw new Error(out.error || 'Setup failed.');
    apiKey = out.apiKey;
    inst = saveInstance(baseDir, { apiKey });
    // setup.mjs prints the password to ITS stderr, but runSetupScript pipes
    // (and on success discards) that stream — so this line is the one place
    // the operator ever sees it. It is also saved to <appDir>/.env.local.
    if (out.adminPassword) {
      logger.log(`[ok] Dashboard admin password: ${out.adminPassword}   (also saved to ${join(appDir, '.env.local')})`);
    }
    inst = checkpoint(baseDir, 'setup_done');
  }

  // 5. built ----------------------------------------------------------------
  if (!done('built')) {
    if (!prebuilt) deps.buildApp(appDir, logger);
    inst = saveInstance(baseDir, {
      builtVersion: args.sourceDir ? appPlatformVersion(appDir) : null,
    });
    inst = checkpoint(baseDir, 'built');
  }

  // 6. start (skipped when a previously-recorded server pid is still live)
  // Without this check, a second `dashclaw up` would spawn a duplicate
  // `next start` on the same port; the duplicate fails to bind, waitForHealth
  // passes against the ORIGINAL, and upCommand's child.on('exit') fires
  // immediately → stopDb → exits, orphaning the original server.
  let child;
  let reusedServer = false;
  if (inst.pid && deps.processAlive(inst.pid)) {
    try {
      // A live server answers at once; a recycled pid must not cost a minute.
      await deps.waitForHealth({ baseUrl, timeoutMs: 15_000 });
      // Original server is alive and healthy — reuse it.
      logger.log(`[ok] Reusing server already running on :${port} (pid ${inst.pid})`);
      child = { pid: inst.pid, on: () => {} };
      reusedServer = true;
    } catch {
      // Alive but not answering here. When it is provably our own server
      // (hung, or still on a port this run moved away from) it is stopped so
      // the fresh start below gets a free port; any other pid is left alone.
      try {
        await deps.stopStaleServer?.({
          pid: inst.pid,
          port: inst.process?.port ?? savedPort ?? port,
          appDir: inst.process?.appDir ?? appDir,
        });
      } catch { /* the port check below reports a port that is still taken */ }
      inst = saveInstance(baseDir, { pid: null, process: null });
    }
  }
  // One-time browser sign-in: only mintable for a server WE are about to start
  // (Next reads .env.local at boot; a reused server would never see the token).
  let loginToken = null;
  if (!reusedServer) {
    // Asked again right before binding: installing and building took minutes,
    // and the recorded server (if any) is gone now.
    const portBeforeStart = port;
    await claimPort();
    if (port !== portBeforeStart) inst = saveInstance(baseDir, { port });
    // Next reads .env.local at boot, so the local URL is corrected before it.
    deps.syncEnvLocalPort?.(appDir, port, logger);
    loginToken = deps.mintLoginToken?.(appDir, logger) ?? null;
    child = deps.startServer({ appDir, port, logger });
    inst = saveInstance(baseDir, {
      pid: child.pid,
      process: { appDir, port, version: instanceServedVersion(inst) },
    });
    try {
      // `child` lets the wait end the moment the server process exits, with
      // its last output, instead of running out the full timeout.
      await deps.waitForHealth({ baseUrl, expectedVersion: instanceServedVersion(inst), child });
    } catch (e) {
      // Never healthy: stop whatever is left of the server and clear the stale
      // pid so the next `dashclaw up` doesn't try to resume a dead process.
      try {
        await (deps.stopStartedServer ?? stopProcess)(child.pid);
        saveInstance(baseDir, { pid: null, process: null });
      } catch (cleanupError) {
        throw new Error(`${e.message} The new process (pid ${child.pid}) could not be stopped: ${cleanupError.message}`);
      }
      throw e;
    }
  }
  stopUnusedDb = null;
  logger.log(`[ok] Server running at ${baseUrl}   (Ctrl+C stops it; \`dashclaw up\` restarts it)`);

  // 6b. first caught action -------------------------------------------------
  // One simulated tool call through the real guard, so the Approvals inbox
  // holds something to answer the moment the server is up (see first-hold.js).
  // Fired before the agent is wired: it needs nothing but the server. Once per
  // instance, never fatal, off with --no-demo.
  let firstHold = null;
  if (!args.noDemo && !inst.firstHold && apiKey && deps.fireFirstHold) {
    try {
      const demo = await deps.fireFirstHold({ baseUrl, apiKey });
      if (demo.outcome === 'held') {
        firstHold = demo;
        inst = saveInstance(baseDir, { firstHold: { actionId: demo.actionId, at: new Date().toISOString() } });
        logger.log(`[ok] First-run demonstration held for approval (a simulated \`${demo.command}\`, nothing was run)`);
      } else if (demo.outcome === 'not_held') {
        // Checkpointed too: the policies will answer the same way next time.
        inst = saveInstance(baseDir, { firstHold: { actionId: null, decision: demo.decision, at: new Date().toISOString() } });
        logger.error(`[warn] First-run demonstration not held: the guard answered "${demo.decision}" to a force-push over main, so no policy here holds it.`);
      } else {
        logger.error('[note] First-run demonstration skipped: this instance has no policies yet, so nothing would be held.');
      }
    } catch (e) {
      logger.error(`[warn] First-run demonstration skipped: ${firstLine(e?.message ?? e)}`);
    }
  }
  // While the demonstration waits for its answer (from this run or an earlier
  // one), follow it: the terminal reports the click, and an approval is closed
  // as "never executed" instead of being left to look like a lost outcome.
  if (inst.firstHold?.actionId && !inst.firstHold.settled && apiKey && deps.watchFirstHold) {
    const held = inst.firstHold;
    deps.watchFirstHold({
      baseUrl, apiKey, actionId: held.actionId, logger,
      onSettled: (how) => { saveInstance(baseDir, { firstHold: { ...held, settled: how } }); },
    });
  }

  // 7. connected ------------------------------------------------------------
  // Hooks call the address they were installed with, so a server that moved
  // to another port since then gets them installed again.
  const reconnect = done('connected')
    && (inst.connectedEndpoint ? inst.connectedEndpoint !== baseUrl : portMovedFromSaved);
  let claude = inst.connectedEndpoint === baseUrl ? 'already' : 'none';
  if (!done('connected') || reconnect) {
    let connect = true;
    if (!args.yes) {
      const question = reconnect
        ? `The server moved to ${baseUrl}. Reconnect Claude Code to it? [Y/n] `
        : 'Connect Claude Code now? [Y/n] ';
      const answer = (await deps.promptFn(question)).trim().toLowerCase();
      connect = answer !== 'n' && answer !== 'no';
    }
    if (connect) {
      // Hooks install is auxiliary to `up` (the dashboard is already running);
      // a missing Python must not kill steps 8+ — the browser sign-in moment.
      // No checkpoint on failure, so the next `dashclaw up` retries the install.
      try {
        await deps.installClaude({ endpoint: baseUrl, apiKey });
        inst = saveInstance(baseDir, { connectedEndpoint: baseUrl });
        inst = checkpoint(baseDir, 'connected');
        claude = 'installed';
      } catch (e) {
        if (reconnect) {
          inst = saveInstance(baseDir, { completed: inst.completed.filter((step) => step !== 'connected') });
        }
        logger.error(`[warn] Claude Code not connected: ${e.message}`);
        logger.error('       The dashboard still works; re-run `dashclaw up` after fixing this to retry.');
      }
    } else {
      inst = checkpoint(baseDir, 'connected'); // declining is still a completed decision
    }
  }

  // 8. open -----------------------------------------------------------------
  // With a fresh token the browser opens /login?ott=... and lands signed in;
  // otherwise it opens the page directly and a protected page will ask for
  // the admin password. A held demonstration makes /approvals the landing
  // page (that is where its buttons are); without one it stays /setup.
  const landing = firstHold ? '/approvals' : '/setup';
  const signInUrl = loginToken
    ? `${baseUrl}/login?ott=${loginToken}&next=${encodeURIComponent(landing)}`
    : `${baseUrl}${landing}`;
  if (!args.noBrowser) deps.openBrowser(signInUrl, logger);
  // The one-time link is printed only when the browser is not using it up.
  const lines = closingLines({
    baseUrl,
    firstHold,
    signInUrl: args.noBrowser && loginToken ? signInUrl : null,
    browserOpened: !args.noBrowser,
    claude,
  });
  const elsewhere = shellSettingsNote({ baseUrl, apiKey: inst.apiKey });
  if (elsewhere) lines.splice(-1, 0, elsewhere);
  for (const line of lines) logger.log(line);

  if (args.update) inst = saveInstance(baseDir, { update: null });
  // A server started in another terminal still needs the database when this one ends.
  return { child, stopDb: reusedServer ? async () => {} : db.stop, baseUrl, reusedServer };
  } catch (error) {
    // Best effort: the failure being reported is the one that matters.
    try { await stopUnusedDb?.(); } catch { /* `dashclaw down` can still stop it */ }
    if (!args.update || !updatePrevious) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    const rollbackCommand = `npx dashclaw up --update --source-dir "${updatePrevious.previousAppDir}" --dir "${baseDir}"`;
    saveInstance(baseDir, {
      update: {
        state: 'failed',
        ...updatePrevious,
        error: detail,
        rollbackCommand,
      },
    });
    throw new Error(
      `Update failed: ${detail} Previous build remains at ${updatePrevious.previousAppDir}; ` +
      `it was not restarted automatically. Roll back with: ${rollbackCommand}`,
      { cause: error },
    );
  }
}

/**
 * Stop the local instance: the server (its whole process group) and the
 * database `up` started for it (Docker container, or the built in Postgres).
 *
 * A recorded pid is only signalled when it still looks like our server: after
 * a reboot the same number can belong to anything, and the signal goes to a
 * whole process group.
 *
 * @param {object} [opts]
 * @param {string} [opts.baseDir]     state dir (default ~/.dashclaw)
 * @param {object} [opts.logger]      logger (default console)
 * @param {Function} [opts.kill]      injectable kill fn for testing (default killTree)
 * @param {Function} [opts.dockerStop] injectable docker-stop fn for testing
 * @param {Function} [opts.processAlive]     injectable liveness probe (default defaultTreeAlive)
 * @param {Function} [opts.ownershipProblem] injectable ownership check (default serverOwnershipProblem)
 * @param {number}   [opts.graceMs]   how long the server gets to stop before it is killed
 */
export async function runDown({
  baseDir = join(homedir(), '.dashclaw'),
  logger = console,
  kill = killTree,
  dockerStop = (container) => spawnSync('docker', ['stop', container], { stdio: 'ignore' }),
  stopEmbedded = stopRecordedEmbedded,
  processAlive = defaultTreeAlive,
  ownershipProblem = serverOwnershipProblem,
  graceMs = 5000,
} = {}) {
  const inst = loadInstance(baseDir);
  if (!inst) {
    logger.log('No local DashClaw instance recorded — nothing to stop.');
    return;
  }
  if (inst.pid) {
    const port = inst.process?.port ?? inst.port ?? 3000;
    const appDir = inst.process?.appDir ?? inst.appDir;
    let forget = true;
    if (!processAlive(inst.pid)) {
      logger.log('Server was not running.');
    } else {
      const problem = ownershipProblem({ pid: inst.pid, port, appDir, allowUnreadable: true });
      if (problem) {
        logger.log(`[warn] Left pid ${inst.pid} alone: ${problem}. That process id now belongs to another program.`);
      } else {
        try {
          await stopProcess(inst.pid, { kill, processAlive, timeoutMs: graceMs });
          logger.log(`[ok] Stopped server (pid ${inst.pid}).`);
        } catch (e) {
          forget = false; // still running: keep the pid so `down` can be tried again
          logger.log(`[warn] Could not stop the server (pid ${inst.pid}): ${firstLine(e.message)}`);
        }
      }
    }
    if (forget) saveInstance(baseDir, { pid: null, process: null });
  }
  if (inst.dbMode === 'docker') {
    // No shell — house decision (see db.js): docker args are passed directly.
    dockerStop('dashclaw-pg');
    logger.log('[ok] Stopped Docker Postgres (container dashclaw-pg).');
  }
  if (inst.embedded) {
    // The server runs detached (see embedded.js), so it has to be stopped explicitly.
    if (stopEmbedded(inst.embedded)) logger.log('[ok] Stopped embedded Postgres.');
  } else if (inst.dbMode === 'embedded' && process.platform === 'win32') {
    // Started on Windows by an older CLI, which saved nothing about the
    // server. postmaster.pid is there while it runs.
    const pgDir = join(baseDir, 'pg');
    if (existsSync(join(pgDir, 'postmaster.pid'))) {
      try {
        const { pg_ctl } = await loadBinaries({ baseDir, logger });
        const res = spawnSync(pg_ctl, ['-D', pgDir, '-m', 'fast', 'stop'], { stdio: 'ignore' });
        if (res.status === 0) logger.log('[ok] Stopped embedded Postgres.');
      } catch (e) {
        logger.log(`[warn] Could not stop embedded Postgres: ${firstLine(e.message)}`);
      }
    }
  }
}

/**
 * `dashclaw up` entry point: parse args, run the pipeline, and keep the process
 * alive until the server child exits or the user interrupts. SIGINT/SIGTERM
 * stop the DB cleanly before exiting.
 */
export async function upCommand(argv) {
  const args = parseUpArgs(argv);
  const baseDir = resolveBaseDir(args);
  const { child, stopDb, reusedServer } = await runUp({ args, baseDir });
  await holdUntilExit({ child, stopDb, reusedServer });
}

/**
 * Keep the process attached to a server started by runUp until the child exits
 * or the user interrupts; SIGINT/SIGTERM/SIGHUP stop the server and the DB
 * cleanly before exiting.
 * Also used by `dashclaw install openclaw` when its wizard ran `up` inline.
 *
 * The server leads its own process group (see startServer), so the terminal's
 * Ctrl+C and a closed terminal window reach only this process: stopping the
 * server is this function's job. SIGHUP is handled for that reason. Without
 * it, closing the terminal would end `up` and leave the server running.
 *
 * @param {object} handle            what runUp returned: { child, stopDb, reusedServer }
 * @param {object} [effects]         injectable for testing
 * @param {object} [effects.proc]    signal source (default process)
 * @param {Function} [effects.stop]  stops the server tree (default stopProcess)
 * @param {Function} [effects.exit]  default process.exit
 */
export async function holdUntilExit({ child, stopDb, reusedServer }, {
  proc = process,
  stop = stopProcess,
  exit = (code) => process.exit(code), // eslint-disable-line no-process-exit
} = {}) {
  let shuttingDown = null;
  const shutdown = () => {
    shuttingDown ??= (async () => {
      // When reusing an existing server we deliberately do NOT stop it: the
      // user did not start it in this session and Ctrl+C should only stop THIS
      // process. Otherwise the whole server tree goes: asked first, then killed
      // if it has not gone within the grace period.
      if (!reusedServer) {
        try { await stop(child.pid, { timeoutMs: 5000 }); } catch { /* already gone */ }
      }
      await stopDb();
      // Hard exit is intentional here: stopDb has resolved, and we need to
      // ensure the process doesn't linger on SIGINT (especially on Windows where
      // the event loop may keep running after the child exits).
      exit(0);
    })();
    return shuttingDown;
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) proc.on(signal, shutdown);

  if (reusedServer) {
    // The reused child stub has a no-op .on(); wait for a signal instead of an
    // exit event that will never fire.
    await new Promise(() => {}); // resolved only by a signal above
  } else {
    await new Promise((resolve) => child.on('exit', resolve));
    // The exit may be our own shutdown at work: it stops the DB exactly once.
    if (shuttingDown) await shuttingDown;
    else await stopDb();
  }
}
