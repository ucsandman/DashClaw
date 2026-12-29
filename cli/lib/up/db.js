// cli/lib/up/db.js
//
// Database mode selection and provisioning for `dashclaw up`.
//
// Three modes:
//   docker   — starts/reuses a `dashclaw-pg` Docker container (host port 5433,
//              or the next free port when 5433 is taken by something else)
//   embedded — installs (pg-runtime.js, ~40 MB, first run) and runs embedded Postgres
//   url      — prompts for a postgresql:// connection string from the user
//
// Port policy: prefer DEFAULT_DB_PORT (5433, mirroring the repo's
// docker-compose.yml). Dev machines often already have a Postgres on 5433 —
// hard-failing there with a raw `docker run` error was a real first-run
// killer, so provisioning scans forward to the first free port instead and
// says so. Continuity beats novelty: an existing container keeps whatever
// host port it was created with, and a saved databaseUrl's port is preferred
// on resume so a working install never silently moves.

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { provisionEmbeddedAsRoot, runningAsRoot } from './embedded-root.js';
import { loadBinaries, loadPostgres, platformPackage, PG_VERSION } from './pg-runtime.js';

const EMBEDDED_PG_VERSION = `embedded-postgres@${PG_VERSION}`;

// Force a UTF-8 cluster regardless of host locale. Without this, initdb on
// Windows inherits the OS locale (e.g. English_United States.1252) and
// creates a WIN1252-encoded database — DashClaw's migration SQL is UTF-8 and
// statements containing characters with no WIN1252 equivalent hard-fail with
// 22P05, leaving a partial schema (observed live in Windows Sandbox).
const INITDB_FLAGS = ['--encoding=UTF8', '--no-locale'];

// Windows exit status 0xC0000135 (STATUS_DLL_NOT_FOUND). The embedded
// Postgres binaries link against the Microsoft Visual C++ runtime, which a
// fresh Windows install (and Windows Sandbox) does not ship — initdb dies at
// exec with this code and EMPTY stderr, which reads as pure noise to a
// first-run user.
const STATUS_DLL_NOT_FOUND = '3221225781';
const VC_REDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
const VC_REDIST_HINT =
  'Embedded Postgres needs the Microsoft Visual C++ runtime, which this Windows machine does not have. '
  + `Install it once from ${VC_REDIST_URL} (or \`winget install Microsoft.VCRedist.2015+.x64\`), `
  + 'then re-run `npx dashclaw up`. Alternatively retry with --db docker or --db url.';

// Redistributable installer exit codes that mean the runtime is (or already
// was) in place: 0 = installed, 1638 = a newer version is already installed,
// 3010 = installed, reboot pending (the DLLs are on disk and loadable now).
const VC_REDIST_OK_EXIT_CODES = new Set([0, 1638, 3010]);

/**
 * Downloads and silently installs the Microsoft Visual C++ redistributable so
 * `npx dashclaw up` stays one command on a fresh Windows machine. Elevation
 * goes through `Start-Process -Verb RunAs`: an already-elevated shell runs it
 * directly, a standard shell surfaces the Windows UAC consent dialog — that
 * dialog IS the user's approval for the system-wide install. Throws (with the
 * manual remediation appended) when the download or install fails; the caller
 * re-checks the DLLs afterwards as the authoritative success signal.
 */
export async function installVcRedist({
  logger = console,
  fetchFn = fetch,
  spawn = spawnSync,
  downloadDir = tmpdir(),
} = {}) {
  logger.error(
    '[..] Embedded Postgres needs the Microsoft Visual C++ runtime — installing it now '
    + '(one-time, ~25 MB from microsoft.com; Windows may show an admin consent prompt) ...',
  );
  const exePath = join(downloadDir, 'dashclaw-vc_redist.x64.exe');
  let res;
  try {
    res = await fetchFn(VC_REDIST_URL);
  } catch (e) {
    throw new Error(`VC++ runtime download failed (${e.message}). ${VC_REDIST_HINT}`);
  }
  if (!res.ok) {
    throw new Error(`VC++ runtime download failed (HTTP ${res.status}). ${VC_REDIST_HINT}`);
  }
  writeFileSync(exePath, Buffer.from(await res.arrayBuffer()));
  const psPath = exePath.replace(/'/g, "''");
  const script =
    `$p = Start-Process -FilePath '${psPath}' -ArgumentList '/install','/quiet','/norestart' -Verb RunAs -Wait -PassThru; `
    + 'exit $p.ExitCode';
  const run = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: 'ignore' });
  if (run.error) {
    throw new Error(`VC++ runtime install could not start (${run.error.message}). ${VC_REDIST_HINT}`);
  }
  if (!VC_REDIST_OK_EXIT_CODES.has(run.status)) {
    throw new Error(
      `VC++ runtime installer exited with code ${run.status} (declined admin prompt, or install failure). ${VC_REDIST_HINT}`,
    );
  }
  logger.error('[ok] Microsoft Visual C++ runtime installed.');
}

/**
 * True on Windows machines missing the VC++ runtime DLLs the embedded
 * Postgres binaries need. Checked BEFORE the embedded attempt so the failure
 * is actionable instead of a raw 0xC0000135 with empty stderr.
 */
export function missingVcRuntime({ platform = process.platform, exists = existsSync } = {}) {
  if (platform !== 'win32') return false;
  const sys32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  return !(exists(join(sys32, 'vcruntime140.dll')) && exists(join(sys32, 'msvcp140.dll')));
}

/**
 * embedded-postgres registers a `beforeExit` hook (async-exit-hook) that ends
 * the process with a fixed code 0. A failed `up` sets process.exitCode = 1 and
 * lets the process drain, so the hook turned every such failure into a success
 * for scripts, CI and agents. This keeps the code the CLI chose. It must be
 * registered so that it runs before that hook, hence prependListener.
 */
export function keepFailureExitCode(proc = process) {
  let failed = 0;
  proc.prependListener('beforeExit', () => { failed = Number(proc.exitCode) || 0; });
  proc.on('exit', (code) => { if (failed && !code) proc.exitCode = failed; });
}

let exitCodeKept = false;

async function loadEmbeddedPostgres(where) {
  const load = await loadPostgres(where);
  const { default: EmbeddedPostgres } = await load('embedded-postgres');
  if (!exitCodeKept) {
    exitCodeKept = true;
    keepFailureExitCode();
  }
  return EmbeddedPostgres;
}

/**
 * Renders an embedded-postgres failure as an actionable message. Maps the
 * Windows DLL-not-found exit code to the VC++ runtime remediation even when
 * the preflight passed (a different DLL may be the missing one).
 */
export function embeddedFailureMessage(err) {
  // embedded-postgres rejects with NO value when the postgres process exits
  // before it is ready (its start() does `reject()` bare) — the real reason is
  // in the log lines it already printed. Guard, or this helper itself crashes
  // with "Cannot read properties of undefined" and eats the actual error
  // (observed live in Windows Sandbox).
  const detail = err?.message
    ?? 'the Postgres process exited before it was ready — the reason is in the log lines above';
  const base = `Embedded Postgres (${EMBEDDED_PG_VERSION}) failed: ${detail}`;
  if (String(detail).includes(STATUS_DLL_NOT_FOUND)) {
    return `${base} — this exit code means a required system DLL is missing. ${VC_REDIST_HINT}`;
  }
  return `${base}. Retry with --db docker or --db url.`;
}

export const DEFAULT_DB_PORT = 5433;
// Scan window when the preferred port is taken: preferred+1 .. preferred+10.
const PORT_SCAN_SPAN = 10;

export function localDbUrlFor(port) {
  return `postgresql://dashclaw:dashclaw@localhost:${port}/dashclaw`;
}

// Back-compat export (the default-port URL).
export const LOCAL_DB_URL = localDbUrlFor(DEFAULT_DB_PORT);

const CONTAINER = 'dashclaw-pg';

// How long to wait for the Docker daemon to answer before calling it stopped.
const DOCKER_PROBE_TIMEOUT_MS = 8000;

/**
 * Whether Docker can actually run a container right now.
 *
 *   'ready'   the daemon answered
 *   'stopped' the `docker` binary works but no daemon answered: Docker Desktop
 *             not started, the service stopped, or a user who may not use the
 *             socket. `docker --version` succeeds in all of these, which is
 *             why checking only the binary sent first runs into a dead end
 *             ("docker run failed: failed to connect to the docker API").
 *   'windows' the daemon runs Windows containers, which cannot run the Linux
 *             Postgres image. Trying costs a registry round trip first.
 *   'absent'  no usable `docker` binary
 */
export function dockerStatusSync({ spawn = spawnSync } = {}) {
  const version = spawn('docker', ['--version'], { stdio: 'ignore', timeout: DOCKER_PROBE_TIMEOUT_MS });
  if (version.error || version.status !== 0) return 'absent';
  const info = spawn('docker', ['info', '--format', '{{.OSType}}'], {
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: DOCKER_PROBE_TIMEOUT_MS,
  });
  if (info.error || info.status !== 0) return 'stopped';
  return String(info.stdout).trim() === 'windows' ? 'windows' : 'ready';
}

/**
 * On Windows the built in Postgres is the pick, without asking Docker: the
 * first `docker` commands on a machine take over ten seconds there, and Docker
 * would then download an image. The exception is a machine without the runtime
 * the built in Postgres needs, where installing it takes an admin prompt.
 */
export function embeddedFirst({ platform = process.platform, missingRuntime = missingVcRuntime } = {}) {
  return platform === 'win32' && !missingRuntime();
}

/** Returns true when Docker is installed AND its daemon is answering. */
export function dockerAvailableSync(opts) {
  return dockerStatusSync(opts) === 'ready';
}

/** One line telling the user why Docker was passed over, or '' when it was not. */
export function dockerSkipNote(status) {
  if (status === 'windows') {
    return 'Docker is set to Windows containers, so the database will be embedded Postgres instead. (Switch Docker to Linux containers and pass --db docker to use it.)';
  }
  return status === 'stopped'
    ? 'Docker is installed but not running, so the database will be embedded Postgres instead. (Start Docker and pass --db docker to use it.)'
    : '';
}

/**
 * Why the built in Postgres cannot run on this system, or null when it can.
 *
 * It is published for a fixed list of systems, and the Linux builds are linked
 * against glibc. On a musl system (Alpine) they fail with a bare "ENOENT",
 * after the app was already downloaded. Node reports a glibc version only when
 * it is itself running on glibc.
 */
export function embeddedUnsupported({
  platform = process.platform, arch = process.arch, glibcVersion = runtimeGlibc(),
} = {}) {
  const published = platformPackage({ platform, arch });
  if (published && (platform !== 'linux' || glibcVersion)) return null;
  const why = published
    ? 'The built in Postgres needs glibc, and this system (Alpine Linux or similar) does not have it. '
    : `There is no built in Postgres for ${platform} on ${arch}. `;
  return `${why}Start Docker and run this again, or use a Postgres you already have: `
    + 'set DASHCLAW_DATABASE_URL to its postgresql:// address and run this again.';
}

function runtimeGlibc() {
  if (process.platform !== 'linux' || !process.report) return 'unknown';
  try {
    process.report.excludeNetwork = true; // the network section can take seconds
    return process.report.getReport().header.glibcVersionRuntime ?? null;
  } catch {
    return 'unknown'; // cannot tell, so do not stand in the way
  }
}

/** The operator's own database, given without a prompt. */
export function ownDatabaseUrl(env = process.env) {
  return (env.DASHCLAW_DATABASE_URL ?? '').trim();
}

/**
 * Determines which database mode to use.
 *
 * Priority:
 *   1. Explicit --db flag
 *   2. DASHCLAW_DATABASE_URL is set: url
 *   3. Non-interactive (--yes): docker if available, otherwise embedded.
 *      Docker is not asked where embedded comes first (dockerStatus 'not_asked')
 *   4. Interactive prompt
 *
 * @param {object} opts
 * @param {string|null} opts.flagDb   - explicit --db value or null
 * @param {boolean}     opts.dockerAvailable
 * @param {boolean}     [opts.yes]    - non-interactive mode
 * @param {Function}    [opts.promptFn] - async (message) => string
 * @returns {Promise<'docker'|'embedded'|'url'>}
 */
export async function chooseDbMode({ flagDb, dockerAvailable, dockerStatus, yes = false, promptFn, logger = console, env = process.env }) {
  if (flagDb) return flagDb;
  if (ownDatabaseUrl(env)) return 'url';
  const skipNote = dockerAvailable ? '' : dockerSkipNote(dockerStatus);
  if (yes) {
    if (skipNote) logger.error(`[note] ${skipNote}`);
    return dockerAvailable ? 'docker' : 'embedded';
  }

  const lines = [
    'Database — pick one:',
    dockerAvailable
      ? '  1. Docker Postgres (Docker detected)   [default]'
      : `  1. Docker Postgres (${{ stopped: 'Docker is installed but NOT running', windows: 'Docker is set to Windows containers', not_asked: 'needs Docker running' }[dockerStatus] ?? 'Docker NOT detected'})`,
    `  2. Embedded Postgres (no Docker needed, ~40 MB download)${dockerAvailable ? '' : '   [default]'}`,
    '  3. I have a postgresql:// URL',
  ];
  const def = dockerAvailable ? '1' : '2';
  // The menu is printed OUTSIDE the readline prompt: on Windows, readline
  // re-renders multi-line prompts on input events, so the whole menu was
  // echoed twice (observed live in Windows Sandbox). Only the one-line
  // "Choice" question goes through promptFn.
  logger.error(lines.join('\n'));
  const answer = (await promptFn(`Choice [${def}]: `)).trim() || def;
  return { 1: 'docker', 2: 'embedded', 3: 'url' }[answer] ?? (dockerAvailable ? 'docker' : 'embedded');
}

/**
 * True when nothing on this machine is serving :port.
 *
 * Two probes, both required — a single one lies on Windows, where binding
 * 127.0.0.1:port SUCCEEDS while another process holds 0.0.0.0:port (observed
 * live: the probe said 5433 was free while a Docker proxy held it):
 *   1. connect() to 127.0.0.1:port — an accepted connection means a live
 *      listener regardless of which address it bound.
 *   2. listen() on the wildcard address — fails when the port is held at
 *      0.0.0.0/[::] even if nothing accepts on loopback.
 */
export async function isPortFree(port) {
  const net = await import('node:net');
  const accepts = await new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    const done = (v) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1000, () => done(false));
  });
  if (accepts) return false;
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port); // wildcard bind on purpose — see above
  });
}

/**
 * Picks the host port for a locally provisioned Postgres: the preferred port
 * if free, otherwise the first free port in the scan window (logged, so the
 * deviation is never silent). Throws when the whole window is occupied.
 *
 * @param {object}   [opts]
 * @param {number}   [opts.preferred=DEFAULT_DB_PORT]
 * @param {Function} [opts.isFree=isPortFree]  injectable for tests
 * @param {object}   [opts.logger]
 * @returns {Promise<number>}
 */
export async function pickDbPort({ preferred = DEFAULT_DB_PORT, isFree = isPortFree, logger = console } = {}) {
  if (await isFree(preferred)) return preferred;
  for (let p = preferred + 1; p <= preferred + PORT_SCAN_SPAN; p++) {
    if (await isFree(p)) {
      logger.error(`[warn] Port ${preferred} is already in use — using free port ${p} for Postgres instead.`);
      return p;
    }
  }
  throw new Error(
    `No free port for Postgres: ${preferred}-${preferred + PORT_SCAN_SPAN} are all in use. `
    + 'Free one up, or re-run with --db url and your own postgresql:// connection string.',
  );
}

/**
 * Returns the docker run command that starts a local Postgres container.
 * Mirrors the repo's docker-compose.yml: postgres:16-alpine, dashclaw/dashclaw/
 * dashclaw credentials, named volume dashclaw_pgdata. Host port is a parameter
 * (default 5433) so provisioning can route around an occupied port.
 */
export function dockerCommandFor(port = DEFAULT_DB_PORT) {
  return {
    cmd: 'docker',
    args: [
      'run', '-d', '--name', CONTAINER,
      '-e', 'POSTGRES_USER=dashclaw',
      '-e', 'POSTGRES_PASSWORD=dashclaw',
      '-e', 'POSTGRES_DB=dashclaw',
      '-p', `${port}:5432`,
      '-v', 'dashclaw_pgdata:/var/lib/postgresql/data',
      'postgres:16-alpine',
    ],
  };
}

/** Runs a docker CLI call, capturing stderr so failures are explainable. */
function dockerExec(args) {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = (e.stderr || '').toString().trim();
    throw new Error(`docker ${args[0]} failed${stderr ? `: ${stderr}` : `: ${e.message}`}`);
  }
}

/** The real docker effects — injectable in provisionDatabase for tests. */
export const realDockerOps = {
  /** Container id (any state), or '' when it does not exist. */
  containerId: () => (spawnSync(
    'docker', ['ps', '-aq', '--filter', `name=^${CONTAINER}$`],
    { encoding: 'utf8' },
  ).stdout || '').trim(),
  /** Container id when RUNNING, or ''. */
  runningId: () => (spawnSync(
    'docker', ['ps', '-q', '--filter', `name=^${CONTAINER}$`],
    { encoding: 'utf8' },
  ).stdout || '').trim(),
  /**
   * Host port the existing container maps to 5432, or null. Reads the
   * configured binding via `docker inspect` because `docker port` reports
   * nothing for containers that are created/stopped rather than running.
   */
  mappedPort: () => {
    const out = spawnSync('docker', [
      'inspect', CONTAINER,
      '--format', '{{(index (index .HostConfig.PortBindings "5432/tcp") 0).HostPort}}',
    ], { encoding: 'utf8' }).stdout || '';
    const m = /^(\d+)$/.exec(out.trim());
    return m ? Number(m[1]) : null;
  },
  start: () => dockerExec(['start', CONTAINER]),
  remove: () => dockerExec(['rm', CONTAINER]),
  run: (port) => {
    try {
      dockerExec(dockerCommandFor(port).args);
    } catch (e) {
      // A failed `docker run` can leave a half-created container behind,
      // which would poison every retry with "name already in use" — clean
      // it up best-effort before surfacing the real error.
      try { execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' }); } catch { /* nothing to clean */ }
      throw e;
    }
  },
};

/**
 * Starts (or creates) the dashclaw-pg container and returns the host port it
 * serves on. Continuity first: a running container is used as-is on whatever
 * port it maps; a stopped container is restarted on its recorded port. Only
 * when that recorded port has been taken by some OTHER process is the
 * container recreated on a fresh free port — safe by construction, because
 * all data lives in the named volume `dashclaw_pgdata`, not the container.
 */
async function dockerProvision({ preferredPort, ops, isFree, logger }) {
  if (ops.containerId()) {
    const mapped = ops.mappedPort();
    if (ops.runningId() && mapped) {
      logger.error(`[ok] Docker Postgres already running (container ${CONTAINER}, port ${mapped})`);
      return mapped;
    }
    if (mapped && await isFree(mapped)) {
      ops.start();
      logger.error(`[ok] Docker Postgres running (container ${CONTAINER}, port ${mapped})`);
      return mapped;
    }
    // The container's port is now held by something else (or the mapping is
    // unreadable) — recreate it on a free port. Data survives in the volume.
    logger.error(
      `[warn] Container ${CONTAINER} maps port ${mapped ?? '?'} which is now in use by another process — `
      + 'recreating the container on a free port (data volume dashclaw_pgdata is preserved).',
    );
    ops.remove();
  }
  const port = await pickDbPort({ preferred: preferredPort, isFree, logger });
  ops.run(port);
  logger.error(`[ok] Docker Postgres running (container ${CONTAINER}, port ${port})`);
  return port;
}

/**
 * Provisions the database according to `mode` and returns { databaseUrl, stop }.
 *
 * @param {object}   opts
 * @param {'docker'|'embedded'|'url'} opts.mode
 * @param {string}   opts.baseDir   - base dir for embedded data (e.g. ~/.dashclaw)
 * @param {Function} [opts.promptFn] - async (message) => string (required for mode=url)
 * @param {string}   [opts.savedDatabaseUrl] - databaseUrl from a prior run (port continuity)
 * @param {object}   [opts.dockerOps] - injectable docker effects (default realDockerOps)
 * @param {Function} [opts.isFree]    - injectable port probe (default isPortFree)
 * @param {Function} [opts.waitForDb]  - injectable readiness wait (default waitForPostgres)
 * @param {object}   [opts.logger]  - object with .error(); defaults to console
 * @returns {Promise<{ databaseUrl: string, stop: () => Promise<void>, embedded?: object }>}
 *   `embedded` is set when the server was started detached through pg_ctl (the
 *   root path); the caller saves it so `dashclaw down` can stop that server.
 */
export async function provisionDatabase({
  mode, baseDir, promptFn, savedDatabaseUrl,
  dockerOps = realDockerOps, isFree = isPortFree, waitForDb = waitForPostgres, logger = console,
  checkVcRuntime = missingVcRuntime, installVc = installVcRedist,
  isRoot = runningAsRoot, provisionAsRoot = provisionEmbeddedAsRoot,
  loadEmbeddedBinaries = loadBinaries, createDatabase = createDashclawDatabase,
  unsupported = embeddedUnsupported, env = process.env,
}) {
  let preferredPort = DEFAULT_DB_PORT;
  if (savedDatabaseUrl) {
    try { preferredPort = Number(new URL(savedDatabaseUrl).port) || DEFAULT_DB_PORT; } catch { /* keep default */ }
  }

  if (mode === 'url') {
    const given = ownDatabaseUrl(env);
    const url = given || (await promptFn('postgresql:// connection string: ')).trim();
    if (!url.startsWith('postgresql://')) {
      throw new Error(`${given ? 'DASHCLAW_DATABASE_URL' : 'That'} is not a postgresql:// URL.`);
    }
    if (given) logger.log(`[ok] Using your own Postgres (${new URL(url).host}, from DASHCLAW_DATABASE_URL)`);
    return { databaseUrl: url, stop: async () => {} };
  }

  if (mode === 'docker') {
    const port = await dockerProvision({ preferredPort, ops: dockerOps, isFree, logger });
    await waitForDb(port, 60_000);
    return { databaseUrl: localDbUrlFor(port), stop: async () => {} };
  }

  // mode === 'embedded'
  const cannotRun = unsupported();
  if (cannotRun) throw new Error(cannotRun);
  if (checkVcRuntime()) {
    // Fresh Windows machines (and Windows Sandbox) don't ship the VC++
    // runtime the Postgres binaries link against. Install it in-flow instead
    // of failing with homework — `dashclaw up` promises ONE command.
    await installVc({ logger });
    if (checkVcRuntime()) {
      throw new Error(`The VC++ runtime installer finished but the runtime DLLs are still missing. ${VC_REDIST_HINT}`);
    }
  }
  const pgDir = join(baseDir, 'pg');
  if (process.platform === 'win32') {
    // postgres.exe hard-refuses an elevated (admin) token — the norm in
    // Windows Sandbox and admin terminals. pg_ctl creates the restricted
    // token PostgreSQL requires, so on Windows the server lifecycle goes
    // through pg_ctl instead of embedded-postgres spawning postgres directly.
    return provisionEmbeddedWindows({ baseDir, pgDir, preferredPort, isFree, logger });
  }
  if (isRoot()) {
    // Postgres refuses to run as root and the stock library path cannot reach
    // its own binaries from another account when HOME is /root. See
    // embedded-root.js for the whole story.
    const localDb = new URL(LOCAL_DB_URL);
    let started;
    try {
      started = await provisionAsRoot({
        baseDir, pgDir, preferredPort,
        pickPort: (preferred) => pickDbPort({ preferred, isFree, logger }),
        user: localDb.username, password: localDb.password,
        initdbFlags: INITDB_FLAGS, version: EMBEDDED_PG_VERSION,
        bins: await loadEmbeddedBinaries({ baseDir, logger }), logger,
      });
      await createDatabase({ port: started.port, localDb });
    } catch (e) {
      if (started && !started.reused) await started.stop();
      throw new Error(embeddedFailureMessage(e));
    }
    return { databaseUrl: localDbUrlFor(started.port), stop: started.stop, embedded: started.lifecycle };
  }
  const EmbeddedPostgres = await loadEmbeddedPostgres({ baseDir, logger });
  // Record whether the data dir existed BEFORE this run.
  // Only clean up on failure when WE created it (a pre-existing dir means
  // a working prior install whose data we must not delete).
  const dirPreExisted = existsSync(pgDir);
  // Derive credentials from LOCAL_DB_URL so the local dev creds live in
  // exactly one place rather than being duplicated as bare literals here.
  const localDb = new URL(LOCAL_DB_URL);
  const makePg = (port) => new EmbeddedPostgres({
    databaseDir: pgDir,
    user: localDb.username,
    password: localDb.password,
    port,
    persistent: true,
    initdbFlags: INITDB_FLAGS,
  });
  let pg;
  let port;
  try {
    // initdb refuses a non-empty data dir, so only initialise a cluster that
    // does not exist yet (PG_VERSION marks an initialised cluster) — without
    // this, every resumed `up` with an embedded DB fails at re-init.
    if (!clusterInitialised(pgDir)) await makePg(preferredPort).initialise();
    ({ pg, port } = await startOnFreePort({
      makePg, isFree, pickPort: () => pickDbPort({ preferred: preferredPort, isFree, logger }),
    }));
  } catch (e) {
    if (!dirPreExisted) {
      rmSync(pgDir, { recursive: true, force: true });
    }
    throw new Error(embeddedFailureMessage(e));
  }
  // embedded-postgres's start() only drains the postgres server child's
  // stderr (node_modules/embedded-postgres/dist/index.js) — its stdout pipe
  // is created (spawn()'s default stdio) but nothing ever reads it. Once
  // accumulated stdout output crosses the OS pipe buffer (~64KB), the actual
  // `postgres` process blocks forever on write() and stops servicing every
  // query — every migration in setup.mjs then hangs indefinitely with no
  // error. Drain it ourselves so a verbose platform build can't wedge the
  // server (observed live: `dashclaw up` hanging silently after "Running
  // setup" on macOS CI, mid-migration, with no timeout or error surfaced).
  pg.process?.stdout?.on('data', () => {});
  try { await pg.createDatabase('dashclaw'); } catch { /* already exists on resume — fine */ }
  logger.error(`[ok] Embedded Postgres running (port ${port}, data in ${pgDir})`);
  return { databaseUrl: localDbUrlFor(port), stop: () => pg.stop() };
}

/**
 * Start an embedded server on a free port. The port is picked right before the
 * start, not before initdb, because initdb takes seconds and another program
 * can take the port in that time. If it is lost even so, move to the next free
 * one. A start that failed with its port still free failed for another reason,
 * and that error goes straight to the caller.
 *
 * @param {object} opts
 * @param {(port: number) => { start: () => Promise<void> }} opts.makePg
 * @param {() => Promise<number>} opts.pickPort
 * @param {(port: number) => Promise<boolean>} opts.isFree
 * @returns {Promise<{ pg: object, port: number }>}
 */
export async function startOnFreePort({ makePg, pickPort, isFree, attempts = 3 }) {
  for (let attempt = 1; ; attempt += 1) {
    const port = await pickPort();
    const pg = makePg(port);
    try {
      await pg.start();
      return { pg, port };
    } catch (e) {
      if (attempt >= attempts || await isFree(port)) throw e;
    }
  }
}

/** True when pgDir already holds an initialised cluster (initdb completed). */
export function clusterInitialised(pgDir, exists = existsSync) {
  return exists(join(pgDir, 'PG_VERSION'));
}

/** Last lines of the pg_ctl server log, for actionable start-failure errors. */
async function pgLogTail(logFile, lines = 12) {
  try {
    const { readFileSync } = await import('node:fs');
    const content = readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
    return ` Server log (${logFile}):\n${content.slice(-lines).join('\n')}`;
  } catch {
    return '';
  }
}

/**
 * Windows lifecycle for the embedded cluster, via pg_ctl.
 *
 * Why not embedded-postgres's own start(): it spawns postgres.exe directly,
 * and postgres.exe refuses to run under a token with admin privileges
 * ("Execution of PostgreSQL by a user with administrative permissions is not
 * permitted"). initdb self-restricts its token, pg_ctl restricts the token it
 * starts postgres with — postgres itself does not. Routing start/stop through
 * pg_ctl works from BOTH elevated and normal shells. Consequence: the server
 * is detached from this process, so a previous `up` may have left it running —
 * `pg_ctl status` first, and reuse it on its saved port.
 *
 * All effects are injectable for unit tests.
 */
export async function provisionEmbeddedWindows({
  baseDir, pgDir, preferredPort, isFree = isPortFree, logger = console,
  bins,                    // { pg_ctl } — default: installed through pg-runtime.js
  spawn = spawnSync,
  initCluster,             // default: embedded-postgres initialise()
  connectClient,           // default: pg Client — async (port) => { query, end }
}) {
  const localDb = new URL(LOCAL_DB_URL);
  const pgCtl = (bins ?? await loadBinaries({ baseDir, logger })).pg_ctl;
  const logFile = join(baseDir, 'pg.log');

  const running = spawn(pgCtl, ['-D', pgDir, 'status'], { stdio: 'ignore' }).status === 0;
  let port = preferredPort;
  if (running) {
    // A detached server from a previous `up` is still serving — reuse it on
    // the port it was started with (the saved databaseUrl's port). Probing
    // for a free port here would wrongly route around our own server.
    logger.error(`[ok] Embedded Postgres already running (port ${port}, data in ${pgDir})`);
  } else {
    port = await pickDbPort({ preferred: preferredPort, isFree, logger });
    const dirPreExisted = existsSync(pgDir);
    try {
      if (!clusterInitialised(pgDir)) {
        if (initCluster) {
          await initCluster({ pgDir, user: localDb.username, password: localDb.password });
        } else {
          const EmbeddedPostgres = await loadEmbeddedPostgres({ baseDir, logger });
          await new EmbeddedPostgres({
            databaseDir: pgDir,
            user: localDb.username,
            password: localDb.password,
            port,
            persistent: true,
            initdbFlags: INITDB_FLAGS,
          }).initialise();
        }
      }
      const res = spawn(
        pgCtl,
        ['-D', pgDir, '-o', `-p ${port}`, '-l', logFile, '-w', '-t', '60', 'start'],
        { stdio: 'ignore' },
      );
      if (res.error || res.status !== 0) {
        const reason = res.error ? res.error.message : `pg_ctl start exited ${res.status}.`;
        throw new Error(`${reason}${await pgLogTail(logFile)}`);
      }
    } catch (e) {
      if (!dirPreExisted) {
        rmSync(pgDir, { recursive: true, force: true });
      }
      throw new Error(embeddedFailureMessage(e));
    }
    logger.error(`[ok] Embedded Postgres running (port ${port}, data in ${pgDir})`);
  }

  await createDashclawDatabase({ port, localDb, connectClient });
  return {
    databaseUrl: localDbUrlFor(port),
    stop: async () => {
      spawn(pgCtl, ['-D', pgDir, '-m', 'fast', 'stop'], { stdio: 'ignore' });
    },
  };
}

/** CREATE DATABASE dashclaw, tolerating "already exists" (resume). */
async function createDashclawDatabase({ port, localDb, connectClient }) {
  const connect = connectClient ?? (async (p) => {
    const { default: pg } = await import('pg');
    const client = new pg.Client({
      host: 'localhost', port: p,
      user: localDb.username, password: localDb.password,
      database: 'postgres',
    });
    await client.connect();
    return client;
  });
  const client = await connect(port);
  try {
    await client.query(`CREATE DATABASE ${localDb.pathname.slice(1)}`);
  } catch (e) {
    if (e.code !== '42P04') throw e; // 42P04 = duplicate_database (resume)
  } finally {
    await client.end();
  }
}

/**
 * Waits until Postgres on `port` answers a query, or throws.
 *
 * An open port is not enough for a container: Docker accepts connections on the
 * published port as soon as the container exists, and drops them until the
 * server inside listens. The image also runs a private server first, to create
 * the database, and restarts it. Setup that starts in that window fails with
 * `read ECONNRESET`.
 */
export async function waitForPostgres(port, timeoutMs, { connectClient = connectLocalDb, retryMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    try {
      const client = await connectClient(port);
      try { await client.query('SELECT 1'); } finally { await client.end().catch(() => {}); }
      return;
    } catch (e) {
      // A SQLSTATE means a server read the request and refused it. Only
      // "still starting up" (57P03) is worth asking again.
      if (/^[0-9A-Z]{5}$/.test(e.code ?? '') && e.code !== '57P03') {
        throw new Error(`Postgres on port ${port} refused the connection: ${e.message}`);
      }
      last = e;
    }
    await new Promise((r) => setTimeout(r, retryMs));
  } while (Date.now() < deadline);
  throw new Error(`Postgres on port ${port} did not answer within ${timeoutMs / 1000}s (${last.message || last.code}).`);
}

/** A client on the `dashclaw` database of the local container. */
async function connectLocalDb(port) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: localDbUrlFor(port), connectionTimeoutMillis: 3000 });
  client.on('error', () => {}); // a dropped idle connection must not end the process
  await client.connect();
  return client;
}
