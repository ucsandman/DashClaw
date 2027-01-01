'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowRight, Bot, ChevronRight, Fingerprint, RotateCw, Shield, Activity, Zap } from 'lucide-react';
import CopyButton from '../../decisions/[actionId]/_components/CopyButton';
import PageLayout from '../../components/PageLayout';
import { Badge } from '../../components/ui/Badge';
import { Card } from '../../components/ui/Card';
import { EmptyState } from '../../components/ui/EmptyState';
import { ListSkeleton } from '../../components/ui/Skeleton';
import { StatCompact } from '../../components/ui/Stat';
import { useEffectiveRole } from '../../hooks/useEffectiveRole';
import { useAgentFilter } from '../../lib/AgentFilterContext';
import { ACTION_STATE_LABELS, isActionState } from '../../lib/action-lifecycle';
import {
  ago, agentIdFromSegment, agentSuccess, fleetPath, pairingOf, policyReach, FLEET_WINDOW_DAYS,
} from '../../lib/agent-fleet';
import { baseAgentId } from '../../lib/agent-identity-resolve';
import { readAction } from '../../lib/decision-readout';
import { formatCost } from '../../lib/formatCost';
import { effectiveAction, parseRules, type EffectiveAction } from '../../lib/guardrails/short-list';
import { isDemoMode } from '../../lib/isDemoMode';
import { describePolicyScope } from '../../lib/policy-modes/contract';
import { useRefreshOnReturn } from '../../lib/useRefreshOnReturn';

type Row = Record<string, any>;
type Tab = 'decisions' | 'policies' | 'sessions' | 'identity';

const TABS: { id: Tab; label: string }[] = [
  { id: 'decisions', label: 'Decisions' },
  { id: 'policies', label: 'Policies' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'identity', label: 'Identity' },
];

const DECISION_VIEWS = [
  { status: '', label: 'All', empty: 'This agent has no recorded actions.' },
  { status: 'pending_approval', label: 'Waiting', empty: 'Nothing is waiting for your answer.' },
  { status: 'blocked', label: 'Blocked', empty: 'No action of this agent was blocked.' },
  { status: 'failed', label: 'Failed', empty: 'No action of this agent failed or was denied.' },
];

const PAGE_SIZE = 20;

const STATUS_VARIANT: Record<string, string> = {
  completed: 'success', running: 'info', pending: 'info', pending_approval: 'brand', failed: 'error', blocked: 'error',
};

const VERDICT: Record<EffectiveAction, { label: string; variant: string }> = {
  block: { label: 'Blocks', variant: 'error' },
  require_approval: { label: 'Asks you first', variant: 'brand' },
  warn: { label: 'Warns', variant: 'warning' },
  allow: { label: 'Allows', variant: 'success' },
  other: { label: 'Records', variant: 'default' },
};

const REACH_LABEL = {
  every: 'Every agent',
  named: 'This agent',
  parent: 'Its parent agent, so this one too',
  unverified: 'Every agent without a verified identity',
} as const;

const CHIP = 'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors';
const CHIP_ON = 'border-brand/30 bg-brand/10 text-brand';
const CHIP_OFF = 'border-border bg-surface-tertiary text-secondary hover:border-border-hover';
const LINK = 'inline-flex items-center gap-1.5 text-xs font-medium text-brand hover:underline';

async function getJson(url: string): Promise<Row> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

/** Loads one address, again when it or `version` changes. Null means that it is not needed yet. */
function useJson(url: string | null, version: number) {
  const [state, setState] = useState<{ url: string | null; data: Row | null; failed: boolean }>({ url: null, data: null, failed: false });
  useEffect(() => {
    if (!url) return;
    let gone = false;
    getJson(url)
      .then((data) => { if (!gone) setState({ url, data, failed: false }); })
      .catch((error) => {
        console.error('Failed to load:', error);
        // A failed refresh keeps the last good answer for the same address.
        if (!gone) setState((prev) => ({ url, data: prev.url === url ? prev.data : null, failed: true }));
      });
    return () => { gone = true; };
  }, [url, version]);
  return state.url === url ? state : { url, data: null, failed: false };
}

function Loading({ failed, what }: { failed: boolean; what: string }) {
  if (!failed) return <div className="p-5"><ListSkeleton rows={4} /></div>;
  return <EmptyState title={`${what} did not load`} description="Press Refresh to try again. Nothing about this agent changed." />;
}

function DecisionRow({ action }: { action: Row }) {
  const read = readAction(action.declared_goal);
  const status = String(action.status ?? '');
  const label = isActionState(status) ? ACTION_STATE_LABELS[status] : status || 'Not recorded';
  const risk = Number(action.risk_score) || 0;
  return (
    <li data-entity-type="decision" data-entity-id={action.action_id} data-entity-status={status}>
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 transition-colors hover:bg-white/[0.02] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-brand/60 [&::-webkit-details-marker]:hidden">
          <ChevronRight size={14} className="shrink-0 text-tertiary transition-transform group-open:rotate-90" aria-hidden="true" />
          <span className="min-w-0 basis-[calc(100%-2rem)] truncate text-sm text-white sm:flex-1 sm:basis-0">{read.headline || action.action_type}</span>
          <Badge variant={STATUS_VARIANT[status]} size="xs">{label}</Badge>
          <span className={`text-xs tabular-nums ${risk >= 70 ? 'text-error' : 'text-tertiary'}`}>Risk {risk}</span>
          <span className="text-xs tabular-nums text-tertiary sm:w-16 sm:text-right">{ago(action.timestamp_start)}</span>
        </summary>
        <div className="space-y-3 px-4 pb-4 sm:pl-11">
          {read.text && (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-3">
                <span className="text-xs text-tertiary">{read.kind === 'command' ? 'The command' : read.kind === 'file' ? `${read.tool}, on this file` : 'What it asked for'}</span>
                <CopyButton text={read.text} />
              </div>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-primary p-3 font-mono text-xs text-secondary">{read.display}</pre>
            </div>
          )}
          {action.reasoning && (
            <div>
              <div className="mb-1 text-xs text-tertiary">The agent&rsquo;s reason</div>
              <p className="whitespace-pre-wrap break-words text-sm text-secondary">{action.reasoning}</p>
            </div>
          )}
          <Link href={`/decisions/${encodeURIComponent(action.action_id)}`} className={LINK}>
            Open the full decision <ArrowRight size={12} />
          </Link>
        </div>
      </details>
    </li>
  );
}

function DecisionsTab({ agentId, version }: { agentId: string; version: number }) {
  const [view, setView] = useState(DECISION_VIEWS[0]!);
  const query = new URLSearchParams({ agent_id: agentId, limit: String(PAGE_SIZE) });
  if (view.status) query.set('status', view.status);
  const { data, failed } = useJson(`/api/actions?${query}`, version);
  const actions: Row[] = data?.actions ?? [];
  const more = new URLSearchParams({ agent_id: agentId });
  if (view.status) more.set('status', view.status);
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {DECISION_VIEWS.map((v) => (
          <button key={v.label} type="button" aria-pressed={v === view} onClick={() => setView(v)} className={`${CHIP} ${v === view ? CHIP_ON : CHIP_OFF}`}>
            {v.label}
          </button>
        ))}
      </div>
      <Card hover={false}>
        {!data ? <Loading failed={failed} what="The decisions" />
          : actions.length === 0 ? <EmptyState icon={Zap} title={view.empty} />
          : (
            <>
              <ul className="divide-y divide-border">
                {actions.map((a) => <DecisionRow key={a.action_id} action={a} />)}
              </ul>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-tertiary">
                <span>{Number(data.total) > actions.length ? `The newest ${actions.length} of ${data.total}` : `${actions.length} in all`}</span>
                <Link href={`/decisions?${more}`} className={LINK}>See them in Decisions <ArrowRight size={12} /></Link>
              </div>
            </>
          )}
      </Card>
    </>
  );
}

function PoliciesTab({ agentId, version }: { agentId: string; version: number }) {
  const { data, failed } = useJson(`/api/policies?agent_id=${encodeURIComponent(agentId)}&include=stops`, version);
  if (!data) return <Card hover={false}><Loading failed={failed} what="The policies" /></Card>;
  const stops: Record<string, number> | null = data.stops ?? null;
  const policies: Row[] = (data.policies ?? []).filter((p: Row) => Number(p.active) === 1);
  const off = (data.policies ?? []).length - policies.length;
  return (
    <Card hover={false}>
      {policies.length === 0 ? (
        <EmptyState
          icon={Shield}
          title="No policy that is on covers this agent"
          description="Its actions are recorded, and no rule of yours stops them."
          action={<Link href="/policies" className={LINK}>Open Policies <ArrowRight size={12} /></Link>}
        />
      ) : (
        <ul className="divide-y divide-border">
          {policies.map((p) => {
            const action = effectiveAction(p.policy_type, parseRules(p.rules));
            const verdict = VERDICT[action];
            const reach = policyReach({ policy_type: p.policy_type, agent_ids: p.agent_ids }, agentId);
            const stopped = stops?.[p.id] ?? 0;
            return (
              <li key={p.id} data-entity-type="policy" data-entity-id={p.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-1 basis-60">
                  <Link href={`/policies?policy=${encodeURIComponent(p.id)}`} className="text-sm font-medium text-white hover:underline">{p.name}</Link>
                  <p className="mt-0.5 break-words text-xs text-secondary">{describePolicyScope({ id: p.id, name: p.name, policy_type: p.policy_type, rules: p.rules })}</p>
                  {reach && <p className="mt-1 text-[11px] text-tertiary">Applies to: {REACH_LABEL[reach]}</p>}
                </div>
                <div className="flex items-center gap-3">
                  {stops && (action === 'block' || action === 'require_approval') && (
                    <span className="text-xs tabular-nums text-tertiary" title="Counts each action of this agent that was blocked or held while this policy matched.">
                      {stopped === 0 ? `No stops in ${FLEET_WINDOW_DAYS} days` : `${stopped} ${stopped === 1 ? 'stop' : 'stops'} in ${FLEET_WINDOW_DAYS} days`}
                    </span>
                  )}
                  <Badge variant={verdict.variant} size="xs">{verdict.label}</Badge>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {(off > 0 || policies.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-tertiary">
          <span>{off > 0 ? `${off} more ${off === 1 ? 'is' : 'are'} turned off` : `${policies.length} on`}</span>
          <Link href="/policies" className={LINK}>Change them in Policies <ArrowRight size={12} /></Link>
        </div>
      )}
    </Card>
  );
}

function SessionsTab({ agentId, version }: { agentId: string; version: number }) {
  const { data, failed } = useJson(`/api/sessions?agent_id=${encodeURIComponent(agentId)}&limit=${PAGE_SIZE}`, version);
  const sessions: Row[] = data?.sessions ?? [];
  return (
    <Card hover={false}>
      {!data ? <Loading failed={failed} what="The sessions" />
        : sessions.length === 0 ? <EmptyState icon={Activity} title="No sessions" description="This agent has not opened a session. Its actions are recorded all the same." />
        : (
          <ul className="divide-y divide-border">
            {sessions.map((s) => (
              <li key={s.id}>
                <Link href={`/sessions/${encodeURIComponent(s.id)}`} data-entity-type="session" data-entity-id={s.id} data-entity-status={s.status} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3 transition-colors hover:bg-white/[0.02] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-brand/60">
                  <span className="min-w-0 flex-1 basis-40 truncate text-sm text-white">{s.workspace || s.id}</span>
                  <Badge variant={s.status === 'running' ? 'success' : s.status === 'blocked' ? 'warning' : s.status === 'failed' ? 'error' : 'default'} size="xs">{s.status}</Badge>
                  <span className="text-xs tabular-nums text-tertiary">{Number(s.action_count) || 0} actions</span>
                  <span className="text-xs tabular-nums text-tertiary">{ago(s.last_activity ?? s.updated_at ?? s.created_at)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
    </Card>
  );
}

function IdentityTab({ agentId, version }: { agentId: string; version: number }) {
  const { isAdmin, settled } = useEffectiveRole();
  const mayRead = isAdmin || isDemoMode();
  const { data, failed } = useJson(mayRead ? '/api/identities' : null, version);
  if (settled && !mayRead) {
    return <Card hover={false}><EmptyState icon={Fingerprint} title="Only an admin can see pairings" /></Card>;
  }
  if (!data) return <Card hover={false}><Loading failed={failed} what="The identity" /></Card>;

  const identities: Row[] = data.identities ?? [];
  const pairing = pairingOf(agentId, new Set(identities.map((i) => i.agent_id)));
  const holder = pairing === 'none' ? null : identities.find((i) => i.agent_id === (pairing === 'paired' ? agentId : baseAgentId(agentId)));
  const facts: [string, string][] = holder ? [
    ...(pairing === 'parent' ? [['Paired agent', holder.agent_id] as [string, string]] : []),
    ['Permission level', holder.permission_level || 'Not set'],
    ['Key type', holder.algorithm || 'Not recorded'],
    ['Paired', holder.created_at ? new Date(holder.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Not recorded'],
  ] : [];
  return (
    <Card hover={false}>
      <div className="p-5">
        <div className="flex items-center gap-2">
          <Fingerprint size={16} className="text-tertiary" aria-hidden="true" />
          <h2 className="text-sm font-medium text-white">
            {pairing === 'paired' ? 'This agent is paired' : pairing === 'parent' ? 'Its parent agent is paired' : 'This agent is not paired'}
          </h2>
        </div>
        <p className="mt-2 max-w-2xl text-sm text-secondary">
          {pairing === 'paired' ? 'It has a key of its own to sign its actions with.'
            : pairing === 'parent' ? 'This is a sub agent. It has no key of its own and works under its parent agent.'
            : 'Any client with an API key of this workspace can send actions under this name. Pairing gives the agent a key of its own.'}
        </p>
        {facts.length > 0 && (
          <dl className="mt-4 grid gap-3 sm:grid-cols-2">
            {facts.map(([term, value]) => (
              <div key={term}>
                <dt className="text-xs text-tertiary">{term}</dt>
                <dd className="mt-0.5 break-words text-sm text-secondary">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        <Link href="/identities" className={`${LINK} mt-4`}>Manage on Identities <ArrowRight size={12} /></Link>
      </div>
    </Card>
  );
}

export default function AgentPage() {
  const params = useParams<{ agentId: string }>();
  const agentId = agentIdFromSegment(params?.agentId);
  const router = useRouter();
  const { setAgentId } = useAgentFilter();
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  useRefreshOnReturn(refresh);

  const id = encodeURIComponent(agentId);
  // Test agents too: a link to one has to open it.
  const roster = useJson('/api/agents?include_synthetic=true', version);
  const week = useJson(`/api/actions?agent_id=${id}&days=${FLEET_WINDOW_DAYS}&limit=1`, version);
  const pending = useJson(`/api/actions?agent_id=${id}&status=pending_approval&limit=1`, version);
  const alerts = useJson(`/api/signals?agent_id=${id}`, version);

  const [tab, setTab] = useState<Tab>('decisions');
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});

  const agent = (roster.data?.agents as Row[] | undefined)?.find((a) => a.agent_id === agentId);
  const name = agent?.agent_name || agentId;
  const parent = baseAgentId(agentId);
  const stats: Row | null = week.data?.stats ?? null;
  const success = agentSuccess(stats);
  const waiting = Number(pending.data?.total) || 0;
  const signals: Row[] = alerts.data?.signals ?? [];
  // Unknown only when both sources answered and neither has heard of it.
  const unknown = !!roster.data && !agent && !!pending.data && waiting === 0 && !!week.data && !(Number(week.data.total) > 0);

  const onTabKey = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(TABS.findIndex((t) => t.id === tab) + step + TABS.length) % TABS.length]!;
    setTab(next.id);
    tabRefs.current[next.id]?.focus();
  };

  return (
    <PageLayout
      title={name}
      breadcrumbs={['Agents', <Link key="all" href="/fleet" className="hover:text-white">All agents</Link>, name]}
      agentPicker={{ agentId, onPick: (picked) => router.push(picked ? fleetPath(picked) : '/fleet') }}
      actions={(
        <button
          type="button"
          onClick={refresh}
          className="flex items-center gap-2 rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm text-secondary transition-colors hover:border-border-hover hover:text-white"
        >
          <RotateCw size={14} />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      )}
    >
      {unknown ? (
        <Card hover={false}>
          <EmptyState
            icon={Bot}
            title="No agent with this ID has sent anything"
            description={<span className="break-all font-mono">{agentId}</span>}
            action={<Link href="/fleet" className={LINK}>See all agents <ArrowRight size={12} /></Link>}
          />
        </Card>
      ) : (
        <>
          <Card hover={false} className="mb-4">
            <div className="flex flex-wrap items-start justify-between gap-4 p-5">
              <div className="min-w-0 flex-1 basis-72">
                <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-tertiary">Right now</h2>
                <p className="mt-2 text-base font-medium text-white">
                  {!pending.data ? (pending.failed ? 'What waits for you did not load.' : 'Checking what waits for you.')
                    : waiting === 0 ? 'Nothing waits for you.'
                    : waiting === 1 ? '1 action waits for your answer.' : `${waiting} actions wait for your answer.`}
                </p>
                <p className="mt-1 text-sm text-secondary">
                  {agent ? `Last action ${ago(agent.last_active) ?? 'not recorded'}.` : ''}
                </p>
                {parent && (
                  <p className="mt-1 text-sm text-secondary">
                    Sub agent of <Link href={fleetPath(parent)} className="text-brand hover:underline">{parent}</Link>.
                  </p>
                )}
                {signals.length > 0 && (
                  <ul className="mt-3 space-y-1.5">
                    {signals.slice(0, 3).map((s, i) => (
                      <li key={i} className="flex items-start gap-2 text-xs text-secondary">
                        <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${s.severity === 'red' ? 'bg-status-error' : s.severity === 'info' ? 'bg-status-info' : 'bg-status-warning'}`} aria-hidden="true" />
                        <span className="min-w-0 break-words"><span className="sr-only">{s.severity === 'red' ? 'Urgent: ' : s.severity === 'info' ? 'Activity: ' : 'Warning: '}</span>{s.label}</span>
                      </li>
                    ))}
                    {signals.length > 3 && <li><Link href={`/decisions?agent_id=${id}`} className={LINK}>See {signals.length - 3} more in Decisions <ArrowRight size={12} /></Link></li>}
                  </ul>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {waiting > 0 && (
                  <Link
                    href={`/approvals?agent=${id}`}
                    onClick={() => setAgentId(agentId)}
                    className="inline-flex items-center gap-2 rounded-lg bg-brand px-3 py-1.5 text-sm font-medium text-surface-primary transition-colors hover:bg-brand-hover"
                  >
                    Answer in Approvals <ArrowRight size={14} />
                  </Link>
                )}
                <CopyButton text={agentId} label="Copy ID" />
              </div>
            </div>
          </Card>

          <Card hover={false} className="mb-6">
            <div className="grid grid-cols-2 gap-x-6 gap-y-4 p-5 sm:grid-cols-3 lg:grid-cols-5">
              {stats ? (
                <>
                  <StatCompact label={`Actions, ${FLEET_WINDOW_DAYS} days`} value={Number(stats.total) || 0} />
                  <div title={success.title}><StatCompact label="Success" value={success.label} /></div>
                  <StatCompact label="Blocked" value={Number(stats.blocked) || 0} color={Number(stats.blocked) ? 'text-error' : undefined} />
                  <div title="Actions with a risk score of 70 or more"><StatCompact label="High risk" value={Number(stats.high_risk) || 0} /></div>
                  <div title="Added up from what the agent reported"><StatCompact label="Reported cost" value={formatCost(Number(stats.total_cost) || 0)} /></div>
                </>
              ) : (
                <p className="col-span-full text-sm text-tertiary">{week.failed ? 'The numbers did not load. Press Refresh to try again.' : 'Loading the last week.'}</p>
              )}
            </div>
          </Card>

          <div role="tablist" aria-label="About this agent" onKeyDown={onTabKey} className="mb-4 flex gap-1 overflow-x-auto border-b border-border">
            {TABS.map((t) => (
              <button
                key={t.id}
                ref={(el) => { tabRefs.current[t.id] = el; }}
                type="button"
                role="tab"
                id={`agent-tab-${t.id}`}
                aria-selected={tab === t.id}
                aria-controls="agent-panel"
                tabIndex={tab === t.id ? 0 : -1}
                onClick={() => setTab(t.id)}
                className={`shrink-0 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${tab === t.id ? 'border-brand text-white' : 'border-transparent text-tertiary hover:text-secondary'}`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" id="agent-panel" aria-labelledby={`agent-tab-${tab}`}>
            {tab === 'decisions' && <DecisionsTab key={agentId} agentId={agentId} version={version} />}
            {tab === 'policies' && <PoliciesTab agentId={agentId} version={version} />}
            {tab === 'sessions' && <SessionsTab agentId={agentId} version={version} />}
            {tab === 'identity' && <IdentityTab agentId={agentId} version={version} />}
          </div>
        </>
      )}
    </PageLayout>
  );
}
