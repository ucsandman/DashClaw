'use client';

import { useEffect, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { trackMarketingEvent } from '../lib/marketingTrack';
import { hostedTrialCtaClassName } from './hostedTrialStyles';

type Capacity = { full: boolean; active: number; max: number };

/**
 * The public hosted trial door. Pages that always offer the trial (the /stops
 * evidence pages) fall back to this when the build does not set
 * NEXT_PUBLIC_HOSTED_TRIAL_URL.
 */
export const PUBLIC_HOSTED_TRIAL_URL = 'https://hosted.dashclaw.io/connect';

export { hostedTrialCtaClassName };

/**
 * Hosted-trial hero CTA. Two render modes:
 *
 * 1. Marketing site (NEXT_PUBLIC_HOSTED_TRIAL_URL set, e.g. dashclaw.io):
 *    a plain cross-origin link to the hosted-trial instance's /connect —
 *    no capacity fetch (same-origin /api/hosted 404s here), always visible.
 * 2. The hosted instance itself (env unset, DASHCLAW_HOSTED=true): probes
 *    same-origin /api/hosted/capacity and links to /connect, where the
 *    anonymous Turnstile mint discloses the trial caps before provisioning.
 *    (Not signIn('google') — the hosted deployment has no Google provider;
 *    the Turnstile mint is the working signup path.)
 *
 * On a self-hosted instance both are absent (capacity 404s) and this renders
 * nothing, leaving the existing hero untouched.
 */
export default function HostedTrialCTA({
  variant = 'primary',
  label = 'Start a hosted trial',
  placement = 'unknown',
}: {
  variant?: 'primary' | 'secondary';
  label?: string;
  /** Where on the site this button sits, for the click event only. */
  placement?: string;
}) {
  const trialUrl = process.env.NEXT_PUBLIC_HOSTED_TRIAL_URL || '';
  const [capacity, setCapacity] = useState<Capacity | null>(null);

  useEffect(() => {
    if (trialUrl) return; // marketing mode: no probe needed
    let active = true;
    fetch('/api/hosted/capacity')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active) setCapacity(data);
      })
      .catch(() => {
        if (active) setCapacity(null);
      });
    return () => {
      active = false;
    };
  }, [trialUrl]);

  // Single-line label so the CTA row keeps one shared baseline; the trial
  // terms live in the caption the page renders under the whole row.
  const className = hostedTrialCtaClassName(variant);
  const onClick = () => trackMarketingEvent('marketing_trial_clicked', { placement });

  if (trialUrl) {
    return (
      <a href={trialUrl} onClick={onClick} className={className}>
        {label} <ArrowRight size={18} aria-hidden="true" />
      </a>
    );
  }

  // Self-host (404), fetch error, or not yet loaded: render nothing.
  if (!capacity) return null;

  if (capacity.full) {
    return (
      <span
        aria-disabled="true"
        className="px-8 py-3 rounded-lg bg-surface-tertiary border border-border-hover text-text-tertiary text-sm font-medium cursor-not-allowed inline-flex items-center gap-2"
      >
        Trials are full, check back soon
      </span>
    );
  }

  return (
    <a href="/connect" onClick={onClick} className={className}>
      {label} <ArrowRight size={18} aria-hidden="true" />
    </a>
  );
}
