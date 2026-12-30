#!/usr/bin/env node
/**
 * The local channel stack: the emulator hub plus a DashClaw that talks to it.
 *
 *   npm run channels:demo                       start it and keep it up (Ctrl+C stops it)
 *   node scripts/mobile-acceptance/stack.mjs --once     start it in the background, wait until it is healthy, exit
 *   node scripts/mobile-acceptance/stack.mjs --status   say whether it is up
 *   node scripts/mobile-acceptance/stack.mjs --stop     stop the background stack
 *
 * What it does, in order:
 *   1. checks that a database is configured (process env, else .env.local,
 *      which Next loads by itself). With none it tries the embedded Postgres
 *      that `dashclaw up` uses (cli/lib/up/db.js) and migrates it.
 *   2. starts the hub (emulators/hub.mjs) and reads GET /_control/env.
 *   3. starts DashClaw on port 3210 with that env, NEXTAUTH_URL, the rate limit
 *      off, and an API key and admin password generated for this run. Process
 *      env wins over .env.local, so nothing here reads that file. Every channel
 *      setting the hub did not hand out is blanked, so a real Slack token in
 *      .env.local is never used by a stack that talks to emulators.
 *   4. waits for /api/health, warms the routes the channels use, then calls
 *      POST /_control/prepare so each emulator can run its install handshake.
 *   5. prints the URLs and the admin password.
 *
 * What a channel may answer is the product default until an admin changes it:
 * strict, so a high risk request arrives as fixed words and a link. Change it
 * in DashClaw (Integrations) or with scripts/mobile-acceptance/policy.mjs,
 * which signs in as the admin. Nothing here writes settings into the database.
 * The one part of it that lives in env is which DashClaw account the Telegram
 * and the Discord approver are, see --server-approver.
 *
 * Host forms matter. DashClaw is addressed as http://localhost:3210 everywhere
 * (NEXTAUTH_URL, the hub's callback target, the phone browser), because signed
 * links, the session cookie and Twilio style URL signatures are all bound to
 * that exact origin. The hub is http://127.0.0.1:<port>, the form it reports
 * itself and the only form DashClaw accepts for push endpoints and JWKS.
 *
 * Works the same on Linux, macOS and Windows: node and next are started with
 * argv arrays, never through a shell.
 *
 * Options:
 *   --hub-port <n>    hub port (default 4010)
 *   --port <n>        DashClaw port (default 3210)
 *   --prod            run `next start` when a production build exists in .next
 *   --embedded        use a throwaway embedded Postgres even when a database is configured,
 *                     so your own database is never touched (needs npm install --prefix cli)
 *   --allow-remote-db start even when the configured database is not on this machine
 *   --no-warm         skip the route warm up
 *   --server-approver <id>  the DashClaw account that the Telegram and the Discord
 *                     approver are linked to (default usr_local_admin, the admin
 *                     whose password this stack generates). Name an account that is
 *                     not an admin to see both channels refuse
 *   --json            machine readable output, no secrets
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SELF = fileURLToPath(import.meta.url);
const STATE_DIR = path.join(ROOT, 'artifacts', 'mobile-acceptance', '.stack');
const STATE_FILE = path.join(STATE_DIR, 'stack.json');
const LOG_FILE = path.join(STATE_DIR, 'stack.log');
const IS_WINDOWS = process.platform === 'win32';

const HUB_READY_TIMEOUT_MS = 20000;
const DASHCLAW_READY_TIMEOUT_MS = 300000;
const DAEMON_READY_TIMEOUT_MS = 330000;
/** How old a message must be before the hub answers it, see --settle-ms in emulators/hub.mjs. */
const SETTLE_MS = 500;

/**
 * Channel settings DashClaw reads from env. Any of these the hub does not
 * hand out is blanked for the child, so a real value in .env.local stays
 * unused. Kept in step with CHANNEL_CONFIG_KEYS in
 * app/lib/approval-channels/config.ts (read from that file when present).
 */
const CHANNEL_ENV_FALLBACK = [
  'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_APPROVAL_CHANNEL_ID', 'SLACK_CHANNEL_ID',
  'SLACK_APPROVER_USER_IDS', 'SLACK_TEAM_ID',
  'TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID', 'TEAMS_APPROVER_AAD_IDS', 'TEAMS_CONVERSATION_REF',
  'RESEND_API_KEY', 'SENDGRID_API_KEY', 'SENDGRID_FROM_EMAIL', 'APPROVAL_EMAIL_TO', 'APPROVAL_EMAIL_FROM', 'ALERT_FROM_EMAIL',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER', 'SMS_APPROVER_NUMBERS',
  'PAGERDUTY_ROUTING_KEY', 'PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS',
  'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT',
  'DASHCLAW_APPROVALS_SLACK', 'DASHCLAW_APPROVALS_TEAMS', 'DASHCLAW_APPROVALS_EMAIL',
  'DASHCLAW_APPROVALS_SMS', 'DASHCLAW_APPROVALS_PAGERDUTY', 'DASHCLAW_APPROVALS_PUSH',
];
/** The account a sign in with the local admin password gets, see app/api/auth/local/route.ts. */
const LOCAL_ADMIN_ID = 'usr_local_admin';
/** Telegram and Discord have one approver each, linked to a DashClaw account in env. Every other link is a setting. */
const SERVER_APPROVER_ENV = ['TELEGRAM_APPROVER_DASHCLAW_USER_ID', 'DISCORD_APPROVER_DASHCLAW_USER_ID'];
/** Telegram and Discord predate the adapters and read env directly. */
const LEGACY_CHANNEL_ENV = [
  'TELEGRAM_BOT_TOKEN', 'TELEGRAM_ADMIN_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_APPROVER_ORG_ID',
  'DISCORD_BOT_TOKEN', 'DISCORD_APPROVER_USER_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_APPROVER_ORG_ID',
  'DISCORD_WEBHOOK_URL',
  ...SERVER_APPROVER_ENV,
];
const SECRET_KEY_RE = /(TOKEN|SECRET|PASSWORD|PRIVATE|AUTH|API_KEY|ROUTING_KEY|SIGNING)/i;

export function parseArgs(argv) {
  const out = {
    hubPort: 4010, port: 3210, once: false, daemon: false, stop: false, status: false,
    json: false, prod: false, allowRemoteDb: false, warm: true, org: 'org_default',
    serverApprover: LOCAL_ADMIN_ID,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--hub-port') out.hubPort = Number(argv[++i]);
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--org') out.org = String(argv[++i]);
    else if (a === '--server-approver') out.serverApprover = String(argv[++i] ?? '');
    else if (a === '--once') out.once = true;
    else if (a === '--daemon') out.daemon = true;
    else if (a === '--stop') out.stop = true;
    else if (a === '--status') out.status = true;
    else if (a === '--json') out.json = true;
    else if (a === '--prod') out.prod = true;
    else if (a === '--allow-remote-db') out.allowRemoteDb = true;
    else if (a === '--embedded') out.embedded = true;
    else if (a === '--no-warm') out.warm = false;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown option: ${a}`);
  }
  if (!Number.isInteger(out.hubPort) || !Number.isInteger(out.port)) throw new Error('ports must be integers');
  if (!/^[\w.:-]{1,128}$/.test(out.serverApprover)) throw new Error('--server-approver must be the id of a DashClaw account');
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function channelEnvKeys() {
  const keys = new Set([...CHANNEL_ENV_FALLBACK, ...LEGACY_CHANNEL_ENV]);
  try {
    const source = fs.readFileSync(path.join(ROOT, 'app', 'lib', 'approval-channels', 'config.ts'), 'utf8');
    const block = /CHANNEL_CONFIG_KEYS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(source)?.[1] ?? '';
    for (const match of block.matchAll(/'([A-Z][A-Z0-9_]+)'/g)) keys.add(match[1]);
  } catch {
    // The static list above is the fallback.
  }
  return [...keys];
}

function portInUse(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (used) => { socket.destroy(); resolve(used); };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function getJson(url, { timeoutMs = 5000, headers = {}, method = 'GET', body } = {}) {
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

async function waitFor(label, probe, timeoutMs, intervalMs = 500, alive = () => true) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer yet';
  while (Date.now() < deadline) {
    if (!alive()) throw new Error(`${label} exited before it was ready`);
    try {
      const result = await probe();
      if (result === true) return;
      last = String(result);
    } catch (err) {
      last = String(err?.message || err);
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label} was not ready after ${Math.round(timeoutMs / 1000)}s (${last})`);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

/** Stop one process this script started, and everything under it. */
async function killTree(pid, { graceMs = 6000 } = {}) {
  if (!pidAlive(pid)) return;
  if (IS_WINDOWS) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  // Children are started as group leaders, so the negative pid reaches the
  // whole tree (next dev runs its server in a child process).
  const signal = (sig) => {
    try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* gone */ } }
  };
  signal('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && pidAlive(pid)) await sleep(150);
  if (pidAlive(pid)) signal('SIGKILL');
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}

function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, STATE_FILE);
}

function readSecrets(state) {
  try { return JSON.parse(fs.readFileSync(state.secrets_file, 'utf8')); } catch { return null; }
}

async function stackHealth(state) {
  if (!state?.urls) return { hub: false, dashclaw: false };
  const probe = async (url) => {
    try { return (await getJson(url, { timeoutMs: 4000 })).status === 200; } catch { return false; }
  };
  const [hub, dashclaw] = await Promise.all([
    probe(`${state.urls.hub}/_control/health`),
    probe(`${state.urls.dashclaw}/api/health`),
  ]);
  return { hub, dashclaw };
}

function publicView(state, health) {
  if (!state) return { running: false };
  return {
    running: Boolean(health?.hub && health?.dashclaw),
    phase: state.phase,
    started_at: state.started_at,
    mode: state.mode,
    urls: state.urls,
    channels: state.channels || [],
    missing_channels: state.missing_channels || [],
    prepare: state.prepare || null,
    database: state.database || null,
    server_approver: state.server_approver || null,
    pids: state.pids,
    log_file: state.log_file,
    secrets_file: state.secrets_file,
    error: state.error || null,
    health: health || null,
  };
}

// ── Supervisor ──────────────────────────────────────────────────────────────

function makeRedactor(values) {
  const secrets = [...new Set(values.filter((v) => typeof v === 'string' && v.length >= 8))]
    .sort((a, b) => b.length - a.length);
  return (line) => {
    let out = line;
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join(`${secret.slice(0, 4)}[redacted]`);
    }
    return out;
  };
}

async function ensureDatabase(opts, log) {
  const info = spawnSync(process.execPath, [path.join(HERE, 'fixtures.mjs'), 'db-info'], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  });
  let db;
  try { db = JSON.parse(String(info.stdout || '').trim().split('\n').pop()); } catch { db = null; }
  if (!db?.ok) throw new Error(`could not read the database configuration: ${String(info.stderr || info.stdout).slice(0, 300)}`);

  if (db.configured && !opts.embedded) {
    if (db.host_class !== 'local' && !opts.allowRemoteDb) {
      throw new Error(
        `the configured database is ${db.host_class}, not on this machine. The stack creates test approvals, `
        + 'so it only starts against a local database. Pass --embedded to use a throwaway one, point DATABASE_URL at a local Postgres, '
        + 'or pass --allow-remote-db if this database is a disposable one.',
      );
    }
    return { info: db, env: {}, stop: async () => {} };
  }

  // No DATABASE_URL anywhere: reuse the embedded Postgres `dashclaw up` runs.
  log(`[stack] ${opts.embedded ? '--embedded was given' : 'no DATABASE_URL configured'}, using the embedded Postgres from cli/lib/up/db.js`);
  let provisionDatabase;
  try {
    ({ provisionDatabase } = await import(pathToFileURL(path.join(ROOT, 'cli', 'lib', 'up', 'db.js')).href));
  } catch (err) {
    throw new Error(`the embedded Postgres helper could not be loaded (${err.message}). Set DATABASE_URL in .env.local and run npm run db:migrate.`);
  }
  let provisioned;
  try {
    provisioned = await provisionDatabase({
      mode: 'embedded',
      baseDir: path.join(STATE_DIR, 'embedded-db'),
      logger: { error: (m) => log(`[stack] ${m}`), log: (m) => log(`[stack] ${m}`) },
    });
  } catch (err) {
    throw new Error(
      `embedded Postgres could not start (${err.message}). `
      + 'The embedded-postgres package belongs to the cli workspace and is not a root dependency: run npm install --prefix cli once. '
      + 'Or use a local Postgres: set DATABASE_URL in .env.local, then npm run db:migrate.',
    );
  }
  log('[stack] migrating the embedded database');
  const migrate = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'auto-migrate.mjs')], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, DATABASE_URL: provisioned.databaseUrl, DASHCLAW_ENV_FILE_DISABLE: '1' },
  });
  if (migrate.status !== 0) {
    await provisioned.stop().catch(() => {});
    throw new Error(`migration of the embedded database failed: ${String(migrate.stderr || migrate.stdout).slice(-400)}`);
  }
  return {
    info: { ...db, configured: true, host_class: 'local', source: 'embedded' },
    env: { DATABASE_URL: provisioned.databaseUrl },
    stop: () => provisioned.stop(),
  };
}

function resolveNext(opts) {
  const require = createRequire(path.join(ROOT, 'package.json'));
  const bin = require.resolve('next/dist/bin/next');
  if (opts.prod) {
    if (!fs.existsSync(path.join(ROOT, '.next', 'BUILD_ID'))) {
      throw new Error('--prod needs a production build in .next. Run `npx next build` first, or drop --prod to use the dev server.');
    }
    return { bin, args: ['start', '-p', String(opts.port)], mode: 'next start' };
  }
  return { bin, args: ['dev', '-p', String(opts.port)], mode: 'next dev' };
}

async function warmRoutes(base, apiKey, log) {
  const keyed = { 'x-api-key': apiKey, 'content-type': 'application/json' };
  // The dev server compiles a route on its first request. Touch the ones an
  // approval round trip uses, so the first real approval is not the slow one.
  // The callback routes are sent an empty body and are expected to refuse it.
  const calls = [
    ['GET', '/approve'], ['GET', '/login'],
    ['GET', '/api/actions?status=pending_approval&limit=1', keyed],
    ['GET', '/api/guard/decisions?decision=require_approval&limit=1', keyed],
    ['GET', '/api/policies', keyed],
    ['GET', '/api/actions/act_warmup_does_not_exist', keyed],
    ['POST', '/api/actions', keyed, '{}'],
    ['POST', '/api/approvals/act_warmup_does_not_exist', keyed, '{"decision":"deny"}'],
    ['GET', '/api/push/subscriptions', keyed],
    ['GET', '/api/settings?key=APPROVAL_APPROVER_LINKS', keyed],
    ['GET', '/api/keys', keyed],
    ['GET', '/api/activity?limit=1', keyed],
    ['POST', '/api/guard', keyed, '{}'],
    // No password at all is refused before it counts as a failed sign in.
    ['POST', '/api/auth/local', { 'content-type': 'application/json' }, '{}'],
    ['POST', '/api/approval-channels/link', { 'content-type': 'application/json' }, '{"token":"warmup","intent":"preview"}'],
    ['POST', '/api/approval-channels/slack', {}, ''],
    ['POST', '/api/approval-channels/teams', {}, ''],
    ['POST', '/api/approval-channels/sms', {}, ''],
    ['POST', '/api/approval-channels/pagerduty', {}, ''],
    ['POST', '/api/telegram/webhook', { 'content-type': 'application/json' }, '{}'],
    ['POST', '/api/discord/interactions', { 'content-type': 'application/json' }, '{}'],
  ];
  const started = Date.now();
  for (const [method, route, headers = {}, body] of calls) {
    try {
      await fetch(`${base}${route}`, { method, headers, body, signal: AbortSignal.timeout(90000) }).then((r) => r.arrayBuffer());
    } catch (err) {
      log(`[stack] warm up ${method} ${route} did not answer: ${err.message}`);
    }
  }
  log(`[stack] routes warmed in ${((Date.now() - started) / 1000).toFixed(1)}s (refusals from the callback routes above are expected)`);
}

async function supervise(opts) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const logStream = fs.createWriteStream(LOG_FILE, { flags: 'w' });
  const foreground = !opts.daemon;
  let redact = (line) => line;
  const log = (line) => {
    const safe = redact(String(line));
    logStream.write(`${new Date().toISOString()} ${safe}\n`);
    if (foreground && !opts.json) process.stdout.write(`${safe}\n`);
  };

  const existing = readState();
  if (existing && pidAlive(existing.pids?.supervisor) && existing.pids.supervisor !== process.pid) {
    throw new Error(`a stack is already running (supervisor pid ${existing.pids.supervisor}). Stop it with: node scripts/mobile-acceptance/stack.mjs --stop`);
  }
  for (const [name, port] of [['hub', opts.hubPort], ['DashClaw', opts.port]]) {
    if (await portInUse(port)) throw new Error(`port ${port} (${name}) is already in use. Stop whatever holds it, or pick another with ${name === 'hub' ? '--hub-port' : '--port'}.`);
  }

  const urls = {
    dashclaw: `http://localhost:${opts.port}`,
    hub: `http://127.0.0.1:${opts.hubPort}`,
  };
  const apiKey = process.env.MOBILE_ACCEPTANCE_API_KEY || `dc_test_${crypto.randomBytes(24).toString('hex')}`;
  const adminPassword = process.env.MOBILE_ACCEPTANCE_ADMIN_PASSWORD || crypto.randomBytes(15).toString('base64url');
  const secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-mobile-acceptance-'));
  const secretsFile = path.join(secretsDir, 'secrets.json');
  const secrets = { api_key: apiKey, admin_password: adminPassword };
  redact = makeRedactor([apiKey, adminPassword]);

  const children = [];
  const state = {
    phase: 'starting',
    started_at: new Date().toISOString(),
    mode: null,
    urls,
    pids: { supervisor: process.pid },
    log_file: LOG_FILE,
    secrets_file: secretsFile,
    channels: [],
    missing_channels: [],
    prepare: null,
    database: null,
    server_approver: opts.serverApprover,
    error: null,
  };
  const saveSecrets = () => fs.writeFileSync(secretsFile, `${JSON.stringify(secrets)}\n`, { mode: 0o600 });
  saveSecrets();
  writeState(state);

  let stopDatabase = async () => {};
  let shuttingDown = false;
  const shutdown = async (code, reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reason) log(`[stack] stopping: ${reason}`);
    for (const child of [...children].reverse()) await killTree(child.pid);
    await stopDatabase().catch(() => {});
    try { fs.rmSync(secretsDir, { recursive: true, force: true }); } catch { /* best effort */ }
    writeState({ ...state, phase: code === 0 ? 'stopped' : 'failed', stopped_at: new Date().toISOString() });
    await new Promise((resolve) => logStream.end(resolve));
    process.exit(code);
  };
  process.on('SIGINT', () => { void shutdown(0, 'interrupted'); });
  process.on('SIGTERM', () => { void shutdown(0, 'terminated'); });
  if (!IS_WINDOWS) process.on('SIGHUP', () => { void shutdown(0, 'terminal closed'); });

  const start = (name, script, args, env) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A group of its own on POSIX, so the whole tree can be stopped by pid.
      detached: !IS_WINDOWS,
      windowsHide: true,
    });
    children.push(child);
    for (const stream of [child.stdout, child.stderr]) {
      readline.createInterface({ input: stream }).on('line', (line) => log(`[${name}] ${line}`));
    }
    child.on('exit', (code, signal) => {
      child.exited = true;
      if (!shuttingDown) void shutdown(1, `${name} exited unexpectedly (${signal || `code ${code}`})`);
    });
    return child;
  };

  try {
    const database = await ensureDatabase(opts, log);
    stopDatabase = database.stop;
    state.database = { host_class: database.info.host_class, source: database.info.source };
    if (database.env.DATABASE_URL) {
      secrets.database_url = database.env.DATABASE_URL;
      saveSecrets();
    }

    // 1. The hub. Its callbacks go to DashClaw's public origin, which is also
    //    the URL the Twilio style signatures are computed over.
    const hub = start('hub', path.join(HERE, 'emulators', 'hub.mjs'), [
      '--port', String(opts.hubPort), '--dashclaw', urls.dashclaw, '--org', opts.org, '--quiet', '--settle-ms', String(SETTLE_MS),
    ], { ...process.env });
    state.pids.hub = hub.pid;
    writeState(state);
    await waitFor('the emulator hub', async () => {
      const res = await getJson(`${urls.hub}/_control/health`);
      return res.status === 200 && res.json?.ok === true ? true : `HTTP ${res.status}`;
    }, HUB_READY_TIMEOUT_MS, 250, () => !hub.exited);
    const health = (await getJson(`${urls.hub}/_control/health`)).json;
    const hubEnv = (await getJson(`${urls.hub}/_control/env`)).json || {};
    state.channels = health.channels || [];
    const known = ['slack', 'teams', 'telegram', 'discord', 'sms', 'pagerduty', 'email', 'push'];
    state.missing_channels = known.filter((id) => !state.channels.includes(id));
    redact = makeRedactor([
      apiKey, adminPassword,
      ...Object.entries(hubEnv).filter(([key]) => SECRET_KEY_RE.test(key)).map(([, value]) => String(value)),
    ]);
    log(`[stack] hub up on ${urls.hub} with channels: ${state.channels.join(', ') || 'none'}`);
    if (state.missing_channels.length) log(`[stack] no emulator module yet for: ${state.missing_channels.join(', ')}`);

    // 2. DashClaw, with the hub's env on top of a clean channel slate.
    const blank = Object.fromEntries(channelEnvKeys().map((key) => [key, '']));
    const next = resolveNext(opts);
    state.mode = next.mode;
    const generated = {};
    if (!database.info.has_nextauth_secret) generated.NEXTAUTH_SECRET = crypto.randomBytes(32).toString('hex');
    if (!database.info.has_encryption_key) generated.ENCRYPTION_KEY = crypto.randomBytes(16).toString('hex');
    const dashclawEnv = {
      ...process.env,
      ...blank,
      ...generated,
      ...database.env,
      ...Object.fromEntries(Object.entries(hubEnv).map(([key, value]) => [key, String(value)])),
      ...Object.fromEntries(SERVER_APPROVER_ENV.map((key) => [key, opts.serverApprover])),
      NEXTAUTH_URL: urls.dashclaw,
      DASHCLAW_API_KEY: apiKey,
      DASHCLAW_API_KEY_ORG: opts.org,
      DASHCLAW_LOCAL_ADMIN_PASSWORD: adminPassword,
      DASHCLAW_DISABLE_RATE_LIMIT: 'true',
      DASHCLAW_APPROVAL_CHANNEL_DEBUG: 'true',
      // Demo mode makes approvals read only, which is not what this stack is for.
      DASHCLAW_MODE: '',
      NEXT_PUBLIC_DASHCLAW_MODE: '',
      NEXT_TELEMETRY_DISABLED: '1',
    };
    if (opts.prod) log('[stack] note: with --prod the app ignores DASHCLAW_DISABLE_RATE_LIMIT, so long matrix runs can be rate limited');
    const dashclaw = start('dashclaw', next.bin, next.args, dashclawEnv);
    state.pids.dashclaw = dashclaw.pid;
    writeState(state);
    log(`[stack] starting DashClaw (${next.mode}) on ${urls.dashclaw}, the first start compiles and can take a minute`);
    await waitFor('DashClaw', async () => {
      const res = await getJson(`${urls.dashclaw}/api/health`, { timeoutMs: 60000 });
      if (res.status !== 200) return `HTTP ${res.status}`;
      const db = res.json?.checks?.database?.status;
      if (db && db !== 'healthy') throw new Error(`DashClaw is up but its database is ${db}. Run: npm run db:migrate`);
      return true;
    }, DASHCLAW_READY_TIMEOUT_MS, 1000, () => !dashclaw.exited);

    // The key must work before anything else is tried with it.
    const auth = await getJson(`${urls.dashclaw}/api/actions?limit=1`, { headers: { 'x-api-key': apiKey }, timeoutMs: 120000 });
    if (auth.status !== 200) {
      throw new Error(`DashClaw refused the run's API key (HTTP ${auth.status} ${auth.text.slice(0, 200)}). If the answer names the schema, run: npm run db:migrate`);
    }
    if (opts.warm) await warmRoutes(urls.dashclaw, apiKey, log);

    // 3. Install handshakes, now that DashClaw answers.
    const prepared = await getJson(`${urls.hub}/_control/prepare`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' }, timeoutMs: 120000 });
    state.prepare = prepared.json?.results || {};
    for (const [channel, result] of Object.entries(state.prepare)) {
      log(`[stack] prepare ${channel}: ${result.ok ? 'ok' : `FAILED ${result.error}`}`);
    }

    state.phase = 'ready';
    state.ready_at = new Date().toISOString();
    writeState(state);
    if (foreground && !opts.json) printSummary(state, secrets);
    if (foreground && opts.json) process.stdout.write(`${JSON.stringify(publicView(state, { hub: true, dashclaw: true }))}\n`);
    log('[stack] ready');
  } catch (err) {
    state.error = String(err?.message || err);
    log(`[stack] failed: ${state.error}`);
    if (foreground) process.stderr.write(`\n[stack] ${redact(state.error)}\n`);
    await shutdown(1);
  }
}

function printSummary(state, secrets) {
  const lines = [
    '',
    'The channel stack is up.',
    '',
    `  DashClaw            ${state.urls.dashclaw}`,
    `  Phone approval app  ${state.urls.dashclaw}/approve`,
    `  Sign in             ${state.urls.dashclaw}/login`,
    `  Admin password      ${secrets?.admin_password ?? '(see the secrets file)'}`,
    '',
    `  Phone UI launcher   ${state.urls.hub}/`,
    ...state.channels.map((id) => `  ${`${id} app`.padEnd(19)} ${state.urls.hub}/app/${id}`),
    '',
    `  Channels without an emulator module: ${state.missing_channels.join(', ') || 'none'}`,
    `  Database: ${state.database?.host_class} (${state.database?.source})`,
    `  Log: ${state.log_file}`,
    '',
    'Create a pending approval to try it:  npm run test:mobile -- demo-approval',
    'What each channel may answer:         node scripts/mobile-acceptance/policy.mjs',
    'Let every channel answer anything:    node scripts/mobile-acceptance/policy.mjs --open',
    'Stop a background stack with:         node scripts/mobile-acceptance/stack.mjs --stop',
    '',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ── Commands ────────────────────────────────────────────────────────────────

async function cmdStatus(opts) {
  const state = readState();
  const alive = state ? pidAlive(state.pids?.supervisor) : false;
  const health = alive ? await stackHealth(state) : { hub: false, dashclaw: false };
  const view = publicView(alive ? state : null, health);
  if (opts.json) process.stdout.write(`${JSON.stringify(view)}\n`);
  else if (view.running) printSummary(state, readSecrets(state));
  else process.stdout.write(`The channel stack is not running${state?.error ? ` (last error: ${state.error})` : ''}.\n`);
  return view.running ? 0 : 3;
}

async function cmdStop(opts) {
  const state = readState();
  const say = (message, extra = {}) => {
    if (opts.json) process.stdout.write(`${JSON.stringify({ stopped: true, message, ...extra })}\n`);
    else process.stdout.write(`${message}\n`);
  };
  if (!state || !pidAlive(state.pids?.supervisor)) {
    say('No running stack to stop.');
    return 0;
  }
  // A pid can be reused after a crash. Only stop a supervisor whose own ports
  // still answer, or (on Linux) whose command line is this script.
  let ours = false;
  try {
    ours = fs.readFileSync(`/proc/${state.pids.supervisor}/cmdline`, 'utf8').includes('stack.mjs');
  } catch {
    const health = await stackHealth(state);
    ours = health.hub || health.dashclaw;
  }
  if (!ours) {
    writeState({ ...state, phase: 'stopped', error: 'stale state: the recorded pid belongs to another program' });
    say('The recorded stack is gone (its pid now belongs to another program). Nothing was stopped.');
    return 0;
  }
  if (IS_WINDOWS) {
    await killTree(state.pids.supervisor);
  } else {
    // The supervisor stops its own children and removes the secrets file.
    try { process.kill(state.pids.supervisor, 'SIGTERM'); } catch { /* gone */ }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && pidAlive(state.pids.supervisor)) await sleep(200);
    if (pidAlive(state.pids.supervisor)) await killTree(state.pids.supervisor, { graceMs: 1000 });
  }
  for (const name of ['dashclaw', 'hub']) await killTree(state.pids?.[name], { graceMs: 2000 });
  try { fs.rmSync(path.dirname(state.secrets_file), { recursive: true, force: true }); } catch { /* best effort */ }
  writeState({ ...state, phase: 'stopped', stopped_at: new Date().toISOString() });
  say('Stack stopped.');
  return 0;
}

async function cmdOnce(opts) {
  const existing = readState();
  if (existing && pidAlive(existing.pids?.supervisor)) {
    const health = await stackHealth(existing);
    if (existing.phase === 'ready' && health.hub && health.dashclaw) {
      if ((existing.server_approver ?? LOCAL_ADMIN_ID) !== opts.serverApprover) {
        throw new Error(`the running stack links the Telegram and Discord approver to ${existing.server_approver}, not to ${opts.serverApprover}. Stop it first: node scripts/mobile-acceptance/stack.mjs --stop`);
      }
      if (opts.json) process.stdout.write(`${JSON.stringify({ ...publicView(existing, health), reused: true })}\n`);
      else { process.stdout.write('The channel stack was already up.\n'); printSummary(existing, readSecrets(existing)); }
      return 0;
    }
    if (existing.phase !== 'starting') {
      throw new Error(`a stack supervisor (pid ${existing.pids.supervisor}) is running but not healthy. Stop it first: node scripts/mobile-acceptance/stack.mjs --stop`);
    }
  } else {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const args = [SELF, '--daemon', '--hub-port', String(opts.hubPort), '--port', String(opts.port), '--org', opts.org, '--server-approver', opts.serverApprover];
    if (opts.prod) args.push('--prod');
    if (opts.allowRemoteDb) args.push('--allow-remote-db');
    if (opts.embedded) args.push('--embedded');
    if (!opts.warm) args.push('--no-warm');
    const out = fs.openSync(path.join(STATE_DIR, 'supervisor.out'), 'w');
    const daemon = spawn(process.execPath, args, {
      cwd: ROOT, env: process.env, detached: true, windowsHide: true, stdio: ['ignore', out, out],
    });
    daemon.unref();
    fs.closeSync(out);
    // Wait for the daemon to write its own state before reading it.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (readState()?.pids?.supervisor === daemon.pid) break;
      if (!pidAlive(daemon.pid)) break;
      await sleep(150);
    }
  }

  const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = readState();
    if (state?.phase === 'ready') {
      if (opts.json) process.stdout.write(`${JSON.stringify({ ...publicView(state, { hub: true, dashclaw: true }), reused: false })}\n`);
      else printSummary(state, readSecrets(state));
      return 0;
    }
    if (state?.phase === 'failed' || (state && !pidAlive(state.pids?.supervisor))) {
      throw new Error(state?.error || `the stack supervisor exited before it was ready, see ${LOG_FILE}`);
    }
    await sleep(500);
  }
  throw new Error(`the stack was not ready in time, see ${LOG_FILE}`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  if (opts.help) {
    process.stdout.write('usage: node scripts/mobile-acceptance/stack.mjs [--once|--stop|--status] [--hub-port 4010] [--port 3210] [--server-approver usr_local_admin] [--prod] [--json]\n');
    return;
  }
  try {
    if (opts.status) process.exit(await cmdStatus(opts));
    if (opts.stop) process.exit(await cmdStop(opts));
    if (opts.once) process.exit(await cmdOnce(opts));
    await supervise(opts);
  } catch (err) {
    const message = String(err?.message || err);
    if (opts.json) process.stdout.write(`${JSON.stringify({ running: false, error: message })}\n`);
    process.stderr.write(`[stack] ${message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  await main();
}
