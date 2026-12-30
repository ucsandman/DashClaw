/**
 * Phone notification adapter: Web Push to every browser that tapped "Turn on
 * notifications" on /approve.
 *
 * There is no inbound callback. A tap on the notification is answered by the
 * service worker through the normal signed-in POST /api/approvals/[actionId],
 * so nothing in a push payload can approve anything. The payload is encrypted
 * to the browser's own key, and still carries no link token.
 */
import crypto from 'node:crypto';
import webpush from 'web-push';
import { encrypt, decrypt } from '../encryption';
import { describeAction } from '../plain-language';
import { IRREVERSIBLE_TEXT } from '../plain-language/types';
import {
  claimVapidKeys,
  deletePushSubscriptionById,
  getPushSubscriptionById,
  listPushSubscriptionsForOrg,
  markPushFailure,
  markPushSuccess,
  type PushSubscriptionRow,
} from '../repositories/push-subscriptions.repository';
import { getSettings, upsertSetting } from '../repositories/settings.repository';
import type { SqlTag } from '../types/db';
import { isAllowedPushEndpoint, isEmulatorMode, publicBaseUrl } from './endpoints';
import { describeError, fitText } from './message';
import type { ApprovalActionView, ApprovalMessageContent, ChannelAdapter, ChannelConfig, SendContext } from './types';

const PUSH_TIMEOUT_MS = 4000;
/** Hard stop per device. Below the dispatcher's limit, so one stalled push service cannot lose the record of the others. */
const DEVICE_DEADLINE_MS = 5000;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 3600;
const RESOLVED_TTL_SECONDS = 300;

export interface VapidDetails {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/**
 * The public half is always computed from the private half. It is the private
 * key that signs, so a mismatched stored pair can never reach a browser.
 */
function pairFromPrivate(privateKey: string | null | undefined): { publicKey: string; privateKey: string } | null {
  if (!privateKey || !/^[A-Za-z0-9_-]+$/.test(privateKey)) return null;
  const raw = Buffer.from(privateKey, 'base64url');
  if (raw.length !== 32) return null;
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(raw);
    return { privateKey, publicKey: ecdh.getPublicKey().toString('base64url') };
  } catch {
    return null;
  }
}

/** Contact address the push services see. They require mailto: or https:. */
export function vapidSubject(config: ChannelConfig): string {
  const configured = config.VAPID_SUBJECT?.trim();
  if (configured && /^(mailto:\S+@\S+|https:\/\/\S+)$/i.test(configured)) return configured;
  const from = config.APPROVAL_EMAIL_FROM || config.ALERT_FROM_EMAIL || '';
  // Sender settings may be written as "DashClaw <alerts@example.com>".
  const address = from.match(/[^\s<>@]+@[^\s<>@]+/)?.[0];
  if (address) return `mailto:${address}`;
  return publicBaseUrl().replace(/^http:\/\//i, 'https://');
}

async function readStoredPair(sql: SqlTag, orgId: string) {
  // Reads the setting directly (not through loadChannelConfig, which hides a
  // failed read) so a database error can never be mistaken for "no key yet".
  const rows = await getSettings(sql, orgId, { key: 'VAPID_PRIVATE_KEY' });
  const row = rows[0];
  if (!row || typeof row.value !== 'string') return null;
  return pairFromPrivate(row.encrypted ? decrypt(row.value, `${orgId}:VAPID_PRIVATE_KEY`) : row.value);
}

/**
 * This org's push identity, created and stored on first use so nobody has to
 * run a command. Throws in emulator mode when the harness supplied no keys.
 */
export async function ensureVapid(sql: SqlTag, orgId: string, config: ChannelConfig): Promise<VapidDetails> {
  const subject = vapidSubject(config);
  const configured = pairFromPrivate(config.VAPID_PRIVATE_KEY);
  if (configured) return { subject, ...configured };
  if (isEmulatorMode()) throw new Error('VAPID_PRIVATE_KEY is not set for the channel emulator');

  const existing = await readStoredPair(sql, orgId);
  if (existing) return { subject, ...existing };

  const fresh = webpush.generateVAPIDKeys();
  const sealed = {
    publicKey: encrypt(fresh.publicKey, `${orgId}:VAPID_PUBLIC_KEY`),
    privateKey: encrypt(fresh.privateKey, `${orgId}:VAPID_PRIVATE_KEY`),
  };
  await claimVapidKeys(sql, orgId, sealed);
  let stored = await readStoredPair(sql, orgId);
  if (!stored) {
    // A row was already there but holds nothing usable (cleared, or encrypted
    // with a retired ENCRYPTION_KEY). It can never sign again, so replace it.
    await upsertSetting(sql, orgId, {
      key: 'VAPID_PRIVATE_KEY', value: sealed.privateKey, category: 'integration', encrypted: true,
    });
    await upsertSetting(sql, orgId, {
      key: 'VAPID_PUBLIC_KEY', value: sealed.publicKey, category: 'integration', encrypted: true,
    });
    stored = await readStoredPair(sql, orgId);
  }
  if (!stored) throw new Error('push identity could not be stored');
  return { subject, ...stored };
}

/**
 * True for an endpoint this server is willing to POST to. On top of the host
 * allowlist the URL must be in canonical form: web-push parses it with a
 * different URL parser than the allowlist does, and the two must not be able
 * to disagree about the host.
 */
export function isSafePushEndpoint(endpoint: string): boolean {
  if (!isAllowedPushEndpoint(endpoint)) return false;
  const url = new URL(endpoint);
  if (url.href !== endpoint || url.username || url.password) return false;
  return url.protocol !== 'https:' || url.port === '';
}

/** Replaces an undelivered push for the same approval instead of queueing behind it. */
export function pushTopic(orgId: string, actionId: string): string {
  return crypto.createHash('sha256').update(`${orgId}:${actionId}`).digest('base64url').slice(0, 32);
}

export function pushTtlSeconds(expiresAt: ApprovalActionView['approval_expires_at'], nowMs = Date.now()): number {
  const ms = expiresAt ? new Date(expiresAt).getTime() : NaN;
  if (!Number.isFinite(ms)) return MAX_TTL_SECONDS;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor((ms - nowMs) / 1000)));
}

/**
 * Whether the notification must not offer a one-tap Approve. Any sign that the
 * action cannot be undone counts. The database column is an integer, so 0 is
 * checked as well as false.
 */
function isIrreversible(action: ApprovalActionView, content: ApprovalMessageContent): boolean {
  const flag = action.reversible as unknown;
  if (flag === false || flag === 0 || content.reversibleLabel === 'irreversible') return true;
  const plain = describeAction({
    action_type: action.action_type,
    declared_goal: action.declared_goal,
    risk_score: action.risk_score,
  });
  return plain.reversible === false || plain.warnings.includes(IRREVERSIBLE_TEXT);
}

/** `answerable` is decided per person: a phone that may not answer gets a notification with Review only. */
function approvalPayload(ctx: SendContext, userId: string) {
  const { action, content } = ctx;
  return {
    type: 'approval',
    actionId: action.action_id,
    title: content.title,
    body: fitText(`${content.summary}\nAgent: ${content.agent.slice(0, 80)}. Risk ${content.risk}.`, 300),
    risk: content.risk,
    irreversible: isIrreversible(action, content),
    answerable: ctx.mayAnswer(userId),
    url: `/approve?focus=${encodeURIComponent(action.action_id)}`,
  };
}

interface PushOptions {
  vapidDetails: VapidDetails;
  TTL: number;
  urgency: 'high' | 'normal';
  topic: string;
  timeout: number;
}

async function post(row: PushSubscriptionRow, payload: string, options: PushOptions): Promise<void> {
  const subscription = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
  if (!row.endpoint.startsWith('http:')) {
    await webpush.sendNotification(subscription, payload, options);
    return;
  }
  // web-push always connects over TLS. Only the loopback emulator is http
  // (isSafePushEndpoint guarantees it), and it gets the same encrypted request.
  const details = webpush.generateRequestDetails(subscription, payload, options);
  const headers = Object.fromEntries(
    Object.entries(details.headers as Record<string, unknown>)
      .filter(([name]) => name.toLowerCase() !== 'content-length')
      .map(([name, value]) => [name, String(value)]),
  );
  const res = await fetch(details.endpoint, {
    method: 'POST',
    headers,
    body: new Uint8Array(details.body as Buffer),
    redirect: 'error',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  if (!res.ok) throw Object.assign(new Error('push service refused the message'), { statusCode: res.status });
}

async function withDeadline(work: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('push timed out')), DEVICE_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Deliver to one device and keep its record truthful. Returns false instead of throwing. */
async function deliver(
  sql: SqlTag,
  orgId: string,
  row: PushSubscriptionRow,
  payload: object,
  options: PushOptions,
): Promise<boolean> {
  try {
    await withDeadline(post(row, JSON.stringify(payload), options));
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode;
    const gone = status === 404 || status === 410;
    console.warn(`[approval-channels] push to ${row.id} failed: ${status ?? describeError(err)}`);
    await (gone ? deletePushSubscriptionById(sql, orgId, row.id) : markPushFailure(sql, orgId, row.id))
      .catch((e) => console.warn('[approval-channels] push bookkeeping failed:', describeError(e)));
    return false;
  }
  // The phone has the message. A failed bookkeeping write must not hide that,
  // or the notification would never be cleared.
  await markPushSuccess(sql, orgId, row.id)
    .catch((e) => console.warn('[approval-channels] push bookkeeping failed:', describeError(e)));
  return true;
}

export const pushAdapter: ChannelAdapter = {
  id: 'push',
  label: 'Phone notification',

  // Nothing for an operator to configure: the identity is generated on first
  // use, and with no phones subscribed send() delivers nothing.
  readiness: () => ({ canSend: true, canReceive: true, missing: [] }),

  async send(ctx) {
    const rows = (await listPushSubscriptionsForOrg(ctx.sql, ctx.orgId)).filter((r) => isSafePushEndpoint(r.endpoint));
    if (rows.length === 0) return [];
    const vapidDetails = await ensureVapid(ctx.sql, ctx.orgId, ctx.config);
    const options: PushOptions = {
      vapidDetails,
      TTL: pushTtlSeconds(ctx.action.approval_expires_at),
      urgency: 'high',
      topic: pushTopic(ctx.orgId, ctx.action.action_id),
      timeout: PUSH_TIMEOUT_MS,
    };
    const results = await Promise.allSettled(rows.map((row) => (
      deliver(ctx.sql, ctx.orgId, row, approvalPayload(ctx, row.user_id), options)
    )));
    return rows
      .filter((_, i) => {
        const result = results[i];
        return result?.status === 'fulfilled' && result.value;
      })
      .map((row) => ({ messageId: ctx.action.action_id, channelRef: row.id }));
  },

  async clear(ctx) {
    try {
      if (!ctx.notification.channel_ref) return true;
      const row = await getPushSubscriptionById(ctx.sql, ctx.orgId, ctx.notification.channel_ref);
      if (!row || !isSafePushEndpoint(row.endpoint)) return true;
      const vapidDetails = await ensureVapid(ctx.sql, ctx.orgId, ctx.config);
      return await deliver(ctx.sql, ctx.orgId, row, {
        type: 'resolved', actionId: ctx.actionId, text: ctx.text, decision: ctx.decision,
      }, {
        vapidDetails,
        TTL: RESOLVED_TTL_SECONDS,
        urgency: 'high',
        topic: pushTopic(ctx.orgId, ctx.actionId),
        timeout: PUSH_TIMEOUT_MS,
      });
    } catch (err) {
      console.warn('[approval-channels] push clear failed:', describeError(err));
      return false;
    }
  },
};
