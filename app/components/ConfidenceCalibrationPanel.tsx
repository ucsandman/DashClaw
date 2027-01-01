'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, RotateCcw, Target } from 'lucide-react';
import { Badge } from './ui/Badge';
import { Card, CardContent } from './ui/Card';
import { CollapsibleSection } from './ui/CollapsibleSection';
import { Skeleton } from './ui/Skeleton';
import { useAgentFilter } from '../lib/AgentFilterContext';
import {
  GAP_THRESHOLD,
  MIN_COVERAGE_PCT,
  MIN_SCORED,
  type CalibrationSummary,
  type CalibrationVerdict,
  type ConfidenceCalibration,
  type VerdictReason,
} from '../lib/confidence-calibration';

const VERDICT_META: Record<Exclude<CalibrationVerdict, 'insufficient'>, { variant: string; label: string; Icon?: React.ElementType }> = {
  overconfident: { variant: 'warning', label: 'Overconfident', Icon: AlertTriangle },
  underconfident: { variant: 'info', label: 'Underconfident' },
  calibrated: { variant: 'success', label: 'Calibrated', Icon: CheckCircle2 },
};

const NO_VERDICT: Record<Exclude<VerdictReason, null>, string> = {
  few_scored: 'No verdict: too few',
  low_coverage: 'No verdict: low coverage',
  uncertain: 'No verdict: inconclusive',
};

const count = (n: number) => n.toLocaleString('en-US');
const percent = (n: number) => `${n.toLocaleString('en-US')}%`;

/** What is missing for a verdict, with the numbers. Null when there is one. */
function missingEvidence({ n, verdict, verdict_reason, unattended_range }: CalibrationSummary, pct: number): string | null {
  if (verdict !== 'insufficient') return null;
  if (verdict_reason === 'low_coverage') {
    return `No verdict: too few actions carried a confidence. Coverage is ${percent(pct)}, and a verdict needs at least ${MIN_COVERAGE_PCT}%.`;
  }
  if (verdict_reason === 'uncertain' && unattended_range) {
    return `No verdict: the result is not clear enough. With ${count(n)} scored actions the true rate could be anywhere from ${unattended_range.low} to ${unattended_range.high}%.`;
  }
  return `No verdict: too few predictions. There ${n === 1 ? 'is' : 'are'} ${count(n)} to compare, and a verdict needs at least ${MIN_SCORED}.`;
}
const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toLocaleString('en-US')}`;

/**
 * Never colour alone: the verdict, or what is missing for one, is always spelled
 * out. The icon only doubles it for the two verdicts an operator scans for.
 */
function VerdictBadge({ verdict, verdict_reason }: Pick<CalibrationSummary, 'verdict' | 'verdict_reason'>) {
  if (verdict === 'insufficient') return <Badge>{NO_VERDICT[verdict_reason ?? 'few_scored']}</Badge>;
  const { Icon, label, variant } = VERDICT_META[verdict];
  return (
    <Badge variant={variant} className="gap-1">
      {Icon && <Icon size={14} aria-hidden="true" />}
      {label}
    </Badge>
  );
}

type PanelState =
  | { status: 'loading' }
  | { status: 'hidden' }
  | { status: 'error' }
  | { status: 'ready'; data: ConfidenceCalibration };

/**
 * Predicted vs actual — the agent's own stated confidence beside what happened.
 *
 * Rides GET /api/actions/stats (no new route: the surface budget is a ceiling,
 * and /decisions already calls it). A failed read says so: a panel that vanishes
 * looks the same as one with nothing to report. A server that sends no
 * `confidence` field at all (the demo) has no such panel, so it stays hidden.
 *
 * The common state is the quiet one. Hooks never state a confidence, so most
 * workspaces have thousands of closed actions and few or no predictions. That
 * gets the counts and a plain sentence, not an alarm and not a verdict.
 */
export default function ConfidenceCalibrationPanel({ onShowAgent }: { onShowAgent?: (agentId: string) => void }) {
  const { agentId } = useAgentFilter();
  const [state, setState] = useState<PanelState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    (async () => {
      try {
        const res = await fetch(
          `/api/actions/stats${agentId ? `?agent_id=${encodeURIComponent(agentId)}` : ''}`,
          { cache: 'no-store' },
        );
        if (!res.ok) throw new Error('stats unavailable');
        const json = await res.json();
        if (cancelled) return;
        if (json?.confidence === undefined) setState({ status: 'hidden' });
        // A null block means the calibration query failed behind the endpoint.
        else if (json.confidence === null) setState({ status: 'error' });
        else setState({ status: 'ready', data: json.confidence as ConfidenceCalibration });
      } catch {
        if (!cancelled) setState({ status: 'error' });
      }
    })();
    return () => { cancelled = true; };
  }, [agentId, attempt]);

  if (state.status === 'hidden') return null;

  return (
    <div data-testid="confidence-calibration-panel">
      <CollapsibleSection id="confidence-calibration" title="Predicted vs actual" icon={Target} defaultOpen>
        {state.status === 'loading' && (
          <div className="space-y-2" role="status" aria-label="Loading predicted vs actual">
            <Skeleton className="h-4 w-96 max-w-full" />
            <Skeleton className="h-4 w-64 max-w-full" />
          </div>
        )}
        {state.status === 'error' && (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-secondary">
            <span>Predicted vs actual did not load. The decisions below are not affected.</span>
            <button
              type="button"
              onClick={retry}
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-white transition-colors hover:border-border-hover"
            >
              <RotateCcw size={12} aria-hidden="true" />
              Try again
            </button>
          </div>
        )}
        {state.status === 'ready' && <PanelBody data={state.data} onShowAgent={onShowAgent} />}
      </CollapsibleSection>
    </div>
  );
}

function PanelBody({ data, onShowAgent }: { data: ConfidenceCalibration; onShowAgent?: (agentId: string) => void }) {
  const { coverage, overall, agents, window_days, verified, logged_after } = data;
  const notCounted = [
    coverage.unknown > 0 && `${count(coverage.unknown)} with no confirmed result`,
    coverage.not_run > 0 && `${count(coverage.not_run)} that did not run`,
    coverage.ambiguous > 0 && `${count(coverage.ambiguous)} older records at 50, which may be the default`,
  ].filter(Boolean);

  const missing = missingEvidence(overall, coverage.pct);

  const summary = (
    <>
      {missing && (
        <p className="mb-1 text-sm font-medium tabular-nums text-white" data-testid="calibration-no-verdict">{missing}</p>
      )}
      <p className="text-sm tabular-nums text-secondary" data-testid="calibration-coverage">
        Agents stated a confidence on {count(coverage.stated)} of {count(coverage.closed)} actions with a confirmed result
        in the last {window_days} days ({percent(coverage.pct)}).
      </p>
      {notCounted.length > 0 && (
        <p className="mt-1 text-xs tabular-nums text-tertiary" data-testid="calibration-not-counted">
          Not scored: {notCounted.join(', ')}.
        </p>
      )}
    </>
  );

  if (overall.n < MIN_SCORED) {
    return (
      <div>
        {summary}
        <p className="mt-1 text-xs text-tertiary">
          An agent can state a confidence before it acts:{' '}
          <span className="font-mono">dashclaw_guard &#123; confidence &#125;</span> over MCP, or{' '}
          <span className="font-mono">guard(&#123; confidence &#125;)</span> in the SDK. Leaving it out is better than a guess.
        </p>
      </div>
    );
  }

  const rows = [
    { key: '__overall__', label: 'All agents', id: null as string | null, coverage, summary: overall as CalibrationSummary },
    ...agents.map((a) => ({
      key: a.agent_id,
      label: a.agent_name || a.agent_id,
      id: a.agent_id as string | null,
      coverage: a.coverage,
      summary: a as CalibrationSummary,
    })),
  ];
  const head = 'py-2 pl-4 text-right font-semibold';
  const cell = 'whitespace-nowrap py-2 pl-4 text-right tabular-nums text-secondary';

  return (
    <div>
      {summary}
      <Card hover={false} className="mt-3">
        <CardContent className="overflow-x-auto pt-4">
          <table className="w-full min-w-[44rem] text-sm" data-testid="calibration-table">
            <caption className="sr-only">
              Stated confidence beside the share of scored actions that completed without a person, per agent, over the
              last {window_days} days
            </caption>
            <thead>
              <tr className="text-[11px] uppercase tracking-[0.1em] text-tertiary">
                <th scope="col" className="py-2 text-left font-semibold">Agent</th>
                <th scope="col" className="py-2 pl-4 text-left font-semibold">Reading</th>
                <th scope="col" className={head}>Scored</th>
                <th scope="col" className={head}>Stated</th>
                <th scope="col" className={head}>Without a person</th>
                <th scope="col" className={head}>Gap</th>
                <th scope="col" className={head}>Completed</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, label, id, coverage: own, summary: row }) => (
                <tr key={key} data-testid="calibration-row" className="border-t border-border">
                  <th scope="row" className="max-w-[10rem] truncate py-2 text-left font-medium text-white sm:max-w-[16rem]">
                    {id ? (
                      <Link
                        href={`/decisions?agent_id=${encodeURIComponent(id)}&risk_min=0`}
                        onClick={onShowAgent && ((e) => { e.preventDefault(); onShowAgent(id); })}
                        className="transition-colors hover:text-brand"
                      >
                        {label}
                      </Link>
                    ) : (
                      label
                    )}
                  </th>
                  <td className="whitespace-nowrap py-2 pl-4 text-left">
                    <VerdictBadge verdict={row.verdict} verdict_reason={row.verdict_reason} />
                  </td>
                  <td className={cell}>{count(row.n)} of {count(own.closed)} ({percent(own.pct)})</td>
                  <td className={cell}>{percent(row.stated_avg)}</td>
                  <td className={cell}>
                    {percent(row.unattended_rate)}
                    {row.unattended_range && (
                      <span className="text-tertiary"> ({row.unattended_range.low} to {row.unattended_range.high}%)</span>
                    )}
                  </td>
                  {/* Without a verdict a gap would be read as one. */}
                  <td className={cell}>{row.verdict === 'insufficient' ? '--' : signed(row.unattended_gap)}</td>
                  <td className={cell}>{percent(row.observed_rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
      <div className="mt-2 max-w-prose space-y-1 text-xs text-tertiary">
        <p>
          A confidence predicts that the action completes without a person stepping in, so it is compared with that. The
          range in brackets is the 95% uncertainty.
        </p>
        <p>
          A verdict needs {MIN_SCORED} scored actions, {MIN_COVERAGE_PCT}% coverage, and a range that supports it.
          Overconfident and underconfident start at a gap of {GAP_THRESHOLD} points. The coverage minimum only keeps a small
          share from speaking for the agent. It does not show that the scored actions are typical.
        </p>
        {logged_after > 0 && (
          <p>
            {count(logged_after)} scored {logged_after === 1 ? 'record was' : 'records were'} logged after the action
            finished, so the confidence may be hindsight.
          </p>
        )}
        <p data-testid="calibration-verified">
          Completed means the agent reported that the action finished. It does not say that the goal was reached.{' '}
          {verified === null
            ? 'Independent checks could not be read.'
            : verified.n === 0
              ? 'No scored action had its goal checked independently.'
              : `${count(verified.n)} ${verified.n === 1 ? 'action' : 'actions'} had the goal checked independently: ${count(verified.succeeded)} reached it (${percent(verified.success_rate)}), at a stated average of ${percent(verified.stated_avg)}.`}
        </p>
      </div>
    </div>
  );
}
