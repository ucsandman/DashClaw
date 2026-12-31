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
