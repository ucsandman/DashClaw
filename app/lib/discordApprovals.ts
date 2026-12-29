/**
 * Discord approval bridge — fires an interactive approval DM to the
 * configured Discord approver when an action enters pending_approval.
 * Mirrors telegramApprovals.js — always fire-and-forget, never throws.
 *
 * Implementation notes:
 * - Uses Discord's REST API (webhook, not gateway) so we stay on Vercel's
 *   free tier (no long-lived websocket).
 * - DM channel id is cached per-process. If a message send returns 403 the
 *   cache entry is invalidated (user may have toggled DM permissions).
 */

import { recordSentApprovalNotification } from './approvalNotifications';
import { discordText, NO_MENTIONS } from './discordText';
import { describeAction, plainNotificationLines } from './plain-language';
import type { ApprovalGuardContext } from './approvalSurfaces';
import type { SqlTag } from './types/db';

interface ApprovalAction {
  action_id?: string | null;
  agent_id?: string | null;
  action_type?: string | null;
  declared_goal?: string | null;
  risk_score?: number | null;
  reversible?: boolean | null;
  status?: string | null;
}

/** Reads the redacted guard context, or null. Called only once the channel is known to be on. */
type ReadGuardContext = () => Promise<ApprovalGuardContext | null>;

interface EmbedField {
  name: string;
  value: string;
  inline: boolean;
}

interface DiscordEmbed {
  color: number;
  title: string;
  description?: string;
  fields: EmbedField[];
  footer: { text: string };
}

interface DiscordComponent {
  type: number;
  style?: number;
  label?: string;
  custom_id?: string;
  components?: DiscordComponent[];
}

interface DiscordMessagePayload {
  embeds: DiscordEmbed[];
  components: DiscordComponent[];
  allowed_mentions: typeof NO_MENTIONS;
}

const DISCORD_API = 'https://discord.com/api/v10';
const FETCH_TIMEOUT_MS = 1500;

// Brand orange (#f97316). This is the ONE hex value permitted in-code per
// .impeccable.md because Discord's embed `color` field requires a 24-bit
// int, not a CSS token.
const BRAND_ORANGE = 0xf97316;

// Per-process DM channel cache: approverUserId -> channelId
const dmChannelCache = new Map<string, string>();

function isEnabled(): boolean {
  if (!process.env.DISCORD_BOT_TOKEN) return false;
  if (!process.env.DISCORD_APPROVER_USER_ID) return false;
  if (process.env.DASHCLAW_ALERTS_DISCORD === 'false') return false;
  return true;
}

/**
 * Build the Discord message payload for a pending_approval action.
 * Exported for unit testing (discord-embed-payload.test.js).
 */
export function buildEmbedPayload(action: ApprovalAction, context?: ApprovalGuardContext | null): DiscordMessagePayload {
  const risk = action.risk_score ?? 0;
  const reversible = action.reversible === false ? 'irreversible' : 'reversible';
  // Discord embed field values cap at 1024 chars — use the room we have and
  // mark any cut honestly (same rule as the Telegram bridge).
  const goal = discordText(action.declared_goal || '—', 1000);

  // Same describeAction() the /approvals card and the decision detail page
  // read — one sentence, everywhere. `context` is the redacted guard context the
  // card reads too; without it the translator degrades honestly (see
  // plain-language/index.ts). Built from the untruncated declared_goal, so
  // the 1000-char cap above — which only ever applies to the Goal field —
  // can never cut the sentence off (field report 2026-08-07 was exactly this
  // kind of invisible truncation).
  const plain = describeAction({
    action_type: action.action_type,
    declared_goal: action.declared_goal,
    risk_score: action.risk_score,
    ...(context ?? {}),
  });
  // Sentence AND warnings, bounded by the same shared helper Telegram uses —
  // Discord caps a description at 4096 chars and rejects the whole message
  // above it, and an unbounded headline used to compose 5164 (2026-08-11
  // pre-merge review).
  const description = discordText(plainNotificationLines(plain).join('\n'), 4000);

  const embed: DiscordEmbed = {
    color: BRAND_ORANGE,
    title: 'DashClaw approval needed',
    // Plain sentence first, exact command second — same order as the
    // /approvals card and the detail page. Discord renders description
    // above fields, so this reads before the Goal field below. Omitted
    // when the translator has no confident read, so the card is identical
    // to today's.
    ...(description ? { description } : {}),
    fields: [
      { name: 'Agent',      value: discordText(action.agent_id || 'unknown', 900),    inline: true },
      { name: 'Action',     value: discordText(action.action_type || 'unknown', 900), inline: true },
      { name: 'Risk score', value: `${risk} • ${reversible}`,                       inline: true },
      { name: 'Goal',       value: goal,                                            inline: false },
    ],
    footer: { text: action.action_id || '' },
  };

  const components: DiscordComponent[] = [{
    type: 1, // ACTION_ROW
    components: [
      {
        type: 2,         // BUTTON
        style: 3,        // SUCCESS (green)
        label: 'Approve',
        custom_id: `ap:${action.action_id}`,
      },
      {
        type: 2,
        style: 4,        // DANGER (red)
        label: 'Deny',
        custom_id: `dn:${action.action_id}`,
      },
    ],
  }];

  return { embeds: [embed], components, allowed_mentions: NO_MENTIONS };
}

async function openDmChannel(approverUserId: string, token: string): Promise<string | null> {
  const cached = dmChannelCache.get(approverUserId);
  if (cached) return cached;

  const res = await fetch(`${DISCORD_API}/users/@me/channels`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bot ${token}`,
    },
    body: JSON.stringify({ recipient_id: approverUserId }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.warn(`[DiscordApprovals] openDmChannel returned ${res.status}`);
    return null;
  }
  const data = await res.json();
  const channelId = data?.id;
  if (channelId) dmChannelCache.set(approverUserId, channelId);
  return channelId;
}

async function sendApprovalMessage(action: ApprovalAction, sql?: SqlTag, orgId?: string, readContext?: ReadGuardContext): Promise<void> {
  const token = process.env.DISCORD_BOT_TOKEN as string;
  const approverUserId = process.env.DISCORD_APPROVER_USER_ID as string;

  const channelId = await openDmChannel(approverUserId, token);
  if (!channelId) return;

  const payload = buildEmbedPayload(action, await readContext?.());
  const res = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bot ${token}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    console.warn(`[DiscordApprovals] sendMessage returned ${res.status}`);
    // 403 often means the user has DMs disabled or blocked the bot. Clear
    // the cached channel id so the next call re-opens.
    if (res.status === 403) dmChannelCache.delete(approverUserId);
    return;
  }

  // Capture the sent message id so a resolution in ANOTHER channel/surface can
  // edit this message to a resolved state ("clears everywhere"). Best-effort.
  if (sql && orgId && action.action_id) {
    try {
      const data = await res.json();
      if (data?.id) {
        await recordSentApprovalNotification(sql, {
          orgId,
          actionId: action.action_id,
          channel: 'discord',
          messageId: String(data.id),
          channelRef: channelId,
        });
      }
    } catch {
      // response parse / record is best-effort
    }
  }
}

/**
 * Fire a Discord approval message for a pending_approval action.
 * Returns a promise so callers can hand it to after() or await it — never
 * rejects (errors are logged and swallowed).
 * @param action - the action record
 * @param sql - db handle; when provided, the sent message id is recorded for cross-channel clearing
 * @param orgId - org id for the recorded notification
 * @param readContext - reads what the guard saw, so the sentence matches the /approvals card
 */
export async function fireDiscordApproval(
  action: ApprovalAction,
  sql?: SqlTag,
  orgId?: string,
  readContext?: ReadGuardContext,
): Promise<void> {
  if (!isEnabled()) return;
  if (action?.status !== 'pending_approval') return;

  try {
    await sendApprovalMessage(action, sql, orgId, readContext);
  } catch (err) {
    console.warn('[DiscordApprovals] Failed to send approval:', (err as Error)?.message);
  }
}
