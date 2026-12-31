import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

/**
 * /policies "Needs your call" — spec §4.4 (short-list redesign).
 *
 * Four structural properties, none of which the old inbox had:
 *  1. The queue order removes friction first. A page that opens with "here is
 *     more enforcement you could add" is a page people close.
 *  2. An empty inbox renders nothing at all. An empty to-do list still reads
 *     as homework on day 0.
 *  3. A warn group can be ruled on retrospectively — Yes/No writes a labeled
 *     adjudication. This is the ONLY way a quiet posture ever earns the ten
 *     labels the calibration controller needs to get quieter.
 *  4. A misfire (one command shape held 3x in 24h by a Short List line) is
 *     capped by a shape-scoped exception on that one line — the mechanism that
 *     was structurally absent on 2026-08-16 (1,759 interruptions on git log).
 */

const fetchReview = vi.fn();
const postVerdict = vi.fn();
const fetchLoosening = vi.fn();
const fetchProposals = vi.fn();
const fetchTightening = vi.fn();
const fetchCalibration = vi.fn();

vi.mock('@/policies/lib/contractClient', () => ({
  fetchReview: (...a: unknown[]) => fetchReview(...a),
  postVerdict: (...a: unknown[]) => postVerdict(...a),
}));
vi.mock('@/policies/lib/proposalsClient', () => ({
  fetchProposals: (...a: unknown[]) => fetchProposals(...a),
  dismissProposal: vi.fn(),
  undismissProposal: vi.fn(),
  acceptProposal: vi.fn(),
}));
vi.mock('@/policies/lib/tighteningClient', () => ({
  fetchTighteningProposals: (...a: unknown[]) => fetchTightening(...a),
  ratifyTighteningProposal: vi.fn(),
  dismissTighteningProposal: vi.fn(),
  undoTighteningDecision: vi.fn(),
}));
vi.mock('@/policies/lib/looseningClient', () => ({
  fetchLooseningProposals: (...a: unknown[]) => fetchLoosening(...a),
  ratifyLooseningProposal: vi.fn(),
  dismissLooseningProposal: vi.fn(),
  undoLooseningDecision: vi.fn(),
  isPrecedent: () => false,
  isBudget: () => false,
}));
vi.mock('@/policies/lib/calibrationClient', () => ({
  fetchCalibrationProposals: (...a: unknown[]) => fetchCalibration(...a),
  ratifyProposal: vi.fn(),
  dismissCalibrationProposal: vi.fn(),
  undoCalibrationDecision: vi.fn(),
  CALIBRATION_RULE_LABEL: { over_scored: 'scored too high' },
}));
vi.mock('@/components/ApprovalFloodBanner', () => ({ default: () => null }));

const { default: TriageInbox } = await import('@/policies/components/TriageInbox.jsx');

function warnGroup(actionType = 'test', targetPrefix: string | null = 'npm test') {
  return {
    shape: {
      action_type: actionType,
      target_prefix: targetPrefix,
      key: `${actionType}::${targetPrefix ?? ''}`,
      label: targetPrefix ? `${actionType} → ${targetPrefix}` : actionType,
    },
    count: 34,
    latest_at: new Date().toISOString(),
    sample_id: 'gd_1',
    sample_goal: 'Bash: npm test',
  };
}

function misfire(overrides: Record<string, unknown> = {}) {
  return {
    policy_id: 'gp_secret',
    policy_name: 'Secret-file writes',
    shape_key: 'git log',
    count: 3,
    window_hours: 24,
    approvals: 0,
    denials: 0,
    latest_at: new Date().toISOString(),
    sample_goal: 'Bash: git log --oneline -5',
    ...overrides,
  };
}

const emptyish = {
  groups: [],
  interrupts: [],
  cursor: new Date().toISOString(),
};

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  postVerdict.mockResolvedValue({ ok: true, adjudicated: true, labeled_total: 12, labeled_live: 4 });
  fetchLoosening.mockResolvedValue({ proposals: [], misfires: [] });
  fetchProposals.mockResolvedValue({
    policies: [{ id: 'gp_x' }],
    proposals: [
      {
        id: 'tp_1',
        severity: 'actionable',
        policy_id: 'gp_x',
        policy_name: 'Deploy gate',
        title: 'Deploy gate interrupts more than it helps',
        summary: 'Deploy gate interrupts more than it helps',
        evidence: {
          fired: { require_approval: 9 },
          approvals: { approved: 9, denied: 0 },
          override_rate: 0.1,
        },
        patch: { rules: { action_types: ['deploy'] } },
      },
    ],
  });
  fetchTightening.mockResolvedValue({
    proposals: [
      {
        id: 'tt_1',
        status: 'pending',
        title: 'Tighten writes under app/secrets/',
        action_type: 'write_file',
        risk_level: 'high',
        evidence: { observed_count: 5, risk_max: 88 },
      },
    ],
  });
  fetchCalibration.mockResolvedValue({
    proposals: [
      {
        candidate_id: 'cc_1',
        status: 'pending',
        rule: 'over_scored',
        suggested_name: 'Risk scorer overrates git log',
        count: 6,
        risk_min: 90,
        risk_max: 100,
      },
    ],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TriageInbox — queue order', () => {
  it('puts misfires first and enforcement last', async () => {
    fetchReview.mockResolvedValue({ ...emptyish, groups: [warnGroup()] });
    fetchLoosening.mockResolvedValue({
      proposals: [
        {
          id: 'lp_1',
          rule: 'relax_policy_scope',
          status: 'pending',
          policy_id: 'gp_y',
          policy_name: 'API calls',
          title: 'Relax API calls',
          evidence: { approvals: { approved: 8, denied: 0 }, override_rate: 0 },
        },
      ],
      misfires: [misfire()],
    });

    const { container } = render(<TriageInbox onChanged={() => {}} />);
    await screen.findByText(/was held by/);

    const order = Array.from(container.querySelectorAll('button[aria-expanded][aria-describedby]'))
      .map((b) => (b.getAttribute('aria-label') ?? '').replace(/ \(\d+\)$/, ''));

    // Scoring feedback comes after enforcement: it is not about the operator's
    // own guard at all.
    expect(order).toEqual([
      'Asked too often',
      'Rules you could relax',
      'Repeated warnings',
      'Rules that ask too early',
      'Rules you could add',
      'Risk score feedback',
    ]);
  });

  it('counts misfires in the pending total it reports up', async () => {
    fetchReview.mockResolvedValue(emptyish);
    fetchLoosening.mockResolvedValue({ proposals: [], misfires: [misfire(), misfire({ shape_key: 'git status' })] });
    const onCount = vi.fn();

    render(<TriageInbox onChanged={() => {}} onCount={onCount} />);
    await screen.findAllByText(/was held by/);

    // 2 misfires + 1 tuning + 1 tighten + 1 calibration.
    await waitFor(() => expect(onCount).toHaveBeenLastCalledWith(5));
  });
});

describe('TriageInbox — silence when empty', () => {
  it('renders nothing at all rather than an empty-state card', async () => {
    // Answers late on purpose: the pending count is already 0 while the inbox
    // is still loading, so only the empty page itself proves loading is over.
    fetchReview.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(emptyish), 50)));
    fetchLoosening.mockResolvedValue({ proposals: [], misfires: [] });
    fetchProposals.mockResolvedValue({ policies: [], proposals: [] });
    fetchTightening.mockResolvedValue({ proposals: [] });
    fetchCalibration.mockResolvedValue({ proposals: [] });

    const onCount = vi.fn();
    const { container } = render(<TriageInbox onChanged={() => {}} onCount={onCount} />);
    await waitFor(() => expect(container.textContent).toBe(''));

    expect(screen.queryByText('Nothing waiting')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Needs your call' })).toBeNull();
    expect(onCount).toHaveBeenLastCalledWith(0);
  });
});

describe('TriageInbox — retrospective warn verdicts', () => {
  beforeEach(() => {
    fetchReview.mockResolvedValue({ ...emptyish, groups: [warnGroup()] });
  });

  it('asks the retrospective question on a warn row', async () => {
    render(<TriageInbox onChanged={() => {}} />);
    expect(await screen.findByText(/Would you have wanted these stopped\?/)).toBeTruthy();
  });

  it('posts retro_stop with the shape when the operator answers Yes, in one click', async () => {
    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Yes/ }));

    await waitFor(() =>
      expect(postVerdict).toHaveBeenCalledWith('retro_stop', {
        action_type: 'test',
        target_prefix: 'npm test',
      }),
    );
  });

  it('posts retro_fine when the operator answers No', async () => {
    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^No/ }));

    await waitFor(() =>
      expect(postVerdict).toHaveBeenCalledWith('retro_fine', {
        action_type: 'test',
        target_prefix: 'npm test',
      }),
    );
  });

  it('says the answer was saved and offers no undo, because adjudications are append-only', async () => {
    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Yes/ }));

    await screen.findByText('Saved for automatic tuning. This can\u2019t be undone.');
    expect(screen.queryByRole('button', { name: /Undo/i })).toBeNull();
  });

  it('says so when automatic tuning did not take the answer', async () => {
    postVerdict.mockResolvedValue({ ok: true, adjudicated: false, labeled_total: null });
    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^No/ }));

    await screen.findByText(/your answer was not saved for automatic tuning/);
  });

  it('surfaces a full Short List as the row error instead of a silent no-op', async () => {
    postVerdict.mockRejectedValue(
      new Error('The Short List is full (10 of 10). Remove one line to add this one.'),
    );

    render(<TriageInbox onChanged={() => {}} />);
    await screen.findByText(/Would you have wanted these stopped\?/);
    fireEvent.click(screen.getByRole('button', { name: /^More choices/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Always ask me first/ }));
    expect(postVerdict).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Confirm: always ask me first/ }));

    expect(
      await screen.findByText('The Short List is full (10 of 10). Remove one line to add this one.'),
    ).toBeTruthy();
  });

  it('keeps the verbs that touch a rule behind More choices', async () => {
    render(<TriageInbox onChanged={() => {}} />);
    await screen.findByText(/Would you have wanted these stopped\?/);

    expect(screen.queryByRole('button', { name: /^Allow for 30 days/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Always ask me first/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^More choices/ }));
    expect(screen.getByRole('button', { name: /^Allow for 30 days/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Always ask me first/ })).toBeTruthy();
  });
});

describe('TriageInbox — misfire queue', () => {
  beforeEach(() => {
    fetchReview.mockResolvedValue(emptyish);
    fetchLoosening.mockResolvedValue({ proposals: [], misfires: [misfire()] });
  });

  it('states which line held which shape, how often, and in what window', async () => {
    const { container } = render(<TriageInbox onChanged={() => {}} />);
    await screen.findByText(/was held by/);

    const lead = Array.from(container.querySelectorAll('div'))
      .map((d) => (d.textContent ?? '').replace(/[“”]/g, '"'))
      .filter((t) => t.startsWith('"git log" was held by'))
      .pop();
    expect(lead).toBe('"git log" was held by Secret-file writes 3 times in 24 hours');
  });

  it('writes a shape-scoped exception on that one line after arm + confirm', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return { ok: true, json: async () => ({ ok: true }) };
      return {
        ok: true,
        json: async () => ({
          policies: [
            {
              id: 'gp_secret',
              name: 'Secret-file writes',
              // A seeded catastrophe line: it qualifies for the Short List by
              // its effective action, with no short_list flag of its own. The
              // exception write must not change what this line IS.
              rules: JSON.stringify({ threshold: 90, action: 'block', ungrantable: true }),
            },
          ],
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Stop asking about "git log"/ }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm: stop asking/ }));

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse(String((patch![1] as RequestInit).body));
      expect(body.id).toBe('gp_secret');
      expect(body.rules.shape_exceptions).toContain('git log');
      // The line keeps enforcing everything else — every stored key travels
      // back untouched, and nothing is invented (no short_list bolted on to
      // survive the route's admission check).
      expect(body.rules).toEqual({
        threshold: 90,
        action: 'block',
        ungrantable: true,
        shape_exceptions: ['git log'],
      });
    });
  });

  it('mutes the row for 24h on "Keep asking" without touching the policy', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);

    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Keep asking/ }));

    await screen.findByText('Hidden here for 24 hours. No rule changed.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explains the blast radius before the second click', async () => {
    render(<TriageInbox onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Stop asking about "git log"/ }));
    const confirm = screen.getByRole('button', { name: /^Confirm: stop asking/ });
    const effect = document.getElementById(confirm.getAttribute('aria-describedby') ?? '');
    expect(effect?.textContent).toBe(
      '"Secret-file writes" skips this one command from now on. It keeps working for everything else.',
    );
  });
});
