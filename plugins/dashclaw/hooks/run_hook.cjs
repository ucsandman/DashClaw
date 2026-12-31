#!/usr/bin/env node
// DashClaw hook launcher.
//
// Resolves a working Python interpreter (python3 first, then python) and runs
// the named hook script from this directory with stdin/stdout/stderr passed
// through and the exit code mirrored.
//
// Why this exists: the plugin's hooks.json is static, so it cannot know
// whether the host has `python` (Windows) or only `python3` (macOS, most
// Linux). A `python3 X || python X` one-liner is NOT safe — a guard block
// exits 2, which `||` treats as failure and re-runs the hook (double guard
// call, double action record). Node is always present (Claude Code runs on
// it), so this shim probes once per invocation and runs the script exactly
// once.
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The `--version` probe is a whole extra process per tool call (two when
// `python3` is the Windows Store alias), on top of the hook itself. Remember
// the answer for a day; a stale entry (interpreter uninstalled) is detected
// by the real spawn's ENOENT below and re-probed on the spot.
const PYTHON_CACHE_FILE = path.join(os.tmpdir(), 'dashclaw-run-hook-python.txt');
const PYTHON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function readCachedPython() {
  try {
    const st = fs.statSync(PYTHON_CACHE_FILE);
    if (!st.isFile() || st.size > 100 || Date.now() - st.mtimeMs > PYTHON_CACHE_TTL_MS) return null;
    const cmd = fs.readFileSync(PYTHON_CACHE_FILE, 'utf8').trim();
    return cmd === 'python3' || cmd === 'python' ? cmd : null;
  } catch {
    return null;
  }
}

function probePython() {
  for (const cmd of ['python3', 'python']) {
    // The Windows Store `python3` alias exits non-zero without running
    // anything, so a successful --version is required, not just spawnability.
    const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
    if (!probe.error && probe.status === 0) {
      try { fs.writeFileSync(PYTHON_CACHE_FILE, cmd); } catch { /* cache is best-effort */ }
      return cmd;
    }
  }
  return null;
}

function resolvePython() {
  return readCachedPython() || probePython();
}

// A setting from the environment, or from `files`. The first line counts, as in
// the hooks.
function setting(name, files) {
  if (process.env[name]) return process.env[name];
  const line = new RegExp(`^\\uFEFF?[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*["']?([^"'\\r\\n]+)`, 'm');
  for (const file of files) {
    try {
      const found = fs.statSync(file).isFile() && line.exec(fs.readFileSync(file, 'utf8'));
      if (found) return found[1].split(' #')[0].trim();
    } catch { /* not there */ }
  }
  return '';
}

// The call was not checked. Claude Code runs it on any exit code but 2, so this
// is a block for the hook that decides, unless DashClaw only observes or is not
// set up here. The other hooks only report and must never disturb a call.
function endUnchecked(why, remedy) {
  const own = path.join(__dirname, '.env'); // written by the installer
  const files = [own]; // and those of the project, which may not switch the guard off
  for (let folder = __dirname; ; folder = path.dirname(folder)) {
    files.push(path.join(folder, '.env.local'), path.join(folder, '.env'));
    if (path.dirname(folder) === folder) break;
  }
  const setUp = (setting('DASHCLAW_BASE_URL', files) || setting('DASHCLAW_URL', files)) && setting('DASHCLAW_API_KEY', files);
  const blocks = script === 'dashclaw_pretool.py' && setUp && setting('DASHCLAW_HOOK_MODE', [own]) !== 'observe';
  console.error(`[DashClaw] ${blocks ? 'Blocked: ' : ''}${why} ${blocks ? remedy : 'The governance hook was skipped for this call.'}`);
  process.exit(blocks ? 2 : 0);
}

const script = process.argv[2];
if (!script || script.includes('/') || script.includes('\\') || script.includes('..')) {
  console.error('[DashClaw] run_hook.cjs: expected a hook script filename argument');
  process.exit(0); // never break the user's tool call over launcher misuse
}

const NO_PYTHON = ['No python3 or python on PATH could be started.', 'Install Python 3.10 or newer, or set DASHCLAW_HOOK_MODE=observe where your agent starts.'];
const python = resolvePython();
if (!python) endUnchecked(...NO_PYTHON);

// -E and -s: a PYTHONPATH with "." in it would let a uuid.py in the repository
// stand in for the real module.
const hookArgs = ['-E', '-s', path.join(__dirname, script), ...process.argv.slice(3)];
let result = spawnSync(python, hookArgs, { stdio: 'inherit' });
if (result.status !== 0 && result.status !== 2) {
  // The remembered interpreter is gone, or was never one: the cache is a file
  // in the temp folder. Look again.
  try { fs.unlinkSync(PYTHON_CACHE_FILE); } catch { /* already gone */ }
}
if (result.status !== 0 && result.status !== 2 && !result.signal) {
  // Run the hook once with another one.
  const fresh = probePython();
  if (!fresh) endUnchecked(...NO_PYTHON);
  // The first try may have read the call already. Then there is none for the second.
  if (fresh !== python) result = spawnSync(fresh, hookArgs, { stdio: 'inherit', env: { ...process.env, DASHCLAW_HOOK_SECOND_TRY: '1' } });
}
if (result.status === 0 || result.status === 2) process.exit(result.status);
if (script !== 'dashclaw_pretool.py' && result.status !== null) process.exit(result.status);
const how = result.signal ? `was stopped by ${result.signal}` : `could not run (${result.error ? result.error.code : `exit code ${result.status}`})`;
endUnchecked(`The hook ${how} before it could check this call.`, 'Try a smaller step. If this happens on every call, set DASHCLAW_HOOK_MODE=observe where your agent starts and report it.');
