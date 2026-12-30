const DEFAULT_FORM_STATE = {
  name: '',
  type: 'risk_threshold',
  action: 'block',
  threshold: 80,
  // Containment band (RFC containment-verdicts, Locked Decision 10) — optional,
  // risk_threshold-only. '' means unset (no band); carried through compile/
  // decompile the same way `tests` is, so an editor round-trip never silently
  // destroys it (IMPORTANT 4, final fix wave 2026-07-27).
  containAbove: '',
  // Short List opt-in (spec §4.3). `shortList` compiles to rules.short_list,
  // which the POST/PATCH route cap-checks; `ungrantable` is only meaningful
  // alongside it, so it is dropped when the line is not on the list.
  shortList: false,
  ungrantable: false,
  actionTypes: [],
  maxActions: 50,
  windowMinutes: 60,
  webhookUrl: '',
  webhookTimeout: 5000,
  webhookOnTimeout: 'require_approval',
  instruction: '',
  fallback: 'require_approval',
  // non_fabrication
  contentPath: 'content',
  sourcePath: 'source_of_truth',
  onViolation: 'block',
  // behavioral_anomaly
  similarityThreshold: 0.75,
  minHistory: 5,
  // permission_escalation
  enforce: true,
  // green_contract
  requiredLevel: 'workspace',
  // branch_freshness
  freshness: ['stale', 'diverged'],
  maxCommitsBehind: 0,
  // protected_path (Behavior Learning)
  protectedPaths: [],
  // agent_allowlist (Behavior Learning)
  allowedActionTypes: [],
  // require_evidence
  enforcement: 'require_approval',
  agentIds: [],
  // allow_grant
  actionType: '',
  targetPrefix: '',
  // delegation_constraint (Subagent Constraint) — allowedActionTypes is shared
  // with agent_allowlist above.
  parent: '*',
  childTypes: ['*'],
  maxRiskScore: 60,
  blockedActionTypes: [],
  blockedPathGlobs: [],
  // role_constraint tool-level scope (glob patterns matched against the
  // harness tool name) — mirrors allowedActionTypes/blockedActionTypes above.
  allowedTools: [],
  blockedTools: [],
  maxDepth: '',
  // assumption_hold — the risk FLOOR below which nothing is held (reads and
  // other low-risk calls); windowMinutes above is shared with rate_limit.
  minRiskScore: 40,
  escalateAction: 'require_approval',
  requireVerifiedParent: false,
  // deviation_response (plan-deviation events, RFC 2026-08-11) — per-kind
  // consequence; 'ignore' means the kind is omitted from compiled on_kind.
  deviationOnKind: {
    act_substitution: 'ignore',
    scope_escape: 'ignore',
    unplanned_action: 'ignore',
    goal_drift: 'ignore',
  },
  deviationMinSeverity: 'info',
  // verification_contract — what to do with a contract item whose verification
  // tier cannot be discharged. The defaults are the honest ones: a test-tier
  // check nobody ran blocks (a check that did not run is not evidence), and an
  // obligation the spec never resolved holds for a human rather than passing.
  // requireContract stays off so an org can adopt contracts before demanding
  // them; onViolation/actionTypes/floorMinRisk above are shared with the other
  // types that use them.
  requireContract: false,
  onUncheckedTestTier: 'block',
  onInsufficientSpec: 'require_approval',
  // catastrophe_floor — minimum risk floor for destructive action types;
  // require_irreversible defaults true so only irreversible acts trip it.
  floorMinRisk: 85,
  floorRequireIrreversible: true,
  // repo_boundary — the whole stored rules object, so editing a row never
  // drops a name list (or a `_repo` marker) this form has no control for.
  repoRules: { boundary: 'production', action: 'require_approval' },
  // optional inline test recipes (A1): [{ name, input, expect: { decision } }]
  tests: [],
};

// Single source of truth for the policy-type picker (label + one-line
// description), shared by the manual authoring panel and the generated-draft
// editor so both expose every backend-enforced type. Mirrors the canonical
// POLICY_TYPES list in app/lib/validate.js.
export const POLICY_TYPE_OPTIONS = [
  { value: 'risk_threshold', label: 'Risk Threshold', desc: 'Block or warn when risk score exceeds a threshold' },
  { value: 'require_approval', label: 'Require Approval', desc: 'Require approval for specific action types' },
  { value: 'block_action_type', label: 'Block Action Type', desc: 'Block specific action types entirely' },
  { value: 'warn_action_type', label: 'Warn Action Type', desc: 'Warn (but allow) when specific action types are attempted' },
  { value: 'allow_grant', label: 'Allow Grant', desc: 'Explicitly allow an action type, optionally scoped to a target prefix' },
  { value: 'rate_limit', label: 'Rate Limit', desc: 'Warn or block when an agent exceeds action frequency' },
  { value: 'webhook_check', label: 'Webhook Check', desc: 'Call an external endpoint for custom decision logic' },
  { value: 'permission_escalation', label: 'Permission Escalation', desc: 'Block actions whose required tool permission exceeds the agent’s approved pairing level' },
  { value: 'green_contract', label: 'Green Contract', desc: 'Gate actions (e.g. deploy) until tests reach a required green level' },
  { value: 'branch_freshness', label: 'Branch Freshness', desc: 'Block actions when the branch is stale/diverged or too many commits behind' },
  { value: 'non_fabrication', label: 'Non-Fabrication', desc: 'Block or route to approval outbound content that states a fact not traceable to its source-of-truth' },
  { value: 'protected_path', label: 'Protected Path', desc: 'Warn or require approval when an action touches sensitive paths (auth, secrets, billing, middleware, …)' },
  { value: 'agent_allowlist', label: 'Agent Allowlist', desc: 'Warn (or escalate) when an agent uses an action type outside its observed safe envelope' },
  { value: 'require_evidence', label: 'Evidence Required', desc: 'Escalate guard calls that declare intent without attaching the actual act (command, request, statement, or file write)' },
  { value: 'delegation_constraint', label: 'Subagent Constraint', desc: 'Cap what a spawned subagent may do — risk ceiling, action types, paths, depth' },
  { value: 'role_constraint', label: 'Role Constraint', desc: 'A named authority bundle for the targeted agents — allowed/blocked action types, risk ceiling, path scope' },
  { value: 'deviation_response', label: 'Deviation Response', desc: 'Consequence per plan-deviation kind — warn, require approval, or block when an agent departs from its approved plan' },
  { value: 'assumption_hold', label: 'Assumption Hold', desc: 'Hold the next consequential action after one of the agent’s assumptions is invalidated — until a human confirms' },
  { value: 'catastrophe_floor', label: 'Catastrophe Floor', desc: 'Hold or block irreversible destructive action types at or above a risk floor — the backstop when the calibrated controller cannot interrupt' },
  { value: 'verification_contract', label: 'Verification Contract', desc: 'Refuse to let an unverified obligation read as a pass — block a failed or unrun check, and hold for a human when the spec never settled the question' },
  { value: 'repo_boundary', label: 'Repository Boundary', desc: 'One line a repository draws around production, deploys, files git cannot restore, secrets or machine trust, with the names that belong to it' },
];

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseAgentIds(policy) {
  if (!policy?.agent_ids) return [];
  try {
    const parsed = JSON.parse(policy.agent_ids);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseRules(policy) {
  try {
    return JSON.parse(policy?.rules || policy?.config || '{}');
  } catch {
    return {};
  }
}

function actionListText(actionTypes = []) {
  const cleaned = Array.isArray(actionTypes)
    ? actionTypes.map((type) => cleanString(type)).filter(Boolean)
    : [];

  if (cleaned.length === 0) return 'selected actions';
  if (cleaned.length === 1) return cleaned[0];
  if (cleaned.length === 2) return `${cleaned[0]} and ${cleaned[1]}`;
  return `${cleaned.slice(0, -1).join(', ')}, and ${cleaned.at(-1)}`;
}

function scopeText(agentIds = []) {
  return Array.isArray(agentIds) && agentIds.length > 0
    ? ` for ${agentIds.length} selected agent${agentIds.length === 1 ? '' : 's'}`
    : '';
}

export function createDefaultPolicyFormState() {
  return JSON.parse(JSON.stringify(DEFAULT_FORM_STATE));
}

// --- Small shared predicates/helpers (keep each compiler/summary builder flat) ---

// A numeric/text field counts as "present" when it is neither '' nor null/undefined.
const hasValue = (value) => value !== '' && value != null;

// filter(Boolean) only — drops falsy entries without trimming (summary counts).
const cleanList = (value) => (Array.isArray(value) ? value.filter(Boolean) : []);

// trim each entry then drop empties (compile payload for the protected_path list).
const cleanStringList = (value) =>
  (Array.isArray(value) ? value.map((entry) => cleanString(entry)).filter(Boolean) : []);

// Capitalized leading verb shared by most summaries ("Block" / "Warn on" /
// "Require approval for"). rate_limit uses a "when"-suffixed variant inline.
function actionVerb(action) {
  if (action === 'block') return 'Block';
  if (action === 'warn') return 'Warn on';
  return 'Require approval for';
}

function serializeAgentIds(agentIds) {
  return Array.isArray(agentIds) && agentIds.length > 0 ? JSON.stringify(agentIds) : null;
}

// --- repo_boundary ------------------------------------------------------------

const REPO_BOUNDARY_SENTENCES = {
  production: 'a command changes this repository\'s production (the hosts, apps, namespaces and other names listed in the rule)',
  deploy: 'a command ships this repository to production (its deploy commands and deploy branches)',
  irreplaceable: 'a delete reaches files git cannot bring back',
  secret_egress: 'a real secret file is sent off this machine or staged for commit',
  machine_trust: 'a command changes what this machine trusts (shell startup files, SSH keys, git hooks, agent settings)',
  spend: 'a command creates a cloud resource that is billed until it is deleted',
};

// Kinds whose bare name would not say what it is.
const REPO_KIND_PREFIX = {
  db: 'database', var: 'variable', namespace: 'namespace', context: 'context', project: 'project',
  stage: 'stage', bucket: 'bucket', remote: 'remote', dataset: 'dataset',
};

const SHOWN_NAMES = 2;

function repoBoundaryNames(rules) {
  const list = (field, prefix = '') =>
    cleanStringList(rules[field]).map((name) => (prefix ? `${prefix} ${name}` : name));
  switch (rules.boundary) {
    case 'production':
      return Object.entries(rules.targets || {}).flatMap(([kind, names]) =>
        cleanStringList(names).map((name) => (REPO_KIND_PREFIX[kind] ? `${REPO_KIND_PREFIX[kind]} ${name}` : name)));
    case 'deploy':
      return [...list('commands'), ...list('branches', 'branch'), ...list('tags', 'tag')];
    case 'secret_egress':
      return [...list('paths'), ...list('vars')];
    default:
      return list('paths');
  }
}

// Only what is not already the row's own boundary, and only what is known.
function alsoBoundaries(rules) {
  return cleanStringList(rules.also).filter((b) => b !== rules.boundary && Object.hasOwn(REPO_BOUNDARY_SENTENCES, b));
}

/**
 * The plain sentence for one repository boundary, naming a few of its names
 * when the rule carries any. Returns null for an unknown boundary. Shared by
 * the form summary and the interruption contract (policy-modes/contract.ts).
 */
export function repoBoundarySentence(rules = {}) {
  if (!Object.hasOwn(REPO_BOUNDARY_SENTENCES, rules.boundary)) return null;
  const base = REPO_BOUNDARY_SENTENCES[rules.boundary];
  // A row that draws several lines says each of them; the names belong to the first.
  const also = alsoBoundaries(rules);
  if (also.length > 0) return [base, ...also.map((b) => REPO_BOUNDARY_SENTENCES[b])].join(', or ');
  const names = repoBoundaryNames(rules);
  if (names.length === 0) return base;
  const more = names.length > SHOWN_NAMES ? ` (+${names.length - SHOWN_NAMES} more)` : '';
  const lead = rules.boundary === 'production' ? 'changes to production' : base.replace(/ \(.*\)$/, '');
  return `${lead}: ${names.slice(0, SHOWN_NAMES).join(', ')}${more}`;
}

// Trim the name lists and drop the ones somebody emptied; every other key
// passes through. A list that is not made of words (`reads` holds objects) and
// one stored empty (`branches: []` still speaks about pushes) are kept as they are.
function compileRepoRules(repoRules) {
  const rules = {};
  for (const [key, value] of Object.entries(repoRules || {})) {
    if (Array.isArray(value)) {
      const list = value.every((entry) => typeof entry === 'string') ? cleanStringList(value) : value;
      if (list.length > 0 || value.length === 0) rules[key] = list;
    } else if ((key === 'targets' || key === 'safe') && value && typeof value === 'object') {
      const set = compileRepoRules(value);
      if (Object.keys(set).length > 0) rules[key] = set;
    } else {
      rules[key] = value;
    }
  }
  return rules;
}

function decompileRepoRules(rules) {
  const { tests, short_list: shortList, ungrantable, ...rest } = rules;
  return { ...rest, action: rest.action ?? 'require_approval' };
}

// --- Per-type handlers --------------------------------------------------------
// One entry per policy type, co-locating the two type-specific concerns:
//   compile(form)          -> the stored `rules` object
//   summary(form, scoped)  -> the human-readable sentence
// A single enumeration keeps both dispatchers flat (no per-function switch) and
// avoids two parallel type tables drifting apart.
const POLICY_TYPE_HANDLERS = {
  risk_threshold: {
    compile: (form) => {
      const rules = { threshold: Number(form.threshold) || 0, action: form.action };
      // Containment band (Locked Decision 10): omitted entirely when unset,
      // matching every other optional field in this file — a stored `null`
      // would read as "band starts at risk 0" to the evaluator, not
      // "unconfigured".
      if (hasValue(form.containAbove)) rules.contain_above = Number(form.containAbove) || 0;
      return rules;
    },
    summary: (form, scoped) => {
      const base = `${actionVerb(form.action)} actions when risk is ${Number(form.threshold) || 0} or higher${scoped}.`;
      if (!hasValue(form.containAbove)) return base;
      return `${base} Below that, contain (execute in an isolated worktree for operator promote/discard) once risk reaches ${Number(form.containAbove) || 0}.`;
    },
  },
  require_approval: {
    compile: (form) => ({ action_types: form.actionTypes || [], action: 'require_approval' }),
    summary: (form, scoped) => `Require approval for ${actionListText(form.actionTypes)} actions${scoped}.`,
  },
  block_action_type: {
    compile: (form) => ({ action_types: form.actionTypes || [], action: 'block' }),
    summary: (form, scoped) => `Block ${actionListText(form.actionTypes)} actions entirely${scoped}.`,
  },
  warn_action_type: {
    compile: (form) => ({ action_types: form.actionTypes || [] }),
    summary: (form, scoped) => `Warn on ${actionListText(form.actionTypes)} actions${scoped}.`,
  },
  allow_grant: {
    compile: (form) => {
      const rules = { action_type: cleanString(form.actionType) || '' };
      const prefix = cleanString(form.targetPrefix);
      if (prefix) rules.target_prefix = prefix;
      return rules;
    },
    summary: (form, scoped) => {
      const base = `Explicitly allow ${cleanString(form.actionType) || 'the action type'}`;
      const prefix = cleanString(form.targetPrefix);
      return `${base}${prefix ? ` to ${prefix}` : ''}${scoped}.`;
    },
  },
  rate_limit: {
    compile: (form) => ({
      max_actions: Number(form.maxActions) || 1,
      window_minutes: Number(form.windowMinutes) || 1,
      action: form.action,
    }),
    summary: (form, scoped) =>
      `${form.action === 'block' ? 'Block' : form.action === 'warn' ? 'Warn when' : 'Require approval when'} an agent exceeds ${Number(form.maxActions) || 1} actions in ${Number(form.windowMinutes) || 1} minutes${scoped}.`,
  },
  webhook_check: {
    compile: (form) => ({
      url: cleanString(form.webhookUrl),
      timeout_ms: Number(form.webhookTimeout) || 5000,
      on_timeout: form.webhookOnTimeout || 'require_approval',
    }),
    summary: (form, scoped) => {
      let host = cleanString(form.webhookUrl);
      try {
        host = new URL(form.webhookUrl).hostname;
      } catch {
        // keep raw string
      }
      return `Call ${host || 'the configured webhook'} before allowing the action. If the webhook times out, ${form.webhookOnTimeout || 'require_approval'} the action${scoped}.`;
    },
  },
  non_fabrication: {
    compile: (form) => ({
      ...(Array.isArray(form.actionTypes) && form.actionTypes.length > 0
        ? { action_types: form.actionTypes }
        : {}),
      content_path: cleanString(form.contentPath) || 'content',
      source_path: cleanString(form.sourcePath) || 'source_of_truth',
      on_violation: form.onViolation === 'require_approval' ? 'require_approval' : 'block',
    }),
    summary: (form, scoped) => {
      const nfScope = Array.isArray(form.actionTypes) && form.actionTypes.length > 0
        ? `${actionListText(form.actionTypes)} actions`
        : 'any action';
      return `${form.onViolation === 'require_approval' ? 'Require approval for' : 'Block'} ${nfScope} whose outbound content states a fact not traceable to its source-of-truth${scoped}.`;
    },
  },
  permission_escalation: {
    compile: (form) => ({ enforce: !!form.enforce, action: form.action }),
    summary: (form, scoped) =>
      form.enforce
        ? `${actionVerb(form.action)} actions whose required tool permission exceeds the agent’s approved pairing level${scoped}.`
        : `Permission-escalation policy is configured but disabled — set Enforce to activate it${scoped}.`,
  },
  green_contract: {
    compile: (form) => ({
      action_types: form.actionTypes || [],
      required_level: form.requiredLevel || 'workspace',
      action: form.action,
    }),
    summary: (form, scoped) =>
      `${actionVerb(form.action)} ${actionListText(form.actionTypes)} actions unless test status has reached “${form.requiredLevel || 'workspace'}”${scoped}.`,
  },
  branch_freshness: {
    compile: (form) => ({
      action_types: form.actionTypes || [],
      freshness: Array.isArray(form.freshness) && form.freshness.length > 0
        ? form.freshness
        : ['stale', 'diverged'],
      max_commits_behind: Math.max(0, Number(form.maxCommitsBehind) || 0),
      action: form.action,
    }),
    summary: (form, scoped) => {
      const states = (Array.isArray(form.freshness) ? form.freshness : ['stale', 'diverged']).join(' or ');
      return `${actionVerb(form.action)} ${actionListText(form.actionTypes)} actions when the branch is ${states} and more than ${Number(form.maxCommitsBehind) || 0} commits behind${scoped}.`;
    },
  },
  protected_path: {
    compile: (form) => ({
      paths: cleanStringList(form.protectedPaths),
      action: form.action === 'block' || form.action === 'warn' ? form.action : 'require_approval',
    }),
    summary: (form, scoped) => {
      const count = cleanList(form.protectedPaths).length;
      return `${actionVerb(form.action)} actions that touch ${count > 0 ? `${count} protected path pattern${count === 1 ? '' : 's'}` : 'protected paths'}${scoped}.`;
    },
  },
  agent_allowlist: {
    compile: (form) => ({
      allowed_action_types: cleanStringList(form.allowedActionTypes),
      // warn is the engine default; 'allow' would be a silent no-op so it is excluded.
      action: form.action === 'block' || form.action === 'require_approval' ? form.action : 'warn',
    }),
    summary: (form, scoped) => {
      const count = cleanList(form.allowedActionTypes).length;
      const verb = form.action === 'block' ? 'Block' : form.action === 'require_approval' ? 'Require approval for' : 'Warn on';
      return `${verb} actions whose type is outside the agent’s allowlist${count > 0 ? ` of ${count} action type${count === 1 ? '' : 's'}` : ''}${scoped}.`;
    },
  },
  require_evidence: {
    compile: (form) => ({
      action_types: cleanStringList(form.actionTypes),
      enforcement: form.enforcement === 'warn' || form.enforcement === 'block' ? form.enforcement : 'require_approval',
    }),
    summary: (form, scoped) => {
      const verb = form.enforcement === 'block' ? 'Block' : form.enforcement === 'warn' ? 'Warn on' : 'Require approval for';
      return `${verb} ${actionListText(form.actionTypes)} guard calls that declare intent without attaching the actual act${scoped}.`;
    },
  },
  // Scoped delegation constraints (app/lib/guard/policy.ts) — a no-op for
  // non-composed callers, so most fields are optional and are OMITTED from
  // the compiled rules when empty (an empty allowed_action_types array would
  // read as "nothing is allowed" to the evaluator, not "unconfigured").
  delegation_constraint: {
    compile: (form) => {
      const rules = {
        parent: cleanString(form.parent) || '*',
        child_types: cleanStringList(form.childTypes).length > 0 ? cleanStringList(form.childTypes) : ['*'],
        escalate_action: form.escalateAction === 'block' ? 'block' : 'require_approval',
        require_verified_parent: !!form.requireVerifiedParent,
      };
      if (hasValue(form.maxRiskScore)) rules.max_risk_score = Number(form.maxRiskScore) || 0;
      const allowed = cleanStringList(form.allowedActionTypes);
      if (allowed.length > 0) rules.allowed_action_types = allowed;
      const blocked = cleanStringList(form.blockedActionTypes);
      if (blocked.length > 0) rules.blocked_action_types = blocked;
      const globs = cleanStringList(form.blockedPathGlobs);
      if (globs.length > 0) rules.blocked_path_globs = globs;
      if (hasValue(form.maxDepth)) rules.max_depth = Math.max(1, Math.min(8, Number(form.maxDepth) || 1));
      return rules;
    },
    summary: (form, scoped) => {
      const parent = cleanString(form.parent) || '*';
      const childTypes = cleanStringList(form.childTypes);
      const childLabel = childTypes.length > 0 ? childTypes.join('|') : '*';
      const risk = hasValue(form.maxRiskScore) ? Number(form.maxRiskScore) || 0 : null;
      const riskPart = risk != null ? ` to risk ≤ ${risk}` : '';
      return `Constrain ${parent}:${childLabel}${riskPart}${scoped}.`;
    },
  },
  // Role constraints ("workbenches") — the same tighten-only fields for
  // top-level agents; membership is the policy's agent targeting, so empty
  // optional fields are OMITTED for the same reason as delegation_constraint.
  role_constraint: {
    compile: (form) => {
      const rules = {
        escalate_action: form.escalateAction === 'block' ? 'block' : 'require_approval',
      };
      if (hasValue(form.maxRiskScore)) rules.max_risk_score = Number(form.maxRiskScore) || 0;
      const allowed = cleanStringList(form.allowedActionTypes);
      if (allowed.length > 0) rules.allowed_action_types = allowed;
      const blocked = cleanStringList(form.blockedActionTypes);
      if (blocked.length > 0) rules.blocked_action_types = blocked;
      const globs = cleanStringList(form.blockedPathGlobs);
      if (globs.length > 0) rules.blocked_path_globs = globs;
      const allowedTools = cleanStringList(form.allowedTools);
      if (allowedTools.length > 0) rules.allowed_tools = allowedTools;
      const blockedTools = cleanStringList(form.blockedTools);
      if (blockedTools.length > 0) rules.blocked_tools = blockedTools;
      return rules;
    },
    summary: (form, scoped) => {
      const allowed = cleanStringList(form.allowedActionTypes);
      const risk = hasValue(form.maxRiskScore) ? Number(form.maxRiskScore) || 0 : null;
      const allowedPart = allowed.length > 0 ? ` to ${allowed.join('|')}` : '';
      const riskPart = risk != null ? ` at risk ≤ ${risk}` : '';
      return `Limit the "${cleanString(form.name) || 'role'}" role${allowedPart}${riskPart}${scoped}.`;
    },
  },
  // Deviation response (plan-deviation events, RFC 2026-08-11): per-kind
  // consequence. Kinds left on 'ignore' are omitted from on_kind — an empty
  // on_kind compiles to a policy that enforces nothing (deviations are always
  // recorded regardless; this only sets consequence).
  deviation_response: {
    compile: (form) => {
      const rules = {
        escalate_action: ['warn', 'require_approval', 'block'].includes(form.escalateAction)
          ? form.escalateAction : 'require_approval',
      };
      const onKind = {};
      for (const [kind, action] of Object.entries(form.deviationOnKind || {})) {
        if (action === 'warn' || action === 'require_approval' || action === 'block') onKind[kind] = action;
      }
      if (Object.keys(onKind).length > 0) rules.on_kind = onKind;
      if (['low', 'medium', 'high'].includes(form.deviationMinSeverity)) {
        rules.min_severity = form.deviationMinSeverity;
      }
      return rules;
    },
    summary: (form, scoped) => {
      const kinds = Object.entries(form.deviationOnKind || {}).filter(([, a]) => a !== 'ignore');
      if (kinds.length === 0) return `Record plan deviations without consequence${scoped}.`;
      return `On plan deviation: ${kinds.map(([k, a]) => `${k.replace(/_/g, ' ')} → ${a}`).join(', ')}${scoped}.`;
    },
  },
  // Assumption hold (2026-09-05): all three fields are ALWAYS emitted so the
  // stored rules read the same as the form and a decompile round-trip is exact
  // — unlike the constraint types above, this rule has no "unset" field that
  // would read as "nothing configured" to the evaluator.
  assumption_hold: {
    compile: (form) => ({
      window_minutes: Math.max(1, Math.min(10080, Math.floor(Number(form.windowMinutes) || 60))),
      min_risk_score: hasValue(form.minRiskScore) ? Number(form.minRiskScore) || 0 : 40,
      escalate_action: form.escalateAction === 'block' ? 'block' : 'require_approval',
    }),
    summary: (form, scoped) => {
      const win = Math.max(1, Math.min(10080, Math.floor(Number(form.windowMinutes) || 60)));
      const risk = hasValue(form.minRiskScore) ? Number(form.minRiskScore) || 0 : 40;
      const verb = form.escalateAction === 'block' ? 'Block' : 'Hold for approval';
      return `${verb} any action at risk ≥ ${risk} within ${win} minutes of one of the agent's assumptions being invalidated${scoped}.`;
    },
  },
  // Catastrophe floor: destructive action types at/above min_risk, optionally
  // irreversible-only, held for approval (or blocked). ungrantable rides
  // along when set so a grant can never disarm the floor.
  catastrophe_floor: {
    compile: (form) => {
      const rules = {
        action_types: (Array.isArray(form.actionTypes) ? form.actionTypes : []).map((t) => String(t).trim()).filter(Boolean),
        min_risk: Math.max(0, Math.min(100, Math.floor(Number(form.floorMinRisk) || 0))),
        require_irreversible: form.floorRequireIrreversible !== false,
        action: form.action === 'block' ? 'block' : 'require_approval',
      };
      if (form.ungrantable === true) rules.ungrantable = true;
      return rules;
    },
    summary: (form, scoped) => {
      const types = (Array.isArray(form.actionTypes) ? form.actionTypes : []).join(', ') || 'destructive types';
      const risk = Math.max(0, Math.min(100, Math.floor(Number(form.floorMinRisk) || 0)));
      const verb = form.action === 'block' ? 'Block' : 'Hold for approval';
      const irrev = form.floorRequireIrreversible !== false ? 'irreversible ' : '';
      return `${verb} ${irrev}${types} at risk ≥ ${risk} — catastrophe floor${scoped}.`;
    },
  },
  // Verification contract: every field is ALWAYS emitted (like assumption_hold
  // above) so a decompile round-trip is exact — this rule has no "unset" state
  // that would read as "nothing configured" to the evaluator.
  verification_contract: {
    compile: (form) => ({
      action_types: (Array.isArray(form.actionTypes) ? form.actionTypes : []).map((t) => String(t).trim()).filter(Boolean),
      min_risk: Math.max(0, Math.min(100, Math.floor(Number(form.floorMinRisk) || 0))),
      require_contract: form.requireContract === true,
      on_violation: form.onViolation === 'require_approval' ? 'require_approval' : 'block',
      on_unchecked_test_tier: form.onUncheckedTestTier === 'require_approval' ? 'require_approval' : 'block',
      on_insufficient_spec: form.onInsufficientSpec === 'block' ? 'block' : 'require_approval',
      escalate_action: form.escalateAction === 'block' ? 'block' : 'require_approval',
    }),
    summary: (form, scoped) => {
      const types = (Array.isArray(form.actionTypes) ? form.actionTypes : []).join(', ') || 'every action type';
      const violated = form.onViolation === 'require_approval' ? 'hold for approval' : 'block';
      const unrun = form.onUncheckedTestTier === 'require_approval' ? 'hold for approval' : 'block';
      const unsettled = form.onInsufficientSpec === 'block' ? 'block' : 'hold for a human';
      const missing = form.requireContract === true
        ? ` An action arriving with no contract at all is ${form.escalateAction === 'block' ? 'blocked' : 'held for approval'}.`
        : '';
      return `On ${types}: ${violated} a violated contract item, ${unrun} one whose check never ran, and ${unsettled} an obligation the spec never settled${scoped}.${missing}`;
    },
  },
  repo_boundary: {
    compile: (form) => compileRepoRules(form.repoRules),
    summary: (form, scoped) => {
      const rules = compileRepoRules(form.repoRules);
      const sentence = repoBoundarySentence(rules);
      if (!sentence) return 'Configure a repository boundary.';
      const verb = rules.action === 'block' ? 'Block' : rules.action === 'warn' ? 'Warn' : 'Require approval';
      return `${verb} ${sentence.startsWith('changes to') ? 'for' : 'when'} ${sentence}${scoped}.`;
    },
  },
};

// --- Form state -> stored policy payload (compile) ---

export function compilePolicyPayload(formState) {
  const form = {
    ...createDefaultPolicyFormState(),
    ...formState,
  };

  const handler = POLICY_TYPE_HANDLERS[form.type];
  const rules = handler ? handler.compile(form) : {};

  // Carry optional inline test recipes through unchanged so they persist into
  // the stored rules JSON and feed POST /api/policies/test.
  if (Array.isArray(form.tests) && form.tests.length > 0) {
    rules.tests = form.tests;
  }

  if (form.shortList === true) {
    rules.short_list = true;
    if (form.ungrantable === true) rules.ungrantable = true;
  }

  return {
    name: cleanString(form.name),
    policy_type: form.type,
    rules: JSON.stringify(rules),
    agent_ids: serializeAgentIds(form.agentIds),
  };
}

// --- Stored policy -> form state (decompile) ---

// `||` truthy-fallback, `??` nullish-fallback, and array-or-default — each kept
// as a named helper so the field-by-field decode below stays flat (no inline
// conditionals contributing to this function's complexity).
const orVal = (value, fallback) => value || fallback;
const coalesce = (value, fallback) => value ?? fallback;
const arrOr = (value, fallback) => (Array.isArray(value) ? value : fallback);
const enforceOf = (rules) => (rules.enforce !== undefined ? !!rules.enforce : DEFAULT_FORM_STATE.enforce);

export function decompilePolicyForm(policy) {
  const rules = parseRules(policy);
  const policyType = policy?.policy_type || policy?.type || DEFAULT_FORM_STATE.type;

  return {
    ...createDefaultPolicyFormState(),
    name: cleanString(policy?.name),
    type: policyType,
    action: orVal(rules.action, 'block'),
    threshold: coalesce(rules.threshold, DEFAULT_FORM_STATE.threshold),
    containAbove: coalesce(rules.contain_above, DEFAULT_FORM_STATE.containAbove),
    actionTypes: arrOr(rules.action_types, []),
    maxActions: orVal(rules.max_actions, DEFAULT_FORM_STATE.maxActions),
    windowMinutes: orVal(rules.window_minutes, DEFAULT_FORM_STATE.windowMinutes),
    webhookUrl: orVal(rules.url, ''),
    webhookTimeout: orVal(rules.timeout_ms, DEFAULT_FORM_STATE.webhookTimeout),
    webhookOnTimeout: orVal(rules.on_timeout, DEFAULT_FORM_STATE.webhookOnTimeout),
    instruction: orVal(rules.instruction, ''),
    fallback: orVal(rules.fallback, DEFAULT_FORM_STATE.fallback),
    contentPath: orVal(rules.content_path, DEFAULT_FORM_STATE.contentPath),
    sourcePath: orVal(rules.source_path, DEFAULT_FORM_STATE.sourcePath),
    onViolation: orVal(rules.on_violation, DEFAULT_FORM_STATE.onViolation),
    similarityThreshold: coalesce(rules.similarity_threshold, DEFAULT_FORM_STATE.similarityThreshold),
    minHistory: coalesce(rules.min_history, DEFAULT_FORM_STATE.minHistory),
    enforce: enforceOf(rules),
    requiredLevel: orVal(rules.required_level, DEFAULT_FORM_STATE.requiredLevel),
    freshness: arrOr(rules.freshness, DEFAULT_FORM_STATE.freshness),
    maxCommitsBehind: coalesce(rules.max_commits_behind, DEFAULT_FORM_STATE.maxCommitsBehind),
    actionType: orVal(rules.action_type, ''),
    targetPrefix: orVal(rules.target_prefix, ''),
    protectedPaths: arrOr(rules.paths, DEFAULT_FORM_STATE.protectedPaths),
    allowedActionTypes: arrOr(rules.allowed_action_types, DEFAULT_FORM_STATE.allowedActionTypes),
    parent: orVal(rules.parent, DEFAULT_FORM_STATE.parent),
    childTypes: arrOr(rules.child_types, DEFAULT_FORM_STATE.childTypes),
    maxRiskScore: coalesce(rules.max_risk_score, DEFAULT_FORM_STATE.maxRiskScore),
    blockedActionTypes: arrOr(rules.blocked_action_types, DEFAULT_FORM_STATE.blockedActionTypes),
    blockedPathGlobs: arrOr(rules.blocked_path_globs, DEFAULT_FORM_STATE.blockedPathGlobs),
    allowedTools: arrOr(rules.allowed_tools, DEFAULT_FORM_STATE.allowedTools),
    blockedTools: arrOr(rules.blocked_tools, DEFAULT_FORM_STATE.blockedTools),
    maxDepth: coalesce(rules.max_depth, DEFAULT_FORM_STATE.maxDepth),
    minRiskScore: coalesce(rules.min_risk_score, DEFAULT_FORM_STATE.minRiskScore),
    floorMinRisk: coalesce(rules.min_risk, DEFAULT_FORM_STATE.floorMinRisk),
    floorRequireIrreversible: rules.require_irreversible !== undefined ? !!rules.require_irreversible : DEFAULT_FORM_STATE.floorRequireIrreversible,
    escalateAction: orVal(rules.escalate_action, DEFAULT_FORM_STATE.escalateAction),
    requireVerifiedParent: rules.require_verified_parent !== undefined ? !!rules.require_verified_parent : DEFAULT_FORM_STATE.requireVerifiedParent,
    deviationOnKind: {
      ...DEFAULT_FORM_STATE.deviationOnKind,
      ...(rules.on_kind && typeof rules.on_kind === 'object' ? rules.on_kind : {}),
    },
    deviationMinSeverity: orVal(rules.min_severity, DEFAULT_FORM_STATE.deviationMinSeverity),
    requireContract: rules.require_contract === true,
    onUncheckedTestTier: orVal(rules.on_unchecked_test_tier, DEFAULT_FORM_STATE.onUncheckedTestTier),
    onInsufficientSpec: orVal(rules.on_insufficient_spec, DEFAULT_FORM_STATE.onInsufficientSpec),
    shortList: rules.short_list === true,
    ungrantable: rules.ungrantable === true,
    ...(policyType === 'repo_boundary' ? { repoRules: decompileRepoRules(rules) } : {}),
    tests: arrOr(rules.tests, []),
    agentIds: parseAgentIds(policy),
  };
}

// --- Form state -> human-readable summary ---

export function buildPolicySummary(formState) {
  const form = {
    ...createDefaultPolicyFormState(),
    ...formState,
  };
  const scoped = scopeText(form.agentIds);

  const handler = POLICY_TYPE_HANDLERS[form.type];
  return handler ? handler.summary(form, scoped) : 'Configure a policy rule.';
}
