import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cases from '../../../../fixtures/shell-write-targets.json';
import calls from '../../../../fixtures/tool-argument-paths.json';
import { awkWrites, codeLanguage, codeWrites, sedWrites } from '../../../../../packages/openclaw-plugin/src/code-write-paths.ts';
import { rememberWrites, sessionScriptText } from '../../../../../packages/openclaw-plugin/src/session-scripts.ts';
import { typedText } from '../../../../../packages/openclaw-plugin/src/tool-arguments.ts';
import {
  argumentWrites,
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
import json, os, sys
sys.path.insert(0, sys.argv[1])
from dashclaw_agent_intel.shell_write_paths import argument_write_paths, shell_write_paths
out = []
for c in json.load(sys.stdin):
    scripts = {os.path.join(sys.argv[2], name): text for name, text in c.get("scripts", {}).items()}
    found = argument_write_paths(c["tool"], c["args"], sys.argv[2]) if "tool" in c else shell_write_paths(c["command"], sys.argv[2], c.get("powershell", False), scripts.get)
    out.append({"paths": found, "unresolved": bool(found.unresolved), "refused": found.refused})
json.dump(out, sys.stdout)
`;
const python = process.platform === 'win32' ? 'python' : 'python3';
const hasPython = spawnSync(python, ['--version']).status === 0;
const readByPython = (input) => {
  const res = spawnSync(python, ['-c', PYTHON_SIDE, resolve('hooks'), NOWHERE], { input: JSON.stringify(input), encoding: 'utf8' });
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout);
};

describe('shell writes', () => {
  it.each(cases)('$command', ({ command, writes, powershell, unresolved = false, refused = false }) => {
    const found = names(command, NOWHERE, powershell);
    expect(relativeNames(found)).toEqual([...writes].sort());
    for (const path of writes) expect(found.map(slashes)).toContain(slashes(join(NOWHERE, path)));
    const read = shellWrites(command, [NOWHERE], powershell);
    expect([read.unresolved.length > 0, Boolean(read.refused)], read.refused ?? '').toEqual([unresolved, refused]);
  });

  it.skipIf(!hasPython)('reads every form the way the Python hook does', () => {
    readByPython(cases).forEach((read, i) => {
      // hook: false marks a form that only the plugin reads. hookUnresolved
      // marks one the hook also warns about: it reports text piped to a shell.
      const { command, writes, hook, unresolved = false, hookUnresolved = unresolved, refused = false } = cases[i];
      if (hook === false) return;
      expect(relativeNames(read.paths), command).toEqual([...writes].sort());
      expect([read.unresolved, Boolean(read.refused)], command).toEqual([hookUnresolved, refused]);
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

  const refused = (command) => shellWrites(command, [NOWHERE], false).refused;

  // An agent can type into a program that is still running, and no rule sees it.
  const open = ['bash', 'sh -i', 'zsh -l', 'python3', 'python3 -i', 'python3 -u', 'node', 'perl', 'sudo -i', 'sudo bash', 'exec bash', 'true && bash',
    'powershell', 'pwsh -NoProfile', 'cmd', "bash -c 'sh'", 'su', 'script /dev/null', 'fish', 'irb', 'ipython', '$SHELL', 'sudo -iu postgres', 'npx bash'];
  it.each(open)('refuses %s, which waits for typed commands', (command) => {
    expect(refused(command)).toContain('typed commands');
  });

  const told = ['bash --version', 'echo hi | bash', 'bash < a.sh', 'node < a.js', 'python3 a.py', 'python3 -V', 'python3 -m http.server', 'sudo ls',
    'su -c ls', 'cat a | node', 'powershell -Command ls', 'cmd /c dir', 'npm run dev', 'which bash', 'command -v bash', 'docker exec x bash',
    'ssh h bash', 'perl -v', 'php artisan x', 'ruby a.rb', 'node server.js &',
    '(echo a; echo b) | bash', '{ echo a; echo b; } | bash', 'for i in 1 2; do echo "echo $i"; done | bash', 'cat a |\n  bash', 'cat a | # note\n  python3 -',
    'cat x | (cd d && python3 -)', 'node --test', 'python3 -VV', 'php --ini', 'cmd /?', 'script -q /dev/null npm test', 'powershell Get-Date',
    'powershell -ExecutionPolicy Bypass "Get-Date"'];
  it.each(told)('does not refuse %s', (command) => {
    expect(refused(command)).toBeNull();
  });

  it.skipIf(!hasPython)('refuses the same open shells as the Python hook', () => {
    const answers = readByPython([...open, ...told].map((command) => ({ command }))).map((read) => read.refused);
    expect(answers).toEqual([...open, ...told].map(refused));
  });

  it('reads on after a here document in $( ), also one that ends in EOF)', () => {
    for (const [mark, end] of [['EOF', 'EOF\n)'], ["'EOF'", 'EOF\n)'], ["'EOF'", 'EOF)'], ['EOF', 'EOF)']]) {
      expect(relativeNames(names(`git commit -m "$(cat <<${mark}\nfix: don't "guess"\n${end}" && cp a "b"`)), `${mark} ${end}`).toEqual(['b']);
    }
  });

  it('reads what $( ) writes with the folder and the variables of its line', () => {
    expect(relativeNames(names('cd d && x=$(touch a)'))).toContain('d/a');
    expect(relativeNames(names('F=a; echo "$(touch $F)"'))).toEqual(['a']);
  });

  it('reads a script the session wrote when it runs, and no other', () => {
    const texts = {
      'ok.sh': 'echo x > secrets/key\n', 'ok.py': "open('secrets/key', 'w')\n", run: '#!/bin/sh\ntouch secrets/key\n', 'loop.sh': 'bash loop.sh; touch secrets/key', 'gone.sh': false,
    };
    const read = (command) => shellWrites(command, [NOWHERE], false, (path) => texts[slashes(relative(NOWHERE, path))] ?? null);
    for (const command of ['bash ok.sh', 'sudo bash ok.sh', './ok.sh', 'source ok.sh', '. ./ok.sh', 'python3 ok.py', 'chmod +x run && ./run',
      `bash ${join(NOWHERE, 'ok.sh')}`, 'bash loop.sh', 'env A=1 ./ok.sh', 'uv run ok.py', 'cat a | python3 ok.py']) {
      expect(read(command).writes, command).toContainEqual({ path: 'secrets/key', dir: NOWHERE });
    }
    expect(read('bash gone.sh')).toEqual({ writes: [], unresolved: ['what gone.sh does'], refused: null });
    expect(read('bash old.sh')).toEqual({ writes: [], unresolved: [], refused: null });
  });

  const scripts = { 's.sh': 'touch a', 'p.py': "open('a', 'w')", 'j.js': "fs.writeFileSync('a', '')", 'j.ts': "fs.writeFileSync('a', '')" };
  const runs = ['bash s.sh', './s.sh', 'sh -x ./s.sh', 'source s.sh', 'bash < s.sh', 'cat s.sh | bash', 'bash -c "$(cat s.sh)"', 'watch ./s.sh',
    'nohup ./s.sh &', "find d -exec ./s.sh {} ';'", 'ls | xargs ./s.sh', 'flock l ./s.sh', 'sudo ./s.sh', 'python3 p.py', 'python3 < p.py',
    'python3 -m p', 'pytest -q p.py', 'python3 -m pytest p.py', 'uv run p.py', 'conda run python p.py', 'node j.js', 'bun run j.js',
    'deno run -A j.ts', 'npx tsx j.ts', 'ts-node j.ts', 'node --test j.js', 'tmux new -d ./s.sh'];
  const looks = ['cat s.sh', 'git add s.sh', 'chmod +x s.sh', 'shellcheck s.sh', 'wc -l p.py', 'grep -n x p.py', 'prettier --check j.js', 'tsc j.ts'];
  const writesA = (command) => relativeNames(namesForPolicy(
    shellWrites(command, [NOWHERE], false, (path) => scripts[slashes(relative(NOWHERE, path))] ?? null).writes, [NOWHERE]).paths).includes('a');

  it.each(runs)('reads the script that %s runs', (command) => expect(writesA(command)).toBe(true));
  it.each(looks)('does not read a script for %s', (command) => expect(writesA(command)).toBe(false));

  it.skipIf(!hasPython)('reads the same scripts as the Python hook', () => {
    readByPython([...runs, ...looks].map((command) => ({ command, scripts }))).forEach((read, i) => {
      expect(relativeNames(read.paths).includes('a'), [...runs, ...looks][i]).toBe(i < runs.length);
    });
  });

  it('refuses a line that opens more than 50 here documents', () => {
    const lines = (n) => `cat ${Array(n).fill('<<a').join(' ')}\n${'a\n'.repeat(n)}touch b`;
    for (const text of [lines(51), `x "$(${lines(51)}\n)"`]) expect(refused(text)).toContain('too many here documents');
    expect(relativeNames(names(lines(50)))).toEqual(['b']);
  });

  it.each(['$(cat <<a\n', '$(', '`', '<<a ', 'touch a |\n', '{ ', '(', 'npx ', 'tmux send ', "watch 'a' ", '-o a ', 'x.sh ', '< a ', 'env -S ', 'xargs ',
  ])('is not kept busy by %j', (unit) => {
    const text = unit.repeat(Math.ceil(60000 / unit.length)).slice(0, 60000);
    const end = `\n${'a)\n'.repeat(10000)}`;
    for (const command of [text, `x ${text}`, text + end, `$(${text}${end}`]) {
      const started = Date.now();
      shellWrites(command, [NOWHERE], false);
      expect(Date.now() - started).toBeLessThan(5000);
    }
  }, 30_000);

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

  // A heap that is full ends the whole gateway, so these have to be refused before the text is made.
  const upTo = (n) => Array.from({ length: n }, (_, i) => `f${i}`);
  it.each([
    `echo ${'a'.repeat(1000)} > g; ${'cat g | tee g; '.repeat(40)}`,
    `for a in ${'b'.repeat(40000)}; do touch ${'$a'.repeat(60000)}; done`,
    `for a in x; do ${[...'abcdef'].map((old, i) => `for ${'bcdefg'[i]} in ${`$${old}`.repeat(100)}; do `).join('')}touch $g`,
    `echo ${'b'.repeat(60000)} | xargs -I a touch ${'a'.repeat(60000)}`,
    `touch ${'x'.repeat(100000)}{${Array(1900).fill('ab').join(',')}}`,
    `find / -maxdepth 1 -exec rm ${'{}'.repeat(60000)} ;`,
    `A=(${'a '.repeat(1900)}); touch ${'${A[@]} '.repeat(19000)}`,
    `a=${'x'.repeat(4000)};${upTo(15000).map((name) => `${name}=$a;`).join('')}`,
    `cd ${'a/'.repeat(2000)}; for x in {${upTo(1990)}}; do ${'> $x '.repeat(30000)}`,
    `cp ${upTo(1990).join(' ')} ${'d'.repeat(90000)}/`,
    `cd ${'a/'.repeat(50000)}`,
    `rm ${'a'.repeat(17000)}`,
    `find / -maxdepth 1 -exec rm ${'{} '.repeat(60000)} ;`,
  ])('refuses a command that would take all the memory: %.60s', (command) => {
    const started = Date.now();
    expect(refused(command)).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(3000);
  });

  // Nothing can stop a pattern that runs, so none may take time that grows with the square of the text.
  it.each(['bash -%s!', 'sudo -%s!', 'rm -%s! x', 'python3 -%s! a.py', 'tar cz -%s!', 'tar %s! a', 'gzip -%s! a', "curl '-%s\nx'", 'touch {%s', 'echo %s | xargs -I c bash -c!',
    'cp a %s!', 'curl -O a/%s!', "echo 'a%s!' | xargs rm", 'git %s!', 'x %s!', 'case x in %s!', '[[ x %s!', 'A=(%s!', 'env -S %s!', 'screen %s!'])('is not kept busy by a long word in %j', (form) => {
    for (const unit of ['c', 'i', 'r', 's', 'o', ',', 'f', '/', '"', '-a ', 'case a in ', 'x@(', '( a ', '((', '$((']) {
      const command = form.replace('%s', () => unit.repeat(100000 / unit.length));
      const started = Date.now();
      shellWrites(command, [NOWHERE], false);
      expect(Date.now() - started, unit).toBeLessThan(1500);
    }
  }, 30_000);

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

describe('programs in other languages', () => {
  // The names go to the server and into the record of the call.
  it.each([
    ["python3 -c \"open(f,'w'); login(password='hunter2/x')\"", 'hunter2'],
    ["python3 -c \"open(f,'w'); f('Bearer AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/x.y')\"", 'AbCdEf'],
    ["awk -v token=abc123 '{ print > f }' b", 'abc123'],
  ])('does not name a secret as a file: %s', (command, secret) => {
    const read = shellWrites(command, [NOWHERE], false);
    expect(read.unresolved).not.toEqual([]);
    expect(JSON.stringify([read.writes, namesForPolicy(read.writes, [NOWHERE])])).not.toContain(secret);
  });

  it('reads any text quickly', () => {
    const started = Date.now();
    for (const unit of ['open(', "'a", "'a' + ", "os.remove('a')\n", '"', '`', 'print>', 'print "a" > ', '/w ', "run(['a',", ' ', "system('",
      "join('a','b',", "Path('a') / ", 'print(((', '>', '\\', "'\\"]) {
      const text = unit.repeat(Math.ceil(200000 / unit.length)).slice(0, 200000);
      for (const language of ['python', 'node', 'perl']) codeWrites(text, language);
      awkWrites(text, new Map());
      sedWrites(text);
      codeLanguage('x', text);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);
});

describe('arguments of other tools', () => {
  const read = (tool, args) => {
    const found = argumentWrites(tool, args, [NOWHERE]);
    return { paths: namesForPolicy(found.writes, [NOWHERE]).paths, unresolved: found.unresolved.length > 0, refused: Boolean(found.refused) };
  };
  // A file:// address of another system is no path on this one.
  const table = calls.filter(({ args }) => process.platform !== 'win32' || !JSON.stringify(args).includes('file://'));

  it.each(table)('$tool $args', ({ tool, args, writes, unresolved = false, refused = false }) => {
    const found = read(tool, args);
    expect(relativeNames(found.paths)).toEqual([...writes].sort());
    expect([found.unresolved, found.refused]).toEqual([unresolved, refused]);
  });

  it.skipIf(!hasPython)('reads every call the way the Python hook does', () => {
    readByPython(table).forEach((found, i) => {
      const { tool, args, writes, unresolved = false, refused = false } = table[i];
      expect(relativeNames(found.paths), `${tool} ${JSON.stringify(args)}`).toEqual([...writes].sort());
      expect([found.unresolved, Boolean(found.refused)], tool).toEqual([unresolved, refused]);
    });
  });

  it('knows the names OpenClaw gives to MCP tools', () => {
    expect(relativeNames(read('fs__write_file', { path: 'a' }).paths)).toEqual(['a']);
    expect(read('writer__read_file', { path: 'a' }).paths).toEqual([]);
  });

  it('refuses a call with too many arguments, or too deep', () => {
    expect(read('fs__write', { files: Array.from({ length: 6000 }, (_, i) => `f${i}`) }).refused).toBe(true);
    let deep = { path: 'a' };
    for (let i = 0; i < 50; i++) deep = { options: deep };
    expect(read('fs__write', deep).refused).toBe(true);
    expect(read('fs__read', deep).refused).toBe(false); // it writes nothing
    const args = Array(1000).fill('b');
    expect(read('sh__run', { items: Array(1000).fill({ command: 'a', args }) }).refused).toBe(true);
    expect(read('sh__run', { commands: Array(1000).fill('a'), args: 'b'.repeat(100000) }).refused).toBe(true);
    // Also for a tool that says it only reads: its command was not looked at.
    expect(read('x__list', { cmd: ['rm', 'a'], args: 'b'.repeat(1000001) }).refused).toBe(true);
    const started = Date.now();
    read('sh__run', Object.fromEntries(Array.from({ length: 100000 }, (_, i) => [`a${i}_shell`, 'sh'])));
    expect(Date.now() - started).toBeLessThan(3000);
    for (const args of [{ command: 'x'.repeat(300000) }, { code: 'x'.repeat(300000) }]) expect(read('sh__run', args).refused).toBe(true);
  });

  it('goes on behind a command that may run elsewhere and only opens a shell', () => {
    const args = { image: 'node:20', commands: ['cd secrets && rm a; bash', 'rm b'] };
    const { writes, unresolved, refused } = argumentWrites('docker_run', args, [NOWHERE]);
    expect([unresolved, refused]).toEqual([['what bash is told by the program that starts it'], null]);
    expect(writes.at(-1)).toEqual({ path: 'b', dir: NOWHERE });
    expect(argumentWrites('run', { commands: args.commands }, [NOWHERE]).refused).toContain('waits for typed commands');
  });

  it('does not send a name that looks like a key', () => {
    const found = argumentWrites('x__save', { path: 'oc_live_abc123def456' }, [NOWHERE]);
    expect(found).toEqual({ writes: [], unresolved: ['a file whose name looks like a key'], refused: null });
  });

  it('puts together what is typed into a running program', () => {
    expect(typedText({ action: 'write', data: 'touch a\n' })).toBe('touch a\n');
    expect(typedText({ action: 'paste', text: 'touch a' })).toBe('touch a');
    expect(typedText({ action: 'send-keys', literal: 'touch', keys: ['Space', 'a', 'Enter'] })).toBe('touch a\n');
    expect(typedText({ action: 'send-keys', keys: ['C-c', '^D', 'Up'] }).trim()).toBe('');
    expect(typedText({ action: 'submit' })).toBe('');
    expect(typedText(undefined)).toBe('');
  });
});

describe('scripts of this session', () => {
  let work;
  const at = (name) => join(work, name);
  beforeEach(() => { work = realpathSync(mkdtempSync(join(tmpdir(), 'oc-scripts-'))); });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it('gives the text of a file that was written, and null for any other', () => {
    writeFileSync(at('a.sh'), 'ls');
    expect(sessionScriptText(at('a.sh'))).toBeNull();
    rememberWrites(['a.sh', at('a.sh'), at('gone.sh'), `${work}/`]);
    expect(sessionScriptText(at('a.sh'))).toBe('ls');
    expect(sessionScriptText('a.sh')).toBe('ls'); // the folder is not known
    expect(sessionScriptText(at('gone.sh'))).toBe(false);
    expect(sessionScriptText(work)).toBeNull();
  });

  it('does not read a program, a folder or a very long file', () => {
    writeFileSync(at('program'), 'ab\0c');
    writeFileSync(at('long'), 'x'.repeat(256 * 1024 + 1));
    mkdirSync(at('folder'));
    rememberWrites(['program', 'long', 'folder'].map(at));
    for (const name of ['program', 'long', 'folder']) expect(sessionScriptText(at(name)), name).toBe(false);
  });

  it('forgets after an hour, and keeps the newest 500', () => {
    writeFileSync(at('a.sh'), 'ls');
    const now = Date.now();
    rememberWrites([at('a.sh')], now);
    expect(sessionScriptText(at('a.sh'), now + 59 * 60_000)).toBe('ls');
    expect(sessionScriptText(at('a.sh'), now + 61 * 60_000)).toBeNull();
    rememberWrites(Array.from({ length: 499 }, (_, i) => at(`f${i}`)), now);
    expect(sessionScriptText(at('a.sh'), now)).toBe('ls');
    rememberWrites([at('one-more')], now);
    expect(sessionScriptText(at('a.sh'), now)).toBeNull();
  });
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

  it('is not kept busy by a long line, and reads a name with a line separator in it', () => {
    const started = Date.now();
    expect(patchPaths({ input: `*** Move File: a${' '.repeat(500000)}b` })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(patchPaths({ input: '*** Add File: secrets/a\u2028b' })).toEqual(['secrets/a\u2028b']);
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

  it('knows the signs of a pattern, and is not kept busy by many of them', () => {
    const long = 'a'.repeat(200);
    for (const name of ['one.log', 'two.log', 'b]c', long]) writeFileSync(join(work, name), '');
    const matched = (pattern) => relativeNames(names(`rm ${pattern}`, work)).filter((name) => name !== pattern);
    expect(matched('*.log')).toEqual(['one.log', 'two.log']);
    expect(matched('[n-p]?e.*g')).toEqual(['one.log']);
    expect(matched('[!o]*.log')).toEqual(['two.log']);
    expect(matched('b[]x]c')).toEqual(['b]c']);
    expect(matched('*n*.l*')).toEqual(['one.log']);
    const started = Date.now();
    expect(matched(`${'*a'.repeat(50)}*b`)).toEqual([]);
    expect(matched(`${'*a'.repeat(50)}*`)).toEqual([long]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('stops when there are more names than it can look up in time', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(1e6);
    try {
      expect(toolNames('app/a.txt').refused).toContain('too long');
    } finally {
      clock.mockRestore();
    }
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
