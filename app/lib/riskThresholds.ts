/**
 * Canonical risk-band cutoffs, shared by every surface that colors or labels a
 * 0-100 risk score, so the same agent never reads Low on one surface and Medium
 * on another.
 *
 * Canonical choice: 40/70 — 70 is the de-facto "high" cutoff (decisions ledger
 * chips, security high-risk filters, guard policy defaults trend ≥70) and 40 is
 * the medium floor. 90 is the critical line the decisions filter ("Critical
 * (90+)"), the red risk signal and the Critical Risk Block shield already use.
 */
export const RISK_MEDIUM_MIN = 40;
export const RISK_HIGH_MIN = 70;
export const RISK_CRITICAL_MIN = 90;
