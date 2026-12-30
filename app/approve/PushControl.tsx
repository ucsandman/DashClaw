'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellOff, BellRing, Loader2, X } from 'lucide-react';

/**
 * Header control on /approve: turns phone notifications on and off for this
 * device. Every pending approval then arrives as a push (see public/sw.js).
 */

type PushState = 'hidden' | 'needs-install' | 'off' | 'on' | 'denied';
type Panel = 'install' | 'denied' | 'confirm-off' | null;

const API = '/api/push/subscriptions';

const COPY = {
  install:
    'On iPhone, notifications work once DashClaw is on your Home Screen: tap Share, then Add to Home Screen, then open DashClaw from the new icon and turn notifications on.',
  denied:
    'Notifications are blocked for this site. Open the site settings in your browser, set Notifications to Allow, then reload this page.',
  confirmOff: 'Stop sending approvals to this device?',
};

function isIos(): boolean {
  const ua = navigator.userAgent;
  // An iPad asks for desktop pages and calls itself a Macintosh with a touch screen.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function isInstalled(): boolean {
  return (navigator as { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches === true;
}

function isSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** False only when the browser says it subscribed with a different server key. */
function usesKey(subscription: PushSubscription, publicKey: string): boolean {
  const current = subscription.options?.applicationServerKey;
  if (!current) return true;
  const have = new Uint8Array(current);
  const want = keyBytes(publicKey);
  return have.length === want.length && have.every((byte, i) => byte === want[i]);
}

async function callApi(method: 'GET' | 'POST' | 'DELETE', body?: unknown): Promise<any> {
  const res = await fetch(API, body === undefined ? { method } : {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'The server did not accept the change.');
  return data;
}

async function readState(): Promise<PushState> {
  // Checked first: Safari has no push support at all until the app is installed.
  if (isIos() && !isInstalled()) return 'needs-install';
  if (!isSupported()) return 'hidden';
  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission !== 'granted') return 'off';
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return 'off';
  try {
    const { publicKey, subscribed } = await callApi('GET');
    return subscribed > 0 && usesKey(subscription, publicKey) ? 'on' : 'off';
  } catch {
    // Offline: the subscription on this device is the best evidence there is.
    return 'on';
  }
}

export default function PushControl({ canSubscribe }: { canSubscribe: boolean }) {
  const [state, setState] = useState<PushState>('hidden');
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!canSubscribe) return;
    let live = true;
    readState()
      .then((next) => { if (live) setState(next); })
      .catch(() => { if (live) setState('off'); });
    return () => { live = false; };
  }, [canSubscribe]);

  const closePanel = useCallback(() => {
    setPanel(null);
    setError(null);
    buttonRef.current?.focus();
  }, []);

  const open = panel !== null || error !== null;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePanel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, closePanel]);

  const turnOn = async () => {
    setBusy(true);
    setError(null);
    try {
      // First, while the tap still counts as a user gesture.
      const permission = await Notification.requestPermission();
      if (permission === 'denied') {
        setState('denied');
        setPanel('denied');
        return;
      }
      if (permission !== 'granted') return;
      const { publicKey } = await callApi('GET');
      await navigator.serviceWorker.register('/sw.js');
      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && !usesKey(subscription, publicKey)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(publicKey),
      });
      await callApi('POST', { subscription: subscription.toJSON() });
      setState('on');
    } catch (err) {
      setError(`Notifications could not be turned on. ${(err as Error)?.message || 'Try again.'}`);
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    setError(null);
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await subscription.unsubscribe();
        // If this call is lost, the push service reports the subscription gone
        // on the next approval and the server removes it then.
        await callApi('DELETE', { endpoint: subscription.endpoint })
          .catch((err) => console.warn('[push] server still lists this device:', err?.message));
      }
      setState('off');
      setPanel(null);
    } catch (err) {
      setError(`Notifications could not be turned off. ${(err as Error)?.message || 'Try again.'}`);
    } finally {
      setBusy(false);
    }
  };

  if (!canSubscribe || state === 'hidden') return null;

  const view = {
    'needs-install': { label: 'Turn on notifications', Icon: Bell, tone: 'text-secondary', onClick: () => setPanel('install') },
    off: { label: 'Turn on notifications', Icon: Bell, tone: 'text-secondary', onClick: turnOn },
    on: { label: 'Notifications are on', Icon: BellRing, tone: 'text-success', onClick: () => setPanel('confirm-off') },
    denied: { label: 'Notifications are blocked', Icon: BellOff, tone: 'text-tertiary', onClick: () => setPanel('denied') },
  }[state];
  const { Icon } = view;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={view.onClick}
        disabled={busy}
        aria-label={view.label}
        title={view.label}
        className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors hover:text-white disabled:cursor-wait disabled:opacity-50 ${view.tone}`}
      >
        {busy
          ? <Loader2 size={18} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
          : <Icon size={18} fill={state === 'on' ? 'currentColor' : 'none'} aria-hidden="true" />}
        {(state === 'off' || state === 'needs-install') && <span aria-hidden="true">Turn on</span>}
      </button>

      {/* Hangs below the fixed page header, which is its positioned ancestor. */}
      {open && (
        <div
          role="dialog"
          aria-label="Notifications"
          className="absolute inset-x-4 top-full mt-2 rounded-xl border border-border-hover bg-surface-elevated p-4 text-sm text-secondary"
        >
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              {panel === 'install' && <p>{COPY.install}</p>}
              {panel === 'denied' && <p>{COPY.denied}</p>}
              {panel === 'confirm-off' && <p>{COPY.confirmOff}</p>}
              {error && <p role="alert" className="text-error">{error}</p>}
            </div>
            <button
              type="button"
              onClick={closePanel}
              aria-label="Close"
              className="-mr-2 -mt-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-tertiary transition-colors hover:text-white"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          {panel === 'confirm-off' && (
            <button
              type="button"
              onClick={turnOff}
              disabled={busy}
              className="mt-3 min-h-[44px] w-full rounded-lg border border-border px-3 text-sm font-semibold text-white transition-colors hover:border-border-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              Turn off notifications
            </button>
          )}
        </div>
      )}
    </>
  );
}
