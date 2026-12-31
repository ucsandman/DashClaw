// cli/lib/claude/install.js
//
// `dashclaw install claude [--trial]` — provisions DashClaw governance into
// Claude Code without cloning the repo.
//
// Flow (ordering matters — nothing is written until the preflight passes, so
// a failed install never leaves a half-written config):
//   1. Resolve endpoint + API key: flags → env → (--trial: open the hosted
//      signup page in a browser and accept the pasted key — Turnstile cannot
//      be driven headlessly) → interactive prompts.
//   2. Preflight: GET /api/health (reachability) and an authenticated read
//      (key validity). Failure exits non-zero with an actionable message.
//   3. Acquire the hook scripts: copied from a repo checkout when the CLI is
//      running inside one, otherwise downloaded from the instance's own
//      /downloads/dashclaw-claude-code-hooks.zip bundle (version-matched).
//   4. Resolve the Python command (python3, then python) and write the hook
//      entries into ~/.claude/settings.json (managed entries, replaced on
//      re-install; backup created once).
//   5. Write hook credentials to <hooksDir>/.env (mode 600 — the hooks load
//      .env beside the script, so no secret lands in ~/.claude/settings.json).
//      A genuinely-fresh install defaults to HOOK_MODE=enforce (--observe opts
//      out); a re-install ALWAYS preserves the existing mode + approval timeout
//      (never clobbers an operator's choice). Also save ~/.dashclaw/config.json.
//   6. Print next steps (governed loop demo, dashboard URLs).

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  statSync,
  rmSync,
  cpSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readConfigFile, writeConfigFile } from '../config.js';
import { DEFAULT_HOSTED_TRIAL_URL, promptTrialKey, mustPrompt, defaultOpenUrl } from '../trial.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HOOK_FILES = [
  'dashclaw_pretool.py',
  'dashclaw_posttool.py',
  'dashclaw_stop.py',
];
// Shipped when present in the bundle, skipped otherwise — a newer CLI must
// keep installing against an older hosted bundle. enforcement_liveness_probe
// (v8.2) IS wired as a SessionStart hook below when the script is present in
// the hooks dir (older bundles that lack it are skipped, never registered as
// a dangling command), so the enforcement-liveness verdict lands on /setup
// automatically after the first governed session. dashclaw_scope_sync.py
// (SessionStart, role_constraint blocked_tools -> permissions.deny) is the
// same pattern.
const OPTIONAL_HOOK_FILES = ['enforcement_liveness_probe.py', 'dashclaw_scope_sync.py'];
const HOOK_INTEL_DIR = 'dashclaw_agent_intel';
const HOOKS_BUNDLE_PATH = '/downloads/dashclaw-claude-code-hooks.zip';

export const DEFAULT_AGENT_ID = 'claude-code';

// The public hosted trial instance (defined in ../trial.js, shared with the
// openclaw onboarding wizard). Re-exported because tests and callers import it
// from here.
export { DEFAULT_HOSTED_TRIAL_URL };

// ---------------------------------------------------------------------------
// Python resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a working Python command: python3 first, then python. The Windows
 * Store `python3` alias exits non-zero without running anything, so we
 * require a successful `--version`, not just spawnability.
 * @param {(cmd: string, args: string[]) => {error?: Error, status?: number}} probe
 */
export function resolvePythonCommand(probe = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' })) {
  for (const cmd of ['python3', 'python']) {
    const result = probe(cmd, ['--version']);
    if (!result.error && result.status === 0) return cmd;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

export async function preflight(endpoint, apiKey, { fetchImpl = fetch } = {}) {
  let health;
  try {
    health = await fetchImpl(`${endpoint}/api/health`, { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    throw new Error(
      `Could not reach ${endpoint}/api/health (${err.cause?.code || err.name}). ` +
      'Check the URL, that the instance is running, and your network.',
    );
  }
  if (!health.ok) {
    throw new Error(`${endpoint}/api/health returned HTTP ${health.status} — the instance is unhealthy.`);
  }

  const authed = await fetchImpl(`${endpoint}/api/actions?limit=1`, {
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(8000),
  }).catch((err) => {
    throw new Error(`Authenticated preflight to ${endpoint} failed (${err.name}).`);
  });
  if (authed.status === 401 || authed.status === 403) {
    throw new Error('API key was rejected (401/403). Paste the key exactly as issued (oc_live_...).');
  }
  if (!authed.ok) {
    throw new Error(`Authenticated preflight returned HTTP ${authed.status} — expected 200.`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Hook acquisition
// ---------------------------------------------------------------------------

/** Repo checkout containing hooks/, when the CLI runs from inside one. */
export function findRepoHooksDir() {
  const candidate = resolve(__dirname, '..', '..', '..', 'hooks');
  return existsSync(join(candidate, 'dashclaw_pretool.py')) ? candidate : null;
}

function copyDirRecursive(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '__pycache__') continue;
    const sp = join(src, entry.name);
    const dp = join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(sp, dp);
    else if (entry.isFile()) copyFileSync(sp, dp);
  }
}

function copyHooksFromRepo(hooksSrc, hooksDst) {
  mkdirSync(hooksDst, { recursive: true });
  for (const name of [...HOOK_FILES, 'run_hook.cjs']) {
    const sp = join(hooksSrc, name);
    if (!existsSync(sp)) throw new Error(`Required hook script missing: ${sp}`);
    copyFileSync(sp, join(hooksDst, name));
  }
  for (const name of OPTIONAL_HOOK_FILES) {
    const sp = join(hooksSrc, name);
    if (existsSync(sp)) copyFileSync(sp, join(hooksDst, name));
  }
  const intelSrc = join(hooksSrc, HOOK_INTEL_DIR);
  if (!existsSync(intelSrc) || !statSync(intelSrc).isDirectory()) {
    throw new Error(`Required intel module missing: ${intelSrc}`);
  }
  copyDirRecursive(intelSrc, join(hooksDst, HOOK_INTEL_DIR));
}

function extractZip(zipPath, destDir) {
  // tar on Windows 10+ and macOS is bsdtar (handles zip); GNU tar on most
  // Linux does not, so try unzip there first. Whatever works first wins.
  const attempts = process.platform === 'linux'
    ? [['unzip', ['-o', zipPath, '-d', destDir]], ['tar', ['-xf', zipPath, '-C', destDir]]]
    : [['tar', ['-xf', zipPath, '-C', destDir]], ['unzip', ['-o', zipPath, '-d', destDir]]];
  for (const [cmd, args] of attempts) {
    const result = spawnSync(cmd, args, { stdio: 'ignore' });
    if (!result.error && result.status === 0) return true;
  }
  throw new Error(
    'Could not extract the hooks bundle (need `tar` with zip support or `unzip` on PATH). ' +
    'Alternative: clone https://github.com/ucsandman/DashClaw and re-run from the checkout.',
  );
}

async function downloadHooksBundle(endpoint, hooksDst, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${endpoint}${HOOKS_BUNDLE_PATH}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    throw new Error(`Hook bundle download failed (HTTP ${res.status} from ${HOOKS_BUNDLE_PATH}).`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const workDir = join(tmpdir(), `dashclaw-hooks-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const zipPath = join(workDir, 'hooks.zip');
    writeFileSync(zipPath, buf);
    extractZip(zipPath, workDir);
    const extracted = join(workDir, 'hooks');
    if (!existsSync(join(extracted, 'dashclaw_pretool.py'))) {
      throw new Error('Hook bundle had an unexpected layout (no hooks/dashclaw_pretool.py).');
    }
    mkdirSync(hooksDst, { recursive: true });
    cpSync(extracted, hooksDst, { recursive: true });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Claude Code settings.json merge
// ---------------------------------------------------------------------------

// The PreToolUse / PostToolUse matchers have copies in scripts/install-hooks.mjs,
// hooks/settings.json, the plugin's hooks.json, the Claude Code guide and the
// Stop hook's coverage regex; __tests__/unit/hook-matchers.test.js compares them.
export const HOOK_EVENTS = {
  // timeout is SECONDS (Claude Code hook schema). 3600000 was a ms value in a
  // seconds field: seconds*1000 overflows the harness's 32-bit timer, the hook
  // is cancelled instantly, and every block/approval wait FAILS OPEN.
  PreToolUse: { matcher: 'Agent|Task|Workflow|Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|WebFetch|Skill|mcp__.*', script: 'dashclaw_pretool.py', timeout: 3660 },
  PostToolUse: { matcher: 'Agent|Task|Workflow|Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|WebFetch|mcp__.*', script: 'dashclaw_posttool.py' },
  Stop: { script: 'dashclaw_stop.py' },
  // Enforcement-liveness probe (v8.2): runs once at session start, self-throttles
  // to once/12h, detaches, and files a verdict at /setup. `optional` means the
  // event is skipped when the script is absent from the hooks dir (older hosted
  // bundles). The probe reads --source via parse_known_args, so the appended
  // --agent-id is harmless.
  // --runtime names WHICH SEAM this is (drizzle/0072). Codex wires the same
  // probe with the same --source session-start, so without it both seams landed
  // as one indistinguishable stream and the newest run spoke for the fleet.
  // SessionStart carries an ARRAY of specs (unlike the other events): the
  // liveness probe and dashclaw_scope_sync.py are two independent hooks on
  // the same event, each optional/skipped when its script is absent.
  SessionStart: [
    {
      script: 'enforcement_liveness_probe.py',
      timeout: 10,
      args: ['--source', 'session-start', '--runtime', 'claude-code'],
      optional: true,
    },
    // dashclaw_scope_sync.py: turns a role_constraint policy's blocked_tools
    // into Claude Code permissions.deny rules at session start. Allowlists
    // stay server-enforced only (permissions.deny can't express "deny all
    // except").
    {
      script: 'dashclaw_scope_sync.py',
      timeout: 10,
      optional: true,
    },
  ],
};

/**
 * Every script a DashClaw installer has ever registered. Matched as an exact
 * file name: a user's own `my_dashclaw_notes.sh` is not ours to remove. Same
 * list as scripts/install-hooks.mjs (hook-matchers.test.js holds them equal).
 */
export const MANAGED_HOOK_FILES = [
  'dashclaw_pretool.py',
  'dashclaw_posttool.py',
  'dashclaw_stop.py',
  'dashclaw_db_containment.py',
  'dashclaw_session_digest.py',
  'enforcement_liveness_probe.py',
  'dashclaw_scope_sync.py',
];
const MANAGED_HOOK_RE = new RegExp(
  `(^|[\\\\/])(${MANAGED_HOOK_FILES.map((f) => f.replace('.', '\\.')).join('|')})(["'\\s]|$)`,
);

function isManagedHook(h) {
  return typeof h?.command === 'string' && MANAGED_HOOK_RE.test(h.command);
}

export function isManagedHookEntry(entry) {
  return (entry?.hooks || []).some(isManagedHook);
}

/**
 * Remove the managed hooks and nothing else: a hook the user added next to
 * ours in the same matcher group stays, with the group's matcher.
 */
function withoutManagedHooks(entries) {
  return entries
    .map((e) => (isManagedHookEntry(e) ? { ...e, hooks: e.hooks.filter((h) => !isManagedHook(h)) } : e))
    .filter((e, i) => e === entries[i] || e.hooks.length > 0);
}

function buildEntryForSpec(hooksDir, python, agentId, spec) {
  const hook = {
    type: 'command',
    // --agent-id is the per-harness identity declaration (roadmap v2.2):
    // argv beats the machine-ambient DASHCLAW_AGENT_ID env var, so this
    // install keeps its identity even when another harness exports one.
    // spec.args (e.g. the probe's --source session-start) follow the id.
    command: [
      python,
      `"${join(hooksDir, spec.script)}"`,
      '--agent-id',
      `"${agentId}"`,
      ...(spec.args || []),
    ].join(' '),
    ...(spec.timeout ? { timeout: spec.timeout } : {}),
  };
  return { ...(spec.matcher ? { matcher: spec.matcher } : {}), hooks: [hook] };
}

/** Build the managed hook entries pointing at <hooksDir> via <python>. */
export function buildHookEntries(hooksDir, python, agentId = DEFAULT_AGENT_ID) {
  const entries = {};
  for (const [event, specOrSpecs] of Object.entries(HOOK_EVENTS)) {
    const specs = Array.isArray(specOrSpecs) ? specOrSpecs : [specOrSpecs];
    const built = [];
    for (const spec of specs) {
      // Optional entries (the SessionStart probe, scope_sync) are skipped
      // when the script is not present in the hooks dir — never register a
      // hook pointing at a missing file (older hosted bundles predate them).
      if (spec.optional && !existsSync(join(hooksDir, spec.script))) continue;
      built.push(buildEntryForSpec(hooksDir, python, agentId, spec));
    }
    if (built.length) entries[event] = built;
  }
  return entries;
}

/**
 * Merge the managed hook entries into a Claude Code settings.json file:
 * previous dashclaw-managed hooks are replaced, everything else preserved.
 * This is also how an existing install gets a new matcher: the matcher is
 * stored in the user's settings.json and changes only when this runs again.
 */
export function mergeClaudeSettings(settingsPath, hooksDir, python, agentId = DEFAULT_AGENT_ID) {
  let settings = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    } catch {
      throw new Error(`${settingsPath} is not valid JSON — fix or remove it, then re-run.`);
    }
    const bak = settingsPath + '.dashclaw-bak';
    if (!existsSync(bak)) copyFileSync(settingsPath, bak);
  }
  settings.hooks = settings.hooks || {};
  const managed = buildHookEntries(hooksDir, python, agentId);
  for (const [event, entries] of Object.entries(managed)) {
    const existing = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    settings.hooks[event] = [...withoutManagedHooks(existing), ...entries];
  }
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return settings;
}

// ---------------------------------------------------------------------------
// Hook credentials (.env beside the scripts — never in settings.json)
// ---------------------------------------------------------------------------

export function buildHookEnv({ endpoint, apiKey, agentId, hookMode = 'observe', approvalTimeout = 120 }) {
  return [
    '# Written by `dashclaw install claude` — credentials for the governance hooks.',
    '# The hooks load this file from beside their scripts; env vars override it.',
    `DASHCLAW_BASE_URL=${endpoint}`,
    `DASHCLAW_API_KEY=${apiKey}`,
    `DASHCLAW_AGENT_ID=${agentId}`,
    `DASHCLAW_HOOK_MODE=${hookMode}`,
    '# approval hold window in seconds; the hook polls and resumes on approve',
    `DASHCLAW_APPROVAL_TIMEOUT=${approvalTimeout}`,
    '',
  ].join('\n');
}

/**
 * Read an existing hook .env so a re-install can PRESERVE the operator's chosen
 * mode + approval timeout instead of clobbering them back to defaults. Returns
 * nulls when the file or a key is absent.
 */
export function readExistingHookEnv(hookEnvPath) {
  if (!existsSync(hookEnvPath)) return { hookMode: null, approvalTimeout: null };
  let text;
  try {
    text = readFileSync(hookEnvPath, 'utf8');
  } catch {
    return { hookMode: null, approvalTimeout: null };
  }
  const modeMatch = text.match(/^DASHCLAW_HOOK_MODE=(\w+)/m);
  const timeoutMatch = text.match(/^DASHCLAW_APPROVAL_TIMEOUT=(\d+)/m);
  return {
    hookMode: modeMatch ? modeMatch[1] : null,
    approvalTimeout: timeoutMatch ? Number(timeoutMatch[1]) : null,
  };
}

/**
 * Best-effort count of the org's policies (honesty preflight). Returns null on
 * any error — an enforce install against an unreachable/empty policy list still
 * succeeds; this only decides whether to print the "no policies yet" note.
 */
async function countPolicies(endpoint, apiKey, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${endpoint}/api/policies`, {
      headers: { 'x-api-key': apiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const list = Array.isArray(body) ? body : (body?.policies || []);
    return Array.isArray(list) ? list.length : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Top-level install
// ---------------------------------------------------------------------------

/**
 * @param {object} opts
 * @param {string} [opts.endpoint]  Instance URL (flag/env resolved by caller)
 * @param {string} [opts.apiKey]
 * @param {string} [opts.agentId]
 * @param {boolean} [opts.trial]
 * @param {boolean} [opts.observe]  Fresh installs default to enforce; pass true to start in observe mode
 * @param {string} [opts.homeDir]   Injectable for tests
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.pythonProbe]   Injected probe for resolvePythonCommand
 * @param {Function} [opts.prompt]        (question) => Promise<string>
 * @param {Function} [opts.promptSecret]  (question) => Promise<string>
 * @param {Function} [opts.openUrl]       Best-effort browser open
 * @param {object} [opts.logger]
 */
export async function installClaude({
  endpoint,
  apiKey,
  agentId = DEFAULT_AGENT_ID,
  trial = false,
  observe = false,
  homeDir = homedir(),
  env = process.env,
  fetchImpl = fetch,
  pythonProbe,
  prompt,
  promptSecret,
  openUrl = defaultOpenUrl,
  logger = console,
} = {}) {
  // 1. Resolve endpoint + key -------------------------------------------------
  endpoint = (endpoint || env.DASHCLAW_BASE_URL || '').replace(/\/+$/, '');
  apiKey = apiKey || env.DASHCLAW_API_KEY || '';

  if (trial && !apiKey) {
    let hostedBase = (endpoint || env.DASHCLAW_HOSTED_URL || '').replace(/\/+$/, '');
    if (!hostedBase) {
      hostedBase = DEFAULT_HOSTED_TRIAL_URL;
      logger.log('');
      logger.log(`  Using the public hosted trial: ${DEFAULT_HOSTED_TRIAL_URL}`);
      logger.log('  (Trying your own instance instead? Re-run with --endpoint <url>.)');
    }
    const trial = await promptTrialKey({ hostedBase, prompt, promptSecret, openUrl, logger });
    endpoint = endpoint || trial.baseUrl;
    apiKey = trial.apiKey;
  }

  if (!endpoint) endpoint = await mustPrompt(prompt, 'DashClaw instance URL (e.g. https://your-dashclaw.vercel.app): ');
  endpoint = endpoint.replace(/\/+$/, '');
  if (!apiKey) apiKey = await mustPrompt(promptSecret || prompt, 'API key (oc_live_...): ');

  // 2. Preflight (nothing is written before this passes) ----------------------
  logger.log(`  Preflight: ${endpoint}/api/health ...`);
  await preflight(endpoint, apiKey, { fetchImpl });
  logger.log('  Preflight OK — instance reachable, key accepted.');

  // 3. Hooks ------------------------------------------------------------------
  const hooksDir = join(homeDir, '.dashclaw', 'claude-hooks');
  const repoHooks = findRepoHooksDir();
  if (repoHooks) {
    logger.log(`  Installing hooks from repo checkout → ${hooksDir}`);
    copyHooksFromRepo(repoHooks, hooksDir);
  } else {
    logger.log(`  Downloading hooks bundle from ${endpoint} → ${hooksDir}`);
    await downloadHooksBundle(endpoint, hooksDir, { fetchImpl });
  }

  // 4. Python + Claude Code settings -------------------------------------------
  const python = resolvePythonCommand(pythonProbe);
  if (!python) {
    throw new Error('No python3 or python found on PATH. Install Python 3.10+ and re-run.');
  }
  const settingsPath = join(homeDir, '.claude', 'settings.json');
  logger.log(`  Wiring hooks into ${settingsPath} (python: ${python}, agent: ${agentId})`);
  mergeClaudeSettings(settingsPath, hooksDir, python, agentId);

  // 5. Credentials -------------------------------------------------------------
  // Re-install ALWAYS preserves the operator's existing mode + approval timeout
  // (never clobber their choice). Only a genuinely-fresh install picks a
  // default: enforce, unless --observe was passed.
  const hookEnvPath = join(hooksDir, '.env');
  const prior = readExistingHookEnv(hookEnvPath);
  const hookMode = observe ? 'observe' : (prior.hookMode || 'enforce');
  const approvalTimeout = prior.approvalTimeout ?? 120;
  writeFileSync(hookEnvPath, buildHookEnv({ endpoint, apiKey, agentId, hookMode, approvalTimeout }), { mode: 0o600 });
  const existing = readConfigForHome(homeDir);
  writeConfigForHome(homeDir, { ...existing, baseUrl: endpoint, apiKey, agentId });

  // Honesty preflight: enforce mode against an instance with zero policies holds
  // nothing. Best-effort — never fails the install.
  if (hookMode === 'enforce') {
    const policyCount = await countPolicies(endpoint, apiKey, fetchImpl);
    if (policyCount === 0) {
      logger.log('');
      logger.log('  Note: this instance has no policies yet — enforce mode currently holds nothing.');
      logger.log(`  Click Import at ${endpoint}/policies to add the Catastrophe Pack in one click.`);
    }
  }

  // 6. Next steps ---------------------------------------------------------------
  logger.log('');
  logger.log(`  Hooks:     ${hooksDir}`);
  logger.log(`  Settings:  ${settingsPath}`);
  logger.log(`  Config:    ${join(homeDir, '.dashclaw', 'config.json')}`);
  logger.log('');
  if (hookMode === 'enforce') {
    logger.log('  Done. Claude Code is governed by DashClaw (enforce mode).');
    logger.log('');
    logger.log('  See the loop fire:');
    logger.log('  1. Restart Claude Code (hooks load at session start).');
    logger.log('  2. Ask the agent to do something risky — append a line to `.env`,');
    logger.log('     or try a force-push. DashClaw holds it for your approval.');
    logger.log(`  3. Approve or deny at ${endpoint}/approvals — the paused tool call`);
    logger.log('     resumes in the session the moment you approve.');
    logger.log(`  4. See the full held -> approved -> executed record at ${endpoint}/decisions.`);
    logger.log(`  The enforcement-liveness verdict appears at ${endpoint}/setup after your first session.`);
    logger.log('  To step back down: re-install with --observe, or edit DASHCLAW_HOOK_MODE=observe in the .env.');
  } else {
    logger.log('  Done. Claude Code is governed by DashClaw (observe mode).');
    logger.log('');
    logger.log('  Next steps:');
    logger.log('  1. Restart Claude Code (hooks load at session start).');
    logger.log(`  2. Run any tool call and watch it appear at ${endpoint}/approvals.`);
    logger.log('  3. Observe mode logs decisions without blocking. To enforce, set');
    logger.log(`     DASHCLAW_HOOK_MODE=enforce in ${hookEnvPath}.`);
  }

  return { hooksDir, settingsPath, hookEnvPath, python, endpoint, agentId, hookMode };
}

// config.js hardcodes homedir(); these wrappers honor the injectable homeDir
// (tests) while production passes the real one and shares the same file.
function readConfigForHome(homeDir) {
  const path = join(homeDir, '.dashclaw', 'config.json');
  if (homeDir === homedir()) return readConfigFile();
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; }
}

function writeConfigForHome(homeDir, config) {
  if (homeDir === homedir()) {
    writeConfigFile(config);
    return;
  }
  const dir = join(homeDir, '.dashclaw');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}
