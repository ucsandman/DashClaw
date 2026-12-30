/**
 * The signed approval link carried by email and text messages.
 *
 * Opening a link never decides anything. Mail scanners and link previewers
 * follow every URL in a message, so the link lands on the phone approval page
 * and the decision is a separate, explicit request the person makes there.
 * The token is single-use and dies the moment the approval is answered
 * anywhere.
 *
 * A link is a bearer credential: whoever holds it can answer. So only the
 * channels that deliver to ONE named approver (a mailbox, a phone number) may
 * mint a redeemable link. A Teams card or a PagerDuty incident is read by a
 * whole team, most of whom are not on the approver list, so tokens minted for
 * those channels are refused here and only work through that channel's own
 * authenticated callback.
 */
import { isApprovalOverdue } from '../repositories/actions.repository';
import { getLinkedActionView, type ApprovalChannelTokenRow } from '../repositories/approval-channel-tokens.repository';
import type { SqlTag } from '../types/db';
import { getChannelToken } from '../repositories/approval-channel-tokens.repository';
import { channelEnabled, loadChannelConfig } from './config';
import { loadApprovalGate } from './policy';
import { getChannelAdapter } from './registry';
import { resolveApprovalFromChannel } from './resolve';
import { claimTarget } from './targets';
import { hashLinkToken, hashesMatch, verifyLinkRequest, type LinkIntent } from './tokens';
import type { ApprovalChannel, Decision, ResolveOutcome } from './types';

/** Channels whose links may be redeemed by whoever holds them. */
export const LINK_REDEEMABLE_CHANNELS: readonly string[] = ['email', 'sms'];

export type LinkPreview =
  | { state: 'invalid' }
  | {
      /** 'review': still waiting, but it has to be answered in DashClaw. */
      state: 'pending' | 'resolved' | 'expired' | 'review';
      channel: string;
      /** Final status when state is 'resolved'. */
      current?: string;
      expires_at?: string | null;
      action: {
        action_id: string;
        agent_id: string;
        action_type: string;
        declared_goal: string;
        risk_score: number;
        reversible_label: string;
        summary: string;
        plain_lines: string[];
      };
    };

/** What a link request presents instead of the token itself. See tokens.ts, "Link requests". */
export interface LinkCredential {
  id: unknown;
  proof: unknown;
}

/**
 * The stored row a link request may act on, with the token it stands for.
 * Null unless ALL of these hold: the proof verifies for this exact intent,
 * the row exists and was minted under the current secret, the channel is one
 * whose links are redeemable, the channel is still switched on, and the
 * person it was sent to is still on that channel's approver list.
 */
async function redeemableRow(
  sql: SqlTag,
  credential: LinkCredential,
  intent: LinkIntent,
): Promise<{ row: ApprovalChannelTokenRow; token: string } | null> {
  const verified = verifyLinkRequest(credential?.id, intent, credential?.proof);
  if (!verified) return null;
  const row = await getChannelToken(sql, verified.rowId);
  if (!row || !row.token_hash) return null;
  if (!hashesMatch(row.token_hash, hashLinkToken(verified.token))) return null;
  if (!LINK_REDEEMABLE_CHANNELS.includes(row.channel)) return null;

  const adapter = getChannelAdapter(row.channel);
  if (!adapter?.acceptsRecipient) return null;
  let config;
  try {
    config = await loadChannelConfig(sql, row.org_id, { failClosed: true });
  } catch {
    return null;
  }
  if (!channelEnabled(config, adapter.id) || !adapter.acceptsRecipient(config, row.recipient)) return null;
  return { row, token: verified.token };
}

function tokenExpired(row: ApprovalChannelTokenRow, nowMs: number = Date.now()): boolean {
  const at = new Date(String(row.expires_at)).getTime();
  return !Number.isFinite(at) || at <= nowMs;
}

/** What the confirm page shows for a link. Reveals nothing for a token that does not verify. */
export async function previewLink(sql: SqlTag, credential: LinkCredential): Promise<LinkPreview> {
  const found = await redeemableRow(sql, credential, 'preview');
  if (!found) return { state: 'invalid' };
  const { row } = found;
  const view = await getLinkedActionView(sql, row.org_id, row.action_id);
  if (!view) return { state: 'invalid' };

  // The page a link opens is part of the channel: it shows what the channel
  // may show now, not what the message was allowed to show when it was sent.
  const channel = row.channel as ApprovalChannel;
  const gate = await loadApprovalGate(sql, row.org_id, row.action_id);
  if (!gate) return { state: 'invalid' };
  const content = gate.content(channel);
  const action = {
    action_id: content.actionId,
    agent_id: content.agent,
    action_type: content.actionType,
    declared_goal: content.goal,
    risk_score: content.risk,
    reversible_label: content.reversibleLabel,
    summary: content.summary,
    plain_lines: content.plainLines,
  };

  const current = String(view.status ?? '');
  if (current !== 'pending_approval' && current !== 'expired') {
    return { state: 'resolved', channel: row.channel, current, action };
  }
  if (current === 'expired' || isApprovalOverdue(view) || tokenExpired(row)) {
    return { state: 'expired', channel: row.channel, action };
  }
  // A spent link whose request still waits was refused, or its answer is landing
  // right now. Either way DashClaw is the place to look, and it is not "answered".
  if (row.consumed_at || !gate.routedTo(channel) || !gate.approver(channel, `${channel}:${row.recipient ?? ''}`)) {
    return { state: 'review', channel: row.channel, action };
  }
  return { state: 'pending', channel: row.channel, expires_at: row.expires_at, action };
}

/** Spend a link and resolve its approval. */
export async function resolveLink(
  sql: SqlTag,
  input: { credential: LinkCredential; decision: Decision; reasoning?: string | null; defer?: (work: () => Promise<unknown>) => void },
): Promise<ResolveOutcome> {
  const found = await redeemableRow(sql, input.credential, input.decision);
  if (!found) return { status: 'invalid_target' };
  const { row, token } = found;

  const claimed = await claimTarget(sql, {
    orgId: row.org_id,
    channel: row.channel,
    target: { linkToken: token },
    decision: input.decision,
  });
  if (!claimed.ok) {
    // Already spent, superseded or past its expiry: say what actually happened to the approval.
    const view = await getLinkedActionView(sql, row.org_id, row.action_id);
    if (!view) return { status: 'invalid_target' };
    const current = String(view.status ?? '');
    if (current === 'expired') return { status: 'expired' };
    if (current !== 'pending_approval') return { status: 'already_resolved', current: current || 'resolved' };
    if (isApprovalOverdue(view) || tokenExpired(row)) return { status: 'expired' };
    return { status: 'invalid_target' };
  }

  const outcome = await resolveApprovalFromChannel(sql, {
    orgId: row.org_id,
    actionId: claimed.actionId,
    decision: input.decision,
    channel: row.channel,
    actorId: `${row.channel}:${row.recipient || 'link'}`,
    reasoning: input.reasoning,
    defer: input.defer,
  });
  // Nothing was decided and it was not the person's doing, so they may try
  // again. After a refusal the link stays spent: the same request could
  // otherwise be sent again once a setting changes. They answer in DashClaw.
  if (outcome.status === 'error') await claimed.release();
  return outcome;
}
