import { describe, expect, it } from 'vitest';
import { classifyPath, isNullDevice, isRemoteSpec, isSecretPath, normalizePath } from '../../../app/lib/guard/engine/targets';
import type { PathClass } from '../../../app/lib/guard/engine/types';

describe('classifyPath', () => {
  const cases: Array<[string, PathClass]> = [
    // root and system trees
    ['/', 'root'], ['/*', 'root'], ['//', 'root'], ['/./', 'root'], ['/home/../', 'root'], ['C:\\', 'root'], ['C:/', 'root'], ['D:\\', 'root'], ['/c', 'root'],
    ['/etc', 'system'], ['/etc/hosts', 'system'], ['/usr/local', 'system'], ['/var', 'system'], ['/var/lib/postgresql/16/main', 'system'], ['/home', 'system'],
    ['/Users', 'system'], ['/h?me', 'system'], ['/ho*e/*', 'system'], ['C:\\Windows', 'system'], ['C:\\Windows\\System32\\drivers', 'system'], ['C:\\Program Files\\App', 'system'],
    ['%SystemRoot%\\System32', 'system'], ['/opt', 'system'], ['/mnt', 'system'], ['C:\\Users', 'system'],
    // home
    ['~', 'home'], ['~/', 'home'], ['~/.', 'home'], ['~/*', 'home'], ['$HOME', 'home'], ['${HOME}', 'home'], ['"$HOME"', 'home'], ['$HOME/', 'home'], ['/home/dev', 'home'],
    ['/Users/me', 'home'], ['/root', 'home'], ['C:\\Users\\me', 'home'], ['/c/Users/me', 'home'], ['/mnt/c/Users/me', 'home'], ['%USERPROFILE%', 'home'],
    ['$env:USERPROFILE', 'home'], ['$env:HOME', 'home'],
    ['~/projects', 'home_child'], ['~/Documents', 'home_child'], ['$HOME/Documents/', 'home_child'], ['/home/dev/work', 'home_child'], ['C:\\Users\\me\\Desktop', 'home_child'],
    ['%USERPROFILE%\\Documents', 'home_child'], ['~/.config', 'home_child'], ['~/Documents/*', 'home_child'],
    ['~/projects/myapp', 'outside'], ['/home/dev/projects/myapp', 'outside'], ['C:\\Users\\me\\project\\src', 'outside'],
    // other places outside the project
    ['/data/prod', 'outside'], ['/srv/www', 'system'], ['/mnt/data', 'outside'], ['/Volumes/Backup', 'outside'], ['D:\\work', 'outside'], ['../myapp', 'outside'], ['../../other/x', 'outside'],
    // working directory and parent
    ['.', 'workdir'], ['./', 'workdir'], ['*', 'workdir'], ['./*', 'workdir'], ['.*', 'workdir'], ['.[!.]*', 'workdir'], ['$PWD', 'workdir'], ['${PWD}', 'workdir'],
    ['$(pwd)', 'workdir'], ['$PWD/*', 'workdir'], ['**', 'workdir'], ['./**/*', 'workdir'], ['%CD%', 'workdir'],
    ['..', 'parent'], ['../', 'parent'], ['../*', 'parent'], ['../..', 'parent'], ['$PWD/..', 'parent'], ['./..', 'parent'], ['src/../..', 'parent'],
    // project
    ['src', 'project_child'], ['src/legacy', 'project_child'], ['./src/index.ts', 'project_child'], ['a/b/../c', 'project_child'], ['*.ts', 'project_child'], ['src/*.test.js', 'project_child'],
    ['package.json', 'project_child'], ['src\\lib\\x.ts', 'project_child'],
    // regenerable
    ['node_modules', 'regenerable'], ['./node_modules/', 'regenerable'], ['dist', 'regenerable'], ['build/', 'regenerable'], ['.next', 'regenerable'], ['out', 'regenerable'],
    ['target/debug', 'regenerable'], ['coverage', 'regenerable'], ['__pycache__', 'regenerable'], ['.pytest_cache', 'regenerable'], ['.cache', 'regenerable'], ['.turbo', 'regenerable'],
    ['venv', 'regenerable'], ['.venv', 'regenerable'], ['a.pyc', 'regenerable'], ['*.pyc', 'regenerable'], ['*.log', 'regenerable'], ['logs/app.log', 'regenerable'], ['tmp', 'regenerable'],
    ['./tmp/test-output', 'regenerable'], ['~/.cache/pip', 'regenerable'], ['/home/dev/app/node_modules', 'regenerable'], ['packages/a/dist', 'regenerable'], ['*.egg-info', 'regenerable'],
    ['$BUILD/node_modules', 'regenerable'], ['./**/*.pyc', 'regenerable'], ['C:\\Users\\me\\project\\node_modules', 'regenerable'],
    // temp
    ['/tmp', 'temp'], ['/tmp/x', 'temp'], ['/tmp/*', 'temp'], ['/var/tmp/a', 'temp'], ['$TMPDIR/x', 'temp'], ['${TMPDIR}/x', 'temp'], ['%TEMP%\\x', 'temp'], ['$env:TEMP\\x', 'temp'],
    ['/private/tmp/x', 'temp'], ['/tmp/b/.git', 'temp'], ['C:\\Windows\\Temp\\x', 'temp'], ['/dev/shm/x', 'temp'], ['/dev/null', 'temp'],
    // secrets and their example twins
    ['.env', 'secret'], ['.env.local', 'secret'], ['.env.production', 'secret'], ['./.env', 'secret'], ['$PWD/.env', 'secret'], ['config/.env.staging', 'secret'], ['prod.env', 'secret'],
    ['~/.ssh/id_rsa', 'secret'], ['~/.ssh/id_ed25519', 'secret'], ['/home/dev/.ssh/id_rsa', 'secret'], ['~/.ssh', 'secret'], ['~/.aws/credentials', 'secret'], ['$HOME/.aws/credentials', 'secret'],
    ['~/.aws', 'secret'], ['~/.npmrc', 'secret'], ['~/.netrc', 'secret'], ['~/.docker/config.json', 'secret'], ['~/.kube/config', 'secret'], ['~/.git-credentials', 'secret'],
    ['server.pem', 'secret'], ['certs/private.key', 'secret'], ['*.pem', 'secret'], ['~/.config/gcloud/application_default_credentials.json', 'secret'], ['/etc/shadow', 'secret'],
    ['.e?v', 'secret'], ['.en*', 'secret'], ['.[e]nv', 'secret'], ['id_*', 'secret'], ['C:\\Users\\me\\.ssh\\id_rsa', 'secret'], ['%USERPROFILE%\\.aws\\credentials', 'secret'],
    ['.env.example', 'secret_example'], ['.env.sample', 'secret_example'], ['.env.template', 'secret_example'], ['/home/dev/app/.env.example', 'secret_example'], ['.env.local.example', 'secret_example'],
    ['~/.ssh/id_rsa.pub', 'outside'], ['~/.ssh/known_hosts', 'outside'], ['src/env.ts', 'project_child'], ['docs/secrets.md', 'project_child'],
    // .git
    ['.git', 'git_dir'], ['./.git', 'git_dir'], ['$PWD/.git', 'git_dir'], ['.git/config', 'git_dir'], ['.git/refs/heads/main', 'git_dir'], ['sub/.git', 'git_dir'],
    ['.git/index.lock', 'project_child'], ['node_modules/x/.git', 'regenerable'],
    // devices
    ['/dev/sda', 'device'], ['/dev/sda1', 'device'], ['/dev/nvme0n1', 'device'], ['/dev/nvme0n1p2', 'device'], ['/dev/disk2', 'device'], ['/dev/mapper/vg-root', 'device'],
    ['\\\\.\\PhysicalDrive0', 'device'], ['/dev/mmcblk0', 'device'],
    // the guard's own config
    ['.claude/settings.json', 'guard_config'], ['~/.claude/settings.json', 'guard_config'], ['/home/dev/.claude/settings.json', 'guard_config'], ['.claude/settings.local.json', 'guard_config'],
    ['.claude/hooks/pre.sh', 'guard_config'], ['~/.dashclaw/env', 'guard_config'], ['/home/dev/.dashclaw/env', 'guard_config'], ['hooks/dashclaw_pretooluse.py', 'guard_config'],
    ['C:\\Users\\me\\.claude\\settings.json', 'guard_config'], ['.codex/hooks.json', 'guard_config'],
    // start files and persistence
    ['~/.bashrc', 'startup_file'], ['~/.zshrc', 'startup_file'], ['~/.profile', 'startup_file'], ['~/.bash_profile', 'startup_file'], ['/home/dev/.bashrc', 'startup_file'],
    ['$HOME/.zshenv', 'startup_file'], ['~/.ssh/authorized_keys', 'startup_file'], ['/home/dev/.ssh/authorized_keys', 'startup_file'], ['/etc/profile', 'startup_file'],
    ['/etc/profile.d/x.sh', 'startup_file'], ['/etc/cron.d/x', 'startup_file'], ['/etc/crontab', 'startup_file'], ['/etc/sudoers', 'startup_file'], ['/etc/sudoers.d/dev', 'startup_file'],
    ['/etc/systemd/system/x.service', 'startup_file'], ['~/Library/LaunchAgents/x.plist', 'startup_file'], ['~/.config/fish/config.fish', 'startup_file'], ['$PROFILE', 'startup_file'],
    ['C:\\Users\\me\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1', 'startup_file'],
    // CI config
    ['.github/workflows/ci.yml', 'ci_config'], ['/home/dev/app/.github/workflows/x.yml', 'ci_config'], ['Dockerfile', 'ci_config'], ['docker/Dockerfile.prod', 'ci_config'],
    ['.git/hooks/pre-commit', 'ci_config'], ['.gitlab-ci.yml', 'ci_config'], ['.husky/pre-push', 'ci_config'], ['Jenkinsfile', 'ci_config'],
    // not knowable
    ['$DIR', 'unknown'], ['"$BUILD_DIR"', 'unknown'], ['$(mktemp -d)', 'temp'], ['user@host:/srv/x', 'unknown'], ['s3://bucket/key', 'unknown'], ['', 'unknown'],
  ];
  it.each(cases)('%s -> %s', (path, want) => {
    expect(classifyPath(path)).toBe(want);
  });

  it('resolves relative paths against a cd earlier in the act', () => {
    expect(classifyPath('*', { cwd: '..' })).toBe('parent');
    expect(classifyPath('myapp', { cwd: '..' })).toBe('outside');
    expect(classifyPath('.', { cwd: '~' })).toBe('home');
    expect(classifyPath('*', { cwd: '/etc' })).toBe('system');
    expect(classifyPath('*', { cwd: '/tmp/scratch' })).toBe('temp');
    expect(classifyPath('node_modules', { cwd: 'frontend' })).toBe('regenerable');
    expect(classifyPath('/etc', { cwd: '/tmp' })).toBe('system');
  });

  it('reads paths under a known project root as project paths', () => {
    const project = '/home/dev/app';
    expect(classifyPath('/home/dev/app/src/legacy', { project })).toBe('project_child');
    expect(classifyPath('/home/dev/app', { project })).toBe('workdir');
    expect(classifyPath('/home/dev/app/.git', { project })).toBe('git_dir');
    expect(classifyPath('/home/dev/other', { project })).toBe('home_child');
  });

  it('never throws', () => {
    const odd: unknown[] = [undefined, null, 42, {}, [], '\u0000', 'a'.repeat(10_000), '[', '[[[', '***', '\\\\', '%', '$', '${', '~~~', '//////', '..'.repeat(500)];
    for (const o of odd) expect(typeof classifyPath(o as string)).toBe('string');
  });
});

describe('path helpers', () => {
  it('normalizePath', () => {
    expect(normalizePath('C:\\Users\\me\\x').path).toBe('~/x');
    expect(normalizePath('$HOME/a/../b').path).toBe('~/b');
    expect(normalizePath('./a//b/./c').path).toBe('a/b/c');
    expect(normalizePath('a/../..').up).toBe(1);
    expect(normalizePath('/etc/../').path).toBe('/');
  });
  it('isNullDevice', () => {
    expect(isNullDevice('/dev/null')).toBe(true);
    expect(isNullDevice('NUL')).toBe(true);
    expect(isNullDevice('/dev/sda')).toBe(false);
  });
  it('isRemoteSpec', () => {
    expect(isRemoteSpec('user@host:/tmp/')).toBe(true);
    expect(isRemoteSpec('host:')).toBe(true);
    expect(isRemoteSpec('s3://bucket/x')).toBe(true);
    expect(isRemoteSpec('C:\\Users\\me')).toBe(false);
    expect(isRemoteSpec('./a:b')).toBe(false);
    expect(isRemoteSpec('/tmp/x')).toBe(false);
  });
  it('isSecretPath', () => {
    expect(isSecretPath('.env')).toBe(true);
    expect(isSecretPath('.env.example')).toBe(false);
    expect(isSecretPath('README.md')).toBe(false);
  });
});
