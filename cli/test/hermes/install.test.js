// The Hermes install: config the real Hermes accepts, and an adapter that turns
// Hermes tool names into ones the hook classifies.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PYTHON = ['python3', 'python'].find((c) => spawnSync(c, ['--version']).status === 0);
const skip = !PYTHON || !fs.existsSync(path.join(REPO, '.hermes'));

function python(code) {
  const run = spawnSync(PYTHON, ['-c', code], { encoding: 'utf8', cwd: REPO });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const LOAD = `
import importlib.util, json, sys
def load(path):
    spec = importlib.util.spec_from_file_location("m", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
`;

describe('hermes install config', { skip }, () => {
  const tool = `${LOAD}
from pathlib import Path
m = load("scripts/hermes_install_config.py")
snippet = Path("plugins/dashclaw/.hermes-plugin/hermes_config_snippet.yaml").read_text()
block = m.build_block(snippet, "/a repo", "python3")
`;

  it('runs under the given interpreter, holds file tools and gets the longest timeout', () => {
    const block = python(`${tool}print(json.dumps(block))`);
    assert.match(block, /command: 'python3 "\/a repo\/\.hermes\/hooks\/dashclaw_pretool_hermes\.py"'/);
    assert.doesNotMatch(block, /command: ["']python /);
    assert.match(block, /matcher: "\^\(.*terminal\|write_file\|patch/);
    assert.match(block, /dashclaw_pretool_hermes\.py"'\n\s+timeout: 300/);
    assert.doesNotMatch(block, /hooks_auto_accept/);
  });

  it('replaces an empty hooks key and refuses to overwrite a real one', () => {
    const out = python(`${tool}
empty = m.merge_config("model: x\\nhooks: {}\\n", block, Path("c"))
again = m.merge_config(empty, block, Path("c"))
try:
    m.merge_config("hooks:\\n  pre_tool_call: []\\n", block, Path("c")); refused = False
except m.InstallError:
    refused = True
print(json.dumps([empty, again == empty, refused]))`);
    const [merged, idempotent, refused] = out;
    assert.equal(merged.match(/^hooks:/gm).length, 1);
    assert.ok(merged.startsWith('model: x'));
    assert.equal(idempotent, true);
    assert.equal(refused, true);
  });

  it('fails before writing when there are no credentials', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-hermes-'));
    const env = { ...process.env };
    delete env.DASHCLAW_BASE_URL;
    delete env.DASHCLAW_URL;
    delete env.DASHCLAW_API_KEY;
    const run = spawnSync(
      PYTHON,
      ['scripts/hermes_install_config.py', 'configure', '--repo', REPO, '--hermes-home', home, '--python', PYTHON],
      { cwd: REPO, env, encoding: 'utf8' },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /URL and API key are required/);
    assert.deepEqual(fs.readdirSync(home), []);
  });
});

describe('hermes hooks, end to end against a stub server', { skip }, () => {
  // One call as Hermes 0.19.0 sends it, through the adapter and the real hook.
  const replay = async (payload) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (req.url.startsWith('/api/guard')) seen.push(JSON.parse(body));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url.startsWith('/api/guard') ? { decision: 'block', reasons: ['held'] } : { mode: 'self_host' }));
      });
    });
    await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
    try {
      const child = spawn(PYTHON, [path.join(REPO, '.hermes/hooks/dashclaw_pretool_hermes.py')], {
        env: {
          ...process.env, DASHCLAW_DISABLE_DOTENV: '1', DASHCLAW_API_KEY: 'k', DASHCLAW_HOOK_MODE: 'enforce',
          DASHCLAW_BASE_URL: `http://127.0.0.1:${server.address().port}`, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dc-hermes-')),
        },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stdin.end(JSON.stringify(payload));
      await new Promise((done) => { child.on('close', done); });
      return { answer: JSON.parse(out), guard: seen[0] };
    } finally {
      server.close();
    }
  };

  it('asks about a terminal call with its command, and hands the block back to Hermes', async () => {
    const { answer, guard } = await replay({
      tool_name: 'terminal',
      tool_input: { command: 'git push --force origin main' },
      extra: { tool_call_id: 'c1' },
    });
    assert.equal(answer.decision, 'block');
    assert.equal(guard.act.command, 'git push --force origin main');
    assert.ok(guard.idempotency_key, 'the call id in `extra` must reach the hook');
  });

  it('names every file of a patch, so a secret file cannot hide second', async () => {
    const { guard } = await replay({
      tool_name: 'patch',
      tool_input: { mode: 'patch', patch: '*** Begin Patch\n*** Update File: a.txt\n*** Add File: .env\n*** End Patch' },
    });
    assert.deepEqual(guard.write_paths, ['.env', 'a.txt']);
  });
});
