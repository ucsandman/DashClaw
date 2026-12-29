/**
 * Where /login sends the browser after a successful sign-in.
 *
 * The middleware sends an unauthenticated visitor to
 * `/login?callbackUrl=<the page they asked for>`; the OAuth consent page
 * (`/api/oauth/authorize?...`) relies on this to get the user back to the
 * consent screen after Google. Only a same-origin path is honored, so the
 * parameter can never become an open redirect: anything else falls back to
 * /approvals, the historical default. Resolved through the URL constructor
 * because browsers normalize `\` to `/` (a bare leading-slash check passes
 * `/\evil.com`, which navigates cross-origin) — same rule as the `next`
 * param on the one-time-token path (`sameOriginPath`).
 */
export const DEFAULT_POST_LOGIN_PATH = '/approvals';

/**
 * `raw` as a path on this site, or null. The result is checked as well as the
 * input: `/.//evil.com` is same-origin but resolves to the path `//evil.com`,
 * which the browser then reads as another host.
 */
export function sameOriginPath(raw: string | null, origin: string): string | null {
  if (!raw || !raw.startsWith('/')) return null;
  try {
    const { origin: resolvedOrigin, pathname, search, hash } = new URL(raw, origin);
    if (resolvedOrigin !== origin || pathname.startsWith('//')) return null;
    return pathname + search + hash;
  } catch {
    return null;
  }
}

export function postLoginPath(search: string, origin: string): string {
  const path = sameOriginPath(new URLSearchParams(search).get('callbackUrl'), origin);
  return !path || /^\/login(?:[?#]|$)/.test(path) ? DEFAULT_POST_LOGIN_PATH : path;
}
