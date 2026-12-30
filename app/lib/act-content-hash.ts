/**
 * Act-content hash — the operator-approval grant binding digest (drizzle/0056).
 *
 * One server-side computation shared by the two sides of the grant: the
 * pending record stamps digestJson(act) at creation, and the guard's grant
 * match recomputes it from the retry's act. The hash binds an approval to
 * the exact act payload (shell/http/sql/file — the evidence-first guard
 * wire shape) the operator saw, so approving act X can never authorize a
 * different act Y that shares the same agent + declared_goal + action_type.
 *
 * NOT the JWT action-binding hash: guard_decisions.act_hash (act-binding.ts)
 * is the issuer-minted hash over the (action_type, target, declared_goal)
 * tuple. This one digests the raw act payload and lives on action_records.
 *
 * Best-effort by design: a missing or non-object act returns null, which
 * leaves the row on the pre-binding tuple-match behavior — the binding only
 * ever tightens a grant, it never loosens one.
 */
import { isUnboundMaskedAct } from './act-fingerprint';
import { digestJson } from './integrity/canonicalize';

export function computeActContentHash(act: unknown): string | null {
  if (!act || typeof act !== 'object' || Array.isArray(act)) return null;
  try {
    return digestJson(act);
  } catch {
    return null;
  }
}

/**
 * The hash of the act as it is shown, without the fingerprint a client adds for
 * the part it left out. A plan step often names a command or a file and nothing
 * more. A "no" to that step counts for every such call. Never use this to grant.
 */
export function computeShownActHash(act: unknown): string | null {
  if (!act || typeof act !== 'object' || Array.isArray(act)) return null;
  const { fingerprint: _fingerprint, ...shown } = act as Record<string, unknown>;
  return computeActContentHash(shown);
}

/**
 * True when `existing`, found by a retry key alone, holds or waits for an
 * approval that was not given for `act`. Older clients build the key from the
 * goal, so two commands can share one. The caller then opens a new action.
 */
export function isApprovalForAnotherAct(
  existing: { approved_by?: unknown; status?: unknown; act_content_hash?: unknown }, act: unknown,
): boolean {
  if (!existing.approved_by && existing.status !== 'pending_approval') return false;
  return isUnboundMaskedAct(act) || (existing.act_content_hash ?? null) !== computeActContentHash(act);
}
