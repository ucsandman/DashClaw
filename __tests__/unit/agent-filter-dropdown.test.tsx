import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import AgentFilterDropdown from '../../app/components/AgentFilterDropdown';

const filter = vi.hoisted(() => ({
  // The order /api/agents answers in: most recently active first.
  agents: [
    { agent_id: 'worker-10' },
    { agent_id: 'agent_z', agent_name: 'alpha reviewer' },
    { agent_id: 'Zeta' },
    { agent_id: 'worker-2', agent_name: null },
    { agent_id: 'agent_a', agent_name: 'Beta builder' },
  ],
  agentId: null as string | null,
  setAgentId: vi.fn(),
  loading: false,
}));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => filter }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the agent picker in the page header', () => {
  it('lists agents A to Z by the name shown, with All agents first', () => {
    const received = filter.agents.map((a) => a.agent_id);
    render(<AgentFilterDropdown />);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'All agents', 'alpha reviewer', 'Beta builder', 'worker-2', 'worker-10', 'Zeta',
    ]);
    // The shared list in the context keeps its own order.
    expect(filter.agents.map((a) => a.agent_id)).toEqual(received);
  });

  it('still selects by agent id', () => {
    render(<AgentFilterDropdown />);
    fireEvent.change(screen.getByLabelText('Filter by agent'), { target: { value: 'agent_z' } });
    expect(filter.setAgentId).toHaveBeenCalledWith('agent_z');
  });
});
