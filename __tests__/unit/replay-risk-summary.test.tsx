import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import PublicReplayPage from '../../app/replay/[actionId]/page';

vi.mock('next/navigation', () => ({
  useParams: () => ({ actionId: 'act_1' }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('explains the risk score in words that add up', async () => {
  const body = {
    action: { action_id: 'act_1', agent_id: 'agent', declared_goal: 'read the docs', action_type: 'research', status: 'completed', risk_score: 20 },
    guard_decision: {
      decision: 'allow',
      risk_breakdown: {
        base: { action_type: 'research', score: 10 }, modifiers: [], server_total: 10,
        template: { name: 'Private name', score: 15 }, client_reported: 10, effective: 15,
        predictive: { adjustment: 5, statistical_adjustment: 5, llm: null, basis: 'no_history' }, final: 20,
      },
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
  render(<PublicReplayPage />);
  await waitFor(() => expect(
    screen.getByText('Highest of DashClaw 10, risk template 15, agent 10 is 15. No history yet: 15 + 5 = 20.'),
  ).toBeTruthy());
  expect(document.body.textContent).not.toContain('Private name');
});

it('shows a waiting action as waiting, not as failed or allowed', async () => {
  const action = { action_id: 'act_1', agent_id: 'agent', declared_goal: 'push the release', action_type: 'deploy', status: 'pending_approval', risk_score: 90 };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ action }) })));
  render(<PublicReplayPage />);
  await waitFor(() => expect(screen.getByText('Waiting for approval')).toBeTruthy());
  expect(screen.getByText('REQUIRE APPROVAL')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/failed|ALLOW/i);
});

it('does not call an unconfirmed action completed', async () => {
  const action = { action_id: 'act_1', agent_id: 'agent', declared_goal: 'push the release', action_type: 'deploy', status: 'completed', outcome_status: 'lost_confirmation' };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ action, guard_decision: { decision: 'allow' } }) })));
  render(<PublicReplayPage />);
  await waitFor(() => expect(screen.getByText('Outcome unconfirmed')).toBeTruthy());
});
