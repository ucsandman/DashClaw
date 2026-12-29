export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { getSql } from '../../../lib/db';
import { approvalReviewUrl, getRemoteApprovalDestination, REMOTE_APPROVAL_CALLBACK } from '../../../lib/remoteApprovals';
import { REMOTE_APPROVAL_OUTCOMES, resolveRemoteApproval } from '../../../lib/remoteApprovalCallback';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const FETCH_TIMEOUT_MS = 1500;

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}
function ok() {
  return NextResponse.json({ ok: true });
}

async function answerCallback(callback_query_id: string, text?: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  try {
    await fetch(`${TELEGRAM_API_BASE}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id, ...(text ? { text } : {}) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    console.warn('[TelegramWebhook] Provider update failed');
  }
}

async function editMessage(chat_id: string | undefined, message_id: number | undefined, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  try {
    await fetch(`${TELEGRAM_API_BASE}/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id, message_id, text,
        reply_markup: { inline_keyboard: [] },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    console.warn('[TelegramWebhook] Provider update failed');
  }
}

function secretsMatch(presented: string, expected: string) {
  if (!expected) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  // Timing-safe secret compare (Fix M1)
  const presented = request.headers.get('x-telegram-bot-api-secret-token') || '';
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  if (!secretsMatch(presented, expected)) return unauthorized();

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const cq = body?.callback_query;
  if (!cq) return ok(); // non-callback update, ignore

  const orgId = process.env.TELEGRAM_APPROVER_ORG_ID;
  const chatId = getRemoteApprovalDestination('telegram', orgId);
  const senderId = String(cq.from?.id ?? '');
  const messageId = cq.message?.message_id;
  if (!orgId || !chatId || senderId !== chatId || cq.message?.chat?.type !== 'private' ||
      String(cq.message?.chat?.id ?? '') !== chatId || !Number.isSafeInteger(messageId) ||
      typeof cq.id !== 'string') return unauthorized();

  const match = typeof cq.data === 'string' ? cq.data.match(REMOTE_APPROVAL_CALLBACK) : null;
  if (!match) {
    await answerCallback(cq.id, 'Unknown button');
    return ok();
  }

  await answerCallback(cq.id);
  try {
    const outcome = await resolveRemoteApproval(getSql(), {
      orgId, actionId: match[2]!, channel: 'telegram', messageId: String(messageId),
      channelRef: chatId, providerUserId: senderId, decision: match[1] === 'ap' ? 'allow' : 'deny',
    });
    if (outcome === 'review' || outcome === 'closed' || outcome === 'expired') {
      const url = approvalReviewUrl(match[2]!);
      await editMessage(chatId, messageId, [REMOTE_APPROVAL_OUTCOMES[outcome], url].filter(Boolean).join('\n'));
    }
  } catch {
    console.warn('[TelegramWebhook] Approval callback failed');
  }
  return ok();
}
