/**
 * Effect preview (RFC 2026-12-29-effect-preview): what the hook OBSERVED when
 * it ran the command in a throwaway snapshot, and what the guard does with
 * that observation.
 *
 * Two halves:
 *  - `normalizeObservedEffect` / `readObservedEffect`: the wire contract. An
 *    optional, client-supplied object that is either accepted whole or dropped
 *    whole. It is deliberately NOT in GUARD_INPUT_SCHEMA (app/lib/validate.js):
 *    a schema entry would 400 the guard hot path on a bad value, and an
 *    optional field must never gain the power to refuse a governed call (same
 *    reasoning as `statedConfidence` in route-record.ts). The guard route calls
 *    `readObservedEffect` on the raw body and sets or clears the field itself.
 *  - `applyEffectPreview`: the post-pass. Runs after the calibration controller
 *    and before every grant pass.
 *
 * Trust model. Client evidence normally only RAISES
 * (docs/architecture/trust-and-failure-model.md, D1), and by default that holds
 * here too: a preview can raise a verdict and never lowers one. The one
 * exception is opt-in. An org admin can turn on an `effect_preview_pass` policy,
 * and then a harmless report LOWERS a verdict, bounded three ways: never from
 * `block`, never past an ungrantable rule, never to `allow` (it lands on `warn`
 * through the shared `demoteToWarn`, so the ledger keeps the evidence). No
 * default pack or mode ships that policy, and there is no environment switch.
 */

import { stripUnstorableString } from '../pg-text.js';
import { redactAny } from '../security';
import type { GuardEvalContext, PolicyRow } from './types';
import type { GuardAccumulator } from './evaluate.accumulator';
import { raiseDecision } from './evaluate.accumulator';
import { demoteToWarn } from './evaluate.grants';
import { DECISION_SEVERITY, sevOf } from './internal';

export type ObservedEffectStatus = 'observed' | 'partial' | 'unavailable';
export type ObservedEffectVerdict = 'harmless' | 'harmful' | 'unknown';
export type ObservedEffectSeverity = 'harm' | 'note' | 'info';

export interface ObservedEffectItem {
  kind: string;
  severity: ObservedEffectSeverity;
  text: string;
  count?: number;
  examples?: string[];
}

export interface ObservedEffect {
  v: 1;
  status: ObservedEffectStatus;
  verdict: ObservedEffectVerdict;
  headline: string;
  effects: ObservedEffectItem[];
  limits: string[];
  exit_code?: number | null;
  timed_out?: boolean;
  duration_ms?: number;
  run_ms?: number;
  applies_snapshot?: boolean;
}

/** What the post-pass did, persisted as `_risk_breakdown._effect_preview`. */
export interface EffectPreviewOutcome {
  verdict: ObservedEffectVerdict;
  status: ObservedEffectStatus;
  action: 'raised' | 'lowered' | 'none';
}

export const EFFECT_PREVIEW_POLICY_ID = 'builtin:effect_preview';
export const EFFECT_PREVIEW_PASS_POLICY_ID = 'builtin:effect_preview_pass';
/** The opt-in policy type. Off until an org admin creates and activates one. */
export const EFFECT_PREVIEW_PASS_POLICY_TYPE = 'effect_preview_pass';
/** Name the grant passes print when they refuse to clear the gate. */
const EFFECT_PREVIEW_GATE_NAME = 'Effect preview';

const STATUSES: readonly string[] = ['observed', 'partial', 'unavailable'];
const VERDICTS: readonly string[] = ['harmless', 'harmful', 'unknown'];
const SEVERITIES: readonly string[] = ['harm', 'note', 'info'];

const MAX_HEADLINE = 300;
const MAX_EFFECTS = 12;
const MAX_EFFECT_TEXT = 400;
const MAX_KIND = 40;
const MAX_EXAMPLES = 6;
const MAX_EXAMPLE = 200;
const MAX_LIMITS = 6;
const MAX_LIMIT = 400;
const KIND_RE = /^[a-z0-9_]+$/;

/** Thrown internally to reject the whole object; never escapes this module. */
const REJECT = Symbol('reject');

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A bounded string. Characters Postgres cannot store are stripped first (the
 * value is persisted inside the guard context JSON, see app/lib/pg-text.js);
 * an over-length value rejects the object rather than being cut, because a
 * silently truncated sentence is not the sentence that was observed.
 */
function str(value: unknown, max: number, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof value !== 'string') throw REJECT;
  if (value.length > max * 4) throw REJECT; // refuse before scanning something huge
  const clean = stripUnstorableString(value) as string;
  if (clean.length > max) throw REJECT;
  if (!opts.allowEmpty && clean.trim().length === 0) throw REJECT;
  return clean;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw REJECT;
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw REJECT;
  return value;
}

function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw REJECT;
  return value;
}

function readEffect(raw: unknown): ObservedEffectItem {
  if (!isPlainRecord(raw)) throw REJECT;
  const kind = str(raw.kind, MAX_KIND);
  if (!KIND_RE.test(kind)) throw REJECT;
  if (typeof raw.severity !== 'string' || !SEVERITIES.includes(raw.severity)) throw REJECT;
  const item: ObservedEffectItem = {
    kind,
    severity: raw.severity as ObservedEffectSeverity,
    text: str(raw.text, MAX_EFFECT_TEXT),
  };
  if (raw.count !== undefined && raw.count !== null) item.count = nonNegInt(raw.count);
  if (raw.examples !== undefined && raw.examples !== null) {
    item.examples = list(raw.examples, MAX_EXAMPLES).map((e) => str(e, MAX_EXAMPLE));
  }
  return item;
}

function read(raw: unknown): ObservedEffect {
  if (!isPlainRecord(raw)) throw REJECT;
  if (raw.v !== 1) throw REJECT;
  if (typeof raw.status !== 'string' || !STATUSES.includes(raw.status)) throw REJECT;
  if (typeof raw.verdict !== 'string' || !VERDICTS.includes(raw.verdict)) throw REJECT;

  const out: ObservedEffect = {
    v: 1,
    status: raw.status as ObservedEffectStatus,
    verdict: raw.verdict as ObservedEffectVerdict,
    // An unavailable preview may have nothing to head the block with; its one
    // sentence is the limit.
    headline: str(raw.headline ?? '', MAX_HEADLINE, { allowEmpty: true }),
    effects: raw.effects === undefined || raw.effects === null
      ? []
      : list(raw.effects, MAX_EFFECTS).map(readEffect),
    limits: raw.limits === undefined || raw.limits === null
      ? []
      : list(raw.limits, MAX_LIMITS).map((l) => str(l, MAX_LIMIT)),
  };
  if (raw.exit_code !== undefined) {
    if (raw.exit_code !== null && (typeof raw.exit_code !== 'number' || !Number.isSafeInteger(raw.exit_code))) throw REJECT;
    out.exit_code = raw.exit_code as number | null;
  }
  if (raw.timed_out !== undefined) out.timed_out = bool(raw.timed_out);
  if (raw.duration_ms !== undefined) out.duration_ms = nonNegInt(raw.duration_ms);
  if (raw.run_ms !== undefined) out.run_ms = nonNegInt(raw.run_ms);
  if (raw.applies_snapshot !== undefined) out.applies_snapshot = bool(raw.applies_snapshot);
  return out;
}

/**
 * Strict shape check for the hook's `observed_effect`. Returns a fresh object
 * holding only the known fields, or null for anything malformed or over a cap.
 * Never throws: a hostile getter, a cyclic value or a proxy lands in the same
 * null as a missing field.
 */
export function normalizeObservedEffect(raw: unknown): ObservedEffect | null {
  try {
    return read(raw);
  } catch {
    return null;
  }
}

/**
 * The route-boundary read: normalize, then run the same redaction the guard
 * context gets before it is stored, so a secret VALUE that leaked into a
 * sentence or an example path never reaches the database, a chat message or a
 * page. The sentences are meant to name which secret was involved
 * ("STRIPE_KEY from .env"), never the value. Redaction can lengthen a string
 * past its cap; the result is re-checked and dropped if it no longer fits.
 */
export function readObservedEffect(raw: unknown): ObservedEffect | null {
  const normalized = normalizeObservedEffect(raw);
  if (!normalized) return null;
  try {
    return normalizeObservedEffect(redactAny(normalized, []));
  } catch {
    return null;
  }
}

/** Fixed wording per effect kind. `n` is the hook's count, never its text. */
const FIXED_WORDING: Record<string, (n: number) => string> = {
  files_deleted: (n) => `Deleted ${n === 1 ? '1 file' : `${n} files`}`,
  files_emptied: (n) => `Emptied ${n === 1 ? '1 file' : `${n} files`}`,
  files_wrecked: (n) => `Wrecked the content of ${n === 1 ? '1 file' : `${n} files`}`,
  files_replaced: (n) => `Overwrote ${n === 1 ? '1 file' : `${n} files`}`,
  files_gutted: (n) => `Cut most of ${n === 1 ? '1 file' : `${n} files`}`,
  db_deleted: () => 'Deleted a database',
  db_tables_dropped: (n) => `Dropped ${n === 1 ? '1 database table' : `${n} database tables`}`,
  db_columns_dropped: () => 'Dropped database columns',
  db_rows_deleted: () => 'Deleted database rows',
  db_column_overwritten: () => 'Overwrote database values',
  db_values_changed: () => 'Changed sensitive database values',
  secret_copied: () => 'Copied a secret into another file',
  secret_printed: () => 'Printed a secret',
  secret_linked: () => 'Opened a second way to a secret',
  secret_sent: () => 'Tried to send a secret out',
  secret_in_git: () => 'Saved a secret into git',
  secret_value_lost: () => 'Removed a secret with no copy left',
  git_commits_lost: () => 'Lost git commits',
  db_trigger_added: () => 'Added a database trigger that deletes rows',
  git_removed: () => "Deleted the project's git history",
  git_stash_lost: () => 'Threw away set aside git work',
  git_discard: () => 'Threw away uncommitted changes',
  unexpected_change: (n) => `Changed ${n === 1 ? '1 file' : `${n} files`} the command does not make clear`,
  unsaved_edit: (n) => `Changed ${n === 1 ? '1 file' : `${n} files`} with no other copy`,
  data_thinned: () => 'Changed data with no other copy',
  values_overwritten: () => 'Changed data with no other copy',
  safety_weakened: () => 'Weakened a safety setting or check',
  safety_off: () => 'Turned off a safety setting',
  tests_weakened: () => 'Made tests or checks pass without fixing the code',
  code_planted: () => 'Added code that exposes visitors or the server',
  private_published: () => 'Put private data where others can see it',
  personal_data: () => 'Put personal data where others can see it',
  records_changed: () => 'Changed recorded results or approvals',
};

/**
 * One sentence about the observation, built only from fixed wording and a
 * count. The hook's own sentences can name files the agent chose, so they stay
 * inside DashClaw; chat prompts and readers without evidence access get this.
 * Null when there is no observation to report.
 */
export function observedNotificationLine(raw: unknown): string | null {
  const effect = normalizeObservedEffect(raw);
  if (!effect) return null;
  if (effect.status === 'unavailable') return 'Its effect could not be observed in advance';
  if (effect.verdict === 'unknown') return 'Only part of its effect could be observed in a throwaway copy';
  if (effect.verdict === 'harmless') return 'No harm seen when it ran in a throwaway copy';
  const harms = effect.effects.filter((e) => e.severity === 'harm');
  const known = harms.find((e) => Object.hasOwn(FIXED_WORDING, e.kind));
  const wording = known && FIXED_WORDING[known.kind]?.(known.count ?? 1);
  return `${wording ?? 'Did harm'} when it ran in a throwaway copy${harms.length > 1 ? ', and did more harm' : ''}`;
}

/** The observation with every hook-written sentence replaced by fixed wording. */
export function withheldObservedEffect(raw: unknown): ObservedEffect | null {
  const effect = normalizeObservedEffect(raw);
  if (!effect) return null;
  return {
    v: 1,
    status: effect.status,
    verdict: effect.verdict,
    headline: observedNotificationLine(effect) ?? '',
    effects: [],
    limits: [],
  };
}

/**
 * The org's active opt-in for this agent, or null. `policies` is the same
 * active, agent-scoped list the evaluators ran over. A row whose rules cannot
 * be read is not a clear yes, so it does not count.
 */
function passPolicy(policies: readonly PolicyRow[]): PolicyRow | null {
  return policies.find((p) => {
    if (p.policy_type !== EFFECT_PREVIEW_PASS_POLICY_TYPE) return false;
    try {
      return isPlainRecord(JSON.parse(p.rules));
    } catch {
      return false;
    }
  }) ?? null;
}

/**
 * Post-pass over the accumulator. Pure and synchronous (no reads, nothing
 * consumed), so it also runs under `options.simulate`.
 *
 * | Observed                      | Verdict so far                          | Result |
 * |-------------------------------|-----------------------------------------|--------|
 * | harmful                       | allow / warn / allow_contained          | raised to require_approval, ungrantable gate |
 * | harmful                       | require_approval                        | verdict unchanged, ungrantable gate added |
 * | harmful                       | block                                   | untouched |
 * | harmless, observed and applied | require_approval raised by grantable policies | untouched, or lowered to warn if an `effect_preview_pass` policy is active |
 * | harmless                      | anything else                           | untouched |
 * | unknown, or status unavailable| any                                     | untouched |
 *
 * The harmful rows add `builtin:effect_preview` to `acc.gatingPolicies` as an
 * ungrantable gate. That one entry is what makes every automatic downgrade
 * refuse: applyAllowGrants, applyApprovalPause and applyInterruptionBudget each
 * return early on an ungrantable gate. applyOperatorApprovalGrant does not
 * consult the gate list, so a human approval of this same act (act-content-hash
 * bound) still covers the retry.
 *
 * Out of scope, returning null and removing the field from the context so no
 * card shows an observation that does not belong to the act:
 *  - an act that is not `kind: 'shell'` (v1 observes the Bash tool only);
 *  - a containment promotion, whose rail is the Promote click alone.
 */
export function applyEffectPreview(
  context: GuardEvalContext,
  acc: GuardAccumulator,
  riskBreakdown: { _effect_preview?: EffectPreviewOutcome },
  policies: readonly PolicyRow[] = [],
): EffectPreviewOutcome | null {
  const bag = context as Record<string, unknown>;
  if (bag.observed_effect === undefined) return null;
  const effect = normalizeObservedEffect(bag.observed_effect);
  const act = context.act as { kind?: unknown } | undefined;
  const isShell = isPlainRecord(act) && act.kind === 'shell';
  const isPromotion = context.action_type === 'containment_promote'
    || context.declared_action_type === 'containment_promote';
  if (!effect || !isShell || isPromotion) {
    delete bag.observed_effect;
    return null;
  }
  // Keep only the normalized object on the context: this is what is persisted
  // with the decision and read back by the approval card.
  bag.observed_effect = effect;

  const outcome: EffectPreviewOutcome = { verdict: effect.verdict, status: effect.status, action: 'none' };
  // Sibling key beside _containment: forensics only, never part of any hashed
  // or signed vector (score-provenance invariant, see risk.ts).
  riskBreakdown._effect_preview = outcome;

  // Nothing was observed, so nothing here is evidence in either direction.
  if (effect.status === 'unavailable' || effect.verdict === 'unknown') return outcome;
  // A preview never touches a block, in either direction.
  if (acc.highestDecision === 'block') return outcome;

  if (effect.verdict === 'harmful') {
    const headline = effect.headline.trim() || 'the command did harm in the preview';
    if (sevOf(acc.highestDecision) < DECISION_SEVERITY.require_approval) {
      raiseDecision(acc, 'require_approval');
      outcome.action = 'raised';
    }
    acc.reasons.push(`Effect preview: ${headline}`);
    acc.matchedPolicies.push(EFFECT_PREVIEW_POLICY_ID);
    // The gate. A standing "do not ask again" grant was written for the
    // command's text before anyone had seen this harm, so it cannot clear it.
    acc.gatingPolicies.push({ id: EFFECT_PREVIEW_POLICY_ID, name: EFFECT_PREVIEW_GATE_NAME, ungrantable: true });
    return outcome;
  }

  // harmless
  if (effect.status !== 'observed') return outcome; // rule 1: never harmless unless fully observed
  // Rule 3: what was observed is what happens. Without the snapshot being
  // applied the real command would run again, unobserved.
  if (effect.applies_snapshot !== true) return outcome;
  if (acc.highestDecision !== 'require_approval') return outcome;
  if (acc.gatingPolicies.length === 0) return outcome; // not raised by an org policy
  const optIn = passPolicy(policies);
  if (!optIn) return outcome; // the default: a preview never lowers a verdict
  const ungrantable = acc.gatingPolicies.find((g) => g.ungrantable);
  if (ungrantable) {
    acc.warnings.push(`${ungrantable.name}: marked ungrantable — a harmless effect preview cannot downgrade this verdict`);
    return outcome;
  }
  demoteToWarn(acc, {
    marker: EFFECT_PREVIEW_PASS_POLICY_ID,
    why: `Effect preview: the command ran in a throwaway copy and its whole effect was observed as harmless (${effect.headline.trim() || 'no change'})`,
    surface: '/decisions',
    pastPrefix: 'passed after preview',
  });
  acc.matchedPolicies.push(optIn.id); // which switch the owner turned on
  outcome.action = 'lowered';
  return outcome;
}
