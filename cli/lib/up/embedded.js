// cli/lib/up/embedded.js
//
// Runs the built in Postgres, on every system, through initdb and pg_ctl.
// pg_ctl leaves the server detached: `up` stops it when it ends, and
// `dashclaw down` stops it from what `up` saved. On Windows pg_ctl is also the
// only way that works from an administrator terminal, because postgres.exe
// refuses such a token and pg_ctl gives it a restricted one.
//
// Postgres refuses to run as root too: a root shell on a VPS, a default Docker
// container, most CI jobs. The cluster then runs as another account, and that
// account cannot reach the programs and data under /root, which is mode 0700
// (the first run used to die with `spawn ... initdb EACCES`). So, as root:
//   1. pick an account that already exists (the owner of an existing cluster,
//      else `postgres`, else `nobody`) and never create one;
//   2. check, by actually running as that account, whether it can execute the
//      programs and enter the data directory, and move whichever it cannot
//      reach under a root-owned, world-traversable directory
//      (/var/lib/dashclaw by default).
//
// Every effect is injectable for unit tests.

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { spawn as spawnChild, spawnSync } from 'node:child_process';

/** Where relocated binaries and data may live, in order of preference. */
export const ROOT_RUNTIME_DIRS = ['/var/lib/dashclaw', '/opt/dashclaw', join(tmpdir(), 'dashclaw-root')];

const ACCOUNT_CANDIDATES = ['postgres', 'nobody'];

/** True when this process is root on a POSIX system. */
export function runningAsRoot({ platform = process.platform, getuid = process.getuid } = {}) {
  return platform !== 'win32' && typeof getuid === 'function' && getuid() === 0;
}

/** uid/gid of a named account, or null when it does not exist (or is root). */
export function lookupAccount(name, { spawn = spawnSync } = {}) {
  const read = (flag) => {
    const res = spawn('id', [flag, name], { encoding: 'utf8' });
    if (res.error || res.status !== 0) return null;
    const n = Number(String(res.stdout).trim());
    return Number.isInteger(n) ? n : null;
  };
  const uid = read('-u');
  const gid = read('-g');
  if (uid === null || gid === null || uid === 0) return null;
  return { name, uid, gid };
}

/**
 * The account the cluster runs as. An existing cluster keeps its owner, so an
 * install made by an older CLI (owned by `postgres`) keeps working.
 */
export function pickAccount({
  pgDir, exists = existsSync, stat = statSync, lookup = lookupAccount,
} = {}) {
  if (pgDir && exists(join(pgDir, 'PG_VERSION'))) {
    try {
      const { uid, gid } = stat(pgDir);
      if (uid !== 0) return { name: `uid ${uid}`, uid, gid };
    } catch { /* fall through to the named accounts */ }
  }
  for (const name of ACCOUNT_CANDIDATES) {
    const found = lookup(name);
    if (found) return found;
  }
  return null;
}

/** Runs `sh -c <script> sh <arg>` as the account; true on exit 0. */
function asAccount(account, script, arg, spawn) {
  const res = spawn('/bin/sh', ['-c', script, 'sh', arg], {
    uid: account.uid, gid: account.gid, stdio: 'ignore', cwd: '/',
  });
  return !res.error && res.status === 0;
}

/** Can the account execute this file (every parent traversable, file r-x)? */
export function canExecute(file, account, { spawn = spawnSync } = {}) {
  return asAccount(account, 'test -x "$1"', file, spawn);
}

/** Can the account enter this directory? */
export function canEnter(dir, account, { spawn = spawnSync } = {}) {
  return asAccount(account, 'cd "$1"', dir, spawn);
}

/**
 * First candidate root directory that can be created and that the account can
 * enter. Root-owned and 0755: the account traverses it, only root writes it.
 * Anyone can make a folder of that name in /tmp first, and what lies in it is
 * run later, so one that is a link or belongs to somebody else is passed over.
 */
export function pickRuntimeRoot(account, {
  candidates = ROOT_RUNTIME_DIRS, mkdir = mkdirSync, lstat = lstatSync, chmod = chmodSync, enter = canEnter,
} = {}) {
  for (const dir of candidates) {
    try {
      mkdir(dir, { recursive: true });
      const found = lstat(dir);
      if (!found.isDirectory() || found.uid !== 0) continue;
      chmod(dir, 0o755);
      if (enter(dir, account)) return dir;
    } catch { /* read-only or forbidden: try the next one */ }
  }
  return null;
}

/** Stable, short directory name for one state directory's relocated data. */
export function dataKey(baseDir) {
  return createHash('sha256').update(String(baseDir)).digest('hex').slice(0, 12);
}

/**
 * Copies the Postgres `native` tree (bin, lib, share) somewhere the account
 * can execute it. Idempotent: a finished copy is reused. The copy lands under
 * a temporary name first so an interrupted run never leaves half a runtime
 * behind under the final name.
 */
export function relocateBinaries({
  nativeDir, runtimeRoot, version, spawn = spawnSync, exists = existsSync,
  mkdir = mkdirSync, rename = renameSync, rm = rmSync,
}) {
  const dest = join(runtimeRoot, 'pg-runtime', version.replace(/[^A-Za-z0-9._-]/g, '_'));
  if (!exists(join(dest, 'bin', 'initdb'))) {
    mkdir(dirname(dest), { recursive: true });
    spawn('chmod', ['755', dirname(dest)], { stdio: 'ignore' }); // root may have a strict umask
    const staging = `${dest}.partial-${process.pid}`;
    rm(staging, { recursive: true, force: true });
    // cp -R keeps the lib symlinks; the tree is ~60 MB and copies in about a second.
    const res = spawn('cp', ['-R', nativeDir, staging], { stdio: 'ignore' });
    if (res.error || res.status !== 0) {
      rm(staging, { recursive: true, force: true });
      throw new Error(`could not copy the Postgres binaries to ${dest}`);
    }
    spawn('chmod', ['-R', 'go-w,a+rX', staging], { stdio: 'ignore' });
    rm(dest, { recursive: true, force: true });
    rename(staging, dest);
  }
  return {
    initdb: join(dest, 'bin', 'initdb'),
    pg_ctl: join(dest, 'bin', 'pg_ctl'),
    postgres: join(dest, 'bin', 'postgres'),
  };
}

function readLogFile(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function lastLines(text, n = 12) {
  return String(text || '').trim().split(/\r?\n/).slice(-n).join('\n');
}

/** spawnSync without holding up the app download that runs at the same time. */
function runAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawnChild(cmd, args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ error, status: null, stdout, stderr }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * Starts (or reuses) the cluster in `pgDir`, as another account when this
 * process is root.
 *
 * @returns {Promise<{ port: number, pgDir: string, lifecycle: object, stop: Function, reused: boolean }>}
 *   `lifecycle` is what `dashclaw down` needs to stop the detached server.
 */
export async function provisionEmbedded({
  baseDir, pgDir, preferredPort, pickPort, user, password, initdbFlags, version,
  logger = console,
  bins,                         // { initdb, pg_ctl, postgres } as installed by npm
  spawn = spawnSync,
  run = runAsync,               // the two slow steps: initdb and the start
  readLog = readLogFile,
  root = runningAsRoot(),
  account = root ? pickAccount({ pgDir }) : null,
  runtimeRoots = ROOT_RUNTIME_DIRS,
  onStart = () => {},           // told how to stop the server just before it starts
  fs = { exists: existsSync, mkdir: mkdirSync, chown: chownSync, chmod: chmodSync, lstat: lstatSync, write: writeFileSync, rm: rmSync },
}) {
  if (root && !account) {
    throw new Error(
      'Postgres will not run as root, and this machine has no unprivileged account to run it as '
      + '(looked for "postgres" and "nobody"). Re-run as a normal user, or use --db docker or --db url.',
    );
  }

  let runtimeRoot = null;
  const needRuntimeRoot = () => {
    if (!runtimeRoot) {
      runtimeRoot = pickRuntimeRoot(account, {
        candidates: runtimeRoots, lstat: fs.lstat, enter: (dir, who) => canEnter(dir, who, { spawn }),
      });
      if (!runtimeRoot) {
        throw new Error(
          `Postgres will not run as root, and none of ${runtimeRoots.join(', ')} can be used to hold it `
          + `for the "${account.name}" account. Re-run as a normal user, or use --db docker or --db url.`,
        );
      }
    }
    return runtimeRoot;
  };

  // 1. Binaries the account can execute.
  let active = bins;
  if (account && !canExecute(bins.initdb, account, { spawn })) {
    const root = needRuntimeRoot();
    active = relocateBinaries({ nativeDir: dirname(dirname(bins.initdb)), runtimeRoot: root, version: bins.version ?? version, spawn });
    if (!canExecute(active.initdb, account, { spawn })) {
      throw new Error(`the "${account.name}" account cannot execute ${active.initdb}`);
    }
  }

  // 2. A data directory the account can reach. An existing cluster stays put.
  const own = (path) => { if (account) fs.chown(path, account.uid, account.gid); };
  let dataDir = pgDir;
  let logFile = join(baseDir, 'pg.log');
  const existingHere = fs.exists(join(pgDir, 'PG_VERSION'));
  if (account && !existingHere && !canEnter(baseDir, account, { spawn })) {
    const home = join(needRuntimeRoot(), 'pg-data', dataKey(baseDir));
    fs.mkdir(home, { recursive: true });
    fs.chmod(dirname(home), 0o755);
    fs.chmod(home, 0o755);
    dataDir = join(home, 'data');
    logFile = join(home, 'pg.log');
  }
  const dirPreExisted = fs.exists(dataDir);
  fs.mkdir(dataDir, { recursive: true });
  own(dataDir);
  fs.chmod(dataDir, 0o700);
  // pg_ctl opens the log as the account, so it has to own the file.
  fs.write(logFile, '', { flag: 'a' });
  own(logFile);

  const ids = account ? { uid: account.uid, gid: account.gid } : {};
  const runAs = {
    ...ids,
    cwd: dirname(dataDir),
    // Root's HOME is one the account cannot read; point it somewhere it can.
    env: { ...process.env, LC_MESSAGES: 'C', ...(account ? { HOME: dirname(dataDir) } : {}) },
    windowsHide: true,
  };
  const as = account ? ` as "${account.name}"` : '';
  const lifecycle = { pgCtl: active.pg_ctl, dataDir, ...ids };
  const stop = async () => {
    spawn(active.pg_ctl, ['-D', dataDir, '-m', 'fast', 'stop'], { ...runAs, stdio: 'ignore' });
  };

  const running = spawn(active.pg_ctl, ['-D', dataDir, 'status'], { ...runAs, stdio: 'ignore' }).status === 0;
  if (running) {
    logger.error(`[ok] Embedded Postgres already running (port ${preferredPort}, data in ${dataDir})`);
    return { port: preferredPort, pgDir: dataDir, lifecycle, stop, reused: true };
  }

  // The port probe and the server's own bind are two separate moments; another
  // process can take the port in between ("Address already in use"). Move on
  // to the next free port a few times before giving up.
  const PORT_ATTEMPTS = 4;
  let port = await pickPort(preferredPort);
  onStart(lifecycle);
  try {
    if (!fs.exists(join(dataDir, 'PG_VERSION'))) {
      const pwFile = join(dirname(dataDir), `.pw-${process.pid}`);
      fs.write(pwFile, `${password}\n`, { mode: 0o600 });
      own(pwFile);
      try {
        const initdb = (more = []) => run(active.initdb, [
          `--pgdata=${dataDir}`, '--auth=password', `--username=${user}`, `--pwfile=${pwFile}`,
          '--lc-messages=C', ...initdbFlags, ...more,
        ], { ...runAs, stdio: ['ignore', 'pipe', 'pipe'] });
        let init = await initdb();
        // Some containers have next to no shared memory. Postgres can use files instead.
        if (init.status && /could not \w+ shared memory segment/.test(init.stderr)) {
          init = await initdb(['--set', 'dynamic_shared_memory_type=mmap']);
        }
        const nameless = /could not look up effective user ID (\d+)/.exec(init.stderr);
        if (nameless) {
          throw new Error(
            `user id ${nameless[1]} has no name on this machine, and Postgres does not start without one. `
            + 'Run this as a user that is listed in /etc/passwd (for a container: another --user).\n',
          );
        }
        // The file is there, so what is missing is the loader it names (NixOS, Guix).
        if (init.error?.code === 'ENOENT') {
          throw new Error(
            'this system does not run programs built for other Linux systems, as NixOS does not. '
            + 'Use Docker, or set DASHCLAW_DATABASE_URL to a Postgres you have.\n',
          );
        }
        if (init.error || init.status !== 0) {
          throw new Error(
            `initdb failed${as}${init.error ? ` (${init.error.message})` : ` (exit ${init.status})`}.\n`
            + lastLines(init.stderr || init.stdout),
          );
        }
      } finally {
        fs.rm(pwFile, { force: true });
      }
    }
    // Only TCP is used. A socket file needs a folder that may not exist (Alpine) or be shared.
    const noSocket = process.platform === 'win32' ? '' : " -k ''";
    for (let attempt = 1; ; attempt += 1) {
      // Start each attempt with an empty log so the tail below is this attempt's.
      fs.write(logFile, '', { flag: 'w' });
      const start = await run(
        active.pg_ctl,
        ['-D', dataDir, '-o', `-p ${port}${noSocket}`, '-l', logFile, '-w', '-t', '60', 'start'],
        { ...runAs, stdio: 'ignore' },
      );
      if (!start.error && start.status === 0) break;
      const log = readLog(logFile);
      if (!start.error && attempt < PORT_ATTEMPTS && /Address already in use/i.test(log)) {
        const next = await pickPort(port + 1);
        logger.error(`[warn] Port ${port} was taken while Postgres was starting; trying ${next}.`);
        port = next;
        continue;
      }
      const tail = log ? `\nServer log (${logFile}):\n${lastLines(log)}` : '';
      throw new Error(`${start.error ? start.error.message : `pg_ctl start exited ${start.status}.`}${tail}`);
    }
  } catch (e) {
    if (!dirPreExisted) fs.rm(dataDir, { recursive: true, force: true });
    throw e;
  }

  const moved = dataDir === pgDir ? '' : ' (kept outside the home directory so Postgres can run unprivileged)';
  logger.error(`[ok] Embedded Postgres running${as} (port ${port}, data in ${dataDir})${moved}`);
  return { port, pgDir: dataDir, lifecycle, stop, reused: false };
}

/**
 * Stops a detached embedded server recorded by a previous `up`.
 * Returns true when pg_ctl reported a clean stop.
 */
export function stopRecordedEmbedded(lifecycle, { spawn = spawnSync } = {}) {
  if (!lifecycle?.pgCtl || !lifecycle?.dataDir) return false;
  const opts = { stdio: 'ignore', windowsHide: true };
  if (Number.isInteger(lifecycle.uid) && Number.isInteger(lifecycle.gid)) {
    opts.uid = lifecycle.uid;
    opts.gid = lifecycle.gid;
    opts.cwd = '/';
  }
  const res = spawn(lifecycle.pgCtl, ['-D', lifecycle.dataDir, '-m', 'fast', 'stop'], opts);
  return !res.error && res.status === 0;
}
