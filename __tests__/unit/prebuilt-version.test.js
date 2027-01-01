import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundleVersion } from '../../scripts/prebuilt/build.mjs';

const { resolveVersions } = createRequire(import.meta.url)('../../scripts/release/lib/versions.cjs');

describe('the version of the ready to run server', () => {
  // A bundle built from a checkout was called 0.0.0-dev while the server in it
  // answered with the computed version, and `dashclaw up` gave up after a minute.
  it('is the version the server itself reports, not the placeholder in package.json', () => {
    const root = resolve('.');
    expect(bundleVersion(root)).toBe(resolveVersions(root).versions.platform);
    expect(bundleVersion(root)).not.toMatch(/^0\.0\.0/);
  });

  it('comes from package.json in a tree from before versions were computed', () => {
    const tree = mkdtempSync(join(tmpdir(), 'dashclaw-bundle-'));
    try {
      mkdirSync(join(tree, 'scripts'));
      writeFileSync(join(tree, 'package.json'), JSON.stringify({ version: '9.8.7' }));
      expect(bundleVersion(tree)).toBe('9.8.7');
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
