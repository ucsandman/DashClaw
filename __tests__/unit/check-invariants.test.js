import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHECKS, runInvariants } from '../../scripts/check-invariants.mjs';
import { findVersionLiterals } from '../../scripts/check-version-hardcodes.mjs';

let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'invariants-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const put = (rel, text) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

describe('runInvariants', () => {
  it('runs every check and reports all failures, not just the first', async () => {
    put('a.mjs', "console.error('reason A'); process.exit(1);");
    put('b.mjs', '');
    put('c.mjs', "console.log('reason C'); process.exit(2);");
    const lines = [];
    const checks = ['a', 'b', 'c'].map((n) => ({ script: `${n}:check`, file: `${n}.mjs`, about: n }));

    const ok = await runInvariants({ root, checks, log: (l) => lines.push(l) });

    const out = lines.join('\n');
    expect(ok).toBe(false);
    expect(out).toMatch(/^FAIL {2}a:check/m);
    expect(out).toMatch(/^PASS {2}b:check/m);
    expect(out).toMatch(/^FAIL {2}c:check/m);
    expect(out).toContain('reason A');
    expect(out).toContain('reason C');
    expect(out).toContain('2 of 3 invariants failed: a:check, c:check');
  });

  it('keeps every check runnable alone through its npm script', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    for (const c of CHECKS) {
      expect(existsSync(c.file)).toBe(true);
      expect(scripts[c.script]).toBe(`node ${c.file}`);
    }
  });
});

describe('findVersionLiterals', () => {
  beforeEach(() => {
    put('app/ok.ts', [
      'const since = "added in (v2.13.3+)";',
      "const pinned = '1.2.3'; // version-hardcode-allowed",
      "const ip = '127.0.0.1';",
    ].join('\n'));
    put('sdk-python/dashclaw/client.py', '');
    put('sdk/dashclaw.js', '');
  });

  it('accepts since markers, marked lines and IP addresses', () => {
    expect(findVersionLiterals(root)).toEqual([]);
  });

  it('flags a literal in app/, the Node SDK and the Python SDK', () => {
    put('app/page.tsx', "\nconst v = 'v5.41.0';");
    put('sdk/dashclaw.js', "const V = '5.41.0';");
    put('sdk-python/dashclaw/client.py', 'VERSION = "5.41.0"');

    expect(findVersionLiterals(root).map((f) => `${f.file}:${f.line} ${f.version}`)).toEqual([
      'app/page.tsx:2 5.41.0',
      'sdk-python/dashclaw/client.py:1 5.41.0',
      'sdk/dashclaw.js:1 5.41.0',
    ]);
  });
});
