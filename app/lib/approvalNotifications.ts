/**
 * Approval notification fan-out — "approve once → clears everywhere".
 *
 * When an approval message is sent to an external channel (Discord/Telegram) we
 * record its provider message id. When the action is later resolved through ANY
 * surface, we clear buttons on every tracked message, including reminder copies.
 *
 * Uses the same process.env bot tokens as the senders. Always best-effort —
 * never throws (callers are fire-and-forget / after()).
 */
import {
  recordApprovalNotification,
  listOpenApprovalNotifications,
  markApprovalNotificationsCleared,
} from './repositories/approval-notifications.repository';
import { getActionStatus } from './repositories/actions.repository';
import type { SqlTag } from './types/db';

const DISCORD_API = 'https://discord.com/api/v10';
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const FETCH_TIMEOUT_MS = 1500;

export type ApprovalChannel = 'discord' | 'telegram';
// 'expiry' = the approvals lifecycle flipped the row to expired (roadmap
// v2.3); it is not a channel, so every open message gets the resolved edit.
export type ResolvedVia = ApprovalChannel | 'dashboard' | 'expiry';

/** Persist a sent approval message so it can be cleared later. Never throws. */
export async function recordSentApprovalNotification(
  sql: SqlTag,
  input: { orgId: string; actionId: string; channel: ApprovalChannel; messageId: string; channelRef?: string | null },
): Promise<void> {
  try {
    await recordApprovalNotification(sql, input);
    const action = await getActionStatus(sql, input.orgId, input.actionId);
    if (action && action.status !== 'pending_approval') {
      await clearApprovalNotifications(sql, {
        orgId: input.orgId, actionId: input.actionId,
        decision: action.status === 'expired' ? 'expire' : 'resolved', resolvedBy: 'operator',
      });
    }
  } catch {
    console.warn('[approvalNotifications] Unable to track the approval message');
  }
}

function resolvedText(decision: string): string {
  if (decision === 'expire') {
    return '⌛ Expired — the requesting agent stopped waiting for this decision. No action needed here.';
  }
  if (decision === 'allow') return 'Approved in DashClaw.';
  if (decision === 'deny') return 'Denied in DashClaw.';
  return 'This approval is closed. View the outcome in DashClaw.';
}

async function editDiscordMessage(channelId: string, messageId: string, content: string): Promise<boolean> {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return false;
  try {
    const response = await fetch(
      `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bot ${token}` },
        body: JSON.stringify({ content, embeds: [], components: [], allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    return response.ok || response.status === 404;
  } catch {
    console.warn('[approvalNotifications] Unable to clear Discord approval');
    return false;
  }
}

async function editTelegramMessage(chatId: string, messageId: string, text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  try {
    const response = await fetch(`${TELEGRAM_API_BASE}/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Number(messageId),
        text,
        reply_markup: { inline_keyboard: [] },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.ok) return true;
    if (response.status !== 400) return false;
    const data = await response.json();
    return typeof data?.description === 'string' &&
      /message is not modified|message to edit not found/i.test(data.description);
  } catch {
    console.warn('[approvalNotifications] Unable to clear Telegram approval');
    return false;
  }
}

/**
 * Clear every tracked copy and stamp each successful edit. Failed edits stay
 * open so a later resolution check can try again.
 */
export async function clearApprovalNotifications(
  sql: SqlTag,
  input: { orgId: string; actionId: string; decision: string; resolvedBy: string; resolvedVia?: ResolvedVia },
): Promise<void> {
  try {
    const open = await listOpenApprovalNotifications(sql, input.orgId, input.actionId);
    if (open.length === 0) return;
    const text = resolvedText(input.decision);
    const cleared = await Promise.all(open.map(async (n) => {
      if (!n.channel_ref) return null;
      if (n.channel === 'discord') {
        return await editDiscordMessage(n.channel_ref, n.message_id, text) ? n.id : null;
      }
      if (n.channel === 'telegram') {
        return await editTelegramMessage(n.channel_ref, n.message_id, text) ? n.id : null;
      }
      return null;
    }));
    const ids = cleared.filter((id): id is string => id !== null);
    if (ids.length) await markApprovalNotificationsCleared(sql, input.orgId, input.actionId, ids);
  } catch {
    console.warn('[approvalNotifications] Unable to reconcile approval messages');
  }
}
