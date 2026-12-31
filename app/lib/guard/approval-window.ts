/**
 * Two clocks for an ordinary approval, kept apart from how long the asking
 * client polls (approval_wait_seconds):
 *
 *  - HOLD: how long an unanswered request stays in the Approvals inbox.
 *  - USE:  how long a granted approval may still be picked up by the agent.
 *
 * A client process gives up after seconds or minutes, because it must not
 * hang. A person may answer days later. So the hold does not follow the
 * client's wait, and an agent that comes back after the answer can still act.
 */
import { MAX_APPROVAL_WINDOW_SECONDS } from './durable-approval';

/** Seven days: the longest window a durable request may ask for, and the longest life of an approval link. */
export const APPROVAL_HOLD_SECONDS = MAX_APPROVAL_WINDOW_SECONDS;

/** For an approval bound to one exact act. Covers a night away from the desk. */
export const BOUND_APPROVAL_USE_MINUTES = 24 * 60;
/** For an approval with no recorded act, and for a containment merge, which has its own re-issue path. */
export const UNBOUND_APPROVAL_USE_MINUTES = 15;

/**
 * SQL interval expression: how long after approved_at the row `alias` may be
 * claimed. `alias` is a table alias written in this codebase, never input.
 */
export function approvalUseWindowSql(alias: string): string {
  return `(CASE WHEN ${alias}.act_content_hash IS NOT NULL AND ${alias}.action_type <> 'containment_promote'
          THEN interval '${BOUND_APPROVAL_USE_MINUTES} minutes' ELSE interval '${UNBOUND_APPROVAL_USE_MINUTES} minutes' END)`;
}
