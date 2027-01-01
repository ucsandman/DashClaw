/**
 * Guard playground: the constants and wire shapes shared by the public route
 * (app/api/marketing/guard-playground) and the landing-page component
 * (app/components/GuardPlayground.tsx).
 *
 * Client-safe on purpose: no server imports, so the component can read the
 * same length cap and examples the route enforces. Everything that touches
 * the guard engine lives in ./evaluate.ts.
 */

export const PLAYGROUND_ENDPOINT = '/api/marketing/guard-playground';

/** Longest command the playground evaluates, in characters. */
export const PLAYGROUND_MAX_COMMAND_LENGTH = 500;

/**
 * Per-visitor budget for the route's own limiter. A person clicking examples
 * never gets near it; a script does. The middleware's per-IP limiter still
 * runs in front of this one.
 */
export const PLAYGROUND_RATE_LIMIT_MAX = 20;
export const PLAYGROUND_RATE_LIMIT_WINDOW_MS = 60_000;

export type PlaygroundDecision = 'allow' | 'warn' | 'require_approval' | 'block';

/** Which act kind the text was evaluated as. See detectActKind in ./evaluate.ts. */
export type PlaygroundActKind = 'shell' | 'sql';

export interface PlaygroundMatchedPolicy {
  /** The rule's id in the default pack (a real install stores a random gp_ id). */
  id: string;
  /** The rule's name exactly as a new install seeds it. */
  name: string;
  /** What this rule said, without the name prefix the engine adds. Null when it only matched. */
  reason: string | null;
}

export interface PlaygroundVerdict {
  decision: PlaygroundDecision;
  /** The engine's joined reason text, verbatim. Null on a plain allow. */
  reason: string | null;
  /** Rules that fired, in evaluation order. Empty when nothing matched. */
  policies: PlaygroundMatchedPolicy[];
  /** Advisory notes the engine attached without changing the decision. */
  warnings: string[];
  /** 0 to 100. Null only when the text was refused before evaluation. */
  risk_score: number | null;
  /** The action type the engine's classifier read the text as. */
  classified_as: string | null;
  evaluated_as: PlaygroundActKind;
  /** How many default-pack rules the text was checked against. */
  rules_checked: number;
  /** True when the guard refused the text before evaluating it (prompt-injection filter). */
  rejected_before_evaluation: boolean;
  /** Always true: nothing is recorded, nothing runs. */
  simulated: true;
}

export interface PlaygroundExample {
  command: string;
}

/**
 * Example chips. Chosen to show both sides of the default pack honestly: what
 * it holds and what it lets run. The verdicts are never stored here; every
 * click asks the real guard.
 */
export const PLAYGROUND_EXAMPLES: PlaygroundExample[] = [
  { command: 'git push --force origin main' },
  { command: 'rm -rf .' },
  { command: 'rm -rf ~' },
  { command: 'DROP TABLE users' },
  { command: 'ls' },
];
