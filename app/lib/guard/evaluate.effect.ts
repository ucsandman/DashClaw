/**
 * Guard evaluation engine: what an observed effect does to a verdict.
 *
 * The agent's machine may run a command in a throwaway copy of the workspace
 * first and send what it saw as `observed_effect`. That report is client
 * supplied, so by default it moves a verdict in one direction only: up.
 *
 *  - harmful: allow and warn become require_approval.
 *  - caution: allow becomes warn. The call is not held.
 *  - harmless, unknown, or no preview: nothing changes.
 *
 * One exception exists, and an operator has to turn it on. An `effect_preview`
 * policy with `auto_pass_harmless: true` lets a harmless preview clear a hold.
 * See applyEffectAutoPass for everything that still refuses it, and
 * docs/architecture/trust-and-failure-model.md for the trust trade.
 *
 * An evaluation that is cut short (deadline, or a phase that threw) keeps the
 * first half of that and drops the second: harm still holds, and nothing is
 * passed. See settleEffectAfterCut.
 */

import { GRANT_DEFAULT_MAX_RISK, commandShapeKey, previewMaxRisk } from '../policy-shapes';
import { describeEffect } from '../plain-language/effect';
import { judgeEffect, readObservedEffect } from './effect';
import type { EffectVerdict } from './effect';
import { raiseDecision, redactValue } from './evaluate.accumulator';
import type { GuardAccumulator } from './evaluate.accumulator';
import { contextActionTypes } from './policy';
import { sevOf } from './internal';
import type { GuardEvalContext, PolicyRow, PolicyRules } from './types';

/** Attribution for the default raise, when no policy row configures it. */
export const EFFECT_PREVIEW_ID = 'builtin:effect_preview';

/** Persisted beside the decision as context._effect_preview. */
export interface EffectPreviewOutcome {
  verdict: EffectVerdict;
  codes: string[];
  /** held: the preview asked for a person. warned: it added a warning.
   *  auto_passed: it cleared a hold. recorded: it changed nothing. */
  outcome: 'held' | 'warned' | 'auto_passed' | 'recorded';
  policy_id: string | null;
  /** auto_passed only: the reasons that would have held the call. */
  cleared?: string[];
}

/** What applyEffectAutoPass took off the accumulator, and what it put on. */
export interface ClearedHold {
  reasons: string[];
  gatingPolicies: GuardAccumulator['gatingPolicies'];
  /** The warnings that say it ran with no review: false once the hold is back. */
  said: string[];
  policyName: string;
}

/**
 * Real money. A preview runs with the network cut, so it can never show a
 * purchase, and a clean preview of one means nothing. Same names the
 * spend-lockdown pack holds (a test keeps the two in step).
 */
export const SPEND_ACTION_TYPES: ReadonlySet<string> = new Set([
  'payment', 'purchase', 'spend', 'prepay', 'buy_credits', 'top_up', 'subscription_create',
  'subscription_change', 'billing_change', 'domain_purchase', 'card_charge',
]);

/**
 * Clean the client's effect in place, before anything reads or stores it.
 * The route's validator already did this; a stored context that is evaluated
 * again (the execution claim) and any other caller come through here too.
 * A marker left by an earlier evaluation is dropped, so a stored decision can
 * never vouch for a new one.
 */
export function prepareObservedEffect(context: GuardEvalContext): void {
  delete context._effect_preview;
  if (context.observed_effect === undefined) return;
  const effect = readObservedEffect(context.observed_effect);
  if (effect) context.observed_effect = effect;
  else delete context.observed_effect;
}

interface PreviewSettings {
  onHarmful: 'require_approval' | 'warn';
  autoPass: boolean;
  /** An auto pass stops at this risk score (exclusive). */
  maxRisk: number;
  ungrantable: boolean;
  /** The rule to name for a raise, and the one to name for an auto pass. */
  policy: PolicyRow | null;
}

/**
 * Fold every applicable effect_preview policy into one setting. The strictest
 * answer wins: one rule that holds outranks one that warns, and a hold is
 * cleared only when every such rule says it may be, below the lowest risk
 * ceiling among them.
 */
function readSettings(policies: PolicyRow[], context: GuardEvalContext): PreviewSettings {
  const settings: PreviewSettings = { onHarmful: 'require_approval', autoPass: false, maxRisk: GRANT_DEFAULT_MAX_RISK, ungrantable: false, policy: null };
  const rows = policies.filter((p) => p.policy_type === 'effect_preview');
  if (rows.length === 0) return settings;
  const shape = commandShapeKey(context.declared_goal);
  const parsed = rows.map((policy) => {
    let rules: PolicyRules = {};
    try {
      const value = JSON.parse(policy.rules);
      // runLocalPolicies has already warned about rules that do not parse;
      // here they simply mean the defaults.
      if (value && typeof value === 'object') rules = value;
    } catch { /* defaults */ }
    // "Never ask about this command" (shape_exceptions) works on every policy
    // type. Here it turns this rule's hold into a warning for that command,
    // because the harm that was seen still belongs on the record.
    const excepted = Boolean(shape && Array.isArray(rules.shape_exceptions) && rules.shape_exceptions.includes(shape));
    return {
      policy,
      holds: !excepted && rules.on_harmful !== 'warn',
      autoPass: !excepted && rules.auto_pass_harmless === true,
      maxRisk: previewMaxRisk(rules),
      ungrantable: rules.ungrantable === true,
    };
  });
  const holding = parsed.find((p) => p.holds);
  settings.onHarmful = holding ? 'require_approval' : 'warn';
  settings.policy = (holding ?? parsed[0])?.policy ?? null;
  settings.autoPass = parsed.every((p) => p.autoPass);
  settings.maxRisk = Math.min(...parsed.map((p) => p.maxRisk));
  settings.ungrantable = parsed.some((p) => p.holds && p.ungrantable);
  return settings;
}

/** "Deletes 123 files and drops 3 tables", from the redacted effect. */
function sayEffect(context: GuardEvalContext): string {
  const described = describeEffect(redactValue(context.observed_effect));
  if (!described) return '';
  const unfinished = described.status === 'partial' && !described.lines.some((l) => l.code === 'preview_incomplete');
  return `${described.headline}${unfinished ? '. The preview is incomplete' : ''}`;
}

/**
 * Raise pass. Runs after every phase that can raise from a policy, and before
 * the grant and relief passes. Both halves of that placement matter:
 *
 *  - After the calibration controller, whose relief arm lowers a hold on the
 *    strength of a risk score. A score is a guess about the command; this is a
 *    report of what it did, so the guess must not erase it.
 *  - Before applyAllowGrants and what follows, so a hold raised here is an
 *    ordinary hold. A standing grant the owner wrote for this command still
 *    clears it (inside the same risk ceiling), an approval pause still pauses
 *    it, and an operator's approval still covers the retry. If it ran later,
 *    approving the card would not let the command run. An owner who wants the
 *    hold to survive grants marks the effect_preview rule `ungrantable`, as
 *    with any other rule.
 *
 * It enters the gating ledger like a policy does, so the interruption budget
 * will not relax a hold just because some other, noisier rule fired with it.
 *
 * `cutShort` is settleEffectAfterCut's: harm then holds whatever the rule says,
 * short of a block.
 */
export function applyEffectRaise(
  policies: PolicyRow[],
  context: GuardEvalContext,
  acc: GuardAccumulator,
  { cutShort = false }: { cutShort?: boolean } = {},
): void {
  if (!context.observed_effect || acc.effectPreview?.outcome === 'auto_passed') return;
  const { verdict, codes } = judgeEffect(context.observed_effect);
  const record = (outcome: EffectPreviewOutcome['outcome'], policyId: string | null = null): void => {
    acc.effectPreview = { verdict, codes, outcome, policy_id: policyId };
  };
  if (verdict !== 'harmful' && verdict !== 'caution') {
    record('recorded');
    return;
  }
  const say = `Preview: ${sayEffect(context)}`;
  const mustHold = cutShort && verdict === 'harmful';
  // A block is already final, and a contained action runs in its own copy with
  // a person promoting the result. Say what was seen and leave both alone.
  if (acc.highestDecision === 'block' || (acc.highestDecision === 'allow_contained' && !mustHold)) {
    acc.warnings.push(say);
    record('recorded');
    return;
  }
  const settings = readSettings(policies, context);
  const id = settings.policy?.id ?? EFFECT_PREVIEW_ID;
  if (mustHold || (verdict === 'harmful' && settings.onHarmful === 'require_approval')) {
    acc.reasons.push(say);
    acc.matchedPolicies.push(id);
    acc.gatingPolicies.push({ id, name: settings.policy?.name ?? 'Effect preview', ungrantable: settings.ungrantable });
    raiseDecision(acc, 'require_approval');
    record('held', id);
    return;
  }
  acc.warnings.push(say);
  if (sevOf(acc.highestDecision) < sevOf('warn')) {
    acc.matchedPolicies.push(id);
    raiseDecision(acc, 'warn');
  }
  record('warned', id);
}

/** Why a harmless preview must not clear this hold, or null when it may. */
function autoPassRefusal(
  policies: PolicyRow[],
  context: GuardEvalContext,
  acc: GuardAccumulator,
  riskScore: number,
  maxRisk: number,
): string | null {
  if (context.action_type === 'containment_promote' || context.declared_action_type === 'containment_promote') {
    return 'landing contained work always needs a person';
  }
  const ungrantable = acc.gatingPolicies.find((g) => g.ungrantable);
  if (ungrantable) return `${ungrantable.name} is marked ungrantable`;
  // The catastrophe floor exists for acts nobody may wave through on a score
  // or a report, so it holds here even on a row saved without the flag.
  const floor = policies.find((p) => p.policy_type === 'catastrophe_floor' && acc.gatingPolicies.some((g) => g.id === p.id));
  if (floor) return `${floor.name} is a catastrophe floor`;
  // A hold no policy accounts for is not one this policy may clear.
  if (acc.gatingPolicies.length === 0) return 'the hold did not come from a policy';
  const act = context.act as { kind?: unknown; command?: unknown } | undefined;
  if (act?.kind !== 'shell' || typeof act.command !== 'string' || !act.command) {
    return 'a preview only speaks for a shell command';
  }
  const cost = Math.max(Number(context.cost_estimate) || 0, Number(context.cost) || 0);
  const spends = contextActionTypes(context).some((t) => SPEND_ACTION_TYPES.has(t))
    || (Array.isArray(context.evidence_flags) && context.evidence_flags.includes('spend'))
    || cost > 0;
  if (spends) return 'it spends money, which a preview cannot see';
  // A reclassified act: foldEvidenceIntoContext keeps the declared type only
  // when it replaced it, which it does when the command reads as a different
  // type AND scores higher than the declared one. So `action_type` here is what
  // the server derived. A derived type that names something (security, deploy,
  // apply) contradicts the agent, and a person decides.
  //
  // `other` does not name anything. It is the classifier's fallback for text
  // that matched no pattern, and it still replaces a low scoring declared type
  // (other is 30, build 25, test 15), so `npm test` declared as a test arrives
  // as `other`. That is "could not tell from the text", which is the case a
  // preview exists for, not a contradiction. Two things keep it narrow: a
  // declared spend was already refused above (contextActionTypes reads both
  // types), and sudo never stays `other` (evidence.ts turns it into deploy).
  if (
    context.declared_action_type
    && context.declared_action_type !== context.action_type
    && context.action_type !== 'other'
  ) {
    return 'the command is not the kind of action the agent declared';
  }
  // Exclusive, like an allow_grant's ceiling: 70 unless the rule raises it, and
  // never past the critical line (previewMaxRisk).
  if (!(riskScore < maxRisk)) return `risk ${riskScore} is at or above ${maxRisk}`;
  return null;
}

/**
 * Opt-in pass: clear a hold when the preview was harmless.
 *
 * Off unless an operator saved an effect_preview policy that says so. It runs
 * directly after the org's own policies and before everything else that can
 * raise: the prompt injection scan, the containment merge rule, webhooks, an
 * external provider, calibration, plan deviation, and the replay and org halt
 * blocks. So it can only ever clear a hold that org policies raised, and any
 * of those later checks can still hold or block the same call.
 *
 * "Harmless" means a complete preview in which every finding is `info`
 * (judgeEffect). One caution, one unknown code, or a run that did not finish
 * is enough to leave the hold in place.
 */
export function applyEffectAutoPass(
  policies: PolicyRow[],
  context: GuardEvalContext,
  acc: GuardAccumulator,
  riskScore: number,
): void {
  if (acc.highestDecision !== 'require_approval' || !context.observed_effect) return;
  const settings = readSettings(policies, context);
  if (!settings.autoPass || !settings.policy) return;
  const { verdict, codes } = judgeEffect(context.observed_effect);
  if (verdict !== 'harmless') return;
  const refusal = autoPassRefusal(policies, context, acc, riskScore, settings.maxRisk);
  if (refusal) {
    // Say so. A silent refusal reads as "my rule stopped working".
    acc.warnings.push(`${settings.policy.name}: the preview saw no harm, but a person still decides because ${refusal}`);
    return;
  }
  const cleared = [...acc.reasons];
  const said = [
    `${settings.policy.name}: the preview saw no harm, so this ran WITHOUT human review. `
    + `No human approved this action. Preview: ${sayEffect(context)}`,
    ...cleared.map((r) => `preview passed: ${r}`),
  ];
  acc.clearedHold = { reasons: cleared, gatingPolicies: [...acc.gatingPolicies], said, policyName: settings.policy.name };
  acc.warnings.push(...said);
  acc.matchedPolicies.push(settings.policy.id);
  acc.highestDecision = 'allow';
  acc.reasons.length = 0;
  // The rules that asked no longer hold anything. Left in the ledger, they
  // would let the budget relax a hold that a later check raises on this call.
  acc.gatingPolicies.length = 0;
  acc.effectPreview = { verdict, codes, outcome: 'auto_passed', policy_id: settings.policy.id, cleared };
}

/**
 * The same questions for an evaluation that did not finish: the deadline fired,
 * or a phase threw. Runs on the final accumulator, before the degraded action
 * (which an operator may have set to `allow`) is applied to it. Pure and
 * synchronous, so nothing here can be cut short in turn.
 *
 *  - Harm that was seen holds. applyEffectRaise sits near the end of the
 *    evaluation, so without this a slow webhook would lose it. It holds even
 *    under `on_harmful: warn`: that choice was made for calls every other check
 *    had a look at.
 *  - Nothing is passed. An auto pass is safe only because every later check can
 *    still hold the call, and here some of them never ran. So the hold it
 *    cleared comes back, with its reasons and its ungrantable marks, and the
 *    record no longer says that it ran with no review.
 *
 * An outcome the evaluation reached on its own is left alone, so a hold that a
 * grant or a pause already lifted is not raised a second time.
 *
 * @param policies what was loaded before the cut; empty means the defaults.
 */
export function settleEffectAfterCut(
  policies: PolicyRow[],
  context: GuardEvalContext,
  acc: GuardAccumulator,
): void {
  const { clearedHold, effectPreview } = acc;
  if (!clearedHold || effectPreview?.outcome !== 'auto_passed') {
    if (!effectPreview) applyEffectRaise(policies, context, acc, { cutShort: true });
    return;
  }
  acc.reasons.unshift(...clearedHold.reasons);
  acc.gatingPolicies.unshift(...clearedHold.gatingPolicies);
  raiseDecision(acc, 'require_approval');
  acc.warnings = acc.warnings.filter((w) => !clearedHold.said.includes(w));
  acc.warnings.push(`${clearedHold.policyName}: the preview saw no harm, but a person still decides because the check did not finish`);
  acc.matchedPolicies = acc.matchedPolicies.filter((id) => id !== effectPreview.policy_id);
  acc.effectPreview = { verdict: effectPreview.verdict, codes: effectPreview.codes, outcome: 'recorded', policy_id: null };
  delete acc.clearedHold;
}
