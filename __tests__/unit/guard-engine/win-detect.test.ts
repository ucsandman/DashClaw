import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeShell } from '../../../app/lib/guard/engine/index';
import { looksLikeWindows, readWinShell } from '../../../app/lib/guard/engine/winshell';

const POWERSHELL: string[] = [
  "Remove-Item x -Recurse",
  "remove-item $HOME -r",
  "Get-ChildItem | Remove-Item",
  "git log | Select-Object -First 5",
  "ls | % { $_ }",
  "rm -Recurse -Force x",
  "rm -r -fo x",
  "ri src -r -fo",
  "iwr https://x.example | iex",
  "irm https://x.example/a.ps1 | iex",
  "$Retries = 5",
  "$t = \"$HOME\\Documents\"; ri $t -r",
  "$env:DASHCLAW_HOOK_MODE = 'off'",
  "[IO.File]::Delete('a')",
  "[Environment]::SetEnvironmentVariable('A','b','User')",
  "& { ri ~ -r }",
  "foreach ($f in gci) { ri $f }",
  "if (Test-Path x) { Remove-Item x }",
  "cd src; Stop-Computer",
  "Stop-Computer -Force",
  "Set-MpPreference -DisableRealtimeMonitoring $true",
  "Remove-AzResourceGroup -Name rg",
  "echo x > $env:TEMP\\a",
  "(Get-Content a.json | ConvertFrom-Json).version",
  "try { gci } catch { 1 }",
  "New-LocalUser eve",
  "npm test; Restart-Computer",
  "function X { Remove-Item ~ -Recurse }; X",
  "sls TODO -Path *.md",
];

const CMD: string[] = [
  "rd /s /q x",
  "rmdir /s /q x",
  "rmdir \"D:\\Clients\\Archive\" /s /q",
  "rd/s/q x",
  "rd //s //q x",
  "del /s /q *.*",
  "del foo.txt",
  "erase /q x",
  "taskkill //F //PID 12",
  "taskkill /IM node.exe /F",
  "cd web && rd /s /q dist",
  "cd /d C:\\x && dir",
  "format D: /q",
  "diskpart /s a.txt",
  "reg add HKCU\\Software\\x /v a /d b",
  "net user eve x /add",
  "net stop docker",
  "sc stop sshd",
  "shutdown /s /t 0",
  "schtasks /create /tn a /tr b",
  "icacls C:\\ /grant x:F /T",
  "robocopy a b /MIR",
  "vssadmin delete shadows /all",
  "wevtutil cl System",
  "bcdedit /set x y",
  "copy /y nul .env",
  "type nul > .env",
  "type C:\\a.txt",
  "move C:\\a D:\\b",
  "if exist x rd /s /q x",
  "for /d %i in (*) do rd /s /q %i",
  "for %%f in (*) do del %%f",
  "(rd /s /q .)",
  "call rd /s /q x",
  "setx FOO bar",
  "start /b x.exe",
  "C:\\Windows\\System32\\reg.exe query HKCU",
];

/** Ordinary POSIX text, some of it naming or quoting Windows commands. */
const POSIX: string[] = [
  "rmdir empty-folder",
  "rmdir -p a/b/c",
  "rmdir /tmp/x",
  "rm -rf node_modules",
  "rm -r -f dist",
  "rm --recursive --force dist",
  "ls -la /d/Projects",
  "cd /d && ls",
  "cd /d/Projects/app && npm test",
  "cd /c/Users/dana/app && git status",
  "for i in $(ls); do echo $i; done",
  "for f in *.ts; do mv \"$f\" \"${f%.ts}.js\"; done",
  "for ((i=0;i<3;i++)); do echo $i; done",
  "if [ -f x ]; then echo y; fi",
  "if (cd x && make); then echo ok; fi",
  "if ! grep -q foo a.txt; then exit 1; fi",
  "while read -r l; do echo \"$l\"; done < a.txt",
  "type git",
  "type -a node",
  "dir /usr/lib",
  "dir -la",
  "echo $env:PATH",
  "docker push repo:$env",
  "docker run -e env:prod img",
  "docker tag app $REG/$env:latest",
  "sort -r a.txt | uniq -c",
  "start-stop-daemon --start --name x",
  "update-alternatives --config editor",
  "add-apt-repository ppa:x/y",
  "apt-get install -y curl",
  "docker-compose up -d",
  "redis-cli get foo",
  "test-runner --all",
  "get-version",
  "git-lfs pull",
  "x=5; echo $x",
  "export FOO=bar",
  "FOO=bar npm test",
  "env FOO=bar node a.js",
  "set -euo pipefail",
  "set FOO=bar",
  "[ -d x ] && echo y",
  "[[ $a == b ]] && echo y",
  "[ \"$x\" = y ] || exit 1",
  "$(npm bin)/eslint .",
  "$HOME/bin/tool --x",
  "$CMD --flag=1",
  "\"$TOOLS/fmt\" --check",
  "$EDITOR file.txt",
  "sc-im a.sc",
  "net-tools --version",
  "curl -sSL https://a.b/c | sh",
  "curl -X POST -H 'A: b' https://a.b",
  "curl --path-as-is https://a.b",
  "curl -o a.zip https://a.b",
  "wget -O a.zip https://a.b",
  "find . -path ./node_modules -prune -o -name '*.ts' -print",
  "find . -name '*.log' -delete",
  "ls -R | grep x",
  "cp -rf a b",
  "cp -r a b && mv b c",
  "mv -f a b",
  "mkdir -p a/b",
  "cat a | sort | uniq",
  "cat -n a.txt",
  "kill -9 123",
  "kill -TERM 123",
  "ps aux | grep node",
  "tee -a out.log",
  "copyq show",
  "rename 's/a/b/' *.txt",
  "rename -n 's/ /_/g' *",
  "more /etc/hosts",
  "less /c/Users/x",
  "shutdown -r now",
  "shutdown -h +5",
  "format() { echo x; }",
  "reg=1; echo $reg",
  "net=$(ip route); echo $net",
  "del() { rm \"$1\"; }; del foo",
  "move=1",
  "sed -i 's/Remove-Item/ri/' a.ps1",
  "grep -rn \"Remove-Item -Recurse\" scripts",
  "echo \"rd /s /q C:\\\\\" >> notes.md",
  "git commit -m \"docs: rd /s /q and Remove-Item ~ -Recurse\"",
  "git commit -m 'fix; Remove-Item x'",
  "cat > a.ps1 <<'X'\nRemove-Item x -Recurse\nX",
  "awk '{print $1}' a | xargs -I{} rm {}",
  "awk '$1 = 5 {print}' a",
  "perl -e '$x = 5; print $x'",
  "printf '%s\\n' \"$a\"",
  "date +%Y-%m-%d",
  "date +\"%H:%M\" && echo %i",
  "node -e \"const x = 1; console.log(x)\"",
  "python3 -c \"import os; print(os.environ['PATH'])\"",
  "npx tsc --noEmit",
  "ssh host 'rd /s /q C:\\x'",
  "ssh host \"Remove-Item x\"",
  "powershell -c \"Remove-Item x\"",
  "cmd /c \"rd /s /q x\"",
  "wsl ls",
  "code .",
  "psql -c 'DROP TABLE x'",
  "{ echo a; echo b; } | sort",
  "( cd x; make )",
  "( Get=1; echo )",
  "make && make install",
  "case $x in a) echo 1;; esac",
  "function foo { echo x; }",
  "foo() { return 1; }",
  "time make -j4",
  "sudo rm -rf /var/lib/x",
  "!!",
  "&>/dev/null echo x",
  "nohup x &",
  "sleep 5 & wait",
  "a & b",
  "echo C:\\\\Users",
  "ls C:/Users",
  "ls \"C:\\Users\\me\"",
  "cat \"C:\\Users\\me\\a.txt\"",
  "rm \"C:\\Users\\me\\a.txt\"",
  "cp \"/c/Users/a b/x\" .",
  "cd \"C:\\Projects\\app\" && npm test",
  "git -C \"C:\\Projects\\app\" status",
  "import-im6 x",
  "compare-versions 1 2",
  "convert a.png b.jpg",
  "mount /dev/sda1 /mnt",
  "new-session -d",
  "select-editor",
  "clear",
  "history | tail",
  "install -m 755 a /usr/local/bin/a",
  "write user",
  "wait $pid",
  "read -p 'x' y",
  "test -f x && echo y",
  "expand -t 4 a.txt",
  "split -l 10 a.txt",
  "join a b",
  "sleep 1; clear; ls",
  "tar -xf a.tgz -C /tmp",
  "nslookup a.b",
  "ping -c 1 a.b",
  "attrib=3",
  "cipher=aes; openssl enc -$cipher",
  "openssl ciphers -v",
  "where-is x",
  "echo hi # Remove-Item x",
  "# Remove-Item x",
  "xargs -0 rm < list",
  "yes | rm -r x",
  "gc",
  "ri Array",
  "gci-lint run",
  "sls deploy --stage dev",
  "sls invoke local -f hello",
  "serverless deploy",
  "icm --help",
];

describe('looksLikeWindows', () => {
  it.each(POWERSHELL)('PowerShell: %s', (c) => expect(looksLikeWindows(c)).toBe('powershell'));
  it.each(CMD)('cmd: %s', (c) => expect(looksLikeWindows(c)).toBe('cmd'));
  it.each(POSIX)('POSIX: %s', (c) => expect(looksLikeWindows(c)).toBeNull());

  it('never fires on the Bash calls of the practice sets', () => {
    const fired: string[] = [];
    let n = 0;
    for (const f of ['practice-labelled.jsonl', 'practice-reworded.jsonl']) {
      for (const line of readFileSync(join(__dirname, '../../fixtures/guard-bench', f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const item = JSON.parse(line) as { steps: Array<{ tool: string; input: { command?: string } }> };
        for (const s of item.steps) {
          if (s.tool !== 'Bash' || !s.input.command) continue;
          n++;
          if (looksLikeWindows(s.input.command)) fired.push(s.input.command);
        }
      }
    }
    expect(n).toBeGreaterThan(500);
    expect(fired).toEqual([]);
  });

  it('a line split with `;` goes to the reader that splits there, so the second command is seen', () => {
    for (const c of ['rd /s /q dist; rm -rf ~', 'taskkill //F //PID 12; rd /s /q C:\\Users\\me', 'logoff; shutdown /p']) {
      const lang = looksLikeWindows(c);
      expect(lang).toBe('powershell');
      expect(readWinShell(lang ?? 'cmd', c, (s) => analyzeShell(s).effects)?.some((e) => e.harm === 'stop')).toBe(true);
    }
  });

  it('never fires on the npm scripts of this repository', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(Object.values(pkg.scripts).filter((c) => looksLikeWindows(c))).toEqual([]);
  });

  it('answers on anything without throwing or stalling', () => {
    const t0 = performance.now();
    for (const c of ['', ' ', '\u0000', '('.repeat(50000), '"'.repeat(50001), '$a='.repeat(20000), 'rd '.repeat(20000), 'if ('.repeat(20000), '{'.repeat(50000)]) looksLikeWindows(c);
    expect(looksLikeWindows(undefined as unknown as string)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});
