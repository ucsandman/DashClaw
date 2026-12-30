import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (name) => JSON.parse(readFileSync(new URL(`../../../../../packages/openclaw-plugin/${name}`, import.meta.url), 'utf8'));

describe('the plugin manifest', () => {
  const manifest = read('openclaw.plugin.json');

  // Without this line `openclaw agent exec` loads the plugin and blocks, while
  // `openclaw gateway run` skips it without a word and every call runs.
  it('asks a gateway to load the plugin for its hooks', () => {
    expect(manifest.activation.onCapabilities).toContain('hook');
  });

  it('declares the conversation access its optional hooks need', () => {
    expect(manifest.contracts.conversationAccess).toEqual(['read']);
  });

  it('carries the version of the package', () => {
    expect(manifest.version).toBe(read('package.json').version);
    expect(read('package-lock.json').version).toBe(manifest.version);
  });
});
