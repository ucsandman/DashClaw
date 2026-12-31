import { getOrgId } from '../../lib/org';
import {
  EVENTS,
  getRealtimeBackendName,
  getRealtimeHealth,
  replayOrgEvents,
  subscribeOrgEvents,
} from '../../lib/events';

export const dynamic = 'force-dynamic';

// SECURITY: server-side max connection duration to prevent resource exhaustion.
// Vercel kills a request after 300 seconds, and a killed request cannot release
// its subscription, so close first. The dashboard reconnects with the id of the
// last event it saw and gets the ones in between (app/hooks/useRealtime.ts).
const MAX_SSE_DURATION_MS = process.env.VERCEL ? 285 * 1000 : 30 * 60 * 1000;

type Envelope = {
  event?: string;
  payload?: Record<string, unknown> | null;
  cursor?: string | null;
  id?: string | null;
};

export async function GET(request: Request) {
  try {
    const orgId = getOrgId(request);
    const realtimeHealth = await getRealtimeHealth();
    if (realtimeHealth.status === 'unhealthy') {
      return new Response('Realtime backend unavailable', { status: 503 });
    }
    const lastEventId =
      request.headers.get('last-event-id') ||
      (request as { nextUrl?: { searchParams?: URLSearchParams } }).nextUrl?.searchParams?.get('lastEventId') ||
      null;

    // Create a TransformStream for the SSE response
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const encoder = new TextEncoder();
    let isClosed = false;

    // Helper to send SSE messages
    const send = async (event: string, data: unknown, id: string | null = null) => {
      if (isClosed) return;
      const message = `${id ? `id: ${id}
` : ''}event: ${event}
data: ${JSON.stringify(data)}

`;
      try {
        await writer.write(encoder.encode(message));
      } catch {
        // The tab is gone. This can be noticed before the abort arrives.
        cleanup();
      }
    };

    const MAX_SEEN = 10000;
    const seen = new Set<string>();
    let bufferingLiveEvents = true;
    const liveQueue: Envelope[] = [];

    const toSseData = (envelope: Envelope) => {
      if (envelope.event === EVENTS.ACTION_CREATED || envelope.event === EVENTS.ACTION_UPDATED) {
        return envelope.payload?.action || null;
      }
      if (envelope.event === EVENTS.MESSAGE_CREATED) {
        return envelope.payload?.message || null;
      }
      if (envelope.event === EVENTS.POLICY_UPDATED) {
        return envelope.payload || null;
      }
      if (envelope.event === EVENTS.TASK_ASSIGNED || envelope.event === EVENTS.TASK_COMPLETED) {
        return envelope.payload || null;
      }
      if (envelope.event === EVENTS.DECISION_CREATED) {
        return envelope.payload?.decision || null;
      }
      if (envelope.event === EVENTS.GUARD_DECISION_CREATED) {
        return envelope.payload?.decision || null;
      }
      if (envelope.event === EVENTS.LOOP_CREATED || envelope.event === EVENTS.LOOP_UPDATED) {
        return envelope.payload?.loop || null;
      }
      if (envelope.event === EVENTS.GOAL_CREATED || envelope.event === EVENTS.GOAL_UPDATED) {
        return envelope.payload?.goal || null;
      }
      if (envelope.event === EVENTS.SIGNAL_DETECTED) {
        return envelope.payload?.signal || null;
      }
      if (envelope.event === EVENTS.TOKEN_USAGE) {
        return envelope.payload || null;
      }
      return envelope.payload || null;
    };

    const emitEnvelope = async (envelope: Envelope) => {
      if (!envelope || !envelope.event) return;
      const cursor = envelope.cursor || envelope.id || null;
      if (cursor && seen.has(cursor)) return;
      if (cursor) {
        if (seen.size >= MAX_SEEN) seen.clear();
        seen.add(cursor);
      }
      await send(envelope.event, toSseData(envelope), cursor);
    };

    const unsubscribe = await subscribeOrgEvents(orgId, (envelope: Envelope) => {
      if (bufferingLiveEvents) {
        liveQueue.push(envelope);
        return;
      }
      void emitEnvelope(envelope);
    });

    // IMPORTANT: run replay/flush asynchronously after the Response is returned.
    // Awaiting writer writes before returning can deadlock on stream backpressure.
    const startPump = async () => {
      let replayed = 0;
      let replayError = null;
      try {
        if (lastEventId) {
          const replay = await replayOrgEvents(orgId, { afterCursor: lastEventId, limit: 200 } as { afterCursor?: string; limit?: number });
          for (const envelope of replay) {
            await emitEnvelope(envelope);
            replayed += 1;
          }
        }
      } catch (err) {
        replayError = (err as Error)?.message || String(err);
      } finally {
        bufferingLiveEvents = false;
        for (const envelope of liveQueue) {
          await emitEnvelope(envelope);
        }
        liveQueue.length = 0;

        await send('connected', {
          status: 'ok',
          orgId,
          backend: getRealtimeBackendName(),
          realtimeStatus: realtimeHealth.status,
          replayed,
          lastEventId,
          replayError,
        });
      }
    };

    // Keepalive heartbeat — prevents proxies/load balancers from killing idle
    // connections. A NAMED event (not an SSE comment): EventSource clients can
    // observe it, which is what lets the Pulse widget grade feed freshness —
    // a quiet fleet and a dead pipe must not look identical
    // (docs/decisions/2026-08-09-widget-pulse.md §8).
    const HEARTBEAT_INTERVAL_MS = 15_000; // 15 seconds
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;

    // Clean up on close (when the request is aborted by client)
    const cleanup = () => {
      if (isClosed) return;
      isClosed = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (maxDurationTimer) clearTimeout(maxDurationTimer);
      void unsubscribe();
      writer.close().catch(() => { /* best-effort: peer already closed the stream */ });
    };

    heartbeatTimer = setInterval(async () => {
      if (isClosed) { if (heartbeatTimer) clearInterval(heartbeatTimer); return; }
      try {
        await writer.write(encoder.encode(`event: heartbeat\ndata: {"ts":${Date.now()}}\n\n`));
      } catch {
        cleanup();
      }
    }, HEARTBEAT_INTERVAL_MS);

    maxDurationTimer = setTimeout(cleanup, MAX_SSE_DURATION_MS);

    request.signal.addEventListener('abort', cleanup);
    // The tab may have closed while the subscription was being made.
    if (request.signal.aborted) cleanup();

    queueMicrotask(() => {
      void startPump();
    });

    return new Response(stream.readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      },
    });
  } catch (error) {
    console.error('SSE Error:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}
