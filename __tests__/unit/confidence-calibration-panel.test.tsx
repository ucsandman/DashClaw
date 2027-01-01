import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';

vi.mock('next/link', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a>,
}));

import ConfidenceCalibrationPanel from '@/components/ConfidenceCalibrationPanel';
import { buildConfidenceCalibration } from '@/lib/confidence-calibration';

beforeEach(() => vi.restoreAllMocks());

const stubStats = (confidence: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ total: 0, confidence }) })));

const build = (n: number, unattended: number, closed: number, extra = {}, verified: Record<string, unknown> | null = null) =>
  buildConfidenceCalibration(
    n ? [{ agent_id: 'agent_deploy', agent_name: 'Deployer', bucket: 'b90_plus', n, completed: n, unattended, avg_confidence: 95 }] : [],
    [{ agent_id: 'agent_deploy', closed, stated: n, ...extra }],
    30,
    verified,
  );

describe('ConfidenceCalibrationPanel', () => {
  it('reports sample, coverage, window and what was not scored', async () => {
    stubStats(build(20, 10, 1240, { unknown: 1500, not_run: 12, ambiguous: 7 }));
    const { findByTestId } = render(<ConfidenceCalibrationPanel />);
    expect((await findByTestId('calibration-coverage')).textContent).toBe(
      'Agents stated a confidence on 20 of 1,240 actions with a confirmed result in the last 30 days (1.61%).',
    );
    expect((await findByTestId('calibration-not-counted')).textContent).toBe(
      'Not scored: 1,500 with no confirmed result, 12 that did not run, 7 older records at 50, which may be the default.',
    );
  });

  it('renders a compact state, not a table, below the scored minimum', async () => {
    stubStats(build(0, 0, 129408));
    const { container, findByTestId, queryByTestId } = render(<ConfidenceCalibrationPanel />);
    expect((await findByTestId('calibration-coverage')).textContent).toContain('0 of 129,408 actions');
    expect(container.textContent).toContain('Leaving it out is better than a guess.');
    expect(queryByTestId('calibration-table')).toBeNull();
  });

  it('spells out a verdict that has the evidence, beside both rates', async () => {
    stubStats(build(20, 10, 25));
    const { container, findAllByTestId, queryByTestId } = render(<ConfidenceCalibrationPanel />);
    const [overallRow, agentRow] = (await findAllByTestId('calibration-row')) as [HTMLElement, HTMLElement];
    expect(overallRow.textContent).toContain('All agents');
    for (const text of ['Deployer', 'Overconfident', '+45', '95%', '20 of 25 (80%)', '50% (30 to 70%)', '100%']) {
      expect(agentRow.textContent).toContain(text);
    }
    // risk_min=0: the ledger hides risk 0 by default, and these counts include it.
    expect(agentRow.querySelector('a')?.getAttribute('href')).toBe('/decisions?agent_id=agent_deploy&risk_min=0');
    expect(container.textContent).toContain('It does not say that the goal was reached.');
    expect(container.textContent).toContain('It does not show that the scored actions are typical.');
    expect(queryByTestId('calibration-no-verdict')).toBeNull();
  });

  it('says first what is missing for a verdict, in words', async () => {
    for (const [data, text] of [
      [build(53, 53, 19547), 'No verdict: too few actions carried a confidence. Coverage is 0.27%, and a verdict needs at least 50%.'],
      [build(2, 2, 5), 'No verdict: too few predictions. There are 2 to compare, and a verdict needs at least 10.'],
      [build(10, 8, 10), 'No verdict: the result is not clear enough. With 10 scored actions the true rate could be anywhere from 49 to 94%.'],
    ] as const) {
      stubStats(data);
      const { findByTestId, unmount } = render(<ConfidenceCalibrationPanel />);
      expect((await findByTestId('calibration-no-verdict')).textContent).toBe(text);
      unmount();
    }
  });

  it('shows the numbers but no verdict and no gap at low coverage', async () => {
    stubStats(build(53, 53, 19547));
    const { container, findAllByTestId } = render(<ConfidenceCalibrationPanel />);
    const [row] = await findAllByTestId('calibration-row');
    expect(row?.textContent).toContain('No verdict: low coverage');
    expect(row?.textContent).toContain('--');
    expect(container.querySelector('tbody')?.textContent).not.toMatch(/Calibrated|Underconfident|Overconfident/);
  });

  it('separates no independent check, an unreadable one, and a real result', async () => {
    for (const [row, text] of [
      [{ n: 0 }, 'No scored action had its goal checked independently.'],
      [null, 'Independent checks could not be read.'],
      [{ n: 4, succeeded: 1, avg_confidence: 80 }, '4 actions had the goal checked independently: 1 reached it (25%), at a stated average of 80%.'],
    ] as const) {
      stubStats(build(20, 20, 20, {}, row));
      const { findByTestId, unmount } = render(<ConfidenceCalibrationPanel />);
      expect((await findByTestId('calibration-verified')).textContent).toContain(text);
      unmount();
    }
  });

  it('filters the ledger in place when the page asks for that', async () => {
    stubStats(build(20, 10, 25));
    const onShowAgent = vi.fn();
    const { findByText } = render(<ConfidenceCalibrationPanel onShowAgent={onShowAgent} />);
    fireEvent.click(await findByText('Deployer'));
    expect(onShowAgent).toHaveBeenCalledWith('agent_deploy');
  });

  it('says so when the read fails, and recovers on Try again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const { findByRole, findByTestId } = render(<ConfidenceCalibrationPanel />);
    expect((await findByRole('alert')).textContent).toContain('Predicted vs actual did not load.');
    stubStats(build(20, 10, 25));
    fireEvent.click(await findByRole('button', { name: 'Try again' }));
    await findByTestId('calibration-table');
  });

  it('treats a null block as a failed read and a missing one as no panel', async () => {
    stubStats(null);
    const failed = render(<ConfidenceCalibrationPanel />);
    await failed.findByRole('alert');
    failed.unmount();
    stubStats(undefined);
    const { container } = render(<ConfidenceCalibrationPanel />);
    await waitFor(() => expect(container.firstChild).toBeNull());
  });
});
