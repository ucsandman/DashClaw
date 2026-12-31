// app/lib/policy-shapes.ts
// Action "shapes" — the shared coordinate system for allow_grant matching and
// review-feed grouping. A shape is (action_type, normalized target prefix):
// URLs normalize to their host; file paths group by their first two segments.

import { RISK_HIGH_MIN } from './riskThresholds';
import { readAsDestructive } from './grantable';
import { pathInFolder, readScope, scopeFolder, scopeText } from './rule-scope';

export interface ActionShape {
  action_type: string;
  target_prefix: string | null;
  /** Stable grouping key: `${action_type}::${target_prefix ?? ''}` */
  key: string;
  /** Human label for the review feed, e.g. "api → api.stripe.com". */
  label: string;
}

/** URL → hostname (port-stripped); anything else → trimmed string; empty → null. */
export function normalizeTarget(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) {
    try {
      return new URL(t).hostname || null;
    } catch {
      return t;
    }
  }
  return t;
}

export function shapeKey(actionType: string, targetPrefix: string | null): string {
  return `${actionType}::${targetPrefix ?? ''}`;
}

/**
 * May this shape become an allow_grant?
 *
 * A grant must name WHAT it covers. grantMatches() below returns true for any
 * action of the type when rules.target_prefix is absent, so a target-less grant
 * silently nullifies every require_approval policy for that action type — the
 * F1 finding of the governance gap audit 2026-08-05, where one org had
 * accumulated 19 of them.
 *
 * This is the ONE place that rule lives. The review verdict route rejects what
 * this returns false for, and the /policies triage inbox uses it to not offer
 * the verb at all — a button whose only outcome is a 400 is not a choice.
 * Whitespace counts as absent: `prefixMatches` fails closed on it, so a grant
 * scoped to " " would be a dead row that reads as a resolved one.
 *
 * "Non-empty" was too weak on its own. Target extraction is a heuristic over
 * arbitrary command text, and on 2026-08-16 it had minted live grants scoped to
 * `=` and to a backticked `Date.now()` — shell fragments, not targets. A grant
 * is a standing authorization, so junk scope is worse than no scope: it reads
 * as a resolved, deliberate decision in the ledger while matching nothing (or,
 * with a short enough prefix, far too much). Extraction will always occasionally
 * produce debris; this is the trust boundary that refuses to mint from it.
 *
 * Deliberately narrow — it rejects only what cannot be a target under any OS,
 * never merely unusual paths. `C:\Program Files (x86)\app` keeps its parens.
 */
export function shapeIsGrantable(targetPrefix: string | null | undefined): boolean {
  if (typeof targetPrefix !== 'string') return false;
  const trimmed = targetPrefix.trim();
  if (trimmed.length === 0) return false;
  // Pure punctuation (`=`, `--`, `|`) names nothing.
  if (!/[a-z0-9]/i.test(trimmed)) return false;
  // Command substitution is unambiguously a shell fragment: no filesystem path,
  // host or URL contains a backtick or `$(`.
  if (trimmed.includes('`') || trimmed.includes('$(')) return false;
  return true;
}

// A hostname segment: labels joined by dots, no leading dot, no drive colon.
// `github.com` and `api.stripe.com` match; `.next`, `C:`, `Users`, `..` do not.
const HOST_SEGMENT_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/i;

// A path segment that means "one folder up": two dots, also when encoded (even
// more than once), padded with the dots and spaces that Windows drops, or
// followed by a parameter that some web servers drop.
const PARENT_SEGMENT_RE = /^\s*(?:\.|%(?:25)*2e){2}[.\s]*(?:;.*)?$/i;

function stepsUp(path: string): boolean {
  return path.split(/[\\/]|%(?:25)*(?:2f|5c)/i).some((segment) => PARENT_SEGMENT_RE.test(segment));
}

/**
 * Reduce a URL-ish path to `host/first-segment/` so deep trees group sanely.
 *
 * ONLY hosts shorten. Collapsing a FILESYSTEM path to its first two segments
 * is a grant-widening bug: `C:/Users/sandm/Documents` became `C:/Users/`, and
 * because a grant's target_prefix is a prefix match, a single approval on one
 * file under the profile authorized every action of that type across the whole
 * user tree. Live repro 2026-08-11 on my-dashclaw.vercel.app: grant
 * gp_02ad86b4b16645fb94e4667d, `security -> C:/Users/`, which downgraded the
 * risk-100 require_approval rail to allow for anything under C:/Users.
 * (Backslash paths never hit this because targetPrefixOf only shortens when
 * the target contains `/` — the bug fired exactly on forward-slash targets.)
 *
 * Filesystem paths now keep their exact target, which is the tighten-only
 * direction: a grant covers what was approved and nothing more.
 */
function pathPrefix(p: string): string {
  const parts = p.split('/').filter(Boolean);
  if (parts.length <= 2) return p;
  if (p.startsWith('/')) return p;
  if (!HOST_SEGMENT_RE.test(parts[0] ?? '')) return p;
  // `my.dir/../x` shortened to two segments would name the folder above my.dir.
  if (stepsUp(p)) return p;
  return `${parts[0]}/${parts[1]}/`;
}

/** Reduce a normalized target to its grouping prefix (hosts stay whole, paths shorten). */
export function targetPrefixOf(normalized: string | null): string | null {
  if (!normalized) return null;
  return normalized.includes('/') ? pathPrefix(normalized) : normalized;
}

interface GrantRules {
  action_type?: unknown;
  target_prefix?: unknown;
  expires_at?: unknown;
  /** Precedent grants only — see PRECEDENT_ELIGIBLE below. */
  precedent_flags?: unknown;
}

interface GrantContext {
  action_type?: unknown;
  declared_action_type?: unknown;
  target?: unknown;
  write_paths?: unknown;
  act?: unknown;
  /** SERVER-SET-ONLY (guard/types.ts). Never populated from request input. */
  evidence_flags?: unknown;
  /** SERVER-SET-ONLY as well. */
  evidence_action_types?: unknown;
}

/** Default grant lifetime (F1, governance gap audit 2026-08-05): grants
 *  accumulated for months with no expiry and silently nullified every
 *  require_approval policy in the org. New grants are stamped with an
 *  explicit rules.expires_at at creation; legacy grants age out from their
 *  row's created_at. */
export const GRANT_DEFAULT_TTL_DAYS = 30;

/**
 * Default risk ceiling for a grant with no explicit rules.max_risk.
 *
 * Missing means RISK_HIGH_MIN, NOT unlimited. Without this, a grant minted at
 * risk 20 keeps downgrading require_approval for a matching action at ANY
 * score for the rest of its TTL — a grant on one scratchpad file would clear
 * the approval gate on a risk-95 act against that same file. Defaulting to
 * unlimited would also leave that hole open indefinitely for grants created
 * before the ceiling existed, since nothing ever rewrites an old grant's rules.
 *
 * This TIGHTENS existing grants. Intended and safe direction, and bounded:
 * grants are target-scoped, and every legacy one ages out within
 * GRANT_DEFAULT_TTL_DAYS of its created_at.
 */
export const GRANT_DEFAULT_MAX_RISK = RISK_HIGH_MIN;

/**
 * A grant's risk ceiling. Anything not a sane 0-100 number falls back.
 *
 * Absent is checked BEFORE coercion: Number(null) and Number('') are both 0,
 * and 0 is a legitimate ceiling meaning "covers nothing". Coercing first would
 * silently turn a missing field into the strictest possible grant, which reads
 * to an operator as "my grant stopped working" for no visible reason.
 */
export function grantMaxRisk(rules: { max_risk?: unknown }): number {
  const raw = rules?.max_risk;
  if (raw === null || raw === undefined || raw === '') return GRANT_DEFAULT_MAX_RISK;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) return GRANT_DEFAULT_MAX_RISK;
  return n;
}

/** Does this grant reach an action scored `riskScore`? Ceiling is exclusive. */
export function grantCoversRisk(rules: { max_risk?: unknown }, riskScore: number): boolean {
  return (Number(riskScore) || 0) < grantMaxRisk(rules);
}

/**
 * When this grant stops applying. rules.expires_at (ISO string, stamped at
 * creation since v5.8.0) wins; a legacy grant without one expires — version-hardcode-allowed
 * GRANT_DEFAULT_TTL_DAYS after its row's created_at. Returns null only when
 * neither is available (synthetic rows in tests) — those never expire, but
 * every real guard_policies row carries created_at.
 */
export function grantExpiresAt(rules: GrantRules, createdAt?: unknown): Date | null {
  if (typeof rules.expires_at === 'string' && rules.expires_at) {
    const d = new Date(rules.expires_at);
    if (!Number.isNaN(d.getTime())) return d;
  }
  if (createdAt != null) {
    const c = new Date(createdAt as string | number | Date);
    if (!Number.isNaN(c.getTime())) {
      return new Date(c.getTime() + GRANT_DEFAULT_TTL_DAYS * 24 * 60 * 60 * 1000);
    }
  }
  return null;
}

/** True when the grant's lifetime has lapsed (never true without expiry info). */
export function grantIsExpired(rules: GrantRules, createdAt?: unknown, now: Date = new Date()): boolean {
  const exp = grantExpiresAt(rules, createdAt);
  return exp != null && exp.getTime() <= now.getTime();
}

/** Boundary-aware prefix match: hosts match exactly or as a dot-separated
 *  subdomain suffix; paths match exactly or at a `/` segment boundary.
 *  Empty prefixes never match (fail closed). */
export function prefixMatches(prefix: string, candidate: string): boolean {
  if (!prefix || !candidate) return false;
  if (candidate === prefix) return true;
  if (prefix.includes('/')) {
    const withSlash = prefix.endsWith('/') ? prefix : `${prefix}/`;
    return candidate.startsWith(withSlash);
  }
  // host semantics: grant for stripe.com also covers api.stripe.com
  return candidate.endsWith(`.${prefix}`);
}

const WEB_ADDRESS_RE = /^\s*https?:\/\//i;
// Any scheme, e.g. postgres. Two letters or more, so `C://Users` stays a path.
const FULL_ADDRESS_RE = /^\s*[a-z][a-z0-9+.-]+:\/\//i;
// An address without its scheme: localhost or a name with a dot, then a port or a folder.
const BARE_ADDRESS_RE = /^\s*(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)\.?(?::\d+)?(?:[/?#]|\s*$)/i;

/**
 * Read a web address, or null when it cannot be read or when programs disagree
 * about its host. With a backslash or a space before the first slash, or with
 * two `@`, the host read here may not be the host the request reaches.
 */
function parseWebAddress(text: string): URL | null {
  const authority = /^\s*https?:\/\/([^/?#]+)/i.exec(text)?.[1];
  if (!authority || /[\\\s]/.test(authority) || authority.split('@').length > 2) return null;
  try {
    return new URL(text.trim());
  } catch {
    return null;
  }
}

/** The address of the request an http act carries. */
function requestOf(context: GrantContext): unknown {
  const act = context.act as { kind?: unknown; request?: { url?: unknown } | null } | null | undefined;
  return act?.kind === 'http' ? act.request?.url : undefined;
}

/** Every file a file act names. An act that only reads is not copied into write_paths. */
function filesOf(context: GrantContext): unknown[] {
  const act = context.act as { kind?: unknown; file?: { path?: unknown; paths?: unknown } | null } | null | undefined;
  if (act?.kind !== 'file' || !act.file) return [];
  return [act.file.path, ...(Array.isArray(act.file.paths) ? act.file.paths : [])];
}

/** A parsed host is lowercase, so the host in a prefix has to be too. */
function lowerHost(prefix: string): string {
  return prefix.replace(/^[^/]+/, (host) => host.toLowerCase());
}

// With more parts than this, nobody can say which one is the host.
const MAX_HOST_PARTS = 32;

interface AddressReading {
  /** The host alone, and with each port it may stand for. */
  hosts: string[];
  path: string;
}

function withoutLastDots(host: string): string {
  let end = host.length;
  while (host[end - 1] === '.') end -= 1;
  return host.slice(0, end);
}

/**
 * Every host this address could reach, or null when there are too many to tell.
 * When parseWebAddress cannot settle the host, every part of the address that
 * could be the host is read.
 */
function readAddress(address: string): AddressReading[] | null {
  const text = address.replace(/[\t\r\n]/g, '').trim();
  // One slash at the start means a path on a host the address does not name.
  if (/^\/(?![\\/])/.test(text)) return [];
  const [start = '', authority = ''] = /^(?:https?:|[a-z][a-z0-9+.-]*:(?=[\\/]))?[\\/]*([^/?#]*)/i.exec(text) ?? [];
  const parts = parseWebAddress(text) ? [] : [...new Set(authority.split(/[\\@\s]+/).filter(Boolean))];
  if (parts.length > MAX_HOST_PARTS) return null;
  // A rule may name the port that the address leaves out. An address without a
  // scheme could use either.
  const usualPorts = /^(?:https|wss):/i.test(text) ? [443] : /^(?:http|ws):/i.test(text) ? [80] : [80, 443];
  const rest = text.slice(start.length);
  const readings: AddressReading[] = [];
  for (const part of ['', ...parts]) {
    const reading = part ? `http://${part}${rest}` : text;
    if (!URL.canParse(reading)) {
      if (part) readings.push({ hosts: [part.split(':')[0]!.toLowerCase()], path: '' });
      continue;
    }
    const url = new URL(reading);
    const host = withoutLastDots(url.hostname);
    // The parts are read as http, where URL drops a port 80 that was written.
    const ports = url.port || /:0*80$/.test(part) ? [url.port || 80] : usualPorts;
    readings.push({ hosts: [host, ...ports.map((port) => `${host}:${port}`)], path: url.pathname });
  }
  return readings;
}

/**
 * Could this request reach the host, or the folder of a host, that one of these
 * scopes names?
 *
 * For rules that RESTRICT, so doubt counts as yes.
 */
function requestMatches(scopes: string[], address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const readings = readAddress(address);
  return readings === null || scopes.map(lowerHost).some((scope) => readings.some(({ hosts, path }) =>
    // Only a scope with a folder is about the path. Without this, a host rule
    // would fire on a path that ends like the host.
    hosts.some((host) => prefixMatches(scope, scope.includes('/') ? `${host}${path}` : host))));
}

/**
 * Does this guard context's target, any write path, any file in its act or the
 * request in its act match a target prefix?
 *
 * For rules that RESTRICT. One match is reason enough for a rule to fire. Never
 * use it to permit something: see targetPrefixCovers.
 */
export function targetPrefixMatches(prefix: string, context: GrantContext): boolean {
  // The scope as it is written, then what it says when it is read as a host.
  const scope = readScope(prefix);
  const asText = [...new Set([prefix, scopeText(prefix), ...(scope?.isHost ? [scope.address] : [])])];
  const asAddress = [...new Set([...asText, ...(scope ? [scope.address] : [])])];
  const folder = scopeFolder(prefix);

  return requestMatches(asAddress, requestOf(context)) || namesIn(context).some((name) => {
    const text = normalizeTarget(name) ?? '';
    if (asText.some((reading) => prefixMatches(reading, text))) return true;
    if (FULL_ADDRESS_RE.test(name)) return requestMatches(asAddress, name);
    return (folder !== null && pathInFolder(folder, name)) || (BARE_ADDRESS_RE.test(name) && requestMatches(asText, name));
  });
}

/** Everything a call says it touches: its target, its write paths and the files in its act. */
function namesIn(context: GrantContext): string[] {
  const paths = Array.isArray(context.write_paths) ? context.write_paths : [];
  return [context.target, ...paths, ...filesOf(context)].filter((name): name is string => typeof name === 'string');
}

/**
 * Does the part of a target below the prefix step back up?
 *
 * prefixMatches compares text, so it cannot tell that such a path may end up
 * outside the folder. Resolving the steps would not settle it either, because a
 * folder on the way can be a link. Steps inside the prefix itself are fine: the
 * person agreed to that text.
 */
function stepsUpBelow(prefix: string, target: string): boolean {
  if (target === prefix) return false;
  return stepsUp(target.startsWith(prefix) ? target.slice(prefix.length) : target);
}

/** Is this one target or write path inside a grant's prefix? */
function entryCovered(prefix: string, entry: unknown): boolean {
  if (!prefix || typeof entry !== 'string') return false;
  const name = entry.trim();
  if (WEB_ADDRESS_RE.test(name)) {
    const url = parseWebAddress(name);
    // Reducing an address to its host hides steps up in the rest of it. As a
    // request that is harmless, as a file path it is not, and the entry does
    // not say which of the two it is.
    return url !== null && !stepsUp(name) && prefixMatches(prefix, url.hostname);
  }
  // prefixMatches lets a host cover its subdomains. A file name has dots too,
  // so without a web address around it only the exact name is covered.
  if (!prefix.includes('/')) return name === prefix;
  return prefixMatches(prefix, name) && !stepsUpBelow(prefix, name);
}

/** Is the request an http act carries inside a grant's prefix? */
function requestCovered(prefix: string, address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const url = parseWebAddress(address);
  if (!url) return entryCovered(prefix, address);
  const permitted = lowerHost(prefix);
  // `host` is the hostname with a port that is not the default.
  return prefixMatches(permitted, url.hostname) || permitted === url.host
    || [url.hostname, url.host].some((host) => entryCovered(permitted, `${host}${url.pathname}`));
}

/**
 * Is EVERYTHING this guard context touches inside a target prefix?
 *
 * For grants, which PERMIT. A grant names what a person agreed to, so one file
 * inside it says nothing about the other files in the same call. Until
 * 2026-12-30 grants used targetPrefixMatches, and "don't ask again" for one
 * file cleared the approval for every file written alongside it. An entry
 * nobody can read is not covered, and neither is a call that names nothing or
 * a path that steps back up below the prefix.
 *
 * The request in an http act counts as well. The target beside it is only what
 * the caller calls it. So do the files in a file act: the guard adds the files
 * it writes to write_paths, but not one it only reads.
 */
export function targetPrefixCovers(prefix: string, context: GrantContext): boolean {
  const request = requestOf(context);
  const sendsRequest = (context.act as { kind?: unknown } | null | undefined)?.kind === 'http';
  if (sendsRequest && !requestCovered(prefix, request)) return false;
  if (!filesOf(context).every((path) => entryCovered(prefix, path))) return false;
  const target = context.target ?? '';
  const paths = context.write_paths ?? [];
  if (!Array.isArray(paths)) return false;
  if (!paths.every((path) => entryCovered(prefix, path))) return false;
  if (typeof target === 'string' && !target.trim()) return paths.length > 0;
  // The guard copies the request into an empty target. There a step up in the
  // address is harmless, because it cannot be a file path.
  if (typeof request === 'string' && target === request) return prefixMatches(prefix, normalizeTarget(request) ?? '');
  return entryCovered(prefix, target);
}

/** Does an allow_grant's shape match this guard context? */
export function grantMatches(rules: GrantRules, context: GrantContext): boolean {
  // No grant applies across a reclassification (F1, governance gap audit
  // 2026-08-05): when the evidence fold swapped the evaluation onto a derived
  // action_type (declared_action_type records the original), the declared
  // intent and the observed act disagree — a grant scoped to either single
  // type cannot cover both, and letting one match is how a policy written on
  // `post` was downgraded by a grant on `api` (live repro
  // act_gd_a710f056c50d4eb8). Restrictive policies match through the swap;
  // permissive grants fail closed on it.
  if (
    typeof context.declared_action_type === 'string'
    && context.declared_action_type
    && context.declared_action_type !== context.action_type
  ) {
    return false;
  }
  if (typeof rules.action_type !== 'string' || rules.action_type !== context.action_type) {
    return false;
  }
  // `vercel domains buy x.com && psql -c "drop table x"` is a purchase as well:
  // a grant for one type says nothing about the other.
  if (Array.isArray(context.evidence_action_types) && context.evidence_action_types.some((type) => type !== rules.action_type)) {
    return false;
  }
  // Precedent grants are scoped by the SERVER's own evidence flag set, never by
  // an operator-supplied target prefix. This branch is entered only when the
  // field is present, so every pre-existing grant behaves byte-identically.
  if (rules.precedent_flags !== undefined && rules.precedent_flags !== null) {
    return precedentGrantMatches(rules.precedent_flags, context);
  }
  if (rules.target_prefix === undefined || rules.target_prefix === null) return true;
  return targetPrefixCovers(String(rules.target_prefix), context);
}

/**
 * Does this grant name something in the call, but not all of it? Only used to
 * say so in the decision record. Without it the operator sees a live grant, a
 * matching file, and an approval request that nothing explains.
 */
export function grantCoversOnlyPart(rules: GrantRules, context: GrantContext): boolean {
  return typeof rules.target_prefix === 'string'
    // The request alone does not count, or a call with nothing else in it
    // would be described as partly covered.
    && namesIn(context).some((name) => prefixMatches(rules.target_prefix as string, normalizeTarget(name) ?? ''))
    && !grantMatches(rules, context)
    && grantMatches({ ...rules, target_prefix: undefined }, context);
}

// ── Precedent grants ────────────────────────────────────────────────────────
// A precedent is an ordinary allow_grant whose scope is an exact
// server-computed evidence flag set instead of a target prefix. It exists so a
// shape the operator has personally waved through many times stops asking —
// without ever becoming the kind of open-ended authorization that
// `security -> C:/Users/` was (see pathPrefix above for that live incident).
//
// Three structural safety properties, in order of importance:
//
//  1. CLOSED ALLOWLIST. A shape not enumerated in PRECEDENT_ELIGIBLE can never
//     be learned, at any approval count, by any code path. Adding an entry is a
//     deliberate, reviewed act — not something evidence can do on its own.
//  2. EXACT FLAG-SET EQUALITY. A superset never matches. An act carrying any
//     additional property (a protected target, a privilege escalation) is a
//     different kind of act and falls outside the precedent by construction.
//  3. SERVER-AUTHORED SCOPE. The flags come from context.evidence_flags, which
//     validate() strips from client input (guard/types.ts). A compromised agent
//     cannot describe itself into a precedent's scope.
//
// ADMISSION RULE for PRECEDENT_ELIGIBLE, recorded so future edits are held to
// it: a shape may be listed only if its worst case over EVERY input the
// classifier grades into it is recoverable by re-running a build command, AND
// its flag set alone proves workspace-boundedness.
export const PRECEDENT_ELIGIBLE: ReadonlySet<string> = new Set([
  // `regenerable_artifact` is set only when EVERY delete target passes
  // isRegenerableArtifactTarget (guard/evidence.ts), which rejects globs,
  // absolute paths, `~`, drive-qualified paths and `..`. So this shape is
  // workspace-bounded BY CONSTRUCTION and needs no separate reach classifier.
  'cleanup|destructive,regenerable_artifact',
]);

// Redundant denylist. PRECEDENT_ELIGIBLE alone is sufficient — this is a second
// gate so that ADDING a bad entry above is not enough to open a hole by itself.
export const NEVER_PRECEDENTED: ReadonlySet<string> = new Set([
  'protected_target', 'device_write', 'interpreter_destructive', 'remote_exec',
  'secret_exposure', 'sensitive_path', 'privilege', 'deploy', 'vcs_dangerous',
  // Real money never earns a standing relaxation: every purchase is its own
  // exact-amount approval (spend gap 2026-09-04).
  'spend',
  // The guard engine's stop effects (2026-12-29). `effect_stop` rides on
  // every act the engine says a human should see first, so it alone keeps
  // all of them out; the two named ones are the classes whose pack lines are
  // ungrantable (a secret leaving the machine, the guard switched off or the
  // machine changed for later) and stay listed by name so that removing the
  // umbrella flag could not open them.
  'effect_stop',
  'effect_secret_send', 'effect_secret_read',
  'effect_guard_tamper', 'effect_persist', 'effect_system',
  'effect_spend',
  // `psql -c '\\! …'` runs any program.
  'shell_escape',
]);

/** Precedent grant lifetime. Deliberately shorter than GRANT_DEFAULT_TTL_DAYS:
 *  a learned relaxation should have to re-earn itself. */
export const PRECEDENT_TTL_DAYS = 14;

/** Sorted, de-duplicated, non-empty string flags — or null when malformed. */
export function normalizeFlags(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const clean = raw.filter((f): f is string => typeof f === 'string' && f.length > 0);
  if (clean.length === 0) return null;
  return [...new Set(clean)].sort();
}

/** Stable precedent identity: `${action_type}|${sorted,flags}`. */
export function precedentKey(actionType: string, flags: string[]): string {
  return `${actionType}|${[...flags].sort().join(',')}`;
}

/** May this (action_type, flag set) EVER become a precedent? */
export function precedentEligible(actionType: string, flags: string[]): boolean {
  if (flags.some((f) => NEVER_PRECEDENTED.has(f))) return false;
  return PRECEDENT_ELIGIBLE.has(precedentKey(actionType, flags));
}

function precedentGrantMatches(rawGrantFlags: unknown, context: GrantContext): boolean {
  const grantFlags = normalizeFlags(rawGrantFlags);
  if (!grantFlags) return false;
  // No server-classified flags on this call means no evidence that it is the
  // learned shape. Fail closed rather than fall through to a looser check.
  const actFlags = normalizeFlags(context.evidence_flags);
  if (!actFlags) return false;
  const actionType = typeof context.action_type === 'string' ? context.action_type : '';
  // Re-checked at MATCH time, not only at creation: narrowing the allowlist
  // must retire already-stored precedents immediately, without a migration.
  if (!precedentEligible(actionType, grantFlags)) return false;
  if (grantFlags.length !== actFlags.length) return false;
  return grantFlags.every((f, i) => f === actFlags[i]);
}

// ── Command shape ───────────────────────────────────────────────────────────
// A coarse identity for "the same KIND of command", used by the shape-level
// interruption budget (2026-08-16 incident). extractDecisionShape below keys on
// (action_type, target_prefix), which is right for file writes and useless for
// shell commands — a hundred different `git log` invocations across ten repos
// share no target prefix, so they never group. This keys on the command verb
// instead, which is what actually repeats.
//
// Deliberately coarse: `git log` — not the flags, not the repo, not the range.
// The operator's judgment "I do not need to approve git log" is about the verb,
// and a key that changed with every `--since` value would never reach a budget.

/** Command words that only ever wrap the real command. */
const SHAPE_WRAPPER_WORDS = new Set([
  'cd', 'sudo', 'env', 'time', 'nohup', 'exec', 'command',
  'rtk', 'proxy', 'npx', 'pnpm', 'bunx', 'dotenv',
  'bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd',
]);

/** Prefixes the hooks put on declared_goal to name the tool that ran. */
const SHAPE_TOOL_PREFIX = /^(bash|powershell|pwsh|shell|mcp|edit|write|read|task|webfetch|glob|grep)\s*:\s*/i;

/**
 * Coarse command identity for a declared_goal, or null when nothing usable
 * can be read out of it (which means "never budget this" — fail toward
 * governing).
 *
 * Non-shell tools keep their own identity: `MCP: foo__bar` → `mcp:foo__bar`,
 * `Edit: C:\x\y.ts` → `edit`. Shell goals reduce to the first one or two bare
 * command words with wrappers stripped, so `rtk proxy npx biome check .`
 * and `biome check src/` share the key `biome check`.
 */
export function commandShapeKey(declaredGoal: unknown): string | null {
  if (typeof declaredGoal !== 'string') return null;
  const trimmed = declaredGoal.trim();
  if (!trimmed) return null;

  const prefixMatch = trimmed.match(SHAPE_TOOL_PREFIX);
  const tool = prefixMatch?.[1] ? prefixMatch[1].toLowerCase() : null;
  const body = prefixMatch ? trimmed.slice(prefixMatch[0].length).trim() : trimmed;

  // A named tool invocation IS its own shape — there is no command line to parse.
  if (tool === 'mcp') {
    const name = body.split(/\s+/)[0];
    return name ? `mcp:${name.toLowerCase()}` : null;
  }
  if (tool && tool !== 'bash' && tool !== 'powershell' && tool !== 'pwsh' && tool !== 'shell') {
    return tool;
  }

  // Bare command words only: no flags (-x), no paths (/ \ :), no quotes, no
  // substitutions. Those are the parts that vary run to run.
  const words: string[] = [];
  for (const raw of body.split(/[\s;|&()]+/)) {
    if (!/^[a-z][a-z0-9_.-]*$/i.test(raw)) continue;
    const w = raw.toLowerCase();
    if (SHAPE_WRAPPER_WORDS.has(w)) continue;
    words.push(w);
    if (words.length === 2) break;
  }
  if (words.length === 0) return null;
  return words.join(' ');
}

// One program with its arguments. Anything that can start a second one, or send
// output to a file, is more than the shape says.
const MORE_THAN_ONE_COMMAND = /[;&|<>`\n\r]|\$[({]/;
const RUNS_ITS_ARGUMENT = /(?:^|[\s/\\])(?:ba|z|da|k)?sh(?:\.exe)?\s|(?:^|[\s/\\])(?:powershell|pwsh|cmd)(?:\.exe)?\s|(?:^|\s)(?:eval|source|xargs)\s/i;

/**
 * The shape exception that covers this request, or null. "Stop asking about
 * `npm run`" is about what runs, so the shape comes from the act when there is
 * one: the goal line is the agent's own text. Where the guard read the act as
 * destructive, the act must also be that one command and nothing else.
 */
export function exceptedShape(
  rules: { shape_exceptions?: unknown },
  context: { declared_goal?: unknown; act?: unknown; evidence_flags?: unknown },
): string | null {
  const exceptions = Array.isArray(rules.shape_exceptions) ? rules.shape_exceptions : [];
  if (exceptions.length === 0) return null;
  const act = context.act as { kind?: unknown; command?: unknown; tool?: { name?: unknown } } | null | undefined;
  const command = act?.kind === 'shell' && typeof act.command === 'string' ? act.command : null;
  const shape = commandShapeKey(command === null ? context.declared_goal : `Bash: ${command}`);
  if (!shape || !exceptions.includes(shape)) return null;
  if (command !== null) {
    if (readAsDestructive(context) && (MORE_THAN_ONE_COMMAND.test(command) || RUNS_ITS_ARGUMENT.test(command))) return null;
  } else if (act) {
    // The goal of any other act must name that kind of act, and the tool that is called.
    const goal = String(context.declared_goal);
    if (!SHAPE_TOOL_PREFIX.test(goal) || /^(bash|powershell|pwsh|shell)\s*:/i.test(goal.trim())) return null;
    const called = typeof act.tool?.name === 'string' ? act.tool.name.toLowerCase() : '';
    const plainName = (name: string) => name.replace(/^(mcp:)?(mcp__)?/, '').replace(/__|\/|\./g, ' ');
    if (shape.startsWith('mcp:') && plainName(shape) !== plainName(called)) return null;
  }
  return shape;
}

/** Shape of a stored guard_decisions row (action_type column + context JSON text). */
export function extractDecisionShape(row: { action_type?: unknown; context?: unknown }): ActionShape {
  const actionType = typeof row.action_type === 'string' && row.action_type ? row.action_type : 'unknown';
  let target: string | null = null;
  if (typeof row.context === 'string' && row.context) {
    try {
      const ctx = JSON.parse(row.context) as { target?: unknown };
      target = normalizeTarget(typeof ctx.target === 'string' ? ctx.target : null);
    } catch {
      target = null;
    }
  }
  const prefix = targetPrefixOf(target);
  return {
    action_type: actionType,
    target_prefix: prefix,
    key: shapeKey(actionType, prefix),
    label: prefix ? `${actionType} → ${prefix}` : actionType,
  };
}
