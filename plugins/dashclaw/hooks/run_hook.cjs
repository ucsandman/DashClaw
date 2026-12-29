#!/usr/bin/env node
// DashClaw hook launcher.
//
// Resolves a working Python interpreter (python3 first, then python) and runs
// the named hook script from this directory with stdin/stdout/stderr passed
// through and the exit code mirrored. Without one it hands the call to the Node
// guard in dashclaw_agent_intel/pretool_fallback.cjs, so a machine without
// Python is still governed and the person is told what is missing.
//
// Why this exists: the plugin's hooks.json is static, so it cannot know
// whether the host has `python` (Windows) or only `python3` (macOS, most
// Linux). A `python3 X || python X` one-liner is NOT safe — a guard block
// exits 2, which `||` treats as failure and re-runs the hook (double guard
// call, double action record). Node is always present (Claude Code runs on
// it), so this shim probes once per invocation and runs the script exactly
// once.
//
// plugins/dashclaw/hooks/run_hook.cjs is a copy of this file.
// hooks/tests/test_node_fallback.py fails when the two differ.
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The probe is a whole extra process per tool call (two when `python3` is the
// Windows Store alias), on top of the hook itself. Remember the answer for a
// day; a stale entry (interpreter uninstalled) is detected by the real spawn's
// ENOENT below and re-probed on the spot.
const USER_ID = process.getuid ? process.getuid() : null;
const PYTHON_CACHE_FILE = path.join(os.tmpdir(), `dashclaw-run-hook-python${USER_ID === null ? '' : `-${USER_ID}`}.txt`);
const PYTHON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function readCachedPython() {
  try {
    // The temp folder is shared on Linux. A link, or a file another user left
    // here, must not choose which interpreter runs the guard.
    const st = fs.lstatSync(PYTHON_CACHE_FILE);
    if (!st.isFile() || (USER_ID !== null && st.uid !== USER_ID)) return null;
    if (Date.now() - st.mtimeMs > PYTHON_CACHE_TTL_MS) return null;
    const cmd = fs.readFileSync(PYTHON_CACHE_FILE, 'utf8').trim();
    return cmd === 'python3' || cmd === 'python' ? cmd : null;
  } catch {
    return null;
  }
}

function writeCachedPython(cmd) {
  // A new private file renamed into place never writes through a planted link.
  const fresh = `${PYTHON_CACHE_FILE}.${process.pid}`;
  try {
    fs.writeFileSync(fresh, cmd, { flag: 'wx', mode: 0o600 });
    fs.renameSync(fresh, PYTHON_CACHE_FILE);
  } catch {
    try { fs.unlinkSync(fresh); } catch { /* cache is best-effort */ }
  }
}

function probePython() {
  for (const cmd of ['python3', 'python']) {
    // Run a line of Python rather than trust spawnability: the Windows Store
    // `python3` alias exits non-zero without running anything, and the hooks
    // crash on import below 3.9, which would let every tool call through.
    const probe = spawnSync(cmd, ['-S', '-c', 'import sys; sys.exit(sys.version_info < (3, 9))'], { stdio: 'ignore' });
    if (!probe.error && probe.status === 0) {
      writeCachedPython(cmd);
      return cmd;
    }
  }
  return null;
}

function runWithoutPython(script, args) {
  let fallback;
  try {
    fallback = require('./dashclaw_agent_intel/pretool_fallback.cjs');
  } catch {
    // A partial copy of the hooks. Nothing can be checked, so say exactly that
    // where the person sees it, on every call rather than never.
    const message = 'DashClaw is NOT checking anything in this session. It found no Python 3.9 or newer on this machine, '
      + 'and its Node checker is missing from the hooks folder. Install Python 3, or install the DashClaw hooks again.';
    console.error(`[DashClaw] ${message}`);
    if (/pretool|liveness/.test(script)) fs.writeSync(1, JSON.stringify({ systemMessage: message }));
    process.exit(0);
  }
  fallback.run(script, args, __dirname);
}

const script = process.argv[2];
if (!script || script.includes('/') || script.includes('\\') || script.includes('..')) {
  console.error('[DashClaw] run_hook.cjs: expected a hook script filename argument');
  process.exit(0); // never break the user's tool call over launcher misuse
}

function runWithPython(python) {
  const result = spawnSync(python, [path.join(__dirname, script), ...process.argv.slice(3)], { stdio: 'inherit' });
  if (result.error && result.error.code === 'ENOENT') return false;
  if (result.status === null) {
    // Killed before it could answer. Exit 1 lets the call run, as a crashed
    // hook always has, but the agent shows the error instead of hiding it.
    console.error(`[DashClaw] The governance hook was stopped before it finished (${result.signal || (result.error && result.error.code)}), so this call was NOT checked.`);
    process.exit(1);
  }
  process.exit(result.status);
}

const cached = readCachedPython();
if (cached) runWithPython(cached); // returns only when the interpreter vanished
const python = probePython();
if (python) runWithPython(python);
runWithoutPython(script, process.argv.slice(3));
