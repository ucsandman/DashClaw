// What the shareable replay page says about a decision and how it ended. Pure
// and free of imports, so every state is tested without a page. A replay is
// shown to other people, so it claims only what the record holds: a missing
// check is never shown as "allow", and only a failed action reads as failed.

export type ReplayTone = 'success' | 'warning' | 'error' | 'info' | 'neutral';

export interface ReplayWording {
  /** The check's result in capitals, or that none was recorded. */
  decision: string;
  decisionTone: ReplayTone;
  result: string;
  resultTone: ReplayTone;
  /** Shown when the action recorded no output. */
  summary: string;
}

const DECISION_TONES: Record<string, ReplayTone> = {
  allow: 'success',
  allow_contained: 'info',
  warn: 'warning',
  require_approval: 'warning',
  block: 'error',
};

type Result = Pick<ReplayWording, 'result' | 'resultTone' | 'summary'>;

const say = (result: string, resultTone: ReplayTone, summary: string): Result => ({ result, resultTone, summary });

function resultFor(status: string, decision: string | null, outcome: string): Result {
  if (status === 'unknown' || (outcome === 'lost_confirmation' && (status === 'completed' || status === 'running'))) {
    return say('Outcome unconfirmed', 'neutral', 'Nobody reported how this action ended.');
  }
  switch (status) {
    case 'completed':
      if (outcome === 'failed') return say('Action failed', 'error', 'The action ran and reported a failure.');
      if (outcome === 'partial') return say('Partly completed', 'warning', 'The action completed in part.');
      return say('Action completed', 'success', 'The action completed. No output was recorded.');
    case 'failed':
      // A denied approval is stored as failed too, and then nothing ran.
      return decision === 'require_approval' && outcome !== 'failed'
        ? say('Denied or failed', 'error', 'The approval was denied, or the action failed after it.')
        : say('Action failed', 'error', 'The action failed. No output was recorded.');
    case 'blocked':
      return say('Action blocked', 'error', 'DashClaw blocked this action, so it did not run.');
    case 'pending_approval':
      return say('Waiting for approval', 'warning', 'The action is paused until a person approves or denies it.');
    case 'expired':
      return say('Approval expired', 'neutral', 'Nobody approved this action in time, so it did not run.');
    case 'cancelled':
      return say('Action cancelled', 'neutral', 'The action was cancelled.');
    case 'running':
    case 'pending':
      return say('No result yet', 'info', 'The action has not reported how it ended.');
    default:
      return say('No result recorded', 'neutral', 'The record does not say how this action ended.');
  }
}

/** A status that only one decision can lead to. Every other status proves none. */
const DECISION_FROM_STATUS: Record<string, string> = {
  blocked: 'block',
  pending_approval: 'require_approval',
  expired: 'require_approval',
};

export function replayWording(
  action: { status?: unknown; outcome_status?: unknown },
  recordedDecision: unknown,
): ReplayWording {
  const status = typeof action.status === 'string' ? action.status : '';
  const outcome = typeof action.outcome_status === 'string' ? action.outcome_status : '';
  const decision = typeof recordedDecision === 'string' && recordedDecision
    ? recordedDecision
    : DECISION_FROM_STATUS[status] ?? null;
  return {
    decision: decision ? decision.replace(/_/g, ' ').toUpperCase() : 'NOT RECORDED',
    decisionTone: decision ? DECISION_TONES[decision] ?? 'neutral' : 'neutral',
    ...resultFor(status, decision, outcome),
  };
}
