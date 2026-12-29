'use client';

import { Analytics } from '@vercel/analytics/next';

/** Query parameters that act as credentials and must never reach analytics. */
const SECRET_PARAMS = ['link', 'd'];

/**
 * Page analytics with secrets removed. An approval link (`/approve?link=...`)
 * answers for whoever holds it, so its URL is never reported as it stands:
 * the first page view can fire before the page has scrubbed its own address.
 */
export function redactAnalyticsUrl(raw: string): string {
  try {
    const url = new URL(raw, 'https://placeholder.invalid');
    if (!SECRET_PARAMS.some((name) => url.searchParams.has(name)) && !url.hash) return raw;
    for (const name of SECRET_PARAMS) url.searchParams.delete(name);
    url.hash = '';
    return /^[a-z][a-z0-9+.-]*:/i.test(raw) ? url.toString() : `${url.pathname}${url.search}`;
  } catch {
    // Unparseable: report nothing rather than something that may hold a token.
    return '';
  }
}

export default function SafeAnalytics() {
  return (
    <Analytics
      beforeSend={(event) => {
        const url = redactAnalyticsUrl(event.url);
        return url ? { ...event, url } : null;
      }}
    />
  );
}
