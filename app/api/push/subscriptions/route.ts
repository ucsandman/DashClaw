export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse } from 'next/server';
import { getSql } from '../../../lib/db';
import { getOrgId, getOrgRole, getUserId } from '../../../lib/org';
import { apiErrorResponse } from '../../../lib/apiErrors';
import { logActivity } from '../../../lib/audit';
import { loadChannelConfig } from '../../../lib/approval-channels/config';
import { ensureVapid, isSafePushEndpoint } from '../../../lib/approval-channels/push';
import {
  countPushSubscriptionsForUser,
  deletePushSubscriptionByEndpoint,
  deletePushSubscriptionById,
  prunePushSubscriptionsForUser,
  upsertPushSubscription,
} from '../../../lib/repositories/push-subscriptions.repository';

const MAX_ENDPOINT_CHARS = 2048;
const MAX_USER_AGENT_CHARS = 300;
const MAX_SUBSCRIPTIONS_PER_USER = 10;
const MACHINE_AUTH_KINDS: ReadonlySet<string> = new Set(['api-key', 'operator-key', 'oauth']);

/** Only admins can approve, and a push shows the action, so only admins may subscribe. */
function principalOrRefusal(request: Request): { orgId: string; userId: string } | NextResponse {
  if (getOrgRole(request) !== 'admin') {
    return NextResponse.json({ error: 'Admin access required for approval notifications' }, { status: 403 });
  }
  const userId = getUserId(request);
  // A push subscription belongs to a person's browser. A machine credential
  // (an API key, the operator key, an OAuth client) may not create one: its
  // rows would keep receiving approval summaries after the key is revoked.
  const kind = request.headers.get('x-auth-kind') || '';
  if (!userId || MACHINE_AUTH_KINDS.has(kind)) {
    return NextResponse.json({ error: 'Approval notifications require a signed-in user' }, { status: 403 });
  }
  return { orgId: getOrgId(request), userId };
}

/** The bytes of an unpadded base64url string, or null when it is anything else. */
function decodeKey(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return Buffer.from(value, 'base64url');
}

function parseSubscription(body: unknown): { endpoint: string; p256dh: string; auth: string } | null {
  const sub = (body as { subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } } | null)
    ?.subscription;
  const endpoint = sub?.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length >= MAX_ENDPOINT_CHARS) return null;
  // SSRF guard: this server will POST to the URL later.
  if (!isSafePushEndpoint(endpoint)) return null;
  const point = decodeKey(sub?.keys?.p256dh);
  if (!point || point.length !== 65 || point[0] !== 0x04) return null;
  const secret = decodeKey(sub?.keys?.auth);
  if (!secret || secret.length !== 16) return null;
  return { endpoint, p256dh: sub?.keys?.p256dh as string, auth: sub?.keys?.auth as string };
}

/** GET /api/push/subscriptions: the key a browser subscribes with, and how many devices this user has. */
export async function GET(request: Request) {
  try {
    const who = principalOrRefusal(request);
    if (who instanceof NextResponse) return who;
    const sql = getSql();
    const config = await loadChannelConfig(sql, who.orgId);
    const { publicKey } = await ensureVapid(sql, who.orgId, config);
    const subscribed = await countPushSubscriptionsForUser(sql, who.orgId, who.userId);
    return NextResponse.json({ publicKey, subscribed });
  } catch (err) {
    return apiErrorResponse(err, 'PUSH_SUBSCRIPTIONS');
  }
}

/** POST /api/push/subscriptions { subscription }: send this org's approvals to this browser. */
export async function POST(request: Request) {
  try {
    const who = principalOrRefusal(request);
    if (who instanceof NextResponse) return who;
    const subscription = parseSubscription(await request.json().catch(() => null));
    if (!subscription) {
      return NextResponse.json({ error: 'Invalid push subscription' }, { status: 400 });
    }
    const sql = getSql();
    const stored = await upsertPushSubscription(sql, {
      ...who,
      ...subscription,
      userAgent: request.headers.get('user-agent')?.slice(0, MAX_USER_AGENT_CHARS) ?? null,
    });
    if (!stored) {
      // The endpoint is already registered to someone else and the caller did
      // not prove it holds that same browser subscription.
      return NextResponse.json({ error: 'This device is registered to another account' }, { status: 409 });
    }
    await prunePushSubscriptionsForUser(sql, { ...who, keep: MAX_SUBSCRIPTIONS_PER_USER });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiErrorResponse(err, 'PUSH_SUBSCRIPTIONS');
  }
}

/**
 * DELETE /api/push/subscriptions
 *   { endpoint }   stop notifying this browser, one of the caller's own
 *   { id }         remove any phone in this org, for one that was lost or whose
 *                  owner is gone. It can only be turned on again from that phone.
 */
export async function DELETE(request: Request) {
  try {
    const who = principalOrRefusal(request);
    if (who instanceof NextResponse) return who;
    const body = await request.json().catch(() => null);
    if (typeof body?.id === 'string' && body.id) {
      const sql = getSql();
      if (!(await deletePushSubscriptionById(sql, who.orgId, body.id))) {
        return NextResponse.json({ error: 'That phone is no longer registered' }, { status: 404 });
      }
      logActivity({
        orgId: who.orgId, actorId: who.userId, action: 'push_device.removed',
        resourceType: 'push_device', resourceId: body.id, request,
      }, sql);
      return NextResponse.json({ ok: true });
    }
    const endpoint = body?.endpoint;
    if (typeof endpoint !== 'string' || !endpoint || endpoint.length >= MAX_ENDPOINT_CHARS) {
      return NextResponse.json({ error: 'endpoint is required' }, { status: 400 });
    }
    await deletePushSubscriptionByEndpoint(getSql(), who.orgId, who.userId, endpoint);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiErrorResponse(err, 'PUSH_SUBSCRIPTIONS');
  }
}
