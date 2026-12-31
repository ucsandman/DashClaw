'use client';

import { useEffect, useRef } from 'react';
import { useEffectiveRole } from './useEffectiveRole';
import { isDemoMode } from '../lib/isDemoMode';

type RealtimeCallback = (event: string, payload: any) => void;

// Shared EventSource per browser tab. Multiple components can subscribe without
// opening multiple /api/stream connections (which triggers backend listener warnings).
let sharedEs: EventSource | null = null;
let sharedReconnectTimer: ReturnType<typeof setTimeout> | null = null;
const subscribers = new Set<RealtimeCallback>();

function broadcast(event: string, payload: any) {
  for (const cb of subscribers) {
    try {
      cb(event, payload);
    } catch (e: any) {
      // Don't let a single subscriber break realtime for everyone.
      console.warn('[realtime] subscriber error:', e?.message || e);
    }
  }
}

// Every event name subscribers can receive, apart from the connection events below.
const DATA_EVENTS = [
  'action.created',
  'action.updated',
  'message.created',
  'policy.updated',
  'task.assigned',
  'task.completed',
  'decision.created',
  'guard.decision.created',
  'loop.created',
  'loop.updated',
  'goal.created',
  'goal.updated',
  'team_task.created',
  'team_task.event',
  'signal.detected',
  'token.usage',
] as const;

// The id of the newest event this tab has seen. The server closes a stream from
// time to time, and an event sent before the next one opens is replayed only to
// a client that names the last id it has.
let lastEventId = '';
// True after a drop, until the next stream opens.
let dropped = false;

function rememberEventId(e: Event) {
  const id = (e as MessageEvent).lastEventId;
  if (id) lastEventId = id;
}

function attachListeners(es: EventSource) {
  for (const name of DATA_EVENTS) {
    es.addEventListener(name, (e) => {
      rememberEventId(e);
      try {
        broadcast(name, JSON.parse((e as MessageEvent).data));
      } catch (err) {
        console.error('SSE Parse Error:', err);
      }
    });
  }

  // Server keepalive (named event, every 15s). Subscribers that grade feed
  // freshness (the Pulse widget) listen for it; everyone else ignores it.
  es.addEventListener('heartbeat', (e) => {
    rememberEventId(e); // also covers events this tab does not listen for
    broadcast('heartbeat', null);
  });
}

function ensureEventSource(): EventSource | null {
  if (typeof window === 'undefined') return null;
  if (sharedEs) return sharedEs;
  if (isDemoMode()) return null; // Demo is simulated; avoid SSE load/noise.

  // A new EventSource does not send Last-Event-ID, so the id goes in the address.
  const es = new EventSource(
    lastEventId ? `/api/stream?lastEventId=${encodeURIComponent(lastEventId)}` : '/api/stream',
  );
  sharedEs = es;

  es.onopen = () => {
    // Synthetic connection events so subscribers can track transport health
    // without owning the EventSource. Unknown event names are inert for
    // existing subscribers (they switch on names they know).
    // `reconnected` tells a page that events may have been missed, because the
    // replay is limited in time and number.
    const reconnected = dropped;
    dropped = false;
    broadcast('sse.open', { reconnected });
  };

  es.onerror = () => {
    try { es.close(); } catch {} // defensive: close() should never throw
    sharedEs = null;
    dropped = true;
    broadcast('sse.error', null);

    // Lightweight reconnect if there are still active subscribers.
    if (subscribers.size > 0 && !sharedReconnectTimer) {
      sharedReconnectTimer = setTimeout(() => {
        sharedReconnectTimer = null;
        ensureEventSource();
      }, 1500);
    }
  };

  attachListeners(es);
  return es;
}

function maybeCloseEventSource() {
  if (subscribers.size > 0) return;
  if (sharedReconnectTimer) {
    clearTimeout(sharedReconnectTimer);
    sharedReconnectTimer = null;
  }
  if (sharedEs) {
    try { sharedEs.close(); } catch {} // defensive: close() should never throw
    sharedEs = null;
  }
  // Nobody is listening, and the next page loads its own data when it opens.
  lastEventId = '';
  dropped = false;
}

export function useRealtime(onEvent: RealtimeCallback) {
  // BUG-03b: previously gated the SSE subscription on `session?.user?.id`
  // from useSession(), which always returned null for local-password admins
  // — they got no realtime updates on approvals, decisions, etc.
  // useEffectiveRole resolves both auth paths via /api/session/effective.
  const { authenticated } = useEffectiveRole();
  const onEventRef = useRef(onEvent);

  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    if (!authenticated) return;

    const handler: RealtimeCallback = (event, payload) => onEventRef.current?.(event, payload);
    subscribers.add(handler);
    ensureEventSource();

    return () => {
      subscribers.delete(handler);
      maybeCloseEventSource();
    };
  }, [authenticated]);
}
