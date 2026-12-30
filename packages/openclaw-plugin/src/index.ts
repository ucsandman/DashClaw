/**
 * @dashclaw/openclaw-plugin
 *
 * OpenClaw plugin that routes every tool call through DashClaw governance:
 *   1. `before_tool_call` → `guard()` with recording on, so every verdict has
 *      a ledger row (a block too), then an optional `waitForApproval()`.
 *      `createAction()` opens the row on a server that does not record.
 *   2. `after_tool_call`  → `updateOutcome()` to close that record.
 *
 * Type accuracy notes (verified against `openclaw` plugin SDK types):
 *   - `PluginHookBeforeToolCallResult` uses `blockReason`, not `reason`.
 *   - `PluginKind` is `"memory" | "context-engine"` — neither applies to this
 *     generic hook plugin, so the manifest and `definePluginEntry` call both
 *     omit `kind`.
 *   - Event/context field shapes come from `PluginHookBeforeToolCallEvent`,
 *     `PluginHookAfterToolCallEvent`, and `PluginHookToolContext`. No
 *     defensive fallbacks for alternative field names are needed.
 *
 * The DashClaw client is cached at module scope and rebuilt only when the
 * resolved config key changes, mirroring the pattern used by OpenClaw's
 * bundled MemOS plugin.
 */

import {
  definePluginEntry,
  type OpenClawPluginApi,
} from 'openclaw/plugin-sdk/plugin-entry';
import {
  DashClaw,
  type ActionRecord,
  type GuardDecision,
} from 'dashclaw';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { maybeAutoPair } from './auto-pairing.js';
import { runLivenessProbe, shouldProbeNow, PROBE_AGENT_ID } from './liveness-probe.js';
import { namesForPolicy, patchPaths, shellWrites, type WritePaths } from './write-paths.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface PluginConfig {
  dashclawUrl: string;
  dashclawApiKey: string;
  agentId: string;
  // Fallback model id used when `llm_output` events fire without a `model`
  // field. Without this, the server's `estimateCost` treats the usage as
  // unpriceable and stores `cost_estimate = 0` — producing the "tokens
  // but no cost" failure mode. Empty string disables the fallback.
  defaultModel: string;
  failClosed: boolean;
  requireExecutionClaims: boolean;
  autoPairing: boolean;
  riskScoreDefault: number;
  highRiskTools: ReadonlySet<string>;
  // Bounded human-approval wait. Codex's embedded dynamic-tool RPC enforces a
  // per-call watchdog (~90s): a longer synchronous wait is killed mid-flight
  // and the tool result (e.g. an outbound message) is silently dropped, so the
  // default stays under that ceiling. The server-side approval window
  // (approval_wait_seconds, 300s) is intentionally longer — see
  // waitForRequiredApproval for the retry-after-approval path.
  approvalWaitMs: number;
}

/**
 * Resolve the DashClaw URL from (in order of precedence):
 *   1. `config.dashclawUrl`                    (canonical plugin-config key)
 *   2. `config.baseUrl`                        (SDK-style alias)
 *   3. `process.env.DASHCLAW_BASE_URL`         (canonical env var — matches CLI, local scripts)
 *   4. `process.env.DASHCLAW_URL`              (legacy env var — matches MCP server docs)
 *
 * The same precedence applies to the API key (with DASHCLAW_API_KEY as the only env var).
 */
function firstString(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c;
  }
  return '';
}

function stringSetFromConfig(value: unknown): ReadonlySet<string> {
  return new Set<string>(
    Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
      : []
  );
}

function numberFromConfig(
  value: unknown,
  fallback: number,
  allowNegative = true,
): number {
  if (typeof value !== 'number') return fallback;
  if (!Number.isFinite(value)) return fallback;
  if (!allowNegative && value < 0) return fallback;
  return value;
}

function enabledEnvFlag(value: unknown): boolean {
  return typeof value === 'string' && ['1', 'true'].includes(value.toLowerCase());
}

function resolveConfig(raw: Record<string, unknown> | undefined): PluginConfig {
  const cfg = raw ?? {};
  const env = typeof process !== 'undefined' && process?.env ? process.env : {};

  const failClosed = cfg.failClosed !== false; // default true
  const requireExecutionClaims = enabledEnvFlag(env.DASHCLAW_REQUIRE_EXECUTION_CLAIMS);
  const autoPairing = cfg.autoPairing !== false; // default true
  const riskScoreDefault = numberFromConfig(cfg.riskScoreDefault, 50);
  const highRiskTools = stringSetFromConfig(cfg.highRiskTools);
  const approvalWaitMs = numberFromConfig(cfg.approvalWaitMs, 60_000, false) || 60_000;

  const dashclawUrl = firstString(
    cfg.dashclawUrl,
    cfg.baseUrl,
    env.DASHCLAW_BASE_URL,
    env.DASHCLAW_URL
  );
  const dashclawApiKey = firstString(
    cfg.dashclawApiKey,
    cfg.apiKey,
    env.DASHCLAW_API_KEY
  );
  const agentId = firstString(cfg.agentId, env.DASHCLAW_AGENT_ID) || 'openclaw';
  const defaultModel = firstString(
    cfg.defaultModel,
    env.DASHCLAW_DEFAULT_MODEL
  );

  return {
    dashclawUrl,
    dashclawApiKey,
    agentId,
    defaultModel,
    failClosed,
    requireExecutionClaims,
    autoPairing,
    riskScoreDefault,
    highRiskTools,
    approvalWaitMs,
  };
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let cachedClient: DashClaw | null = null;
let cachedClientKey = '';

/** Maps synthetic call key → DashClaw action_id so `after_tool_call` can close it. */
const pendingActions = new Map<string, string>();

/**
 * Per-run state for LLM token attribution. OpenClaw's `llm_output` event
 * fires once per assistant response with `usage.{input,output,cacheRead,
 * cacheWrite}` and `model`. The tool calls induced by that response arrive
 * via `before_tool_call` after the `llm_output`. We stash the most recent
 * usage and the action_ids opened since we stashed it; on the NEXT
 * `llm_output` (or on `agent_end`) we distribute that usage evenly across
 * those action_ids via `updateOutcome` PATCHes. Cost is derived server-side.
 */
interface TokenTurnState {
  pendingUsage?: { tokens_in: number; tokens_out: number; model: string };
  turnActionIds: string[];
  // Set after the first llm_output on this run that fires without a model
  // field. Used to suppress repeat warnings within the same run — ops see
  // one log line per run, not one per turn.
  warnedMissingModel?: boolean;
  // DashClaw Agent Session opened on the first tool call of this run, so the
  // run shows up under the Agent Sessions feature (not just Code Sessions).
  // Closed (status='completed') and cleared on agent_end. `sessionStarted`
  // guards the lazy create so we POST /api/sessions exactly once per run.
  sessionId?: string;
  sessionStarted?: boolean;
  // The folder this run's tools work in, from the `llm_input` hook context.
  // `before_tool_call` does not carry it.
  workspaceDir?: string;
}
const tokenTurnByRun = new Map<string, TokenTurnState>();

// Cap for in-memory per-run state. `agent_end` deletes entries, but a crash
// or an agent framework that never fires `agent_end` in a long-lived gateway
// process would leak. At ~100 bytes/entry this cap bounds worst-case memory
// to ~100KB while still comfortably above typical concurrency.
const MAX_TURN_RUNS = 1000;

function getTokenTurn(runId: string): TokenTurnState {
  let state = tokenTurnByRun.get(runId);
  if (!state) {
    if (tokenTurnByRun.size >= MAX_TURN_RUNS) {
      // Evict oldest (Map preserves insertion order). One at a time is enough
      // to stay at the cap under steady state — we only grow by one here.
      const oldest = tokenTurnByRun.keys().next().value;
      if (oldest !== undefined) tokenTurnByRun.delete(oldest);
    }
    state = { turnActionIds: [] };
    tokenTurnByRun.set(runId, state);
  }
  return state;
}

/** Split a non-negative integer `total` into `n` buckets, putting remainders
 *  in the earliest buckets so the sum is preserved exactly. */
function distributeEvenly(total: number, n: number): number[] {
  if (n <= 0 || total <= 0) return new Array<number>(Math.max(n, 0)).fill(0);
  const base = Math.floor(total / n);
  const remainder = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < remainder ? 1 : 0));
}

async function distributePendingTokens(
  client: DashClaw,
  state: TokenTurnState,
): Promise<void> {
  const usage = state.pendingUsage;
  const ids = state.turnActionIds;
  state.pendingUsage = undefined;
  state.turnActionIds = [];

  if (!usage || ids.length === 0) return;
  if (usage.tokens_in === 0 && usage.tokens_out === 0) return;

  const inParts = distributeEvenly(usage.tokens_in, ids.length);
  const outParts = distributeEvenly(usage.tokens_out, ids.length);

  await Promise.all(
    ids.map((actionId, idx) =>
      client
        .updateOutcome(actionId, {
          tokens_in: inParts[idx],
          tokens_out: outParts[idx],
          ...(usage.model ? { model: usage.model } : {}),
        })
        .catch((err: unknown) => {
          console.warn(
            `[dashclaw-governance] token PATCH failed for ${actionId}: ${errorMessage(err) || 'unknown'}`
          );
        })
    )
  );
}

function getClient(config: PluginConfig): DashClaw {
  const key = `${config.dashclawUrl}|${config.dashclawApiKey}|${config.agentId}`;
  if (cachedClient && cachedClientKey === key) return cachedClient;

  if (!config.dashclawUrl || !config.dashclawApiKey) {
    const missing: string[] = [];
    if (!config.dashclawUrl) missing.push('dashclawUrl');
    if (!config.dashclawApiKey) missing.push('dashclawApiKey');
    throw new Error(
      `dashclaw-governance plugin: missing ${missing.join(' and ')}. ` +
        'Provide via openclaw.plugin.json config (dashclawUrl/dashclawApiKey or baseUrl/apiKey), ' +
        'or set env vars DASHCLAW_BASE_URL and DASHCLAW_API_KEY before starting the gateway.'
    );
  }

  cachedClient = new DashClaw({
    baseUrl: config.dashclawUrl,
    apiKey: config.dashclawApiKey,
    agentId: config.agentId,
  });
  cachedClientKey = key;
  return cachedClient;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function summarizeParams(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  let serialized: string;
  try {
    serialized = JSON.stringify(params);
  } catch {
    return '[unserializable params]';
  }
  if (serialized.length <= 500) return serialized;
  return serialized.slice(0, 500) + '…[truncated]';
}

function callKey(
  toolName: string,
  toolCallId: string | undefined,
  runId: string | undefined
): string {
  // Prefer the provider-supplied tool call ID; fall back to runId-scoped tool
  // name so a later `after_tool_call` without a toolCallId can still find the
  // pending record.
  if (toolCallId) return `id:${toolCallId}`;
  if (runId) return `run:${runId}:${toolName}`;
  return `tool:${toolName}`;
}

function errorMessage(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const m = (err as { message?: unknown }).message;
    return typeof m === 'string' ? m : '';
  }
  return '';
}

// ---------------------------------------------------------------------------
// Tool classification (aligned with DashClaw hooks vocabulary so policies
// written for the Claude Code hooks also fire for OpenClaw tool calls)
// ---------------------------------------------------------------------------

interface ActionClassification {
  actionType: string;
  riskScore: number;
  reversible: boolean;
  systemsTouched: string[];
  declaredGoal: string;
  act?: GuardAct;
  /** Every name a path rule could match for the files this call writes. */
  writePaths?: string[];
  /** Set when the call cannot be checked at all, so it must not run. */
  refusal?: string;
  /** Writes no path rule could see, in words. */
  unresolved?: string;
}

/** `fingerprint` is set when the act does not show the whole call: see bindAct. */
type GuardAct =
  | {
      kind: 'shell';
      command: string;
      script?: { path: string; content_excerpt?: string };
      fingerprint?: string;
    }
  | { kind: 'file'; file: { path: string }; fingerprint?: string };

const READONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'wc', 'file', 'stat', 'du', 'df',
  'ls', 'tree', 'find', 'locate', 'which', 'whereis', 'type',
  'grep', 'rg', 'awk', 'cut', 'sort', 'uniq', 'diff', 'comm',
  'echo', 'printf', 'date', 'uname', 'whoami', 'pwd', 'hostname',
  'ps', 'top', 'htop', 'free', 'uptime', 'env', 'printenv',
]);

const GIT_READONLY = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'tag', 'remote',
  'stash', 'describe', 'rev-parse', 'blame', 'ls-files',
]);

const DESTRUCTIVE_COMMANDS = new Set([
  'rm', 'rmdir', 'shred', 'mkfs', 'dd', 'truncate',
]);

const NETWORK_COMMANDS = new Set([
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'ping',
]);

const PACKAGE_COMMANDS = new Set([
  'npm', 'yarn', 'pnpm', 'pip', 'pip3', 'cargo', 'go', 'gem',
  'brew', 'apt', 'apt-get', 'dnf',
]);

const DEPLOY_PATTERN = /(?:git\s+push|deploy|vercel|kubectl|terraform|docker\s+push|helm)/i;
const DESTRUCTIVE_PATTERN = /(?:rm\s+-rf|DROP\s+TABLE|DELETE\s+FROM|TRUNCATE)/i;
const SENSITIVE_PATH_PATTERN = /(?:\.env|secret|credential|private_key|\.pem|id_rsa|\.key)/i;

// Interpreters/runners that indicate the next non-flag token is a local
// script file worth attaching as evidence (see incident: `node
// tmp/domain-buy.mjs <name>` was graded from self-declared risk alone
// because the plugin attached no `act`).
const SCRIPT_RUNNERS = new Set([
  'node', 'nodejs', 'python', 'python2', 'python3', 'bash', 'sh', 'zsh',
  'deno', 'bun', 'tsx', 'ts-node', 'ruby', 'perl', 'php', 'npx',
]);

const SCRIPT_CONTENT_MAX_BYTES = 64 * 1024;
const SCRIPT_EXCERPT_MAX_CHARS = 6144;

/**
 * Find the first chain segment (split on &&, ||, ;, |) whose command word,
 * after stripping a leading `cd ...` segment, env assignments, `timeout N`,
 * and `sudo`, is a known script runner — then return the next non-flag
 * token as the candidate script path. Returns undefined when no segment
 * qualifies.
 */
function findScriptPathToken(command: string): string | undefined {
  const segments = command.split(/&&|\|\||;|\|/);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens[0] === 'cd') continue;
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    if (tokens[0] === 'timeout') tokens.splice(0, 2);
    if (tokens[0] === 'sudo') tokens.shift();
    if (tokens.length === 0) continue;
    const cmdWord = tokens[0].replace(/^.*[/\\]/, '');
    if (!SCRIPT_RUNNERS.has(cmdWord)) continue;
    const pathToken = tokens.slice(1).find((t) => !t.startsWith('-'));
    if (pathToken) return pathToken;
  }
  return undefined;
}

/**
 * Attach the local script's content when a shell command invokes one, so
 * the server's evidence classifier sees what actually runs instead of
 * grading only the self-declared risk_score. Fail-soft everywhere: any
 * resolution, stat, or read error yields no `script` at all. Sensitive
 * paths (.env, credentials, keys) still attach `path` for policy matching
 * but never their content.
 */
function detectLocalScript(
  command: string,
  workspace: string | undefined,
): { path: string; content_excerpt?: string } | undefined {
  try {
    const rawPath = findScriptPathToken(command);
    if (!rawPath) return undefined;
    const resolved = resolvePath(workspace || process.cwd(), rawPath);
    if (SENSITIVE_PATH_PATTERN.test(rawPath)) {
      return existsSync(resolved) ? { path: rawPath } : undefined;
    }
    if (!existsSync(resolved)) return undefined;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size > SCRIPT_CONTENT_MAX_BYTES) return undefined;
    const content = readFileSync(resolved, 'utf8');
    return { path: rawPath, content_excerpt: content };
  } catch {
    return undefined;
  }
}

function classifyBash(
  command: string | undefined,
  defaultRisk: number,
): ActionClassification {
  if (!command) {
    return { actionType: 'other', riskScore: defaultRisk, reversible: true, systemsTouched: [], declaredGoal: 'Bash: (empty)' };
  }
  // The whole command: a cut one hides where a write goes from the person who
  // approves it.
  const goal = boundedGoal(`Bash: ${maskCommand(command)}`);

  const patternClassification = classifyBashPattern(command, goal);
  if (patternClassification) return patternClassification;

  const firstToken = command.trim().split(/[\s|;&]/)[0].replace(/^.*[/\\]/, '');
  return classifyCommandToken(firstToken, command, goal, defaultRisk);
}

function classifyBashPattern(
  command: string,
  goal: string,
): ActionClassification | null {
  if (DESTRUCTIVE_PATTERN.test(command)) {
    return { actionType: 'security', riskScore: 90, reversible: false, systemsTouched: ['filesystem'], declaredGoal: goal };
  }
  if (DEPLOY_PATTERN.test(command)) {
    return { actionType: 'deploy', riskScore: 80, reversible: false, systemsTouched: ['production'], declaredGoal: goal };
  }
  return null;
}

function classifyGitCommand(
  command: string,
  goal: string,
): ActionClassification {
  const sub = command.match(/git\s+(\S+)/)?.[1] ?? '';
  if (GIT_READONLY.has(sub)) {
    return { actionType: 'review', riskScore: 10, reversible: true, systemsTouched: [], declaredGoal: goal };
  }
  if (sub === 'push') {
    return { actionType: 'deploy', riskScore: 75, reversible: false, systemsTouched: [], declaredGoal: goal };
  }
  return { actionType: 'apply', riskScore: 30, reversible: true, systemsTouched: [], declaredGoal: goal };
}

function classifyCommandToken(
  firstToken: string,
  command: string,
  goal: string,
  defaultRisk: number,
): ActionClassification {
  if (firstToken === 'git') {
    return classifyGitCommand(command, goal);
  }
  if (READONLY_COMMANDS.has(firstToken)) {
    return { actionType: 'review', riskScore: 10, reversible: true, systemsTouched: [], declaredGoal: goal };
  }
  if (DESTRUCTIVE_COMMANDS.has(firstToken)) {
    return { actionType: 'security', riskScore: 85, reversible: false, systemsTouched: ['filesystem'], declaredGoal: goal };
  }
  if (NETWORK_COMMANDS.has(firstToken)) {
    return { actionType: 'api', riskScore: 40, reversible: true, systemsTouched: [], declaredGoal: goal };
  }
  if (PACKAGE_COMMANDS.has(firstToken)) {
    return { actionType: 'build', riskScore: 30, reversible: true, systemsTouched: [], declaredGoal: goal };
  }
  return { actionType: 'other', riskScore: defaultRisk, reversible: true, systemsTouched: ['shell'], declaredGoal: goal };
}

/** OpenClaw's own tool names, whatever case or separator the host reports. */
function canonicalTool(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/-/g, '_');
}

const MAX_GOAL_CHARS = 2000;
// The server refuses a longer `write_paths` list, and a longer `target`.
const MAX_WRITE_PATHS = 100;
// The most guard calls one tool call may need.
const MAX_BATCHES = 30;
const BATCHES_AT_ONCE = 6;
const MAX_TARGET_CHARS = 1024;

/**
 * An approval is matched on the goal text, so a goal that is cut must still
 * tell two different file lists apart.
 */
function boundedGoal(goal: string): string {
  if (goal.length <= MAX_GOAL_CHARS) return goal;
  const digest = createHash('sha256').update(goal).digest('hex').slice(0, 16);
  return `${goal.slice(0, MAX_GOAL_CHARS - 40)}... [${digest}]`;
}

function classifyFile(
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
): ActionClassification {
  const filePath = filePathsAsWritten(toolName, params).join(', ');
  const goal = boundedGoal(`${toolName}: ${maskCommand(filePath) || '(unknown)'}`);
  if (SENSITIVE_PATH_PATTERN.test(filePath)) {
    return { actionType: 'security', riskScore: 85, reversible: true, systemsTouched: ['filesystem'], declaredGoal: goal };
  }
  return { actionType: 'apply', riskScore: defaultRisk, reversible: true, systemsTouched: ['filesystem'], declaredGoal: goal };
}

/** The files a file tool names, in the agent's own spelling. */
function filePathsAsWritten(tool: string, params: Record<string, unknown> | undefined): string[] {
  const named = params?.file_path ?? params?.path;
  const paths = typeof named === 'string' && named.length > 0 ? [named] : [];
  if (tool === 'apply_patch') paths.push(...patchPaths(params));
  return [...new Set(paths)];
}

interface CallWrites extends WritePaths {
  /** The paths in the agent's own spelling. */
  written: string[];
  /** Writes that were seen but could not be named. */
  unresolved: string[];
  /** Why the call cannot be checked at all. */
  refused: string | null;
}

/** Every write a call makes, under every name a path rule could match. */
function writesOf(event: ToolCallEvent, bases: string[]): CallWrites {
  const tool = canonicalTool(event.toolName);
  const { params } = event;
  if (SHELL_TOOLS.has(tool)) {
    const command = typeof params?.command === 'string' ? params.command : '';
    const workdir = typeof params?.workdir === 'string' && params.workdir ? params.workdir : undefined;
    const { writes, unresolved, refused } = shellWrites(command, workdir ? bases.map((base) => resolvePath(base, workdir)) : bases);
    return { ...namesForPolicy(refused ? [] : writes, bases), written: writes.map((write) => write.path), unresolved, refused };
  }
  if (!WRITE_TOOLS.has(tool)) return { paths: [], links: [], written: [], unresolved: [], refused: null };
  const paths = filePathsAsWritten(tool, params);
  // The host resolves the files of a patch by itself. Its list is added to the
  // one read from the patch, never trusted to replace it.
  const derived = Array.isArray(event.derivedPaths) ? event.derivedPaths : [];
  paths.push(...derived.filter((path): path is string => typeof path === 'string' && path.length > 0));
  return { ...namesForPolicy(paths.map((path) => ({ path })), bases), written: paths, unresolved: [], refused: null };
}

const SYSTEM_PATH_PATTERN = /^\/(?:etc|usr|bin|sbin|lib|lib64|boot|sys|proc|var|opt|dev)(?:\/|$)/;

/** The same steps up as `_enrich_bash` in hooks/dashclaw_pretool.py. */
function shellWriteRisk(risk: number, targets: string[]): number {
  if (targets.length === 0) return risk;
  // `echo x > file` writes, however harmless `echo` is.
  let score = Math.max(risk, 35);
  if (targets.some((path) => path.split(/[\\/]/).includes('..'))) score += 20;
  if (targets.some((path) => SENSITIVE_PATH_PATTERN.test(path))) score += 15;
  if (targets.some((path) => SYSTEM_PATH_PATTERN.test(path))) score = Math.max(score, 75);
  return Math.min(score, 100);
}

function classifyToolCall(
  event: ToolCallEvent,
  config: PluginConfig,
  bases: string[],
): ActionClassification {
  const { toolName, params } = event;
  const tool = canonicalTool(toolName);
  // First, because it has limits of its own: a command past them is refused
  // without any other check looking at it.
  const writes = writesOf(event, bases);
  if (writes.refused) {
    return {
      ...classifyDefaultTool(toolName, undefined, 100),
      refusal: `DashClaw cannot check this command because ${writes.refused}. Split it into smaller commands.`,
    };
  }
  const highRisk = config.highRiskTools.has(toolName) || config.highRiskTools.has(tool);
  const defaultRisk = highRisk ? 85 : config.riskScoreDefault;
  const classified = TOOL_CLASSIFIERS
    .map((classify) => classify(tool, params, defaultRisk))
    .find((result): result is ActionClassification => result !== null);
  const result = { ...(classified ?? classifyDefaultTool(toolName, params, defaultRisk)) };

  if (writes.links.length > 0) {
    // Say it where the operator reads it, and keep an approval given for the
    // plain file from covering the file a link leads to.
    result.declaredGoal = boundedGoal(`${result.declaredGoal} (through a link, writes ${maskCommand(writes.links.join(', '))})`);
  }
  if (SHELL_TOOLS.has(tool)) {
    result.riskScore = shellWriteRisk(result.riskScore, [...writes.written, ...writes.links]);
  } else if (WRITE_TOOLS.has(tool) && writes.links.some((path) => SENSITIVE_PATH_PATTERN.test(path))) {
    result.actionType = 'security';
    result.riskScore = Math.max(result.riskScore, 85);
  }

  if (writes.unresolved.length > 0) {
    // A path rule cannot match a file it was never told about. Say so on the
    // record, and do not let the call pass as a harmless one.
    result.unresolved = maskCommand(`path rules did not see ${writes.unresolved.join('; ')}`).slice(0, 300);
    result.riskScore = Math.max(result.riskScore, 50);
  }

  if (tool === 'apply_patch' && writes.paths.length === 0) {
    result.refusal = 'DashClaw could not read which files this patch touches, so no policy could check it. The patch was not applied.';
  }
  if (writes.paths.length > MAX_WRITE_PATHS * MAX_BATCHES) {
    result.refusal = 'This call changes too many files for DashClaw to check at once. Split it into smaller steps.';
  }
  if (writes.paths.length > 0) result.writePaths = writes.paths;

  const workspace = typeof event.workspace === 'string' ? event.workspace : bases[0];
  const act = buildGuardAct(tool, params, workspace, writes);
  if (act) {
    result.act = bindAct(act, params, config.dashclawApiKey);
    return result;
  }

  // Without an act, an approval covers the goal text. Two calls whose goal does
  // not show the whole input must not look the same. The `=` keeps the note from
  // being read as a command word by the server.
  const goal = result.declaredGoal;
  const values = Object.values(params ?? {});
  const shown = values.length === 0 || goal.endsWith(`: ${summarizeParams(params)}`)
    || (values.length === 1 && goal === `${toolName}: ${String(values[0])}`);
  if (shown) return result;
  let original: string;
  try { original = canonicalJson(params); } catch { original = randomUUID(); }
  result.declaredGoal = `${goal.slice(0, MAX_GOAL_CHARS - 50)} (fingerprint=${fingerprint(original, config.dashclawApiKey).slice(-16)})`;
  return result;
}

type ToolClassifier = (
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
) => ActionClassification | null;

const SHELL_TOOLS = new Set(['bash', 'exec']);
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch']);
const REVIEW_TOOLS = new Set([
  'read',
  'web_search',
  'web_fetch',
  'memory_search',
  'memory_get',
  'image',
]);

// A person approves the masked copy of a command, so its mask must never swallow
// the next command: `token=1;reboot`, `token= reboot` and
// PowerShell's `$token = Restart-Computer` all run something. The value ends at
// shell punctuation, a space after `=` counts only when one stands before it, and
// a bare assignment to a $variable is left alone. Every client shares these rules:
// __tests__/fixtures/act-masking-vectors.json.
// `x=Bearer reboot` runs reboot too. Outside an Authorization header, only a value
// that looks like a token is masked: 16 characters or more, with a digit.
const BEARER_RE = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+([A-Za-z0-9._-]+)/gi;
const COMMAND_SECRET_RE = /(\$[A-Za-z0-9_:{.[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&"';|<>()`$\\]|\\(?![nrtcxu0-7]))+/gi;

// A quoted value is masked whole, separators included. `$(`, `${` and a backtick
// run inside double quotes, so a value that holds one stays visible.
const QUOTED_SECRET_RE = /((?:password|token|secret)(?:=|[ \t]+=[ \t]*))(?:"(?!\$)(?:[^"\\`$\r\n]|\\(?!["`$\r\n])|\$(?![({]))+"|'[^'\r\n]+')/gi;
// The text hands a string to something that runs it: eval, sh -c, ssh, a pipe to a shell.
const RUNS_STRINGS_RE = /\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b/i;
// Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
const UNCLEAR_QUOTES_RE = /\/\*|<#|\$\w*\$|[\u2018-\u201e]/;

/**
 * Tell whether an index is outside quotes. Shells disagree about escapes, and a
 * comment may hold a lone apostrophe, so every reading of the text has to agree.
 * Indexes must be asked for in ascending order.
 */
function quoteTracker(text: string): (index: number) => boolean {
  const readings = ['', '\\', '`', '^'].flatMap((escape) =>
    [false, true].map((perLine) => ({ escape, perLine, quote: '', skip: false })));
  let at = 0;
  return (index) => {
    for (; at < index; at++) {
      const char = text[at];
      for (const reading of readings) {
        if (reading.perLine && char === '\n') { reading.quote = ''; reading.skip = false; }
        else if (reading.skip) reading.skip = false;
        else if (char === reading.escape && reading.quote !== "'") reading.skip = true;
        else if (reading.quote) { if (char === reading.quote) reading.quote = ''; }
        else if (char === '"' || char === "'") reading.quote = char;
      }
    }
    return readings.every((reading) => !reading.quote && !reading.skip);
  };
}

/**
 * Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'` the
 * quote after `=` closes a string and reboot runs, so a value is masked only when
 * its quote surely opens it. In doubt the text stays as it is.
 */
function maskQuotedValues(text: string): string {
  if (RUNS_STRINGS_RE.test(text)) return text;
  const unclear = text.search(UNCLEAR_QUOTES_RE);
  const outsideQuotes = quoteTracker(text);
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  QUOTED_SECRET_RE.lastIndex = 0;
  while ((match = QUOTED_SECRET_RE.exec(text))) {
    const valueAt = match.index + match[1].length;
    if ((unclear !== -1 && unclear < valueAt) || !outsideQuotes(match.index)) {
      QUOTED_SECRET_RE.lastIndex = valueAt;
      continue;
    }
    out += `${text.slice(last, valueAt)}${text[valueAt]}[REDACTED]${text[valueAt]}`;
    last = QUOTED_SECRET_RE.lastIndex;
  }
  return out + text.slice(last);
}

/** Mask secret-looking substrings before a command leaves the machine. */
function maskCommand(text: string): string {
  return maskQuotedValues(text)
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(BEARER_RE, (match, header: string | undefined, value: string) =>
      (header || (value.length >= 16 && /\d/.test(value)) ? `${header ?? ''}Bearer [REDACTED]` : match))
    .replace(COMMAND_SECRET_RE, (match, variable?: string, key?: string) =>
      variable ? match : `${key}=[REDACTED]`);
}

const SECRET_KEY_RE = /(?:password|passwd|token|secret|api[_-]?key|authorization)$/i;

/**
 * Mask every string of a tool input on its own, before it becomes JSON: there a
 * line break is two plain characters and no longer ends a value.
 */
function maskValues(params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  try {
    return params && JSON.parse(JSON.stringify(params, (key, value: unknown) =>
      (value && SECRET_KEY_RE.test(key) ? '[REDACTED]' : typeof value === 'string' ? maskCommand(value) : value)));
  } catch { return params && { params: '[unserializable params]' }; }
}

/** JSON with sorted keys, so every client signs the same text for the same act. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item);
}

// Arguments that say why a call is made or how it is waited for. A model words
// them anew on every try, so an approval that covered them would never fit the
// retry. Same list as _CALL_NOISE in hooks/dashclaw_pretool.py.
const CALL_NOISE = new Set([
  'description', 'explanation', 'summary', 'reason', 'rationale', 'justification', 'thought',
  'timeout', 'timeoutms', 'timeoutseconds', 'timeoutsecs', 'initialwait', 'blockuntilms',
  'yieldms', 'yieldtimems', 'maxoutputtokens', 'securityrisk', 'requiresapproval',
  'background', 'runinbackground', 'isbackground', 'detach',
]);

/** What an act does not say about its call: the content of a write, the host or folder of a command. */
function notShown(act: GuardAct, params: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const shownKey = act.kind === 'shell' ? 'command' : params?.file_path === act.file.path ? 'file_path' : 'path';
  const shown = act.kind === 'shell' ? act.command : act.file.path;
  const rest = Object.entries(params ?? {}).filter(([key, value]) =>
    value !== undefined && value !== null && value !== false
    && !(key === shownKey && value === shown)
    && !CALL_NOISE.has(key.toLowerCase().replace(/[^a-z0-9]/g, '')));
  return rest.length > 0 ? Object.fromEntries(rest) : null;
}

/**
 * The act to send. When masking hid anything, or the act leaves out part of the
 * call, a fingerprint of the original, keyed with the API key, ties an approval
 * to that exact call: two calls that differ only in what is not sent never look
 * the same to the server, and the value itself stays here. A typed "[REDACTED]"
 * gets one too, because the server accepts no approval without it. Same as the
 * DashClaw hook.
 */
function bindAct(act: GuardAct, params: Record<string, unknown> | undefined, apiKey: string): GuardAct {
  const call = notShown(act, params);
  const masked: GuardAct = act.kind !== 'shell' ? act : {
    ...act,
    command: maskCommand(act.command),
    ...(act.script?.content_excerpt === undefined ? {} : {
      script: {
        ...act.script,
        // A marker cut in half would be masked again by the SDK and grow past the limit.
        content_excerpt: maskCommand(act.script.content_excerpt).slice(0, SCRIPT_EXCERPT_MAX_CHARS)
          .replace(/\[[A-Z]{0,8}$/, ''),
      },
    }),
  };
  const sent = canonicalJson(masked);
  let original: string;
  try { original = canonicalJson(call ? { ...act, call: { input: call } } : act); } catch { original = randomUUID(); }
  if (sent === original && !sent.includes('[REDACTED]')) return act;
  return { ...masked, fingerprint: fingerprint(original, apiKey) };
}

/** A digest of what was not sent as it is, keyed with the API key. */
function fingerprint(original: string, apiKey: string): string {
  return `hmac-sha256:${createHmac('sha256', apiKey).update(`dashclaw-act-v1\n${original}`).digest('hex')}`;
}

/**
 * Translate OpenClaw tool params into the narrow evidence-first guard wire
 * contract. Do not truncate the command or the file path: a lost suffix
 * could hide the risk. If a value exceeds the server contract, omit it and
 * retain the normal classified request. File content is intentionally
 * excluded, since a path is sufficient for protected/sensitive-path
 * policies and content may itself be sensitive. Shell commands that
 * execute a local script (e.g. `node tmp/domain-buy.mjs`) are the
 * exception: the script's content is what actually runs, so its first
 * 6144 chars are attached via `script.content_excerpt` (see
 * detectLocalScript) — bounded per the server contract, not exempt from it.
 */
function buildGuardAct(
  toolName: string,
  params: Record<string, unknown> | undefined,
  workspace: string | undefined,
  writes: WritePaths,
): GuardAct | undefined {
  if (SHELL_TOOLS.has(toolName)) {
    const command = params?.command;
    if (typeof command === 'string' && command.length > 0 && maskCommand(command).length <= 8192) {
      const script = detectLocalScript(command, workspace);
      return script ? { kind: 'shell', command, script } : { kind: 'shell', command };
    }
    return undefined;
  }

  if (WRITE_TOOLS.has(toolName)) {
    // The act holds one file. A patch may touch many, so name the one the
    // server should grade highest; the full list travels in `write_paths`.
    const named = filePathsAsWritten(toolName, params);
    const path = named.find((p) => SENSITIVE_PATH_PATTERN.test(p)) ?? named[0] ?? writes.paths[0];
    if (path && path.length <= 1024) {
      return { kind: 'file', file: { path } };
    }
  }

  return undefined;
}

const TOOL_CLASSIFIERS: ToolClassifier[] = [
  classifyShellTool,
  classifyWriteTool,
  classifyReviewTool,
  classifyMessageTool,
];

function classifyShellTool(
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
): ActionClassification | null {
  return SHELL_TOOLS.has(toolName)
    ? classifyBash(params?.command as string | undefined, defaultRisk)
    : null;
}

function classifyWriteTool(
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
): ActionClassification | null {
  return WRITE_TOOLS.has(toolName) ? classifyFile(toolName, params, defaultRisk) : null;
}

function classifyReviewTool(
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
): ActionClassification | null {
  if (!REVIEW_TOOLS.has(toolName)) return null;
  const target = String(params?.file_path ?? params?.path ?? params?.query ?? '');
  return {
    actionType: 'review',
    riskScore: Math.min(defaultRisk, 15),
    reversible: true,
    systemsTouched: [],
    declaredGoal: `${toolName}: ${maskCommand(target).slice(0, 120) || '(unknown)'}`,
  };
}

function classifyMessageTool(
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
): ActionClassification | null {
  if (toolName !== 'sessions_send') return null;
  return {
    actionType: 'message',
    riskScore: defaultRisk,
    reversible: false,
    systemsTouched: [],
    declaredGoal: `message: ${summarizeParams(maskValues(params)).slice(0, 120)}`,
  };
}

function classifyDefaultTool(
  toolName: string,
  params: Record<string, unknown> | undefined,
  defaultRisk: number,
): ActionClassification {
  return {
    actionType: 'other',
    riskScore: defaultRisk,
    reversible: true,
    systemsTouched: [],
    declaredGoal: `${toolName}: ${summarizeParams(maskValues(params)).slice(0, 120)}`,
  };
}

function isApproved(action: ActionRecord | undefined): boolean {
  if (!action) return false;
  if (action.approved_by) return true;
  return action.status === 'running' || action.status === 'completed';
}

type HookBlockResult = { block: true; blockReason: string };
type HookResult = HookBlockResult | void;

interface ToolCallEvent {
  toolName: string;
  params?: Record<string, unknown>;
  toolCallId?: string;
  runId?: string;
  error?: string;
  result?: unknown;
  workspace?: unknown;
  branch?: unknown;
  /** Files the host itself read from an `apply_patch` call. */
  derivedPaths?: unknown;
}

interface ToolCallContext {
  agentId?: string;
}

interface AgentRunContext {
  runId?: string;
  workspaceDir?: string;
}

interface LlmOutputEvent {
  runId?: string;
  model?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

interface AgentEndContext {
  runId?: string;
}

interface CreatedAction {
  actionId: string;
  status?: string;
}

function registerGovernanceGate(api: OpenClawPluginApi, config: PluginConfig): void {
  api.on('before_tool_call', async (event, ctx) =>
    handleBeforeToolCall(
      event as ToolCallEvent,
      config,
      agentWorkspace(api, (ctx as ToolCallContext | undefined)?.agentId),
    )
  );
}

/** The workspace configured for an agent, on hosts that can answer. */
function agentWorkspace(api: OpenClawPluginApi, agentId: string | undefined): string | undefined {
  try {
    const { config, runtime } = api as unknown as {
      config?: unknown;
      runtime?: { agent?: { resolveAgentWorkspaceDir?: (config: unknown, agentId: string) => unknown } };
    };
    const dir = runtime?.agent?.resolveAgentWorkspaceDir?.(config, agentId || 'main');
    return typeof dir === 'string' ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remember which folder a run works in. OpenClaw tells conversation hooks, not
 * `before_tool_call`, and a relative path means nothing without it. The prompt
 * in the event is not read.
 */
function registerWorkspaceTracking(api: OpenClawPluginApi): void {
  api.on('llm_input', async (_event, ctx) => {
    const { runId, workspaceDir } = (ctx ?? {}) as AgentRunContext;
    if (runId && workspaceDir) getTokenTurn(runId).workspaceDir = workspaceDir;
  });
}

/** The folders a relative path of this call may start from, best known first. */
function relativeBases(event: ToolCallEvent, configured: string | undefined): string[] {
  const known = event.runId ? tokenTurnByRun.get(event.runId)?.workspaceDir : undefined;
  if (known && isAbsolute(known)) return [known];
  const candidates = [event.workspace, configured, process.cwd()];
  return [...new Set(candidates.filter((dir): dir is string => typeof dir === 'string' && isAbsolute(dir)))];
}

function registerTokenAttribution(api: OpenClawPluginApi, config: PluginConfig): void {
  api.on('llm_output', async (event, _ctx) =>
    handleLlmOutput(event as LlmOutputEvent, config)
  );
}

function registerRunCleanup(api: OpenClawPluginApi, config: PluginConfig): void {
  api.on('agent_end', async (_event, ctx) =>
    handleAgentEnd(ctx as AgentEndContext | undefined, config)
  );
}

function registerOutcomeRecorder(api: OpenClawPluginApi, config: PluginConfig): void {
  api.on('after_tool_call', async (event, _ctx) =>
    handleAfterToolCall(event as ToolCallEvent, config)
  );
}

/**
 * Enforcement-liveness probe on `session_start` (v8.2; per-seam since
 * drizzle/0072). Proves the `before_tool_call` veto above actually HOLDS a
 * synthetic action, and files the verdict under `runtime: openclaw` so this
 * seam is scored on its own instead of inheriting another runtime's green.
 *
 * Fire-and-forget, like maybeAutoPair: session start is never delayed or
 * failed by it. Self-throttled to once per 12h.
 *
 * It drives handleBeforeToolCall — the REAL handler, not a copy — under a
 * synthetic identity. `smoke-` prefixed agents are excluded from every
 * aggregate, and the identity swap is orthogonal to the enforcement mechanics
 * being probed, so it costs no seam fidelity while keeping the probe's guard
 * rows out of the operator's real numbers.
 */
function registerLivenessProbe(api: OpenClawPluginApi, config: PluginConfig): void {
  api.on('session_start', async (_event, _ctx) => {
    if (!config.dashclawUrl || !config.dashclawApiKey) return;
    if (!shouldProbeNow()) return;
    const probeConfig: PluginConfig = { ...config, agentId: PROBE_AGENT_ID };
    void runLivenessProbe({
      dashclawUrl: config.dashclawUrl,
      dashclawApiKey: config.dashclawApiKey,
      driveSeam: (event) => handleBeforeToolCall(event as ToolCallEvent, probeConfig),
    }).catch((err) => {
      console.warn(
        `[dashclaw-governance] liveness probe failed: ${errorMessage(err) || 'unknown'}`
      );
    });
  });
}

/**
 * OpenClaw may run the tool when a hook throws, so nothing may escape from
 * here: a call this code could not finish checking is a blocked call.
 */
async function handleBeforeToolCall(
  event: ToolCallEvent,
  config: PluginConfig,
  configuredWorkspace?: string,
): Promise<HookResult> {
  try {
    return await checkToolCall(event, config, configuredWorkspace);
  } catch (err) {
    return {
      block: true,
      blockReason: `DashClaw could not check this tool call, so it was blocked (${errorMessage(err) || 'unknown error'}).`,
    };
  }
}

async function checkToolCall(
  event: ToolCallEvent,
  config: PluginConfig,
  configuredWorkspace?: string,
): Promise<HookResult> {
  const { toolName, toolCallId, runId } = event;
  const key = callKey(toolName, toolCallId, runId);
  if (!toolCallId && pendingActions.has(key)) {
    return {
      block: true,
      blockReason:
        'OpenClaw did not provide a stable tool call ID and another matching call is still open. ' +
        'Execution was interrupted because its outcome could not be correlated safely.',
    };
  }
  const classification = classifyToolCall(event, config, relativeBases(event, configuredWorkspace));
  if (classification.refusal) return { block: true, blockReason: classification.refusal };

  const client = getBeforeClient(config);
  if ('result' in client) return client.result;

  // Fire-and-forget: answers a pending operator pairing request once per
  // gateway process. Never blocks or fails the tool call.
  void maybeAutoPair(client.value, config);

  await maybeStartSession(event, client.value, config);

  const ask = askFor(classification, config);
  const decision = await guardClassifiedAction(client.value, classification, config, ask);
  if ('result' in decision) return decision.result;

  const ctx: OpenActionContext = {
    client: client.value,
    classification,
    decision: decision.value,
    toolName,
    key,
    runId,
    config,
    ask,
  };
  const block = blockResultForDecision(decision.value, toolName);
  if (block) {
    // The guard writes the blocked row by itself. It says so when it could not.
    if (decision.value.recorded === false) await createGovernanceAction(ctx);
    return block;
  }

  return openActionRecord(ctx);
}

function getBeforeClient(
  config: PluginConfig,
): { value: DashClaw } | { result: HookResult } {
  try {
    return { value: getClient(config) };
  } catch (err) {
    const msg = errorMessage(err) || 'unknown error';
    if (config.failClosed) {
      return { result: { block: true, blockReason: `DashClaw config error: ${msg}` } };
    }
    console.warn(`[dashclaw-governance] config error (fail-open): ${msg}`);
    return { result: undefined };
  }
}

async function maybeStartSession(
  event: ToolCallEvent,
  client: DashClaw,
  config: PluginConfig,
): Promise<void> {
  if (!event.runId) return;
  const runState = getTokenTurn(event.runId);
  if (runState.sessionStarted) return;

  runState.sessionStarted = true; // guard before await — once per run
  const workspace = typeof event.workspace === 'string' ? event.workspace : undefined;
  const branch = typeof event.branch === 'string' ? event.branch : null;
  try {
    const res = await client.createSession(config.agentId, workspace, branch);
    const sessionId =
      (res as { session?: { id?: string }; id?: string }).session?.id ??
      (res as { id?: string }).id;
    if (sessionId) runState.sessionId = sessionId;
  } catch (err) {
    console.warn(
      `[dashclaw-governance] createSession failed: ${errorMessage(err) || 'unknown'}`
    );
  }
}

/**
 * One request for a decision. The key makes a resent request return the first
 * row. It is random, not derived from the call: two identical commands are two
 * actions, and a model may repeat a tool call id.
 */
interface Ask {
  id: string;
  idempotencyKey: string;
  expiresAt: number;
}

/** Asks an operator had not answered when the wait ended, so that a retry of
 *  the same call continues the open request instead of prompting again. */
const unansweredAsks = new Map<string, Ask>();
// The window the SDK declares for an approval (approval_wait_seconds).
const APPROVAL_OPEN_MS = 300_000;

function askFor(classification: ActionClassification, config: PluginConfig): Ask {
  const now = Date.now();
  for (const [id, ask] of unansweredAsks) {
    if (ask.expiresAt <= now) unansweredAsks.delete(id);
  }
  const { actionType, declaredGoal, act, writePaths } = classification;
  const id = createHash('sha256')
    .update(JSON.stringify([config.dashclawUrl, config.agentId, actionType, declaredGoal, act, writePaths]))
    .digest('hex');
  const open = unansweredAsks.get(id);
  unansweredAsks.delete(id);
  return open ?? { id, idempotencyKey: randomBytes(32).toString('hex'), expiresAt: now + APPROVAL_OPEN_MS };
}

/** The fields a path rule is matched on. */
function pathFields(paths: string[] | undefined): { target?: string; write_paths?: string[] } {
  const target = paths?.find((path) => path.length <= MAX_TARGET_CHARS);
  return { ...(target ? { target } : {}), ...(paths ? { write_paths: paths } : {}) };
}

const VERDICT_WEIGHT: Record<string, number> = { allow: 0, warn: 1, require_approval: 3, block: 4 };

/**
 * The names to send with the recorded guard call when there are more than one
 * call can carry. Cutting the list would let a protected file ride behind a
 * hundred others, so every batch is asked about first (evaluate only, nothing
 * recorded) and the one with the strictest answer goes into the real call.
 * Null when a batch got no verdict.
 */
async function decidingPaths(
  context: Record<string, unknown>,
  paths: string[],
  config: PluginConfig,
): Promise<string[] | null> {
  const batches: string[][] = [];
  for (let i = 0; i < paths.length; i += MAX_WRITE_PATHS) batches.push(paths.slice(i, i + MAX_WRITE_PATHS));
  const weights: Array<number | undefined> = [];
  for (let i = 0; i < batches.length; i += BATCHES_AT_ONCE) {
    weights.push(...await Promise.all(batches.slice(i, i + BATCHES_AT_ONCE).map((batch) => weigh({ ...context, ...pathFields(batch) }, config))));
  }
  const known = weights.filter((weight): weight is number => weight !== undefined);
  return known.length < batches.length ? null : batches[known.indexOf(Math.max(...known))]!;
}

/** Ask for a verdict without recording anything. Undefined when there is none. */
async function weigh(context: Record<string, unknown>, config: PluginConfig): Promise<number | undefined> {
  try {
    const response = await fetch(`${config.dashclawUrl}/api/guard?record=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': config.dashclawApiKey },
      body: JSON.stringify({ ...context, agent_id: config.agentId }),
      signal: AbortSignal.timeout(EXECUTION_CLAIM_TIMEOUT_MS),
    });
    const answer = await response.json() as { decision?: unknown } | null;
    const { decision } = answer ?? {};
    const verdict = typeof decision === 'string' ? decision : (decision as { decision?: unknown } | undefined)?.decision;
    return typeof verdict === 'string' && Object.prototype.hasOwnProperty.call(VERDICT_WEIGHT, verdict) ? VERDICT_WEIGHT[verdict] : undefined;
  } catch {
    return undefined;
  }
}

async function guardClassifiedAction(
  client: DashClaw,
  classification: ActionClassification,
  config: PluginConfig,
  ask: Ask,
): Promise<{ value: ClaimAwareGuardDecision } | { result: HookResult }> {
  const context = {
    action_type: classification.actionType,
    risk_score: classification.riskScore,
    declared_goal: classification.declaredGoal,
    reversible: classification.reversible,
    systems_touched: classification.systemsTouched,
    client_capabilities: ['execution_claims'],
    ...(classification.act ? { act: classification.act } : {}),
    ...(classification.unresolved
      ? { intel: { bash: { validations: [{ check: 'write_paths', result: 'warn', reason: classification.unresolved }] } } }
      : {}),
  };
  let paths = classification.writePaths;
  if (paths && paths.length > MAX_WRITE_PATHS) {
    const deciding = await decidingPaths(context, paths, config);
    if (!deciding) {
      return {
        result: {
          block: true,
          blockReason: 'DashClaw gave no verdict on some of the files this call changes, so it was blocked. Try again, or split it into smaller steps.',
        },
      };
    }
    paths = deciding;
  }
  try {
    const raw = await client.guard({
      ...context,
      ...pathFields(paths),
      idempotency_key: ask.idempotencyKey,
    }, { record: true });
    const validated = validateGuardDecision(raw, config.requireExecutionClaims);
    if ('reason' in validated) {
      return {
        result: {
          block: true,
          blockReason: validated.reason,
        },
      };
    }
    return { value: validated.value };
  } catch (err) {
    const msg = errorMessage(err) || 'unknown error';
    if ([400, 413, 422].includes((err as { status?: number } | null)?.status ?? 0)) {
      // An answer, not an outage: the server would not read the request.
      return { result: { block: true, blockReason: `DashClaw refused to check this call (${msg}).` } };
    }
    if (config.failClosed) {
      return {
        result: {
          block: true,
          blockReason: `DashClaw unreachable — fail-closed policy (${msg})`,
        },
      };
    }
    console.warn(`[dashclaw-governance] guard call failed (fail-open): ${msg}`);
    return { result: undefined };
  }
}

type ClaimAwareGuardDecision = GuardDecision & {
  execution_claim_required?: boolean;
  claim_protocol?: number;
};

const GUARD_DECISIONS = new Set(['allow', 'block', 'warn', 'require_approval']);
const EXECUTION_CLAIM_TIMEOUT_MS = 30_000;

function validateGuardDecision(value: unknown, requireExecutionClaims: boolean):
  | { value: ClaimAwareGuardDecision }
  | { reason: string } {
  if (!value || typeof value !== 'object') {
    return { reason: 'DashClaw returned a malformed guard response; tool execution was interrupted.' };
  }
  const response = value as Record<string, unknown>;
  if (typeof response.decision !== 'string' || !GUARD_DECISIONS.has(response.decision)) {
    return { reason: 'DashClaw returned a malformed or unknown guard decision; tool execution was interrupted.' };
  }
  if (response.decision === 'block') {
    return { value: value as ClaimAwareGuardDecision };
  }
  const advertised = 'execution_claim_required' in response || 'claim_protocol' in response;
  const validClaims = response.execution_claim_required === true && response.claim_protocol === 1;
  if ((requireExecutionClaims || advertised) && !validClaims) {
    return {
      reason:
        'DashClaw server upgrade required: execution-claim protocol 1 was not advertised, so this tool call cannot run safely.',
    };
  }
  return { value: value as ClaimAwareGuardDecision };
}

function blockResultForDecision(
  decision: GuardDecision,
  toolName: string,
): HookBlockResult | undefined {
  if (decision.decision === 'block') {
    return {
      block: true,
      blockReason: decision.reason || 'Blocked by DashClaw policy',
    };
  }
  if (decision.decision === 'warn') {
    console.warn(
      `[dashclaw-governance] WARN ${toolName}: ${decision.reason || 'flagged by policy'}`
    );
  }
  return undefined;
}

interface OpenActionContext {
  client: DashClaw;
  classification: ActionClassification;
  decision: ClaimAwareGuardDecision;
  toolName: string;
  key: string;
  runId?: string;
  config: PluginConfig;
  ask: Ask;
}

async function openActionRecord(ctx: OpenActionContext): Promise<HookResult> {
  const created = await createGovernanceAction(ctx);
  if ('result' in created) return created.result;

  const approval = await waitForRequiredApproval(ctx, created.value);
  if (approval) return approval;
  if (ctx.decision.execution_claim_required === true && ctx.decision.claim_protocol === 1) {
    const claim = await claimExecution(ctx, created.value.actionId);
    if (claim) return claim;
  }
  rememberPendingAction(ctx.key, created.value.actionId, ctx.runId);
  return;
}

async function createGovernanceAction(
  ctx: OpenActionContext,
): Promise<{ value: CreatedAction } | { result: HookResult }> {
  if (ctx.decision.recorded === true && ctx.decision.action_id) {
    return { value: { actionId: ctx.decision.action_id } };
  }
  // A server that did not write the row in the guard call.
  const { actionType, declaredGoal, riskScore, reversible, systemsTouched } =
    ctx.classification;
  try {
    const created = await ctx.client.createAction({
      action_type: actionType,
      declared_goal: declaredGoal,
      risk_score: riskScore,
      reversible,
      systems_touched: systemsTouched,
      client_capabilities: ['execution_claims'],
      idempotency_key: ctx.ask.idempotencyKey,
      ...(ctx.classification.act ? { act: ctx.classification.act } : {}),
      metadata: { openclaw_tool_name: ctx.toolName },
    });
    const ids = [created.action_id, created.action?.action_id, created.action?.id]
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length === 0 || new Set(ids).size !== 1) {
      return {
        result: {
          block: true,
          blockReason: 'DashClaw action response did not contain one exact action ID; tool execution was interrupted.',
        },
      };
    }
    return { value: { actionId: ids[0], status: created.action?.status } };
  } catch (err) {
    const msg = errorMessage(err) || 'unknown';
    console.warn(`[dashclaw-governance] createAction failed: ${msg}`);
    if (ctx.config.failClosed) {
      return {
        result: {
          block: true,
          blockReason: `DashClaw action record could not be opened — fail-closed policy (${msg})`,
        },
      };
    }
    return { result: undefined };
  }
}

async function claimExecution(
  ctx: OpenActionContext,
  actionId: string,
): Promise<HookBlockResult | undefined> {
  const attemptId = randomUUID();
  const body = {
    claim_execution: true,
    attempt_id: attemptId,
    agent_id: ctx.config.agentId,
    ...(ctx.classification.act ? { act: ctx.classification.act } : {}),
  };
  let response: Response;
  let payload: unknown;
  const controller = new AbortController();
  const timeoutError = new Error(
    `execution claim timed out after ${EXECUTION_CLAIM_TIMEOUT_MS}ms`
  );
  const timer = setTimeout(
    () => controller.abort(timeoutError),
    EXECUTION_CLAIM_TIMEOUT_MS
  );
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(controller.signal.reason instanceof Error ? controller.signal.reason : timeoutError),
      { once: true }
    );
  });
  try {
    response = await Promise.race([
      fetch(
        `${ctx.config.dashclawUrl}/api/actions/${encodeURIComponent(actionId)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': ctx.config.dashclawApiKey,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      ),
      aborted,
    ]);
    if (!response.ok) {
      return {
        block: true,
        blockReason: `DashClaw execution claim failed (HTTP ${response.status}); reconcile action ${actionId} before retrying.`,
      };
    }
    payload = await Promise.race([response.json(), aborted]);
  } catch (err) {
    return {
      block: true,
      blockReason:
        `DashClaw execution claim failed (${errorMessage(err) || 'response lost'}); ` +
        `reconcile action ${actionId} before retrying.`,
    };
  } finally {
    clearTimeout(timer);
  }
  const claimed = payload as Record<string, unknown> | null;
  if (!claimed
      || claimed.claimed !== true
      || claimed.action_id !== actionId
      || claimed.attempt_id !== attemptId) {
    return {
      block: true,
      blockReason:
        `DashClaw execution claim returned a malformed acknowledgement; ` +
        `reconcile action ${actionId} before retrying.`,
    };
  }
  return undefined;
}

async function waitForRequiredApproval(
  ctx: OpenActionContext,
  created: CreatedAction,
): Promise<HookBlockResult | undefined> {
  const needsApproval =
    ctx.decision.decision === 'require_approval' ||
    created.status === 'pending_approval';
  if (!needsApproval) return undefined;

  const timeout = ctx.config.approvalWaitMs;
  try {
    const { action } = await ctx.client.waitForApproval(created.actionId, {
      timeout,
      interval: approvalPollInterval(timeout),
    });
    if (isApproved(action)) return undefined;
    return { block: true, blockReason: denialBlockReason(action) };
  } catch (err) {
    if (isApprovalTimeout(err)) {
      // The server keeps the approval open past this bounded wait
      // (approval_wait_seconds = 300): the operator can still approve, and a
      // retry of the same call goes on with this request, not a second one.
      unansweredAsks.set(ctx.ask.id, ctx.ask);
      return {
        block: true,
        blockReason:
          `Approval not received within ${Math.round(timeout / 1000)}s — ` +
          `action ${created.actionId} is still awaiting the operator. ` +
          `Approve it at ${ctx.config.dashclawUrl}/approvals, then retry this tool call.`,
      };
    }
    if (isApprovalDenial(err)) {
      // The SDK's error text is not used: SDK versions before 5.40.4 build it
      // from `error_message`. Re-read the record and take the note from there.
      if (err.decision === 'expired') {
        return { block: true, blockReason: 'Approval expired before a decision was made' };
      }
      const action = await fetchResolvedAction(ctx, created.actionId);
      return { block: true, blockReason: denialBlockReason(action) };
    }
    return {
      block: true,
      blockReason: `Approval denied or wait failed: ${errorMessage(err) || 'denied'}`,
    };
  }
}

const HITL_DENY_MARKER = '[HITL Decision: DENY by ';
const HITL_DENY_NOTE_PREFIX = '\nReason: ';
const DENY_NOTE_FETCH_MS = 5000;

/**
 * The note an approver typed when denying, or ''.
 *
 * Read ONLY from the marker the approvals route appends to `reasoning`: that
 * column is not writable through PATCH /api/actions/:id, while `error_message`
 * is writable by any org key, so relaying it as the block reason would let
 * another agent speak to this one with the operator's voice. The LAST marker
 * is the server's; one the action's creator wrote earlier loses to it.
 */
function operatorDenyNote(action: ActionRecord | undefined): string {
  const reasoning = action?.reasoning;
  if (typeof reasoning !== 'string') return '';
  // approval_expires_at is stamped by the server only on a row created
  // pending_approval. A row created already failed never met an approver, so a
  // marker in it was written by whoever created it.
  if (action?.approval_expires_at == null) return '';
  const at = reasoning.lastIndexOf(HITL_DENY_MARKER);
  if (at < 0) return '';
  const close = reasoning.indexOf(']', at);
  if (close < 0 || !reasoning.startsWith(HITL_DENY_NOTE_PREFIX, close + 1)) return '';
  const note = reasoning
    .slice(close + 1 + HITL_DENY_NOTE_PREFIX.length)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .trim();
  // Cut by code point: a UTF-16 slice can end on half of a surrogate pair.
  return Array.from(note).slice(0, 500).join('');
}

function denialBlockReason(action: ActionRecord | undefined): string {
  if (action?.status === 'expired') return 'Approval expired before a decision was made';
  const note = operatorDenyNote(action);
  return note ? `Denied by operator: ${note}` : 'Action denied by operator';
}

function isApprovalDenial(err: unknown): err is { name: string; decision?: unknown } {
  return typeof err === 'object' && err !== null
    && (err as { name?: unknown }).name === 'ApprovalDeniedError';
}

/** Re-read a resolved action, bounded so a slow server cannot outlast the tool-call watchdog. */
async function fetchResolvedAction(
  ctx: OpenActionContext,
  actionId: string,
): Promise<ActionRecord | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetched = ctx.client.getAction(actionId).catch(() => undefined);
    const bound = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DENY_NOTE_FETCH_MS);
    });
    return (await Promise.race([fetched, bound]))?.action;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Sample the approval at least ~4 times inside the window; keep the SDK's 5s ceiling. */
function approvalPollInterval(timeoutMs: number): number {
  return Math.min(5000, Math.max(50, Math.floor(timeoutMs / 4)));
}

/** Matches the SDK's approval-timeout error (a plain Error, distinct from denial). */
function isApprovalTimeout(err: unknown): boolean {
  return errorMessage(err).startsWith('Timed out waiting for approval');
}

function rememberPendingAction(
  key: string,
  actionId: string | undefined,
  runId: string | undefined,
): void {
  if (!actionId) return;
  pendingActions.set(key, actionId);
  if (runId) getTokenTurn(runId).turnActionIds.push(actionId);
}

async function handleLlmOutput(
  event: LlmOutputEvent,
  config: PluginConfig,
): Promise<void> {
  const { runId, model, usage } = event;
  if (!runId) return;

  const client = getClientForLlmOutput(config);
  if (!client) return;

  const state = getTokenTurn(runId);
  if (state.pendingUsage) {
    await distributePendingTokens(client, state);
  }

  const pendingUsage = tokenUsageFromEvent({
    usage,
    model,
    config,
    state,
    runId,
  });
  if (pendingUsage) state.pendingUsage = pendingUsage;
}

function getClientForLlmOutput(config: PluginConfig): DashClaw | undefined {
  try {
    return getClient(config);
  } catch (err) {
    console.warn(
      `[dashclaw-governance] llm_output dropped — client unavailable: ${errorMessage(err) || 'unknown'}`
    );
    return undefined;
  }
}

interface TokenUsageContext {
  usage: LlmOutputEvent['usage'];
  model?: string;
  config: PluginConfig;
  state: TokenTurnState;
  runId: string;
}

function tokenUsageFromEvent(ctx: TokenUsageContext): TokenTurnState['pendingUsage'] {
  const { usage, model, config, state, runId } = ctx;
  if (!usage) return undefined;
  const cacheReadEffective = Math.round((usage.cacheRead ?? 0) * 0.1);
  const tokens_in = (usage.input ?? 0) + (usage.cacheWrite ?? 0) + cacheReadEffective;
  const tokens_out = usage.output ?? 0;
  if (tokens_in <= 0 && tokens_out <= 0) return undefined;

  const resolvedModel = model && model.length > 0 ? model : config.defaultModel;
  warnOnceForMissingModel(resolvedModel, state, runId);
  return { tokens_in, tokens_out, model: resolvedModel };
}

function warnOnceForMissingModel(
  model: string,
  state: TokenTurnState,
  runId: string,
): void {
  if (model || state.warnedMissingModel) return;
  console.warn(
    `[dashclaw-governance] llm_output has no model for run ${runId} — ` +
      `tokens will land on action records but cost_estimate will stay $0. ` +
      `Set config.defaultModel or DASHCLAW_DEFAULT_MODEL to price these turns.`
  );
  state.warnedMissingModel = true;
}

async function handleAgentEnd(
  ctx: AgentEndContext | undefined,
  config: PluginConfig,
): Promise<void> {
  const runId = ctx?.runId;
  if (!runId) return;
  const state = tokenTurnByRun.get(runId);
  if (!state) return;

  const client = getClientForAgentEnd(config, state);
  if (client && state.pendingUsage && state.turnActionIds.length > 0) {
    await distributePendingTokens(client, state);
  }
  // Codex turns whose `llm_output` fired without usage stash their action_ids
  // to fold into the NEXT usage-bearing turn (the only in-process recovery
  // signal — the Codex app-server emits no late/secondary usage event). When a
  // run ends on such a turn, no later signal ever arrives and those actions
  // stay unattributed (their tokens are genuinely unrecoverable). That's the
  // existing behavior; we just refuse to drop them silently. (background path
  // → console.warn with context, never a bare drop.)
  if (state.turnActionIds.length > 0) {
    console.warn(
      `[dashclaw-governance] agent_end for run ${runId}: ${state.turnActionIds.length} ` +
        `action(s) end the run unattributed — their codex turn(s) reported no token ` +
        `usage and no later usage-bearing turn followed. tokens_in/out stay unrecorded.`
    );
  }
  if (client && state.sessionId) {
    await closeSession(client, state.sessionId);
  }
  tokenTurnByRun.delete(runId);
}

function getClientForAgentEnd(
  config: PluginConfig,
  state: TokenTurnState,
): DashClaw | null {
  try {
    return getClient(config);
  } catch (err) {
    const lost = state.turnActionIds.length;
    if ((state.pendingUsage && lost > 0) || state.sessionId) {
      console.warn(
        `[dashclaw-governance] agent_end cleanup dropped (client unavailable): ${lost} token action(s), session ${state.sessionId ?? 'none'}: ${errorMessage(err) || 'unknown'}`
      );
    }
    return null;
  }
}

async function closeSession(client: DashClaw, sessionId: string): Promise<void> {
  try {
    await client.updateSession(sessionId, { status: 'completed' });
  } catch (err) {
    console.warn(
      `[dashclaw-governance] updateSession(end) failed for ${sessionId}: ${errorMessage(err) || 'unknown'}`
    );
  }
}

async function handleAfterToolCall(
  event: ToolCallEvent,
  config: PluginConfig,
): Promise<void> {
  const { toolName, toolCallId, runId } = event;
  const key = callKey(toolName, toolCallId, runId);

  await handleGenericAfterToolCall(key, event.error, config);
}

function getClientForOutcome(config: PluginConfig): DashClaw | undefined {
  try {
    return getClient(config);
  } catch {
    return undefined;
  }
}

async function handleGenericAfterToolCall(
  key: string,
  error: string | undefined,
  config: PluginConfig,
): Promise<void> {
  const actionId = pendingActions.get(key);
  if (!actionId) return;
  pendingActions.delete(key);

  const client = getClientForOutcome(config);
  if (!client) return;

  try {
    await client.updateOutcome(actionId, {
      status: error ? 'failed' : 'completed',
      ...(error ? { error_message: maskCommand(error) } : {}),
    });
  } catch (err) {
    console.warn(
      `[dashclaw-governance] updateOutcome failed: ${errorMessage(err) || 'unknown'}`
    );
  }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

const pluginEntry: ReturnType<typeof definePluginEntry> = definePluginEntry({
  id: 'dashclaw-governance',
  name: 'DashClaw Governance',
  description:
    'Policy enforcement, human-in-the-loop approval, and decision recording for every OpenClaw tool call. Powered by DashClaw.',

  register(api: OpenClawPluginApi): void {
    const config = resolveConfig(api.pluginConfig);

    registerGovernanceGate(api, config);

    registerWorkspaceTracking(api);
    registerTokenAttribution(api, config);
    registerRunCleanup(api, config);

    registerOutcomeRecorder(api, config);
    registerLivenessProbe(api, config);
  },
});

export default pluginEntry;
