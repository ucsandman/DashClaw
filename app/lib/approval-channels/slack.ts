/**
 * Slack approval channel: a pending approval is posted with Approve and Deny
 * buttons, and a click comes back as a signed interactivity request.
 *
 * Trust argument: Slack signs `v0:<timestamp>:<raw body>`, so the clicking
 * user, the message and the button value are all covered by the signature.
 * Nothing in the body is read before that signature checks out. The payload's
 * response_url is never used: messages are addressed by channel id and ts.
 */
import crypto from 'node:crypto';
import { listSetting } from './config';
import { providerApiBase } from './endpoints';
import { describeError, fitText, isAnswerableActionId, outcomeText, printableActionId, REVIEW_REQUIRED_TEXT } from './message';
import type {
  ApprovalMessageContent,
  CallbackRequest,
  ChannelAdapter,
  ChannelConfig,
  ChannelHttpResponse,
  Decision,
  ResolveOutcome,
  VerifiedCallback,
} from './types';

const MAX_SKEW_SECONDS = 300;
// Longer than the widest span in which one signature can verify (skew both ways).
const REPLAY_TTL_SECONDS = 900;
const SEND_TIMEOUT_MS = 4000;
const CLEAR_TIMEOUT_MS = 3000;
// Slack gives an interaction three seconds before it shows the person an error.
const RESPOND_TIMEOUT_MS = 1500;

/** Slack caps section text at 3000 characters. Leave room for the code fence. */
const SECTION_LIMIT = 2800;
const FIELD_LIMIT = 300;

const ACTION_APPROVE = 'dashclaw_approve';
const ACTION_DENY = 'dashclaw_deny';
const ACTION_REVIEW = 'dashclaw_review';
const NOTICE_BLOCK_ID = 'dashclaw_notice';
const UNTRACKED_TEXT = 'DashClaw did not send this message, so nothing was recorded. Open DashClaw to answer the request.';
const VALUE_RE = /^(ap|dn):(.+)$/;
// Lowercase only. The signature is also the replay nonce, so there must be
// exactly one accepted spelling of it.
const SIGNATURE_RE = /^v0=[0-9a-f]{64}$/;

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function setting(config: ChannelConfig, key: string): string {
  return (config[key] ?? '').trim();
}

/**
 * The alert channel (SLACK_CHANNEL_ID) is older than approvals in Slack. It is
 * borrowed only once approvers are named, so an instance that set up Slack for
 * alerts does not start posting agent commands there after an upgrade.
 */
function channelId(config: ChannelConfig): string {
  const own = setting(config, 'SLACK_APPROVAL_CHANNEL_ID');
  if (own) return own;
  return listSetting(config.SLACK_APPROVER_USER_IDS).length > 0 ? setting(config, 'SLACK_CHANNEL_ID') : '';
}

function readiness(config: ChannelConfig) {
  const token = setting(config, 'SLACK_BOT_TOKEN');
  const secret = setting(config, 'SLACK_SIGNING_SECRET');
  const channel = channelId(config);
  const approvers = listSetting(config.SLACK_APPROVER_USER_IDS);
  const missing: string[] = [];
  if (!token) missing.push('SLACK_BOT_TOKEN');
  if (!secret) missing.push('SLACK_SIGNING_SECRET');
  if (!channel) missing.push('SLACK_APPROVAL_CHANNEL_ID');
  if (approvers.length === 0) missing.push('SLACK_APPROVER_USER_IDS');
  return {
    canSend: Boolean(token && channel),
    canReceive: Boolean(secret && approvers.length > 0),
    missing,
  };
}

// ---------------------------------------------------------------------------
// Message building
// ---------------------------------------------------------------------------

/**
 * Agent text must not be able to mention people, draw a link, or close the
 * code block it is shown in and write its own lines on the card.
 */
function escapeMrkdwn(text: string): string {
  return text
    .replace(/\p{Surrogate}/gu, '\ufffd')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`(?=`)/g, '`\u200b');
}

/** Escape, then fit. Escaping grows the text, so the raw budget shrinks until the result fits. */
function fitEscaped(text: string, limit: number): string {
  let budget = limit;
  let out = escapeMrkdwn(fitText(text, budget));
  while (out.length > limit && budget > 100) {
    budget = Math.min(budget - 1, Math.floor((budget * limit) / out.length));
    out = escapeMrkdwn(fitText(text, budget));
  }
  return out;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const plainText = (text: string): Json => ({ type: 'plain_text', text });
const mrkdwn = (text: string): Json => ({ type: 'mrkdwn', text, verbatim: true });
const section = (text: string): Json => ({ type: 'section', text: mrkdwn(text) });
/** Nothing for an id that is not printed: Slack refuses a message with an empty text object. */
const actionIdBlocks = (actionId: string): Json[] => (printableActionId(actionId)
  ? [{ type: 'context', elements: [mrkdwn(escapeMrkdwn(actionId))] }] : []);

function detailBlocks(content: ApprovalMessageContent): Json[] {
  const field = (label: string, value: string) => mrkdwn(`*${label}*\n${fitEscaped(oneLine(value), FIELD_LIMIT)}`);
  return [
    {
      type: 'section',
      fields: [
        field('Agent', content.agent),
        field('Action', content.actionType),
        field('Risk', `${content.risk} (${content.reversibleLabel})`),
      ],
    },
    ...(content.goal ? [section(`\`\`\`\n${fitEscaped(content.goal, SECTION_LIMIT)}\n\`\`\``)] : []),
  ];
}

/**
 * The request card. `interactive: false` replaces the buttons with a sentence,
 * for a workspace that can post but cannot yet verify a click, and
 * `reviewOnly` replaces them with a link, for a request nobody may answer from
 * Slack. A button that is always refused is worse than none.
 */
export function buildSlackBlocks(
  content: ApprovalMessageContent,
  opts: { interactive?: boolean; reviewOnly?: { url: string } } = {},
): Json[] {
  const blocks: Json[] = [{ type: 'header', text: plainText(content.title) }];
  if (content.plainLines.length > 0) {
    blocks.push(section(fitEscaped(content.plainLines.join('\n'), SECTION_LIMIT)));
  }
  blocks.push(...detailBlocks(content));

  if (opts.reviewOnly) {
    blocks.push(section(REVIEW_REQUIRED_TEXT), {
      type: 'actions',
      elements: [{
        type: 'button', action_id: ACTION_REVIEW, text: plainText('Review in DashClaw'), url: opts.reviewOnly.url,
      }],
    });
  } else if (opts.interactive === false) {
    blocks.push(section('Slack buttons are not set up yet. Open DashClaw to answer this approval.'));
  } else if (!isAnswerableActionId(content.actionId)) {
    blocks.push(section('This approval cannot be answered from Slack. Open DashClaw to answer it.'));
  } else {
    const approve: Json = {
      type: 'button',
      action_id: ACTION_APPROVE,
      style: 'primary',
      text: plainText('Approve'),
      value: `ap:${content.actionId}`,
    };
    if (content.reversibleLabel === 'irreversible') {
      approve.confirm = {
        title: plainText('Approve this action?'),
        text: plainText('This action cannot be undone once the agent runs it.'),
        confirm: plainText('Approve'),
        deny: plainText('Cancel'),
      };
    }
    blocks.push({
      type: 'actions',
      elements: [
        approve,
        {
          type: 'button',
          action_id: ACTION_DENY,
          style: 'danger',
          text: plainText('Deny'),
          value: `dn:${content.actionId}`,
        },
      ],
    });
  }
  blocks.push(...actionIdBlocks(content.actionId));
  return blocks;
}

// ---------------------------------------------------------------------------
// Slack Web API
// ---------------------------------------------------------------------------

/** Call a Web API method. Slack answers HTTP 200 on failure, so `ok` decides. Throws on failure. */
async function callSlack(config: ChannelConfig, method: string, body: Json, timeoutMs: number): Promise<Json> {
  const res = await fetch(`${providerApiBase('slack')}/${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${setting(config, 'SLACK_BOT_TOKEN')}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await res.json().catch(() => null)) as Json | null;
  if (!data || data.ok !== true) {
    const code = typeof data?.error === 'string' && /^[a-z_]{1,64}$/.test(data.error) ? data.error : `http_${res.status}`;
    throw new Error(`Slack ${method} failed: ${code}`);
  }
  return data;
}

/** Best effort rewrite of a delivered message. Never throws. False when Slack did not take it. */
async function updateMessage(
  config: ChannelConfig,
  message: { channel: string; ts: string; text: string; blocks: unknown[] },
  timeoutMs: number,
): Promise<boolean> {
  if (!setting(config, 'SLACK_BOT_TOKEN') || !message.channel || !message.ts) return false;
  try {
    await callSlack(config, 'chat.update', message, timeoutMs);
    return true;
  } catch (err) {
    console.warn('[approval-channels] slack update failed:', describeError(err));
    // Deleted by a person: there is nothing left to rewrite.
    return /message_not_found/.test(describeError(err));
  }
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

/** Verify Slack's request signature and its timestamp over the exact raw body. */
export function verifySlackSignature(
  secret: string,
  req: { timestamp: string | null; signature: string | null; rawBody: string },
  nowMs: number = Date.now(),
): boolean {
  const { timestamp, signature, rawBody } = req;
  if (!secret || !timestamp || !signature) return false;
  if (!/^\d{1,12}$/.test(timestamp) || !SIGNATURE_RE.test(signature)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(
    `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex')}`,
  );
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function asObject(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parsePayload(rawBody: string): Json | null {
  const fields = new URLSearchParams(rawBody).getAll('payload');
  if (fields.length !== 1) return null;
  try {
    const parsed: unknown = JSON.parse(fields[0] as string);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

const emptyOk = (): ChannelHttpResponse => ({ status: 200, body: '' });
const reject = (reason: string): VerifiedCallback => ({ kind: 'reject', reason });

/** What the clicked message becomes for this outcome. Null leaves it untouched. */
function outcomeMessage(
  outcome: ResolveOutcome,
  click: { userId: string; actionId: string; message: Json },
): { text: string; blocks: unknown[] } | null {
  if (outcome.status === 'resolved') {
    const verb = outcome.decision === 'allow' ? 'Approved' : 'Denied';
    const text = `${verb} by <@${click.userId}>`;
    return { text, blocks: [section(`*${text}*`), ...detailBlocks(outcome.content), ...actionIdBlocks(click.actionId)] };
  }

  // A provider retry or a replay of a click that already landed. The message
  // already says who answered: leave it alone.
  if (outcome.status === 'duplicate') return null;

  // Not a message DashClaw sent for this request. Say so on it: whoever pressed
  // it was told something else by whoever posted it.
  const untracked = outcome.status === 'invalid_target';
  const text = untracked ? UNTRACKED_TEXT : escapeMrkdwn(outcomeText(outcome));
  if (outcome.status === 'error' || untracked) {
    // Still pending: keep the card and its buttons, and say the click did not land.
    const original = click.message.blocks;
    if (!Array.isArray(original) || original.length === 0) return null;
    const kept = original.filter((block) => asObject(block).block_id !== NOTICE_BLOCK_ID);
    return { text, blocks: [...kept, { ...section(text), block_id: NOTICE_BLOCK_ID }] };
  }
  return { text, blocks: [section(text), ...actionIdBlocks(click.actionId)] };
}

async function verifyCallback(req: CallbackRequest, config: ChannelConfig): Promise<VerifiedCallback> {
  const secret = setting(config, 'SLACK_SIGNING_SECRET');
  const approvers = listSetting(config.SLACK_APPROVER_USER_IDS);
  if (!secret) return reject('signing secret not configured');
  if (approvers.length === 0) return reject('approver list is empty');

  const signature = req.headers.get('x-slack-signature');
  const timestamp = req.headers.get('x-slack-request-timestamp');
  if (!signature || !verifySlackSignature(secret, { timestamp, signature, rawBody: req.rawBody })) {
    return reject('bad signature or stale timestamp');
  }

  const payload = parsePayload(req.rawBody);
  if (!payload) return reject('unparsable payload');
  if (payload.type !== 'block_actions') return { kind: 'ack', response: emptyOk() };

  const teamId = setting(config, 'SLACK_TEAM_ID');
  if (teamId && asObject(payload.team).id !== teamId) return reject('wrong team');

  const userId = asString(asObject(payload.user).id);
  if (!userId || !approvers.includes(userId)) return reject('user is not an approver');

  const button = asObject(Array.isArray(payload.actions) ? payload.actions[0] : null);
  const match = VALUE_RE.exec(asString(button.value));
  let decision: Decision | null = null;
  if (button.action_id === ACTION_APPROVE && match?.[1] === 'ap') decision = 'allow';
  if (button.action_id === ACTION_DENY && match?.[1] === 'dn') decision = 'deny';
  if (!decision || !match || !isAnswerableActionId(match[2])) return { kind: 'ack', response: emptyOk() };

  const actionId = match[2];
  const container = asObject(payload.container);
  const message = asObject(payload.message);
  const channel = asString(container.channel_id) || asString(asObject(payload.channel).id);
  const ts = asString(container.message_ts) || asString(message.ts);

  return {
    kind: 'decision',
    decision,
    target: { actionId, message: { id: ts, channelRef: channel } },
    actor: `slack:${userId}`,
    messageId: ts,
    replay: { nonce: signature, ttlSeconds: REPLAY_TTL_SECONDS },
    async respond(outcome, ctx) {
      try {
        const next = outcomeMessage(outcome, { userId, actionId, message });
        if (next) await updateMessage(ctx.config, { channel, ts, ...next }, RESPOND_TIMEOUT_MS);
      } catch (err) {
        console.warn('[approval-channels] slack respond failed:', describeError(err));
      }
      return emptyOk();
    },
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const slackAdapter: ChannelAdapter = {
  id: 'slack',
  label: 'Slack',
  readiness,
  approvers: (config) => listSetting(config.SLACK_APPROVER_USER_IDS),

  async send({ config, content, mayAnswer, reviewUrl }) {
    const channel = channelId(config);
    if (!setting(config, 'SLACK_BOT_TOKEN') || !channel) throw new Error('Slack is not configured');
    const data = await callSlack(config, 'chat.postMessage', {
      channel,
      text: escapeMrkdwn(`${content.title}: ${content.summary}`),
      blocks: buildSlackBlocks(content, {
        interactive: readiness(config).canReceive,
        ...(listSetting(config.SLACK_APPROVER_USER_IDS).some(mayAnswer) ? {} : { reviewOnly: { url: reviewUrl } }),
      }),
      // A URL in the goal must not pull a preview of the agent's choosing onto the card.
      unfurl_links: false,
      unfurl_media: false,
    }, SEND_TIMEOUT_MS);
    const ts = asString(data.ts);
    if (!ts) throw new Error('Slack chat.postMessage returned no ts');
    // The id Slack returns, not the configured value: chat.update needs an id, not a #name.
    return [{ messageId: ts, channelRef: asString(data.channel) || channel }];
  },

  async clear(ctx) {
    // respond() already wrote "Approved by <@user>" on the message that was
    // clicked. A reminder is a second message, and still has its buttons.
    if (ctx.resolvedVia === 'slack' && ctx.answeredMessageId === ctx.notification.message_id) return true;
    const text = escapeMrkdwn(ctx.text);
    return updateMessage(ctx.config, {
      channel: ctx.notification.channel_ref ?? '',
      ts: ctx.notification.message_id,
      text,
      blocks: [section(text), ...actionIdBlocks(ctx.actionId)],
    }, CLEAR_TIMEOUT_MS);
  },

  verifyCallback: (req, ctx) => verifyCallback(req, ctx.config),
};
