'use client';

import { useState, useEffect, useCallback, type ElementType } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import {
  ShieldCheck, ShieldAlert, Zap, Clock, Info, ExternalLink,
  ChevronRight, ArrowRight, Code, Copy, Check, X,
  CheckCircle2, Ban, AlertTriangle,
} from 'lucide-react';
import { formatCost, formatTokens } from '../../lib/formatCost';
import { Badge } from '../../components/ui/Badge';
import { Card, CardContent } from '../../components/ui/Card';
import { AgentDefenseBadges } from '../../components/AgentDefenseCard';
import type { AgentDefense } from '../../lib/agent-defense';

interface DashClawLogoProps {
  size?: number;
  className?: string;
}

// Shared components for the replay story
const DashClawLogo = ({ size = 20, className = "" }: DashClawLogoProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className={className}>
    <path d="M12 2L4 5V11C4 16.55 7.41 21.74 12 23C16.59 21.74 20 16.55 20 11V5L12 2Z" fill="var(--color-error)" fillOpacity="0.2" stroke="var(--color-error)" strokeWidth="2" />
    <path d="M9 12L11 14L15 10" stroke="var(--color-error)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

interface ActionData {
  action_id: string;
  declared_goal: string;
  action_type: string;
  status: string;
  risk_score: number | string | null;
  reasoning: string | null;
  agent_name: string;
  agent_id: string;
  timestamp_start: string;
  verified: boolean;
  duration_ms: number | null;
  output_summary: string | null;
  cost_estimate: number;
  tokens_in: number;
  tokens_out: number;
  containment_status: string | null;
  containment_ref: string | null;
}

// Containment Verdicts lifecycle — containment_status is a separate column
// from action.status (a completed action can still be sitting in
// 'contained'/'awaiting_promotion'/'promoted'/'discarded'). 'awaiting_promotion'
// is the one state that needs an operator, hence the brand-orange cue; every
// other state pairs an icon with the label so status is never color-only.
const CONTAINMENT_CHIP: Record<string, { tone: string; label: string; icon: ElementType }> = {
  contained: { tone: 'text-info border-blue-500/30 bg-info-subtle', label: 'Contained', icon: Info },
  awaiting_promotion: { tone: 'text-brand border-brand/30 bg-brand/10', label: 'Awaiting promotion', icon: AlertTriangle },
  promoted: { tone: 'text-success border-success/30 bg-success-subtle', label: 'Promoted', icon: CheckCircle2 },
  discarded: { tone: 'text-tertiary border-white/10 bg-white/5', label: 'Discarded', icon: Ban },
};

// Evidence-first guard: the server-classified `act` a caller attached
// to guard, redacted and capped before persistence. Excerpt fields only —
// never headers/secrets (server re-redacts regardless of client scrubbing).
interface GuardAct {
  kind?: 'shell' | 'http' | 'sql' | 'file';
  command?: string;
  request?: { method?: string; url?: string; body_excerpt?: string };
  statement?: string;
  file?: { path?: string; content_excerpt?: string };
}

interface GuardDecisionContext {
  // Absent on decisions recorded before this feature shipped — render nothing,
  // not 'Declared', when absent (spec §7).
  intent_source?: 'evidence' | 'declared';
  act?: GuardAct | null;
}

// The evidence-derived risk sibling (app/lib/guard/risk.ts EvidenceDerivedBreakdown)
// — rides inside risk_breakdown, not context, alongside the rest of the risk
// derivation ledger. `mismatch` is the field name the evaluator persists (not
// `evidence_mismatch`).
interface EvidenceDerived {
  derived_action_type: string;
  mismatch: boolean;
}

interface GuardDecision {
  decision?: string;
  action_type?: string;
  created_at?: string;
  reason?: string;
  reasons?: string[];
  risk_breakdown?: {
    server_total?: number;
    template?: { name?: string; score: number } | null;
    client_reported?: number | null;
    predictive?: {
      adjustment: number;
      statistical_adjustment?: number;
      llm?: { adjustment: number } | null;
    } | null;
    final?: number;
    evidence_derived?: EvidenceDerived | null;
  } | null;
  context?: GuardDecisionContext | null;
}

// The redacted excerpt to show for an evidence-graded decision's act — one
// line, kind-specific, already capped/redacted server-side; truncated again
// here purely for on-page readability.
export function actExcerpt(act: GuardAct | null | undefined): string | null {
  if (!act) return null;
  const raw =
    act.kind === 'shell' ? act.command :
    act.kind === 'http' ? [act.request?.method, act.request?.url].filter(Boolean).join(' ') :
    act.kind === 'sql' ? act.statement :
    act.kind === 'file' ? act.file?.path :
    null;
  if (!raw) return null;
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

// Compact one-line risk composition for the story card: every escalation
// explainable in one glance without leaving the replay.
function riskCompositionLine(b: NonNullable<GuardDecision['risk_breakdown']>): string | null {
  if (b.final == null) return null;
  const signed = (n: number) => (n >= 0 ? `+${n}` : String(n));
  const parts: string[] = [`server ${b.server_total ?? 0}`];
  if (b.template) parts.push(`template ${b.template.score}`);
  if (b.client_reported != null) parts.push(`agent ${b.client_reported}`);
  const p = b.predictive;
  if (p) {
    if (p.statistical_adjustment != null || p.llm != null) {
      if (p.statistical_adjustment) parts.push(`history ${signed(p.statistical_adjustment)}`);
      if (p.llm?.adjustment) parts.push(`LLM ${signed(p.llm.adjustment)}`);
    } else if (p.adjustment) {
      parts.push(`predictive ${signed(p.adjustment)}`);
    }
  }
  return `${parts.join(' · ')} → ${b.final}`;
}

export default function PublicReplayPage() {
  const params = useParams();
  const searchParams = useSearchParams();
  const actionId = params.actionId;
  const isEmbed = searchParams.get('embed') === '1';

  const [action, setAction] = useState<ActionData | null>(null);
  const [guardDecision, setGuardDecision] = useState<GuardDecision | null>(null);
  const [defense, setDefense] = useState<AgentDefense | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [copied, setCopied] = useState(false);

  const fetchData = useCallback(async () => {
    try {
      const res = await fetch(`/api/actions/${actionId}`);
      if (!res.ok) {
        if (res.status === 404) { setError('Decision not found'); return; }
        if (res.status === 401) { setSignedOut(true); setError('Sign in to see this decision.'); return; }
        throw new Error('Failed to fetch');
      }
      const data = await res.json();

      setAction({
        action_id: data.action.action_id,
        declared_goal: data.action.declared_goal,
        action_type: data.action.action_type,
        status: data.action.status,
        risk_score: data.action.risk_score,
        reasoning: data.action.reasoning,
        agent_name: data.action.agent_name || data.action.agent_id,
        agent_id: data.action.agent_id,
        timestamp_start: data.action.timestamp_start,
        verified: data.action.verified,
        duration_ms: data.action.duration_ms,
        output_summary: data.action.output_summary,
        cost_estimate: data.action.cost_estimate,
        tokens_in: data.action.tokens_in,
        tokens_out: data.action.tokens_out,
        containment_status: data.action.containment_status || null,
        containment_ref: data.action.containment_ref || null,
      });

      setDefense(data.agent_defense || null);
      // Exact FK-linked guard decision — supersedes the legacy time-window
      // correlation below (kept only for rows without guard_decision_id).
      if (data.guard_decision) setGuardDecision(data.guard_decision);

      if (data.action.agent_id && !data.guard_decision) {
        try {
          const guardRes = await fetch(`/api/guard?agent_id=${encodeURIComponent(data.action.agent_id)}&limit=10`);
          if (guardRes.ok) {
            const guardData = await guardRes.json();
            const actionStart = new Date(data.action.timestamp_start).getTime();
            const match = (guardData.decisions || []).find((gd: GuardDecision) =>
              gd.action_type === data.action.action_type &&
              Math.abs(new Date(gd.created_at ?? '').getTime() - actionStart) <= 60000
            );
            if (match) setGuardDecision(match);
          }
        } catch { /* ignore */ }
      }
    } catch (err) {
      console.error('Failed to fetch:', err);
      setError('Could not load this decision replay.');
    } finally {
      setLoading(false);
    }
  }, [actionId]);

  useEffect(() => {
    if (actionId) fetchData();
  }, [actionId, fetchData]);

  const copyEmbed = () => {
    const url = `${window.location.origin}/replay/${actionId}?embed=1`;
    const code = `<iframe src="${url}" width="100%" height="400" frameborder="0" style="border:1px solid rgba(255,255,255,0.1); border-radius:12px;"></iframe>`;
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-surface-primary flex items-center justify-center">
        <div className="h-8 w-8 border-2 border-brand border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (error || !action) {
    return (
      <div className="min-h-screen bg-surface-primary flex flex-col items-center justify-center p-6">
        <DashClawLogo size={48} className="mb-8 opacity-20" />
        <div className="text-tertiary font-medium text-center">{error || 'Replay unavailable'}</div>
        {signedOut ? (
          <Link
            href={`/login?callbackUrl=${encodeURIComponent(`/replay/${actionId}`)}`}
            className="mt-6 rounded-lg bg-brand px-4 py-2 text-sm font-bold text-surface-primary transition-colors hover:bg-brand-hover"
          >
            Sign in
          </Link>
        ) : null}
        <Link href="/" className="mt-4 text-brand text-sm hover:underline">Back to DashClaw</Link>
      </div>
    );
  }

  const isSuccess = action.status === 'completed';
  const riskScore = parseInt(String(action.risk_score || 0), 10);

  // High-fidelity decision inference if correlation is missing in demo/edge cases
  const decisionType = guardDecision?.decision || (
    (action.status === 'failed' || action.status === 'blocked') && riskScore >= 70 ? 'block' :
    action.status === 'pending' && riskScore >= 60 ? 'require_approval' :
    'allow'
  );

  const getResultText = () => {
    if (isSuccess) return 'Action Successful';
    if (decisionType === 'block') return 'Action Prevented';
    if (decisionType === 'require_approval') return 'Approval Required';
    return 'Action Failed';
  };

  const getResultSummary = () => {
    if (action.output_summary) return action.output_summary;
    if (isSuccess) return 'No policy violations detected. Decision chain verified.';
    if (decisionType === 'block') return 'Governance runtime successfully intercepted high-risk intent.';
    if (decisionType === 'require_approval') return 'Action paused. Awaiting human operator intervention.';
    return 'Action failed during execution. See execution trace for details.';
  };

  // ─── Render ───
  return (
    <div className={`min-h-screen ${isEmbed ? 'bg-transparent' : 'bg-surface-primary'} flex flex-col items-center selection:bg-brand/30`}>

      {!isEmbed && (
        <nav className="w-full border-b border-white/5 bg-black/20 backdrop-blur-md sticky top-0 z-50">
          <div className="max-w-5xl mx-auto px-4 h-14 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <DashClawLogo size={20} />
              <span className="text-sm font-bold text-white tracking-tight">DASHCLAW REPLAY</span>
            </div>
            <div className="flex items-center gap-4">
              <button
                onClick={copyEmbed}
                className="flex items-center gap-1.5 text-[10px] font-bold text-tertiary hover:text-white transition-colors uppercase tracking-widest"
              >
                {copied ? <Check size={12} className="text-success" /> : <Code size={12} />}
                {copied ? 'Copied!' : 'Copy Embed'}
              </button>
              <Link href="/" className="text-[10px] font-bold text-brand hover:text-brand-hover transition-colors uppercase tracking-widest">
                Try DashClaw
              </Link>
            </div>
          </div>
        </nav>
      )}

      <main className={`w-full max-w-2xl px-4 ${isEmbed ? 'py-4' : 'py-12 md:py-20'}`}>

        {/* THE STORY CARD - CONCISE & SCREENSHOT FRIENDLY */}
        <div className="relative group/story">
          {/* Subtle Glow */}
          <div className="absolute -inset-0.5 bg-gradient-to-b from-brand/20 to-transparent rounded-2xl blur opacity-20 group-hover/story:opacity-30 transition-opacity" />

          <div className="relative bg-surface-secondary border border-white/[0.08] rounded-2xl overflow-hidden shadow-2xl">

            {/* Header / ID */}
            <div className="px-6 py-4 border-b border-white/[0.04] flex items-center justify-between bg-white/[0.01]">
              <div className="flex items-center gap-3">
                <span className="text-[10px] font-mono text-disabled tracking-tight">{action.action_id}</span>
              </div>
              <div className="flex items-center gap-1.5">
                {action.containment_status && CONTAINMENT_CHIP[action.containment_status] && (() => {
                  const chip = CONTAINMENT_CHIP[action.containment_status];
                  if (!chip) return null;
                  const ChipIcon = chip.icon;
                  return (
                    <div
                      className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-bold uppercase tracking-widest ${chip.tone}`}
                      title={`Containment status: ${chip.label}`}
                    >
                      <ChipIcon size={10} /> {chip.label}
                    </div>
                  );
                })()}
                {action.verified ? (
                  <div className="flex items-center gap-1 text-[9px] font-bold text-success/80 uppercase tracking-widest">
                    <ShieldCheck size={10} /> Verified Identity
                  </div>
                ) : (
                  <div className="flex items-center gap-1 text-[9px] font-bold text-disabled uppercase tracking-widest">
                    <Info size={10} /> Unsigned
                  </div>
                )}
              </div>
            </div>

            <div className="p-8 space-y-10 relative">
              {/* Connector Line */}
              <div className="absolute left-[47px] top-12 bottom-12 w-px bg-gradient-to-b from-blue-500/50 via-emerald-500/50 to-emerald-500/50 opacity-20" />

              {/* 1. THE INTENT */}
              <div className="relative flex gap-6">
                <div className="z-10 h-10 w-10 shrink-0 rounded-xl bg-info-subtle border border-blue-500/20 flex items-center justify-center text-info shadow-[0_0_15px_rgba(59,130,246,0.1)]">
                  <Zap size={20} className="fill-blue-400/20" />
                </div>
                <div>
                  <div className="text-[10px] font-black text-disabled uppercase tracking-[0.2em] mb-1">Agent Intent</div>
                  <h1 className="text-xl font-bold text-white leading-tight mb-2">{action.declared_goal}</h1>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-tertiary font-medium">Agent:</span>
                    <Link
                      href={`/decisions?agent=${action.agent_id}`}
                      target={isEmbed ? "_blank" : "_self"}
                      className="px-1.5 py-0.5 rounded bg-tertiary text-[10px] font-bold text-secondary uppercase tracking-wider hover:bg-elevated hover:text-white transition-colors cursor-pointer"
                    >
                      {action.agent_name}
                    </Link>
                  </div>
                </div>
              </div>

              {/* 2. THE GOVERNANCE */}
              <Link
                href={`/decisions/${actionId}`}
                target={isEmbed ? "_blank" : "_self"}
                className="relative flex gap-6 group/decision cursor-pointer"
              >
                <div className={`z-10 h-10 w-10 shrink-0 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center shadow-[0_0_15px_rgba(255,255,255,0.05)] transition-all group-hover/decision:scale-105 group-hover/decision:border-white/20 ${
                  decisionType === 'block' ? 'text-error border-error/30 bg-error-subtle' :
                  decisionType === 'require_approval' ? 'text-warning border-warning/30 bg-warning-subtle' :
                  'text-success border-success/30 bg-success-subtle'
                }`}>
                  {decisionType === 'block' ? <ShieldAlert size={20} /> : <ShieldCheck size={20} />}
                </div>
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <div className="text-[10px] font-black text-disabled uppercase tracking-[0.2em]">Governance Decision</div>
                    <div className="h-px flex-1 bg-white/5" />
                    <div className="flex items-center gap-1 text-[8px] font-bold text-tertiary uppercase tracking-widest opacity-0 group-hover/decision:opacity-100 transition-opacity">
                      View Details <ExternalLink size={8} />
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className={`text-2xl font-black tracking-tighter transition-transform group-hover/decision:translate-x-0.5 ${
                      decisionType === 'block' ? 'text-error' :
                      decisionType === 'require_approval' ? 'text-warning' :
                      'text-success'
                    }`}>
                      {decisionType.toUpperCase()}
                    </span>
                    <div className="px-2 py-0.5 rounded bg-white/5 border border-white/10 text-[10px] font-bold text-tertiary uppercase">
                      Risk: {action.risk_score || 0}
                    </div>
                  </div>
                  {guardDecision?.risk_breakdown && riskCompositionLine(guardDecision.risk_breakdown) && (
                    <div className="mt-2 font-mono text-[10px] text-tertiary tabular-nums">
                      {riskCompositionLine(guardDecision.risk_breakdown)}
                    </div>
                  )}
                  {(guardDecision?.reason ?? guardDecision?.reasons?.[0]) && (
                    <p className="mt-3 text-sm text-secondary italic border-l-2 border-white/5 pl-3 leading-relaxed group-hover/decision:text-secondary transition-colors">
                      &ldquo;{guardDecision?.reason ?? guardDecision?.reasons?.[0]}&rdquo;
                    </p>
                  )}
                  {guardDecision?.context?.intent_source && (
                    <div className="mt-3 flex items-start gap-2">
                      {guardDecision.context.intent_source === 'evidence' ? (
                        <ShieldCheck size={12} className="mt-0.5 shrink-0 text-success" />
                      ) : (
                        <Info size={12} className="mt-0.5 shrink-0 text-disabled" />
                      )}
                      <div className="text-xs leading-relaxed">
                        <span className="font-bold uppercase tracking-wide text-disabled">Intent source: </span>
                        <span className={guardDecision.context.intent_source === 'evidence' ? 'font-semibold text-success' : 'text-tertiary'}>
                          {guardDecision.context.intent_source === 'evidence' ? 'Evidence' : 'Declared'}
                        </span>
                        {guardDecision.context.intent_source === 'evidence' && guardDecision.context.act && (
                          <span className="ml-1.5 font-mono text-disabled">
                            [{guardDecision.context.act.kind}]{actExcerpt(guardDecision.context.act) ? ` ${actExcerpt(guardDecision.context.act)}` : ''}
                          </span>
                        )}
                        {guardDecision.risk_breakdown?.evidence_derived?.mismatch && (
                          <div className="mt-1 text-warning">
                            Declared <span className="font-mono">{action.action_type}</span>; evidence classified this as{' '}
                            <span className="font-mono">{guardDecision.risk_breakdown.evidence_derived.derived_action_type}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                  {defense && (
                    <div className="mt-3">
                      <AgentDefenseBadges defense={defense} />
                    </div>
                  )}
                </div>
              </Link>

              {/* 3. THE OUTCOME */}
              <div className="relative flex gap-6">
                <div className={`z-10 h-10 w-10 shrink-0 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center ${isSuccess ? 'text-success' : 'text-error'}`}>
                  {isSuccess ? <Check size={20} /> : (decisionType === 'block' ? <ShieldAlert size={20} /> : <X size={20} />)}
                </div>
                <div className="flex-1">
                  <div className="text-[10px] font-black text-disabled uppercase tracking-[0.2em] mb-1">Final Result</div>
                  <div className="flex items-center gap-2 mb-2 flex-wrap">
                    <span className={`text-lg font-bold tracking-tight ${isSuccess ? 'text-success' : 'text-error'} uppercase`}>
                      {getResultText()}
                    </span>
                    {action.duration_ms && (
                      <span className="text-xs text-disabled font-mono">in {(action.duration_ms/1000).toFixed(2)}s</span>
                    )}
                    {action.cost_estimate > 0 && (
                      <span className="text-xs text-disabled font-mono">
                        | {formatCost(action.cost_estimate)}
                        {(action.tokens_in > 0 || action.tokens_out > 0) && (
                          <> | {formatTokens(action.tokens_in)} in / {formatTokens(action.tokens_out)} out</>
                        )}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-secondary font-mono bg-black/40 p-3 rounded-lg border border-white/5 leading-relaxed">
                    {getResultSummary()}
                  </div>
                </div>
              </div>
            </div>

            {/* Footer / Branding */}
            <div className="px-6 py-4 border-t border-white/[0.04] bg-white/[0.01] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <DashClawLogo size={14} className="grayscale opacity-50" />
                <span className="text-[9px] font-bold text-disabled uppercase tracking-[0.2em]">Verified by DashClaw Runtime</span>
              </div>
              <div className="text-[9px] font-mono text-tertiary uppercase tracking-tighter">
                {new Date(action.timestamp_start).toLocaleDateString()} {new Date(action.timestamp_start).toLocaleTimeString()}
              </div>
            </div>
          </div>
        </div>

        {/* Action Bar */}
        {!isEmbed && (
          <div className="mt-8 flex flex-col items-center gap-6">
            <div className="flex items-center gap-3">
              <Link
                href="/approvals"
                className="px-6 py-3 bg-white text-black font-black text-xs uppercase tracking-widest rounded-xl hover:bg-zinc-200 transition-all flex items-center gap-2 shadow-lg"
              >
                Launch Console <ArrowRight size={14} />
              </Link>
              <button
                onClick={copyEmbed}
                className="px-6 py-3 bg-secondary text-secondary border border-white/10 font-black text-xs uppercase tracking-widest rounded-xl hover:text-white hover:border-white/20 transition-all flex items-center gap-2"
              >
                <Code size={14} /> {copied ? 'Code Copied' : 'Embed Replay'}
              </button>
            </div>

            <p className="text-[10px] text-disabled font-medium uppercase tracking-[0.2em] max-w-sm text-center leading-relaxed">
              DashClaw is the decision infrastructure for AI agents. Governed by Practical Systems.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
