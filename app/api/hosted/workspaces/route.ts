export const dynamic = 'force-dynamic';
export const revalidate = 0;
// A mint takes well under a second. Do not hold a visitor for the platform
// default of several minutes when the database stops answering.
export const maxDuration = 30;

import { NextResponse } from 'next/server';
import { isHostedMode, hostedConfig } from '../../../lib/hosted/flag';
import { verifyTurnstile } from '../../../lib/hosted/turnstile';
import { isDrillMint, DRILL_MINT_SOURCE } from '../../../lib/hosted/drill-mint';
import { createSharedRateLimiter } from '../../../lib/hosted/rate-limit';
import { provisionHostedWorkspace, countActiveTrials, countTrialsStartedLastHour } from '../../../lib/repositories/hosted-workspace.repository';
import { resolveMintSource } from '../../../lib/hosted/mint-source';
import { getSql } from '../../../lib/db';
import { mintTrialSessionToken, trialSessionCookieOptions, TRIAL_SESSION_COOKIE } from '../../../lib/hosted/trial-session';

const DAY_MS = 24 * 60 * 60 * 1000;
let _limiter: (ReturnType<typeof createSharedRateLimiter> & { _max?: number }) | null = null;
function getLimiter() {
  const cfg = hostedConfig();
  if (!_limiter || _limiter._max !== cfg.maxProvisionsPerIpPerDay) {
    _limiter = createSharedRateLimiter({ name: 'trial-mint', max: cfg.maxProvisionsPerIpPerDay, windowMs: DAY_MS });
    _limiter._max = cfg.maxProvisionsPerIpPerDay;
  }
  return _limiter;
}

export function _resetLimiterForTests() {
  _limiter = null;
}

function clientIp(request: Request): string {
  // SECURITY: Mirror middleware.js trust-proxy logic. In self-host without
  // TRUST_PROXY, x-forwarded-for is attacker-controlled and would let any
  // caller spoof a unique IP per request to bypass the per-IP provisioning
  // rate limit. On Vercel, VERCEL=1 implies the platform sets the header.
  const trustProxy = ['1', 'true', 'yes', 'on'].includes(
    String(process.env.TRUST_PROXY || process.env.VERCEL || '').toLowerCase(),
  );
  if (trustProxy) {
    const fwd = request.headers.get('x-forwarded-for');
    if (fwd) {
      const first = fwd.split(',')[0];
      if (first) return first.trim();
    }
    const real = request.headers.get('x-real-ip');
    if (real) return real;
  }
  // Sentinel instead of null: the rate limiter short-circuits on falsy
  // keys, so a deployment that can't resolve an IP would otherwise grant
  // unlimited provisioning. Sharing a single bucket across unknown-IP
  // callers caps abuse without breaking legitimate requests.
  return (request as Request & { ip?: string }).ip || 'unknown';
}

function publicEndpoint(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export async function POST(request: Request) {
  if (!isHostedMode()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // Before the human check: nobody should have to prove anything to a closed door.
  if (hostedConfig().maxActiveTrials === 0) {
    return NextResponse.json({ error: 'New trials are paused', paused: true }, { status: 503 });
  }

  const ip = clientIp(request);

  let body: any = {};
  try { body = await request.json(); } catch { /* best-effort: empty request body is allowed */ }

  // v8.3 entry-path drills: an operator-held token (x-hosted-drill-token
  // header vs HOSTED_DRILL_TOKEN env, timing-safe, no-op when unset)
  // substitutes for Turnstile so the stranger drill can mint scriptably.
  // Drill mints are force-labeled source='drill' below and still rate-limited.
  const drillMint = isDrillMint(request);

  // Verify turnstile BEFORE consuming a rate-limit slot so bot requests with bad
  // tokens don't burn quota for legitimate users sharing a NAT egress IP.
  if (!drillMint) {
    const turnstile = await verifyTurnstile(body.turnstile_token || '', ip);
    if (!turnstile.ok) {
      return NextResponse.json(
        { error: `turnstile verification failed: ${turnstile.reason}` },
        { status: 400 },
      );
    }
  }

  const cfg = hostedConfig();
  try {
    const sql = getSql();
    const active = await countActiveTrials(sql);
    if (active >= cfg.maxActiveTrials) {
      return NextResponse.json({ error: 'Trials are full', full: true }, { status: 503 });
    }
    if (cfg.maxTrialsPerHour > 0 && (await countTrialsStartedLastHour(sql)) >= cfg.maxTrialsPerHour) {
      return NextResponse.json(
        { error: 'Too many trials started in the last hour', busy: true },
        { status: 503, headers: { 'Retry-After': '900' } },
      );
    }
    // Last, so a visitor turned away above has not used up a place for
    // everyone else behind the same office or VPN address.
    const rl = await getLimiter().take(ip);
    if (!rl.ok) {
      return NextResponse.json(
        { error: 'Rate limit exceeded', retry_after_ms: rl.retryAfterMs },
        { status: 429 },
      );
    }
    // v6.4 reach attribution: one write at mint. Client-reported referrer/UTM,
    // sanitized + resolved to a channel label; spoofable by design (measurement,
    // not security). Own-host referrers read as no referrer.
    const mintSource = drillMint
      ? { source: DRILL_MINT_SOURCE, raw: null }
      : resolveMintSource(body.source, new URL(request.url).hostname);
    const result = await provisionHostedWorkspace(sql, {
      trialDays: cfg.trialDays,
      trialActionCap: cfg.trialActionCap,
      label: 'trial',
      mintSource: mintSource.source,
      mintSourceRaw: mintSource.raw,
    });
    // v5.1 "a way back in": mint a trial session cookie alongside the key so
    // closing the tab no longer orphans the workspace. Expiry is pinned to
    // trial_ends_at. Without NEXTAUTH_SECRET there is nothing to sign with —
    // degrade to today's key-only response rather than minting an unsigned
    // session. The `session` field reports whether the browser was actually
    // signed in, so the post-mint UI never promises a dashboard it didn't
    // sign the browser into.
    const hasSession = Boolean(process.env.NEXTAUTH_SECRET);
    const response = NextResponse.json({
      workspace_id: result.orgId,
      api_key: result.apiKey,
      key_prefix: result.keyPrefix,
      endpoint: publicEndpoint(request),
      expires_at: result.expiresAt,
      trial_action_cap: cfg.trialActionCap,
      session: hasSession,
      next_steps_url: `${publicEndpoint(request)}/connect?hosted=${result.orgId}`,
    });
    if (hasSession) {
      const token = await mintTrialSessionToken(
        { orgId: result.orgId, expiresAt: result.expiresAt },
        process.env.NEXTAUTH_SECRET as string,
      );
      response.cookies.set(TRIAL_SESSION_COOKIE, token, trialSessionCookieOptions(result.expiresAt));
    } else {
      console.warn('[HOSTED] NEXTAUTH_SECRET unset - trial workspace minted without a session cookie (no way back in).');
    }
    return response;
  } catch (err) {
    console.error('[HOSTED] provision failed:', err);
    return NextResponse.json({ error: 'Provisioning failed' }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { Allow: 'POST' } },
  );
}
