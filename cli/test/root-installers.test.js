// The repo-root installers and scripts/install-hooks.mjs.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('install-mac.sh / install-windows.bat', () => {
  for (const name of ['install-mac.sh', 'install-windows.bat']) {
    it(`${name} installs dependencies, then runs setup through tsx`, () => {
      const text = fs.readFileSync(path.join(REPO, name), 'utf8');
      assert.doesNotMatch(text, /node scripts\/setup\.mjs/);
      assert.ok(text.indexOf('npm install') < text.indexOf('npm run setup'));
    });
  }
});

describe('scripts/install-hooks.mjs', () => {
  it('on a machine without Python, installs hooks that run through node', () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-hooks-'));
    const run = spawnSync(
      process.execPath,
      [path.join(REPO, 'scripts', 'install-hooks.mjs'), `--target=${target}`],
      { env: { ...process.env, PATH: '', Path: '' }, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /checker written in Node/);
    const settings = JSON.parse(fs.readFileSync(path.join(target, '.claude', 'settings.json'), 'utf8'));
    assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /^node .*run_hook\.cjs" dashclaw_pretool\.py /);
    for (const file of ['run_hook.cjs', 'dashclaw_agent_intel/pretool_fallback.cjs']) {
      assert.ok(fs.existsSync(path.join(target, '.claude', 'hooks', file)), file);
    }
  });
});
