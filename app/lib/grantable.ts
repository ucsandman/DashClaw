import { parseJsonObject } from './parseJson';

/**
 * Ids of the active policies no "don't ask again" grant may clear. An action
 * held by one of them always needs a person. Must stay the same test as the
 * GRANT_REFUSED_BY_POLICY check in app/api/approvals/[actionId]/grant/route.ts,
 * which has the final word.
 */
export function ungrantablePolicyIds(policies: Array<Record<string, unknown>>): Set<string> {
  return new Set(policies
    .filter((p) => p.policy_type !== 'allow_grant' && parseJsonObject(p.rules).ungrantable === true)
    .map((p) => String(p.id)));
}
