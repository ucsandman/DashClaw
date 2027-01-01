import { NextResponse } from 'next/server';
import { getSql } from './db';
import { getOrgId, getOrgRole, getUserId } from './org';
import { apiErrorResponse } from './apiErrors';
import { isHostedMode } from './hosted/flag';
import { evaluateGuard } from './guard';
import { recordRunningAction, type GuardData, type GuardSql } from './guard/route-record';
import { computeActContentHash } from './act-content-hash';
import { checkOrgRateLimit } from './org-rate-limit';
import { findOpenApprovalRequest } from './repositories/actions.repository.approvals';
import { getGuardDecisionById } from './repositories/guardrails.repository';
import { validateGuardInput } from './validate';
import {
  DEMO_HOLD_ACTION_TYPE,
  DEMO_HOLD_AGENT_ID,
  DEMO_HOLD_AGENT_NAME,
  DEMO_HOLD_GOAL,
  DEMO_HOLD_PRINCIPAL,
  FIRST_HOLD_ACT,
} from './first-hold.js';

export interface DemoHold {
  action_id: string;
  held_by: HeldBy;
}

/**
 * What the org's own rules said about the act, which the demo holds whatever
 * they said: 'policy' held it, 'blocked' would have stopped it outright with no
 * Allow button, 'demo' would have let it through, 'unknown' when an open demo's
 * verdict can no longer be read. Callers repeat this to the operator, so it
 * must never guess.
 */
type HeldBy = 'policy' | 'blocked' | 'demo' | 'unknown';

function heldBy(verdict: unknown): HeldBy {
  if (verdict === 'require_approval') return 'policy';
  if (verdict === 'block') return 'blocked';
  return verdict === 'allow' || verdict === 'warn' ? 'demo' : 'unknown';
}

/**
 * Create (or return the still-open) simulated held action. The org's real
 * policies grade the act, so the card shows the rule that fired. If the rules
 * would let it through (edited Short List, approval pause), it is held anyway:
 * the button exists to show the hold. Writes no hosted trial or funnel rows,
 * sends no external alerts (`quiet`) and calls no customer endpoint
 * (`skipOutbound`).
 */
export async function createDemoHold(sql: GuardSql, orgId: string): Promise<DemoHold> {
  const { valid, data, errors } = validateGuardInput({
    agent_id: DEMO_HOLD_AGENT_ID,
    agent_name: DEMO_HOLD_AGENT_NAME,
    action_type: DEMO_HOLD_ACTION_TYPE,
    declared_goal: DEMO_HOLD_GOAL,
    act: { ...FIRST_HOLD_ACT },
  });
  if (!valid) throw new Error(`Demo hold input is invalid: ${JSON.stringify(errors)}`);

  // Looked up before the guard runs: a repeat click grades and writes nothing.
  const open = await findOpenApprovalRequest(sql, orgId, {
    agentId: DEMO_HOLD_AGENT_ID,
    actionType: DEMO_HOLD_ACTION_TYPE,
    declaredGoal: DEMO_HOLD_GOAL,
    actContentHash: computeActContentHash(data.act),
    createdBy: DEMO_HOLD_PRINCIPAL,
  });
  if (open?.action_id) {
    const graded = open.guard_decision_id
      ? await getGuardDecisionById(sql, orgId, String(open.guard_decision_id)).catch(() => null)
      : null;
    return { action_id: String(open.action_id), held_by: heldBy(graded?.decision) };
  }

  const result = await evaluateGuard(orgId, data as GuardData, sql, { skipOutbound: true });

  // The guard may rewrite action_type to what the act looks like ('security').
  // The record keeps the demo type, which is what every demo label keys on.
  const rec = await recordRunningAction(
    sql,
    orgId,
    { ...data, action_type: DEMO_HOLD_ACTION_TYPE } as GuardData,
    { ...result, decision: 'require_approval' },
    DEMO_HOLD_PRINCIPAL,
    null,
    { quiet: true },
  );
  if (!rec.recorded || !rec.action_id) {
    throw new Error(rec.reason || 'Failed to record the demo hold');
  }
  return { action_id: rec.action_id, held_by: heldBy(result.decision) };
}

/**
 * The HTTP surface, served as /api/approvals/demo by the [actionId] approval
 * route. A POST that carries a `decision` is never this: it answers a real
 * action, whatever its id (POST /api/actions once accepted any id a client
 * sent, 'demo' included).
 * Self-hosted only: hosted trials have their own first-action card on
 * /connect, and the public demo deployment is read-only.
 */
function demoHoldAvailable(): boolean {
  return !isHostedMode() && process.env.DASHCLAW_MODE !== 'demo';
}

/** GET: whether this caller can create a demo hold here. */
export function demoHoldAvailabilityResponse(request: Request) {
  return NextResponse.json({ available: demoHoldAvailable() && getOrgRole(request) === 'admin' });
}

/**
 * POST: create one simulated action held for approval. Admin only (signed-in
 * operator or admin API key). No body. A repeat while the demo hold is still
 * pending returns the same action.
 */
export async function createDemoHoldResponse(request: Request) {
  try {
    if (!demoHoldAvailable()) {
      return NextResponse.json({ error: 'Demo holds are only available on self-hosted instances.' }, { status: 404 });
    }
    if (getOrgRole(request) !== 'admin' || !getUserId(request)) {
      return NextResponse.json({ error: 'Admin access required to create a demo hold' }, { status: 403 });
    }

    const orgId = getOrgId(request);
    const rateLimit = await checkOrgRateLimit(orgId);
    if (!rateLimit.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(rateLimit.retryAfterMs / 1000));
      return NextResponse.json(
        { error: `Too many requests. Retry after ${retryAfterSeconds}s.`, code: 'ORG_RATE_LIMITED', retry_after_ms: rateLimit.retryAfterMs },
        { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
      );
    }

    const hold = await createDemoHold(getSql(), orgId);
    return NextResponse.json(
      { ...hold, demo: true, approval_path: '/approvals', decision_path: `/decisions/${hold.action_id}` },
      { status: 201 },
    );
  } catch (err) {
    return apiErrorResponse(err, 'APPROVALS DEMO POST');
  }
}
