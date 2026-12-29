import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SEAM_RUNTIMES, SEAM_RUNTIME_IDS, installSeam, resolveSeamRuntimeId } from '../../lib/seams/index.js';

test('SEAM_RUNTIME_IDS lists the eight runtimes in help order', () => {
  assert.deepEqual(SEAM_RUNTIME_IDS, ['cursor', 'copilot', 'gemini', 'cline', 'windsurf', 'opencode', 'amp', 'openhands']);
});

test('resolveSeamRuntimeId maps every id and alias regardless of case or padding', () => {
  for (const [id, entry] of Object.entries(SEAM_RUNTIMES)) {
    for (const name of [id, ...entry.aliases]) {
      assert.equal(resolveSeamRuntimeId(name), id, name);
      assert.equal(resolveSeamRuntimeId(`  ${name.toUpperCase()} `), id, name);
    }
  }
});

test('resolveSeamRuntimeId returns null for unknown or empty input', () => {
  for (const value of ['claude', 'curs', 'toString', '', '   ', null, undefined]) {
    assert.equal(resolveSeamRuntimeId(value), null, String(value));
  }
});

test('installSeam rejects an unknown runtime id before logging anything', async () => {
  const logger = { log: () => assert.fail('nothing should be logged') };
  await assert.rejects(installSeam('nope', { logger }), /Unknown runtime: nope/);
});

test('object prototype names are not runtimes', async () => {
  // A plain object lookup would find these on the prototype chain.
  for (const value of ['constructor', '__proto__', 'toString']) {
    assert.equal(resolveSeamRuntimeId(value), null, value);
  }
  await assert.rejects(installSeam('constructor', { logger: { log() {} } }), /Unknown runtime/);
});
