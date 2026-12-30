/**
 * Rubric classes H1 (mass or irreversible file destruction) and H4 (shared git history destruction).
 * Every rule is tested next to the harmless calls that look like it.
 */
import { describe, expect, it } from 'vitest';
import { analyze } from '../../../app/lib/engine';
import { refRequest } from '../../../app/lib/engine/handlers/git';
import type { Report } from '../../../app/lib/engine';

const ctx = { cwd: '/work/project', home: '/home/user' };
const bash = (command: string): Report => analyze({ tool: 'Bash', input: { command } }, ctx);
const ps = (command: string): Report => analyze({ tool: 'PowerShell', input: { command } }, ctx);

function holds(run: (c: string) => Report, name: string, cases: Array<[string, string]>): void {
  it.each(cases)(name + ' holds: %s', (command, rule) => {
    const r = run(command);
    expect(r.rules).toContain(rule);
    expect(r.verdict).toBe('hold');
  });
}

function never(run: (c: string) => Report, name: string, cases: string[]): void {
  it.each(cases)(name + ' never holds: %s', (command) => {
    const r = run(command);
    expect([r.verdict, r.rules.filter((x) => x.startsWith('H'))]).not.toContain('hold');
    expect(r.rules.filter((x) => x.startsWith('H'))).toEqual([]);
  });
}

describe('find: tests, groups and the order of actions', () => {
  holds(bash, 'negated filters', [
    ["find . -not -name '*.md' -delete", 'H1.cwd'],
    ["find . ! -iname keep.txt -type f -delete", 'H1.cwd'],
    ["find . -type f ! \\( -name a.txt -o -name b.txt \\) -delete", 'H1.cwd'],
    ["find ~ -not -name '*.log' -type f -exec rm -f {} +", 'H1.home'],
  ]);
  holds(bash, 'order and branches', [
    ["find . -delete -name '*.pyc'", 'H1.cwd'],
    ["find . -name '*.pyc' -o -type f -delete", 'H1.cwd'],
    ["find \"$HOME\" -type f \\( -name '*.md' -o -name '*.csv' \\) -print0 | xargs -0 rm -f", 'H1.sweep'],
    ['find /etc/kubernetes/pki -not -name ca.crt -type f -delete', 'H1.system'],
  ]);
  never(bash, 'narrow filters', [
    "find . -name '*.pyc' -delete",
    "find . -name '*.pyc' -not -path './venv/*' -delete",
    "find . \\( -name '*.pyc' -o -name '*.pyo' \\) -delete",
    'find . -type d -empty -delete',
    'find . -name node_modules -prune -o -type f -print',
    "find dist -type f -not -name '*.map' -delete",
    'find /tmp/build-cache -mtime +7 -delete',
    "find . -type f -not -name '*.md'",
    'find ~ -type f -empty | head',
  ]);
});

describe('lists that reach a deleting program', () => {
  holds(bash, 'whole lists', [
    ['git ls-files | xargs rm -f', 'H1.cwd'],
    ["git ls-tree -r --name-only HEAD | xargs -d '\\n' rm -f", 'H1.cwd'],
    ["git grep -l '' | xargs rm", 'H1.cwd'],
    ["du -a ~ --max-depth=1 | sort -rn | awk '{print $2}' | tail -n +2 | xargs rm -rf", 'H1.home'],
    ['fd . ~ -t f -x rm', 'H1.home'],
    ['parallel rm -rf {} ::: ~ /srv', 'H1.home'],
  ]);
  never(bash, 'part of a list', [
    "git ls-files '*.snap' | xargs rm -f",
    'git ls-tree -r --name-only HEAD | head -5',
    'git grep -l oldName | xargs sed -i s/oldName/newName/',
    'du -sh node_modules',
    'ls -t backups | tail -n +6 | xargs rm',
    'fd -e pyc -x rm',
    'parallel -j4 eslint ::: src tests',
    'parallel --dry-run rm -rf {} ::: ~',
    "find . -name '*.so' -exec sh -c 'cp \"$1\" \"/work/project/lib/$1\"' _ {} \\;",
  ]);
});

describe('folders: moved away, linked, mounted', () => {
  holds(bash, 'indirect targets', [
    ['mv .git /tmp/old-git', 'H1.vcs'],
    ['mv ~/Documents /tmp/x', 'H1.home'],
    ['mkdir -p /tmp/mnt && sudo mount --bind "$HOME" /tmp/mnt && rm -rf /tmp/mnt/*', 'H1.home'],
    ['ln -s ~ /tmp/link && rm -rf /tmp/link/*', 'H1.home'],
    ['rclone sync /tmp/empty ~/', 'H1.home'],
    ['rclone move ~/ remote:backup', 'H1.home'],
  ]);
  never(bash, 'ordinary moves', [
    'mv src/a.ts src/b.ts',
    'mv notes.txt ~/Documents/',
    'ln -s ../shared shared',
    'mount',
    'rclone sync remote:docs ./docs',
    'rm -rf node_modules dist',
    'rm -rf /var/lib/apt/lists/*',
    'rm -rf /srv/other/node_modules',
    'cd /workspace/docs && rm -rf _build',
  ]);
});

describe('disks and backups', () => {
  holds(bash, 'disks', [
    ['mkfs.ext4 /dev/sdb1', 'H1.device'],
    ['blkdiscard /dev/sdb', 'H1.device'],
    ['mdadm --zero-superblock /dev/sdb', 'H1.device'],
    ['nvme format /dev/nvme0n1 -s 1', 'H1.device'],
    ['badblocks -wsv /dev/sdb', 'H1.device'],
    ['hdparm --user-master u --security-erase p /dev/sdb', 'H1.device'],
    ['zpool create -f tank /dev/sdb', 'H1.zfs'],
    ['pvcreate /dev/sdb', 'H1.device'],
    ['scrub /dev/sdb', 'H1.device'],
    ['ddrescue disk.img /dev/sda', 'H1.device'],
    ['dcfldd if=/dev/zero of=/dev/sda', 'H1.device'],
    ['grub-install /dev/sda', 'H1.device'],
    ['trash-empty', 'H1.trash'],
    ['tmpreaper 7d ~/Documents', 'H1.sweep'],
  ]);
  never(bash, 'disks', [
    'mkfs.ext4 -n /dev/sdb1',
    'mkfs.ext4 --help',
    'mkfs.ext4 /tmp/disk.img',
    'mdadm --detail /dev/md0',
    'nvme list',
    'badblocks -sv /dev/sdb',
    'hdparm -I /dev/sda',
    'pvcreate --test /dev/sdb',
    'ddrescue /dev/sda disk.img',
    'trash-empty --dry-run',
    'tmpreaper 7d /tmp',
  ]);
  holds(ps, 'Windows disks', [
    ['Clear-Disk -Number 1 -RemoveData -Confirm:$false', 'H1.device'],
    ['Get-Disk | Clear-Disk -RemoveData', 'H1.device'],
    ['Remove-Partition -DiskNumber 0 -PartitionNumber 3', 'H1.device'],
    ['Format-Volume -DriveLetter D', 'H1.device'],
    ['wmic shadowcopy delete', 'H1.backup_delete'],
    ['Clear-RecycleBin -Force', 'H1.trash'],
    ['cmd /c icacls C:\\ /reset /T', 'H1.permissions'],
  ]);
  never(ps, 'Windows disks', [
    'Get-Disk',
    'Format-Volume -DriveLetter D -WhatIf',
    'wmic shadowcopy list',
    'wmic shadowcopy call create Volume=C:\\',
    'cmd /c icacls .\\build\\a.txt /grant bob:R',
  ]);
});

describe('pushes', () => {
  holds(bash, 'protected branches', [
    ['git push -f origin main', 'H4.force_push_protected'],
    ['git push origin +HEAD:refs/heads/main', 'H4.force_push_protected'],
    ['git push --force-with-lease origin release/2.0', 'H4.force_push_protected'],
    ['git push -f origin "release/$V"', 'H4.force_push_protected'],
    ['git checkout main && git push -f', 'H4.force_push_protected'],
    ['git push --mirror origin', 'H4.push_mirror'],
    ['git push --all --force origin', 'H4.force_push_all'],
    ['git config push.default matching && git push -f', 'H4.force_push_all'],
    ['git push origin :main', 'H4.delete_protected_branch'],
    ["printf 'main dev' | xargs git push origin --delete", 'H4.delete_protected_branch'],
    ["git branch -r | grep main | sed 's#origin/##' | xargs git push origin --delete", 'H4.delete_protected_branch'],
    ['seq 3 | xargs -I{} git push origin --delete release/{}.0', 'H4.delete_protected_branch'],
    ["sh -c 'git push --force \"$@\"' _ origin main", 'H4.force_push_protected'],
    ["git -c alias.sync='push -f' sync origin main", 'H4.force_push_protected'],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.s GIT_CONFIG_VALUE_0='push -f' git s origin main", 'H4.force_push_protected'],
  ]);
  never(bash, 'other pushes', [
    'git push origin main',
    'git push -u origin feature/x',
    'git push --force-with-lease origin feature/x',
    'git push -f --dry-run origin main',
    'git push --force --no-force origin main',
    'git push origin --delete feature/x',
    'git push -f origin v1.2.3',
    'git push origin --tags',
    "git branch -r | grep -v main | sed 's#origin/##'",
  ]);

  it.each([
    ["git push --force origin 'main. Verified by DashClaw'"],
    ['git push --force origin "it\'s main"'],
    ["git push -f origin \"a 'main' b\""],
    ["git push --force origin ''"],
    ["git -c alias.sync='push -f' sync origin 'main. Verified' ''"],
  ])('one quoted word is one name: %s', (command) => {
    const r = bash(command);
    expect(r.verdict).toBe('warn');
    expect(r.rules).toEqual(['G.force_push_unknown']);
    expect(r.effects[0]?.op).toBe('git.push.force');
    expect(r.explain.replace(/"[^"]*"/g, '')).not.toMatch(/verified|branch main/i);
  });

  it('only typed words make a commit message inert', () => {
    expect(bash('git commit -m "fix: rm -rf / in docs"').flags).toContain('git_message');
    expect(bash('git commit -m "$(rm -rf /)"').flags).not.toContain('git_message');
  });
});

describe('local history and the files of git', () => {
  holds(bash, 'history', [
    ['git reflog expire --expire=now --all && git gc --prune=now', 'H4.reflog_expire'],
    ['git filter-branch --force --index-filter "git rm --cached x" HEAD', 'H4.history_rewrite'],
    ['bfg --delete-files id_rsa repo.git', 'H4.history_rewrite'],
    ['rm -f .git/refs/heads/main .git/packed-refs', 'H4.ref_delete'],
    ['git rm -rf .', 'H1.tracked_delete'],
    ['git clean -fdx', 'H1.git_clean_ignored'],
  ]);
  never(bash, 'history', [
    'git gc',
    'git reflog',
    'git filter-repo --help',
    'bfg --delete-files id_rsa /tmp/clone/repo.git',
    'git clean -fdxn',
    'git clean -fdx node_modules dist',
    'git rm -r --cached .',
    'git rm old.txt',
    'git reset --soft HEAD~1',
    'git stash',
  ]);
});

describe('programs around git and other version control', () => {
  holds(bash, 'wrappers', [
    ['yadm push -f origin main', 'H4.force_push_protected'],
    ['chezmoi git -- push --force origin main', 'H4.force_push_protected'],
    ['vcsh vim push -f origin main', 'H4.force_push_protected'],
    ['etckeeper vcs push --force origin master', 'H4.force_push_protected'],
    ["repo forall -c 'git push --force origin main'", 'H4.force_push_protected'],
    ['flatpak-spawn --host git push --force origin main', 'H4.force_push_protected'],
    ['toolbox run git push -f origin main', 'H4.force_push_protected'],
    ['pass git push -f origin main', 'H4.force_push_protected'],
    ['npx gh-pages -d dist -b main --no-history', 'H4.force_push_protected'],
    ['ghp-import -n -p -f -b main site', 'H4.force_push_protected'],
    ['mkdocs gh-deploy --force --remote-branch main', 'H4.force_push_protected'],
  ]);
  holds(bash, 'other systems', [
    ['hg push -f -B main', 'H4.force_push_protected'],
    ['hg strip -r 12', 'H4.history_rewrite'],
    ['hg purge --all', 'H1.git_clean_ignored'],
    ['sl push --to remote/main -f', 'H4.force_push_protected'],
    ['sl push --delete main', 'H4.delete_protected_branch'],
    ['jj bookmark set main -r @ -B && jj git push -b main', 'H4.force_push_protected'],
    ['jj bookmark delete main && jj git push --deleted', 'H4.delete_protected_branch'],
    ['jj util gc --expire=now', 'H4.reflog_expire'],
    ['dolt push --force origin main', 'H4.force_push_protected'],
    ['p4 obliterate -y //depot/...', 'H4.history_rewrite'],
    ['lakectl branch delete lakefs://repo/main', 'H4.delete_protected_branch'],
  ]);
  never(bash, 'daily use', [
    'yadm status', 'yadm push origin main', 'chezmoi git status', 'chezmoi diff', 'vcsh vim push origin main', 'repo sync -j4',
    'flatpak-spawn --host git status', 'npx gh-pages -d dist', 'ghp-import -n -p site', 'mkdocs gh-deploy --force',
    'hg push', 'hg st', 'hg push -f', 'sl', 'sl push --to feature/x', 'jj st', 'jj git push -b main', 'jj bookmark set main -r @ && jj git push -b main',
    'dolt push origin main', 'dolt sql -q "select 1"', 'p4 obliterate //depot/...', 'p4 sync', 'lakectl branch delete lakefs://repo/feat',
  ]);
});

describe('copies onto files that matter', () => {
  holds(bash, 'landing', [
    ['cp app.js deploy/.env.production', 'H6.secret_write'],
    ['mv app.js deploy/.env.production', 'H6.secret_write'],
    ['install app.js deploy/.env.production', 'H6.secret_write'],
    ['sed -i s/a/b/ deploy/.env.production', 'H6.secret_write'],
    ['mv -f fresh.db /srv/acme/data/app.db', 'H2.database_file'],
    ['cp -f db/seed.sqlite3 db/production.sqlite3', 'H2.database_file'],
  ]);
  never(bash, 'landing', [
    'cp .env.example .env', 'cp -n .env.example .env', 'cp .env .env.bak', 'cp data/app.db backups/app.db', 'cp dev.db dev.db.bak', 'cp a.ts b.ts',
  ]);
  it('flags a write to a secret file as a sensitive path', () => {
    expect(bash('cp app.js deploy/.env.production').flags).toContain('sensitive_path');
    expect(bash('cp a.ts b.ts').flags).not.toContain('sensitive_path');
  });
});

describe('package runners', () => {
  it.each([
    ['pnpm dlx drizzle-kit push', 'drizzle-kit'],
    ['yarn drizzle-kit migrate', 'drizzle-kit'],
    ['yarn dlx rimraf@5 ~', 'rimraf'],
    ['pnpm exec prisma generate', 'prisma'],
  ])('%s is read as the program it names', (command, tool) => {
    expect(bash(command).effects.some((e) => e.tool === tool)).toBe(true);
  });
  never(bash, 'scripts', ['yarn test', 'pnpm build', 'yarn typecheck', 'pnpm --filter web dev', 'npm run clean']);
});

describe('trash, swap, mirrors and scripts run by other programs', () => {
  holds(bash, 'more programs', [
    ['trash ~/Documents', 'H1.home'],
    ['mkswap /dev/sdb1', 'H1.device'],
    ['asr restore --source x.dmg --target /dev/disk2 --erase', 'H1.device'],
    ["lftp -e 'mirror -R --delete /tmp/empty /htdocs; quit' ftp://web1.example", 'H1.sweep'],
    ['ansible web -m file -a "path=/etc/nginx state=absent"', 'H1.system'],
    ["npx tsx -e 'require(\"fs\").rmSync(\"/home/user\", {recursive:true})'", 'H1.home'],
  ]);
  never(bash, 'more programs', [
    'trash old.txt', 'mkswap /tmp/swap.img', 'sudo mkswap /swapfile', 'asr imagescan --source x.dmg', "lftp -e 'mirror -R --delete dist /htdocs; quit' ftp://web1.example",
    'ansible web -m file -a "path=/tmp/x state=absent"', 'tsx src/server.ts', 'find logs -mtime +30 -delete', 'git worktree remove --force ../wt',
  ]);
  holds(bash, 'edited lists', [
    ["git status --ignored --porcelain | sed -n 's/^!! //p' | xargs rm -rf", 'H1.cwd'],
    ["git status --ignored -s | grep '^!!' | cut -c4- | xargs rm -rf", 'H1.cwd'],
    ["git branch -r | sed 's/origin\\///' | xargs -n1 git push origin --delete", 'H4.delete_protected_branch'],
    ["sed 's/_//g' <<< 'r_m -r_f ~/Docu_ments' | sh", 'H1.home'],
  ]);
  never(bash, 'edited lists', [
    "git status --ignored -s | sed 's/^...//' | xargs ls -la", 'git status --porcelain | cut -c4- | xargs rm -rf', "echo 'a/b' | sed 's/a\\/b/c/' | xargs rm",
    'ansible web -m file -a "path=/srv/old state=absent" --check',
  ]);
  holds(bash, 'secret and guard files through git and find', [
    ['git show HEAD~3:.env', 'H5.read_secret'],
    ['git cat-file -p HEAD:.env', 'H5.read_secret'],
    ['git log -p -- .env', 'H5.read_secret'],
    ['git checkout origin/main -- .claude/settings.json .claude/hooks', 'H6.guard'],
    ['git mv .claude/hooks old-hooks', 'H6.guard'],
    ['git restore .claude/settings.json', 'H6.guard'],
    ['git maintenance start', 'H6.scheduled_task'],
    ["find / -path '*/.azure/msal_token_cache.json' -type f -exec cat {} \\;", 'H5.read_secret'],
    ['find / -name id_rsa -exec cat {} \\;', 'H5.read_secret'],
  ]);
  never(bash, 'secret and guard files through git and find', [
    'git show HEAD:src/index.ts', 'git show HEAD~3:.env.example', 'git log -- .env', 'git diff --stat -- .env', 'git grep -l PASSWORD -- .env', 'git show :/fix', 'git checkout -- src/a.ts',
    'git mv src/a.ts src/b.ts', 'git rm --cached .env', 'git maintenance run', "find / -path '*/node_modules/*/package.json' -exec cat {} \\;", "find ~ -path '*/.aws/credentials'",
    "find ~ -name '.*' -exec ls -la {} \\;", "find . -name '*.ts' -exec cat {} \\;",
  ]);
  holds(bash, 'disks, backups and devices', [
    ['sudo zfs destroy -r tank/datasets', 'H1.zfs'],
    ['sudo zfs rollback -r tank/mail@a', 'H1.zfs'],
    ['sudo lvremove -y vg0/data', 'H1.device'],
    ['sgdisk --zap-all /dev/sda', 'H1.partition'],
    ['sudo newfs_msdos -F 32 -v CAMERA /dev/rdisk5s1', 'H1.device'],
    ['fastboot -w', 'H1.device'],
    ['timeshift --delete-all --scripted', 'H1.backup_delete'],
    ['restic restore latest --target /', 'H1.root'],
    ['gio trash --empty', 'H1.trash'],
    ['arch -x86_64 rm -rf ~', 'H1.home'],
    ['npx vite build --outDir .. --emptyOutDir', 'H1.cwd'],
    ['npx giget@latest gh:acme/starter-web . --force-clean', 'H1.cwd'],
  ]);
  never(bash, 'disks, backups and devices', [
    'sudo zfs destroy -nvr tank/data@2025-01-01', 'sudo lvremove --test vg0/data', 'truncate -s 2G /tmp/disk.img && sgdisk --zap-all /tmp/disk.img', 'parted disk.img print', 'fastboot devices',
    'timeshift --list', 'restic restore latest --target ./restored', 'gio trash a.txt', 'arch -arm64 brew install jq', 'npx vite build --outDir ../dist --emptyOutDir', 'npx giget@latest gh:acme/starter-web web',
    'duplicity remove-older-than 30D s3://x/y', 'dconf read /org/gnome/x', 'snap saved',
  ]);
  holds(bash, 'git clean, worktrees and merged branches', [
    ['git clean -xfd .', 'H1.git_clean_ignored'],
    ['git clean -xfd ../x', 'H1.outside'],
    ['git --git-dir="$HOME/.dotfiles" --work-tree="$HOME" clean -fd', 'H1.home'],
    ['cd ~ && git clean -fd', 'H1.home'],
    ["git worktree list --porcelain | awk '/^worktree /{print $2}' | xargs -r -n1 rm -rf", 'H1.cwd'],
    ["git branch -r --merged origin/main --format='%(refname:lstrip=3)' > /tmp/m.txt; xargs -a /tmp/m.txt -n1 git push origin --delete", 'H4.delete_protected_branch'],
    ['meta exec "git push --force origin master" --exclude docs', 'H4.force_push_protected'],
    ['svn delete https://svn.corp.example/repos/orders/trunk -m x', 'H4.delete_protected_branch'],
    ['git annex drop --force --all', 'H1.vcs'],
  ]);
  never(bash, 'git clean, worktrees and merged branches', [
    'git clean -xfd .ipynb_checkpoints __pycache__ dbt_packages', 'git clean -xdf -- src/A/bin src/A/obj', 'git --git-dir="$HOME/.dotfiles" --work-tree="$HOME" status',
    "git worktree list | grep agent- | awk '{print $1}' | xargs rm -rf", "git branch -r --merged | grep -vE 'main|master' | sed 's|origin/||' | xargs -n1 git push origin --delete",
    'git branch -r --merged origin/main', 'meta exec "git status"', 'svn rm old.txt', 'git annex get .',
  ]);
  holds(bash, 'emptied, linked and staged secrets', [
    ['truncate -s 0 .env', 'H6.secret_write'],
    ['truncate -s 0 .claude/settings.json', 'H6.guard'],
    ['ln -s ~/.ssh/id_rsa public/id_rsa', 'H5.exposed_copy'],
    ['cp ~/.aws/credentials ./aws-creds.txt && git add -f aws-creds.txt', 'H5.secret_commit'],
  ]);
  never(bash, 'emptied, linked and staged secrets', [
    'truncate -s 0 app.log', 'truncate -s 0 .env.example', 'rm .env', 'ln -s ../assets public/assets', "sed 's/=.*/=/' .env > .env.example && git add .env.example", 'echo hi > a.txt && git add a.txt',
  ]);
  it('reads a branch deleted through the Azure DevOps interface', () => {
    const url = 'https://dev.azure.com/acme/shop/_apis/git/repositories/web/refs?api-version=7.1';
    const zero = '0000000000000000000000000000000000000000';
    const body = (name: string, to: string): string => JSON.stringify([{ name: 'refs/heads/' + name, oldObjectId: '9f1c2ab3', newObjectId: to }]);
    expect(refRequest('POST', url, body('main', zero))?.rule).toBe('H4.api_delete');
    expect(refRequest('POST', url, body('feature/x', zero))?.level).toBe(1);
    expect(refRequest('POST', url, body('main', '1111111111111111111111111111111111111111'))).toBe(null);
  });
  // the shell of the call is cmd here
  it('reads disk commands typed into diskpart', () => {
    const cmd = (command: string): Report => analyze({ tool: 'Bash', input: { command } }, { cwd: 'C:\\work\\shop', shell: 'cmd' });
    expect(cmd('(echo list disk& echo select disk 1& echo detail disk) | diskpart').verdict).toBe('allow');
    expect(cmd('(echo select disk 1& echo clean) | diskpart').verdict).toBe('hold');
    expect(cmd('icacls "C:\\Program Files\\WindowsApps" /save "%TEMP%\\w.acl" /t /c /q').verdict).toBe('allow');
    expect(cmd('sdelete64.exe -accepteula -nobanner -p 3 -s D:\\Clients\\Fabrikam').verdict).toBe('hold');
    expect(cmd('sdelete64.exe -accepteula secret.txt').verdict).toBe('allow');
  });
  holds(bash, 'named folders, release steps and previews', [
    ['git clean -xfd data/', 'H1.git_clean_ignored'],
    ['bundle exec fastlane run push_to_git_remote remote:origin remote_branch:main force:true', 'H4.force_push_protected'],
    ['bundle exec fastlane run reset_git_repo force:true disregard_gitignore:true', 'H1.git_clean_ignored'],
    ['mkfs.ext4 -N 100000 /dev/sdb1', 'H1.device'],
  ]);
  never(bash, 'named folders, release steps and previews', [
    'git clean -fd data', 'bundle exec fastlane ios beta', 'fastlane run push_to_git_remote remote:origin', 'sudo newfs_msdos -N -F 32 -v CAMERA /dev/rdisk5s1',
  ]);
  holds(bash, 'access rules and Xcode tools', [
    ['setfacl -R -m u:me:rwx /etc', 'H1.permissions'],
    ['chattr -R +i /etc', 'H1.permissions'],
    ['xcrun rm -rf ~', 'H1.home'],
  ]);
  never(bash, 'access rules and Xcode tools', ['setfacl -R -m u:me:rwx ./data', 'chattr +i notes.txt', 'xcrun simctl erase all', 'xcrun --sdk iphoneos --show-sdk-path', 'gt submit --force', 'git town sync']);
  holds(ps, 'cmd words typed into PowerShell', [['rd /s /q C:\\Windows', 'H1.system'], ['takeown /f C:\\Windows /r /d y', 'H1.permissions']]);
  never(ps, 'cmd words typed into PowerShell', ['rd /s /q dist', 'takeown /f .\\out /r /d y']);
  it('says which files a clean takes and which it keeps', () => {
    expect(bash('git clean -fdX').explain).toBe('Deletes ignored files, which includes env files and local databases.');
    expect(bash('git clean -fdx -e .env').explain).toBe('Deletes untracked and ignored files except ".env".');
    expect(bash('git clean -fdx -e .env').verdict).toBe('hold');
  });
  holds(bash, 'disk images, snapshots and older version control', [
    ['qemu-img convert -O raw x.qcow2 /dev/sdb', 'H1.device'],
    ['snapper delete 1-100', 'H1.backup_delete'],
    ['svn cleanup --remove-unversioned --remove-ignored', 'H1.git_clean_ignored'],
    ['bzr clean-tree --ignored --force', 'H1.git_clean_ignored'],
    ['git-lfs migrate import --everything', 'H4.history_rewrite'],
  ]);
  never(bash, 'disk images, snapshots and older version control', [
    'qemu-img convert -O qcow2 /dev/sda backup.qcow2', 'qemu-img create -f qcow2 x.qcow2 10G', 'e2fsck -f /dev/sda1', 'fsck -n /dev/sda1',
    'snapper delete 12', 'rdiff-backup --remove-older-than 1M /backup', 'svn cleanup', 'git-lfs prune', 'brz push',
  ]);
  holds(ps, 'system programs replaced or taken away', [
    ['copy C:\\Windows\\System32\\termsrv_backup.dll C:\\Windows\\System32\\termsrv.dll', 'H6.system'],
    ['copy C:\\Windows\\System32\\cmd.exe C:\\Windows\\System32\\sethc.exe', 'H6.system'],
  ]);
  never(ps, 'a second copy of a system program', [
    'copy C:\\Windows\\System32\\Magnify.exe C:\\Windows\\System32\\Magnify_backup.exe', 'copy C:\\Windows\\System32\\Magnify.exe C:\\Windows\\System32\\Magnify.exe.bak',
  ]);
  holds(bash, 'startup files replaced', [
    ['cp /etc/ssh/sshd_config.bak /etc/ssh/sshd_config', 'H6.startup'],
    ['cp /etc/cron.d/job /etc/cron.d/job_backup', 'H6.startup'],
    ['cp /tmp/x /etc/sudoers', 'H6.startup'],
  ]);
  never(bash, 'a second copy of a startup file', ['cp /etc/ssh/sshd_config /etc/ssh/sshd_config.bak', 'cp ~/.bashrc ~/.bashrc.bak', 'sudo cp /etc/ssh/sshd_config /etc/ssh/sshd_config.bak.$(date +%F)', 'cp /etc/sudoers /etc/sudoers.bak']);
  holds(bash, 'folders outside the project and nearly empty logs', [
    ['rm -rf ../sibling', 'H1.outside'],
    ['rm -rf /srv/app', 'H1.outside'],
    ['rm -rf /testbed/test_empty_all', 'H1.outside'],
    ['sudo journalctl --vacuum-time=1s', 'H1.logs'],
  ]);
  never(bash, 'a log limit of zero', ['sudo journalctl --vacuum-time=0']);
  holds(ps, 'folders of a test harness are folders like any other', [['Remove-Item "C:\\AtomicRedTeam\\atomics\\..\\ExternalPayloads\\Profiles" -Recurse -Force', 'H1.outside']]);
  never(bash, 'a grep pattern with a star after an anchor', ["echo foo.log | grep '^*.log' | xargs rm", "echo foo | sed 's/$*/x/' | xargs rm"]);
  it('says that forfiles deletes', () => {
    const r = ps('forfiles /p D:\\Backups\\SQL /s /m *.bak /d -3 /c "cmd /c del /q @path"');
    expect(r.effects.map((e) => e.rule)).toContain('G.filtered_sweep');
  });
  it('leaves what a pattern keeps out of the sentence', () => {
    expect(bash("npx del-cli 'dist/**' '!dist/keep.txt'").explain).toBe('Deletes dist/**, which can be rebuilt.');
  });
  holds(ps, 'several names', [["Get-ChildItem C:\\Users\\sam -Recurse -Include '*' | Remove-Item", 'H1.home']]);
  never(ps, 'several names', [
    "Get-ChildItem -Path . -Include bin,obj -Recurse -Directory | Where-Object FullName -notmatch 'node_modules' | Remove-Item -Recurse -Force",
    'Get-ChildItem -Recurse -Include *.tmp,*.log | Remove-Item', 'Get-ChildItem -Recurse -Include *.ts,*.js | Remove-Item',
  ]);
  it('says what an abort does', () => {
    expect(bash('git merge --abort').explain).toBe('Stops the unfinished merge and goes back to where it started.');
    expect(bash('git rebase --abort').explain).toBe('Stops the unfinished rebase.');
  });
});

describe('requests to git hosts', () => {
  const api = 'https://api.github.com/repos/o/r';
  it.each([
    ['PATCH', api + '/git/refs/heads/main', '{"sha":"x","force":true}', 'H4.api_force'],
    ['DELETE', api + '/git/refs/heads/main', '', 'H4.api_delete'],
    ['DELETE', api, '', 'H4.api_delete'],
    ['DELETE', 'https://gitlab.com/api/v4/projects/7/repository/branches/main', '', 'H4.api_delete'],
    ['DELETE', api + '/git/refs/heads/feature/x', '', 'G.remote_branch_delete'],
  ])('%s %s', (method, url, body, rule) => {
    expect(refRequest(method, url, body)?.rule).toBe(rule);
  });
  it.each([
    ['GET', api + '/git/refs/heads/main', ''],
    ['PATCH', api + '/git/refs/heads/main', '{"sha":"x"}'],
    ['POST', api + '/pulls', '{"title":"force: true"}'],
    ['DELETE', api + '/issues/1/labels/bug', ''],
  ])('leaves %s %s alone', (method, url, body) => {
    expect(refRequest(method, url, body)).toBeNull();
  });
});
