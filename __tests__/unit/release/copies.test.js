import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isRecord, isSeparateProject } from '../../../scripts/lib/product-files.mjs';

/**
 * A copy that git tracks drifts from its original without a sound. So a copy is
 * built (list it under `derived` in release.json) or, when another tool writes
 * both files, named here and held to be identical.
 */
const IDENTICAL = [
  // `gitnexus analyze` installs the same skills for each agent runtime.
  ['.agents/skills/gitnexus-', '.claude/skills/gitnexus-'],
];
// A plan quotes the code it proposed, and a lockfile or snapshot is written by a tool.
const isSkipped = (f) => /^drizzle\/|lock/.test(f) || (isRecord(f) && !f.includes('/skills/gitnexus-'));
const TEXT = /\.(py|m?js|cjs|jsx|tsx?|md|json|ya?ml|sh|ps1|toml|txt|css|html)$/;
const WINDOW = 4;

/** Every run of four lines that are not blank, so a file that grew still counts as a copy. */
function windows(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return new Set(lines.slice(WINDOW - 1).map((_, i) => lines.slice(i, i + WINDOW).join('\n')));
}

/** Pairs where at least 70 percent of the smaller file is also in the other one. */
export function findCopies(files) {
  const sets = new Map(Object.entries(files).map(([path, text]) => [path, windows(text)]).filter(([, s]) => s.size >= 15));
  const owners = new Map();
  for (const [path, set] of sets) for (const w of set) owners.set(w, [...(owners.get(w) || []), path]);
  const shared = new Map();
  for (const paths of owners.values()) {
    if (paths.length > 20) continue; // a licence header, not a copy
    paths.forEach((a, i) => paths.slice(i + 1).forEach((b) => shared.set(`${a}\0${b}`, (shared.get(`${a}\0${b}`) || 0) + 1)));
  }
  return [...shared]
    .map(([pair, n]) => [...pair.split('\0'), n])
    .filter(([a, b, n]) => n >= 15 && n / Math.min(sets.get(a).size, sets.get(b).size) >= 0.7)
    .map(([a, b]) => [a, b].sort());
}

describe('tracked copies', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter((f) => f && TEXT.test(f) && !isSkipped(f));
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return ''; // deleted in the working tree
    }
  };
  const files = Object.fromEntries(tracked.map((f) => [f, read(f)]));
  const declared = ([a, b]) => IDENTICAL.some(([x, y]) => a.startsWith(x) && b.startsWith(y) && a.slice(x.length) === b.slice(y.length));

  it('has no file that is mostly another file, unless both are declared', () => {
    // Result files of a separate project resemble each other. A copy of a DashClaw file in it still counts.
    const inside = (pair) => pair.every(isSeparateProject);
    expect(findCopies(files).filter((pair) => !declared(pair) && !inside(pair))).toEqual([]);
  }, 60_000);

  it('keeps the declared copies identical', () => {
    for (const [x, y] of IDENTICAL) {
      const under = (prefix) => tracked.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)).sort();
      expect(under(x).length).toBeGreaterThan(0);
      expect(under(y)).toEqual(under(x));
      for (const rest of under(x)) expect(files[y + rest] === files[x + rest], `${y}${rest} differs from ${x}${rest}`).toBe(true);
    }
  });

  it('sees a copy that has already drifted', () => {
    const lines = (from, to) => Array.from({ length: to - from }, (_, i) => `line ${from + i}`).join('\n');
    const original = lines(0, 80);
    expect(findCopies({ 'hooks/a.py': `${original}\n${lines(200, 260)}`, 'tool/a.py': original.replace('line 40', 'line 40 old') })).toEqual([['hooks/a.py', 'tool/a.py']]);
    expect(findCopies({ 'hooks/a.py': original, 'tool/b.py': lines(300, 380) })).toEqual([]);
  });
});
