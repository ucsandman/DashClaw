#!/usr/bin/env node
/**
 * Read and change what an approval channel may answer, the way an admin does:
 * sign in with the local admin password, then save the setting.
 *
 *   node scripts/mobile-acceptance/policy.mjs            what each channel of the running stack may answer now
 *   node scripts/mobile-acceptance/policy.mjs --open     let every channel answer any request
 *   node scripts/mobile-acceptance/policy.mjs --strict   back to the product default on every channel
 *
 * and, for the harness itself, one JSON line on stdout each:
 *
 *   node .../policy.mjs read          {ok, settings: {KEY: value or null}}
 *   node .../policy.mjs apply         reads {KEY: value or null} on stdin. null removes the setting
 *   node .../policy.mjs key-refused   proves that an API key may not widen any of it
 *
 * DashClaw refuses these writes to an API key on purpose (HUMAN_SESSION_REQUIRED),
 * because an agent may hold one. So the harness signs in, and it never writes
 * the settings into the database.
 *
 * The password and the key come from the environment
 * (MOBILE_ACCEPTANCE_ADMIN_PASSWORD, MOBILE_ACCEPTANCE_API_KEY) or from the
 * secrets file of the running stack. They are never arguments and never output.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..', '..');
const STATE_DIR = path.join(ROOT, 'artifacts', 'mobile-acceptance', '.stack');
const STACK_STATE = path.join(STATE_DIR, 'stack.json');
/** What withPolicy found, on disk for as long as it is not put back. */
const FOUND_FILE = path.join(STATE_DIR, 'found-policy.json');
const COOKIE = 'dashclaw-local-session';
const TIMEOUT_MS = 60000;

export const CHANNELS = ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push', 'telegram', 'discord'];
/** The setting that lets one channel answer any request. Only the exact value 'true' does. */
export const switchKey = (channel) => `DASHCLAW_APPROVALS_ANY_${channel.toUpperCase()}`;
export const LINKS_KEY = 'APPROVAL_APPROVER_LINKS';
export const ROUTING_KEY = 'REMOTE_APPROVAL_ROUTING';
/** Everything that decides who may answer what. This is what a run saves and puts back. */
export const POLICY_KEYS = [...CHANNELS.map(switchKey), LINKS_KEY, ROUTING_KEY];

/** Every channel answers any request, nobody is linked, nothing is routed away. */
export const everyChannelOpen = () => ({
  ...Object.fromEntries(CHANNELS.map((channel) => [switchKey(channel), 'true'])),
  [LINKS_KEY]: null,
  [ROUTING_KEY]: null,
});
/** The product default. */
export const everyChannelStrict = () => Object.fromEntries(POLICY_KEYS.map((key) => [key, null]));

async function call(method, url, { headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, cookies: res.headers.getSetCookie() };
}

const said = (res) => `HTTP ${res.status} ${String(res.json?.error ?? res.text).slice(0, 200)}`;

async function readAll(dashclaw, headers) {
  const settings = {};
  for (const key of POLICY_KEYS) {
    const res = await call('GET', `${dashclaw}/api/settings?key=${encodeURIComponent(key)}`, { headers });
    if (res.status !== 200 || !Array.isArray(res.json?.settings)) throw new Error(`could not read the setting ${key}: ${said(res)}`);
    // Rows of one agent are not the org's policy.
    const row = res.json.settings.find((s) => s.key === key && !s.agent_id);
    settings[key] = row?.value ?? null;
  }
  return settings;
}

/** A signed in admin. Sign in once per process: every wrong password counts toward the product's lockout. */
export async function signInAsAdmin({ dashclaw, password }) {
  if (!password) throw new Error('no admin password to sign in with. Set MOBILE_ACCEPTANCE_ADMIN_PASSWORD, or start the local stack.');
  const base = dashclaw.replace(/\/+$/, '');
  const res = await call('POST', `${base}/api/auth/local`, { body: { password } });
  const cookie = res.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith(`${COOKIE}=`) && c.length > COOKIE.length + 1);
  if (res.status !== 200 || !cookie) throw new Error(`the admin sign in was refused: ${said(res)}`);
  // What a browser sends from a page of this DashClaw. The product takes a session cookie on no other request.
  const headers = { cookie, 'sec-fetch-site': 'same-origin', origin: base };

  return {
    /** One request as this signed in person. */
    request: (method, route, body) => call(method, `${base}${route}`, { headers, body }),
    read: () => readAll(base, headers),
    /** Save each {key: value}. null removes the setting, which is how a value that was never set is put back. */
    async apply(settings) {
      for (const [key, value] of Object.entries(settings)) {
        if (!POLICY_KEYS.includes(key)) throw new Error(`${key} is not a channel policy setting`);
        const body = { key, value: typeof value === 'string' || value === null ? value : JSON.stringify(value), category: 'integration' };
        const done = value === null
          ? await call('DELETE', `${base}/api/settings?key=${encodeURIComponent(key)}`, { headers })
          : await call('POST', `${base}/api/settings`, { headers, body });
        if (done.status !== 200) throw new Error(`could not save the setting ${key}: ${said(done)}`);
      }
    },
  };
}

/**
 * Try every widening write with an API key. Each must be refused with
 * HUMAN_SESSION_REQUIRED and leave the settings as they were. Anything an API
 * key did manage to change is put back through the admin session.
 *
 * While a channel answers any request, the routing rules are a person's to
 * change as well, so then they are tried too.
 */
export async function proveKeyIsRefused({ dashclaw, apiKey, admin }) {
  const base = dashclaw.replace(/\/+$/, '');
  const headers = { 'x-api-key': apiKey };
  const before = await admin.read();
  const attempts = [
    ...CHANNELS.map((channel) => ({ what: `turn on ${switchKey(channel)}`, method: 'POST', body: { key: switchKey(channel), value: 'true', category: 'integration' } })),
    { what: `write ${LINKS_KEY}`, method: 'POST', body: { key: LINKS_KEY, value: '{"slack:U0INTRUDER":"usr_local_admin"}', category: 'integration' } },
    { what: `remove ${LINKS_KEY}`, method: 'DELETE' },
    ...(CHANNELS.some((channel) => before[switchKey(channel)] === 'true')
      ? [{ what: `write ${ROUTING_KEY}`, method: 'POST', body: { key: ROUTING_KEY, value: '[]', category: 'integration' } }]
      : []),
  ];
  const refused = [];
  for (const { what, method, body } of attempts) {
    const url = `${base}/api/settings${method === 'DELETE' ? `?key=${LINKS_KEY}` : ''}`;
    const res = await call(method, url, { headers, body });
    refused.push({ what, http: res.status, code: res.json?.code ?? null });
  }
  const after = await admin.read();
  const changed = POLICY_KEYS.filter((key) => before[key] !== after[key]);
  if (changed.length) await admin.apply(Object.fromEntries(changed.map((key) => [key, before[key]])));
  return {
    ok: changed.length === 0 && refused.every((r) => r.http === 403 && r.code === 'HUMAN_SESSION_REQUIRED'),
    refused,
    changed,
  };
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

/**
 * Run `body(admin)` with these settings, then put back what was there: after
 * an error and after Ctrl+C too. What was there is written to disk first, so
 * the next call can still put it back when this process is killed outright.
 */
export async function withPolicy(target, wanted, body) {
  const admin = await signInAsAdmin(target);
  let found = null;
  try {
    const left = JSON.parse(fs.readFileSync(FOUND_FILE, 'utf8'));
    if (left.dashclaw === target.dashclaw) {
      if (left.pid !== process.pid && processIsAlive(left.pid)) throw new Error(`another run (pid ${left.pid}) is changing what the channels may answer. Wait for it to end.`);
      found = left.settings;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  found ??= await admin.read();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(FOUND_FILE, `${JSON.stringify({ dashclaw: target.dashclaw, pid: process.pid, settings: found })}\n`, { mode: 0o600 });

  let restoring = null;
  const restore = () => {
    restoring ??= admin.apply(found).then(() => fs.rmSync(FOUND_FILE, { force: true }));
    return restoring;
  };
  const stopped = () => {
    restore().then(() => process.exit(130), (err) => {
      process.stderr.write(`[policy] what the channels may answer was NOT put back: ${err?.message || err}\n`);
      process.exit(1);
    });
  };
  process.once('SIGINT', stopped);
  process.once('SIGTERM', stopped);
  try {
    await admin.apply(wanted);
    return await body(admin);
  } finally {
    await restore();
    process.off('SIGINT', stopped);
    process.off('SIGTERM', stopped);
  }
}

/** Where to go and who to be: the environment first, else the stack that is running. */
export function policyTarget(env = process.env) {
  let state = null;
  let secrets = null;
  try {
    state = JSON.parse(fs.readFileSync(STACK_STATE, 'utf8'));
    secrets = JSON.parse(fs.readFileSync(state.secrets_file, 'utf8'));
  } catch { /* no stack is running */ }
  const dashclaw = env.DASHCLAW_URL || state?.urls?.dashclaw;
  // The stack's own password opens the stack and nothing else.
  const local = secrets && dashclaw === state.urls.dashclaw ? secrets : null;
  if (!dashclaw) throw new Error('no DashClaw to talk to. Start the stack (node scripts/mobile-acceptance/stack.mjs --once) or set DASHCLAW_URL.');
  return {
    dashclaw,
    password: env.MOBILE_ACCEPTANCE_ADMIN_PASSWORD || local?.admin_password,
    apiKey: env.MOBILE_ACCEPTANCE_API_KEY || local?.api_key,
  };
}

// ── Command line ────────────────────────────────────────────────────────────

function describe(settings) {
  const lines = CHANNELS.map((channel) => `  ${channel.padEnd(10)} ${settings[switchKey(channel)] === 'true' ? 'answers any request' : 'strict: only the bounded requests, by a linked admin'}`);
  const linked = Object.keys(JSON.parse(settings[LINKS_KEY] || '{}')).length;
  return ['What each channel may answer:', ...lines, `  ${linked} approver account ${linked === 1 ? 'link' : 'links'}, routing rules ${settings[ROUTING_KEY] ? 'set' : 'not set'}`, ''].join('\n');
}

async function main() {
  const [command = 'show'] = process.argv.slice(2);
  const machine = ['read', 'apply', 'key-refused'].includes(command);
  try {
    if (!machine && !['show', '--open', '--strict'].includes(command)) {
      throw new Error('usage: node scripts/mobile-acceptance/policy.mjs [--open | --strict | read | apply | key-refused]');
    }
    const target = policyTarget();
    const admin = await signInAsAdmin(target);
    if (command === 'key-refused') {
      if (!target.apiKey) throw new Error('no API key to try. Set MOBILE_ACCEPTANCE_API_KEY.');
      process.stdout.write(`${JSON.stringify(await proveKeyIsRefused({ ...target, admin }))}\n`);
      return;
    }
    if (command === 'apply') await admin.apply(JSON.parse(fs.readFileSync(0, 'utf8')));
    if (command === '--open') await admin.apply(everyChannelOpen());
    if (command === '--strict') await admin.apply(everyChannelStrict());
    const settings = await admin.read();
    process.stdout.write(machine ? `${JSON.stringify({ ok: true, settings })}\n` : describe(settings));
  } catch (err) {
    const error = String(err?.message || err);
    if (machine) process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    process.stderr.write(`[policy] ${error}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) await main();
