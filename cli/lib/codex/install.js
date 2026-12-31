// cli/lib/codex/install.js
//
// `dashclaw install codex` — provisions DashClaw governance into Codex CLI.
//
// What it does, idempotently:
//   1. Installs the Python governance hooks (pretool, posttool, stop, session
//      digest) and the vendored `dashclaw_agent_intel` module into
//      ~/.codex/hooks/dashclaw/: copied from a repo checkout when the CLI runs
//      inside one, otherwise downloaded from the instance's hooks bundle (the
//      published npm package ships no hooks). Credentials go to the .env
//      beside them.
//   2. Merges a managed block into ~/.codex/config.toml that registers:
//        - the DashClaw MCP server (stdio)
//        - PreToolUse / PostToolUse / Stop / SessionStart hooks pointing at
//          the copied scripts
//        - approval_policy = "on-request" so Codex surfaces require_approval
//          decisions from DashClaw guard
//   3. Drops a managed block into <project>/AGENTS.md (or creates the file)
//      that teaches the Codex agent the DashClaw governance protocol.
//
// Idempotency is implemented with sentinel markers:
//
//     # >>> dashclaw start — managed block, do not edit by hand
//     ...
//     # <<< dashclaw end
//
// Re-running replaces only the block between the markers. Anything else in
// the file is left untouched.
//
// Safety: every file we mutate gets a `.dashclaw-bak` sibling on first write
// so the user always has an escape hatch.

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  statSync,
  chmodSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

import { parse as parseToml } from 'smol-toml';

import { autoTrustHooks } from './trust.js';
import {
  NODE_GUARD_NOTE,
  buildHookEnv,
  downloadHooksBundle,
  hookProgram,
  preflight,
  readExistingHookEnv,
  resolvePythonCommand,
} from '../claude/install.js';

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

export const CODEX_HOME_DIRNAME = '.codex';
export const DASHCLAW_HOOKS_SUBDIR = 'hooks/dashclaw';

export const MANAGED_START = '# >>> dashclaw start — managed block, do not edit by hand';
export const MANAGED_END = '# <<< dashclaw end';

// Root-level TOML keys (approval_policy, notify) must appear BEFORE any
// [table] header or they silently bind to the preceding table's scope. They
// live in their own managed block so the merge can place it above the first
// table while the hook/MCP tables stay appended at the end of the file.
export const ROOT_MANAGED_START =
  '# >>> dashclaw root-keys start — managed block, do not edit by hand';
export const ROOT_MANAGED_END = '# <<< dashclaw root-keys end';

export const AGENTS_MANAGED_START =
  '<!-- >>> dashclaw start — managed block, do not edit by hand -->';
export const AGENTS_MANAGED_END = '<!-- <<< dashclaw end -->';

// Hook filenames we ship from `hooks/`. The agent_intel module is a directory
// and is handled separately.
const HOOK_FILES = [
  'dashclaw_pretool.py',
  'dashclaw_posttool.py',
  'dashclaw_stop.py',
  // SessionStart enforcement-liveness probe (v8.2) — the SessionStart hook
  // (wired once codex-cli 0.139.0's SessionStart event was confirmed to fire;
  // see PLUGIN_PARITY.md). Replaced the retired session-digest hook.
  'enforcement_liveness_probe.py',
  // dashclaw_scope_sync.py — second SessionStart hook: turns a role_constraint
  // policy's blocked_tools into deny rules at session start (see
  // hooks/README.md). Wired the same way as the liveness probe above.
  'dashclaw_scope_sync.py',
  // Starts the others, and checks the call itself where Python is missing.
  'run_hook.cjs',
  // Not wired as a hook. The pretool and posttool scripts import it, and without
  // it they skip database containment.
  'dashclaw_db_containment.py',
];
const HOOK_INTEL_DIR = 'dashclaw_agent_intel';

// -----------------------------------------------------------------------------
// Path resolution
// -----------------------------------------------------------------------------

export function codexHome(env = process.env) {
  if (env.CODEX_HOME) return resolve(env.CODEX_HOME);
  return resolve(homedir(), CODEX_HOME_DIRNAME);
}

export function codexConfigPath(env = process.env) {
  return join(codexHome(env), 'config.toml');
}

export function codexHooksDir(env = process.env) {
  return join(codexHome(env), DASHCLAW_HOOKS_SUBDIR);
}

// -----------------------------------------------------------------------------
// Hook copy
// -----------------------------------------------------------------------------

function copyDirRecursive(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const sp = join(src, entry.name);
    const dp = join(dst, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__') continue;
      copyDirRecursive(sp, dp);
    } else if (entry.isFile()) {
      copyFileSync(sp, dp);
    }
  }
}

export function copyHooks({ hooksSrc, hooksDst }) {
  if (!existsSync(hooksSrc)) {
    throw new Error(`Hook source directory not found: ${hooksSrc}`);
  }
  mkdirSync(hooksDst, { recursive: true });

  for (const name of HOOK_FILES) {
    const sp = join(hooksSrc, name);
    if (!existsSync(sp)) {
      throw new Error(`Required hook script missing: ${sp}`);
    }
    copyFileSync(sp, join(hooksDst, name));
  }

  const intelSrc = join(hooksSrc, HOOK_INTEL_DIR);
  if (existsSync(intelSrc) && statSync(intelSrc).isDirectory()) {
    copyDirRecursive(intelSrc, join(hooksDst, HOOK_INTEL_DIR));
  } else {
    throw new Error(`Required intel module missing: ${intelSrc}`);
  }

  return { hooksDst, files: HOOK_FILES, intelDir: HOOK_INTEL_DIR };
}

// -----------------------------------------------------------------------------
// TOML managed-block merge
// -----------------------------------------------------------------------------

// We do NOT parse TOML. Instead we maintain a single contiguous block
// delimited by MANAGED_START / MANAGED_END comment markers and rewrite that
// block on every install. This avoids depending on a third-party TOML
// library and keeps user-authored content outside the block 100% intact.

export function replaceManagedBlock(
  source,
  newBlock,
  { startMarker = MANAGED_START, endMarker = MANAGED_END } = {},
) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);

  if (start !== -1 && end !== -1 && end > start) {
    const before = source.slice(0, start);
    const after = source.slice(end + endMarker.length);
    return ensureTrailingNewline(
      stripTrailingBlankLines(before) +
        (before ? '\n\n' : '') +
        newBlock +
        (after.startsWith('\n') ? '' : '\n') +
        after,
    );
  }

  // No existing block — append.
  const sep = source.length === 0 || source.endsWith('\n') ? '\n' : '\n\n';
  return ensureTrailingNewline(
    source + (source.length === 0 ? '' : sep) + newBlock,
  );
}

function stripTrailingBlankLines(s) {
  return s.replace(/\n+$/, '');
}

function ensureTrailingNewline(s) {
  return s.endsWith('\n') ? s : s + '\n';
}

// -----------------------------------------------------------------------------
// Duplicate-definition neutralization (2026-08-14 incident)
// -----------------------------------------------------------------------------

// TOML rejects a table defined twice, so a hand-written [mcp_servers.dashclaw]
// outside our markers plus the managed one makes the WHOLE config unparseable
// and every `codex` invocation fails. Comment such tables out (preserving the
// user's content visibly) instead of leaving a file codex cannot load.

const MANUAL_DASHCLAW_TABLE_RE =
  /^\s*\[\[?\s*mcp_servers\s*\.\s*(?:dashclaw|"dashclaw"|'dashclaw')\s*(?:\]|\.)/;
const ANY_TABLE_HEADER_RE = /^\s*\[/;

export function neutralizeManualDashclawTables(source) {
  const lines = source.split('\n');
  const out = [];
  let inManaged = false;
  let commenting = false;
  let neutralized = false;

  for (const line of lines) {
    if (line.includes(MANAGED_START) || line.includes(ROOT_MANAGED_START)) {
      inManaged = true;
      commenting = false;
      out.push(line);
      continue;
    }
    if (line.includes(MANAGED_END) || line.includes(ROOT_MANAGED_END)) {
      inManaged = false;
      out.push(line);
      continue;
    }
    if (inManaged) {
      out.push(line);
      continue;
    }
    if (MANUAL_DASHCLAW_TABLE_RE.test(line)) {
      if (!commenting) {
        out.push(
          '# dashclaw install: the manual mcp_servers.dashclaw table below was disabled —',
          '# it duplicated the managed block, and TOML rejects duplicate tables.',
        );
      }
      commenting = true;
      neutralized = true;
      out.push('# ' + line);
      continue;
    }
    if (commenting && ANY_TABLE_HEADER_RE.test(line)) commenting = false;
    if (commenting && line.trim() !== '' && !line.trim().startsWith('#')) {
      out.push('# ' + line);
    } else {
      out.push(line);
    }
  }

  return { source: out.join('\n'), neutralized };
}

// Same class of conflict one level up: a hand-written root-level
// approval_policy (or notify, when we write one) duplicates the key our
// root-keys block carries, and TOML rejects duplicate keys. Only the region
// before the first table header holds root keys, so only that region is
// scanned.
export function neutralizeManualRootKeys(source, { includeNotify = false } = {}) {
  const keyRe = includeNotify
    ? /^\s*(approval_policy|notify)\s*=/
    : /^\s*approval_policy\s*=/;
  const lines = source.split('\n');
  const out = [];
  let done = false;
  let neutralized = false;

  for (const line of lines) {
    if (
      !done &&
      (ANY_TABLE_HEADER_RE.test(line) ||
        line.includes(MANAGED_START) ||
        line.includes(ROOT_MANAGED_START))
    ) {
      done = true;
    }
    if (!done && keyRe.test(line)) {
      neutralized = true;
      out.push('# dashclaw install: superseded by the managed root-keys block:');
      out.push('# ' + line);
    } else {
      out.push(line);
    }
  }

  return { source: out.join('\n'), neutralized };
}

// Round-trip gate: the merged config MUST parse, or codex fails on every
// invocation (2026-08-14: an appended bare root key landed inside the last
// user table and broke `codex exec` machine-wide). Called on the merged text
// BEFORE writing — a bad merge leaves the user's file untouched — and again
// on the bytes read back after the write.
export function assertParseableToml(text, { path, phase }) {
  try {
    parseToml(text);
  } catch (err) {
    throw new Error(
      `dashclaw install codex: ${phase} config for ${path} is not valid TOML — ` +
        `refusing to leave an unparseable config. Parser said: ${err.message}`,
    );
  }
}

// -----------------------------------------------------------------------------
// Block builders
// -----------------------------------------------------------------------------

// Quote a path for inclusion in a TOML basic string. TOML basic strings
// require `\` and `"` to be escaped.
function tomlString(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

export function buildRootKeysBlock({
  approvalPolicy = 'on-request',
  includeNotify = false,
  dashclawCliPath = null,
  notifyArgv = null,
}) {
  const lines = [
    ROOT_MANAGED_START,
    '# Kept above the first [table]: TOML root keys after a table header would',
    '# silently bind to that table. Re-run `dashclaw install codex` to refresh.',
    `approval_policy = ${tomlString(approvalPolicy)}`,
  ];

  if (includeNotify) {
    if (!dashclawCliPath && !notifyArgv) {
      throw new Error('dashclawCliPath is required when includeNotify=true');
    }
    // Codex's notify config takes a list of strings: argv prefix. Codex
    // appends the JSON payload as the final argument when it fires.
    const argv = notifyArgv || ['node', dashclawCliPath, 'codex', 'notify'];
    lines.push(`notify = [${argv.map(tomlString).join(', ')}]`);
  }

  lines.push(ROOT_MANAGED_END);
  return lines.join('\n');
}

export function buildConfigTomlBlock({
  mcpServerPath,
  hooksDir,
  agentId = 'codex',
  // The config file this block is being written into. Passed to the liveness
  // probe as --settings so it drives THIS seam: the probe's own default used
  // to resolve to .claude/settings.json for every runtime, so a codex-wired
  // run reported the Claude Code hook's health under `runtime = codex`.
  configPath = null,
  // null: no Python on this machine, so node runs the hooks.
  python = pythonCommand(),
  // { command, args } overrides the checkout's `node <mcpServerPath>`.
  mcpCommand = null,
  mcpEnv = null,
}) {
  // Hook commands are shell strings: quote only paths that need it, so an
  // existing install keeps its command (and therefore its codex trust hash).
  const shellPath = (p) => (/\s/.test(p) ? `"${p}"` : p);
  const hook = (script) => {
    const [program, file, ...rest] = hookProgram(python, hooksDir, script);
    return [program, shellPath(file), ...rest].join(' ');
  };
  const pre = hook('dashclaw_pretool.py');
  const post = hook('dashclaw_posttool.py');
  const stop = hook('dashclaw_stop.py');
  const sessionStart = hook('enforcement_liveness_probe.py');
  const scopeSync = hook('dashclaw_scope_sync.py');
  const mcp = mcpCommand || { command: 'node', args: [mcpServerPath] };
  const mcpArgs = [...mcp.args, '--agent-id', agentId].map(tomlString).join(', ');
  const envEntries = Object.entries(mcpEnv || {});

  const lines = [
    MANAGED_START,
    '#',
    '# Re-run `dashclaw install codex` to refresh this block. Edits made',
    '# between these markers will be overwritten on next install.',
    '# Changing a hook command (or its timeout) changes its trust hash —',
    '# codex will ask you to re-trust the hook on next use.',
    '',
    '[mcp_servers.dashclaw]',
    `command = ${tomlString(mcp.command)}`,
    `args = [${mcpArgs}]`,
    // A first `npx` run has to fetch the server, which can outlast codex's
    // default startup timeout.
    ...(mcpCommand ? ['startup_timeout_sec = 90'] : []),
    // codex starts MCP servers with a trimmed environment, so they need the
    // instance URL and key spelled out here.
    ...(envEntries.length
      ? ['', '[mcp_servers.dashclaw.env]', ...envEntries.map(([k, v]) => `${k} = ${tomlString(v)}`)]
      : []),
    '',
    '[[hooks.PreToolUse]]',
    'matcher = "Bash|apply_patch|Edit|Write|MultiEdit"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    // --agent-id on the hook command line mirrors the MCP server args above:
    // the hooks' argv identity beats the machine-ambient DASHCLAW_AGENT_ID
    // env var, so Codex tool calls are never mis-attributed to another
    // harness (roadmap v2.2).
    `command = ${tomlString(`${pre} --agent-id ${agentId}`)}`,
    // serde renames codex's timeout_sec field to `timeout` in config.toml;
    // any other spelling is silently ignored and the 600s default applies.
    'timeout = 3600',
    '',
    '[[hooks.PostToolUse]]',
    'matcher = "Bash|apply_patch|Edit|Write|MultiEdit"',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    `command = ${tomlString(`${post} --agent-id ${agentId}`)}`,
    '',
    '[[hooks.Stop]]',
    '[[hooks.Stop.hooks]]',
    'type = "command"',
    `command = ${tomlString(`${stop} --agent-id ${agentId}`)}`,
    '',
    // Codex CLI 0.139.0's hook-event enum contains SessionStart alongside
    // Pre/Post/Stop; wired once that lifecycle was verified to fire
    // (roadmap v3.7 item 6 — see PLUGIN_PARITY.md). Runs the enforcement-
    // liveness probe (v8.2): `--source session-start` throttles it to once/12h
    // and detaches, so session start is never delayed. No --agent-id — the
    // probe forces its own synthetic identity internally.
    // `--runtime codex` names WHICH SEAM reported (drizzle/0072). Claude Code
    // wires this same probe with the same --source, so without it a dead codex
    // seam rendered green behind a healthy Claude Code run.
    // `--settings <this file>` makes the label true: the probe parses this
    // TOML block and drives the PreToolUse entry above. Naming the label
    // without pointing the probe at the seam is the same false green one
    // level down.
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    `command = ${tomlString(
      `${sessionStart} --source session-start --runtime codex` +
        (configPath ? ` --settings ${shellPath(configPath)}` : ''),
    )}`,
    '',
    // dashclaw_scope_sync.py: a second, independent SessionStart hook. Turns a
    // role_constraint policy's blocked_tools into a Claude Code
    // permissions.deny-shaped scope file at session start (see
    // hooks/README.md); allowlists stay server-enforced only. No --source /
    // --runtime — the script takes no args.
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    `command = ${tomlString(scopeSync)}`,
    MANAGED_END,
  ];

  return lines.join('\n');
}

function pythonCommand() {
  // Use `python` on Windows, `python3` elsewhere. The hook scripts work with
  // either; we just pick the canonical name for the OS so the spawn succeeds
  // without PATH gymnastics. Users can override by editing config.toml after
  // install (the managed block warns about overwrites — but the python
  // command is the only path-dependent piece).
  return process.platform === 'win32' ? 'python' : 'python3';
}

// -----------------------------------------------------------------------------
// AGENTS.md template
// -----------------------------------------------------------------------------

export function buildAgentsMdBlock({ baseUrl } = {}) {
  const lines = [
    AGENTS_MANAGED_START,
    '',
    '## DashClaw Governance Protocol',
    '',
    'You are governed by DashClaw. Before any non-trivial action, follow this',
    'protocol so a human reviewer (and the audit log) can trust your work.',
    '',
    '### Session start',
    '',
    '1. Call `dashclaw_session_start` via the `dashclaw` MCP server with your',
    '   agent id (`codex`) and a one-sentence workspace description. This',
    '   groups all your actions for tracking in Approvals.',
    '2. Read the `dashclaw://policies` MCP resource and call the',
    '   `dashclaw_capabilities_list` tool to learn what rules govern you and',
    '   what capabilities are registered. Treat unknown action types as',
    '   high-risk by default.',
    '',
    '### Before each risky action',
    '',
    "Call `dashclaw_guard` with the action you intend to take. Pass",
    '`confidence` (0-100, your honest odds the action completes without a',
    'human) on every dashclaw_guard call; it is scored later. You will get',
    'back one of four decisions:',
    '',
    '- `allow` — proceed; call `dashclaw_record` afterward with the outcome.',
    '- `warn` — proceed with caution; include the warning context in your',
    '  `dashclaw_record` call.',
    '- `block` — stop. Report the block reason to the user and do not attempt',
    '  the action through another path.',
    "- `require_approval` — call `dashclaw_wait_for_approval` and wait. Don't",
    '  poll faster than the tool already does.',
    '',
    'Risky actions include: shell commands that write or delete, file edits',
    'outside the project root, network requests, package installs, deploys,',
    'and any external API call you have not used in this session before.',
    '',
    "The PreToolUse hook installed by `dashclaw install codex` will guard",
    'Bash, Edit, Write, and MultiEdit automatically. The guidance above is',
    'still required for tool calls that fall outside that matcher (MCP tool',
    "invocations, agent-internal capabilities) so DashClaw's audit trail",
    'covers them too.',
    '',
    '### After each action',
    '',
    'Call `dashclaw_record` with the action id (from `dashclaw_guard` or from',
    'a PostToolUse-emitted breadcrumb) and the outcome (`success`,',
    '`failure`, or `partial`). This is what makes the decision replayable.',
    '',
    baseUrl ? `### This instance\n\nDashClaw: ${baseUrl}` : '',
    '',
    AGENTS_MANAGED_END,
  ];
  return lines.filter((l) => l !== null).join('\n');
}

// -----------------------------------------------------------------------------
// File mutation helpers
// -----------------------------------------------------------------------------

function backupOnce(path) {
  if (!existsSync(path)) return null;
  const bak = path + '.dashclaw-bak';
  if (existsSync(bak)) return bak;
  copyFileSync(path, bak);
  return bak;
}

// Insert the root-keys block above the first [table] header that sits outside
// the tables managed block, so approval_policy stays a true root key. When the
// block already exists it is refreshed in place.
export function upsertRootKeysBlock(source, rootBlock) {
  if (source.includes(ROOT_MANAGED_START)) {
    return replaceManagedBlock(source, rootBlock, {
      startMarker: ROOT_MANAGED_START,
      endMarker: ROOT_MANAGED_END,
    });
  }

  // Only search the region before the tables managed block — inserting inside
  // that block would get the root keys deleted on the next tables refresh.
  const tablesAt = source.indexOf(MANAGED_START);
  const head = tablesAt === -1 ? source : source.slice(0, tablesAt);
  const firstTableAt = head.search(/^\s*\[/m);
  const insertAt = firstTableAt !== -1 ? firstTableAt : head.length;

  const before = source.slice(0, insertAt);
  const after = source.slice(insertAt);
  return ensureTrailingNewline(
    stripTrailingBlankLines(before) +
      (before.trim() ? '\n\n' : '') +
      rootBlock +
      '\n\n' +
      after.replace(/^\n+/, ''),
  );
}

export function mergeConfigToml({
  configPath,
  mcpServerPath,
  hooksDir,
  approvalPolicy,
  agentId = 'codex',
  includeNotify = false,
  dashclawCliPath = null,
  notifyArgv = null,
  python = pythonCommand(),
  mcpCommand = null,
  mcpEnv = null,
}) {
  const before = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const tablesBlock = buildConfigTomlBlock({
    mcpServerPath, hooksDir, agentId, configPath, python, mcpCommand, mcpEnv,
  });
  const rootBlock = buildRootKeysBlock({
    approvalPolicy,
    includeNotify,
    dashclawCliPath,
    notifyArgv,
  });
  const manualTables = neutralizeManualDashclawTables(before);
  const manualRootKeys = neutralizeManualRootKeys(manualTables.source, {
    includeNotify,
  });
  const after = upsertRootKeysBlock(
    replaceManagedBlock(manualRootKeys.source, tablesBlock),
    rootBlock,
  );

  assertParseableToml(after, { path: configPath, phase: 'merged' });

  mkdirSync(dirname(configPath), { recursive: true });
  const backup = backupOnce(configPath);
  // The managed block can hold the API key: private before it is written.
  if (mcpEnv && existsSync(configPath)) chmodSync(configPath, 0o600);
  writeFileSync(configPath, after, mcpEnv ? { mode: 0o600 } : {});

  try {
    assertParseableToml(readFileSync(configPath, 'utf8'), {
      path: configPath,
      phase: 'written',
    });
  } catch (err) {
    writeFileSync(configPath, before);
    throw err;
  }

  return {
    changed: before !== after,
    backup,
    neutralizedManualTables: manualTables.neutralized,
    neutralizedRootKeys: manualRootKeys.neutralized,
  };
}

export function mergeAgentsMd({ agentsMdPath, baseUrl }) {
  const before = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, 'utf8') : '';
  const block = buildAgentsMdBlock({ baseUrl });
  const after = replaceManagedBlock(before, block, {
    startMarker: AGENTS_MANAGED_START,
    endMarker: AGENTS_MANAGED_END,
  });
  mkdirSync(dirname(agentsMdPath), { recursive: true });
  const backup = backupOnce(agentsMdPath);
  writeFileSync(agentsMdPath, after);
  return { changed: before !== after, backup };
}

// -----------------------------------------------------------------------------
// Top-level install
// -----------------------------------------------------------------------------

/** True when `repoRoot` is a DashClaw checkout (not the installed npm package). */
export function isCheckout(repoRoot) {
  return Boolean(repoRoot) && existsSync(join(repoRoot, 'hooks', 'dashclaw_pretool.py'));
}

// The published package has no MCP server beside it, so codex fetches it from
// npm. `npx` is a .cmd file on Windows, which codex can only start via cmd.
function publishedCommand(pkgArgs, platform = process.platform) {
  const argv = ['npx', '-y', ...pkgArgs];
  return platform === 'win32'
    ? { command: 'cmd', args: ['/c', ...argv] }
    : { command: argv[0], args: argv.slice(1) };
}

export async function installCodex({
  repoRoot,
  projectDir = process.cwd(),
  baseUrl,
  apiKey = null,
  observe = false,
  approvalPolicy = 'on-request',
  agentId = 'codex',
  includeNotify = false,
  trustHooks = true,
  codexBin = null,
  env = process.env,
  logger = console,
  fetchImpl = fetch,
  pythonProbe,
}) {
  const checkout = isCheckout(repoRoot);
  const hooksSrc = checkout ? join(repoRoot, 'hooks') : null;
  const mcpServerPath = checkout ? join(repoRoot, 'mcp-server', 'bin', 'dashclaw-mcp.js') : null;
  const dashclawCliPath = checkout ? join(repoRoot, 'cli', 'bin', 'dashclaw.js') : null;
  const endpoint = (baseUrl || '').replace(/\/+$/, '');

  if (checkout && !existsSync(mcpServerPath)) {
    throw new Error(`MCP server entrypoint missing: ${mcpServerPath}`);
  }
  // The entrypoint imports lib/, which is built from src and not committed.
  const mcpLibPath = checkout ? join(repoRoot, 'mcp-server', 'lib', 'index.js') : null;
  if (checkout && !existsSync(mcpLibPath)) {
    throw new Error(
      `MCP server is not built: ${mcpLibPath} is missing. Run \`npm run derive\` in ${repoRoot}, then re-run the install.`,
    );
  }
  if (checkout && includeNotify && !existsSync(dashclawCliPath)) {
    throw new Error(`dashclaw CLI not found at ${dashclawCliPath} — can't wire notify`);
  }
  if (!checkout && (!endpoint || !apiKey)) {
    throw new Error(
      'A DashClaw instance URL and API key are required. Pass --endpoint <url> --key <oc_live_...> ' +
        '(or set DASHCLAW_BASE_URL and DASHCLAW_API_KEY). No instance yet? Run `npx @dashclaw/cli up`.',
    );
  }

  // Everything that can fail is checked before the first write.
  const python = resolvePythonCommand(pythonProbe);
  if (endpoint && apiKey) await preflight(endpoint, apiKey, { fetchImpl });

  const hooksDst = codexHooksDir(env);
  const configPath = codexConfigPath(env);
  const agentsMdPath = join(projectDir, 'AGENTS.md');

  let hookResult;
  if (checkout) {
    logger.info(`Installing DashClaw hooks → ${hooksDst}`);
    hookResult = copyHooks({ hooksSrc, hooksDst });
  } else {
    logger.info(`Downloading DashClaw hooks from ${endpoint} → ${hooksDst}`);
    await downloadHooksBundle(endpoint, hooksDst, { python, fetchImpl });
    const missing = HOOK_FILES.filter((name) => !existsSync(join(hooksDst, name)));
    if (missing.length) {
      throw new Error(`The hooks bundle from ${endpoint} is missing ${missing.join(', ')}. Update the instance and re-run.`);
    }
    hookResult = { hooksDst, files: HOOK_FILES, intelDir: HOOK_INTEL_DIR };
  }
  if (!python) logger.info(NODE_GUARD_NOTE);

  let hookEnvPath = null;
  let hookMode = null;
  if (endpoint && apiKey) {
    hookEnvPath = join(hooksDst, '.env');
    const prior = readExistingHookEnv(hookEnvPath);
    hookMode = observe ? 'observe' : (prior.hookMode || 'enforce');
    writeFileSync(
      hookEnvPath,
      buildHookEnv({
        endpoint, apiKey, agentId, hookMode,
        approvalTimeout: prior.approvalTimeout ?? 120,
        installer: 'codex',
      }),
      { mode: 0o600 },
    );
  }

  logger.info(`Merging Codex config → ${configPath}`);
  const published = checkout ? null : publishedCommand(['@dashclaw/mcp-server']);
  const notify = !checkout && includeNotify
    ? publishedCommand(['@dashclaw/cli', 'codex', 'notify'])
    : null;
  const configResult = mergeConfigToml({
    configPath,
    mcpServerPath,
    mcpCommand: published,
    mcpEnv: endpoint && apiKey ? { DASHCLAW_URL: endpoint, DASHCLAW_API_KEY: apiKey } : null,
    python,
    hooksDir: hooksDst,
    approvalPolicy,
    agentId,
    includeNotify,
    dashclawCliPath: includeNotify ? dashclawCliPath : null,
    notifyArgv: notify ? [notify.command, ...notify.args] : null,
  });
  if (configResult.neutralizedManualTables) {
    logger.warn(
      'Found a hand-written [mcp_servers.dashclaw] table outside the managed block — ' +
        'commented it out (TOML rejects duplicate tables; the managed block supersedes it).',
    );
  }
  if (configResult.neutralizedRootKeys) {
    logger.warn(
      'Found a hand-written root key the managed root-keys block also sets — ' +
        'commented it out to avoid a duplicate-key TOML error.',
    );
  }

  logger.info(`Merging governance protocol → ${agentsMdPath}`);
  const agentsResult = mergeAgentsMd({ agentsMdPath, baseUrl: endpoint || undefined });

  // codex >= 0.142 SILENTLY skips hooks it has not been told to trust, so an
  // install without this step looks governed but enforces nothing. Runs after
  // the config merge because changing a hook command changes its trust hash.
  let trustResult = { ok: false, reason: 'skipped' };
  if (trustHooks) {
    logger.info(`Trusting hooks via codex app-server hooks/list …`);
    trustResult = await autoTrustHooks({
      configPath,
      codexHome: codexHome(env),
      cwd: projectDir,
      explicitBin: codexBin,
      env,
      logger,
    });
  }

  return {
    hooks: hookResult,
    hookEnvPath,
    hookMode,
    config: { path: configPath, ...configResult },
    agentsMd: { path: agentsMdPath, ...agentsResult },
    trust: trustResult,
  };
}
