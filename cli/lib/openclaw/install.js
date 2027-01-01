// cli/lib/openclaw/install.js

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { replaceManagedBlock, AGENTS_MANAGED_START, AGENTS_MANAGED_END } from '../codex/install.js';
import { preflight } from '../claude/install.js';
import { winSafeSpawnArgs } from '../up/run.js';

/**
 * Upsert KEY=value in .env content. Replaces an existing assignment in place so
 * the file never grows a second definition of the same key (the last one would
 * silently win). A commented-out line is not an assignment and is left alone.
 */
export function upsertEnvVar(source, key, value) {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  if (pattern.test(source)) {
    return ensureTrailingNewline(source.replace(pattern, () => line));
  }
  const base = source.length === 0 || source.endsWith('\n') ? source : `${source}\n`;
  return ensureTrailingNewline(base + line);
}

/**
 * The protocol text for an OpenClaw agent. It describes what is actually true:
 * the plugin intercepts every tool call, so the agent calls nothing itself.
 * The codex block told agents to call an MCP server that OpenClaw never had.
 */
export function buildAgentsMdBlock({ baseUrl, agentId }) {
  return `${AGENTS_MANAGED_START}
## DashClaw Governance Protocol

You are governed by DashClaw through the \`dashclaw-governance\` OpenClaw
plugin. Governance is automatic: the plugin intercepts every tool call.
You call no DashClaw tools yourself — there is no \`dashclaw\` MCP server
in this runtime.

### What happens on every tool call

1. **Guard** — the tool, a risk score, and a parameter summary go to
   \`/api/guard\`. Policies return \`allow\`, \`warn\`, \`block\`, or
   \`require_approval\`.
2. **Record** — a governance record is opened for the action.
3. **Wait** — on \`require_approval\` the call blocks until a human approves
   from the DashClaw dashboard, CLI, or phone.
4. **Outcome** — success or failure is recorded afterward.

An Agent Session opens on your first tool call and closes at run end.
Session start, guard, and recording are therefore already satisfied. Do
not attempt them manually, and never treat their absence as a blocker.

### What you are still responsible for

- **A block is final.** If a call comes back blocked, stop and report the
  reason. Do not retry it via another tool, another path, or a shell
  equivalent.
- **Judge risk before acting.** Treat as risky: shell commands that write
  or delete, file edits outside the project root, network requests,
  package installs, deploys, and any external API new to this session.
- **State your intent** on anything irreversible or outward-facing, so the
  audit trail records why, not just what.

### If governance is unreachable

\`failClosed\` is on, so the plugin blocks the call itself. That is correct
behaviour: report it and wait. Never route around a governance failure by
disabling the plugin or choosing an unguarded path.

### This instance

DashClaw: ${baseUrl}
Your agent id is \`${agentId}\`, set in the plugin config — not something you
set per run.

${AGENTS_MANAGED_END}`;
}

/**
 * Was this block written by \`dashclaw install codex\`? Requires BOTH signals so
 * prose that merely mentions codex is never rewritten. Only a block that names
 * the MCP session call AND the codex installer is treated as the wrong one.
 */
export function isCodexAuthoredBlock(source) {
  if (typeof source !== 'string') return false;
  return source.includes('dashclaw_session_start') && source.includes('install codex');
}

export const PLUGIN_ENTRY_KEY = 'dashclaw-governance';

// Time openclaw allows the plugin's tool hook (its maximum). See the patch in
// installOpenclaw for why this has to be set at all.
export const HOOK_TIMEOUT_MS = 600_000;

/**
 * The object handed to `openclaw config patch`. Objects merge recursively and
 * null deletes a path, so omitting the key is not enough — we set it to null to
 * actively remove a previously stored plaintext key.
 *
 * plugins.allow is deliberately absent: it is an array, and config patch
 * REPLACES arrays, so patching it would drop every other enabled plugin.
 *
 * `openclaw plugins enable` owns the allowlist instead. Verified empirically
 * against openclaw 2026.7.1-2: with a NON-EMPTY plugins.allow that lacks the
 * id, `plugins enable` APPENDS the id to the array and exits 0 — it does not
 * refuse. It exits 1 ("Plugin not found") only when the plugin is not
 * installed, so it cannot exit 0 while leaving governance unenabled. The
 * post-install verify re-reads `plugins.entries.<id>.enabled` anyway, because
 * "reported success, nothing enforcing" is the one outcome that must never be
 * silent.
 */
export function buildPluginConfigPatch({
  agentId,
  baseUrl,
  apiKey = null,
  failClosed = true,
  writeConfig = false,
}) {
  return {
    plugins: {
      entries: {
        [PLUGIN_ENTRY_KEY]: {
          enabled: true,
          config: {
            agentId,
            dashclawUrl: baseUrl,
            failClosed,
            dashclawApiKey: writeConfig ? apiKey : null,
          },
        },
      },
    },
  };
}

function ensureTrailingNewline(s) {
  return s.endsWith('\n') ? s : `${s}\n`;
}

export function openclawBin(env = process.env, override = null) {
  if (override) return override;
  if (env.OPENCLAW_BIN) return env.OPENCLAW_BIN;
  return 'openclaw';
}

/**
 * openclaw prints a "Config warnings" banner to STDOUT — not stderr — ahead of
 * the value a `config file` / `config get` caller asked for (verified against
 * 2026.7.1-2; a single stale plugins.allow entry is enough to trigger it). So
 * the value is the LAST non-empty line, never the whole stream: trimming the
 * stream instead hands the caller a box-drawn banner as its "config path".
 *
 * SCALARS ONLY. `config get` on an object path (`config get plugins`) pretty-
 * prints JSON, whose last line is `}` — this would return that brace as the
 * value. Safe here because all three call sites read a scalar: `config file`,
 * `agents.defaults.workspace` (a path string), and
 * `plugins.entries.<id>.enabled` (a boolean). Reading an object path needs
 * jsonTail() below, not this.
 */
export function lastLine(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

/**
 * `openclaw config file` reports `~\.openclaw-x\openclaw.json` with a LITERAL
 * tilde. Node expands nothing, so joining that path writes into a directory
 * actually named "~" beside the cwd. Expand it before any fs call.
 */
export function expandHome(p, home = homedir()) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2));
  return p;
}

/** Strip one layer of surrounding quotes from a CLI-printed scalar. */
function unquote(s) {
  const t = String(s ?? '').trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * The JSON document at the tail of a stdout stream that may open with a banner.
 * The FIRST line that opens an object is the document's own opening brace — the
 * banner is box-drawing characters and contains none. Searching from the end
 * instead lands on a nested object inside the document.
 */
function jsonTail(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => l.trimStart().startsWith('{'));
  return start === -1 ? String(stdout ?? '') : lines.slice(start).join('\n');
}

/**
 * Anything that looks like an API key regardless of whose it is: two letters,
 * `_live_`/`_test_`, then at least eight key characters. `config validate` and
 * `plugins doctor` read openclaw.json, which under --write-config holds the
 * credential — and may hold a STALE one from an earlier install that this run
 * never saw, so matching only the key in hand is not enough.
 */
const CREDENTIAL_SHAPE = /\b[A-Za-z]{2}_(?:live|test)_[A-Za-z0-9_-]{8,}/g;

/**
 * Keep a secret out of anything we throw or print. The key never reaches argv
 * any more, but `config patch --stdin` can quote the payload it failed to parse
 * back at us, so EVERY message built from subprocess output goes through here —
 * the two plugin subcommands and the two verification subcommands included.
 *
 * The 6-character floor is deliberate: below it a "key" cannot be a credential,
 * and blanket-replacing a 1-2 character string would shred the diagnosis the
 * message exists to deliver.
 */
export function redactKey(text, key) {
  const s = String(text ?? '');
  const k = String(key ?? '');
  const withoutKnown = k.length >= 6 ? s.split(k).join('***') : s;
  return withoutKnown.replace(CREDENTIAL_SHAPE, '***');
}

/** true when `actual` is the same release as `wanted` or newer (prerelease ignored). */
export function isVersionAtLeast(actual, wanted) {
  const parts = (v) => String(v ?? '').trim().replace(/^v/, '').split('-')[0].split('.')
    .map((n) => (Number.isFinite(parseInt(n, 10)) ? parseInt(n, 10) : 0));
  const a = parts(actual);
  const b = parts(wanted);
  if (!/\d/.test(String(actual ?? ''))) return false;
  for (let i = 0; i < 3; i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/**
 * Run the openclaw CLI and collect its output.
 *
 * Spawned through winSafeSpawnArgs (cli/lib/up/run.js): on Windows `openclaw`
 * ships as openclaw.cmd/.ps1 with no .exe, and node refuses to spawn a .cmd
 * without a shell — execFile there died with `spawn openclaw ENOENT`, or
 * `spawn EINVAL` when handed an explicit .cmd via --openclaw-bin. That helper
 * joins into ONE shell string rather than pairing shell:true with an args
 * array, which is deprecated (DEP0190) and prints a warning mid-install.
 *
 * `input` is written to the child's stdin — the only way to hand
 * `config patch` its payload, since that subcommand takes no positional
 * argument, and the only way to keep an API key out of argv and the process
 * table.
 */
export function runOpenclaw(argv, { bin = 'openclaw', input = null, interactive = false, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const safe = winSafeSpawnArgs(bin, argv);
    let stdout = '';
    let stderr = '';
    let child;
    try {
      // `interactive` hands openclaw the person's terminal so it can ask its own
      // questions (it prompts only when stdin and stdout are both a TTY). stderr
      // stays piped, and echoed, so a failure can still be read.
      const stdio = interactive ? ['inherit', 'inherit', 'pipe'] : ['pipe', 'pipe', 'pipe'];
      child = spawnImpl(safe.cmd, safe.args, { windowsHide: true, stdio, ...safe.opts });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: String(err?.message || err) });
      return;
    }
    // setEncoding puts a StringDecoder on the stream, which holds an incomplete
    // UTF-8 sequence back until its remaining bytes arrive. Without it each
    // Buffer is stringified independently and a character straddling a 64KB
    // pipe boundary decodes to U+FFFD on both sides — proven at 375KB, and
    // `plugins list --json` measured 152,786 chars against the real CLI on
    // 2026-08-11, well past the first boundary. It survives today only because
    // that output happens to be pure ASCII. execFile had this for free; the
    // move to spawn lost it. The damage is SILENT: replacement characters are
    // legal JSON, so a corrupted listing still parses and the fields are just
    // wrong — installedPluginVersion would return null and the version skip
    // would quietly stop working, reintroducing the plugin downgrade it
    // prevents.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => {
      stderr += d;
      if (interactive) process.stderr.write(d);
    });
    // A spawn that never started still gets its stdin written to; swallow the
    // EPIPE so the real failure (the 'error' event) is what the caller sees.
    child.stdin?.on('error', () => {});
    child.on('error', (err) => resolve({ ok: false, stdout, stderr: stderr || String(err?.message || err) }));
    child.on('close', (code) => resolve({ ok: code === 0, stdout, stderr }));
    child.stdin?.end(input == null ? '' : String(input));
  });
}

export async function resolveConfigPath({ run }) {
  const res = await run(['config', 'file']);
  const value = lastLine(res.stdout);
  if (!res.ok || !value) {
    throw new Error(`openclaw config file failed: ${res.stderr.trim() || 'no output'}`);
  }
  return expandHome(value);
}

/**
 * The AGENTS.md target. Read from config, never from the cwd — resolving it
 * from the cwd is precisely how a Codex protocol landed in an OpenClaw
 * workspace and fail-closed the agent.
 */
export async function resolveWorkspace({ run, runtimeDefault = null }) {
  const res = await run(['config', 'get', 'agents.defaults.workspace']);
  const raw = lastLine(res.stdout);
  // 'null'/'undefined' are what `config get` prints for a configured-but-empty
  // workspace. Treating them as a path joins them against the cwd, which is
  // exactly the cwd-resolution this function exists to prevent.
  // A profile that was never onboarded has no authored workspace, and openclaw
  // says exactly that. It then runs in its documented default, which the caller
  // supplies, so that is where AGENTS.md belongs. Any other failure still throws.
  if (/valid but unset/i.test(res.stderr) && runtimeDefault) return runtimeDefault;
  if (!res.ok || !raw || raw === 'null' || raw === 'undefined' || raw === '""') {
    throw new Error(
      `openclaw config get agents.defaults.workspace failed: ${res.stderr.trim() || raw || 'no output'}. ` +
      'Set a workspace in openclaw.json or pass --workspace <path>.',
    );
  }
  let value = raw;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string') value = parsed;
  } catch { /* not JSON-quoted — use as-is */ }
  if (!value || value === 'null' || value === 'undefined') {
    throw new Error(
      'openclaw config get agents.defaults.workspace returned an empty workspace. ' +
      'Set a workspace in openclaw.json or pass --workspace <path>.',
    );
  }
  return expandHome(value);
}

/**
 * What `openclaw config get` prints in place of a secret-shaped config value —
 * so `config get ...dashclawApiKey` can never return the key itself.
 */
export const OPENCLAW_REDACTED = '__OPENCLAW_REDACTED__';

/**
 * The API key, in the precedence the guide documents: explicit argument (which
 * already carries --api-key / DASHCLAW_API_KEY / saved config), then the
 * profile's .env, then a plaintext `dashclawApiKey` left in openclaw.json.
 * `migrate` marks that last case: the key is rewritten to .env and deleted from
 * the config by the patch, so a plaintext key does not survive a re-install.
 *
 * That last link reads openclaw.json (strict JSON) DIRECTLY. Asking the CLI
 * would return the literal string `__OPENCLAW_REDACTED__`, which then gets
 * written to .env as the key and destroys a working install.
 */
export function resolveApiKey({ apiKey = null, envPath = null, configPath = null }) {
  if (apiKey) return { apiKey, source: 'argument', migrate: false };

  if (envPath && existsSync(envPath)) {
    const match = readFileSync(envPath, 'utf8').match(/^DASHCLAW_API_KEY=(.*)$/m);
    const fromEnvFile = match ? unquote(match[1]) : '';
    if (fromEnvFile && fromEnvFile !== OPENCLAW_REDACTED) {
      return { apiKey: fromEnvFile, source: envPath, migrate: false };
    }
  }

  if (configPath && existsSync(configPath)) {
    try {
      const stored = JSON.parse(readFileSync(configPath, 'utf8'))
        ?.plugins?.entries?.[PLUGIN_ENTRY_KEY]?.config?.dashclawApiKey;
      if (typeof stored === 'string' && stored && stored !== OPENCLAW_REDACTED) {
        return { apiKey: stored, source: 'openclaw.json', migrate: true };
      }
    } catch { /* unreadable or not JSON — this link of the chain simply misses */ }
  }

  return { apiKey: null, source: null, migrate: false };
}

const configAllowsPlugin = (config, id = PLUGIN_ENTRY_KEY) => {
  const plugins = config?.plugins ?? {};
  const listed = (list) => Array.isArray(list) && list.includes(id);
  return plugins.entries?.[id]?.enabled === true
    && plugins.enabled !== false
    && !listed(plugins.deny)
    && (!plugins.allow?.length || listed(plugins.allow));
};

/** openclaw.json as plain JSON. null when it is not, or when it pulls in other files or variables. */
function readPlainConfig(configPath) {
  try {
    const text = readFileSync(configPath, 'utf8');
    return /\$include|\$\{/.test(text) ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * What this installer needs to know about an ordinary profile, read from disk.
 * Every openclaw command takes seconds to start (far more on Windows), so the
 * three questions asked before the first write are answered here when the answer
 * is certain: the default binary, no OPENCLAW_* setting that moves the profile,
 * and a plain JSON config in the default place. null means: ask openclaw.
 *
 * `version` is null when the plugin is certainly absent and undefined when only
 * openclaw can tell (it can also load plugins from other folders).
 */
export function readProfile({ bin = 'openclaw', env = process.env, home = env.HOME || env.USERPROFILE || homedir() } = {}) {
  const moved = ['OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_PROFILE', 'OPENCLAW_NIX_MODE'];
  if (bin !== 'openclaw' || moved.some((name) => env[name])) return null;
  const configPath = join(home, '.openclaw', 'openclaw.json');
  const config = readPlainConfig(configPath);
  if (!config) return null;
  const workspace = config.agents?.defaults?.workspace;
  let version = null;
  const folder = join(home, '.openclaw', 'extensions', PLUGIN_ENTRY_KEY);
  if (existsSync(folder)) {
    version = readPlainConfig(join(folder, 'package.json'))?.version;
  } else if (config.plugins?.entries?.[PLUGIN_ENTRY_KEY] || config.plugins?.load || config.plugins?.installs) {
    version = undefined;
  }
  return { configPath, workspace: typeof workspace === 'string' && workspace ? workspace : null, version };
}

/** Version of the already-installed governance plugin, or null if absent. */
export async function installedPluginVersion({ run, id = PLUGIN_ENTRY_KEY }) {
  const res = await run(['plugins', 'list', '--json']);
  if (!res.ok) return null;
  try {
    const found = (JSON.parse(jsonTail(res.stdout))?.plugins || []).find((p) => p?.id === id);
    return typeof found?.version === 'string' ? found.version : null;
  } catch {
    return null;
  }
}

/**
 * openclaw 2026.9 `plugins doctor` exits 1 when it withholds a non-bundled
 * plugin's conversation hooks. Those hooks only attribute token cost and close
 * the agent session; the tool hook that holds actions is unaffected. True when
 * that is the ONLY thing the doctor reports.
 */
export function onlyConversationAccessNotes(output) {
  const lines = String(output ?? '').split(/\r?\n/).map((l) => l.trim());
  const start = lines.indexOf('Diagnostics:');
  if (start === -1) return false;
  const rest = lines.slice(start + 1);
  const end = rest.indexOf('');
  const items = (end === -1 ? rest : rest.slice(0, end)).filter(Boolean);
  return items.length > 0 && items.every((l) => l.startsWith(`- ${PLUGIN_ENTRY_KEY}:`) && l.includes('allowConversationAccess'));
}

/**
 * Download `spec` with npm and return the tarball's path (in a fresh temp dir).
 */
export async function packPlugin(spec, { spawnImpl = spawn } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dashclaw-openclaw-'));
  const packed = await runOpenclaw(['pack', spec, '--pack-destination', dir], { bin: 'npm', spawnImpl });
  const file = readdirSync(dir).find((name) => name.endsWith('.tgz'));
  if (!packed.ok || !file) throw new Error(`npm pack ${spec} failed: ${packed.stderr.trim() || 'no tarball'}`);
  return join(dir, file);
}

// openclaw's wording when it wants a person to approve something it cannot ask
// about, because it has no terminal.
const NEEDS_CONSENT = /rerun with --force|--accept-capabilities/i;

/**
 * Run an openclaw command that may ask the person to approve something. Those
 * approvals (`--force` for a non-ClawHub source, `--accept-capabilities`) are
 * reviews openclaw wants from a human, so this never passes the flags itself:
 * on a terminal openclaw asks its own question, otherwise the failure is
 * returned with `needsConsent` set.
 */
export async function runWithConsent({ run, argv, interactive }) {
  const result = await run(argv);
  if (result.ok || !NEEDS_CONSENT.test(`${result.stderr}\n${result.stdout}`)) return result;
  if (!interactive) return { ...result, needsConsent: true };
  return run(argv, { interactive: true });
}

/**
 * Install the plugin from npm. The `npm:` in front matters: since 2026.11 openclaw
 * looks a plain package name up in ClawHub only and never tries npm.
 *
 * Versions before 2026.4 do not know `npm:`, and some 2026.9 builds fail with "no
 * valid plugin manifest" for npm packages (its own @openclaw ones too). A tarball
 * installs from disk in both, so fall back to fetching the package with npm. The
 * plain name is never tried, because it could be somebody else's in ClawHub.
 */
export async function installPlugin({ run, spec, interactive = false, pack = packPlugin, logger = console }) {
  const attempt = (target) => runWithConsent({ run, argv: ['plugins', 'install', target], interactive });
  const result = await attempt(`npm:${spec}`);
  if (result.ok || !/unsupported npm spec|no valid plugin manifest/i.test(`${result.stderr}\n${result.stdout}`)) return result;
  logger.info(`openclaw could not install ${spec} from npm directly. Downloading it and installing the file.`);
  try {
    return await attempt(await pack(spec));
  } catch (err) {
    return { ...result, stderr: `${result.stderr}\n${err.message}` };
  }
}

/** What a person without a terminal here has to run to approve the plugin. */
export function manualPluginInstall(spec, bin = 'openclaw') {
  return [
    `openclaw wants a person to approve ${spec}, and there is no terminal here to ask in. Nothing was installed.`,
    'Either run `dashclaw install openclaw` in a terminal and answer openclaw\'s questions,',
    `or review the package (\`npm pack ${spec}\` downloads it without installing it),`,
    'then run this (the flags are your approval) and run this installer again:',
    `  ${bin} plugins install npm:${spec} --force --accept-capabilities`,
  ].join('\n');
}

/**
 * Write the governance block into a project's AGENTS.md — creating the file if absent,
 * preserving surrounding content, and replacing a pre-existing wrong block (one authored
 * for a different runtime) while leaving a backup.
 */
export function mergeAgentsMd({ agentsMdPath, baseUrl, agentId }) {
  const existed = existsSync(agentsMdPath);
  const source = existed ? readFileSync(agentsMdPath, 'utf8') : '';
  const migrated = isCodexAuthoredBlock(source);

  const backup = backupOnce(agentsMdPath);

  const next = replaceManagedBlock(source, buildAgentsMdBlock({ baseUrl, agentId }), {
    startMarker: AGENTS_MANAGED_START,
    endMarker: AGENTS_MANAGED_END,
  });
  writeFileSync(agentsMdPath, next);
  return { path: agentsMdPath, backup, migrated };
}

function backupOnce(path) {
  if (!existsSync(path)) return null;
  const bak = path + '.dashclaw-bak';
  if (existsSync(bak)) return bak;
  copyFileSync(path, bak);
  return bak;
}

/**
 * The same document with the plugin's stored `dashclawApiKey` removed, or null
 * when there is nothing to remove. `knownKey` is the fallback for a config
 * openclaw accepted but JSON.parse will not (it reads JSON5): the document
 * cannot be rewritten safely, but a value we already hold can still be cut out.
 */
export function scrubStoredKey(source, knownKey = null) {
  const text = String(source ?? '');
  try {
    const parsed = JSON.parse(text);
    const cfg = parsed?.plugins?.entries?.[PLUGIN_ENTRY_KEY]?.config;
    if (!cfg || typeof cfg.dashclawApiKey !== 'string' || !cfg.dashclawApiKey) return null;
    cfg.dashclawApiKey = null;
    return `${JSON.stringify(parsed, null, 2)}\n`;
  } catch {
    if (knownKey && knownKey.length >= 6 && text.includes(knownKey)) {
      return text.split(knownKey).join('');
    }
    return null;
  }
}

/**
 * Back up openclaw.json — but never WITH a live credential inside it.
 *
 * A byte-for-byte copy of a config holding a plaintext `dashclawApiKey` just
 * moves the secret to a second file on the same disk, which defeats the stated
 * point of the migration ("so `openclaw secrets audit` comes back clean") while
 * the success line points the operator at it. The pre-existing case matters
 * too: backupOnce keeps the FIRST backup, so a `.dashclaw-bak` left by an
 * earlier --write-config run is scrubbed here as well.
 *
 * The backup stays a usable restore point — only that one field is emptied, and
 * by the time it is written the key is already in .env.
 */
function backupConfigOnce(configPath, knownKey = null) {
  const bak = backupOnce(configPath);
  if (!bak) return null;
  const scrubbed = scrubStoredKey(readFileSync(bak, 'utf8'), knownKey);
  if (scrubbed !== null) writeFileSync(bak, scrubbed);
  return bak;
}

export const OPENCLAW_PLUGIN_SPEC = '@dashclaw/openclaw-plugin';
// The oldest plugin this installer accepts when one is already there. A new
// install takes npm's newest, as every guide does, so a fix in the plugin reaches
// new users without a CLI release, and this never names a version npm lacks.
export const OPENCLAW_PLUGIN_VERSION = '1.6.8';

/**
 * `dashclaw install openclaw` orchestrator.
 *
 * NOTHING is written until preflight passes. Subprocesses run before it only
 * when they must: with no key supplied, the documented precedence chain has to
 * read the profile's .env and openclaw.json to find one, and both of those
 * lookups are read-only.
 */
export async function installOpenclaw({
  baseUrl,
  apiKey,
  agentId = 'openclaw',
  writeConfig = false,
  openclawBinPath = null,
  workspace = null,
  pluginVersion = null,
  verify = true,
  envPath = null,
  env = process.env,
  logger = console,
  run = null,
  profile = undefined,
  preflightImpl = preflight,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
}) {
  if (!baseUrl) throw new Error('baseUrl is required — pass --base-url or set DASHCLAW_BASE_URL');

  const bin = openclawBin(env, openclawBinPath);
  const exec = run || ((argv, opts) => runOpenclaw(argv, { ...opts, bin }));

  // The .env lives beside openclaw.json so it follows --profile. A hardcoded
  // ~/.openclaw/.env writes the key into the DEFAULT profile no matter which
  // profile the rest of the install just configured.
  const known = profile === undefined ? (run ? null : readProfile({ bin, env })) : profile;
  let configPath = known?.configPath ?? null;
  let resolvedEnvPath = envPath;
  const locate = async () => {
    if (!configPath) configPath = await resolveConfigPath({ run: exec });
    if (!resolvedEnvPath) resolvedEnvPath = join(dirname(configPath), '.env');
    return configPath;
  };

  let key = apiKey;
  let keySource = 'argument';
  let keyMigrated = false;
  if (!key) {
    await locate();
    const found = resolveApiKey({ apiKey, envPath: resolvedEnvPath, configPath });
    key = found.apiKey;
    keySource = found.source;
    keyMigrated = found.migrate;
  }
  if (!key) throw new Error('apiKey is required — pass --api-key or set DASHCLAW_API_KEY');

  // 1. Read-only. Fail before touching anything.
  await preflightImpl(baseUrl, key);

  // 2-3. Locate config and workspace. Both read-only, and both resolved BEFORE
  // the first write: the workspace used to be read at the last step, so an
  // unset agents.defaults.workspace exited 1 with governance already live and
  // no summary ever printed. Each openclaw command takes seconds to start, so
  // what readProfile could not answer is asked at the same time.
  const [, workspaceRead, present] = await Promise.all([
    locate(),
    workspace || known ? null : exec(['config', 'get', 'agents.defaults.workspace']),
    known && known.version !== undefined ? known.version : installedPluginVersion({ run: exec }),
  ]);
  // Mirrors openclaw's own default: OPENCLAW_WORKSPACE_DIR, else `workspace`
  // inside the state directory that holds openclaw.json.
  const runtimeDefault = env.OPENCLAW_WORKSPACE_DIR?.trim() || join(dirname(configPath), 'workspace');
  const ws = expandHome(workspace
    || (known ? known.workspace ?? runtimeDefault : await resolveWorkspace({ run: async () => workspaceRead, runtimeDefault })));
  const agentsMdPath = join(ws, 'AGENTS.md');
  logger.info(`OpenClaw config: ${configPath}`);
  if (keySource && keySource !== 'argument') logger.info(`Using the API key found in ${keySource}`);

  // 4. Plugin. Skipped when an equal-or-newer build is already installed:
  // re-running this installer is the documented remedy for a broken agent, and
  // an unconditional pinned install silently DOWNGRADES a user on a newer one.
  const spec = pluginVersion ? `${OPENCLAW_PLUGIN_SPEC}@${pluginVersion}` : OPENCLAW_PLUGIN_SPEC;
  const atLeast = pluginVersion || OPENCLAW_PLUGIN_VERSION;
  let resolvedPluginVersion = present;
  if (present && isVersionAtLeast(present, atLeast)) {
    logger.info(`${PLUGIN_ENTRY_KEY} ${present} already installed (>= ${atLeast}) — keeping it.`);
  } else {
    const installed = await installPlugin({ run: exec, spec, interactive, logger });
    if (installed.needsConsent) throw new Error(manualPluginInstall(spec, bin));
    if (!installed.ok) {
      const said = [installed.stderr, installed.stdout].map((t) => String(t ?? '').trim()).filter(Boolean).join('\n');
      throw new Error(`openclaw plugins install npm:${spec} failed: ${redactKey(said, key)}`);
    }
    // Null means npm's newest: which one that was is openclaw's to say.
    resolvedPluginVersion = pluginVersion;
  }

  // 5. Secret to .env FIRST, before anything can make the plugin live. The
  // parent may not exist yet on a profile whose state dir has never been
  // written.
  //
  // Ordering is the whole point. A DASHCLAW_API_KEY sitting in .env is inert
  // until a plugin is there to read it, and the write is idempotent — so
  // writing it early costs nothing. Writing it LATE is what bricks an agent:
  // the patch sends dashclawApiKey:null and `plugins enable` makes the plugin
  // live, so an EPERM/EBUSY on a trailing .env write (or a Ctrl-C in the
  // seconds those subprocesses take) leaves failClosed:true with the key in
  // neither place. The plugin throws on a missing dashclawApiKey and converts
  // that to {block:true}: an agent that refuses every tool call.
  //
  // It also has to precede the PATCH, not just the enable: on the migration
  // path the patch is what deletes the plaintext key from openclaw.json, and
  // the backup is scrubbed of it, so a .env write after that has no copy left
  // to fall back on.
  if (!writeConfig) {
    mkdirSync(dirname(resolvedEnvPath), { recursive: true });
    const current = existsSync(resolvedEnvPath) ? readFileSync(resolvedEnvPath, 'utf8') : '';
    writeFileSync(resolvedEnvPath, upsertEnvVar(current, 'DASHCLAW_API_KEY', key));
    logger.info(`Wrote DASHCLAW_API_KEY to ${resolvedEnvPath}`);
  }

  // 6. Back up, then ONE validated write — still BEFORE the plugin goes live.
  // The reverse order is what bricks an agent: a failed patch behind a
  // successful enable leaves a live plugin with failClosed and no url, so it
  // refuses every tool call. Failing here instead leaves the plugin
  // not-yet-enabled and exits non-zero, which is loud and harmless.
  const configBackup = backupConfigOnce(configPath, key);
  const backupNote = configBackup ? ` (backup: ${configBackup})` : '';
  const patch = buildPluginConfigPatch({ agentId, baseUrl, apiKey: key, writeConfig });
  const applyPatch = () => exec(['config', 'patch', '--stdin'], { input: JSON.stringify(patch) });
  // openclaw 2026.9 starts a hook-only plugin with the gateway only when its
  // entry carries an explicit hook policy; without one the plugin reads as
  // enabled and no tool call is ever checked. A hook timeout is such a policy
  // and grants nothing. It also replaces openclaw's 15s default, which would
  // cut off a tool call that is waiting for a human approval.
  const entry = patch.plugins.entries[PLUGIN_ENTRY_KEY];
  entry.hooks = { timeoutMs: HOOK_TIMEOUT_MS };
  let patched = await applyPatch();
  // An older openclaw rejects the unknown key, and does not need it.
  if (!patched.ok && /hooks/i.test(`${patched.stderr}\n${patched.stdout}`)) {
    delete entry.hooks;
    patched = await applyPatch();
  }
  if (!patched.ok) {
    throw new Error(
      `openclaw config patch failed: ${redactKey(patched.stderr.trim(), key)}. ` +
      `The plugin was NOT enabled and ${configPath} is unchanged${backupNote}.`,
    );
  }
  // Only a real migration: under --write-config the patch puts the key back in
  // the config, so nothing moved and saying so would be a lie.
  if (keyMigrated && !writeConfig) {
    logger.info(
      `Removed the plaintext key from ${configPath} — it now lives only in ${resolvedEnvPath}. ` +
      `The backup${configBackup ? ` at ${configBackup}` : ''} was written without it.`,
    );
  }

  // 7. Now make it live. `plugins enable` also owns plugins.allow (see
  // buildPluginConfigPatch) and does not overwrite the config just patched —
  // both verified against the real CLI. An ordinary profile that restricts no
  // plugins is already complete after the patch, which the file itself shows.
  const complete = () => Boolean(known) && configAllowsPlugin(readPlainConfig(configPath));
  const enabled = complete() ? { ok: true }
    : await runWithConsent({ run: exec, argv: ['plugins', 'enable', PLUGIN_ENTRY_KEY], interactive });
  if (!enabled.ok) {
    throw new Error(
      `openclaw plugins enable ${PLUGIN_ENTRY_KEY} failed: ${redactKey(enabled.stderr.trim(), key)}. ` +
      `${configPath} was patched but the plugin is not in plugins.allow, so it is not enforcing${backupNote}. ` +
      'Re-run this installer to finish.',
    );
  }

  // 8. AGENTS.md in the workspace resolved at step 3.
  mkdirSync(dirname(agentsMdPath), { recursive: true });
  const agentsMd = mergeAgentsMd({ agentsMdPath, baseUrl, agentId });
  if (agentsMd.migrated) {
    logger.info(`Replaced a codex-authored governance block (backup: ${agentsMd.backup})`);
  }

  // 9. Prove it. An install that looks fine while governance is dead is the
  // worst outcome, so a failed doctor is loud — and the enabled flag is read
  // back rather than inferred from `plugins enable` exiting 0.
  let verified = null;
  if (verify) {
    const getEnabled = ['config', 'get', `plugins.entries.${PLUGIN_ENTRY_KEY}.enabled`];
    let [validated, doctor, live] = await Promise.all([
      exec(['config', 'validate']),
      exec(['plugins', 'doctor']),
      complete() ? { ok: true, stdout: 'true' } : exec(getEnabled),
    ]);
    // Side by side saves seconds, but one command can lock openclaw's own
    // database for a moment ("undergoing offline maintenance") and fail the
    // other. So what failed is asked once more, alone.
    if (!validated.ok) validated = await exec(['config', 'validate']);
    if (!doctor.ok && !onlyConversationAccessNotes(doctor.stdout)) doctor = await exec(['plugins', 'doctor']);
    if (!live.ok) live = await exec(getEnabled);
    const isEnabled = live.ok && lastLine(live.stdout) === 'true';
    const conversationOnly = !doctor.ok && onlyConversationAccessNotes(doctor.stdout);
    const pluginsOk = doctor.ok || conversationOnly;
    verified = { config: validated.ok, plugins: pluginsOk, enabled: isEnabled };
    if (conversationOnly) {
      logger.info(
        'Note: openclaw withholds conversation access from the plugin, so token cost is not recorded and ' +
          'agent sessions are not closed. Tool calls are still governed. To allow it: ' +
          `openclaw config set plugins.entries.${PLUGIN_ENTRY_KEY}.hooks.allowConversationAccess true`,
      );
    }
    if (!validated.ok || !pluginsOk || !isEnabled) {
      // Both of these read openclaw.json, which under --write-config holds the
      // credential — a validator that quotes the offending value quotes the key.
      const safe = (t) => redactKey(String(t ?? '').trim(), key);
      logger.warn(
        'WARNING: install completed but verification failed — governance may not be enforcing.\n' +
        `  config validate: ${validated.ok ? 'ok' : safe(validated.stderr)}\n` +
        `  plugins doctor:  ${pluginsOk ? 'ok' : safe(doctor.stderr) || safe(doctor.stdout)}\n` +
        `  plugin enabled:  ${isEnabled ? 'ok' : safe(lastLine(live.stdout)) || safe(live.stderr) || 'not enabled'}`,
      );
    }
  }

  return {
    configPath,
    configBackup,
    envPath: resolvedEnvPath,
    agentsMd,
    migrated: agentsMd.migrated,
    pluginVersion: resolvedPluginVersion,
    keySource,
    keyMigrated,
    verified,
  };
}
