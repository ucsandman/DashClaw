/** GET /api/hosted/funnel — hosted-mode gate + aggregate passthrough (v4.6). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockIsHostedMode, mockGetTrialFunnel } = vi.hoisted(() => ({
  mockIsHostedMode: vi.fn(),
  mockGetTrialFunnel: vi.fn(),
}));
vi.mock('@/lib/hosted/flag', () => ({ isHostedMode: mockIsHostedMode }));
vi.mock('@/lib/repositories/hosted-workspace.repository', () => ({ getTrialFunnel: mockGetTrialFunnel }));
vi.mock('@/lib/db', () => ({ getSql: () => ({}) }));

import { GET } from '../../app/api/hosted/funnel/route';

beforeEach(() => vi.clearAllMocks());

describe('GET /api/hosted/funnel', () => {
  it('404s when hosted mode is off', async () => {
    mockIsHostedMode.mockReturnValue(false);
    const res = await GET();
    expect(res.status).toBe(404);
    expect(mockGetTrialFunnel).not.toHaveBeenCalled();
  });

  it('returns the aggregate funnel when hosted mode is on', async () => {
    mockIsHostedMode.mockReturnValue(true);
    mockGetTrialFunnel.mockResolvedValue({
      computedAt: 'x',
      funnel: { minted: 0, keyUsed: 0, firstAction: 0, retainedWeek1: 0, week1Eligible: 0, week1Pending: 0 },
      medianHoursToFirstAction: null,
      cohorts: [],
      source: { live: 0, archived: 0, truthfulSince: null },
    });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hosted).toBe(true);
    expect(body.funnel.minted).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/org_/);
  });
});

// The 60 s memo is module state, so these run against a freshly imported route.
describe('GET /api/hosted/funnel: exit answers and the weekly source split', () => {
  it('serves exit reason counts and the per week source split exactly as the repository computed them', async () => {
    vi.resetModules();
    const { GET: freshGET } = await import('../../app/api/hosted/funnel/route');
    mockIsHostedMode.mockReturnValue(true);
    mockGetTrialFunnel.mockResolvedValue({
      computedAt: 'x',
      funnel: { minted: 3, keyUsed: 1, firstAction: 1, retainedWeek1: 0, week1Eligible: 0, week1Pending: 3 },
      medianHoursToFirstAction: null,
      annotations: {
        returned: 0, returnedNeverConnected: 0, medianHoursToFirstKeyUse: null,
        firstActionVia: { browser: 0, agent: 1 }, graduated: 0,
        bySource: [{ source: 'reddit', minted: 2, firstAction: 1 }, { source: 'drill', minted: 1, firstAction: 0 }],
        exitReasons: [{ reason: 'too_noisy', count: 2 }, { reason: 'other', count: 1 }],
      },
      cohorts: [{
        weekStart: '2026-12-28', minted: 3, keyUsed: 1, firstAction: 1, retainedWeek1: 0, week1Eligible: 0,
        bySource: [{ source: 'reddit', minted: 2 }, { source: 'drill', minted: 1 }],
      }],
      source: { live: 3, archived: 0, truthfulSince: null },
    });
    const res = await freshGET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.annotations.exitReasons).toEqual([{ reason: 'too_noisy', count: 2 }, { reason: 'other', count: 1 }]);
    expect(body.cohorts[0].bySource).toEqual([{ source: 'reddit', minted: 2 }, { source: 'drill', minted: 1 }]);
    // Counts only: every exit entry is exactly a reason code and a number.
    for (const entry of body.annotations.exitReasons) {
      expect(Object.keys(entry)).toEqual(['reason', 'count']);
      expect(typeof entry.count).toBe('number');
    }
    expect(JSON.stringify(body)).not.toMatch(/comment/i);
  });
});
