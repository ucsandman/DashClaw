// Replay recorded guard requests against a CANDIDATE policy set.
//
// The proof a generated pack owes its owner: "this is what these rules would
// have done to the work you already did". Every recorded request goes through
// the real `validateGuardInput` and the real `evaluateGuard` in simulate mode
// (nothing persisted, no webhook fired, no grant consumed). The only thing
// that is not the live engine is the SQL handle, which serves the candidate
// rules in place of the org's stored ones and answers every other read empty.
//
// What a replay cannot see: state the live org would have had at the time
// (operator grants, approval pauses, the interruption budget, rate-limit
// counts, calibration). It reports what the RULES decide, which is the
// question the owner is being asked to ratify.

import { randomUUID } from 'node:crypto';
import { evaluateGuard } from '../guard/evaluate';
import { validateGuardInput } from '../validate.js';
import type { GuardEvalContext, GuardSql, PolicyRow } from '../guard/types';

export interface CandidatePolicy {
  id?: string;
  name: string;
  policy_type: string;
  rules: Record<string, unknown> | string;
}

export interface ReplayVerdict {
  /** allow | warn | allow_contained | require_approval | block | invalid */
  decision: string;
  /** True when the decision would have stopped the agent and waited or refused. */
  interrupts: boolean;
  reasons: string[];
  matched_policies: string[];
  risk_score: number | null;
  action_type: string | null;
  evidence_flags: string[];
  degraded: boolean;
  errors?: string[];
}

const INTERRUPTING = new Set(['require_approval', 'block']);

export function toPolicyRows(policies: CandidatePolicy[]): PolicyRow[] {
  return policies.map((p, i) => ({
    id: p.id || `gp_replay_${i}`,
    name: p.name,
    policy_type: p.policy_type,
    rules: typeof p.rules === 'string' ? p.rules : JSON.stringify(p.rules),
    agent_ids: null,
    created_at: new Date().toISOString(),
  }));
}

/** A read-only SQL handle that serves `rows` as the org's active policies. */
export function makeReplaySql(rows: PolicyRow[]): GuardSql {
  const answer = (text: string): Record<string, unknown>[] => {
    const q = text.toLowerCase();
    if (q.includes('from guard_policies')) return rows as unknown as Record<string, unknown>[];
    if (q.includes('count(')) return [{ cnt: '0', count: '0' }];
    return [];
  };
  const tag = ((strings: TemplateStringsArray) => Promise.resolve(answer(strings.join(' ')))) as GuardSql;
  tag.query = (text: string) => Promise.resolve(answer(text));
  return tag;
}

/**
 * Evaluate each recorded guard request body against the candidate policies.
 * Bodies are evaluated in order, one at a time: the guard caches policies per
 * org, and a fresh synthetic org id per replay keeps runs from sharing them.
 */
export async function replayGuardBodies(
  policies: CandidatePolicy[],
  bodies: unknown[],
): Promise<ReplayVerdict[]> {
  const rows = toPolicyRows(policies);
  const sql = makeReplaySql(rows);
  const orgId = `org_replay_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const verdicts: ReplayVerdict[] = [];

  for (const body of bodies) {
    const checked = validateGuardInput(body) as { valid: boolean; data: Record<string, unknown>; errors: string[] };
    if (!checked.valid) {
      verdicts.push({
        decision: 'invalid', interrupts: false, reasons: [], matched_policies: [],
        risk_score: null, action_type: null, evidence_flags: [], degraded: false,
        errors: checked.errors,
      });
      continue;
    }
    const context = checked.data as GuardEvalContext;
    const result = await evaluateGuard(orgId, context, sql, { simulate: true }) as Record<string, unknown>;
    const decision = String(result.decision);
    verdicts.push({
      decision,
      interrupts: INTERRUPTING.has(decision),
      reasons: Array.isArray(result.reasons) ? (result.reasons as string[]) : [],
      matched_policies: Array.isArray(result.matched_policies) ? (result.matched_policies as string[]) : [],
      risk_score: typeof result.risk_score === 'number' ? result.risk_score : null,
      action_type: typeof context.action_type === 'string' ? context.action_type : null,
      evidence_flags: Array.isArray(context.evidence_flags) ? (context.evidence_flags as string[]) : [],
      degraded: result.degraded === true,
    });
  }
  return verdicts;
}
