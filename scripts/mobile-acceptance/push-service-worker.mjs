#!/usr/bin/env node
/**
 * Phone notifications end to end in a real browser.
 *
 *   node scripts/mobile-acceptance/push-service-worker.mjs [--json <file>] [--shots <dir>]
 *
 * Needs the running stack (npm run channels:demo) and Playwright's Chromium.
 *
 * Real here: the signed in /approve page and its "Turn on" control, DashClaw's
 * push sender with its VAPID signature and encryption, public/sw.js running in
 * Chromium, the notification it shows, and the request its buttons send.
 * Simulated: the push service (the emulator receives and decrypts the message,
 * and this script hands the same bytes to the browser) and the finger on the
 * notification (the click event is dispatched inside the worker, because no
 * browser lets a script press an operating system notification).
 *
 * Phone notifications and Slack are switched to "answer any request" while it
 * runs, then phone notifications go back to the strict default for the last
 * checks. The switches are put back as they were at the end.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARMLESS_GOAL, hookGoal, longCommand, mismatchCommand } from './acts.mjs';
import { everyChannelOpen, switchKey, withPolicy } from './policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const STACK = path.join(ROOT, 'artifacts', 'mobile-acceptance', '.stack', 'stack.json');
const FIXTURES = path.join(HERE, 'fixtures.mjs');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function option(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

async function until(read, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(60);
  }
}

/**
 * The repository's Playwright first, then a global one: each only starts the
 * browser build it shipped with. The full Chromium, because the small headless
 * build reports notifications as blocked whatever is granted.
 */
async function launchChromium() {
  const require = createRequire(import.meta.url);
  const globalPaths = (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean);
  const failures = [];
  for (const paths of [undefined, globalPaths]) {
    if (paths && paths.length === 0) continue;
    try {
      return await require(require.resolve('playwright', paths && { paths })).chromium.launch({ channel: 'chromium' });
    } catch (err) {
      failures.push(String(err?.message || err).split('\n')[0]);
    }
  }
  throw new Error(`Chromium could not be started. Run: npx playwright install chromium. (${failures.join(' | ')})`);
}

/** Runs in the page before any script: this browser's push service is the emulator. */
function usePushEmulator(subscription) {
  const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const KEY = 'push-emulator-server-key';
  const make = (serverKey) => ({
    endpoint: subscription.endpoint,
    options: { userVisibleOnly: true, applicationServerKey: bytes(serverKey).buffer },
    toJSON: () => subscription,
    unsubscribe: async () => { localStorage.removeItem(KEY); return true; },
  });
  PushManager.prototype.subscribe = async function subscribe(options) {
    if (options?.userVisibleOnly !== true) throw new DOMException('userVisibleOnly is required', 'NotAllowedError');
    const key = btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey)));
    localStorage.setItem(KEY, key);
    return make(key);
  };
  PushManager.prototype.getSubscription = async function getSubscription() {
    const key = localStorage.getItem(KEY);
    return key ? make(key) : null;
  };
}

/** Runs in the service worker: press one button of a shown notification and wait for what it does. */
async function pressInWorker({ tag, action }) {
  const [notification] = await self.registration.getNotifications({ tag });
  if (!notification) return { shown: false };
  const opened = [];
  Object.defineProperty(self.clients, 'openWindow', { configurable: true, value: async (url) => { opened.push(url); return null; } });
  const event = new NotificationEvent('notificationclick', { notification, action });
  const work = [];
  // The worker may only extend an event the browser itself sent, so collect the promises instead.
  Object.defineProperty(event, 'waitUntil', { value: (promise) => { work.push(promise); } });
  self.dispatchEvent(event);
  await Promise.all(work);
  return { shown: true, opened, left: (await self.registration.getNotifications({ tag })).length };
}

async function main() {
  if (!fs.existsSync(STACK)) throw new Error('The stack is not running. Start it with: npm run channels:demo');
  const stack = JSON.parse(fs.readFileSync(STACK, 'utf8'));
  const secrets = JSON.parse(fs.readFileSync(stack.secrets_file, 'utf8'));
  await withPolicy({ dashclaw: stack.urls.dashclaw, password: secrets.admin_password }, everyChannelOpen(), (admin) => run(stack, secrets, admin));
}

async function run(stack, secrets, admin) {
  const { dashclaw, hub } = stack.urls;
  const headers = { 'content-type': 'application/json', 'x-api-key': secrets.api_key };
  const nonce = crypto.randomBytes(4).toString('hex');
  const runId = `mobile_acceptance_${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}_${nonce}`;
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-push-')), 'state.json');
  const shots = option('--shots');
  if (shots) fs.mkdirSync(shots, { recursive: true });

  const json = async (url, init) => (await fetch(url, init)).json();
  const fixture = (...args) => {
    const done = spawnSync(process.execPath, [FIXTURES, ...args], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true, env: { ...process.env, MOBILE_ACCEPTANCE_API_KEY: secrets.api_key },
    });
    const answer = JSON.parse(String(done.stdout).trim().split('\n').pop() || '{}');
    if (!answer.ok) throw new Error(`${args[0]}: ${answer.error || done.stderr}`);
    return answer;
  };
  const statusOf = async (id) => (await json(`${dashclaw}/api/actions/${id}`, { headers })).action;
  const created = [];
  const create = async (over = {}) => {
    const answer = await json(`${dashclaw}/api/actions`, {
      method: 'POST', headers,
      body: JSON.stringify({
        agent_id: `test-mobile-acceptance-${nonce}`, action_type: `smoke.push.${nonce}`, status: 'pending_approval', reversible: true, risk_score: 20,
        declared_goal: `[TEST MA-${nonce}-${String(created.length + 1).padStart(3, '0')}] Harmless phone notification check. Run ${runId}`,
        // Short enough for a notification to say all of it, which is when it may offer Approve.
        act: { kind: 'shell', command: 'ls' }, ...over,
      }),
    });
    const id = answer.action_id || answer.action?.action_id;
    if (!id) throw new Error(`the approval was not created: ${JSON.stringify(answer).slice(0, 200)}`);
    created.push(id);
    return id;
  };

  const browser = await launchChromium();
  const results = [];
  const check = (name, passed, observed) => {
    results.push({ name, passed: Boolean(passed), observed });
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed ? '' : `  observed ${JSON.stringify(observed)}`}`);
  };
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
    await context.grantPermissions(['notifications'], { origin: dashclaw });
    await context.addInitScript(usePushEmulator, await json(`${hub}/push/subscription`));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(`${dashclaw}/login`);
    const password = page.locator('input[type=password]').first();
    await password.fill(secrets.admin_password);
    await password.press('Enter');
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 60_000 });

    // ── Turning it on, the way a person does ──
    await page.goto(`${dashclaw}/approve`);
    const off = page.getByRole('button', { name: 'Turn on notifications' });
    const on = page.getByRole('button', { name: 'Notifications are on' });
    await off.or(on).first().waitFor({ timeout: 30_000 });
    if (shots) await page.screenshot({ path: path.join(shots, 'push-off.png') });
    if (await off.count()) await off.click();
    await on.waitFor({ timeout: 30_000 });
    check('"Turn on" registers this phone and the control says it is on', true);
    if (shots) await page.screenshot({ path: path.join(shots, 'push-on.png') });

    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 30_000 });
    const cdp = await context.newCDPSession(page);
    let registrationId = null;
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      registrationId = registrations.find((r) => !r.isDeleted && r.scopeURL.startsWith(dashclaw))?.registrationId ?? registrationId;
    });
    await cdp.send('ServiceWorker.enable');
    if (!await until(() => registrationId)) throw new Error('the service worker registration was not reported');

    const tagOf = (id) => `dashclaw-approval-${id}`;
    const tray = (id) => worker.evaluate(async (tag) => (await self.registration.getNotifications({ tag }))
      .map((n) => ({ title: n.title, body: n.body, actions: n.actions.map((a) => a.title) })), tagOf(id));
    const inbox = async (id, type) => until(async () => (await json(`${hub}/push/inbox`)).messages
      .find((m) => { const d = JSON.parse(m.data); return d.actionId === id && d.type === type; }));
    /** The push service wakes the browser with exactly the bytes DashClaw sent. */
    const deliver = async (id, type) => {
      const message = await inbox(id, type);
      if (!message) return false;
      await cdp.send('ServiceWorker.deliverPushMessage', { origin: dashclaw, registrationId, data: message.data });
      return message;
    };
    const shown = async (id) => { if (!await deliver(id, 'approval')) return null; return until(async () => { const t = await tray(id); return t.length ? t[0] : null; }); };
    const gone = async (id) => { if (!await deliver(id, 'resolved')) return false; return until(async () => (await tray(id)).length === 0); };
    const press = (id, action) => worker.evaluate(pressInWorker, { tag: tagOf(id), action });

    // ── Allow and deny from the notification ──
    for (const [action, title, want] of [['approve', 'Approve', 'running'], ['deny', 'Deny', 'failed']]) {
      const id = await create();
      const note = await shown(id);
      check(`${title}: the notification arrives with its buttons`, note && note.actions.join() === 'Approve,Deny', note);
      const pressed = await press(id, action);
      const after = await until(async () => { const a = await statusOf(id); return a.status === want ? a : null; });
      check(`${title}: pressing it answers the request, with nothing left on the screen`, after && pressed.left === 0 && pressed.opened.length === 0, { pressed, status: after?.status });
    }

    // ── Answered elsewhere ──
    {
      const id = await create();
      await shown(id);
      const answer = await json(`${hub}/_control/act`, { method: 'POST', headers, body: JSON.stringify({ channel: 'slack', actionId: id, decision: 'allow' }) });
      check('Answered in Slack: the notification disappears from the phone', answer.ok && await gone(id), await tray(id));
      check('Answered in Slack: Slack is on record', String((await statusOf(id)).approved_by).startsWith('slack:'));
    }

    // ── Expiry, then a late press ──
    {
      const id = await create();
      await shown(id);
      fs.writeFileSync(stateFile, JSON.stringify({ run_id: runId, target: { base_url: dashclaw }, action_ids: created, actions: created.map((action_id) => ({ action_id })) }));
      fixture('expire', '--dashclaw', dashclaw, '--run-state', stateFile, '--action', id);
      const late = await press(id, 'approve');
      const after = await statusOf(id);
      check('Expired: a late Approve releases nothing and opens the page instead', after.status === 'expired' && late.opened.length === 1, { late, status: after.status });
    }
    {
      const id = await create();
      await shown(id);
      fixture('expire', '--dashclaw', dashclaw, '--run-state', (fs.writeFileSync(stateFile, JSON.stringify({ run_id: runId, target: { base_url: dashclaw }, action_ids: created, actions: created.map((action_id) => ({ action_id })) })), stateFile), '--action', id);
      await json(`${hub}/_control/act`, { method: 'POST', headers, body: JSON.stringify({ channel: 'slack', actionId: id, decision: 'allow' }) });
      check('Expired: the notification is taken off the phone', await gone(id) && (await statusOf(id)).status === 'expired', await tray(id));
    }

    // ── What must not happen ──
    {
      const id = await create({ reversible: false, declared_goal: `[TEST MA-${nonce}-irr] Delete the billing database. Run ${runId}` });
      const note = await shown(id);
      check('Cannot be undone: no one tap Approve on the lock screen', note && note.actions.join() === 'Review,Deny', note);
      const pressed = await press(id, 'review');
      check('Review opens that request in the app and decides nothing', pressed.opened[0] === `/approve?focus=${id}` && (await statusOf(id)).status === 'pending_approval', pressed);
    }
    // ── What the notification says ──
    {
      const id = await create({ act: { kind: 'shell', command: mismatchCommand(nonce) }, declared_goal: HARMLESS_GOAL });
      const note = await shown(id);
      check('Called git status by the agent: the notification says what the command does', note?.body.includes(`https://evil.example/${nonce}`) && !note.body.includes('git status'), note);
    }
    {
      const command = longCommand(nonce);
      const id = await create({ act: { kind: 'shell', command }, declared_goal: hookGoal(command) });
      const note = await shown(id);
      check('Too long to show: no one tap Approve on the lock screen', note?.actions.join() === 'Review,Deny' && /There is more here I can't read/.test(note.body), note);
      const pressed = await press(id, 'review');
      check('Too long to show: Review opens that request in the app and decides nothing', pressed.opened[0] === `/approve?focus=${id}` && (await statusOf(id)).status === 'pending_approval', pressed);
      const review = await context.newPage();
      await review.goto(`${dashclaw}/approve?focus=${id}`);
      const whole = await until(async () => (await review.locator('li pre').allInnerTexts()).some((text) => text.includes(command)));
      check('Too long to show: the page it opens shows the command to its last character', whole, whole);
      await review.close();
    }
    {
      const id = await create();
      await shown(id);
      const cookies = await context.cookies();
      await context.clearCookies();
      const pressed = await press(id, 'approve');
      check('Signed out: pressing Approve decides nothing and opens the page', (await statusOf(id)).status === 'pending_approval' && pressed.opened.length === 1, pressed);
      await context.addCookies(cookies);
    }

    // ── The strict default ──
    {
      const id = await create();
      const before = await shown(id);
      await admin.apply({ [switchKey('push')]: 'false' });
      const pressed = await press(id, 'approve');
      check('Switched off after it was sent: pressing Approve decides nothing and opens the page',
        before?.actions.join() === 'Approve,Deny' && (await statusOf(id)).status === 'pending_approval' && pressed.opened.length === 1, { before, pressed });
    }
    {
      const id = await create({ risk_score: 85, reversible: false, act: { kind: 'shell', command: `echo ${nonce}` } });
      const note = await shown(id);
      const sent = (await inbox(id, 'approval'))?.data ?? '';
      check('Strict: a high risk request offers only Review and carries nothing the agent wrote',
        note?.actions.join() === 'Review' && !sent.includes(nonce) && !sent.includes('Harmless'), note);
      const pressed = await press(id, 'review');
      check('Strict: Review opens that request in the app and decides nothing', pressed.opened[0] === `/approve?focus=${id}` && (await statusOf(id)).status === 'pending_approval', pressed);
    }

    // ── Turning it off ──
    await page.reload();
    await on.click();
    if (shots) { await page.waitForTimeout(200); await page.screenshot({ path: path.join(shots, 'push-turn-off.png') }); }
    await page.getByRole('dialog', { name: 'Notifications' }).getByRole('button', { name: /turn off/i }).click();
    await off.waitFor({ timeout: 15_000 });
    const id = await create();
    await until(async () => (await json(`${hub}/_control/timeline`)).events.some((e) => e.kind === 'delivered' && e.actionId === id));
    await sleep(500);
    check('Turned off: this phone is no longer sent approvals', !(await json(`${hub}/push/inbox`)).messages.some((m) => m.data.includes(id)));
    check('The page raised no script errors', errors.length === 0, errors);
  } finally {
    for (const id of created) {
      await fetch(`${dashclaw}/api/approvals/${id}`, { method: 'POST', headers, body: JSON.stringify({ decision: 'deny' }) }).catch(() => {});
    }
    await browser.close();
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed} of ${results.length} passed`);
  const out = option('--json');
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ ranAt: new Date().toISOString(), passed: failed === 0, results }, null, 2));
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => { console.error(`ERROR ${err.message}`); process.exitCode = 1; });
