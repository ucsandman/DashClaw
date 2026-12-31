import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ChronologicalTimeline from '../../app/decisions/[actionId]/_components/ChronologicalTimeline';
import DecisionReplayPage from '../../app/decisions/[actionId]/page';
import DecisionsPage from '../../app/decisions/page';

vi.mock('next/navigation', () => ({
  useParams: () => ({ actionId: 'act_example' }),
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('@/components/PageLayout', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/ExecutionGraph', () => ({ default: () => null }));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('@/hooks/useRealtime', () => ({ useRealtime: () => {} }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function finalOutcome(status: string, outcomeStatus: string) {
  const { container } = render(
    <ChronologicalTimeline
      action={{ status, outcome_status: outcomeStatus, declared_goal: 'read the docs' }}
      timelineEvents={[]} trace={null}
    />,
  );
  return container.textContent!.split('Final Outcome')[1];
}

describe('the outcome badge on a decision', () => {
  it('does not repeat a completed status, also on rows stored as pending', () => {
    expect(finalOutcome('completed', 'pending')).toBe('COMPLETED');
    expect(finalOutcome('completed', 'completed')).toBe('COMPLETED');
  });

  it.each(['blocked', 'cancelled', 'failed', 'expired'])('shows no Pending beside %s', (status) => {
    expect(finalOutcome(status, 'pending')).toBe(status.toUpperCase());
  });

  it('shows an outcome that differs from the status', () => {
    expect(finalOutcome('completed', 'partial')).toBe('COMPLETEDPartial');
  });

  it('still shows Pending while an action runs', () => {
    expect(finalOutcome('running', 'pending')).toBe('RUNNINGPending');
  });
});

describe('confidence on the decision pages', () => {
  const stubAction = (confidence: number) => {
    const action = {
      action_id: 'act_example', agent_id: 'demo-agent', declared_goal: 'Read the example docs', action_type: 'research',
      status: 'completed', outcome_status: 'completed', confidence, reversible: 1, risk_score: 10,
      timestamp_start: '2026-07-04T00:00:00Z', systems_touched: '[]',
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = String(url).startsWith('/api/actions?') ? { actions: [action], total: 1, stats: {} }
        : String(url) === '/api/actions/act_example' ? { action } : {};
      return { ok: true, status: 200, json: async () => body };
    }));
  };

  it.each([[50, 'Not stated'], [0, '0%'], [80, '80%']])('a stored %s reads %s in the list and on the decision', async (stored, label) => {
    stubAction(stored);
    render(<DecisionReplayPage />);
    expect((await screen.findByText('Confidence')).previousElementSibling?.textContent).toBe(label);
    cleanup();

    render(<DecisionsPage />);
    fireEvent.click(await screen.findByText('Read the example docs'));
    expect((await screen.findByText('Confidence')).nextElementSibling?.textContent).toBe(label);
  });
});
