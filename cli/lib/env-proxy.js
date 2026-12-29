// cli/lib/env-proxy.js
//
// Behind a company proxy, npm works (it reads HTTPS_PROXY itself) and the
// CLI's own downloads do not: Node's fetch ignores the proxy variables unless
// the process was started with NODE_USE_ENV_PROXY=1, which Node understands
// from 22.21 and 24.0 on. So `npx dashclaw up` installed the CLI through the
// proxy and then failed its first request with "fetch failed".
//
// The CLI entry calls restartWithEnvProxy() before anything else. When a proxy
// is configured and this Node can use it, the CLI starts itself once more with
// the switch on and hands over. Loopback names are added to NO_PROXY first, so
// health checks against the local server never travel to the proxy.

import { spawn as nodeSpawn } from 'node:child_process';

const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
const LOOPBACK = ['localhost', '127.0.0.1', '::1'];

/** Set on the restarted process so it never restarts again. */
export const RESTART_MARK = 'DASHCLAW_ENV_PROXY';

export function proxyConfigured(env = process.env) {
  return PROXY_VARS.some((name) => Boolean(env[name]));
}

/** NODE_USE_ENV_PROXY arrived in Node 22.21.0 and 24.0.0. */
export function nodeReadsEnvProxy(nodeVersion = process.versions.node) {
  const [major, minor] = String(nodeVersion).split('.').map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}

/** A NO_PROXY value that also covers this machine. A `*` already covers everything. */
export function withLoopbackBypass(value = '') {
  const parts = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.includes('*')) return parts.join(',');
  for (const host of LOOPBACK) {
    if (!parts.includes(host)) parts.push(host);
  }
  return parts.join(',');
}

/**
 * What the CLI entry should do about the proxy variables.
 *
 * - `none`: no proxy configured, or the switch is already on.
 * - `unsupported`: a proxy is configured and this Node cannot route fetch through it.
 * - `restart`: start again with `env`.
 *
 * @returns {{ action: 'none' | 'unsupported' } | { action: 'restart', env: Record<string, string> }}
 */
export function envProxyPlan({ env = process.env, nodeVersion = process.versions.node } = {}) {
  if (!proxyConfigured(env)) return { action: 'none' };
  if (env[RESTART_MARK] || env.NODE_USE_ENV_PROXY === '1') return { action: 'none' };
  if (!nodeReadsEnvProxy(nodeVersion)) return { action: 'unsupported' };
  const noProxy = withLoopbackBypass(env.NO_PROXY ?? env.no_proxy ?? '');
  return {
    action: 'restart',
    env: {
      ...env,
      NODE_USE_ENV_PROXY: '1',
      [RESTART_MARK]: '1',
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      NODE_OPTIONS: withQuietProxyWarning(env.NODE_OPTIONS),
    },
  };
}

// Node marks its env proxy support experimental and says so on every start,
// in this process and in every Node process it starts (npm, the build, the
// server). NODE_OPTIONS is the one place that reaches all of them.
const QUIET_PROXY_WARNING = '--disable-warning=UNDICI-EHPA';

export function withQuietProxyWarning(nodeOptions = '') {
  const current = String(nodeOptions ?? '').trim();
  if (current.includes(QUIET_PROXY_WARNING)) return current;
  return current ? `${current} ${QUIET_PROXY_WARNING}` : QUIET_PROXY_WARNING;
}

/**
 * One sentence for a failed download, or '' when the proxy is not the likely cause.
 */
export function proxyHint({ env = process.env, nodeVersion = process.versions.node } = {}) {
  if (!proxyConfigured(env) || nodeReadsEnvProxy(nodeVersion)) return '';
  return `A proxy is set in HTTPS_PROXY, and Node ${nodeVersion} cannot send these downloads through it. Node 22.21 or newer can.`;
}

/**
 * Restart the CLI with the proxy switch on when the plan says so.
 *
 * Returns false when there is nothing to do and the caller should carry on.
 * Returns true when a child now runs the command; the caller must do nothing
 * more, and this process exits with the child's code.
 */
export function restartWithEnvProxy({
  plan = envProxyPlan(),
  argv = process.argv,
  execPath = process.execPath,
  execArgv = process.execArgv,
  spawn = nodeSpawn,
  proc = process,
} = {}) {
  if (plan.action !== 'restart') return false;

  const child = spawn(execPath, [...execArgv, ...argv.slice(1)], {
    stdio: 'inherit',
    env: plan.env,
  });

  // Ctrl+C in a terminal reaches the child directly, so only pass it on when
  // there is no terminal. Every other stop signal is passed on.
  const interactive = Boolean(proc.stdin?.isTTY);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    proc.on(signal, () => {
      if (signal === 'SIGINT' && interactive) return;
      try { child.kill(signal); } catch { /* already gone */ }
    });
  }
  child.on('error', (err) => {
    console.error(`Could not restart the CLI to use the proxy: ${err.message}`);
    proc.exit(1);
  });
  child.on('exit', (code, signal) => {
    proc.exit(code ?? (signal ? 1 : 0));
  });
  return true;
}
