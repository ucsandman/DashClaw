export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { createPublicKey, verify as verifyEd25519 } from 'node:crypto';
import { getSql } from '../../../lib/db';
import { approvalReviewUrl, getRemoteApprovalDestination, REMOTE_APPROVAL_CALLBACK } from '../../../lib/remoteApprovals';
import { REMOTE_APPROVAL_OUTCOMES, resolveRemoteApproval } from '../../../lib/remoteApprovalCallback';

const DISCORD_API = 'https://discord.com/api/v10';
const FETCH_TIMEOUT_MS = 1500;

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

async function editOriginal(appId: string, interactionToken: string, content: string) {
  try {
    await fetch(
      // Path segments encodeURIComponent'd so a malformed appId/token can never
      // break out of the path and change the request host (pinned to DISCORD_API).
      `${DISCORD_API}/webhooks/${encodeURIComponent(appId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, components: [], embeds: [], allowed_mentions: { parse: [] } }),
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
  const match = typeof customId === 'string' ? customId.match(REMOTE_APPROVAL_CALLBACK) : null;
  if (!match) return NextResponse.json({ type: DEFERRED_UPDATE_MESSAGE });

  after(async () => {
    try {
      const outcome = await resolveRemoteApproval(getSql(), {
        orgId, actionId: match[2]!, channel: 'discord', messageId, channelRef,
        providerUserId: discordUserId, decision: match[1] === 'ap' ? 'allow' : 'deny',
      });
      if (outcome === 'review' || outcome === 'closed' || outcome === 'expired') {
        const url = approvalReviewUrl(match[2]!);
        await editOriginal(body.application_id, body.token, [REMOTE_APPROVAL_OUTCOMES[outcome], url].filter(Boolean).join('\n'));
      }
    } catch {
      console.warn('[DiscordInteractions] Approval callback failed');
    }
  });

  return NextResponse.json({ type: DEFERRED_UPDATE_MESSAGE });
}
