/**
 * Sanitiser for `observed_effect`: what the agent's machine saw when it ran a
 * command in a throwaway copy of the workspace with the network cut.
 *
 * Two rules decide everything here.
 *
 *  1. It never produces a validation error. The hook treats a 400 from
 *     POST /api/guard as a hard block, so a preview with a typo in it must not
 *     stop the tool call it was trying to describe. An effect that cannot be
 *     read is dropped, and the call is judged as if no preview had run.
 *  2. Dropping part of an effect never makes it look better. If a finding was
 *     unreadable or over the cap, the result is marked `partial`, and a partial
 *     preview can never be judged harmless (app/lib/guard/effect.ts).
 *
 * The client's own `verdict` is not kept. The server judges the findings itself.
 *
 * Every output object is built key by key from fixed names or from names that
 * passed DETAIL_KEY_RE, so a `__proto__` or `constructor` key in the payload
 * has nowhere to land.
 *
 * Idempotent on purpose: evaluateGuard runs it again on contexts that were
 * stored earlier (the execution claim re-evaluates one), and the second pass
 * must return the same object.
 *
 * Plain JS on purpose: app/lib/validate.js imports it, and Turbopack will not
 * map a .js to .ts import from a .js importer. A leaf with one leaf import, so
 * it is safe in the edge middleware bundle that validate.js is part of.
 */

import { stripUnstorableString } from './pg-text.js';

export const EFFECT_MAX_FINDINGS = 24;
export const EFFECT_MAX_PATHS = 5;
const MAX_PATH_CHARS = 200;
const MAX_REASON_CHARS = 60;
const MAX_DETAIL_CHARS = 160;
const MAX_DETAIL_KEYS = 12;
const MAX_COUNT = 1_000_000_000;

const STATUSES = ['observed', 'partial', 'unavailable'];
const CODE_RE = /^[a-z][a-z0-9_]{0,47}$/;
const DETAIL_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
// `constructor` and `prototype` pass DETAIL_KEY_RE; `__proto__` does not.
const RESERVED_KEYS = new Set(['constructor', 'prototype']);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => (Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined);

/**
 * One line of readable text. Control characters and line breaks become a
 * space. Invisible format characters (right to left overrides, zero width
 * joiners) are removed, so a file name cannot pose as a different one on the
 * approval card.
 */
function text(value, max) {
  if (typeof value !== 'string') return '';
  const clean = stripUnstorableString(value.slice(0, max * 4))
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .trim();
  return stripUnstorableString(clean.slice(0, max)).trim();
}

/** A whole number of zero or more, or undefined when the value is not a number. */
function count(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return undefined;
  return Math.max(0, Math.min(Math.trunc(value), MAX_COUNT));
}

function exitCode(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(-MAX_COUNT, Math.min(Math.trunc(value), MAX_COUNT));
}

/** Flat object of scalars. Nested values and odd keys are left out. */
function detail(value) {
  if (!isObject(value)) return undefined;
  const out = {};
  let kept = 0;
  for (const key of Object.keys(value)) {
    if (kept >= MAX_DETAIL_KEYS) break;
    if (!DETAIL_KEY_RE.test(key) || RESERVED_KEYS.has(key)) continue;
    const item = value[key];
    if (typeof item === 'boolean') out[key] = item;
    else if (typeof item === 'number' && Number.isFinite(item)) {
      out[key] = Math.max(-MAX_COUNT, Math.min(item, MAX_COUNT));
    } else if (typeof item === 'string') out[key] = text(item, MAX_DETAIL_CHARS);
    else continue;
    kept += 1;
  }
  return kept > 0 ? out : undefined;
}

/** One finding, or null when it has no readable code. */
function finding(value) {
  if (!isObject(value)) return null;
  const code = own(value, 'code');
  if (typeof code !== 'string' || !CODE_RE.test(code)) return null;
  const out = { code };
  const total = count(own(value, 'count'));
  if (total !== undefined) out.count = total;
  const rawPaths = own(value, 'paths');
  if (Array.isArray(rawPaths)) {
    const paths = rawPaths.slice(0, EFFECT_MAX_PATHS).map((p) => text(p, MAX_PATH_CHARS)).filter(Boolean);
    if (paths.length > 0) out.paths = paths;
  }
  const extra = detail(own(value, 'detail'));
  if (extra) out.detail = extra;
  return out;
}

/**
 * The stored form of a client's `observed_effect`, or null when the value is
 * absent or cannot be read as one. Never throws.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
export function sanitizeObservedEffect(raw) {
  try {
    if (!isObject(raw)) return null;
    let status = own(raw, 'status');
    if (!STATUSES.includes(status)) return null;

    const rawFindings = own(raw, 'findings');
    const listed = Array.isArray(rawFindings) ? rawFindings : [];
    const findings = listed.slice(0, EFFECT_MAX_FINDINGS).map(finding).filter(Boolean);
    const timedOut = own(raw, 'timed_out') === true;
    const lostSome = findings.length !== listed.length
      || (rawFindings !== undefined && !Array.isArray(rawFindings));
    if (status === 'observed' && (lostSome || timedOut)) status = 'partial';

    const out = { v: 1, status };
    const method = text(own(raw, 'method'), MAX_REASON_CHARS);
    if (method) out.method = method;
    const network = text(own(raw, 'network'), MAX_REASON_CHARS);
    if (network) out.network = network;
    out.exit_code = exitCode(own(raw, 'exit_code'));
    out.timed_out = timedOut;
    for (const key of ['run_ms', 'duration_ms', 'overhead_ms']) {
      const ms = count(own(raw, key));
      if (ms !== undefined) out[key] = ms;
    }
    const reason = text(own(raw, 'reason'), MAX_REASON_CHARS);
    if (reason) out.reason = reason;
    const note = text(own(raw, 'detail'), MAX_DETAIL_CHARS);
    if (note) out.detail = note;
    const changed = own(raw, 'changed');
    if (isObject(changed)) {
      out.changed = {
        created: count(own(changed, 'created')) ?? 0,
        modified: count(own(changed, 'modified')) ?? 0,
        deleted: count(own(changed, 'deleted')) ?? 0,
      };
    }
    out.findings = findings;
    return out;
  } catch {
    // A payload that cannot even be read (a throwing getter in a test double)
    // is the same as no preview.
    return null;
  }
}
