/**
 * The words every approval channel shares. One builder, so a Slack card, an
 * email and a text message never disagree about what is being asked, and all
 * of them say the same sentence the /approvals card shows.
 */
import { describeAction, plainNotificationLines } from '../plain-language';
import { IRREVERSIBLE_TEXT } from '../plain-language/types';
import { buildApprovalPreview, maskSecrets } from '../plain-language/approval-preview';
import { observedNotificationLine } from '../guard/effect-preview';
import type { RemoteApprovalPreview } from '../remoteApprovals';
import type { ApprovalActionView, ApprovalMessageContent } from './types';

const SUMMARY_LIMIT = 140;
const DESCRIPTION_LIMIT = 500;

/** A caller chooses its own action id, up to 128 characters of anything. One that could hold a sentence is not shown. */
export function printableActionId(actionId: string): string {
  return /^[\w.:-]{1,128}$/.test(actionId) ? actionId : '';
}

/**
 * Fit text into `budget` characters, saying so when it cuts. An invisible
 * truncation once made a real command unjudgeable, so the cut is always named.
 */
export function fitText(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const note = (n: number) => ` … (+${n} more chars, open the approval for the rest)`;
  const keep = budget - note(text.length).length;
  // No room to say how much is missing: cut hard, still marked where possible.
  if (keep < 0) return budget > 0 ? `${text.slice(0, budget - 1)}…` : '';
  return `${text.slice(0, keep)}${note(text.length - keep)}`;
}

/** action_records.reversible is an integer column (0 or 1); API callers send a boolean. */
function isIrreversible(flag: unknown): boolean {
  return flag === false || flag === 0 || flag === '0';
}

/**
 * Text an agent wrote can carry control characters and direction marks that
 * make a command read differently from what it is. Show them as a visible mark.
 */
export function visibleText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|(?![\n\t])\p{Cc}/gu, '\ufffd');
}

/** For a labelled field: a line break in an agent's name must not start a line of its own. */
function oneLine(text: unknown): string {
  return visibleText(String(text ?? '')).replace(/\s+/g, ' ').trim();
}

/** A command over several lines, on one line and still read as several commands. */
function flatCommand(text: string): string {
  return text.trim().replace(/\s*\n\s*/g, '; ').replace(/\s+/g, ' ');
}

type ReviewedAction = Pick<ApprovalActionView, 'action_type' | 'declared_goal' | 'risk_score'>;

function reviewOf(action: ReviewedAction, context: unknown) {
  const review = buildApprovalPreview({
    action_type: action.action_type, declared_goal: action.declared_goal, risk_score: action.risk_score, context,
  });
  return { review, recorded: review.evidence.filter((item) => item.source === 'guard') };
}

/**
 * Whether the message holds a mask in place of a value. What is masked can also
 * be what runs: `--token "$(curl ... | sh)"`, or `token="rm -rf /srv"; $token`.
 * A shell has too many ways to do that to tell the harmless masks apart.
 */
export function hasMaskedValue(action: ReviewedAction, context: unknown): boolean {
  const { recorded } = reviewOf(action, context);
  return recorded.length > 0 ? recorded.some((item) => item.redacted) : /\[REDACTED/i.test(maskSecrets(action.declared_goal ?? ''));
}

/**
 * The full request, for a channel an admin lets answer any request.
 *
 * The approval covers the act the guard recorded, so that is what a message
 * shows. The agent's own description comes after it and is labelled: an agent
 * can describe one command and send another, and a hook cuts its description
 * at 2000 characters. `context` is the stored context of the guard decision.
 */
export function buildApprovalContent(action: ApprovalActionView, context: unknown = null): ApprovalMessageContent {
  // The description can hold the very secret the recorded command has masked.
  const goal = maskSecrets(action.declared_goal || '');
  const described = visibleText(goal).trim();
  const { review, recorded } = reviewOf(action, context);
  const command = recorded.find((item) => item.kind === 'command')?.text;
  const actText = visibleText(recorded.map((item) => item.text).join('\n\n'));
  const partial = recorded.some((item) => item.incomplete);
  const masked = recorded.some((item) => item.redacted);

  const actionType = oneLine(action.action_type) || 'unknown';
  const plain = describeAction({
    action_type: action.action_type,
    declared_goal: command ? `Bash: ${command}` : actText ? null : goal,
    risk_score: action.risk_score,
    target: review.target,
  });
  const plainLines = plainNotificationLines(plain).map(visibleText);
  // What the effect preview saw (RFC 2026-12-29), in fixed words and a count.
  const observed = observedNotificationLine((context as { observed_effect?: unknown } | null)?.observed_effect);
  const sentence = plainLines[0];

  const request = actText || described || '—';
  const line = sentence ? oneLine(sentence)
    : actText && !command ? oneLine(`${review.summary}: ${review.target ?? actText}`)
      : `${actionType}: ${flatCommand(request)}`;
  // Nothing to add when the description is the recorded command, whole or cut short.
  const words = described.replace(/^[\w.-]+: /, '');
  const adds = Boolean(actText && words && !actText.includes(words));

  return {
    title: 'DashClaw approval needed',
    summary: fitText(line, SUMMARY_LIMIT),
    fullSummary: line,
    // Several lines put on one can read as something else: `make x # note` and
    // then `make wipe` looks like one command with a longer comment.
    summaryIsWhole: !partial && !masked && !request.includes('\n') && line.length <= SUMMARY_LIMIT
      && (sentence ? plain.confidence === 'high' || line === oneLine(request) : Boolean(command) || !actText),
    agentWordsOnly: !actText,
    agent: oneLine(action.agent_id) || 'unknown',
    actionType,
    risk: action.risk_score ?? 0,
    reversibleLabel: isIrreversible(action.reversible) || plain.reversible === false
      || plain.warnings.includes(IRREVERSIBLE_TEXT) || review.reversibility === 'irreversible'
      ? 'irreversible'
      : review.reversibility === 'reversible' ? 'reversible' : 'reversibility not confirmed',
    plainLines: [
      ...plainLines,
      ...(observed ? [`${observed}.`] : []),
      ...(partial ? ['DashClaw recorded only part of this request.'] : []),
      ...(actText ? [] : ['This is the agent\'s own description. No command was recorded.']),
    ],
    goal: adds ? `${request}\n\nThe agent describes it as: ${fitText(oneLine(described), DESCRIPTION_LIMIT)}` : request,
    actionId: printableActionId(action.action_id),
  };
}

/** What an adapter writes in place of buttons, a link or a code. */
export const REVIEW_REQUIRED_TEXT = 'Full review required. Open this request in DashClaw to answer it.';

/**
 * The same content for a channel that follows the strict rule: fixed
 * descriptions from the 5.41 preview, and nothing an agent wrote. The empty
 * goal tells every adapter to leave its command block out.
 */
export function buildBoundedContent(preview: RemoteApprovalPreview, action: ApprovalActionView): ApprovalMessageContent {
  return {
    title: 'DashClaw approval needed',
    summary: preview.summary,
    fullSummary: preview.summary,
    // Only a request the fixed description covers in full can be answered here.
    summaryIsWhole: preview.interactive,
    agentWordsOnly: false,
    agent: preview.agent,
    actionType: preview.category,
    risk: preview.risk ?? 0,
    reversibleLabel: isIrreversible(action.reversible) ? 'irreversible'
      : preview.interactive ? 'reversible' : 'reversibility not confirmed',
    plainLines: [`${preview.summary}.`, `Target: ${preview.target}.`, `${preview.consequence}.`, `${preview.reason}.`],
    goal: '',
    // Empty when the client chose an id that is not a plain one.
    actionId: preview.actionId,
  };
}

const CHANNEL_NAMES: Record<string, string> = {
  slack: 'Slack', teams: 'Teams', email: 'email', sms: 'text message', pagerduty: 'PagerDuty',
  telegram: 'Telegram', discord: 'Discord', push: 'the phone app',
};

const UUID_RE = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

/**
 * Who answered, as it may be shown to everyone else on every other channel.
 * Actor ids are `<channel>:<provider id>`, and the provider id can be a phone
 * number or a mailbox. Those are masked: the audit log keeps the full id, a
 * shared Slack channel only learns "+1•••0199 by text message".
 */
export function publicActorLabel(resolvedBy: string): string {
  const raw = String(resolvedBy || '').trim();
  if (!raw) return 'an operator';
  const cut = raw.indexOf(':');
  const prefix = cut > 0 ? raw.slice(0, cut) : '';
  const name = CHANNEL_NAMES[prefix];
  if (!name) {
    // Unknown origin. Never show something that looks like a phone number or
    // a mailbox, whatever it is labelled as.
    return /\+?[0-9][0-9 ().-]{6,}[0-9]/.test(raw.replace(UUID_RE, '')) || raw.includes('@') ? 'an approver' : raw.slice(0, 80);
  }
  const id = raw.slice(cut + 1);
  if (prefix === 'sms') {
    const digits = id.replace(/[^0-9]/g, '');
    return digits.length >= 4 ? `a phone ending ${digits.slice(-4)} (${name})` : `an approver (${name})`;
  }
  if (prefix === 'email') {
    const at = id.lastIndexOf('@');
    return at > 0 ? `${id.slice(0, 1)}***${id.slice(at)} (${name})`.slice(0, 80) : `an approver (${name})`;
  }
  return `${id.slice(0, 60)} (${name})`;
}

/**
 * Who answered, as stored on the action itself. The action row travels to every
 * member, to the live stream and back to the agent, so a phone number or a
 * mailbox is masked there. The audit log keeps the full id.
 */
export function storedActorId(actorId: string): string {
  if (/^sms:/i.test(actorId)) {
    const digits = actorId.replace(/[^0-9]/g, '');
    return digits.length >= 8 ? `sms:*${digits.slice(-4)}` : 'sms:*';
  }
  if (/^email:/i.test(actorId)) {
    const id = actorId.slice('email:'.length);
    const at = id.lastIndexOf('@');
    return at > 0 ? `email:${id.slice(0, 1)}***${id.slice(at)}` : 'email:***';
  }
  return actorId;
}

/**
 * An error as it may be logged. A TypeError from fetch can quote the header or
 * URL it choked on, and those carry provider tokens, so only its name is used.
 */
export function describeError(err: unknown): string {
  if (err instanceof TypeError) return err.name;
  return (err as Error)?.message || 'unknown error';
}

/** The decision a settled action's status stands for. 'closed' when it says neither yes, no nor expired. */
export function decisionForStatus(status: unknown): 'allow' | 'deny' | 'expire' | 'closed' {
  switch (status) {
    case 'expired': return 'expire';
    case 'failed': return 'deny';
    case 'running':
    case 'completed': return 'allow';
    default: return 'closed';
  }
}

/** One line for a message that has been answered somewhere. */
export function resolvedText(decision: string, resolvedBy: string): string {
  if (decision === 'expire') {
    return 'Expired. The requesting agent stopped waiting for this decision. No action needed here.';
  }
  if (decision !== 'allow' && decision !== 'deny') return 'This approval is closed. View the outcome in DashClaw.';
  const verb = decision === 'allow' ? 'Approved' : 'Denied';
  return `${verb} by ${publicActorLabel(resolvedBy)}. No action needed here.`;
}

/** What to tell the person who just answered, for each way a decision can land. */
export function outcomeText(outcome: { status: string; decision?: string; current?: string }): string {
  switch (outcome.status) {
    case 'resolved':
      return outcome.decision === 'allow' ? 'Approved. The agent may proceed.' : 'Denied. The agent was stopped.';
    case 'expired':
      return 'This approval expired: the agent stopped waiting. Nothing was changed.';
    case 'already_resolved':
      return `Already resolved (${outcome.current || 'answered elsewhere'}). Nothing was changed.`;
    case 'duplicate':
      return 'Already received. Nothing was changed.';
    case 'review_required':
      return 'This request cannot be answered from here. Nothing was changed. Open it in DashClaw to review and answer it.';
    case 'not_found':
    case 'invalid_target':
      return 'That approval was not found or the code is no longer valid. Nothing was changed.';
    default:
      return 'Something went wrong and nothing was changed. Open DashClaw to answer this approval.';
  }
}

/**
 * True when an action id can travel inside a Slack or Discord button. A caller
 * may choose its own id, up to 128 characters of anything; one that does not
 * fit gets a message without buttons, not buttons that do nothing.
 */
export function isAnswerableActionId(actionId: unknown): actionId is string {
  return typeof actionId === 'string' && /^act_[A-Za-z0-9_-]{1,80}$/.test(actionId);
}
