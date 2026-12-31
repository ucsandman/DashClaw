// One Redis connection budget per server process.
//
// Redis plans cap the number of clients (30 on the free Redis Cloud plan), and
// a paused serverless instance keeps its sockets open: its own idle timers do
// not run while it is paused. Connections that are never closed therefore pile
// up across idle instances and old deployments until Redis answers
// "ERR max number of clients reached". So:
//
//  - every feature that sends commands shares ONE connection (withSharedRedis);
//  - every live stream shares ONE subscriber (subscribeSharedRedis);
//  - both are closed as soon as they are idle, and the server is asked to stay
//    awake (Next's after(), which is waitUntil on Vercel) until that is done.
//
// Node runtime only (node-redis is a TCP client): never import from middleware.

import { after } from 'next/server';
import { RedisCommandTimeout, withCommandTimeout, safeDisconnect } from './redis-command';

// A stalled endpoint or half-open socket must never pend an await unbounded
// (#222/#223): node-redis v4 has no command timeout, and its connect() has been
// seen to ignore connectTimeout in production.
export const REDIS_CONNECT_TIMEOUT_MS = 3000;
export const REDIS_COMMAND_TIMEOUT_MS = 2000;
export const REDIS_RETRY_COOLDOWN_MS = 30000;
// Long enough to be reused by a burst of requests, short enough that an idle
// server gives its slot back. 5 seconds is Vercel's own recommendation.
export const REDIS_IDLE_CLOSE_MS = 5000;

const SOCKET_CONNECT_TIMEOUT_MS = 2000;
// No new attempt starts later than this, so that the last one is over (see
// SOCKET_CONNECT_TIMEOUT_MS) when the overall connect bound expires.
const CONNECT_RETRY_WINDOW_MS = REDIS_CONNECT_TIMEOUT_MS - SOCKET_CONNECT_TIMEOUT_MS;
const CONNECT_MAX_RETRIES = 3;

// node-redis is imported lazily and stays untyped at this boundary.
type RedisClient = any;
type MessageListener = (message: string) => void;

/** Thrown without touching the network while a recent failure cools down. */
export class RedisCooldownError extends Error {
  constructor() {
    super('Redis in failure cooldown');
  }
}

export function getRedisUrl(): string {
  return process.env.REDIS_URL || process.env.REALTIME_REDIS_URL || '';
}

// Ask the platform to keep this server running until the returned function is
// called. Returns null outside a request, where there is nothing to extend.
function holdServerAwake(): (() => void) | null {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    after(held);
    return release;
  } catch {
    return null;
  }
}

function isFull(err: unknown): boolean {
  return /max number of clients/i.test(String((err as Error)?.message || ''));
}

async function connectClient(url: string, role: 'command' | 'subscriber'): Promise<RedisClient> {
  const { createClient } = await import('redis');
  const startedAt = Date.now();
  let connected = false;
  const client: RedisClient = createClient({
    url,
    socket: {
      connectTimeout: SOCKET_CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries: number, cause: Error) => {
        const delay = Math.min(retries * 50, 500);
        // A lost subscriber comes back by itself: streams are waiting on it.
        // A lost command connection does not; the next command opens one.
        if (connected) return role === 'subscriber' ? delay : false;
        // Retrying against a full Redis only adds to the crowd. Some servers
        // say so, others just close the socket, hence the low retry count.
        if (isFull(cause) || retries >= CONNECT_MAX_RETRIES) return false;
        return Date.now() - startedAt + delay < CONNECT_RETRY_WINDOW_MS ? delay : false;
      },
    },
  });
  // Without an error listener node-redis throws unhandled on disconnects.
  client.on('error', (err: any) => {
    console.error(`[REDIS] ${role} connection error:`, err?.message || err);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Redis connect exceeded ${REDIS_CONNECT_TIMEOUT_MS}ms`)),
          REDIS_CONNECT_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    safeDisconnect(client);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  connected = true;
  return client;
}

async function closeClient(client: RedisClient): Promise<void> {
  if (client.isOpen === false) return;
  try {
    await withCommandTimeout(client.quit(), REDIS_COMMAND_TIMEOUT_MS);
  } catch {
    safeDisconnect(client);
  }
}

// ---- Commands -------------------------------------------------------------

// The connect PROMISE is cached, not the raw client: a client handed out
// before connect() resolved queues commands that may never be answered.
let commandClient: Promise<RedisClient> | null = null;
let failedAt = 0;
let inUse = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let releaseIdleHold: (() => void) | null = null;

async function getCommandClient(url: string): Promise<RedisClient> {
  for (;;) {
    if (failedAt && Date.now() - failedAt < REDIS_RETRY_COOLDOWN_MS) throw new RedisCooldownError();
    if (!commandClient) {
      const connecting: Promise<RedisClient> = connectClient(url, 'command').catch((err) => {
        failedAt = Date.now();
        if (commandClient === connecting) commandClient = null;
        throw err;
      });
      commandClient = connecting;
    }
    const current = commandClient;
    const client = await current;
    if (client.isOpen !== false) return client;
    // The connection was lost since it was made. Make another.
    if (commandClient === current) commandClient = null;
  }
}

async function closeIdleCommandClient(): Promise<void> {
  idleTimer = null;
  const closing = commandClient;
  const release = releaseIdleHold;
  commandClient = null;
  releaseIdleHold = null;
  const client = await closing?.catch(() => null);
  if (client) await closeClient(client);
  release?.();
}

/**
 * Run commands on the server's shared connection. Rejects when Redis cannot be
 * reached; callers fall back to memory. Wrap each command in `run`, which
 * bounds it and drops the connection when it stalls.
 */
export async function withSharedRedis<T>(
  url: string,
  work: (client: RedisClient, run: <R>(command: Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
  // Both lines run before the first await, so also for callers that do not
  // wait for the result: the server cannot be paused halfway through.
  const hold = holdServerAwake();
  inUse += 1;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  try {
    const client = await getCommandClient(url);
    const current = commandClient;
    return await work(client, async (command) => {
      try {
        return await withCommandTimeout(command, REDIS_COMMAND_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof RedisCommandTimeout) {
          // Likely a half-open socket: the retry after the cooldown must build
          // a fresh connection instead of reusing the dead one.
          safeDisconnect(client);
          if (commandClient === current) commandClient = null;
          failedAt = Date.now();
        }
        throw err;
      }
    });
  } finally {
    inUse -= 1;
    if (hold) {
      // The newest request waits for the idle close and the older ones may
      // end. Under steady traffic none is held open until it times out.
      releaseIdleHold?.();
      releaseIdleHold = hold;
    }
    if (inUse === 0) {
      idleTimer = setTimeout(() => { void closeIdleCommandClient(); }, REDIS_IDLE_CLOSE_MS);
    }
  }
}

// ---- Live streams ---------------------------------------------------------

interface Subscriber {
  ready: Promise<RedisClient>;
  holders: number;
}

let subscriber: Subscriber | null = null;

/**
 * Listen on a channel over the server's shared subscriber. The returned
 * function stops listening, and closes the connection with the last listener.
 */
export async function subscribeSharedRedis(
  url: string,
  channel: string,
  listener: MessageListener,
): Promise<() => Promise<void>> {
  const hold = holdServerAwake();
  if (!subscriber) subscriber = { ready: connectClient(url, 'subscriber'), holders: 0 };
  const shared = subscriber;
  shared.holders += 1;

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    shared.holders -= 1;
    const last = shared.holders === 0;
    if (last && subscriber === shared) subscriber = null;
    try {
      const client = await shared.ready.catch(() => null);
      if (client && client.isOpen !== false) {
        await withCommandTimeout(client.unsubscribe(channel, listener), REDIS_COMMAND_TIMEOUT_MS)
          .catch((err: any) => {
            console.warn('[REDIS] unsubscribe failed during teardown:', err?.message || err);
          });
        if (last) await closeClient(client);
      }
    } finally {
      hold?.();
    }
  };

  try {
    const client = await shared.ready;
    await withCommandTimeout(client.subscribe(channel, listener), REDIS_COMMAND_TIMEOUT_MS);
  } catch (err) {
    // Give later streams a fresh connection. Streams already on this one keep
    // it, and the last of them closes it.
    if (subscriber === shared) subscriber = null;
    await release();
    throw err;
  }
  return release;
}

/** Test helper: forgets the connections and the cooldown. */
export function __resetSharedRedis(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  commandClient = null;
  releaseIdleHold = null;
  subscriber = null;
  failedAt = 0;
  inUse = 0;
}
