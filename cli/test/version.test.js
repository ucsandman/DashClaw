// cli/test/version.test.js
//
// Tests for cli/lib/version.js and for the pinned OpenClaw plugin version.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appPlatformVersion, cliVersion } from '../lib/version.js';
import { OPENCLAW_PLUGIN_VERSION } from '../lib/openclaw/install.js';

function tree(version) {
  const dir = mkdtempSync(join(tmpdir(), 'dashclaw-version-test-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  return dir;
}

describe('cliVersion', () => {
  test('a stamped manifest is the answer', () => {
    assert.strictEqual(cliVersion(tree('0.15.2')), '0.15.2');
  });

  test('outside a checkout the placeholder is all there is', () => {
    const cliDir = join(tree('1.0.0'), 'cli');
    mkdirSync(cliDir);
    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ version: '0.0.0-dev' }));
    assert.strictEqual(cliVersion(cliDir), '0.0.0-dev');
  });

  test('in this checkout it never reports the placeholder', () => {
    assert.notStrictEqual(cliVersion(), '0.0.0-dev');
  });
});

describe('appPlatformVersion', () => {
  test('falls back to package.json for a tree without the release resolver', () => {
    assert.strictEqual(appPlatformVersion(tree('4.66.0')), '4.66.0');
  });

  test('asks the release resolver in a checkout', () => {
    assert.match(appPlatformVersion(root), /^\d+\.\d+\.\d+/);
    assert.notStrictEqual(appPlatformVersion(root), '0.0.0-dev');
  });
});

// `dashclaw install openclaw` installs one plugin version that was tried by hand.
// Someone raises it on purpose, so it may trail the plugin and never lead it.
const root = fileURLToPath(new URL('../..', import.meta.url));
const resolver = join(root, 'scripts', 'release', 'lib', 'versions.cjs');

test('OPENCLAW_PLUGIN_VERSION is a release the plugin has reached', { skip: !existsSync(resolver) }, () => {
  assert.match(OPENCLAW_PLUGIN_VERSION, /^\d+\.\d+\.\d+$/);
  const { openclaw } = createRequire(import.meta.url)(resolver).resolveVersions(root, { deepen: false }).versions;
  const newest = [OPENCLAW_PLUGIN_VERSION, openclaw].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  assert.strictEqual(newest, openclaw);
});
