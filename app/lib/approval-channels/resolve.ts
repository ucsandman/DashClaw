/**
 * The one place a decision from an external channel becomes a resolved action.
 *
 * It does exactly what POST /api/approvals/[actionId] does for a dashboard
 * click, in the same order: lazy expiry, the channel gate (policy.ts: may this
 * person answer this request here, right now), the atomic recordApproval (which
 * re-checks pending + unexpired + separation of duties in its WHERE clause),
 * the audit row, the realtime event that clears the phone app, the fan-out
 * that rewrites the message in every other channel, calibration feedback and
 * the outbound webhooks. A channel adapter never touches action state itself.
 *
 * Never throws. Every failure is an outcome the caller can show the person.
 */
import { logActivityStrict } from '../audit';
import { EVENTS, publishOrgEvent } from '../events';
import { statusForDecision } from '../action-lifecycle';
import { ingestApprovalAdjudication } from '../guard/calibration-feedback';
import { redactAny } from '../security';
import { fireWebhooksForApproval } from '../webhooks';
import { clearApprovalNotifications, type ResolvedVia } from '../approvalNotifications';
import {
  expireOverdueApproval,
  getActionStatus,
  getActionSummary,
  isApprovalOverdue,
  recordApproval,
} from '../repositories/actions.repository';
import type { SqlTag } from '../types/db';
import type { ApprovalChannel, Decision, ResolveOutcome } from './types';
import { loadApprovalGate } from './policy';

export interface ResolveInput {
  orgId: string;
  actionId: string;
  decision: Decision;
  /** Surface the decision came from: 'slack', 'teams', 'email', 'sms', 'pagerduty', 'telegram', 'discord'. */
  channel: string;
  /** Attributable principal, e.g. "slack:U123ABC" or "sms:+15551230000". */
  actorId: string;
  reasoning?: string | null;
  /** The message the answer was pressed on, which its adapter rewrites itself. */
  messageId?: string;
  /**
   * Schedules work that may finish after the HTTP response (pass next/server
   * `after`). When omitted the work is awaited inline, which is what a caller
   * already running inside after() wants.
   */
  defer?: (work: () => Promise<unknown>) => void;
}

const CHANNEL_LABEL: Record<string, string> = {
  slack: 'Slack',
  teams: 'Microsoft Teams',
  email: 'email',
  sms: 'SMS',
  pagerduty: 'PagerDuty',
  telegram: 'Telegram',
  discord: 'Discord',
  push: 'phone notification',
};

// The note is shown to the denied agent: bounded, no control characters.
function cleanReasoning(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').slice(0, 2000);
}

export async function resolveApprovalFromChannel(sql: SqlTag, input: ResolveInput): Promise<ResolveOutcome> {
  const { orgId, actionId, decision, channel, actorId } = input;
  const pending: Array<() => Promise<unknown>> = [];
  const later = (work: () => Promise<unknown>) => {
    if (input.defer) input.defer(work);
    else pending.push(work);
  };
  const settle = async () => {
    await Promise.allSettled(pending.map((work) => work()));
  };

  try {
    if (!actorId) return { status: 'error' };

    const action = await getActionStatus(sql, orgId, actionId);
    if (!action) return { status: 'not_found' };

    if (action.status === 'pending_approval' && isApprovalOverdue(action)) {
      const expired = await expireOverdueApproval(sql, orgId, actionId);
      if (expired) {
        void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: expired });
        later(() => clearApprovalNotifications(sql, {
          orgId, actionId, decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry',
        }));
        await settle();
        return { status: 'expired' };
      }
      // Raced with another resolver between the read and the flip.
      const reread = await getActionStatus(sql, orgId, actionId);
      if (reread) action.status = reread.status;
    }

    if (action.status === 'expired') return { status: 'expired' };
    if (action.status !== 'pending_approval') {
      return { status: 'already_resolved', current: String(action.status ?? 'resolved') };
    }

    // Asked again here and not only when the message was sent: an admin may
    // have switched the channel back to strict, unlinked the person or changed
    // the routing since, and a caller can name any pending request.
    const via = channel as ApprovalChannel;
    const gate = await loadApprovalGate(sql, orgId, actionId);
    const approver = gate?.routedTo(via) ? gate.approver(via, actorId) : null;
    if (!gate || !approver) {
      console.warn(`[approval-channels] ${channel}: answer refused, this request needs review in DashClaw`);
      return { status: 'review_required' };
    }
    const content = gate.content(via);

    const label = CHANNEL_LABEL[channel] || channel;
    const note = cleanReasoning(input.reasoning);
    const safeNote = note ? String(redactAny(note, [])) : '';
    const denyMessage = safeNote || `Denied via ${label}`;

    const updated = await recordApproval(sql, orgId, actionId, {
      newStatus: statusForDecision(decision),
      errorMessage: decision === 'deny' ? denyMessage : null,
      decision,
      userId: approver.recordedAs,
      separationId: approver.adminId ?? actorId,
      safeReasoning: decision === 'deny' ? denyMessage : (safeNote || undefined),
    });

    if (!updated) {
      // Zero rows: resolved or expired by someone else in between, or the
      // principal that created the action tried to approve it.
      const now = await getActionStatus(sql, orgId, actionId);
      if (now?.status === 'expired') return { status: 'expired' };
      return { status: 'already_resolved', current: String(now?.status ?? 'resolved') };
    }

    later(() => logActivityStrict({
      orgId, actorId: approver.adminId ?? actorId, action: `action.${decision}ed`,
      resourceType: 'action', resourceId: actionId,
      // Without the channel in front: the audit redactor reads "email:ann@example.com" as a user and a password.
      details: { decision, channel, channel_actor: actorId.slice(actorId.indexOf(':') + 1), reasoning: safeNote || null },
    }, sql).catch((err: unknown) => {
      console.error('[approval-channels] audit write failed:', (err as Error)?.message);
    }));

    void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: updated });

    later(() => clearApprovalNotifications(sql, {
      orgId, actionId, decision, resolvedBy: actorId, resolvedVia: channel as ResolvedVia,
      answeredMessageId: input.messageId,
    }));

    later(async () => {
      const full = await getActionSummary(sql, orgId, actionId);
      if (!full) return;
      await Promise.allSettled([
        ingestApprovalAdjudication(sql, orgId, {
          actionId,
          agentId: (full.agent_id as string | null) ?? null,
          riskScore: Number(full.risk_score) || 0,
          approved: decision === 'allow',
          source: 'approval',
        }),
        fireWebhooksForApproval(orgId, decision === 'allow' ? 'approval_granted' : 'approval_denied', {
          ...full,
          status: decision === 'allow' ? 'running' : 'failed',
        }, sql),
      ]);
    });

    await settle();
    return { status: 'resolved', decision, action: updated, content };
  } catch (err) {
    console.warn(`[approval-channels] resolve via ${channel} failed:`, (err as Error)?.message);
    await settle();
    return { status: 'error' };
  }
}
