import { recordSentApprovalNotification } from './approvalNotifications';
import { DISCORD_USER_AGENT, providerApiBase } from './approval-channels/endpoints';
import { fitText, isAnswerableActionId } from './approval-channels/message';
import { loadApprovalGate } from './approval-channels/policy';
import type { ApprovalMessageContent } from './approval-channels/types';
import {
  buildRemoteApprovalPreview, getRemoteApprovalDestination,
  type RemoteApprovalAction,
} from './remoteApprovals';
import type { SqlTag } from './types/db';

const FETCH_TIMEOUT_MS = 1500;
// Discord requires a numeric embed color.
const BRAND_ORANGE = 0xf97316;
const dmChannelCache = new Map<string, string>();
/** Discord refuses an embed field above 1024 characters. */
const FIELD_LIMIT = 1024;

export interface DiscordMessageOptions {
  reminder?: boolean;
  /** The full request, on a channel an admin lets answer any request. */
  full?: { content: ApprovalMessageContent; answerable: boolean } | null;
}

export function buildEmbedPayload(
  action: RemoteApprovalAction,
  preview = buildRemoteApprovalPreview(action),
  { reminder = false, full = null }: DiscordMessageOptions = {},
) {
  const fields = full ? [
    { name: 'Agent', value: fitText(full.content.agent, FIELD_LIMIT), inline: true },
    { name: 'Action', value: fitText(full.content.actionType, FIELD_LIMIT), inline: true },
    { name: 'Risk score', value: `${full.content.risk}, ${full.content.reversibleLabel}`, inline: true },
    { name: 'Request', value: fitText(full.content.goal, FIELD_LIMIT), inline: false },
  ] : [
    { name: 'Category', value: preview.category, inline: true },
    { name: 'Agent', value: preview.agent, inline: true },
    { name: 'Risk score', value: String(preview.risk ?? 'Unknown'), inline: true },
    { name: 'Target', value: preview.target, inline: false },
    { name: 'Effects', value: preview.consequence, inline: false },
    { name: 'Why held', value: preview.reason, inline: false },
    ...(preview.expiry ? [{ name: 'Expires', value: preview.expiry, inline: false }] : []),
  ];
  const buttons: Array<{ type: number; style: number; label: string; custom_id?: string; url?: string }> = [];
  // Discord signs the whole interaction, so the action id in a button can be trusted.
  const actionId = full ? full.content.actionId : preview.actionId;
  const answerable = full ? full.answerable && isAnswerableActionId(actionId) : preview.interactive;
  if (answerable) {
    buttons.push(
      { type: 2, style: 3, label: 'Approve', custom_id: `ap:${actionId}` },
      { type: 2, style: 4, label: 'Deny', custom_id: `dn:${actionId}` },
    );
  }
  if (preview.reviewUrl) buttons.push({ type: 2, style: 5, label: 'Review in DashClaw', url: preview.reviewUrl });
  const what = full ? full.content.plainLines.join('\n') || full.content.summary : preview.summary;
  const description = what + (answerable ? ''
    : preview.reviewUrl ? '\nFull review required in DashClaw.' : '\nOpen the Approvals inbox on your DashClaw instance.');
  return {
    embeds: [{
      color: BRAND_ORANGE,
      title: reminder ? 'DashClaw approval reminder' : 'DashClaw approval needed',
      description,
      fields,
      ...(actionId ? { footer: { text: actionId } } : {}),
    }],
    components: buttons.length ? [{ type: 1, components: buttons }] : [],
    allowed_mentions: { parse: [] },
  };
}

async function openDmChannel(approverUserId: string, token: string): Promise<string | null> {
  const cached = dmChannelCache.get(approverUserId);
  if (cached) return cached;

  const res = await fetch(`${providerApiBase('discord')}/users/@me/channels`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bot ' + token,
      'User-Agent': DISCORD_USER_AGENT,
    },
    body: JSON.stringify({ recipient_id: approverUserId }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.warn('[DiscordApprovals] openDmChannel returned status', res.status);
    return null;
  }
  const data = await res.json();
  const channelId = data?.id;
  if (typeof channelId !== 'string' || !/^\d+$/.test(channelId)) return null;
  dmChannelCache.set(approverUserId, channelId);
  return channelId;
}

export async function fireDiscordApproval(
  action: RemoteApprovalAction,
  sql?: SqlTag,
  orgId?: string,
  reminder = false,
): Promise<void> {
  const approverUserId = getRemoteApprovalDestination('discord', orgId);
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token || !approverUserId || !orgId || !sql || action?.status !== 'pending_approval' || typeof action.action_id !== 'string') return;

  try {
    const gate = await loadApprovalGate(sql, orgId, action.action_id);
    if (!gate || gate.action.status !== 'pending_approval' || !gate.routedTo('discord')) return;
    const actorId = `discord:${approverUserId}`;
    const preview = gate.preview('discord', actorId);
    const full = gate.showsFullRequest('discord')
      ? { content: gate.content('discord'), answerable: gate.approver('discord', actorId) !== null }
      : null;
    if (!full && !preview.actionId) return;
    const channelId = await openDmChannel(approverUserId, token);
    if (!channelId) return;
    const payload = buildEmbedPayload(gate.action, preview, { reminder, full });
    const res = await fetch(`${providerApiBase('discord')}/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bot ' + token,
        'User-Agent': DISCORD_USER_AGENT,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.warn('[DiscordApprovals] sendMessage returned status', res.status);
      if (res.status === 403 || res.status === 404) dmChannelCache.delete(approverUserId);
      return;
    }

    const data = await res.json();
    if (data?.id) {
      await recordSentApprovalNotification(sql, {
        orgId, actionId: action.action_id, channel: 'discord',
        messageId: String(data.id), channelRef: channelId,
      });
    }
  } catch {
    console.warn('[DiscordApprovals] Unable to deliver approval');
  }
}
