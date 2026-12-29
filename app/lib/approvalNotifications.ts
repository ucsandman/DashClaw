/**
 * Approval notification fan-out — "approve once → clears everywhere".
 *
 * When an approval message is sent to an external channel (Discord/Telegram) we
 * record its provider message id. When the action is later resolved through ANY
 * surface (the Approvals inbox, /approve, Discord button, Telegram button), we edit the
 * message in every OTHER channel to a resolved state and stamp it cleared, so a
 * stale "approve me" message never lingers in a channel you didn't act in.
 *
 * Uses the same process.env bot tokens as the senders. Always best-effort —
 * never throws (callers are fire-and-forget / after()).
 */
import {
  recordApprovalNotification,
  listOpenApprovalNotifications,
  markApprovalNotificationsCleared,
} from './repositories/approval-notifications.repository';
import { DISCORD_USER_AGENT, providerApiBase } from './approval-channels/endpoints';
import { publicActorLabel } from './approval-channels/message';
import type { SqlTag } from './types/db';

const FETCH_TIMEOUT_MS = 1500;

// The seven human channels plus the phone app's web push. Telegram and Discord
// are edited here; every other channel is an adapter (app/lib/approval-channels).
export type { ApprovalChannel } from './approval-channels/types';
import type { ApprovalChannel } from './approval-channels/types';
// 'expiry' = the approvals lifecycle flipped the row to expired (roadmap
// v2.3); it is not a channel, so every open message gets the resolved edit.
// 'link' = a signed one-time link (email, SMS, PagerDuty) opened on a phone.
export type ResolvedVia = ApprovalChannel | 'dashboard' | 'expiry' | 'link';

/** Persist a sent approval message so it can be cleared later. Never throws. */
export async function recordSentApprovalNotification(
  sql: SqlTag,
  input: { orgId: string; actionId: string; channel: ApprovalChannel; messageId: string; channelRef?: string | null },
): Promise<void> {
  try {
    await recordApprovalNotification(sql, input);
  } catch (err) {
    console.warn('[approvalNotifications] record failed:', (err as Error)?.message);
  }
}

function resolvedText(decision: string, resolvedBy: string): string {
  if (decision === 'expire') {
    return '⌛ Expired — the requesting agent stopped waiting for this decision. No action needed here.';
  }
  const verb = decision === 'allow' ? 'approved' : 'denied';
  const icon = decision === 'allow' ? '✅' : '❌';
  // Masks a phone number or mailbox when the answer came from SMS or email.
  const who = publicActorLabel(resolvedBy);
  return `${icon} Resolved — ${verb} by ${who}. Handled elsewhere; no action needed here.`;
}

async function editDiscordMessage(channelId: string, messageId: string, content: string): Promise<void> {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return;
  try {
    await fetch(
      `${providerApiBase('discord')}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bot ${token}`, 'User-Agent': DISCORD_USER_AGENT },
        body: JSON.stringify({ content, embeds: [], components: [] }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
  } catch (err) {
    console.warn('[approvalNotifications] discord edit failed:', (err as Error)?.message);
  }
}

async function editTelegramMessage(chatId: string, messageId: string, text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  try {
    await fetch(`${providerApiBase('telegram')}/bot${token}/editMessageText`, {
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
  } catch (err) {
    console.warn('[approvalNotifications] telegram edit failed:', (err as Error)?.message);
  }
}

/**
 * Clear an action's approval messages across every channel except the one that
 * resolved it (which already edited its own message inline), then stamp them
 * cleared. Never throws.
 */
export async function clearApprovalNotifications(
  sql: SqlTag,
  input: { orgId: string; actionId: string; decision: string; resolvedBy: string; resolvedVia?: ResolvedVia },
): Promise<void> {
  try {
    const open = await listOpenApprovalNotifications(sql, input.orgId, input.actionId);
    // Adapter channels (Slack, Teams, email, SMS, PagerDuty, push). Runs even
    // with no open messages: it also kills the approval's signed links and
    // reply codes, so an old email stops working the moment this is answered.
    // Loaded lazily: the adapters import nothing from this module, and this
    // keeps it that way for every caller that never configures one.
    const { clearChannelNotifications } = await import('./approval-channels/dispatch');
    const adapterWork = clearChannelNotifications(sql, input, open);
    if (open.length === 0) {
      await adapterWork;
      return;
    }
    const text = resolvedText(input.decision, input.resolvedBy);
    for (const n of open) {
      if (n.channel !== 'discord' && n.channel !== 'telegram') continue; // adapter channels: handled above
      if (n.channel === input.resolvedVia) continue; // originating channel already edited inline
      if (!n.channel_ref) continue;
      if (n.channel === 'discord') {
        await editDiscordMessage(n.channel_ref, n.message_id, text);
      } else if (n.channel === 'telegram') {
        await editTelegramMessage(n.channel_ref, n.message_id, text);
      }
    }
    await adapterWork;
    await markApprovalNotificationsCleared(sql, input.orgId, input.actionId);
  } catch (err) {
    console.warn('[approvalNotifications] clear failed:', (err as Error)?.message);
  }
}
