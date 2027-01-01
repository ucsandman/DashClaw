/**
 * Client-side helper for posting marketing-funnel events to
 * /api/marketing/event. Designed to be cheap and fire-and-forget:
 *
 * - Uses navigator.sendBeacon when available so the request survives
 *   page navigation (important for the hero CTA, which navigates away
 *   the moment the button is clicked).
 * - Falls back to fetch with keepalive when sendBeacon is unavailable.
 * - Swallows errors. Marketing telemetry must never break the page.
 *
 * Server-side import is harmless; the function checks for window before
 * touching browser APIs and is a no-op outside the browser.
 *
 * Clicks, copies and demo runs also go to Vercel Web Analytics, so they can be
 * read next to the page views. Visit and section-view events stay here only:
 * Vercel already counts page views. Where Web Analytics is not mounted (a self
 * hosted install off Vercel) that second call does nothing.
 */

import { track } from '@vercel/analytics';

const ENDPOINT = '/api/marketing/event';

type EventValue = string | number | boolean;

/** Web Analytics takes flat values only. */
function flatProperties(properties?: Record<string, unknown> | null): Record<string, EventValue> {
  const flat: Record<string, EventValue> = {};
  for (const [key, value] of Object.entries(properties ?? {})) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') flat[key] = value;
  }
  return flat;
}

export function trackMarketingEvent(
  event: string,
  properties?: Record<string, unknown> | null,
): void {
  if (typeof window === 'undefined') return;

  if (!/_(visited|viewed)$/.test(event)) {
    try {
      track(event, flatProperties(properties));
    } catch {
      // Same rule as below: telemetry never breaks the page.
    }
  }

  const body = JSON.stringify({
    event,
    properties: properties && typeof properties === 'object' ? properties : {},
  });

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      const sent = navigator.sendBeacon(ENDPOINT, blob);
      if (sent) return;
    }
    void fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry failures must never propagate.
  }
}
