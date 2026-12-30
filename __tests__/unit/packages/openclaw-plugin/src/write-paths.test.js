import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import cases from '../../../../fixtures/shell-write-targets.json';
import {
  namesForPolicy,
  patchPaths,
  shellWrites,
} from '../../../../../packages/openclaw-plugin/src/write-paths.ts';

// A folder that does not exist: nothing on this machine can change a result.
const NOWHERE = resolve('/nowhere/work');
const names = (command, base = NOWHERE, powershell = false) =>
  namesForPolicy(shellWrites(command, [base], powershell).writes, [base]).paths;
const slashes = (path) => path.replace(/\\/g, '/');
// A folder is listed as "x" and "x/". Only the first is kept here.
const relativeNames = (paths) => [...new Set(paths.filter((p) => !isAbsolute(p)).map((p) => slashes(p).replace(/\/$/, '')))].sort();

// The same table, read by the hook that governs Claude Code and the others.
const PYTHON_SIDE = `
import json, sys
sys.path.insert(0, sys.argv[1])
from dashclaw_agent_intel.shell_write_paths import shell_write_paths
out = []
for c in json.load(sys.stdin):
    found = shell_write_paths(c["command"], sys.argv[2], c.get("powershell", False))
    out.append({"paths": found, "unresolved": bool(found.unresolved), "refused": found.refused})
json.dump(out, sys.stdout)
`;
const python = process.platform === 'win32' ? 'python' : 'python3';
const hasPython = spawnSync(python, ['--version']).status === 0;

describe('shell writes', () => {
  it.each(cases)('$command', ({ command, writes, powershell, unresolved = false }) => {
    const found = names(command, NOWHERE, powershell);
    expect(relativeNames(found)).toEqual([...writes].sort());
    for (const path of writes) expect(found.map(slashes)).toContain(slashes(join(NOWHERE, path)));
    const read = shellWrites(command, [NOWHERE], powershell);
    expect([read.unresolved.length > 0, read.refused]).toEqual([unresolved, null]);
  });

  it.skipIf(!hasPython)('reads every form the way the Python hook does', () => {
    const res = spawnSync(python, ['-c', PYTHON_SIDE, resolve('hooks'), NOWHERE], { input: JSON.stringify(cases), encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    JSON.parse(res.stdout).forEach((read, i) => {
      // hook: false marks a form that only the plugin reads. hookUnresolved
      // marks one the hook also warns about: it reports text piped to a shell.
      const { command, writes, hook, unresolved = false, hookUnresolved = unresolved } = cases[i];
      if (hook === false) return;
      expect(relativeNames(read.paths), command).toEqual([...writes].sort());
      expect([read.unresolved, read.refused], command).toEqual([hookUnresolved, null]);
    });
  });

  it('follows cd, and leaves the folder of a subshell behind', () => {
    const found = names('cd a; cd b; (cd c; touch d); touch e');
    expect(found).toContain(join(NOWHERE, 'a/b/c/d'));
    expect(found).toContain(join(NOWHERE, 'a/b/e'));
    expect(found).not.toContain(join(NOWHERE, 'a/b/c/e'));
  });

  it('folds a path that walks up and down again', () => {
    expect(names('echo x > app/../secrets/key')).toEqual([join('secrets', 'key'), join(NOWHERE, 'secrets/key')]);
    expect(names('cd app && echo x > ../secrets/key')).toContain(join(NOWHERE, 'secrets/key'));
    expect(names('touch ../a')).toEqual([resolve(NOWHERE, '../a')]);
  });

  it('expands the home folder', () => {
    expect(names('echo x >> ~/.bashrc')).toEqual([join(homedir(), '.bashrc')]);
    expect(names('echo x >> "$HOME/.bashrc"')).toEqual([join(homedir(), '.bashrc')]);
  });

  it('lists a folder that goes away as a folder, for a rule such as "secrets/**"', () => {
    for (const command of ['rm -rf secrets', 'rm -r secrets/', 'mv secrets old', 'git rm -r secrets']) {
      expect(names(command).map(slashes)).toEqual(expect.arrayContaining(['secrets', 'secrets/', slashes(`${NOWHERE}/secrets/`)]));
    }
  });

  it('never throws on strange input', () => {
    const strange = ['', '   ', "'", '"', '$(', '`', '<<', '<<EOF', '>', 'cd', 'cp', 'for', 'find', 'xargs', 'timeout', '((((', 'echo > $', 'echo > ${',
      'constructor a b', 'toString', 'a'.repeat(50000), '$('.repeat(200), '{a,b}'.repeat(40), `rm ${'*/'.repeat(30)}`];
    for (const command of strange) for (const powershell of [false, true]) {
      expect(Array.isArray(shellWrites(command, [NOWHERE], powershell).writes), command.slice(0, 20)).toBe(true);
    }
  });

  it('refuses a command past its limits, and quickly', () => {
    const upTo = (n) => Array.from({ length: n }, (_, i) => i);
    const huge = [
      `touch f{${upTo(200)}}{${upTo(1000)}}`, `touch ${upTo(3000).map((i) => `j${i}`).join(' ')}`, 'echo '.repeat(60000),
      `${'$('.repeat(300)}x`, `${'eval '.repeat(10)}x`, `rm ${'{a,b}'.repeat(40)}`, '"$('.repeat(5000), "bash -c '".repeat(4000) + 'x'.repeat(170000),
    ];
    for (const command of huge) {
      const started = Date.now();
      expect(shellWrites(command, [NOWHERE], false).refused, command.slice(0, 20)).toBeTruthy();
      expect(Date.now() - started, command.slice(0, 20)).toBeLessThan(5000);
    }
  });

  it('reads long but plain commands', () => {
    const read = shellWrites(`${'command '.repeat(1000)}rm .env`, [NOWHERE], false);
    expect(read).toEqual({ writes: [{ path: '.env', dir: NOWHERE }], unresolved: [], refused: null });
    expect(shellWrites(`a=x;${'a=$a$a;'.repeat(40)}`, [NOWHERE], false).refused).toBeNull();
    for (const text of ['((', '(', '$((', '<<a ', '"$(x)" ', '[[ ', '`', '>', '<(x) ']) {
      const started = Date.now();
      shellWrites(text.repeat(Math.floor(190000 / text.length)), [NOWHERE], false);
      expect(Date.now() - started, text).toBeLessThan(5000);
    }
  }, 60_000); // each command has its own limit above
});

describe('patchPaths', () => {
  it('names every added, updated, deleted and moved file', () => {
    expect(patchPaths({ input: [
      '*** Begin Patch',
      '*** Add File: docs/new.md', '+*** Add File: not/a/header',
      '*** Delete File: old.txt',
      '*** Update File: src/a.ts', '*** Move to: src/b.ts', '@@', '-x', '+y',
      '  ***Delete  file: secrets/key',
      '*** Move File: c -> d',
      '*** End Patch',
    ].join('\r\n') })).toEqual(['docs/new.md', 'old.txt', 'src/a.ts', 'src/b.ts', 'secrets/key', 'c', 'd']);
  });

  it('is empty for something that is not a patch', () => {
    expect(patchPaths({ input: 'hello' })).toEqual([]);
    expect(patchPaths(undefined)).toEqual([]);
  });
});

describe('names on a real disk', () => {
  let work;
  const toolNames = (path) => namesForPolicy([{ path }], [work]);
  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'oc-paths-')));
    mkdirSync(join(work, 'secrets'));
    mkdirSync(join(work, 'app'));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('gives every path its spelling, its relative and its absolute name', () => {
    expect(toolNames('app/a.txt')).toEqual({ paths: ['app/a.txt', join(work, 'app/a.txt')], links: [] });
    expect(toolNames(join(work, 'app/a.txt')).paths).toEqual([join(work, 'app/a.txt'), join('app', 'a.txt')]);
    expect(toolNames('app/../secrets/key').paths).toEqual(['app/../secrets/key', join('secrets', 'key'), join(work, 'secrets/key')]);
  });

  it('reads the path forms OpenClaw accepts', () => {
    expect(toolNames('@secrets/key').paths).toContain(join(work, 'secrets/key'));
    expect(toolNames('~/.ssh/id_rsa').paths).toContain(join(homedir(), '.ssh/id_rsa'));
    expect(toolNames(`file://${work}/secrets/key`).paths).toContain(join(work, 'secrets/key'));
  });

  it('knows a cd that works from one that fails', () => {
    expect(relativeNames(names('cd app && touch .env', work))).toEqual(['app/.env']);
    expect(relativeNames(names('cd nope; touch .env', work))).toEqual(['.env', 'nope/.env']);
  });

  it('lists what a pattern matches', () => {
    writeFileSync(join(work, '.env'), '');
    writeFileSync(join(work, 'app/one.log'), '');
    expect(names('rm .e*', work)).toContain('.env');
    expect(names('rm *', work)).not.toContain('.env');
    expect(names("rm '.e*'", work)).not.toContain('.env');
    expect(names('rm */*.log', work)).toContain(join('app', 'one.log'));
    expect(names('for f in *; do rm "$f/one.log"; done', work)).toContain(join('app', 'one.log'));
  });

  it('lists the files of a folder that goes away, and of a find', () => {
    writeFileSync(join(work, 'secrets/key'), '');
    for (const command of ['rm -rf secrets', 'mv secrets elsewhere', 'find . -name "k*" -delete', 'find secrets -exec rm {} +']) {
      expect(names(command, work), command).toContain(join('secrets', 'key'));
    }
    mkdirSync(join(work, 'app/node_modules'));
    writeFileSync(join(work, 'app/node_modules/x'), '');
    expect(names('rm -rf app', work)).not.toContain(join('app', 'node_modules', 'x'));
  });

  it.skipIf(process.platform === 'win32')('follows a link to the file the write lands in', () => {
    symlinkSync('secrets/key', join(work, 'notes.txt')); // the target does not exist yet
    symlinkSync(join(work, 'secrets'), join(work, 'app/data'));
    expect(toolNames('notes.txt').links).toEqual([join(work, 'secrets/key')]);
    expect(names('echo x > notes.txt', work)).toContain(join(work, 'secrets/key'));
    expect(names('cd app/data && echo x > key', work)).toContain(join(work, 'secrets/key'));
    // After a link, ".." is the parent of the folder the link leads to.
    expect(toolNames('app/data/../top.txt').paths).toContain(join(work, 'top.txt'));
  });

  it.skipIf(process.platform === 'win32')('does not call a link above the workspace a detour', () => {
    symlinkSync(work, join(work, 'app/here'));
    expect(namesForPolicy([{ path: 'a.txt' }], [join(work, 'app/here')]).links).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('ends on links that point at each other', () => {
    symlinkSync('b', join(work, 'a'));
    symlinkSync('a', join(work, 'b'));
    expect(() => toolNames('a')).not.toThrow();
  });
});
