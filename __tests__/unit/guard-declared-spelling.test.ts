import { describe, expect, it } from 'vitest';
import { declaredSpelling } from '@/lib/guard/evaluate.checks';

describe('declaredSpelling', () => {
  it('keeps one spelling of a file the hook lists twice', () => {
    expect(declaredSpelling(['src/a.ts', '/work/src/a.ts'])).toEqual(['src/a.ts']);
    expect(declaredSpelling(['src\\a.ts', 'C:\\work\\src\\a.ts'])).toEqual(['src\\a.ts']);
  });
  it('keeps an absolute path that has no relative twin', () => {
    expect(declaredSpelling(['src/a.ts', '/work/src/a.ts', '/etc/hosts'])).toEqual(['src/a.ts', '/etc/hosts']);
    expect(declaredSpelling(['/other/b.ts'])).toEqual(['/other/b.ts']);
  });
  it('does not take a longer name for a twin', () => {
    expect(declaredSpelling(['a.ts', '/work/ba.ts'])).toEqual(['a.ts', '/work/ba.ts']);
  });
  it('keeps a different file that only ends the same way', () => {
    expect(declaredSpelling(['config', '/work/config', '/home/u/.ssh/config'])).toEqual(['config', '/home/u/.ssh/config']);
  });
  it('returns nothing for input that is not a list', () => {
    expect(declaredSpelling(undefined)).toEqual([]);
    expect(declaredSpelling([1, null])).toEqual([]);
  });
});
