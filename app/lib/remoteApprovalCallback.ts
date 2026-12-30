import { resolveApprovalFromChannel, type ResolveInput } from './approval-channels/resolve';
import { getRemoteApprovalDestination, type ApprovalChannel } from './remoteApprovals';
import { listOpenApprovalNotifications } from './repositories/approval-notifications.repository';
import type { SqlTag } from './types/db';

export type RemoteApprovalOutcome = 'approved' | 'denied' | 'closed' | 'expired' | 'review' | 'untracked' | 'failed';

export const REMOTE_APPROVAL_OUTCOMES: Record<RemoteApprovalOutcome, string> = {
  approved: 'Approved in DashClaw.',
  denied: 'Denied in DashClaw.',
  closed: 'This approval is closed. View the outcome in DashClaw.',
  expired: 'This approval expired. View the outcome in DashClaw.',
  review: 'Full review required. Open the Approvals inbox in DashClaw.',
  untracked: 'This approval message is unavailable.',
  failed: 'Nothing was recorded. Open the Approvals inbox in DashClaw to answer.',
};

/**
 * A press on a Telegram or Discord message. The press must come from the one
 * configured approver and from a message DashClaw is tracking for that action.
 * The decision itself goes through the resolver every channel shares.
 */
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
    defer?: ResolveInput['defer'];
  },
): Promise<RemoteApprovalOutcome> {
  const { orgId, actionId, channel, messageId, channelRef, providerUserId, decision } = input;
  if (getRemoteApprovalDestination(channel, orgId) !== providerUserId) return 'untracked';
  const messages = await listOpenApprovalNotifications(sql, orgId, actionId);
  if (!messages.some((message) => message.channel === channel &&
    message.message_id === messageId && message.channel_ref === channelRef)) return 'untracked';

  const outcome = await resolveApprovalFromChannel(sql, {
    orgId, actionId, decision, channel, actorId: `${channel}:${providerUserId}`, defer: input.defer,
  });
  switch (outcome.status) {
    case 'resolved': return outcome.decision === 'allow' ? 'approved' : 'denied';
    case 'expired': return 'expired';
    case 'review_required': return 'review';
    case 'error': return 'failed';
    default: return 'closed';
  }
}
