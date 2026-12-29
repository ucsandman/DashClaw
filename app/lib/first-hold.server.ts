import { NextResponse } from 'next/server';
import { getSql } from './db';
import { getOrgId, getOrgRole, getUserId } from './org';
import { apiErrorResponse } from './apiErrors';
import { isHostedMode } from './hosted/flag';
import { evaluateGuard } from './guard';
import { recordRunningAction, type GuardData, type GuardSql } from './guard/route-record';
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
  /** 'policy' when the org's own rules held it, 'demo' when they would not have. */
  held_by: 'policy' | 'demo';
}

/**
 * Create (or return the still-open) simulated held action. The org's real
 * policies grade the act, so the card shows the rule that fired. If the rules
 * would let it through (edited Short List, approval pause), it is held anyway:
 * the button exists to show the hold. Writes no hosted trial or funnel rows
 * and sends no external alerts (`quiet`).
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

  const result = await evaluateGuard(orgId, data as GuardData, sql);
  const heldByPolicy = result.decision === 'require_approval';

  // The guard may rewrite action_type to what the act looks like ('security').
  // The record keeps the demo type, which is what every demo label keys on.
  const rec = await recordRunningAction(
    sql,
    orgId,
    { ...data, action_type: DEMO_HOLD_ACTION_TYPE } as GuardData,
    { ...result, decision: 'require_approval' },
    DEMO_HOLD_PRINCIPAL,
    null,
    { reuseOpenRequest: true, quiet: true },
  );
  if (!rec.recorded || !rec.action_id) {
    throw new Error(rec.reason || 'Failed to record the demo hold');
  }
  return { action_id: rec.action_id, held_by: heldByPolicy ? 'policy' : 'demo' };
}

/**
 * The HTTP surface, served as /api/approvals/demo by the [actionId] approval
 * route ('demo' can never collide with an action id, which is always act_*).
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

    const hold = await createDemoHold(getSql(), getOrgId(request));
    return NextResponse.json(
      { ...hold, demo: true, approval_path: '/approvals', decision_path: `/decisions/${hold.action_id}` },
      { status: 201 },
    );
  } catch (err) {
    return apiErrorResponse(err, 'APPROVALS DEMO POST');
  }
}
