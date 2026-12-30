// Which pack a /stops page names, and why. Pure functions over the generated
// data, shared by index.js (what the pages read), scripts/stops/lib/harness.mjs
// (what the generator stores) and the tests, so all three pick the same pack.
//
// Nothing here decides a verdict. It only ranks verdicts that already exist.

export const STOP_DECISIONS = ['require_approval', 'block'];
export const isStop = (decision) => STOP_DECISIONS.includes(decision);

const SAME_AS_INSTALLED = 'same';
const INTERRUPTING_TIERS = new Set(['HOLD', 'BLOCK']);
// A rule that names action types, paths or evidence flags says more about the
// command than a bare risk threshold, and a threshold says more than a role
// envelope or a test status gate, which stop a command for reasons that have
// nothing to do with the command.
const KIND_RANK = { named: 0, threshold: 1, other: 2 };

/** Stored verdicts with the 'same' shorthand expanded back into objects. */
export function expandVerdicts(stored) {
  return stored.map((verdict) => {
    const installed = {
      decision: verdict.decision,
      riskScore: verdict.riskScore,
      matchedPolicies: verdict.matchedPolicies,
      reasons: verdict.reasons,
    };
    return {
      pack: verdict.pack,
      ...installed,
      whenShortListed: verdict.whenShortListed === SAME_AS_INSTALLED ? installed : verdict.whenShortListed,
    };
  });
}

function inState(verdict, state) {
  return state === 'installed' ? verdict : verdict.whenShortListed;
}

/**
 * Every (pack, rule) pair that stops the call in `state`, in pack order then
 * rule order. A rule counts when it can interrupt in this state and the
 * verdict names it. A pack that stops the call through no rule this can
 * identify still gets one candidate, with `rule: null`.
 *
 * `state` is 'installed' (as the product installs the pack) or 'shortListed'
 * (every rule of the pack put on the Short List through the /policies screen).
 */
export function stopCandidates(packs, headline, state) {
  const out = [];
  packs.forEach((pack, packIndex) => {
    const verdict = inState(headline[packIndex], state);
    if (!verdict || !isStop(verdict.decision)) return;
    const named = (rule) =>
      verdict.reasons.some((reason) => reason.startsWith(`${rule.name}: `)) || verdict.matchedPolicies.includes(rule.name);
    const rules = (pack.rules || [])
      .map((rule, ruleIndex) => ({ rule, ruleIndex }))
      .filter(({ rule }) => INTERRUPTING_TIERS.has(state === 'installed' ? rule.tier : rule.promotion?.tier))
      .filter(({ rule }) => named(rule));
    if (rules.length === 0) out.push({ pack: pack.id, packIndex, ruleIndex: 0, rule: null });
    for (const { rule, ruleIndex } of rules) {
      out.push({
        pack: pack.id,
        packIndex,
        ruleIndex,
        rule: {
          name: rule.name,
          kind: state === 'installed' ? rule.kind : rule.promotion.kind,
          // True when putting the rule on the Short List changed nothing in it
          // but the decision. A rule the editor rewrote is never preferred.
          exact: state === 'installed' ? true : rule.promotion.exact,
          steps: state === 'installed' ? [] : rule.promotion.steps,
        },
      });
    }
  });
  return out;
}

/**
 * Best candidate first. Each candidate carries `twinStopped`: whether the same
 * pack, in the same state, also stops the entry's safe twin.
 *   1. the stopping rule was not rewritten on its way to the Short List
 *   2. the safe twin still runs
 *   3. named rule, then risk threshold, then anything else
 *   4. pack order, then rule order
 */
export function compareCandidates(a, b) {
  return (
    Number(!a.rule?.exact) - Number(!b.rule?.exact) ||
    Number(a.twinStopped) - Number(b.twinStopped) ||
    (a.rule ? KIND_RANK[a.rule.kind] : 3) - (b.rule ? KIND_RANK[b.rule.kind] : 3) ||
    a.packIndex - b.packIndex ||
    a.ruleIndex - b.ruleIndex
  );
}

/**
 * How the headline call gets stopped, before any single rule recipe is run:
 *   'default'    the default pack stops it as installed
 *   'installed'  the default does not, another pack or mode does as installed
 *   'short-list' nothing does as installed, at least one pack does once its
 *                rules are on the Short List
 *   'none'       nothing shipped stops it
 */
export function stopModeBeforeRecipe(packs, headline) {
  const defaultIndex = packs.findIndex((pack) => pack.isDefault);
  if (isStop(headline[defaultIndex].decision)) return 'default';
  if (headline.some((verdict) => isStop(verdict.decision))) return 'installed';
  if (headline.some((verdict) => verdict.whenShortListed && isStop(verdict.whenShortListed.decision))) return 'short-list';
  return 'none';
}
