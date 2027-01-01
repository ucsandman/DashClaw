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
const SDK_TYPES = 'sdk/dashclaw.d.ts';
const IDENTITY_TYPES = 'app/lib/types/identity.ts';
const DECISIONS_PAGE = 'app/decisions/page.tsx';
const CLAUDE_INSTALL = 'cli/lib/claude/install.js';
const CODEX_INSTALL = 'cli/lib/codex/install.js';
const SETTINGS = 'hooks/dashclaw_agent_intel/settings_files.py';
const HERMES_PRETOOL = '.hermes/hooks/dashclaw_pretool_hermes.py';
const OPENCLAW_MANIFEST = 'packages/openclaw-plugin/openclaw.plugin.json';

const guardInput = (name, limit) => js(VALIDATE, 'GUARD_INPUT_SCHEMA', at(name, at(limit)));
/** The choices of a regex written as ^(one|two)$. */
const choices = ({ source }) => source.slice(2, -2).split('|');
/** A Python or CLI default in seconds next to a JavaScript default in milliseconds. */
const seconds = (ms) => [String(ms / 1000)];
/** The timeout that a file gives the host for one hook script. */
const hookTimeout = (file, script = 'dashclaw_pretool(?:_hermes)?') => text(file, new RegExp(`${script}\\.py[^}]*?timeout"?: (\\d+)`));
/** A default of a method that waits, in both SDKs. */
const sdkWait = (node, python, before = 'timeout=') => [
  js(JS_SDK, new RegExp(`async ${node}\\(\\w+, \\{ ${before.replaceAll('=', ' = ')}`), seconds),
  py(PY_SDK, new RegExp(`def ${python}\\(self, \\w+, ${before}`)),
];
const PAUSE = 'timeout=\\d+, interval=';
const devices = ({ source }) => source.match(/[a-z]{2,}(?=\\d|\[a-z\])/g);
const scrubTable = (file, pairs, keyValue) => together(py(file, pairs, scrubSteps), py(file, keyValue, lastScrubStep(5)));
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
    py(RECOGNIZER, 'FILE_TOOLS'),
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
    text('scripts/install-hooks.mjs', /GOVERNED_TOOLS = '([^']+)'/),
    text(CLAUDE_INSTALL, /PostToolUse: \{ matcher: '([^']+)'/),
    but(text(CLAUDE_INSTALL, /PreToolUse: \{ matcher: '([^']+)'/), {
      Skill: 'Open: Skill was dropped from the other installs and this one still has it',
    }),
    but(py('hooks/dashclaw_agent_intel/stop_transcript.py', 'GOVERNED_TOOL_RE', choices), {
      Skill: 'Open: the coverage count expects Skill, which most installs no longer govern',
    }),
    text('plugins/dashclaw/hooks/hooks.json', /"matcher": "([^"]+)"/),
    but(partOf(text(CODEX_INSTALL, /'matcher = "([^"]+)"'/)), { apply_patch: 'the tool Codex writes files with' }),
  ] },
  { holds: 'hook scripts an install needs', sides: [
    filesIn('hooks', /\.(?:py|cjs)$/),
    js('scripts/release/steps/mirrors.mjs', 'HOOK_SCRIPTS'),
    js('scripts/install-hooks.mjs', /for \(const name of (?=\['dashclaw_pretool)/),
    but(js('scripts/install-hooks.mjs', 'MANAGED_HOOK_FILES'), {
      'dashclaw_session_digest.py': 'a retired script that an install still removes',
      'run_hook.cjs': 'the command that runs it names one of the others too',
    }),
    together(js(CLAUDE_INSTALL, 'HOOK_FILES'), js(CLAUDE_INSTALL, 'OPTIONAL_HOOK_FILES'), js(CLAUDE_INSTALL, 'HOOK_SHIM')),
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
    scrubTable(PRETOOL, '_ACT_SCRUB_PATTERNS', '_ACT_SCRUB_KV'),
    scrubTable(POSTTOOL, '_ACT_SCRUB_PATTERNS', '_ACT_SCRUB_KV'),
  ] },
  { holds: 'the secret scrub steps for data that never runs', sides: [
    scrubTable(PY_SDK, '_SCRUB_TEXT_PATTERNS', '_SCRUB_DATA_PATTERN'),
    jsReplacements(JS_SDK, 'scrubActText', true),
    jsReplacements(CJS_SDK, 'scrubActText', true),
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

  // Defaults. The Node SDK counts in milliseconds and the Python SDK in seconds.
  { holds: 'how long an approval may take', sides: [
    ...sdkWait('waitForApproval', 'wait_for_approval'),
    js(APPROVALS, 'DEFAULT_APPROVAL_WAIT_SECONDS'),
    text(JS_SDK, /approval_wait_seconds: (\d+)/),
    text(PY_SDK, /"approval_wait_seconds": (\d+)/),
    text(MCP_TOOLS, /input\.approval_wait_seconds : (\d+)/),
    text(MCP_TOOLS, /input\.timeout_seconds \?\? (\d+)/),
    text(MCP_TOOLS, /timeout_seconds: \{[^}]*\(default (\d+)\)/),
  ] },
  { holds: 'how often a waiting SDK asks for the approval', sides: sdkWait('waitForApproval', 'wait_for_approval', PAUSE) },
  { holds: 'how often the MCP server asks for the approval', sides: [
    text(MCP_TOOLS, /input\.poll_interval_seconds \?\? (\d+)/), text(MCP_TOOLS, /poll_interval_seconds: \{[^}]*\(default (\d+)\)/),
  ] },
  { holds: 'how long a plan review may take', sides: sdkWait('waitForPlanReview', 'wait_for_plan_review') },
  { holds: 'how often a waiting SDK asks for the plan review', sides: sdkWait('waitForPlanReview', 'wait_for_plan_review', PAUSE) },
  { holds: 'how long a pairing may take', sides: [
    ...sdkWait('waitForPairing', 'wait_for_pairing'), js(MCP_TOOLS, /const deadline = Date\.now\(\) \+ /, seconds),
  ] },
  { holds: 'how often a waiting client asks for the pairing', sides: [
    ...sdkWait('waitForPairing', 'wait_for_pairing', PAUSE), text(MCP_TOOLS, /setTimeout\(r, (\d+)\)/, seconds),
  ] },
  { holds: 'the pairing algorithm', sides: [
    text(JS_SDK, /algorithm = '([^']+)'/), text(PY_SDK, /algorithm="([^"]+)"/), text(MCP_TOOLS, /algorithm: '([^']+)'/),
  ] },
  { holds: 'the time limit of one SDK request', sides: [js(JS_SDK, /this\.timeoutMs = timeoutMs \|\| /, seconds), py(PY_SDK, /urllib\.request\.urlopen\(req, timeout=(?=\d)/)] },
  { holds: 'how many pending approvals the SDKs list', sides: [
    text(JS_SDK, /getPendingApprovals\(limit = (\d+, offset) = (\d+)/, (list) => list), text(PY_SDK, /def get_pending_approvals\(self, limit=(\d+, offset)=(\d+)/, (list) => list),
  ] },
  { holds: 'the contained actions the SDKs list', sides: [
    text(JS_SDK, /const \{ status = '(\w+)', limit \} = opts/), text(PY_SDK, /def list_contained\(self, status="(\w+)"/),
  ] },
  { holds: 'the time after which the same goal is a new action, in milliseconds', sides: [
    text(JS_SDK, /ts_bucket: Math\.floor\(Date\.now\(\) \/ (\d+)\)/),
    text(PY_SDK, /"ts_bucket": int\(time\.time\(\) \/\/ (\d+)\)/, ([s]) => [String(s * 1000)]),
    js(MCP_TOOLS, /return Math\.floor\(Date\.now\(\) \/ /),
  ] },
  ...['approvalWaitMs', 'riskScoreDefault'].map((name) => ({ holds: `the default of ${name} in the OpenClaw plugin`, sides: [
    js(OPENCLAW, new RegExp(`numberFromConfig\\(cfg\\.${name}, `)),
    text(OPENCLAW_MANIFEST, new RegExp(`"${name}": \\{[^}]*?"default": (\\d+)`)),
    text('packages/openclaw-plugin/README.md', new RegExp(`\`${name}\` \\| number \\| \`(\\d+)\``)),
  ] })),
  { holds: 'the name of the timeout in a Codex hook', sides: [
    text(CODEX_INSTALL, /'(timeout\w*) = \d+'/),
    text('app/guides/codex/page.tsx', /\n(timeout\w*) = \d+/),
  ] },
  { holds: 'settings of the MCP server that its registry entry shows', sides: [
    text('mcp-server/src/server.ts', /process\.env\.(DASHCLAW_\w+)/), text('mcp-server/server.json', /"name": "(DASHCLAW_\w+)"/),
  ] },
  { holds: 'settings the MCP server cannot work without', sides: [
    text('mcp-server/src/dashclaw/client.ts', /"(DASHCLAW_\w+) is required/), text('mcp-server/server.json', /"isRequired": true[^}]*"name": "(\w+)"/),
  ] },

  // Text one side writes and another side looks for.
  { holds: 'the mark of a denied approval', sides: [
    text(APPROVALS, /(\[HITL Decision: )\$\{decisionUpper\}( by )/, ([before, after]) => [`${before}DENY${after}`]),
    text(APPROVALS, /(\[HITL Decision: )' \|\| \$\{decision\.toUpperCase\(\)\} \|\| '( by )/, ([before, after]) => [`${before}DENY${after}`]),
    text('app/lib/repositories/loosening.repository.ts', /reasoning LIKE '%([^%]+)%'/, ([mark]) => [`${mark} by `]),
    text('app/lib/repositories/policy-tuning.repository.ts', /reasoning LIKE '%([^%]+)%'/, ([mark]) => [`${mark} by `]),
    text('scripts/mine-calibration-candidates.mjs', /reasoning LIKE '%([^%]+)%'/, ([mark]) => [`${mark} by `]),
    text('scripts/lib/fleet-replay.mjs', /\.includes\('(\[HITL[^']+)'\)/, ([mark]) => [`${mark} by `]),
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
  // A script that waits for a word, or that hides it, does nothing once the other side says it differently.
  { holds: 'what the hook says when the guard is down', sides: [
    text(PRETOOL, /state = "(unreachable|unavailable)/), text(PROBE, /"(\w+)" in held\[1\]\["stderr"\]/),
  ] },
  { holds: 'how the hook marks a call it only observes', sides: [text(PRETOOL, /log\("\[DashClaw\] (\[\w+\]) /), text(PROBE, /"(\[\w+\])" in r\["stderr"\]/)] },
  { holds: 'hook log tags', sides: [
    together(text(POSTTOOL, /_log(?:_always)?\("(\w+)"/), text(STOP, /_log_hook_error\("(\w+) "/)),
    partOf(text('scripts/diagnose-hooks.mjs', /e\.tag === '(\w+)'/)),
  ] },
  { holds: 'secrets the setup prints, which the up smoke test takes out of its log', sides: [
    together(text('cli/lib/up/index.js', /Dashboard (admin password): \$\{/), text('cli/lib/up/index.js', /\/(login\?ott=)\$\{/), text('scripts/setup.mjs', /`(oc_live_)\$\{/)),
    text('.github/workflows/up-smoke.yml', /grep -viE '([^']+)' up\.log/, ([group]) => group.replaceAll('\\', '').split('|')),
  ] },
  { holds: 'the start of a refused bot check', sides: [
    text('app/api/hosted/workspaces/route.ts', /error: `(\w+) verification failed/),
    text('scripts/live-canary.mjs', /text\.toLowerCase\(\)\.includes\('(\w+)'\)/),
    text('scripts/smoke-hosted.mjs', /status === 400 && \/(\w+)\/i/),
  ] },
  { holds: 'the part of a refused MCP call that names where to sign in', sides: [
    text('middleware.js', /`Bearer (\w+)="/), text('scripts/live-canary.mjs', /challenge\.includes\('(\w+)'\)/),
  ] },
  { holds: 'the link to a hosted trial', sides: [
    js('app/components/HostedTrialCTA.tsx', 'PUBLIC_HOSTED_TRIAL_URL'), text('scripts/live-canary.mjs', /text\.includes\('([^']+\/[^']+)'\)/, ([link]) => [`https://${link}`]),
  ] },
  { holds: 'the place of the live demo on the home page', sides: [
    text('app/components/LiveDemo.tsx', /<section\s+id="([\w-]+)"/),
    text('middleware.demo.js', /'\/#([\w-]+)'/),
    text('scripts/live-canary.mjs', /loc\.includes\('#([\w-]+)'\)/),
  ] },
  { holds: 'the id of the first action card, which the policy smoke test must not find', sides: [
    text('app/connect/FirstGovernedActionCard.jsx', /\sid="([\w-]+)"/), text('scripts/policy-smoke.mjs', /!html\.includes\('id="([\w-]+)"'\)/),
  ] },
  { holds: 'the address of a closed trial, which the policy smoke test must not find', sides: [
    text('middleware.js', /'\/connect\?(\w+=\w+)'/), text('scripts/policy-smoke.mjs', /!loc\.includes\('(\w+=\w+)'\)/),
  ] },
  { holds: 'the page that the demo opens', sides: [
    text('scripts/demo-agent.mjs', /\$\{BASE_URL\}\/(\w+)\/\$\{recordedId\}/), text('scripts/demo-entrypoint.mjs', /agentOutput\.match\(\/\\\/(\w+)\\\//),
  ] },
  { holds: 'the name of the catastrophe floor in a reason', sides: [
    text(POLICY, /reason: `(Catastrophe floor):/, ([name]) => [name.toLowerCase()]), text('scripts/catastrophe-floor-probe.mjs', /data\.reason\?\.toLowerCase\(\)\.includes\('([^']+)'\)/),
  ] },
  { holds: 'policies of a new install that the Windows drill looks for', sides: [
    text('app/lib/guardrails/packs/catastrophe-only/policies.yml', /description: "Catastrophe Pack \S ([^"]+)"/),
    partOf(text('scripts/drills/windows-sandbox/drill.ps1', /'((?:Hold|Rate-Limit) [^']+)'/)),
  ] },
  { holds: 'what derive says when it keeps an old build', sides: [
    text('scripts/release/steps/ts-lib.mjs', /ctx\.log\(`([^,`]+),/), text('cli/lib/local-doctor.js', /\/(typescript [^/]+)\/\.test/),
  ] },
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
    text(SDK_TYPES, /interface ActionOutcome [^}]*?status: ([^;]+);/, quotedWords),
    js('app/components/OutcomeBadge.tsx', 'VARIANT_BY_STATUS'),
    js('app/components/OutcomeBadge.tsx', 'LABEL_BY_STATUS'),
    text(DECISIONS_PAGE, /value=\{filterOutcome\}(.*?)<\/select>/, ([select]) => [...select.matchAll(/value="(\w+)"/g)].map((hit) => hit[1])),
  ] },
  { holds: 'guard decisions', sides: [
    js('app/lib/types/governance.ts', 'DecisionType'),
    text(SDK_TYPES, /type GuardVerdict = ([^;]+);/, quotedWords),
    text(JS_SDK, /decision: ('[^\n]*'allow_contained'),/, quotedWords),
    text(PY_SDK, /decision {9}: ('.*?)reason/, quotedWords),
  ] },
  { holds: 'verification statuses', sides: [
    js(IDENTITY_TYPES, 'VerificationStatus'),
    text(SDK_TYPES, /verification_status\?: ([^;]+);/, quotedWords),
    text(JS_SDK, /verification_status: ('verified'[^\n]+),/, quotedWords),
    text(PY_SDK, /verification_status : ('.*?)agent_id/, quotedWords),
    text('docs/agent-identity.md', /(\| `verified` .*?)\n\n/, ([table]) => [...table.matchAll(/^\| `(\w+)`/gm)].map((hit) => hit[1])),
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

/**
 * A limit, in seconds, that has to leave time for every wait it covers. If it is
 * shorter, the host ends the hook first and nobody can still approve the call.
 */
const LIMITS = [
  { covers: 'the longest approval wait of a project, and one request', waits: [py(SETTINGS, '_LONGEST_APPROVAL_WAIT'), py(SETTINGS, '_LONGEST_REQUEST')], limits: [
    hookTimeout('hooks/settings.json'),
    hookTimeout('plugins/dashclaw/hooks/hooks.json'),
    hookTimeout('scripts/install-hooks.mjs'),
    hookTimeout(CLAUDE_INSTALL),
    hookTimeout('app/guides/claude-code/page.tsx'),
    hookTimeout('.claude/skills/dashclaw-agent/setup-dashclaw/SKILL.md'),
    text(CODEX_INSTALL, /'timeout = (\d+)'/),
  ] },
  { covers: 'the default approval wait', waits: [py(PRETOOL, /"DASHCLAW_APPROVAL_TIMEOUT", /)], limits: [py(SETTINGS, '_LONGEST_APPROVAL_WAIT')] },
  { covers: 'the approval wait that the CLI writes', waits: [text(CLAUDE_INSTALL, /approvalTimeout (?:=|\?\?) (\d+)/)], limits: [py(SETTINGS, '_LONGEST_APPROVAL_WAIT')] },
  { covers: 'the guard call and the default approval wait', waits: [py(PRETOOL, /"DASHCLAW_GUARD_TIMEOUT", /), py(PRETOOL, /"DASHCLAW_APPROVAL_TIMEOUT", /)], limits: [
    py(HERMES_PRETOOL, 'DELEGATE_TIMEOUT_SECONDS'),
  ] },
  { covers: 'the Hermes adapter, which has to answer first', waits: [py(HERMES_PRETOOL, 'DELEGATE_TIMEOUT_SECONDS')], limits: [
    hookTimeout('plugins/dashclaw/.hermes-plugin/hermes_config_snippet.yaml'), hookTimeout('app/guides/hermes/page.tsx'),
  ] },
  { covers: 'the Hermes adapter after a call', waits: [text('.hermes/hooks/dashclaw_posttool_hermes.py', /"DASHCLAW_POSTTOOL_TIMEOUT"\) or "(\d+)"/)], limits: [
    hookTimeout('plugins/dashclaw/.hermes-plugin/hermes_config_snippet.yaml', 'dashclaw_posttool_hermes'), hookTimeout('app/guides/hermes/page.tsx', 'dashclaw_posttool_hermes'),
  ] },
  { covers: 'the approval wait of the OpenClaw plugin, and the read of the note', waits: [
    js(OPENCLAW, /numberFromConfig\(cfg\.approvalWaitMs, /, seconds), js(OPENCLAW, 'DENY_NOTE_FETCH_MS', seconds),
  ], limits: [text(OPENCLAW_MANIFEST, /kills calls at ~(\d+)s/)] },
];

describe.each(LIMITS)('there is time for $covers', ({ waits, limits }) => {
  it.each(limits.map((limit) => [limit.file, limit]))('in %s', (_file, limit) => {
    const needed = waits.reduce((sum, wait) => sum + Math.max(...read(wait)), 0);
    expect(Math.min(...read(limit))).toBeGreaterThan(needed);
    // Milliseconds by mistake: a timer cannot count that far, so the host ends the hook at once.
    expect(Math.max(...read(limit)) * 1000).toBeLessThan(2 ** 31);
  });
});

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
