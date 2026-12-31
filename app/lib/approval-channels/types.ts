/**
 * Approval channels: the places a human can answer a pending approval.
 *
 * Telegram and Discord predate this module and keep their own routes. Every
 * other channel is an adapter behind ONE inbound endpoint
 * (POST /api/approval-channels/[channel]) and ONE resolver
 * (resolveApprovalFromChannel), so authenticity, replay protection, the
 * approver allowlist and the audit trail are enforced in a single place
 * instead of once per vendor.
 *
 * An adapter never touches action state. It only:
 *   - says whether it is configured        (readiness)
 *   - delivers the request                 (send)
 *   - rewrites its message once resolved   (clear)
 *   - proves a callback is authentic and names the decision it carries
 *     (verifyCallback); the pipeline decides whether that decision lands.
 */
import type { SqlTag } from '../types/db';

/** The seven channels a human can approve or deny from. */
export const HUMAN_APPROVAL_CHANNELS = [
  'telegram', 'discord', 'slack', 'teams', 'email', 'sms', 'pagerduty',
] as const;
export type HumanApprovalChannel = (typeof HUMAN_APPROVAL_CHANNELS)[number];

/** Channels recorded in approval_notifications. 'push' is the phone app's own web push. */
export type ApprovalChannel = HumanApprovalChannel | 'push';

/** Channels implemented as adapters in this directory. */
export const ADAPTER_CHANNELS = ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push'] as const;
export type AdapterChannel = (typeof ADAPTER_CHANNELS)[number];

/**
 * Values accepted for the [channel] segment of the inbound endpoint. 'link' is
 * the signed one-time link that email, SMS and PagerDuty messages carry.
 */
export const CALLBACK_CHANNELS = ['slack', 'teams', 'sms', 'pagerduty', 'link'] as const;
export type CallbackChannel = (typeof CALLBACK_CHANNELS)[number];

export type Decision = 'allow' | 'deny';

/** Resolved configuration for one org: env (default org only) merged with org settings. */
export type ChannelConfig = Readonly<Record<string, string | undefined>>;

/** The fields of an action a channel message is built from. */
export interface ApprovalActionView {
  action_id: string;
  agent_id?: string | null;
  action_type?: string | null;
  declared_goal?: string | null;
  risk_score?: number | null;
  /** Boolean from API callers, 0 or 1 from the action_records row. */
  reversible?: boolean | number | null;
  status?: string | null;
  approval_expires_at?: string | Date | null;
}

/**
 * The same words on every channel. Built once per pending approval by
 * buildApprovalContent() so Slack, an email and a text message never disagree
 * about what is being asked.
 */
export interface ApprovalMessageContent {
  /** "DashClaw approval needed" */
  title: string;
  /** One line that fits a notification or SMS: the plain sentence when confident, else type + request. */
  summary: string;
  /** That line before it was cut, for a channel with less room. Never a note about the request. */
  fullSummary: string;
  /** Whether that line alone says all of it. When false, a short message points to the rest. */
  summaryIsWhole: boolean;
  /** No act was recorded, so every word about the request is the agent's. A short message has to say so. */
  agentWordsOnly: boolean;
  agent: string;
  actionType: string;
  risk: number;
  /** The third one: nothing DashClaw recorded confirms that it can be undone. */
  reversibleLabel: 'reversible' | 'irreversible' | 'reversibility not confirmed';
  /** Plain-language sentence, its warnings, and what DashClaw did not record. */
  plainLines: string[];
  /**
   * What the approval covers, untruncated: the recorded act, or the agent's
   * description when no act was recorded. Fit it to your channel's limit with
   * fitText(). Empty on a strict channel: leave the block out.
   */
  goal: string;
  actionId: string;
}

export interface ChannelReadiness {
  /** Enough configuration to deliver a request. */
  canSend: boolean;
  /** Enough configuration to verify a decision coming back. */
  canReceive: boolean;
  /** Setting names still missing, in the order a person should fill them in. */
  missing: string[];
}

export interface MintedLink {
  /**
   * Absolute URL of the confirm page for this approval (opens /approve in link
   * mode). The token sits after the `#`, which a browser never sends, so it
   * reaches no access log and no Referer header.
   */
  url: string;
  /**
   * The link token on its own. Only email and text messages may carry it: it
   * is redeemable by whoever holds it, so it must never be posted where
   * anyone but the one named approver can read it.
   */
  token: string;
  /**
   * One-time, decision-bound button tokens for providers that do not sign the
   * request body (Teams, Telegram). Send them only to the recipient named in
   * mintLink: the pipeline refuses them from anyone else.
   */
  buttons: { allow: string; deny: string };
  /** Short code a person types back (SMS, PagerDuty note). Null unless requested. */
  replyCode: string | null;
  expiresAt: string;
}

export interface SendContext {
  sql: SqlTag;
  orgId: string;
  action: ApprovalActionView;
  config: ChannelConfig;
  content: ApprovalMessageContent;
  /** This instance's public origin, no trailing slash. */
  publicBaseUrl: string;
  /** Where this request is reviewed in full, sign in required. */
  reviewUrl: string;
  /** True when this is the one reminder for a request that is still waiting. */
  reminder: boolean;
  /**
   * May this person answer this request on this channel? Takes the provider
   * id alone ("U123", "+15551230000"). When the answer is no for everyone a
   * message reaches, send it without buttons, links and codes, with
   * REVIEW_REQUIRED_TEXT and `reviewUrl` in their place. The same question is
   * asked again when an answer comes back.
   */
  mayAnswer(approverId: string): boolean;
  /**
   * Mint a signed, single-use link bound to this action, this channel and
   * (optionally) one recipient. Call once per recipient.
   */
  mintLink(input?: { recipient?: string | null; withReplyCode?: boolean }): Promise<MintedLink>;
}

/** One delivered message. Recorded so a resolution elsewhere can rewrite it. */
export interface SentMessage {
  /** Provider message id (Slack ts, Teams activity id, Twilio SID, PagerDuty dedup key, ...). */
  messageId: string;
  /** Whatever else is needed to address the message again (channel id, phone number, ...). */
  channelRef?: string | null;
}

export interface ClearContext {
  sql: SqlTag;
  orgId: string;
  actionId: string;
  config: ChannelConfig;
  notification: { message_id: string; channel_ref: string | null };
  decision: Decision | 'expire';
  /** Principal that resolved it, e.g. "slack:U123" or "operator". */
  resolvedBy: string;
  /** Surface that resolved it. When it equals this adapter's id the actor was already answered inline. */
  resolvedVia: string;
  /** The message the answer was pressed on, when the provider says which. respond() rewrites that one. */
  answeredMessageId?: string;
  /** Ready-made one-line resolved text. */
  text: string;
}

export interface CallbackRequest {
  /** The public URL the provider called, query string included (Twilio signs it). */
  url: string;
  headers: Headers;
  /** Exact bytes as received. Verify signatures over THIS, never over re-serialized JSON. */
  rawBody: string;
  query: URLSearchParams;
}

export interface CallbackContext {
  sql: SqlTag;
  orgId: string;
  config: ChannelConfig;
  publicBaseUrl: string;
}

export interface ChannelHttpResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/** How a verified callback names the approval it answers. */
export type DecisionTarget =
  /**
   * The provider signed the whole body (Slack). That proves who pressed, not
   * who wrote the message: anything holding the same bot token can post a
   * button with any id in it. So the press also names its message, and only a
   * message DashClaw sent for this action counts.
   */
  | { actionId: string; message: { id: string; channelRef: string } }
  /** A short code the person typed. The pipeline maps it to an action and burns it. */
  | { replyCode: string; recipient?: string | null }
  /** A DashClaw-signed one-time link token (the /approve link page). */
  | { linkToken: string }
  /**
   * A one-time, decision-bound button token carried in the payload, for
   * providers that do not sign the body (Teams, Telegram). `recipient` is the
   * verified sender: the token only works for the approver it was sent to.
   */
  | { buttonToken: string; recipient: string };

export type ResolveOutcome =
  | {
      status: 'resolved';
      decision: Decision;
      action: Record<string, unknown>;
      /** What this channel may say about the answered request. Never build it from `action`: that shows a strict channel too much. */
      content: ApprovalMessageContent;
    }
  | { status: 'not_found' }
  | { status: 'expired' }
  /** Still pending, and this person may not answer it on this channel (see policy.ts). */
  | { status: 'review_required' }
  | { status: 'already_resolved'; current: string }
  /** The same callback was delivered before (provider retry or a replay). Nothing changed. */
  | { status: 'duplicate' }
  /** The link or reply code is unknown, spent, or belongs to someone else. */
  | { status: 'invalid_target' }
  | { status: 'error' };

export type VerifiedCallback =
  /** Not authentic, not allowed, or not understood. Answered 401 with no detail. */
  | {
      kind: 'reject';
      reason: string;
      /**
       * Button tokens found in a request that failed authentication. The
       * pipeline burns each genuine one: a token that showed up on an
       * unauthenticated path is treated as stolen.
       */
      burn?: string[];
    }
  /** Authentic but not a decision (handshake, install event, unknown button). */
  | { kind: 'ack'; response: ChannelHttpResponse; effect?: (ctx: CallbackContext) => Promise<void> }
  | {
      kind: 'decision';
      decision: Decision;
      target: DecisionTarget;
      /** Attributable principal, already checked against the channel's approver allowlist. */
      actor: string;
      /** The message this answer was pressed on, as recorded when it was sent. */
      messageId?: string;
      /**
       * A value that is unique to this delivery and covered by the provider's
       * signature (event id, message sid, signature itself). The pipeline
       * refuses a second delivery with the same nonce.
       */
      replay: { nonce: string; ttlSeconds: number };
      reasoning?: string | null;
      /** Build the provider's HTTP answer and update the provider's message for this outcome. */
      respond(outcome: ResolveOutcome, ctx: CallbackContext): Promise<ChannelHttpResponse>;
    };

export interface ChannelAdapter {
  id: AdapterChannel;
  /** Human name, e.g. "Microsoft Teams". */
  label: string;
  /** Its messages carry one time button tokens, because the provider does not sign the body. */
  buttonTokens?: boolean;
  /** Its provider delivers a callback again when it is answered with a 5xx. */
  retriesOnError?: boolean;
  readiness(config: ChannelConfig): ChannelReadiness;
  /** Provider ids of the people on this channel's approver list, as its answers name them. */
  approvers?(config: ChannelConfig): string[];
  /** Deliver the request. Throwing is fine: the dispatcher isolates and logs it. */
  send(ctx: SendContext): Promise<SentMessage[]>;
  /**
   * For channels whose links answer for whoever holds them (email, SMS): is
   * this recipient still allowed to answer under the CURRENT configuration?
   * Lets a link die the moment its recipient is taken off the approver list.
   */
  acceptsRecipient?(config: ChannelConfig, recipient: string | null): boolean;
  /**
   * Rewrite a delivered message to a resolved state. Must be idempotent and
   * never throw. True when nothing is left to do for this message. False when
   * the provider did not take the change, so it stays on the list.
   */
  clear?(ctx: ClearContext): Promise<boolean>;
  /**
   * Prove the callback is authentic and extract its decision. MUST NOT read or
   * write action state. Anything not proven authentic returns kind 'reject'.
   */
  verifyCallback?(req: CallbackRequest, ctx: CallbackContext): Promise<VerifiedCallback>;
}
