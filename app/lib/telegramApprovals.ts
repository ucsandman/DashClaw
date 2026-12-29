import { recordSentApprovalNotification } from './approvalNotifications';
import {
  buildRemoteApprovalPreview, getRemoteApprovalDestination, prepareRemoteApproval,
  type RemoteApprovalAction,
} from './remoteApprovals';
import type { SqlTag } from './types/db';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const FETCH_TIMEOUT_MS = 1500;

export function buildTelegramMessage(action: RemoteApprovalAction, preview = buildRemoteApprovalPreview(action), reminder = false) {
  const text = [
    reminder ? 'DashClaw approval reminder' : 'DashClaw approval needed',
    '',
    'Category: ' + preview.category,
    'Agent: ' + preview.agent,
    'Risk score: ' + (preview.risk ?? 'Unknown'),
    'Operation: ' + preview.summary,
    'Target: ' + preview.target,
    'Effects: ' + preview.consequence,
    'Why held: ' + preview.reason,
    ...(!preview.interactive ? ['Full review required in DashClaw.'] : []),
    ...(preview.expiry ? ['Expires: ' + preview.expiry] : []),
    ...(preview.actionId ? ['', preview.actionId] : []),
    ...(!preview.reviewUrl ? ['Open the Approvals inbox on your DashClaw instance.'] : []),
  ].join('\n');
  const inlineKeyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [];
  if (preview.choices.length) {
    inlineKeyboard.push(preview.choices.map((choice) => ({
      text: choice === 'allow' ? 'Approve' : 'Deny',
      callback_data: (choice === 'allow' ? 'ap:' : 'dn:') + preview.actionId,
    })));
  }
  if (preview.reviewUrl) inlineKeyboard.push([{ text: 'Review in DashClaw', url: preview.reviewUrl }]);
  return {
    text,
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: inlineKeyboard },
  };
}

export async function fireTelegramApproval(
  action: RemoteApprovalAction,
  sql?: SqlTag,
  orgId?: string,
  reminder = false,
): Promise<void> {
  const chatId = getRemoteApprovalDestination('telegram', orgId);
  if (!chatId || !orgId || !sql || action?.status !== 'pending_approval' || typeof action.action_id !== 'string') return;

  try {
    const prepared = await prepareRemoteApproval(sql, orgId, action.action_id, 'telegram');
    if (!prepared?.preview.actionId) return;
    const payload = buildTelegramMessage(prepared.action, prepared.preview, reminder);
    const res = await fetch(TELEGRAM_API_BASE + '/bot' + process.env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, ...payload }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn('[TelegramApprovals] sendMessage returned status', res.status);
      return;
    }
    const data = await res.json();
    if (data?.result?.message_id != null) {
      await recordSentApprovalNotification(sql, {
        orgId, actionId: action.action_id, channel: 'telegram',
        messageId: String(data.result.message_id), channelRef: chatId,
      });
    }
  } catch {
    console.warn('[TelegramApprovals] Unable to deliver approval');
  }
}
