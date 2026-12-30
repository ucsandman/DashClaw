export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse, after } from 'next/server';
import { getSql } from '../../../lib/db';
import { MAX_CALLBACK_BYTES, readBodyText } from '../../../lib/request-body';
import { channelEnabled, loadChannelConfig, resolveCallbackOrgId } from '../../../lib/approval-channels/config';
import { publicBaseUrl } from '../../../lib/approval-channels/endpoints';
import { previewLink, resolveLink } from '../../../lib/approval-channels/link';
import { getChannelAdapter } from '../../../lib/approval-channels/registry';
import { claimCallbackNonce, releaseCallbackNonce } from '../../../lib/approval-channels/replay';
import { resolveApprovalFromChannel } from '../../../lib/approval-channels/resolve';
import { burnButtonTokens, claimTarget } from '../../../lib/approval-channels/targets';
import {
  CALLBACK_CHANNELS,
  type CallbackChannel,
  type CallbackContext,
  type ChannelHttpResponse,
  type ResolveOutcome,
  type VerifiedCallback,
} from '../../../lib/approval-channels/types';

/**
 * POST /api/approval-channels/[channel]
 *
 * The single inbound endpoint for decisions made outside the dashboard:
 *   slack      Block Kit button click      (auth: Slack request signature)
 *   teams      Adaptive Card submit        (auth: Bot Framework JWT + signed card token)
 *   sms        typed reply                 (auth: Twilio request signature)
 *   pagerduty  incident note               (auth: PagerDuty webhook signature)
 *   link       signed one-time link        (auth: the token itself)
 *
 * No API key: each provider proves itself. Everything not proven authentic is
 * answered 401 with no detail, so a caller cannot tell a wrong signature from
 * a wrong sender or an unconfigured channel.
 *
 * Order is fixed and is the security argument:
 *   1. verify authenticity over the raw body          (adapter)
 *   2. check the approver allowlist                   (adapter)
 *   3. refuse a nonce that was seen before            (replay guard, Postgres)
 *   4. map the target to an action, spending any code (atomic)
 *   5. resolve                                        (atomic, re-checks pending + unexpired)
 */

function unauthorized(): NextResponse {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

function toResponse(res: ChannelHttpResponse): NextResponse {
  // 204 and friends may not carry a body, not even an empty string.
  const bodyless = res.status === 204 || res.status === 205 || res.status === 304;
  return new NextResponse(bodyless ? null : res.body ?? '', { status: res.status, headers: res.headers });
}

function isCallbackChannel(value: string): value is CallbackChannel {
  return (CALLBACK_CHANNELS as readonly string[]).includes(value);
}

async function handleLink(rawBody: string): Promise<NextResponse> {
  let body: { id?: unknown; proof?: unknown; intent?: unknown; reasoning?: unknown };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const intent = body?.intent;
  if (intent !== 'preview' && intent !== 'allow' && intent !== 'deny') {
    return NextResponse.json({ error: 'intent must be preview, allow or deny' }, { status: 400 });
  }
  // The token itself is never accepted here: a request carries the row id and
  // a proof bound to this one intent, so a recorded preview cannot be resent
  // as a decision.
  if (typeof body.id !== 'string' || typeof body.proof !== 'string') {
    return NextResponse.json({ error: 'id and proof are required' }, { status: 400 });
  }
  const credential = { id: body.id, proof: body.proof };
  const sql = getSql();
  if (intent === 'preview') {
    const preview = await previewLink(sql, credential);
    return NextResponse.json(preview, { status: preview.state === 'invalid' ? 404 : 200 });
  }
  const outcome = await resolveLink(sql, {
    credential,
    decision: intent,
    reasoning: typeof body.reasoning === 'string' ? body.reasoning.slice(0, 2000) : null,
    defer: (work) => after(work),
  });
  const status = outcome.status === 'resolved' ? 200
    : outcome.status === 'invalid_target' || outcome.status === 'not_found' ? 404
      : outcome.status === 'expired' ? 410
        : outcome.status === 'review_required' ? 403
          : outcome.status === 'error' ? 500
            : 409;
  // The action row carries org internals; the link holder only needs the verdict.
  const safe = outcome.status === 'resolved' ? { status: outcome.status, decision: outcome.decision } : outcome;
  return NextResponse.json({ outcome: safe }, { status });
}

/** Anything in a body that has the shape of a button token. Only genuine ones are ever burned. */
const BUTTON_TOKEN_SHAPE = /[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}/g;

function buttonTokenCandidates(rawBody: string): string[] {
  const found = new Set(rawBody.match(BUTTON_TOKEN_SHAPE) ?? []);
  // An adapter reads the parsed JSON, where an escape such as \u002e is a
  // plain dot. Scan that form as well so both see the same tokens.
  try {
    for (const token of JSON.stringify(JSON.parse(rawBody)).match(BUTTON_TOKEN_SHAPE) ?? []) found.add(token);
  } catch {
    // best-effort: not JSON, so the raw scan above is all there is.
  }
  return [...found];
}

export async function POST(request: Request, { params }: { params: Promise<{ channel: string }> }) {
  const { channel } = await params;
  if (!isCallbackChannel(channel)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const rawBody = await readBodyText(request, MAX_CALLBACK_BYTES);
  if (rawBody === null) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }

  if (channel === 'link') {
    try {
      return await handleLink(rawBody);
    } catch (err) {
      console.error('[approval-channels] link request failed:', (err as Error)?.message);
      return NextResponse.json({ error: 'Internal error' }, { status: 500 });
    }
  }

  const url = new URL(request.url);
  const orgId = resolveCallbackOrgId(url.searchParams);
  const sql = getSql();

  /**
   * A button token (Teams) is only ever supposed to reach us inside a request
   * that authenticates AND resolves. On every other exit it is treated as
   * exposed and killed, so the same body cannot be sent again later and work.
   * Only tokens whose MAC verifies and that belong to this org and channel
   * are touched; never throws.
   */
  const burnPresented = async (extra: readonly unknown[] = []): Promise<void> => {
    // Only a channel that hands out button tokens has any to burn. The others
    // skip the scan, so a junk body costs an outsider's request next to nothing here.
    if (!orgId || !getChannelAdapter(channel)?.buttonTokens) return;
    const tokens = [...extra, ...buttonTokenCandidates(rawBody)];
    if (tokens.length > 0) await burnButtonTokens(sql, { orgId, channel, tokens });
  };

  /** Set while this delivery holds a nonce that a retry of the same delivery needs. */
  let forgetDelivery: (() => Promise<void>) | null = null;
  try {
    const adapter = getChannelAdapter(channel);
    if (!orgId || !adapter?.verifyCallback) return unauthorized();

    let config;
    try {
      config = await loadChannelConfig(sql, orgId, { failClosed: true });
    } catch (err) {
      console.warn(`[approval-channels] ${channel} settings unavailable:`, (err as Error)?.message);
      await burnPresented();
      return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });
    }
    if (!channelEnabled(config, adapter.id) || !adapter.readiness(config).canReceive) {
      await burnPresented();
      return unauthorized();
    }

    const base = publicBaseUrl();
    const ctx: CallbackContext = { sql, orgId, config, publicBaseUrl: base };

    let verified: VerifiedCallback;
    try {
      verified = await adapter.verifyCallback({
        url: `${base}/api/approval-channels/${channel}${url.search}`,
        headers: request.headers,
        rawBody,
        query: url.searchParams,
      }, ctx);
    } catch (err) {
      console.warn(`[approval-channels] ${channel} verify threw:`, (err as Error)?.message);
      await burnPresented();
      return unauthorized();
    }

    if (verified.kind === 'reject') {
      console.warn(`[approval-channels] ${channel} callback rejected: ${verified.reason}`);
      await burnPresented(verified.burn ?? []);
      return unauthorized();
    }
    if (verified.kind === 'ack') {
      if (verified.effect) await verified.effect(ctx);
      return toResponse(verified.response);
    }

    const claim = await claimCallbackNonce(sql, {
      orgId, channel, nonce: verified.replay.nonce, ttlSeconds: verified.replay.ttlSeconds,
    });
    if (claim === 'unavailable') {
      // Fail closed: without the replay log a captured callback could be reused.
      await burnPresented();
      return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });
    }

    let outcome: ResolveOutcome;
    if (claim === 'replayed') {
      outcome = { status: 'duplicate' };
    } else {
      if (adapter.retriesOnError) {
        const { nonce } = verified.replay;
        forgetDelivery = () => releaseCallbackNonce(sql, { orgId, channel, nonce });
      }
      const claimed = await claimTarget(sql, {
        orgId, channel, target: verified.target, decision: verified.decision,
      });
      if (!claimed.ok) {
        outcome = { status: 'invalid_target' };
      } else {
        outcome = await resolveApprovalFromChannel(sql, {
          orgId,
          actionId: claimed.actionId,
          decision: verified.decision,
          channel,
          actorId: verified.actor,
          reasoning: verified.reasoning ?? null,
          messageId: verified.messageId,
          defer: (work) => after(work),
        });
        // A typed code decided nothing after a transient failure or a refusal,
        // so it still works: every approver of a PagerDuty incident shares one,
        // and somebody who may not answer must not use it up for somebody who
        // may. It rides a provider signature that covers the whole request. A
        // button token rides a bearer that does not, so it stays spent and the
        // person is sent to DashClaw.
        const undecided = outcome.status === 'error' || outcome.status === 'review_required';
        if (undecided && !('buttonToken' in verified.target)) await claimed.release();
      }
      if (outcome.status === 'error') await forgetDelivery?.();
      forgetDelivery = null;
    }

    return toResponse(await verified.respond(outcome, ctx));
  } catch (err) {
    console.error(`[approval-channels] ${channel} callback failed:`, (err as Error)?.message);
    await burnPresented();
    await forgetDelivery?.();
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
