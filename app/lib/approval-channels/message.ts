/**
 * The words every approval channel shares. One builder, so a Slack card, an
 * email and a text message never disagree about what is being asked, and all
 * of them say the same sentence the /approvals card shows.
 */
import { describeAction, plainNotificationLines } from '../plain-language';
import type { RemoteApprovalPreview } from '../remoteApprovals';
import type { ApprovalActionView, ApprovalMessageContent } from './types';

const SUMMARY_LIMIT = 140;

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

export function buildApprovalContent(action: ApprovalActionView): ApprovalMessageContent {
  const goal = action.declared_goal || '—';
  const actionType = action.action_type || 'unknown';
  const plain = describeAction({
    action_type: action.action_type,
    declared_goal: action.declared_goal,
    risk_score: action.risk_score,
  });
  const plainLines = plainNotificationLines(plain);
  const summarySource = plainLines.length > 0 ? (plainLines[0] as string) : `${actionType}: ${goal}`;
  return {
    title: 'DashClaw approval needed',
    summary: fitText(summarySource.replace(/\s+/g, ' ').trim(), SUMMARY_LIMIT),
    agent: action.agent_id || 'unknown',
    actionType,
    risk: action.risk_score ?? 0,
    reversibleLabel: isIrreversible(action.reversible) ? 'irreversible' : 'reversible',
    plainLines,
    goal,
    actionId: action.action_id,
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
