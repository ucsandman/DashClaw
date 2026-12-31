import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { unsubscribe, sub } = vi.hoisted(() => ({ unsubscribe: vi.fn(async () => {}), sub: { handler: null } }));

vi.mock('@/lib/org', () => ({ getOrgId: () => 'org_a' }));
vi.mock('@/lib/events', () => ({
  EVENTS: { ACTION_CREATED: 'action.created' },
  getRealtimeBackendName: () => 'redis',
  getRealtimeHealth: async () => ({ status: 'healthy' }),
  replayOrgEvents: async () => [],
  subscribeOrgEvents: async (_org, handler) => { sub.handler = handler; return unsubscribe; },
}));

async function openStream(controller = new AbortController()) {
  vi.resetModules();
  const { GET } = await import('@/api/stream/route');
  const res = await GET(new Request('http://localhost/api/stream', { signal: controller.signal }));
  const reader = res.body.getReader();
  return { res, reader, controller };
}

describe('GET /api/stream releases its subscription', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('when a write to a closed tab fails before any abort arrives', async () => {
    const { reader } = await openStream();
    await reader.read();
    await reader.cancel();
    sub.handler({ event: 'action.created', payload: { action: { id: 'a' } }, cursor: '1-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('when the tab closed before the stream was ready', async () => {
    const controller = new AbortController();
    controller.abort();
    await openStream(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('once, when abort and the time limit both fire', async () => {
    const { controller, reader } = await openStream();
    void reader.read();
    controller.abort();
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('on Vercel, before the 300 second limit kills the request', async () => {
    vi.stubEnv('VERCEL', '1');
    const { reader } = await openStream();
    const drain = (async () => { while (!(await reader.read()).done); return 'closed'; })();
    await vi.advanceTimersByTimeAsync(270 * 1000);
    expect(unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25 * 1000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(await drain).toBe('closed');
  });

  it('elsewhere, keeps the 30 minute limit', async () => {
    vi.stubEnv('VERCEL', '');
    const { reader } = await openStream();
    void (async () => { while (!(await reader.read()).done); })();
    await vi.advanceTimersByTimeAsync(29 * 60 * 1000);
    expect(unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
