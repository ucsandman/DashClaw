/**
 * Shared guard types. No runtime code and no sibling imports beyond type-only
 * ones from leaf modules — still the leaf of the guard module graph at runtime,
 * so every other guard/* module can depend on it freely.
 */

import type { GitPushPredicate } from './git-push';

/** SQL client usable as a tagged template AND via `.query()` (Neon/postgres shape). */
export type GuardSql = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>;
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

export interface GuardEvalContext {
  action_type?: string;
  // Set only by the evidence mismatch swap (evaluate.ts): the caller's original
  // declared type, preserved so restrictive action-type policies still match it
  // after action_type is replaced by the derived type.
  declared_action_type?: string;
  agent_id?: string | null;
  agent_name?: string | null;
  risk_score?: number | string | null;
  systems_touched?: unknown;
  reversible?: boolean;
  declared_goal?: string | null;
  verification_status?: string;
  replay_status?: string;
  act_status?: string;
  jti?: string | null;
  act_hash?: string | null;
  // Evidence-first: the caller-attached actual act (shell/http/sql/file) the
  // server classifies (app/lib/guard/evidence.ts), and the grading source it
  // resolved to. Both flow through the persisted decision context.
  act?: unknown;
  // The tool call as the harness received it ({ tool, input, cwd, home, shell,
  // branch }, validated in validate.js). Read by the effect engine
  // (app/lib/guard/engineReport.ts) ahead of `act`. Stored only redacted, inside
  // this context, never as a column of its own.
  tool_call?: unknown;
  /** Server-set seal of the caller's call_fingerprint (call-fingerprint.ts). */
  _call_seal?: string;
  intent_source?: 'evidence' | 'declared';
  /**
   * SERVER-SET-ONLY. The act classifier's tags for this call, written by
   * foldEvidenceIntoContext (evaluate.ts) from the server's own classification
   * of `act`. Deliberately NOT in GUARD_INPUT_SCHEMA (app/lib/validate.js), so
   * a caller-supplied value is stripped before evaluateGuard runs — that strip
   * is the whole reason a decision may be keyed on this field. Never populate
   * it from request input.
   */
  evidence_flags?: string[];
  /** SERVER-SET-ONLY, same rule as evidence_flags: the narrower action types the
   *  evidence proves (`spend`, `migrate`), read by restrictive policies only. */
  evidence_action_types?: string[];
  /** SERVER-SET-ONLY. Protected branches the call force pushes or deletes in any
   *  spelling (`bash -c`, Python), null for all branches. Read by git_push rules. */
  evidence_force_pushes?: Array<string | null>;
  /** SERVER-SET-ONLY, same rule: the engine read a write onto a secret file, from any tool. */
  evidence_secret_write?: boolean;
  target?: string;
  write_paths?: unknown;
  provider?: string;
  vendor?: string;
  provider_id?: string | null;
  cost_estimate?: number;
  cost?: number;
  tool?: { required_permission?: string; name?: string };
  intel?: {
    branch?: { freshness: string; commits_behind?: number; name?: string };
    mcp?: { healthy?: boolean; server?: string };
    green?: { observed_level?: string };
    tool?: { required_permission?: string };
    /**
     * The effect engine's reading on the agent's computer, made before the
     * hook masked and shortened the call. Caller supplied, so it is raise only:
     * clientReport.ts validates it and takes nothing from it that would lower
     * the server's own verdict.
     */
    engine?: {
      verdict?: string; rules?: string[]; flags?: string[]; explain?: string;
      confident?: boolean; reversible?: boolean | null;
      catastrophe?: string | null; force_pushes?: string[];
    };
    /** True when the hook shortened tool_call to fit the wire cap. */
    tool_call_clipped?: boolean;
    /**
     * Emitted by _enrich_bash in hooks/dashclaw_pretool.py, which delegates
     * the classification to hooks/dashclaw_agent_intel/bash_classifier.py.
     * The classifier is the sole authority on risk — the plain-language
     * module reads these and never recomputes them.
     */
    bash?: {
      intent?: 'destructive' | 'write' | 'network' | 'read' | 'unknown';
      risk_score?: number;
      reversible?: boolean;
      validations?: Array<{ check?: string; reason?: string; severity?: string }>;
    };
    /** Emitted by _enrich_file in hooks/dashclaw_pretool.py. */
    file?: {
      sensitive_path?: boolean;
      traversal_detected?: boolean;
      outside_workspace?: boolean;
    };
  };
  client_capabilities?: unknown; // validated in validate.js; array of capability strings
  /**
   * Attestation (2026-09-06). WHICH MODEL and WHICH HARNESS made this call.
   * CALLER-DECLARED, never proof — the hook reads the model out of the
   * harness's own transcript, so a hostile client can state anything. Recorded
   * for attribution and rendered on /decisions; never an enforcement input, and
   * no policy may grant on these alone. Same posture as enforcement_mode.
   */
  attested_model?: string;
  harness?: string;
  harness_version?: string;
  /**
   * The caller's verification contract for this action: the must_haves and
   * prohibitions the work was specified against, each carrying a verification
   * tier and the exogenous `non_inferable` tag written at spec time. Read by the
   * `verification_contract` policy (app/lib/guard/verification-contract.ts).
   *
   * CALLER-DECLARED, like `attested_model` and `enforcement_mode` — the client
   * says what it checked and we cannot prove it. That is fine for the direction
   * this field moves a decision: every disposition it produces is an escalation
   * (block or require_approval), never a grant, so the worst a dishonest client
   * achieves by lying is the verdict it would have had with no contract at all.
   * Never let a policy relax a verdict on the strength of this field.
   *
   * Free-form object; normalized and capped in parseVerificationContract.
   */
  verification_contract?: unknown;
  [field: string]: unknown;
}

export interface PolicyRow {
  id: string;
  name: string;
  policy_type: string;
  rules: string;
  agent_ids?: string | null;
  [field: string]: unknown;
}

export interface PolicyRules {
  threshold?: number;
  action?: string;
  action_types?: string[];
  allowed_action_types?: string[];
  target_prefix?: string;
  /** Branch-aware git-push narrowing (app/lib/guard/git-push.ts).
   *  `git_push` gates a require_approval / block_action_type rule on the
   *  command text; `except_git_push` carves the same class OUT of a
   *  risk_threshold rule so a lower-severity line can own it. */
  git_push?: GitPushPredicate;
  except_git_push?: GitPushPredicate;
  /** risk_threshold: fire only when the server-set context.evidence_flags
   *  intersects this list (e.g. ['protected_target']). Absent = score alone. */
  only_evidence_flags?: string[];
  /** protected_path: also fire when the engine reads a write onto a secret file,
   *  whatever tool, shell or language does it. Absent = the globs alone. */
  any_secret_write?: boolean;
  /** A3: the misfire escape hatch. `commandShapeKey(declared_goal)` values
   *  (app/lib/policy-shapes.ts) this policy must never fire on — a human
   *  click, never auto-applied. Works on any policy type, including
   *  ungrantable lines. */
  shape_exceptions?: string[];
  /** F1: a gating rule marked ungrantable can never have its warn /
   *  require_approval verdict cleared by an allow_grant (control-plane and
   *  catastrophe rules). */
  ungrantable?: boolean;
  /** catastrophe_floor: minimum risk score (0-100) for the floor to fire.
   *  Default 85. */
  min_risk?: number;
  /** catastrophe_floor: when true, the floor only fires on irreversible acts
   *  (context.reversible === false). */
  require_irreversible?: boolean;
  /** F1: allow_grant lifetime stamp (ISO), written at creation; legacy grants
   *  without one age out from the row's created_at. */
  expires_at?: string;
  paths?: string[];
  max_actions?: number;
  /** rate_limit: warn cooldown in minutes (per policy per agent). One warn
   *  per cooldown window; defaults to window_minutes. Applies only when the
   *  policy emits a warn — blocks and require_approvals are never
   *  suppressed. */
  cooldown_minutes?: number;
  window_minutes?: number;
  url?: string;
  timeout_ms?: number;
  on_timeout?: string;
  content_path?: string;
  source_path?: string;
  on_violation?: string;
  similarity_threshold?: number;
  min_history?: number;
  instruction?: string;
  model?: string;
  fallback?: string;
  enforce?: boolean;
  required_level?: string;
  freshness?: string[];
  max_commits_behind?: number;
  max_spend_usd?: number;
  approval_threshold?: number;
  allowed_providers?: string[];
  blocked_providers?: string[];
  budget_usd?: number;
  budget_approval_threshold?: number;
  budget_window_days?: number;
  budget_scope?: string;
  on_failure?: string;
  // require_evidence: escalation applied when a matching call was graded from
  // self-declared intent (no act attached). action_types (above) scopes it;
  // empty = all.
  enforcement?: string;
  // delegation_constraint: bounds a composed subagent's authority to a
  // provable subset of its parent's (agent_id "parent:child" identities only).
  blocked_action_types?: string[];
  parent?: string;
  child_types?: string[];
  max_depth?: number;
  max_risk_score?: number;
  blocked_path_globs?: string[];
  require_verified_parent?: boolean;
  escalate_action?: string;
  // role_constraint tool-level scope: glob patterns (`*` only, no `**`/`?`)
  // matched case-sensitively against context.tool.name (the harness tool name:
  // Bash, Write, mcp__<server>__<tool>). Each list only tightens; a missing
  // tool name (SDK callers) makes both a no-op. `mcp__github__*` covers a server.
  allowed_tools?: string[];
  blocked_tools?: string[];
  contain_above?: number;
  // deviation_response: per-kind consequence for plan-vs-actual deviation
  // (RFC 2026-08-11-plan-deviation-events §7). on_kind maps a deviation kind
  // to warn|require_approval|block; escalate_action doubles as its ceiling.
  on_kind?: Record<string, string>;
  min_severity?: string;
  // verification_contract: how to dispose of a contract item whose verification
  // tier cannot be discharged. `require_contract` makes a missing contract an
  // escalation for the scoped action types (off by default — an org adopts
  // contracts before it can demand them). The three `on_*` fields only loosen
  // the defaults, which are the honest ones: a violated item and a test-tier
  // item nobody ran both block, and an obligation the spec never resolved holds
  // for a human. `action_types` (above) scopes the line; `min_risk` (above)
  // floors it; `escalate_action` (above) is the missing-contract verdict.
  require_contract?: boolean;
  on_unchecked_test_tier?: string;
  on_insufficient_spec?: string;
  // assumption_hold: hold the next consequential action by an agent family
  // after one of its assumptions was invalidated. `window_minutes` (shared with
  // rate_limit above, 1..10080, default 60) is how recent the invalidation must
  // be; `min_risk_score` (0..100, default 40) is the floor below which reads and
  // other low-risk calls are never held; `escalate_action` (shared with the
  // constraint types above) is require_approval by default and only tightens.
  min_risk_score?: number;
}

export interface PolicyResult {
  action: string;
  reason: string;
  nonFabrication?: unknown;
  stripPaths?: string[];
  extraWarnings?: string[];
}

export interface Preliminary {
  decision: string;
  reasons: string[];
  warnings: string[];
  matchedPolicies: string[];
}

export interface GuardDecisionInsert {
  decisionId: string;
  orgId: string;
  agentId: string | null;
  agentName: string | null;
  verificationStatus: string;
  replayStatus: string;
  jti: string | null;
  actStatus: string;
  actHash: string | null;
  decision: string;
  reason: string | null;
  matchedPolicies: string[];
  context: unknown;
  evidence: string | null;
  riskScore: number;
  actionType: string | null;
  /** Client idempotency key, denormalized for the indexed replay lookup (drizzle/0058). */
  idempotencyKey: string | null;
  createdAt: string;
  degraded: boolean;
}
