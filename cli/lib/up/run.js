// cli/lib/up/run.js
//
// Build, start, health-wait, and open-browser primitives for `npx dashclaw up`.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { prebuiltServerCommand } from './prebuilt.js';

const shell = process.platform === 'win32';

// npm/npx are .cmd files on Windows, which node refuses to spawn without a
// shell — but shell:true + an args ARRAY is deprecated (DEP0190, and the
// warning prints mid-flow for first-run users). So on Windows the command is
// joined into ONE string (quoting any arg with shell-special characters) and
// handed to the shell whole; elsewhere args pass through verbatim, no shell.
// The COMMAND is quoted by the same rule as the args: bare words like npm/npx/
// node are unaffected, but an explicit interpreter path (`dashclaw install
// openclaw --openclaw-bin "C:\Program Files\...\openclaw.cmd"`) is only
// launchable by the shell if it survives with its spaces intact.
const quoteArg = (a) => (/^[\w\-.:/@=]+$/.test(String(a)) ? String(a) : `"${a}"`);
export function winSafeSpawnArgs(cmd, args) {
  return shell
    ? { cmd: [cmd, ...args].map(quoteArg).join(' '), args: [], opts: { shell: true } }
    : { cmd, args, opts: {} };
}

/** spawnSync that takes LOGICAL (cmd, args) and win-joins only at the edge. */
export function winSafeSpawnSync(cmd, args, opts) {
  const safe = winSafeSpawnArgs(cmd, args);
  return spawnSync(safe.cmd, safe.args, { ...opts, ...safe.opts });
}

/**
 * The environment for the app's own processes (install, build, server).
 * Next.js reports anonymous usage to telemetry.nextjs.org from `next build`
 * and `next start` unless told not to. That is the operator's machine, not
 * ours to report from, and on a network that blocks the host every attempt
 * is a wait. An operator who wants it on sets NEXT_TELEMETRY_DISABLED=0.
 */
export function appEnv(env = process.env) {
  return { ...env, NEXT_TELEMETRY_DISABLED: env.NEXT_TELEMETRY_DISABLED ?? '1' };
}

/**
 * The server's environment without the settings its own .env.local holds.
 * Next lets the shell win over that file, so a DATABASE_URL, NEXTAUTH_SECRET or
 * DASHCLAW_API_KEY that belongs to another project would point this server at
 * the wrong database or give it a key nobody was told. An empty line in the file
 * sets nothing, and a value that is passed over is named.
 */
export function withoutOwnSettings(env, appDir, logger = console) {
  let file;
  try { file = readFileSync(join(appDir, '.env.local'), 'utf8'); } catch { return env; }
  const own = new Map();
  for (const [, key, raw] of file.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(.*?)[ \t\r]*$/gm)) {
    const value = raw.replace(/^(["'`])(.*)\1$/, '$2');
    if (value && key !== 'PORT') own.set(key, value); // `up` picks the port
  }
  const unused = Object.keys(env).filter((key) => own.has(key) && env[key] !== own.get(key));
  if (unused.length > 0) {
    logger.error(`[note] Not using ${unused.join(', ')} from your shell for this server: ${join(appDir, '.env.local')} sets ${unused.length > 1 ? 'them' : 'it'}.`);
  }
  return Object.fromEntries(Object.entries(env).filter(([key]) => !own.has(key)));
}

function npm(args, cwd, logger, runner = winSafeSpawnSync) {
  logger.error(`-> npm ${args.join(' ')}`);
  const res = runner('npm', args, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: appEnv() });
  if (res.status !== 0) throw new Error(`npm ${args[0]} failed (exit ${res.status}). Re-run \`npx dashclaw up\` to resume from this step.`);
}

export function installDeps(appDir, logger = console, runner = winSafeSpawnSync) {
  try { npm(['ci', '--no-audit', '--no-fund'], appDir, logger, runner); }
  catch { npm(['install', '--no-audit', '--no-fund'], appDir, logger, runner); } // lockfile mismatch fallback
}

export function buildApp(appDir, logger = console, runner = winSafeSpawnSync) {
  npm(['run', 'build'], appDir, logger, runner);
}

/**
 * How the server is launched. Node runs Next's own entry file directly, so the
 * process we record IS the server: no npx wrapper and no shell in between
 * (both used to survive `dashclaw down`, which only signalled the wrapper).
 * The npx form stays as a fallback for an app tree without that file.
 */
export function serverCommand({ appDir, port, exists = existsSync, execPath = process.execPath }) {
  // A prebuilt bundle names its own entry file; null for a source tree.
  const prebuilt = prebuiltServerCommand({ appDir, port, execPath, exists });
  if (prebuilt) return prebuilt;
  const nextBin = join(appDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (exists(nextBin)) return { cmd: execPath, args: [nextBin, 'start', '-p', String(port)], opts: {} };
  return winSafeSpawnArgs('npx', ['next', 'start', '-p', String(port)]);
}

/**
 * Remember how the server ended and what it last printed, and pass its output
 * through to this terminal. `exitStatus()` is null while it runs.
 */
export function trackServer(child, { out = process.stdout, err = process.stderr, tailChars = 8000 } = {}) {
  let tail = '';
  let exit = null;
  const keep = (stream) => (chunk) => {
    tail = (tail + chunk).slice(-tailChars);
    try { stream?.write(chunk); } catch { /* a closed terminal must not take the server down */ }
  };
  child.stdout?.on('data', keep(out));
  child.stderr?.on('data', keep(err));
  // 'close' follows 'exit' once the output pipes have drained, so the tail is
  // complete by then. The timer covers a pipe that some grandchild keeps open.
  let ended = null;
  child.once('exit', (code, signal) => {
    ended = { code, signal };
    setTimeout(() => { exit = exit ?? ended; }, 500).unref?.();
  });
  child.once('close', (code, signal) => { exit = exit ?? ended ?? { code, signal }; });
  // A failed spawn emits 'error' and never 'exit'.
  child.once('error', (e) => { exit = exit ?? { code: null, signal: null, error: e.message }; });
  child.exitStatus = () => exit;
  child.outputTail = (lines = 12) => tail.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).slice(-lines).join('\n');
  return child;
}

/**
 * Start `next start` as a child; .env.local in appDir is loaded by Next itself.
 * On Linux and macOS the server leads its own process group, so one signal to
 * the group (killTree) stops every process it started. Windows keeps the
 * default: taskkill /T walks the tree there, and a detached child would open
 * a console window. `launch` ({ cmd, args, opts }) replaces the default
 * serverCommand for an app tree that starts differently.
 */
export function startServer({
  appDir, port, logger = console,
  launch = serverCommand({ appDir, port }),
  spawn: spawnFn = spawn, platform = process.platform, out, err,
}) {
  logger.error(`-> Starting server on :${port}`);
  const child = spawnFn(launch.cmd, launch.args, {
    cwd: appDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: platform !== 'win32',
    windowsHide: true,
    ...launch.opts,
    env: withoutOwnSettings(launch.opts?.env ?? appEnv(), appDir, logger),
  });
  return trackServer(child, { out, err });
}

export async function probeServerHealth({ baseUrl, fetchImpl = fetch, timeoutMs = 5000 }) {
  const res = await fetchImpl(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { /* version verification reports the missing body */ }
  return { status: res.status, body };
}

/** One sentence for a server that ended before it ever answered. */
export function serverExitMessage(exit, tail, port) {
  const how = exit.error ? `could not be started (${exit.error})`
    : exit.signal ? `was stopped by ${exit.signal} before it was ready`
      : `exited with code ${exit.code} before it was ready`;
  const inUse = /EADDRINUSE/.test(tail || '') && port
    ? ` Port ${port} is already in use. Stop the program using it, or run this again with --port <n>.`
    : '';
  const last = tail ? `\nLast server output:\n${tail.split('\n').map((l) => `  ${l}`).join('\n')}` : '';
  return `The server ${how}.${inUse}${last}`;
}

/**
 * Wait until /api/health answers 200 (and serves `expectedVersion` when given).
 * Pass the server `child` from startServer to stop waiting the moment it exits:
 * a crashed server is reported with its last output instead of a full timeout.
 */
export async function waitForHealth({
  baseUrl,
  expectedVersion,
  fetchImpl = fetch,
  timeoutMs = 60_000,
  intervalMs = 1000,
  child = null,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'no response';
  const port = (() => { try { return new URL(baseUrl).port; } catch { return ''; } })();
  const failIfExited = () => {
    const exit = child?.exitStatus?.();
    if (exit) throw new Error(serverExitMessage(exit, child.outputTail?.() ?? '', port));
  };
  while (Date.now() < deadline) {
    failIfExited();
    let health = null;
    try { health = await probeServerHealth({ baseUrl, fetchImpl }); } catch { lastStatus = 'connection refused'; }
    // Checked again after the probe: another program on the same port can
    // answer while our own server is already dead.
    failIfExited();
    if (health?.status === 200) {
      if (!expectedVersion) return health.body;
      const servedVersion = health.body?.version;
      if (servedVersion === expectedVersion) return health.body;
      lastStatus = `served version ${servedVersion ?? 'unknown'}; expected ${expectedVersion}`;
    } else if (health) {
      lastStatus = health.status;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  failIfExited();
  throw new Error(`Server health check failed: /api/health last answered ${lastStatus}. Check the server output above.`);
}

/**
 * Is this TCP port free for the server? Two questions, because either alone
 * misses a case: something already ACCEPTS connections on a loopback address
 * (macOS lets a second program bind the wildcard address beside a listener on
 * 127.0.0.1, and `localhost` would then reach the other program), or the
 * wildcard bind that `next start` performs FAILS.
 * Resolves { free: true } or { free: false, code }.
 */
export async function checkPortFree(port, { netImpl = net, connectTimeoutMs = 400 } = {}) {
  const accepts = (host) => new Promise((resolve) => {
    const socket = netImpl.connect({ port, host });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(connectTimeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
  if (await accepts('127.0.0.1') || await accepts('::1')) return { free: false, code: 'EADDRINUSE' };
  return new Promise((resolve) => {
    const probe = netImpl.createServer();
    probe.once('error', (e) => resolve({ free: false, code: e.code || 'EADDRINUSE' }));
    probe.once('listening', () => probe.close(() => resolve({ free: true })));
    probe.listen(port);
  });
}

/** First free port in [start, start + span), or null. */
export async function findFreePort(start, { isFree = async (p) => (await checkPortFree(p)).free, span = 20 } = {}) {
  for (let p = start; p < start + span && p <= 65535; p++) {
    if (await isFree(p)) return p;
  }
  return null;
}

/** The DashClaw version answering on a port, or null when it is something else. */
export async function dashclawVersionOnPort(port, { probe = probeServerHealth } = {}) {
  try {
    const health = await probe({ baseUrl: `http://localhost:${port}`, timeoutMs: 1500 });
    const version = health?.body?.version;
    return health?.status === 200 && typeof version === 'string' && version ? version : null;
  } catch {
    return null;
  }
}

/**
 * Settle the port before anything is written with it. A port that is taken by
 * another program is never fought over: the default (or a saved) port moves to
 * the next free one and says so, an explicit --port stops with the fix.
 */
export async function choosePort({
  port, explicit = false, logger = console,
  checkFree = checkPortFree, findFree = findFreePort, identify = dashclawVersionOnPort,
}) {
  const state = await checkFree(port);
  if (state.free) return port;
  if (state.code === 'EACCES') {
    throw new Error(`Port ${port} cannot be opened without administrator rights. Run this again with --port 3000 or another port above 1023.`);
  }
  const version = await identify(port);
  const owner = version ? `another DashClaw server (version ${version})` : 'another program';
  if (explicit) {
    throw new Error(`Port ${port} is already in use by ${owner}. Stop it, or run this again with a different --port.`);
  }
  const next = await findFree(port + 1);
  if (!next) {
    throw new Error(`Port ${port} is already in use by ${owner}, and so are the next 20 ports. Run this again with --port <n>.`);
  }
  logger.log(`[note] Port ${port} is already in use by ${owner}. Using port ${next} instead.`);
  return next;
}

export function openBrowser(url, logger = console) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref(); }
  catch { logger.error(`Open ${url} in your browser.`); }
}
