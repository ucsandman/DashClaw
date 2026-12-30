/**
 * SMS approvals through Twilio.
 *
 * Out: one text per approver number, carrying a short reply code and a signed
 * link. Back: the person texts "YES K7FMQ3" or "NO K7FMQ3" and Twilio posts it to
 * /api/approval-channels/sms. Twilio's signature proves the post, the approver
 * list proves the sender, and the code (bound to that sender's number) says
 * which approval is meant.
 */
import crypto from 'node:crypto';
import { getReplyCodeForRecipient } from '../repositories/approval-channel-tokens.repository';
import { listSetting } from './config';
import { providerApiBase } from './endpoints';
import { describeError, outcomeText } from './message';
import { parseReplyCommand } from './tokens';
import type {
  ApprovalMessageContent,
  CallbackContext,
  CallbackRequest,
  ChannelAdapter,
  ChannelConfig,
  ChannelHttpResponse,
  ChannelReadiness,
  ClearContext,
  MintedLink,
  SendContext,
  SentMessage,
  VerifiedCallback,
} from './types';

const SEND_TIMEOUT_MS = 4000;
/**
 * Twilio signatures carry no timestamp, so a captured text never goes stale on
 * its own, and a reply code can in principle come up again once its approval is
 * long gone. A message sid is therefore remembered for ten years: no text is ever
 * accepted twice.
 */
const REPLAY_TTL_SECONDS = 10 * 365 * 86_400;

/** Target size of a request text. */
const MAX_BODY_CHARS = 300;
/** What is being approved always gets this much room, even when a very long host name breaks the target. */
const MIN_SUMMARY_CHARS = 60;
const MAX_AGENT_CHARS = 24;

const MESSAGE_SID_RE = /^(SM|MM)[0-9a-fA-F]{32}$/;
const MORE_NOTE = ' (see link for the rest)';
const HELP_TEXT = 'Reply YES and the code from the request to approve, or NO and the code to deny.';

/** E.164 form of a phone number written with spaces, dashes, dots or parentheses. Null when it is not one. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : null;
}

/**
 * The approver numbers. listSetting() also splits on spaces, which would break
 * "+1 (555) 123-4567" apart, so spaces inside a number are removed first. A
 * space followed by "+" still separates two numbers.
 */
function approverNumbers(config: ChannelConfig): string[] {
  const joined = (config.SMS_APPROVER_NUMBERS ?? '').replace(/[^\S\r\n]+(?!\+)/g, '');
  const numbers = listSetting(joined).map(normalizePhone).filter((n): n is string => n !== null);
  return [...new Set(numbers)];
}

interface TwilioSettings {
  accountSid: string;
  authToken: string;
  sender: string;
  approvers: string[];
}

function readSettings(config: ChannelConfig): { settings: TwilioSettings | null; missing: string[] } {
  const accountSid = config.TWILIO_ACCOUNT_SID?.trim() ?? '';
  const authToken = config.TWILIO_AUTH_TOKEN?.trim() ?? '';
  const sender = normalizePhone(config.TWILIO_PHONE_NUMBER);
  const approvers = approverNumbers(config);
  const missing: string[] = [];
  if (!accountSid) missing.push('TWILIO_ACCOUNT_SID');
  if (!authToken) missing.push('TWILIO_AUTH_TOKEN');
  if (!sender) missing.push('TWILIO_PHONE_NUMBER');
  if (approvers.length === 0) missing.push('SMS_APPROVER_NUMBERS');
  if (missing.length > 0 || !sender) return { settings: null, missing };
  return { settings: { accountSid, authToken, sender, approvers }, missing };
}

function readiness(config: ChannelConfig): ChannelReadiness {
  const { settings, missing } = readSettings(config);
  return { canSend: settings !== null, canReceive: settings !== null, missing };
}

// ---------------------------------------------------------------------------
// Outbound
// ---------------------------------------------------------------------------

/**
 * One line of text in the plain SMS alphabet where possible. A single curly
 * quote or long dash switches the whole message to an encoding that fits less
 * than half as much per segment. Invisible formatting characters are dropped.
 */
function smsText(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
}

/** The request text. The code and the link are never cut; only the summary gives way. */
export function buildSmsBody(
  content: ApprovalMessageContent,
  link: Pick<MintedLink, 'url' | 'replyCode'>,
): string {
  const name = smsText(content.agent) || 'unknown';
  const agent = name.length > MAX_AGENT_CHARS ? `${name.slice(0, MAX_AGENT_CHARS - 3)}...` : name;
  const undo = content.reversibleLabel === 'irreversible' ? ', cannot be undone' : '';
  // The reader has to know when nothing but the agent's word stands behind this.
  const unrecorded = content.agentWordsOnly ? ', its own words' : '';
  const head = !content.goal ? 'DashClaw approval: ' : `DashClaw: ${agent} ${unrecorded ? 'says' : 'wants to'}: `;
  const tail = ` (risk ${content.risk}${undo}${unrecorded}). Reply YES ${link.replyCode} to approve or NO ${link.replyCode} to deny. ${link.url}`;
  const budget = Math.max(MIN_SUMMARY_CHARS, MAX_BODY_CHARS - head.length - tail.length);

  let summary = smsText(content.summary);
  if (summary.length > budget) {
    // Cut from the full sentence, not from the shared summary (which may be cut
    // already), so the count is right. The note is shorter than fitText()'s,
    // which would use up most of the room a text message has.
    const full = smsText(content.fullSummary);
    const note = (n: number) => `... (+${n} more chars, see link)`;
    const keep = Math.max(0, budget - note(full.length).length);
    summary = full.length > budget ? `${full.slice(0, keep)}${note(full.length - keep)}` : full;
  } else if (!content.summaryIsWhole && content.goal) {
    // The words give way to the note, not the other way round.
    const room = budget - MORE_NOTE.length;
    summary = `${summary.length > room ? `${summary.slice(0, Math.max(0, room - 3))}...` : summary}${MORE_NOTE}`;
  }
  return `${head}${summary}${tail}`;
}

/** For a request that is not answered by text: no code, and a link to the sign in protected page. */
export function buildSmsReviewBody(content: ApprovalMessageContent, reviewUrl: string): string {
  return `DashClaw: approval needed. ${smsText(content.summary)} (risk ${content.risk}). `
    + `Open DashClaw to review and answer: ${reviewUrl}`;
}

async function sendText(settings: TwilioSettings, to: string, body: string): Promise<string> {
  const account = encodeURIComponent(settings.accountSid);
  const auth = Buffer.from(`${settings.accountSid}:${settings.authToken}`).toString('base64');
  const res = await fetch(`${providerApiBase('twilio')}/2010-04-01/Accounts/${account}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: settings.sender, Body: body }).toString(),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null) as { sid?: unknown; code?: unknown } | null;
  if (!res.ok) {
    // Twilio's numeric error code is safe to log. Its message text can contain the phone number.
    const code = typeof data?.code === 'number' ? ` (Twilio error ${data.code})` : '';
    throw new Error(`Twilio answered ${res.status}${code}`);
  }
  if (typeof data?.sid !== 'string' || !data.sid) throw new Error('Twilio answered without a message sid');
  return data.sid;
}

async function send(ctx: SendContext): Promise<SentMessage[]> {
  const { settings } = readSettings(ctx.config);
  if (!settings) return [];
  const results = await Promise.allSettled(settings.approvers.map(async (number): Promise<SentMessage> => {
    if (!ctx.mayAnswer(number)) {
      return { messageId: await sendText(settings, number, buildSmsReviewBody(ctx.content, ctx.reviewUrl)), channelRef: number };
    }
    const link = await ctx.mintLink({ recipient: number, withReplyCode: true });
    if (!link.replyCode) throw new Error('no reply code was minted');
    return { messageId: await sendText(settings, number, buildSmsBody(ctx.content, link)), channelRef: number };
  }));

  const sent = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failures = results.flatMap((r) => (r.status === 'rejected' ? [describeError(r.reason)] : []));
  if (sent.length === 0 && failures.length > 0) throw new Error(failures[0]);
  // Keep what was delivered, so those messages are still recorded and cleared.
  if (failures.length > 0) {
    console.warn(`[approval-channels] sms: ${failures.length} of ${results.length} texts failed: ${failures[0]}`);
  }
  return sent;
}

/** Recently cleared message sids. A text cannot be edited, so a repeated clear must not text again. */
const cleared = new Set<string>();
const MAX_CLEARED = 1000;

async function clear(ctx: ClearContext): Promise<boolean> {
  const sid = ctx.notification.message_id;
  try {
    const to = normalizePhone(ctx.notification.channel_ref);
    const { settings } = readSettings(ctx.config);
    if (!to || !settings) return true;
    if (ctx.resolvedBy === `sms:${to}`) return true; // answered inline already
    if (cleared.has(sid)) return true;
    if (cleared.size >= MAX_CLEARED) cleared.clear();
    cleared.add(sid);
    // A phone can hold several waiting requests, so the text names the one that
    // is settled. The code is already dead: it only identifies here.
    const code = await getReplyCodeForRecipient(ctx.sql, {
      orgId: ctx.orgId, actionId: ctx.actionId, channel: 'sms', recipient: to,
    }).catch(() => null);
    await sendText(settings, to, smsText(`DashClaw: ${code ? `Request ${code}: ` : ''}${ctx.text}`));
    return true;
  } catch (err) {
    cleared.delete(sid);
    console.warn('[approval-channels] sms clear failed:', describeError(err));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

/** Fields the way Twilio signs them: names sorted, and under one name each distinct value once, sorted. */
function sortedFields(params: URLSearchParams): [string, string][] {
  return [...new Set(params.keys())].sort()
    .flatMap((name) => [...new Set(params.getAll(name))].sort().map((value): [string, string] => [name, value]));
}

/** X-Twilio-Signature for a form post: base64(HMAC-SHA1(token, url + name1 + value1 + ...)). */
export function computeTwilioSignature(authToken: string, url: string, params: URLSearchParams): string {
  const signed = url + sortedFields(params).map(([name, value]) => name + value).join('');
  return crypto.createHmac('sha1', authToken).update(signed, 'utf8').digest('base64');
}

function signatureMatches(presented: string | null, expected: string): boolean {
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Twilio signs field names and values run together with nothing between them,
 * so one signature fits every way of cutting the same characters into fields.
 * A stranger could text "YES K7FMFrom+1555...", and a captured signature for
 * that text would also verify with the text cut into Body "YES K7FMQ3" plus a
 * From of their choosing. Only one reading is accepted: "Body" and the sender
 * field "From" each start in exactly one place, and From comes straight after
 * Body, as it does in every SMS Twilio posts.
 */
function hasOneReading(params: URLSearchParams): boolean {
  const fields = sortedFields(params);
  const signed = fields.map(([name, value]) => name + value).join('');
  const bodyIndex = fields.findIndex(([name]) => name === 'Body');
  return bodyIndex >= 0
    && fields[bodyIndex + 1]?.[0] === 'From'
    && signed.split('Body').length === 2
    && (signed.match(/From(?!City|Country|State|Zip)/g) ?? []).length === 1;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** TwiML answer. With no text the person is not messaged at all. */
function twiml(text?: string): ChannelHttpResponse {
  const inner = text ? `<Response><Message>${escapeXml(text)}</Message></Response>` : '<Response/>';
  return {
    status: 200,
    headers: { 'Content-Type': 'text/xml' },
    body: `<?xml version="1.0" encoding="UTF-8"?>${inner}`,
  };
}

const CODE_REQUIRED_TEXT = 'Reply with the code from the request, for example YES K7FMQ3 or NO K7FMQ3.';

const reject = (reason: string): VerifiedCallback => ({ kind: 'reject', reason });
const ack = (text?: string): VerifiedCallback => ({ kind: 'ack', response: twiml(text) });

async function verifyCallback(req: CallbackRequest, ctx: CallbackContext): Promise<VerifiedCallback> {
  const { settings } = readSettings(ctx.config);
  if (!settings) return reject('sms is not fully configured');

  const params = new URLSearchParams(req.rawBody);
  // Twilio signs the URL and every "name value" pair run together with no
  // separators, so a field named "?org" with value "=org_a" signs exactly
  // like that query string on the URL. Real Twilio field names are plain
  // words: anything else is an attempt to move bytes across that boundary.
  for (const name of params.keys()) {
    if (!/^[A-Za-z0-9_]+$/.test(name)) return reject('unexpected parameter name');
  }
  // A plain name can still carry bytes across: with "?org=org_a1" on the URL,
  // dropping the "1" and adding an empty field named "1" signs the same and
  // lands in org_a. Whatever is moved has to become the start of the first
  // field in sort order, and Twilio's first field is always AccountSid, so
  // pinning that closes the boundary in both directions.
  if (sortedFields(params)[0]?.[0] !== 'AccountSid') return reject('unexpected leading parameter');
  const expected = computeTwilioSignature(settings.authToken, req.url, params);
  if (!signatureMatches(req.headers.get('x-twilio-signature'), expected)) return reject('bad signature');

  for (const name of ['AccountSid', 'To', 'From', 'MessageSid', 'Body']) {
    if (params.getAll(name).length !== 1) return reject(`${name} must appear exactly once`);
  }
  if (params.get('AccountSid') !== settings.accountSid) return reject('wrong account');
  if (normalizePhone(params.get('To')) !== settings.sender) return reject('wrong destination number');
  const from = normalizePhone(params.get('From'));
  if (!from || !settings.approvers.includes(from)) return reject('sender is not an approver');
  const messageSid = params.get('MessageSid') as string;
  if (!MESSAGE_SID_RE.test(messageSid)) return reject('bad message sid');

  // Twilio already answered a carrier keyword such as STOP or HELP itself.
  if (params.has('OptOutType')) return ack();

  const command = parseReplyCommand(params.get('Body'));
  if (!command) return ack(HELP_TEXT);
  if (!hasOneReading(params)) return reject('ambiguous field boundaries');

  // The code is required. A sender number can be spoofed, and a bare "YES"
  // would answer whatever happens to be waiting; the code is the proof that
  // this person received THIS request on their own phone.
  const code = command.code;
  if (!code) return ack(CODE_REQUIRED_TEXT);

  return {
    kind: 'decision',
    decision: command.decision,
    target: { replyCode: code, recipient: from },
    actor: `sms:${from}`,
    replay: { nonce: messageSid, ttlSeconds: REPLAY_TTL_SECONDS },
    // A provider retry must not text the person twice.
    respond: async (outcome) => twiml(outcome.status === 'duplicate' ? undefined : outcomeText(outcome)),
  };
}

export const smsAdapter: ChannelAdapter = {
  id: 'sms',
  label: 'SMS',
  readiness,
  approvers: (config) => [...approverNumbers(config)],
  acceptsRecipient(config, recipient) {
    const number = normalizePhone(recipient ?? undefined);
    return Boolean(number) && approverNumbers(config).includes(number as string);
  },
  send,
  clear,
  verifyCallback,
};
