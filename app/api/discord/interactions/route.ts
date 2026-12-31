export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { createPublicKey, verify as verifyEd25519 } from 'node:crypto';
import { getSql } from '../../../lib/db';
import { MAX_CALLBACK_BYTES, readBodyText } from '../../../lib/request-body';
import { DISCORD_USER_AGENT, providerApiBase } from '../../../lib/approval-channels/endpoints';
import { isAnswerableActionId } from '../../../lib/approval-channels/message';
import { claimCallbackNonce } from '../../../lib/approval-channels/replay';
import { approvalReviewUrl, getRemoteApprovalDestination } from '../../../lib/remoteApprovals';
import { REMOTE_APPROVAL_OUTCOMES, resolveRemoteApproval } from '../../../lib/remoteApprovalCallback';

const FETCH_TIMEOUT_MS = 1500;
const REPLAY_TTL_SECONDS = 86_400;
const CALLBACK_DATA_RE = /^(ap|dn):(act_.+)$/;

// Anti-replay: reject any signed request whose timestamp is more than 5
// minutes off from now. Discord includes the timestamp in the signed data,
// so an attacker can't tamper with it without breaking the signature.
// Mitigates T-02-02-02.
const TIMESTAMP_SKEW_SECONDS = 5 * 60;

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
        body: JSON.stringify({
          content, allowed_mentions: { parse: [] }, ...(options.keepButtons ? {} : { components: [], embeds: [] }),
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
  } catch {
    console.warn('[DiscordInteractions] Provider update failed');
  }
}

export async function POST(request: Request) {
  // CRITICAL: verify signature on raw body BEFORE JSON.parse. request.json()
  // would consume the stream and re-serialize, which breaks the signature
  // (Pitfall 1). T-02-02-01 mitigation.
  const rawBody = await readBodyText(request, MAX_CALLBACK_BYTES);
  if (rawBody === null) return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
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

  const orgId = process.env.DISCORD_APPROVER_ORG_ID;
  const discordUserId = String(body.user?.id ?? '');
  const messageId = body.message?.id;
  const channelRef = body.channel_id ?? body.channel?.id ?? body.message?.channel_id;
  if (!orgId || discordUserId !== getRemoteApprovalDestination('discord', orgId) ||
      body.guild_id || typeof messageId !== 'string' || typeof channelRef !== 'string' ||
      typeof body.application_id !== 'string' || typeof body.token !== 'string') {
    return unauthorized();
  }

  const customId = body.data?.custom_id;
  const match = typeof customId === 'string' ? customId.match(CALLBACK_DATA_RE) : null;
  if (!match || !isAnswerableActionId(match[2])) return NextResponse.json({ type: DEFERRED_UPDATE_MESSAGE });

  // The id is the replay nonce. A signed interaction without one is never acted on.
  if (typeof body.id !== 'string' || !body.id) {
    return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });
  }

  // Ack inside the 3 second window. Everything that touches the database, the
  // replay claim included, happens in after(): a waking database would
  // otherwise make Discord report a failure for an answer that was recorded.
  after(async () => {
    try {
      const claim = await claimCallbackNonce(getSql(), {
        orgId, channel: 'discord', nonce: body.id, ttlSeconds: REPLAY_TTL_SECONDS,
      });
      if (claim === 'replayed') return;
      if (claim !== 'unique') {
        await editOriginal(body.application_id, body.token,
          'Not recorded, please press again or answer in DashClaw.', { keepButtons: true });
        return;
      }
      const outcome = await resolveRemoteApproval(getSql(), {
        orgId, actionId: match[2]!, channel: 'discord', messageId, channelRef,
        providerUserId: discordUserId, decision: match[1] === 'ap' ? 'allow' : 'deny',
      });
      if (outcome === 'review' || outcome === 'closed' || outcome === 'expired' || outcome === 'failed') {
        const url = approvalReviewUrl(match[2]!);
        await editOriginal(body.application_id, body.token, [REMOTE_APPROVAL_OUTCOMES[outcome], url].filter(Boolean).join('\n'),
          // Nothing was recorded, so a new press may still work.
          { keepButtons: outcome === 'failed' });
      }
    } catch {
      console.warn('[DiscordInteractions] Approval callback failed');
    }
  });

  return NextResponse.json({ type: DEFERRED_UPDATE_MESSAGE });
}
