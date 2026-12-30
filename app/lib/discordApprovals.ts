import { recordSentApprovalNotification } from './approvalNotifications';
import {
  buildRemoteApprovalPreview, getRemoteApprovalDestination, prepareRemoteApproval,
  type RemoteApprovalAction,
} from './remoteApprovals';
import type { SqlTag } from './types/db';

const DISCORD_API = 'https://discord.com/api/v10';
const FETCH_TIMEOUT_MS = 1500;
// Discord requires a numeric embed color.
const BRAND_ORANGE = 0xf97316;
const dmChannelCache = new Map<string, string>();

export function buildEmbedPayload(action: RemoteApprovalAction, preview = buildRemoteApprovalPreview(action), reminder = false) {
  const fields = [
    { name: 'Category', value: preview.category, inline: true },
    { name: 'Agent', value: preview.agent, inline: true },
    { name: 'Risk score', value: String(preview.risk ?? 'Unknown'), inline: true },
    { name: 'Target', value: preview.target, inline: false },
    { name: 'Effects', value: preview.consequence, inline: false },
    { name: 'Why held', value: preview.reason, inline: false },
    ...(preview.expiry ? [{ name: 'Expires', value: preview.expiry, inline: false }] : []),
  ];
  const buttons: Array<{ type: number; style: number; label: string; custom_id?: string; url?: string }> = [];
  buttons.push(...preview.choices.map((choice) => ({
    type: 2, style: choice === 'allow' ? 3 : 4, label: choice === 'allow' ? 'Approve' : 'Deny',
    custom_id: (choice === 'allow' ? 'ap:' : 'dn:') + preview.actionId,
  })));
  if (preview.reviewUrl) buttons.push({ type: 2, style: 5, label: 'Review in DashClaw', url: preview.reviewUrl });
  const description = preview.summary + (preview.interactive ? ''
    : preview.reviewUrl ? '\nFull review required in DashClaw.' : '\nOpen the Approvals inbox on your DashClaw instance.');
  return {
    embeds: [{
      color: BRAND_ORANGE,
      title: reminder ? 'DashClaw approval reminder' : 'DashClaw approval needed',
      description,
      fields,
      ...(preview.actionId ? { footer: { text: preview.actionId } } : {}),
    }],
    components: buttons.length ? [{ type: 1, components: buttons }] : [],
    allowed_mentions: { parse: [] },
  };
}

async function openDmChannel(approverUserId: string, token: string): Promise<string | null> {
  const cached = dmChannelCache.get(approverUserId);
  if (cached) return cached;

  const res = await fetch(DISCORD_API + '/users/@me/channels', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bot ' + token,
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
    const prepared = await prepareRemoteApproval(sql, orgId, action.action_id, 'discord');
    if (!prepared?.preview.actionId) return;
    const channelId = await openDmChannel(approverUserId, token);
    if (!channelId) return;
    const payload = buildEmbedPayload(prepared.action, prepared.preview, reminder);
    const res = await fetch(DISCORD_API + '/channels/' + channelId + '/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bot ' + token,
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
