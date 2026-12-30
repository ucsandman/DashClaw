'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { ArrowRight } from 'lucide-react';

import { PUBLIC_HOSTED_TRIAL_URL, hostedTrialCtaClassName } from '../HostedTrialCTA';
import { trackMarketingEvent } from '../../lib/marketingTrack';
import { STOPS_DEFAULT_SOURCE, buildStopsTrialHref, sanitizeUtmSource, utmSourceFromSearch } from './trialLink';

/** Per tab memory of the arriving utm_source, so moving between /stops pages keeps it. */
const SOURCE_STORAGE_KEY = 'dashclaw_stops_utm_source';

function readStoredSource(): string | null {
  try {
    return window.sessionStorage.getItem(SOURCE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** The source for this visit: the page URL first, then what this tab arrived with. */
function readSource(): string {
  const fromUrl = utmSourceFromSearch(window.location.search);
  if (fromUrl !== STOPS_DEFAULT_SOURCE) return fromUrl;
  return sanitizeUtmSource(readStoredSource());
}

const subscribe = () => () => {};
const serverSource = () => STOPS_DEFAULT_SOURCE;

/**
 * Trial call to action for the /stops pages. Wraps the shared hosted trial
 * button (same classes, same destination resolution as HostedTrialCTA) and
 * adds the attribution the hosted funnel reads:
 * utm_source (forwarded from the visitor's URL, default `stops`),
 * utm_medium=page and utm_campaign=stops-<slug>.
 *
 * The server render already carries a working link with the default source,
 * so the button works before hydration and without JavaScript.
 */
export default function StopsTrialCta({
  slug,
  placement,
  label = 'Start a hosted trial',
  variant = 'primary',
}: {
  /** Entry slug, or `index` on the /stops index. Becomes utm_campaign=stops-<slug>. */
  slug: string;
  /** Where on the page this button sits, for the click event only. */
  placement: string;
  label?: string;
  variant?: 'primary' | 'secondary';
}) {
  const source = useSyncExternalStore(subscribe, readSource, serverSource);

  useEffect(() => {
    const fromUrl = utmSourceFromSearch(window.location.search);
    if (fromUrl === STOPS_DEFAULT_SOURCE) return;
    try {
      window.sessionStorage.setItem(SOURCE_STORAGE_KEY, fromUrl);
    } catch {
      // Storage can be unavailable (private mode, blocked). The URL still carries the source.
    }
  }, []);

  const base = process.env.NEXT_PUBLIC_HOSTED_TRIAL_URL || PUBLIC_HOSTED_TRIAL_URL;
  const href = buildStopsTrialHref(base, slug, source);

  return (
    <a
      href={href}
      data-stops-trial-cta={placement}
      onClick={() => trackMarketingEvent('marketing_stops_trial_clicked', { slug, source, placement })}
      className={hostedTrialCtaClassName(variant)}
    >
      {label} <ArrowRight size={variant === 'primary' ? 18 : 15} aria-hidden="true" />
    </a>
  );
}
