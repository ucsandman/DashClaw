/**
 * Canonical severity → route map. The SystemStatusBar ticker and any signal
 * deep-link use these so the mapping lives in exactly one place.
 *
 *   red   → /decisions?severity=red     (critical signals)
 *   amber → /decisions?severity=amber   (elevated signals)
 *   info  → /decisions?severity=info    (activity: worth seeing, nothing wrong)
 *
 * The dedicated /security dashboard was removed in the v5 cull; governance
 * signals now live on the decisions ledger. The ?severity= param seeds the
 * GovernanceSignalsPanel there, so clicking "N Critical" lands on exactly
 * those N signals instead of the unfiltered ledger.
 */
export const SEVERITY_ROUTE = {
  red: '/decisions?severity=red',
  amber: '/decisions?severity=amber',
  info: '/decisions?severity=info',
} as const;

/**
 * Filter risk signals by a severity query param. 'red' / 'amber' / 'info' narrow to that
 * tier; anything else (null, undefined, 'all', or an unknown value) returns the
 * full list unchanged. Pure — unit-testable in isolation.
 */
export function filterSignalsBySeverity<T extends { severity?: string | null }>(
  signals: T[],
  severity: string | null | undefined,
): T[] {
  if (severity === 'red' || severity === 'amber' || severity === 'info') {
    return signals.filter((s) => s.severity === severity);
  }
  return signals;
}
