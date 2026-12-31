'use client';

import { Fragment, useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import {
  AlertTriangle, ShieldAlert, Check, X, Clock, User, Zap,
  RefreshCw, Info, Ban, Hourglass, AppWindow, BellOff,
} from 'lucide-react';
import { buildApprovalPreview, type ApprovalPreview } from '../lib/plain-language/approval-preview';
import { maskSecrets } from '../lib/plain-language/mask-secrets';
import PageLayout from '../components/PageLayout';
import { Card, CardContent } from '../components/ui/Card';
import { Badge } from '../components/ui/Badge';
import { EmptyState } from '../components/ui/EmptyState';
import { CollapsibleSection } from '../components/ui/CollapsibleSection';
import { isDemoMode } from '../lib/isDemoMode';
import { parseJsonArray as safeJsonArray } from '../lib/parseJson';
import { useEffectiveRole } from '../hooks/useEffectiveRole';
import { useRealtime } from '../hooks/useRealtime';
import { useCoalescedRefresh } from '../lib/useCoalescedRefresh';
import { useAgentFilter } from '../lib/AgentFilterContext';
import { useSelection } from '../lib/useSelection';
import { useSelectAllHotkey } from '../lib/useSelectAllHotkey';
import { useListControls, type ListColumn } from '../lib/useListControls';
import { ListControlsBar } from '../components/ListControlsBar';
import { SelectCheckbox } from '../components/selection/SelectCheckbox';
import { BulkActionBar } from '../components/selection/BulkActionBar';
import { bulkAction } from '../lib/bulkAction';
import { EntityLink } from '../components/context-menu/EntityLink';
import ApprovalFloodBanner from '../components/ApprovalFloodBanner';
import DemoHoldCard from '../components/DemoHoldCard';
import { isDemoHold } from '../lib/first-hold.js';
import ApprovalPauseBanner from '../components/ApprovalPauseBanner';
import ObserveModeBanner from '../components/ObserveModeBanner';
import { RISK_HIGH_MIN } from '../lib/riskThresholds';
import { ACTION_STATE_LABELS, isActionState, nextStates, statusForDecision } from '../lib/action-lifecycle';
import DontAskAgainPanel, { type PermissionMode, type PermissionPreview } from './_components/DontAskAgainPanel';
import ActiveGrantsStrip, { type GrantRow } from './_components/ActiveGrantsStrip';
import PlanReviewCard from './_components/PlanReviewCard';
import LivePlansSection from './_components/LivePlansSection';
import ContainmentSection from './_components/ContainmentSection';
import ActionReviewEvidence from './_components/ActionReviewEvidence';
import ApprovalHistory from './_components/ApprovalHistory';

type BannerTone = 'neutral' | 'warning';
type ApprovalDecision = 'allow' | 'deny';

interface BannerProps {
  icon: React.ElementType;
  tone: BannerTone;
  title: React.ReactNode;
  children?: React.ReactNode;
  onDismiss?: () => void;
}

// Sort-only client columns for the two approvals queues (both fetches are
// server-paginated/status-filtered already, so no filterable columns here).
const pendingColumns: ListColumn<any>[] = [
  { key: 'time', label: 'Requested', accessor: (a) => a.timestamp_start, sortable: true },
  { key: 'agent', label: 'Agent', accessor: (a) => a.agent_name || a.agent_id, sortable: true },
  { key: 'risk', label: 'Risk', accessor: (a) => a.risk_score, sortable: true },
];

const resolvedColumns: ListColumn<any>[] = [
  { key: 'time', label: 'Requested', accessor: (a) => a.timestamp_start, sortable: true },
  { key: 'agent', label: 'Agent', accessor: (a) => a.agent_name || a.agent_id, sortable: true },
];

function Banner({ icon: Icon, tone, title, children, onDismiss }: BannerProps) {
  const tones: Record<BannerTone, string> = {
    neutral: 'border-border bg-white/[0.02] text-secondary',
    warning: 'border-warning/20 bg-warning-subtle text-amber-200',
  };
  const iconTone: Record<BannerTone, string> = {
    neutral: 'text-secondary',
    warning: 'text-warning',
  };
  return (
    <div className={`mb-5 flex items-start gap-3 rounded-xl border p-4 ${tones[tone]}`}>
      <Icon size={16} className={`mt-0.5 shrink-0 ${iconTone[tone]}`} />
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-semibold uppercase tracking-[0.14em]">{title}</div>
        <p className="mt-1 text-xs text-secondary">{children}</p>
      </div>
      {onDismiss && (
        <button
          onClick={onDismiss}
          aria-label="Dismiss"
          className="shrink-0 text-lg leading-none text-tertiary transition-colors hover:text-secondary"
        >
          &times;
        </button>
      )}
    </div>
  );
}

// A background read that fails is retried within seconds, so it is not yet news.
// Past this age the list may be wrong, and the page has to say so. Between two
// 10s polls, so that the third miss in a row, at 30s, always counts.
const QUEUE_STALE_AFTER_MS = 25000;

export default function ApprovalsPage() {
  const { agentId } = useAgentFilter();
  const [pendingActions, setPendingActions] = useState<any[]>([]);
  // Pending rows past the 50 fetched (API total minus rows returned), so the
  // badge counts the whole queue and still drops as rows are resolved here.
  const [pendingOverflow, setPendingOverflow] = useState(0);
  // Single-item Deny opens an optional note for the agent before it posts.
  const [denyingId, setDenyingId] = useState<string | null>(null);
  const [denyNote, setDenyNote] = useState('');
  const [expiredActions, setExpiredActions] = useState<any[]>([]);
  const [pendingPlans, setPendingPlans] = useState<Array<{ plan: any; steps: any[] }>>([]);
  const [livePlans, setLivePlans] = useState<Array<{ plan: any; steps: any[] }>>([]);
  const [awaitingContainment, setAwaitingContainment] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [lastSuccessfulRefresh, setLastSuccessfulRefresh] = useState<string | null>(null);
  const lastSuccessAt = useRef(-Infinity);
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [linkedApproval, setLinkedApproval] = useState<string | null>(null);
  const focusedApproval = useRef<string | null>(null);
  const [clearingExpired, setClearingExpired] = useState(false);
  // Bulk approve/deny fan out per-item requests (bulkAction); a partial
  // failure must never look like a clean sweep on the hero surface — the
  // single-item path already alerts on failure (handleDecision below).
  const [bulkFailure, setBulkFailure] = useState<{ verb: string; ok: number; failed: number } | null>(null);
  // "Don't ask again": which card has its scope panel open, the chosen lease,
  // and the live grants shown in the revoke strip.
  const [grantingId, setGrantingId] = useState<string | null>(null);
  const [grantMode, setGrantMode] = useState<PermissionMode>('duration');
  const [grantTtl, setGrantTtl] = useState(1);
  const [grantPreview, setGrantPreview] = useState<{ requestId: string; scope: PermissionPreview } | null>(null);
  const [grantPreviewError, setGrantPreviewError] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [grants, setGrants] = useState<GrantRow[]>([]);
  const { isAdmin, settled: sessionSettled } = useEffectiveRole();
  const grantPreviewId = grantingId ? `${grantingId}:${grantMode}:${grantTtl}` : null;
  const currentGrantPreview = grantPreview && grantPreview.requestId === grantPreviewId ? grantPreview.scope : null;

  const fetchPending = useCallback(async (opts?: { silent?: boolean }) => {
    try {
      if (!opts?.silent) setLoading(true);
      const agentQs = agentId ? `&agent_id=${encodeURIComponent(agentId)}` : '';
      const res = await fetch(`/api/actions?status=pending_approval&limit=50${agentQs}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to load pending actions');
      const json = await res.json();
      setPendingActions(json.actions || []);
      setPendingOverflow(Math.max(0, (Number(json.total) || 0) - (json.actions || []).length));
      setQueueError(null);
      setLastSuccessfulRefresh(new Date().toLocaleTimeString());
      lastSuccessAt.current = Date.now();
      // Fetched AFTER the pending list on purpose: that request runs the
      // server's lazy expiry sweep, so rows it just flipped show up here.
      const expiredRes = await fetch(`/api/actions?status=expired&limit=20${agentQs}`, { cache: 'no-store' });
      if (expiredRes.ok) {
        const expiredJson = await expiredRes.json();
        setExpiredActions(expiredJson.actions || []);
      }
    } catch (error) {
      // The list stays as-is and the user can retry with the refresh button
      console.warn('Failed to fetch pending actions:', error);
      const stillFresh = Date.now() - lastSuccessAt.current < QUEUE_STALE_AFTER_MS;
      if (!opts?.silent || !stillFresh) setQueueError('Approval queue unavailable');
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  // expand=details returns each plan already in the { plan, steps, deviations }
  // shape (batched server-side — see GET /api/plans), so the page needs zero
  // further per-plan calls.
  const fetchPlanList = useCallback(async (status: string, limit: number) => {
    const res = await fetch(`/api/plans?status=${status}&limit=${limit}&expand=details`, { cache: 'no-store' });
    if (!res.ok) return [];
    const data = await res.json();
    return data.plans ?? [];
  }, []);

  // Fetches pending plans (for review) plus the live set (approved,
  // partially_approved, denied) for the "Live plans" surface.
  const fetchPendingPlans = useCallback(async () => {
    try {
      const [pendingDetailed, liveDetailed] = await Promise.all([
        // Read on its own so that no number of live plans can push a plan
        // that waits for review past the limit.
        fetchPlanList('pending', 20),
        // V4: a plan stuck previewing (still dry-running steps, or orphaned
        // by a preview failure the route couldn't fully clean up) must stay
        // visible and revokable, not disappear until it reaches 'pending'.
        fetchPlanList('approved,partially_approved,denied,previewing', 80),
      ]);
      setPendingPlans(pendingDetailed);
      // Dead plans (expires_at already in the past — e.g. a lifted denial or
      // an unrevoked plan that simply timed out) age out of the Live plans
      // section client-side rather than sticking around until the next
      // status-based refetch drops them. A 'previewing' plan has no
      // expires_at yet (it hasn't been reviewed), so it's exempt from that
      // filter — it's live by definition until the loop finishes or an
      // operator revokes it.
      setLivePlans(liveDetailed.filter((p: any) => {
        if (p?.plan?.status === 'previewing') return true;
        const expiresAt = p?.plan?.expires_at;
        return expiresAt && Date.parse(expiresAt) > Date.now();
      }));
    } catch { /* pending/live plans are additive; the actions inbox must not break on this */ }
  }, [fetchPlanList]);

  // Containment Verdicts: actions an agent staged instead of executing,
  // awaiting an operator's promote/discard verdict. Additive like the plan
  // fetches above — a failure here must never break the approvals inbox.
  const fetchAwaitingContainment = useCallback(async () => {
    try {
      const agentQs = agentId ? `&agent_id=${encodeURIComponent(agentId)}` : '';
      const res = await fetch(`/api/actions?containment_status=awaiting_promotion&limit=50${agentQs}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      setAwaitingContainment(data.actions || []);
    } catch { /* additive surface; the actions inbox must not break on this */ }
  }, [agentId]);

  // Active grants for the revoke strip. GET /api/policies already returns the
  // whole set, so this needs no new route — filter to live allow_grants here.
  const fetchGrants = useCallback(async () => {
    try {
      const res = await fetch('/api/policies', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      const policies = Array.isArray(json.policies) ? json.policies : Array.isArray(json) ? json : [];
      const rows: GrantRow[] = policies
        .filter((p: { policy_type?: string; active?: unknown }) =>
          p.policy_type === 'allow_grant' && (p.active === 1 || p.active === true));
      setGrants(rows);
    } catch (error) {
      // The strip just stays as-is; the queue below is the load-bearing part.
      console.warn('Failed to fetch grants:', error);
    }
  }, []);

  // Every background refresh, from the poll or from an event, goes through one gate.
  const refreshLive = useCoalescedRefresh(useCallback(() => {
    fetchPending({ silent: true });
    fetchPendingPlans();
    fetchAwaitingContainment();
  }, [fetchPending, fetchPendingPlans, fetchAwaitingContainment]));

  useEffect(() => {
    fetchPending();
    fetchPendingPlans();
    fetchAwaitingContainment();
    // Grants are not polled: they only change when someone on this page mints
    // or revokes one, and both paths refetch explicitly.
    fetchGrants();
    const interval = setInterval(refreshLive, 10000); // Fallback poll
    return () => clearInterval(interval);
  }, [fetchPending, fetchPendingPlans, fetchAwaitingContainment, fetchGrants, refreshLive]);

  useEffect(() => {
    const readHash = () => {
      const hash = window.location.hash;
      focusedApproval.current = null;
      try { setLinkedApproval(hash.startsWith('#approval-') ? decodeURIComponent(hash.slice(1)) : null); }
      catch { setLinkedApproval(null); }
    };
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, []);

  useEffect(() => {
    if (!grantingId || !grantPreviewId) {
      setGrantPreview(null);
      setGrantPreviewError(null);
      return;
    }
    let cancelled = false;
    setGrantPreviewError(null);
    const query = new URLSearchParams({ mode: grantMode, ttl_hours: String(grantTtl) });
    fetch(`/api/approvals/${grantingId}/grant?${query}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || 'Preview unavailable');
        if (json.mode !== grantMode || typeof json.preview_id !== 'string' || !json.preview_id
          || typeof json.scope !== 'string' || typeof json.target !== 'string' || typeof json.agent_id !== 'string'
          || !Number.isFinite(Date.parse(json.expires_at)) || !Number.isSafeInteger(json.matching_count) || json.matching_count < 1
          || !Number.isSafeInteger(json.nonmatching_count) || json.nonmatching_count < 0
          || (grantMode === 'task' && typeof json.task_id !== 'string')) {
          throw new Error('The selected permission scope could not be verified');
        }
        if (!cancelled) setGrantPreview({ requestId: grantPreviewId, scope: json });
      })
      .catch((error) => { if (!cancelled) setGrantPreviewError(error.message); });
    return () => { cancelled = true; };
  }, [grantingId, grantMode, grantPreviewId, grantTtl]);

  // Realtime: clear when an approval is resolved anywhere (another channel,
  // /approve) rather than waiting up to 10s for the poll.
  useRealtime((event) => {
    if (event === 'action.created' || event === 'action.updated' || event === 'guard.decision.created') {
      refreshLive();
    }
  });

  const handleGrant = async (actionId: string) => {
    if (grantingId !== actionId || !currentGrantPreview || grantPreviewError || processingId) return;
    try {
      setProcessingId(actionId);
      setDecisionError(null);
      const res = await fetch(`/api/approvals/${actionId}/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: grantMode, ttl_hours: grantTtl, preview_id: currentGrantPreview.preview_id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to create permission');
      setGrantingId(null);
      await Promise.all([fetchPending({ silent: true }), fetchGrants()]);
      if (json.approved !== true || json.mode !== grantMode) {
        throw new Error('The server did not confirm permission creation and approval. Check the request and permissions before retrying.');
      }
      setHistoryRevision((revision) => revision + 1);
    } catch (err) {
      setDecisionError(err instanceof Error ? err.message : 'Failed to create permission');
    } finally {
      setProcessingId(null);
    }
  };

  const handleDecision = async (actionId: string, decision: ApprovalDecision, reasoning?: string) => {
    try {
      setProcessingId(actionId);
      setDecisionError(null);
      const note = reasoning?.trim();
      const res = await fetch(`/api/approvals/${actionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(note ? { decision, reasoning: note } : { decision })
      });

      if (!res.ok) {
        // Show the server's reason (410 expired, 409 already resolved, 403
        // self-approval, 400 illegal_transition) instead of a generic line.
        const body = await res.json().catch(() => null);
        const reason = typeof body?.error === 'string' ? body.error : 'Failed to submit decision';
        throw new Error(typeof body?.code === 'string' ? `${reason} (${body.code})` : reason);
      }

      // Trust the server as the source of truth — re-fetch the pending list
      // instead of optimistically filtering locally. Previously a 200 with a
      // malformed body still passed the ok check and the action was removed
      // locally, then re-appeared on the next 10s poll, confusing operators.
      await fetchPending();
      setHistoryRevision((revision) => revision + 1);
      if (grantingId === actionId) setGrantingId(null);
    } catch (err) {
      const message = `Decision failed. ${err instanceof Error ? err.message : 'Unknown error'}`;
      alert(message);
      await fetchPending({ silent: true });
    } finally {
      setProcessingId(null);
    }
  };

  // "Clear expired" advances the org-level cleared-at cursor (a settings key,
  // same shape as the policy-review cursor) — the ledger rows stay untouched;
  // the expired lister just stops returning anything at/before the stamp.
  const handleClearExpired = async () => {
    try {
      setClearingExpired(true);
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'approvals_expired_cleared_at',
          value: new Date().toISOString(),
          category: 'system',
        }),
      });
      if (!res.ok) throw new Error('Failed to clear expired approvals');
      setExpiredActions([]);
      await fetchPending({ silent: true });
    } catch (err: any) {
      alert(`Clear failed: ${err.message}`);
    } finally {
      setClearingExpired(false);
    }
  };

  const isDemo = isDemoMode();
  const canDecide = isAdmin && !isDemo;
  const waitingByAgent = new Map<string, { name: string; count: number }>();
  let busiestAgent: { name: string; count: number } | undefined;
  for (const action of pendingActions) {
    if (typeof action.agent_id !== 'string' || !action.agent_id) continue;
    const entry = waitingByAgent.get(action.agent_id) ?? { name: action.agent_name || action.agent_id, count: 0 };
    entry.count += 1;
    waitingByAgent.set(action.agent_id, entry);
    if (!busiestAgent || entry.count > busiestAgent.count) busiestAgent = entry;
  }

  const pendingControls = useListControls(pendingActions, pendingColumns);
  const resolvedControls = useListControls(expiredActions, resolvedColumns);

  useEffect(() => {
    if (!linkedApproval || focusedApproval.current === linkedApproval) return;
    const card = document.getElementById(linkedApproval);
    if (!card) return;
    focusedApproval.current = linkedApproval;
    card.focus({ preventScroll: true });
    card.scrollIntoView?.({ block: 'start' });
  }, [linkedApproval, pendingControls.rows]);

  const taskGroups = new Map<string | symbol, { taskId: string | null; actions: any[] }>();
  for (const action of pendingControls.rows) {
    const taskId = typeof action.approval_task?.id === "string" ? action.approval_task.id : null;
    const groupId = taskId ?? Symbol();
    const group = taskGroups.get(groupId);
    if (group) group.actions.push(action);
    else taskGroups.set(groupId, { taskId, actions: [action] });
  }
  const groupedRows = Array.from(taskGroups.values()).flatMap((group) => group.actions.map((action, index) => ({ action, taskId: index === 0 ? group.taskId : null, groupCount: group.actions.length })));
  const selection = useSelection<any>(groupedRows.map(({ action }) => action), (a) => a.action_id);
  useSelectAllHotkey(selection.toggleAll);

  // The pending queue is sort/search-narrowed client-side; a selected id must
  // never point at a row the operator can no longer see (see identities.tsx).
  useEffect(() => {
    const visibleIds = new Set(pendingControls.rows.map((a) => a.action_id));
    const pruned = selection.selectedIds.filter((id) => visibleIds.has(id));
    if (pruned.length !== selection.selectedIds.length) {
      selection.setSelected(pruned);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingControls.rows]);

  const handleBulkApprove = async () => {
    // Defensive re-scope to currently-visible rows: the pruning effect keeps
    // the selection in sync, but a decision that can't be undone must never
    // trust a selection snapshot that could include a hidden/stale id (the
    // effect-race window between a render and this handler firing).
    const visibleIds = new Set(pendingControls.rows.map((a) => a.action_id));
    const ids = selection.selectedIds.filter((id) => visibleIds.has(id));
    if (ids.length === 0) return;
    setBulkFailure(null);
    const { ok, failed } = await bulkAction(ids, (id) =>
      fetch(`/api/approvals/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      })
    );
    setPendingActions((prev) => prev.filter((a) => !ok.includes(a.action_id)));
    selection.clear();
    if (failed.length > 0) setBulkFailure({ verb: 'approve', ok: ok.length, failed: failed.length });
  };

  const handleBulkDeny = async () => {
    // Same call-time visible-ids re-scope as handleBulkApprove above.
    const visibleIds = new Set(pendingControls.rows.map((a) => a.action_id));
    const ids = selection.selectedIds.filter((id) => visibleIds.has(id));
    if (ids.length === 0) return;
    setBulkFailure(null);
    const { ok, failed } = await bulkAction(ids, (id) =>
      fetch(`/api/approvals/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      })
    );
    setPendingActions((prev) => prev.filter((a) => !ok.includes(a.action_id)));
    selection.clear();
    if (failed.length > 0) setBulkFailure({ verb: 'deny', ok: ok.length, failed: failed.length });
  };

  const bulkActions = isAdmin ? [
    { id: 'approve', label: 'Approve', icon: Check, onClick: handleBulkApprove },
    { id: 'deny', label: 'Deny', icon: Ban, onClick: handleBulkDeny, danger: true },
  ] : [];

  return (
    <PageLayout
      title="Approval Queue"
      subtitle="Human-in-the-loop intervention for sensitive agent actions"
      breadcrumbs={['Operations', 'Approvals']}
      maturity="stable"
      actions={
        <>
          {canDecide && (
            <Link href="/integrations#approval-routing" className="inline-flex items-center rounded-lg px-3 py-1.5 text-sm font-medium text-secondary underline-offset-4 hover:text-primary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">
              Approval routing
            </Link>
          )}
          <button
            onClick={() => window.open('/widget', 'dashclaw-pulse', 'popup,width=360,height=560')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm font-medium text-secondary transition-colors hover:border-border-hover hover:text-white"
            title="Open Pulse — a small always-on-top status window for this workspace"
            aria-label="Open the Pulse status window"
          >
            <AppWindow size={14} />
            Pulse
          </button>
          <button
            onClick={() => fetchPending()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm font-medium text-secondary transition-colors hover:border-border-hover hover:text-white"
            aria-label="Refresh pending approvals"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Refresh
          </button>
          <BulkActionBar count={selection.count} actions={bulkActions} onClear={selection.clear} />
        </>
      }
    >
      <div className="mx-auto max-w-5xl">
        {/* F0: an approval queue whose gates don't stop anything must say so. */}
        <ObserveModeBanner />
        {/* Same class of honesty as the observe banner above: while a pause is
            live, an empty inbox means "not being asked", not "nothing needed
            you". Refetches the queue on resume so the two agree immediately. */}
        <ApprovalPauseBanner onResumed={() => fetchPending({ silent: true })} />
        <ApprovalFloodBanner onResolved={() => fetchPending({ silent: true })} />
        {queueError && (
          <Banner icon={AlertTriangle} tone="warning" title={queueError}>
            {lastSuccessfulRefresh
              ? `Showing the last successful result from ${lastSuccessfulRefresh}. Retry before assuming the queue is clear.`
              : 'No successful approval read is available. Retry before assuming the queue is clear.'}
          </Banner>
        )}
        {isDemo && (
          <Banner icon={Info} tone="neutral" title="Demo Mode">
            Approvals are read-only in the demo. Self-host to approve or deny actions for real agents.
          </Banner>
        )}
        {sessionSettled && !isAdmin && (
          <Banner icon={ShieldAlert} tone="warning" title="Read-only access">
            Only administrators can approve or deny actions. You are currently viewing as a member.
          </Banner>
        )}
        {decisionError && (
          <div className="mb-4" role="alert">
            <Banner icon={AlertTriangle} tone="warning" title="Approval update" onDismiss={() => setDecisionError(null)}>{decisionError}</Banner>
          </div>
        )}
        {bulkFailure && (
          <Banner
            icon={AlertTriangle}
            tone="warning"
            title={`Bulk ${bulkFailure.verb} partially failed`}
            onDismiss={() => setBulkFailure(null)}
          >
            {bulkFailure.ok} of {bulkFailure.ok + bulkFailure.failed} action{bulkFailure.ok + bulkFailure.failed === 1 ? '' : 's'} {bulkFailure.verb === 'approve' ? 'approved' : 'denied'}.
            {' '}{bulkFailure.failed} failed and {bulkFailure.failed === 1 ? 'remains' : 'remain'} pending &mdash; retry or resolve {bulkFailure.failed === 1 ? 'it' : 'them'} individually below.
          </Banner>
        )}

        {pendingPlans.length > 0 && (
          <div className="mb-4 space-y-4">
            {pendingPlans.map(({ plan, steps }) => (
              <PlanReviewCard
                key={plan.plan_id}
                plan={plan}
                steps={steps}
                canDecide={canDecide}
                onResolved={() => { fetchPendingPlans(); fetchPending({ silent: true }); }}
              />
            ))}
          </div>
        )}

        <LivePlansSection
          plans={livePlans}
          canDecide={canDecide}
          onResolved={() => { fetchPendingPlans(); fetchPending({ silent: true }); }}
        />

        <ContainmentSection
          actions={awaitingContainment}
          canDecide={canDecide}
          onResolvedAction={() => { fetchAwaitingContainment(); fetchPending({ silent: true }); }}
        />

        {/* Undo surface for "don't ask again". It sits above the queue, on the
            same page the grant was created from — a mute you can make in one
            click but need /policies to undo is not a finished feature. */}
        {!loading && !queueError && pendingActions.length > 0 && (
          <dl aria-label="Pending supervision signals" className="mb-5 flex flex-wrap gap-x-6 gap-y-2 rounded-lg border border-border bg-surface-secondary px-4 py-3 text-xs">
            <div className="flex gap-2"><dt className="text-tertiary">High risk{pendingOverflow > 0 ? " in loaded requests" : ""}</dt><dd className="tabular-nums text-primary">{pendingActions.filter((action) => action.risk_score >= RISK_HIGH_MIN).length}</dd></div>
            <div className="flex gap-2"><dt className="text-tertiary">Durable{pendingOverflow > 0 ? " in loaded requests" : ""}</dt><dd className="tabular-nums text-primary">{pendingActions.filter((action) => action.execution_protocol === 2).length}</dd></div>
            {busiestAgent && busiestAgent.count > 1 && (
              <div className="flex min-w-0 flex-wrap gap-x-2">
                <dt className="text-tertiary">Busiest agent</dt>
                <dd className="min-w-0 break-all tabular-nums text-primary">{busiestAgent.name} · {busiestAgent.count} loaded requests</dd>
              </div>
            )}
          </dl>
        )}
        {isAdmin && <ActiveGrantsStrip grants={grants} onRevokedAction={fetchGrants} />}

        <CollapsibleSection
          id="approvals.pending"
          forceOpen={Boolean(linkedApproval)}
          onToggle={() => setLinkedApproval(null)}
          title={
            <>
              Pending approvals
              {pendingOverflow > 0 && (
                <span className="ml-2 text-xs font-normal tabular-nums text-tertiary">
                  showing {pendingActions.length} of {pendingActions.length + pendingOverflow}
                </span>
              )}
            </>
          }
          icon={Clock}
          iconClassName="text-warning"
          count={pendingActions.length + pendingOverflow}
          badgeVariant="warning"
          controls={
            pendingActions.length > 0 ? (
              <ListControlsBar columns={pendingColumns} controls={pendingControls} searchPlaceholder="Search pending…" />
            ) : undefined
          }
          actions={
            pendingActions.length > 0 && isAdmin ? (
              <SelectCheckbox
                checked={selection.allSelected}
                onToggle={() => selection.toggleAll()}
                label="Select all"
              />
            ) : undefined
          }
        >
        {loading && !lastSuccessfulRefresh ? (
          <div className="py-12 text-center text-sm text-secondary" role="status">Loading approvals…</div>
        ) : pendingActions.length === 0 && !queueError ? (
          <div className="py-12">
            <EmptyState
              icon={Check}
              title="All clear"
              description="No actions currently require human approval."
              action={isAdmin ? (
                <Link
                  href="/integrations#approval-channels"
                  className="inline-flex min-h-[44px] items-center text-xs font-medium text-brand hover:underline"
                >
                  Get approvals in Slack, Teams, email or on your phone
                </Link>
              ) : undefined}
            />
            <DemoHoldCard className="mx-auto mt-6 max-w-2xl" onCreated={() => fetchPending()} />
          </div>
        ) : (
          <div className="space-y-4">
            {groupedRows.map(({ action, taskId, groupCount }) => {
              const review: ApprovalPreview = action.approval_preview ?? buildApprovalPreview(isAdmin || isDemo ? action : {
                action_id: action.action_id,
                action_type: action.action_type,
                risk_score: action.risk_score,
                status: action.status,
                gating_reason: action.gating_reason,
              });
              const systems = safeJsonArray(action.systems_touched) as string[];
              const isProcessing = processingId === action.action_id;
              const riskKnown = typeof action.risk_score === 'number' && Number.isFinite(action.risk_score);
              const riskColor = !riskKnown ? 'text-tertiary' : action.risk_score >= RISK_HIGH_MIN ? 'text-error' : 'text-warning';
              // Buttons follow the lifecycle table: a row whose status moved
              // under the operator (SSE/poll) loses the decisions it no longer has.
              const operatorNext = nextStates(action.status, 'user');
              const choices = review.request_id === action.action_id ? review.choices ?? [] : [];
              const canAllow = operatorNext.includes(statusForDecision('allow')) && choices.some((choice) => choice.decision === 'approve_once');
              const canDeny = operatorNext.includes(statusForDecision('deny')) && choices.some((choice) => choice.decision === 'deny');
              const permissionModes = choices.flatMap((choice) => choice.decision === 'preview_grant' ? [choice.mode] : []);
              const currentStatus: unknown = action.status;
              const statusLabel = isActionState(currentStatus) ? ACTION_STATE_LABELS[currentStatus].toLowerCase() : String(currentStatus);
              return (
                <Fragment key={action.action_id}>
                {taskId && <h3 className="break-all text-sm font-medium text-secondary">Task <span className="font-mono">{taskId}</span> · {groupCount} waiting</h3>}
                <Card id={`approval-${action.action_id}`} className="scroll-mt-24 focus-visible:border-brand" data-entity-type="decision" data-entity-id={action.action_id} data-entity-status={action.status} data-entity-action-type={action.action_type} hover={false}>
                  <CardContent className="pt-5">
                    {isAdmin && (
                      <div className="mb-3">
                        <SelectCheckbox
                          checked={selection.isSelected(action.action_id)}
                          onToggle={(e) => { e.stopPropagation(); selection.selectClick(action.action_id, e.shiftKey); }}
                          label={`Select ${review.intent || review.summary || action.action_id}`}
                        />
                      </div>
                    )}
                    <div className="flex flex-col gap-6 md:flex-row">
                      {/* Action Content */}
                      <div className="min-w-0 flex-1 space-y-4">
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0">
                            <div className="mb-2 flex flex-wrap items-center gap-2">
                              <Badge variant="warning">Awaiting Approval</Badge>
                              {isDemoHold(action) && <Badge variant="info">Demo</Badge>}
                              {action.act_content_hash && (
                                <span title="This approval is bound to the exact recorded act: an agent retry presenting a different command or request re-queues for approval instead of reusing the grant.">
                                  <Badge variant="info" size="xs">Act-bound</Badge>
                                </span>
                              )}
                              {/* RFC 2026-08-13 §6: an operator approving a
                                  require_approval that came from an external
                                  escalate sees that is WHY they were asked. */}
                              {/* A 'not_applicable' skip (#219 scope filter) stays
                                  unlabeled here: this badge explains why the ask
                                  happened, and a never-consulted provider never
                                  caused an ask. The detail page shows the skip. */}
                              {action.external_verdict && action.external_verdict.regime !== 'not_applicable' && (
                                <span title={`External decision provider: ${action.external_verdict.provider_id}`}>
                                  <Badge
                                    variant={action.external_verdict.regime === 'external+local' ? 'info' : 'warning'}
                                    size="xs"
                                  >
                                    {action.external_verdict.regime === 'external+local'
                                      ? `External: ${action.external_verdict.raw_verdict}`
                                      : 'External unavailable'}
                                  </Badge>
                                </span>
                              )}
                              {action.execution_protocol === 2 && <Badge variant="info" size="xs">Durable request</Badge>}
                              <EntityLink
                                type="decision"
                                id={action.action_id}
                                name={action.action_id}
                                className="font-mono text-[11px] text-tertiary"
                              />
                            </div>
                            {isDemoHold(action) && (
                              <p className="mb-3 rounded-lg border border-status-info/30 bg-info-subtle px-3 py-2 text-sm text-info">
                                This is a demo. Nothing runs, whichever you choose. The rest of
                                this card shows what you would see for a real agent.
                              </p>
                            )}
                            <ActionReviewEvidence preview={review} boundActLabel={action.act_content_hash ? 'Bound act' : undefined} requestLabel="Recorded request" restricted={!isAdmin && !isDemo} />
                          </div>
                          <div className="shrink-0 text-right">
                            <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-tertiary">
                              Risk
                            </div>
                            <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${riskColor}`}>
                              {riskKnown ? action.risk_score : '—'}
                            </div>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 gap-4 text-sm md:grid-cols-2">
                          <div className="space-y-2.5">
                            <div className="flex items-center gap-2 text-tertiary">
                              <User size={14} />
                              <span>Agent</span>
                              <EntityLink
                                type="agent"
                                id={action.agent_id}
                                name={action.agent_name || action.agent_id}
                                className="ml-auto text-secondary"
                              />
                            </div>
                            <div className="flex items-center gap-2 text-tertiary">
                              <Zap size={14} />
                              <span>Type</span>
                              <span className="ml-auto text-secondary">{action.action_type}</span>
                            </div>
                            <div className="flex items-center gap-2 text-tertiary">
                              <Clock size={14} />
                              <span>Triggered</span>
                              <span className="ml-auto tabular-nums text-secondary">
                                {new Date(action.timestamp_start).toLocaleString()}
                              </span>
                            </div>
                            {action.approval_expires_at && (
                              <div className="flex items-center gap-2 text-tertiary">
                                <Hourglass size={14} />
                                <span>Expires</span>
                                <span className="ml-auto tabular-nums text-secondary">
                                  {new Date(action.approval_expires_at).toLocaleString()}
                                </span>
                              </div>
                            )}
                          </div>
                          <div className="space-y-2 rounded-lg border border-border bg-surface-tertiary p-3">
                            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-tertiary">
                              <Info size={10} /> Reported systems
                            </div>
                            {systems.length > 0 ? (
                              <div className="flex flex-wrap gap-1.5">
                                {systems.map((s: string) => (
                                  <Badge key={s} variant="default" size="xs">{maskSecrets(String(s))}</Badge>
                                ))}
                              </div>
                            ) : (
                              <div className="text-xs text-tertiary">None declared</div>
                            )}
                          </div>
                        </div>

                      </div>

                      {/* Actions Panel */}
                      <div className="flex flex-wrap justify-start gap-2 self-start md:w-44 md:flex-col">
                        {!canAllow && !canDeny && (
                          <div className="flex-1 rounded-lg border border-border/60 px-3 py-2 text-center text-[11px] leading-snug text-tertiary">
                            Now {statusLabel}; nothing to decide
                          </div>
                        )}
                        {canAllow && (
                          <button
                            onClick={() => handleDecision(action.action_id, 'allow')}
                            disabled={!canDecide || isProcessing}
                            className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-success/20 bg-success-subtle px-4 py-2.5 text-sm font-semibold text-success transition-colors hover:border-success/40 hover:bg-success-subtle focus:border-success/40 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Check size={16} /> Allow once
                          </button>
                        )}
                        {/* Risk ceiling. Above RISK_HIGH_MIN there is no button
                            to press — a grant minted here could not cover such
                            an action anyway (applyAllowGrants refuses it), so
                            offering one would be a promise the guard breaks. */}
                        {canAllow && !isDemoHold(action) && (riskKnown && action.risk_score < RISK_HIGH_MIN && permissionModes.length > 0 ? (
                          <button
                            aria-label="Review permission (don't ask again)"
                            aria-expanded={grantingId === action.action_id}
                            onClick={() => {
                              setGrantMode(action.approval_task && permissionModes.includes('task') ? 'task' : permissionModes[0] ?? 'duration');
                              setGrantTtl(1);
                              setGrantPreview(null);
                              setGrantPreviewError(null);
                              setGrantingId(grantingId === action.action_id ? null : action.action_id);
                            }}
                            disabled={!canDecide || isProcessing}
                            className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-border bg-surface-tertiary px-4 py-2.5 text-sm font-semibold text-secondary transition-colors hover:border-success/40 hover:text-success focus:border-success/40 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <BellOff size={16} /> Review permission
                          </button>
                        ) : (
                          <div className="flex-1 rounded-lg border border-border/60 px-3 py-2 text-center text-[11px] leading-snug text-tertiary">
                            Needs a human every time
                          </div>
                        ))}
                        {canDeny && (
                          <button
                            onClick={() => {
                              setDenyNote('');
                              setDenyingId(denyingId === action.action_id ? null : action.action_id);
                            }}
                            disabled={!canDecide || isProcessing}
                            aria-expanded={denyingId === action.action_id}
                            className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-error/20 bg-error-subtle px-4 py-2.5 text-sm font-semibold text-error transition-colors hover:border-error/40 hover:bg-error-subtle focus:border-error/40 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <X size={16} /> Deny
                          </button>
                        )}
                      </div>
                    </div>

                    {canDeny && denyingId === action.action_id && (
                      <div className="mt-4 rounded-lg border border-error/20 bg-surface-tertiary/50 p-3">
                        <label htmlFor={`deny-note-${action.action_id}`} className="mb-1.5 block text-xs font-medium text-secondary">
                          Tell the agent why (optional)
                        </label>
                        <textarea
                          id={`deny-note-${action.action_id}`}
                          value={denyNote}
                          onChange={(e) => setDenyNote(e.target.value)}
                          rows={2}
                          maxLength={2000}
                          placeholder="The agent sees this note when the action is denied."
                          className="w-full resize-y rounded-lg border border-border bg-surface-secondary px-3 py-2 text-sm text-white placeholder:text-tertiary focus:border-border-active focus:outline-none"
                        />
                        <div className="mt-2 flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setDenyingId(null)}
                            disabled={isProcessing}
                            className="rounded-lg border border-border px-3 py-1.5 text-sm text-secondary transition-colors hover:border-border-hover hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDenyingId(null);
                              handleDecision(action.action_id, 'deny', denyNote);
                            }}
                            disabled={!canDecide || isProcessing}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-error/30 bg-error-subtle px-3 py-1.5 text-sm font-semibold text-error transition-colors hover:border-error/50 focus:border-error/50 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <X size={14} /> Confirm deny
                          </button>
                        </div>
                      </div>
                    )}

                    {grantingId === action.action_id && canAllow && permissionModes.includes(grantMode) && (
                      <DontAskAgainPanel
                        actionId={action.action_id}
                        mode={grantMode}
                        modes={permissionModes}
                        onModeChange={setGrantMode}
                        preview={currentGrantPreview}
                        ttlHours={grantTtl}
                        onTtlChange={setGrantTtl}
                        onConfirm={() => handleGrant(action.action_id)}
                        onCancel={() => setGrantingId(null)}
                        previewError={grantPreviewError}
                        busy={isProcessing}
                      />
                    )}
                  </CardContent>
                </Card>
                </Fragment>
              );
            })}
          </div>
        )}
        </CollapsibleSection>

        <ApprovalHistory revision={historyRevision} />

        {expiredActions.length > 0 && (
          <div className="mt-10">
            <CollapsibleSection
              id="approvals.resolved"
              title="Expired"
              icon={Hourglass}
              count={expiredActions.length}
              controls={
                <ListControlsBar columns={resolvedColumns} controls={resolvedControls} searchPlaceholder="Search expired…" />
              }
              actions={
                canDecide ? (
                  <button
                    type="button"
                    onClick={handleClearExpired}
                    disabled={clearingExpired}
                    className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium normal-case tracking-normal text-tertiary transition-colors hover:border-border-hover hover:text-secondary disabled:opacity-50"
                    aria-label="Clear expired approvals from this list"
                  >
                    {clearingExpired ? 'Clearing…' : 'Clear expired'}
                  </button>
                ) : undefined
              }
            >
            <p className="mb-3 text-xs text-tertiary">
              These approvals outlived the requesting agent&rsquo;s wait window; approving them
              would release nothing. If the action is still wanted, have the agent retry it.
            </p>
            <div className="space-y-2">
              {resolvedControls.rows.map((action) => (
                <div
                  key={action.action_id}
                  data-entity-type="decision"
                  data-entity-id={action.action_id}
                  data-entity-status="expired"
                  data-entity-action-type={action.action_type}
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-border bg-surface-secondary px-4 py-2.5 opacity-70"
                >
                  <Badge variant="default" size="xs">Expired</Badge>
                  <span className="min-w-0 flex-1 truncate text-sm text-secondary">{maskSecrets(action.declared_goal ?? '')}</span>
                  <EntityLink
                    type="agent"
                    id={action.agent_id}
                    name={action.agent_name || action.agent_id}
                    className="text-xs text-tertiary"
                  />
                  <span className="text-xs tabular-nums text-tertiary">
                    Requested {new Date(action.timestamp_start).toLocaleString()}
                  </span>
                  {action.approval_expires_at && (
                    <span className="text-xs tabular-nums text-tertiary">
                      Expired {new Date(action.approval_expires_at).toLocaleString()}
                    </span>
                  )}
                </div>
              ))}
            </div>
            </CollapsibleSection>
          </div>
        )}
      </div>
    </PageLayout>
  );
}
