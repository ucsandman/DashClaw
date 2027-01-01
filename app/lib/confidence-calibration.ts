/**
 * Predicted vs actual — an agent's stated confidence against what happened.
 *
 * What a confidence predicts is fixed by the guard contract: "this action
 * completes without a human stepping in". So the verdict compares it with
 * `unattended_rate`, the share that completed with no person involved.
 * `observed_rate` and `gap` shipped earlier as plain completion and keep that
 * meaning for the clients that read them. Whether the goal was reached is
 * reported only from an independent check (`verified`). A completed command
 * proves none of it.
 *
 * Kept pure so the arithmetic is unit-testable without a database.
 *
 * A verdict is a claim about the agent, so it needs more than a gap: enough
 * scored actions, a majority of the agent's confirmed results among them, and an
 * uncertainty range that agrees. Agents choose when to state a confidence, so a
 * small share can be a flattering one. Without those the numbers describe the
 * scored actions only, and `verdict_reason` says what is missing.
 */

type Row = Record<string, unknown>;

export type CalibrationVerdict = 'overconfident' | 'underconfident' | 'calibrated' | 'insufficient';

/** Why there is no verdict. Null when there is one. */
export type VerdictReason = 'few_scored' | 'low_coverage' | 'uncertain' | null;

export type CalibrationBucketKey = 'lt50' | 'b50_69' | 'b70_89' | 'b90_plus';

export interface CalibrationBucket {
  bucket: CalibrationBucketKey;
  label: string;
  n: number;
  stated_avg: number;
  /** As in CalibrationSummary. */
  observed_rate: number;
  gap: number;
  unattended_rate: number;
  unattended_gap: number;
}

export interface CalibrationSummary {
  /** Scored: a stated confidence and a confirmed result. */
  n: number;
  completed: number;
  stated_avg: number;
  /** Share of scored actions that completed, with or without a person. */
  observed_rate: number;
  /** stated_avg minus observed_rate. */
  gap: number;
  /** Share of scored actions that completed with no person stepping in. */
  unattended_rate: number;
  /** 95% range for unattended_rate (Wilson), in percent. Null when n is 0. */
  unattended_range: { low: number; high: number } | null;
  /** stated_avg minus unattended_rate. The verdict reads this one. */
  unattended_gap: number;
  verdict: CalibrationVerdict;
  verdict_reason: VerdictReason;
}

export interface CalibrationCoverage {
  /** Actions with a confirmed result: completed, partial or failed. */
  closed: number;
  /** Of those, how many carried a stated confidence. */
  stated: number;
  /** stated as a percentage of closed, two decimals. */
  pct: number;
  /** Older closed rows at 50, where a stated 50 and the default look the same. */
  ambiguous: number;
  /** Still open, lost, or closed without a report. */
  unknown: number;
  /** Blocked, denied, cancelled, expired, or waiting for approval. */
  not_run: number;
}

/** Actions whose goal was checked by something other than the agent. */
export interface VerifiedOutcomes {
  /** Checked actions, with or without a stated confidence. */
  checked: number;
  n: number;
  succeeded: number;
  success_rate: number;
  stated_avg: number;
}

export interface AgentCalibration extends CalibrationSummary {
  agent_id: string;
  agent_name: string | null;
  buckets: CalibrationBucket[];
  coverage: CalibrationCoverage;
}

export interface ConfidenceCalibration {
  window_days: number;
  coverage: CalibrationCoverage;
  overall: CalibrationSummary;
  /** Scored records logged as already finished: the confidence may be hindsight. */
  logged_after: number;
  /** Null when it could not be read, which is not the same as none. */
  verified: VerifiedOutcomes | null;
  agents: AgentCalibration[];
}

/** Below this many scored actions a verdict would be noise, so we decline to give one. */
export const MIN_SCORED = 10;
/** Stated-minus-unattended points that separate "calibrated" from a real bias. */
export const GAP_THRESHOLD = 20;
/** Share of confirmed results, in percent, that must be scored before a verdict speaks for the agent. */
export const MIN_COVERAGE_PCT = 50;

const BUCKET_ORDER: CalibrationBucketKey[] = ['lt50', 'b50_69', 'b70_89', 'b90_plus'];

const BUCKET_LABELS: Record<CalibrationBucketKey, string> = {
  lt50: 'Under 50',
  b50_69: '50 to 69',
  b70_89: '70 to 89',
  b90_plus: '90 and up',
};

/** Shown where an action carries no stated confidence. */
export const CONFIDENCE_NOT_STATED = 'Not stated';

/**
 * How a page shows a stored confidence. `stated` is confidence_stated: with it a
 * stated 50 shows as 50%. Without it (an older row) a 50 may be the default, so
 * it reads as not stated.
 */
export function confidenceLabel(value: number | string | null | undefined, stated?: boolean | null): string {
  const shown = stated ?? Number(value) !== 50;
  return value == null || !shown ? CONFIDENCE_NOT_STATED : `${value}%`;
}

/** Postgres numerics arrive as strings over some drivers; null/undefined mean zero. */
function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Raw running totals. Rounding happens once, at the end, from these — averaging
 * already-rounded bucket percentages would drift from the true weighted mean.
 */
interface Aggregate {
  n: number;
  completed: number;
  unattended: number;
  /** Σ(avg_confidence × n) — the numerator of the weighted stated mean. */
  weighted: number;
}

function emptyAggregate(): Aggregate {
  return { n: 0, completed: 0, unattended: 0, weighted: 0 };
}

const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

/** Wilson 95% range for a share. Unlike the plain one it stays honest at 0% and 100%. */
function wilson(hits: number, n: number): { low: number; high: number } | null {
  if (n <= 0) return null;
  const z = 1.96;
  const p = hits / n;
  const base = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / base;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / base;
  return { low: Math.round(Math.max(0, centre - half) * 100), high: Math.round(Math.min(1, centre + half) * 100) };
}

function verdictFor(
  n: number,
  stated: number,
  gap: number,
  interval: { low: number; high: number } | null,
  coverage: CalibrationCoverage,
): { verdict: CalibrationVerdict; verdict_reason: VerdictReason } {
  const none = (verdict_reason: VerdictReason) => ({ verdict: 'insufficient' as const, verdict_reason });
  // Volume gate first: nine wildly overconfident actions are still nine actions.
  if (n < MIN_SCORED || !interval) return none('few_scored');
  if (coverage.pct < MIN_COVERAGE_PCT) return none('low_coverage');
  const { low, high } = interval;
  if (gap >= GAP_THRESHOLD && stated > high) return { verdict: 'overconfident', verdict_reason: null };
  if (gap <= -GAP_THRESHOLD && stated < low) return { verdict: 'underconfident', verdict_reason: null };
  // Calibrated claims the gap is small, so the whole range has to be.
  if (stated - low < GAP_THRESHOLD && high - stated < GAP_THRESHOLD) return { verdict: 'calibrated', verdict_reason: null };
  return none('uncertain');
}

function summarize(agg: Aggregate, coverage: CalibrationCoverage): CalibrationSummary {
  const stated_avg = agg.n > 0 ? Math.round(agg.weighted / agg.n) : 0;
  const observed_rate = Math.round(pct(agg.completed, agg.n));
  const unattended_rate = Math.round(pct(agg.unattended, agg.n));
  const unattended_gap = stated_avg - unattended_rate;
  const unattended_range = wilson(agg.unattended, agg.n);
  return {
    n: agg.n,
    completed: agg.completed,
    stated_avg,
    observed_rate,
    gap: stated_avg - observed_rate,
    unattended_rate,
    unattended_range,
    unattended_gap,
    ...verdictFor(agg.n, stated_avg, unattended_gap, unattended_range, coverage),
  };
}

const COVERAGE_COUNTS = ['closed', 'stated', 'ambiguous', 'unknown', 'not_run'] as const;

function emptyCoverage(): CalibrationCoverage {
  return { closed: 0, stated: 0, pct: 0, ambiguous: 0, unknown: 0, not_run: 0 };
}

function addCoverage(total: CalibrationCoverage, row: Row): void {
  for (const key of COVERAGE_COUNTS) total[key] += num(row?.[key]);
  total.pct = Math.round(pct(total.stated, total.closed) * 100) / 100;
}

interface AgentAccumulator {
  agent_id: string;
  agent_name: string | null;
  totals: Aggregate;
  buckets: Map<CalibrationBucketKey, Aggregate>;
}

function isBucketKey(value: unknown): value is CalibrationBucketKey {
  return BUCKET_ORDER.includes(value as CalibrationBucketKey);
}

/**
 * Fold the repository result sets into the shape `/decisions` renders.
 *
 * `bucketRows` are the scored actions, grouped by agent and confidence bucket.
 * `coverageRows` hold every action per agent, which is the honest denominator,
 * and it is reported whether or not there is enough to score.
 *
 * Agents come from `bucketRows` only: an agent that closed actions but stated no
 * confidence has nothing to score, and a row of dashes per silent agent would be
 * noise. Their volume still lands in `coverage`.
 */
export function buildConfidenceCalibration(
  bucketRows: Row[],
  coverageRows: Row[],
  windowDays: number,
  verifiedRow: Row | null = null,
): ConfidenceCalibration {
  const coverage = emptyCoverage();
  const coverageByAgent = new Map<string, CalibrationCoverage>();

  for (const row of Array.isArray(coverageRows) ? coverageRows : []) {
    const agentId = String(row?.agent_id ?? '');
    const own = coverageByAgent.get(agentId) ?? emptyCoverage();
    coverageByAgent.set(agentId, own);
    addCoverage(own, row);
    addCoverage(coverage, row);
  }

  let loggedAfter = 0;
  const overall = emptyAggregate();
  const byAgent = new Map<string, AgentAccumulator>();

  for (const row of Array.isArray(bucketRows) ? bucketRows : []) {
    const n = num(row?.n);
    if (n <= 0) continue;
    const bucket = row?.bucket;
    if (!isBucketKey(bucket)) continue;

    const agentId = String(row?.agent_id ?? '');
    const completed = num(row?.completed);
    const unattended = num(row?.unattended);
    loggedAfter += num(row?.logged_after);
    const weighted = num(row?.avg_confidence) * n;

    let agent = byAgent.get(agentId);
    if (!agent) {
      agent = { agent_id: agentId, agent_name: null, totals: emptyAggregate(), buckets: new Map() };
      byAgent.set(agentId, agent);
    }
    // MAX(agent_name) over an all-NULL group is null; the UI falls back to the id.
    if (agent.agent_name === null && row?.agent_name != null) agent.agent_name = String(row.agent_name);

    const bucketAgg = agent.buckets.get(bucket) ?? emptyAggregate();
    bucketAgg.n += n;
    bucketAgg.completed += completed;
    bucketAgg.unattended += unattended;
    bucketAgg.weighted += weighted;
    agent.buckets.set(bucket, bucketAgg);

    agent.totals.n += n;
    agent.totals.completed += completed;
    agent.totals.unattended += unattended;
    agent.totals.weighted += weighted;

    overall.n += n;
    overall.completed += completed;
    overall.unattended += unattended;
    overall.weighted += weighted;
  }

  const agents: AgentCalibration[] = [...byAgent.values()].map((agent) => {
    const own = coverageByAgent.get(agent.agent_id) ?? emptyCoverage();
    return {
      agent_id: agent.agent_id,
      agent_name: agent.agent_name,
      ...summarize(agent.totals, own),
      buckets: BUCKET_ORDER.flatMap((key) => {
        const agg = agent.buckets.get(key);
        if (!agg || agg.n <= 0) return [];
        const { stated_avg, observed_rate, gap, unattended_rate, unattended_gap } = summarize(agg, own);
        return [{ bucket: key, label: BUCKET_LABELS[key], n: agg.n, stated_avg, observed_rate, gap, unattended_rate, unattended_gap }];
      }),
      coverage: own,
    };
  });

  // The agents worth looking at first are the ones claiming more than they deliver.
  agents.sort(
    (a, b) =>
      (b.verdict === 'overconfident' ? 1 : 0) - (a.verdict === 'overconfident' ? 1 : 0) ||
      b.n - a.n,
  );

  const verifiedN = num(verifiedRow?.n);
  const verified: VerifiedOutcomes | null = verifiedRow && {
    checked: num(verifiedRow.checked),
    n: verifiedN,
    succeeded: num(verifiedRow.succeeded),
    success_rate: Math.round(pct(num(verifiedRow.succeeded), verifiedN)),
    stated_avg: Math.round(num(verifiedRow.avg_confidence)),
  };

  return { window_days: windowDays, coverage, overall: summarize(overall, coverage), logged_after: loggedAfter, verified, agents };
}
