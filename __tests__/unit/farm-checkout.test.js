import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A machine of the farm checks out scripts/farm and nothing else (farm.yml).
// One import from another folder at the top of a file stops every machine
// before it starts. Code that only runs in the full checkout, such as packing,
// loads what it needs with import() when it runs.
describe('the farm runs from its own folder', () => {
  const files = readdirSync('scripts/farm').filter((f) => f.endsWith('.mjs'));

  it.each(files)('%s imports only Node itself and its neighbours', (file) => {
    const text = readFileSync(`scripts/farm/${file}`, 'utf8');
    const names = [...text.matchAll(/^(?:import|\} from) .*?'([^']+)';$/gm)].map((m) => m[1]);
    expect(names.filter((n) => !n.startsWith('node:') && !n.startsWith('./'))).toEqual([]);
  });
});
