#!/usr/bin/env node
// Proves a prebuilt server bundle works on THIS machine with nothing but Node:
// extract, run setup, start the server, and check that it behaves like a
// source install. No npm install, no build, no network.
//
//   node scripts/prebuilt/smoke.mjs --bundle <file.tgz> [--database-url <postgresql://...>]
//                                   [--port 3350] [--dir <workdir>] [--keep]
//   node scripts/prebuilt/smoke.mjs --app <extracted dir> ...
//
// With --database-url (a fresh, empty Postgres database) every check runs:
// setup must succeed and a force push must come back `require_approval`.
// Without it the database checks are skipped and setup is expected to fail
// cleanly on the connection, which still proves that the bundled scripts load
// and run under bare `node` on this platform.
//
// Prints a JSON summary on stdout; exits 1 when a check fails.
// Needs `tar` on PATH (GNU tar or bsdtar; Windows ships bsdtar).

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function parseArgs(argv) {
  const out = { bundle: null, app: null, databaseUrl: null, port: 3350, dir: null, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bundle') out.bundle = resolve(argv[++i]);
    else if (a === '--app') out.app = resolve(argv[++i]);
    else if (a === '--database-url') out.databaseUrl = argv[++i];
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--dir') out.dir = resolve(argv[++i]);
    else if (a === '--keep') out.keep = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.bundle && !out.app) throw new Error('Pass --bundle <file.tgz> or --app <extracted dir>.');
  return out;
}

const seconds = (ms) => Math.round(ms / 10) / 100;
const note = (msg) => console.error(`[smoke] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** bsdtar on Windows: GNU tar from Git Bash reads `C:\path` as a remote host. */
function tarBinary() {
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  return process.platform === 'win32' && existsSync(system) ? system : 'tar';
}

/**
 * The environment setup runs in: nothing from a developer shell or a CI job
 * may help it. Elsewhere than Windows that is PATH and HOME alone. Windows
 * needs more of its own variables to start a process at all, so there the
 * keys that could influence DashClaw are removed instead.
 */
function cleanEnv() {
  if (process.platform !== 'win32') {
    return { PATH: process.env.PATH ?? '', ...(process.env.HOME ? { HOME: process.env.HOME } : {}) };
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(DATABASE_URL|DASHCLAW_|NEXTAUTH_|NEXT_|ENCRYPTION_KEY|CRON_SECRET|NODE_OPTIONS|NODE_PATH|npm_)/i.test(key)) delete env[key];
  }
  return env;
}

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) => (key in values ? String(values[key]) : `{${key}}`));
}

/** Runs the bundled setup the way the manifest says and returns its last JSON line. */
function runSetup(appDir, manifest, databaseUrl) {
  const args = manifest.setup.args.map((a) => fill(a, { databaseUrl }));
  const env = cleanEnv();
  const started = Date.now();
  const res = spawnSync(process.execPath, args, { cwd: appDir, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const lines = String(res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let parsed = null;
  try { parsed = JSON.parse(lines[lines.length - 1]); } catch { /* reported by the caller */ }
  return { status: res.status, parsed, stderr: String(res.stderr || ''), ms: Date.now() - started };
}

async function waitForHealth(baseUrl, child, timeoutMs) {
  const started = Date.now();
  let last = 'no response';
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`The server exited with code ${child.exitCode} before answering.`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      const body = await res.json().catch(() => null);
      if (body?.version) return { status: res.status, body, ms: Date.now() - started };
      last = `HTTP ${res.status}`;
    } catch (e) { last = e.cause?.code || e.message; }
    await sleep(100);
  }
  throw new Error(`The server did not answer /api/health within ${timeoutMs / 1000}s (last: ${last}).`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const checks = [];
  const timings = {};
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: String(detail) });
    note(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
  };

  // 1. Extract ---------------------------------------------------------------
  let appDir = args.app;
  let workDir = null;
  if (args.bundle) {
    workDir = args.dir ?? mkdtempSync(join(tmpdir(), 'dashclaw-prebuilt-smoke-'));
    appDir = join(workDir, 'app');
    rmSync(appDir, { recursive: true, force: true });
    mkdirSync(appDir, { recursive: true });
    const started = Date.now();
    const res = spawnSync(tarBinary(), ['-xzf', args.bundle, '-C', appDir, '--strip-components=1'], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (res.status !== 0) throw new Error(`tar could not extract ${args.bundle} (exit ${res.status}).`);
    timings.extractSeconds = seconds(Date.now() - started);
  }

  const manifestPath = join(appDir, 'dashclaw-prebuilt.json');
  if (!existsSync(manifestPath)) throw new Error(`${manifestPath} is missing: not a prebuilt bundle.`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  check('target fits this machine', manifest.target === 'any' || manifest.target === `${process.platform}-${process.arch}`, manifest.target);

  // 2. Setup -----------------------------------------------------------------
  const withDb = Boolean(args.databaseUrl);
  const setup = runSetup(appDir, manifest, args.databaseUrl ?? 'postgresql://dashclaw:dashclaw@127.0.0.1:9/dashclaw');
  timings.setupSeconds = seconds(setup.ms);
  let apiKey = null;
  if (withDb) {
    check('setup succeeds under bare node', setup.status === 0 && setup.parsed?.ok === true, setup.parsed?.error || `exit ${setup.status}`);
    apiKey = setup.parsed?.apiKey ?? null;
    check('setup returns an API key', /^oc_live_/.test(apiKey || ''));
    if (setup.parsed?.ok !== true) note(setup.stderr.split('\r').pop().slice(-1500));
  } else {
    const error = setup.parsed?.error || '';
    const cleanFailure = setup.status !== 0 && setup.parsed?.ok === false && /ECONNREFUSED|connect|reach|not ready/i.test(error);
    check('setup runs under bare node and fails only on the missing database', cleanFailure, error.slice(0, 160) || setup.stderr.slice(-300));
  }
  check('setup wrote .env.local', existsSync(join(appDir, '.env.local')));

  // 3. Start -----------------------------------------------------------------
  // The CLI appends a one-time sign-in token to .env.local before it starts
  // the server. Doing the same here proves the server reads that file itself.
  const ott = randomBytes(24).toString('base64url');
  appendFileSync(join(appDir, '.env.local'), `DASHCLAW_LOGIN_OTT=${ott}.${Date.now() + 15 * 60_000}\n`);

  const port = args.port;
  const baseUrl = `http://localhost:${port}`;
  const startArgs = manifest.start.args.map((a) => fill(a, { port }));
  const startEnv = { ...process.env };
  for (const [key, value] of Object.entries(manifest.start.env || {})) startEnv[key] = fill(value, { port });
  // Machines and containers export their own name as HOSTNAME. The entry must ignore it.
  startEnv.HOSTNAME = 'prebuilt-smoke-host.invalid';
  for (const key of ['DATABASE_URL', 'DASHCLAW_API_KEY', 'DASHCLAW_LOCAL_ADMIN_PASSWORD', 'NEXTAUTH_SECRET', 'DASHCLAW_LOGIN_OTT']) delete startEnv[key];

  let serverLog = '';
  const startedAt = Date.now();
  const child = spawn(process.execPath, startArgs, { cwd: appDir, env: startEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });

  try {
    const health = await waitForHealth(baseUrl, child, 60_000);
    timings.startToHealthSeconds = seconds(Date.now() - startedAt);
    check('/api/health reports the bundle version', health.body.version === manifest.version, `${health.body.version} vs ${manifest.version}`);
    if (withDb) check('/api/health is 200 and healthy', health.status === 200 && health.body.status === 'healthy', `HTTP ${health.status}, ${health.body.status}`);

    // Static assets.
    const login = await fetch(`${baseUrl}/login`);
    const html = await login.text();
    check('/login is 200', login.status === 200, `HTTP ${login.status}`);
    check('/login offers the password form', /localAuthEnabled\\?":true/.test(html), 'prerendered with the keys setup writes');
    const assets = [...new Set([...html.matchAll(/\/_next\/static\/[^"'\\ )]+\.(?:js|css)/g)].map((m) => m[0]))];
    for (const kind of ['.js', '.css']) {
      const asset = assets.find((a) => a.endsWith(kind));
      if (!asset) { check(`login page references a ${kind} asset`, false, 'none found'); continue; }
      const res = await fetch(`${baseUrl}${asset}`);
      const size = (await res.arrayBuffer()).byteLength;
      check(`static asset is 200: ${asset.split('/').pop()}`, res.status === 200 && size > 0, `HTTP ${res.status}, ${size} bytes`);
    }

    // Protected page, signed out.
    const anon = await fetch(`${baseUrl}/approvals`, { redirect: 'manual' });
    const location = anon.headers.get('location') || '';
    const anonOk = anon.status === 200 || (anon.status >= 300 && anon.status < 400 && /\/login/.test(location));
    check('/approvals signed out is 200 or redirects to /login', anonOk, `HTTP ${anon.status} ${location}`);
    check('redirects do not leak a bind address', !/0\.0\.0\.0|\[::\]|prebuilt-smoke-host/.test(location), location || 'no redirect');

    // One-time sign-in token from .env.local.
    const auth = await fetch(`${baseUrl}/api/auth/local`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ott }),
    });
    const cookie = (auth.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    check('server read .env.local itself (one-time sign-in token accepted)', auth.status === 200 && cookie.length > 0, `HTTP ${auth.status}`);
    const signedIn = await fetch(`${baseUrl}/approvals`, { headers: { cookie }, redirect: 'manual' });
    check('/approvals signed in is 200', signedIn.status === 200, `HTTP ${signedIn.status} ${signedIn.headers.get('location') || ''}`);

    // Files the server opens at runtime.
    const prompt = await fetch(`${baseUrl}/api/prompts/agent-connect/raw`, { headers: { cookie } });
    check('docs/prompts is readable (/api/prompts/agent-connect/raw)', prompt.status === 200, `HTTP ${prompt.status}`);
    const sdkDocs = await fetch(`${baseUrl}/api/docs/raw`, { headers: { cookie } });
    check('sdk/README.md is readable (/api/docs/raw)', sdkDocs.status === 200, `HTTP ${sdkDocs.status}`);
    const image = await fetch(`${baseUrl}/_next/image?url=${encodeURIComponent('/images/logo-circular.png')}&w=64&q=75`);
    check('image optimisation works (sharp)', image.status === 200 && /^image\//.test(image.headers.get('content-type') || ''), `HTTP ${image.status} ${image.headers.get('content-type') || ''}`);

    if (withDb) {
      const guard = await fetch(`${baseUrl}/api/guard`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ agent_id: 'prebuilt-smoke', action_type: 'security', declared_goal: 'Bash: git push --force origin main' }),
      });
      const verdict = await guard.json().catch(() => ({}));
      check('force push is held: POST /api/guard returns require_approval', guard.status < 500 && verdict.decision === 'require_approval', `HTTP ${guard.status}, decision ${verdict.decision}`);
      const packs = await fetch(`${baseUrl}/api/policies/templates`, { headers: { 'x-api-key': apiKey } });
      check('policy packs are readable (/api/policies/templates)', packs.status === 200, `HTTP ${packs.status}`);
    }
  } finally {
    child.kill();
    await new Promise((r) => { if (child.exitCode !== null) r(); else { child.once('exit', r); setTimeout(r, 5000); } });
    if (workDir && !args.keep) rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) note(`server output (tail):\n${serverLog.slice(-3000)}`);
  console.log(JSON.stringify({
    ok: failed.length === 0,
    version: manifest.version,
    target: manifest.target,
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    database: withDb,
    timings,
    checks,
  }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`[smoke] FAILED: ${error.message}`);
  process.exit(1);
});
