/**
 * Turns what a verified callback named (a press on a message DashClaw sent, a
 * typed reply code, or a signed one-time link token) into the action it may resolve, spending the
 * code or token atomically so it works exactly once.
 */
import {
  burnChannelToken,
  consumeChannelToken,
  findLiveTokenByReplyCode,
  getChannelToken,
  releaseChannelToken,
  type ApprovalChannelTokenRow,
} from '../repositories/approval-channel-tokens.repository';
import { isDeliveredApprovalMessage } from '../repositories/approval-notifications.repository';
import type { SqlTag } from '../types/db';
import { hashLinkToken, hashesMatch, rowIdOfButtonToken, verifyButtonToken, verifyLinkToken } from './tokens';
import { isAnswerableActionId } from './message';
import type { Decision, DecisionTarget } from './types';

export type ClaimedTarget =
  | { ok: true; actionId: string; row: ApprovalChannelTokenRow | null; release: () => Promise<void> }
  | { ok: false };

const RECORD_WAIT_MS = 400;

/**
 * Look up a signed link token without spending it. Returns the stored row only
 * when the MAC verifies and the stored hash matches this exact token. The row
 * is returned even when it is expired or spent so the confirm page can say
 * what happened: spending is a separate, atomic step that re-checks both.
 */
export async function lookupLinkToken(sql: SqlTag, token: unknown): Promise<ApprovalChannelTokenRow | null> {
  const verified = verifyLinkToken(token);
  if (!verified) return null;
  const row = await getChannelToken(sql, verified.rowId);
  if (!row || !row.token_hash) return null;
  if (!hashesMatch(row.token_hash, hashLinkToken(token as string))) return null;
  return row;
}

export async function claimTarget(
  sql: SqlTag,
  input: { orgId: string; channel: string; target: DecisionTarget; decision: Decision },
): Promise<ClaimedTarget> {
  const { orgId, channel, target, decision } = input;

  if ('actionId' in target) {
    if (!isAnswerableActionId(target.actionId)) return { ok: false };
    const press = { orgId, channel, actionId: target.actionId, messageId: target.message.id, channelRef: target.message.channelRef };
    // The row is written right after the provider accepts the message. A press
    // can only beat it when the database is slow, so look once more.
    if (!(await isDeliveredApprovalMessage(sql, press))) {
      await new Promise((resolve) => setTimeout(resolve, RECORD_WAIT_MS));
      if (!(await isDeliveredApprovalMessage(sql, press))) return { ok: false };
    }
    return { ok: true, actionId: target.actionId, row: null, release: async () => {} };
  }

  let row: ApprovalChannelTokenRow | null = null;
  if ('linkToken' in target) {
    row = await lookupLinkToken(sql, target.linkToken);
  } else if ('buttonToken' in target) {
    // The proof covers the decision: an Approve token presented as a Deny
    // (or the reverse) does not verify.
    const verified = verifyButtonToken(target.buttonToken, decision);
    row = verified ? await getChannelToken(sql, verified.rowId) : null;
    // Bound to the one approver it was sent to. No recipient on either side is a refusal.
    if (row && (!row.recipient || !target.recipient || row.recipient !== target.recipient)) row = null;
  } else {
    row = await findLiveTokenByReplyCode(sql, { orgId, channel, replyCode: target.replyCode });
    // A code sent to one phone cannot be answered from another approver's
    // phone, nor by a callback that does not say who is answering.
    if (row && row.recipient && row.recipient !== target.recipient) row = null;
  }
  // The token must belong to the org whose secret verified this callback and
  // to the channel it arrived on.
  if (!row || row.org_id !== orgId || row.channel !== channel) return { ok: false };

  const spent = await consumeChannelToken(sql, { id: row.id, orgId, decision });
  if (!spent) return { ok: false };
  return {
    ok: true,
    actionId: spent.action_id,
    row: spent,
    release: async () => {
      try {
        await releaseChannelToken(sql, spent.id, orgId);
      } catch (err) {
        console.warn('[approval-channels] token release failed:', (err as Error)?.message);
      }
    },
  };
}

const MAX_BURN_CANDIDATES = 4096;
const MAX_BURNS_PER_REQUEST = 16;

/**
 * Burn every genuine button token found in a request that failed
 * authentication. A forged or guessed token does nothing here (it does not
 * verify), so an outsider cannot use this to disable anyone's buttons.
 * Never throws. Returns how many live tokens were burned.
 */
export async function burnButtonTokens(
  sql: SqlTag,
  input: { orgId: string; channel: string; tokens: readonly unknown[] },
): Promise<number> {
  let burned = 0;
  const seen = new Set<string>();
  // Look alikes cost one hash each and never reach the database, so padding a
  // request with them cannot push a genuine token out of the list. The limits
  // only bound the work one request can cause.
  for (const presented of input.tokens.slice(0, MAX_BURN_CANDIDATES)) {
    if (seen.size >= MAX_BURNS_PER_REQUEST) break;
    const rowId = rowIdOfButtonToken(presented);
    if (!rowId || seen.has(rowId)) continue;
    seen.add(rowId);
    try {
      if (await burnChannelToken(sql, { id: rowId, orgId: input.orgId, channel: input.channel })) burned += 1;
    } catch (err) {
      console.warn('[approval-channels] token burn failed:', (err as Error)?.message);
    }
  }
  if (burned > 0) {
    console.warn(`[approval-channels] ${input.channel}: burned ${burned} button token(s) presented on a request that failed authentication`);
  }
  return burned;
}
