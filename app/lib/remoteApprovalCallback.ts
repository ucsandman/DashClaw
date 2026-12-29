import { statusForDecision } from './action-lifecycle';
import { clearApprovalNotifications } from './approvalNotifications';
import { logActivityStrict } from './audit';
import { EVENTS, publishOrgEvent } from './events';
import { getRemoteApprovalDestination, prepareRemoteApproval, type ApprovalChannel } from './remoteApprovals';
import { listOpenApprovalNotifications } from './repositories/approval-notifications.repository';
import {
  expireOverdueApproval, getActionStatus, isApprovalOverdue, recordApproval,
} from './repositories/actions.repository';
import type { SqlTag } from './types/db';
import { fireWebhooksForApproval } from './webhooks';
import { ingestApprovalAdjudication } from './guard/calibration-feedback';

export type RemoteApprovalOutcome = 'approved' | 'denied' | 'closed' | 'expired' | 'review' | 'untracked';

export const REMOTE_APPROVAL_OUTCOMES: Record<RemoteApprovalOutcome, string> = {
  approved: 'Approved in DashClaw.',
  denied: 'Denied in DashClaw.',
  closed: 'This approval is closed. View the outcome in DashClaw.',
  expired: 'This approval expired. View the outcome in DashClaw.',
  review: 'Full review required. Open the Approvals inbox in DashClaw.',
  untracked: 'This approval message is unavailable.',
};

export async function resolveRemoteApproval(
  sql: SqlTag,
  input: {
    orgId: string;
    actionId: string;
    channel: ApprovalChannel;
    messageId: string;
    channelRef: string;
    providerUserId: string;
    decision: 'allow' | 'deny';
  },
): Promise<RemoteApprovalOutcome> {
  const { orgId, actionId, channel, messageId, channelRef, providerUserId, decision } = input;
  if (getRemoteApprovalDestination(channel, orgId) !== providerUserId) return 'untracked';
  const messages = await listOpenApprovalNotifications(sql, orgId, actionId);
  if (!messages.some((message) => message.channel === channel &&
    message.message_id === messageId && message.channel_ref === channelRef)) return 'untracked';

  const action = await getActionStatus(sql, orgId, actionId);
  if (!action) return 'closed';
  if (action.status === 'expired') return 'expired';
  if (action.status !== 'pending_approval') return 'closed';
  if (isApprovalOverdue(action)) {
    const expired = await expireOverdueApproval(sql, orgId, actionId);
    if (!expired) return 'closed';
    await Promise.allSettled([
      publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: expired }),
      clearApprovalNotifications(sql, {
        orgId, actionId, decision: 'expire', resolvedBy: 'system', resolvedVia: 'expiry',
      }),
    ]);
    return 'expired';
  }

  const prepared = await prepareRemoteApproval(sql, orgId, actionId, channel);
  if (!prepared?.operatorId || !prepared.preview.choices.includes(decision)) return 'review';

  const { operatorId } = prepared;
  const source = channel === 'telegram' ? 'Telegram' : 'Discord';
  const updated = await recordApproval(sql, orgId, actionId, {
    newStatus: statusForDecision(decision),
    errorMessage: decision === 'deny' ? 'Denied via ' + source : null,
    decision,
    userId: operatorId,
    safeReasoning: 'Operator decision via ' + source,
  });
  if (!updated) {
    const current = await getActionStatus(sql, orgId, actionId);
    return current?.status === 'pending_approval' ? 'review'
      : current?.status === 'expired' ? 'expired' : 'closed';
  }

  await Promise.allSettled([
    logActivityStrict({
      orgId, actorId: operatorId, action: `action.${decision}ed`,
      resourceType: 'action', resourceId: actionId,
      details: { decision, source: channel, providerUserId },
    }, sql),
    publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: updated }),
    clearApprovalNotifications(sql, { orgId, actionId, decision, resolvedBy: operatorId, resolvedVia: channel }),
    fireWebhooksForApproval(orgId, decision === 'allow' ? 'approval_granted' : 'approval_denied', updated, sql),
    ingestApprovalAdjudication(sql, orgId, {
      actionId, agentId: typeof updated.agent_id === 'string' ? updated.agent_id : null,
      riskScore: Number(updated.risk_score) || 0, approved: decision === 'allow', source: 'approval',
    }),
  ]);
  return decision === 'allow' ? 'approved' : 'denied';
}
