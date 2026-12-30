export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { getSql } from '../../../lib/db';
import { MAX_CALLBACK_BYTES, readBodyText } from '../../../lib/request-body';
import { providerApiBase } from '../../../lib/approval-channels/endpoints';
import { claimCallbackNonce } from '../../../lib/approval-channels/replay';
import { burnButtonTokens, claimTarget, type ClaimedTarget } from '../../../lib/approval-channels/targets';
import { describeError } from '../../../lib/approval-channels/message';
import { REMOTE_APPROVAL_OUTCOMES, resolveRemoteApproval } from '../../../lib/remoteApprovalCallback';
import { approvalReviewUrl, getRemoteApprovalDestination } from '../../../lib/remoteApprovals';

const FETCH_TIMEOUT_MS = 1500;
const REPLAY_TTL_SECONDS = 86_400;
// The button carries a one-time, decision-bound token, because Telegram signs
// nothing in the update body: the static secret header alone would let anyone
// who saw one update write another.
const CALLBACK_DATA_RE = /^(ap|dn):([A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22})$/;
const LEGACY_CALLBACK_DATA_RE = /^(ap|dn):act_/;
// The same token anywhere in a body that may not even be valid JSON.
const EMBEDDED_TOKEN_RE = /(?<=(?:ap|dn):)[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
const MAX_SCAN_CHARS = 64 * 1024;

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}
function ok() {
  return NextResponse.json({ ok: true });
}

async function answerCallback(callback_query_id: string, text?: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  try {
    await fetch(`${providerApiBase('telegram')}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id, ...(text ? { text } : {}) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn('[TelegramWebhook] answerCallback failed:', describeError(err));
  }
}

async function editMessage(chat_id: string | undefined, message_id: number | undefined, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  try {
    await fetch(`${providerApiBase('telegram')}/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id, message_id, text,
        reply_markup: { inline_keyboard: [] },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn('[TelegramWebhook] editMessage failed:', describeError(err));
  }
}

function secretsMatch(presented: string, expected: string) {
  if (!expected) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseJson(raw: string): any {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * A button token seen on a request that failed authentication is treated as
 * stolen and stops working. Only tokens whose MAC verifies are touched, so an
 * outsider cannot disable anyone's buttons. Never throws.
 */
async function burnPresentedTokens(raw: string, body: any): Promise<void> {
  const orgId = process.env.TELEGRAM_APPROVER_ORG_ID;
  if (!orgId) return;
  // The parsed field first: JSON escapes could hide the token from a text scan.
  const data = body?.callback_query?.data;
  const parsed = typeof data === 'string' ? data.match(CALLBACK_DATA_RE)?.[2] : undefined;
  const tokens = [
    ...(parsed ? [parsed] : []),
    ...(raw.slice(0, MAX_SCAN_CHARS).match(EMBEDDED_TOKEN_RE) ?? []),
  ];
  if (tokens.length === 0) return;
  try {
    await burnButtonTokens(getSql(), { orgId, channel: 'telegram', tokens: [...new Set(tokens)] });
  } catch (err) {
    console.warn('[TelegramWebhook] token burn failed:', describeError(err));
  }
}

export async function POST(request: Request) {
  const raw = await readBodyText(request, MAX_CALLBACK_BYTES).catch(() => '');
  if (raw === null) return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  const body = parseJson(raw);

  // Timing-safe secret compare (Fix M1)
  const presented = request.headers.get('x-telegram-bot-api-secret-token') || '';
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  if (!secretsMatch(presented, expected)) {
    await burnPresentedTokens(raw, body);
    return unauthorized();
  }

  if (body === undefined) {
    await burnPresentedTokens(raw, body);
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const cq = body?.callback_query;
  if (!cq) return ok(); // non-callback update, ignore

  // One approver, in their own private chat with the bot. 401 (not 403) so the
  // answer does not say that the secret was right and the sender was not. A
  // blank allowlist or a missing sender id is a refusal, never a match.
  const orgId = process.env.TELEGRAM_APPROVER_ORG_ID;
  const chatId = getRemoteApprovalDestination('telegram', orgId);
  const senderId = String(cq.from?.id ?? '');
  const messageId = cq.message?.message_id;
  if (!orgId || !chatId || senderId !== chatId || cq.message?.chat?.type !== 'private' ||
      String(cq.message?.chat?.id ?? '') !== chatId || !Number.isSafeInteger(messageId) ||
      typeof cq.id !== 'string') {
    await burnPresentedTokens(raw, body);
    return unauthorized();
  }

  const data = typeof cq.data === 'string' ? cq.data : '';
  const match = data.match(CALLBACK_DATA_RE);
  if (!match) {
    await answerCallback(cq.id, LEGACY_CALLBACK_DATA_RE.test(data)
      ? 'This button is from an older DashClaw version. Open DashClaw to answer.'
      : 'Unknown button');
    return ok();
  }
  const decision = match[1] === 'ap' ? 'allow' : 'deny';
  const buttonToken = match[2] as string;

  // The secret header is static, so a captured update would authenticate
  // forever. Only the first delivery of an update may act. An update without
  // both ids has no usable nonce and is refused as 'unavailable'.
  const sql = getSql();
  const claim = await claimCallbackNonce(sql, {
    orgId,
    channel: 'telegram',
    nonce: body.update_id != null && cq.id ? `${body.update_id}:${cq.id}` : '',
    ttlSeconds: REPLAY_TTL_SECONDS,
  });
  if (claim === 'replayed') return ok();
  if (claim !== 'unique') {
    // The tap was seen but could not be processed. Its token must not stay
    // usable for a later copy of this request.
    await burnPresentedTokens(raw, body);
    return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });
  }

  // Spend the button's token. Nothing in the body but this names an action, and
  // a refusal leaves the message alone so a bad request cannot remove live buttons.
  let claimed: ClaimedTarget;
  try {
    claimed = await claimTarget(sql, {
      orgId, channel: 'telegram', target: { buttonToken, recipient: senderId }, decision,
    });
  } catch (err) {
    console.warn('[TelegramWebhook] token claim failed:', describeError(err));
    await burnPresentedTokens(raw, body);
    await answerCallback(cq.id, 'Approval failed. Open DashClaw to answer.');
    return ok();
  }
  if (!claimed.ok) {
    await answerCallback(cq.id,
      'That approval was not found or this button is no longer valid. Open DashClaw to answer.');
    return ok();
  }
  const actionId = claimed.actionId;

  // Ack the callback before the approval work so Telegram doesn't retry on
  // slow DB work (Fix I1). Every tracked copy, this one included, is rewritten
  // by the shared clean up once the answer is recorded.
  await answerCallback(cq.id);

  const outcome = await resolveRemoteApproval(sql, {
    orgId, actionId, channel: 'telegram', messageId: String(messageId), channelRef: chatId,
    providerUserId: senderId, decision, defer: (work) => after(work),
  }).catch((err: unknown) => {
    console.warn('[TelegramWebhook] approval callback failed:', describeError(err));
    return 'failed' as const;
  });
  // The token stays spent whatever happened. Telegram's secret header does not
  // cover the body, so a token that was presented once must never work a
  // second time. The person answers in DashClaw instead.
  if (outcome !== 'approved' && outcome !== 'denied') {
    await editMessage(chatId, messageId,
      [REMOTE_APPROVAL_OUTCOMES[outcome], approvalReviewUrl(actionId)].filter(Boolean).join('\n'));
  }
  return ok();
}
