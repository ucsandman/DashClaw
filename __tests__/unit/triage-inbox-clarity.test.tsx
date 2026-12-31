import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SECTION_COPY, primaryCopy, sectionHelp, type InboxItem } from '@/policies/lib/triageCopy';

/**
 * /policies "Needs your call": someone who never read the code has to be able
 * to say, before a click, what a button changes, whether it reaches the live
 * guard, and whether it can be undone. Before 2026-12-30 the list opened every
 * group, and "Queue vector" and Dismiss explained nothing.
 */

const fetchReview = vi.fn();
const postVerdict = vi.fn();
const fetchCalibration = vi.fn();
const ratifyCalibration = vi.fn();
const undoCalibration = vi.fn();
const fetchTightening = vi.fn();
const ratifyTightening = vi.fn();
const undoTightening = vi.fn();
const dismissTightening = vi.fn();

vi.mock('@/policies/lib/contractClient', () => ({
  fetchReview: (...a: unknown[]) => fetchReview(...a),
  postVerdict: (...a: unknown[]) => postVerdict(...a),
}));
vi.mock('@/policies/lib/proposalsClient', () => ({
  fetchProposals: () => Promise.resolve({ policies: [], proposals: [] }),
  dismissProposal: vi.fn(),
  undismissProposal: vi.fn(),
  acceptProposal: vi.fn(),
}));
vi.mock('@/policies/lib/tighteningClient', () => ({
  fetchTighteningProposals: (...a: unknown[]) => fetchTightening(...a),
  ratifyTighteningProposal: (...a: unknown[]) => ratifyTightening(...a),
  dismissTighteningProposal: (...a: unknown[]) => dismissTightening(...a),
  undoTighteningDecision: (...a: unknown[]) => undoTightening(...a),
}));
vi.mock('@/policies/lib/looseningClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/policies/lib/looseningClient')>()),
  fetchLooseningProposals: () => Promise.resolve({ proposals: [], misfires: [] }),
}));
vi.mock('@/policies/lib/calibrationClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/policies/lib/calibrationClient')>()),
  fetchCalibrationProposals: (...a: unknown[]) => fetchCalibration(...a),
  ratifyProposal: (...a: unknown[]) => ratifyCalibration(...a),
  undoCalibrationDecision: (...a: unknown[]) => undoCalibration(...a),
}));
vi.mock('@/components/ApprovalFloodBanner', () => ({ default: () => null }));

const { default: TriageInbox } = await import('@/policies/components/TriageInbox.jsx');

const warn = (n: number) => ({
  shape: { action_type: `type_${n}`, target_prefix: null, key: `type_${n}::`, label: `type_${n}` },
  count: 30 - n,
  latest_at: new Date().toISOString(),
  sample_id: `gd_${n}`,
  sample_goal: 'Bash: npm test',
  max_risk: 40,
  uncovered_count: 0,
});

const scoring = (n: number, over: Record<string, unknown> = {}) => ({
  candidate_id: `cv_${n}`,
  status: 'pending',
  rule: 'over_scored_benign',
  suggested_label: 'benign',
  suggested_name: `bash-npm-run-build-${n}`,
  count: 12,
  risk_min: 45,
  risk_max: 60,
  representative: { declared_goal: `Bash: npm run build ${n}` },
  ...over,
});

const tighten = {
  id: 'tp_1',
  status: 'pending',
  title: 'Govern "deploy" (high-risk allows)',
  action_type: 'deploy',
  risk_level: 'high',
  evidence: { observed_count: 5, risk_max: 88 },
};

const show = async (over: { warns?: number; scoring?: unknown[]; tighten?: unknown[] } = {}) => {
  fetchReview.mockResolvedValue({
    groups: Array.from({ length: over.warns ?? 0 }, (_, i) => warn(i + 1)),
    interrupts: [],
    cursor: '',
  });
  fetchCalibration.mockResolvedValue({ proposals: over.scoring ?? [] });
  fetchTightening.mockResolvedValue({ proposals: over.tighten ?? [] });
  const view = render(<TriageInbox onChanged={() => {}} />);
  await waitFor(() => expect(view.container.querySelector('button')).toBeTruthy());
  return view;
};

const group = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name} \\(\\d+\\)$`) });

beforeEach(() => {
  vi.clearAllMocks();
  postVerdict.mockResolvedValue({ ok: true });
  ratifyCalibration.mockResolvedValue(undefined);
  undoCalibration.mockResolvedValue(undefined);
  ratifyTightening.mockResolvedValue({ policy_id: 'gp_1' });
  undoTightening.mockResolvedValue(undefined);
});

describe('what is on screen at first', () => {
  it('says that leaving the list alone changes nothing', async () => {
    await show({ warns: 1 });
    expect(screen.getByText('You can leave this list alone. Your guard keeps working the way it does now.')).toBeTruthy();
  });

  it('opens one group with three rows, however long the queues are', async () => {
    await show({ warns: 65, scoring: Array.from({ length: 15 }, (_, i) => scoring(i)), tighten: [tighten] });

    expect(group('Repeated warnings').getAttribute('aria-expanded')).toBe('true');
    expect(group('Rules you could add').getAttribute('aria-expanded')).toBe('false');
    expect(group('Risk score feedback').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByText(/got a warning$/)).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: 'Show 10 more of 62' }));
    expect(screen.getAllByText(/got a warning$/)).toHaveLength(13);
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.getAllByText(/got a warning$/)).toHaveLength(3);
  });

  it('keeps scoring feedback out of the count, and closed even when it is all there is', async () => {
    const { container } = await show({ scoring: [scoring(1), scoring(2)] });
    expect(group('Risk score feedback').getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('h2')?.nextElementSibling?.textContent).toMatch(/^You can leave/);
  });
});

describe('what a button does is readable before the click', () => {
  it('ties every button that decides something to a visible line', async () => {
    const { container } = await show({ warns: 1, scoring: [scoring(1)], tighten: [tighten] });
    fireEvent.click(group('Rules you could add'));
    fireEvent.click(group('Risk score feedback'));
    fireEvent.click(screen.getByRole('button', { name: /^More choices/ }));

    const deciding = Array.from(container.querySelectorAll('button')).filter((b) =>
      /^(Yes|No|Hide until|Always ask|Allow|Dismiss:|Flag as)/.test(b.getAttribute('aria-label') ?? ''));
    expect(deciding).toHaveLength(8);
    for (const b of deciding) {
      const line = document.getElementById(b.getAttribute('aria-describedby') ?? '');
      expect(line?.textContent, b.textContent ?? '').toBeTruthy();
    }
  });

  it('opens the full table with a click, for keyboard, touch and screen reader alike', async () => {
    await show({ warns: 1 });
    const info = screen.getByRole('button', { name: /^What do these do\?/ });
    expect(info.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('table')).toBeNull();

    fireEvent.click(info);
    expect(info.getAttribute('aria-expanded')).toBe('true');
    const table = screen.getByRole('table');
    expect(document.getElementById(info.getAttribute('aria-controls') ?? '')?.contains(table)).toBe(true);
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Button', 'What it does', 'Changes your guard?', 'Can you undo it?',
    ]);
    // Every button a warn row can show has its line.
    for (const name of ['Yes', 'No', 'Hide until next time', 'Allow for 30 days', 'Always ask me first', 'Hide all', 'Clear all up to now']) {
      expect(within(table).getByRole('rowheader', { name })).toBeTruthy();
    }
  });

  it('puts the focus on Cancel at the second click, so Enter cannot confirm', async () => {
    await show({ warns: 1 });
    fireEvent.click(screen.getByRole('button', { name: /^More choices/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Always ask me first/ }));
    expect(document.activeElement?.textContent).toBe('Cancel');
  });
});

describe('scoring feedback', () => {
  it('names the row by what the agent did, not by a generated slug', async () => {
    await show({ scoring: [scoring(7)] });
    fireEvent.click(group('Risk score feedback'));
    expect(screen.getByText('Bash: npm run build 7')).toBeTruthy();
    expect(screen.queryByText('bash-npm-run-build-7')).toBeNull();
    expect(screen.getByText('score looks too high')).toBeTruthy();
  });

  it('flags in the direction of the suggested label', async () => {
    await show({ scoring: [scoring(1), scoring(2, { rule: 'under_scored_danger', suggested_label: 'risky' })] });
    fireEvent.click(group('Risk score feedback'));
    expect(screen.getByRole('button', { name: /^Flag as low risk/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Flag as high risk/ })).toBeTruthy();
  });

  it('still takes two clicks, says that no score changed, and can be undone', async () => {
    await show({ scoring: [scoring(1)] });
    fireEvent.click(group('Risk score feedback'));
    fireEvent.click(screen.getByRole('button', { name: /^Flag as low risk/ }));
    expect(ratifyCalibration).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Confirm: flag as low risk/ }));
    await screen.findByText('Saved. No score or rule changed.');
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }));
    await waitFor(() => expect(undoCalibration).toHaveBeenCalledWith('cv_1'));
  });
});

describe('an undo that keeps the rule is not called Undo', () => {
  it('says the rule stays, and only offers to reopen the suggestion', async () => {
    await show({ tighten: [tighten] });
    fireEvent.click(screen.getByRole('button', { name: /^Always ask me first/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Confirm: always ask me first/ }));
    await screen.findByText('Rule added. It stays on until you turn it off in the Short List.');
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Reopen suggestion/ }));
    await waitFor(() => expect(undoTightening).toHaveBeenCalledWith('tp_1'));
  });

  it('keeps Undo on a dismissal, which does take it back', async () => {
    dismissTightening.mockResolvedValue(undefined);
    await show({ tighten: [tighten] });
    fireEvent.click(screen.getByRole('button', { name: /^Dismiss:/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'known job' } });
    fireEvent.click(screen.getByRole('button', { name: /^Confirm: dismiss/ }));
    await screen.findByText('Dismissed. No rule changed.');
    expect(dismissTightening).toHaveBeenCalledWith(tighten, 'known job');
    expect(screen.getByRole('button', { name: /^Undo/ })).toBeTruthy();
  });
});

describe('Hide all', () => {
  it('asks once more, then sends one request at a time', async () => {
    // The server reads one stored list, adds a row and writes the list back.
    // Requests that overlap overwrite each other, and the rows return.
    const waiting: Array<() => void> = [];
    postVerdict.mockImplementation(() => new Promise<object>((done) => { waiting.push(() => done({ ok: true })); }));
    await show({ warns: 3 });

    fireEvent.click(screen.getByRole('button', { name: /^Hide all 3/ }));
    expect(postVerdict).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm: hide all 3' }));

    for (let sent = 1; sent <= 3; sent += 1) {
      await waitFor(() => expect(postVerdict).toHaveBeenCalledTimes(sent));
      await act(async () => { waiting[sent - 1]!(); });
    }
    expect(postVerdict.mock.calls.map(([verdict, shape]) => [verdict, shape.action_type])).toEqual([
      ['fine', 'type_1'], ['fine', 'type_2'], ['fine', 'type_3'],
    ]);
  });
});

describe('the words', () => {
  const loosen = (over: Record<string, unknown>) => ({
    kind: 'loosen', key: 'l',
    proposal: { policy_name: 'Deploy gate', action_type: 'deploy', ttl_days: 30, ...over },
  }) as unknown as InboxItem;
  const items: InboxItem[] = [
    { kind: 'warn', key: 'w', group: warn(1) } as unknown as InboxItem,
    { kind: 'misfire', key: 'm', misfire: { shape_key: 'git log', policy_name: 'Deploy gate' } } as unknown as InboxItem,
    { kind: 'tuning', key: 't', proposal: { policy_name: 'Deploy gate' } } as unknown as InboxItem,
    { kind: 'tighten', key: 'g', proposal: tighten } as unknown as InboxItem,
    loosen({ rule: 'precedent_grant' }),
    loosen({ rule: 'over_interruption_budget' }),
    loosen({ rule: 'deactivate_policy' }),
    loosen({ rule: 'relax_policy_scope' }),
    { kind: 'calibration', key: 'c', proposal: scoring(1) } as unknown as InboxItem,
  ];

  it('holds no dash used as punctuation and none of the internal terms', () => {
    const text = [
      ...Object.values(SECTION_COPY).flatMap((c) => [c.label, c.about]),
      ...items.flatMap((i) => Object.values(primaryCopy(i))),
      ...items.flatMap((i) => sectionHelp(i.kind, [i]).flatMap((r) => Object.values(r))),
    ];
    for (const line of text) {
      expect(line).not.toMatch(/[\u2013\u2014]| - /);
      expect(line).not.toMatch(/vector|forge|ratif|verdict|shape|adjudicat|calibrated|golden/i);
    }
  });

  it('gives each kind of loosening its own name, since each does something else', () => {
    expect(items.filter((i) => i.kind === 'loosen').map((i) => primaryCopy(i).verb)).toEqual([
      'Allow for 30 days', 'Turn rule off', 'Turn rule off', 'Stop asking',
    ]);
  });

  it('lists each button once in the table', () => {
    const rows = sectionHelp('loosen', items.filter((i) => i.kind === 'loosen'));
    expect(rows.map((r) => r.button)).toEqual(['Allow for 30 days', 'Turn rule off', 'Stop asking', 'Dismiss']);
  });
});
