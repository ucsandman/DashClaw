import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const { rt } = vi.hoisted(() => ({ rt: { cb: null } }));

vi.mock('next/link', () => ({ default: ({ href, children, ...props }) => <a href={href} {...props}>{children}</a> }));
vi.mock('@/components/PageLayout', () => ({ default: ({ children, actions }) => <main>{actions}{children}</main> }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));
// Holds only the newest listener: each test renders one component.
vi.mock('@/hooks/useRealtime', () => ({ useRealtime: (cb) => { rt.cb = cb; } }));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ isAdmin: true, settled: true, authenticated: true }) }));
vi.mock('@/components/ApprovalFloodBanner', () => ({ default: () => null }));
vi.mock('@/components/ApprovalPauseBanner', () => ({ default: () => null }));
vi.mock('@/components/ObserveModeBanner', () => ({ default: () => null }));

import ApprovalsPage from '@/approvals/page.jsx';
import NotificationCenter from '@/components/NotificationCenter';
import ApprovePage from '@/approve/page';
import { LIVE_REFRESH_GAP_MS } from '@/lib/useCoalescedRefresh';

// The per-address limit in middleware.shared.js: requests per path per minute.
const LIMIT = 100;
let calls;
let pendingStatus;
let visibility;

const count = (path) => calls.filter((u) => u.split('?')[0] === path).length;
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const send = (event) => act(async () => { rt.cb(event, {}); });
async function setVisibility(value) {
  visibility = value;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
}

// One minute of a busy fleet: 60 tool calls, each three events.
async function busyMinute() {
  for (let i = 0; i < 60; i++) {
    await send('guard.decision.created');
    await send('action.created');
    await send('action.updated');
    await advance(1000);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  pendingStatus = 200;
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  global.fetch = vi.fn(async (url) => {
    const u = String(url);
    calls.push(u);
    const ok = !u.includes('status=pending_approval') || pendingStatus === 200;
    return { ok, status: ok ? 200 : pendingStatus, json: async () => ({ actions: [], plans: [], policies: [], decisions: [] }) };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a busy fleet does not make the dashboard rate-limit itself', () => {
  it('/approvals plus the header bell stay under half the limit on every path', async () => {
    const page = render(<ApprovalsPage />);
    await advance(0);
    await busyMinute();
    const pageCalls = { actions: count('/api/actions'), plans: count('/api/plans') };
    page.unmount();

    calls = [];
    render(<NotificationCenter />);
    await advance(0);
    await busyMinute();

    // Not vacuous: both still refresh while the events arrive.
    expect(pageCalls.actions).toBeGreaterThan(10);
    expect(count('/api/actions')).toBeGreaterThan(5);
    // Half, so a second open window still fits.
    expect(pageCalls.actions + count('/api/actions')).toBeLessThanOrEqual(LIMIT / 2);
    expect(pageCalls.plans).toBeLessThanOrEqual(LIMIT / 2);
  });

  it('/approve stays under half the limit', async () => {
    render(<ApprovePage />);
    await advance(0);
    await busyMinute();
    expect(count('/api/actions')).toBeGreaterThan(5);
    expect(count('/api/actions')).toBeLessThanOrEqual(LIMIT / 2);
  });

  it('the first event after a quiet spell refreshes at once, and the last of a burst is never lost', async () => {
    render(<ApprovalsPage />);
    await advance(LIVE_REFRESH_GAP_MS);
    calls = [];
    await send('action.created');
    expect(calls.filter((u) => u.includes('status=pending_approval'))).toHaveLength(1);
    await send('action.updated');
    expect(calls.filter((u) => u.includes('status=pending_approval'))).toHaveLength(1);
    await advance(LIVE_REFRESH_GAP_MS);
    expect(calls.filter((u) => u.includes('status=pending_approval')).length).toBeGreaterThanOrEqual(2);
  });

  it('a background tab asks for nothing, then refreshes when it is looked at', async () => {
    render(<ApprovalsPage />);
    await advance(0);
    await setVisibility('hidden');
    calls = [];
    await busyMinute();
    expect(calls).toHaveLength(0);
    await setVisibility('visible');
    expect(count('/api/actions')).toBeGreaterThan(0);
  });
});

describe('the unavailable banner', () => {
  const banner = () => screen.queryByText('Approval queue unavailable');

  it('does not flash for one failed background read', async () => {
    render(<ApprovalsPage />);
    await advance(0);
    pendingStatus = 429;
    await advance(10000);
    expect(banner()).toBeNull();
    pendingStatus = 200;
    await advance(10000);
    expect(banner()).toBeNull();
  });

  it('shows once the queue has gone 30 seconds without a good read, and clears on the next one', async () => {
    // A good read takes longer than a refusal, so the poll at 30s sees an age just under 30s.
    const answer = global.fetch;
    global.fetch = vi.fn(async (url) => {
      if (pendingStatus === 200) await new Promise((resolve) => { setTimeout(resolve, 200); });
      return answer(url);
    });
    render(<ApprovalsPage />);
    await advance(1000);
    pendingStatus = 503;
    await advance(20000);
    expect(banner()).toBeNull();
    await advance(10000);
    expect(banner()).toBeTruthy();
    pendingStatus = 200;
    await advance(11000);
    expect(banner()).toBeNull();
  });
});
