// cli/test/version.test.js
//
// Tests for cli/lib/version.js and for the pinned OpenClaw plugin version.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
    const root = fileURLToPath(new URL('../..', import.meta.url));
    assert.match(appPlatformVersion(root), /^\d+\.\d+\.\d+/);
    assert.notStrictEqual(appPlatformVersion(root), '0.0.0-dev');
  });
});

// The published CLI does not ship packages/, so the pin cannot be read at run
// time. This keeps the constant equal to the plugin manifest instead.
const pluginManifest = new URL('../../packages/openclaw-plugin/package.json', import.meta.url);

test('OPENCLAW_PLUGIN_VERSION matches the plugin package', { skip: !existsSync(pluginManifest) }, () => {
  assert.strictEqual(OPENCLAW_PLUGIN_VERSION, JSON.parse(readFileSync(pluginManifest, 'utf8')).version);
});
