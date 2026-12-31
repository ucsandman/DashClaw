'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Bot, ChevronRight, CornerDownRight, Moon, RotateCw } from 'lucide-react';
import PageLayout from '../components/PageLayout';
import { ColumnFilters, ColumnPanel, ColumnSort } from '../components/ColumnControls';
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
import { useColumnTable, type ColumnTable, type TableColumn } from '../lib/useColumnTable';
import { useRefreshOnReturn } from '../lib/useRefreshOnReturn';

interface AgentRow {
  agent_id: string;
  agent_name?: string | null;
  last_active?: string | null;
  activity?: AgentActivity | null;
}

const PAIRING_BADGE: Record<Pairing, { label: string; variant: string; title: string }> = {
  paired: { label: 'Paired', variant: 'success', title: 'This agent signs its actions with its own key.' },
  parent: { label: 'From parent', variant: 'info', title: 'A sub agent. Its parent agent is paired.' },
  none: { label: 'Not paired', variant: 'warning', title: 'Nothing proves that actions under this name come from this agent.' },
};

const nameOf = (a: AgentRow) => a.agent_name || a.agent_id;

const lastAt = (a: AgentRow) => Date.parse(a.last_active ?? '') || null;
const goalOf = (a: AgentRow) => (a.activity?.last_goal ? readAction(a.activity.last_goal).headline : '');

const someOrNone = (count: (a: AgentRow) => number) => [
  { value: 'some', label: 'Some', test: (a: AgentRow) => count(a) > 0 },
  { value: 'none', label: 'None', test: (a: AgentRow) => count(a) === 0 },
];

/**
 * Every column of the list. `counted` is false when the counts did not load, and
 * `pairings` is null until they load, or for good when this person may not read
 * them. The columns are there from the start, so that a saved view finds them.
 */
function agentColumns(pairings: ReadonlySet<string> | null, counted: boolean): TableColumn<AgentRow>[] {
  const blocked = (a: AgentRow) => a.activity?.blocked ?? 0;
  const waiting = (a: AgentRow) => a.activity?.waiting ?? 0;
  const percent = (a: AgentRow) => agentSuccess(a.activity).percent;
  const between = (low: number, high: number) => (a: AgentRow) => {
    const p = percent(a);
    return p !== null && p >= low && p <= high;
  };
  const pairing = (a: AgentRow) => pairingOf(a.agent_id, pairings ?? new Set());
  return [
    {
      key: 'name', label: 'Agent', sort: nameOf,
      filters: [{ key: 'agent_text', label: 'Agent name or ID contains', kind: 'text', text: (a) => `${nameOf(a)} ${a.agent_id}` }],
    },
    {
      key: 'last', label: 'Last action', sort: lastAt, first: 'desc',
      filters: [
        { key: 'did', label: 'Last action contains', kind: 'text', text: (a) => a.activity?.last_goal ?? '' },
        {
          key: 'last_in', label: 'When the last action was', kind: 'choice', options: [
            { value: '1', label: 'Last 24 hours', test: (a) => isWithinDays(a.last_active, 1) },
            { value: '7', label: 'Last 7 days', test: (a) => isWithinDays(a.last_active, 7) },
            { value: '30', label: 'Last 30 days', test: (a) => isWithinDays(a.last_active, 30) },
            { value: 'older', label: 'Longer ago', test: (a) => !isWithinDays(a.last_active, 30) },
          ],
        },
      ],
    },
    {
      key: 'actions', label: 'Actions', sort: (a) => a.activity?.total ?? 0, first: 'desc', off: !counted,
      filters: [{ key: 'min_actions', label: 'At least this many actions', kind: 'min', value: (a) => a.activity?.total ?? 0 }],
    },
    {
      key: 'success', label: 'Success', sort: percent, first: 'desc', off: !counted,
      filters: [{
        key: 'success', label: 'Success rate', kind: 'choice', options: [
          { value: '100', label: '100%', test: between(100, 100) },
          { value: 'mid', label: '50 to 99%', test: between(50, 99) },
          { value: 'low', label: 'Under 50%', test: between(0, 49) },
          { value: 'unknown', label: 'No rate', test: (a) => percent(a) === null },
        ],
      }],
    },
    {
      key: 'blocked', label: 'Blocked', sort: blocked, first: 'desc', off: !counted,
      filters: [{ key: 'blocked', label: 'Blocked actions', kind: 'choice', options: someOrNone(blocked) }],
    },
    {
      key: 'waiting', label: 'Needs you', sort: waiting, first: 'desc', off: !counted,
      filters: [{ key: 'waiting', label: 'Waiting for your answer', kind: 'choice', options: someOrNone(waiting) }],
    },
    {
      key: 'identity', label: 'Identity', sort: (a) => PAIRING_BADGE[pairing(a)].label, off: !pairings,
      filters: [{
        key: 'identity', label: 'Identity', kind: 'choice',
        options: (Object.keys(PAIRING_BADGE) as Pairing[]).map((value) => ({ value, label: PAIRING_BADGE[value].label, test: (a) => pairing(a) === value })),
      }],
    },
  ];
}

/** The buttons above the list are shortcuts to one column's filter. */
const SHORTCUTS: { label: string; column: string; filters: Record<string, string> }[] = [
  { label: 'Waiting on you', column: 'waiting', filters: { waiting: 'some' } },
  { label: 'Blocked this week', column: 'blocked', filters: { blocked: 'some' } },
  { label: 'Not paired', column: 'identity', filters: { identity: 'none' } },
];

const GRID = 'xl:grid xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_5.5rem_6.5rem_5.5rem_6.5rem_7.5rem_1rem] xl:items-center xl:gap-3';
const GRID_PLAIN = 'xl:grid xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_5.5rem_6.5rem_5.5rem_6.5rem_1rem] xl:items-center xl:gap-3';

/** One number of a row: labeled on a phone, under its column header elsewhere. */
function Figure({ label, title, children }: { label: string; title?: string; children: React.ReactNode }) {
  return (
    <span className="flex items-baseline gap-1.5 text-sm tabular-nums text-secondary xl:block" title={title}>
      <span className="text-xs text-tertiary xl:sr-only">{label}</span>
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
      <span className="mt-1 block min-w-0 xl:mt-0">
        <span className="block truncate text-xs text-secondary">
          {goalOf(agent)}
        </span>
        <span className="block text-[11px] text-tertiary">{ago(agent.last_active) ?? 'No action yet'}</span>
      </span>
      <span className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 xl:contents">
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
      <ChevronRight size={14} className="hidden text-tertiary xl:block" aria-hidden="true" />
    </Link>
  );
}

function AgentTable({ rows, table, pairings, counted, nested, head, empty }: {
  rows: AgentRow[];
  table: ColumnTable<AgentRow>;
  pairings: ReadonlySet<string> | null;
  counted: boolean;
  /** Puts a sub agent under its parent. Any order but the one by name is kept as it is. */
  nested: boolean;
  /** True for the table that carries the sort and filter controls. */
  head: boolean;
  empty?: React.ReactNode;
}) {
  const grid = pairings ? GRID : GRID_PLAIN;
  const columns = table.columns.filter((c) => c.key !== 'identity' || pairings);
  const ordered = nested ? groupFleetByParent(rows, (a) => a.agent_id) : rows.map((item) => ({ item, depth: 0 as const }));
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface-secondary">
      <div className="hidden border-b border-border px-4 py-2.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-tertiary xl:block">
        <div className={grid}>
          {columns.map((c) => (head ? <ColumnSort key={c.key} column={c} table={table} /> : <span key={c.key}>{c.label}</span>))}
        </div>
        {head && (
          <div role="group" aria-label="Column filters" className={`mt-2 ${grid}`}>
            {columns.map((c) => <ColumnFilters key={c.key} column={c} table={table} />)}
          </div>
        )}
      </div>
      {rows.length === 0 ? empty : (
        <ul className="divide-y divide-border">
          {ordered.map(({ item, depth }) => (
            <li key={item.agent_id}>
              <AgentRowLink agent={item} depth={depth} pairing={pairings ? pairingOf(item.agent_id, pairings) : null} counted={counted} />
            </li>
          ))}
        </ul>
      )}
    </div>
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
  const columns = useMemo(() => agentColumns(pairings, counted), [pairings, counted]);
  const table = useColumnTable(all, columns, { key: 'name', dir: 'asc' });
  const active = table.rows.filter((a) => !isQuiet(a));
  const quiet = table.rows.filter((a) => isQuiet(a));
  const nested = table.sort?.key === 'name';
  const shortcuts = SHORTCUTS.filter((s) => columns.some((c) => c.key === s.column && !c.off));
  const chosen = shortcuts.find((s) => Object.entries(s.filters).every(([key, value]) => table.values[key] === value));

  const sum = (key: 'waiting' | 'blocked') => all.reduce((n, a) => n + (a.activity?.[key] ?? 0), 0);
  const waiting = sum('waiting');
  const blocked = sum('blocked');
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
          {[{ label: 'All', filters: {} }, ...shortcuts].map((chip) => {
            const on = chip.label === 'All' ? !table.filtered : chip === chosen;
            return (
              <button
                key={chip.label}
                type="button"
                aria-pressed={on}
                onClick={() => table.setFilters(chip.filters)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${on ? 'border-brand/30 bg-brand/10 text-brand' : 'border-border bg-surface-tertiary text-secondary hover:border-border-hover'}`}
              >
                {chip.label}
              </button>
            );
          })}
          <label className="ml-auto flex cursor-pointer items-center gap-2 text-xs text-tertiary">
            <input type="checkbox" checked={showTest} onChange={(e) => setShowTest(e.target.checked)} className="accent-brand" />
            Show test agents
          </label>
        </div>
        <ColumnPanel table={table} className="mb-3 xl:hidden" />
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-tertiary">
          {counted && <span>Actions, success and blocked count the last {FLEET_WINDOW_DAYS} days.</span>}
          {table.filtered && (
            <span role="status">
              {table.rows.length} of {all.length} agents match.{' '}
              <button type="button" onClick={() => table.setFilters({})} className="font-medium text-brand hover:underline">Clear filters</button>
            </span>
          )}
        </div>

        <AgentTable
          rows={active}
          table={table}
          pairings={pairings}
          counted={counted}
          nested={nested}
          head
          empty={(
            <EmptyState
              title={quiet.length > 0 ? 'No active agent matches' : 'No agent matches'}
              description={quiet.length > 0 ? 'See the quiet agents below.' : table.values.waiting === 'some' ? 'Nothing is waiting for your answer.' : undefined}
            />
          )}
        />

        {quiet.length > 0 && (
          <div className="mt-6">
            <CollapsibleSection
              id="fleet-quiet"
              icon={Moon}
              iconClassName="text-tertiary"
              title={`Quiet agents, nothing in the last ${QUIET_AFTER_DAYS} days`}
              count={quiet.length}
              defaultOpen={false}
              forceOpen={active.length === 0 || !!table.values.agent_text?.trim()}
            >
              <AgentTable rows={quiet} table={table} pairings={pairings} counted={counted} nested={nested} head={false} />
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
