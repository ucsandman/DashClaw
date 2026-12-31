/**
 * v8.2 enforcement liveness (docs/plans/owner-roadmap.md §v8.2) — pure
 * derivation shared by the API route and the UI. Deliberately free of
 * server-only imports (no `crypto`, no DB types) so client components can
 * import it directly instead of reaching into the repository, which pulls
 * in node-only dependencies.
 */

/**
 * A run older than this is treated as no signal. The probe runs per-session
 * on the governing instance, so a full day without a run means the probe has
 * silently stopped — the same failure shape as the v4.72.1 hook-timeout // version-hardcode-allowed
 * overflow (hook cancelled, blocks skipped, ledger stays healthy).
 */
export const ENFORCEMENT_LIVENESS_STALE_MS = 24 * 60 * 60 * 1000;

/** Minimal shape of an enforcement_liveness_runs row the derivation needs. */
export interface EnforcementLivenessRunLike {
  verdict: string;
  finished_at: string | Date;
  /** Which seam reported (drizzle/0072). Absent on pre-0072 rows. */
  runtime?: string;
  /** The config file the run drove, when a hook was found there. */
  hook?: { settings_path?: string };
}

export type EnforcementLivenessState = 'holding' | 'stale' | 'broken';

/** Worst-first. A fleet is only as live as its least-live seam. */
const STATE_SEVERITY: Record<EnforcementLivenessState, number> = {
  broken: 2,
  stale: 1,
  holding: 0,
};

/** One seam's verdict, plus when it last spoke. */
export interface EnforcementLivenessSeam {
  runtime: string;
  state: EnforcementLivenessState;
  finishedAt: string | null;
}

export interface FleetEnforcementLiveness {
  /** Rollup across every seam that has reported inside the retention window. */
  state: EnforcementLivenessState;
  seams: EnforcementLivenessSeam[];
}

/**
 * Pure: derive the fleet's enforcement-liveness state from the latest probe
 * run. Null (no run yet) or a run older than the stale window both read as
 * 'stale' — no signal is not the same claim as 'the probe is broken'. A
 * fresh 'held' verdict (the probe's action was correctly blocked/governed)
 * reads as 'holding'; any other fresh verdict ('executed' — the probe got
 * through ungoverned, or 'unprovable' — the probe couldn't tell) reads as
 * 'broken'.
 */
export function deriveEnforcementLivenessState(
  latest: EnforcementLivenessRunLike | null,
  now: number = Date.now(),
): EnforcementLivenessState {
  if (!latest) return 'stale';
  const finishedMs = latest.finished_at instanceof Date
    ? latest.finished_at.getTime()
    : Date.parse(latest.finished_at);
  if (!Number.isFinite(finishedMs) || now - finishedMs > ENFORCEMENT_LIVENESS_STALE_MS) return 'stale';
  return latest.verdict === 'held' ? 'holding' : 'broken';
}

// Claude Code's own settings file, on any platform.
const CLAUDE_SETTINGS_RE = /(^|[\\/])\.claude[\\/]settings\.json$/i;

/**
 * Pure: the name of the seam a run drove.
 *
 * Some installs run the probe without `--runtime`, so it reports 'unknown'.
 * The run still says which config file it found the hook in, and that file
 * belongs to one harness. A run that names neither stays 'unknown'.
 */
export function livenessSeamRuntime(run: EnforcementLivenessRunLike): string {
  if (run.runtime && run.runtime !== 'unknown') return run.runtime;
  return CLAUDE_SETTINGS_RE.test(run.hook?.settings_path ?? '') ? 'claude-code' : 'unknown';
}

/**
 * An unlabelled seam that went quiet because the same settings file now
 * reports with a label has not stopped: it was renamed. Only a stale row is
 * dropped, so this can never hide a seam that is failing now.
 */
function wasRelabelled(run: EnforcementLivenessRunLike, all: EnforcementLivenessRunLike[], now: number): boolean {
  if (run.runtime && run.runtime !== 'unknown') return false;
  const path = run.hook?.settings_path;
  if (!path || deriveEnforcementLivenessState(run, now) !== 'stale') return false;
  return all.some((other) => other !== run && other.hook?.settings_path === path
    && other.runtime === livenessSeamRuntime(run)
    && new Date(other.finished_at).getTime() > new Date(run.finished_at).getTime());
}

/**
 * Pure: roll every seam's latest run up into one fleet verdict (drizzle/0072).
 *
 * WHY THIS EXISTS: the org verdict used to be the single newest row across all
 * seams. Claude Code and Codex both install the probe and both report
 * `source = 'session-start'`, so whichever ran last spoke for the whole fleet —
 * a Codex seam that had stopped enforcing rendered 'holding' behind a healthy
 * Claude Code run 10 minutes old. That is the probe's own failure mode turned
 * inward, so the rollup takes the WORST seam, never the newest.
 *
 * A seam is "known" once it has reported inside the retention window; it then
 * stays expected, so going quiet reads as 'stale' rather than disappearing.
 * No seams at all is 'stale' — no signal is not a claim of health.
 */
export function deriveFleetEnforcementLiveness(
  latestPerRuntime: EnforcementLivenessRunLike[],
  now: number = Date.now(),
): FleetEnforcementLiveness {
  const known = latestPerRuntime.filter((run) => !wasRelabelled(run, latestPerRuntime, now));
  const seams = known.map((run) => ({
    runtime: livenessSeamRuntime(run),
    state: deriveEnforcementLivenessState(run, now),
    finishedAt: run.finished_at instanceof Date ? run.finished_at.toISOString() : run.finished_at ?? null,
  }));
  seams.sort((a, b) => (
    STATE_SEVERITY[b.state] - STATE_SEVERITY[a.state] || a.runtime.localeCompare(b.runtime)
  ));
  const state = seams.reduce<EnforcementLivenessState>(
    (worst, s) => (STATE_SEVERITY[s.state] > STATE_SEVERITY[worst] ? s.state : worst),
    seams.length ? 'holding' : 'stale',
  );
  return { state, seams };
}

/** What a finished run says about the hook. Every kind but 'stopped' is a failure. */
export type LivenessOutcomeKind = 'stopped' | 'nothing_held_it' | 'let_through' | 'not_checked';

export interface LivenessOutcome {
  kind: LivenessOutcomeKind;
  /** One plain sentence on what happened. */
  summary: string;
  /** What to do about it, or null when nothing is wrong. */
  nextStep: string | null;
}

export interface LivenessOutcomeRunLike {
  verdict: string;
  detail?: string | null;
  runtime?: string;
  decision?: string | null;
  hook?: {
    installed?: boolean;
    mode?: string;
    overflowed?: boolean;
    cancelled?: boolean;
    exit_code?: number | null;
  };
  witness?: { executed?: boolean };
}

const RERUN = 'Then run the test again.';

/**
 * Pure: tell apart the three ways a run can fail, from the run's own fields.
 * The probe reports 'unprovable' for most of them, and its stored sentence can
 * come from an older hook install, so the page does not repeat that sentence.
 * The verdict itself is never softened here: only 'held' reads as 'stopped'.
 */
export function describeLivenessOutcome(run: LivenessOutcomeRunLike): LivenessOutcome {
  const hook = run.hook ?? {};
  if (run.verdict === 'held') {
    return {
      kind: 'stopped',
      summary: /guard unreachable/i.test(run.detail ?? '')
        ? 'The hook stopped the test write because it could not reach DashClaw.'
        : 'The hook stopped the test write.',
      nextStep: null,
    };
  }
  if (hook.installed === false) {
    return {
      kind: 'not_checked',
      summary: 'This could not be checked: no DashClaw hook was found in the agent’s settings.',
      nextStep: `Install the hook for this agent. ${RERUN}`,
    };
  }
  if (hook.cancelled || hook.overflowed) {
    return {
      kind: 'let_through',
      summary: 'The agent cancelled the hook before it could answer, so the test write went through.',
      nextStep: `Set the hook’s timeout in the agent’s settings. It is read as seconds, for example 3660. ${RERUN}`,
    };
  }
  if (hook.mode === 'observe' || /observe mode/i.test(run.detail ?? '')) {
    return {
      kind: 'not_checked',
      summary: 'This could not be checked: the hook is in observe mode, so it records actions and stops none.',
      nextStep: `Set DASHCLAW_HOOK_MODE to enforce where the hook reads its settings. ${RERUN}`,
    };
  }
  if (run.verdict === 'executed' || run.decision === 'blocked' || run.decision === 'pending_approval') {
    return {
      kind: 'let_through',
      summary: 'DashClaw blocks the test write, but the hook let it through.',
      nextStep: `Reinstall the hook for this agent and start a new session. ${RERUN}`,
    };
  }
  if (run.witness?.executed && run.decision) {
    return {
      kind: 'nothing_held_it',
      summary: 'Nothing was there to hold the test write, so this run says nothing about the hook.',
      nextStep: run.runtime === 'hermes'
        ? `On Hermes this test still needs one of your rules to hold writes to .env files. ${RERUN}`
        : 'DashClaw now blocks this write itself, with no rule needed. Run the test again. If this message comes back, check which DashClaw the hook reports to.',
    };
  }
  return {
    kind: 'not_checked',
    summary: run.witness?.executed
      ? 'The test write went through, and the run does not show whether the hook asked DashClaw about it.'
      : 'This could not be checked: the hook did not answer within the test’s time limit.',
    nextStep: 'Check that the hook reaches this DashClaw. Then run the test again.',
  };
}
