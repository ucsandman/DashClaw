import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PushControl from '../../app/approve/PushControl';

const KEY = Buffer.from([4, ...new Array(64).fill(7)]);
const PUBLIC_KEY = KEY.toString('base64url');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1';

let subscription: any;
let subscribed: number;
let getFails: boolean;
let calls: { method: string; body: any }[];
let pushManager: any;
let notification: any;

function makeSubscription(key: Uint8Array = KEY) {
  return {
    endpoint: 'https://fcm.googleapis.com/x',
    options: { applicationServerKey: Uint8Array.from(key).buffer },
    toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async () => { subscription = null; return true; }),
  };
}

function setNavigator(props: Record<string, unknown>) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(window.navigator, key, { value, configurable: true });
  }
}

beforeEach(() => {
  subscription = null;
  subscribed = 0;
  getFails = false;
  calls = [];
  pushManager = {
    getSubscription: vi.fn(async () => subscription),
    subscribe: vi.fn(async () => { subscription = makeSubscription(); return subscription; }),
  };
  const registration = { pushManager };
  setNavigator({
    userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140.0',
    serviceWorker: {
      getRegistration: vi.fn(async () => registration),
      register: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
    },
  });
  notification = { permission: 'default', requestPermission: vi.fn(async () => { notification.permission = 'granted'; return 'granted'; }) };
  vi.stubGlobal('Notification', notification);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, body: init.body ? JSON.parse(init.body) : null });
    if (method === 'GET' && getFails) return Response.json({ error: 'Push is unavailable.' }, { status: 500 });
    if (method === 'GET') return Response.json({ publicKey: PUBLIC_KEY, subscribed });
    return Response.json({ ok: true });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const key of ['userAgent', 'serviceWorker', 'standalone']) delete (window.navigator as any)[key];
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('PushControl', () => {
  it('renders nothing for someone who cannot subscribe', async () => {
    const { container } = render(<PushControl canSubscribe={false} />);
    await settle();
    expect(container.innerHTML).toBe('');
    expect(calls).toEqual([]);
  });

  it('renders nothing when the browser has no push support', async () => {
    vi.unstubAllGlobals();
    const { container } = render(<PushControl canSubscribe />);
    await settle();
    expect(container.innerHTML).toBe('');
  });

  it('turns on from one tap', async () => {
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    await screen.findByRole('button', { name: 'Notifications are on' });
    expect(notification.requestPermission).toHaveBeenCalledTimes(1);
    const options = pushManager.subscribe.mock.calls[0][0];
    expect(options.userVisibleOnly).toBe(true);
    expect(Buffer.from(options.applicationServerKey).equals(KEY)).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[1]!.body).toEqual({ subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' } } });
  });

  it('says what went wrong and stays off', async () => {
    getFails = true;
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Push is unavailable.');
    expect(screen.getByRole('button', { name: 'Turn on notifications' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('turns off only after a confirm tap', async () => {
    notification.permission = 'granted';
    const current = makeSubscription();
    subscription = current;
    subscribed = 1;
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications are on' }));
    expect(current.unsubscribe).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Turn off notifications' }));
    await screen.findByRole('button', { name: 'Turn on notifications' });
    expect(current.unsubscribe).toHaveBeenCalledTimes(1);
    expect(calls.at(-1)).toEqual({ method: 'DELETE', body: { endpoint: 'https://fcm.googleapis.com/x' } });
  });

  it('offers to turn on again when permission is granted but nothing is subscribed', async () => {
    notification.permission = 'granted';
    render(<PushControl canSubscribe />);
    expect(await screen.findByRole('button', { name: 'Turn on notifications' })).toBeTruthy();
  });

  it('replaces a subscription made with a different server key', async () => {
    notification.permission = 'granted';
    const stale = makeSubscription(Buffer.alloc(65, 1));
    subscription = stale;
    subscribed = 1;
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    await screen.findByRole('button', { name: 'Notifications are on' });
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
  });

  it('explains how to undo a block', async () => {
    notification.permission = 'denied';
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications are blocked' }));
    expect(screen.getByRole('dialog').textContent).toContain('site settings');
  });

  it('switches to the blocked state when the person refuses', async () => {
    notification.requestPermission = vi.fn(async () => 'denied');
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications are blocked' })).toBeTruthy());
    expect(calls).toEqual([]);
  });

  it('tells an iPhone in Safari to use the Home Screen, even with no push support there', async () => {
    vi.stubGlobal('PushManager', undefined);
    delete (window as any).PushManager;
    setNavigator({ userAgent: IPHONE });
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect(screen.getByRole('dialog').textContent).toContain('Add to Home Screen');
    expect(notification.requestPermission).not.toHaveBeenCalled();
  });

  it('subscribes normally on an iPhone once installed', async () => {
    setNavigator({ userAgent: IPHONE, standalone: true });
    render(<PushControl canSubscribe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect(await screen.findByRole('button', { name: 'Notifications are on' })).toBeTruthy();
  });
});
