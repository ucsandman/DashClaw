import { parseJsonObject } from './parseJson';

type PolicyLine = Record<string, unknown>;

/**
 * Active policies no scoped permission may clear, each with the sentence that
 * says why: every rule marked ungrantable, and every hold from the Short List,
 * because a permission stands for requests nobody has seen yet. The
 * execution profile is the one listed rule it may clear, because that rule asks
 * for exactly this permission. The guard applies the same test
 * (applyScopedAllowGrants), so a permission can never be offered and then ignored.
 */
export function scopedPermissionRefusals(policies: PolicyLine[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const policy of policies) {
    if (policy.policy_type === 'allow_grant') continue;
    const rules = parseJsonObject(policy.rules);
    const name = String(policy.name);
    if (rules.ungrantable === true) out.set(String(policy.id), `"${name}" is marked ungrantable.`);
    else if (rules.short_list === true && rules.action !== 'warn' && policy.policy_type !== 'execution_profile') {
      out.set(String(policy.id), `"${name}" is on the Short List, so a scoped permission cannot clear it.`);
    }
  }
  return out;
}

/**
 * Did the guard itself read this act as destructive? The flags are server-set
 * (foldEvidenceIntoContext). No automated pass and no standing permission may
 * answer for such an act.
 */
export function readAsDestructive(context: { evidence_flags?: unknown }): boolean {
  const flags = Array.isArray(context.evidence_flags) ? context.evidence_flags : [];
  return flags.some((f) => f === 'effect_stop' || f === 'protected_target');
}

export const DESTRUCTIVE_PERMISSION_REFUSAL = 'The guard read this action as destructive, so a scoped permission cannot clear it.';
