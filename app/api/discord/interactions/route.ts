export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { createPublicKey, verify as verifyEd25519 } from 'node:crypto';
import { getSql } from '../../../lib/db';
import { DISCORD_USER_AGENT, providerApiBase } from '../../../lib/approval-channels/endpoints';
import { claimCallbackNonce } from '../../../lib/approval-channels/replay';
import { resolveApprovalFromChannel } from '../../../lib/approval-channels/resolve';
import { describeError, isAnswerableActionId } from '../../../lib/approval-channels/message';

// custom_id shape: verb:action_id. Strict regex mitigates T-02-02-03.
const CALLBACK_DATA_RE = /^(ap|dn):(.+)$/;

const FETCH_TIMEOUT_MS = 1500;

// Anti-replay: reject any signed request whose timestamp is more than 5
// minutes off from now. Discord includes the timestamp in the signed data,
// so an attacker can't tamper with it without breaking the signature.
// Mitigates T-02-02-02.
const TIMESTAMP_SKEW_SECONDS = 5 * 60;

// A signed request stays valid for at most 10 minutes (5 either side of now),
// so remembering each interaction id for 15 covers the whole replay window.
const REPLAY_TTL_SECONDS = 900;

// Fixed DER prefix that turns a raw 32-byte Ed25519 public key into SPKI.
const ED25519_SPKI_HEADER = Buffer.from('302a300506032b6570032100', 'hex');

// Discord interaction type / callback type constants.
const PING = 1;
const MESSAGE_COMPONENT = 3;
const PONG = 1;
const DEFERRED_UPDATE_MESSAGE = 6;

/**
 * Verify a Discord interaction signature. Mitigates T-02-02-01 (spoofing)
 * and T-02-02-02 (replay) before any DB work is attempted.
 *
 * The signature is over (timestamp + rawBody). Callers MUST pass the raw
 * request body bytes — re-serialized JSON does not match (Pitfall 1).
 */
function verifyDiscordSignature(
  rawBody: string,
  signatureHex: string | null,
  timestampStr: string | null,
  publicKeyHex: string | undefined,
): boolean {
  if (!signatureHex || !timestampStr || !publicKeyHex) return false;
  const now = Math.floor(Date.now() / 1000);
  const ts = Number(timestampStr);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > TIMESTAMP_SKEW_SECONDS) return false;
  try {
    // node:crypto wants an SPKI key; Discord publishes a raw 32-byte one, so
    // prepend the fixed Ed25519 SPKI header.
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_HEADER, Buffer.from(publicKeyHex, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return verifyEd25519(
      null,
      Buffer.from(timestampStr + rawBody),
      key,
      Buffer.from(signatureHex, 'hex'),
    );
  } catch {
    return false;
  }
}

function unauthorized() {
  return NextResponse.json({ error: 'invalid request signature' }, { status: 401 });
}

/**
 * Resolve the approval asynchronously after the route has acked Discord.
 * Runs via next/server `after()` so Vercel keeps the lambda alive past the
 * 3-second ack deadline. Never throws — PATCH @original surfaces failures.
 */
async function resolveApproval(
  verb: string,
  actionId: string,
  discordUserId: string,
  appId: string,
  interactionToken: string,
  interactionId: string,
) {
  const orgId = process.env.DISCORD_APPROVER_ORG_ID;
  if (!orgId) {
    await editOriginal(appId, interactionToken,
      'Server misconfigured: DISCORD_APPROVER_ORG_ID is not set');
    return;
  }

  // One interaction id acts once. A replay is dropped without a word, and when
  // the claim cannot be written nothing is resolved and the buttons stay.
  const claim = await claimCallbackNonce(getSql(), {
    orgId, channel: 'discord', nonce: interactionId, ttlSeconds: REPLAY_TTL_SECONDS,
  });
  if (claim === 'replayed') return;
  if (claim !== 'unique') {
    await editOriginal(appId, interactionToken,
      'Not recorded, please press again or answer in DashClaw.', { keepButtons: true });
    return;
  }

  // Already inside after(), so no `defer`: the follow-up work is awaited here.
  const outcome = await resolveApprovalFromChannel(getSql(), {
    orgId,
    actionId,
    decision: verb === 'ap' ? 'allow' : 'deny',
    channel: 'discord',
    actorId: `discord:${discordUserId}`,
  });

  let content: string;
  switch (outcome.status) {
    case 'resolved':
      content = buildResolvedText(
        outcome.action, outcome.decision === 'allow' ? 'APPROVED' : 'DENIED', actionId);
      break;
    case 'not_found':
      content = 'Action not found';
      break;
    case 'expired':
      content = 'Expired. The agent stopped waiting, so this can no longer release anything.';
      break;
    case 'already_resolved':
      content = `Already resolved — status: ${outcome.current}`;
      break;
    default:
      content = 'Approval failed';
  }
  await editOriginal(appId, interactionToken, content);
}

async function editOriginal(
  appId: string, interactionToken: string, content: string, options: { keepButtons?: boolean } = {},
) {
  try {
    await fetch(
      // Path segments encodeURIComponent'd so a malformed appId/token can never
      // break out of the path and change the request host (pinned to the provider base).
      `${providerApiBase('discord')}/webhooks/${encodeURIComponent(appId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'User-Agent': DISCORD_USER_AGENT },
        body: JSON.stringify(options.keepButtons ? { content } : { content, components: [] }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
  } catch (err) {
    console.warn('[DiscordInteractions] editOriginal failed:', describeError(err));
  }
}

function buildResolvedText(action: any, decisionLabel: string, actionId: string) {
  const ts = new Date().toTimeString().slice(0, 8);
  const goal = (action.declared_goal || '—').slice(0, 200);
  return [
    `${decisionLabel} — ${ts}`,
    '',
    `Agent:   ${action.agent_id || 'unknown'}`,
    `Action:  ${action.action_type || 'unknown'}`,
    `Goal: ${goal}`,
    '',
    actionId,
  ].join('\n');
}

export async function POST(request: Request) {
  // CRITICAL: verify signature on raw body BEFORE JSON.parse. request.json()
  // would consume the stream and re-serialize, which breaks the signature
  // (Pitfall 1). T-02-02-01 mitigation.
  const rawBody = await request.text();
  const sig = request.headers.get('x-signature-ed25519');
  const ts = request.headers.get('x-signature-timestamp');

  if (!verifyDiscordSignature(rawBody, sig, ts, process.env.DISCORD_PUBLIC_KEY)) {
    return unauthorized();
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // PING handshake — Discord Developer Portal saves the Interactions URL
  // only if this returns {type: 1}.
  if (body.type === PING) return NextResponse.json({ type: PONG });

  // Anything other than MESSAGE_COMPONENT is acknowledged as a no-op so the
  // endpoint stays well-behaved if Discord introduces new interaction types.
  if (body.type !== MESSAGE_COMPONENT) {
    return NextResponse.json({ type: PONG });
  }

  // T-02-02-04: sender-identity check AFTER signature verify. DM context
  // carries body.user; guild context carries body.member.user. Phase 2 is
  // DM-only (D-04) so body.user.id is authoritative.
  const discordUserId = String(body.user?.id ?? body.member?.user?.id ?? '');
  // A blank allowlist or a missing sender id is a refusal, never a match.
  if (!discordUserId || discordUserId !== process.env.DISCORD_APPROVER_USER_ID) {
    // Collapse to 401 (not 403) so we don't leak "signature correct but
    // sender wrong" as a distinguishable response. Mirrors Telegram.
    return unauthorized();
  }

  const customId = body.data?.custom_id ?? '';
  const match = customId.match(CALLBACK_DATA_RE);
  if (!match || !isAnswerableActionId(match[2])) {
    // Unknown button — silent ack (type 6). No repo work.
    return NextResponse.json({ type: DEFERRED_UPDATE_MESSAGE });
  }
  const verb = match[1] as string;
  const actionId = match[2];

  const appId = body.application_id;
  const interactionToken = body.token;

  // The id is the replay nonce. A signed interaction without one is never acted on.
  if (!body.id) return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });

  // Ack inside the 3-second window. Everything that touches the database, the
  // replay claim included, happens in after(): a waking database would
  // otherwise make Discord report a failure for an answer that was recorded.
  after(() => resolveApproval(verb, actionId, discordUserId, appId, interactionToken, String(body.id)));

  return NextResponse.json({ type: DEFERRED_UPDATE_MESSAGE });
}
