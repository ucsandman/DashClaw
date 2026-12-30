// cli/lib/openclaw/install.js

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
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
  conversationAccess = true,
}) {
  return {
    plugins: {
      entries: {
        [PLUGIN_ENTRY_KEY]: {
          enabled: true,
          // `false` always wins over a consent given to OpenClaw. Granting is
          // never written here: that is OpenClaw's own question to a person.
          ...(conversationAccess ? {} : { hooks: { allowConversationAccess: false } }),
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
export function runOpenclaw(argv, { bin = 'openclaw', input = null, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const safe = winSafeSpawnArgs(bin, argv);
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawnImpl(safe.cmd, safe.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...safe.opts });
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
    child.stderr?.on('data', (d) => { stderr += d; });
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
export async function resolveWorkspace({ run }) {
  const res = await run(['config', 'get', 'agents.defaults.workspace']);
  const raw = lastLine(res.stdout);
  // 'null'/'undefined' are what `config get` prints for a configured-but-empty
  // workspace. Treating them as a path joins them against the cwd, which is
  // exactly the cwd-resolution this function exists to prevent.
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
export const OPENCLAW_PLUGIN_VERSION = '1.7.0';

/** The hook that can cancel a tool call. Without it nothing is enforced. */
const ENFORCEMENT_HOOK = 'before_tool_call';

/** What the plugin can do, in plain words, for the person who has to accept it. */
export function describeCapabilities({ baseUrl, conversationAccess = true }) {
  return [
    'The DashClaw plugin asks OpenClaw for:',
    '  * every tool call before it runs. It can block the call.',
    '  * the outcome of every tool call.',
    ...(conversationAccess
      ? [
        '  * read access to whole conversations, prompts and replies included. OpenClaw has no smaller grant.',
        '    The plugin uses the token counts, the model name, the working folder and the end of a run.',
        '    To refuse this part, use --no-conversation-access.',
      ]
      : [
        'Conversation access stays off. OpenClaw lists it with the rest, and this install turns it off in openclaw.json.',
        '  You lose token counts, and relative paths are checked against the folder OpenClaw itself runs in.',
      ]),
    `It sends to ${baseUrl}: tool names, whole shell commands, file paths, the start of a local script a command runs,`,
    '  a short summary of the parameters of other tools, the working folder, token counts, the model name and error text.',
    '  For a file written with a file tool it sends the path, not the content.',
  ].join('\n');
}

const NOT_GOVERNED = 'OpenClaw is NOT governed by DashClaw yet.';

/** The command that says yes in a run without a terminal. */
const acceptCommand = (conversationAccess) =>
  `dashclaw install openclaw --accept-capabilities${conversationAccess ? '' : ' --no-conversation-access'}`;

/**
 * OpenClaw asks a person to accept what a plugin can do. Pass that question
 * on, and never answer it: only a typed yes or --accept-capabilities counts.
 */
async function requireConsent({ accepted, conversationAccess, baseUrl, source, confirmsSource, interactive, prompt, logger }) {
  logger.info(describeCapabilities({ baseUrl, conversationAccess }));
  if (confirmsSource) {
    logger.info(
      `Accepting also confirms the source ${source} (openclaw --force). ` +
      'OpenClaw asks for that because the plugin does not come from ClawHub, so ClawHub has not reviewed it.',
    );
  }
  if (accepted) {
    logger.info('Accepted with --accept-capabilities.');
    return;
  }
  if (interactive && prompt) {
    const answer = await Promise.resolve(prompt('Accept these capabilities? [y/N] ')).catch(() => '');
    if (/^y(es)?$/i.test(String(answer ?? '').trim())) return;
    throw new Error(`${NOT_GOVERNED} You did not accept the capabilities, so the plugin was not enabled.`);
  }
  throw new Error(
    `${NOT_GOVERNED} A person has to accept the capabilities listed above, and this run has no terminal to ask in. ` +
    `To accept them, run this with your other options:\n  ${acceptCommand(conversationAccess)}`,
  );
}

const optionIn = (help, flag) => new RegExp(`${flag}(?![\\w-])`).test(help);

/** The settings go in with `config patch --stdin`. Without it nothing can be finished. */
async function requireSupportedOpenclaw({ run }) {
  const help = await run(['config', 'patch', '--help']);
  const text = `${help.stdout}\n${help.stderr}`;
  if (!text.trim() || optionIn(text, '--stdin')) return;
  const version = lastLine((await run(['--version'])).stdout) || 'an unknown version';
  throw new Error(
    `${NOT_GOVERNED} Found ${version}, which is too old: it cannot take settings with \`openclaw config patch --stdin\`. ` +
    'Nothing was installed or changed. Update OpenClaw, then run this again.',
  );
}

/** OpenClaw's own words, without its progress lines. */
function refusalReason(res, key) {
  const lines = `${res.stderr}\n${res.stdout}`.split('\n').map((line) => line.trim()).filter(Boolean);
  const telling = lines.filter((line) => /dangerous|blocked|refus|policy|scan|error|fail|cannot|not found|unsupported/i.test(line));
  return redactKey((telling.length ? telling : lines).slice(0, 6).join('\n'), key) || 'no output';
}

/**
 * Install the plugin with the options this OpenClaw knows. Newer releases look
 * a bare package name up on ClawHub only, where this plugin is not published,
 * so the npm registry is named outright.
 *
 * OpenClaw's own install scan is never overridden. When it refuses, the
 * install stops and the person decides.
 */
async function installPlugin({ run, spec, fixedSpec, replaces, consent, key, logger }) {
  const helpRes = await run(['plugins', 'install', '--help']);
  const help = `${helpRes.stdout}\n${helpRes.stderr}`;
  const asks = optionIn(help, '--accept-capabilities');
  const confirmsSource = /--force\s+Confirm/i.test(help);
  let source = fixedSpec ?? `npm:${spec}`;

  if (asks || confirmsSource) await consent({ source, confirmsSource });
  else {
    logger.info(describeCapabilities(consent.terms));
    logger.info('This OpenClaw does not ask for consent when a plugin is installed, so the install goes on.');
  }
  if (replaces) logger.info(`This replaces the installed version ${replaces} (openclaw --force).`);

  const flags = [
    ...(confirmsSource || (replaces && optionIn(help, '--force')) ? ['--force'] : []),
    ...(asks ? ['--accept-capabilities'] : []),
    // A running gateway would otherwise start the plugin before its settings are in.
    ...(optionIn(help, '--no-enable') ? ['--no-enable'] : []),
  ];
  logger.info(`Installing ${source}`);
  let res = await run(['plugins', 'install', source, ...flags]);
  if (!res.ok && !fixedSpec && /protocol specs are not allowed|unsupported npm spec/i.test(`${res.stderr}\n${res.stdout}`)) {
    source = spec;
    logger.info(`This OpenClaw does not take the npm: form. Installing ${source}`);
    res = await run(['plugins', 'install', source, ...flags]);
  }
  if (res.ok) return;

  const reason = refusalReason(res, key);
  if (/dangerous code|dangerous-code|install ?policy/i.test(`${res.stderr}\n${res.stdout}`)) {
    const override = /--dangerously-force-unsafe-install\s+(?!Deprecated)/.test(help)
      ? '--dangerously-force-unsafe-install'
      : optionIn(help, '--acknowledge-install-policy-warning') ? '--acknowledge-install-policy-warning' : null;
    throw new Error(
      `${NOT_GOVERNED} OpenClaw's own install check refused the plugin:\n${reason}\n` +
      'The plugin reads DASHCLAW_API_KEY from the environment and sends requests to your DashClaw, and it needs both. ' +
      'This installer does not override that check. You can update OpenClaw and run this again' +
      (override
        ? `, or read the plugin's code and, if you trust it, install it yourself:\n  openclaw plugins install ${source} ${override}\nThen run this again.`
        : '.'),
    );
  }
  throw new Error(`${NOT_GOVERNED} openclaw plugins install ${source} failed: ${reason}`);
}

/**
 * Whether a gateway loads the plugin at `rootDir`. OpenClaw lists a plugin as
 * enabled, and `plugins inspect` loads it, while a gateway skips one that only
 * has hooks and does not ask for startup in its manifest. Every tool call then
 * runs unchecked. Null when the manifest cannot be read.
 */
export function loadsInGateway(rootDir) {
  try {
    const { activation } = JSON.parse(readFileSync(join(rootDir, 'openclaw.plugin.json'), 'utf8'));
    return activation?.onStartup === true || Boolean(activation?.onCapabilities?.includes('hook'));
  } catch {
    return null;
  }
}

/**
 * Which hooks of the plugin OpenClaw really registered, and which it refused.
 * Null when this OpenClaw cannot say, so the caller falls back to
 * `plugins doctor`.
 */
export async function inspectHooks({ run, id = PLUGIN_ENTRY_KEY }) {
  const res = await run(['plugins', 'inspect', id, '--runtime', '--json']);
  if (!res.ok) return null;
  try {
    const report = JSON.parse(jsonTail(res.stdout));
    if (!Array.isArray(report?.typedHooks)) return null;
    const refused = (report.diagnostics ?? [])
      .map((d) => /typed hook "([a-z_]+)" blocked/.exec(String(d?.message ?? ''))?.[1])
      .filter(Boolean);
    return {
      enforcing: report.plugin?.status !== 'error'
        && report.typedHooks.some((hook) => hook?.name === ENFORCEMENT_HOOK),
      refused: [...new Set(refused)],
      inGateway: loadsInGateway(report.plugin?.rootDir),
    };
  } catch {
    return null;
  }
}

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
  pluginVersion = OPENCLAW_PLUGIN_VERSION,
  // Any source `openclaw plugins install` takes, in place of the release this
  // installer pins. For trying a build of the plugin before it is published.
  pluginSpec = null,
  // Consent for what OpenClaw asks about the plugin. True only when the person
  // said so with --accept-capabilities.
  acceptCapabilities = false,
  conversationAccess = true,
  interactive = false,
  prompt = null,
  verify = true,
  envPath = null,
  env = process.env,
  logger = console,
  run = null,
  preflightImpl = preflight,
}) {
  if (!baseUrl) throw new Error('baseUrl is required — pass --base-url or set DASHCLAW_BASE_URL');

  const bin = openclawBin(env, openclawBinPath);
  const exec = run || ((argv, opts) => runOpenclaw(argv, { ...opts, bin }));

  // The .env lives beside openclaw.json so it follows --profile. A hardcoded
  // ~/.openclaw/.env writes the key into the DEFAULT profile no matter which
  // profile the rest of the install just configured.
  let configPath = null;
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
  // no summary ever printed.
  await locate();
  await requireSupportedOpenclaw({ run: exec });
  const ws = expandHome(workspace || (await resolveWorkspace({ run: exec })));
  const agentsMdPath = join(ws, 'AGENTS.md');
  logger.info(`OpenClaw config: ${configPath}`);
  if (keySource && keySource !== 'argument') logger.info(`Using the API key found in ${keySource}`);

  // 4. Plugin. Skipped when an equal-or-newer build is already installed:
  // re-running this installer is the documented remedy for a broken agent, and
  // an unconditional pinned install silently DOWNGRADES a user on a newer one.
  const spec = `${OPENCLAW_PLUGIN_SPEC}@${pluginVersion}`;
  const fixedSpec = pluginSpec || env.DASHCLAW_OPENCLAW_PLUGIN_SPEC || null;
  const present = await installedPluginVersion({ run: exec });
  let consented = false;
  const consent = async ({ source, confirmsSource }) => {
    if (consented) return;
    await requireConsent({ accepted: acceptCapabilities, conversationAccess, baseUrl, source, confirmsSource, interactive, prompt, logger });
    consented = true;
  };
  consent.terms = { baseUrl, conversationAccess };
  let resolvedPluginVersion = present;
  if (!fixedSpec && present && isVersionAtLeast(present, pluginVersion)) {
    logger.info(`${PLUGIN_ENTRY_KEY} ${present} already installed (>= ${pluginVersion}) — keeping it.`);
  } else {
    await installPlugin({ run: exec, spec, fixedSpec, replaces: present, consent, key, logger });
    resolvedPluginVersion = fixedSpec ? await installedPluginVersion({ run: exec }) : pluginVersion;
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
  const patch = buildPluginConfigPatch({ agentId, baseUrl, apiKey: key, writeConfig, conversationAccess });
  const patched = await exec(['config', 'patch', '--stdin'], { input: JSON.stringify(patch) });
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
  // both verified against the real CLI.
  let enabled = await exec(['plugins', 'enable', PLUGIN_ENTRY_KEY]);
  if (!enabled.ok && /capability consent/i.test(`${enabled.stderr}\n${enabled.stdout}`)) {
    // Also reached for a plugin that was already installed but never accepted.
    await consent({ source: PLUGIN_ENTRY_KEY, confirmsSource: false });
    enabled = await exec(['plugins', 'enable', PLUGIN_ENTRY_KEY, '--accept-capabilities']);
  }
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
    const validated = await exec(['config', 'validate']);
    const doctor = await exec(['plugins', 'doctor']);
    const live = await exec(['config', 'get', `plugins.entries.${PLUGIN_ENTRY_KEY}.enabled`]);
    const isEnabled = live.ok && lastLine(live.stdout) === 'true';
    // `plugins doctor` fails on any complaint about any plugin. What decides
    // here is whether the hook that cancels a tool call is registered.
    const hooks = await inspectHooks({ run: exec });
    const enforcing = hooks ? hooks.enforcing && hooks.inGateway !== false : doctor.ok;
    verified = { config: validated.ok, plugins: enforcing, enabled: isEnabled };
    if (enforcing && hooks?.inGateway === null) {
      logger.warn('Could not read the manifest of the installed plugin, so check that your gateway loads it: its log lists dashclaw-governance when it starts.');
    }
    if (enforcing && hooks?.refused.length > 0) {
      const lost = 'Token counts are missing, and a relative path is checked against the folder OpenClaw runs in.';
      if (!conversationAccess) logger.info(`Enforcement is on, conversation access is off. ${lost}`);
      else {
        logger.warn(
          `Enforcement is on. OpenClaw refused these optional hooks: ${hooks.refused.join(', ')}. ${lost} ` +
          `They need conversation access: see plugins.entries.${PLUGIN_ENTRY_KEY}.hooks.allowConversationAccess in ${configPath}.`,
        );
      }
    } else if (enforcing && !doctor.ok) {
      logger.warn('Enforcement is on. `openclaw plugins doctor` has a complaint that does not stop it; run it to read the details.');
    }
    if (!validated.ok || !enforcing || !isEnabled) {
      // Both of these read openclaw.json, which under --write-config holds the
      // credential — a validator that quotes the offending value quotes the key.
      const safe = (t) => redactKey(String(t ?? '').trim(), key);
      logger.warn(
        'WARNING: verification failed. Treat this OpenClaw as NOT governed until it passes.\n' +
        `  config validate: ${validated.ok ? 'ok' : safe(validated.stderr)}\n` +
        `  plugins doctor:  ${doctor.ok ? 'ok' : safe(doctor.stderr) || safe(doctor.stdout)}\n` +
        (hooks && !hooks.enforcing ? `  plugin hooks:    ${ENFORCEMENT_HOOK} is not registered, so no tool call is checked\n` : '') +
        (hooks?.inGateway === false
          ? `  gateway:         does not load this build of the plugin${resolvedPluginVersion ? ` (${resolvedPluginVersion})` : ''}, so its tool calls run unchecked. Install ${pluginVersion} or newer\n`
          : '') +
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
