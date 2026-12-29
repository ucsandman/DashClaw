'use strict';

/**
 * Loaded with NODE_OPTIONS=--require into a LOCAL hosted mode server only (see
 * hosted-local.mjs). The hosted middleware talks to its database over
 * Neon's HTTP driver, which cannot reach a plain Postgres. This sends calls to
 * a made up *.neon.tech.invalid host to a loopback stand in, and leaves every
 * other call alone.
 *
 * It works at the undici dispatcher, because the edge sandbox the middleware
 * runs in carries its own copy of fetch and ignores a patched global one.
 * With HOSTED_LOCAL_STANDIN unset it does nothing.
 */

const target = process.env.HOSTED_LOCAL_STANDIN || '';
if (/^http:\/\/127\.0\.0\.1:\d+$/.test(target)) {
  const KEY = Symbol.for('undici.globalDispatcher.1');
  const redirected = (opts) => /\.neon\.tech\.invalid$/.test(String(opts.origin || ''));
  const wrap = (inner) => new Proxy(inner, {
    get(obj, prop) {
      if (prop === 'dispatch') {
        return (opts, handler) => obj.dispatch(redirected(opts) ? { ...opts, origin: target } : opts, handler);
      }
      const value = obj[prop];
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
  // Node creates its dispatcher lazily on the first fetch.
  fetch('data:,').catch(() => {});
  const current = globalThis[KEY];
  if (!current) throw new Error('hosted-local-preload: no undici dispatcher to wrap on this Node version');
  globalThis[KEY] = wrap(current);
}
