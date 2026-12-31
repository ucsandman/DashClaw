import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadContracts } from '../../scripts/lib/contracts/load-contracts.mjs';

describe('loadContracts', () => {
  it('loads the contract index and resolves domain manifests', async () => {
    const root = process.cwd();
    const contracts = await loadContracts(root);

    // Index shape
    expect(contracts.index.version).toBe(1);

    // Domain manifests resolve to the values their relative paths point at
    expect(contracts.api.capabilities.domain).toBe('capabilities');
    expect(contracts.schema['action-records'].table).toBe('action_records');
    expect(contracts.setup['runtime-env-prerequisites'].owner).toBe('app/lib/setup/runtime-env-prerequisites.mjs');
    expect(contracts.setup['runtime-prerequisites'].owner).toBe('app/lib/setup/runtime-prerequisites.mjs');
    expect(contracts.setup['runtime-migration'].owner).toBe('app/api/setup/migrate/route.js');
  });

  it('loads the same content the raw JSON file contains', async () => {
    // Follow the index the way the loader does. Catches a loader that drops
    // keys, returns a cached copy, or transforms the path.
    const root = process.cwd();
    const index = JSON.parse(await readFile(path.join(root, 'contracts/index.json'), 'utf8'));
    const raw = JSON.parse(await readFile(path.join(root, index.sdk['public-surface']), 'utf8'));
    const contracts = await loadContracts(root);

    expect(contracts.sdk['public-surface']).toEqual(raw);
  });
});
