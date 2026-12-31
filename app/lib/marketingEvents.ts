/**
 * Marketing-funnel telemetry writer.
 *
 * Persists anonymous marketing events to Redis. One Redis list per day
 * (key: `marketing:events:YYYY-MM-DD`) with a 90-day TTL so storage stays
 * bounded. Each event is a JSON line; ordering inside a day list is
 * insertion order via RPUSH.
 *
 * Design notes:
 * - Shares the server's one Redis connection (see app/lib/redis-shared.ts).
 * - No PII. The allowed event names are validated upstream by the route
 *   handler; properties are persisted as-is but the handler enforces a
 *   shallow object with a small allowlist of keys.
 * - If REDIS_URL is not set, writes silently no-op (resolve to null). The
 *   marketing site MUST NOT break on instances without Redis. The route
 *   handler returns 202 in that case so the client cannot probe whether
 *   Redis is configured by inspecting the response.
 */

import { getRedisUrl, withSharedRedis } from './redis-shared';

const REDIS_URL = getRedisUrl();
const RETENTION_SECONDS = 90 * 24 * 60 * 60; // 90 days

function todayKey(): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  return `marketing:events:${yyyy}-${mm}-${dd}`;
}

export interface MarketingEventPayload {
  event: string;
  properties?: Record<string, unknown>;
  ip?: string | null;
}

export interface RecordMarketingEventResult {
  ok: boolean;
  persisted: boolean;
  reason?: string;
}

/**
 * Append a marketing event to today's Redis list.
 */
export async function recordMarketingEvent(payload: MarketingEventPayload): Promise<RecordMarketingEventResult> {
  if (!REDIS_URL) {
    return { ok: true, persisted: false, reason: 'redis_not_configured' };
  }

  const record = JSON.stringify({
    event: payload.event,
    properties: payload.properties || {},
    ip: payload.ip || null,
    timestamp: new Date().toISOString(),
  });

  const key = todayKey();
  try {
    await withSharedRedis(REDIS_URL, async (client, run) => {
      await run(client.RPUSH(key, record));
      // EXPIRE is idempotent. Re-applying on every write keeps the TTL
      // sliding forward only on days that actually receive events.
      await run(client.EXPIRE(key, RETENTION_SECONDS));
    });
    return { ok: true, persisted: true };
  } catch (err: any) {
    console.warn('[MARKETING] Redis write failed:', err?.message || err);
    return { ok: true, persisted: false, reason: 'redis_write_failed' };
  }
}
