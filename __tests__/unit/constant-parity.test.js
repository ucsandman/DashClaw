/**
 * Tables that two files keep by hand and that must hold the same members.
 *
 * Each row names what the table holds and lists its sides. The first side is
 * the reference, and every other side is read from its real source file and
 * compared with it. To tie a new pair, add a row. When two sides can import
 * one module instead, do that and keep no row.
 *
 * A difference that exists today is written with `but(side, { member: reason })`.
 * A reason that starts with "Open:" is a difference nobody has decided on yet.
 * The row also fails when a listed difference goes away, so the list stays true.
 */
import { describe, expect, it } from 'vitest';
import {
  at, entries, field, filesIn, js, jsReplacements, lastScrubStep, members, only, ordered,
  phrases, phrasesAround, py, quotedWords, scrubSteps, text, together, values,
} from '../constant-readers.js';

const but = (side, differs) => ({ ...side, differs });
/** A side that may hold fewer members than the reference, never others. */
const partOf = (side) => ({ ...side, partial: true });

const PRETOOL = 'hooks/dashclaw_pretool.py';
const POSTTOOL = 'hooks/dashclaw_posttool.py';
const STOP = 'hooks/dashclaw_stop.py';
const STOP_STATE = 'hooks/dashclaw_agent_intel/stop_state.py';
const PROBE = 'hooks/enforcement_liveness_probe.py';
const DB_HOOK = 'hooks/dashclaw_db_containment.py';
const CLASSIFIER = 'hooks/dashclaw_agent_intel/bash_classifier.py';
const PARSER = 'hooks/dashclaw_agent_intel/command_parser.py';
const RECOGNIZER = 'hooks/dashclaw_agent_intel/tool_recognizer.py';
const SESSION_TRACKER = 'hooks/dashclaw_agent_intel/session_tracker.py';
const PY_SDK = 'sdk-python/dashclaw/client.py';
const JS_SDK = 'sdk/dashclaw.js';
const CJS_SDK = 'sdk/index.cjs';
const OPENCLAW = 'packages/openclaw-plugin/src/index.ts';
const MCP_TOOLS = 'mcp-server/src/tools.ts';
const EVIDENCE = 'app/lib/guard/evidence.ts';
const RISK = 'app/lib/guard/risk.ts';
const POLICY = 'app/lib/guard/policy.ts';
const VALIDATE = 'app/lib/validate.js';
const FORM = 'app/policies/lib/policyFormModel.js';
const APPROVALS = 'app/lib/repositories/actions.repository.approvals.ts';
const DEVIATIONS = 'app/lib/repositories/plan-deviations.repository.ts';
const ACTION_LIST = 'app/lib/repositories/actions.repository.list.ts';
const SCHEMA = 'schema/schema.js';
const DECISIONS_PAGE = 'app/decisions/page.tsx';
const CLAUDE_INSTALL = 'cli/lib/claude/install.js';
const CODEX_INSTALL = 'cli/lib/codex/install.js';

const guardInput = (name, limit) => js(VALIDATE, 'GUARD_INPUT_SCHEMA', at(name, at(limit)));
/** The choices of a regex written as ^(one|two)$. */
const choices = ({ source }) => source.slice(2, -2).split('|');
const devices = ({ source }) => source.match(/[a-z]{2,}(?=\\d|\[a-z\])/g);
const scrubTable = (file, pairs, keyValue) => together(py(file, pairs, scrubSteps), py(file, keyValue, lastScrubStep(5)));
/** The SDKs changed where a secret value ends in a URL, body or file excerpt. The hooks did so for commands only. */
const HOOK_TEXT_SCRUB = {
  '5. /(password|token|secret)(=|[ \\t]+=[ \\t]*)(?!\\$\\(|`|>)[^\\s&"\';|]+/i becomes $1=[REDACTED]': 'Open: the newer rule, in the SDKs only',
  '5. /(password|token|secret)\\s*=\\s*[^\\s&"\']+/i becomes $1=[REDACTED]': 'Open: the older rule, in the hooks only',
};
/** The last part of a purchase URL. The hook matches whole URLs and the server matches paths. */
const purchasePaths = (regex) => phrases(regex).map((phrase) => phrase.replace(/^https?:\/\/(?:….?paypal\.com(?::….?)?\/)?…/, ''));

const PAIRS = [
  // The hook classifies a call first and the server grades it again.
  { holds: 'the action type of each shell intent', sides: [
    py(PRETOOL, '_INTENT_TO_ACTION', entries),
    js('scripts/add-calibration-vector.mjs', 'INTENT_TO_ACTION', entries),
    but(js('examples/governed-chat-harness/classify.js', 'INTENT_TO_ACTION', entries), {
      'communication: message': 'the example has its own tools that send messages',
      'deploy: deploy': 'the example has its own deploy tool',
      'financial: security': 'the example has its own payment tool',
      'interpreter: build': 'the example does not run scripts',
      'spend: spend': 'the example calls its payment intent financial',
    }),
  ] },
  { holds: 'shell intents', sides: [py(CLASSIFIER, '_RISK_BASE'), py(PRETOOL, '_INTENT_TO_ACTION')] },
  { holds: 'action types the server scores', sides: [
    js(VALIDATE, 'ACTION_TYPES'),
    js(RISK, 'ACTION_TYPE_BASE_SCORES'),
    but(partOf(py(PRETOOL, '_INTENT_TO_ACTION', values)), {
      spend: 'Open: the hook sends spend, which has no base score and no entry in the policy form',
    }),
  ] },
  { holds: 'systems that raise the risk score a lot', sides: [
    js(RISK, 'HIGH_RISK_SYSTEMS'), py('hooks/tests/test_pretool_systems_touched.py', 'HIGH_RISK_SYSTEMS'),
  ] },
  { holds: 'systems that raise the risk score a little', sides: [
    js(RISK, 'MODERATE_RISK_SYSTEMS'),
    py('hooks/tests/test_pretool_systems_touched.py', 'MODERATE_RISK_SYSTEMS'),
    py(PRETOOL, 'CATEGORY_SYSTEMS', values),
  ] },
  { holds: 'build folders that are safe to delete', sides: [
    py(CLASSIFIER, '_REGENERABLE_ARTIFACT_DIRS'), js(EVIDENCE, 'REGENERABLE_ARTIFACT_DIRS'),
  ] },
  { holds: 'scratch folders of the operating system', sides: [
    py(CLASSIFIER, '_OS_SCRATCH_ROOTS'), js(EVIDENCE, 'OS_SCRATCH_ROOTS'),
  ] },
  { holds: 'words that mark a path as sensitive', sides: [
    py(CLASSIFIER, 'SENSITIVE_PATTERNS', phrases),
    py(PRETOOL, /^ +for pattern in /),
    js(EVIDENCE, 'SENSITIVE_PATH_RE', phrases),
    js(OPENCLAW, 'SENSITIVE_PATH_PATTERN', phrases),
  ] },
  { holds: 'system folders', sides: [
    py(CLASSIFIER, 'SYSTEM_PATHS', only(/[^/]$/)),
    but(py(PRETOOL, /^ +for prefix in /), {
      '/bin': 'Open: only the redirect check covers /bin',
      '/dev': 'the redirect check also stops a write to a device',
    }),
  ] },
  { holds: 'raw disk devices', sides: [py(CLASSIFIER, '_RAW_DEVICE_WRITE_RE', devices), js(EVIDENCE, 'DEVICE_WRITE_RE', devices)] },
  { holds: 'commands that delete through find', sides: [
    py(CLASSIFIER, '_FIND_DELETE_RE', phrasesAround('shred')), js(EVIDENCE, 'FIND_DELETE_RE', phrasesAround('shred')),
  ] },
  { holds: 'words that only wrap a command', sides: [
    py(PARSER, 'WRAPPERS'),
    but(js(EVIDENCE, 'TRANSPARENT_PREFIX_RE', only(/^[a-z]+$/, phrases)), {
      strace: 'Open: the server does not list strace',
      command: 'Open: the hook does not look behind command',
      builtin: 'Open: the hook does not look behind builtin',
    }),
  ] },
  { holds: 'purchase commands', sides: [py(CLASSIFIER, '_SPEND_CLI_RE', phrases), js(EVIDENCE, 'SPEND_CLI_RE', phrases)] },
  { holds: 'purchase paths of known vendors', sides: [
    js(EVIDENCE, 'SPEND_URL_PATH_RE', purchasePaths),
    but(py(CLASSIFIER, '_SPEND_URL_RE', purchasePaths), {
      '/domains/buy': 'Open: only the server grades this path as a purchase',
      '/domains/purchase': 'Open: only the server grades this path as a purchase',
      '/domain/…/buy': 'Open: only the hook accepts the singular',
      '/domain/…/transfer-in': 'Open: only the hook accepts the singular',
      '/domain/…/renew': 'Open: only the hook accepts the singular',
    }),
  ] },
  { holds: 'general purchase paths', sides: [
    js(EVIDENCE, 'SPEND_GENERIC_URL_PATH_RE', phrasesAround('checkout')),
    but(py(CLASSIFIER, '_SPEND_GENERIC_URL_RE', phrasesAround('topup')), {
      'credits/buy': 'Open: only the server grades this path as a purchase',
      'credits/purchase': 'Open: only the server grades this path as a purchase',
    }),
  ] },
  { holds: 'host names that sell things', sides: [
    js(EVIDENCE, 'SPEND_GENERIC_HOST_RE', phrasesAround('commerce')),
    py(CLASSIFIER, '_SPEND_GENERIC_URL_RE', phrasesAround('commerce')),
  ] },
  { holds: 'price lookups that are not purchases', sides: [
    js(EVIDENCE, 'SPEND_LOOKUP_PATH_RE', phrasesAround('availability')),
    but(py(CLASSIFIER, '_SPEND_URL_RE', phrasesAround('availability')), {
      prices: 'Open: the hook still grades this lookup as a purchase',
      quote: 'Open: the hook still grades this lookup as a purchase',
    }),
  ] },
  { holds: 'Postgres clients', sides: [py(DB_HOOK, '_DB_BARE_CLIENTS'), js(EVIDENCE, 'DB_CLIENT_RE', phrasesAround('psql'))] },
  { holds: 'prisma commands that write', sides: [
    py(DB_HOOK, '_PRISMA_DB_SUBCOMMANDS'), js(EVIDENCE, 'DB_MIGRATION_TOOLS', at('prisma', phrases)),
  ] },
  { holds: 'drizzle commands that write', sides: [
    py(DB_HOOK, '_DRIZZLE_DB_SUBCOMMANDS'), js(EVIDENCE, 'DB_MIGRATION_TOOLS', at('drizzle-kit', phrases)),
  ] },
  { holds: 'package runners in front of a database tool', sides: [
    py(DB_HOOK, '_RUNNERS'),
    but(js(EVIDENCE, 'PKG_RUNNER_RE', phrases), { bun: 'Open: the server does not see the database tool in bun prisma migrate deploy' }),
  ] },
  { holds: 'words between a package runner and its tool', sides: [
    py(DB_HOOK, '_RUNNER_PASSTHROUGH'),
    js(EVIDENCE, 'PKG_RUNNER_NOISE_RE', only(/^[a-z]/, phrases)),
  ] },
  ...[
    ['READONLY_COMMANDS', 'READONLY_COMMANDS'],
    ['GIT_READONLY_SUBCOMMANDS', 'GIT_READONLY'],
    ['DESTRUCTIVE_COMMANDS', 'DESTRUCTIVE_COMMANDS'],
    ['NETWORK_COMMANDS', 'NETWORK_COMMANDS'],
    ['PACKAGE_COMMANDS', 'PACKAGE_COMMANDS'],
  ].map(([hook, plugin]) => ({ holds: `the OpenClaw share of ${hook}`, sides: [py(CLASSIFIER, hook), partOf(js(OPENCLAW, plugin))] })),

  // Tool names and permissions.
  { holds: 'tools that write a file', sides: [
    py(PRETOOL, '_FILE_TOOLS'),
    py(POSTTOOL, '_WRITE_FILE_TOOLS'),
    js('app/lib/plain-language/index.ts', 'FILE_LABELS'),
    js('app/lib/plain-language/files.ts', 'FILE_HEADLINES'),
  ] },
  { holds: 'tools that start a subagent', sides: [py(POSTTOOL, '_SPAWN_TOOLS'), py(PRETOOL, /subagent_type or tool_name in /)] },
  { holds: 'permission levels, weakest first', sides: [
    py(RECOGNIZER, 'PERMISSION_LEVELS', ordered),
    js(POLICY, 'PERM_RANK', ordered),
    js('app/api/pairings/[pairingId]/route.ts', 'VALID_PERMISSION_LEVELS', ordered),
  ] },
  { holds: 'permission levels a person can pick', sides: [
    py(RECOGNIZER, 'PERMISSION_LEVELS'),
    js('app/identities/page.tsx', 'PERMISSION_LEVELS'),
    js('app/identities/page.tsx', 'PERMISSION_BADGE_VARIANT'),
    js('app/settings/components/AgentIdentityPanel.tsx', 'PERMISSION_LEVELS'),
    js('app/settings/components/AgentIdentityPanel.tsx', 'PERMISSION_LABELS'),
  ] },
  { holds: 'tool categories', sides: [py(RECOGNIZER, '_ALL_CATEGORIES'), js('app/lib/signals.ts', 'CATEGORY_IN_PLAIN_ENGLISH')] },
  { holds: 'tools the Claude Code hooks govern', sides: [
    text('hooks/settings.json', /"matcher": "([^"]+)"/),
    text('scripts/install-hooks.mjs', /matcher(?::| =) '([^']+)'/),
    text(CLAUDE_INSTALL, /PostToolUse: \{ matcher: '([^']+)'/),
    but(text(CLAUDE_INSTALL, /PreToolUse: \{ matcher: '([^']+)'/), {
      Skill: 'Open: Skill was dropped from the other installs and this one still has it',
    }),
    but(py('hooks/dashclaw_agent_intel/stop_transcript.py', 'GOVERNED_TOOL_RE', choices), {
      Skill: 'Open: the coverage count expects Skill, which most installs no longer govern',
    }),
    but(text('plugins/dashclaw/hooks/hooks.json', /"matcher": "([^"]+)"/), {
      Workflow: 'Open: a plugin install does not govern the Workflow tool',
    }),
    partOf(text(CODEX_INSTALL, /'matcher = "([^"]+)"'/)),
  ] },
  { holds: 'hook scripts an install needs', sides: [
    filesIn('hooks', /\.py$/),
    js('scripts/release/steps/mirrors.mjs', 'HOOK_SCRIPTS'),
    js('scripts/install-hooks.mjs', /for \(const name of (?=\['dashclaw_pretool)/),
    but(js('scripts/install-hooks.mjs', 'MANAGED_HOOK_FILES'), {
      'dashclaw_session_digest.py': 'a retired script that an install still removes',
    }),
    together(js(CLAUDE_INSTALL, 'HOOK_FILES'), js(CLAUDE_INSTALL, 'OPTIONAL_HOOK_FILES')),
    js(CODEX_INSTALL, 'HOOK_FILES'),
  ] },
  { holds: 'MCP tools', sides: [
    js(MCP_TOOLS, 'TOOL_DEFINITIONS', field('name')),
    js('middleware.js', 'OAUTH_MCP_TOOL_ACCESS'),
    but(js('app/lib/plain-language/tools.ts', 'MCP_PHRASES'), {
      dashclaw_status: 'an optional tool that mcp-server/src/tools/index.ts registers',
    }),
  ] },
  { holds: 'MCP methods', sides: [
    text('app/api/mcp/route.ts', /case ('[^']+'):/, quotedWords),
    but(js('middleware.js', 'OAUTH_MCP_PROTOCOL_READS'), { 'tools/call': 'its scope depends on the tool' }),
  ] },

  // Secrets that never leave the machine.
  { holds: 'the secret scrub steps', sides: [
    scrubTable(PY_SDK, '_SCRUB_TEXT_PATTERNS', '_SCRUB_KV_PATTERN'),
    jsReplacements(JS_SDK, 'scrubActText'),
    jsReplacements(CJS_SDK, 'scrubActText'),
    but(scrubTable(PRETOOL, '_ACT_SCRUB_PATTERNS', '_ACT_SCRUB_KV'), HOOK_TEXT_SCRUB),
    but(scrubTable(POSTTOOL, '_ACT_SCRUB_PATTERNS', '_ACT_SCRUB_KV'), HOOK_TEXT_SCRUB),
  ] },
  { holds: 'headers that are never sent', sides: [
    py(PY_SDK, '_SCRUB_HEADER_KEYS'), js(JS_SDK, 'SCRUB_HEADER_KEYS'), js(CJS_SDK, /!(?=\['authorization)/),
  ] },
  { holds: 'the setting name endings that are encrypted', sides: [
    js('app/lib/repositories/settings.repository.ts', 'SENSITIVE_SUFFIXES'),
    but(js('app/api/security/status/route.ts', 'sensitiveKeys', (keys) => keys.map((key) => key.replace('%', ''))), {
      _ID: 'Open: the security report does not count a plain text id',
      _CREDENTIALS_PATH: 'Open: the security report does not count a plain text credentials path',
    }),
  ] },
  { holds: 'the settings that stay in plain text', sides: [
    js('app/lib/repositories/settings.repository.ts', 'EXCEPTIONS'),
    but(text('app/api/security/status/route.ts', /key NOT IN \(([^)]+)\)/, quotedWords), {
      TELEGRAM_ADMIN_CHAT_ID: 'Open: the report still uses the old name, which changes nothing while it skips ids',
      TELEGRAM_CHAT_ID: 'Open: the old name of the setting above',
    }),
  ] },

  // Limits. Text over a server limit is refused, and a hook that fails closed then blocks the call.
  { holds: 'the longest command', sides: [
    js(VALIDATE, /act\.command\.length > /), py(PRETOOL, '_ACT_COMMAND_CAP'), js(OPENCLAW, /maskCommand\(command\)\.length <= /),
  ] },
  { holds: 'the longest script excerpt', sides: [
    js(VALIDATE, /act\.script\.content_excerpt\.length > /), py(PRETOOL, '_ACT_SCRIPT_EXCERPT_CAP'), js(OPENCLAW, 'SCRIPT_EXCERPT_MAX_CHARS'),
  ] },
  { holds: 'the largest script that is read', sides: [py(PRETOOL, '_ACT_SCRIPT_MAX_BYTES'), js(OPENCLAW, 'SCRIPT_CONTENT_MAX_BYTES')] },
  { holds: 'the longest file excerpt', sides: [js(VALIDATE, /act\.file\.content_excerpt\.length > /), py(PRETOOL, '_ACT_FILE_EXCERPT_CAP')] },
  { holds: 'the longest request body excerpt', sides: [js(VALIDATE, /act\.request\.body_excerpt\.length > /), js(JS_SDK, /\bbody\.slice\(0, /)] },
  { holds: 'the longest declared goal', sides: [
    guardInput('declared_goal', 'maxLength'),
    py(PRETOOL, /_clip_units\(label \+ ": " \+ scrub_command_text\(command\), /),
    py(PRETOOL, /not API_KEY:\n\s+return goal\[:/),
    js('app/lib/plain-language/index.ts', 'GOAL_CAP'),
  ] },
  { holds: 'the shortest approval wait', sides: [
    guardInput('approval_wait_seconds', 'min'),
    js(VALIDATE, 'ACTION_RECORD_SCHEMA', at('approval_wait_seconds', at('min'))),
    js(APPROVALS, 'APPROVAL_WAIT_MIN_SECONDS'),
    py(PRETOOL, /"approval_wait_seconds": max\(/),
  ] },
  { holds: 'the longest approval wait', sides: [
    guardInput('approval_wait_seconds', 'max'),
    js(VALIDATE, 'ACTION_RECORD_SCHEMA', at('approval_wait_seconds', at('max'))),
    js(APPROVALS, 'APPROVAL_WAIT_MAX_SECONDS'),
    py(PRETOOL, /min\(int\(APPROVAL_TIMEOUT\), /),
  ] },
  ...['MAX_TOKENS', 'MAX_COST_USD'].map((name) => ({ holds: `${name} for one action`, sides: [
    js('app/api/actions/route.ts', name), js('app/api/actions/[actionId]/route.ts', name),
  ] })),

  // Text one side writes and another side looks for.
  { holds: 'the mark of a denied approval', sides: [
    text(APPROVALS, /(\[HITL Decision: )\$\{decisionUpper\}( by )/, ([before, after]) => [`${before}DENY${after}`]),
    text(APPROVALS, /(\[HITL Decision: )' \|\| \$\{decision\.toUpperCase\(\)\} \|\| '( by )/, ([before, after]) => [`${before}DENY${after}`]),
    text('app/lib/repositories/loosening.repository.ts', /reasoning LIKE '%([^%]+)%'/, ([mark]) => [`${mark} by `]),
    text('app/lib/repositories/policy-tuning.repository.ts', /reasoning LIKE '%([^%]+)%'/, ([mark]) => [`${mark} by `]),
    py(PRETOOL, '_HITL_DENY_MARKER'),
    py(PY_SDK, '_HITL_DENY_MARKER'),
    ...[JS_SDK, MCP_TOOLS, OPENCLAW].map((file) => js(file, 'HITL_DENY_MARKER')),
  ] },
  { holds: 'the start of the operator note', sides: [
    text(APPROVALS, /`(\\nReason: )\$\{safeReasoning\}/, ([start]) => [start.replace('\\n', '\n')]),
    py(PRETOOL, 'prefix'),
    py(PY_SDK, '_HITL_DENY_NOTE_PREFIX'),
    ...[JS_SDK, MCP_TOOLS, OPENCLAW].map((file) => js(file, 'HITL_DENY_NOTE_PREFIX')),
  ] },
  { holds: 'the branch name of a contained action', sides: [
    js('app/api/actions/[actionId]/route.ts', 'CONTAINMENT_REF_RE'),
    js('cli/lib/contained.js', 'CONTAINMENT_REF_PATTERN'),
    py(PRETOOL, '_SERVER_CONTAINMENT_REF_RE', ({ source }) => [source.replace(/[()]/g, '')]),
  ] },
  { holds: 'the branch prefix of a contained database change', sides: [
    js('app/lib/guard/containment.ts', 'DB_REF_PREFIX'),
    js('cli/lib/contained.js', 'DB_REF_PREFIX'),
    js('app/approvals/_components/ContainmentCard.tsx', 'DB_REF_PREFIX'),
  ] },
  { holds: 'the pairing request kind', sides: [
    js('app/lib/pairing-request.ts', 'PAIRING_REQUEST_KIND'), js('packages/openclaw-plugin/src/auto-pairing.ts', 'PAIRING_REQUEST_KIND'),
  ] },
  { holds: 'the agent id of the liveness probe', sides: [
    py(PROBE, 'PROBE_AGENT_ID'), js('packages/openclaw-plugin/src/liveness-probe.ts', 'PROBE_AGENT_ID'),
  ] },
  { holds: 'runtime version texts the liveness route accepts', sides: [
    py(PROBE, '_RUNTIME_VERSION_PATTERNS', (patterns) => [...patterns.values()].map(({ source }) => source.slice(1, -1))),
    js('app/api/enforcement-liveness/route.ts', 'RUNTIME_VERSION_RE', choices),
  ] },
  { holds: 'agent harnesses', sides: [
    py(PRETOOL, '_KNOWN_HARNESSES'),
    ...['HARNESS_SPECS', '_RUNTIME_VERSION_COMMANDS'].map((name) => but(py(PROBE, name), {
      openclaw: 'its plugin has its own probe in liveness-probe.ts',
    })),
  ] },
  { holds: 'temp files one hook writes and another reads', sides: [
    text(PRETOOL, /"(dashclaw_(?:last_action|session_tool_map|turn)_)"/),
    together(text(POSTTOOL, /"(dashclaw_last_action_)"/), text(STOP, /"(dashclaw_session_tool_map_)"/), text(STOP_STATE, /"(dashclaw_turn_)"/)),
  ] },
  { holds: 'how a session id becomes part of a file name', sides: [
    py(PRETOOL, '_SESSION_ID_RE'), py(STOP, '_SESSION_ID_RE'), py(STOP_STATE, '_SESSION_ID_RE'),
  ] },
  { holds: 'how an instance becomes part of a file name', sides: [PRETOOL, POSTTOOL, STOP].map((file) => (
    text(file, /_INSTANCE_STATE_SUFFIX = ([^\n]+)/, members)
  )) },
  { holds: 'plan review end states', sides: [py(PY_SDK, '_PLAN_REVIEW_TERMINAL_STATUSES'), js(JS_SDK, 'PLAN_REVIEW_TERMINAL_STATUSES')] },
  { holds: 'fields the guard call can record by itself', sides: [py(PY_SDK, 'record_fields'), js(JS_SDK, 'recordFields')] },
  { holds: 'host names that may use plain http', sides: [
    js('cli/lib/config.js', 'LOCAL_HOSTNAMES'), js('mcp-server/src/dashclaw/client.ts', 'LOCAL_HOSTNAMES'),
  ] },

  // Decisions and policies.
  { holds: 'decisions with their severity', sides: [
    js('app/lib/guard/internal.ts', 'DECISION_SEVERITY', entries), js('app/lib/policy-modes/friction.ts', 'SEVERITY', entries),
  ] },
  { holds: 'decisions', sides: [
    js('app/lib/guard/internal.ts', 'DECISION_SEVERITY'),
    js('app/lib/types/governance.ts', 'DecisionType'),
    js('scripts/fleet-replay.mjs', 'DECISION_TYPES'),
    but(js(VALIDATE, 'GUARD_ACTIONS'), { allow_contained: 'the server decides this one, and no rule can ask for it' }),
    but(js(OPENCLAW, 'GUARD_DECISIONS'), { allow_contained: 'the plugin does not offer to contain a call' }),
  ] },
  { holds: 'policy types', sides: [
    js(VALIDATE, 'POLICY_TYPES'),
    js(VALIDATE, 'POLICY_TYPE_VALIDATORS'),
    js(POLICY, 'POLICY_EVALUATORS'),
    js(FORM, 'POLICY_TYPE_OPTIONS', field('value')),
    js(FORM, 'POLICY_TYPE_HANDLERS'),
    js('app/lib/types/governance.ts', 'GuardPolicyType'),
    but(js('app/lib/policyPackPreviews.ts', 'BUCKET_FALLBACK_BY_TYPE'), {
      webhook_check: 'the endpoint decides, so there is no default',
    }),
  ] },
  { holds: 'policy modes', sides: [js('app/lib/policy-modes/catalog.ts', 'POLICY_MODE_CATALOG'), js('app/lib/policy-modes/compile.ts', 'MODE_BUILDERS')] },
  { holds: 'test levels, weakest first', sides: [
    js(VALIDATE, 'GREEN_CONTRACT_LEVELS', ordered),
    js(POLICY, 'GREEN_RANK', ordered),
    js('app/lib/types/governance.ts', 'GreenLevel', ordered),
    js('app/policies/components/PolicyRuleBuilderSection.tsx', 'GREEN_LEVELS', (levels) => ordered(field('value')(levels))),
  ] },
  { holds: 'plan deviation kinds', sides: [
    js(DEVIATIONS, 'DEVIATION_KINDS'),
    js(VALIDATE, 'KINDS'),
    ...[js('app/policies/components/PolicyRuleBuilderSection.tsx', 'DEVIATION_KIND_OPTIONS', field('key')), js(FORM, 'DEFAULT_FORM_STATE', at('deviationOnKind'))].map((side) => but(side, {
      step_abandoned: 'recorded after a plan ends, when no rule can act on it',
      budget_overrun: 'Open: a rule can act on this kind, but the policy form cannot set it',
    })),
  ] },
  { holds: 'plan deviation severities', sides: [js(DEVIATIONS, 'DEVIATION_SEVERITIES', ordered), js(POLICY, 'SEV_ORDER', ordered), js(VALIDATE, /rules\.min_severity !== undefined && !(?=\['info)/, ordered)] },
  { holds: 'review verdicts', sides: [js('app/api/policies/review/verdict/route.ts', 'VERDICTS'), js('app/policies/lib/contractClient.ts', 'ReviewVerdict')] },
  { holds: 'calibration modes', sides: [
    js('app/lib/guard/calibration.ts', 'CalibrationMode'),
    js('app/api/calibration/controller/route.ts', 'VALID_MODES'),
    js('app/policies/components/CalibrationSection.tsx', 'MODES', field('id')),
  ] },
  ...[
    ['DASHCLAW_JTI_REPLAY_PROTECTION', js('app/lib/replay-protection.ts', 'MODES')],
    ['DASHCLAW_ACT_BINDING', js('app/lib/act-binding.ts', 'MODES')],
    ['DASHCLAW_GUARD_FALLBACK', js(POLICY, 'DEGRADED_ACTIONS')],
  ].map(([name, reader]) => ({ holds: `values of ${name}`, sides: [
    js('app/lib/env.ts', new RegExp(`${name}: z\\.enum\\(`)), reader, js('app/setup/page.tsx', 'ENFORCEMENT_RANK', at(name)),
  ] })),

  // Statuses and names that the pages show.
  { holds: 'signal types', sides: [js('app/lib/signal-hash.ts', 'SIGNAL_TYPES'), js('app/components/GovernanceSignalsPanel.tsx', 'TYPE_LABELS')] },
  { holds: 'webhook events that a signal sends', sides: [
    js('app/lib/webhook-event-types.ts', 'WEBHOOK_EVENT_TYPES', only(/^(?!approval_)/, field('value'))),
    js('app/lib/contracts/notifications.ts', 'VALID_SIGNAL_TYPES'),
  ] },
  { holds: 'outcome statuses', sides: [
    text(SCHEMA, /table\.outcomeStatus\} IN \(([^)]+)\)/, quotedWords),
    js(ACTION_LIST, 'validOutcomes'),
    js('app/lib/types/actions.ts', 'OutcomeStatus'),
    js('app/components/OutcomeBadge.tsx', 'VARIANT_BY_STATUS'),
    js('app/components/OutcomeBadge.tsx', 'LABEL_BY_STATUS'),
    text(DECISIONS_PAGE, /value=\{filterOutcome\}(.*?)<\/select>/, ([select]) => [...select.matchAll(/value="(\w+)"/g)].map((hit) => hit[1])),
  ] },
  { holds: 'containment statuses', sides: [
    text(SCHEMA, /table\.containmentStatus\} IN \(([^)]+)\)/, quotedWords),
    text('app/lib/setup/action-records-runtime-schema.mjs', /"containment_status" IN \(([^)]+)\)/, quotedWords),
    js(ACTION_LIST, 'validContainmentStatuses'),
    js('app/api/actions/route.ts', /containmentFilterApplied = /),
    ...[DECISIONS_PAGE, 'app/decisions/[actionId]/page.tsx', 'app/replay/[actionId]/page.tsx'].map((page) => js(page, 'CONTAINMENT_CHIP')),
  ] },
  { holds: 'session statuses', sides: [
    js('app/sessions/page.tsx', 'statusBadge'),
    js('app/sessions/[sessionId]/page.tsx', 'eventIcons'),
    partOf(py(SESSION_TRACKER, 'VALID_STATUSES')),
    partOf(js('app/lib/session-statuses.ts', 'TERMINAL_STATUSES')),
  ] },
  { holds: 'session end states', sides: [js('app/lib/session-statuses.ts', 'TERMINAL_STATUSES'), partOf(py(SESSION_TRACKER, 'TERMINAL_STATUSES'))] },
  { holds: 'team task statuses', sides: [js('app/lib/repositories/teamTasks.repository.ts', 'TEAM_TASK_STATUSES'), js('app/team-tasks/page.tsx', 'STATUS_BADGE')] },
  { holds: 'team task events', sides: [
    js('app/lib/repositories/teamTasks.repository.ts', 'TEAM_EVENT_TYPES'), js('app/team-tasks/_components/TeamTaskTimeline.tsx', 'TYPE_META'),
  ] },
  { holds: 'API key roles', sides: [text(SCHEMA, /'api_keys_role_check', sql`\$\{table\.role\} IN \(([^)]+)\)/, quotedWords), js('app/lib/apiKeyRoles.ts', 'API_KEY_ROLES')] },

  // Doctor and repo scripts.
  { holds: 'doctor categories', sides: [
    js('app/lib/doctor/categories.mjs', 'CATEGORY_LABELS'),
    js('app/lib/doctor/engine.mjs', 'CHECK_RUNNERS'),
    ...['CATEGORY_LABELS', 'CATEGORY_ORDER'].map((name) => but(js('cli/lib/doctor.js', name), {
      'local-repo': 'the CLI runs this check on its own machine',
      'local-machine': 'the CLI runs this check on its own machine',
    })),
  ] },
  { holds: 'HTTP methods a route can export', sides: [
    js('scripts/lib/api-route-inventory.mjs', 'HTTP_METHODS'),
    js('scripts/check-surface-budget.mjs', 'HTTP_METHOD_EXPORT_RE', phrasesAround('GET')),
    but(js('scripts/lib/contracts/check-api-surface.mjs', 'HTTP_METHODS'), { HEAD: 'Open: the contract check does not see a HEAD handler' }),
  ] },
];

function read(side) {
  const found = new Set(side.read());
  if (found.size === 0) throw new Error(`${side.file}: the scan found nothing, so its pattern no longer matches the source`);
  return found;
}

/** The reason the two sides disagree, or null. */
function disagreement(holds, reference, side) {
  const expected = read(reference);
  const actual = read(side);
  const known = Object.keys(side.differs ?? {});
  const missing = side.partial ? [] : [...expected].filter((member) => !actual.has(member));
  const extra = [...actual].filter((member) => !expected.has(member));
  const problems = [
    [`missing from ${side.file}`, missing.filter((member) => !known.includes(member))],
    [`missing from ${reference.file}`, extra.filter((member) => !known.includes(member))],
    ['listed as a known difference, but the files agree', known.filter((member) => !missing.includes(member) && !extra.includes(member))],
  ].filter(([, list]) => list.length > 0);
  if (problems.length === 0) return null;
  return [`${reference.file} and ${side.file} disagree about ${holds}.`, ...problems.map(([what, list]) => `  ${what}: ${JSON.stringify(list)}`)].join('\n');
}

for (const { holds, sides: [reference, ...others] } of PAIRS) {
  describe(holds, () => {
    for (const side of others) {
      it(`${side.file} agrees with ${reference.file}`, () => {
        const problem = disagreement(holds, reference, side);
        if (problem) expect.fail(problem);
      });
    }
  });
}

describe('a scan that finds nothing fails', () => {
  it.each([
    ['a renamed constant', js(VALIDATE, 'NO_SUCH_TABLE')],
    ['a renamed Python constant', py(PRETOOL, '_NO_SUCH_TABLE')],
    ['a pattern that matches nothing', text(SCHEMA, /no such text (\w+)/)],
    ['an empty list', { file: 'x', read: () => [] }],
  ])('%s', (_what, side) => {
    expect(() => read(side)).toThrow();
  });
});
