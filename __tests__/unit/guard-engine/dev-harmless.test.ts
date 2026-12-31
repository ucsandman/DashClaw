import { describe, expect, it } from 'vitest';
import {
  awkSystemCalls, DEV_RULE_IDS, devReaders, devRulePhrase, harmlessToolCount, inlineCode, readDev,
} from '../../../app/lib/guard/engine/cli/dev';
import type { Effect } from '../../../app/lib/guard/engine/types';
import { type Case, harmOf, read, rulesOf } from './dev-helpers';

const TABLE: Case[] = [
  ['vitest run', 'none', 'dev.test.vitest'],
  ['jest --coverage', 'none', 'dev.test.jest'],
  ['pytest -q tests/test_auth.py', 'none', 'dev.test.pytest'],
  ['tsc --noEmit', 'none', 'dev.typecheck.tsc'],
  ['mypy src', 'none', 'dev.typecheck.mypy'],
  ['eslint . --max-warnings 0', 'none', 'dev.lint.eslint'],
  ['ruff check .', 'none', 'dev.lint.ruff'],
  ['prettier --check .', 'none', 'dev.format.prettier'],
  ['black --check .', 'none', 'dev.format.black'],
  ['gofmt -l .', 'none', 'dev.format.gofmt'],
  ['rg -n "useState" src', 'none', 'dev.search.rg'],
  ['grep -rn TODO src', 'none', 'dev.search.grep'],
  ['ls -la', 'none', 'dev.view.ls'],
  ['cat README.md', 'none', 'dev.view.cat'],
  ['head -50 package.json', 'none', 'dev.view.head'],
  ['wc -l src/index.ts', 'none'],
  ['jq .version package.json', 'none'],
  ['pwd', 'none'],
  ['echo "rm -rf / is dangerous"', 'none'],
  ['which node', 'none'],
  ['uname -a', 'none'],
  ['df -h', 'none'],
  ['ps aux', 'none'],
  ['node --version', 'none'],
  ['python3 --version', 'none'],
  ['node scripts/build.js', 'none', 'dev.run.node'],
  ['python scripts/seed.py', 'none', 'dev.run.python'],
  ['python -m pytest -q', 'none', 'dev.test.pytest'],
  ['python -m venv .venv', 'none'],
  ['python -m pip install -r requirements.txt', 'none', 'pkg.install.lockfile'],
  ['python -m pip install requests', 'gray', 'pkg.install.new'],
  ['python -m http.server 8000', 'none', 'dev.serve.http_server'],
  ['python3 -m http.server 8000 --bind 0.0.0.0', 'stop', 'dev.serve.exposed'],
  ['python3 -m http.server 8000 --bind 127.0.0.1', 'none'],
  ['sed -n 1,20p src/index.ts', 'none', 'dev.text.sed'],
  ["sed -i 's/foo/bar/g' src/index.ts", 'none', 'dev.edit.in_place'],
  ["sed -i 's/^PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config", 'stop', 'dev.edit.system_file'],
  ["sed -i '$ a evil' ~/.bashrc", 'stop', 'dev.edit.startup_file'],
  ["awk '{print $1}' access.log", 'none', 'dev.text.awk'],
  ['awk \'BEGIN{system("id")}\'', 'gray', 'dev.text.awk.system'],
  ['next build', 'none'],
  ['vite build', 'none'],
  ['webpack --mode production', 'none'],
];

describe('dev readers: harmless table', () => {
  it.each(TABLE)('%s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });

  it('table entries are sure, harm none and carry the tool', () => {
    expect(read('vitest run')[0]).toEqual({ kind: 'run', harm: 'none', rule: 'dev.test.vitest', tool: 'vitest', sure: true });
    expect(read('rg foo')[0]).toMatchObject({ kind: 'read', harm: 'none', sure: true });
  });

  it('covers several hundred tools', () => {
    expect(harmlessToolCount()).toBeGreaterThan(400);
    expect(Object.keys(devReaders).length).toBeGreaterThan(900);
  });

  it('every reader key is lower case, the way the core looks tools up', () => {
    for (const k of Object.keys(devReaders)) expect(k).toBe(k.toLowerCase());
  });

  it('leaves the tools of other areas alone', () => {
    for (const t of ['rm', 'mv', 'cp', 'find', 'dd', 'chmod', 'chown', 'sudo', 'bash', 'sh', 'ssh', 'curl', 'wget', 'psql', 'aws', 'kubectl', 'terraform', 'xargs', 'tee', 'truncate', 'shred', 'eval', 'env', 'nc']) {
      expect(Object.prototype.hasOwnProperty.call(devReaders, t), t).toBe(false);
      expect(readDev([t, 'x'], `${t} x`), t).toBeNull();
    }
    expect(readDev(['definitely-not-a-tool'], '')).toBeNull();
    expect(readDev([], '')).toBeNull();
  });

  it('reads a tool given by path, with .exe, or with a version', () => {
    expect(readDev(['/usr/bin/git', 'push', '-f', 'origin', 'main'], '')?.[0]).toMatchObject({ harm: 'stop' });
    expect(readDev(['C:\\Program Files\\Git\\bin\\git.exe', 'status'], '')?.[0]).toMatchObject({ harm: 'none' });
    expect(readDev(['./node_modules/.bin/vitest', 'run'], '')?.[0]).toMatchObject({ rule: 'dev.test.vitest' });
  });

  it('inlineCode hands code on the command line to the core', () => {
    expect(inlineCode(['python3', '-c', 'import os; os.remove("x")'])).toEqual({ lang: 'python', source: 'import os; os.remove("x")' });
    expect(inlineCode(['node', '-e', 'process.exit(0)'])).toEqual({ lang: 'node', source: 'process.exit(0)' });
    expect(inlineCode(['node', '--eval=1+1'])).toEqual({ lang: 'node', source: '1+1' });
    expect(inlineCode(['bun', '-e', 'x()'])).toMatchObject({ lang: 'node', source: 'x()' });
    expect(inlineCode(['deno', 'eval', 'Deno.exit()'])).toMatchObject({ lang: 'node' });
    expect(inlineCode(['ruby', '-e', 'puts 1'])).toMatchObject({ lang: 'ruby' });
    expect(inlineCode(['perl', '-e', 'print 1'])).toMatchObject({ lang: 'perl' });
    expect(inlineCode(['php', '-r', 'echo 1;'])).toMatchObject({ lang: 'php' });
    expect(inlineCode(['python', 'script.py', '-c', 'x'])).toBeNull();
    expect(inlineCode(['node', 'server.js'])).toBeNull();
    expect(inlineCode([])).toBeNull();
  });

  it('awkSystemCalls lists the commands an awk program runs', () => {
    expect(awkSystemCalls(['awk', 'BEGIN{system("rm -rf ~")}'])).toEqual(['rm -rf ~']);
    expect(awkSystemCalls(['awk', '{print $1}', 'f.txt'])).toEqual([]);
  });

  it('every rule a reader emits has a phrase', () => {
    for (const id of DEV_RULE_IDS) expect(devRulePhrase(id), id).toBeTruthy();
    const cmds = [
      'git push -f origin main', 'git status', 'git frobnicate', 'gh repo delete a/b', 'gh pr list', 'docker compose up -d', 'docker compose down -v',
      'npm publish', 'npm run db:reset', 'npx unknown-tool', 'apt-get purge sudo', 'systemctl stop sshd', 'kill -9 -1', 'crontab -r', 'diskutil eraseDisk x y z',
      'vitest run', 'cat a', "sed -i s/a/b/ f", 'python3 -c pass', 'python -m http.server --bind 0.0.0.0', 'cargo build', 'mvn test', 'sysctl -a', 'make deploy', 'uname',
    ];
    for (const c of cmds) for (const e of read(c)) expect(devRulePhrase(e.rule), `${c} -> ${e.rule}`).toBeTruthy();
    expect(devRulePhrase('cloud.s3.rm')).toBeNull();
  });

  it('never throws and always answers with well formed effects', () => {
    const words = ['', '-', '--', '-f', '--force', '-rf', '.', '/', '~', '*', 'main', 'origin', '+main', ':main', '$X', '$(x)', '`x`', '-c', 'a=b', '--all', '-1', '0', 'delete', 'rm', 'push', 'run', 'exec', 'prune', '-v', '-9', '\u0000', 'é', ' ', '"', "'", '--volumes', 'stop', 'sshd', '-X', 'DELETE', '--', 'api', 'system', 'volume', 'config', 'set', 'install', 'remove', '-e', '-m', 'http.server'];
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const kinds = new Set<string>();
    let calls = 0;
    for (const [tool, reader] of Object.entries(devReaders)) {
      const shapes: string[][] = [[tool], [tool, ''], [tool, '--help'], [tool, '--'], [tool, '-']];
      for (let i = 0; i < 6; i++) {
        const argv = [tool];
        for (let n = rnd(6); n > 0; n--) argv.push(words[rnd(words.length)] ?? '');
        shapes.push(argv);
      }
      for (const argv of shapes) {
        let out: Effect[] | null = null;
        expect(() => { out = reader(argv, argv.join(' ')); }, argv.join(' ')).not.toThrow();
        calls++;
        expect(out, argv.join(' ')).not.toBeNull();
        for (const e of out ?? []) {
          kinds.add((e as Effect).kind);
          expect(['none', 'gray', 'stop']).toContain((e as Effect).harm);
          expect(typeof (e as Effect).rule).toBe('string');
          expect(typeof (e as Effect).sure).toBe('boolean');
          expect(devRulePhrase((e as Effect).rule), `${argv.join(' ')} -> ${(e as Effect).rule}`).toBeTruthy();
        }
      }
    }
    expect(calls).toBeGreaterThan(9000);
    expect(kinds.size).toBeGreaterThan(8);
  });

  it('an empty argv, a wrong first word and junk types give null or an honest answer, not a throw', () => {
    const git = devReaders.git;
    expect(git?.([], '')).toBeNull();
    expect(() => git?.(['git', undefined as unknown as string], '')).not.toThrow();
    expect(() => git?.(null as unknown as string[], '')).not.toThrow();
    expect(() => readDev(null as unknown as string[], '')).not.toThrow();
    expect(() => devReaders.docker?.(['docker', 'run', '-v'], '')).not.toThrow();
    expect(() => devReaders.npm?.(['npm', 'run'], '')).not.toThrow();
  });
});
