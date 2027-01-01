export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { getSql as getDbSql } from '../../../lib/db';
import { apiErrorResponse } from '../../../lib/apiErrors';
import { validateActionOutcome, validateGuardInput } from '../../../lib/validate.js';
import { stripUnstorableChars } from '../../../lib/pg-text.js';
import { getOrgId, getUserId } from '../../../lib/org';
import { resolveAgentIdentity } from '../../../lib/identity-resolution';
import { resolveAgentIdentity as resolveGuardIdentity } from '../../../lib/guard-identity';
import { authorizeActionExecutionDetailed } from '../../../lib/guard/execution';
import { ATTEMPT_ID_RE } from '../../../lib/guard/route-claim';
import { claimRecordedApproval } from '../../../lib/repositories/actions.repository.execution';
import { DURABLE_APPROVAL_PROTOCOL } from '../../../lib/guard/durable-approval';
import { scanForPromptInjection } from '../../../lib/promptInjection';
import { EVENTS, publishOrgEvent } from '../../../lib/events';
import { clearApprovalNotifications } from '../../../lib/approvalNotifications';
import { redactAny } from '../../../lib/security';
import { estimateCost } from '../../../lib/billing';
import { getModelPricing } from '../../../lib/repositories/settings.repository';
import { maybeFireCostAlert } from '../../../lib/cost-alerts';
import { canTransition, illegalTransitionBody, nextStates } from '../../../lib/action-lifecycle';
import {
  getActionStatus,
  getActionWithRelations,
  updateActionOutcome,
  isApprovalOverdue,
  expireOverdueApproval,
  setContainmentAwaiting,
  stampExecutedDespite,
} from '../../../lib/repositories/actions.repository';

// Fleet attribution (v4.3): the ONE outcome_metadata key the server persists —
// the spawned subagent instance uuid the posttool extracts from an Agent/Task
// tool_response. String 1–200 chars, else null (the repository re-applies the
// same bound as the authoritative gate). Every other outcome_metadata key
// stays dropped, exactly as before.
function extractSpawnedAgentUuid(body: Record<string, unknown>): string | null {
  const meta = body.outcome_metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const value = (meta as Record<string, unknown>).spawned_agent_uuid;
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null;
}

// SECURITY (IMPORTANT 5, final fix wave 2026-07-27): the only shape
// hooks/dashclaw_pretool.py's _ensure_containment_worktree ever produces
// (dashclaw/contained-<branchSeg>, mirrored by cli/bin/dashclaw.js's
// containmentWorktreePath). Rejecting anything else stops an attacker from
// stamping an arbitrary ref that the operator's Promote later
// act-hash-binds into `git merge --no-ff <ref>`.
const CONTAINMENT_REF_RE = /^dashclaw\/contained-[A-Za-z0-9-]{1,64}$/;


export async function GET(request: Request, { params }: { params: Promise<{ actionId: string }> }) {
  try {
    const sql = getDbSql();
    const orgId = getOrgId(request);
    const { actionId } = await params;

    const result = await getActionWithRelations(sql, orgId, actionId);
    if (!result) {
      return NextResponse.json({ error: 'Action not found' }, { status: 404 });
    }

    // Lazy expiry self-heal (roadmap v2.3, pairing-flow precedent): checked in
    // JS first so the common poll path pays nothing; the flip's WHERE clause
    // re-checks status + overdue, so a racing approval wins cleanly (x402
    // reconcile rides inside the flip).
    if (result.action?.status === 'pending_approval' && isApprovalOverdue(result.action)) {
      const expired = await expireOverdueApproval(sql, orgId, actionId);
      if (expired) {
        void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: expired });
        result.action = { ...result.action, ...expired };
        after(() => clearApprovalNotifications(sql, {
          orgId, actionId, decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry',
        }));
      } else {
        const current = await getActionWithRelations(sql, orgId, actionId);
        if (current) result.action = current.action;
      }
    }

    // Plan deviations attached to this action (RFC 2026-08-11 §7: rides the
    // existing payload, no new route). Best-effort — a deviations read
    // failure must not break the action poll.
    let deviations: unknown[] = [];
    try {
      const { listDeviationsForAction } = await import('../../../lib/repositories/plan-deviations.repository');
      deviations = await listDeviationsForAction(sql, orgId, actionId);
    } catch (err) {
      console.warn('[Actions] deviations read failed (continuing):', (err as Error).message);
    }

    // allowed_next (additive): the lifecycle table's next states from the
    // current status (app/lib/action-lifecycle.ts), e.g. the resolutions an
    // agent waiting on a pending_approval row is waiting for.
    return NextResponse.json({
      ...result,
      action: result.action?.execution_protocol === DURABLE_APPROVAL_PROTOCOL
        ? { ...result.action, approval_mode: 'durable' }
        : result.action,
      deviations,
      allowed_next: nextStates(result.action?.status as string | null | undefined),
      // No protocol: the client that asked does not claim its own execution, so
      // the caller that waits for the answer claims it (claim_approval below).
      ...(result.action && result.action.execution_protocol == null && { approval_claim_required: true }),
    });
  } catch (error) {
    return apiErrorResponse(error, 'ACTION_GET');
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ actionId: string }> }) {
  try {
    const sql = getDbSql();
    const orgId = getOrgId(request);
    const { actionId } = await params;
    let body;
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }

    // A literal `null` (or non-object) JSON body would otherwise crash on the
    // body.close_if_running read below and surface as a 500; return the normal
    // 400 validation response instead.
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Validation failed', details: ['request body must be a JSON object'] }, { status: 400 });
    }

    if (body.claim_execution !== undefined) {
      if (body.claim_execution !== true || typeof body.attempt_id !== 'string'
        || !ATTEMPT_ID_RE.test(body.attempt_id)
        || Object.keys(body).some((key) => !['claim_execution', 'attempt_id', 'agent_id', 'act', 'guard_context'].includes(key))) {
        return NextResponse.json({ error: 'Invalid execution claim', code: 'INVALID_EXECUTION_CLAIM' }, { status: 400 });
      }
      let liveContext;
      let identity;
      if (body.guard_context !== undefined) {
        if (!body.guard_context || typeof body.guard_context !== 'object' || Array.isArray(body.guard_context)) {
          return NextResponse.json({ error: 'guard_context must be an object', code: 'INVALID_EXECUTION_CLAIM' }, { status: 400 });
        }
        const { valid, data, errors } = validateGuardInput({ ...body.guard_context, agent_id: body.agent_id, act: body.act });
        if (!valid || !data.act || !data.declared_goal || JSON.stringify(body.act) !== JSON.stringify(data.act)) {
          return NextResponse.json({ error: 'Resume requires valid guard context, a concrete act, and a declared goal',
            code: 'INVALID_EXECUTION_CLAIM', details: errors }, { status: 400 });
        }
        if (scanForPromptInjection(data.declared_goal).recommendation === 'block') {
          return NextResponse.json({ error: 'Input rejected: prompt injection pattern detected',
            code: 'INVALID_EXECUTION_CLAIM' }, { status: 400 });
        }
        await resolveGuardIdentity(request, data, sql);
        identity = {
          agent_id: typeof data.agent_id === 'string' ? data.agent_id : null,
          verified: data.verification_status === 'verified',
          verification_status: String(data.verification_status),
        };
        liveContext = data;
      } else {
        identity = await resolveAgentIdentity(request, { agentId: typeof body.agent_id === 'string' ? body.agent_id : null });
      }
      if (!identity.agent_id) {
        return NextResponse.json({ error: 'Execution claim requires agent identity', code: 'AGENT_IDENTITY_REQUIRED' }, { status: 403 });
      }
      const outcome = await authorizeActionExecutionDetailed(sql, {
        orgId, actionId, identity, principalId: getUserId(request) || '', attemptId: body.attempt_id,
        // The claim body skips validateActionRecord, so it strips here instead:
        // the act-content hash must digest the same bytes the record stored,
        // and validate() stripped those on the way in (app/lib/pg-text.js).
        act: liveContext?.act ?? stripUnstorableChars(body.act),
        ...(liveContext && { liveContext }),
      });
      const { claim: claimed, reason } = outcome;
      if (!claimed) {
        const strict = liveContext || outcome.strict === true;
        // 409 is reserved for the one genuine race: another attempt already
        // holds this action's execution slot, so a caller that proceeds could
        // double-execute. Anything else is the runtime unable to stamp a
        // verdict it already rendered — a 422 the caller can distinguish
        // instead of reading every refusal as a competing executor.
        if (reason === 'claim_conflict') {
          return NextResponse.json({ error: 'Action is not eligible for a new execution attempt. Reconcile its state before retrying.',
            code: 'EXECUTION_CLAIM_CONFLICT', ...(strict && { strict_execution_claim: true }), action_id: actionId }, { status: 409 });
        }
        return NextResponse.json({ error: reason === 'approval_unavailable'
          ? 'The approval for this action was already used by another call or has run out. Ask again if it should run once more.'
          : 'Execution claim could not be resolved; no competing attempt holds this action.',
          code: strict ? 'STRICT_EXECUTION_CLAIM_REFUSED' : 'EXECUTION_CLAIM_UNAVAILABLE',
          ...(strict && { strict_execution_claim: true }), claim_reason: reason, action_id: actionId }, { status: 422 });
      }
      return NextResponse.json({ claimed: true, action_id: actionId, attempt_id: body.attempt_id,
        claimed_at: claimed.execution_claimed_at,
        ...(outcome.strict && { strict_execution_claim: true }),
        ...('durable' in outcome && outcome.durable && { approval_mode: 'durable' }),
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    // The run of an approved request whose client does not claim its own
    // execution. dashclaw_wait_for_approval sends this once it reads the answer.
    if (body.claim_approval !== undefined) {
      if (body.claim_approval !== true || typeof body.attempt_id !== 'string' || !ATTEMPT_ID_RE.test(body.attempt_id)
        || Object.keys(body).some((key) => !['claim_approval', 'attempt_id'].includes(key))) {
        return NextResponse.json({ error: 'Invalid approval claim', code: 'INVALID_APPROVAL_CLAIM' }, { status: 400 });
      }
      const { claimedAt, refusal } = await claimRecordedApproval(sql, {
        orgId, actionId, principalId: getUserId(request) || '', attemptId: body.attempt_id,
      });
      if (refusal === 'not_found') return NextResponse.json({ error: 'Action not found' }, { status: 404 });
      if (refusal) {
        return NextResponse.json({ error: 'This approval cannot be claimed by this call.',
          code: 'APPROVAL_CLAIM_REFUSED', claim_reason: refusal, action_id: actionId }, { status: 409 });
      }
      return NextResponse.json({ claimed: true, action_id: actionId, attempt_id: body.attempt_id, claimed_at: claimedAt },
        { headers: { 'Cache-Control': 'no-store' } });
    }

    // Stop-hook contract — see dashclaw_stop.py. When true, the request's close
    // fields (CLOSE_FIELDS below) are applied atomically only
    // if the row is still `running`; token fields always apply. This prevents
    // a late Stop hook from clobbering a terminal state PostToolUse just wrote.
    const closeIfRunning = body.close_if_running === true;

    // Containment Verdicts (drizzle/0064): agent/hook-side flip — a contained
    // action becomes awaiting_promotion once its staged diff is ready for
    // operator review. Handled as an isolated branch (not part of
    // validateActionOutcome's schema): this is the ONLY containment_status
    // transition an agent-key caller may drive. The operator's
    // promote/discard verdict lives at
    // POST /api/actions/[actionId]/containment instead.
    if (body.containment_status !== undefined) {
      if (body.containment_status !== 'awaiting_promotion') {
        return NextResponse.json(
          { error: 'containment_status may only be set to "awaiting_promotion" via this route' },
          { status: 400 },
        );
      }
      if (body.containment_ref !== undefined && (typeof body.containment_ref !== 'string' || body.containment_ref.length > 256)) {
        return NextResponse.json(
          { error: 'containment_ref must be a string of at most 256 characters' },
          { status: 400 },
        );
      }
      // SECURITY (IMPORTANT 5): a ref, when present, must match the exact
      // shape the hook/CLI ever produce — an operator's Promote later
      // act-hash-binds this value into `git merge --no-ff <ref>`, so any
      // other string is a forged merge target, not a legitimate containment
      // branch.
      if (typeof body.containment_ref === 'string' && body.containment_ref.length > 0
        && !CONTAINMENT_REF_RE.test(body.containment_ref)) {
        return NextResponse.json(
          { error: 'containment_ref must match dashclaw/contained-<id>' },
          { status: 400 },
        );
      }

      // SECURITY (IMPORTANT 5): this transition must be bound to the
      // action's OWN agent — without this, any caller holding the org's
      // API key could flip an arbitrary action_id to awaiting_promotion and
      // stamp any (now format-validated) ref onto it, which the operator's
      // Promote would then merge. A JWKS-verified JWT's `sub` overrides the
      // self-asserted body agent_id (same identity contract as every other
      // action-creating route — see identity-resolution.ts); without either,
      // there is no way to bind this transition to an agent, so it is
      // rejected rather than silently trusting an unscoped caller.
      const identity = await resolveAgentIdentity(request, {
        agentId: typeof body.agent_id === 'string' ? body.agent_id : null,
      });
      if (!identity.agent_id) {
        return NextResponse.json(
          {
            error: 'A containment transition requires an attributable agent identity (agent_id or a verified token)',
            code: 'AGENT_IDENTITY_REQUIRED',
          },
          { status: 403 },
        );
      }

      // CAUTION: an empty-string ref must never reach setContainmentAwaiting —
      // its COALESCE(ref, containment_ref) would blank an existing ref for an
      // empty string (only null/undefined fall through the COALESCE).
      const containmentRef = typeof body.containment_ref === 'string' && body.containment_ref.length > 0
        ? body.containment_ref
        : undefined;
      const flipped = await setContainmentAwaiting(sql, orgId, actionId, identity.agent_id, containmentRef);
      if (!flipped) {
        // Single-statement WHERE gate (no read-then-write race): "not found",
        // wrong owner, wrong prior status, and a client ref conflicting with
        // the server-stamped containment_ref are all indistinguishable here
        // by design — none of them leak whether the action_id exists.
        return NextResponse.json(
          { error: 'Action not found, not in a contained state, or containment_ref conflicts with the server-stamped ref' },
          { status: 409 },
        );
      }
      void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: flipped });
      return NextResponse.json({ action: flipped });
    }

    // Enforcement visibility (F0, drizzle/0066): PostToolUse witnessed a
    // gated action execute anyway — the pretool verdict was block /
    // require_approval but the tool ran (observe mode, or a bypass). Isolated
    // branch like containment_status above: this is NOT an outcome (the
    // outcome route rightly refuses blocked/pending rows); it is evidence
    // that the verdict did not stop execution. The repository's WHERE gate
    // (status IN blocked/pending_approval, stamp NULL) makes a stray or
    // forged call against an ordinary row a no-op 409, and first writer wins.
    if (body.executed_despite !== undefined) {
      if (body.executed_despite !== 'block' && body.executed_despite !== 'require_approval') {
        return NextResponse.json(
          { error: 'executed_despite may only be "block" or "require_approval"' },
          { status: 400 },
        );
      }
      const stamped = await stampExecutedDespite(sql, orgId, actionId, body.executed_despite);
      if (!stamped) {
        // Not found, not a gated row, or already stamped — indistinguishable
        // by design (no action_id existence oracle, same as containment).
        return NextResponse.json(
          { error: 'Action not found, not in a gated status, or already stamped' },
          { status: 409 },
        );
      }
      void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: stamped });
      return NextResponse.json({ action: stamped });
    }

    const { valid, data, errors } = validateActionOutcome(body);
    if (!valid) {
      return NextResponse.json({ error: 'Validation failed', details: errors }, { status: 400 });
    }

    // Lifecycle guard (app/lib/action-lifecycle.ts). Close writes are gated on
    // status='running', so a status the table never lets an agent reach from
    // running (pending, pending_approval, blocked) is refused here with the
    // illegal_transition contract before any write, on both the Stop-hook and
    // the normal path. A request equal to the stored status is an identity
    // no-op: the status is dropped from the write and nothing moves.
    let identityStatus: string | null = null;
    if (data.status !== undefined && !canTransition('running', data.status, 'agent')) {
      const current = await getActionStatus(sql, orgId, actionId);
      if (!current) {
        return NextResponse.json({ error: 'Action not found' }, { status: 404 });
      }
      if (current.status !== data.status) {
        return NextResponse.json(
          { ...illegalTransitionBody(current.status as string | null, data.status, 'agent'), status: current.status },
          { status: 409 },
        );
      }
      identityStatus = data.status;
      delete data.status;
    }

    // `unconfirmed: true` marks a close by a hook that saw no evidence of how the
    // call ended: interrupted, or a harness that does not report exit codes. The
    // hook sends status 'completed' with it, the only word a server from before
    // this flag accepts. Stored as an unknown outcome, so it is not scored. The
    // server makes this mapping; an agent still cannot send 'unknown' itself.
    if (body.unconfirmed === true && data.status === 'completed') data.status = 'unknown';

    // SECURITY: clamp token/cost to reasonable bounds and auto-derive cost
    // when tokens are reported without an explicit cost_estimate. Matches the
    // POST path so hooks reporting tokens after the fact get priced the same.
    const MAX_TOKENS = 10_000_000;
    const MAX_COST_USD = 10_000;
    if (data.tokens_in !== undefined) data.tokens_in = Math.max(0, Math.min(Number(data.tokens_in) || 0, MAX_TOKENS));
    if (data.tokens_out !== undefined) data.tokens_out = Math.max(0, Math.min(Number(data.tokens_out) || 0, MAX_TOKENS));
    if (data.cost_estimate !== undefined) data.cost_estimate = Math.max(0, Math.min(Number(data.cost_estimate) || 0, MAX_COST_USD));
    if ((data.tokens_in || data.tokens_out) && data.cost_estimate === undefined) {
      const customPricing = await getModelPricing(sql, orgId);
      // Price from the stored model first. model is write-once in the
      // repository, so a model in this request is ignored when the row already
      // has one, and the cost must match the model the record keeps. The
      // request's model is used only when the row has none yet. (Hooks may
      // also report tokens with no model at all; the stored one covers that.)
      const existing = await getActionStatus(sql, orgId, actionId);
      const pricingModel = (existing?.model as string | null | undefined) || data.model || null;
      data.cost_estimate = estimateCost(data.tokens_in || 0, data.tokens_out || 0, pricingModel, customPricing as Parameters<typeof estimateCost>[3]);
    }

    // SECURITY: redact likely secrets before storing the outcome fields.
    const dlpFindings: Array<{ severity?: string; category?: string }> = [];
    for (const k of ['output_summary', 'error_message']) {
      if (data[k] != null) data[k] = redactAny(data[k], dlpFindings);
    }
    if (data.side_effects != null) data.side_effects = redactAny(data.side_effects, dlpFindings);
    if (data.artifacts_created != null) data.artifacts_created = redactAny(data.artifacts_created, dlpFindings);

    // Split into (close fields) and (everything else). Close fields only
    // apply via a status='running' gate so a late PATCH cannot rewrite a
    // terminal ledger row; other fields apply unconditionally so late
    // tokens/cost/model land even after the action is closed. The
    // close_if_running flag is retained for the Stop-hook contract but the
    // gate now always applies to prevent terminal-state overwrites.
    //
    // SECURITY: error_message, side_effects and artifacts_created are close
    // fields too. Any org key can PATCH any action in the org, and agents
    // sharing a key are indistinguishable here, so ownership cannot be
    // checked. What can be guaranteed is that the text someone later reads
    // off a record is frozen once the action leaves `running`: nothing can
    // be planted on a pending, denied or finished row. Only numbers and the
    // model name stay writable after the close.
    const CLOSE_FIELDS = new Set([
      'status', 'output_summary', 'timestamp_end',
      'error_message', 'side_effects', 'artifacts_created',
    ]);
    const closeData: Record<string, unknown> = {};
    const otherData: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (CLOSE_FIELDS.has(k)) closeData[k] = v;
      else otherData[k] = v;
    }

    // When only close-fields are being updated, pass through the
    // un-gated path if the caller has no token/cost/model data AND has not
    // opted into the Stop-hook contract. This preserves the historical
    // "404 when action not found" semantics for the common completion PATCH
    // while still blocking terminal-state overwrites when close_if_running
    // is set (the Stop-hook case).
    let updatedAction;
    const hasCloseFields = Object.keys(closeData).length > 0;
    const hasOtherFields = Object.keys(otherData).length > 0;

    // Fleet attribution (v4.3): persist ONLY outcome_metadata.spawned_agent_uuid
    // (merged into outcome_progress). Rides the UNGATED write in both branches —
    // a sync spawn's patch may land after Stop auto-closed the spawn row, and
    // the lineage stamp must still land (it is not a close field).
    const spawnedAgentUuid = extractSpawnedAgentUuid(body);
    const hasUngatedWrite = hasOtherFields || spawnedAgentUuid != null;
    const ungatedOptions = spawnedAgentUuid != null ? { spawnedAgentUuid } : undefined;

    if (closeIfRunning) {
      let closeResult = null;
      if (hasCloseFields) {
        // Stop-hook close: stamp closure provenance 'stop_autoclose' (v4.2).
        closeResult = await updateActionOutcome(sql, orgId, actionId, closeData, { gateStatus: 'running', closeSource: 'stop_autoclose' });
      }
      let tokenResult = null;
      if (hasUngatedWrite) {
        tokenResult = await updateActionOutcome(sql, orgId, actionId, otherData, ungatedOptions);
      }
      updatedAction = tokenResult || closeResult;
      if (!updatedAction) {
        // Gate failed AND no non-close data — re-fetch to return the current row.
        const rel = await getActionWithRelations(sql, orgId, actionId);
        if (!rel) {
          return NextResponse.json({ error: 'Action not found' }, { status: 404 });
        }
        updatedAction = rel.action;
      }
    } else {
      // Non-Stop-hook PATCH. Gate close-fields against terminal statuses to
      // prevent rewriting the ledger; allow token/cost/model through always.
      // If neither close-path nor other-path matches, action does not exist.
      let closeResult = null;
      if (hasCloseFields) {
        // Normal completion PATCH: stamp closure provenance 'outcome' (v4.2).
        closeResult = await updateActionOutcome(sql, orgId, actionId, closeData, { gateStatus: 'running', closeSource: 'outcome' });
      }
      let tokenResult = null;
      if (hasUngatedWrite) {
        tokenResult = await updateActionOutcome(sql, orgId, actionId, otherData, ungatedOptions);
      }
      updatedAction = tokenResult || closeResult;
      if (!updatedAction) {
        // If no close fields were submitted, null from updateActionOutcome
        // definitively means the action does not exist (no gate was applied).
        if (!hasCloseFields && identityStatus === null) {
          return NextResponse.json({ error: 'Action not found' }, { status: 404 });
        }
        // Close-fields path returned null — either not found OR a row that is
        // no longer running. Lightweight repository lookup distinguishes them.
        const current = await getActionStatus(sql, orgId, actionId);
        if (!current) {
          return NextResponse.json({ error: 'Action not found' }, { status: 404 });
        }
        // Close fields with no status ride the agent's running -> running edge.
        const requested = (closeData.status as string | undefined) ?? identityStatus ?? 'running';
        if (current.status === requested) {
          // Identity (requested equals stored): no-op success. Nothing was
          // written, so no event or cost alert fires a second time.
          const rel = await getActionWithRelations(sql, orgId, actionId);
          const action = rel?.action ?? current;
          return NextResponse.json({
            action,
            allowed_next: nextStates(action.status as string | null | undefined),
            security: {
              clean: dlpFindings.length === 0,
              findings_count: dlpFindings.length,
              critical_count: dlpFindings.filter(f => f.severity === 'critical').length,
              categories: [...new Set(dlpFindings.map(f => f.category))],
            },
          });
        }
        return NextResponse.json(
          { ...illegalTransitionBody(current.status as string | null, requested, 'agent'), status: current.status },
          { status: 409 },
        );
      }
    }

    // Emit real-time event
    void publishOrgEvent(EVENTS.ACTION_UPDATED, {
      orgId,
      action: updatedAction,
    });

    // Cost alert — fires webhooks + native notifications if this action
    // crossed the configured per-action cost threshold. Awaited briefly so
    // the HTTP response carries accurate {alert: ...} metadata, but the
    // delivery itself is fire-and-forget inside maybeFireCostAlert.
    const costAlert = await maybeFireCostAlert(sql, orgId, updatedAction);

    return NextResponse.json({
      action: updatedAction,
      allowed_next: nextStates(updatedAction.status as string | null | undefined),
      security: {
        clean: dlpFindings.length === 0,
        findings_count: dlpFindings.length,
        critical_count: dlpFindings.filter(f => f.severity === 'critical').length,
        categories: [...new Set(dlpFindings.map(f => f.category))],
      },
      ...(costAlert.fired ? { cost_alert: { threshold: costAlert.threshold, severity: (costAlert.signal as { severity?: string } | undefined)?.severity } } : {}),
    });
  } catch (error) {
    return apiErrorResponse(error, 'ACTION_PATCH');
  }
}
