import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('@/hooks/useRealtime', () => ({ useRealtime: () => {} }));

import SystemStatusBar from '@/components/SystemStatusBar';
import GovernanceSignalsPanel from '@/components/GovernanceSignalsPanel';
import ApprovalPauseBanner from '@/components/ApprovalPauseBanner';
import ApprovalPausePanel from '@/policies/components/ApprovalPausePanel';

let visibility;
const look = async (state) => {
  visibility = state;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
};
const pass = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  global.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ signals: [], muted: [], pause: null, window_hours: [] }),
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('30 second pollers', () => {
  it.each([
    ['SystemStatusBar', SystemStatusBar],
    ['GovernanceSignalsPanel', GovernanceSignalsPanel],
    ['ApprovalPauseBanner', ApprovalPauseBanner],
    ['ApprovalPausePanel', ApprovalPausePanel],
  ])('%s asks for nothing in a hidden tab and catches up when it is looked at', async (_name, Surface) => {
    const view = render(<Surface />);
    await pass(0);
    expect(fetch).toHaveBeenCalledTimes(1);

    await pass(60_000);
    expect(fetch).toHaveBeenCalledTimes(3);

    await look('hidden');
    await pass(10 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(3);

    await look('visible');
    await pass(0);
    expect(fetch).toHaveBeenCalledTimes(4);

    view.unmount();
    await pass(60_000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
