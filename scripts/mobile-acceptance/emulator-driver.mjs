#!/usr/bin/env node
/**
 * Emulator driver bridge for the mobile acceptance harness.
 *
 * The Python orchestrator starts this with an argv array and talks to it over
 * newline delimited JSON: one request per line on stdin, one answer per line
 * on stdout. Everything else (browser noise, diagnostics) goes to stderr.
 *
 *   request   {"id": 7, "cmd": "approve_decide", "args": {...}}
 *   answer    {"id": 7, "ok": true, "result": {...}}
 *             {"id": 7, "ok": false, "error": {"kind": "selector_ambiguous", "message": "..."}}
 *
 * It runs Chromium with a phone device descriptor (viewport, touch, user
 * agent) and drives three things, the way a person holding the phone would:
 *   the real /approve page of the DashClaw under test (sign in, allow, deny),
 *   the real /approve link page that an emailed or texted link opens,
 *   the emulator hub's phone UI for each provider app.
 *
 * Rules it enforces itself, so the orchestrator cannot get them wrong:
 *   A decision control is found by the fixture's unique marker AND the action
 *   id in its accessible name. Zero or several matches is an error, never a
 *   guess.
 *   A decision tap for one action on one surface is sent at most once. After
 *   an ambiguous network result the answer says so, and a second tap for the
 *   same action is refused. The orchestrator reconciles with the backend.
 *   Screen text is returned as data. Nothing read from a page changes what
 *   this process does next.
 *
 * The admin password arrives in MOBILE_ACCEPTANCE_ADMIN_PASSWORD, never in a
 * request, so it is not in any transcript of the pipe.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';

// CommonJS resolution on purpose: it also finds a globally installed Playwright (NODE_PATH).
const require = createRequire(import.meta.url);

const DEFAULT_TIMEOUT_MS = 15000;
/** For text that may not be there. The page has settled by then, so its absence is the answer. */
const NOW = { timeout: 500 };
/** A page that loaded this often inside one wait is reloading itself. A normal sign in loads it two or three times. */
const RELOAD_LOOP = 10;
const DECISION_RESPONSE_TIMEOUT_MS = 20000;
/** Chromium has no iPhone engine. The descriptor supplies viewport, touch and user agent. */
const DEFAULT_DEVICE = 'iPhone 14';
const SCREENSHOT_SCALE = 2;

class DriverError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind;
    this.extra = extra;
  }
}

const state = {
  browser: null,
  context: null,      // the signed in phone browser
  guest: null,        // a second profile with no session, for emailed and texted links
  pages: {},          // dashclaw, hub, link
  dashclawUrl: null,
  hubUrl: null,
  screenshotsDir: null,
  device: null,
  /** `${surface}:${actionId}` for every decision tap already sent. */
  tapped: new Set(),
  consoleErrors: [],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function need(value, name) {
  if (value === undefined || value === null || value === '') throw new DriverError('bad_request', `missing argument: ${name}`);
  return value;
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function page(name) {
  const found = state.pages[name];
  if (!found || found.isClosed()) throw new DriverError('no_page', `the ${name} page is not open`);
  return found;
}

async function openPage(name, context) {
  const existing = state.pages[name];
  if (existing && !existing.isClosed()) await existing.close().catch(() => {});
  const created = await context.newPage();
  created.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  created.on('console', (message) => {
    if (message.type() === 'error') state.consoleErrors.push({ page: name, text: message.text().slice(0, 300) });
  });
  state.pages[name] = created;
  return created;
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

/**
 * Every Playwright this process can load, nearest first: the repository's own
 * (a devDependency through @playwright/test), then a global install. Each one
 * only works with the browser build it was published with, so the first whose
 * Chromium actually starts is the one used.
 */
function playwrightCandidates() {
  const found = [];
  const add = (resolve, origin) => {
    try {
      const entry = resolve();
      if (found.some((c) => c.entry === entry)) return;
      const root = path.dirname(entry);
      const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      found.push({ entry, version, origin });
    } catch {
      // Not installed there.
    }
  };
  add(() => require.resolve('playwright'), 'repository');
  const globalPaths = (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean);
  if (globalPaths.length) add(() => require.resolve('playwright', { paths: globalPaths }), 'global');
  return found;
}

async function launchChromium(args) {
  const candidates = playwrightCandidates();
  if (candidates.length === 0) {
    throw new DriverError('playwright_missing', 'Playwright is not installed. Run npm install, then npx playwright install chromium.');
  }
  const failures = [];
  for (const candidate of candidates) {
    const playwright = require(candidate.entry);
    try {
      const browser = await playwright.chromium.launch(args.headed ? { headless: false } : {});
      return { browser, devices: playwright.devices, candidate, failures };
    } catch (err) {
      failures.push(`${candidate.origin} Playwright ${candidate.version}: ${String(err?.message || err).split('\n')[0]}`);
    }
  }
  throw new DriverError('chromium_missing',
    `no Playwright could start Chromium. Run npx playwright install chromium. Tried: ${failures.join(' | ')}`);
}

async function probe() {
  const launched = await launchChromium({});
  const version = launched.browser.version();
  await launched.browser.close();
  return {
    playwright: launched.candidate.version,
    origin: launched.candidate.origin,
    chromium: version,
    skipped: launched.failures,
    devices: [DEFAULT_DEVICE, 'Pixel 7'].filter((name) => Boolean(launched.devices[name])),
  };
}

async function launch(args) {
  const deviceName = args.device || DEFAULT_DEVICE;
  const launched = await launchChromium(args);
  const { devices } = launched;
  const descriptor = devices[deviceName];
  if (!descriptor) {
    await launched.browser.close().catch(() => {});
    throw new DriverError('bad_request', `unknown device descriptor: ${deviceName}`);
  }
  state.dashclawUrl = String(need(args.dashclawUrl, 'dashclawUrl')).replace(/\/+$/, '');
  state.hubUrl = args.hubUrl ? String(args.hubUrl).replace(/\/+$/, '') : null;
  state.screenshotsDir = need(args.screenshotsDir, 'screenshotsDir');
  fs.mkdirSync(state.screenshotsDir, { recursive: true });

  state.browser = launched.browser;
  const contextOptions = {
    viewport: descriptor.viewport,
    screen: descriptor.screen,
    userAgent: descriptor.userAgent,
    isMobile: descriptor.isMobile,
    hasTouch: descriptor.hasTouch,
    deviceScaleFactor: SCREENSHOT_SCALE,
    locale: 'en-US',
  };
  state.context = await state.browser.newContext(contextOptions);
  state.guest = await state.browser.newContext(contextOptions);
  state.device = { name: deviceName, ...contextOptions };
  return {
    device: deviceName,
    viewport: descriptor.viewport,
    user_agent: descriptor.userAgent,
    has_touch: descriptor.hasTouch,
    device_scale_factor: SCREENSHOT_SCALE,
    browser: `chromium ${state.browser.version()}`,
    playwright: `${launched.candidate.version} (${launched.candidate.origin})`,
    playwright_skipped: launched.failures,
  };
}

async function close() {
  await state.browser?.close().catch(() => {});
  state.browser = null;
  return { closed: true };
}

// ── The /approve queue ──────────────────────────────────────────────────────

/** What the queue page shows about who is looking at it. Text is read, never trusted. */
async function classifyApprove(p) {
  const signedOut = p.getByRole('heading', { name: 'Sign in to approve actions' });
  const header = p.locator('header').getByText('Approvals', { exact: true });
  // Middleware sends a visitor with no session to /login before the page loads.
  const loginPage = p.getByRole('heading', { name: 'Sign in to DashClaw' });
  await Promise.any([
    signedOut.waitFor({ state: 'visible', timeout: DEFAULT_TIMEOUT_MS }),
    loginPage.waitFor({ state: 'visible', timeout: DEFAULT_TIMEOUT_MS }),
    header.waitFor({ state: 'visible', timeout: DEFAULT_TIMEOUT_MS }),
  ]).catch(() => {});
  if (new URL(p.url()).pathname === '/login' || await signedOut.isVisible().catch(() => false)) {
    return { auth: 'signed_out', url: p.url() };
  }
  if (!(await header.isVisible().catch(() => false))) {
    return { auth: 'unknown', url: p.url(), text: (await p.locator('body').innerText().catch(() => '')).slice(0, 300) };
  }
  // The list (or its empty state) replaces the loading line once the first fetch settles.
  await p.getByText('Loading pending actions…').waitFor({ state: 'hidden', timeout: DEFAULT_TIMEOUT_MS }).catch(() => {});
  const demo = await p.getByText('Demo mode, approvals are read-only.', { exact: false }).isVisible().catch(() => false);
  const nonAdmin = await p.getByText('Admin access required to approve actions.').isVisible().catch(() => false);
  const realtime = await p.locator('header [role="status"]').first().getAttribute('aria-label', NOW).catch(() => null);
  const failed = await p.getByText('Failed to load pending actions.').first().isVisible().catch(() => false);
  const empty = await p.getByRole('heading', { name: 'All clear' }).isVisible().catch(() => false);
  const count = await p.getByText(/\d+ actions? awaiting your decision/).first().innerText(NOW).catch(() => null);
  return {
    auth: demo ? 'demo' : nonAdmin ? 'authenticated_non_admin' : 'authenticated_admin',
    url: p.url(),
    realtime_label: realtime,
    list_state: failed ? 'error' : empty ? 'empty' : count ? 'pending' : 'unknown',
    count_text: count,
  };
}

async function approveOpen() {
  const p = await openPage('dashclaw', state.context);
  await p.goto(`${state.dashclawUrl}/approve`, { waitUntil: 'domcontentloaded' });
  return classifyApprove(p);
}

/**
 * Next's dev server can start with its compiled pages and its hot reload
 * session out of step. Every page then reloads itself several times a second
 * and nothing on it can be used. Without this the only symptom is a timeout.
 */
async function noticeReloadLoop(p, work) {
  let loads = 0;
  const count = (frame) => { if (frame === p.mainFrame()) loads += 1; };
  p.on('framenavigated', count);
  try {
    return await work();
  } catch (err) {
    if (err?.name !== 'TimeoutError' || loads < RELOAD_LOOP) throw err;
    throw new DriverError('reload_loop', `the page reloaded itself ${loads} times and never settled. This is the Next dev server, `
      + 'not DashClaw. Run: node scripts/mobile-acceptance/stack.mjs --stop, then run the scenario again.');
  } finally {
    p.off('framenavigated', count);
  }
}

async function signIn() {
  const p = await openPage('dashclaw', state.context);
  return noticeReloadLoop(p, () => signInOn(p));
}

async function signInOn(p) {
  const password = process.env.MOBILE_ACCEPTANCE_ADMIN_PASSWORD;
  if (!password) throw new DriverError('no_credentials', 'MOBILE_ACCEPTANCE_ADMIN_PASSWORD is not set for the driver');
  await p.goto(`${state.dashclawUrl}/login?callbackUrl=%2Fapprove`, { waitUntil: 'domcontentloaded' });
  const field = p.locator('#local-password');
  await field.waitFor({ state: 'visible' });
  await field.fill(password);
  const response = p.waitForResponse((r) => r.url().endsWith('/api/auth/local') && r.request().method() === 'POST');
  await p.getByRole('button', { name: 'Sign in with password' }).tap();
  const status = (await response).status();
  if (status !== 200) throw new DriverError('sign_in_refused', `DashClaw refused the admin password (HTTP ${status})`);
  await p.waitForURL((url) => url.pathname === '/approve', { timeout: DEFAULT_TIMEOUT_MS });
  return classifyApprove(p);
}

function cardsFor(p, marker) {
  return p.locator('ul > li').filter({ hasText: marker });
}

async function describeCard(card) {
  const names = async (prefix) => card.getByRole('button', { name: new RegExp(`^${prefix} action `) })
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
  return {
    goal: await card.locator('h3').first().innerText(NOW).catch(() => null),
    agent: await card.locator('h3 + p').first().innerText(NOW).catch(() => null),
    risk_label: await card.locator('[aria-label^="Risk score"]').first().getAttribute('aria-label', NOW).catch(() => null),
    text: (await card.innerText().catch(() => '')).slice(0, 1200),
    // The act DashClaw recorded, whole. What the agent called it is in the text.
    recorded: await card.locator('pre').allInnerTexts().catch(() => []),
    allow_controls: await names('Allow'),
    deny_controls: await names('Deny'),
  };
}

async function approveFind(args) {
  const marker = need(args.marker, 'marker');
  const p = page('dashclaw');
  const timeoutMs = Number(args.timeoutMs) || 0;
  const cards = cardsFor(p, marker);
  const started = Date.now();
  let reloaded = false;
  // The page refreshes itself on realtime events. One reload half way is the
  // read only fallback a person would use (pull to refresh).
  while ((await cards.count()) === 0 && Date.now() - started < timeoutMs) {
    if (!reloaded && Date.now() - started > timeoutMs / 2) {
      reloaded = true;
      await p.reload({ waitUntil: 'domcontentloaded' });
      await classifyApprove(p);
    }
    await sleep(150);
  }
  const count = await cards.count();
  const found = [];
  for (let i = 0; i < count; i += 1) found.push(await describeCard(cards.nth(i)));
  return { marker, count, cards: found, waited_ms: Date.now() - started, reloaded };
}

/** The one control that carries both the marker (its card) and the action id (its name). */
async function decisionControl(scope, verb, actionId) {
  const control = scope.getByRole('button', { name: `${verb} action ${actionId}`, exact: true });
  const count = await control.count();
  if (count !== 1) {
    throw new DriverError(count === 0 ? 'control_not_found' : 'selector_ambiguous',
      `expected exactly one "${verb} action ${actionId}" control, found ${count}`, { count });
  }
  if (!(await control.isEnabled())) throw new DriverError('control_disabled', `the ${verb} control for ${actionId} is disabled`);
  return control;
}

function claimTap(surface, actionId) {
  const key = `${surface}:${actionId}`;
  if (state.tapped.has(key)) {
    throw new DriverError('decision_already_submitted',
      `a decision tap for ${actionId} was already sent on ${surface}. It is never repeated: reconcile with the backend.`);
  }
  state.tapped.add(key);
}

/** What the queue page says after it refused an answer: the toast at the bottom of the screen. */
async function refusalText(p, result) {
  if (!result.http_status || result.http_status < 400) return null;
  const toast = p.locator('div.fixed[role="alert"]').first();
  return toast.innerText({ timeout: 3000 }).catch(() => null);
}

/** Tap, then wait for the decision request's answer. A missing answer is ambiguous, not a failure to retry. */
async function tapAndAwait(p, control, matches) {
  const pending = p.waitForResponse(matches, { timeout: DECISION_RESPONSE_TIMEOUT_MS })
    .then((response) => ({ response }), (error) => ({ error }));
  const tappedAt = Date.now();
  await control.tap();
  const settled = await pending;
  if (settled.error) {
    return { submitted: true, ambiguous: true, http_status: null, tapped_at_ms: tappedAt, reason: String(settled.error.message || settled.error).split('\n')[0] };
  }
  let body = null;
  try { body = await settled.response.json(); } catch { /* not JSON */ }
  return { submitted: true, ambiguous: false, http_status: settled.response.status(), tapped_at_ms: tappedAt, answered_at_ms: Date.now(), body };
}

async function approveDecide(args) {
  const marker = need(args.marker, 'marker');
  const actionId = need(args.actionId, 'actionId');
  const decision = need(args.decision, 'decision');
  if (decision !== 'allow' && decision !== 'deny') throw new DriverError('bad_request', 'decision must be allow or deny');
  const p = page('dashclaw');
  const cards = cardsFor(p, marker);
  const count = await cards.count();
  if (count !== 1) {
    throw new DriverError(count === 0 ? 'card_not_found' : 'selector_ambiguous',
      `expected exactly one card carrying marker ${marker}, found ${count}`, { count });
  }
  const card = cards.first();
  const isDecisionPost = (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/approvals/${actionId}`;

  if (decision === 'allow') {
    const control = await decisionControl(card, 'Allow', actionId);
    claimTap('approve', actionId);
    const result = await tapAndAwait(p, control, isDecisionPost);
    const shown = await refusalText(p, result);
    return { ...result, shown, control: `Allow action ${actionId}`, body: result.body ? { success: result.body.success ?? null, error: result.body.error ?? null, code: result.body.code ?? null } : null };
  }

  // Deny opens the optional note first. Only "Confirm deny" sends anything.
  const open = await decisionControl(card, 'Deny', actionId);
  await open.tap();
  const note = card.locator(`#deny-note-${actionId}`);
  await note.waitFor({ state: 'visible' });
  if (args.note) await note.fill(String(args.note));
  const confirm = card.getByRole('button', { name: 'Confirm deny', exact: true });
  if ((await confirm.count()) !== 1) throw new DriverError('selector_ambiguous', 'expected exactly one Confirm deny control in the card');
  claimTap('approve', actionId);
  const result = await tapAndAwait(p, confirm, isDecisionPost);
  const shown = await refusalText(p, result);
  return { ...result, shown, control: `Deny action ${actionId}, then Confirm deny`, body: result.body ? { success: result.body.success ?? null, error: result.body.error ?? null, code: result.body.code ?? null } : null };
}

async function approveWaitGone(args) {
  const marker = need(args.marker, 'marker');
  const timeoutMs = Number(args.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const p = page('dashclaw');
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await cardsFor(p, marker).count()) === 0) return { gone: true, waited_ms: Date.now() - started };
    await sleep(100);
  }
  return { gone: false, waited_ms: Date.now() - started };
}

/** Layout facts a person would notice on a phone: sideways scroll, controls too small to hit. */
async function approveLayout() {
  const p = page('dashclaw');
  return p.evaluate(() => {
    const doc = document.documentElement;
    const controls = [...document.querySelectorAll('button, a[href], input, textarea')]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return box.width > 0 && box.height > 0 && style.visibility !== 'hidden';
      })
      .map((el) => {
        const box = el.getBoundingClientRect();
        return {
          name: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 80),
          tag: el.tagName.toLowerCase(),
          width: Math.round(box.width),
          height: Math.round(box.height),
          right: Math.round(box.right),
          disabled: Boolean(el.disabled),
        };
      });
    return {
      viewport_width: window.innerWidth,
      viewport_height: window.innerHeight,
      scroll_width: doc.scrollWidth,
      horizontal_overflow: doc.scrollWidth > window.innerWidth + 1,
      controls,
      unnamed_controls: controls.filter((c) => !c.name).length,
      off_screen_controls: controls.filter((c) => c.right > window.innerWidth + 1).map((c) => c.name),
    };
  });
}

/** One made up request, shown by this browser only. DashClaw never hears of it. */
const SYNTHETIC_ACTION = {
  action_id: 'act_smoke_browser_only',
  agent_id: 'test-mobile-acceptance-smoke',
  agent_name: 'Mobile acceptance test agent',
  action_type: 'smoke.mobile_acceptance',
  declared_goal: '[TEST] Browser only card for the smoke scenario. It does not exist in DashClaw.',
  reasoning: 'Drawn by the harness inside this browser to check how a waiting request looks.',
  risk_score: 20,
  status: 'pending_approval',
};

/**
 * Show every state of the queue without touching the backend. The queue
 * request is held, failed or answered inside this browser only, and the one
 * decision in here goes to a made up action whose request never leaves the
 * browser. Retry must recover, and an answered card must leave the list.
 */
async function approveStates() {
  const p = page('dashclaw');
  const pattern = '**/api/actions?status=pending_approval*';
  const decisionPattern = `**/api/approvals/${SYNTHETIC_ACTION.action_id}`;
  const seen = { loading: null, error: null, retry: null, recovered: null, empty: null, pending: null, resolved: null };
  const visible = (locator, text, timeout = 8000) => locator.waitFor({ state: 'visible', timeout }).then(() => text, () => null);

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await p.route(pattern, async (route) => { await held; await route.continue().catch(() => {}); });
  await p.reload({ waitUntil: 'domcontentloaded' });
  const loading = p.getByText('Loading pending actions…');
  seen.loading = await visible(loading, 'Loading pending actions…');
  release();
  await loading.waitFor({ state: 'hidden', timeout: DEFAULT_TIMEOUT_MS }).catch(() => {});
  await p.unroute(pattern);

  await p.route(pattern, (route) => route.abort('failed'));
  await p.reload({ waitUntil: 'domcontentloaded' });
  const error = p.getByText('Failed to load pending actions.').first();
  seen.error = await visible(error, 'Failed to load pending actions.', 10000);
  const retry = p.getByRole('button', { name: 'Retry', exact: true });
  seen.retry = (await retry.count()) === 1 ? 'Retry' : null;
  await p.unroute(pattern);
  if (seen.retry) {
    await retry.tap();
    await error.waitFor({ state: 'hidden', timeout: DEFAULT_TIMEOUT_MS }).catch(() => {});
  }
  seen.recovered = (await classifyApprove(p)).list_state;

  let actions = [];
  const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await p.route(pattern, (route) => json(route, { actions }));
  await p.reload({ waitUntil: 'domcontentloaded' });
  seen.empty = await visible(p.getByRole('heading', { name: 'All clear' }), 'All clear');

  actions = [SYNTHETIC_ACTION];
  await p.route(decisionPattern, (route) => { actions = []; return json(route, { success: true }); });
  await p.reload({ waitUntil: 'domcontentloaded' });
  const allow = p.getByRole('button', { name: `Allow action ${SYNTHETIC_ACTION.action_id}`, exact: true });
  const deny = p.getByRole('button', { name: `Deny action ${SYNTHETIC_ACTION.action_id}`, exact: true });
  if (await visible(allow, true) && await visible(deny, true)) {
    seen.pending = await p.getByText('1 action awaiting your decision').first().innerText(NOW).catch(() => null);
    await allow.tap();
    seen.resolved = await visible(p.getByRole('heading', { name: 'All clear' }), 'All clear');
  }
  await p.unroute(pattern);
  await p.unroute(decisionPattern);
  await p.reload({ waitUntil: 'domcontentloaded' });
  return { ...seen, after: await classifyApprove(p) };
}

/** Call a same origin API from the signed in page, with its session cookie. */
async function pageFetch(args) {
  const p = page('dashclaw');
  const route = String(need(args.path, 'path'));
  if (!route.startsWith('/api/')) throw new DriverError('bad_request', 'page_fetch only calls same origin /api/ paths');
  return p.evaluate(async ({ route: target, method, body }) => {
    const res = await fetch(target, {
      method: method || 'GET',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text: json ? null : text.slice(0, 300) };
  }, { route, method: args.method, body: args.body });
}

/**
 * Send one same origin API request with no session, or with the phone's own
 * session cookie after one character of it was changed. It proves that the
 * answer behind a notification needs the person's real sign in.
 */
async function sessionRequest(args) {
  const route = String(need(args.path, 'path'));
  if (!route.startsWith('/api/')) throw new DriverError('bad_request', 'session_request only calls same origin /api/ paths');
  const headers = { 'content-type': 'application/json', origin: state.dashclawUrl };
  let cookiesSent = 0;
  if (args.session === 'forged') {
    const cookies = (await state.context.cookies(state.dashclawUrl)).filter((c) => /session|dashclaw/i.test(c.name));
    if (cookies.length === 0) throw new DriverError('no_session', 'the phone has no session cookie to tamper with');
    const spoil = (value) => {
      const at = value.length - 6;
      return `${value.slice(0, at)}${value[at] === 'A' ? 'B' : 'A'}${value.slice(at + 1)}`;
    };
    headers.cookie = cookies.map((c) => `${c.name}=${spoil(c.value)}`).join('; ');
    cookiesSent = cookies.length;
  } else if (args.session !== 'none') {
    throw new DriverError('bad_request', "session must be 'none' or 'forged'");
  }
  const res = await fetch(`${state.dashclawUrl}${route}`, {
    method: args.method || 'POST',
    headers,
    redirect: 'manual',
    body: args.body === undefined ? undefined : JSON.stringify(args.body),
  });
  const text = await res.text();
  let error = null;
  try { error = JSON.parse(text)?.error ?? null; } catch { /* not JSON */ }
  return { status: res.status, error, cookies_sent: cookiesSent };
}

/** The notification control in the queue header, as the phone shows it. */
async function pushControl() {
  const p = page('dashclaw');
  const control = p.locator('header').getByRole('button', { name: /notifications/i });
  const count = await control.count();
  return {
    present: count > 0,
    label: count > 0 ? await control.first().getAttribute('aria-label') : null,
  };
}

// ── The link page (/approve?link=1#<token>) ────────────────────────────────────

const LINK_VIEWS = [
  ['decided_allow', 'Approved. The agent may proceed.'],
  ['decided_deny', 'Denied. The agent was stopped.'],
  ['answered', 'Already answered'],
  ['expired', 'This approval expired'],
  ['review', 'Answer this one in DashClaw'],
  ['invalid', 'This link is not valid'],
  ['failed', 'No answer from DashClaw'],
];

async function classifyLink(p) {
  await p.locator('[role="status"][aria-label="Loading approval"]').waitFor({ state: 'hidden', timeout: DEFAULT_TIMEOUT_MS }).catch(() => {});
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const [view, title] of LINK_VIEWS) {
      if (await p.getByRole('heading', { name: title, exact: true }).isVisible().catch(() => false)) {
        const detail = await p.locator('main h1 + p').first().innerText(NOW).catch(() => null);
        // Every control left on the page, so a caller can prove none of them decides anything.
        const controls = await p.locator('main button, main a[href]')
          .evaluateAll((els) => els.map((el) => ({ tag: el.tagName.toLowerCase(), name: (el.getAttribute('aria-label') || el.textContent || '').trim() })))
          .catch(() => []);
        return { view, title, detail, controls, url: p.url() };
      }
    }
    const allow = p.getByRole('button', { name: /^Allow action / });
    if ((await allow.count()) > 0) {
      const names = await allow.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
      return {
        view: 'pending',
        title: await p.locator('main article h1').first().innerText(NOW).catch(() => null),
        declared_goal: await p.locator('main article pre').first().innerText(NOW).catch(() => null),
        lines: await p.locator('main article p').allInnerTexts().catch(() => []),
        notice: await p.locator('main > p').first().innerText(NOW).catch(() => null),
        sent_by: await p.locator('main article p.text-tertiary, main article p.text-xs').last().innerText(NOW).catch(() => null),
        footer_action_id: await p.locator('main > p.font-mono').first().innerText(NOW).catch(() => null),
        allow_controls: names,
        url: p.url(),
      };
    }
    await sleep(120);
  }
  return { view: 'unknown', url: p.url(), text: (await p.locator('body').innerText().catch(() => '')).slice(0, 300) };
}

async function linkOpen(args) {
  const url = String(need(args.url, 'url'));
  const target = new URL(url);
  if (target.origin !== new URL(state.dashclawUrl).origin || target.pathname !== '/approve') {
    throw new DriverError('unexpected_link', `the link does not open the DashClaw under test at /approve (it points at ${target.origin}${target.pathname})`);
  }
  // A fresh profile every time: the link itself must be the only credential.
  await state.guest?.clearCookies().catch(() => {});
  const p = await openPage('link', args.signedIn ? state.context : state.guest);
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  const view = await classifyLink(p);
  const token = target.hash.slice(1);
  return { ...view, token_left_address_bar: token.length > 0 && !p.url().includes(token) };
}

async function linkDecide(args) {
  const actionId = need(args.actionId, 'actionId');
  const decision = need(args.decision, 'decision');
  if (decision !== 'allow' && decision !== 'deny') throw new DriverError('bad_request', 'decision must be allow or deny');
  const p = page('link');
  const isDecisionPost = (r) => {
    if (r.request().method() !== 'POST' || new URL(r.url()).pathname !== '/api/approval-channels/link') return false;
    try { return JSON.parse(r.request().postData() || '{}').intent !== 'preview'; } catch { return false; }
  };
  let control;
  if (decision === 'allow') {
    control = await decisionControl(p.locator('main'), 'Allow', actionId);
  } else {
    const open = await decisionControl(p.locator('main'), 'Deny', actionId);
    await open.tap();
    const note = p.locator('#link-deny-note');
    await note.waitFor({ state: 'visible' });
    if (args.note) await note.fill(String(args.note));
    control = p.getByRole('button', { name: 'Confirm deny', exact: true });
    if ((await control.count()) !== 1) throw new DriverError('selector_ambiguous', 'expected exactly one Confirm deny control on the link page');
  }
  claimTap('link', actionId);
  const result = await tapAndAwait(p, control, isDecisionPost);
  const view = await classifyLink(p);
  const outcome = result.body?.outcome ? { status: result.body.outcome.status ?? null, decision: result.body.outcome.decision ?? null, current: result.body.outcome.current ?? null } : null;
  return { ...result, body: undefined, outcome, view };
}

// ── The hub's phone UI ──────────────────────────────────────────────────────

function hubArticles(p, actionId) {
  return p.locator(`article.msg[data-action-id="${actionId}"]`);
}

async function describeArticle(article) {
  return article.evaluate((el) => ({
    message_id: el.dataset.messageId,
    state: el.dataset.state,
    from: el.querySelector('.from')?.textContent ?? null,
    title: el.querySelector('h2')?.textContent ?? null,
    lines: [...el.querySelectorAll(':scope > p:not(.resolved)')].map((n) => n.textContent),
    resolved_text: el.querySelector('.resolved')?.textContent ?? null,
    code: el.querySelector('pre')?.textContent ?? null,
    footer: el.querySelector('.foot')?.textContent ?? null,
    buttons: [...el.querySelectorAll('button[data-decision]')].map((b) => ({
      label: b.textContent, decision: b.dataset.decision, aria_label: b.getAttribute('aria-label'), disabled: b.disabled,
    })),
    links: [...el.querySelectorAll('a.link')].map((a) => ({ label: a.textContent, href: a.href, aria_label: a.getAttribute('aria-label') })),
  }));
}

async function hubOpen(args) {
  const channel = need(args.channel, 'channel');
  if (!state.hubUrl) throw new DriverError('no_hub', 'no hub URL was given at launch');
  const current = state.pages.hub;
  const url = `${state.hubUrl}/app/${encodeURIComponent(channel)}`;
  const p = current && !current.isClosed() ? current : await openPage('hub', state.context);
  if (p.url() !== url) await p.goto(url, { waitUntil: 'domcontentloaded' });
  await p.locator('main.phone[data-view="channel"]').waitFor({ state: 'visible' });
  return { channel, url, title: await p.locator('header h1').innerText() };
}

async function hubMessages(args) {
  const channel = need(args.channel, 'channel');
  const actionId = need(args.actionId, 'actionId');
  await hubOpen({ channel });
  const p = page('hub');
  const timeoutMs = Number(args.timeoutMs) || 0;
  const wanted = args.state || null;
  const selector = wanted ? `${`article.msg[data-action-id="${actionId}"]`}[data-state="${wanted}"]` : `article.msg[data-action-id="${actionId}"]`;
  const started = Date.now();
  while ((await p.locator(selector).count()) === 0 && Date.now() - started < timeoutMs) await sleep(100);
  const articles = hubArticles(p, actionId);
  const out = [];
  for (let i = 0; i < await articles.count(); i += 1) out.push(await describeArticle(articles.nth(i)));
  return { channel, action_id: actionId, messages: out, waited_ms: Date.now() - started };
}

function isActPost(r) {
  return r.request().method() === 'POST' && new URL(r.url()).pathname === '/_control/act';
}

function actSummary(result) {
  const body = result.body || {};
  return {
    submitted: result.submitted,
    ambiguous: result.ambiguous,
    reason: result.reason ?? null,
    tapped_at_ms: result.tapped_at_ms,
    answered_at_ms: result.answered_at_ms ?? null,
    hub_http_status: result.http_status,
    hub_ok: body.ok ?? null,
    hub_error: body.error ?? null,
    callback_status: body.result?.status ?? null,
    callback_body: typeof body.result?.body === 'string' ? body.result.body.slice(0, 600) : null,
    reply: body.result?.reply ?? null,
  };
}

async function hubTap(args) {
  const channel = need(args.channel, 'channel');
  const actionId = need(args.actionId, 'actionId');
  const decision = need(args.decision, 'decision');
  await hubOpen({ channel });
  const p = page('hub');
  let scope = p.locator(`article.msg[data-action-id="${actionId}"][data-state="pending"]`);
  if (args.messageId) scope = p.locator(`article.msg[data-message-id="${args.messageId}"][data-action-id="${actionId}"][data-state="pending"]`);
  const control = scope.locator(`button[data-decision="${decision}"][data-action-id="${actionId}"]`);
  const count = await control.count();
  if (count !== 1) {
    throw new DriverError(count === 0 ? 'control_not_found' : 'selector_ambiguous',
      `expected exactly one ${decision} button for ${actionId} in the ${channel} app, found ${count}`, { count });
  }
  const label = await control.getAttribute('aria-label');
  if (!label || !label.endsWith(` ${actionId}`)) {
    throw new DriverError('selector_ambiguous', `the ${decision} button's accessible name does not carry the action id (${label})`);
  }
  claimTap(`hub:${channel}`, actionId);
  const result = await tapAndAwait(p, control, isActPost);
  return { ...actSummary(result), control: label };
}

async function hubReply(args) {
  const channel = need(args.channel, 'channel');
  const actionId = need(args.actionId, 'actionId');
  const text = String(need(args.text, 'text'));
  await hubOpen({ channel });
  const p = page('hub');
  const input = p.locator('#composer-input');
  if ((await input.count()) !== 1) throw new DriverError('control_not_found', `the ${channel} app has no reply box`);
  await input.fill(text);
  const send = p.locator('#composer button[type="submit"]');
  claimTap(`hub:${channel}`, actionId);
  const result = await tapAndAwait(p, send, isActPost);
  return { ...actSummary(result), control: 'Send', typed: text };
}

// ── Screenshots ─────────────────────────────────────────────────────────────

/**
 * Take link tokens and phone numbers out of what is on screen before the
 * picture is taken. Applied to the DOM of the page being photographed only.
 */
async function maskSecrets(p) {
  await p.evaluate(() => {
    const rules = [
      [/(dcl1\.[A-Za-z0-9_-])[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+)?/g, '$1…'],
      [/\+\d{6,11}(\d{4})\b/g, '+•••$1'],
    ];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      let text = node.nodeValue;
      for (const [pattern, replacement] of rules) text = text.replace(pattern, replacement);
      if (text !== node.nodeValue) node.nodeValue = text;
    }
  }).catch(() => {});
}

async function screenshot(args) {
  const name = String(need(args.name, 'name')).replace(/[^A-Za-z0-9._-]+/g, '-');
  const p = page(args.page || 'dashclaw');
  const file = path.join(state.screenshotsDir, `${name}.png`);
  await maskSecrets(p);
  if (args.actionId) {
    // Bring this request into view, the way a person scrolls to it.
    const target = p.locator(`article.msg[data-action-id="${args.actionId}"]`);
    if ((await target.count()) > 0) await target.first().evaluate((el) => el.scrollIntoView({ block: 'center' })).catch(() => {});
  }
  // The dev server's own floating badge is not part of the product.
  await p.addStyleTag({ content: 'nextjs-portal { display: none !important; }' }).catch(() => {});
  await p.screenshot({ path: file, fullPage: Boolean(args.fullPage), animations: 'disabled' });
  const size = p.viewportSize();
  return { path: file, css_width: size?.width ?? null, css_height: size?.height ?? null, scale: SCREENSHOT_SCALE };
}

async function consoleErrors() {
  return { errors: state.consoleErrors.splice(0) };
}

// ── Protocol ────────────────────────────────────────────────────────────────

const COMMANDS = {
  launch,
  probe,
  close,
  approve_open: approveOpen,
  sign_in: signIn,
  approve_find: approveFind,
  approve_decide: approveDecide,
  approve_wait_gone: approveWaitGone,
  approve_layout: approveLayout,
  approve_states: approveStates,
  page_fetch: pageFetch,
  session_request: sessionRequest,
  push_control: pushControl,
  link_open: linkOpen,
  link_decide: linkDecide,
  hub_open: hubOpen,
  hub_messages: hubMessages,
  hub_tap: hubTap,
  hub_reply: hubReply,
  screenshot,
  console_errors: consoleErrors,
  ping: async () => ({ pong: true, pid: process.pid }),
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ id: null, ok: false, error: { kind: 'bad_request', message: 'request is not JSON' } });
    return;
  }
  const command = COMMANDS[request.cmd];
  if (!command) {
    send({ id: request.id ?? null, ok: false, error: { kind: 'bad_request', message: `unknown command: ${request.cmd}` } });
    return;
  }
  if (!['launch', 'probe', 'ping', 'close'].includes(request.cmd) && !state.browser) {
    send({ id: request.id ?? null, ok: false, error: { kind: 'not_launched', message: 'launch must be called first' } });
    return;
  }
  try {
    const result = await command(request.args || {});
    send({ id: request.id ?? null, ok: true, result });
  } catch (err) {
    const kind = err instanceof DriverError ? err.kind : (err?.name === 'TimeoutError' ? 'timeout' : 'driver_error');
    send({
      id: request.id ?? null,
      ok: false,
      error: { kind, message: String(err?.message || err).split('\n')[0].slice(0, 500), ...(err instanceof DriverError ? err.extra : {}) },
    });
  }
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  // One request at a time, in order: a phone has one pair of hands.
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    queue = queue.then(() => handle(line));
  });
  rl.on('close', async () => {
    await queue.catch(() => {});
    await close();
    process.exit(0);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => { await close(); process.exit(0); });
  }
}

await main();
