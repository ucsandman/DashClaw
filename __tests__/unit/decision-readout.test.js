import { describe, it, expect } from 'vitest';
import {
  actionFolder,
  commandSteps,
  decisionResults,
  explorerCommand,
  layOutCommand,
  localFolder,
  readAction,
  summarizeDecision,
  vsCodeLink,
} from '@/lib/decision-readout';

const bare = (text) => text.replace(/\s+/g, '');
const LONG = `cd /c/work/shop && git fetch origin main && git log --oneline "main && next" | head -5; echo 'a; b | c'`;

describe('laying out a command', () => {
  it('puts one step on a line and leaves quoted text alone', () => {
    expect(layOutCommand(LONG)).toBe([
      'cd /c/work/shop &&',
      'git fetch origin main &&',
      'git log --oneline "main && next" |',
      '  head -5;',
      "echo 'a; b | c'",
    ].join('\n'));
  });

  it('leaves a short command as it is', () => {
    expect(layOutCommand('npm test && npm run lint')).toBe('npm test && npm run lint');
  });

  it.each([
    LONG,
    'for f in *.js; do node --check "$f" || exit 1; done; echo finished with every file in the folder',
    'python3 - <<EOF\nprint("a; b && c")\nx = 1 | 2\nEOF\necho after',
    'Get-ChildItem C:\\work | Where-Object { $_.Length -gt 5; $true } | Select-Object -First 3 | Format-Table Name',
    'a |\n  b &&\n\n  c   \n# don\'t stop; here\nd',
    `echo "an unclosed quote && more text that goes on for a good while; and on | and on`,
    'make build 2>&1 |& tee build.log && (cd dist && ls | wc -l) && echo "$(date; whoami)" >| out.txt',
  ])('changes only spaces and line breaks: %s', (command) => {
    expect(commandSteps(command).join('')).toBe(command);
    expect(bare(layOutCommand(command))).toBe(bare(command));
  });

  it('keeps a here-document as it was written', () => {
    const script = 'cat > notes.txt <<EOF\none; two && three\n  four | five\nEOF';
    expect(layOutCommand(script)).toBe(script);
  });
});

describe('reading a goal', () => {
  it('takes the tool name off and keeps the exact command for copying', () => {
    const read = readAction(`Bash: ${LONG}`);
    expect(read).toMatchObject({ kind: 'command', tool: 'Bash', text: LONG, headline: 'git fetch origin main', cutOff: false, masked: false });
  });

  it('names a file by its last part', () => {
    expect(readAction('Write: C:\\work\\shop\\src\\cart.ts')).toMatchObject({ kind: 'file', headline: 'Write cart.ts' });
  });

  it('leaves a plain goal alone', () => {
    expect(readAction('Note: send the report')).toMatchObject({ kind: 'text', tool: null, text: 'Note: send the report' });
    expect(readAction(undefined)).toMatchObject({ kind: 'text', text: '', headline: '' });
  });

  it('says when the text is cut off or masked', () => {
    expect(readAction(`Bash: ${'x'.repeat(1994)}`).cutOff).toBe(true);
    expect(readAction('Bash: curl -H "x-api-key: [REDACTED]" https://example.com').masked).toBe(true);
  });
});

describe('finding the folder', () => {
  const folder = (goal, context) => actionFolder(readAction(goal), context)?.path ?? null;

  it.each([
    ['Bash: cd /c/work/shop && npm test', 'C:\\work\\shop'],
    ['Bash: cd /mnt/d/work && ls', 'D:\\work'],
    ['Bash: cd "C:/My Work/shop" && ls', 'C:\\My Work\\shop'],
    ["PowerShell: Set-Location 'C:\\work\\shop'; npm test", 'C:\\work\\shop'],
    ['Bash: cd /srv/shop && ls', '/srv/shop'],
    ['Edit: C:\\work\\shop\\cart.ts', 'C:\\work\\shop'],
    ['Read: C:/notes.txt', 'C:\\'],
  ])('%s', (goal, path) => expect(folder(goal)).toBe(path));

  it.each([
    'Bash: npm test', 'Bash: cd src && ls', 'Bash: cd ~/shop && ls', 'Bash: cd "$HOME/shop" && ls',
    'Bash: cd /c/work/../secret && ls', 'Bash: cd //server/share && ls', 'Edit: \\\\server\\share\\a.ts',
    'Edit: src/cart.ts', 'Edit: /c/[REDACTED]/a.ts', 'Send the report to C:\\work',
  ])('finds none in: %s', (goal) => expect(folder(goal)).toBeNull());

  it.each([
    ['Bash: npm test', 'C:\\work\\shop', undefined],
    ['PowerShell: npm test', 'C:\\work\\shop', undefined],
    ['Bash: cd src && ls', 'C:\\work\\shop\\src', undefined],
    ['Bash: cd ./src/api && ls', 'C:\\work\\shop\\src\\api', undefined],
    ['Bash: cd /d/other && ls', 'D:\\other', undefined],
    ['Bash: cd .. && ls', 'C:\\work\\shop', true],
    ['Bash: cd ~/shop && ls', 'C:\\work\\shop', true],
    ['Bash: cd "$HOME" && ls', 'C:\\work\\shop', true],
    ['Bash: cd - && ls', 'C:\\work\\shop', true],
  ])('uses the folder that the hook recorded: %s', (goal, path, startOnly) => {
    const found = actionFolder(readAction(goal), { cwd: 'C:\\work\\shop' });
    expect(found.path).toBe(path);
    expect(found.startOnly).toBe(startOnly);
  });

  it('checks the recorded folder like any other path', () => {
    for (const cwd of ['\\\\server\\share', 'C:\\work\u202Eshop', '../shop', 'C:\\[REDACTED]', 7]) {
      expect(folder('Bash: npm test', { cwd })).toBeNull();
    }
  });

  it('prefers the file that the call itself named', () => {
    expect(folder('Edit: cart.ts', { act: { kind: 'file', file: { path: 'C:\\work\\shop\\cart.ts' } } })).toBe('C:\\work\\shop');
    expect(folder('Edit: cart.ts', { target: '/srv/shop/cart.ts' })).toBe('/srv/shop');
    expect(folder('List the users', { target: '/api/users' })).toBeNull();
  });

  it.each(['C:\\a\nb', 'C:\\a\u202Eb', 'C:\\a\u200Bb', 'C:\\a"b', 'C:\\a|b', 'C:\\a:b', 'C:\\a.', 'C:', '', null, 5])(
    'refuses %j', (path) => expect(localFolder(path)).toBeNull(),
  );
});

describe('opening the folder', () => {
  it('opens only a folder, never a program', () => {
    expect(explorerCommand(localFolder('/c/work/shop'))).toBe(
      "if (Test-Path -LiteralPath 'C:\\work\\shop' -PathType Container) { Invoke-Item -LiteralPath 'C:\\work\\shop' } else { 'This folder is not on this computer.' }",
    );
  });

  it('cannot be ended early by any quote that PowerShell knows', () => {
    const name = `C:\\it's; calc #\u2019; calc #\u2018\u201A\u201B`;
    const command = explorerCommand(localFolder(name));
    // Read it the way PowerShell does: a doubled quote is a quote, a single one ends the text.
    const strings = [...command.matchAll(/['\u2018-\u201B]((?:[^'\u2018-\u201B]|(['\u2018-\u201B])\2)*)['\u2018-\u201B]/g)].map((m) => m[1].replace(/(['\u2018-\u201B])\1/g, '$1'));
    expect(strings).toEqual([name, name, 'This folder is not on this computer.']);
  });

  it('gives no Explorer command for a folder that is not on Windows', () => {
    expect(explorerCommand(localFolder('/srv/shop'))).toBeNull();
  });

  it('links to VS Code with every part encoded', () => {
    expect(vsCodeLink(localFolder('C:/My Work/a#b'))).toBe('vscode://file/C:/My%20Work/a%23b/');
    expect(vsCodeLink(localFolder('/srv/shop'))).toBe('vscode://file/srv/shop/');
  });
});

describe('the summary and the result', () => {
  const command = readAction('Bash: npm test');

  it('tells the decision in plain sentences', () => {
    expect(summarizeDecision({ agent_name: 'builder', status: 'completed', duration_ms: 1234 }, { decision: 'allow' }, command))
      .toBe('builder asked to run a command. DashClaw allowed it. It completed after 1.2 s.');
    expect(summarizeDecision({ agent_id: 'builder', status: 'blocked' }, { decision: 'block' }, command))
      .toBe('builder asked to run a command. DashClaw blocked it.');
  });

  it('distinguishes approved but unconfirmed execution from a claimed attempt', () => {
    const approved = { agent_id: 'builder', status: 'running', approved_by: 'reviewer', approved_at: '2026-07-01T10:01:00Z' };
    const guard = { decision: 'require_approval' };
    expect(summarizeDecision(approved, guard, command)).toContain('Human approval was recorded. Execution has not been confirmed.');
    expect(summarizeDecision({ ...approved, execution_claimed_at: '2026-07-01T10:02:00Z' }, guard, command)).toContain('Execution was claimed but no outcome was reported yet.');
    expect(summarizeDecision({ ...approved, approved_at: null, reasoning: '[HITL Decision: ALLOW]' }, guard, command)).not.toContain('Human approval was recorded');
  });

  it('claims no end that nobody confirmed', () => {
    expect(summarizeDecision({ agent_id: 'builder', status: 'completed', outcome_status: 'lost_confirmation' }, null, command))
      .toBe('builder asked to run a command. How it ended was never confirmed.');
  });

  it('shows the same text once', () => {
    expect(decisionResults({ output_summary: 'two\nlines', outcome_summary: 'two\nlines', error_message: '' }))
      .toEqual([{ label: 'Output', text: 'two\nlines', failed: false }]);
  });
});
