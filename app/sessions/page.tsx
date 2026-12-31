'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import {
  Activity, RotateCw, ChevronRight, Circle,
  CheckCircle, Play, PauseCircle, Flag, XCircle, Copy,
} from 'lucide-react';
import PageLayout from '../components/PageLayout';
import { Card, CardContent } from '../components/ui/Card';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';
import { CollapsibleSection } from '../components/ui/CollapsibleSection';
import { useAgentFilter } from '../lib/AgentFilterContext';
import { useSelection } from '../lib/useSelection';
import { useSelectAllHotkey } from '../lib/useSelectAllHotkey';
import { useColumnTable, type TableColumn } from '../lib/useColumnTable';
import { ColumnFilters, ColumnSort } from '../components/ColumnControls';
import { SelectCheckbox } from '../components/selection/SelectCheckbox';
import { BulkActionBar } from '../components/selection/BulkActionBar';

function timeAgo(dateString: string) {
  const seconds = Math.floor((Date.now() - new Date(dateString).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function duration(start: string, end: string | null) {
  const ms = (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime();
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return `${h}h ${m}m`;
}

const statusBadge: Record<string, string> = {
  spawning: 'bg-zinc-500/20 text-secondary',
  ready: 'bg-info-subtle text-info',
  running: 'bg-success-subtle text-success',
  blocked: 'bg-warning-subtle text-warning',
  finished: 'bg-zinc-500/20 text-secondary',
  // Terminal aliases emitted by session_end (completed/cancelled) and the
  // hard-close path (closed) — styled like 'finished' so ended sessions don't
  // render as an unstyled grey badge.
  completed: 'bg-zinc-500/20 text-secondary',
  cancelled: 'bg-zinc-500/20 text-secondary',
  closed: 'bg-zinc-500/20 text-secondary',
  failed: 'bg-error-subtle text-error',
};

// Statuses the "Finished" filter rolls up (any non-failed terminal state).
const FINISHED_STATUSES = ['finished', 'completed', 'closed', 'cancelled'];
// All terminal statuses — a session in any of these has ended, so its duration
// is frozen at updated_at. Includes 'failed' so OpenClaw 'completed' / 'failed'
// sessions stop showing an ever-growing live duration.
const TERMINAL_STATUSES = ['finished', 'failed', 'closed', 'completed', 'cancelled'];
const FILTERS = ['all', 'running', 'blocked', 'failed', 'finished'];
/** How many rows go on screen at a time. Sorting and filters work on all of them. */
const ROWS = 100;

const at = (iso: unknown) => Date.parse(String(iso ?? '')) || null;
/** The end of a session that is over, or null while its duration still grows. */
const endOf = (s: any): string | null => (TERMINAL_STATUSES.includes(s.status) ? s.updated_at : null);
const lengthOf = (s: any): number | null => {
  const start = at(s.created_at);
  return start === null ? null : (at(endOf(s)) ?? Date.now()) - start;
};
const HOUR = 3_600_000;
const lasted = (low: number, high: number) => (s: any) => {
  const ms = lengthOf(s);
  return ms !== null && ms >= low && ms < high;
};
const activeWithin = (hours: number) => (s: any) => {
  const last = at(s.last_activity);
  return last !== null && Date.now() - last <= hours * HOUR;
};

const COLUMNS: TableColumn<any>[] = [
  {
    key: 'status', label: 'Status', sort: (s) => s.status,
    filters: [{
      key: 'status', label: 'Status', kind: 'choice', options: [
        { value: 'running', label: 'Running', test: (s) => s.status === 'running' },
        { value: 'blocked', label: 'Blocked', test: (s) => s.status === 'blocked' },
        { value: 'failed', label: 'Failed', test: (s) => s.status === 'failed' },
        { value: 'finished', label: 'Finished', test: (s) => FINISHED_STATUSES.includes(s.status) },
        { value: 'starting', label: 'Starting', test: (s) => s.status === 'spawning' || s.status === 'ready' },
      ],
    }],
  },
  {
    key: 'agent', label: 'Agent', sort: (s) => s.agent_id,
    filters: [{ key: 'agent_text', label: 'Agent or session ID contains', kind: 'text', text: (s) => `${s.agent_id} ${s.id}` }],
  },
  {
    key: 'workspace', label: 'Workspace', sort: (s) => s.workspace || null,
    filters: [{ key: 'workspace', label: 'Workspace contains', kind: 'text', text: (s) => s.workspace || '' }],
  },
  {
    key: 'actions', label: 'Actions', sort: (s) => Number(s.action_count) || 0, first: 'desc',
    filters: [{ key: 'min_actions', label: 'At least this many actions', kind: 'min', value: (s) => Number(s.action_count) || 0 }],
  },
  {
    key: 'last', label: 'Last activity', sort: (s) => at(s.last_activity), first: 'desc',
    filters: [{
      key: 'last_in', label: 'When the last activity was', kind: 'choice', options: [
        { value: '1h', label: 'Last hour', test: activeWithin(1) },
        { value: '24h', label: 'Last 24 hours', test: activeWithin(24) },
        { value: '7d', label: 'Last 7 days', test: activeWithin(168) },
        { value: 'older', label: 'Longer ago', test: (s) => !activeWithin(168)(s) },
      ],
    }],
  },
  {
    key: 'duration', label: 'Duration', sort: lengthOf, first: 'desc',
    filters: [{
      key: 'lasted', label: 'How long the session lasted', kind: 'choice', options: [
        { value: '10m', label: 'Under 10 min', test: lasted(0, HOUR / 6) },
        { value: '1h', label: '10 min to 1 h', test: lasted(HOUR / 6, HOUR) },
        { value: '24h', label: '1 to 24 h', test: lasted(HOUR, 24 * HOUR) },
        { value: 'more', label: 'Over 24 h', test: lasted(24 * HOUR, Infinity) },
      ],
    }],
  },
];

export default function SessionsPage() {
  const { agentId } = useAgentFilter();
  const [sessions, setSessions] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [shown, setShown] = useState(ROWS);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState('');
  const [stale, setStale] = useState(false);

  const fetchSessions = useCallback(async () => {
    try {
      const res = await fetch(`/api/sessions?view=table${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ''}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setSessions(data.sessions || []);
        setTotal(data.total ?? data.sessions?.length ?? 0);
        setLastUpdated(new Date().toLocaleTimeString());
        setStale(false);
      } else {
        // Keep the last good list (don't flicker the poll), but mark it stale so the
        // displayed data isn't silently presented as live.
        setStale(true);
      }
    } catch (error) {
      console.error('Failed to fetch sessions:', error);
      setStale(true);
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    fetchSessions();
    const interval = setInterval(fetchSessions, 30000);
    return () => clearInterval(interval);
  }, [fetchSessions]);

  const table = useColumnTable(sessions, COLUMNS);
  const filterStatus = table.values.status || 'all';
  const visible = useMemo(() => table.rows.slice(0, shown), [table.rows, shown]);
  // Another order or another filter starts at the top again.
  useEffect(() => { setShown(ROWS); }, [table.sort, table.values, agentId]);

  // Selection is built over the filtered and sorted rows on screen so
  // "select all" and bulk actions only ever touch what's currently visible.
  const selection = useSelection<any>(visible, (s) => s.id);
  useSelectAllHotkey(selection.toggleAll);

  // A column filter or the periodic refetch can shrink the
  // visible set out from under an existing selection — drop any now-invisible
  // ids so a bulk action never operates on a hidden/stale row.
  useEffect(() => {
    const visibleIds = new Set(visible.map((s) => s.id));
    const pruned = selection.selectedIds.filter((id) => visibleIds.has(id));
    if (pruned.length !== selection.selectedIds.length) {
      selection.setSelected(pruned);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const stats = {
    total,
    running: sessions.filter((s) => s.status === 'running').length,
    blocked: sessions.filter((s) => s.status === 'blocked').length,
    failed: sessions.filter((s) => s.status === 'failed').length,
  };

  return (
    <PageLayout
      title="Agent Sessions"
      subtitle="Track active sessions, detect stalls, monitor health"
      breadcrumbs={['Agents', 'Sessions']}
      maturity="beta"
      actions={
        <>
          <BulkActionBar
            count={selection.count}
            actions={[{
              id: 'copy',
              label: 'Copy IDs',
              icon: Copy,
              onClick: () => {
                const visibleIds = new Set(visible.map((s) => s.id));
                const ids = selection.selectedIds.filter((id) => visibleIds.has(id));
                navigator.clipboard?.writeText(ids.join('\n'));
              },
            }]}
            onClear={selection.clear}
          />
          <button
            onClick={() => { setLoading(true); fetchSessions(); }}
            className="flex items-center gap-2 px-3 py-1.5 text-sm text-secondary hover:text-white bg-surface-tertiary border border-white/[0.06] rounded-lg hover:border-white/[0.12] transition-colors duration-150"
          >
            <RotateCw size={14} className={loading ? 'motion-safe:animate-spin' : ''} />
            Refresh
          </button>
        </>
      }
    >
      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
        <Card hover={false}>
          <div className="p-4 text-center">
            <div className="text-2xl font-semibold text-white">{stats.total}</div>
            <div className="text-xs text-tertiary mt-1">Total Sessions</div>
          </div>
        </Card>
        <Card hover={false}>
          <div className="p-4 text-center">
            <div className="text-2xl font-semibold text-success">{stats.running}</div>
            <div className="text-xs text-tertiary mt-1">Running</div>
          </div>
        </Card>
        <Card hover={false}>
          <div className="p-4 text-center">
            <div className="text-2xl font-semibold text-warning">{stats.blocked}</div>
            <div className="text-xs text-tertiary mt-1">Blocked</div>
          </div>
        </Card>
        <Card hover={false}>
          <div className="p-4 text-center">
            <div className="text-2xl font-semibold text-error">{stats.failed}</div>
            <div className="text-xs text-tertiary mt-1">Failed</div>
          </div>
        </Card>
      </div>

      {/* Filters */}
      <div className="mb-6 flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f}
            aria-pressed={f === 'all' ? !table.filtered : filterStatus === f}
            onClick={() => (f === 'all' ? table.setFilters({}) : table.setFilter('status', f))}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors duration-150 capitalize ${
              (f === 'all' ? !table.filtered : filterStatus === f)
                ? 'bg-brand/10 border-brand text-brand'
                : 'bg-surface-secondary border-white/5 text-secondary hover:text-white'
            }`}
          >
            {f === 'all' ? 'All' : f}
          </button>
        ))}
        {lastUpdated && (
          <span className={`ml-auto text-[10px] ${stale ? 'text-warning' : 'text-disabled'}`}>
            {stale ? `Stale, last updated ${lastUpdated}` : `Updated ${lastUpdated}`}
          </span>
        )}
      </div>

      {/* Sessions Table */}
      <CollapsibleSection
        id="sessions.list"
        title="Sessions"
        icon={Activity}
        count={table.rows.length}
        controls={!loading && (table.filtered || total > sessions.length) ? (
          <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-tertiary">
            {total > sessions.length && <span>The newest {sessions.length} of {total} sessions.</span>}
            {table.filtered && (
              <span role="status">
                {table.rows.length} of {sessions.length} match.{' '}
                <button type="button" onClick={() => table.setFilters({})} className="font-medium text-brand hover:underline">Clear filters</button>
              </span>
            )}
          </div>
        ) : undefined}
      >
      <Card hover={false}>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 space-y-4">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-16 w-full rounded-lg" />
              ))}
            </div>
          ) : sessions.length === 0 ? (
            <div className="p-12">
              <EmptyState
                icon={Activity}
                title="No sessions found"
                description="Sessions will appear here once agents start running."
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="text-[10px] uppercase tracking-widest text-tertiary font-semibold">
                    <th className="pl-6 pr-3 py-4 w-8"><SelectCheckbox checked={selection.allSelected} onToggle={() => selection.toggleAll()} label="Select all" /></th>
                    {COLUMNS.map((c) => (
                      <th key={c.key} className="px-3 pb-2 pt-4" aria-sort={table.sort?.key === c.key ? (table.sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                        <ColumnSort column={c} table={table} />
                      </th>
                    ))}
                    <th className="px-3 py-4 text-right">View</th>
                  </tr>
                  <tr className="border-b border-white/5">
                    <td />
                    {COLUMNS.map((c) => (
                      <td key={c.key} className={`px-3 pb-3 ${c.key === 'workspace' ? 'min-w-36' : 'min-w-[7.5rem]'}`}><ColumnFilters column={c} table={table} /></td>
                    ))}
                    <td />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {table.rows.length === 0 && (
                    <tr>
                      <td colSpan={COLUMNS.length + 2} className="px-3 py-12 text-center text-sm text-secondary">No session matches these filters.</td>
                    </tr>
                  )}
                  {visible.map((session) => (
                    <tr key={session.id} data-entity-type="session" data-entity-id={session.id} data-entity-status={session.status} className="hover:bg-white/[0.02] transition-colors group">
                      <td className="pl-6 pr-3"><SelectCheckbox checked={selection.isSelected(session.id)} onToggle={(e) => { e.stopPropagation(); selection.selectClick(session.id, e.shiftKey); }} label="Select row" /></td>
                      <td className="px-3 py-4">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium capitalize ${statusBadge[session.status] || 'bg-zinc-500/20 text-secondary'}`}>
                          {session.status}
                        </span>
                      </td>
                      <td className="px-3 py-4">
                        <Link href={`/sessions/${session.id}`} className="group/name">
                          <div className="text-sm font-medium text-white group-hover/name:text-brand transition-colors">{session.agent_id}</div>
                          <div className="text-[10px] text-tertiary mt-0.5">{session.id}</div>
                        </Link>
                      </td>
                      <td className="px-3 py-4">
                        <span className="text-xs text-secondary">{session.workspace || '-'}</span>
                      </td>
                      <td className="px-3 py-4">
                        <span className="text-xs text-secondary tabular-nums">{session.action_count ?? 0}</span>
                      </td>
                      <td className="px-3 py-4">
                        <span className="text-xs text-secondary">
                          {session.last_activity ? timeAgo(session.last_activity) : '-'}
                        </span>
                      </td>
                      <td className="px-3 py-4">
                        <span className="text-xs text-secondary">
                          {session.created_at ? duration(session.created_at, endOf(session)) : '-'}
                        </span>
                      </td>
                      <td className="px-3 py-4 text-right">
                        <Link
                          href={`/sessions/${session.id}`}
                          className="inline-flex items-center gap-1.5 text-xs text-brand hover:text-brand/80 transition-colors"
                        >
                          View <ChevronRight size={14} />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {table.rows.length > visible.length && (
                <div className="flex flex-wrap items-center justify-center gap-3 border-t border-border px-4 py-4 text-xs text-tertiary">
                  <span>{visible.length} of {table.rows.length} shown</span>
                  <button
                    type="button"
                    onClick={() => setShown((n) => n + ROWS)}
                    className="rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 font-medium text-secondary transition-colors hover:border-border-hover hover:text-white"
                  >
                    Show {Math.min(ROWS, table.rows.length - visible.length)} more
                  </button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      </CollapsibleSection>
    </PageLayout>
  );
}
