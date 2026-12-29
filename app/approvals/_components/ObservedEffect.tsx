import Link from 'next/link';
import { AlertTriangle, Check, EyeOff } from 'lucide-react';
import type { ObservedEffect as ObservedEffectData, EffectPreviewOutcome } from '../../lib/guard/effect-preview';

// Effect preview (RFC 2026-12-29): what the hook SAW the command do when it ran
// it in a throwaway snapshot. Shared by the /approvals card, the phone page
// /approve and the decision detail so the three read one block.
//
// Every sentence here was built by the hook from counted observations and
// arrives normalized, capped and redacted (app/lib/guard/effect-preview.ts).
// This component adds no claim of its own: it never predicts from the command
// text, and when nothing could be observed it says exactly that.

const MAX_SHOWN_EFFECTS = 5;

type Tone = 'error' | 'success' | 'warning';

// Literal class strings so Tailwind can see them. Status tokens only.
const TONE: Record<Tone, { box: string; icon: string }> = {
  error: { box: 'border-error/40 bg-error/10', icon: 'text-error' },
  success: { box: 'border-success/30 bg-success/10', icon: 'text-success' },
  warning: { box: 'border-warning/30 bg-warning/10', icon: 'text-warning' },
};

const VERDICT_WORD: Record<Tone, string> = {
  error: 'Harm observed',
  success: 'No harm observed',
  warning: 'Not fully observed',
};

/**
 * Harmful reads as error, a fully observed harmless effect as success, and
 * everything else (unknown, partial, unavailable) as warning: a harmless
 * verdict on something that was not fully observed must not wear green.
 */
function toneOf(effect: ObservedEffectData): Tone {
  if (effect.status !== 'unavailable' && effect.verdict === 'harmful') return 'error';
  if (effect.status === 'observed' && effect.verdict === 'harmless') return 'success';
  return 'warning';
}

function capitalise(sentence: string): string {
  const s = sentence.trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// The API already normalized the object. This is the last line of defence for
// a hand-built or historical payload: render nothing rather than crash a card.
function asEffect(value: unknown): ObservedEffectData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.status !== 'string' || typeof v.verdict !== 'string') return null;
  return {
    v: 1,
    status: v.status as ObservedEffectData['status'],
    verdict: v.verdict as ObservedEffectData['verdict'],
    headline: typeof v.headline === 'string' ? v.headline : '',
    effects: Array.isArray(v.effects)
      ? (v.effects as unknown[]).filter(
          (e): e is ObservedEffectData['effects'][number] =>
            !!e && typeof e === 'object' && typeof (e as { text?: unknown }).text === 'string',
        )
      : [],
    limits: Array.isArray(v.limits) ? (v.limits as unknown[]).filter((l): l is string => typeof l === 'string') : [],
    applies_snapshot: v.applies_snapshot === true,
  };
}

function ToneIcon({ tone, className }: { tone: Tone; className: string }) {
  const Icon = tone === 'error' ? AlertTriangle : tone === 'success' ? Check : EyeOff;
  return <Icon size={14} className={className} aria-hidden="true" />;
}

export default function ObservedEffect({
  effect: raw,
  outcome,
  showPassPolicy = false,
  className = '',
}: {
  effect: unknown;
  /** `_risk_breakdown._effect_preview.action`, for a decided action's detail. */
  outcome?: EffectPreviewOutcome['action'] | null;
  /** On a pending card: point at the policy that lets harmless effects pass. */
  showPassPolicy?: boolean;
  className?: string;
}) {
  const effect = asEffect(raw);
  if (!effect) return null;
  const tone = toneOf(effect);
  const t = TONE[tone];
  const unavailable = effect.status === 'unavailable';
  const limits = effect.limits.length > 0
    ? effect.limits
    : unavailable
      ? ['The effect preview did not run for this command.']
      : [];
  const shown = unavailable ? [] : effect.effects.slice(0, MAX_SHOWN_EFFECTS);
  // Only where the policy could really have let this one pass.
  const offerPass = showPassPolicy && tone === 'success' && effect.applies_snapshot === true;
  const hidden = unavailable ? 0 : effect.effects.length - shown.length;

  return (
    <section
      aria-label="Observed effect"
      data-testid="observed-effect"
      data-verdict={effect.verdict}
      data-status={effect.status}
      className={`rounded-lg border px-3 py-2.5 ${t.box} ${className}`}
    >
      {!unavailable && (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-tertiary">
            <span>Observed in a throwaway copy</span>
            <span className={`inline-flex items-center gap-1 ${t.icon}`}>
              <ToneIcon tone={tone} className="shrink-0" />
              {VERDICT_WORD[tone]}
            </span>
            {outcome === 'lowered' && <span className="text-secondary">Passed after preview</span>}
            {outcome === 'raised' && <span className="text-secondary">Asked because of this</span>}
          </div>
          {effect.headline.trim() && (
            <p className={`mt-1.5 break-words text-white ${tone === 'error' ? 'text-base font-semibold' : 'text-sm font-medium'}`}>
              {capitalise(effect.headline)}
            </p>
          )}
          {shown.length > 0 && (
            <ul className="mt-1.5 space-y-1">
              {shown.map((e, i) => (
                <li
                  key={`${e.kind}-${i}`}
                  className={`break-words text-sm ${e.severity === 'harm' ? 'text-primary' : 'text-secondary'}`}
                >
                  {capitalise(e.text)}
                </li>
              ))}
            </ul>
          )}
          {hidden > 0 && (
            <p className="mt-1 text-xs text-tertiary">
              {hidden} more observed {hidden === 1 ? 'effect' : 'effects'} not shown.
            </p>
          )}
        </>
      )}
      {limits.map((limit) => (
        <p
          key={limit}
          className={`flex items-start gap-2 break-words text-sm text-secondary ${unavailable ? '' : 'mt-1.5'}`}
        >
          <EyeOff size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            <span className="font-medium text-warning">Could not observe.</span> {capitalise(limit)}
          </span>
        </p>
      ))}
      {offerPass && (
        <p className="mt-1.5 text-xs text-tertiary">
          You are asked even when no harm was seen.{' '}
          <Link href="/policies" className="text-secondary underline underline-offset-2 hover:text-primary">
            Add an Effect Preview Pass policy
          </Link>{' '}
          to let these run without asking.
        </p>
      )}
    </section>
  );
}
