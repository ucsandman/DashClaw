export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { getSql } from '../../../lib/db';
import { getOrgId, getOrgRole, getUserId } from '../../../lib/org';
import { logActivity } from '../../../lib/audit';
import { apiErrorResponse } from '../../../lib/apiErrors';
import { EVENTS, publishOrgEvent } from '../../../lib/events';
import { redactAny } from '../../../lib/security';
import {
  recordApproval,
  getActionStatus,
  getActionSummary,
  isApprovalOverdue,
  expireOverdueApproval,
  settleApprovedDemoHolds,
} from '../../../lib/repositories/actions.repository';
import { fireWebhooksForApproval } from '../../../lib/webhooks';
import { clearApprovalNotifications } from '../../../lib/approvalNotifications';
import { ingestApprovalAdjudication } from '../../../lib/guard/calibration-feedback';
import { nextStates, statusForDecision } from '../../../lib/action-lifecycle';
import { isDemoHold } from '../../../lib/first-hold.js';
import { createDemoHoldResponse, demoHoldAvailabilityResponse } from '../../../lib/first-hold.server';

// Truthful response for acting on a dead approval (roadmap v2.3): the
// requesting client stopped polling long ago, so flipping the row to
// running would release nothing and report nothing.
const APPROVAL_EXPIRED_RESPONSE = {
  error: 'Approval expired: the requesting agent stopped waiting for this decision, so approving it can no longer release anything. If the action is still wanted, have the agent retry it — a fresh approval request will be created.',
  code: 'APPROVAL_EXPIRED',
};


export async function GET(request: Request, { params }: { params: Promise<{ actionId: string }> }) {
  const { actionId } = await params;
  if (actionId !== 'demo') return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return demoHoldAvailabilityResponse(request);
}

/**
 * POST /api/actions/[actionId]/approve
 * Human-in-the-loop approval handler.
 *
 * Body: { decision: 'allow' | 'deny', reasoning?: string }
 *
 * The reserved id 'demo' with no decision in the body (POST /api/approvals/demo)
 * instead creates one simulated held action on self-hosted instances; GET on it
 * reports whether the caller may. See app/lib/first-hold.server.ts. A body that
 * carries a decision is always answered here: a human's Deny must reach the
 * action it names, whatever that action's id is.
 */
export async function POST(request: Request, { params }: { params: Promise<{ actionId: string }> }) {
  try {
    const { actionId } = await params;
    let demoBody: Record<string, unknown> | null = null;
    if (actionId === 'demo') {
      const raw = await request.text();
      try { demoBody = raw.trim() ? JSON.parse(raw) : null; } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const answers = demoBody !== null && typeof demoBody === 'object' && 'decision' in demoBody;
      if (!answers) return createDemoHoldResponse(request);
    }
    const orgId = getOrgId(request);
    const role = getOrgRole(request);
    const userId = getUserId(request);

    if (role !== 'admin') {
      return NextResponse.json({ error: 'Admin access required for approvals' }, { status: 403 });
    }

    // SECURITY: an approval must be attributable to SOMEONE. Every legitimate
    // admin path carries a principal (session user, trial:<org>, operator,
    // key_<uuid> from middleware); an empty one means the grant lookup in
    // guard.ts would be satisfied by an approval attributed to nobody.
    if (!userId) {
      return NextResponse.json(
        { error: 'Approvals require an attributable principal', code: 'APPROVER_IDENTITY_REQUIRED' },
        { status: 403 }
      );
    }

    const body = demoBody ?? await request.json();
    const { decision } = body;
    // The note is printed to the denied agent's terminal by the hook: keep it
    // a bounded string with no control characters (newline and tab stay).
    const reasoning = typeof body.reasoning === 'string'
      // eslint-disable-next-line no-control-regex
      ? body.reasoning.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').slice(0, 2000)
      : '';

    if (!['allow', 'deny'].includes(decision)) {
      return NextResponse.json({ error: 'Invalid decision. Must be allow or deny.' }, { status: 400 });
    }

    const sql = getSql();

    // Verify action is in pending_approval state
    const action = await getActionStatus(sql, orgId, actionId);

    if (!action) {
      return NextResponse.json({ error: 'Action not found' }, { status: 404 });
    }

    // Lazy expiry (roadmap v2.3, pairing-flow precedent): a pending row whose
    // client stopped waiting flips to expired here — self-healing — and the
    // operator gets the truth instead of a fake success. The UPDATE re-checks
    // status + overdue, so a concurrent approve wins cleanly (null return).
    if (action.status === 'pending_approval' && isApprovalOverdue(action)) {
      const expired = await expireOverdueApproval(sql, orgId, actionId);
      if (expired) {
        void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: expired });
        after(() => clearApprovalNotifications(sql, {
          orgId, actionId, decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry',
        }));
        return NextResponse.json({ ...APPROVAL_EXPIRED_RESPONSE, action: expired }, { status: 410 });
      }
      // Raced with another resolver between our read and the flip: re-read so
      // the status checks below report the real terminal state.
      const reread = await getActionStatus(sql, orgId, actionId);
      if (reread) action.status = reread.status;
    }

    if (action.status === 'expired') {
      return NextResponse.json(APPROVAL_EXPIRED_RESPONSE, { status: 410 });
    }

    if (action.status !== 'pending_approval') {
      // Status code and error text unchanged; the lifecycle contract fields
      // (app/lib/action-lifecycle.ts) are additive.
      return NextResponse.json({
        error: 'Action is not pending approval',
        code: 'illegal_transition',
        current: action.status ?? null,
        requested: statusForDecision(decision),
        allowed: nextStates(action.status as string | null | undefined, 'user'),
      }, { status: 400 });
    }

    // SECURITY: separation of duties (drizzle/0055) — the principal that
    // created the action may not approve it, or the human gate is a machine
    // approving itself. 'operator' is exempt: in single-admin self-host the
    // root credential legitimately does both, and if an agent holds root the
    // gate was already forfeit. NULL created_by (legacy/system rows) is
    // unenforceable and stays approvable.
    // A hosted trial session (trial:<org>, this org only) is exempt for the
    // same reason as 'operator': one human holding a browser cookie, while
    // agents authenticate as key_<uuid>.
    if (userId !== 'operator' && userId !== `trial:${orgId}` && action.created_by && action.created_by === userId) {
      return NextResponse.json(
        {
          error: 'The credential that created this action cannot approve it. Approve from the dashboard, or use a different admin credential.',
          code: 'SELF_APPROVAL_FORBIDDEN',
        },
        { status: 403 }
      );
    }

    // SECURITY: redact likely secrets before storing human reasoning.
    const dlpFindings: Array<{ severity?: string; category?: string }> = [];
    const safeReasoning = reasoning ? redactAny(reasoning, dlpFindings) : reasoning;

    const newStatus = statusForDecision(decision);
    const errorMessage = decision === 'deny' ? (safeReasoning || 'Denied by human operator') : null;

    let updatedAction = await recordApproval(sql, orgId, actionId, {
      newStatus,
      errorMessage,
      decision,
      userId,
      safeReasoning
    });

    // Zero-row return — another caller resolved the action between the
    // getActionStatus read and our UPDATE (Fix C1 caller).
    if (!updatedAction) {
      return NextResponse.json(
        { error: 'Action was already resolved by another approver' },
        { status: 409 }
      );
    }

    // Nothing waits on the demo hold, so an approval also finishes it.
    if (decision === 'allow' && isDemoHold(updatedAction)) {
      // The approval is already saved, so a failure here must not cost its
      // audit row below. The next approved demo settles this one too.
      try {
        const settled = await settleApprovedDemoHolds(sql, orgId);
        updatedAction = settled.find((row) => row.action_id === actionId) ?? updatedAction;
      } catch (err) {
        console.warn('[APPROVALS] demo hold settle failed:', (err as Error)?.message);
      }
    }

    // after(): the approve/deny audit row is governance evidence (who resolved
    // the gate). A bare fire-and-forget insert can be dropped when the lambda
    // freezes at response time on Vercel; after() keeps it alive to completion.
    after(() => logActivity({
      orgId, actorId: userId, action: `action.${decision}ed`,
      resourceType: 'action', resourceId: actionId,
      details: { decision, reasoning: safeReasoning }, request,
    }, sql));

    // Emit event for real-time updates
    void publishOrgEvent(EVENTS.ACTION_UPDATED, {
      orgId,
      action: updatedAction
    });

    // Clear the approval message in every external channel (Discord/Telegram)
    // so a resolution here doesn't leave a stale "approve me" message elsewhere.
    after(() => clearApprovalNotifications(sql, {
      orgId, actionId, decision, resolvedBy: userId, resolvedVia: 'dashboard',
    }));

    // Fetch full action for webhook payload (getActionStatus only returns status + agent_id)
    const fullAction = await getActionSummary(sql, orgId, actionId);

    // Calibration feedback (calibrated interruption controller): this human
    // verdict IS the ground-truth label for "was the interruption correct".
    // Best-effort by contract (ingest never throws) and off the response path.
    // A verdict on the demo hold is practice, not a label.
    if (fullAction && !isDemoHold(updatedAction)) {
      after(() => ingestApprovalAdjudication(sql, orgId, {
        actionId,
        agentId: (fullAction.agent_id as string | null) ?? null,
        riskScore: Number(fullAction.risk_score) || 0,
        approved: decision === 'allow',
        source: 'approval',
      }));
    }
    const approvalEvent = decision === 'allow' ? 'approval_granted' : 'approval_denied';
    // A demo verdict is never sent to external webhooks.
    if (fullAction && !isDemoHold(updatedAction)) {
      // after(): webhook delivery does a SQL SELECT, an HTTP call, and a
      // delivery-log INSERT — none of which is guaranteed to finish once the
      // response below returns and the lambda freezes on Vercel.
      after(() => fireWebhooksForApproval(orgId, approvalEvent, {
        ...fullAction,
        status: decision === 'allow' ? 'running' : 'failed',
      }, sql).catch((err: unknown) => console.warn('[APPROVALS] approval webhook dispatch failed:', err instanceof Error ? err.message : String(err))));
    }

    return NextResponse.json({
      success: true,
      action: updatedAction,
      security: {
        clean: dlpFindings.length === 0,
        findings_count: dlpFindings.length,
        critical_count: dlpFindings.filter(f => f.severity === 'critical').length,
        categories: [...new Set(dlpFindings.map(f => f.category))],
      },
    });

  } catch (error) {
    // Classified handler: a stale schema / dead DB on the approval path must
    // answer with the honest SCHEMA_NOT_INITIALIZED / DB_CONNECTION_FAILED
    // shape every other governance route uses — not an anonymous 500 that
    // sends the operator debugging the wrong layer.
    return apiErrorResponse(error, 'APPROVAL POST');
  }
}
