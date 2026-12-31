/**
 * Repository for push_subscriptions: one row per browser installation that
 * turned on notifications in the phone approval app (/approve).
 *
 * Also holds the first write of an org's VAPID identity, because that write
 * has to be one atomic statement (see claimVapidKeys).
 */
import crypto from 'node:crypto';
import { LOCAL_ADMIN_ID, localAdminSignsIn } from '../approval-channels/approver-accounts';
import type { SqlTag } from '../types/db';

export interface PushSubscriptionRow {
  id: string;
  org_id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: string;
  last_success_at: string | null;
  last_failure_at: string | null;
  failure_count: number;
}

export interface UpsertPushSubscriptionInput {
  orgId: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}

/**
 * Store a browser's subscription. The endpoint names one browser, so when
 * somebody else signs in there the row moves to them and the previous owner
 * stops receiving on that device.
 */
/**
 * Store a browser's subscription. An existing row for the same endpoint changes
 * hands only for its own owner, or for a caller that presents the same browser
 * secret (the same physical subscription signing in as someone else). Knowing
 * an endpoint URL is not enough: null is returned and nothing changes.
 */
export async function upsertPushSubscription(
  sql: SqlTag,
  input: UpsertPushSubscriptionInput,
): Promise<PushSubscriptionRow | null> {
  const rows = await sql`
    INSERT INTO push_subscriptions (id, org_id, user_id, endpoint, p256dh, auth, user_agent)
    VALUES (${`psub_${crypto.randomUUID()}`}, ${input.orgId}, ${input.userId}, ${input.endpoint},
            ${input.p256dh}, ${input.auth}, ${input.userAgent ?? null})
    ON CONFLICT (endpoint) DO UPDATE SET
      org_id = EXCLUDED.org_id,
      user_id = EXCLUDED.user_id,
      p256dh = EXCLUDED.p256dh,
      auth = EXCLUDED.auth,
      user_agent = EXCLUDED.user_agent,
      created_at = NOW(),
      last_success_at = NULL,
      last_failure_at = NULL,
      failure_count = 0
    WHERE (push_subscriptions.org_id = EXCLUDED.org_id AND push_subscriptions.user_id = EXCLUDED.user_id)
       OR push_subscriptions.auth = EXCLUDED.auth
    RETURNING *
  `;
  return (rows[0] as unknown as PushSubscriptionRow) || null;
}

/** Keep a user's newest `keep` subscriptions and drop the rest. */
export async function prunePushSubscriptionsForUser(
  sql: SqlTag,
  input: { orgId: string; userId: string; keep: number },
): Promise<void> {
  await sql`
    DELETE FROM push_subscriptions
    WHERE id IN (
      SELECT id FROM push_subscriptions
      WHERE org_id = ${input.orgId} AND user_id = ${input.userId}
      ORDER BY created_at DESC, id DESC
      OFFSET ${input.keep}
    )
  `;
}

/**
 * Every subscription that should hear about this org's approvals. A person who
 * is known to have left the org or lost the admin role is skipped: only admins
 * can approve, and a push shows the action. The shared password sign in has no
 * users row, so its phones count only while that sign in is on.
 */
export async function listPushSubscriptionsForOrg(sql: SqlTag, orgId: string): Promise<PushSubscriptionRow[]> {
  const rows = await sql`
    SELECT s.* FROM push_subscriptions s
    WHERE s.org_id = ${orgId}
      AND NOT EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = s.user_id
          AND (u.org_id <> s.org_id OR u.role IS DISTINCT FROM 'admin')
      )
    ORDER BY s.created_at DESC
  `;
  return (rows as unknown as PushSubscriptionRow[])
    .filter((row) => row.user_id !== LOCAL_ADMIN_ID || localAdminSignsIn(orgId));
}

export async function getPushSubscriptionById(
  sql: SqlTag,
  orgId: string,
  id: string,
): Promise<PushSubscriptionRow | null> {
  const rows = await sql`SELECT * FROM push_subscriptions WHERE id = ${id} AND org_id = ${orgId} LIMIT 1`;
  return (rows[0] as unknown as PushSubscriptionRow) || null;
}

export async function countPushSubscriptionsForUser(sql: SqlTag, orgId: string, userId: string): Promise<number> {
  const rows = await sql`
    SELECT COUNT(*)::int AS count FROM push_subscriptions
    WHERE org_id = ${orgId} AND user_id = ${userId}
  `;
  return Number(rows[0]?.count ?? 0);
}

/** A person turns notifications off on the device in their hand. */
export async function deletePushSubscriptionByEndpoint(
  sql: SqlTag,
  orgId: string,
  userId: string,
  endpoint: string,
): Promise<void> {
  await sql`
    DELETE FROM push_subscriptions
    WHERE endpoint = ${endpoint} AND org_id = ${orgId} AND user_id = ${userId}
  `;
}

/** The push service says it no longer exists, or an admin removed it. True when there was one. */
export async function deletePushSubscriptionById(sql: SqlTag, orgId: string, id: string): Promise<boolean> {
  const rows = await sql`DELETE FROM push_subscriptions WHERE id = ${id} AND org_id = ${orgId} RETURNING id`;
  return rows.length > 0;
}

export async function markPushSuccess(sql: SqlTag, orgId: string, id: string): Promise<void> {
  await sql`
    UPDATE push_subscriptions SET last_success_at = NOW(), failure_count = 0
    WHERE id = ${id} AND org_id = ${orgId}
  `;
}

export async function markPushFailure(sql: SqlTag, orgId: string, id: string): Promise<void> {
  await sql`
    UPDATE push_subscriptions SET last_failure_at = NOW(), failure_count = failure_count + 1
    WHERE id = ${id} AND org_id = ${orgId}
  `;
}

/**
 * First write of an org's VAPID key pair (values already encrypted). Both rows
 * go in with one statement and an existing row is never touched, so when two
 * requests generate a pair at the same moment exactly one pair is stored and
 * both requests read that one back. Two separate upserts could interleave into
 * a public key from one pair and a private key from the other.
 */
export async function claimVapidKeys(
  sql: SqlTag,
  orgId: string,
  encrypted: { publicKey: string; privateKey: string },
): Promise<void> {
  await sql`
    INSERT INTO settings (org_id, agent_id, key, value, category, encrypted, updated_at)
    VALUES
      (${orgId}, NULL, 'VAPID_PRIVATE_KEY', ${encrypted.privateKey}, 'integration', true, NOW()),
      (${orgId}, NULL, 'VAPID_PUBLIC_KEY', ${encrypted.publicKey}, 'integration', true, NOW())
    ON CONFLICT (org_id, COALESCE(agent_id, ''), key) DO NOTHING
  `;
}
