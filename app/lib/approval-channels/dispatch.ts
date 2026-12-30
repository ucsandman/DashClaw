/**
 * Fan a pending approval out to every configured channel, and rewrite those
 * messages when the approval is answered. Both directions are best effort:
 * one slow or broken provider never delays or blocks another, and nothing
 * here ever throws into the request that created the action.
 */
import { MAX_APPROVAL_WINDOW_SECONDS } from '../guard/durable-approval';
import { getActionStatus } from '../repositories/actions.repository';
import { recordApprovalNotification, type ApprovalNotificationRow } from '../repositories/approval-notifications.repository';
import {
  insertChannelToken,
  pruneExpiredChannelTokens,
  supersedeTokensForAction,
} from '../repositories/approval-channel-tokens.repository';
import type { SqlTag } from '../types/db';
import { channelEnabled, loadChannelConfig } from './config';
import { publicBaseUrl } from './endpoints';
import { decisionForStatus, describeError, resolvedText } from './message';
import { approvalReviewUrl, isPlainActionId } from '../remoteApprovals';
import { loadApprovalGate, type ApprovalGate } from './policy';
import { CHANNEL_ADAPTERS, getChannelAdapter } from './registry';
import { buttonTokensFor, hashLinkToken, mintLinkToken, newReplyCode } from './tokens';
import type { ApprovalActionView, ApprovalChannel, ChannelAdapter, ChannelConfig, MintedLink } from './types';

/** A provider gets this long to accept a message before it is abandoned. */
const SEND_TIMEOUT_MS = 6000;
const DEFAULT_LINK_TTL_MS = 20 * 60 * 1000;
// As long as the longest approval window a client may ask for. A shorter cap
// would tell a person "expired" about a request that is still waiting.
const MAX_LINK_TTL_MS = MAX_APPROVAL_WINDOW_SECONDS * 1000;
const REPLY_CODE_ATTEMPTS = 6;

function linkExpiryMs(action: Pick<ApprovalActionView, 'approval_expires_at'>, nowMs: number): number {
  const stamped = action.approval_expires_at ? new Date(String(action.approval_expires_at)).getTime() : NaN;
  const wanted = Number.isFinite(stamped) ? stamped : nowMs + DEFAULT_LINK_TTL_MS;
  return Math.min(wanted, nowMs + MAX_LINK_TTL_MS);
}

/**
 * Mint the one-time credentials one recipient on one channel needs to answer
 * an approval: a link, button tokens and (when asked) a typed reply code. All
 * of them share one stored row, so using any of them spends the others.
 */
export async function mintChannelLink(
  sql: SqlTag,
  input: {
    orgId: string;
    action: Pick<ApprovalActionView, 'action_id' | 'approval_expires_at'>;
    channel: ApprovalChannel;
    baseUrl: string;
    recipient?: string | null;
    withReplyCode?: boolean;
  },
): Promise<MintedLink> {
  const expiresMs = linkExpiryMs(input.action, Date.now());
  if (expiresMs <= Date.now()) throw new Error('approval already past its expiry');
  const expiresAt = new Date(expiresMs).toISOString();

  for (let attempt = 0; attempt < REPLY_CODE_ATTEMPTS; attempt += 1) {
    const minted = mintLinkToken();
    if (!minted) throw new Error('approval links are unavailable: NEXTAUTH_SECRET is not set');
    const { rowId: id, token } = minted;
    const buttons = buttonTokensFor(id);
    if (!buttons) throw new Error('approval links are unavailable: NEXTAUTH_SECRET is not set');
    const replyCode = input.withReplyCode ? newReplyCode() : null;
    const stored = await insertChannelToken(sql, {
      id,
      orgId: input.orgId,
      actionId: input.action.action_id,
      channel: input.channel,
      recipient: input.recipient ?? null,
      tokenHash: hashLinkToken(token),
      replyCode,
      expiresAt,
    });
    if (stored) {
      return {
        // After the #, so no browser sends the token to a server, a log or a Referer.
        url: `${input.baseUrl}/approve?link=1#${token}`,
        token,
        buttons,
        replyCode,
        expiresAt,
      };
    }
    // Only a reply-code collision is worth another try.
    if (!input.withReplyCode) break;
  }
  throw new Error('could not mint an approval link');
}

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function clearIfAlreadyAnswered(sql: SqlTag, orgId: string, actionId: string): Promise<void> {
  try {
    const row = await getActionStatus(sql, orgId, actionId);
    if (!row || row.status === 'pending_approval') return;
    // Lazy: approvalNotifications loads this module lazily too, and neither
    // should pull the other in for callers that never need it.
    const { clearApprovalNotifications } = await import('../approvalNotifications');
    await clearApprovalNotifications(sql, { orgId, actionId, decision: decisionForStatus(row.status), resolvedBy: '' });
  } catch (err) {
    console.warn('[approval-channels] late clear failed:', describeError(err));
  }
}

async function sendOne(
  adapter: ChannelAdapter,
  sql: SqlTag,
  orgId: string,
  gate: ApprovalGate,
  baseUrl: string,
  reminder: boolean,
): Promise<void> {
  const started = Date.now();
  const action = gate.action as unknown as ApprovalActionView;
  const content = gate.content(adapter.id);
  const mayAnswer = (approverId: string) => gate.approver(adapter.id, `${adapter.id}:${approverId}`) !== null;
  const sent = await withTimeout(adapter.send({
    sql,
    orgId,
    action,
    config: gate.config,
    content: reminder ? { ...content, title: 'DashClaw approval reminder' } : content,
    publicBaseUrl: baseUrl,
    reviewUrl: approvalReviewUrl(action.action_id) ?? `${baseUrl}/approvals`,
    reminder,
    mayAnswer,
    mintLink: async (input) => {
      // Nothing that answers a request is ever created for someone who may not answer it.
      if (input?.recipient && !mayAnswer(input.recipient)) throw new Error('this recipient may not answer this request here');
      return mintChannelLink(sql, {
        orgId, action, channel: adapter.id, baseUrl,
        recipient: input?.recipient, withReplyCode: input?.withReplyCode,
      });
    },
  }), SEND_TIMEOUT_MS, adapter.id);

  for (const message of sent) {
    await recordApprovalNotification(sql, {
      orgId,
      actionId: action.action_id,
      channel: adapter.id,
      messageId: String(message.messageId),
      channelRef: message.channelRef ?? null,
    });
  }
  // The approval may have been answered while the provider call was in
  // flight. That clear pass ran before these rows existed, so finish it here.
  if (sent.length > 0) await clearIfAlreadyAnswered(sql, orgId, action.action_id);
  if (process.env.DASHCLAW_APPROVAL_CHANNEL_DEBUG === 'true') {
    console.info(`[approval-channels] ${adapter.id}: ${sent.length} message(s) in ${Date.now() - started}ms`);
  }
}

/**
 * Deliver a pending approval through every configured adapter channel.
 * Never throws and never rejects.
 */
export async function fireChannelApprovals(
  action: Partial<ApprovalActionView> | null | undefined,
  sql: SqlTag,
  orgId: string,
  reminder = false,
): Promise<void> {
  try {
    if (!action || action.status !== 'pending_approval' || !action.action_id || !orgId) return;
    const config = await loadChannelConfig(sql, orgId, { failClosed: true });
    const configured = CHANNEL_ADAPTERS.filter((a) => channelEnabled(config, a.id) && a.readiness(config).canSend);
    if (configured.length === 0) return;
    const gate = await loadApprovalGate(sql, orgId, action.action_id, { config });
    if (!gate || gate.action.status !== 'pending_approval') return;
    // The id is printed on every message, and a client may choose it. A strict
    // channel carries no text an agent wrote, so a request whose id is not a
    // plain one waits in DashClaw only, as it does for Telegram and Discord.
    const plainId = isPlainActionId(gate.action.action_id);
    const ready = configured.filter((a) => gate.routedTo(a.id) && (plainId || gate.showsFullRequest(a.id)));
    if (ready.length === 0) return;

    const baseUrl = publicBaseUrl();
    const results = await Promise.allSettled(ready.map((a) => sendOne(a, sql, orgId, gate, baseUrl, reminder)));
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        console.warn(`[approval-channels] ${ready[i]?.id} send failed:`, describeError(result.reason));
      }
    });

    if (Math.random() < 0.05) {
      await pruneExpiredChannelTokens(sql, orgId).catch(() => {});
    }
  } catch (err) {
    console.warn('[approval-channels] dispatch failed:', describeError(err));
  }
}

/**
 * Rewrite adapter-channel messages for an answered approval and kill its
 * links and reply codes. Called by clearApprovalNotifications for every
 * resolution path (dashboard, phone, any channel, expiry). Never throws.
 * Returns the ids of the messages that need no further work: rewritten, or on
 * a channel that cannot rewrite one. A failed rewrite stays open.
 */
export async function clearChannelNotifications(
  sql: SqlTag,
  input: { orgId: string; actionId: string; decision: string; resolvedBy: string; resolvedVia?: string; answeredMessageId?: string },
  open: ApprovalNotificationRow[],
): Promise<string[]> {
  try {
    await supersedeTokensForAction(sql, input.orgId, input.actionId);
  } catch (err) {
    console.warn('[approval-channels] token supersede failed:', describeError(err));
  }

  const adapted = open.filter((n) => getChannelAdapter(n.channel));
  if (adapted.length === 0) return [];
  const config = await loadChannelConfig(sql, input.orgId);
  const decision = input.decision === 'allow' || input.decision === 'deny' ? input.decision : 'expire';
  const text = resolvedText(input.decision, input.resolvedBy);

  const done = await Promise.all(adapted.map(async (n) => {
    const adapter = getChannelAdapter(n.channel);
    if (!adapter?.clear) return n.id;
    try {
      const cleared = await withTimeout(adapter.clear({
        sql,
        orgId: input.orgId,
        actionId: input.actionId,
        config,
        notification: { message_id: n.message_id, channel_ref: n.channel_ref },
        decision,
        resolvedBy: input.resolvedBy,
        resolvedVia: input.resolvedVia ?? 'dashboard',
        answeredMessageId: input.answeredMessageId,
        text,
      }), SEND_TIMEOUT_MS, `${adapter.id} clear`);
      return cleared === false ? null : n.id;
    } catch (err) {
      console.warn(`[approval-channels] ${n.channel} clear failed:`, describeError(err));
      return null;
    }
  }));
  return done.filter((id): id is string => id !== null);
}
