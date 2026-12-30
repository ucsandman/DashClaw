/*
 * The exit question's choices and browser storage keys. Plain data, safe to
 * import from client components, server components, and tests.
 *
 * The codes are what POST /api/hosted/exit accepts and what is stored. The
 * allowlist itself lives in app/lib/repositories/trial-exit.repository.js; a
 * test pins both lists to the same codes in the same order.
 */

export const TRIAL_EXIT_QUESTION = 'What stopped you?';

export const TRIAL_EXIT_CHOICES = [
  { code: 'just_looking', label: 'I only wanted a look' },
  { code: 'setup_too_hard', label: 'Connecting my agent was more work than I expected' },
  { code: 'did_not_catch', label: 'It did not stop anything I care about' },
  { code: 'too_noisy', label: 'It interrupted me too often' },
  { code: 'self_hosting', label: 'I moved to self hosting' },
  { code: 'other', label: 'Something else' },
];

export const TRIAL_EXIT_COMMENT_LABEL = 'Anything else you want us to know (optional)';
export const TRIAL_EXIT_COMMENT_MAX = 500;

/** Human label for a stored reason code. Unknown codes read as the code itself. */
export function trialExitLabel(code) {
  return TRIAL_EXIT_CHOICES.find((choice) => choice.code === code)?.label ?? String(code);
}

/*
 * Browser only memory of a trial, so an expired visitor can be asked the
 * question even though the trial cookie expired with the trial.
 * - localStorage `dashclaw_trial_ends_at`: the trial end time (ISO string),
 *   written while /connect renders with an active trial workspace.
 * - sessionStorage `dashclaw_trial_left`: set when the visitor confirms
 *   "Leave anyway", read once on the /connect page they land on.
 * Neither value is ever sent to the server.
 */
export const TRIAL_ENDS_AT_STORAGE_KEY = 'dashclaw_trial_ends_at';
export const TRIAL_LEFT_STORAGE_KEY = 'dashclaw_trial_left';
