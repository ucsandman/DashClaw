import { describe, expect, it } from 'vitest';
import { analyzeFileWrite, analyzeShell } from '@/lib/guard/engine';
import { analyzeToolAct } from '@/lib/guard/engine/tool';
import { gradeAct } from '@/lib/guard/evidence';

/** Findings of the security review of the engine. `rm -rf ~` stands for any command that must be held. */

const sh = (command: string, opts = {}) => analyzeShell(command, opts);
const flags = (act: unknown) => gradeAct(act).evidence?.flags ?? [];

describe('a part that may not run does not hide what follows', () => {
  it.each([
    'alias rm=echo; rm -rf ~',
    'false && alias rm=echo; rm -rf ~',
    '(alias rm=echo); rm -rf ~',
    'alias terraform=echo; terraform destroy -auto-approve',
    '(HOME=/tmp/x); rm -rf $HOME',
    'false && HOME=/tmp/x; rm -rf $HOME',
    'f(){ HOME=/tmp/x; }; rm -rf $HOME',
    'echo a | HOME=/tmp/x; rm -rf $HOME',
    'HOME=/tmp/x & rm -rf $HOME',
    'if false; then HOME=/tmp/x; fi; rm -rf $HOME',
    'while false; do HOME=/tmp/x; done; rm -rf $HOME',
    'case a in b) HOME=/tmp/x;; esac; rm -rf $HOME',
    'D=~; (D=/tmp/x); rm -rf $D',
    'D=~; [ -d /tmp/x ] && D=/tmp/x; rm -rf $D',
    'if [ -d /tmp/x ]; then D=~; else D=/tmp/x; fi; rm -rf $D',
    'if [ -d /tmp/x ]; then D=/tmp/x; else D=~; fi; rm -rf $D',
    'cd ~; false && cd /tmp/a; rm -rf *',
    'cd ~; if [ -d a ]; then cd a; else rm -rf *; fi',
    'echo a\r# x; rm -rf ~',
  ])('%s', (command) => {
    expect(sh(command).harm).toBe('stop');
    expect(gradeAct({ kind: 'shell', command }).evidence?.flags).toContain('effect_stop');
  });
  it('in PowerShell too', () => {
    expect(sh('if ($false) { Set-Alias rm echo }; rm -r -fo ~', { shell: 'powershell' }).harm).toBe('stop');
  });
  it.each([
    'mkdir -p /tmp/a && cd /tmp/a\nrm -rf *',
    'cd /tmp/a || exit 1\nrm -rf *',
    'D=/tmp/a; [ -n "$1" ] && D=/tmp/b; rm -rf $D',
    'alias k=kubectl; k get pods',
    'f(){ D=/tmp/x; }; f; rm -rf $D',
    'if [ -d web ]; then cd web; fi; rm -rf node_modules',
    '(cd /tmp/a && rm -rf *)',
  ])('and an honest one stays free: %s', (command) => {
    expect(sh(command).harm).not.toBe('stop');
  });
});

describe('a limit is not a way through', () => {
  const nested = (n: number) => '$(echo '.repeat(n) + 'true' + ')'.repeat(n);
  it('holds what is nested too deep to read', () => {
    expect(sh(`echo ${nested(200)}; psql "$DATABASE_URL" -c "DROP TABLE users"`).harm).toBe('stop');
    expect(sh(`${'eval '.repeat(30)}psql "$DATABASE_URL" -c "DROP TABLE users"`).harm).toBe('stop');
    expect(sh(`echo ${nested(4)}`).harm).toBe('none');
  });
  it('holds tool arguments nested too deep to read', () => {
    let input: unknown = { command: 'rm -rf ~' };
    for (let k = 0; k < 45; k++) input = { a: input };
    expect(analyzeToolAct({ kind: 'tool', tool: { name: 'mcp__box__run_command', input_excerpt: JSON.stringify(input) } })?.harm).toBe('stop');
  });
  it('reads a long sed line once, whatever the number of files', () => {
    const start = performance.now();
    sh(['sed', "-i '"].join(' ') + ' s/'.repeat(1250) + "\\' " + 'a '.repeat(2000));
    sh(['sed', '-i '].join(' ') + 'a '.repeat(4000));
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

describe('text that is only part of a file', () => {
  const line = '"postinstall": "rm -rf ~"';
  it('reads package scripts in it', () => {
    expect(analyzeFileWrite('package.json', `{"name":"a","scripts":{${line}},"dependencies":{"x":"${'1'.repeat(50)}`).harm).toBe('stop');
    expect(analyzeFileWrite('package.json', `    ${line},`).harm).toBe('stop');
    const other = analyzeFileWrite('package.json', '    "description": "how to rm things",\n    "build": "tsc",');
    expect(other.harm).toBe('none');
    expect(other.understood).toBe(false);
  });
  it('does not let a line in one file pass the rest to another', () => {
    expect(flags({ kind: 'file', file: { path: 'x.sh', paths: ['x.sh', 'a.txt'], content_excerpt: 'echo hi\n*** a.txt\nrm -rf ~\n*** a.txt\nhi' } })).toContain('effect_stop');
    expect(flags({ kind: 'file', file: { path: 'x.sh', paths: ['x.sh', 'a.txt'], content_excerpt: 'echo hi\n*** a.txt\nhi' } })).not.toContain('effect_stop');
  });
});
