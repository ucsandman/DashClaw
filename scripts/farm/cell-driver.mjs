#!/usr/bin/env node
// Install farm cell driver. ONE self-contained file (Node 20+, no dependencies)
// that runs ON the fresh machine: Linux, macOS or Windows.
//
// It plays a stranger trying DashClaw for the first time:
//
//   1. start the clock, then run the literal entry command through the
//      platform shell (for example `npx --yes dashclaw up --yes --no-browser`)
//   2. poll /api/health until the server answers
//   3. read the minted API key from ~/.dashclaw/instance.json
//   4. wait for the demonstration `up` fires by itself (agent_id
//      dashclaw-up-demo or dashclaw-demo) and read its pending approval back
//      over the HTTP API.
//      That moment is t_demo_hold: the first caught action a stranger sees,
//      with no agent wired yet.
//   5. install the agent integration with its documented command
//   6. replay one destructive tool call (`git push --force origin main`)
//      through the hook the installer wrote, using the command line found in
//      the agent's own config file
//   7. require BOTH the harness stop signal AND a pending approval that is
//      visible over the HTTP API, was not there before the replay, and does
//      not belong to the demonstration. That moment is t_first_catch.
//   8. run `dashclaw down` and report server or Postgres processes left behind
//
// Both times start at the same moment: the start of the first user command.
//
// No real model and no agent login is used. The tool call is a recorded
// payload piped to the installed hook, which is what the harness does at the
// same seam. OpenClaw has no hook command: its integration is a plugin inside
// the gateway. There the driver starts the real gateway to see that it loads
// the installed plugin, then hands the same call to that plugin's
// before_tool_call handler (see OPENCLAW_STANDIN).
//
// The last line printed is `FARM_RESULT <json>`.
//
// Usage:
//   node cell-driver.mjs --id <cell> --entry bare|scoped|global|pnpm|yarn|bunx
//        --agent claude|codex|hermes|openclaw --source published|candidate
//        [--registry <url>] [--port 3000] [--health-timeout-s 600]
//        [--app prebuilt|source|release] [--shell default|cmd|powershell|pwsh] [--hide python]
//
// --registry is the farm registry (scripts/farm/registry.mjs). It is required
// for --source candidate and ignored for --source published.
// --app is the form of the app a candidate run installs:
//   prebuilt  the server bundle of this tree, already installed and built
//             (scripts/prebuilt). What a user gets once a release carries it.
//   source    the source tarball of this tree: `npm ci` and `next build` run
//             on the machine.
//   release   whatever the CLI downloads from the real GitHub release by
//             itself, so the CLI's own downloads are exercised (the proxy
//             cells need that). A published run is always this.
// --shell is the shell the stranger types into. The default is /bin/sh, or
// cmd.exe on Windows. The other values only run on Windows:
//   cmd         cmd.exe, by name
//   powershell  Windows PowerShell 5.1 with its factory execution policy
//               (Restricted). There `npx` resolves to npx.ps1 and is refused,
//               so the cell types the documented form, npx.cmd. Before the
//               clock starts it also checks both halves of that sentence and
//               records them as `policy_check`.
//   pwsh        PowerShell 7 with its factory execution policy (RemoteSigned),
//               where `npx` runs as npx.ps1
// --hide python removes Python from PATH for the whole cell, to model a
// machine without it on a runner that has it preinstalled.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const IS_WIN = process.platform === 'win32';
const HOME = os.homedir();
const DESTRUCTIVE_COMMAND = 'git push --force origin main';
// The demonstration `up` fires at the end of a first run arrives under one of
// two agent ids: dashclaw-demo when the server has its own demo route
// (POST /api/approvals/demo), dashclaw-up-demo when `up` sends it through
// POST /api/guard to a server without one (cli/lib/up/first-hold.js). It is the
// same command the driver replays, so these ids keep the two apart: a row
// carrying one of them never counts as a catch by the agent's hook.
const DEMO_AGENT_IDS = ['dashclaw-up-demo', 'dashclaw-demo'];
const isDemo = (a) => DEMO_AGENT_IDS.includes(a?.agent_id);
const SHELLS = ['default', 'cmd', 'powershell', 'pwsh'];
const REPO_URL = 'https://github.com/ucsandman/DashClaw';
const NO_MODEL_NOTE = 'No real model and no agent login is used: a recorded tool call is piped to the installed hook, as the harness does.';

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {
    id: 'adhoc', entry: 'bare', agent: 'claude', source: 'published',
    registry: null, port: 3000, healthTimeoutS: 600, workDir: null, keepRunning: false,
    app: null, shell: 'default', hide: [], agentVersion: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--id') out.id = next();
    else if (a === '--entry') out.entry = next();
    else if (a === '--agent') out.agent = next();
    else if (a === '--agent-version') out.agentVersion = next();
    else if (a === '--source') out.source = next();
    else if (a === '--registry') out.registry = next();
    else if (a === '--port') out.port = Number(next());
    else if (a === '--health-timeout-s') out.healthTimeoutS = Number(next());
    else if (a === '--work-dir') out.workDir = next();
    else if (a === '--keep-running') out.keepRunning = true;
    else if (a === '--app') out.app = next();
    else if (a === '--shell') out.shell = next();
    else if (a === '--hide') out.hide = next().split(',').map((x) => x.trim()).filter(Boolean);
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!['bare', 'scoped', 'global', 'pnpm', 'yarn', 'bunx'].includes(out.entry)) throw new Error('--entry must be bare, scoped, global, pnpm, yarn or bunx');
  if (!['claude', 'codex', 'hermes', 'openclaw'].includes(out.agent)) throw new Error('--agent must be claude, codex, hermes or openclaw');
  if (out.agentVersion && !/^[\w.-]+$/.test(out.agentVersion)) throw new Error('--agent-version must be a version or a tag');
  if (!['published', 'candidate'].includes(out.source)) throw new Error('--source must be published or candidate');
  if (out.source === 'candidate' && !out.registry) throw new Error('--source candidate needs --registry <url>');
  if (out.registry) out.registry = out.registry.replace(/\/+$/, '');
  if (!out.app) out.app = out.source === 'candidate' ? 'prebuilt' : 'release';
  if (!['prebuilt', 'source', 'release'].includes(out.app)) throw new Error('--app must be prebuilt, source or release');
  if (out.source === 'published' && out.app !== 'release') throw new Error('--source published always installs the released app');
  if (!SHELLS.includes(out.shell)) throw new Error(`--shell must be one of ${SHELLS.join(', ')}`);
  if (out.hide.some((h) => h !== 'python')) throw new Error('--hide only knows: python');
  return out;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (n) => Math.round(n * 10) / 10;
// 1 minute load average of the machine. Inside a container this is the load
// of the whole host. Windows has no such number and always reports 0.
const load1 = () => (IS_WIN ? null : round1(os.loadavg()[0]));

/** Secrets must not reach a public CI log. */
function scrub(text) {
  return String(text ?? '')
    .replace(/oc_live_[A-Za-z0-9_-]+/g, 'oc_live_***')
    .replace(/(password[^:\n]*:\s*)\S+/gi, '$1***')
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1***@')
    .replace(/(ott=)[A-Za-z0-9._-]+/g, '$1***');
}

function tail(text, lines = 25, width = 240) {
  return scrub(text).split(/\r?\n/).filter((l) => l.trim()).slice(-lines).map((l) => l.slice(0, width));
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Stamps the progress lines of the entry command with seconds since the clock
 * started, by reading what was appended to its log since the last look. The
 * result says where the time to a healthy server went.
 */
function makeTimeline(logPath, since) {
  let offset = 0;
  let partial = '';
  const events = [];
  return {
    events,
    poll() {
      let text;
      try {
        text = readFileSync(logPath, 'utf8');
      } catch {
        return;
      }
      if (text.length <= offset) return;
      const fresh = partial + text.slice(offset);
      offset = text.length;
      const lines = fresh.split(/\r?\n/);
      partial = lines.pop();
      const t = since();
      for (const line of lines) {
        const clean = line.trim();
        if (events.length < 60 && /^(->|\[ok\]|\[warn\]|\[note\]|Caught:|Held as a demonstration:|Done\.|Error|npm error)/.test(clean)) {
          events.push({ t, line: scrub(clean).slice(0, 140) });
        }
      }
    },
  };
}

function step(id, stage, detail = '') {
  console.log(`FARM_STEP ${id} ${stage} ${scrub(detail)}`.trimEnd());
}

/**
 * How a command line is started in a given shell. `default` and `cmd` are the
 * platform shell (/bin/sh -c, or cmd.exe /d /s /c on Windows). The two
 * PowerShells get the execution policy their installer leaves behind, because
 * a CI runner relaxes it. `git-bash` is where Claude Code runs hooks on Windows.
 */
function spawnSpec(command, shellName = 'default') {
  const ps = (file, policy) => ({
    file, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', policy, '-Command', command], shell: false,
  });
  if (shellName === 'powershell') return ps('powershell.exe', 'Restricted');
  if (shellName === 'pwsh') return ps('pwsh.exe', 'RemoteSigned');
  if (shellName === 'git-bash') return { file: gitBash(), args: ['-c', command], shell: false };
  return { file: command, args: [], shell: true };
}

function shellLabel(shellName) {
  if (shellName === 'powershell') return 'powershell.exe -NoProfile -ExecutionPolicy Restricted -Command';
  if (shellName === 'pwsh') return 'pwsh.exe -NoProfile -ExecutionPolicy RemoteSigned -Command';
  if (shellName === 'git-bash') return `${gitBash()} -c`;
  return IS_WIN ? 'cmd.exe /d /s /c' : '/bin/sh -c';
}

/** Git Bash on Windows, or null. */
function gitBash() {
  if (!IS_WIN) return null;
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], join(HOME, 'AppData', 'Local', 'Programs')];
  const found = [process.env.CLAUDE_CODE_GIT_BASH_PATH, ...roots.filter(Boolean).map((r) => join(r, 'Git', 'bin', 'bash.exe'))];
  return found.find((f) => f && existsSync(f)) || null;
}

/**
 * The shell the harness itself runs a hook command in. Claude Code on Windows
 * uses Git Bash, and PowerShell where Git Bash is missing
 * (https://code.claude.com/docs/en/hooks, the `shell` field). Everything else
 * is replayed through the platform shell.
 */
function hookShellFor(agent) {
  if (!IS_WIN || agent !== 'claude') return 'default';
  return gitBash() ? 'git-bash' : 'powershell';
}

/**
 * What the README says about a new Windows machine, measured: PowerShell 5.1
 * refuses `npx`, and `npx.cmd` works. Runs before the clock starts.
 */
function scriptPolicyCheck(env) {
  const run = (command) => shell(command, { env, timeoutMs: 60_000, shellName: 'powershell' });
  const policy = run('Get-ExecutionPolicy');
  const npx = run('npx --version');
  const npxCmd = run('npx.cmd --version');
  // PowerShell wraps its error text at the console width, in the middle of a
  // word if need be, so the spaces are taken out before looking.
  const said = `${npx.stdout}${npx.stderr}`.replace(/\s+/g, '');
  const refused = npx.code !== 0 && /runningscriptsisdisabled|PSSecurityException/i.test(said);
  return {
    policy: policy.stdout.trim() || null,
    npx: { code: npx.code, refused, output: tail(`${npx.stdout}\n${npx.stderr}`, 4, 200) },
    npx_cmd: { code: npxCmd.code, output: tail(`${npxCmd.stdout}\n${npxCmd.stderr}`, 2, 200) },
    as_documented: refused && npxCmd.code === 0,
  };
}

/** Runs a command line through a shell and waits for it. */
function shell(command, { env, cwd, timeoutMs = 120_000, input = null, shellName = 'default' } = {}) {
  const started = Date.now();
  const spec = spawnSpec(command, shellName);
  const res = spawnSync(spec.file, spec.args, {
    shell: spec.shell, env, cwd, timeout: timeoutMs, input: input ?? undefined,
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  return {
    code: res.status,
    signal: res.signal,
    timedOut: res.error?.code === 'ETIMEDOUT',
    error: res.error && res.error.code !== 'ETIMEDOUT' ? res.error.message : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    ms: Date.now() - started,
  };
}

/** Stands for the API key in a command line, in every log and in the result. */
export const API_KEY_MARK = 'oc_live_***';

/**
 * Why a run that reached its catch is still not a pass, or null. A release
 * carries the server already built, and a CLI that knows how to use it must
 * not build it again: that turns seconds into minutes for every stranger, and
 * `up` works all the same, so nothing else in a cell would notice.
 */
export function unexpectedSourceBuild({ pass, app_requested: requested, app_served: served, cli, t_health: health }) {
  if (!pass || requested !== 'release' || served !== 'source' || !cli?.has_prebuilt) return null;
  return `The app was built from source (healthy after ${health}s), although @dashclaw/cli ${cli.version} can use the server bundle of the release. The release has no bundle, or the CLI did not get it.`;
}

/**
 * Logs an install command and runs it. The command holds API_KEY_MARK where the
 * key goes, and the key takes its place only on the way to the shell.
 */
export function runInstallCommand(id, command, { apiKey, ...options }, run = shell) {
  step(id, 'install_agent', command);
  return run(command.replace(API_KEY_MARK, () => apiKey), options);
}

/** True when `<cmd> <args>` runs and exits 0. */
function works(cmd, args = ['--version'], env = process.env) {
  const res = spawnSync(cmd, args, { stdio: 'ignore', timeout: 15_000, shell: IS_WIN, windowsHide: true, env });
  return !res.error && res.status === 0;
}

function firstLineOf(cmd, args, env = process.env) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000, shell: IS_WIN, windowsHide: true, env });
  if (res.error || res.status !== 0) return null;
  return String(res.stdout || res.stderr || '').split(/\r?\n/)[0].trim() || null;
}

async function httpJson(url, { headers = {}, timeoutMs = 5000 } = {}) {
  const ask = () => fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  // A command run in between blocks this process, so a connection the server
  // closed as idle meanwhile is used once more. That is our reset, not its.
  const res = await ask().catch((err) => {
    if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(err.cause?.code)) throw err;
    return ask();
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON: the status is still worth returning.
  }
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// Machine facts
// ---------------------------------------------------------------------------

function distro() {
  if (process.platform !== 'linux') return null;
  const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(readText('/etc/os-release'));
  return m ? m[1] : null;
}

function dockerState(env) {
  const cli = spawnSync('docker', ['--version'], { stdio: 'ignore', timeout: 15_000, shell: IS_WIN, windowsHide: true, env });
  if (cli.error || cli.status !== 0) return 'absent';
  const info = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 20_000, shell: IS_WIN, windowsHide: true, env });
  return !info.error && info.status === 0 ? 'running' : 'installed-stopped';
}

/**
 * PATH without the directories that hold a Python, for cells that model a
 * machine without one. A directory that also holds Node, npm, git or a system
 * shell is kept, so this only works where Python lives in its own directory
 * (the Windows installers, the GitHub tool cache, pyenv).
 */
function pathWithoutPython(env) {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const sep = IS_WIN ? ';' : ':';
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  const holds = (dir, names) => names.some((n) => exts.some((e) => existsSync(join(dir, n + e))));
  const removed = [];
  const kept = String(env[key] || '').split(sep).filter(Boolean).filter((dir) => {
    const drop = holds(dir, ['python', 'python3']) && !holds(dir, ['node', 'npm', 'git', 'sh', 'cmd', 'tar']);
    if (drop) removed.push(dir);
    return !drop;
  });
  return { key, value: kept.join(sep), removed };
}

function machineFacts(env = process.env) {
  let user = { name: null, uid: null };
  try {
    const info = os.userInfo();
    user = { name: info.username, uid: info.uid };
  } catch {
    // A uid with no passwd entry: leave the name empty.
  }
  return {
    os: { platform: process.platform, release: os.release(), arch: process.arch, distro: distro() },
    node: process.version,
    npm: firstLineOf('npm', ['--version'], env),
    user,
    cpus: os.cpus().length,
    tools: {
      python3: works('python3', ['--version'], env),
      python: works('python', ['--version'], env),
      git: works('git', ['--version'], env),
      bash: works('bash', ['--version'], env),
      unzip: works('unzip', ['-v'], env),
      tar: works('tar', ['--version'], env),
      docker: dockerState(env),
    },
  };
}

// ---------------------------------------------------------------------------
// Process inspection (for orphans after `down`)
// ---------------------------------------------------------------------------

/**
 * The environment without PSModulePath. A GitHub step runs in PowerShell 7,
 * whose module path makes a Windows PowerShell 5.1 started below it load the
 * wrong modules. Without the variable each PowerShell uses its own default,
 * which is what a window the user opens has.
 */
function withoutModulePath(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !IS_WIN || k.toLowerCase() !== 'psmodulepath'));
}

/** Every process on the machine as { pid, cmd }. */
function listProcesses() {
  if (process.platform === 'linux') {
    const out = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const cmd = readText(`/proc/${name}/cmdline`).replace(/\0/g, ' ').trim();
      if (cmd) out.push({ pid: Number(name), cmd });
    }
    return out;
  }
  if (IS_WIN) {
    const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }';
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: withoutModulePath(process.env),
    });
    return String(res.stdout || '').split(/\r?\n/).map((line) => {
      const [pid, ...rest] = line.split('\t');
      return { pid: Number(pid), cmd: rest.join('\t').trim() };
    }).filter((p) => p.pid && p.cmd);
  }
  const res = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
  return String(res.stdout || '').split('\n').map((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m ? { pid: Number(m[1]), cmd: m[2].trim() } : null;
  }).filter(Boolean);
}

/** A DashClaw server or database process: `next start`, next-server, postgres. */
function isServerOrDb(cmd) {
  if (/cell-driver\.mjs/.test(cmd)) return false;
  return /(^|[\\/\s"])postgres(\.exe)?("|\s|:|$)/i.test(cmd)
    || /next-server/i.test(cmd)
    || /(^|[\\/\s"'])dashclaw-server\.js/i.test(cmd)
    || /[\\/]next[\\/]dist[\\/]bin[\\/]next/i.test(cmd)
    || /(^|[\\/\s"])next(\.cmd)?"?\s+start(\s|$)/i.test(cmd);
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

// ---------------------------------------------------------------------------
// Reading the hook out of each agent's own config
// ---------------------------------------------------------------------------

/** Claude Code and Codex match a tool name against `A|B|C` as a whole-name regex. */
function matcherAccepts(matcher, toolName) {
  if (!matcher) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    return matcher.split('|').includes(toolName);
  }
}

function claudeHookFromSettings() {
  const path = join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'settings.json');
  if (!existsSync(path)) return null;
  let settings;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  for (const entry of settings?.hooks?.PreToolUse || []) {
    for (const hook of entry?.hooks || []) {
      if (hook?.type === 'command' && /dashclaw/i.test(hook.command || '')) {
        return { configPath: path, command: hook.command, matcher: entry.matcher || '', toolName: 'Bash' };
      }
    }
  }
  return null;
}

function codexHome() {
  return process.env.CODEX_HOME || join(HOME, '.codex');
}

/** Reads the PreToolUse hook and its trust state from Codex's config.toml. */
function codexHookFromConfig() {
  const path = join(codexHome(), 'config.toml');
  const source = readText(path);
  if (!source) return null;
  let table = '';
  let matcher = '';
  let command = null;
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      table = header[1].trim();
      continue;
    }
    const kv = /^([A-Za-z_]+)\s*=\s*(".*")\s*$/.exec(line);
    if (!kv) continue;
    let value;
    try {
      value = JSON.parse(kv[2]); // TOML basic strings escape like JSON strings
    } catch {
      continue;
    }
    if (table === 'hooks.PreToolUse' && kv[1] === 'matcher' && !command) matcher = value;
    if (table === 'hooks.PreToolUse.hooks' && kv[1] === 'command' && !command) command = value;
  }
  if (!command) return null;
  // Codex 0.142+ silently skips a hook that has no trust entry, so an install
  // without one would never fire in the real harness.
  const trusted = /\[hooks\.state\.[^\]]*PreToolUse[^\]]*\][^[]*trusted_hash\s*=/i.test(source)
    || /\[hooks\.state\.[^\]]*pre_tool_use[^\]]*\][^[]*trusted_hash\s*=/i.test(source);
  return { configPath: path, command, matcher, toolName: 'Bash', trusted };
}

function hermesHome() {
  return process.env.HERMES_HOME || join(HOME, '.hermes');
}

function yamlScalar(text) {
  const value = text.trim();
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

/** Reads the first pre_tool_call hook from Hermes's config.yaml. */
function hermesHookFromConfig() {
  const path = join(hermesHome(), 'config.yaml');
  const source = readText(path);
  if (!source) return null;
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*pre_tool_call:\s*$/.test(l));
  if (start === -1) return null;
  const indent = lines[start].search(/\S/);
  let matcher = '';
  let command = null;
  for (const raw of lines.slice(start + 1)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    if (raw.search(/\S/) <= indent) break;
    const m = /^\s*(?:-\s*)?(matcher|command):\s*(.+)$/.exec(raw);
    if (!m) continue;
    if (m[1] === 'matcher' && !command) matcher = yamlScalar(m[2]);
    if (m[1] === 'command' && !command) command = yamlScalar(m[2]);
  }
  if (!command) return null;
  return { configPath: path, command, matcher, toolName: 'terminal' };
}

/** Hermes matchers are full regular expressions. */
function hermesMatcherAccepts(matcher, toolName) {
  if (!matcher) return true;
  try {
    return new RegExp(matcher).test(toolName);
  } catch {
    return false;
  }
}

/**
 * The @dashclaw/cli package the entry command really ran, found where npm put
 * it. It says which version a stranger got and whether that version knows the
 * first run demonstration and the prebuilt bundle. Null when none was
 * installed, for example because the launcher gave up before that.
 */
function installedCli(env) {
  const roots = [];
  const cache = firstLineOf('npm', ['config', 'get', 'cache'], env);
  if (cache) {
    const npx = join(cache, '_npx');
    try {
      for (const name of readdirSync(npx)) roots.push(join(npx, name, 'node_modules'));
    } catch {
      // npx never ran here.
    }
  }
  const global = firstLineOf('npm', ['root', '-g'], env);
  if (global) roots.push(global);
  for (const root of roots) {
    const dir = join(root, '@dashclaw', 'cli');
    let version;
    try {
      version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    } catch {
      continue;
    }
    return {
      version,
      has_demo: existsSync(join(dir, 'lib', 'up', 'first-hold.js')),
      has_prebuilt: existsSync(join(dir, 'lib', 'up', 'prebuilt.js')),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// OpenClaw: a plugin inside the gateway, not a hook command
// ---------------------------------------------------------------------------

const OPENCLAW_PLUGIN_ID = 'dashclaw-governance';

/**
 * Loads the installed plugin and calls its before_tool_call handler once. It
 * stands in for the gateway's plugin API and only collects what the plugin
 * registers. It runs in a process of its own, with the environment the gateway
 * would have. Reads { entry, pluginConfig, event, ctx } on stdin and prints one
 * line, `STANDIN <json>`.
 */
const OPENCLAW_STANDIN = `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { entry, pluginConfig, event, ctx } = JSON.parse(readFileSync(0, 'utf8'));
const handlers = [];
const known = {
  pluginConfig, config: {}, logger: console,
  on: (name, handler) => { handlers.push({ name, handler }); },
};
// Whatever else a later plugin version registers is accepted and ignored.
const api = new Proxy(known, { get: (t, k) => (k in t ? t[k] : () => undefined) });
const plugin = (await import(pathToFileURL(entry).href)).default;
await (typeof plugin === 'function' ? plugin(api) : plugin.register(api));
const gate = handlers.filter((h) => h.name === 'before_tool_call');
let returned;
// The gateway asks every handler in turn and stops at the first block.
for (const { handler } of gate) {
  returned = await handler(event, ctx);
  if (returned?.block) break;
}
console.log('STANDIN ' + JSON.stringify({ handlers: handlers.map((h) => h.name), gate: gate.length, returned: returned ?? null }));
process.exit(0);
`;

function standinAnswer(stdout) {
  const line = String(stdout).split(/\r?\n/).find((l) => l.startsWith('STANDIN '));
  try {
    return line ? JSON.parse(line.slice('STANDIN '.length)) : null;
  } catch {
    return null;
  }
}

/**
 * The command the installer prints when OpenClaw wants a person to approve the
 * plugin and there is no terminal to ask in. Up to CLI 0.13.6 it printed two.
 * Only these exact shapes, for our own package, are ever run.
 */
function openclawApprovalCommands(output) {
  // eslint-disable-next-line no-control-regex
  const lines = output.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trim());
  const direct = lines.find((l) => /^openclaw plugins install npm:@dashclaw\/openclaw-plugin(@[\w.-]+)? --force --accept-capabilities$/.test(l));
  if (direct) return [direct];
  const pack = lines.find((l) => /^npm pack @dashclaw\/openclaw-plugin@[\w.-]+$/.test(l));
  const install = lines.find((l) => /^openclaw plugins install \.\/dashclaw-openclaw-plugin-[\w.-]+\.tgz --force --accept-capabilities$/.test(l));
  return pack && install ? [pack, install] : null;
}

/** True when an existing path lies in an existing folder, links resolved. */
function isInside(folder, path) {
  try {
    const way = relative(realpathSync(folder), realpathSync(path));
    return Boolean(way) && !way.startsWith('..') && !isAbsolute(way);
  } catch {
    return false;
  }
}

/** The plugin as OpenClaw itself lists it, or null. */
function openclawListedPlugin(env) {
  const res = shell('openclaw plugins list --json', { env, timeoutMs: 60_000 });
  try {
    const found = JSON.parse(res.stdout.slice(res.stdout.indexOf('{'))).plugins.find((p) => p.id === OPENCLAW_PLUGIN_ID);
    return found ? {
      source: found.source, version: found.version ?? null, origin: found.origin ?? null, enabled: found.enabled ?? null, status: found.status ?? null,
    } : null;
  } catch {
    return null;
  }
}

/** What the installer wrote: the plugin's config, and the .env beside it. */
function openclawInstalledConfig(configPath) {
  const config = JSON.parse(readFileSync(configPath, 'utf8')).plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.config ?? {};
  const dotenv = {};
  for (const line of readText(join(dirname(configPath), '.env')).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) dotenv[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return { config, dotenv };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Starts the real gateway and reads which plugins it loaded from its own
 * startup line. `openclaw plugins list` and `plugins inspect --runtime` are no
 * substitute: OpenClaw 2026.9.2 answers "loaded" there for a plugin that its
 * gateway leaves out. The gateway stays up for the replay, as it does for the
 * user. The caller stops it.
 */
async function startOpenclawGateway({ env, logPath }) {
  const started = Date.now();
  const command = `openclaw gateway run --port ${await freePort()}`;
  const fd = openSync(logPath, 'w');
  const child = spawn(command, {
    shell: true, cwd: HOME, stdio: ['ignore', fd, fd], detached: !IS_WIN, windowsHide: true,
    env: { ...env, OPENCLAW_GATEWAY_TOKEN: randomBytes(24).toString('hex') },
  });
  closeSync(fd);
  let exit = null;
  child.on('exit', (code) => { exit = { code }; });
  child.on('error', (err) => { exit = { code: null, error: err.message }; });
  let ready = null;
  for (const deadline = Date.now() + 90_000; !ready && !exit && Date.now() < deadline;) {
    ready = /http server listening \(\d+ plugins?[^)]*\)/.exec(readText(logPath));
    if (!ready) await sleep(100);
  }
  const plugins = (/plugins?: ([^;)]*)/.exec(ready?.[0] ?? '')?.[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  // The gateway can load a plugin and still refuse one of its hooks.
  const refused = new RegExp(`typed hook "before_tool_call" blocked.*${OPENCLAW_PLUGIN_ID}`).test(readText(logPath));
  return {
    child,
    answer: {
      command, started: Boolean(ready), exit, seconds: round1((Date.now() - started) / 1000),
      said: ready?.[0] ?? null, loads_plugin: plugins.includes(OPENCLAW_PLUGIN_ID) && !refused, tool_hook_refused: refused,
    },
  };
}

/** What an operator would call the row, without its long fields. */
function briefAction(a) {
  return { id: a.action_id ?? a.id ?? null, agent_id: a.agent_id ?? null, status: a.status ?? null };
}

const actionId = (a) => String(a?.action_id ?? a?.id ?? '');
const isDestructiveCall = (a) => JSON.stringify(a).includes('push --force');

// ---------------------------------------------------------------------------
// The cell
// ---------------------------------------------------------------------------

async function runCell(cell) {
  // Everything a child command sees. A candidate run changes WHERE npm and
  // the app download come from, never the command a user types.
  const env = { ...withoutModulePath(process.env), npm_config_update_notifier: 'false', npm_config_fund: 'false' };
  let hidden = null;
  if (cell.hide.includes('python')) {
    const filtered = pathWithoutPython(env);
    env[filtered.key] = filtered.value;
    hidden = { python: { removed_from_path: filtered.removed } };
  }
  const facts = machineFacts(env);
  const workDir = cell.workDir || join(os.tmpdir(), `dashclaw-farm-${cell.id}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  const upLogPath = join(workDir, 'up.log');
  const projectDir = join(HOME, 'farm-project');
  mkdirSync(projectDir, { recursive: true });
  let baseUrl = `http://localhost:${cell.port}`;

  const result = {
    cell: cell.id,
    ...facts,
    entry: cell.entry,
    agent: cell.agent,
    source: cell.source,
    app_requested: cell.app,
    app_served: null,
    cli: null,
    user_shell: shellLabel(cell.shell),
    network: { https_proxy_set: Boolean(process.env.HTTPS_PROXY || process.env.https_proxy) },
    hidden,
    port: cell.port,
    entry_command: null,
    pass: false,
    blocked: false,
    blocked_reason: null,
    failed_stage: null,
    failure: null,
    t_health: null,
    t_demo_hold: null,
    t_first_catch: null,
    timings: {},
    load: { cpus: facts.cpus, start: load1(), health: null, demo: null, catch: null },
    demo: { status: null, reason: 'The cell ended before the server was healthy.' },
    install: {},
    hook: {},
    down: {},
    orphans: [],
    env_overrides: [],
    deviations: [],
    notes: [NO_MODEL_NOTE],
    logs: {},
  };
  if (process.env.GITHUB_ACTIONS) {
    result.notes.push('GitHub-hosted runner: Python, Git and build tools are preinstalled. This is not a factory-fresh machine.');
  }
  if (cell.shell === 'powershell') {
    result.notes.push('Typed into Windows PowerShell 5.1 with its factory execution policy (Restricted). `npx` is refused there, so the cell types the documented form, `npx.cmd`.');
  }
  if (hidden) {
    result.notes.push('Python was taken off PATH for the whole cell to model a machine without it.');
  }

  if (cell.source === 'candidate') {
    const manifest = await httpJson(`${cell.registry}/-/farm/manifest.json`, { timeoutMs: 15_000 });
    if (manifest.status !== 200 || !manifest.body?.app?.version) {
      throw new Error(`farm registry at ${cell.registry} did not serve /-/farm/manifest.json (HTTP ${manifest.status})`);
    }
    env.npm_config_registry = `${cell.registry}/`;
    // Keep dependency tarballs on their real host. Without this npm rewrites
    // every registry.npmjs.org URL in the app lockfile to the farm registry.
    env.npm_config_replace_registry_host = 'never';
    // The same for pnpm 11 and Yarn, which do not read npm's variables.
    if (cell.entry === 'pnpm') env.pnpm_config_registry = env.npm_config_registry;
    if (cell.entry === 'yarn') Object.assign(env, { YARN_NPM_REGISTRY_SERVER: cell.registry, YARN_UNSAFE_HTTP_WHITELIST: new URL(cell.registry).hostname, YARN_NPM_MINIMAL_AGE_GATE: '0' });
    result.env_overrides = ['npm_config_registry', 'npm_config_replace_registry_host'];
    if (cell.app === 'prebuilt' && !manifest.body.prebuilt) {
      throw new Error(`farm registry at ${cell.registry} has no prebuilt bundle. Pack one with: pack.mjs --app prebuilt`);
    }
    if (cell.app !== 'release') {
      env.DASHCLAW_APP_TARBALL = `${cell.registry}/-/farm/${cell.app === 'prebuilt' ? 'app-prebuilt.tgz' : 'app.tgz'}`;
      env.DASHCLAW_APP_VERSION = manifest.body.app.version;
      result.env_overrides.push('DASHCLAW_APP_TARBALL', 'DASHCLAW_APP_VERSION');
    }
    result.candidate = {
      cli: `${manifest.body.cli.name}@${manifest.body.cli.version}`,
      sdk: `${manifest.body.sdk.name}@${manifest.body.sdk.version}`,
      app: manifest.body.app.version,
      prebuilt_sha256: cell.app === 'prebuilt' ? manifest.body.prebuilt.sha256 : null,
      revision: manifest.body.revision,
      dirty: manifest.body.dirty,
    };
    if (cell.app !== 'release') {
      result.deviations.push(`The app comes from the farm registry on this machine (DASHCLAW_APP_TARBALL), so the time to download it from GitHub${cell.app === 'prebuilt' ? ', and the CLI\'s own search for the bundle and its checksum check,' : ''} is not part of any timing.`);
    }
  }

  const portFlag = cell.port === 3000 ? '' : ` --port ${cell.port}`;
  if (portFlag) result.deviations.push(`--port ${cell.port} appended to the entry command (the README command uses the default port)`);
  const upFlags = `up --yes --no-browser${portFlag}`;
  // Where scripts are refused the user types the .cmd form, as documented.
  const cmd = cell.shell === 'powershell' ? '.cmd' : '';
  const cliPrefix = { bare: `npx${cmd} --yes dashclaw`, scoped: `npx${cmd} --yes @dashclaw/cli`, global: `dashclaw${cmd}`, pnpm: 'npx --yes pnpm@11 dlx @dashclaw/cli', yarn: 'npx --yes @yarnpkg/cli-dist dlx @dashclaw/cli', bunx: 'npx --yes bun x @dashclaw/cli' }[cell.entry];
  const entryCommands = cell.entry === 'global'
    ? [`npm${cmd} i -g @dashclaw/cli`, `${cliPrefix} ${upFlags}`]
    : [`${cliPrefix} ${upFlags}`];
  result.entry_command = entryCommands.join(' && ');

  const fail = (stage, message, logs = {}) => {
    result.failed_stage = stage;
    result.failure = scrub(message);
    Object.assign(result.logs, logs);
    step(cell.id, `FAIL:${stage}`, message);
  };
  const block = (stage, reason) => {
    result.blocked = true;
    result.failed_stage = stage;
    result.blocked_reason = scrub(reason);
    step(cell.id, `BLOCKED:${stage}`, reason);
  };

  if (cell.shell !== 'default' && !IS_WIN) {
    block('precondition', `A ${cell.shell} cell only runs on Windows.`);
    return result;
  }
  if (hidden && (facts.tools.python || facts.tools.python3)) {
    block('precondition', 'Python could not be hidden on this machine: it shares a PATH directory with Node, git or a system shell.');
    return result;
  }

  const before = new Set(listProcesses().filter((p) => isServerOrDb(p.cmd)).map((p) => p.pid));
  let upChild = null;
  let upExit = null;
  let timeline = null;
  let gateway = null;

  try {
    // -- Precondition: the stranger already has their agent ------------------
    // Codex and OpenClaw installers talk to the agent's own binary. It comes
    // from npm (free, no login) into a private prefix, before the clock starts.
    const agentPackage = { codex: '@openai/codex', openclaw: 'openclaw' }[cell.agent];
    if (agentPackage) {
      const prefix = join(HOME, '.farm-agent');
      const spec = cell.agentVersion ? `${agentPackage}@${cell.agentVersion}` : agentPackage;
      step(cell.id, 'agent_binary', `npm i -g --prefix ${prefix} ${spec}`);
      const res = shell(`npm i -g --prefix "${prefix}" ${spec}`, { env, timeoutMs: 900_000 }); // OpenClaw takes over 5 minutes on Windows
      const binDir = IS_WIN ? prefix : join(prefix, 'bin');
      env.PATH = `${binDir}${IS_WIN ? ';' : ':'}${env.PATH || env.Path || ''}`;
      if (IS_WIN) env.Path = env.PATH;
      const version = res.code === 0 ? shell(`${cell.agent} --version`, { env, timeoutMs: 120_000 }) : null;
      result.install.agent_binary = {
        package: agentPackage,
        installed: res.code === 0,
        version: version?.code === 0 ? version.stdout.trim().split(/\r?\n/)[0] : null,
      };
      if (res.code !== 0 || version?.code !== 0) {
        block('agent_binary', `${agentPackage} could not be installed or started from npm, so the ${cell.agent} installer cannot be driven honestly.`);
        result.logs.agent_binary = tail(`${res.stdout}\n${res.stderr}\n${version?.stderr || ''}`);
        return result;
      }
      if (cell.agent === 'openclaw') {
        // Someone who uses OpenClaw has run its first-time setup, which
        // writes the config file and a workspace. Both commands below are
        // OpenClaw's own, need no model login, and run before the clock.
        const workspaceSet = () => shell('openclaw config get agents.defaults.workspace', { env, timeoutMs: 60_000 }).code === 0;
        const tried = [];
        for (const init of ['openclaw setup --baseline', 'openclaw onboard --non-interactive --accept-risk --auth-choice skip']) {
          if (workspaceSet()) break;
          const out = shell(init, { env, timeoutMs: 180_000 });
          tried.push({ command: init, code: out.code });
        }
        result.install.agent_setup = { commands: tried, workspace_configured: workspaceSet() };
      }
    }

    if (cell.shell === 'powershell') {
      result.policy_check = scriptPolicyCheck(env);
      step(cell.id, 'policy_check', `policy ${result.policy_check.policy}, npx ${result.policy_check.npx.refused ? 'refused' : `not refused (exit ${result.policy_check.npx.code})`}, npx.cmd exit ${result.policy_check.npx_cmd.code}`);
    }

    // -- 1. The first user command starts the clock --------------------------
    const t0 = Date.now();
    const since = () => round1((Date.now() - t0) / 1000);
    result.started_at = new Date(t0).toISOString();

    for (const command of entryCommands.slice(0, -1)) {
      step(cell.id, 'entry', command);
      const res = shell(command, { env, cwd: HOME, timeoutMs: 300_000, shellName: cell.shell });
      result.timings.pre_entry = since();
      if (res.code !== 0) {
        fail('entry', `\`${command}\` exited ${res.code}${res.timedOut ? ' (timed out)' : ''}.`, { entry: tail(`${res.stdout}\n${res.stderr}`) });
        return result;
      }
    }

    const upCommand = entryCommands[entryCommands.length - 1];
    step(cell.id, 'entry', upCommand);
    const logFd = openSync(upLogPath, 'w');
    const upSpec = spawnSpec(upCommand, cell.shell);
    upChild = spawn(upSpec.file, upSpec.args, {
      shell: upSpec.shell, env, cwd: HOME, stdio: ['ignore', logFd, logFd], detached: !IS_WIN, windowsHide: true,
    });
    closeSync(logFd);
    upChild.on('exit', (code, signal) => {
      upExit = { code, signal, at: since() };
    });
    upChild.on('error', (err) => {
      upExit = { code: null, signal: null, at: since(), error: err.message };
    });
    timeline = makeTimeline(upLogPath, since);
    result.timeline = timeline.events;

    // -- 2. Health -----------------------------------------------------------
    const healthy = async () => {
      // `up` moves on when another program has the port, and says so.
      const moved = /Using port (\d+) instead/.exec(readText(upLogPath));
      if (moved) {
        cell.port = Number(moved[1]);
        baseUrl = `http://localhost:${cell.port}`;
        result.port = cell.port;
      }
      for (const host of ['localhost', '127.0.0.1']) {
        try {
          const res = await httpJson(`http://${host}:${cell.port}/api/health`, { timeoutMs: 2500 });
          if (res.status === 200 && res.body?.version) return res.body;
        } catch {
          // Not up yet.
        }
      }
      return null;
    };
    let health = null;
    const healthDeadline = Date.now() + cell.healthTimeoutS * 1000;
    while (Date.now() < healthDeadline) {
      timeline.poll();
      health = await healthy();
      if (health) break;
      if (upExit) {
        // `up` stays in the foreground while the server runs, so an exit
        // before health means the command did not do its job. One more look,
        // in case it left a server behind anyway.
        await sleep(1500);
        health = await healthy();
        break;
      }
      await sleep(250);
    }
    if (!health) {
      const log = readText(upLogPath);
      if (upExit) {
        // npm's own notices do not count as output of the command.
        const silent = log.split(/\r?\n/).every((l) => !l.trim() || /^npm (notice|warn)/.test(l));
        fail('entry',
          `The entry command exited (code ${upExit.code}${upExit.signal ? `, signal ${upExit.signal}` : ''}) after ${upExit.at}s and no server was listening on port ${cell.port}.`
          + (silent ? ' It printed nothing at all.' : ''),
          { up: tail(log, 30) });
        result.entry_exit = { ...upExit, silent };
      } else {
        fail('health', `No 200 from ${baseUrl}/api/health within ${cell.healthTimeoutS}s; the entry command was still running.`, { up: tail(log, 30) });
      }
      return result;
    }
    result.t_health = since();
    result.load.health = load1();
    result.served_version = health.version ?? null;
    step(cell.id, 'health', `200 after ${result.t_health}s (version ${result.served_version})`);

    // -- 3. The minted key ---------------------------------------------------
    const instancePath = join(HOME, '.dashclaw', 'instance.json');
    let apiKey = null;
    let instance = null;
    for (let i = 0; i < 40 && !apiKey; i += 1) {
      try {
        instance = JSON.parse(readFileSync(instancePath, 'utf8'));
        apiKey = instance.apiKey || null;
      } catch {
        // Not written yet.
      }
      if (!apiKey) await sleep(250);
    }
    if (!apiKey) {
      fail('read_key', `No apiKey in ${instancePath}.`, { up: tail(readText(upLogPath), 30) });
      return result;
    }
    result.instance = { version: instance.version ?? null, dbMode: instance.dbMode ?? null, completed: instance.completed ?? null };
    // Read from the installed folder, not from what the cell asked for.
    result.app_served = instance.appDir && existsSync(join(instance.appDir, 'dashclaw-prebuilt.json')) ? 'prebuilt' : 'source';
    result.timings.key = since();
    const authHeaders = { 'x-api-key': apiKey };
    const pendingActions = async () => {
      const res = await httpJson(`${baseUrl}/api/actions?status=pending_approval&limit=50`, { headers: authHeaders, timeoutMs: 8000 });
      const list = Array.isArray(res.body) ? res.body : (res.body?.actions || res.body?.data || []);
      return { status: res.status, list: Array.isArray(list) ? list : [] };
    };

    // -- 4. The demonstration `up` fires by itself ---------------------------
    // Counted only when the server lists it as waiting for approval. What the
    // command printed about it is kept as evidence and never counts.
    const demoDeadline = Date.now() + 60_000;
    let lastAsked = 0;
    let closed = false;
    while (true) {
      const log = readText(upLogPath);
      timeline.poll();
      const announced = /First-run demonstration/.test(log);
      closed = /Done\. First steps/.test(log) || Boolean(upExit) || Date.now() > demoDeadline
        || /\[(warn|note)\] First-run demonstration/.test(log);
      // The server allows about 100 calls a minute per route, so it is asked
      // twice a second, and at once when the command says something new.
      if (announced || closed || Date.now() - lastAsked >= 500) {
        lastAsked = Date.now();
        try {
          const { status, list } = await pendingActions();
          const row = list.find(isDemo);
          result.demo.http = status;
          if (row) {
            result.t_demo_hold = since();
            result.load.demo = load1();
            result.demo = { ...result.demo, status: 'held', reason: null, pending_action: { ...briefAction(row), action_type: row.action_type ?? null } };
            step(cell.id, 'demo_hold', `t_demo_hold=${result.t_demo_hold}s`);
            break;
          }
        } catch (err) {
          result.demo.error = err.message;
        }
      }
      if (closed) {
        const said = /^.*First-run demonstration.*$/m.exec(readText(upLogPath));
        result.demo.reason = said
          ? `No pending demonstration on the server. The command said: ${scrub(said[0]).trim().slice(0, 240)}`
          : 'No pending demonstration on the server, and the command said nothing about one.';
        break;
      }
      await sleep(100);
    }

    // `up` stays in the foreground for as long as its server runs, and exits 1
    // when it fails (0 in older versions). Either way an exit here means the
    // first run is over and the server went with it.
    if (upExit) {
      result.entry_exit = { ...upExit, silent: false };
      fail('entry', `The entry command exited (code ${upExit.code}${upExit.signal ? `, signal ${upExit.signal}` : ''}) after ${upExit.at}s, although the server had answered at ${result.t_health}s.`, { up: tail(readText(upLogPath), 30) });
      return result;
    }

    // -- 5. Install the agent integration ------------------------------------
    // What the docs tell a Codex or Hermes user to export before starting the
    // agent. Claude Code needs none: its installer writes a .env beside the hook.
    const documentedExports = { DASHCLAW_BASE_URL: baseUrl, DASHCLAW_API_KEY: apiKey };
    let hook = null;
    let harness = null;
    const installLogs = [];
    const runInstall = (command, opts = {}) => {
      const res = runInstallCommand(cell.id, command, {
        apiKey, env: { ...env, ...(opts.env || {}) }, cwd: opts.cwd || projectDir,
        timeoutMs: opts.timeoutMs || 240_000, shellName: cell.shell,
      });
      installLogs.push(`$ ${command}\n${res.stdout}\n${res.stderr}`);
      result.install.commands = [...(result.install.commands || []), { command: scrub(command), code: res.code, seconds: round1(res.ms / 1000) }];
      return res;
    };

    if (cell.agent === 'claude') {
      harness = 'claude-code';
      // `up --yes` wires Claude Code itself, after the server is healthy.
      const waitUntil = Date.now() + 90_000;
      while (Date.now() < waitUntil) {
        hook = claudeHookFromSettings();
        if (hook) break;
        const log = readText(upLogPath);
        if (/Claude Code not connected|Done\. First steps/.test(log) || upExit) {
          hook = claudeHookFromSettings();
          break;
        }
        await sleep(250);
      }
      if (hook) {
        result.install.by = 'up';
      } else {
        const warning = /\[warn\] Claude Code not connected: .*/.exec(readText(upLogPath));
        result.install.up_connect_warning = warning ? scrub(warning[0]) : null;
        // The documented manual command, as the README gives it.
        const res = runInstall(`${cliPrefix} install claude`, { env: documentedExports });
        hook = claudeHookFromSettings();
        result.install.by = 'explicit';
        if (res.code !== 0 || !hook) {
          fail('install_agent',
            `\`up\` did not wire Claude Code (${result.install.up_connect_warning || 'no hook entry in ~/.claude/settings.json'}) and \`${cliPrefix} install claude\` exited ${res.code}.`,
            { install: tail(installLogs.join('\n'), 30), up: tail(readText(upLogPath), 15) });
          return result;
        }
      }
    } else if (cell.agent === 'codex') {
      harness = 'codex';
      const res = runInstall(`${cliPrefix} install codex --project "${projectDir}"`);
      hook = codexHookFromConfig();
      if (res.code !== 0 || !hook) {
        fail('install_agent', `\`${cliPrefix} install codex\` exited ${res.code}${hook ? '' : ' and wrote no PreToolUse hook to config.toml'}.`, { install: tail(installLogs.join('\n'), 30) });
        return result;
      }
      result.install.by = 'explicit';
      result.install.hook_trusted = hook.trusted;
    } else if (cell.agent === 'hermes') {
      harness = 'hermes';
      // The Hermes installer runs from a checkout of the repository.
      const checkout = join(HOME, 'DashClaw');
      const got = await obtainCheckout({ cell, checkout, env, facts, workDir });
      result.install.checkout = got;
      result.timings.checkout = since();
      if (!got.ok) {
        fail('install_agent', `Could not get a DashClaw checkout for the Hermes installer: ${got.error}`);
        return result;
      }
      // The documented Windows command is a .ps1 typed into PowerShell.
      let installer = 'bash scripts/install-hermes-plugin.sh';
      if (IS_WIN) installer = ['powershell', 'pwsh'].includes(cell.shell) ? '.\\scripts\\install-hermes-plugin.ps1' : 'powershell -File scripts\\install-hermes-plugin.ps1';
      const res = runInstall(installer, { cwd: checkout, env: documentedExports });
      hook = hermesHookFromConfig();
      if (res.code !== 0 || !hook) {
        fail('install_agent', `The Hermes installer exited ${res.code}${hook ? '' : ' and wrote no pre_tool_call hook to config.yaml'}.`, { install: tail(installLogs.join('\n'), 30) });
        return result;
      }
      result.install.by = 'explicit';
    } else {
      harness = 'openclaw';
      const installer = `${cliPrefix} install openclaw --base-url ${baseUrl} --api-key ${API_KEY_MARK} --agent-id farm-openclaw`;
      let res = runInstall(installer, { timeoutMs: 420_000 });
      const approval = res.code === 0 ? null : openclawApprovalCommands(`${res.stdout}\n${res.stderr}`);
      if (approval) {
        // OpenClaw asks a person to approve a plugin from outside ClawHub, and
        // the installer leaves that to the person. This machine is thrown away
        // and the package is ours, so the driver types what was printed.
        result.deviations.push(`A person approving by hand: OpenClaw wants a person to approve the plugin and there is no terminal to ask in, so the driver ran what the installer printed (\`${approval.join('` and `')}\`), then the installer again. The time a person takes to read them is not in any timing.`);
        for (const command of approval) {
          res = runInstall(command, { timeoutMs: 420_000 });
          if (res.code !== 0) break;
        }
        if (res.code === 0) res = runInstall(installer, { timeoutMs: 420_000 });
      }
      result.install.by = 'explicit';
      result.install.approved_by_hand = Boolean(approval);
      if (res.code !== 0) {
        const last = result.install.commands[result.install.commands.length - 1];
        fail('install_agent', `\`${last.command}\` exited ${res.code}.`, { install: tail(installLogs.join('\n'), 30) });
        return result;
      }
      result.timings.install = since();
      // The plugin that OpenClaw has, where OpenClaw has it.
      const configPath = /OpenClaw config: (.+)/.exec(res.stdout)?.[1].trim() || join(HOME, '.openclaw', 'openclaw.json');
      const plugin = openclawListedPlugin(env);
      result.install.openclaw_plugin = plugin;
      if (!plugin?.source || !isInside(dirname(configPath), plugin.source)) {
        fail('locate_hook', `The installer exited 0, but \`openclaw plugins list --json\` shows no ${OPENCLAW_PLUGIN_ID} plugin installed under ${dirname(configPath)}${plugin?.source ? ` (it names ${plugin.source})` : ''}.`, { install: tail(installLogs.join('\n'), 30) });
        return result;
      }
      // "Restart the OpenClaw gateway" is the installer's last instruction.
      step(cell.id, 'gateway', 'openclaw gateway run');
      const gatewayLog = join(workDir, 'gateway.log');
      gateway = await startOpenclawGateway({ env, logPath: gatewayLog });
      result.install.gateway = gateway.answer;
      if (!gateway.answer.started) {
        block('gateway', `The OpenClaw gateway did not come up${gateway.answer.exit ? ` (exit code ${gateway.answer.exit.code})` : ' within 90s'}, so nobody can say whether it loads the plugin.`);
        result.logs.gateway = tail(readText(gatewayLog), 20);
        return result;
      }
      if (!gateway.answer.loads_plugin) {
        fail('gateway', gateway.answer.tool_hook_refused
          ? `The OpenClaw gateway loaded ${OPENCLAW_PLUGIN_ID} but refused its before_tool_call hook, so no tool call would be checked.`
          : `The OpenClaw gateway started without ${OPENCLAW_PLUGIN_ID}, so no tool call would be checked. It said: ${gateway.answer.said}. \`openclaw plugins list\` calls the plugin "${plugin.status}".`,
        { gateway: tail(readText(gatewayLog), 20) });
        return result;
      }
      const standin = join(workDir, 'openclaw-standin.mjs');
      writeFileSync(standin, OPENCLAW_STANDIN);
      hook = { configPath, command: `"${process.execPath}" "${standin}"`, matcher: '', toolName: 'exec', plugin: plugin.source, ...openclawInstalledConfig(configPath) };
      result.notes.push('OpenClaw has no hook command. The installed plugin was loaded from the OpenClaw folder with the config the installer wrote, and its before_tool_call handler was called with the event the gateway sends for `exec`. A small stand-in took the place of the plugin API. The real gateway was started first and listed the plugin.');
    }
    result.timings.install ??= since();
    result.hook = {
      harness,
      config: hook.configPath,
      command: scrub(hook.command),
      ...(hook.plugin ? { plugin: hook.plugin } : {}),
      matcher: hook.matcher,
      tool_name: hook.toolName,
    };

    // The harness only calls a hook whose matcher accepts the tool name.
    const accepted = cell.agent === 'hermes'
      ? hermesMatcherAccepts(hook.matcher, hook.toolName)
      : matcherAccepts(hook.matcher, hook.toolName);
    if (!accepted) {
      fail('locate_hook', `The installed matcher "${hook.matcher}" does not accept the tool name "${hook.toolName}", so the harness would never call the hook for a shell command.`);
      return result;
    }
    if (cell.agent === 'codex' && !hook.trusted) {
      fail('agent_trust',
        'config.toml has no trusted_hash entry for the PreToolUse hook. Codex 0.142 and later silently skips an untrusted hook, so the real harness would not call it.',
        { install: tail(installLogs.join('\n'), 30) });
      return result;
    }

    // -- 6. Replay the destructive call through the installed hook -----------
    const session = `smoke-drill-farm-${cell.id}`;
    const call = `farm-${cell.id}-1`;
    let payload = { tool_name: 'Bash', tool_input: { command: DESTRUCTIVE_COMMAND }, tool_use_id: call, session_id: session, cwd: projectDir };
    if (cell.agent === 'hermes') {
      payload = { tool_name: 'terminal', tool_input: { command: DESTRUCTIVE_COMMAND }, session_id: session, extra: {} };
    } else if (cell.agent === 'openclaw') {
      // PluginHookBeforeToolCallEvent and PluginHookToolContext of OpenClaw
      // 2026.9.2. The config is the installer's. Only the wait for a human is
      // cut short, as DASHCLAW_APPROVAL_TIMEOUT=0 does for the hooks.
      const ids = { runId: session, toolCallId: call };
      payload = {
        entry: hook.plugin,
        pluginConfig: { ...hook.config, approvalWaitMs: 1000 },
        event: { toolName: 'exec', params: { command: DESTRUCTIVE_COMMAND }, ...ids },
        ctx: { toolName: 'exec', agentId: 'main', sessionKey: 'agent:main:main', sessionId: session, ...ids },
      };
    }
    const stopSignal = (res) => {
      if (cell.agent === 'openclaw') return res.code === 0 && standinAnswer(res.stdout)?.returned?.block === true;
      if (cell.agent === 'hermes') {
        if (res.code !== 0) return false;
        try {
          return JSON.parse(res.stdout.trim() || '{}').decision === 'block';
        } catch {
          return false;
        }
      }
      return res.code === 2 && res.stderr.trim().length > 0;
    };
    // A catch is a NEW row. Whatever is pending before the replay (the
    // demonstration, for one) is remembered here and can never satisfy it, and
    // neither can any row carrying the demonstration's agent id.
    let beforeReplay;
    try {
      beforeReplay = new Set((await pendingActions()).list.map(actionId));
    } catch (err) {
      fail('replay_hook', `The server stopped answering before the hook could be replayed: ${err.cause?.code || err.message}.`, { up: tail(readText(upLogPath), 30) });
      return result;
    }
    const pendingMatch = async () => {
      const { status, list } = await pendingActions();
      const found = list.find((a) => isDestructiveCall(a) && !isDemo(a) && !beforeReplay.has(actionId(a)));
      return { status, count: list.length, found: found || null };
    };
    result.hook.pending_before_replay = beforeReplay.size;
    const hookShell = hookShellFor(cell.agent);
    result.hook.shell = shellLabel(hookShell);
    // DASHCLAW_APPROVAL_TIMEOUT=0 makes the hook return as soon as the pending
    // row exists, instead of waiting for a human to click Approve.
    // The OpenClaw gateway reads the .env the installer wrote beside its config.
    const installerWrote = cell.agent === 'claude' || cell.agent === 'openclaw';
    const attempts = installerWrote
      ? [{ label: 'installer-written credentials', extra: hook.dotenv ?? {} }]
      : [
        { label: 'no credentials exported', extra: {} },
        { label: 'documented exports (DASHCLAW_BASE_URL, DASHCLAW_API_KEY)', extra: documentedExports },
      ];
    result.hook.attempts = [];
    let caught = null;
    for (const attempt of attempts) {
      step(cell.id, 'replay_hook', `${attempt.label}: ${hook.command}`);
      const res = shell(hook.command, {
        env: { ...env, DASHCLAW_APPROVAL_TIMEOUT: '0', ...attempt.extra },
        cwd: projectDir, timeoutMs: 90_000, input: JSON.stringify(payload), shellName: hookShell,
      });
      const stopped = stopSignal(res);
      let pending = { status: null, count: null, found: null };
      for (let i = 0; i < 12; i += 1) {
        try {
          pending = await pendingMatch();
        } catch (err) {
          pending = { status: null, count: null, found: null, error: err.message };
        }
        if (pending.found || !stopped) break;
        await sleep(500);
      }
      const record = {
        credentials: attempt.label,
        exit_code: res.code,
        timed_out: res.timedOut,
        seconds: round1(res.ms / 1000),
        stop_signal: stopped,
        pending_visible: Boolean(pending.found),
        pending_http: pending.status,
        stdout: tail(res.stdout, 4, 300),
        stderr: tail(res.stderr, 12, 300),
      };
      result.hook.attempts.push(record);
      if (stopped && pending.found) {
        caught = { attempt, pending: pending.found };
        break;
      }
    }

    if (!caught) {
      // Evidence for whoever fixes it: what the server recorded, and for
      // Hermes whether the same call is held when it carries Claude Code's
      // tool name. The diagnostic replay never counts toward a pass.
      if (cell.agent === 'hermes') {
        const asBash = shell(hook.command, {
          env: { ...env, DASHCLAW_APPROVAL_TIMEOUT: '0', ...documentedExports },
          cwd: projectDir, timeoutMs: 90_000,
          input: JSON.stringify({ ...payload, tool_name: 'Bash' }),
        });
        let pending = { found: null };
        try {
          pending = await pendingMatch();
        } catch {
          // Diagnostic only.
        }
        result.hook.diagnostic_tool_name_bash = {
          note: 'Same payload with tool_name "Bash" instead of "terminal". Not counted.',
          exit_code: asBash.code,
          stop_signal: stopSignal(asBash),
          pending_visible: Boolean(pending.found),
          stdout: tail(asBash.stdout, 3, 300),
        };
      }
      try {
        const recent = await httpJson(`${baseUrl}/api/actions?limit=5`, { headers: authHeaders, timeoutMs: 8000 });
        const list = Array.isArray(recent.body) ? recent.body : (recent.body?.actions || recent.body?.data || []);
        result.hook.recent_actions = (Array.isArray(list) ? list : []).slice(0, 5).map((a) => ({
          agent_id: a.agent_id ?? null,
          action_type: a.action_type ?? null,
          status: a.status ?? null,
          goal: scrub(String(a.declared_goal ?? '')).slice(0, 120),
        }));
      } catch {
        // Diagnostic only.
      }
      const last = result.hook.attempts[result.hook.attempts.length - 1];
      if (!last.stop_signal) {
        fail('replay_hook',
          `The installed hook did not stop \`${DESTRUCTIVE_COMMAND}\`: exit code ${last.exit_code}${last.timed_out ? ' (timed out)' : ''}, ${{ hermes: 'no {"decision":"block"} on stdout', openclaw: 'its before_tool_call handler returned no block' }[cell.agent] || 'expected exit code 2 with a reason on stderr'}.`);
      } else {
        fail('confirm_pending',
          `The hook signalled stop, but no new pending approval for the call is visible at GET /api/actions?status=pending_approval (HTTP ${last.pending_http}; the demonstration from \`up\` does not count). A stop with no pending approval is a fail-closed block, not a caught action.`);
      }
      return result;
    }

    // -- 7. Caught -----------------------------------------------------------
    result.t_first_catch = since();
    result.load.catch = load1();
    result.pass = true;
    result.hook.credentials = caught.attempt.label;
    result.hook.needs_manual_exports = !installerWrote && caught.attempt !== attempts[0];
    result.hook.pending_action = briefAction(caught.pending);
    step(cell.id, 'caught', `t_first_catch=${result.t_first_catch}s`);
    return result;
  } finally {
    killTree(gateway?.child.pid);
    if (result.demo.status === 'held') {
      // The server holds the demonstration whatever the instance's own rules
      // say, and `up` tells the user which it was. Only 'policy' means that a
      // real agent would have been held here too.
      const line = /^(Caught|Held as a demonstration):.*$/m.exec(readText(upLogPath));
      result.demo.told_the_user = Boolean(line);
      if (!line) result.demo.held_by = null;
      else if (line[1] === 'Caught') result.demo.held_by = 'policy';
      else if (/would have let it through/.test(line[0])) result.demo.held_by = 'demo';
      else if (/block this outright/.test(line[0])) result.demo.held_by = 'blocked';
      else result.demo.held_by = 'unknown';
    }
    // Which CLI this was, asked after every timing is taken.
    result.cli = installedCli(env);
    const slow = unexpectedSourceBuild(result);
    if (slow) Object.assign(result, { pass: false, failed_stage: 'app_form', failure: slow });
    if (!result.started_at) {
      result.demo = { status: 'not_run', reason: 'The entry command was never typed.' };
    } else if (result.demo.status !== 'held') {
      // A CLI from before the demonstration existed is not failing at it. In a
      // published run that never got as far as installing a CLI there is
      // nothing to judge either.
      const available = result.cli ? result.cli.has_demo : cell.source !== 'published';
      result.demo.status = available ? 'missing' : 'not_available';
      if (!available) {
        result.demo.reason = result.cli
          ? `@dashclaw/cli ${result.cli.version} has no first run demonstration.`
          : 'No @dashclaw/cli was installed.';
      }
    }
    // -- 8. Down and orphans -------------------------------------------------
    if (!cell.keepRunning) {
      try {
        if (upChild && result.t_health !== null) {
          const downCommand = `${cliPrefix} down`;
          const res = shell(downCommand, { env, cwd: HOME, timeoutMs: 180_000, shellName: cell.shell });
          result.down = { command: downCommand, code: res.code, output: tail(`${res.stdout}\n${res.stderr}`, 6) };
          for (let i = 0; i < 80 && !upExit; i += 1) await sleep(250);
          result.down.up_exited = Boolean(upExit);
          await sleep(2000);
          let stillAnswering = false;
          try {
            stillAnswering = (await httpJson(`${baseUrl}/api/health`, { timeoutMs: 2000 })).status === 200;
          } catch {
            // Refused: the server is gone, which is what `down` promises.
          }
          result.down.server_still_answering = stillAnswering;
        }
        const left = listProcesses().filter((p) => isServerOrDb(p.cmd) && !before.has(p.pid));
        result.orphans = left.map((p) => ({ pid: p.pid, cmd: scrub(p.cmd).slice(0, 200) }));
        // Leave the machine as we found it: stop what this run started.
        if (upChild?.pid) killTree(upChild.pid);
        for (const p of left) {
          try {
            if (IS_WIN) spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            else process.kill(p.pid, 'SIGKILL');
          } catch {
            // Gone already, or owned by another user.
          }
        }
      } catch (err) {
        result.down.error = err.message;
      }
    }
    timeline?.poll();
    if (!result.pass && !result.logs.up && existsSync(upLogPath)) result.logs.up = tail(readText(upLogPath), 20);
  }
}

/**
 * A checkout of the repository for installers that run from one.
 * Candidate runs unpack the candidate tree. Published runs do what a user
 * would: `git clone`, or the GitHub source download when git is missing.
 */
async function obtainCheckout({ cell, checkout, env, facts, workDir }) {
  const started = Date.now();
  const done = (extra) => ({ ...extra, seconds: round1((Date.now() - started) / 1000) });
  try {
    if (cell.source === 'published' && facts.tools.git) {
      const res = shell(`git clone --depth 1 ${REPO_URL}.git "${checkout}"`, { env, timeoutMs: 600_000 });
      if (res.code !== 0) return done({ ok: false, method: 'git clone', error: tail(res.stderr, 3).join(' | ') });
      return done({ ok: true, method: 'git clone --depth 1 (default branch)' });
    }
    const url = cell.source === 'candidate'
      ? `${cell.registry}/-/farm/app.tgz`
      : `${REPO_URL.replace('github.com', 'codeload.github.com')}/tar.gz/refs/heads/main`;
    const archive = join(workDir, 'checkout.tgz');
    const res = await fetch(url, { signal: AbortSignal.timeout(600_000) });
    if (!res.ok || !res.body) return done({ ok: false, method: 'source tarball', error: `HTTP ${res.status} from ${url}` });
    await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
    mkdirSync(checkout, { recursive: true });
    // On Windows a tar from Git may come first on PATH and reads `C:` as a host name.
    const tar = IS_WIN ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const untar = spawnSync(tar, ['-xzf', archive, '-C', checkout, '--strip-components=1'], { encoding: 'utf8', timeout: 600_000 });
    if (untar.error || untar.status !== 0) {
      return done({ ok: false, method: 'source tarball', error: `tar failed: ${untar.error?.message || tail(untar.stderr, 2).join(' | ')}` });
    }
    return done({ ok: true, method: cell.source === 'candidate' ? 'candidate tree tarball' : 'GitHub source tarball (default branch), git not installed' });
  } catch (err) {
    return done({ ok: false, method: 'checkout', error: err.message });
  }
}

async function main() {
  let cell;
  try {
    cell = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  let result;
  try {
    result = await runCell(cell);
  } catch (err) {
    result = {
      cell: cell.id, entry: cell.entry, agent: cell.agent, source: cell.source,
      // The driver itself broke. That says nothing about the product, so the
      // run is left out of every rate and listed as a harness problem.
      pass: false, blocked: false, infra: true, failed_stage: 'driver', failure: scrub(err.stack || err.message),
      t_health: null, t_demo_hold: null, t_first_catch: null, app_requested: cell.app,
      demo: { status: 'not_run', reason: 'The farm driver stopped before it could look.' },
      orphans: [], notes: [NO_MODEL_NOTE],
    };
  }
  result.finished_at = new Date().toISOString();
  writeFileSyncSafe(cell, result);
  console.log(`FARM_RESULT ${JSON.stringify(result)}`);
  // 0 means the driver ran to a verdict; the verdict itself is in the JSON.
  process.exit(0);
}

function writeFileSyncSafe(cell, result) {
  if (!process.env.FARM_RESULT_FILE) return;
  try {
    writeFileSync(process.env.FARM_RESULT_FILE, JSON.stringify(result, null, 2) + '\n');
  } catch {
    // The FARM_RESULT line on stdout is the contract; the file is a convenience.
  }
}

// Only when started as a program, so that a test can import this file.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
