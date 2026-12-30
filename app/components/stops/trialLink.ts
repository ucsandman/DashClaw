/**
 * Builds the hosted trial link for the /stops pages. The shape is fixed by the
 * data contract so the hosted funnel can attribute a trial to the page (and to
 * the post) that produced it:
 *
 *   <trial url>?utm_source=<source>&utm_medium=page&utm_campaign=stops-<slug>
 *
 * `source` is the utm_source the visitor arrived with, when there is one, so a
 * visitor who came from a post keeps that post's source. Otherwise it is
 * `stops`.
 */

export const STOPS_DEFAULT_SOURCE = 'stops';
export const STOPS_UTM_MEDIUM = 'page';

const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Accepts only a short token. Anything else falls back to the default source. */
export function sanitizeUtmSource(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  return SOURCE_PATTERN.test(value) ? value : STOPS_DEFAULT_SOURCE;
}

/** Reads utm_source from a location.search string. */
export function utmSourceFromSearch(search: string | null | undefined): string {
  if (!search) return STOPS_DEFAULT_SOURCE;
  try {
    return sanitizeUtmSource(new URLSearchParams(search).get('utm_source'));
  } catch {
    return STOPS_DEFAULT_SOURCE;
  }
}

export function stopsCampaign(slug: string): string {
  return `stops-${slug}`;
}

export function buildStopsTrialHref(baseUrl: string, slug: string, source: string = STOPS_DEFAULT_SOURCE): string {
  const params = new URLSearchParams({
    utm_source: sanitizeUtmSource(source),
    utm_medium: STOPS_UTM_MEDIUM,
    utm_campaign: stopsCampaign(slug),
  });
  const hashIndex = baseUrl.indexOf('#');
  const base = hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : baseUrl.slice(hashIndex);
  const joiner = base.includes('?') ? '&' : '?';
  return `${base}${joiner}${params.toString()}${hash}`;
}
