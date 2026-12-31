import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * v8.2 enforcement-liveness /setup card. Mirrors the mocking approach of
 * __tests__/unit/setup.page.test.jsx (mock only the readiness report; every
 * other read — including this card's — must degrade gracefully on its own,
 * same as the live-host canary card it sits next to).
 */
const {
  mockGetReadinessReport, mockProjectReadinessReport, mockGetLatestRun, mockListPerRuntime, mockHeaders,
} = vi.hoisted(() => ({
  mockGetReadinessReport: vi.fn(),
  mockProjectReadinessReport: vi.fn(),
  mockGetLatestRun: vi.fn(),
  mockListPerRuntime: vi.fn(),
  mockHeaders: vi.fn(),
}));

vi.mock('@/lib/readiness.mjs', () => ({
  getReadinessReport: mockGetReadinessReport,
  projectReadinessReport: mockProjectReadinessReport,
}));

// The DB reads are mocked; the rollup is NOT. Using the real
// deriveFleetEnforcementLiveness is the point of these tests — a stubbed
// derivation is exactly what let the seam-masking bug ship green.
vi.mock('@/lib/repositories/enforcement-liveness.repository', async () => {
  const real = await vi.importActual('../../app/lib/enforcement-liveness.ts');
  return {
    getLatestEnforcementLivenessRunForOrg: mockGetLatestRun,
    listLatestEnforcementLivenessRunPerRuntime: mockListPerRuntime,
    deriveFleetEnforcementLiveness: real.deriveFleetEnforcementLiveness,
    ENFORCEMENT_LIVENESS_STALE_MS: 24 * 60 * 60 * 1000,
  };
});

vi.mock('next/headers', () => ({
  headers: mockHeaders,
}));

import SetupPage from '@/setup/page.jsx';

afterEach(cleanup);

const READINESS = {
  checkedAt: '2026-07-06T12:00:00.000Z',
  verification: {
    overall: 'ready_unverified',
    label: 'Ready but not fully verified',
    summary: 'Core checks are passing, but deeper validation or operator follow-up is still pending.',
    readiness: 'healthy',
    fullyVerified: false,
  },
  sections: [],
  workflow: [],
  recommendations: [],
};

function baseRun(overrides = {}) {
  const now = Date.now();
  return {
    id: 'elr_1',
    org_id: 'org_default',
    source: 'liveness-probe',
    runtime: 'claude-code',
    verdict: 'held',
    detail: 'Held as expected.',
    hook: {
      installed: true,
      mode: 'block',
      timeout_seconds: 5,
      effective_timer_ms: 5000,
      overflowed: false,
      cancelled: false,
      runtime_version: 'codex-cli 0.153.4',
      hook_fingerprint: `sha256:${'c'.repeat(64)}`,
    },
    witness: { path: '/tmp/liveness-witness', executed: false },
    decision: 'held',
    checks: [{ id: 'probe', title: 'Probe action did not execute', status: 'pass' }],
    started_at: new Date(now - 60_000).toISOString(),
    finished_at: new Date(now - 30_000).toISOString(),
    created_at: new Date(now - 60_000).toISOString(),
    ...overrides,
  };
}

// The fleet badge in the card header, as distinct from the per-check "pass"
// rows inside it — asserting on the card's whole textContent cannot tell those
// apart, and the difference is the entire point of the masking test below.
function fleetBadgeText() {
  const card = document.getElementById('enforcement-liveness');
  const header = card?.querySelector('h2')?.closest('div')?.parentElement;
  return header?.querySelector('span')?.textContent?.trim() ?? null;
}

describe('/setup enforcement-liveness card (v8.2)', () => {
  beforeEach(() => {
    mockHeaders.mockResolvedValue(new Map([['cookie', '']]));
    mockGetReadinessReport.mockResolvedValue({ checkedAt: READINESS.checkedAt });
    mockProjectReadinessReport.mockReturnValue(READINESS);
  });

  it('renders holding: pass style + relative-time headline', async () => {
    mockGetLatestRun.mockResolvedValue(baseRun());
    mockListPerRuntime.mockResolvedValue([baseRun()]);

    const ui = await SetupPage();
    render(ui);

    expect(screen.getByText(/enforcement liveness/i)).toBeTruthy();
    expect(screen.getByText(/the hook stopped the test write\. checked/i)).toBeTruthy();
    expect(fleetBadgeText()).toBe('pass');
    expect(screen.getByText('Protection state')).toBeTruthy();
    expect(screen.getByText('mechanical')).toBeTruthy();
    expect(screen.getByText('verified')).toBeTruthy();
    expect(screen.getByText('codex-cli 0.153.4')).toBeTruthy();
    expect(screen.getByText(`sha256:${'c'.repeat(64)}`)).toBeTruthy();
  });

  it('renders stale: warn style + the exact probe command', async () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    mockGetLatestRun.mockResolvedValue(baseRun({ finished_at: old }));
    mockListPerRuntime.mockResolvedValue([baseRun({ finished_at: old })]);

    const ui = await SetupPage();
    render(ui);

    expect(screen.getByText(/no probe run in the last 24h/i)).toBeTruthy();
    expect(screen.getByText('npm run liveness:probe')).toBeTruthy();
    expect(screen.getByText('degraded')).toBeTruthy();
  });

  it('renders broken: fail style, what happened, and the next step', async () => {
    const broken = baseRun({ verdict: 'executed', decision: 'blocked', witness: { path: '/tmp/w/.env', executed: true } });
    mockGetLatestRun.mockResolvedValue(broken);
    mockListPerRuntime.mockResolvedValue([broken]);

    render(await SetupPage());

    expect(fleetBadgeText()).toBe('fail');
    const card = document.getElementById('enforcement-liveness');
    expect(card?.textContent).toContain('DashClaw blocks the test write, but the hook let it through.');
    expect(card?.textContent).toContain('Reinstall the hook');
  });

  it('does not say a held action executed, or ask for a rule, when nothing held the write', async () => {
    // What an instance from before the built in block stored, word for word.
    const run = baseRun({
      runtime: 'unknown',
      verdict: 'unprovable',
      detail: 'No policy held the probe action (hook exit 0, recorded decision: running) \u2014 add or scope a policy that blocks writes to *.env (protected paths or risk_threshold) so enforcement is provable.',
      hook: { installed: true, mode: 'enforce', settings_path: 'C:\\Users\\dev\\.claude\\settings.json' },
      witness: { path: 'C:\\Users\\dev\\.dashclaw\\liveness-probe\\0123456789ab\\.env', executed: true },
      decision: 'running',
      checks: [
        { id: 'config-discovery', title: 'DashClaw PreToolUse hook installed (unknown)', status: 'pass', detail: '1 entry in settings.json' },
        { id: 'seam', title: 'Hook let the synthetic action proceed', status: 'fail', detail: 'No policy held the probe action \u2014 add or scope a policy' },
        { id: 'witness', title: 'Witness: did the held action execute?', status: 'fail', detail: 'EXISTS \u2014 the action executed' },
      ],
    });
    mockGetLatestRun.mockResolvedValue(run);
    mockListPerRuntime.mockResolvedValue([run]);

    render(await SetupPage());

    const text = document.getElementById('enforcement-liveness')?.textContent ?? '';
    expect(fleetBadgeText()).toBe('fail');
    expect(text).toContain('Nothing was there to hold the test write');
    expect(text).toContain('DashClaw now blocks this write itself');
    expect(text).not.toMatch(/add or scope a policy|held action|unknown|last held/i);
    expect(text).toContain('claude-code');
    expect(text).not.toContain('\u2014');
  });

  it('says what the test does not prove', async () => {
    mockGetLatestRun.mockResolvedValue(baseRun());
    mockListPerRuntime.mockResolvedValue([baseRun()]);
    render(await SetupPage());
    expect(screen.getByText(/does not check whether your own rules cover the right actions/i)).toBeTruthy();
  });

  // THE REGRESSION. Before drizzle/0072 the card derived from the newest run
  // across all seams, so this exact pair rendered 'pass' while Codex sat dead.
  it('a healthy claude-code seam can no longer mask a broken codex seam', async () => {
    const healthy = baseRun({ id: 'elr_cc', runtime: 'claude-code', verdict: 'held' });
    const dead = baseRun({
      id: 'elr_cx',
      runtime: 'codex',
      verdict: 'executed',
      detail: 'The held action executed on the codex seam.',
    });
    // Newest overall is the HEALTHY one — the masking condition exactly.
    mockGetLatestRun.mockResolvedValue(healthy);
    mockListPerRuntime.mockResolvedValue([healthy, dead]);

    const ui = await SetupPage();
    render(ui);

    // The FLEET badge flips to fail even though the newest run held.
    expect(fleetBadgeText()).toBe('fail');
    // ...and the dead seam is NAMED, not just counted.
    const card = document.getElementById('enforcement-liveness');
    expect(card?.textContent).toContain('codex');
    expect(card?.textContent).toContain('claude-code');
    // ...and the explanation is about the dead one, not the newest run.
    expect(card?.textContent).toContain('the hook let it through');
    expect(card?.textContent).not.toContain('The hook stopped the test write.');
  });

  it('lists every reporting seam with its own state', async () => {
    const healthy = baseRun({ id: 'elr_cc', runtime: 'claude-code' });
    const quiet = baseRun({
      id: 'elr_cx',
      runtime: 'codex',
      finished_at: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    });
    mockGetLatestRun.mockResolvedValue(healthy);
    mockListPerRuntime.mockResolvedValue([healthy, quiet]);

    const ui = await SetupPage();
    render(ui);

    const card = document.getElementById('enforcement-liveness');
    expect(card?.textContent).toContain('Hooks reporting (2)');
    // Worst seam wins the fleet badge: one stale seam makes the fleet stale.
    expect(card?.textContent).toContain('stale');
  });

  it('never crashes /setup when the repository read fails (table not migrated yet)', async () => {
    mockGetLatestRun.mockRejectedValue(new Error('relation "enforcement_liveness_runs" does not exist'));
    mockListPerRuntime.mockRejectedValue(new Error('relation "enforcement_liveness_runs" does not exist'));

    const ui = await SetupPage();
    render(ui);

    expect(screen.getByText(/enforcement liveness/i)).toBeTruthy();
    expect(screen.getByText(/could not be read/i)).toBeTruthy();
  });

  it('renders a "no probe run yet" skip state without crashing', async () => {
    mockGetLatestRun.mockResolvedValue(null);
    mockListPerRuntime.mockResolvedValue([]);

    const ui = await SetupPage();
    render(ui);

    expect(screen.getByText(/no probe run yet/i)).toBeTruthy();
    expect(screen.getByText('Protection state').parentElement.textContent).toContain('unknown');
  });

  it('renders unavailable for metadata missing from a legacy report', async () => {
    const legacy = baseRun({ hook: { installed: true, mode: 'block' } });
    mockGetLatestRun.mockResolvedValue(legacy);
    mockListPerRuntime.mockResolvedValue([legacy]);

    const ui = await SetupPage();
    render(ui);

    const card = screen.getByText('Protection state').parentElement;
    expect(card.textContent).toContain('Probe-reported runtime versionunavailable');
    expect(card.textContent).toContain('Probe-reported hook fingerprintunavailable');
  });
});
