'use client';

import { Check, Target } from 'lucide-react';
import { Card, CardHeader, CardContent } from './ui/Card';
import { explainRiskBreakdown } from '../lib/risk-explanation';

/**
 * Shows how a decision's risk score was reached, from the guard's saved
 * _risk_breakdown. The competing scores are a group with the highest one
 * marked, because the guard takes the highest and never adds them. Only the
 * numbers that are really added appear in the sum. The logic and its edge
 * cases live in lib/risk-explanation.ts.
 */
export default function RiskBreakdownPanel({ breakdown }: { breakdown: unknown }) {
  const risk = explainRiskBreakdown(breakdown);
  if (!risk) return null;
  const { scores, tied, adjustments, how, final, gaps } = risk;
  const several = scores.length > 1;

  return (
    <Card hover={false}>
      <CardHeader title="How the risk score was set" icon={Target} />
      <CardContent>
        {scores.length > 0 && (
          <section>
            <h3 className="text-xs font-semibold text-white">
              {several ? 'DashClaw takes the highest of these scores' : 'The starting score'}
            </h3>
            {several && <p className="mt-0.5 text-[11px] text-tertiary">They are compared, not added together.</p>}
            <ul className="mt-2 space-y-1">
              {scores.map((s) => (
                <li
                  key={s.key}
                  data-highest={s.highest}
                  className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs ${
                    several && s.highest ? 'border-white/20 bg-white/5' : 'border-transparent'
                  }`}
                >
                  <div className="min-w-0">
                    <span className={several && s.highest ? 'font-semibold text-white' : 'text-secondary'}>{s.label}</span>
                    {several && s.highest && (
                      <span className="ml-2 inline-flex items-center gap-1 text-[11px] font-semibold text-white">
                        <Check size={12} aria-hidden="true" />
                        {tied ? 'Tied for highest' : 'Highest'}
                      </span>
                    )}
                    {s.detail && <div className="mt-0.5 break-words text-[11px] text-tertiary">{s.detail}</div>}
                  </div>
                  <span className={`shrink-0 font-mono tabular-nums ${several && s.highest ? 'font-semibold text-white' : 'text-tertiary'}`}>
                    {s.score}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {adjustments.length > 0 && (
          <section className="mt-4">
            <h3 className="text-xs font-semibold text-white">Then it adjusts that score</h3>
            <ul className="mt-2 space-y-1">
              {adjustments.map((a) => (
                <li key={a.label} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <span className="text-secondary">{a.label}</span>
                    {a.detail && <div className="mt-0.5 break-words text-[11px] text-tertiary">{a.detail}</div>}
                  </div>
                  <span className="shrink-0 font-mono tabular-nums text-secondary">{a.amount}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <div className="mt-3 flex items-center justify-between gap-3 border-t border-border px-3 pt-3">
          <div className="min-w-0 text-xs">
            <span className="font-semibold text-white">Final score</span>
            {how && <span className="ml-2 font-mono tabular-nums text-secondary">{how}</span>}
          </div>
          <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-white">{final}</span>
        </div>

        {gaps.map((gap) => (
          <p key={gap} className="mt-2 px-3 text-[11px] text-warning">{gap}</p>
        ))}
      </CardContent>
    </Card>
  );
}
