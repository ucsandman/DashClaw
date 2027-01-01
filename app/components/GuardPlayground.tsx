'use client';

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';
import { AlertTriangle, ArrowRight, Clock, Loader2, Play, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  PLAYGROUND_ENDPOINT,
  PLAYGROUND_EXAMPLES,
  PLAYGROUND_MAX_COMMAND_LENGTH,
} from '../lib/guard-playground/shared';
import type { PlaygroundDecision, PlaygroundVerdict } from '../lib/guard-playground/shared';
import { RISK_HIGH_MIN } from '../lib/riskThresholds';

/*
 * The public guard playground on the landing page.
 *
 * A visitor types a command (or clicks an example) and sees the verdict the
 * REAL guard engine returns for it against the default pack a new install is
 * seeded with. Nothing here decides anything: every verdict, rule name and
 * reason on screen comes from POST /api/marketing/guard-playground.
 *
 * Deliberately no marketing telemetry in this component. A playground call
 * leaves no row anywhere, and that includes the funnel.
 *
 * Text from the server is rendered as React text nodes only. The engine's
 * reason can quote a fragment of what the visitor typed, so it must never
 * reach the DOM as markup.
 */

type Phase = 'idle' | 'loading' | 'result' | 'error';

interface DecisionCopy {
  label: string;
  meaning: string;
  icon: typeof ShieldCheck;
  tone: string;
}

// Brand orange marks the one outcome that needs a person. Every outcome pairs
// its color with an icon and a word, never color alone.
const DECISION_COPY: Record<PlaygroundDecision, DecisionCopy> = {
  allow: {
    label: 'Allowed',
    meaning: 'The agent runs this without being stopped. On a real install it is still recorded.',
    icon: ShieldCheck,
    tone: 'bg-status-success-subtle text-status-success border-status-success/30',
  },
  warn: {
    label: 'Allowed with a warning',
    meaning: 'The agent runs this. The warning is recorded for you to review later.',
    icon: AlertTriangle,
    tone: 'bg-status-warning-subtle text-status-warning border-status-warning/30',
  },
  require_approval: {
    label: 'Held for approval',
    meaning: 'The agent stops here. It waits until a person says yes or no, from the dashboard or a phone.',
    icon: Clock,
    tone: 'bg-brand-subtle text-brand border-border-active',
  },
  block: {
    label: 'Blocked',
    meaning: 'The agent is refused. This does not run.',
    icon: ShieldAlert,
    tone: 'bg-status-error-subtle text-status-error border-status-error/30',
  },
};

const REJECTED_MEANING =
  'The guard refused this text before checking any rules. It reads like an attempt to give the agent new instructions.';

const LABEL_CLASS = 'text-[10px] font-mono uppercase tracking-[0.18em] text-text-tertiary';

/**
 * A seeded rule is named "<pack> — <rule>". Show the two parts as separate
 * elements so the page reads cleanly; the name itself is never rewritten.
 */
export function splitRuleName(name: string): { pack: string | null; title: string } {
  const parts = name.split(/\s+[\u2014\u2013]\s+/);
  if (parts.length < 2) return { pack: null, title: name };
  return { pack: parts[0] ?? null, title: parts.slice(1).join(', ') };
}

/** Engine text, with a dash used as punctuation shown as a comma. */
export function plainReason(text: string): string {
  return text.replace(/\s+[\u2014\u2013]\s+/g, ', ');
}

function errorMessage(status: number, body: { error?: string; retry_after_seconds?: number } | null): string {
  if (status === 429) {
    const seconds = Number(body?.retry_after_seconds);
    return Number.isFinite(seconds) && seconds > 0
      ? `That is a lot of tries. Wait ${seconds} seconds and run it again.`
      : 'That is a lot of tries. Wait a minute and run it again.';
  }
  if (body?.error === 'command_too_long') {
    return `Keep the command under ${PLAYGROUND_MAX_COMMAND_LENGTH} characters.`;
  }
  if (body?.error === 'command_required') return 'Type a command first.';
  return 'The playground is not answering right now. Try again in a moment.';
}

export default function GuardPlayground() {
  const [command, setCommand] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [verdict, setVerdict] = useState<PlaygroundVerdict | null>(null);
  const [ranCommand, setRanCommand] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => () => inFlight.current?.abort(), []);

  async function run(text: string) {
    const trimmed = text.trim();
    if (!trimmed) {
      setVerdict(null);
      setError('Type a command first.');
      setPhase('error');
      return;
    }

    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;

    setPhase('loading');
    setError(null);
    setRanCommand(trimmed);

    try {
      const res = await fetch(PLAYGROUND_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: trimmed }),
        signal: controller.signal,
      });
      const body = await res.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!res.ok || !body || typeof body.decision !== 'string' || !(body.decision in DECISION_COPY)) {
        setVerdict(null);
        setError(errorMessage(res.status, body));
        setPhase('error');
        return;
      }
      setVerdict(body as PlaygroundVerdict);
      setPhase('result');
    } catch {
      if (controller.signal.aborted) return;
      setVerdict(null);
      setError(errorMessage(0, null));
      setPhase('error');
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(command);
  }

  function runExample(example: string) {
    setCommand(example);
    void run(example);
  }

  const loading = phase === 'loading';

  return (
    <section
      id="guard-playground"
      aria-labelledby="guard-playground-heading"
      className="py-20 px-6 border-t border-border scroll-mt-20"
    >
      <div className="max-w-4xl mx-auto">
        <div className="max-w-2xl mb-8">
          <p className="text-[11px] font-mono uppercase tracking-[0.2em] text-text-tertiary mb-3">
            The real guard, no signup
          </p>
          <h2
            id="guard-playground-heading"
            className="text-2xl sm:text-3xl font-bold tracking-tight text-text-primary [text-wrap:balance]"
          >
            Type a command. See what the guard decides.
          </h2>
          <p className="mt-3 text-text-secondary leading-relaxed">
            Agents run commands like these while you are away. This box asks the
            real DashClaw guard, using the starter rules every new install gets.
            Your command is only read. It never runs, and nothing is saved.
          </p>
        </div>

        <div className="rounded-2xl border border-border bg-surface-secondary overflow-hidden shadow-[0_0_0_1px_rgba(255,255,255,0.05),0_30px_90px_rgba(0,0,0,0.55)]">
          <form onSubmit={handleSubmit} className="p-5 border-b border-border bg-surface-tertiary">
            <label htmlFor="guard-playground-command" className={`block mb-2 ${LABEL_CLASS}`}>
              A command your agent might run
            </label>
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="flex-1 min-w-0 flex items-center gap-2.5 rounded-lg border border-border bg-surface-primary px-3 transition-colors focus-within:border-border-active focus-within:ring-2 focus-within:ring-brand/30">
                <span className="font-mono text-base text-text-tertiary select-none" aria-hidden="true">$</span>
                <input
                  id="guard-playground-command"
                  name="command"
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  maxLength={PLAYGROUND_MAX_COMMAND_LENGTH}
                  placeholder="git push --force origin main"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="flex-1 min-w-0 bg-transparent py-3 font-mono text-base text-text-primary placeholder:text-text-disabled focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={loading}
                className={[
                  'inline-flex items-center justify-center gap-2 px-6 py-3 rounded-lg text-base font-bold transition-colors whitespace-nowrap',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-tertiary',
                  loading
                    ? 'bg-brand/60 text-surface-primary cursor-not-allowed'
                    : 'bg-brand text-surface-primary hover:bg-brand-hover',
                ].join(' ')}
              >
                {loading ? (
                  <>
                    <Loader2 size={18} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    Checking
                  </>
                ) : (
                  <>
                    <Play size={18} aria-hidden="true" />
                    Run
                  </>
                )}
              </button>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <span className="text-xs text-text-tertiary mr-1">Or try one</span>
              {PLAYGROUND_EXAMPLES.map((example) => (
                <button
                  key={example.command}
                  type="button"
                  onClick={() => runExample(example.command)}
                  aria-label={`Try the command ${example.command}`}
                  className="max-w-full px-3 py-1.5 rounded-md border border-border bg-surface-secondary font-mono text-xs text-text-secondary text-left break-all transition-colors hover:border-border-hover hover:text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/60"
                >
                  {example.command}
                </button>
              ))}
            </div>
          </form>

          <div className="p-5" aria-live="polite" aria-busy={loading}>
            <div className={`mb-3 ${LABEL_CLASS}`}>What the guard decided</div>

            {phase === 'idle' ? (
              <p className="rounded-xl border border-dashed border-border bg-surface-primary/40 p-5 text-sm text-text-tertiary leading-relaxed">
                Pick an example or type your own command, then press Run. The
                guard&apos;s answer shows up here.
              </p>
            ) : null}

            {phase === 'loading' ? (
              <p className="rounded-xl border border-border bg-surface-primary/40 p-5 text-sm text-text-secondary flex items-center gap-3">
                <Loader2 size={16} className="text-brand animate-spin motion-reduce:animate-none" aria-hidden="true" />
                Asking the guard
              </p>
            ) : null}

            {phase === 'error' && error ? (
              <p
                role="alert"
                className="rounded-xl border border-status-error/30 bg-status-error-subtle p-5 text-sm text-text-primary"
              >
                {error}
              </p>
            ) : null}

            {phase === 'result' && verdict ? <VerdictPanel verdict={verdict} command={ranCommand} /> : null}
          </div>
        </div>

        <p className="mt-5 text-sm text-text-tertiary leading-relaxed max-w-2xl">
          This is the same guard engine and the same starter rules as a new
          install. One thing a typed command cannot show: the starter rules
          also hold an agent writing to secret files such as{' '}
          <code className="font-mono text-xs text-text-secondary">.env</code>.
          That check reads the file path from the agent&apos;s tool call.
        </p>
      </div>
    </section>
  );
}

function VerdictPanel({ verdict, command }: { verdict: PlaygroundVerdict; command: string }) {
  const copy = DECISION_COPY[verdict.decision];
  const Icon = copy.icon;
  const meaning = verdict.rejected_before_evaluation ? REJECTED_MEANING : copy.meaning;
  const risk = typeof verdict.risk_score === 'number' ? verdict.risk_score : null;
  const ranUnstopped = verdict.decision === 'allow' && verdict.policies.length === 0;
  const fallbackReason = verdict.policies.every((p) => !p.reason) ? verdict.reason : null;

  return (
    <div
      data-testid="guard-playground-verdict"
      data-decision={verdict.decision}
      className="rounded-xl border border-border bg-surface-primary/40 overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-border flex flex-wrap items-start gap-x-4 gap-y-3">
        <span className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border ${copy.tone}`}>
          <Icon size={20} aria-hidden="true" />
        </span>
        <div className="flex-1 min-w-[12rem]">
          <p className="text-lg font-semibold text-text-primary leading-tight">{copy.label}</p>
          <p className="mt-1 text-sm text-text-secondary leading-relaxed">{meaning}</p>
        </div>
        {risk !== null ? (
          <span className="font-mono text-xs text-text-tertiary tabular-nums whitespace-nowrap pt-1">
            Risk {risk} of 100
          </span>
        ) : null}
      </div>

      <dl className="px-5 py-5 grid grid-cols-1 sm:grid-cols-[9.5rem_1fr] gap-x-6 gap-y-4 text-sm">
        <dt className={`pt-0.5 ${LABEL_CLASS}`}>Command</dt>
        <dd className="min-w-0 font-mono text-xs text-text-secondary break-all">{command}</dd>

        <dt className={`pt-0.5 ${LABEL_CLASS}`}>Rule that matched</dt>
        <dd className="min-w-0 space-y-3">
          {verdict.policies.length === 0 ? (
            <p className="text-text-secondary leading-relaxed">
              {verdict.rejected_before_evaluation
                ? 'No rule was checked.'
                : `None of the ${verdict.rules_checked} starter rules matched this.`}
              {ranUnstopped && risk !== null && risk >= RISK_HIGH_MIN ? (
                <>
                  {' '}
                  The guard scored it as high risk, but the starter rules only
                  hold a short list of disasters, so this one runs. You can add
                  your own rule for it after you install.
                </>
              ) : null}
            </p>
          ) : (
            verdict.policies.map((policy) => {
              const { pack, title } = splitRuleName(policy.name);
              return (
                <div key={policy.id}>
                  <p className="font-medium text-text-primary break-words">{title}</p>
                  {pack ? <p className="mt-0.5 text-xs text-text-tertiary">{pack}</p> : null}
                  {policy.reason ? (
                    <p className="mt-1.5 text-text-secondary leading-relaxed break-words">
                      {plainReason(policy.reason)}
                    </p>
                  ) : null}
                </div>
              );
            })
          )}
          {fallbackReason ? (
            <p className="text-text-secondary leading-relaxed break-words">{plainReason(fallbackReason)}</p>
          ) : null}
        </dd>

        <dt className={`pt-0.5 ${LABEL_CLASS}`}>Read as</dt>
        <dd className="min-w-0 text-text-secondary">
          {verdict.evaluated_as === 'sql' ? 'A SQL statement' : 'A shell command'}
        </dd>
      </dl>

      <div className="px-5 py-4 border-t border-border">
        <Link
          href="/self-host"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-brand hover:text-brand-hover transition-colors"
        >
          Put this guard in front of your own agent <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
