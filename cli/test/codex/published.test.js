// `npx @dashclaw/cli install codex`: the published package ships no hooks and no
// MCP server, so both have to come from elsewhere.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parse as parseToml } from 'smol-toml';

import { installCodex } from '../../lib/codex/install.js';
import { makeZip } from '../helpers/zip.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dc-codex-pub-'));
const silent = { info() {}, warn() {}, log() {} };
const HOOKS = Object.fromEntries([
  'dashclaw_pretool.py', 'dashclaw_posttool.py', 'dashclaw_stop.py',
  'enforcement_liveness_probe.py', 'dashclaw_scope_sync.py', 'dashclaw_db_containment.py', 'run_hook.cjs',
].map((n) => [`hooks/${n}`, 'pass\n']));
const bundle = makeZip(HOOKS);
const fetchImpl = async (url) =>
  String(url).endsWith('.zip') ? new Response(bundle) : new Response('{}', { status: 200 });
const pythonProbe = () => ({ status: 0 });

function options() {
  const home = temp();
  return {
    home,
    opts: {
      repoRoot: temp(), // an installed package: no hooks/ beside it
      projectDir: temp(),
      env: { CODEX_HOME: home },
      baseUrl: 'http://dc.local/',
      apiKey: 'oc_live_test_key',
      trustHooks: false,
      logger: silent,
      fetchImpl,
      pythonProbe,
    },
  };
}

describe('installCodex from the published package', () => {
  it('downloads the hooks, writes credentials and runs the MCP server via npx', async () => {
    const { home, opts } = options();
    const result = await installCodex(opts);

    assert.equal(result.hookMode, 'enforce');
    const envText = fs.readFileSync(path.join(home, 'hooks', 'dashclaw', '.env'), 'utf8');
    assert.match(envText, /DASHCLAW_BASE_URL=http:\/\/dc\.local\n/);
    assert.match(envText, /DASHCLAW_API_KEY=oc_live_test_key/);

    const config = parseToml(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
    const mcp = config.mcp_servers.dashclaw;
    assert.ok([mcp.command, ...mcp.args].join(' ').includes('npx -y @dashclaw/mcp-server --agent-id codex'));
    assert.equal(mcp.env.DASHCLAW_URL, 'http://dc.local');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(home, 'config.toml')).mode & 0o777, 0o600);
    }
  });

  it('writes nothing without credentials', async () => {
    const { home, opts } = options();
    await assert.rejects(installCodex({ ...opts, apiKey: null }), /URL and API key are required/);
    assert.deepEqual(fs.readdirSync(home), []);
  });

  it('without Python it wires the hooks through node', async () => {
    const { home, opts } = options();
    const withGuard = async (url) => (String(url).endsWith('.zip')
      ? new Response(makeZip({ ...HOOKS, 'hooks/dashclaw_agent_intel/pretool_fallback.cjs': '' }))
      : new Response('{}', { status: 200 }));
    await installCodex({ ...opts, pythonProbe: () => ({ status: 1 }), fetchImpl: withGuard });
    const config = parseToml(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
    const { command } = config.hooks.PreToolUse[0].hooks[0];
    assert.equal(command, `node ${path.join(home, 'hooks', 'dashclaw', 'run_hook.cjs')} dashclaw_pretool.py --agent-id codex`);
  });

  it('writes nothing without Python when the server ships hooks that need it, and says so', async () => {
    const { home, opts } = options();
    await assert.rejects(installCodex({ ...opts, pythonProbe: () => ({ status: 1 }) }), /No Python 3\.9 or newer/);
    assert.deepEqual(fs.readdirSync(home), []);
  });
});

describe('dashclaw install codex exit code', () => {
  it('is non-zero when the hooks could not be trusted', { skip: process.platform === 'win32' }, () => {
    const home = temp();
    const bin = fileURLToPath(new URL('../../bin/dashclaw.js', import.meta.url));
    const env = { ...process.env, HOME: home, CODEX_HOME: path.join(home, '.codex'), PATH: '/usr/bin:/bin' };
    delete env.DASHCLAW_BASE_URL;
    delete env.DASHCLAW_API_KEY;
    const run = spawnSync(process.execPath, [bin, 'install', 'codex', '--project', home], { env, encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /NOT trusted/);
  });
});
