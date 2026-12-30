export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getSql } from '../../../../lib/db';
import { getOrgId, getOrgRole, getUserId } from '../../../../lib/org';
import { logActivity } from '../../../../lib/audit';
import { apiErrorResponse } from '../../../../lib/apiErrors';
import { dispatchDashboardApprovalEffects } from '../../../../lib/dashboard-approval-effects';
import { digestJson } from '../../../../lib/integrity/canonicalize';
import {
  approveWithScopedGrant,
  createApprovalGrant,
  getActionForGrant,
  isApprovalOverdue,
  listPendingApprovalsForGrant,
} from '../../../../lib/repositories/actions.repository';
import type { PendingApprovalForGrant } from '../../../../lib/repositories/actions.repository.approvals';
import { getActivePermissionTask } from '../../../../lib/repositories/scoped-permissions.repository';
import {
  permissionBinding, permissionMode, permissionRiskCovered, samePermissionBinding,
} from '../../../../lib/guard/scoped-permissions';
import type { PermissionMode } from '../../../../lib/guard/scoped-permissions';
import {
  getActivePolicies,
  getGuardDecisionById,
} from '../../../../lib/repositories/guardrails.repository';
import {
  extractDecisionShape,
  shapeIsGrantable,
  targetPrefixCovers,
  grantMatches,
  grantCoversRisk,
  GRANT_DEFAULT_MAX_RISK,
} from '../../../../lib/policy-shapes';
import { RISK_HIGH_MIN } from '../../../../lib/riskThresholds';
import { isDemoHold } from '../../../../lib/first-hold.js';

/** Hours the operator may pick. 1h / 24h / 7d / 30d. */
const ALLOWED_TTL_HOURS = [1, 24, 168, 720];
const GRANT_PREVIEW_LIMIT = 200;

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseIdArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string' && raw.startsWith('[')) {
    try { return (JSON.parse(raw) as unknown[]).map(String); } catch { return []; }
  }
  return [];
}

function ttlFromRequest(request: Request, body?: Record<string, unknown>): number | null {
  const urlTtl = new URL(request.url).searchParams.get('ttl_hours');
  const raw = body?.ttl_hours ?? urlTtl ?? 24;
  const ttl = Number(raw);
  return ALLOWED_TTL_HOURS.includes(ttl) ? ttl : null;
}

async function prepareGrant(sql: ReturnType<typeof getSql>, orgId: string, actionId: string, userId: string, ttlHours: number) {
  const action = await getActionForGrant(sql, orgId, actionId);
  if (!action) return { error: 'Action not found', code: 'NOT_FOUND', status: 404 } as const;
  if (action.status === 'expired' || isApprovalOverdue(action)) {
    return { error: 'Approval expired', code: 'APPROVAL_EXPIRED', status: 410 } as const;
  }
  if (action.status !== 'pending_approval') {
    return { error: 'Action is not pending approval', code: 'NOT_PENDING', status: 400 } as const;
  }
  if (userId !== 'operator' && userId !== `trial:${orgId}` && action.created_by === userId) {
    return { error: 'The credential that created this action cannot grant it.', code: 'SELF_APPROVAL_FORBIDDEN', status: 403 } as const;
  }
  if (isDemoHold(action)) {
    return { error: 'This is a demo hold. There is nothing to stop asking about.', code: 'DEMO_HOLD', status: 400 } as const;
  }
  if (action.risk_score >= RISK_HIGH_MIN) {
    return { error: `This action scored ${action.risk_score}. Anything at or above ${RISK_HIGH_MIN} needs a human decision every time and cannot be granted away. To change that, loosen the rule on /policies.`, code: 'GRANT_RISK_CEILING', status: 403 } as const;
  }

  const shape = extractDecisionShape({ action_type: action.action_type, context: action.context });
  if (!shapeIsGrantable(shape.target_prefix)) {
    return { error: `"${shape.label}" has no target scope — an unscoped grant would blanket-allow every "${shape.action_type}" action and silently disable any approval rule covering it. Review these individually instead.`, code: 'UNSCOPED_GRANT_REJECTED', status: 400 } as const;
  }

  // The shape names the action's target only. When the action also touches
  // something outside it, the grant would never match that action again, and
  // "won't ask again" would be untrue.
  if (!targetPrefixCovers(String(shape.target_prefix), parseJsonObject(action.context))) {
    return { error: `This action also touches files or hosts outside "${shape.target_prefix}". A permission for that target would not cover it, so DashClaw would keep asking. Approve this one on its own instead.`, code: 'GRANT_DOES_NOT_COVER_ACTION', status: 400 } as const;
  }

  const decision = action.guard_decision_id
    ? await getGuardDecisionById(sql, orgId, action.guard_decision_id)
    : null;
  const matchedIds = new Set(parseIdArray((decision as { matched_policies?: unknown } | null)?.matched_policies));
  if (matchedIds.size > 0) {
    const policies = await getActivePolicies(sql, orgId);
    const blocker = policies.find((p) => p.policy_type !== 'allow_grant' && matchedIds.has(String(p.id)) && parseJsonObject(p.rules).ungrantable === true);
    if (blocker) return { error: `"${String(blocker.name)}" is marked ungrantable — grants cannot clear it, so this one always needs a human.`, code: 'GRANT_REFUSED_BY_POLICY', status: 403 } as const;
  }

  const createdAt = new Date().toISOString();
  const rules = {
    action_type: shape.action_type,
    target_prefix: shape.target_prefix,
    expires_at: new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString(),
    max_risk: GRANT_DEFAULT_MAX_RISK,
    _grant: true,
    _provenance: { source_action_id: actionId, actor_id: userId, created_at: createdAt },
  };
  // Read siblings before POST mutates policy state. GET and POST share this exact calculation.
  const candidates = await listPendingApprovalsForGrant(sql, orgId, shape.action_type);
  const allReleaseIds = [actionId, ...candidates.rows
    .filter((candidate) => candidate.action_id !== actionId)
    .filter((candidate) => userId === 'operator' || userId === `trial:${orgId}` || candidate.created_by !== userId)
    .filter((candidate) => grantCoversRisk(rules, candidate.risk_score))
    .filter((candidate) => grantMatches(rules, { ...parseJsonObject(candidate.context), action_type: candidate.action_type }))
    .map((candidate) => candidate.action_id)];
  const releaseIds = allReleaseIds.slice(0, GRANT_PREVIEW_LIMIT);
  return {
    action,
    shape,
    rules,
    preview: {
      scope: shape.action_type,
      target: shape.target_prefix,
      matching_count: releaseIds.length,
      release_ids: releaseIds,
      truncated: candidates.truncated || allReleaseIds.length > GRANT_PREVIEW_LIMIT,
    },
  } as const;
}

function authError(request: Request) {
  if (getOrgRole(request) !== 'admin') return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!getUserId(request)) return NextResponse.json({ error: 'Grants require an attributable principal', code: 'APPROVER_IDENTITY_REQUIRED' }, { status: 403 });
  return null;
}

function scopedAuthError(request: Request) {
  if (!['session', 'local-admin', 'trial'].includes(request.headers.get('x-auth-kind') ?? '')) {
    return NextResponse.json({ error: 'Scoped permissions require an authenticated human dashboard session', code: 'HUMAN_SESSION_REQUIRED' }, { status: 403 });
  }
  return null;
}

function sourceBinding(action: PendingApprovalForGrant, context: Record<string, unknown>) {
  if (action.decision !== 'require_approval' || !permissionRiskCovered(action.risk_score)) return null;
  const binding = permissionBinding(context);
  return binding && binding.action_type === action.action_type && binding.agent_id === action.agent_id
    && binding.principal_id === action.created_by && binding.act_content_hash === action.act_content_hash
    ? binding : null;
}

async function prepareScopedGrant(
  sql: ReturnType<typeof getSql>, orgId: string, actionId: string, userId: string, ttlHours: number, mode: PermissionMode,
) {
  const action = await getActionForGrant(sql, orgId, actionId);
  if (!action) return { error: 'Action not found', code: 'NOT_FOUND', status: 404 } as const;
  if (action.status === 'expired' || isApprovalOverdue(action)) {
    return { error: 'Approval expired', code: 'APPROVAL_EXPIRED', status: 410 } as const;
  }
  if (action.status !== 'pending_approval') return { error: 'Action is not pending approval', code: 'NOT_PENDING', status: 400 } as const;
  if (action.created_by === userId) return { error: 'The credential that created this action cannot grant it.', code: 'SELF_APPROVAL_FORBIDDEN', status: 403 } as const;
  if (isDemoHold(action)) {
    return { error: 'This is a demo hold. There is nothing to stop asking about.', code: 'DEMO_HOLD', status: 400 } as const;
  }
  if (!permissionRiskCovered(action.risk_score)) {
    return { error: 'The recorded action exceeds the scope risk ceiling or has no verified risk score.', code: 'GRANT_RISK_CEILING', status: 403 } as const;
  }

  const context = parseJsonObject(action.context);
  const binding = sourceBinding(action, context);
  if (!binding) return { error: 'Scoped permissions require a verified agent and credential with an exact bodyless HTTP resource.', code: 'GRANT_SCOPE_UNVERIFIED', status: 409 } as const;

  const task = mode === 'task' && typeof context.task_id === 'string' && context.task_id
    ? await getActivePermissionTask(sql, orgId, context.task_id, binding.agent_id)
    : null;
  if (mode === 'task' && (!task || task.revision !== context._permission_task_revision)) {
    return { error: 'A live task assigned to this verified agent could not be confirmed.', code: 'GRANT_TASK_UNVERIFIED', status: 409 } as const;
  }

  const policies = await getActivePolicies(sql, orgId);
  const ungrantable = new Map(policies.filter((policy) => policy.policy_type !== 'allow_grant' && parseJsonObject(policy.rules).ungrantable === true)
    .map((policy) => [String(policy.id), String(policy.name)]));
  const refusedBy = (candidate: PendingApprovalForGrant) => parseIdArray(candidate.matched_policies).find((id) => ungrantable.has(id));
  const blocker = refusedBy(action);
  if (blocker) return { error: `"${ungrantable.get(blocker)}" is marked ungrantable.`, code: 'GRANT_REFUSED_BY_POLICY', status: 403 } as const;

  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + ttlHours * 3_600_000).toISOString();
  const rules = {
    ...binding, mode, expires_at: expiresAt, max_risk: GRANT_DEFAULT_MAX_RISK, _grant: true,
    ...(task ? { task } : {}),
    _provenance: { source_action_id: actionId, actor_id: userId, created_at: createdAt.toISOString() },
  };
  const candidates = await listPendingApprovalsForGrant(sql, orgId, binding.action_type);
  const siblings = candidates.rows.filter((candidate) => candidate.action_id !== actionId);
  const matches = siblings.filter((candidate) => {
    if (candidate.created_by === userId || refusedBy(candidate)) return false;
    const candidateContext = parseJsonObject(candidate.context);
    const candidateBinding = sourceBinding(candidate, candidateContext);
    return candidateBinding && samePermissionBinding(rules, candidateBinding)
      && (!task || (candidateContext.task_id === task.id && candidateContext._permission_task_revision === task.revision));
  });
  const matchedIds = [actionId, ...matches.map((candidate) => candidate.action_id)];
  const included = new Set(matchedIds);

  return {
    binding, task, rules,
    preview: {
      preview_id: digestJson({ orgId, actionId, userId, ttlHours, mode, binding, task }),
      mode, scope: binding.action_type, target: binding.resource, agent_id: binding.agent_id,
      task_id: task?.id ?? null, task_revision: task?.revision ?? null, expires_at: expiresAt,
      matching_count: matchedIds.length, matched_ids: matchedIds, nonmatching_count: siblings.length - matches.length,
      nonmatching_ids: siblings.filter((candidate) => !included.has(candidate.action_id)).slice(0, 5).map((candidate) => candidate.action_id),
      release_ids: [], truncated: candidates.truncated,
    },
  } as const;
}

export async function GET(request: Request, { params }: { params: Promise<{ actionId: string }> }) {
  try {
    const denied = authError(request);
    if (denied) return denied;
    const ttlHours = ttlFromRequest(request);
    if (ttlHours == null) return NextResponse.json({ error: `ttl_hours must be one of ${ALLOWED_TTL_HOURS.join(', ')}`, code: 'INVALID_TTL' }, { status: 400 });
    const { actionId } = await params;
    const mode = new URL(request.url).searchParams.get('mode');
    if (mode !== null) {
      if (!permissionMode(mode)) return NextResponse.json({ error: 'Invalid permission mode', code: 'INVALID_GRANT_MODE' }, { status: 400 });
      const denied = scopedAuthError(request);
      if (denied) return denied;
      const prepared = await prepareScopedGrant(getSql(), getOrgId(request), actionId, getUserId(request)!, ttlHours, mode);
      if ('error' in prepared) return NextResponse.json({ error: prepared.error, code: prepared.code }, { status: prepared.status });
      return NextResponse.json(prepared.preview);
    }
    const prepared = await prepareGrant(getSql(), getOrgId(request), actionId, getUserId(request)! , ttlHours);
    if ('error' in prepared) return NextResponse.json({ error: prepared.error, code: prepared.code }, { status: prepared.status });
    return NextResponse.json(prepared.preview);
  } catch (error) {
    return apiErrorResponse(error, 'APPROVAL GRANT GET');
  }
}

/**
 * POST /api/approvals/[actionId]/grant — mint an allow_grant from an approval
 * card and report which pending approvals it covers.
 *
 * Explicit duration/task permission creation also approves the source in
 * the same database transition. It never resolves a sibling approval.
 * Legacy requests without a mode only create a grant. Their caller fans the
 * returned release_ids out over the existing per-item
 * POST /api/approvals/[actionId], exactly the way bulk approve already does
 * (app/lib/bulkAction.ts). That keeps ONE approval path carrying one audit,
 * event, notification-clearing, calibration and webhook chain. A second copy
 * of that ~150-line chain inside this route would drift from it silently, and
 * the drift would be invisible until an operator's ledger went wrong.
 *
 * Body: { ttl_hours?: 1 | 24 | 168 | 720 }  (default 24)
 */
export async function POST(request: Request, { params }: { params: Promise<{ actionId: string }> }) {
  try {
    const { actionId } = await params;
    const orgId = getOrgId(request);
    const denied = authError(request);
    if (denied) return denied;
    const userId = getUserId(request);
    const rawBody = await request.text();
    let body: Record<string, unknown> = {};
    if (rawBody.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected an object');
        body = parsed as Record<string, unknown>;
      } catch {
        return NextResponse.json({ error: 'Expected a JSON grant request', code: 'INVALID_GRANT_REQUEST' }, { status: 400 });
      }
    }
    const ttlHours = ttlFromRequest(request, body);
    if (ttlHours == null) return NextResponse.json({ error: `ttl_hours must be one of ${ALLOWED_TTL_HOURS.join(', ')}`, code: 'INVALID_TTL' }, { status: 400 });

    const sql = getSql();
    const queryMode = new URL(request.url).searchParams.get('mode');
    if (Object.hasOwn(body, 'mode') || queryMode !== null) {
      const mode = Object.hasOwn(body, 'mode') ? body.mode : queryMode;
      if (!permissionMode(mode) || (queryMode !== null && queryMode !== mode)) {
        return NextResponse.json({ error: 'Invalid permission mode', code: 'INVALID_GRANT_MODE' }, { status: 400 });
      }
      const denied = scopedAuthError(request);
      if (denied) return denied;
      const prepared = await prepareScopedGrant(sql, orgId, actionId, userId!, ttlHours, mode);
      if ('error' in prepared) return NextResponse.json({ error: prepared.error, code: prepared.code }, { status: prepared.status });
      if (body.preview_id !== prepared.preview.preview_id) {
        return NextResponse.json({ error: 'Review the current permission preview before confirming', code: 'GRANT_PREVIEW_CHANGED' }, { status: 409 });
      }
      const resolution = await approveWithScopedGrant(sql, orgId, actionId, userId!, {
        id: `gp_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        name: `[Permission] ${mode} ${actionId}`,
        rules: JSON.stringify(prepared.rules),
        binding: prepared.binding, task: prepared.task, maxRisk: RISK_HIGH_MIN,
      });
      if (!resolution) return NextResponse.json({ error: 'Permission already exists or the approval scope changed', code: 'GRANT_SOURCE_CHANGED' }, { status: 409 });
      const { action, policy } = resolution;
      after(() => logActivity({
        orgId, actorId: userId, action: 'policy.grant_created', resourceType: 'policy',
        resourceId: (policy as { id?: string }).id,
        details: { from_action: actionId, mode, task_id: prepared.task?.id, ttl_hours: ttlHours, covers: prepared.preview.matching_count },
        request,
      }, sql));
      await dispatchDashboardApprovalEffects(sql, {
        orgId, actionId, userId: userId!, decision: 'allow', reasoning: '', request, action,
        permissionId: String(policy.id),
      });
      return NextResponse.json({ ok: true, approved: true, policy, ...prepared.preview }, { status: 201 });
    }
    const prepared = await prepareGrant(sql, orgId, actionId, userId!, ttlHours);
    if ('error' in prepared) return NextResponse.json({ error: prepared.error, code: prepared.code }, { status: prepared.status });
    const policy = await createApprovalGrant(sql, orgId, actionId, userId!, {
      id: `gp_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      name: `[Grant] ${prepared.shape.label}`,
      rules: JSON.stringify(prepared.rules),
    });
    if (!policy) return NextResponse.json({ error: 'Action is no longer eligible for a grant', code: 'GRANT_SOURCE_CHANGED' }, { status: 409 });

    after(() => logActivity({
      orgId,
      actorId: userId,
      action: 'policy.grant_created',
      resourceType: 'policy',
      resourceId: (policy as { id?: string } | null)?.id,
      details: { from_action: actionId, shape: prepared.shape.key, ttl_hours: ttlHours, covers: prepared.preview.matching_count },
      request,
    }, sql));

    return NextResponse.json({ ok: true, policy, ...prepared.preview }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error, 'APPROVAL GRANT POST');
  }
}
