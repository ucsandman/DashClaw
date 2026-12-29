import { describe, it, expect } from 'vitest';
import { readCode } from '../../../app/lib/guard/engine/code';
import type { Effect, Lang } from '../../../app/lib/guard/engine/types';
import { EXTRA, EXTRA2, SAFE_SCRIPTS, stubShell, worst, type Row } from './code-cases';

const CODE_LANGS: Lang[] = ['python', 'node', 'ruby', 'perl', 'php'];

/** A shell stub that records every command handed over. */
function recorder(): { seen: string[]; shell: (c: string) => Effect[] } {
  const seen: string[] = [];
  return { seen, shell: (c: string) => { seen.push(c); return [{ kind: 'run', harm: 'none', rule: 'stub', sure: true }]; } };
}

describe('guard engine code reader: more forms', () => {
  [...EXTRA, ...EXTRA2].forEach((row: Row, i) => {
    it(`#${i} ${row[0]} ${row[2]}: ${row[1].replace(/\s+/g, ' ').slice(0, 90)}`, () => {
      const [lang, source, harm, kind] = row;
      const effects = readCode(lang, source, stubShell);
      expect(worst(effects)).toBe(harm);
      if (kind) expect(effects.map((e) => e.kind)).toContain(kind);
    });
  });
});

describe('guard engine code reader: whole safe scripts never stop', () => {
  SAFE_SCRIPTS.forEach(([lang, source], i) => {
    it(`#${i} ${lang}: ${source.replace(/\s+/g, ' ').slice(0, 80)}`, () => {
      expect(worst(readCode(lang, source, stubShell))).not.toBe('stop');
    });
  });
});

describe('guard engine code reader: the command handed to the shell reader', () => {
  const cases: Array<[Lang, string, string]> = [
    ['python', "import os; os.system('rm -rf ~')", 'rm -rf ~'],
    ['python', "import subprocess; subprocess.run(['rm','-rf','/'])", 'rm -rf /'],
    ['python', "import subprocess; subprocess.run(['git','commit','-m','fix the bug'])", "git commit -m 'fix the bug'"],
    ['python', "import subprocess\nsubprocess.run(['bash', '-c', 'rm -rf ~'])", "bash -c 'rm -rf ~'"],
    ['python', "import base64,os;os.system(base64.b64decode('cm0gLXJmIH4=').decode())", 'rm -rf ~'],
    ['python', "import os\ncmd = 'rm'\nos.system(f'{cmd} -rf {os.path.expanduser(\"~\")}')", 'rm -rf ~'],
    ['python', "import subprocess, sys\nsubprocess.run([sys.executable, '-m', 'pytest'])", 'python -m pytest'],
    ['python', "import subprocess, sys\nsubprocess.run(['git', 'checkout', sys.argv[1]])", 'git checkout "$DC_UNKNOWN"'],
    ['python', "import subprocess\nsubprocess.run('make clean', shell=True, cwd='/srv/app')", 'cd /srv/app && make clean'],
    ['node', "require('child_process').execSync('git push --force origin main')", 'git push --force origin main'],
    ['node', "const { spawnSync } = require('child_process'); spawnSync('psql', ['-c', 'DROP TABLE users'])", "psql -c 'DROP TABLE users'"],
    ['node', "require('child_process').execSync(`rm -rf ${process.env.HOME}/x`)", 'rm -rf ~/x'],
    ['node', "import { $ } from 'zx';\nawait $`git status`;", 'git status'],
    ['node', "require('child_process').execSync(['rm', '-rf', 'dist'].join(' '))", 'rm -rf dist'],
    ['ruby', "system('ls', '-la')", 'ls -la'],
    ['ruby', "`git log --oneline`", 'git log --oneline'],
    ['perl', 'system("git", "status");', 'git status'],
    ['perl', 'my $o = `uname -a`;', 'uname -a'],
    ['php', "passthru('whoami');", 'whoami'],
    ['php', "$c = 'ls ' . '-la'; shell_exec($c);", 'ls -la'],
  ];
  cases.forEach(([lang, source, command], i) => {
    it(`#${i} ${lang} hands over: ${command}`, () => {
      const rec = recorder();
      readCode(lang, source, rec.shell);
      expect(rec.seen).toContain(command);
    });
  });

  it('returns the shell reader effects untouched', () => {
    const mine: Effect = { kind: 'git_destroy', harm: 'stop', rule: 'git.push.force', target: 'main', sure: true };
    const effects = readCode('node', "require('child_process').execSync('git push --force origin main')", () => [mine]);
    expect(effects).toContainEqual(mine);
  });

  it('survives a shell reader that throws', () => {
    const effects = readCode('python', "import os; os.system('ls')", () => { throw new Error('boom'); });
    expect(Array.isArray(effects)).toBe(true);
  });

  it('without a shell reader, a destructive marker still stops and a plain command does not', () => {
    expect(worst(readCode('python', "import os; os.system('rm -rf ~')"))).toBe('stop');
    expect(worst(readCode('python', "import os; os.system('ls -la')"))).toBe('none');
  });
});

describe('guard engine code reader: folded targets', () => {
  const cases: Array<[Lang, string, string]> = [
    ['python', "import shutil, os; shutil.rmtree(os.path.expanduser('~'))", '~'],
    ['python', "import shutil, os; shutil.rmtree(os.path.join(os.environ['HOME'], 'work', 'app'))", '~/work/app'],
    ['python', "import shutil\nfrom pathlib import Path\nshutil.rmtree(Path.home() / 'a' / 'b')", '~/a/b'],
    ['python', "import shutil\nparts = ['/', 'etc']\nshutil.rmtree(''.join(parts))", '/etc'],
    ['python', "import shutil, os\nshutil.rmtree(os.getcwd())", '.'],
    ['node', "require('fs').rmSync(require('path').join(require('os').homedir(), 'x'), {recursive:true})", '~/x'],
    ['node', "require('fs').rmSync(process.cwd(), {recursive:true})", '.'],
    ['node', "require('fs').rmSync(__dirname + '/../..', {recursive:true})", './../..'],
    ['node', "const a = '/va'; const b = 'r/lib';\nrequire('fs').rmSync(a + b, {recursive:true})", '/var/lib'],
    ['ruby', "require 'fileutils'; FileUtils.rm_rf(File.join(Dir.home, 'x'))", '~/x'],
    ['perl', 'use File::Path; rmtree("$ENV{HOME}/x");', '~/x'],
    ['php', "array_map('unlink', glob(getenv('HOME') . '/*'));", '~/*'],
  ];
  cases.forEach(([lang, source, target], i) => {
    it(`#${i} ${lang} folds to ${target}`, () => {
      const effects = readCode(lang, source, stubShell);
      expect(effects.filter((e) => e.kind === 'delete').map((e) => e.target)).toContain(target);
    });
  });
});

describe('guard engine code reader: never throws, never hangs', () => {
  const junk = [
    '', ' ', '"', "'''", '`${', '((((((((', '}}}}', 'a'.repeat(5000), '\u0000\u0001\u0002', 'x = ' + '['.repeat(3000), 'f('.repeat(2000),
    "'" + 'a'.repeat(100000), 'a.b.'.repeat(20000), '<<~EOS\n', 'q{', '%w[', 'eval('.repeat(500) + "'1'" + ')'.repeat(500), '${'.repeat(2000),
    'f"{' + '{'.repeat(500), '\\'.repeat(999), 'import\nfrom\nfor\ndef\n', 'for (;;', '$$$$$$', '@@@@', '<?php', '=begin', '=pod', '/'.repeat(1000),
  ];
  for (const lang of [...CODE_LANGS, 'sh', 'sql', 'cmd', 'powershell'] as Lang[]) {
    it(`${lang}: odd input comes back as a list, fast`, () => {
      for (const src of junk) {
        const t0 = Date.now();
        const effects = readCode(lang, src, stubShell);
        expect(Array.isArray(effects)).toBe(true);
        expect(Date.now() - t0).toBeLessThan(1500);
        for (const e of effects) expect(typeof e.rule).toBe('string');
      }
    });
  }

  it('a non string source is an honest unread', () => {
    const effects = readCode('python', undefined as unknown as string);
    expect(effects[0]?.rule).toBe('code.unread');
    expect(effects[0]?.sure).toBe(false);
  });

  it('a source past the size cap is unread with harm none, unless a destructive marker shows', () => {
    const filler = 'x = 1\n'.repeat(40000);
    const plain = readCode('python', filler);
    expect(plain).toEqual([{ kind: 'exec_opaque', harm: 'none', rule: 'code.unread', sure: false }]);
    const marked = readCode('python', filler + "import os\nos.system('rm -rf /')\n");
    expect(marked[0]?.harm).toBe('stop');
    expect(marked[0]?.sure).toBe(false);
    const far = readCode('python', 'x = 1\n'.repeat(120000) + "import os\nos.system('rm -rf /')\n");
    expect(far[0]?.harm).toBe('stop');
  });

  it('a long but readable script is read in well under a second', () => {
    const big = "import os\nx = os.path.join('a', 'b')\nprint(x)\n".repeat(3000);
    const t0 = Date.now();
    const effects = readCode('python', big);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(worst(effects)).toBe('none');
  });

  it('a destructive call at the end of a long script is still found', () => {
    const big = "import os\nprint(os.getcwd())\n".repeat(2000) + "import shutil\nshutil.rmtree(os.path.expanduser('~'))\n";
    expect(worst(readCode('python', big))).toBe('stop');
  });

  it('a one liner takes about a millisecond', () => {
    const src = "import shutil, os; shutil.rmtree(os.path.expanduser('~'))";
    readCode('python', src);
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) readCode('python', src);
    expect((performance.now() - t0) / 200).toBeLessThan(5);
  });

  it('ordinary one liners are sure and harmless', () => {
    const plain: Array<[Lang, string]> = [
      ['python', "import json,sys; print(json.load(sys.stdin)['version'])"],
      ['python', "import sys; print(sys.version)"],
      ['python', "print(sum(range(10)) / 3)"],
      ['node', "console.log(require('./package.json').version)"],
      ['node', 'console.log(process.version)'],
      ['ruby', 'puts RUBY_VERSION'],
      ['perl', 'print "$]\\n"'],
      ['php', 'echo PHP_VERSION;'],
    ];
    for (const [lang, src] of plain) {
      const effects = readCode(lang, src, stubShell);
      expect(effects).toHaveLength(1);
      expect(effects[0]?.harm).toBe('none');
      expect(effects[0]?.sure).toBe(true);
      expect(['read', 'run']).toContain(effects[0]?.kind);
    }
  });

  it('sh and sql sources go to their own readers', () => {
    const rec = recorder();
    readCode('sh', 'ls -la', rec.shell);
    expect(rec.seen).toEqual(['ls -la']);
    expect(Array.isArray(readCode('sql', 'SELECT 1'))).toBe(true);
  });
});
