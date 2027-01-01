// `dashclaw install codex` right after `up`, or after "no" to Claude Code, found
// no address and no key, although `up` had both on disk.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG = pathToFileURL(path.join(REPO, 'cli', 'lib', 'config.js')).href;
const PYTHON = ['python3', 'python'].find((c) => spawnSync(c, ['--version']).status === 0);
const OURS = { completed: ['setup_done'], port: 3007, apiKey: 'oc_live_local' };

function home(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashclaw-cfg-'));
  fs.mkdirSync(path.join(dir, '.dashclaw'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, '.dashclaw', name), JSON.stringify(body));
  return { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir };
}

function resolved(files, env = {}) {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { resolveConfig } from ${JSON.stringify(CONFIG)}; console.log(JSON.stringify(await resolveConfig({ interactive: false })));`],
  { encoding: 'utf8', env: { ...home(files), ...env } });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

describe('the instance `up` runs on this machine', () => {
  it('is used when nothing else is configured', () => {
    const got = resolved({ 'instance.json': OURS });
    assert.equal(got.baseUrl, 'http://localhost:3007');
    assert.equal(got.apiKey, 'oc_live_local');
  });

  it('never lends its key to an address from somewhere else', () => {
    assert.equal(resolved({ 'instance.json': OURS }, { DASHCLAW_BASE_URL: 'https://team.example' }), null);
    assert.equal(resolved({ 'instance.json': OURS, 'config.json': { baseUrl: 'https://team.example' } }), null);
    const saved = { baseUrl: 'https://team.example', apiKey: 'oc_live_team' };
    assert.equal(resolved({ 'instance.json': OURS, 'config.json': saved }).apiKey, 'oc_live_team');
  });

  it('is nothing before setup has made a key', () => {
    assert.equal(resolved({ 'instance.json': { completed: [], port: 3000 } }), null);
    assert.equal(resolved({}), null);
  });

  it('is found by the Hermes installer too', { skip: !PYTHON || !fs.existsSync(path.join(REPO, 'scripts')) }, () => {
    const ask = (files, env = {}) => spawnSync(PYTHON, ['-c', `
import sys, types
sys.path.insert(0, "scripts")
import hermes_install_config as m
from pathlib import Path
print(m.resolve_credentials(types.SimpleNamespace(endpoint="", key=""), Path("no-such-file")))`],
    { encoding: 'utf8', cwd: REPO, env: { ...home(files), ...env } });
    assert.match(ask({ 'instance.json': OURS }).stdout, /'http:\/\/localhost:3007', 'oc_live_local'/);
    assert.notEqual(ask({ 'instance.json': OURS }, { DASHCLAW_BASE_URL: 'https://team.example' }).status, 0);
  });
});
