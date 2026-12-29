/**
 * The cross language vectors in hooks/tests/vectors/ must match what the TypeScript
 * engine modules return today. If this fails after an engine change, regenerate with
 * `npx tsx scripts/engine-vectors.ts <module>` and port the change to the Python mirror
 * (hooks/tests/test_engine_vectors.py then checks the mirror).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

const dir = join(process.cwd(), 'hooks', 'tests', 'vectors');
const names = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl.gz'))
      .map((f) => f.slice(0, -'.jsonl.gz'.length))
      .sort()
  : [];

function canon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      if (src[key] !== undefined) out[key] = canon(src[key]);
    }
    return out;
  }
  return value === undefined ? null : value;
}

/**
 * Stand in for RouteDeps. Any argument that is the string "@deps" is replaced by this object, so
 * routes.ts can be driven from JSON. Same fake as scripts/engine-vectors.ts.
 * Text containing HOLD gives a level 2 effect; text containing OPAQUE is not understood.
 */
function fakeEffect(op: string, target: string): Record<string, unknown> {
  const hold = target.indexOf('HOLD') !== -1;
  return { kind: 'exec', op, tool: 'fake', target, targetClass: '', level: hold ? 2 : 0, rule: hold ? 'H1.fake' : '', say: '' };
}
const FAKE_DEPS = {
  shell: (text: string, dialect: string) => ({ effects: [fakeEffect('fake.shell', `${dialect}:${text}`)], understood: text.indexOf('OPAQUE') === -1 }),
  code: (lang: string, src: string) => ({ effects: [fakeEffect('fake.code', `${lang}:${src}`)], understood: src.indexOf('OPAQUE') === -1 }),
  sql: (text: string, envWords: string[]) => ({ effects: [fakeEffect('fake.sql', `${text}|${envWords.join(',')}`)], understood: text.indexOf('OPAQUE') === -1 }),
};
function withDeps(args: unknown[]): unknown[] {
  return args.map((a) => (a === '@deps' ? FAKE_DEPS : a));
}

describe('engine cross language vectors', () => {
  it('has a vectors folder', () => {
    expect(Array.isArray(names)).toBe(true);
  });
  for (const name of names) {
    it(`${name}: stored outputs match the TypeScript module`, async () => {
      const mod = (await import(`../../../app/lib/engine/${name}.ts`)) as Record<string, unknown>;
      const lines = gunzipSync(readFileSync(join(dir, `${name}.jsonl.gz`))).toString('utf8').split('\n').filter((l) => l.trim() !== '');
      let stale = 0;
      let first = '';
      for (const line of lines) {
        const row = JSON.parse(line) as { fn: string; args: unknown[]; out: unknown };
        const fn = mod[row.fn] as (...a: unknown[]) => unknown;
        const got = JSON.stringify(canon(fn(...withDeps(row.args))));
        if (got !== JSON.stringify(row.out)) {
          stale += 1;
          if (first === '') first = `${row.fn}(${JSON.stringify(row.args).slice(0, 200)})`;
        }
      }
      expect({ stale, first }).toEqual({ stale: 0, first: '' });
      // Up to 15,000 stored rows per module: slow on a loaded machine, never wrong because of it.
    }, 60_000);
  }
});
