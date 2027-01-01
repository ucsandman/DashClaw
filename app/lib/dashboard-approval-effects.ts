import { after } from 'next/server';
import { clearApprovalNotifications } from './approvalNotifications';
import { logActivity } from './audit';
import { EVENTS, publishOrgEvent } from './events';
import { isDemoHold } from './first-hold.js';
import { ingestApprovalAdjudication } from './guard/calibration-feedback';
import { getActionSummary } from './repositories/actions.repository';
import { fireWebhooksForApproval } from './webhooks';
import type { SqlTag } from './types/db';

/** Dispatch the dashboard approval effects only after its database transition succeeds. */
export async function dispatchDashboardApprovalEffects(sql: SqlTag, {
  orgId, actionId, userId, decision, reasoning, request, action, permissionId, channel,
}: {
  orgId: string; actionId: string; userId: string; decision: 'allow' | 'deny';
  reasoning: string; request: Request; action: Record<string, unknown>; permissionId?: string;
  /** Set when the answer came from a channel that uses the dashboard route: the phone notification. */
  channel?: 'push';
}) {
  after(() => logActivity({
    orgId, actorId: userId, action: `action.${decision}ed`, resourceType: 'action', resourceId: actionId,
    details: { decision, reasoning, ...(channel && { channel, channel_actor: userId }), ...(permissionId && { source: 'permission_grant', permission_id: permissionId }) }, request,
  }, sql));
  after(() => publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action }));
  after(() => clearApprovalNotifications(sql, {
    orgId, actionId, decision, resolvedBy: userId, resolvedVia: 'dashboard',
  }));

  // A verdict on the demo hold is practice: never a calibration label, and
  // never sent to external webhooks.
  if (isDemoHold(action)) return;
  const summary = await getActionSummary(sql, orgId, actionId).catch(() => null);
  if (!summary) return;
  const approved = decision === 'allow';
  after(() => ingestApprovalAdjudication(sql, orgId, {
    actionId, agentId: (summary.agent_id as string | null) ?? null,
    riskScore: Number(summary.risk_score) || 0, approved, source: 'approval',
  }));
  after(() => fireWebhooksForApproval(orgId, approved ? 'approval_granted' : 'approval_denied', {
    ...summary, status: approved ? 'running' : 'failed',
  }, sql).catch(() => console.warn('[APPROVALS] approval webhook dispatch failed')));
}
