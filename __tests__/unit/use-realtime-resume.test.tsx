import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ authenticated: true }) }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));

class FakeEventSource {
  static opened: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  handlers = new Map<string, (e: MessageEvent) => void>();
  constructor(public url: string) { FakeEventSource.opened.push(this); }
  addEventListener(name: string, fn: (e: MessageEvent) => void) { this.handlers.set(name, fn); }
  close() { this.closed = true; }
  emit(name: string, data: unknown, lastEventId = '') {
    this.handlers.get(name)?.({ data: JSON.stringify(data), lastEventId } as MessageEvent);
  }
}

const latest = () => FakeEventSource.opened.at(-1)!;

async function mount() {
  vi.resetModules();
  const { useRealtime } = await import('@/hooks/useRealtime');
  const events: Array<[string, unknown]> = [];
  const hook = renderHook(() => useRealtime((event, payload) => { events.push([event, payload]); }));
  return { events, hook };
}

const dropAndReconnect = () => act(() => {
  latest().onerror?.();
  vi.advanceTimersByTime(1500);
  latest().onopen?.();
});

describe('useRealtime after the server closes the stream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.opened = [];
    vi.stubGlobal('EventSource', FakeEventSource);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('asks for the events after the last one it saw', async () => {
    const { events } = await mount();
    expect(latest().url).toBe('/api/stream');
    act(() => latest().emit('action.created', { action_id: 'a1' }, '1767-0'));
    expect(events).toContainEqual(['action.created', { action_id: 'a1' }]);
    dropAndReconnect();
    expect(FakeEventSource.opened).toHaveLength(2);
    expect(latest().url).toBe('/api/stream?lastEventId=1767-0');
  });

  it('takes the newest id from a heartbeat, for events it does not listen for', async () => {
    await mount();
    act(() => {
      latest().emit('action.created', {}, '1767-0');
      latest().emit('heartbeat', { ts: 1 }, '1768-3');
    });
    dropAndReconnect();
    expect(latest().url).toBe('/api/stream?lastEventId=1768-3');
  });

  it('says that it reconnected, but not on the first connection', async () => {
    const { events } = await mount();
    act(() => latest().onopen?.());
    expect(events).toEqual([['sse.open', { reconnected: false }]]);
    dropAndReconnect();
    expect(events.at(-1)).toEqual(['sse.open', { reconnected: true }]);
    expect(latest().url).toBe('/api/stream'); // nothing seen, so nothing to resume from
  });

  it('starts fresh when the last listener has gone', async () => {
    const { hook } = await mount();
    act(() => latest().emit('action.created', {}, '1767-0'));
    const first = latest();
    hook.unmount();
    expect(first.closed).toBe(true);
    const { useRealtime } = await import('@/hooks/useRealtime');
    renderHook(() => useRealtime(() => {}));
    expect(latest()).not.toBe(first);
    expect(latest().url).toBe('/api/stream');
  });
});
