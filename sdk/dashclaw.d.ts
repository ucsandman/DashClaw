export type JsonObject = Record<string, unknown>;

export type Act = {
  kind: 'shell' | 'http' | 'sql' | 'file' | 'tool' | string;
  command?: string;
  /** Language of `command`. Leave out when unknown; the server then works it out from the text. */
  shell?: 'sh' | 'powershell' | 'cmd';
  statement?: string;
  request?: {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    body_excerpt?: string;
    [key: string]: unknown;
  };
  file?: {
    path?: string;
    /** What the act does to the file. Absent means a write. */
    op?: 'read' | 'write' | 'edit' | 'delete';
    /** Every file a multi-file patch touches, `path` included; at most 100. */
    paths?: string[];
    content_excerpt?: string;
    [key: string]: unknown;
  };
  /** kind 'tool': any tool call that is not a shell command, HTTP request, SQL statement or file act. */
  tool?: {
    name: string;
    /**
     * JSON of the tool's arguments; at most 8192 chars. The client replaces values below
     * secret-named keys and known key shapes by [REDACTED]. Replace any other secret yourself.
     */
    input_excerpt?: string;
    /** Size of the full argument JSON before clipping. */
    input_bytes?: number;
    /** How many secret values were removed from input_excerpt. */
    secrets_found?: number;
    [key: string]: unknown;
  };
  /** How many secret values were removed from this act before sending (any kind). Never send the values. */
  secrets_found?: number;
  /** Set by the client when it masked a value: ties an approval to the exact act. */
  fingerprint?: string;
  [key: string]: unknown;
};

export type GuardVerdict = 'allow' | 'warn' | 'block' | 'require_approval' | 'allow_contained';

export interface GuardContext extends JsonObject {
  action_type: string;
  declared_goal: string;
  risk_score?: number;
  confidence?: number;
  agent_id?: string;
  agent_name?: string;
  systems_touched?: string[];
  reversible?: boolean;
  target?: string;
  write_paths?: string[];
  act?: Act;
  client_capabilities?: string[];
  idempotency_key?: string;
  approval_wait_seconds?: number;
  approval_window_seconds?: number;
  task_id?: string;
}

export interface GuardDecision extends JsonObject {
  decision: GuardVerdict;
  reason?: string | null;
  reasons?: string[];
  warnings?: string[];
  signals?: string[];
  action_id?: string;
  decision_id?: string;
  recorded?: boolean;
  approval_mode?: 'durable';
  approval_expires_at?: string;
  execution_claim_required?: boolean;
  strict_execution_claim?: boolean;
  claim_protocol?: number;
  risk_score?: number;
  agent_risk_score?: number;
  verification_status?: 'verified' | 'unverified' | 'expired' | 'failed' | 'unknown_issuer';
}

export interface ActionRecord extends JsonObject {
  action_id: string;
  status: string;
  approved_by?: string | null;
  approval_mode?: 'durable';
  approval_expires_at?: string | null;
  action_type?: string;
  declared_goal?: string;
  risk_score?: number;
}

export interface ActionResponse extends JsonObject {
  action: ActionRecord;
  action_id: string;
  idempotent_replay?: boolean;
}

export interface ApprovalResult extends JsonObject {
  action: ActionRecord;
  open_loops?: JsonObject[];
  assumptions?: JsonObject[];
  message_summary?: JsonObject;
}

export interface ActionOutcome extends JsonObject {
  action_id: string;
  status: 'pending' | 'completed' | 'partial' | 'failed' | 'lost_confirmation';
  outcome_at?: string | null;
  summary?: string | null;
  error_message?: string | null;
  progress?: JsonObject | null;
  elapsed_ms?: number | null;
}

export interface DashClawOptions {
  baseUrl: string;
  apiKey: string;
  agentId: string;
  agentName?: string;
  authToken?: string;
  timeoutMs?: number;
}

export interface RunGovernedParams extends GuardContext {
  wait?: boolean;
}

export class ApprovalDeniedError extends Error {
  decision: unknown;
}

export class GuardBlockedError extends Error {
  decision: GuardDecision;
}

export class ApprovalPendingError extends Error {
  actionId: string;
  approvalExpiresAt?: string;
}

export class ExecutionClaimError extends Error {
  actionId: string;
  attemptId: string;
}

export class OutcomeConfirmationError extends Error {
  actionId: string;
}

export function scrubAct<T extends Act | null | undefined>(act: T): T;

export class DashClaw {
  constructor(options: DashClawOptions);
  readonly baseUrl: string;
  readonly agentId: string;

  guard(context: GuardContext, options?: { record?: boolean }): Promise<GuardDecision>;
  createAction(action: GuardContext): Promise<ActionResponse>;
  runGoverned<T>(act: Act, params: RunGovernedParams, fn: () => T | Promise<T>): Promise<T>;
  resumeGoverned<T>(actionId: string, act: Act, context: GuardContext, fn: () => T | Promise<T>): Promise<T>;
  guardedFetch(url: string | URL, init?: RequestInit, params?: Partial<RunGovernedParams> & { approval_window_seconds?: never }): Promise<Response>;
  claimExecution(actionId: string, act: Act, guardContext?: GuardContext): Promise<{
    claimed: true;
    action_id: string;
    attempt_id: string;
    claimed_at?: string;
    approval_mode?: 'durable';
    strict_execution_claim?: boolean;
  }>;
  updateOutcome(actionId: string, outcome: JsonObject): Promise<JsonObject>;
  getAction(actionId: string): Promise<ApprovalResult>;
  getPendingApprovals(limit?: number, offset?: number): Promise<JsonObject>;
  approveAction(actionId: string, decision: 'allow' | 'deny', reasoning?: string): Promise<JsonObject>;
  resolveContainment(actionId: string, verdict: 'promote' | 'discard'): Promise<JsonObject>;
  listContained(options?: { status?: string; limit?: number }): Promise<JsonObject>;
  recordAssumption(assumption: JsonObject): Promise<JsonObject>;
  waitForApproval(actionId: string, options?: { timeout?: number; interval?: number }): Promise<ApprovalResult>;
  getSignals(): Promise<JsonObject>;
  actionContext(actionId: string): {
    recordAssumption(assumption: JsonObject): Promise<JsonObject>;
    updateOutcome(outcome: JsonObject): Promise<JsonObject>;
  };
  createPairing(publicKeyPem: string, options?: { algorithm?: string; agentName?: string }): Promise<JsonObject>;
  waitForPairing(pairingId: string, options?: { timeout?: number; interval?: number }): Promise<JsonObject>;
  scanPromptInjection(text: string, options?: { source?: string }): Promise<JsonObject>;
  createSession(agentId: string, workspace?: string, branch?: string | null): Promise<JsonObject>;
  getSession(sessionId: string): Promise<JsonObject>;
  updateSession(sessionId: string, updates: JsonObject): Promise<JsonObject>;
  listSessions(filters?: JsonObject): Promise<JsonObject>;
  getSessionEvents(sessionId: string): Promise<JsonObject>;
  getActionGraph(actionId: string): Promise<JsonObject>;
  reportActionOutcome(actionId: string, payload: JsonObject): Promise<JsonObject>;
  getActionOutcome(actionId: string): Promise<ActionOutcome>;
  reportActionSuccess(actionId: string, summary?: string): Promise<JsonObject>;
  reportActionFailure(actionId: string, errorMessage: string, summary?: string): Promise<JsonObject>;
  reportActionPartial(actionId: string, progress: JsonObject, summary?: string): Promise<JsonObject>;
  deriveIdempotencyKey(parts: JsonObject): string;
  simulatePolicy(input?: { policy_type?: string; rules?: JsonObject; days?: number }): Promise<JsonObject>;
  createDelegationConstraint(rules: JsonObject, options?: JsonObject): Promise<JsonObject>;
  createTeamTask(task: JsonObject): Promise<JsonObject>;
  appendTeamTaskEvent(taskId: string, event: JsonObject): Promise<JsonObject>;
  updateTeamTask(taskId: string, patch: JsonObject): Promise<JsonObject>;
  submitPlan(plan: JsonObject): Promise<JsonObject>;
  getPlan(planId: string): Promise<JsonObject>;
  attestPlan(planId: string, planHash: string): Promise<JsonObject>;
  listPlans(options?: JsonObject): Promise<JsonObject>;
  resolvePlan(planId: string, verdict: string, options?: JsonObject): Promise<JsonObject>;
  waitForPlanReview(planId: string, options?: { timeout?: number; interval?: number }): Promise<JsonObject>;
}
