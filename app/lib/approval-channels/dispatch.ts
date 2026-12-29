/**
 * Fan a pending approval out to every configured channel, and rewrite those
 * messages when the approval is answered. Both directions are best effort:
 * one slow or broken provider never delays or blocks another, and nothing
 * here ever throws into the request that created the action.
 */
import { statusForDecision } from '../action-lifecycle';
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
import { buildApprovalContent, resolvedText } from './message';
import { CHANNEL_ADAPTERS, getChannelAdapter } from './registry';
import { buttonTokensFor, hashLinkToken, mintLinkToken, newReplyCode } from './tokens';
import type { ApprovalActionView, ApprovalChannel, ChannelAdapter, ChannelConfig, MintedLink } from './types';

/** A provider gets this long to accept a message before it is abandoned. */
const SEND_TIMEOUT_MS = 6000;
const DEFAULT_LINK_TTL_MS = 20 * 60 * 1000;
const MAX_LINK_TTL_MS = 24 * 60 * 60 * 1000;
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
        url: `${input.baseUrl}/approve?link=${encodeURIComponent(token)}`,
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
    const status = String(row?.status ?? '');
    if (!row || status === 'pending_approval') return;
    const decision = status === 'expired' ? 'expire' : status === statusForDecision('deny') ? 'deny' : 'allow';
    // Lazy: approvalNotifications loads this module lazily too, and neither
    // should pull the other in for callers that never need it.
    const { clearApprovalNotifications } = await import('../approvalNotifications');
    await clearApprovalNotifications(sql, { orgId, actionId, decision, resolvedBy: '' });
  } catch (err) {
    console.warn('[approval-channels] late clear failed:', (err as Error)?.message);
  }
}

async function sendOne(
  adapter: ChannelAdapter,
  sql: SqlTag,
  orgId: string,
  action: ApprovalActionView,
  config: ChannelConfig,
  baseUrl: string,
): Promise<void> {
  const started = Date.now();
  const sent = await withTimeout(adapter.send({
    sql,
    orgId,
    action,
    config,
    content: buildApprovalContent(action),
    publicBaseUrl: baseUrl,
    mintLink: (input) => mintChannelLink(sql, {
      orgId, action, channel: adapter.id, baseUrl,
      recipient: input?.recipient, withReplyCode: input?.withReplyCode,
    }),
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
): Promise<void> {
  try {
    if (!action || action.status !== 'pending_approval' || !action.action_id || !orgId) return;
    const view = action as ApprovalActionView;
    const config = await loadChannelConfig(sql, orgId);
    const baseUrl = publicBaseUrl();
    const ready = CHANNEL_ADAPTERS.filter((a) => channelEnabled(config, a.id) && a.readiness(config).canSend);
    if (ready.length === 0) return;

    const results = await Promise.allSettled(ready.map((a) => sendOne(a, sql, orgId, view, config, baseUrl)));
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        console.warn(`[approval-channels] ${ready[i]?.id} send failed:`, (result.reason as Error)?.message);
      }
    });

    if (Math.random() < 0.05) {
      await pruneExpiredChannelTokens(sql, orgId).catch(() => {});
    }
  } catch (err) {
    console.warn('[approval-channels] dispatch failed:', (err as Error)?.message);
  }
}

/**
 * Rewrite adapter-channel messages for an answered approval and kill its
 * links and reply codes. Called by clearApprovalNotifications for every
 * resolution path (dashboard, phone, any channel, expiry). Never throws.
 */
export async function clearChannelNotifications(
  sql: SqlTag,
  input: { orgId: string; actionId: string; decision: string; resolvedBy: string; resolvedVia?: string },
  open: ApprovalNotificationRow[],
): Promise<void> {
  try {
    await supersedeTokensForAction(sql, input.orgId, input.actionId);
  } catch (err) {
    console.warn('[approval-channels] token supersede failed:', (err as Error)?.message);
  }

  const mine = open.filter((n) => getChannelAdapter(n.channel)?.clear);
  if (mine.length === 0) return;

  let config: ChannelConfig;
  try {
    config = await loadChannelConfig(sql, input.orgId);
  } catch {
    return;
  }
  const decision = input.decision === 'allow' || input.decision === 'deny' ? input.decision : 'expire';
  const text = resolvedText(input.decision, input.resolvedBy);

  await Promise.allSettled(mine.map(async (n) => {
    const adapter = getChannelAdapter(n.channel);
    if (!adapter?.clear) return;
    try {
      await withTimeout(adapter.clear({
        sql,
        orgId: input.orgId,
        actionId: input.actionId,
        config,
        notification: { message_id: n.message_id, channel_ref: n.channel_ref },
        decision,
        resolvedBy: input.resolvedBy,
        resolvedVia: input.resolvedVia ?? 'dashboard',
        text,
      }), SEND_TIMEOUT_MS, `${adapter.id} clear`);
    } catch (err) {
      console.warn(`[approval-channels] ${n.channel} clear failed:`, (err as Error)?.message);
    }
  }));
}
