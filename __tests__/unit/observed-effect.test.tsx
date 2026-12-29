import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ObservedEffect, { reasonBesideEffect, cleanText, hasObservedEffect, shortenPath } from '../../app/components/ObservedEffect';
import ApprovalsPage from '../../app/approvals/page';
import ApprovePage from '../../app/approve/page';
import DecisionReplayPage from '../../app/decisions/[actionId]/page';

// The observed effect is what a person reads before they approve a command
// from a phone. These tests drive the real component and the three real pages
// that show it, against the shape the server attaches to a pending row.

vi.mock('next/navigation', () => ({
  useParams: () => ({ actionId: 'act_effect' }),
  useRouter: () => ({ push: () => {} }),
  usePathname: () => '/approvals',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('../../app/components/PageLayout', () => ({
  default: ({ children, actions }: any) => <div>{actions}{children}</div>,
}));
vi.mock('../../app/components/ExecutionGraph', () => ({ default: () => null }));
vi.mock('../../app/components/ApprovalFloodBanner', () => ({ default: () => null }));
vi.mock('../../app/hooks/useRealtime', () => ({ useRealtime: () => {} }));
vi.mock('../../app/lib/isDemoMode', () => ({ isDemoMode: () => false }));
vi.mock('../../app/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));

const CAVEAT = 'Ran in a throwaway copy with the network cut.';
const line = (text: string, level = 'harmful', paths: string[] = []) => ({ code: 'x', level, text, paths });
const harmful = {
  status: 'observed',
  verdict: 'harmful',
  headline: 'Deletes 123 files and drops 3 tables',
  lines: [line('Deletes 123 files', 'harmful', ['notes/todo.md']), line('Drops 3 tables', 'harmful', ['orders'])],
  caveat: CAVEAT,
};
const unavailable = { status: 'unavailable', verdict: 'unknown', headline: 'It needs the network.', lines: [], caveat: null };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ObservedEffect verdicts', () => {
  it.each([
    ['harmful', 'Harmful effect'],
    ['caution', 'Check this'],
    ['harmless', 'No harm seen'],
    ['unknown', 'Effect not clear'],
  ])('%s says "%s" in words, next to an icon', (verdict, word) => {
    render(<ObservedEffect effect={{ ...harmful, verdict }} />);
    const panel = screen.getByRole('group', { name: 'Observed in a preview' });
    expect(within(panel).getByText(word).querySelector('svg')).toBeTruthy();
    expect(within(panel).getByText('Observed in a preview')).toBeTruthy();
    expect(within(panel).getByText(harmful.headline)).toBeTruthy();
    expect(within(panel).getByText(new RegExp(CAVEAT))).toBeTruthy();
  });

  it('harmless never promises safety and never wears the approve colour', () => {
    const { container } = render(<ObservedEffect effect={{ ...harmful, verdict: 'harmless', caveat: null }} />);
    expect(screen.getByText(/not a promise that the command is safe/)).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/success/);
  });

  it('a partial run says it did not finish, and softens "No harm seen"', () => {
    render(<ObservedEffect effect={{ ...harmful, status: 'partial', verdict: 'harmless' }} />);
    expect(screen.getByText(/The preview did not finish/)).toBeTruthy();
    expect(screen.getByText('No harm seen so far')).toBeTruthy();
    expect(screen.queryByText('No harm seen')).toBeNull();
  });

  it('does not repeat itself when the findings already say the run stopped early', () => {
    const stopped = { code: 'preview_incomplete', level: 'caution', text: 'Did not finish in the preview', paths: [] };
    render(<ObservedEffect effect={{ ...harmful, status: 'partial', lines: [stopped, line('Changes 2 files', 'info')] }} />);
    expect(screen.getByText('Did not finish in the preview')).toBeTruthy();
    expect(screen.queryByText(/The preview did not finish/)).toBeNull();
  });

  it('does not say "No preview" twice', () => {
    const { container } = render(<ObservedEffect effect={{ ...unavailable, headline: 'No preview: this machine cannot run one' }} />);
    expect(container.textContent).toBe('No preview: this machine cannot run one');
  });

  it('unavailable is one quiet line with no verdict panel', () => {
    const { container } = render(<ObservedEffect effect={unavailable} />);
    expect(container.children).toHaveLength(1);
    expect(container.textContent).toBe('No preview. It needs the network.');
    expect(screen.queryByRole('group')).toBeNull();
    expect(hasObservedEffect(unavailable)).toBe(false);
  });

  it.each([[null], [undefined], ['x'], [{}], [{ status: 'nope' }]])('renders nothing for %j', (effect) => {
    const { container } = render(<ObservedEffect effect={effect} />);
    expect(container.innerHTML).toBe('');
  });

  it('falls back to plain words when the headline, lines and caveat are empty', () => {
    render(<ObservedEffect effect={{ status: 'observed', verdict: 'constructor', headline: '', lines: null, caveat: null }} />);
    expect(screen.getByText('Effect not clear')).toBeTruthy();
    expect(screen.getByText('The preview could not tell what this does')).toBeTruthy();
    expect(document.querySelector('ul')).toBeNull();
    expect(document.querySelector('details')).toBeNull();
  });
});

describe('ObservedEffect lines', () => {
  it('shows three lines and puts the rest behind "and N more"', () => {
    const lines = ['one', 'two', 'three', 'four', 'five'].map((t) => line(t));
    render(<ObservedEffect effect={{ ...harmful, lines }} />);
    const more = screen.getByText('and 2 more').closest('details')!;
    expect(more.open).toBe(false);
    expect(within(more).getByText('four')).toBeTruthy();
    expect(within(more).getByText('five')).toBeTruthy();
    expect(within(more).queryByText('three')).toBeNull();
  });

  it('says when a path list is cut short, and keeps every path reachable', () => {
    const lines = [line('Drops 3 tables', 'harmful', ['customers', 'orders', 'invoices'])];
    render(<ObservedEffect effect={{ ...harmful, lines }} variant="compact" />);
    expect(screen.getByText('and more')).toBeTruthy();
    const more = screen.getByText('Show all paths').closest('details')!;
    expect(within(more).getAllByRole('listitem', { hidden: true }).map((li) => li.textContent))
      .toEqual(['customers', 'orders', 'invoices']);
  });

  it('does not print a lone finding twice when it is the headline', () => {
    render(<ObservedEffect effect={{ ...harmful, headline: 'Changes 1 file', lines: [line('Changes 1 file', 'info', ['a.ts'])] }} />);
    expect(screen.getAllByText('Changes 1 file')).toHaveLength(1);
    expect(screen.getByText('a.ts')).toBeTruthy();
  });

  it('shortens a long path from the left so the file name survives', () => {
    expect(shortenPath('src/a.ts', 34)).toBe('src/a.ts');
    expect(shortenPath(`${'deep/'.repeat(40)}invoice.csv`, 34)).toMatch(/^…\/.*invoice\.csv$/);
    expect(Array.from(shortenPath('n'.repeat(400), 34))).toHaveLength(34);
  });
});

describe('ObservedEffect with hostile text', () => {
  it('renders markup as text and drops direction overrides and control characters', () => {
    const lines = [line('<img src=x onerror=alert(1)>', 'harmful', ['invoice\u202Efdp.exe', 'a\nb\u0007c', 'zero\u200Bwidth'])];
    const { container } = render(<ObservedEffect effect={{ ...harmful, headline: '\u2066<b>Deletes</b>\u2069', lines }} />);
    expect(container.querySelector('img, b')).toBeNull();
    expect(screen.getByText('<b>Deletes</b>')).toBeTruthy();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(screen.getByText('invoicefdp.exe')).toBeTruthy();
    expect(screen.getByText('a b c')).toBeTruthy();
    expect(screen.getByText('zerowidth')).toBeTruthy();
    expect(container.textContent).not.toMatch(/\p{Cf}/u);
  });

  it('cuts very long text without splitting an emoji', () => {
    render(<ObservedEffect effect={{ ...harmful, headline: 'A'.repeat(100_000) }} />);
    expect(screen.getByText(/^A+…$/).textContent).toHaveLength(160);
    expect(cleanText('😀'.repeat(500), 10)).toBe(`${'😀'.repeat(9)}…`);
  });

  it('ignores malformed lines and paths', () => {
    const lines = [null, 7, { text: 5 }, { text: 'Kept', level: 'weird', paths: 'nope' }, { text: 'Also kept', paths: [null, '', 'ok.ts'] }];
    render(<ObservedEffect effect={{ ...harmful, lines }} />);
    expect(screen.getByText('Kept')).toBeTruthy();
    expect(screen.getByText('ok.ts')).toBeTruthy();
  });
});

const ROW = {
  action_id: 'act_effect', agent_id: 'deploy-bot', agent_name: 'deploy-bot',
  declared_goal: 'Bash: make clean', action_type: 'build', risk_score: 60,
  status: 'pending_approval', timestamp_start: '2026-06-01T00:00:00.000Z', systems_touched: '[]',
  plain: { headline: 'Runs the make target clean.', warnings: [], reassurance: 'Reads only, changes nothing.', confidence: 'high', reversible: true, ruleId: 'x' },
};

function serve(row: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    if (u === '/api/session/effective') return { ok: true, json: async () => ({ authenticated: true, authType: 'local', role: 'admin' }) };
    if (u.includes('status=pending_approval')) return { ok: true, json: async () => ({ actions: [row], total: 1 }) };
    if (u.startsWith('/api/actions?')) return { ok: true, json: async () => ({ actions: [] }) };
    if (u === '/api/actions/act_effect') return { ok: true, json: async () => ({ action: row }) };
    return { ok: true, json: async () => ({}) };
  }));
}

const isBefore = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('/approve (phone)', () => {
  it('puts the effect first on the card, before the request and the buttons', async () => {
    serve({ ...ROW, effect: harmful });
    render(<ApprovePage />);
    const headline = await screen.findByText(harmful.headline);
    expect(isBefore(headline, screen.getByText('Bash: make clean'))).toBe(true);
    expect(isBefore(headline, screen.getByRole('button', { name: /^Allow action/ }))).toBe(true);
    expect(isBefore(headline, screen.getByRole('button', { name: /^Deny action/ }))).toBe(true);
  });

  it('adds no step: one tap on Allow still posts the decision', async () => {
    serve({ ...ROW, effect: harmful });
    render(<ApprovePage />);
    await screen.findByText(harmful.headline);
    fireEvent.click(screen.getByRole('button', { name: /^Allow action/ }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/approvals/act_effect', expect.objectContaining({ method: 'POST' })));
  });

  it('an absent effect leaves the card as it was', async () => {
    serve(ROW);
    const { container } = render(<ApprovePage />);
    const goal = await screen.findByText('Bash: make clean');
    const card = goal.closest('li')!;
    expect(goal.className).toContain('font-semibold text-white');
    expect(card.firstElementChild!.contains(goal)).toBe(true);
    expect(container.textContent).not.toMatch(/preview/i);
  });

  it('a card whose preview did not run keeps its title and gains one quiet line', async () => {
    serve({ ...ROW, effect: unavailable });
    render(<ApprovePage />);
    const goal = await screen.findByText('Bash: make clean');
    expect(goal.className).toContain('font-semibold text-white');
    expect(isBefore(screen.getByText('It needs the network.'), screen.getByRole('button', { name: /^Allow action/ }))).toBe(true);
  });
});

describe('/approvals (desktop)', () => {
  const summary = () => document.querySelector('[data-entity-type="decision"] h3')!;

  it('puts the effect under the summary and above the raw command, and outranks it', async () => {
    serve({ ...ROW, effect: harmful });
    render(<ApprovalsPage />);
    const effect = (await screen.findByText(harmful.headline)).closest('p')!;
    expect(isBefore(summary(), effect)).toBe(true);
    expect(isBefore(effect, document.querySelector('[data-entity-type="decision"] details summary')!)).toBe(true);
    expect(effect.className).toContain('text-white');
    expect(summary().className).toContain('text-secondary');
    // A guess from the command text must not contradict what was seen.
    expect(screen.queryByText(/Likely reversible/)).toBeNull();
  });

  it('an absent effect leaves the card as it was', async () => {
    serve({ ...ROW, effect: null });
    const { container } = render(<ApprovalsPage />);
    await screen.findByText('Why review was required');
    expect(summary().className).toBe('break-words text-lg font-semibold text-primary');
    expect(container.textContent).not.toMatch(/in a preview|no preview/i);
  });
});

describe('/decisions/[actionId]', () => {
  it('shows the same effect when the action carries one', async () => {
    serve({ ...ROW, effect: harmful });
    render(<DecisionReplayPage />);
    expect(await screen.findByText(harmful.headline)).toBeTruthy();
    expect(screen.getByText('Harmful effect')).toBeTruthy();
  });

  it('shows nothing extra when it does not', async () => {
    serve(ROW);
    render(<DecisionReplayPage />);
    await screen.findByText('Risk Score');
    expect(screen.queryByText('Observed in a preview')).toBeNull();
  });
});

describe('reasonBesideEffect', () => {
  const effect = { status: 'observed', verdict: 'harmful', headline: 'Empties 110 files', lines: [], caveat: null };
  it('drops only the part the panel already says', () => {
    expect(reasonBesideEffect('Preview: Empties 110 files', effect)).toBe('');
    expect(reasonBesideEffect('Risk 78 is over 70; Preview: Empties 110 files', effect)).toBe('Risk 78 is over 70');
    expect(reasonBesideEffect('Risk 78 is over 70', effect)).toBe('Risk 78 is over 70');
  });
  it('leaves the reason alone when no preview is shown', () => {
    expect(reasonBesideEffect('Preview: Empties 110 files', null)).toBe('Preview: Empties 110 files');
    expect(reasonBesideEffect(undefined, effect)).toBe('');
  });
});
