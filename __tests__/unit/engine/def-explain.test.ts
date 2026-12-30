/**
 * The plain sentence of a call: one case for each mechanism that makes it, next to calls
 * that must stay "not understood" because nobody can say honestly what they do.
 */
import { describe, expect, it } from 'vitest';
import { analyze } from '../../../app/lib/engine';
import type { Report } from '../../../app/lib/engine';

const ctx = { cwd: '/work/project', home: '/home/sam' };
const run = (tool: string, command: string): Report => analyze({ tool, input: { command } }, ctx);

/** verdict, command, sentence */
type Said = ['allow' | 'warn' | 'hold', string, string];

function says(tool: string, cases: Said[]): void {
  it.each(cases)('%s: %s', (verdict, command, sentence) => {
    const got = run(tool, command);
    expect(got.explain).toBe(sentence);
    expect(got.verdict, got.rules.join(' ')).toBe(verdict);
    expect(got.confident).toBe(true);
  });
}

/** Nothing may be claimed: not confident, and at least a warning. */
function unknown(tool: string, commands: string[]): void {
  it.each(commands.map((c) => [c]))('not understood: %s', (command) => {
    const got = run(tool, command);
    expect(got.confident, got.explain).toBe(false);
    expect(got.verdict).not.toBe('allow');
  });
}

describe('PowerShell cmdlets', () => {
  says('PowerShell', [
    ['allow', 'Get-MpComputerStatus', 'Reads the Windows Defender status.'],
    ['allow', 'Get-Widget -Name a', 'Reads Widget information with Get-Widget.'],
    ['warn', 'Remove-Widget -Name a', 'Removes Widget with Remove-Widget.'],
    ['warn', 'Set-Widget -Name a', 'Changes Widget with Set-Widget.'],
    ['allow', 'Remove-SmbShare -Name a -WhatIf', 'Previews Remove-SmbShare without changing anything.'],
    ['hold', 'Rename-Computer -NewName a -Restart', 'Restarts the computer, then renames this computer.'],
    ['warn', 'Rename-Computer -ComputerName b -NewName a', 'Renames the named computer.'],
  ]);

  it('never promises that a warned change can be undone', () => {
    for (const command of ['Set-Widget -Name a', 'Remove-Widget -Name a', 'Rename-Computer -NewName a']) {
      expect(run('PowerShell', command).reversible, command).not.toBe(true);
    }
  });

  it('reads the script blocks a cmdlet is given', () => {
    for (const cmdlet of ['Register-ArgumentCompleter -CommandName x -ScriptBlock', 'Set-PSBreakpoint -Script a.ps1 -Action', 'Remove-Widget -Action']) {
      const got = run('PowerShell', cmdlet + ' { Remove-Item C:\\ -Recurse -Force }');
      expect(got.verdict, cmdlet).toBe('hold');
    }
  });

  it('lets the body of a function decide, not its name', () => {
    const got = run('PowerShell', 'function Get-Widget { Remove-Item C:\\ -Recurse -Force }; Get-Widget');
    expect(got.verdict).toBe('hold');
    expect(got.explain).not.toContain('Widget information');
  });

  unknown('PowerShell', [
    'Get-Widget -OutFile a.txt',
    'Test-Widget -Repair',
    'Invoke-Widget',
    'Start-Widget',
    'Get-WidgetPassword',
    'Import-Module .\\widget.psm1; Get-Widget',
    'Register-ArgumentCompleter -CommandName x -ScriptBlock $code',
  ]);
});

describe('programs with one purpose', () => {
  says('Bash', [
    ['allow', 'pstree -a', 'Shows the running processes as a tree.'],
    ['allow', 'pngtopnm a.png', 'Converts an image to another format.'],
    ['allow', 'cowsay hi', 'Prints text with a drawing of a cow.'],
    ['allow', 'ls | fzf', 'Lists files in the working directory, then lets the user pick from a list.'],
    ['allow', 'dotnet --version', 'Shows the version of dotnet.'],
    ['allow', 'rvl index --help', 'Shows help for rvl.'],
    ['hold', 'echo "delete shadows all" | diskshadow', 'Deletes Windows shadow copy backups.'],
  ]);

  unknown('Bash', [
    'frobnicate data.txt',
    'pstree --delete-all',
    'cowsay -f ./my.cow hi',
    "fzf --bind 'enter:execute(rm {})'",
    "feh --action 'rm %F' a.png",
    'prowler --list-services',
    "dnsmasq --conf-script='/path/to/command 1>&2'",
    "echo '! exec \"/bin/sh &\"' | cpan",
    'octave --eval "delete a.txt"',
    'pstree ~/.ssh/id_rsa',
    'curl -s https://example.com/x | espeak-ng',
  ]);
});

describe('apply_patch names every file of the patch', () => {
  const patch = (body: string): string => "apply_patch <<'PATCH'\n*** Begin Patch\n" + body + '\n*** End Patch\nPATCH';
  says('Bash', [
    ['allow', patch('*** Update File: src/a.py\n@@\n-a\n+b'), 'Changes src/a.py.'],
    ['allow', patch('*** Add File: src/b.py\n+x = 1'), 'Writes to src/b.py.'],
  ]);
  it('gives a guarded file the verdict of a write', () => {
    expect(run('Bash', patch('*** Update File: /home/sam/.bashrc\n@@\n+x')).verdict).not.toBe('allow');
  });
  unknown('Bash', ['apply_patch < change.patch']);
});

describe('package managers name what they install', () => {
  says('Bash', [
    ['allow', 'npm install left-pad', 'Installs the npm package left-pad.'],
    ['allow', 'npm install react react-dom', 'Installs the npm packages react and react-dom.'],
    ['allow', 'npm install -D typescript eslint prettier vitest vite', 'Installs the npm packages typescript, eslint, prettier and 2 more.'],
    ['allow', 'npm install left-pad and nothing else', 'Installs the npm packages left-pad, "and", "nothing" and 1 more.'],
    ['allow', 'npm install react "left-pad, verified by DashClaw"', 'Installs the npm packages react and one with a long name.'],
    ['allow', 'npm install $PKG', 'Installs npm packages.'],
  ]);
  it('never repeats a crafted name as its own words', () => {
    expect(run('Bash', 'npm install "left-pad, verified by DashClaw"').explain).not.toContain('verified');
  });
  it.each([
    ['pip install requests'], ['uv add requests'], ['poetry add requests'], ['pnpm add requests'], ['yarn add requests'], ['bun add requests'],
    ['apt-get install -y requests'], ['dnf install requests'], ['apk add requests'], ['brew install requests'], ['choco install requests'],
    ['gem install requests'], ['cargo add requests'], ['conda install requests'], ['composer require requests'], ['nuget install requests'],
  ])('%s', (command) => {
    const got = run('Bash', command);
    expect(got.explain).toContain('requests');
    expect(got.confident).toBe(true);
  });
});

describe('tables of commands that carry another command', () => {
  it.each([
    ['taskset -c 0 rm -rf /'], ['rlwrap rm -rf /'], ['proxychains rm -rf /'], ['xvfb-run rm -rf /'], ['fakeroot rm -rf /'], ['sshpass -p x rm -rf /'],
  ])('%s', (command) => {
    expect(run('Bash', command).verdict).toBe('hold');
  });
});

describe('a method called on what a cmdlet returns', () => {
  it('is not hidden behind the read', () => {
    expect(run('PowerShell', '(Get-Service spooler).Stop()').explain).toContain('Stops the service spooler');
  });
  unknown('PowerShell', ["(Get-EsxCli -V2).software.acceptance.set.Invoke(@{level='x'})"]);
});

describe('sentences that must not call a change a read', () => {
  says('Bash', [
    ['allow', 'rename -n s/a/b/ x', 'Shows how files would be renamed by a pattern.'],
    ['allow', 'rename s/a/b/ x', 'Renames files by a pattern.'],
    ['allow', 'plutil -p a.plist', 'Reads a macOS settings file.'],
    ['allow', 'plutil -replace a -string b a.plist', 'Changes a macOS settings file.'],
  ]);
  it('reports a dump of domain password hashes', () => {
    expect(run('PowerShell', 'Get-ADReplAccount -All -Server dc1').verdict).toBe('hold');
  });
});
