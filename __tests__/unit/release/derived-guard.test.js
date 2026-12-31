import { afterAll, describe, expect, it, vi } from 'vitest';
import { check, expectedBlock } from '../../../scripts/release/gitignore.mjs';
import { cleanup, commitAll, git, initRepo, tempDir, write, writeManifest } from './helpers.mjs';

afterAll(cleanup, 60_000);

const MANIFEST = {
  units: {},
  derived: [
    { path: 'gen/one.json', from: 'x', step: 's' },
    { path: 'gen/tree/**', from: 'y', step: 's' },
  ],
};

function fixture(root = initRepo()) {
  writeManifest(root, MANIFEST);
  write(root, '.gitignore', `node_modules/\n\n${expectedBlock(MANIFEST)}\n`);
  return root;
}

describe('derived files on the real repo', () => {
  it('are ignored, untracked and listed in step with release.json', () => {
    expect(check(process.cwd()).problems).toEqual([]);
  });
});

describe('expectedBlock', () => {
  it('anchors every path and turns /** into a directory entry', () => {
    const lines = expectedBlock(MANIFEST).split('\n');
    expect(lines[0]).toMatch(/^# >>> derived files/);
    expect(lines.at(-1)).toBe('# <<< derived files <<<');
    expect(lines.filter((l) => !l.startsWith('#'))).toEqual(['/gen/one.json', '/gen/tree/']);
  });

  it('actually makes git ignore those paths and nothing nested elsewhere', () => {
    const root = fixture();
    write(root, 'gen/one.json', '{}');
    write(root, 'gen/tree/deep/f', 'x');
    write(root, 'sub/gen/one.json', '{}');
    const untracked = git(root, 'ls-files', '--others', '--exclude-standard').split('\n');
    expect(untracked).toContain('sub/gen/one.json');
    expect(untracked.filter((f) => f.startsWith('gen/'))).toEqual([]);
  });
});

describe('drift detection', () => {
  it('passes a clean repo, also with a CRLF .gitignore', () => {
    const root = fixture();
    expect(check(root).problems).toEqual([]);
    write(root, '.gitignore', `${expectedBlock(MANIFEST)}\n`.replace(/\n/g, '\r\n'));
    expect(check(root).problems).toEqual([]);
  });

  it('reports a missing block', () => {
    const root = fixture();
    write(root, '.gitignore', 'node_modules/\n');
    expect(check(root).problems).toEqual([expect.stringContaining('out of step')]);
  });

  it('reports a block that release.json has moved past', () => {
    const root = fixture();
    writeManifest(root, { ...MANIFEST, derived: [...MANIFEST.derived, { path: 'gen/new.json' }] });
    expect(check(root).problems).toEqual([expect.stringContaining('out of step')]);
  });

  it('reports derived files that git tracks', () => {
    const root = fixture();
    write(root, 'gen/one.json', '{}');
    write(root, 'gen/tree/deep/f', 'x');
    git(root, 'add', '-f', 'gen');
    const { problems } = check(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('gen/one.json');
    expect(problems[0]).toContain('gen/tree/deep/f');
  });

  it('allows tracked derived files on a release commit', () => {
    const root = fixture();
    write(root, 'gen/one.json', '{}');
    write(root, 'release/stamp.json', '{"versions":{}}');
    git(root, 'add', '-f', 'gen', 'release/stamp.json');
    commitAll(root, 'release: x');
    vi.stubEnv('GITHUB_REF', 'refs/tags/v1.2.3');
    expect(check(root).problems).toEqual([]);
    // Committing the stamp file must not switch the check off where it counts.
    for (const ref of ['refs/heads/main', 'refs/pull/12/merge']) {
      vi.stubEnv('GITHUB_REF', ref);
      expect(check(root).problems, ref).toEqual([expect.stringContaining('gen/one.json')]);
    }
    vi.unstubAllEnvs();
  });

  it('still checks the block in a tree with no git', () => {
    const root = fixture(tempDir());
    expect(check(root).problems).toEqual([]);
    write(root, '.gitignore', '');
    expect(check(root).problems).toHaveLength(1);
  });
});
