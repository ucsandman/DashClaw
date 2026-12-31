// Runs public/sw.js inside a fake ServiceWorkerGlobalScope.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const SOURCE = readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
const ORIGIN = 'https://dash.test';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1';

function boot({ ua = ANDROID, windows = [], fetchImpl = async () => new Response('{}', { status: 200 }) } = {}) {
  const listeners = {};
  let shown = [];
  const showNotification = vi.fn(async (title, options) => {
    if (options.tag) shown = shown.filter((n) => n.tag !== options.tag);
    const n = { title, ...options, close: vi.fn(() => { shown = shown.filter((x) => x !== n); }) };
    shown.push(n);
  });
  const clients = windows.map((url) => {
    const client = { url: ORIGIN + url, postMessage: vi.fn(), navigate: vi.fn(async () => client), focus: vi.fn(async () => client) };
    return client;
  });
  const fetch = vi.fn(fetchImpl);
  const self = {
    location: { origin: ORIGIN },
    navigator: { userAgent: ua },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: vi.fn(),
    registration: {
      showNotification,
      getNotifications: vi.fn(async ({ tag }) => shown.filter((n) => n.tag === tag)),
      pushManager: { subscribe: vi.fn(async () => ({ toJSON: () => ({ endpoint: 'new' }) })) },
    },
    clients: { matchAll: vi.fn(async () => clients), openWindow: vi.fn(async () => null), claim: vi.fn() },
  };
  new Function('self', 'caches', 'fetch', SOURCE)(self, {}, fetch);
  const fire = async (type, props) => {
    const work = [];
    listeners[type]({ ...props, waitUntil: (p) => work.push(p) });
    expect(work).toHaveLength(1);
    await Promise.all(work);
  };
  return {
    self, fetch, clients, showNotification, shown: () => shown, listeners, fire,
    push: (data) => fire('push', { data: data === undefined ? null : { json: () => (typeof data === 'string' ? JSON.parse(data) : data) } }),
    click: (action, data) => {
      const notification = { data, close: vi.fn() };
      return fire('notificationclick', { action, notification }).then(() => notification);
    },
  };
}

const approval = {
  type: 'approval', actionId: 'act_1', title: 'DashClaw approval needed', body: 'Deploys the site',
  reviewFirst: false, answerable: true, url: '/approve?focus=act_1',
};
const resolved = { type: 'resolved', actionId: 'act_1', text: 'Approved by slack:U1.', decision: 'allow' };
const data = { actionId: 'act_1', url: '/approve?focus=act_1' };

describe('push', () => {
  it('shows an approval with Approve and Deny', async () => {
    const sw = boot({ windows: ['/approve'] });
    await sw.push(approval);
    expect(sw.showNotification).toHaveBeenCalledWith('DashClaw approval needed', expect.objectContaining({
      body: 'Deploys the site', tag: 'dashclaw-approval-act_1', renotify: true, requireInteraction: true, data,
      actions: [{ action: 'approve', title: 'Approve' }, { action: 'deny', title: 'Deny' }],
    }));
    expect(sw.clients[0].postMessage).toHaveBeenCalledWith({ type: 'dashclaw-approvals-changed' });
  });

  it.each([[true], [undefined], [null], ['false'], [0]])('offers Review instead of Approve when reviewFirst is %j', async (reviewFirst) => {
    const sw = boot();
    await sw.push({ ...approval, reviewFirst });
    expect(sw.shown()[0].actions.map((a) => a.action)).toEqual(['review', 'deny']);
  });

  it.each([[false], [undefined], [null], ['true'], [1]])('offers only Review when answerable is %j, and keeps no id to answer with', async (answerable) => {
    for (const reviewFirst of [false, true]) {
      const sw = boot({ windows: ['/approve'] });
      await sw.push({ ...approval, answerable, reviewFirst });
      expect(sw.shown()[0]).toMatchObject({
        title: 'DashClaw approval needed',
        actions: [{ action: 'review', title: 'Review' }],
        data: { actionId: null, url: '/approve?focus=act_1' },
      });
      // Even an answer the phone reports by mistake is not sent.
      await sw.click('approve', sw.shown()[0].data);
      expect(sw.fetch).not.toHaveBeenCalled();
    }
  });

  it('shows the title it was sent, so a reminder reads as one', async () => {
    const sw = boot();
    await sw.push({ ...approval, title: 'DashClaw approval reminder' });
    expect(sw.shown()[0].title).toBe('DashClaw approval reminder');
  });

  it('shows an unusual action id without any button that answers it', async () => {
    const sw = boot();
    await sw.push({ ...approval, actionId: '../../evil', url: 'https://evil.test/approve' });
    expect(sw.shown()[0]).toMatchObject({
      data: { actionId: null, url: '/approve' }, actions: [{ action: 'review', title: 'Review' }],
    });
  });

  it('closes only the answered approval and tells open pages', async () => {
    const sw = boot({ windows: ['/approve?focus=act_1', '/approvals'] });
    await sw.push(approval);
    await sw.push({ ...approval, actionId: 'act_2' });
    sw.showNotification.mockClear();
    await sw.push(resolved);
    expect(sw.shown().map((n) => n.tag)).toEqual(['dashclaw-approval-act_2']);
    expect(sw.showNotification).not.toHaveBeenCalled();
    expect(sw.clients[0].postMessage).toHaveBeenCalledTimes(3);
    expect(sw.clients[1].postMessage).not.toHaveBeenCalled();
  });

  it('stays quiet on Android when nothing was open', async () => {
    const sw = boot();
    await sw.push(resolved);
    expect(sw.showNotification).not.toHaveBeenCalled();
  });

  it('on iPhone shows the outcome silently when nothing was open', async () => {
    const sw = boot({ ua: IPHONE });
    await sw.push(resolved);
    expect(sw.shown()).toHaveLength(1);
    expect(sw.shown()[0]).toMatchObject({ silent: true, tag: 'dashclaw-approval-act_1', body: 'Approved by slack:U1.' });
  });

  it('on iPhone shows something for every push but still clears an open request', async () => {
    const sw = boot({ ua: IPHONE });
    await sw.push(approval);
    await sw.push(resolved);
    expect(sw.showNotification).toHaveBeenCalledTimes(2);
    expect(sw.shown()).toEqual([]);
  });

  it.each([[undefined], ['{broken'], [null], [{ type: 'other', actionId: 'act_1' }], [{ type: 'approval' }], [{ ...approval, actionId: 7 }]])(
    'shows nothing for %j',
    async (payload) => {
      const sw = boot();
      await sw.push(payload);
      expect(sw.showNotification).not.toHaveBeenCalled();
    },
  );
});

describe('notificationclick', () => {
  it.each([['approve', 'allow'], ['deny', 'deny']])('%s posts one signed-in decision', async (action, decision) => {
    const sw = boot();
    const n = await sw.click(action, data);
    expect(n.close).toHaveBeenCalled();
    expect(sw.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = sw.fetch.mock.calls[0];
    expect(url).toBe('/api/approvals/act_1');
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(init.body)).toEqual({ decision, via: 'push', reasoning: 'Answered from the phone notification' });
    expect(sw.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it.each([
    ['signed out', async () => new Response('{}', { status: 401 })],
    ['already answered', async () => new Response('{}', { status: 409 })],
    ['expired', async () => new Response('{}', { status: 410 })],
    ['not answerable from a phone any more', async () => new Response('{"code":"REVIEW_REQUIRED"}', { status: 403 })],
    ['offline', async () => { throw new TypeError('Failed to fetch'); }],
  ])('opens the page and does not retry when %s', async (_name, fetchImpl) => {
    const sw = boot({ fetchImpl });
    await sw.click('approve', data);
    expect(sw.fetch).toHaveBeenCalledTimes(1);
    expect(sw.self.clients.openWindow).toHaveBeenCalledWith('/approve?focus=act_1');
  });

  it('gives up on a stalled request in time to open the page', async () => {
    vi.useFakeTimers();
    try {
      const sw = boot({
        fetchImpl: (_u, { signal }) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      });
      const done = sw.click('deny', data);
      await vi.advanceTimersByTimeAsync(8000);
      await done;
      expect(sw.fetch).toHaveBeenCalledTimes(1);
      expect(sw.self.clients.openWindow).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([['', 'body tap'], ['review', 'Review']])('action "%s" (%s) opens the page and decides nothing', async (action) => {
    const sw = boot();
    await sw.click(action, data);
    expect(sw.fetch).not.toHaveBeenCalled();
    expect(sw.self.clients.openWindow).toHaveBeenCalledWith('/approve?focus=act_1');
  });

  it('reuses an open approval window', async () => {
    const sw = boot({ windows: ['/approvals', '/approve'] });
    await sw.click('', data);
    expect(sw.clients[1].focus).toHaveBeenCalled();
    expect(sw.clients[1].navigate).toHaveBeenCalledWith('/approve?focus=act_1');
    expect(sw.clients[0].focus).not.toHaveBeenCalled();
    expect(sw.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window when the existing one cannot be steered', async () => {
    const sw = boot({ windows: ['/approve'] });
    sw.clients[0].navigate.mockRejectedValue(new TypeError('not controlled'));
    await sw.click('', data);
    expect(sw.self.clients.openWindow).toHaveBeenCalledWith('/approve?focus=act_1');
  });

  it.each([['act_1/../../settings'], ['act_'], ['approve'], [`act_${'a'.repeat(81)}`], [null], [{}]])(
    'never posts for action id %j',
    async (actionId) => {
      const sw = boot();
      await sw.click('approve', { ...data, actionId });
      expect(sw.fetch).not.toHaveBeenCalled();
    },
  );

  it.each([['https://evil.test/approve'], ['//evil.test/approve'], ['/approve/../settings'], ['/approvals'], ['/approve?link=x'], ['javascript:alert(1)'], [undefined]])(
    'never opens %s',
    async (url) => {
      const sw = boot();
      await sw.click('', { actionId: 'act_1', url });
      expect(sw.self.clients.openWindow).toHaveBeenCalledWith('/approve');
    },
  );
});

describe('pushsubscriptionchange', () => {
  it('subscribes again with the old key and registers it', async () => {
    const sw = boot();
    await sw.fire('pushsubscriptionchange', { oldSubscription: { options: { applicationServerKey: 'KEY' } } });
    expect(sw.self.registration.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: 'KEY' });
    expect(sw.fetch.mock.calls[0][0]).toBe('/api/push/subscriptions');
    expect(JSON.parse(sw.fetch.mock.calls[0][1].body)).toEqual({ subscription: { endpoint: 'new' } });
  });

  it('is harmless when nothing is known or the server is away', async () => {
    const sw = boot({ fetchImpl: async () => { throw new Error('offline'); } });
    await sw.fire('pushsubscriptionchange', {});
    await sw.fire('pushsubscriptionchange', { newSubscription: { toJSON: () => ({}) } });
  });
});

it('still never answers API requests from the cache', () => {
  const respondWith = vi.fn();
  boot().listeners.fetch({ request: { method: 'GET', url: `${ORIGIN}/api/approvals` }, respondWith });
  expect(respondWith).not.toHaveBeenCalled();
});
