'use client';

import { useMemo } from 'react';
import { useAgentFilter, type AgentFilterOption } from '../lib/AgentFilterContext';
import { getAgentColor } from '../lib/colors';
import { Users } from 'lucide-react';

const agentLabel = (agent: AgentFilterOption) => agent.agent_name || agent.agent_id;

// A to Z by the label on screen, ignoring case; "agent-2" comes before "agent-10".
const labelOrder = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export interface AgentPicker {
  agentId: string | null;
  onPick: (id: string | null) => void;
}

interface AgentFilterDropdownProps {
  /**
   * False on pages whose content is org/config-level and cannot be scoped to
   * an agent (set via PageLayout's agentFilter prop). The picker stays
   * rendered — it is global state and still drives SystemStatusBar — but a
   * subdued hint tells the operator this page's content ignores it.
   */
  pageScoped?: boolean;
  /** Replaces the global filter: the page decides what a pick does. */
  picker?: AgentPicker;
}

export default function AgentFilterDropdown({ pageScoped = true, picker }: AgentFilterDropdownProps) {
  const { agents, agentId: globalAgentId, setAgentId: setGlobalAgentId, loading } = useAgentFilter();
  const agentId = picker ? picker.agentId : globalAgentId;
  const setAgentId = picker ? picker.onPick : setGlobalAgentId;
  // /api/agents answers most recently active first, which is no help when
  // looking for one agent by name.
  const sortedAgents = useMemo(
    () => [...agents].sort((a, b) => labelOrder.compare(agentLabel(a), agentLabel(b))),
    [agents],
  );

  if (loading || agents.length === 0) return null;

  return (
    <div className="flex items-center gap-2">
      {!pageScoped && !picker && agentId && (
        <span
          className="rounded border border-border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-disabled"
          title="This page shows org-level data; the agent filter does not apply here."
        >
          Org-wide page
        </span>
      )}
      <Users size={14} className="text-tertiary" aria-hidden="true" />
      <label htmlFor="agent-filter" className="sr-only">
        {picker ? 'Go to agent' : 'Filter by agent'}
      </label>
      <select
        id="agent-filter"
        value={agentId || ''}
        onChange={(e) => setAgentId(e.target.value || null)}
        className="cursor-pointer appearance-none rounded-lg border border-border bg-surface-tertiary px-2.5 py-1.5 pr-7 text-sm text-secondary transition-colors duration-150 hover:border-border-hover focus:border-brand/50 focus:outline-none focus:ring-2 focus:ring-brand/20"
        style={{ backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2371717a' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`, backgroundRepeat: 'no-repeat', backgroundPosition: 'right 8px center' }}
      >
        <option value="" className="bg-secondary text-secondary">All agents</option>
        {/* A page can show an agent the roster hides, such as a test agent. */}
        {picker?.agentId && !agents.some((a) => a.agent_id === picker.agentId) && (
          <option value={picker.agentId} className="bg-secondary text-secondary">{picker.agentId}</option>
        )}
        {sortedAgents.map((agent) => (
          <option key={agent.agent_id} value={agent.agent_id} className="bg-secondary text-secondary">
            {agentLabel(agent)}
          </option>
        ))}
      </select>
    </div>
  );
}
