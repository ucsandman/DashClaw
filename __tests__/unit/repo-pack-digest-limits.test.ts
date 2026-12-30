import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DIGEST_LIMITS, validateRepoDigest } from '@/lib/repo-pack/proposal';

const collector = readFileSync('hooks/dashclaw_repo_digest.py', 'utf8');
const cap = (name: string): number => {
  const found = new RegExp(`^${name} = ([\\d* ]+)`, 'm').exec(collector)?.[1];
  if (!found) throw new Error(`${name} is not in the collector any more`);
  return found.split('*').reduce((n, part) => n * Number(part), 1);
};

const base = () => ({
  version: 1, collected_at: '2026-12-29T10:00:00Z',
  repo: { name: 'shop', root_hash: '0123456789abcdef' },
  git: { is_repo: true, default_branch: 'main', current_branch: 'main', branches: ['main'], remotes: [{ name: 'origin', url: 'https://example.com/shop' }], tags: ['v1'] },
  tree: { tracked_top: ['src'], tracked_dirs: ['src'], tracked_count: 3, untracked_present: [{ path: '.env', dir: false, files: 1, bytes: 9 }] },
  files: [{ path: 'package.json', content: '{}', truncated: false }],
  env_files: [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'plain', value: 'x' }] }] as unknown[],
});
type Digest = ReturnType<typeof base>;
const L = DIGEST_LIMITS;
const list = <T,>(n: number, item: (i: number) => T) => Array.from({ length: n }, (_, i) => item(i));
const long = 'p'.repeat(L.path_chars + 1);
const vars = (n: number) => list(n, (i) => ({ key: `K${i}`, shape: 'empty' }));

describe('validateRepoDigest', () => {
  it('takes all the collector can send, and not much more', () => {
    expect(L.files).toBe(cap('MAX_FILES'));
    expect(L.file_chars).toBe(48 * 1024);
    for (const [limit, name] of [
      [L.file_chars, 'FILE_CAP_BYTES'], [L.branches, 'MAX_BRANCHES'], [L.tags, 'MAX_TAGS'], [L.remotes, 'MAX_REMOTES'],
      [L.tracked_top, 'MAX_TRACKED_TOP'], [L.tracked_dirs, 'MAX_TRACKED_DIRS'], [L.untracked, 'MAX_UNTRACKED'],
      [L.env_files, 'MAX_ENV_FILES'], [L.env_vars, 'MAX_ENV_VARS'], [L.name_chars, 'MAX_ENV_KEY_CHARS'],
      [L.name_chars, 'MAX_NAME_CHARS'], [L.name_chars, 'PLAIN_MAX_CHARS'], [L.path_chars, 'URL_PATH_MAX_CHARS'],
      [L.bytes, 'TOTAL_FILES_BYTES'],
    ] as const) {
      expect(limit, name).toBeGreaterThanOrEqual(cap(name));
      expect(limit, name).toBeLessThanOrEqual(cap(name) * 4);
    }
    const full = base();
    full.git.branches = list(cap('MAX_BRANCHES'), (i) => `feature/${i}`);
    full.git.tags = list(cap('MAX_TAGS'), (i) => `v${i}`);
    full.tree.tracked_top = list(cap('MAX_TRACKED_TOP'), (i) => `top${i}`);
    full.tree.tracked_dirs = list(cap('MAX_TRACKED_DIRS'), (i) => `dir${i}`);
    full.files = list(cap('MAX_FILES'), (i) => ({ path: `f${i}`, content: 'x', truncated: false }));
    full.files[0]!.content = 'x'.repeat(cap('FILE_CAP_BYTES'));
    full.env_files = [{ path: '.env', tracked: false, vars: vars(cap('MAX_ENV_VARS')) }];
    expect(validateRepoDigest(full)).toMatchObject({ ok: true });
  });

  it.each<[string, 400 | 413, (d: Digest) => void]>([
    ['a file over 48 KB', 413, (d) => { d.files[0]!.content = 'x'.repeat(L.file_chars + 1); }],
    ['too many files', 413, (d) => { d.files = list(L.files + 1, (i) => ({ path: `f${i}`, content: '', truncated: false })); }],
    ['files that add up to too much', 413, (d) => { d.files = list(30, (i) => ({ path: `f${i}`, content: 'x'.repeat(40_000), truncated: false })); }],
    ['a long file path', 400, (d) => { d.files[0]!.path = long; }],
    ['a long repository name', 400, (d) => { d.repo.name = 'n'.repeat(L.repo_name + 1); }],
    ['a long default branch', 400, (d) => { d.git.default_branch = long; }],
    ['a long current branch', 400, (d) => { d.git.current_branch = long; }],
    ['a long branch', 400, (d) => { d.git.branches = [long]; }],
    ['too many branches', 400, (d) => { d.git.branches = list(L.branches + 1, String); }],
    ['a long tag', 400, (d) => { d.git.tags = [long]; }],
    ['too many tags', 400, (d) => { d.git.tags = list(L.tags + 1, String); }],
    ['a long remote name', 400, (d) => { d.git.remotes[0]!.name = long; }],
    ['a long remote url', 400, (d) => { d.git.remotes[0]!.url = long; }],
    ['too many remotes', 400, (d) => { d.git.remotes = list(L.remotes + 1, (i) => ({ name: `r${i}`, url: 'x' })); }],
    ['a long top entry', 400, (d) => { d.tree.tracked_top = [long]; }],
    ['too many top entries', 400, (d) => { d.tree.tracked_top = list(L.tracked_top + 1, String); }],
    ['a long folder', 400, (d) => { d.tree.tracked_dirs = [long]; }],
    ['too many folders', 400, (d) => { d.tree.tracked_dirs = list(L.tracked_dirs + 1, String); }],
    ['a long untracked path', 400, (d) => { d.tree.untracked_present[0]!.path = long; }],
    ['too many untracked paths', 400, (d) => { d.tree.untracked_present = list(L.untracked + 1, (i) => ({ path: String(i), dir: false, files: 1, bytes: 1 })); }],
    ['too many env files', 400, (d) => { d.env_files = list(L.env_files + 1, (i) => ({ path: String(i), tracked: false, vars: [] })); }],
    ['a long env file path', 400, (d) => { d.env_files = [{ path: long, tracked: false, vars: [] }]; }],
    ['too many variables', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: vars(L.env_vars + 1) }]; }],
    ['a long variable name', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: [{ key: long, shape: 'empty' }] }]; }],
    ['a long value', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'plain', value: long }] }]; }],
    ['a long host', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'url', scheme: 'https', host: long, port: null, path: '' }] }]; }],
    ['a long scheme', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'url', scheme: long, host: 'h', port: null, path: '' }] }]; }],
    ['a long url path', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'url', scheme: 'https', host: 'h', port: null, path: long }] }]; }],
    ['a shape nobody knows', 400, (d) => { d.env_files = [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'raw', value: 'x' }] }]; }],
  ])('refuses %s', (_what, status, spoil) => {
    const digest = base();
    spoil(digest);
    expect(validateRepoDigest(digest)).toMatchObject({ ok: false, status });
  });

  it('passes on only the fields it checked', () => {
    const digest = base() as Digest & Record<string, unknown>;
    digest.extra = 'x';
    digest.env_files = [{ path: '.env', tracked: false, vars: [{ key: 'A', shape: 'secret', length: 12, value: 'hunter2' }, { key: 'B', shape: 'url', scheme: 'https', host: 'h', port: 1, path: '/', password: 'hunter2' }] }];
    digest.git.remotes = [{ name: 'origin', url: 'x', token: 'hunter2' } as unknown as Digest['git']['remotes'][number]];
    const checked = validateRepoDigest(digest);
    expect(checked.ok).toBe(true);
    expect(JSON.stringify(checked)).not.toMatch(/hunter2|extra/);
  });
});
