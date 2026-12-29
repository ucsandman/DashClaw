export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { getSql } from '../../../lib/db';
import { providerApiBase } from '../../../lib/approval-channels/endpoints';
import { claimCallbackNonce } from '../../../lib/approval-channels/replay';
import { resolveApprovalFromChannel } from '../../../lib/approval-channels/resolve';
import { burnButtonTokens, claimTarget, type ClaimedTarget } from '../../../lib/approval-channels/targets';
import { describeError } from '../../../lib/approval-channels/message';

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

/** Tell the admin something without touching the approval message or its buttons. */
async function sendNotice(chat_id: string | undefined, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  try {
    await fetch(`${providerApiBase('telegram')}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id, text }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn('[TelegramWebhook] sendNotice failed:', describeError(err));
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

function buildResolvedText(action: any, decisionLabel: string, action_id: string) {
  const ts = new Date().toTimeString().slice(0, 8);
  const goal = (action.declared_goal || '—').slice(0, 200);
  return [
    `${decisionLabel} — ${ts}`,
    '',
    `Agent:   ${action.agent_id || 'unknown'}`,
    `Action:  ${action.action_type || 'unknown'}`,
    `Goal: ${goal}`,
    '',
    action_id,
  ].join('\n');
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
  const raw = await request.text().catch(() => '');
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

  // chat_id allowlist — 401 (not 403) to avoid revealing that the secret was
  // correct while the sender identity was not (Fix M2).
  const senderId = String(cq.from?.id ?? '');
  // A blank allowlist or a missing sender id is a refusal, never a match.
  if (!senderId || senderId !== process.env.TELEGRAM_ADMIN_CHAT_ID) {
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

  // Admin chat is the only legitimate edit target — never trust body-provided
  // chat_id (Fix M3). message_id still comes from the callback body.
  const chat_id = process.env.TELEGRAM_ADMIN_CHAT_ID;
  const message_id = cq.message?.message_id;

  // Loud misconfig (Fix I4) — fail visibly on the admin's phone.
  const orgId = process.env.TELEGRAM_APPROVER_ORG_ID;
  if (!orgId) {
    await answerCallback(cq.id);
    await editMessage(chat_id, message_id,
      '⚠️ Server misconfigured: TELEGRAM_APPROVER_ORG_ID is not set');
    return ok();
  }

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
  const action_id = claimed.actionId;

  // Ack the callback before the approval work so Telegram doesn't retry on
  // slow DB work (Fix I1). Downstream failures are surfaced via editMessage.
  await answerCallback(cq.id);

  const outcome = await resolveApprovalFromChannel(sql, {
    orgId,
    actionId: action_id,
    decision,
    channel: 'telegram',
    actorId: `telegram:${senderId}`,
    defer: (work) => after(work),
  });

  if (outcome.status === 'error') {
    // The token stays spent. Telegram's secret header does not cover the
    // body, so a token that was presented once must never work a second
    // time, even after a failure on our side. The person answers in DashClaw.
    await sendNotice(chat_id,
      `⚠️ Approval failed for ${action_id}. Open DashClaw to answer it.`);
    return ok();
  }

  let text: string;
  switch (outcome.status) {
    case 'resolved':
      text = buildResolvedText(
        outcome.action,
        outcome.decision === 'allow' ? '✅ Approved by Telegram admin' : '❌ Denied by Telegram admin',
        action_id,
      );
      break;
    case 'not_found':
      text = '⚠️ Action not found';
      break;
    case 'expired':
      text = '⌛ Expired. The agent stopped waiting, so this can no longer release anything.';
      break;
    case 'already_resolved':
      text = `⚠️ Already resolved — status: ${outcome.current}`;
      break;
    default:
      text = '⚠️ Approval failed';
  }
  await editMessage(chat_id, message_id, text);
  return ok();
}
