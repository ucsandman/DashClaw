/**
 * ALL module-level mutable state for the guard engine lives here: the policy,
 * risk-template, predictive-settings and org-halt caches, their invalidation
 * hooks, and the loaders that fill them. `__resetGuardCaches()` clears every
 * one of them, so tests can provably reset the whole guard's mutable state
 * (see __tests__/unit/guard-hotpath.test.js and guard-halt-cache.test.js).
 */

import { baseAgentId } from '../agent-identity-resolve';
import type { GuardSql, PolicyRow } from './types';
import type { CalibrationSettings, CalibrationState } from './calibration';
import { parseCalibrationSettings } from './calibration';
// Constants only; posture/loosening imports policy-shapes + policy-tuning/engine,
// neither of which reaches back into guard/ (verified: no cycle).
import { INTERRUPTION_BUDGET_DEFAULTS } from '../posture/loosening';

// Hot-path caches (pattern: middleware apiKeyCache). Guard is invoked on every
// governed tool call; policies and the predictive-risk settings change rarely.
// TTL is short (≤60s per the enforcement contract) and policy mutations
// invalidate eagerly via invalidateGuardPolicyCache().
const GUARD_CACHE_TTL_MS = 30_000;

// Policies do NOT ride the 30s TTL: eager invalidation only reaches the
// instance that served the policy write, so on multi-instance deploys a warm
// lambda kept enforcing the OLD policy set for up to 30s (observed live
// 2026-08-13: a freshly created require_approval policy answered `allow` with
// zero matched policies until another instance's cache expired). Same
// rationale and bound as the halt cache below: cross-instance policy lag is
// held at human-reaction scale (~3s) for ≤1 policy query per org per 3s per
// instance. Pinned by guard-hotpath.test.js ("ANOTHER instance").
const POLICY_CACHE_TTL_MS = 3_000;
const policyCache = new Map<string, { rows: PolicyRow[]; expires: number }>();
export interface OrgHaltState {
  halted: boolean;
  actor?: string;
  reason?: string;
  at?: string;
}

const predictiveSettingsCache = new Map<string, { enabled: boolean; threshold: number; expires: number }>();
const riskTemplateCache = new Map<string, { rows: Array<Record<string, unknown>>; expires: number }>();

// Calibrated interruption controller (calibration.ts). Settings ride the same
// single settings read as the predictive cache; the θ/e-process state row is
// loaded lazily ONLY when the controller mode is shadow|active, so the
// default-off path costs zero extra round trips.
const calibrationSettingsCache = new Map<string, { settings: CalibrationSettings; expires: number }>();
const calibrationStateCache = new Map<string, { state: CalibrationState | null; expires: number }>();

// The org kill switch gets its OWN short cache, not the 30s settings TTL:
// /api/halt invalidates eagerly only on the instance that served the request,
// so on multi-instance deploys the other warm lambdas honor a halt only when
// their cache expires. 3s bounds that cross-instance lag at human-reaction
// scale while keeping the hot path at ≤1 halt query per org per 3s per
// instance. Pinned by __tests__/unit/guard-halt-cache.test.js.
const HALT_CACHE_TTL_MS = 3_000;
const orgHaltCache = new Map<string, { halt: OrgHaltState | null; expires: number }>();

/**
 * Operator-set approval pause: while `until` is in the future, require_approval
 * verdicts proceed instead of queueing for a human (see applyApprovalPause in
 * evaluate.ts for what it deliberately does NOT cover). Shares the halt cache's
 * 3s TTL rather than the 30s settings TTL, for the same reason: RESUMING
 * governance is a safety action and must not lag a warm instance by half a
 * minute. It rides the settings read halt already forces, so it costs no extra
 * round trip.
 */
export const APPROVAL_PAUSE_KEY = 'DASHCLAW_APPROVAL_PAUSE';
export interface ApprovalPauseState {
  /** ISO timestamp. The pause is inert once this passes — expiry is evaluated
   *  on every read, so a stale cache entry can never extend it. */
  until: string;
  actor?: string | null;
  reason?: string | null;
  at?: string | null;
}
const approvalPauseCache = new Map<string, { pause: ApprovalPauseState | null; expires: number }>();

/**
 * Interruption budget (2026-08-16 incident): the set of policy ids currently
 * interrupting past the org's sustainable rate. See applyInterruptionBudget in
 * evaluate.ts for what it does with them, and deriveBudgetProposals in
 * posture/loosening.ts for why volume alone is the right signal.
 *
 * Its own 60s TTL, longer than every other cache here. This is the one guard
 * input that is a rolling AGGREGATE rather than a config row: the query scans a
 * 24h slice of guard_decisions, so it must not run per governed call. 60s of
 * staleness costs at most a minute of extra interruptions on a rule that has
 * already fired 50+ times — nothing safety-relevant, because the budget can
 * only ever DEMOTE require_approval to warn, never allow anything.
 */
export const INTERRUPTION_BUDGET_KEY = 'DASHCLAW_INTERRUPTION_BUDGET';
const INTERRUPT_BUDGET_CACHE_TTL_MS = 60_000;
const interruptBudgetCache = new Map<string, { ids: Set<string>; expires: number }>();
/** Same contract, keyed on commandShapeKey() instead of policy id. */
const shapeBudgetCache = new Map<string, { keys: Set<string>; expires: number }>();

/**
 * External policy verdict provider config (RFC 2026-08-13-external-policy-
 * verdict-input, #219). Rides the shared category-general settings read on the
 * 30s TTL — provider config changes rarely and a stale entry only delays a
 * config edit, never a decision (the posture applies either way). URL and
 * auth token are decrypted here, once per cache fill, not per guard call.
 */
export interface ExternalVerdictConfig {
  enabled: boolean;
  url: string | null;
  authToken: string | null;
  /** Parsed from EXTERNAL_VERDICT_TIMEOUT_MS, clamped 100..5000. */
  timeoutMs: number;
  /** Unavailability posture — anything but explicit 'fail_open' is fail_closed. */
  posture: 'fail_closed' | 'fail_open';
  /** Display/provenance id: EXTERNAL_VERDICT_PROVIDER, else the URL host. */
  providerId: string;
  /**
   * Applicability scope (#219 follow-up): exact action_types the provider
   * governs, from EXTERNAL_VERDICT_ACTION_TYPES (comma-separated). null =
   * no filter — every act is in scope, the original behavior. A scoped
   * provider is never called (and no posture applies) for acts outside it.
   */
  actionTypes: string[] | null;
  /**
   * 'unset' — not enabled, or no URL value was ever saved (nothing to run).
   * 'unreadable' — enabled AND a stored URL value exists but could not be
   * decrypted (e.g. after an ENCRYPTION_KEY rotation). 'ready' — usable. The guard
   * (runExternalVerdict) treats 'unreadable' like a failed call: it applies
   * the org's posture and attaches evidence, never a silent local-only skip.
   */
  configState: 'unset' | 'unreadable' | 'ready';
}
export const EXTERNAL_VERDICT_TIMEOUT_DEFAULT_MS = 1_200;
const DISABLED_EXTERNAL_VERDICT_CONFIG: ExternalVerdictConfig = {
  enabled: false, url: null, authToken: null,
  timeoutMs: EXTERNAL_VERDICT_TIMEOUT_DEFAULT_MS, posture: 'fail_closed', providerId: 'external',
  actionTypes: null,
  configState: 'unset',
};
const externalVerdictCache = new Map<string, { cfg: ExternalVerdictConfig; expires: number }>();

// Deviation detection pre-gate (RFC 2026-08-11-plan-deviation-events §8): the
// overwhelmingly common case — an agent with no live plan — must cost a cache
// hit and zero queries on the guard hot path. Keyed org:agent (the first
// two-arg cache here). 30s staleness only delays detection COVERAGE after a
// plan approval, never a decision — the detector is an observation (D3), so
// a stale `false` loses nothing that fail-soft doesn't already concede.
const hasLivePlanCache = new Map<string, { has: boolean; expires: number }>();

// Bound cache growth: nothing removed these maps between the targeted
// invalidate* calls below and __resetGuardCaches() (test-only), so an org
// evaluated once and never touched again left an entry resident for the
// process lifetime — six per org across the maps below. Mirrors
// middleware.js's pruneApiKeyCache: only does work once a map exceeds the
// cap (cheap on every .set() otherwise), drops expired entries first, then
// oldest-by-insertion-order if still over.
export const GUARD_CACHE_MAX_ENTRIES = 5_000;
function pruneCache<V extends { expires: number }>(cache: Map<string, V>, now: number): void {
  if (cache.size <= GUARD_CACHE_MAX_ENTRIES) return;
  for (const [k, v] of cache.entries()) {
    if (v.expires <= now) cache.delete(k);
  }
  if (cache.size > GUARD_CACHE_MAX_ENTRIES) {
    let toDelete = cache.size - GUARD_CACHE_MAX_ENTRIES;
    for (const key of cache.keys()) {
      cache.delete(key);
      toDelete--;
      if (toDelete <= 0) break;
    }
  }
}

/** Called by policy mutation paths so a changed policy takes effect immediately. */
export function invalidateGuardPolicyCache(orgId?: string): void {
  if (orgId) policyCache.delete(orgId);
  else policyCache.clear();
}

/** Called by risk-template mutation paths so edited weights apply immediately. */
export function invalidateGuardRiskTemplateCache(orgId?: string): void {
  if (orgId) riskTemplateCache.delete(orgId);
  else riskTemplateCache.clear();
}

/**
 * Per-org generation counter for the shared settings read (loadGeneralSettings
 * below). A loadGeneralSettings SELECT that started before an invalidate call
 * commits can still resolve AFTER it — refilling the caches with pre-
 * invalidation data would silently undo the invalidation (observed live: a
 * POST /api/halt committing mid-flight left a halt un-enforced on that
 * instance for up to HALT_CACHE_TTL_MS). loadGeneralSettings captures the
 * generation before its SELECT and skips every cache.set if it changed by the
 * time the SELECT resolves. `globalSettingsGeneration` covers the org-less
 * clear-all branch the same way, without having to enumerate every org that
 * might have a read in flight.
 */
let globalSettingsGeneration = 0;
const settingsGeneration = new Map<string, number>();
function currentSettingsGeneration(orgId: string): string {
  return `${globalSettingsGeneration}:${settingsGeneration.get(orgId) ?? 0}`;
}

/**
 * Called by the /api/halt endpoint so the org kill switch takes effect
 * immediately instead of after the ~30s settings-cache TTL.
 */
export function invalidateGuardSettingsCache(orgId?: string): void {
  if (orgId) {
    settingsGeneration.set(orgId, (settingsGeneration.get(orgId) ?? 0) + 1);
    predictiveSettingsCache.delete(orgId);
    orgHaltCache.delete(orgId);
    approvalPauseCache.delete(orgId);
    calibrationSettingsCache.delete(orgId);
    calibrationStateCache.delete(orgId);
    externalVerdictCache.delete(orgId);
    interruptBudgetCache.delete(orgId);
    shapeBudgetCache.delete(orgId);
  } else {
    globalSettingsGeneration++;
    predictiveSettingsCache.clear();
    orgHaltCache.clear();
    approvalPauseCache.clear();
    calibrationSettingsCache.clear();
    calibrationStateCache.clear();
    externalVerdictCache.clear();
    interruptBudgetCache.clear();
    shapeBudgetCache.clear();
  }
}

/**
 * Called by the settings API when an EXTERNAL_VERDICT_* key changes, so a
 * provider enable/disable or posture flip reaches this instance immediately
 * (other warm instances converge within the 30s TTL).
 */
export function invalidateGuardExternalVerdictCache(orgId?: string): void {
  if (orgId) externalVerdictCache.delete(orgId);
  else externalVerdictCache.clear();
}

/**
 * Called by the calibration feedback path and the controller route so a θ
 * update / mode flip / alarm reset reaches the guard within the instance
 * immediately (other warm instances converge within the 30s TTL; policy
 * edits converge faster — see POLICY_CACHE_TTL_MS).
 */
export function invalidateGuardCalibrationCache(orgId?: string): void {
  if (orgId) {
    calibrationSettingsCache.delete(orgId);
    calibrationStateCache.delete(orgId);
  } else {
    calibrationSettingsCache.clear();
    calibrationStateCache.clear();
  }
}

/**
 * Read just the org kill-switch (halt) state, from its own dedicated 3s
 * cache (NOT the 30s predictive-settings cache — a halt must reach every
 * warm instance within human-reaction time, and eager invalidation only
 * covers the instance that served /api/halt). Used by evaluateGuard and by
 * the guard route's pre-replay halt check: the idempotency replay
 * short-circuit must NOT absorb an emergency halt the way it deliberately
 * absorbs ordinary retries (halt is an override with its own immediate-block
 * guarantee, not a policy change).
 */
export async function getOrgHaltState(sql: GuardSql, orgId: string): Promise<OrgHaltState | null> {
  const hit = orgHaltCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.halt;
  return (await loadGeneralSettings(sql, orgId)).halt;
}

/**
 * The org's approval pause, or null when none is set OR the set one has
 * expired. Expiry is decided here, on every read, against `until` — so a
 * forgotten pause turns itself off without a cron, a reaper, or a write, and
 * a warm cache entry can never keep an expired pause alive.
 */
export async function getActiveApprovalPause(sql: GuardSql, orgId: string): Promise<ApprovalPauseState | null> {
  const hit = approvalPauseCache.get(orgId);
  const pause = hit && hit.expires > Date.now()
    ? hit.pause
    : (await loadGeneralSettings(sql, orgId)).approvalPause;
  return approvalPauseIsActive(pause) ? pause : null;
}

/** Shared by the guard pass, the API route and the UI, so "is it on?" is
 *  answered the same way everywhere. */
export function approvalPauseIsActive(pause: ApprovalPauseState | null | undefined): pause is ApprovalPauseState {
  if (!pause || typeof pause.until !== 'string') return false;
  const until = Date.parse(pause.until);
  return Number.isFinite(until) && until > Date.now();
}

/**
 * Whether this agent has a live (approved/partially_approved, unexpired) plan
 * — the deviation detector's pre-gate. Served from a 30s cache so a planless
 * agent's guard call costs no extra query (see hasLivePlanCache above).
 */
export async function getHasLivePlan(sql: GuardSql, orgId: string, agentId: string): Promise<boolean> {
  const key = `${orgId}:${agentId}`;
  const hit = hasLivePlanCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.has;
  const rows = await sql`
    SELECT 1 AS present FROM plan_authorizations
    WHERE org_id = ${orgId} AND agent_id = ${agentId}
      AND status IN ('approved', 'partially_approved')
      AND expires_at > now()
    LIMIT 1
  `;
  const has = rows.length > 0;
  const now = Date.now();
  hasLivePlanCache.set(key, { has, expires: now + GUARD_CACHE_TTL_MS });
  pruneCache(hasLivePlanCache, now);
  return has;
}

/** Test-only: clear all guard hot-path caches. */
export function __resetGuardCaches(): void {
  policyCache.clear();
  predictiveSettingsCache.clear();
  riskTemplateCache.clear();
  orgHaltCache.clear();
  approvalPauseCache.clear();
  calibrationSettingsCache.clear();
  calibrationStateCache.clear();
  hasLivePlanCache.clear();
  externalVerdictCache.clear();
  interruptBudgetCache.clear();
  shapeBudgetCache.clear();
  settingsGeneration.clear();
  globalSettingsGeneration = 0;
}

/**
 * The org's external verdict provider config, from the shared 30s settings
 * cache. `configState` tells callers what usable means: 'unset' (nothing to
 * run — the guard skips silently, same as before), 'unreadable' (enabled AND
 * a stored URL exists but failed to decrypt — the guard now applies the org's
 * posture and attaches evidence, it does NOT fall back to a silent
 * local-only skip), or 'ready'. Overridden 2026-08-14: a decrypt failure
 * used to collapse into the same "not configured" shape as never-configured,
 * so an org with posture=fail_closed got silent local-only governance with
 * no _external_verdict evidence.
 */
export async function getExternalVerdictConfig(sql: GuardSql, orgId: string): Promise<ExternalVerdictConfig> {
  const hit = externalVerdictCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.cfg;
  return (await loadGeneralSettings(sql, orgId)).externalVerdictConfig;
}

async function parseExternalVerdictConfig(
  list: Array<Record<string, unknown>>,
  orgId: string,
): Promise<ExternalVerdictConfig> {
  const row = (key: string) => list.find((s) => s.key === key);
  const enabled = row('EXTERNAL_VERDICT_ENABLED')?.value === 'true';
  // URL and token auto-encrypt at the settings API (shouldAutoEncrypt suffix
  // rules); decrypt once per cache fill. Import lazily so orgs without a
  // provider never load the encryption module on the guard hot path.
  // Returns `unreadable: true` only when a stored value existed and could not
  // be recovered — distinct from "no value was ever saved" (configState
  // below). decrypt() itself catches internally and returns null rather than
  // throwing (app/lib/encryption.ts), so that's the failure signal to watch
  // for; the try/catch here is defense in depth for a throw anyway.
  const readMaybeEncrypted = async (key: string): Promise<{ value: string | null; unreadable: boolean }> => {
    const r = row(key);
    if (!r || typeof r.value !== 'string' || !r.value) return { value: null, unreadable: false };
    if (!r.encrypted) return { value: r.value, unreadable: false };
    try {
      const { decrypt } = await import('../encryption');
      const decrypted = decrypt(r.value, `${orgId}:${key}`, `setting ${key}`);
      if (decrypted === null) {
        console.warn('[Guard] external-verdict setting decrypt failed:', key);
        return { value: null, unreadable: true };
      }
      return { value: decrypted, unreadable: false };
    } catch (err) {
      console.warn('[Guard] external-verdict setting decrypt failed:', key, (err as Error).message);
      return { value: null, unreadable: true };
    }
  };
  // Deliberately NOT gated on `enabled`: the /policies "Test provider" probe
  // reads this config to test a provider BEFORE the org turns it on (enabling
  // an unverified provider under fail_closed starts holding real actions).
  // The guard itself keys off `configState` (runExternalVerdict): 'unset'
  // skips exactly like a disabled org always did; 'unreadable' and 'ready'
  // both reach a decision.
  const urlResult = await readMaybeEncrypted('EXTERNAL_VERDICT_PROVIDER_URL');
  const authToken = (await readMaybeEncrypted('EXTERNAL_VERDICT_AUTH_TOKEN')).value;
  const url = urlResult.value;
  const timeoutRaw = parseInt(String(row('EXTERNAL_VERDICT_TIMEOUT_MS')?.value ?? ''), 10);
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(5_000, Math.max(100, timeoutRaw))
    : EXTERNAL_VERDICT_TIMEOUT_DEFAULT_MS;
  const posture = row('EXTERNAL_VERDICT_POSTURE')?.value === 'fail_open' ? 'fail_open' as const : 'fail_closed' as const;
  // Applicability scope (#219 follow-up): plain-text on purpose — it must
  // stay readable even when the encrypted URL/token cannot be recovered, so
  // an out-of-scope act never takes an unavailability posture.
  const scopeRaw = row('EXTERNAL_VERDICT_ACTION_TYPES')?.value;
  const scopeList = typeof scopeRaw === 'string'
    ? scopeRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const actionTypes = scopeList.length > 0 ? scopeList : null;
  const providerRaw = row('EXTERNAL_VERDICT_PROVIDER')?.value;
  let providerId = typeof providerRaw === 'string' && providerRaw ? providerRaw : null;
  if (!providerId && url) {
    try { providerId = new URL(url).host; } catch { /* fall through to default */ }
  }
  const configState: ExternalVerdictConfig['configState'] = !enabled
    ? 'unset'
    : urlResult.unreadable
      ? 'unreadable'
      : !url
        ? 'unset'
        : 'ready';
  return { enabled, url, authToken, timeoutMs, posture, providerId: providerId ?? 'external', actionTypes, configState };
}

// Active org risk templates, served from the short-TTL cache (same pattern as
// loadOrgPolicies — guard is the hot path, templates change rarely).
// Best-effort: a template-load failure must never block guard.
export async function loadOrgRiskTemplates(sql: GuardSql, orgId: string): Promise<Array<Record<string, unknown>>> {
  const hit = riskTemplateCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.rows;
  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = await sql`
      SELECT id, name, action_type, base_risk, rules, status
      FROM risk_templates
      WHERE org_id = ${orgId} AND status = 'active'
    `;
  } catch (err) {
    console.warn('[Guard] risk_templates load failed (continuing without templates):', (err as Error).message);
  }
  const now = Date.now();
  riskTemplateCache.set(orgId, { rows, expires: now + GUARD_CACHE_TTL_MS });
  pruneCache(riskTemplateCache, now);
  return rows;
}

// Active org policies, served from their own 3s cache (one DB round-trip per
// org per 3s window instead of one per governed call — see POLICY_CACHE_TTL_MS
// for why this is shorter than the 30s settings TTL).
async function loadOrgPolicies(sql: GuardSql, orgId: string): Promise<PolicyRow[]> {
  const hit = policyCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.rows;
  // created_at rides along for the allow_grant TTL (F1): a legacy grant with
  // no rules.expires_at ages out from its row age — see grantExpiresAt.
  const allPolicies = await sql`
    SELECT id, name, policy_type, rules, agent_ids, created_at,
      CASE WHEN policy_type IN ('hard_deny', 'execution_profile') THEN
        encode(sha256(convert_to(jsonb_build_array(id, policy_type, rules, agent_ids)::text, 'UTF8')), 'hex')
      END AS execution_policy_version
    FROM guard_policies
    WHERE org_id = ${orgId} AND active = 1
  ` as PolicyRow[];
  const now = Date.now();
  policyCache.set(orgId, { rows: allPolicies, expires: now + POLICY_CACHE_TTL_MS });
  pruneCache(policyCache, now);
  return allPolicies;
}

// Load active org policies and filter to those that apply to this agent
// (null/empty agent_ids = all agents; malformed scope fails closed).
export async function loadApplicablePolicies(sql: GuardSql, orgId: string, currentAgentId: string | null, identityVerified = false) {
  const allPolicies = await loadOrgPolicies(sql, orgId);
  const versions = allPolicies
    .filter((p) => p.policy_type === 'hard_deny' || p.policy_type === 'execution_profile')
    .map((p) => p.execution_policy_version);
  // Use the entire org snapshot so the atomic claim check also catches a
  // policy whose agent scope changed since this evaluation.
  const executionPolicyVersions = versions.every((v): v is string => typeof v === 'string') ? versions.sort() : null;
  const applicable = allPolicies.filter((p) => {
    if (!p.agent_ids) return true; // null/empty = applies to all
    const executionPolicy = p.policy_type === 'hard_deny' || p.policy_type === 'execution_profile';
    // An opaque caller can claim any agent_id. Only verified identities may
    // use a different scope to avoid an execution policy.
    if (executionPolicy && !identityVerified) return true;
    try {
      const scoped = JSON.parse(p.agent_ids);
      if (!Array.isArray(scoped) || scoped.length === 0) return true;
      if (!currentAgentId) return false;
      // Composed sub-agent ids (<parent>:<type>) inherit the parent's
      // targeted policies — without this, flipping the sub-agent identity
      // default to `distinct` would silently detach every agent-targeted
      // policy from delegated work. Exact composed entries also match.
      const base = baseAgentId(currentAgentId);
      return scoped.includes(currentAgentId) || Boolean(base && scoped.includes(base));
    } catch (parseErr) {
      console.error('[GUARD] Policy has malformed agent_ids:', p.id, (parseErr as Error).message);
      // Existing scoped policy types retain their historical skip behavior.
      return executionPolicy;
    }
  });
  return { applicable, executionPolicyVersions };
}

// Predictive-risk org settings, served from the short-TTL cache so the
// settings table is read at most once per org per TTL window. (The org kill
// switch deliberately does NOT ride this entry — it has its own 3s cache in
// getOrgHaltState so a halt reaches every warm instance fast.)
function parseJsonSetting<T>(value: unknown): T | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function parseHaltSetting(value: unknown): OrgHaltState | null {
  return parseJsonSetting<OrgHaltState>(value);
}

// ONE settings read fills the predictive (30s), halt (3s) AND calibration
// (30s) caches. The halt entry expiring first is what bounds cross-instance
// halt lag at ~3s; each halt refresh re-fills the other entries too (fresher
// than their TTL requires, never staler). Cold evaluations still cost exactly
// one settings query — the guard-hotpath round-trip budget counts on it.
//
// The generation guard below protects against this SELECT losing a race
// with a concurrent invalidateGuardSettingsCache:
// if the org's generation moved between the read starting and finishing, an
// invalidate fired mid-flight and every cache.set is skipped — refilling now
// would resurrect exactly the stale data the invalidate just cleared. The
// caller still gets the values this read just fetched either way; only the
// caching is skipped.
async function loadGeneralSettings(sql: GuardSql, orgId: string): Promise<{
  enabled: boolean;
  threshold: number;
  halt: OrgHaltState | null;
  approvalPause: ApprovalPauseState | null;
  calibrationSettings: CalibrationSettings;
  externalVerdictConfig: ExternalVerdictConfig;
  interruptionBudget: number;
}> {
  const generationAtStart = currentSettingsGeneration(orgId);
  const { getSettings } = await import('../repositories/settings.repository');
  const riskSettings = await getSettings(sql, orgId, { category: 'general' });
  const settingsList = riskSettings as Array<Record<string, unknown>>;
  const now = Date.now();
  const predictive = {
    enabled: settingsList.find((s) => s.key === 'PREDICTIVE_RISK_ENABLED')?.value === 'true',
    threshold: parseInt(String(settingsList.find((s) => s.key === 'PREDICTIVE_RISK_THRESHOLD')?.value ?? ''), 10) || 60,
    expires: now + GUARD_CACHE_TTL_MS,
  };
  const halt = parseHaltSetting(settingsList.find((s) => s.key === 'DASHCLAW_ORG_HALT')?.value);
  const approvalPause = parseJsonSetting<ApprovalPauseState>(
    settingsList.find((s) => s.key === APPROVAL_PAUSE_KEY)?.value,
  );
  const calibrationSettings = parseCalibrationSettings(settingsList as Array<{ key?: unknown; value?: unknown }>);
  const externalVerdictConfig = await parseExternalVerdictConfig(settingsList, orgId);
  // Interruption budget: unset falls back to the engine default (on by
  // default — an operator who is already drowning will not go and enable the
  // thing that stops the drowning). An explicit 0 disables it.
  const budgetRaw = parseInt(String(settingsList.find((s) => s.key === INTERRUPTION_BUDGET_KEY)?.value ?? ''), 10);
  const interruptionBudget = Number.isFinite(budgetRaw) && budgetRaw >= 0
    ? budgetRaw
    : INTERRUPTION_BUDGET_DEFAULTS.perWindow;
  if (currentSettingsGeneration(orgId) === generationAtStart) {
    predictiveSettingsCache.set(orgId, predictive);
    pruneCache(predictiveSettingsCache, now);
    orgHaltCache.set(orgId, { halt, expires: now + HALT_CACHE_TTL_MS });
    pruneCache(orgHaltCache, now);
    approvalPauseCache.set(orgId, { pause: approvalPause, expires: now + HALT_CACHE_TTL_MS });
    pruneCache(approvalPauseCache, now);
    calibrationSettingsCache.set(orgId, { settings: calibrationSettings, expires: now + GUARD_CACHE_TTL_MS });
    pruneCache(calibrationSettingsCache, now);
    externalVerdictCache.set(orgId, { cfg: externalVerdictConfig, expires: now + GUARD_CACHE_TTL_MS });
    pruneCache(externalVerdictCache, now);
  }
  return { enabled: predictive.enabled, threshold: predictive.threshold, halt, approvalPause, calibrationSettings, externalVerdictConfig, interruptionBudget };
}

/**
 * The org's interruption budget, from the shared settings cache. Exported so
 * the /policies proposal surface reports the SAME number the guard enforces —
 * a card that says "budget 50" while the guard uses another value is a bug the
 * operator can never diagnose.
 */
export async function getInterruptionBudget(sql: GuardSql, orgId: string): Promise<number> {
  return (await loadGeneralSettings(sql, orgId)).interruptionBudget;
}

/**
 * Policy ids currently over the org's interruption budget.
 *
 * Best-effort by construction: any failure returns an EMPTY set, which means
 * "demote nothing" — the fail direction is more interruptions, never fewer.
 * Callers must treat an empty set as "no relief", not as "no policies".
 */
export async function getOverBudgetPolicyIds(sql: GuardSql, orgId: string): Promise<Set<string>> {
  const hit = interruptBudgetCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.ids;
  let ids = new Set<string>();
  try {
    const budget = (await loadGeneralSettings(sql, orgId)).interruptionBudget;
    if (budget > 0) {
      const { getInterruptVolumeByPolicy } = await import('../repositories/loosening.repository');
      const rows = await getInterruptVolumeByPolicy(
        sql as never,
        orgId,
        INTERRUPTION_BUDGET_DEFAULTS.windowHours,
      );
      for (const r of rows) {
        if (typeof r.policy_id === 'string' && (Number(r.fired) || 0) > budget) ids.add(r.policy_id);
      }
    }
  } catch (err) {
    // Fails toward MORE governance: an unreadable budget demotes nothing.
    console.warn('[Guard] interruption-budget load failed (no demotion):', (err as Error).message);
    ids = new Set<string>();
  }
  const now = Date.now();
  interruptBudgetCache.set(orgId, { ids, expires: now + INTERRUPT_BUDGET_CACHE_TTL_MS });
  pruneCache(interruptBudgetCache as never, now);
  return ids;
}

/**
 * Command shapes currently over the org's per-shape interruption budget — the
 * surgical sibling of getOverBudgetPolicyIds. A policy stays fully enforcing;
 * only the one repeating command verb stops asking.
 *
 * Grouped through commandShapeKey() so the guard buckets a live call EXACTLY
 * the way this aggregation bucketed the history. Fails to an empty set (no
 * relief), same direction as everything else on this path.
 */
export async function getOverBudgetShapeKeys(sql: GuardSql, orgId: string): Promise<Set<string>> {
  const hit = shapeBudgetCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.keys;
  let keys = new Set<string>();
  try {
    // A 0 budget disables BOTH grains — one switch turns the whole feature off.
    const budget = (await loadGeneralSettings(sql, orgId)).interruptionBudget;
    if (budget > 0) {
      const [{ getRecentInterruptGoals }, { commandShapeKey }, { deriveOverBudgetShapes }] = await Promise.all([
        import('../repositories/loosening.repository'),
        import('../policy-shapes'),
        import('../posture/loosening'),
      ]);
      const rows = await getRecentInterruptGoals(
        sql as never,
        orgId,
        INTERRUPTION_BUDGET_DEFAULTS.windowHours,
      );
      // Same function the /policies surface uses, so enforcement and
      // explanation can never bucket differently.
      for (const s of deriveOverBudgetShapes(rows, commandShapeKey)) keys.add(s.key);
    }
  } catch (err) {
    console.warn('[Guard] shape-budget load failed (no demotion):', (err as Error).message);
    keys = new Set<string>();
  }
  const now = Date.now();
  shapeBudgetCache.set(orgId, { keys, expires: now + INTERRUPT_BUDGET_CACHE_TTL_MS });
  pruneCache(shapeBudgetCache as never, now);
  return keys;
}

async function getCalibrationSettings(sql: GuardSql, orgId: string): Promise<CalibrationSettings> {
  const hit = calibrationSettingsCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit.settings;
  return (await loadGeneralSettings(sql, orgId)).calibrationSettings;
}

/**
 * Hot-path runtime for the calibrated interruption controller: null when the
 * controller is off (the default — costs at most the shared settings read).
 * When shadow|active, the org's θ/e-process state row is loaded through its
 * own 30s cache; a missing row (org never adjudicated anything) yields a
 * fresh default state so shadow assessment still records. Best-effort: a
 * state-load failure returns null and never blocks guard.
 */
export async function getCalibrationRuntime(
  sql: GuardSql,
  orgId: string,
): Promise<{ settings: CalibrationSettings; state: CalibrationState } | null> {
  const settings = await getCalibrationSettings(sql, orgId);
  if (settings.mode === 'off') return null;
  const hit = calibrationStateCache.get(orgId);
  if (hit && hit.expires > Date.now()) {
    return hit.state ? { settings, state: hit.state } : null;
  }
  try {
    const [{ getCalibrationState }, { freshCalibrationState }] = await Promise.all([
      import('../repositories/calibration-state.repository'),
      import('./calibration'),
    ]);
    const state = (await getCalibrationState(sql, orgId)) ?? freshCalibrationState();
    const now = Date.now();
    calibrationStateCache.set(orgId, { state, expires: now + GUARD_CACHE_TTL_MS });
    pruneCache(calibrationStateCache, now);
    return { settings, state };
  } catch (err) {
    console.warn('[Guard] calibration state load failed (continuing without):', (err as Error).message);
    const now = Date.now();
    calibrationStateCache.set(orgId, { state: null, expires: now + GUARD_CACHE_TTL_MS });
    pruneCache(calibrationStateCache, now);
    return null;
  }
}

export async function getPredictiveSettings(sql: GuardSql, orgId: string): Promise<{ enabled: boolean; threshold: number }> {
  const hit = predictiveSettingsCache.get(orgId);
  if (hit && hit.expires > Date.now()) return hit;
  return loadGeneralSettings(sql, orgId);
}
