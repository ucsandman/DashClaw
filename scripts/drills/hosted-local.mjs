/**
 * The hosted trial walked end to end on this machine, as a stranger:
 *
 *   mint, use the key, first held action, approve from a phone, come back on
 *   day 8.
 *
 *   npm run drill:hosted -- --local
 *
 * It never contacts a DashClaw server on the internet. It starts its own
 * throwaway Postgres, builds the app, runs it in hosted mode with made up
 * secrets, and drives a real browser. The only thing it downloads is what the
 * page tells a stranger to download: the published CLI, from npm. Every mint
 * carries the drill token, so every workspace is labelled `drill`, and the last
 * step proves no stranger number moved.
 *
 * Options:
 *   --port <n>            app port. The next two are used too. Default 3540
 *   --skip-build          reuse the .next this drill built last time
 *   --database-url <url>  use this empty loopback Postgres instead of Docker
 *   --chromium <path>     browser to drive. Default: Playwright's own
 *   --shots <dir>         save a screenshot per step
 *   --keep                leave everything running at the end
 *
 * Needs Docker (or --database-url), Python 3 for the Claude Code hooks, and a
 * Playwright Chromium. Two things are stood in for, because they need an
 * outside account: the Cloudflare widget, and the redirect to Google (a session
 * is signed with the drill's own secret, as claim-flow.mjs does).
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { LOOPBACK_POSTGRES, startStandin } from './hosted-local-standin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const HELD_COMMAND = 'git push --force origin main';
const AWAY_DAYS = 8;
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const STEP_LIMIT_MS = 30_000;

export function parseLocalArgs(argv) {
  const args = { port: 3540, skipBuild: false, databaseUrl: null, chromium: null, shots: null, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--local') continue;
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--skip-build') args.skipBuild = true;
    else if (a === '--database-url') args.databaseUrl = argv[++i];
    else if (a === '--chromium') args.chromium = argv[++i];
    else if (a === '--shots') args.shots = argv[++i];
    else if (a === '--keep') args.keep = true;
    // A remote URL here would mean walking someone else's instance.
    else throw new Error(`${a} is not an option of the local drill`);
  }
  if (!Number.isInteger(args.port) || args.port < 1024 || args.port > 65533) throw new Error('--port must be a number from 1024 to 65533');
  if (args.databaseUrl && !LOOPBACK_POSTGRES.test(args.databaseUrl)) {
    throw new Error('--database-url must be a Postgres on this machine (127.0.0.1 or localhost)');
  }
  return args;
}

/** Names, never values, of the settings in this checkout's own env files. */
export function envFileKeys(root) {
  const keys = new Set();
  for (const file of readdirSync(root).filter((f) => /^\.env(\.|$)/.test(f) && f !== '.env.example')) {
    for (const line of readFileSync(path.join(root, file), 'utf8').split('\n')) {
      const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
      if (name) keys.add(name);
    }
  }
  return [...keys];
}

/** What a program needs to start on this machine, and nothing else. */
export function osEnv(parent = process.env) {
  const out = {};
  for (const k of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'APPDATA', 'LOCALAPPDATA']) {
    if (parent[k]) out[k] = parent[k];
  }
  return out;
}

/** npm needs these behind a company proxy. The server never gets them. */
function proxyEnv(parent = process.env) {
  return Object.fromEntries(Object.entries(parent).filter(([k]) => /^((https?|no)_proxy|node_extra_ca_certs|npm_config_(registry|cafile))$/i.test(k)));
}

/**
 * The server's whole environment. Next.js would otherwise read .env.local, and
 * a maintainer's real Telegram token or database would join the drill. A name
 * that is already set, even to nothing, is left alone by Next.js, so blank them.
 */
export function drillEnv({ port, standinUrl, fileKeys = [], parent = process.env }) {
  const base = osEnv(parent);
  for (const k of fileKeys) if (!(k in base)) base[k] = '';
  const madeUp = () => randomBytes(24).toString('hex');
  return {
    ...base,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    DASHCLAW_HOSTED: 'true',
    DASHCLAW_MODE: '',
    // Nothing resolves .invalid. The preload sends it to the stand in.
    DATABASE_URL: 'postgres://drill:drill@ep-drill.neon.tech.invalid:5432/dashclaw',
    DASHCLAW_DB_DRIVER: 'neon',
    HOSTED_LOCAL_STANDIN: standinUrl,
    DASHCLAW_API_KEY: `oc_live_${madeUp()}`,
    ENCRYPTION_KEY: randomBytes(16).toString('hex'),
    NEXTAUTH_URL: `http://localhost:${port}`,
    NEXTAUTH_SECRET: madeUp(),
    HOSTED_DRILL_TOKEN: madeUp(),
    HOSTED_PROVISION_MAX_PER_IP_PER_DAY: '50',
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
    GOOGLE_ID: 'drill-google-id',
    GOOGLE_SECRET: 'drill-google-secret',
  };
}

/** Everything that must not move when only drills ran: all but `drill`. */
export function strangerNumbers(funnel) {
  // The source table and the weekly rows list drills under their own label, so
  // those two are compared without it. A weekly row's other counts cover every
  // mint of the week, drills included.
  const notDrill = (entry) => entry.source !== 'drill';
  const strangers = (week) => (week.bySource ?? []).filter(notDrill).reduce((sum, entry) => sum + entry.minted, 0);
  return JSON.stringify({
    ...funnel,
    drill: undefined,
    computedAt: undefined,
    annotations: { ...funnel.annotations, bySource: (funnel.annotations?.bySource ?? []).filter(notDrill) },
    cohorts: (funnel.cohorts ?? []).map((week) => ({ weekStart: week.weekStart, strangers: strangers(week) })).filter((week) => week.strangers > 0),
  });
}

// ── plumbing ────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, fn, limitMs = STEP_LIMIT_MS) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
    await sleep(250);
  }
}

function run(cmd, args, env) {
  const r = spawnSync(cmd, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${path.basename(args[0] || cmd)} failed: ${(r.stderr || r.stdout || String(r.error)).trim().slice(-600)}`);
  return r.stdout;
}

function startPostgres(port, name) {
  execFileSync('docker', ['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_USER=drill', '-e', 'POSTGRES_PASSWORD=drill',
    '-e', 'POSTGRES_DB=dashclaw', '-p', `127.0.0.1:${port}:5432`, 'postgres:16-alpine'], { stdio: ['ignore', 'ignore', 'pipe'] });
  return `postgres://drill:drill@127.0.0.1:${port}/dashclaw`;
}

// Cloudflare's widget, reduced to what the page relies on: it fills in a one
// time token shortly after it is drawn.
const TURNSTILE_STUB = `(() => {
  let n = 0;
  const solve = (el) => setTimeout(() => {
    const i = document.createElement('input');
    i.type = 'hidden'; i.name = 'cf-turnstile-response'; i.value = 'drill-' + (++n);
    el.replaceChildren(i);
  }, 700);
  window.turnstile = { render: solve, reset: solve };
  document.querySelectorAll('.cf-turnstile').forEach(solve);
})();`;

function findChromium(chromium, asked) {
  if (asked) return asked;
  if (existsSync(chromium.executablePath())) return undefined;
  const preinstalled = '/opt/pw-browsers/chromium';
  if (existsSync(preinstalled)) return preinstalled;
  throw new Error('no Chromium found. Run `npx playwright install chromium` or pass --chromium <path>');
}

// ── the walk ────────────────────────────────────────────────────────────────

export async function runLocalDrill(argv) {
  const args = parseLocalArgs(argv);
  const { chromium } = require('playwright');
  const { encode } = require('next-auth/jwt');

  const runId = randomBytes(4).toString('hex');
  const base = `http://localhost:${args.port}`;
  const home = mkdtempSync(path.join(os.tmpdir(), 'dashclaw-hosted-drill-'));
  const env = drillEnv({ port: args.port, standinUrl: `http://127.0.0.1:${args.port + 1}`, fileKeys: envFileKeys(ROOT) });
  if (args.shots) mkdirSync(args.shots, { recursive: true });

  const undo = [() => rmSync(home, { recursive: true, force: true })];
  let app = null;
  const cleanUp = async () => {
    if (args.keep) { console.log(`[drill] left running: ${base}`); return; }
    await stopApp();
    for (const fn of undo.splice(0).reverse()) await Promise.resolve().then(fn).catch((err) => console.error(`[drill] clean up: ${err.message}`));
  };
  const onSignal = () => { cleanUp().finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const steps = [];
  /** Runs one step. A failed step fails the drill and stops the walk. */
  async function step(id, fn) {
    const t0 = Date.now();
    let ok = true;
    let detail;
    try { detail = await fn(); } catch (err) { ok = false; detail = String(err?.message || err).split('\n')[0]; }
    steps.push({ id, ok });
    console.log(`DRILL_STEP ${id} ${ok ? 'PASS' : 'FAIL'} ${((Date.now() - t0) / 1000).toFixed(1)}s ${detail}`);
    if (!ok) throw new Error(`stopped at ${id}`);
  }

  async function startApp() {
    app = spawn(process.execPath, [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'start', '-p', String(args.port), '-H', '127.0.0.1'], {
      cwd: ROOT, env: { ...env, NODE_OPTIONS: `--require "${path.join(ROOT, 'scripts/drills/hosted-local-preload.cjs')}"` }, stdio: 'ignore',
    });
    await until('the app to start', async () => (await fetch(`${base}/api/health`)).ok, 60_000);
  }
  // SIGKILL, because a normal stop waits for every open page's live stream.
  async function stopApp() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return;
    const gone = new Promise((resolve) => app.once('exit', resolve));
    app.kill('SIGKILL');
    await gone;
  }
  // A restart also drops the auth caches and the funnel's one minute memo, so
  // the next answer comes from the database.
  async function restartApp() {
    await stopApp();
    await startApp();
  }
  const readFunnel = async () => (await fetch(`${base}/api/hosted/funnel`)).json();

  try {
    let sql;
    let before;
    await step('start', async () => {
      // Otherwise the drill would walk whatever is already there.
      if (await fetch(base).then(() => true, () => false)) throw new Error(`port ${args.port} is already in use. Pass another --port`);
      let localUrl = args.databaseUrl;
      if (!localUrl) {
        const name = `ho-drill-${runId}`;
        localUrl = startPostgres(args.port + 2, name);
        undo.push(() => execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }));
      }
      sql = postgres(localUrl, { max: 2, onnotice: () => {} });
      undo.push(() => sql.end({ timeout: 5 }));
      await until('Postgres', () => sql`select 1`);
      run(process.execPath, ['scripts/auto-migrate.mjs'], { ...env, DATABASE_URL: localUrl, DASHCLAW_DB_DRIVER: '' });
      if (!args.skipBuild) run(process.execPath, ['node_modules/next/dist/bin/next', 'build'], env);
      const standin = await startStandin({ port: args.port + 1, databaseUrl: localUrl });
      undo.push(() => standin.stop());
      await startApp();
      before = await readFunnel();
      return `hosted mode on ${base}`;
    });

    const browser = await chromium.launch({ executablePath: findChromium(chromium, args.chromium) });
    undo.push(() => browser.close());

    async function person(options = {}) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, ...options });
      context.setDefaultTimeout(STEP_LIMIT_MS);
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.host === 'challenges.cloudflare.com') return route.fulfill({ contentType: 'application/javascript', body: TURNSTILE_STUB });
        if (url.origin !== base && /^https?:$/.test(url.protocol)) return route.abort();
        // The label. No mint in this drill can go out without it.
        if (url.pathname === '/api/hosted/workspaces') {
          return route.continue({ headers: { ...route.request().headers(), 'x-hosted-drill-token': env.HOSTED_DRILL_TOKEN } });
        }
        return route.continue();
      });
      return context.newPage();
    }
    const shot = async (page, name) => { if (args.shots) await page.screenshot({ path: path.join(args.shots, `${name}.png`) }); };

    async function mint(page) {
      await page.goto(`${base}/`);
      await page.getByRole('link', { name: /start a hosted trial/i }).click();
      await page.waitForURL(/\/connect/);
      await page.getByRole('button', { name: /^mint trial/i }).click();
      await page.getByText(/won.t be shown again/i).waitFor();
      return {
        orgId: await page.getByText(/^org_[0-9a-f]+$/).first().innerText(),
        key: (await page.getByText(/^oc_live_[0-9a-f]+$/).first().innerText()).trim(),
        command: (await page.locator('pre').filter({ hasText: 'install claude' }).first().innerText()).trim(),
      };
    }

    // 1. Mint, the way a stranger does.
    const desktop = await person();
    let trial;
    await step('mint', async () => {
      trial = await mint(desktop);
      await shot(desktop, '1-key');
      const [row] = await sql`select trial_mint_source from organizations where id = ${trial.orgId}`;
      if (row?.trial_mint_source !== 'drill') throw new Error('the workspace is not labelled drill');
      return '2 clicks to the key';
    });

    // 2. First held action, from the page, and approved in the same browser.
    await step('held-in-browser', async () => {
      await desktop.getByText(/Send your first governed action, no install/).click();
      await desktop.getByRole('button', { name: /short list holds/i }).click();
      await desktop.getByText('Needs approval').waitFor();
      await shot(desktop, '2-held');
      return '2 more clicks to the first held action';
    });
    await step('approve-in-browser', async () => {
      await desktop.getByRole('link', { name: /open your approvals inbox/i }).click();
      const allow = desktop.getByRole('button', { name: /^allow/i }).first();
      await allow.waitFor();
      await shot(desktop, '3-inbox');
      if (await desktop.getByText(/can.t tell you what this one does/i).count()) throw new Error('the first card says it cannot explain itself');
      await allow.click();
      await until('the approval', async () => (await sql`select 1 from action_records where org_id = ${trial.orgId} and approved_by is not null`).length > 0);
      return '2 more clicks to approve it';
    });

    // 3. Use the key: paste the command the page printed into a shell whose
    //    home folder has never seen DashClaw.
    const strangerEnv = { ...osEnv(), ...proxyEnv(), HOME: home, USERPROFILE: home };
    await step('key-use', async () => {
      const expected = `npx -y @dashclaw/cli install claude --endpoint ${base} --key ${trial.key}`;
      if (trial.command !== expected) throw new Error(`the page prints an unexpected command: ${trial.command.replace(trial.key, '<key>')}`);
      const installed = await shell(trial.command);
      if (installed.code !== 0) throw new Error(`the printed command failed: ${installed.output.replaceAll('\n', ' ').slice(0, 400)}`);
      const first = await agentCall('ls -la');
      if (first.code !== 0) throw new Error(`an ordinary command was stopped: ${first.output.slice(-200)}`);
      return 'the printed command installs the hooks, and `ls -la` runs';
    });

    // Never spawnSync here: the stand in answers the app's queries from this
    // very process, so blocking it would hang the server.
    function shell(command, input = '') {
      const child = spawn(command, { shell: true, cwd: home, env: strangerEnv, timeout: 180_000 });
      let output = '';
      child.stdout.on('data', (d) => { output += d; });
      child.stderr.on('data', (d) => { output += d; });
      child.stdin.end(input);
      return new Promise((resolve) => child.on('close', (code) => resolve({ code, output })));
    }

    /** Replays the hook call Claude Code makes before it runs a command. */
    function agentCall(command) {
      const settings = JSON.parse(readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
      const hook = settings.hooks.PreToolUse[0].hooks[0].command;
      return shell(hook, JSON.stringify({
        session_id: `drill-${runId}`, transcript_path: '', cwd: home, permission_mode: 'default', hook_event_name: 'PreToolUse',
        tool_name: 'Bash', tool_use_id: `toolu_${randomBytes(6).toString('hex')}`, tool_input: { command, description: 'hosted drill' },
      }));
    }

    // 4. The phone. First with nothing: it must say what to do.
    const phone = await person(PHONE);
    await step('phone-signed-out', async () => {
      await phone.goto(`${base}/approve`);
      await phone.getByText(/Started a trial in another browser/i).waitFor();
      await shot(phone, '4-phone-signed-out');
      const back = new URL(phone.url()).searchParams.get('callbackUrl');
      if (back !== '/approve') throw new Error(`sign in would not return to /approve (callbackUrl is ${back})`);
      return 'the phone is told to claim first, and comes back to /approve';
    });

    const userId = `usr_drill_${runId}`;
    const sessionFor = async (orgId) => [{
      name: 'next-auth.session-token', url: base, httpOnly: true,
      value: await encode({ token: { sub: userId, userId, orgId, role: 'admin', plan: 'free', orgRefreshedAt: Date.now() }, secret: env.NEXTAUTH_SECRET }),
    }];
    await step('claim', async () => {
      // What the Google sign in creates on the way to /claim.
      const personalOrg = `org_drill_${runId}`;
      const ends = new Date(Date.now() + 30 * 86_400_000).toISOString();
      await sql`insert into organizations (id, name, slug, plan, hosted_mode, trial_ends_at, trial_action_cap, trial_actions_used, trial_mint_source)
        values (${personalOrg}, 'Drill workspace', ${`ws-drill-${runId}`}, 'free', true, ${ends}, 10000, 0, 'drill')`;
      await sql`insert into users (id, org_id, email, name, provider, provider_account_id, role)
        values (${userId}, ${personalOrg}, ${`drill-${runId}@example.com`}, 'Drill Stranger', 'google', ${`drill-${runId}`}, 'admin')`;
      await desktop.context().addCookies(await sessionFor(personalOrg));
      await desktop.goto(`${base}/claim`);
      await desktop.getByRole('button', { name: 'Claim this workspace' }).click();
      await desktop.waitForURL(/\/decisions/);
      const [row] = await sql`select claimed_at from organizations where id = ${trial.orgId}`;
      if (!row?.claimed_at) throw new Error('the workspace was not claimed');
      return 'the trial now belongs to a Google account';
    });
    await step('approve-on-phone', async () => {
      await phone.context().addCookies(await sessionFor(trial.orgId));
      const held = agentCall(HELD_COMMAND);
      await phone.goto(`${base}/approve`);
      const allow = phone.getByRole('button', { name: /allow action/i }).first();
      await allow.waitFor();
      await shot(phone, '5-phone-approve');
      const tapped = Date.now();
      await allow.click();
      const result = await held;
      if (result.code !== 0) throw new Error(`the agent was not released: ${result.output.slice(-200)}`);
      return `one tap, and the agent went on ${((Date.now() - tapped) / 1000).toFixed(1)}s later`;
    });

    // 5. Day 8. A second stranger who never claimed, because most do not.
    const visitor = await person();
    let unclaimed;
    await step('come-back', async () => {
      unclaimed = await mint(visitor);
      await visitor.getByText(/Send your first governed action, no install/).click();
      await visitor.getByRole('button', { name: /short list holds/i }).click();
      await visitor.getByText('Needs approval').waitFor();
      for (const id of [trial.orgId, unclaimed.orgId]) await moveIntoThePast(sql, id, AWAY_DAYS);
      await restartApp();
      await visitor.goto(`${base}/connect`);
      await visitor.getByText('Your trial workspace', { exact: true }).waitFor();
      await visitor.getByText(unclaimed.orgId).first().waitFor();
      await shot(visitor, '6-day-8');
      await visitor.goto(`${base}/approvals`);
      if (!visitor.url().endsWith('/approvals')) throw new Error(`the inbox sent them to ${visitor.url()}`);
      return `${AWAY_DAYS} days later the same browser still opens the workspace`;
    });
    await step('key-on-return', async () => {
      for (const [who, key] of [['claimed', trial.key], ['unclaimed', unclaimed.key]]) {
        const res = await fetch(`${base}/api/actions`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key },
          body: JSON.stringify({ agent_id: 'returning-agent', action_type: 'review', declared_goal: `Day ${AWAY_DAYS} drill action` }),
        });
        if (!res.ok) throw new Error(`the ${who} key answered ${res.status}`);
      }
      return 'both keys still work';
    });

    // 6. None of it may count as a stranger.
    await step('funnel', async () => {
      await restartApp();
      const after = await readFunnel();
      if (strangerNumbers(after) !== strangerNumbers(before)) {
        throw new Error(`a stranger number moved: ${strangerNumbers(before)} became ${strangerNumbers(after)}`);
      }
      const grew = (k) => after.drill[k] - before.drill[k];
      const want = { minted: 2, firstAction: 2, retainedWeek1: 2 };
      for (const [k, n] of Object.entries(want)) if (grew(k) !== n) throw new Error(`drill.${k} grew by ${grew(k)}, not ${n}`);
      console.log(`[drill] funnel before ${JSON.stringify(before)}`);
      console.log(`[drill] funnel after  ${JSON.stringify(after)}`);
      return 'only the drill block moved: 2 minted, 2 acted, 2 came back';
    });
  } catch (err) {
    if (steps.every((s) => s.ok)) { steps.push({ id: 'setup', ok: false }); console.error(`[drill] ${err.stack || err}`); }
  } finally {
    await cleanUp();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  const failed = steps.find((s) => !s.ok);
  console.log(`DRILL_VERDICT ${failed ? 'FAIL' : 'PASS'} ${steps.filter((s) => s.ok).length}/${steps.length} steps green${failed ? `, first failure: ${failed.id}` : ''}`);
  return failed ? 1 : 0;
}

/** Waiting a week is not an option, so the workspace's own dates move instead. */
async function moveIntoThePast(sql, orgId, days) {
  const back = `${days} days`;
  await sql`update organizations set
    created_at = created_at - ${back}::interval,
    trial_ends_at = to_char((trial_ends_at::timestamptz - ${back}::interval) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    trial_first_seen_at = trial_first_seen_at - ${back}::interval,
    trial_last_seen_at = trial_last_seen_at - ${back}::interval,
    claimed_at = claimed_at - ${back}::interval
    where id = ${orgId}`;
  await sql`update api_keys set created_at = created_at - ${back}::interval, first_used_at = first_used_at - ${back}::interval,
    last_used_at = last_used_at - ${back}::interval where org_id = ${orgId}`;
  await sql`update action_records set created_at = created_at - ${back}::interval,
    timestamp_start = to_char((timestamp_start::timestamptz - ${back}::interval) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') where org_id = ${orgId}`;
  await sql`update guard_decisions set created_at = created_at - ${back}::interval where org_id = ${orgId}`;
}
