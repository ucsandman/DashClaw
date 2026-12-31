'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Bot, ChevronRight, CornerDownRight, Moon, RotateCw } from 'lucide-react';
import PageLayout from '../components/PageLayout';
import { ListControlsBar } from '../components/ListControlsBar';
import { Badge } from '../components/ui/Badge';
import { Card } from '../components/ui/Card';
import { CollapsibleSection } from '../components/ui/CollapsibleSection';
import { EmptyState } from '../components/ui/EmptyState';
import { ListSkeleton } from '../components/ui/Skeleton';
import { StatCompact } from '../components/ui/Stat';
import { useEffectiveRole } from '../hooks/useEffectiveRole';
import {
  ago, agentSuccess, fleetPath, isQuiet, isWithinDays, pairingOf,
  FLEET_WINDOW_DAYS, QUIET_AFTER_DAYS, type AgentActivity, type Pairing,
} from '../lib/agent-fleet';
import { groupFleetByParent } from '../lib/agent-identity-resolve';
import { readAction } from '../lib/decision-readout';
import { isDemoMode } from '../lib/isDemoMode';
import { useListControls, type ListColumn } from '../lib/useListControls';
import { useRefreshOnReturn } from '../lib/useRefreshOnReturn';

interface AgentRow {
  agent_id: string;
  agent_name?: string | null;
  last_active?: string | null;
  activity?: AgentActivity | null;
}

type View = 'all' | 'waiting' | 'blocked' | 'unpaired';

const PAIRING_BADGE: Record<Pairing, { label: string; variant: string; title: string }> = {
  paired: { label: 'Paired', variant: 'success', title: 'This agent signs its actions with its own key.' },
  parent: { label: 'From parent', variant: 'info', title: 'A sub agent. Its parent agent is paired.' },
  none: { label: 'Not paired', variant: 'warning', title: 'Nothing proves that actions under this name come from this agent.' },
};

const nameOf = (a: AgentRow) => a.agent_name || a.agent_id;

const COLUMNS: ListColumn<AgentRow>[] = [
  { key: 'name', label: 'Name', accessor: nameOf, sortable: true },
  { key: 'id', label: 'ID', accessor: (a) => a.agent_id },
  { key: 'last', label: 'Last action', accessor: (a) => a.last_active, sortable: true, searchable: false },
  { key: 'actions', label: `Actions, ${FLEET_WINDOW_DAYS} days`, accessor: (a) => a.activity?.total ?? 0, sortable: true, searchable: false },
  { key: 'blocked', label: 'Blocked', accessor: (a) => a.activity?.blocked ?? 0, sortable: true, searchable: false },
  { key: 'waiting', label: 'Needs you', accessor: (a) => a.activity?.waiting ?? 0, sortable: true, searchable: false },
];

const GRID = 'md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_4.5rem_6rem_4.5rem_5.5rem_7rem_1rem] md:items-center md:gap-4';
const GRID_PLAIN = 'md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_4.5rem_6rem_4.5rem_5.5rem_1rem] md:items-center md:gap-4';

/** One number of a row: labeled on a phone, under its column header elsewhere. */
function Figure({ label, title, children }: { label: string; title?: string; children: React.ReactNode }) {
  return (
    <span className="flex items-baseline gap-1.5 text-sm tabular-nums text-secondary md:block" title={title}>
      <span className="text-xs text-tertiary md:sr-only">{label}</span>
      <span>{children}</span>
    </span>
  );
}

function AgentRowLink({ agent, depth, pairing, counted }: {
  agent: AgentRow;
  depth: 0 | 1;
  /** Null when this person may not see who is paired. */
  pairing: Pairing | null;
  counted: boolean;
}) {
  const activity = agent.activity;
  const success = agentSuccess(activity);
  const badge = pairing ? PAIRING_BADGE[pairing] : null;
  return (
    <Link
      href={fleetPath(agent.agent_id)}
      data-entity-type="agent"
      data-entity-id={agent.agent_id}
      className={`block px-4 py-3 transition-colors hover:bg-white/[0.02] focus-visible:bg-white/[0.02] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-brand/60 ${pairing ? GRID : GRID_PLAIN}`}
    >
      <span className={`flex min-w-0 items-center gap-2 ${depth === 1 ? 'pl-5' : ''}`}>
        {depth === 1 && <CornerDownRight size={13} className="shrink-0 text-tertiary" aria-label="Sub agent" />}
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-white">{nameOf(agent)}</span>
          {agent.agent_name && agent.agent_name !== agent.agent_id && (
            <span className="block truncate font-mono text-[11px] text-tertiary">{agent.agent_id}</span>
          )}
        </span>
      </span>
      <span className="mt-1 block min-w-0 md:mt-0">
        <span className="block truncate text-xs text-secondary">
          {activity?.last_goal ? readAction(activity.last_goal).headline : ''}
        </span>
        <span className="block text-[11px] text-tertiary">{ago(agent.last_active) ?? 'No action yet'}</span>
      </span>
      <span className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 md:contents">
        <Figure label="Actions">{counted ? activity?.total ?? 0 : ''}</Figure>
        <Figure label="Success" title={counted ? success.title : undefined}>{counted ? success.label : ''}</Figure>
        <Figure label="Blocked">
          {counted ? <span className={activity?.blocked ? 'text-error' : ''}>{activity?.blocked ?? 0}</span> : ''}
        </Figure>
        <span>
          {!!activity?.waiting && <Badge variant="brand" size="xs">{activity.waiting} waiting</Badge>}
        </span>
        {badge && (
          <span title={badge.title}><Badge variant={badge.variant} size="xs">{badge.label}</Badge></span>
        )}
      </span>
      <ChevronRight size={14} className="hidden text-tertiary md:block" aria-hidden="true" />
    </Link>
  );
}

function AgentTable({ rows, pairings, counted }: { rows: AgentRow[]; pairings: ReadonlySet<string> | null; counted: boolean }) {
  return (
    <Card hover={false}>
      <div className={`hidden border-b border-border px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-tertiary ${pairings ? GRID : GRID_PLAIN}`} aria-hidden="true">
        <span>Agent</span>
        <span>Last action</span>
        <span title={`Last ${FLEET_WINDOW_DAYS} days`}>Actions</span>
        <span title={`Last ${FLEET_WINDOW_DAYS} days`}>Success</span>
        <span title={`Last ${FLEET_WINDOW_DAYS} days`}>Blocked</span>
        <span>Needs you</span>
        {pairings && <span>Identity</span>}
        <span />
      </div>
      <ul className="divide-y divide-border">
        {groupFleetByParent(rows, (a) => a.agent_id).map(({ item, depth }) => (
          <li key={item.agent_id}>
            <AgentRowLink agent={item} depth={depth} pairing={pairings ? pairingOf(item.agent_id, pairings) : null} counted={counted} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function FleetPage() {
  const router = useRouter();
  const { isAdmin, settled } = useEffectiveRole();
  const mayReadPairings = isAdmin || isDemoMode();
  const [agents, setAgents] = useState<AgentRow[] | null>(null);
  const [counted, setCounted] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pairings, setPairings] = useState<ReadonlySet<string> | null>(null);
  const [view, setView] = useState<View>('all');
  const [showTest, setShowTest] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    setRefreshing(true);
    try {
      const res = await fetch(`/api/agents?include=activity${showTest ? '&include_synthetic=true' : ''}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`agents ${res.status}`);
      const data = await res.json();
      if (request !== latest.current) return;
      setAgents(data.agents ?? []);
      setCounted(data.activity_days != null);
      setFailed(false);
    } catch (error) {
      console.error('Failed to load agents:', error);
      // The last good list stays on screen, marked as old.
      if (request === latest.current) setFailed(true);
    } finally {
      if (request === latest.current) setRefreshing(false);
    }
  }, [showTest]);

  useEffect(() => { load(); }, [load]);
  useRefreshOnReturn(load);

  useEffect(() => {
    if (!settled || !mayReadPairings) return;
    let gone = false;
    fetch('/api/identities')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`identities ${res.status}`))))
      .then((data) => { if (!gone) setPairings(new Set((data.identities ?? []).map((i: { agent_id: string }) => i.agent_id))); })
      .catch((error) => console.error('Failed to load identities:', error));
    return () => { gone = true; };
  }, [settled, mayReadPairings]);

  const all = useMemo(() => agents ?? [], [agents]);
  const unpaired = useCallback(
    (a: AgentRow) => pairings !== null && !isQuiet(a) && pairingOf(a.agent_id, pairings) === 'none',
    [pairings],
  );
  const inView = useMemo(() => all.filter((a) => {
    if (view === 'waiting') return !!a.activity?.waiting;
    if (view === 'blocked') return !!a.activity?.blocked;
    if (view === 'unpaired') return unpaired(a);
    return true;
  }), [all, view, unpaired]);
  const controls = useListControls(inView, COLUMNS, { defaultSortKey: 'name' });
  const active = controls.rows.filter((a) => !isQuiet(a));
  const quiet = controls.rows.filter((a) => isQuiet(a));

  const sum = (key: 'waiting' | 'blocked') => all.reduce((n, a) => n + (a.activity?.[key] ?? 0), 0);
  const waiting = sum('waiting');
  const blocked = sum('blocked');
  const chips: { id: View; label: string }[] = [
    { id: 'all', label: 'All' },
    ...(counted ? [{ id: 'waiting' as const, label: 'Waiting on you' }, { id: 'blocked' as const, label: 'Blocked this week' }] : []),
    ...(pairings ? [{ id: 'unpaired' as const, label: 'Not paired' }] : []),
  ];

  let body: React.ReactNode;
  if (agents === null) {
    body = failed ? (
      <Card hover={false}>
        <EmptyState
          icon={Bot}
          title="The agent list did not load"
          description="Your agents and their rules are not affected."
          action={<button type="button" onClick={load} className="rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm text-secondary hover:text-white">Try again</button>}
        />
      </Card>
    ) : <Card hover={false}><div className="p-5"><ListSkeleton rows={6} /></div></Card>;
  } else if (all.length === 0) {
    body = (
      <Card hover={false}>
        <EmptyState
          icon={Bot}
          title="No agents yet"
          description="An agent shows up here with the first action it sends."
          action={<Link href="/setup" className="text-sm font-medium text-brand hover:underline">Connect your first agent</Link>}
        />
      </Card>
    );
  } else {
    body = (
      <>
        <Card hover={false} className="mb-6">
          <div className={`grid grid-cols-2 gap-x-6 gap-y-4 p-5 sm:grid-cols-3 ${pairings ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
            <StatCompact label="Agents" value={all.length} />
            <StatCompact label="Active today" value={all.filter((a) => isWithinDays(a.last_active, 1)).length} />
            <StatCompact label="Waiting on you" value={counted ? waiting : 'Not loaded'} color={waiting ? 'text-brand' : undefined} />
            <StatCompact label={`Blocked, ${FLEET_WINDOW_DAYS} days`} value={counted ? blocked : 'Not loaded'} color={blocked ? 'text-error' : undefined} />
            {pairings && <StatCompact label="Not paired" value={all.filter(unpaired).length} />}
          </div>
        </Card>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          {chips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              aria-pressed={view === chip.id}
              onClick={() => setView(chip.id)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${view === chip.id ? 'border-brand/30 bg-brand/10 text-brand' : 'border-border bg-surface-tertiary text-secondary hover:border-border-hover'}`}
            >
              {chip.label}
            </button>
          ))}
          <label className="ml-auto flex cursor-pointer items-center gap-2 text-xs text-tertiary">
            <input type="checkbox" checked={showTest} onChange={(e) => setShowTest(e.target.checked)} className="accent-brand" />
            Show test agents
          </label>
        </div>
        <ListControlsBar columns={COLUMNS} controls={controls} searchPlaceholder="Name or ID" />
        {counted && <p className="mb-2 text-xs text-tertiary">Actions, success and blocked count the last {FLEET_WINDOW_DAYS} days.</p>}

        {active.length > 0
          ? <AgentTable rows={active} pairings={pairings} counted={counted} />
          : (
            <Card hover={false}>
              <EmptyState
                title={quiet.length > 0 ? 'No active agent matches' : 'No agent matches'}
                description={view === 'waiting' && !controls.search ? 'Nothing is waiting for your answer.' : quiet.length > 0 ? 'See the quiet agents below.' : undefined}
              />
            </Card>
          )}

        {quiet.length > 0 && (
          <div className="mt-6">
            <CollapsibleSection
              id="fleet-quiet"
              icon={Moon}
              iconClassName="text-tertiary"
              title={`Quiet agents, nothing in the last ${QUIET_AFTER_DAYS} days`}
              count={quiet.length}
              defaultOpen={false}
              forceOpen={controls.search.trim() !== ''}
            >
              <AgentTable rows={quiet} pairings={pairings} counted={counted} />
            </CollapsibleSection>
          </div>
        )}
      </>
    );
  }

  return (
    <PageLayout
      title="Agents"
      subtitle="Who is acting, what was stopped, and what waits for you"
      breadcrumbs={['Agents', 'All agents']}
      agentPicker={{ agentId: null, onPick: (id) => { if (id) router.push(fleetPath(id)); } }}
      actions={(
        <button
          type="button"
          onClick={load}
          className="flex items-center gap-2 rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm text-secondary transition-colors hover:border-border-hover hover:text-white"
        >
          <RotateCw size={14} className={refreshing ? 'motion-safe:animate-spin' : ''} />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      )}
    >
      {failed && agents !== null && (
        <p role="status" className="mb-4 rounded-lg border border-warning/20 bg-warning-subtle px-4 py-2 text-xs text-warning">
          The last refresh failed, so this list may be out of date.
        </p>
      )}
      {agents !== null && !counted && (
        <p role="status" className="mb-4 rounded-lg border border-warning/20 bg-warning-subtle px-4 py-2 text-xs text-warning">
          The counts did not load. The list of agents is complete.
        </p>
      )}
      {body}
    </PageLayout>
  );
}
