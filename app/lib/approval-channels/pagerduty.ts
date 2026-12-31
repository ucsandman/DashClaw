/**
 * PagerDuty approval channel.
 *
 * A pending approval opens an incident on the configured service (Events API
 * v2). The on call person answers by adding an incident note, "approve K7FMQ3"
 * or "deny K7FMQ3", or by opening the signed link on the incident.
 *
 * Acknowledge and Resolve are NEVER read as approve or deny. Responders
 * acknowledge by reflex to stop the paging, and PagerDuty can resolve an
 * incident by itself on a timer. Mapping either one to a decision would
 * approve destructive actions by accident. Only an explicit note command, or
 * the signed link, decides.
 *
 * An authentic webhook that is not an actionable command is answered 200 with
 * no effect, because PagerDuty retries and eventually disables a subscription
 * that keeps answering errors. Only a failed signature, a stale or malformed
 * envelope, or missing configuration is rejected.
 */
import crypto from 'node:crypto';
import { listSetting } from './config';
import { providerApiBase } from './endpoints';
import { fitText, printableActionId, REVIEW_REQUIRED_TEXT } from './message';
import { parseReplyCommand } from './tokens';
import type {
  ApprovalMessageContent,
  ChannelAdapter,
  ChannelConfig,
  ChannelHttpResponse,
  VerifiedCallback,
} from './types';

const SEND_TIMEOUT_MS = 4000;
const RESOLVE_TIMEOUT_MS = 2500;
/** The webhook carries no timestamp header, so freshness comes from the signed body. */
const MAX_EVENT_AGE_MS = 15 * 60 * 1000;
/** Outlives MAX_EVENT_AGE_MS, so a replay is refused for as long as it could still look fresh. */
const REPLAY_TTL_SECONDS = 86_400;

/** Events API v2 limit on payload.summary. */
const SUMMARY_LIMIT = 1024;
const GOAL_LIMIT = 2000;
const CRITICAL_RISK = 70;

/** A setting with surrounding whitespace removed, or null when it is effectively unset. */
function setting(config: ChannelConfig, key: string): string | null {
  return config[key]?.trim() || null;
}

/** PagerDuty shows this key on the incident, so an id that is not printed goes in as a hash. */
function dedupKey(actionId: string): string {
  return `dashclaw-${printableActionId(actionId) || crypto.createHash('sha256').update(actionId).digest('hex')}`;
}

function ok(): ChannelHttpResponse {
  return { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"ok":true}' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when any `v1=<hex>` entry of X-PagerDuty-Signature is the HMAC-SHA256
 * of the raw body. The header holds several entries while a secret rotates.
 */
export function verifyPagerDutySignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  let matched = false;
  for (const entry of header.split(',')) {
    const hex = /^v1=([0-9a-f]{64})$/i.exec(entry.trim())?.[1];
    if (hex && crypto.timingSafeEqual(Buffer.from(hex, 'hex'), expected)) matched = true;
  }
  return matched;
}

/** The Events API v2 body that opens the incident for one approval. */
export function buildTriggerEvent(input: {
  routingKey: string;
  content: ApprovalMessageContent;
  actionId: string;
  /** Null when no approver may answer this request with a note. */
  replyCode: string | null;
  publicBaseUrl: string;
  reviewUrl?: string;
}) {
  const { routingKey, content, replyCode: code, publicBaseUrl } = input;
  return {
    routing_key: routingKey,
    event_action: 'trigger',
    dedup_key: dedupKey(input.actionId),
    client: 'DashClaw',
    client_url: `${publicBaseUrl}/approvals`,
    // An incident is read by the whole on-call team, so it never carries a
    // signed approval link (a link answers for whoever holds it). This one
    // opens the sign-in protected approval page.
    links: [{ href: code ? `${publicBaseUrl}/approve` : input.reviewUrl ?? `${publicBaseUrl}/approvals`, text: 'Open DashClaw (sign in required)' }],
    payload: {
      summary: fitText(`DashClaw approval${code ? ` ${code}` : ''}: ${content.summary}`, SUMMARY_LIMIT),
      source: 'dashclaw',
      severity: content.risk >= CRITICAL_RISK ? 'critical' : 'warning',
      component: content.agent,
      class: content.actionType,
      custom_details: {
        how_to_answer: (code
          ? `Add a note to this incident: "approve ${code}" or "deny ${code}". Or open DashClaw and sign in. `
          : `${REVIEW_REQUIRED_TEXT} `)
          + 'Acknowledging or resolving the incident does not answer the request.',
        agent: content.agent,
        action: content.actionType,
        risk: content.risk,
        reversible: content.reversibleLabel,
        ...(content.goal ? { request: fitText(content.goal, GOAL_LIMIT) } : {}),
        action_id: content.actionId,
        ...(code ? { reply_code: code } : {}),
      },
    },
  };
}

function enqueue(event: unknown, timeoutMs: number): Promise<Response> {
  return fetch(`${providerApiBase('pagerdutyEvents')}/v2/enqueue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Close the incident. Idempotent on PagerDuty's side. Best effort, never throws. False when it did not land. */
async function resolveIncident(config: ChannelConfig, key: string): Promise<boolean> {
  const routingKey = setting(config, 'PAGERDUTY_ROUTING_KEY');
  if (!routingKey || !key) return false;
  try {
    const res = await enqueue({ routing_key: routingKey, event_action: 'resolve', dedup_key: key }, RESOLVE_TIMEOUT_MS);
    if (!res.ok) console.warn(`[approval-channels] pagerduty resolve answered HTTP ${res.status}`);
    return res.ok;
  } catch (err) {
    console.warn('[approval-channels] pagerduty resolve failed:', (err as Error)?.name);
    return false;
  }
}

export const pagerdutyAdapter: ChannelAdapter = {
  id: 'pagerduty',
  label: 'PagerDuty',
  retriesOnError: true,
  approvers: (config) => listSetting(config.PAGERDUTY_APPROVER_USER_IDS),

  readiness(config) {
    const routingKey = setting(config, 'PAGERDUTY_ROUTING_KEY');
    const secret = setting(config, 'PAGERDUTY_WEBHOOK_SECRET');
    const hasApprovers = listSetting(config.PAGERDUTY_APPROVER_USER_IDS).length > 0;
    const missing: string[] = [];
    if (!routingKey) missing.push('PAGERDUTY_ROUTING_KEY');
    if (!secret) missing.push('PAGERDUTY_WEBHOOK_SECRET');
    if (!hasApprovers) missing.push('PAGERDUTY_APPROVER_USER_IDS');
    return { canSend: Boolean(routingKey), canReceive: Boolean(secret) && hasApprovers, missing };
  },

  async send(ctx) {
    const routingKey = setting(ctx.config, 'PAGERDUTY_ROUTING_KEY');
    if (!routingKey) return [];
    // The whole on call team reads the incident, so the code appears as soon as
    // one listed approver may use it. Whoever writes the note is checked again.
    let replyCode: string | null = null;
    if (listSetting(ctx.config.PAGERDUTY_APPROVER_USER_IDS).some(ctx.mayAnswer)) {
      replyCode = (await ctx.mintLink({ withReplyCode: true })).replyCode;
      if (!replyCode) throw new Error('no reply code was minted');
    }

    const event = buildTriggerEvent({
      routingKey,
      content: ctx.content,
      actionId: ctx.action.action_id,
      replyCode,
      publicBaseUrl: ctx.publicBaseUrl,
      reviewUrl: ctx.reviewUrl,
    });
    const res = await enqueue(event, SEND_TIMEOUT_MS);
    if (res.status !== 202) throw new Error(`PagerDuty answered HTTP ${res.status}`);
    return [{ messageId: event.dedup_key, channelRef: replyCode }];
  },

  async clear(ctx) {
    return resolveIncident(ctx.config, ctx.notification.message_id);
  },

  async verifyCallback(req, ctx): Promise<VerifiedCallback> {
    const secret = setting(ctx.config, 'PAGERDUTY_WEBHOOK_SECRET');
    const approvers = listSetting(ctx.config.PAGERDUTY_APPROVER_USER_IDS);
    if (!secret) return { kind: 'reject', reason: 'webhook secret not configured' };
    if (approvers.length === 0) return { kind: 'reject', reason: 'no approvers configured' };
    if (!verifyPagerDutySignature(req.rawBody, req.headers.get('x-pagerduty-signature'), secret)) {
      return { kind: 'reject', reason: 'bad signature' };
    }

    let body: unknown;
    try {
      body = JSON.parse(req.rawBody);
    } catch {
      return { kind: 'reject', reason: 'body is not JSON' };
    }
    const event = isRecord(body) ? body.event : null;
    if (!isRecord(event) || typeof event.id !== 'string' || !event.id || typeof event.event_type !== 'string') {
      return { kind: 'reject', reason: 'malformed event envelope' };
    }

    const occurredAt = typeof event.occurred_at === 'string' ? Date.parse(event.occurred_at) : NaN;
    if (!Number.isFinite(occurredAt)) return { kind: 'reject', reason: 'missing or unreadable occurred_at' };
    // Heard, but never acted on. PagerDuty redelivers for up to 48 hours and
    // counts a 4xx as a dropped webhook: a few in a row and it switches the
    // subscription off for a day. So an old event is acknowledged, not refused.
    if (Math.abs(Date.now() - occurredAt) > MAX_EVENT_AGE_MS) {
      console.warn('[approval-channels] pagerduty event ignored: occurred_at outside the accepted window');
      return { kind: 'ack', response: ok() };
    }

    // Acknowledged, resolved, pings and everything else: heard, no effect.
    if (event.event_type !== 'incident.annotated') return { kind: 'ack', response: ok() };

    // A note PagerDuty trimmed may have said more than we can see, so it is never a command.
    const data = isRecord(event.data) ? event.data : null;
    const command = data && data.trimmed !== true ? parseReplyCommand(data.content) : null;
    // A bare "approve" is not enough: one service can hold several approval incidents.
    if (!command?.code) return { kind: 'ack', response: ok() };

    const agentId = isRecord(event.agent) && typeof event.agent.id === 'string' ? event.agent.id : '';
    if (!approvers.includes(agentId)) {
      const shown = /^[A-Za-z0-9]{1,32}$/.test(agentId) ? agentId : 'unknown';
      console.warn(`[approval-channels] pagerduty note command ignored: user ${shown} is not an approver`);
      return { kind: 'ack', response: ok() };
    }

    return {
      kind: 'decision',
      decision: command.decision,
      target: { replyCode: command.code },
      actor: `pagerduty:${agentId}`,
      replay: { nonce: event.id, ttlSeconds: REPLAY_TTL_SECONDS },
      async respond(outcome, respondCtx) {
        if (outcome.status === 'resolved') {
          const actionId = outcome.action.action_id;
          if (typeof actionId === 'string' && actionId) {
            await resolveIncident(respondCtx.config, dedupKey(actionId));
          }
        }
        // PagerDuty has no way to tell the person, but it does deliver again.
        return outcome.status === 'error' ? { status: 500 } : ok();
      },
    };
  },
};
