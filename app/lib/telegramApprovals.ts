import { recordSentApprovalNotification } from './approvalNotifications';
import { mintChannelLink } from './approval-channels/dispatch';
import { providerApiBase, publicBaseUrl } from './approval-channels/endpoints';
import { describeError, fitText } from './approval-channels/message';
import { loadApprovalGate } from './approval-channels/policy';
import type { ApprovalActionView, ApprovalMessageContent } from './approval-channels/types';
import {
  buildRemoteApprovalPreview, getRemoteApprovalDestination,
  type RemoteApprovalAction,
} from './remoteApprovals';
import type { SqlTag } from './types/db';

const FETCH_TIMEOUT_MS = 1500;
/** Telegram refuses a longer text, and then nobody is told. Everything else is subtracted from this. */
const TELEGRAM_TEXT_LIMIT = 4096;

/** One time, decision bound tokens for the two buttons. */
export interface ButtonTokens {
  allow: string;
  deny: string;
}

export interface TelegramMessageOptions {
  reminder?: boolean;
  /**
   * Telegram does not sign the update body, so a button must carry its own
   * proof. An action id never goes in callback_data. Without tokens the
   * message has the review button only.
   */
  buttons?: ButtonTokens | null;
  /** The full request, on a channel an admin lets answer any request. */
  full?: ApprovalMessageContent | null;
}

function fullText(content: ApprovalMessageContent, reminder: boolean, answerable: boolean): string {
  const head = [
    reminder ? 'DashClaw approval reminder' : 'DashClaw approval needed',
    '',
    `Agent: ${content.agent}`,
    `Action: ${content.actionType}`,
    `Risk: ${content.risk}, ${content.reversibleLabel}`,
    '',
    ...(content.plainLines.length > 0 ? [...content.plainLines, ''] : []),
  ];
  const tail = ['', content.actionId, ...(answerable ? [] : ['', 'Open DashClaw to answer this request.'])];
  // Compose everything else first, then hand the request the room that is left.
  const overhead = [...head, 'Request: ', ...tail].join('\n').length;
  return [...head, `Request: ${fitText(content.goal, Math.max(0, TELEGRAM_TEXT_LIMIT - overhead))}`, ...tail].join('\n');
}

export function buildTelegramMessage(
  action: RemoteApprovalAction,
  preview = buildRemoteApprovalPreview(action),
  { reminder = false, buttons = null, full = null }: TelegramMessageOptions = {},
) {
  const text = full ? fullText(full, reminder, Boolean(buttons)) : [
    reminder ? 'DashClaw approval reminder' : 'DashClaw approval needed',
    '',
    'Category: ' + preview.category,
    'Agent: ' + preview.agent,
    'Risk score: ' + (preview.risk ?? 'Unknown'),
    'Operation: ' + preview.summary,
    'Target: ' + preview.target,
    'Effects: ' + preview.consequence,
    'Why held: ' + preview.reason,
    ...(!preview.interactive || !buttons ? ['Full review required in DashClaw.'] : []),
    ...(preview.expiry ? ['Expires: ' + preview.expiry] : []),
    ...(preview.actionId ? ['', preview.actionId] : []),
    ...(!preview.reviewUrl ? ['Open the Approvals inbox on your DashClaw instance.'] : []),
  ].join('\n');
  const inlineKeyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [];
  if (buttons && (full || preview.interactive)) {
    inlineKeyboard.push([
      { text: 'Approve', callback_data: `ap:${buttons.allow}` },
      { text: 'Deny', callback_data: `dn:${buttons.deny}` },
    ]);
  }
  if (preview.reviewUrl) inlineKeyboard.push([{ text: 'Review in DashClaw', url: preview.reviewUrl }]);
  return {
    text,
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: inlineKeyboard },
  };
}

/** Mint this message's button tokens, or null when it has to go out without buttons. */
async function mintButtons(sql: SqlTag, orgId: string, action: ApprovalActionView, chatId: string): Promise<ButtonTokens | null> {
  try {
    const link = await mintChannelLink(sql, {
      orgId, action, channel: 'telegram', baseUrl: publicBaseUrl(), recipient: chatId,
    });
    return link.buttons;
  } catch (err) {
    console.warn('[TelegramApprovals] sending without buttons:', describeError(err));
    return null;
  }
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
    const gate = await loadApprovalGate(sql, orgId, action.action_id);
    if (!gate || gate.action.status !== 'pending_approval' || !gate.routedTo('telegram')) return;
    const preview = gate.preview('telegram', `telegram:${chatId}`);
    const full = gate.showsFullRequest('telegram') ? gate.content('telegram') : null;
    if (!full && !preview.actionId) return;
    const buttons = gate.approver('telegram', `telegram:${chatId}`)
      ? await mintButtons(sql, orgId, gate.action as unknown as ApprovalActionView, chatId)
      : null;
    const payload = buildTelegramMessage(gate.action, preview, { reminder, buttons, full });
    const res = await fetch(`${providerApiBase('telegram')}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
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
