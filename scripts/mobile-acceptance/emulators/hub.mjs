#!/usr/bin/env node
/**
 * Channel emulator hub.
 *
 * One local HTTP server that stands in for every provider DashClaw can send an
 * approval request through (Slack, Teams, Telegram, Discord, Twilio SMS,
 * PagerDuty, email, Web Push) and shows each one as a phone screen. A tap or a
 * typed reply here goes back to DashClaw exactly the way the real provider
 * would send it: same endpoint, same headers, same signature scheme, signed
 * with a secret generated when the hub starts.
 *
 * DashClaw is pointed at the hub with DASHCLAW_CHANNEL_EMULATOR_URL (loopback
 * only, see app/lib/approval-channels/endpoints.ts) plus the env that
 * GET /_control/env returns.
 *
 * It exists for the mobile acceptance harness (mobile_acceptance.py) and for
 * trying the channels by hand: `npm run channels:demo`.
 *
 * Usage: node scripts/mobile-acceptance/emulators/hub.mjs [--port 4010] [--dashclaw http://127.0.0.1:3000] [--org org_default]
 *                                                         [--settle-ms 500]
 *
 * --settle-ms: DashClaw writes down where a message went right after the
 * provider accepted it, and Telegram and Discord answers are refused until it
 * has. A program can press faster than that, a thumb cannot. So an act on a
 * message waits until the message is this old. 0 (the default) never waits.
 *
 * Control API (JSON):
 *   GET  /_control/health     { ok, channels: [...] }
 *   GET  /_control/env        env vars DashClaw must be started with
 *   GET  /_control/state      { [channel]: { label, messages: [...], composer } }   (?channel=slack for one)
 *   GET  /_control/timeline   every delivery, callback and clear, with timestamps
 *   GET  /_control/captures   every authentic callback the hub sent to DashClaw (method, path, headers, body)
 *   GET  /_control/received   every request DashClaw made to a provider, as { at, channel, body } with the body
 *                             exactly as it came in (a push is shown decrypted). ?since=<ms> for the later ones
 *   POST /_control/act        { channel, actionId?, decision?, text?, messageId? } performs the tap or reply
 *                             hold: true builds and signs the callback but does not deliver it: the answer
 *                             carries it as `held`, the way a network attacker could intercept it.
 *                             A message younger than --settle-ms is left alone until it is that old
 *   POST /_control/reset      forget all messages, timeline and captures (secrets are kept)
 *   POST /_control/prepare    run each module's prepare(hub) once DashClaw is up (install handshakes, subscriptions)
 */
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Channel modules, in display order. A module that is not there yet is skipped. */
export const CHANNEL_IDS = ['slack', 'teams', 'telegram', 'discord', 'sms', 'pagerduty', 'email', 'push'];

const MAX_BODY_BYTES = 1024 * 1024;
/** How many provider requests GET /_control/received remembers. */
const MAX_RECEIVED = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first path segment of a provider API, where it is not the channel's own id. */
const CHANNEL_OF_PATH = { twilio: 'sms', resend: 'email', sendgrid: 'email' };

/** Set while one act() call runs with hold: the callbacks it built, none of them delivered. */
const holding = new AsyncLocalStorage();

function parseArgs(argv) {
  const out = { port: 4010, dashclaw: 'http://127.0.0.1:3000', org: 'org_default', quiet: false, settleMs: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--dashclaw') out.dashclaw = String(argv[++i]).replace(/\/+$/, '');
    else if (a === '--org') out.org = String(argv[++i]);
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--settle-ms') out.settleMs = Number(argv[++i]);
  }
  return out;
}

function compile(pattern) {
  // '/slack/api/:method' and a trailing '/*' wildcard.
  const names = [];
  const source = pattern
    .split('/')
    .map((seg) => {
      if (seg === '*') { names.push('rest'); return '(.*)'; }
      if (seg.startsWith(':')) { names.push(seg.slice(1)); return '([^/]+)'; }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}/?$`), names };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export async function createHub(options = {}) {
  const opts = { port: 4010, dashclaw: 'http://127.0.0.1:3000', org: 'org_default', quiet: false, settleMs: 0, ...options };
  const routes = [];
  const modules = [];
  const states = new Map();
  const secrets = new Map();
  let timeline = [];
  let captures = [];
  let received = [];

  const hub = {
    /** Origin of this hub, e.g. http://127.0.0.1:4010 */
    get url() { return `http://127.0.0.1:${opts.port}`; },
    /** Origin of the DashClaw instance under test. */
    dashclawUrl: opts.dashclaw,
    /** Org whose approvals this hub receives. Appended to callback URLs as ?org= when not org_default. */
    orgId: opts.org,
    escapeHtml,

    /** Register a route. handler(req, res). */
    route(method, pattern, handler) {
      routes.push({ method: method.toUpperCase(), ...compile(pattern), handler });
    },

    /** A stable random secret per name, generated once per hub process. */
    secret(name, bytes = 24) {
      if (!secrets.has(name)) secrets.set(name, crypto.randomBytes(bytes).toString('hex'));
      return secrets.get(name);
    },

    /** Mutable in-memory state for one channel. Cleared by /_control/reset. */
    state(id) {
      if (!states.has(id)) states.set(id, { messages: [] });
      return states.get(id);
    },

    /**
     * Record a timeline event.
     * kind: 'delivered' (DashClaw's request reached the provider API), 'cleared'
     * (DashClaw rewrote or retracted it), 'callback' (the hub sent a decision to
     * DashClaw), 'info'.
     */
    record(channel, kind, detail = {}) {
      const event = { at: Date.now(), iso: new Date().toISOString(), channel, kind, ...detail };
      timeline.push(event);
      if (!opts.quiet) console.log(`[hub] ${channel} ${kind}${detail.actionId ? ` ${detail.actionId}` : ''}`);
      return event;
    },

    /** Keep what DashClaw put on the wire to a provider, so a check can say what was never in it. */
    keepReceived(channel, body) {
      received.push({ at: Date.now(), channel, body });
      if (received.length > MAX_RECEIVED) received.shift();
    },

    /**
     * Send a request to DashClaw the way the provider would, and keep an exact
     * copy (the capture log is what a network attacker could have recorded).
     * `path` starts with /api/... ; ?org= is added for a non default org.
     */
    async callDashclaw(channel, apiPath, { method = 'POST', headers = {}, body = '' } = {}) {
      const url = new URL(apiPath, hub.dashclawUrl);
      if (hub.orgId !== 'org_default' && !url.searchParams.has('org')) url.searchParams.set('org', hub.orgId);
      const held = holding.getStore();
      if (held) {
        held.push({ channel, method, path: `${url.pathname}${url.search}`, headers: { ...headers }, body: String(body) });
        return { status: 0, body: 'held', headers: {}, captureId: null };
      }
      const started = Date.now();
      let status = 0;
      let text = '';
      let responseHeaders = {};
      try {
        const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(15000) });
        status = res.status;
        text = await res.text();
        responseHeaders = Object.fromEntries(res.headers.entries());
      } catch (err) {
        text = `fetch failed: ${err?.message}`;
      }
      const capture = {
        id: `cap_${captures.length + 1}`,
        at: started,
        channel,
        method,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers },
        body: typeof body === 'string' ? body : String(body),
        response: { status, body: text.slice(0, 4000) },
      };
      captures.push(capture);
      hub.record(channel, 'callback', { status, ms: Date.now() - started, captureId: capture.id });
      return { status, body: text, headers: responseHeaders, captureId: capture.id };
    },

    /**
     * The public URL DashClaw believes it was called at (provider signatures
     * such as Twilio's cover it). Uses DashClaw's configured public origin.
     */
    publicCallbackUrl(apiPath) {
      const url = new URL(apiPath, opts.publicUrl || hub.dashclawUrl);
      if (hub.orgId !== 'org_default' && !url.searchParams.has('org')) url.searchParams.set('org', hub.orgId);
      return url.toString();
    },
  };

  // ── Load channel modules ────────────────────────────────────────────────
  for (const id of CHANNEL_IDS) {
    const file = path.join(HERE, 'channels', `${id}.mjs`);
    if (!fs.existsSync(file)) {
      if (!opts.quiet) console.warn(`[hub] channel module missing, skipped: ${id}`);
      continue;
    }
    const mod = (await import(pathToFileURL(file).href)).default;
    if (!mod || mod.id !== id) throw new Error(`channel module ${id} must default-export { id: '${id}', ... }`);
    modules.push(mod);
    mod.register?.(hub);
  }

  const findModule = (id) => modules.find((m) => m.id === id) || null;

  function snapshot(id) {
    const mod = findModule(id);
    if (!mod) return null;
    const view = mod.snapshot ? mod.snapshot(hub) : { messages: hub.state(id).messages };
    return { id, label: mod.label, accent: mod.accent || null, composer: mod.composer || null, ...view };
  }

  // ── Control API ─────────────────────────────────────────────────────────
  hub.route('GET', '/_control/health', (req, res) => {
    res.json(200, { ok: true, url: hub.url, dashclaw: hub.dashclawUrl, org: hub.orgId, channels: modules.map((m) => m.id) });
  });

  hub.route('GET', '/_control/env', (req, res) => {
    const env = { DASHCLAW_CHANNEL_EMULATOR_URL: hub.url };
    for (const mod of modules) Object.assign(env, mod.env ? mod.env(hub) : {});
    res.json(200, env);
  });

  hub.route('GET', '/_control/state', (req, res) => {
    const only = req.query.get('channel');
    if (only) {
      const one = snapshot(only);
      return one ? res.json(200, one) : res.json(404, { error: 'unknown channel' });
    }
    const all = {};
    for (const mod of modules) all[mod.id] = snapshot(mod.id);
    return res.json(200, all);
  });

  hub.route('GET', '/_control/timeline', (req, res) => res.json(200, { events: timeline }));
  hub.route('GET', '/_control/captures', (req, res) => res.json(200, { captures }));
  hub.route('GET', '/_control/received', (req, res) => {
    const since = Number(req.query.get('since')) || 0;
    res.json(200, { received: received.filter((r) => r.at >= since) });
  });

  hub.route('POST', '/_control/reset', (req, res) => {
    states.clear();
    timeline = [];
    captures = [];
    received = [];
    for (const mod of modules) mod.reset?.(hub);
    res.json(200, { ok: true });
  });

  hub.route('POST', '/_control/prepare', async (req, res) => {
    const results = {};
    for (const mod of modules) {
      if (!mod.prepare) continue;
      try {
        results[mod.id] = { ok: true, detail: (await mod.prepare(hub)) ?? null };
      } catch (err) {
        results[mod.id] = { ok: false, error: String(err?.message || err) };
      }
    }
    res.json(200, { results });
  });

  /** Wait until the message this act is about is old enough to be answered, see --settle-ms. */
  async function settle(id, input) {
    if (!(opts.settleMs > 0)) return;
    const about = (snapshot(id).messages || []).filter((m) => m.state === 'pending'
      && (!input.messageId || m.id === input.messageId) && (!input.actionId || m.actionId === input.actionId));
    const newest = Math.max(0, ...about.map((m) => Number(m.receivedAt) || 0));
    const left = Math.min(opts.settleMs, newest + opts.settleMs - Date.now());
    if (left > 0) await sleep(left);
  }

  hub.route('POST', '/_control/act', async (req, res) => {
    let body;
    try { body = req.json(); } catch { return res.json(400, { error: 'invalid JSON' }); }
    const mod = findModule(String(body?.channel || ''));
    if (!mod?.act) return res.json(404, { error: 'unknown channel or channel cannot act' });
    try {
      await settle(mod.id, body);
      if (body.hold === true) {
        const held = [];
        await holding.run(held, () => mod.act(hub, body));
        return res.json(200, { ok: true, held });
      }
      const result = await mod.act(hub, body);
      return res.json(200, { ok: true, result: result ?? null });
    } catch (err) {
      return res.json(422, { ok: false, error: String(err?.message || err) });
    }
  });

  // ── Phone UI ────────────────────────────────────────────────────────────
  hub.route('GET', '/', (req, res) => res.html(200, launcherPage(modules, hub)));
  hub.route('GET', '/_ui/app.js', (req, res) => res.send(200, CLIENT_JS, { 'content-type': 'text/javascript; charset=utf-8' }));
  hub.route('GET', '/_ui/app.css', (req, res) => res.send(200, CLIENT_CSS, { 'content-type': 'text/css; charset=utf-8' }));
  hub.route('GET', '/app/:channel', (req, res) => {
    const mod = findModule(req.params.channel);
    if (!mod) return res.html(404, '<p>Unknown channel</p>');
    return res.html(200, channelPage(mod, hub));
  });

  // ── HTTP server ─────────────────────────────────────────────────────────
  const server = http.createServer((nodeReq, nodeRes) => {
    const chunks = [];
    let size = 0;
    nodeReq.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    nodeReq.on('end', async () => {
      const url = new URL(nodeReq.url, hub.url);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const res = {
        send(status, body = '', headers = {}) {
          nodeRes.writeHead(status, { 'cache-control': 'no-store', ...headers });
          nodeRes.end(body);
        },
        json(status, obj, headers = {}) {
          res.send(status, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8', ...headers });
        },
        html(status, html) { res.send(status, html, { 'content-type': 'text/html; charset=utf-8' }); },
        text(status, text, contentType = 'text/plain; charset=utf-8') { res.send(status, text, { 'content-type': contentType }); },
      };
      if (size > MAX_BODY_BYTES) return res.json(413, { error: 'payload too large' });
      const method = nodeReq.method.toUpperCase();
      for (const route of routes) {
        if (route.method !== method) continue;
        const match = route.regex.exec(url.pathname);
        if (!match) continue;
        const params = {};
        route.names.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
        const req = {
          method,
          path: url.pathname,
          url: url.toString(),
          query: url.searchParams,
          headers: nodeReq.headers,
          rawBody,
          params,
          json() { return JSON.parse(rawBody || '{}'); },
          form() { return new URLSearchParams(rawBody); },
        };
        // Everything outside the control API and the phone UI is a provider API. A push arrives encrypted
        // and is kept by its module once it is decrypted.
        const [, first] = url.pathname.split('/');
        if (method !== 'GET' && first !== '_control' && first !== 'push') hub.keepReceived(CHANNEL_OF_PATH[first] ?? first, rawBody);
        try {
          await route.handler(req, res);
        } catch (err) {
          console.error(`[hub] ${method} ${url.pathname} failed:`, err);
          if (!nodeRes.headersSent) res.json(500, { error: 'emulator error', message: String(err?.message || err) });
        }
        return undefined;
      }
      return res.json(404, { error: 'no such emulator route', method, path: url.pathname });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', resolve);
  });

  hub.close = () => new Promise((resolve) => server.close(() => resolve()));
  hub.modules = modules;
  return hub;
}

// ── Pages ────────────────────────────────────────────────────────────────────

function shell(title, body, accent) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/_ui/app.css">
${accent ? `<style>:root{--accent:${escapeHtml(accent)}}</style>` : ''}
</head>
<body>
${body}
</body>
</html>`;
}

function launcherPage(modules, hub) {
  const tiles = modules.map((m) => `
    <a class="tile" href="/app/${m.id}" data-channel="${m.id}" style="--accent:${escapeHtml(m.accent || '#64748b')}">
      <span class="tile-dot"></span>
      <span class="tile-name">${escapeHtml(m.label)}</span>
      <span class="tile-count" data-count="${m.id}" aria-label="waiting">0</span>
    </a>`).join('');
  return shell('Channel emulators', `
<main class="phone" data-view="launcher">
  <header class="bar"><h1>Channel emulators</h1><p class="sub">Local stand ins for every approval channel. DashClaw at ${escapeHtml(hub.dashclawUrl)}</p></header>
  <section class="tiles">${tiles}</section>
  <p class="note">Nothing here talks to the real Slack, Teams, Twilio or PagerDuty. A tap sends DashClaw the same signed callback the real provider would.</p>
</main>
<script src="/_ui/app.js"></script>`);
}

function channelPage(mod, hub) {
  const composer = mod.composer
    ? `<form class="composer" id="composer" autocomplete="off">
         <input id="composer-input" name="text" aria-label="${escapeHtml(mod.composer.label || 'Reply')}" placeholder="${escapeHtml(mod.composer.placeholder || 'Reply')}" enterkeyhint="send">
         <button type="submit" aria-label="Send">Send</button>
       </form>` : '';
  return shell(`${mod.label} (emulator)`, `
<main class="phone" data-view="channel" data-channel="${mod.id}">
  <header class="bar accent">
    <a class="back" href="/" aria-label="All channels">‹</a>
    <h1>${escapeHtml(mod.label)}</h1>
    <span class="badge">emulator</span>
  </header>
  <section class="thread" id="thread" aria-live="polite" aria-label="${escapeHtml(mod.label)} messages"></section>
  <p class="empty" id="empty">No approval requests yet.</p>
  <p class="toast" id="toast" role="status"></p>
  ${composer}
</main>
<script src="/_ui/app.js"></script>`, mod.accent);
}

/**
 * Message view model every channel module produces (see snapshot()):
 * {
 *   id, actionId, state: 'pending' | 'cleared' | 'info',
 *   from, title, lines: [], code, footer,
 *   buttons: [{ label, decision: 'allow' | 'deny', style: 'primary' | 'danger' | 'default', confirm? }],
 *   links: [{ label, href }],
 *   resolvedText, receivedAt, clearedAt
 * }
 */
const CLIENT_JS = `
(() => {
  const root = document.querySelector('main.phone');
  const view = root.dataset.view;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (text) => { const el = document.getElementById('toast'); if (!el) return; el.textContent = text; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 3500); };

  async function act(payload) {
    const res = await fetch('/_control/act', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) toast(data.error || 'That did not go through');
    else if (data.result && data.result.reply) toast(data.result.reply);
    return data;
  }

  if (view === 'launcher') {
    const tick = async () => {
      try {
        const all = await (await fetch('/_control/state')).json();
        for (const [id, ch] of Object.entries(all)) {
          const el = document.querySelector('[data-count="' + id + '"]');
          if (!el) continue;
          const waiting = (ch.messages || []).filter((m) => m.state === 'pending').length;
          el.textContent = String(waiting);
          el.classList.toggle('hot', waiting > 0);
        }
      } catch {}
    };
    tick(); setInterval(tick, 800);
    return;
  }

  const channel = root.dataset.channel;
  const thread = document.getElementById('thread');
  const empty = document.getElementById('empty');
  let lastKey = '';

  function render(messages) {
    const key = JSON.stringify(messages);
    if (key === lastKey) return;
    lastKey = key;
    empty.hidden = messages.length > 0;
    thread.innerHTML = messages.map((m) => {
      const buttons = (m.state === 'pending' ? (m.buttons || []) : []).map((b) =>
        '<button class="btn ' + esc(b.style || 'default') + '" data-decision="' + esc(b.decision) + '" data-message-id="' + esc(m.id) + '" data-action-id="' + esc(m.actionId || '') + '" aria-label="' + esc(b.label) + ' ' + esc(m.actionId || '') + '">' + esc(b.label) + '</button>').join('');
      const links = (m.links || []).map((l) =>
        '<a class="link" href="' + esc(l.href) + '" data-link-for="' + esc(m.actionId || '') + '" aria-label="' + esc(l.label) + ' ' + esc(m.actionId || '') + '">' + esc(l.label) + '</a>').join('');
      return '<article class="msg ' + esc(m.state) + '" data-message-id="' + esc(m.id) + '" data-action-id="' + esc(m.actionId || '') + '" data-state="' + esc(m.state) + '">'
        + '<div class="from">' + esc(m.from || 'DashClaw') + '</div>'
        + (m.title ? '<h2>' + esc(m.title) + '</h2>' : '')
        + (m.lines || []).map((l) => '<p>' + esc(l) + '</p>').join('')
        + (m.code ? '<pre>' + esc(m.code) + '</pre>' : '')
        + (m.state === 'cleared' && m.resolvedText ? '<p class="resolved">' + esc(m.resolvedText) + '</p>' : '')
        + (buttons ? '<div class="actions">' + buttons + '</div>' : '')
        + (links && m.state !== 'cleared' ? '<div class="links">' + links + '</div>' : '')
        + (m.footer ? '<div class="foot">' + esc(m.footer) + '</div>' : '')
        + '</article>';
    }).join('');
    thread.scrollTop = thread.scrollHeight;
  }

  thread.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-decision]');
    if (!button || button.disabled) return;
    button.disabled = true;
    await act({ channel, messageId: button.dataset.messageId, actionId: button.dataset.actionId, decision: button.dataset.decision });
    button.disabled = false;
    poll();
  });

  const composer = document.getElementById('composer');
  if (composer) {
    composer.addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = document.getElementById('composer-input');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      await act({ channel, text });
      poll();
    });
  }

  async function poll() {
    try {
      const state = await (await fetch('/_control/state?channel=' + encodeURIComponent(channel))).json();
      render(state.messages || []);
    } catch {}
  }
  poll(); setInterval(poll, 600);
})();
`;

const CLIENT_CSS = `
:root { --accent: #f97316; --bg: #0b0b0d; --panel: #16161a; --line: rgba(255,255,255,.1); --text: #f4f4f5; --dim: #a1a1aa; --ok: #22c55e; --bad: #ef4444; }
* { box-sizing: border-box; }
html, body { margin: 0; background: #000; color: var(--text); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-text-size-adjust: 100%; }
main.phone { max-width: 430px; min-height: 100svh; margin: 0 auto; background: var(--bg); display: flex; flex-direction: column; }
.bar { position: sticky; top: 0; z-index: 2; padding: calc(env(safe-area-inset-top, 0px) + 12px) 16px 12px; background: var(--panel); border-bottom: 1px solid var(--line); display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.bar.accent { border-bottom: 2px solid var(--accent); }
.bar h1 { margin: 0; font-size: 17px; font-weight: 600; flex: 1; }
.bar .sub { margin: 0; flex-basis: 100%; color: var(--dim); font-size: 12px; overflow-wrap: anywhere; }
.back { color: var(--text); text-decoration: none; font-size: 26px; line-height: 1; padding: 0 6px 4px 0; min-width: 32px; min-height: 32px; }
.badge { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--dim); border: 1px solid var(--line); border-radius: 999px; padding: 2px 8px; }
.tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; padding: 16px; }
.tile { display: flex; align-items: center; gap: 10px; min-height: 64px; padding: 12px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; color: var(--text); text-decoration: none; }
.tile-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); flex: none; }
.tile-name { flex: 1; font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.tile-count { min-width: 24px; text-align: center; font-variant-numeric: tabular-nums; color: var(--dim); border-radius: 999px; padding: 1px 7px; border: 1px solid var(--line); }
.tile-count.hot { color: #fff; background: var(--accent); border-color: transparent; }
.note { margin: 0; padding: 4px 16px 24px; color: var(--dim); font-size: 13px; }
.thread { flex: 1; padding: 14px 12px 8px; display: flex; flex-direction: column; gap: 12px; overflow-y: auto; }
.empty { margin: 0; padding: 24px 16px; color: var(--dim); text-align: center; }
.msg { background: var(--panel); border: 1px solid var(--line); border-left: 3px solid var(--accent); border-radius: 12px; padding: 12px; min-width: 0; }
.msg.cleared { border-left-color: var(--dim); opacity: .78; }
.msg .from { font-size: 12px; color: var(--dim); margin-bottom: 4px; }
.msg h2 { margin: 0 0 6px; font-size: 15px; }
.msg p { margin: 0 0 6px; overflow-wrap: anywhere; }
.msg pre { margin: 6px 0; padding: 8px; background: #000; border: 1px solid var(--line); border-radius: 8px; font: 12.5px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 180px; overflow: auto; }
.msg .resolved { color: var(--text); font-weight: 600; }
.msg .foot { margin-top: 6px; font: 11.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--dim); overflow-wrap: anywhere; }
.actions, .links { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
.btn, .link { flex: 1; min-height: 44px; display: inline-flex; align-items: center; justify-content: center; padding: 0 14px; border-radius: 10px; border: 1px solid var(--line); background: transparent; color: var(--text); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; }
.btn.primary { background: var(--ok); border-color: transparent; color: #04130a; }
.btn.danger { background: transparent; border-color: var(--bad); color: #fca5a5; }
.btn:disabled { opacity: .5; }
.composer { position: sticky; bottom: 0; display: flex; gap: 8px; padding: 10px 12px calc(env(safe-area-inset-bottom, 0px) + 10px); background: var(--panel); border-top: 1px solid var(--line); }
.composer input { flex: 1; min-height: 44px; min-width: 0; border-radius: 22px; border: 1px solid var(--line); background: #000; color: var(--text); padding: 0 14px; font: inherit; }
.composer button { min-height: 44px; padding: 0 16px; border-radius: 22px; border: 0; background: var(--accent); color: #fff; font: inherit; font-weight: 600; }
.toast { position: fixed; left: 50%; bottom: 84px; transform: translateX(-50%); max-width: 92vw; margin: 0; padding: 8px 14px; border-radius: 10px; background: #27272a; color: #fff; font-size: 13px; opacity: 0; pointer-events: none; transition: opacity .2s; }
.toast.show { opacity: 1; }
`;

// ── CLI ──────────────────────────────────────────────────────────────────────
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  createHub(args).then((hub) => {
    console.log(`[hub] channel emulators on ${hub.url} (DashClaw: ${hub.dashclawUrl}, org: ${hub.orgId})`);
    console.log(`[hub] channels: ${hub.modules.map((m) => m.id).join(', ') || 'none'}`);
    const stop = () => hub.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((err) => {
    console.error('[hub] failed to start:', err);
    process.exit(1);
  });
}
