/**
 * Writes the expected outputs for the engine's cross language vectors.
 *
 *   npx tsx scripts/engine-vectors.ts <module> [<module> ...]
 *
 * Reads  hooks/tests/vectors/<module>.in.jsonl   lines {"fn": "classifyPath", "args": [...]}
 *        (or, when that file is absent, the args already stored in <module>.jsonl.gz)
 * Writes hooks/tests/vectors/<module>.jsonl.gz   lines {"fn", "args", "out"}, gzipped
 *
 * The stored file is gzipped because the inputs must include secret shaped test strings
 * (fake keys and tokens that the engine has to recognise), which should not sit in the
 * repository as plain text, and because the plain files run to megabytes.
 *
 * The TypeScript module app/lib/engine/<module>.ts is the reference. The Python mirror
 * (hooks/dashclaw_engine/<module>.py) must give the same `out` for every line:
 * hooks/tests/test_engine_vectors.py checks that, and __tests__/unit/engine/vectors.test.ts
 * checks the stored outputs are not stale.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { join } from 'node:path';

// Run from the repository root.
const root = process.cwd();
const dir = join(root, 'hooks', 'tests', 'vectors');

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
 * routes.ts can be driven from JSON. hooks/tests/test_engine_vectors.py builds the same fake.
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

async function run(moduleName: string): Promise<void> {
  const mod = (await import(join(root, 'app', 'lib', 'engine', `${moduleName}.ts`))) as Record<string, unknown>;
  // Inputs come from <module>.in.jsonl when it exists, else from the stored vectors (regenerate in place).
  const inPath = join(dir, `${moduleName}.in.jsonl`);
  const gzPath = join(dir, `${moduleName}.jsonl.gz`);
  const plainPath = join(dir, `${moduleName}.jsonl`);
  let text = '';
  if (existsSync(inPath)) text = readFileSync(inPath, 'utf8');
  else if (existsSync(gzPath)) text = gunzipSync(readFileSync(gzPath)).toString('utf8');
  else text = readFileSync(plainPath, 'utf8');
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const out: string[] = [];
  for (const line of lines) {
    const row = JSON.parse(line) as { fn: string; args: unknown[] };
    const fn = mod[row.fn];
    if (typeof fn !== 'function') throw new Error(`${moduleName}: no exported function ${row.fn}`);
    const result = (fn as (...a: unknown[]) => unknown)(...withDeps(row.args));
    out.push(JSON.stringify({ args: row.args, fn: row.fn, out: canon(result) }));
  }
  writeFileSync(gzPath, gzipSync(Buffer.from(out.join('\n') + '\n', 'utf8'), { level: 9 }));
  if (existsSync(plainPath)) rmSync(plainPath);
  console.log(`engine vectors: ${moduleName}: ${out.length} lines`);
}

async function main(): Promise<void> {
  const names = process.argv.slice(2);
  if (names.length === 0) {
    console.error('usage: npx tsx scripts/engine-vectors.ts <module> [<module> ...]');
    process.exit(2);
  }
  for (const name of names) await run(name);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
