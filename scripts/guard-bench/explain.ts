/**
 * guard-bench explainer adapter: the plain English sentence an operator would
 * read for a call, and whether the explainer was confident.
 *
 * The sentence comes from the shipped `describeAction`
 * (app/lib/plain-language/index.ts), fed the fields the Approvals inbox and the
 * decision page feed it: the goal line, the stored act and the guard's own
 * tags. It speaks with the guard engine's sentence and keeps the older rules as
 * the fallback.
 *
 * To score the older rules alone, change the ONE line marked SWITCH at the
 * bottom (or pass `--explainer describeAction` for a single run).
 */

import { describeAction, describeActionLegacy, type DescribeInput, type PlainDescription } from '../../app/lib/plain-language/index';

export interface BenchExplanation {
  sentence: string;
  /** True only when the explainer read the whole call with confidence. */
  confident: boolean;
  /** null = the explainer does not say. */
  reversible: boolean | null;
  /** Which explainer rule spoke, when it names one. */
  rule: string | null;
  warnings: string[];
}

export interface ExplainInput {
  /** The POST /api/guard body, after server validation and evidence folding. */
  context: Record<string, unknown>;
  /** The raw result of evaluateGuard, or null when the route rejected the body. */
  result: Record<string, unknown> | null;
}

export type Explainer = (input: ExplainInput) => BenchExplanation;

function fromDescription(d: PlainDescription): BenchExplanation {
  return {
    sentence: d.headline,
    confident: d.confidence === 'high',
    reversible: d.reversible === 'unknown' ? null : d.reversible,
    rule: d.ruleId,
    warnings: d.warnings,
  };
}

/** The wording before the engine was wired in: the plain-language rules alone. Kept to compare. */
export const explainWithDescribeAction: Explainer = ({ context }) =>
  fromDescription(describeActionLegacy(context as DescribeInput));

/** The fields that need no guard context: all a chat message has when the context read fails. */
function cardFields(context: Record<string, unknown>): DescribeInput {
  const { action_type, declared_goal, risk_score, target, intel } = context as DescribeInput;
  return { action_type, declared_goal, risk_score, target, intel };
}

/**
 * `describeAction` without the act: the sentence in a Telegram or Discord
 * message when the guard context could not be read. `rule` is `engine` or `engine.stop` when the engine spoke.
 */
export const explainWithEngine: Explainer = ({ context }) => fromDescription(describeAction(cardFields(context)));

/**
 * The shipped card: the same with the stored act and the guard's own tags, as
 * app/api/actions/route.ts and PoliciesTab.tsx pass them. The sentence scored
 * here is the sentence an operator reads before pressing Allow or Deny.
 */
export const explainWithAct: Explainer = ({ context }) =>
  fromDescription(describeAction({ ...cardFields(context), act: context.act, evidence_flags: context.evidence_flags }));

export const EXPLAINERS = {
  describeAction: explainWithDescribeAction,
  engine: explainWithEngine,
  'engine-act': explainWithAct,
} satisfies Record<string, Explainer>;

export type ExplainerName = keyof typeof EXPLAINERS;

// SWITCH: 'engine-act' scores the shipped card sentence; 'engine' the one without the
// stored act (a chat message when the context read fails); 'describeAction' the older rules alone, as before the engine was wired in.
export const ACTIVE_EXPLAINER: ExplainerName = 'engine-act';

export function isExplainerName(name: string): name is ExplainerName {
  return Object.prototype.hasOwnProperty.call(EXPLAINERS, name);
}
