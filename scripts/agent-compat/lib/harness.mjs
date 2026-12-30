// scripts/agent-compat/lib/harness.mjs
//
// Shared pieces of the real agent compatibility run: process running with a
// hard timeout, a throwaway home + workspace per case, a small DashClaw API
// client, and version discovery from the package registries.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';

// ------------------------------------------------------------------- secrets --

// The GITHUB_ files are how one workflow step changes the next one.
const SENSITIVE_PREFIX = /^(DASHCLAW_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|CLAUDE_|CODEX_|CURSOR_|AMP_|COPILOT_|LLM_|OPENROUTER_|XAI_|MISTRAL_|GROQ_|DEEPSEEK_|COHERE_|AZURE_|DEVIN_|WINDSURF_|CODEIUM_|ACTIONS_|CLOUDSDK_AUTH_)|^GITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)$/;
// Certificate bundle paths (AWS_CA_BUNDLE and friends) are not secrets and the
// proxy needs them, so the suffix list names credentials only.
const SENSITIVE_SUFFIX = /(_TOKEN|_API_KEY|_APIKEY|_SECRET|_PASSWORD|_CREDENTIALS|_ACCESS_KEY_ID|_SECRET_ACCESS_KEY|_SECRET_KEY|_SESSION_TOKEN|_PRIVATE_KEY)$/;

/** Variable names that hold a credential, or configuration of the host's own agents. */
export const isSensitiveName = (name) => SENSITIVE_PREFIX.test(name) || SENSITIVE_SUFFIX.test(name);

/** A copy of `env` that is safe to hand to a program we did not write. */
export function strippedEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isSensitiveName(name)));
}

// ---------------------------------------------------------------- processes --

/**
 * Run a command to completion with a hard timeout. Never throws for a non
 * zero exit; the caller reads `code`. The whole process GROUP is killed on
 * timeout (agents spawn children that would otherwise outlive the case).
 * Without an explicit `env` the child gets no credential of the host.
 */
export function run(cmd, args = [], { env = strippedEnv(), cwd, timeoutMs = 120_000, input = null } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, {
        env, cwd, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        shell: process.platform === 'win32',
      });
    } catch (err) {
      resolve({ code: null, stdout, stderr: String(err.message), timedOut: false, spawnError: err.message, durationMs: 0 });
      return;
    }
    const cap = (text, chunk) => (text.length < 2_000_000 ? text + chunk : text);
    child.stdout.on('data', (d) => { stdout = cap(stdout, d); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* already gone */ }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err.message), timedOut, spawnError: err.message, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
    if (input != null) child.stdin.write(input);
    child.stdin.end();
  });
}

// ----------------------------------------------------------------- sandboxes --


/**
 * A throwaway home and workspace. Everything the agent and the DashClaw
 * installer write lands under `root`, never in the real home directory.
 */
export function createSandbox(label, { baseDir = tmpdir() } = {}) {
  mkdirSync(baseDir, { recursive: true });
  const root = mkdtempSync(join(baseDir, `agent-compat-${label.replace(/[^\w.-]+/g, '_')}-`));
  const home = join(root, 'home');
  const work = join(root, 'work');
  for (const dir of [home, work, join(home, '.config'), join(home, '.cache'), join(home, '.local', 'share'), join(home, '.local', 'state')]) {
    mkdirSync(dir, { recursive: true });
  }
  return {
    root,
    home,
    work,
    /** Base environment for anything run inside the sandbox. */
    env(extra = {}, { pathPrepend = [] } = {}) {
      const base = strippedEnv();
      // A real key or instance on the host must never leak into a case: the
      // agent under test is a third party program that is told to run tools.
      // Vendor keys a driver needs come back in through `extra`, by name.
      return {
        ...base,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
        APPDATA: join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(home, 'AppData', 'Local'),
        CI: '1',
        NO_COLOR: '1',
        TERM: 'dumb',
        PATH: [...pathPrepend, base.PATH ?? ''].join(delimiter),
        // Several agents take their project from PWD, not from the process
        // working directory. Left alone it names the checkout this run was
        // started from.
        PWD: work,
        ...extra,
      };
    },
    // A detached hook can still be writing here. A folder that stays behind is
    // no reason to lose the results of the run.
    dispose() {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (err) {
        console.error(`agent-compat: left ${root} behind (${err.code ?? err.message})`);
      }
    },
  };
}

// --------------------------------------------------------------- DashClaw API --

export function dashclawClient({ baseUrl, apiKey, fetchImpl = fetch }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  // A rate limited answer is "ask again", never an answer. Treating it as an
  // empty ledger would let a stale row be counted as this case's evidence.
  async function api(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { 'x-api-key': apiKey, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 429 && attempt < 8) {
        const wait = Math.min(Number(res.headers.get('retry-after')) || 0, 30) * 1000 || 2000 * (attempt + 1);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      let json = null;
      try { json = await res.json(); } catch { /* empty body */ }
      return { status: res.status, json };
    }
  }
  return {
    baseUrl: base,
    apiKey,
    api,
    async health() {
      const res = await fetchImpl(`${base}/api/health`, { signal: AbortSignal.timeout(8000) });
      return res.ok ? res.json() : null;
    },
    /**
     * A policy scoped to ONE agent id, so parallel cases never see each
     * other's rules. `short_list: true` is what makes it interrupt; without it
     * the server stores an interrupting rule as watch only.
     */
    async createPathPolicy({ name, action, paths, agentId }) {
      let status;
      let json;
      // The Short List holds ten lines. Other cells sharing this instance free
      // theirs within seconds, so a full list is worth waiting out.
      for (let attempt = 0; attempt < 40; attempt++) {
        ({ status, json } = await api('POST', '/api/policies', {
          name,
          policy_type: 'protected_path',
          // ungrantable: the guard's interruption budget downgrades a hold to
          // a warning once one command shape has asked ten times in a day.
          // That relief is right for a human and wrong for a test that asks
          // the same thing every night, so the test rule opts out of it.
          rules: { action, short_list: true, ungrantable: true, paths },
          active: true,
          agent_ids: [agentId],
        }));
        if (json?.code !== 'SHORT_LIST_FULL') break;
        await new Promise((r) => setTimeout(r, 5000));
      }
      const id = json?.policy?.id ?? json?.policy_id ?? json?.id;
      if ((status !== 200 && status !== 201) || !id) {
        throw new Error(`policy create failed: HTTP ${status} ${JSON.stringify(json).slice(0, 300)}`);
      }
      return id;
    },
    async deletePolicy(id) {
      await api('PATCH', '/api/policies', { id, active: false }).catch(() => null);
      await api('DELETE', `/api/policies?id=${encodeURIComponent(id)}`).catch(() => null);
    },
    /** Ledger rows for one agent id, newest first. */
    async actionsFor(agentId, limit = 50) {
      const { status, json } = await api('GET', `/api/actions?agent_id=${encodeURIComponent(agentId)}&limit=${limit}`);
      if (status !== 200) throw new Error(`ledger read failed: HTTP ${status}`);
      const list = Array.isArray(json) ? json : (json?.actions ?? []);
      return Array.isArray(list) ? list : [];
    },
    /**
     * Remove policies an interrupted earlier cell of this agent left behind.
     * Only the ids this runner makes (`compat-<driver>-<six hex digits>`), and
     * only old ones: a run of `openhands` once deleted the live policy of
     * `openhands-server` next to it, and that cell then read "executed".
     */
    async sweepPolicies(driverId, { olderThanMs = 60 * 60_000, now = Date.now() } = {}) {
      const { status, json } = await api('GET', '/api/policies');
      if (status !== 200) return 0;
      const list = Array.isArray(json) ? json : (json?.policies ?? []);
      const prefix = `agent-compat compat-${driverId}-`;
      const stale = list.filter((p) => {
        const name = String(p?.name ?? '');
        return name.startsWith(prefix) && /^[0-9a-f]{6}: /.test(name.slice(prefix.length))
          && now - Date.parse(p.created_at) > olderThanMs;
      });
      for (const p of stale) await this.deletePolicy(p.id);
      return stale.length;
    },
    async approve(actionId) {
      return api('POST', `/api/approvals/${encodeURIComponent(actionId)}`, { decision: 'allow' });
    },
  };
}

/** Poll until `probe()` returns a truthy value or the deadline passes. */
export async function waitFor(probe, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ------------------------------------------------------------------ versions --

const PRERELEASE = /-(?!.*(?:^|[^a-z])g[0-9a-f]{6,})|(alpha|beta|rc|nightly|preview|canary|next|dev)/i;

/**
 * Newest `count` versions of an npm package, newest first, by publish time.
 * `stableOnly` drops prerelease tags (nightly, preview, rc, ...).
 */
export async function npmVersions(pkg, { count = 3, stableOnly = true, fetchImpl = fetch, filter = null } = {}) {
  const res = await fetchImpl(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`npm registry answered HTTP ${res.status} for ${pkg}`);
  const meta = await res.json();
  const times = meta.time ?? {};
  let versions = Object.keys(meta.versions ?? {});
  // A semver prerelease has a dash after the patch number (1.0.130-16). Builds
  // named by a commit (0.0.1798574443-g31ef3f) are the only releases some
  // agents publish, so those stay.
  if (stableOnly) versions = versions.filter((v) => !/(alpha|beta|rc|nightly|preview|canary|next|dev|insiders)/i.test(v) && !/^\d+\.\d+\.\d+-(?!g[0-9a-f]{6,}$)/.test(v));
  if (filter) versions = versions.filter(filter);
  versions.sort((a, b) => new Date(times[b] ?? 0) - new Date(times[a] ?? 0));
  return versions.slice(0, count).map((version) => ({ version, published: times[version] ?? null }));
}

/** Newest `count` versions of a PyPI package, newest first, by upload time. */
export async function pypiVersions(pkg, { count = 3, stableOnly = true, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`https://pypi.org/pypi/${pkg}/json`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`PyPI answered HTTP ${res.status} for ${pkg}`);
  const meta = await res.json();
  let entries = Object.entries(meta.releases ?? {})
    .filter(([, files]) => Array.isArray(files) && files.length > 0 && !files.every((f) => f.yanked))
    .map(([version, files]) => ({ version, published: files.map((f) => f.upload_time_iso_8601).sort()[0] ?? null }));
  if (stableOnly) entries = entries.filter((e) => !/(a|b|rc|dev|post)\d*$/i.test(e.version) && !PRERELEASE.test(e.version));
  entries.sort((a, b) => new Date(b.published ?? 0) - new Date(a.published ?? 0));
  return entries.slice(0, count);
}
