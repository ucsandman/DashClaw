/*
 * DashClaw service worker — minimal PWA shell cache.
 *
 * Purpose:
 *  1. Make /approve installable on iOS (requires a service worker for Add to Home Screen).
 *  2. Fast-load the app shell on repeat visits.
 *  3. Show a friendly "offline" page instead of the browser default when the network is gone.
 *  4. Show a notification for each pending approval, answer it from the notification,
 *     and take it away once it is answered anywhere else (see "Approval notifications").
 *
 * It is intentionally NOT an offline approval queue. Approvals are governance-critical;
 * queuing decisions while offline would be dangerous. API requests always go to network,
 * never to cache.
 */

const CACHE_NAME = 'dashclaw-approve-v2';
const SHELL_URLS = [
  '/approve',
  '/favicon.svg',
  '/favicons/android-chrome-192x192.png',
  '/favicons/android-chrome-512x512.png',
  '/config/site.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => {
        // Ignore individual failures (e.g. in dev the /approve HTML may not be pre-rendered).
      }))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function isApiRequest(url) {
  return url.pathname.startsWith('/api/');
}

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Only handle GET — everything else (POST approvals, etc.) must hit the network.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (!isSameOrigin(url)) return;

  // API requests: always network, never cached. Approval data must be fresh.
  if (isApiRequest(url)) return;

  // A signed approval link is a credential. Never keep its URL in the cache.
  if (url.searchParams.has('link')) return;

  // Navigation requests: network-first, fall back to cached /approve shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // Cache a copy of navigation HTML so repeat visits are instant offline.
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          if (cached) return cached;
          const shell = await caches.match('/approve');
          if (shell) return shell;
          return new Response(
            '<!doctype html><meta charset="utf-8"><title>DashClaw — Offline</title>' +
              '<style>html,body{background:#0a0a0a;color:#fff;font:15px/1.5 system-ui,-apple-system,sans-serif;margin:0;padding:32px;min-height:100vh;box-sizing:border-box;display:flex;align-items:center;justify-content:center}div{max-width:320px;text-align:center}h1{font-size:16px;margin:0 0 8px}p{color:#a1a1aa;margin:0}</style>' +
              '<div><h1>You&rsquo;re offline</h1><p>Connect to approve actions.</p></div>',
            { headers: { 'Content-Type': 'text/html; charset=utf-8' }, status: 503 }
          );
        })
    );
    return;
  }

  // Static shell assets (JS/CSS/icons): stale-while-revalidate.
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});

/*
 * Approval notifications.
 *
 * A tap on Approve or Deny is one ordinary signed-in POST to /api/approvals/{id}.
 * It is attempted exactly once and never queued or retried. When it does not
 * land, the approval page opens so the person sees what is really true.
 */

const ACTION_ID_RE = /^act_[A-Za-z0-9_-]{1,80}$/;
const APPROVE_URL_RE = /^\/approve(\?focus=act_[A-Za-z0-9_-]{1,80})?$/;
const NOTIFICATION_ICON = '/favicons/android-chrome-192x192.png';
// Shorter than the time a browser lets a notification tap open a window.
const DECISION_TIMEOUT_MS = 8000;

function safeApproveUrl(url) {
  return typeof url === 'string' && APPROVE_URL_RE.test(url) ? url : '/approve';
}

function notificationTag(actionId) {
  return `dashclaw-approval-${actionId}`;
}

// Safari ends a subscription whose pushes do not show a notification. An iPad
// calls itself a Macintosh, so desktop Safari is included on purpose.
function mustShowEveryPush() {
  const ua = (self.navigator && self.navigator.userAgent) || '';
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua);
}

function isApproveClient(client) {
  try {
    const url = new URL(client.url);
    return isSameOrigin(url) && url.pathname === '/approve';
  } catch {
    return false;
  }
}

async function approveClients() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return all.filter(isApproveClient);
}

async function tellOpenPages() {
  for (const client of await approveClients()) {
    client.postMessage({ type: 'dashclaw-approvals-changed' });
  }
}

async function showApproval(message) {
  // A request this person may not answer from a notification, or an id this
  // worker would refuse to post, still gets a notification so it is not
  // missed. It just has no buttons that answer it.
  const answerable = message.answerable === true && ACTION_ID_RE.test(message.actionId);
  let actions = [{ action: 'review', title: 'Review' }];
  if (answerable) {
    actions = [
      // No one tap Approve on a lock screen for an action that cannot be
      // undone, or one the notification does not show in full.
      message.reviewFirst === false
        ? { action: 'approve', title: 'Approve' }
        : { action: 'review', title: 'Review' },
      { action: 'deny', title: 'Deny' },
    ];
  }
  await self.registration.showNotification(
    typeof message.title === 'string' && message.title ? message.title : 'DashClaw approval needed',
    {
      body: typeof message.body === 'string' ? message.body : '',
      tag: notificationTag(message.actionId),
      renotify: true,
      requireInteraction: true,
      icon: NOTIFICATION_ICON,
      badge: NOTIFICATION_ICON,
      data: { actionId: answerable ? message.actionId : null, url: safeApproveUrl(message.url) },
      actions,
    }
  );
}

async function clearApproval(message) {
  const tag = notificationTag(message.actionId);
  const open = await self.registration.getNotifications({ tag });
  if (mustShowEveryPush()) {
    // Where tags work this replaces the open request. Safari ignores them and
    // shows a second notification, so both are closed below if there was one.
    await self.registration.showNotification('DashClaw', {
      body: typeof message.text === 'string' ? message.text : 'This approval was answered.',
      tag,
      silent: true,
      icon: NOTIFICATION_ICON,
      data: { actionId: null, url: '/approve' },
    });
  }
  if (open.length === 0) return;
  for (const notification of open) notification.close();
  if (mustShowEveryPush()) {
    for (const notification of await self.registration.getNotifications({ tag })) notification.close();
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let message = null;
    try {
      message = event.data ? event.data.json() : null;
    } catch {
      return;
    }
    if (!message || typeof message.actionId !== 'string' || !message.actionId) return;
    if (message.type === 'approval') await showApproval(message);
    else if (message.type === 'resolved') await clearApproval(message);
    else return;
    await tellOpenPages();
  })().catch(() => {
    // Nothing more can be done from here. The page and other channels still work.
  }));
});

async function openApprovalPage(url) {
  const client = (await approveClients())[0];
  if (client) {
    try {
      const focused = await client.focus();
      await (focused || client).navigate(url);
      return;
    } catch {
      // This window cannot be steered (not controlled by this worker). Open a new one.
    }
  }
  await self.clients.openWindow(url);
}

async function sendDecision(actionId, decision) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DECISION_TIMEOUT_MS);
  try {
    const response = await fetch(`/api/approvals/${actionId}`, {
      method: 'POST',
      credentials: 'include',
      // A redirect to a sign-in page must not read as success.
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, via: 'push', reasoning: 'Answered from the phone notification' }),
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = safeApproveUrl(data.url);
  const decision = { approve: 'allow', deny: 'deny' }[event.action];
  event.waitUntil((async () => {
    if (decision && typeof data.actionId === 'string' && ACTION_ID_RE.test(data.actionId)) {
      if (await sendDecision(data.actionId, decision)) {
        await tellOpenPages();
        return;
      }
    }
    await openApprovalPage(url);
  })());
});

// The browser replaced this device's subscription. Register the new one so
// approvals keep arriving. Best effort: /approve shows "Turn on" if it fails.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    let subscription = event.newSubscription;
    if (!subscription) {
      const options = event.oldSubscription && event.oldSubscription.options;
      if (!options || !options.applicationServerKey) return;
      subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: options.applicationServerKey,
      });
    }
    await fetch('/api/push/subscriptions', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
  })().catch(() => {}));
});
