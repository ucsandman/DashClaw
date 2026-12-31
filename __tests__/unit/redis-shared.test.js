import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A serverless instance that is paused keeps its sockets open, so every
// connection an instance holds while idle counts against the Redis client
// limit ("ERR max number of clients reached"). These tests pin the budget:
// one command connection per server for every feature, one subscriber for all
// live streams, both closed once idle and before the server may be paused.

const { state, mockCreateClient, heldOpen } = vi.hoisted(() => {
  const state = { clients: [], connect: null, subscribe: null };
  const heldOpen = [];
  const mockCreateClient = vi.fn((options) => {
    const client = {
      options,
      isOpen: false,
      channels: new Map(),
      on: vi.fn(),
      connect: vi.fn(async () => {
        client.isOpen = true;
        if (state.connect) await state.connect(client);
      }),
      sendCommand: vi.fn(async () => '1-1'),
      publish: vi.fn(async () => 1),
      ping: vi.fn(async () => 'PONG'),
      incr: vi.fn(async () => 1),
      pExpire: vi.fn(async () => true),
      RPUSH: vi.fn(async () => 1),
      EXPIRE: vi.fn(async () => 1),
      subscribe: vi.fn(async (channel, listener) => {
        if (state.subscribe) await state.subscribe(client);
        if (!client.channels.has(channel)) client.channels.set(channel, new Set());
        client.channels.get(channel).add(listener);
      }),
      unsubscribe: vi.fn(async (channel, listener) => {
        if (listener) client.channels.get(channel)?.delete(listener);
        else client.channels.delete(channel);
      }),
      quit: vi.fn(async () => { client.isOpen = false; }),
      disconnect: vi.fn(async () => { client.isOpen = false; }),
    };
    state.clients.push(client);
    return client;
  });
  return { state, mockCreateClient, heldOpen };
});

vi.mock('redis', () => ({ createClient: mockCreateClient }));
vi.mock('next/server', () => ({
  after: (task) => {
    if (typeof task === 'function') throw new Error('expected a promise');
    const entry = { settled: false };
    task.then(() => { entry.settled = true; });
    heldOpen.push(entry);
  },
}));

const open = () => state.clients.filter((c) => c.isOpen).length;

async function load() {
  vi.resetModules();
  const events = await import('@/lib/events.js');
  const limiter = await import('@/lib/org-rate-limit.js');
  const marketing = await import('@/lib/marketingEvents');
  return { ...events, ...limiter, ...marketing };
}

describe('Redis connection budget per server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.clients.length = 0;
    state.connect = null;
    state.subscribe = null;
    heldOpen.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    vi.stubEnv('REALTIME_BACKEND', 'redis');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('uses one connection for live updates, rate limits, health and marketing events', async () => {
    const m = await load();
    await Promise.all([
      m.checkOrgRateLimit('org_a'),
      m.publishOrgEvent('action.created', { orgId: 'org_a' }),
      m.getRealtimeHealth(),
      m.recordMarketingEvent({ event: 'page_view' }),
    ]);
    expect(mockCreateClient).toHaveBeenCalledTimes(1);
    expect(state.clients[0].publish).toHaveBeenCalledTimes(1);
    expect(state.clients[0].incr).toHaveBeenCalledTimes(1);
    expect(state.clients[0].RPUSH).toHaveBeenCalledTimes(1);
  });

  it('closes the connection once idle and opens a new one for the next request', async () => {
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    expect(open()).toBe(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(state.clients[0].quit).toHaveBeenCalledTimes(1);
    expect(open()).toBe(0);

    const again = await m.checkOrgRateLimit('org_a');
    expect(again.backend).toBe('redis');
    expect(mockCreateClient).toHaveBeenCalledTimes(2);
  });

  it('reuses the connection while requests keep coming', async () => {
    const m = await load();
    for (let i = 0; i < 10; i++) {
      await m.checkOrgRateLimit('org_a');
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(mockCreateClient).toHaveBeenCalledTimes(1);
    expect(state.clients[0].quit).not.toHaveBeenCalled();
  });

  it('never closes the connection under a command that is still running', async () => {
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    await vi.advanceTimersByTimeAsync(4500);
    let finish;
    state.clients[0].sendCommand.mockImplementationOnce(() => new Promise((r) => { finish = () => r('1-1'); }));
    const publishing = m.publishOrgEvent('action.created', { orgId: 'org_a' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(state.clients[0].quit).not.toHaveBeenCalled();
    finish();
    await publishing;
    expect(state.clients[0].publish).toHaveBeenCalledTimes(1);
  });

  it('keeps the server awake until the connection is closed', async () => {
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    expect(heldOpen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(heldOpen[0].settled).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(open()).toBe(0);
    expect(heldOpen[0].settled).toBe(true);
  });

  it('lets an older request finish as soon as a newer one takes over', async () => {
    // Otherwise steady traffic would hold the first request open until the
    // platform kills it with a timeout.
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    await vi.advanceTimersByTimeAsync(2000);
    await m.checkOrgRateLimit('org_a');
    await vi.advanceTimersByTimeAsync(0);
    expect(heldOpen.map((h) => h.settled)).toEqual([true, false]);
  });

  it('replaces a connection the server closed', async () => {
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    state.clients[0].isOpen = false;
    expect((await m.checkOrgRateLimit('org_a')).backend).toBe('redis');
    expect(mockCreateClient).toHaveBeenCalledTimes(2);
  });

  it('does not retry against a Redis that is full', async () => {
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    const { reconnectStrategy } = state.clients[0].options.socket;
    expect(reconnectStrategy(0, new Error('ERR max number of clients reached'))).toBe(false);
  });

  it('retries a dropped first connection a few times only', async () => {
    const strategies = [];
    state.connect = (client) => {
      const { reconnectStrategy } = client.options.socket;
      strategies.push([0, 1, 2, 3].map((n) => reconnectStrategy(n, new Error('Socket closed unexpectedly'))));
    };
    const m = await load();
    await m.checkOrgRateLimit('org_a');
    expect(strategies).toEqual([[0, 50, 100, false]]);
  });

  it('shares one subscriber between streams and closes it with the last one', async () => {
    const m = await load();
    const seenA = [];
    const seenB = [];
    const closeA = await m.subscribeOrgEvents('org_a', (e) => seenA.push(e.id));
    const closeB = await m.subscribeOrgEvents('org_a', (e) => seenB.push(e.id));
    const closeC = await m.subscribeOrgEvents('org_b', () => {});
    expect(mockCreateClient).toHaveBeenCalledTimes(1);

    const [client] = state.clients;
    const emit = (id) => client.channels.get('dashclaw:org:org_a:events').forEach((l) => l(JSON.stringify({ id })));
    emit('e1');
    await closeA();
    await closeA();
    emit('e2');
    expect(seenA).toEqual(['e1']);
    expect(seenB).toEqual(['e1', 'e2']);

    await closeB();
    expect(open()).toBe(1);
    await closeC();
    expect(open()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(heldOpen.every((h) => h.settled)).toBe(true);
  });

  it('a stream that fails to subscribe does not cut off the ones already open', async () => {
    const m = await load();
    const seen = [];
    const close = await m.subscribeOrgEvents('org_a', (e) => seen.push(e.id));
    state.subscribe = () => new Promise(() => {});
    const failing = m.subscribeOrgEvents('org_b', () => {});
    await vi.advanceTimersByTimeAsync(2500);
    await failing;
    state.subscribe = null;

    const [first] = state.clients;
    expect(first.isOpen).toBe(true);
    first.channels.get('dashclaw:org:org_a:events').forEach((l) => l(JSON.stringify({ id: 'still' })));
    expect(seen).toEqual(['still']);

    // New streams get a fresh connection, not the one that stalled.
    const closeNew = await m.subscribeOrgEvents('org_b', () => {});
    expect(mockCreateClient).toHaveBeenCalledTimes(2);
    await close();
    await closeNew();
    expect(open()).toBe(0);
  });
});
