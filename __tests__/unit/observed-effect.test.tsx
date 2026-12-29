import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import ObservedEffect from '@/approvals/_components/ObservedEffect';

const HARMFUL = {
  v: 1,
  status: 'partial',
  verdict: 'harmful',
  headline: 'deletes 161 files; drops 3 tables in data/app.db',
  effects: [
    { kind: 'files_deleted', severity: 'harm', text: 'deletes 161 files: 2 were never saved in git' },
    { kind: 'sqlite_tables_dropped', severity: 'harm', text: 'drops 3 tables in data/app.db' },
    { kind: 'a', severity: 'info', text: 'third' },
    { kind: 'b', severity: 'info', text: 'fourth' },
    { kind: 'c', severity: 'info', text: 'fifth' },
    { kind: 'd', severity: 'info', text: 'sixth' },
    { kind: 'e', severity: 'info', text: 'seventh' },
  ],
  limits: ['it tried to reach github.com:443. The network is cut in the preview, so what happens there was not observed.'],
};

describe('ObservedEffect', () => {
  it('renders nothing without an observation', () => {
    expect(render(<ObservedEffect effect={null} />).container.firstChild).toBeNull();
    expect(render(<ObservedEffect effect={undefined} />).container.firstChild).toBeNull();
    expect(render(<ObservedEffect effect="harmful" />).container.firstChild).toBeNull();
    expect(render(<ObservedEffect effect={{ headline: 'no status' }} />).container.firstChild).toBeNull();
  });

  it('renders the label, headline, up to five capitalised effects and each limit', () => {
    const { getByTestId, getByText, queryByText, container } = render(<ObservedEffect effect={HARMFUL} />);
    const block = getByTestId('observed-effect');
    expect(block.getAttribute('aria-label')).toBe('Observed effect');
    expect(block.getAttribute('data-verdict')).toBe('harmful');
    expect(getByText('Observed in a throwaway copy')).toBeTruthy();
    expect(getByText('Deletes 161 files; drops 3 tables in data/app.db')).toBeTruthy();
    expect(container.querySelectorAll('li')).toHaveLength(5);
    expect(getByText('Deletes 161 files: 2 were never saved in git')).toBeTruthy();
    expect(getByText('Fifth')).toBeTruthy();
    expect(queryByText('Sixth')).toBeNull();
    expect(getByText('2 more observed effects not shown.')).toBeTruthy();
    expect(block.textContent).toContain('Could not observe. It tried to reach github.com:443.');
  });

  it('points at the pass policy only where that policy could have let the command through', () => {
    const clean = { v: 1, status: 'observed', verdict: 'harmless', headline: 'rewrites 2 files', effects: [], limits: [], applies_snapshot: true };
    const link = (props: Record<string, unknown>) => {
      const r = render(<ObservedEffect effect={clean} {...props} />);
      const href = r.queryByText('Add an Effect Preview Pass policy')?.getAttribute('href') ?? null;
      r.unmount();
      return href;
    };
    expect(link({ showPassPolicy: true })).toBe('/policies');
    expect(link({})).toBeNull();
    expect(link({ showPassPolicy: true, effect: { ...clean, applies_snapshot: false } })).toBeNull();
    expect(link({ showPassPolicy: true, effect: { ...HARMFUL, applies_snapshot: true } })).toBeNull();
  });

  it('colours by verdict with the status tokens, and says the verdict in words', () => {
    const harmful = render(<ObservedEffect effect={HARMFUL} />);
    expect(harmful.getByTestId('observed-effect').className).toContain('border-error');
    expect(harmful.getByText('Harm observed')).toBeTruthy();
    harmful.unmount();

    const harmless = render(<ObservedEffect effect={{ v: 1, status: 'observed', verdict: 'harmless', headline: 'rewrites 2 files', effects: [], limits: [] }} />);
    expect(harmless.getByTestId('observed-effect').className).toContain('border-success');
    expect(harmless.getByText('No harm observed')).toBeTruthy();
    harmless.unmount();

    const unknown = render(<ObservedEffect effect={{ v: 1, status: 'partial', verdict: 'unknown', headline: 'changes no files', effects: [], limits: ['the time limit was reached.'] }} />);
    expect(unknown.getByTestId('observed-effect').className).toContain('border-warning');
    expect(unknown.getByText('Not fully observed')).toBeTruthy();
  });

  it('never shows green for a harmless verdict that was not fully observed', () => {
    const { getByTestId } = render(<ObservedEffect effect={{ v: 1, status: 'partial', verdict: 'harmless', headline: 'rewrites 2 files', effects: [], limits: [] }} />);
    expect(getByTestId('observed-effect').className).toContain('border-warning');
  });

  it('shows only the limit sentence when the preview was unavailable', () => {
    const { getByTestId, queryByText, container } = render(
      <ObservedEffect effect={{ v: 1, status: 'unavailable', verdict: 'unknown', headline: 'ignored headline', effects: [{ kind: 'x', severity: 'info', text: 'ignored effect' }], limits: ['effect preview needs Linux, or WSL 2 on Windows.'] }} />,
    );
    expect(getByTestId('observed-effect').textContent).toBe('Could not observe. Effect preview needs Linux, or WSL 2 on Windows.');
    expect(queryByText('Observed in a throwaway copy')).toBeNull();
    expect(container.querySelectorAll('li')).toHaveLength(0);
    expect(getByTestId('observed-effect').className).toContain('border-warning');
  });

  it('still says so when an unavailable preview carries no limit', () => {
    const { getByTestId } = render(<ObservedEffect effect={{ v: 1, status: 'unavailable', verdict: 'unknown', headline: '', effects: [], limits: [] }} />);
    expect(getByTestId('observed-effect').textContent).toContain('Could not observe.');
  });

  it('labels a pass on a decided action', () => {
    const { getByText } = render(
      <ObservedEffect outcome="lowered" effect={{ v: 1, status: 'observed', verdict: 'harmless', headline: 'rewrites 2 files', effects: [], limits: [] }} />,
    );
    expect(getByText('Passed after preview')).toBeTruthy();
  });
});
