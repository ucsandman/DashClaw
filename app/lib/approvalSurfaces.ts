import { after } from 'next/server';
import { fireTelegramApproval } from './telegramApprovals';
import { fireDiscordApproval } from './discordApprovals';
import { fireWebhooksForApproval } from './webhooks';
import { redactAny } from './security';
import { readingOf, type DescribeInput } from './plain-language';
import type { SqlTag } from './types/db';

/** The minimal shape this module reads off a created action record. */
interface CreatedAction {
  status?: string;
  [key: string]: unknown;
}

/** Guard decision fields surfaced to operators. Loosely typed at this boundary. */
interface GuardDecisionLike {
  matched_policies?: unknown;
  reason?: unknown;
  [key: string]: unknown;
}

/** What a chat message may be written from: the same redacted fields as the /approvals card. */
export type ApprovalGuardContext = Pick<DescribeInput, 'act' | 'evidence_flags' | 'target' | 'intel' | 'reading'>;

/**
 * Reads the stored guard context at most once, on first call. The action row
 * carries only a goal line, and for an MCP call that is just a tool name.
 * Fail-open: null means the message says what the goal line alone can say.
 */
function guardContextReader(action: CreatedAction, sql: SqlTag, orgId: string): () => Promise<ApprovalGuardContext | null> {
  let read: Promise<ApprovalGuardContext | null> | undefined;
  return () => (read ??= (async () => {
    const id = action.guard_decision_id;
    if (typeof id !== 'string' || !id) return null;
    try {
      const { getGuardContextsByIds } = await import('./repositories/actions.repository');
      const stored = (await getGuardContextsByIds(sql as never, orgId, [id])).get(id);
      if (!stored) return null;
      const safe = redactAny(stored, []) as ApprovalGuardContext;
      const { act, evidence_flags, target, intel } = safe;
      return { act, evidence_flags, target, intel, reading: readingOf(safe, action.declared_goal) };
    } catch (err) {
      console.warn('[ApprovalSurfaces] guard context read failed, describing from the goal line:', (err as Error)?.message);
      return null;
    }
  })());
}

/**
 * Fire the operator approval surfaces (Telegram, Discord, outbound webhook) for a
 * newly-created `pending_approval` action. Mirrors the inline firing in
 * POST /api/actions so every path that creates a pending_approval record notifies
 * operators the same way.
 *
 * Fire-and-forget via `after()` so the HTTP response is never blocked (Vercel
 * freezes the lambda once the response returns unless `after()` is used); each
 * surface no-ops when its channel is unconfigured.
 *
 * Human-facing prompts (Telegram, Discord) go through the interruption budget —
 * suppressed when a matched policy or the fleet has tripped its flood threshold.
 * Machine-facing webhooks are never suppressed.
 *
 * @param createdAction  the action record returned by createActionRecord
 * @param sql            the Neon sql tag
 * @param orgId
 * @param guardDecision  the guard decision (for matched_policies/reason)
 */
export function fireApprovalSurfaces(
  createdAction: CreatedAction | null | undefined,
  sql: SqlTag,
  orgId: string,
  guardDecision: GuardDecisionLike | null = null,
): void {
  if (!createdAction || createdAction.status !== 'pending_approval') return;

  // Human-facing prompts go through the interruption budget. Fail-open: any
  // flood-check error falls back to today's per-action behavior.
  after(async () => {
    let suppress = false;
    try {
      const { evaluateApprovalFlood, notifyNewFloods, matchedPolicyIds } = await import('./approval-flood');
      const flood = await evaluateApprovalFlood(sql, orgId);
      if (flood.newlyTripped.length) {
        await notifyNewFloods(sql, orgId, flood.newlyTripped, flood.windowMin);
      }
      const matched = matchedPolicyIds(guardDecision);
      suppress = flood.fleetTripped || matched.some((id) => flood.suppressed.has(id));
    } catch (err) {
      console.warn('[approval-flood] check failed — keeping per-action prompts:', (err as Error)?.message);
    }
    if (!suppress) {
      const readContext = guardContextReader(createdAction, sql, orgId);
      await Promise.allSettled([
        fireTelegramApproval(createdAction, sql, orgId, readContext),
        fireDiscordApproval(createdAction, sql, orgId, readContext),
      ]);
    }
  });

  after(() => fireWebhooksForApproval(orgId, 'approval_pending', {
    ...createdAction,
    matched_policies: guardDecision?.matched_policies as unknown[] | undefined,
    reason: guardDecision?.reason as string | null | undefined,
  }, sql).catch(() => {}));
}
