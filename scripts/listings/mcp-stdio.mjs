// Minimal MCP stdio client for the listing install tests. Newline delimited JSON-RPC.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const freshDir = (label) => mkdtempSync(join(tmpdir(), `dc-${label}-`));

/** A child environment with no DASHCLAW_* values and an empty HOME. Network settings pass through. */
export function cleanEnv(extra = {}) {
  const home = freshDir('home');
  const keep = /^(PATH|SystemRoot|ComSpec|PATHEXT|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|npm_config_(registry|cafile))$/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k)));
  return { ...env, HOME: home, USERPROFILE: home, npm_config_cache: join(home, '.npm'), ...extra };
}

/**
 * Start a stdio MCP server, run the handshake and list everything it offers.
 * Returns { ok, startupMs, init, tools, resources, templates, calls, stderr, transcript, error }.
 */
export async function probe(command, args, { env, cwd, calls = [], timeoutMs = 180_000 } = {}) {
  const started = Date.now();
  const child = spawn(command, args, { env, cwd: cwd ?? freshDir('cwd'), stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { ok: false, calls: {}, stderr: '', transcript: [] };
  const waiting = new Map();
  let buffer = '';
  let exited = null;
  const fail = (why) => { for (const w of waiting.values()) w.reject(new Error(why)); waiting.clear(); };
  child.stderr.on('data', (d) => { out.stderr += d; });
  child.stdin.on('error', () => {});
  child.on('error', (e) => { exited = e.message; fail(e.message); });
  child.on('close', (code) => { exited = `server exited with code ${code}`; fail(exited); });
  child.stdout.on('data', (d) => {
    buffer += d;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      out.transcript.push(`<- ${line}`);
      try {
        const msg = JSON.parse(line);
        waiting.get(msg.id)?.resolve(msg);
        waiting.delete(msg.id);
      } catch { out.stderr += `[non JSON on stdout] ${line}\n`; }
    }
  });
  const write = (msg) => { const s = JSON.stringify(msg); out.transcript.push(`-> ${s}`); child.stdin.write(`${s}\n`); };
  let nextId = 0;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (exited) return reject(new Error(exited));
    const id = ++nextId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`timeout on ${method}`)); }, timeoutMs);
    waiting.set(id, {
      resolve: (m) => { clearTimeout(timer); resolve(m); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    write({ jsonrpc: '2.0', id, method, params });
  });
  const list = async (method, key) => {
    const res = await request(method);
    return res.error ? { error: `${res.error.code} ${res.error.message}`, names: [] }
      : { names: res.result[key].map((x) => x.name ?? x.uri ?? x.uriTemplate) };
  };
  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dashclaw-install-test', version: '1' },
    });
    out.startupMs = Date.now() - started;
    out.init = init.result;
    write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    out.tools = await list('tools/list', 'tools');
    out.resources = await list('resources/list', 'resources');
    out.templates = await list('resources/templates/list', 'resourceTemplates');
    for (const name of calls) {
      const res = await request('tools/call', { name, arguments: {} });
      out.calls[name] = res.error ?? { isError: Boolean(res.result.isError), text: res.result.content?.[0]?.text ?? '' };
    }
    out.ok = true;
  } catch (e) {
    out.error = e.message;
  } finally {
    child.stdin.end();
    child.kill();
  }
  return out;
}
