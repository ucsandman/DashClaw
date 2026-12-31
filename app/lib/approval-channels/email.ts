/**
 * Email approval channel (Resend or SendGrid).
 *
 * Each approver gets their own message with their own signed, single-use
 * links. Email is outbound only: there is no provider callback to verify. The
 * buttons open /approve in link mode, and the answer comes back through the
 * shared link pipeline (link.ts). A sent email cannot be rewritten, so there is
 * no clear(): the links die when the approval is answered anywhere.
 */
import { listSetting } from './config';
import { providerApiBase } from './endpoints';
import { fitText, isAnswerableActionId, REVIEW_REQUIRED_TEXT, visibleText } from './message';
import { linkTokensAvailable } from './tokens';
import type {
  ApprovalMessageContent,
  ChannelAdapter,
  ChannelConfig,
  SendContext,
  SentMessage,
} from './types';

const FETCH_TIMEOUT_MS = 4000;
const SUBJECT_LIMIT = 150;
const GOAL_LIMIT = 4000;
const LINK_NOTE = 'Opening a link does not decide anything. You confirm on the page that opens. '
  + 'The link works once and stops working as soon as this request is answered anywhere.';

const ADDRESS_RE = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

function isAddress(value: string): boolean {
  return value.length <= 254 && ADDRESS_RE.test(value);
}

/** Valid approver addresses, without repeats. */
function recipients(config: ChannelConfig): string[] {
  const seen = new Map<string, string>();
  for (const address of listSetting(config.APPROVAL_EMAIL_TO).filter(isAddress)) {
    const key = address.toLowerCase();
    if (!seen.has(key)) seen.set(key, address);
  }
  return [...seen.values()];
}

interface Sender {
  /** As configured: "a@b.co" or "Name <a@b.co>". */
  raw: string;
  email: string;
  name: string | null;
}

function parseSender(value: string | undefined): Sender | null {
  const raw = value?.trim();
  if (!raw) return null;
  const named = /^([^<>\r\n]*)<([^<>\s]+)>$/.exec(raw);
  const email = named ? (named[2] as string) : raw;
  if (!isAddress(email)) return null;
  const name = named ? (named[1] as string).trim().replace(/^"(.*)"$/, '$1') : '';
  return { raw, email, name: name || null };
}

interface Provider {
  api: 'resend' | 'sendgrid';
  key: string;
}

function provider(config: ChannelConfig): Provider | null {
  const resend = config.RESEND_API_KEY?.trim();
  if (resend) return { api: 'resend', key: resend };
  const sendgrid = config.SENDGRID_API_KEY?.trim();
  return sendgrid ? { api: 'sendgrid', key: sendgrid } : null;
}

function sender(config: ChannelConfig, api: Provider['api'] | undefined): Sender | null {
  return parseSender(config.APPROVAL_EMAIL_FROM)
    ?? parseSender(config.ALERT_FROM_EMAIL)
    ?? (api === 'sendgrid' ? parseSender(config.SENDGRID_FROM_EMAIL) : null);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function facts(content: ApprovalMessageContent): Array<[string, string]> {
  return [
    ['Agent', visibleText(content.agent)],
    ['Action', visibleText(content.actionType)],
    ['Risk', `${content.risk} (${content.reversibleLabel})`],
  ];
}

/** Where the message leads: two signed links, or the review page for a request that is not answered by email. */
type MailTargets = { allowUrl: string; denyUrl: string } | { reviewUrl: string };

function renderHtml(content: ApprovalMessageContent, targets: MailTargets): string {
  // Literal colors: email clients do not support CSS variables. Every text color sits on its own explicit background.
  const ink = '#18181b';
  const muted = '#52525b';
  const paper = '#ffffff';
  const panel = '#f4f4f5';
  const allow = '#15803d';
  const deny = '#b91c1c';
  const review = '#27272a';

  const lines = content.plainLines
    .map((line, i) => `<p style="margin:0 0 8px;font-size:${i === 0 ? 17 : 15}px;line-height:1.45;color:${ink};">${escapeHtml(visibleText(line))}</p>`)
    .join('');
  const rows = facts(content)
    .map(([label, value]) => `<tr>
          <td style="padding:4px 16px 4px 0;font-size:14px;color:${muted};vertical-align:top;">${label}</td>
          <td style="padding:4px 0;font-size:14px;color:${ink};word-break:break-word;">${escapeHtml(value)}</td>
        </tr>`)
    .join('');
  const buttons = 'reviewUrl' in targets
    ? [{ label: 'Review in DashClaw', url: targets.reviewUrl, color: review }]
    : [{ label: 'Approve', url: targets.allowUrl, color: allow }, { label: 'Deny', url: targets.denyUrl, color: deny }];
  const button = ({ label, url, color }: { label: string; url: string; color: string }) => `<td width="${100 / buttons.length}%" style="padding:4px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="${color}" style="background:${color};border-radius:8px;">
            <a href="${escapeHtml(url)}" rel="noreferrer" style="display:block;padding:16px 12px;font-size:16px;font-weight:600;color:${paper};text-decoration:none;">${label}</a>
          </td></tr></table>
        </td>`;

  const goal = content.goal
    ? `<pre style="margin:0 0 20px;padding:12px;background:${panel};color:${ink};border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word;">${escapeHtml(fitText(visibleText(content.goal), GOAL_LIMIT))}</pre>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:16px;background:${panel};">
  <div style="font-family:Inter,system-ui,sans-serif;max-width:600px;margin:0 auto;background:${paper};color:${ink};padding:24px;border-radius:8px;">
      <h1 style="margin:0 0 16px;font-size:20px;color:${ink};">${escapeHtml(content.title)}</h1>
      ${lines}
      <table cellpadding="0" cellspacing="0" style="margin:12px 0;border-collapse:collapse;">
        ${rows}
      </table>
      ${goal}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        ${buttons.map(button).join('\n        ')}
      </tr></table>
      <p style="margin:16px 0 8px;font-size:13px;line-height:1.5;color:${muted};">${'reviewUrl' in targets ? REVIEW_REQUIRED_TEXT : LINK_NOTE}</p>
      ${content.actionId ? `<p style="margin:0;font-size:12px;color:${muted};">Action ${escapeHtml(visibleText(content.actionId))}</p>` : ''}
  </div>
</body>
</html>`;
}

function renderText(content: ApprovalMessageContent, targets: MailTargets): string {
  // Agent-written text is flattened or quoted with "> ", so it can never pass for the Approve and Deny lines below it.
  const oneLine = (text: string) => visibleText(text).replace(/\s+/g, ' ').trim();
  const goal = fitText(visibleText(content.goal), GOAL_LIMIT).split('\n').map((line) => `> ${line}`).join('\n');
  return [
    content.title,
    ...(content.plainLines.length > 0 ? [content.plainLines.map(oneLine).join('\n')] : []),
    facts(content).map(([label, value]) => `${label}: ${oneLine(value)}`).join('\n'),
    ...(content.goal ? [goal] : []),
    ...('reviewUrl' in targets
      ? [REVIEW_REQUIRED_TEXT, `Review: ${targets.reviewUrl}`]
      : [`Approve: ${targets.allowUrl}\nDeny: ${targets.denyUrl}`, LINK_NOTE]),
    ...(content.actionId ? [`Action ${oneLine(content.actionId)}`] : []),
  ].join('\n\n');
}

function subjectLine(content: ApprovalMessageContent, reminder: boolean): string {
  const subject = `${reminder ? 'Reminder, approval needed' : 'Approval needed'}: ${visibleText(content.summary).replace(/\s+/g, ' ').trim()}`;
  return subject.length <= SUBJECT_LIMIT ? subject : `${subject.slice(0, SUBJECT_LIMIT - 1)}…`;
}

interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  actionId: string;
}

/** Hand one message to the provider. Returns its message id when it gave one. */
async function deliver(via: Provider, from: Sender, mail: Mail): Promise<string | null> {
  const [path, body] = via.api === 'resend'
    ? ['/emails', {
        from: from.raw,
        to: [mail.to],
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        // A caller may choose its own action id. Only a plain one goes in a mail header.
        ...(isAnswerableActionId(mail.actionId) ? { headers: { 'X-Entity-Ref-ID': mail.actionId } } : {}),
      }]
    : ['/v3/mail/send', {
        personalizations: [{ to: [{ email: mail.to }] }],
        from: from.name ? { email: from.email, name: from.name } : { email: from.email },
        subject: mail.subject,
        content: [
          { type: 'text/plain', value: mail.text },
          { type: 'text/html', value: mail.html },
        ],
        // Click tracking would rewrite the signed links through a third party.
        tracking_settings: { click_tracking: { enable: false, enable_text: false } },
      }];

  let res: Response;
  try {
    res = await fetch(`${providerApiBase(via.api)}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${via.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    // Only the error name: fetch can quote a malformed Authorization header in its message.
    throw new Error(`${via.api} request failed (${(err as Error)?.name || 'error'})`);
  }
  if (!res.ok) throw new Error(`${via.api} returned ${res.status}`);
  if (via.api === 'sendgrid') return res.headers.get('x-message-id');
  // The mail was accepted. An unreadable body must not turn that into a failure.
  const json = await res.json().catch(() => null) as { id?: unknown } | null;
  return typeof json?.id === 'string' && json.id ? json.id : null;
}

async function send(ctx: SendContext): Promise<SentMessage[]> {
  const { config, content } = ctx;
  const via = provider(config);
  const from = sender(config, via?.api);
  const to = recipients(config);
  if (!via || !from || to.length === 0) throw new Error('email channel is not configured');

  const subject = subjectLine(content, ctx.reminder);
  const results = await Promise.allSettled(to.map(async (address, index): Promise<SentMessage> => {
    let targets: MailTargets = { reviewUrl: ctx.reviewUrl };
    if (ctx.mayAnswer(address)) {
      const { url } = await ctx.mintLink({ recipient: address });
      // In front of the token, which is everything after the #.
      targets = { allowUrl: url.replace('#', '&d=allow#'), denyUrl: url.replace('#', '&d=deny#') };
    }
    const id = await deliver(via, from, {
      to: address,
      subject,
      html: renderHtml(content, targets),
      text: renderText(content, targets),
      actionId: content.actionId,
    });
    return { messageId: id || `email-${content.actionId}-${index}`, channelRef: address };
  }));

  const sent = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failed = results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as Error)?.message || 'error'] : []));
  if (sent.length === 0) throw new Error(`no email was accepted: ${failed[0]}`);
  if (failed.length > 0) {
    console.warn(`[approval-channels] email: ${failed.length} of ${to.length} recipients failed: ${failed[0]}`);
  }
  return sent;
}

export const emailAdapter: ChannelAdapter = {
  id: 'email',
  label: 'Email',
  approvers: (config) => recipients(config),
  acceptsRecipient(config, recipient) {
    if (!recipient) return false;
    const wanted = recipient.toLowerCase();
    return recipients(config).some((address) => address.toLowerCase() === wanted);
  },
  readiness(config) {
    const via = provider(config);
    const missing: string[] = [];
    if (!via) missing.push('RESEND_API_KEY');
    if (recipients(config).length === 0) missing.push('APPROVAL_EMAIL_TO');
    if (!sender(config, via?.api)) missing.push('APPROVAL_EMAIL_FROM');
    const canSend = missing.length === 0;
    const links = linkTokensAvailable();
    if (!links) missing.push('NEXTAUTH_SECRET');
    return { canSend, canReceive: canSend && links, missing };
  },
  send,
};
