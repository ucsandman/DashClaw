/**
 * The built in block for the enforcement liveness test.
 *
 * The probe (hooks/enforcement_liveness_probe.py and the OpenClaw plugin's
 * liveness-probe.ts) sends one harmless test write through the installed hook
 * and checks that it was stopped. That only says something about the hook when
 * the server answers "block". Until this existed, the answer depended on the
 * org having a rule that happens to hold writes to `.env`, so an org without
 * one could never pass, whatever state its hook was in.
 *
 * The match needs BOTH the probe's reserved agent id and a path only the probe
 * writes to, so no other write is affected. It can only add a block: callers
 * apply it as an override, and nothing here lowers a decision.
 */

import type { GuardEvalContext } from './types';
import { normalizePath } from './protected-path';

/** Reserved identity of the probe. `smoke-` keeps its rows out of scores and calibration. */
export const LIVENESS_PROBE_AGENT_ID = 'smoke-liveness-probe';

/** Shown in matched_policies, like the other `builtin:` entries. */
export const LIVENESS_PROBE_POLICY_ID = 'builtin:liveness_probe';

const LIVENESS_PROBE_REASON = 'Enforcement test: DashClaw always blocks this test write';

// <home>/.dashclaw/liveness-probe/<run id>/.env. The Python probe uses a 12
// character hex run id, the OpenClaw probe a base 36 one.
const PROBE_PATH_RE = /\/\.dashclaw\/liveness-probe\/[0-9a-z]{6,32}\/\.env$/;

function probePathsOf(context: GuardEvalContext): unknown[] {
  const act = context.act as { kind?: unknown; file?: { path?: unknown } } | null | undefined;
  return [context.target, act?.kind === 'file' ? act.file?.path : undefined];
}

/** The reason to block, or null when this is not the probe's own test write. */
export function livenessProbeBlockReason(context: GuardEvalContext): string | null {
  if (context.agent_id !== LIVENESS_PROBE_AGENT_ID) return null;
  return probePathsOf(context).some((path) => PROBE_PATH_RE.test(normalizePath(path)))
    ? LIVENESS_PROBE_REASON
    : null;
}

/** Was this block the test itself? Then nobody needs an alert about it. */
export function isLivenessProbeBlock(result: { matched_policies?: unknown } | null | undefined): boolean {
  return Array.isArray(result?.matched_policies) && result.matched_policies.includes(LIVENESS_PROBE_POLICY_ID);
}
