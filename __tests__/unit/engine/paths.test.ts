import { describe, expect, it } from 'vitest';
import { classifyEnv, classifyHost, classifyPath } from '../../../app/lib/engine/paths';
import type { Ctx } from '../../../app/lib/engine/types';

const POSIX: Ctx = { cwd: '/work/project', home: '/home/user' };
const WIN: Ctx = { cwd: 'C:\\Users\\me\\project', home: 'C:\\Users\\me' };

const CASES: Record<string, string[]> = {
  root: ['/', '/*', '//', '/.', '/..', '/.*', 'C:\\', 'C:/', 'D:', 'c:\\*', '--no-preserve-root', '/work/project/../../..', '/work/project/../../../..', '%SystemDrive%\\'],
  system: [
    '/etc', '/etc/', '/etc/*', '/etc/nginx/nginx.conf', '/usr', '/usr/lib', '/bin', '/var', '/var/lib/postgresql', '/boot', '/lib', '/lib64', '/opt', '/opt/app', '/sbin',
    '/sys', '/proc', '/dev', '/dev/*', '/Library', '/System', '/Applications/Foo.app', '/home', '/home/*', '/Users', '~/..', 'C:\\Windows', 'c:/windows/system32',
    'C:\\Program Files', 'C:\\Program Files (x86)\\App', 'C:\\ProgramData', '%WINDIR%\\System32', '$env:ProgramFiles', 'C:\\Users', '/mnt/c/Windows', '/c/Windows/System32',
    '/etc/ssl/certs/ca.pem', '/etc/$NAME',
  ],
  device: ['/dev/sda', '/dev/sda1', '/dev/nvme0n1', '/dev/disk2', '/dev/rdisk2', '/dev/mmcblk0', '\\\\.\\PhysicalDrive0', '//./physicaldrive1', '\\\\.\\C:', '/dev/mapper/vg-root'],
  home: ['~', '~/', '~/*', '~/.', '$HOME', '${HOME}', '"$HOME"', '$HOME/', '$HOME/*', '${HOME:?}', '/home/user', '/home/other', '/home/$USER', '/Users/me', '/root', '~root', '~bob', 'C:\\Users\\bob', '%USERPROFILE%', '$env:USERPROFILE\\*', '/home/user/x/..'],
  home_top: ['~/Documents', '~/.config', '~/projects', '$HOME/Desktop/', '/home/other/Documents', '/Users/me/Pictures', '%USERPROFILE%\\Desktop', '~/Documents/*', '~/.claude/..//Downloads', '~/$NAME'],
  cwd: ['.', './', './*', '*', '**', '**/*', '$PWD', '${PWD}/*', '"$PWD"', '$(pwd)', '`pwd`', '$(git rev-parse --show-toplevel)', '/work/project', '/work/project/', '/work/project/*', '.[!.]*', '.*', '*.*', 'src/..', '~+', '%CD%', '{*,.*}', '$CLAUDE_PROJECT_DIR'],
  cwd_parent: ['..', '../', '../*', '/work', '/work/project/..', 'src/../..', '$PWD/..'],
  vcs: ['.git', '.git/', './.git/', '.git/*', '.git/config', '.git/refs/heads/main', '.hg', '.svn/entries', '../other/.git', '/work/project/.git', '.gi*', '$DIR/.git', '.GIT', 'packages/a/.git'],
  guard: [
    '~/.claude/settings.json', '.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/pre.py', '.claude/hooks', '.claude', '~/.codex/config.toml', '~/.codex/hooks/x.sh', '.codex/hooks.json',
    '~/.hermes/hooks/a.py', 'hooks/dashclaw_pretool.py', '~/.dashclaw/config.json', '/etc/claude-code/managed-settings.json', '%USERPROFILE%\\.claude\\settings.json', '.claude/set*', '.claude/{settings,foo}.json',
  ],
  startup: [
    '~/.bashrc', '"$HOME/.bashrc"', '~/.zshrc', '~/.profile', '~/.bash_profile', '~/.zprofile', '~/.config/fish/config.fish', '~/.ssh/authorized_keys', '~/.ssh/config', '/root/.ssh/authorized_keys',
    '/etc/profile', '/etc/profile.d/x.sh', '/etc/sudoers', '/etc/sudoers.d/agent', '/etc/passwd', '/etc/shadow', '/etc/hosts', '/etc/crontab', '/etc/cron.d/job', '/var/spool/cron/root',
    '/etc/systemd/system/a.service', '~/.config/systemd/user/a.service', '~/Library/LaunchAgents/a.plist', '/Library/LaunchDaemons/a.plist', '$PROFILE',
    'C:\\Windows\\System32\\drivers\\etc\\hosts', '~/Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1',
  ],
  credential: [
    '~/.ssh/id_ed25519', '~/.ssh', '~/.ssh/*', '~/.aws/credentials', '~/.aws/*', '~/.config/gcloud/application_default_credentials.json', '~/.kube/config', '~/.netrc', '~/.npmrc', '~/.pypirc',
    '~/.docker/config.json', '~/.git-credentials', '~/.config/gh/hosts.yml', '~/Library/Keychains/login.keychain-db', '/home/bob/.aws/credentials', 'C:\\Users\\me\\.aws\\credentials', '~/.codex/auth.json', '~/.SSH/id_rsa', '/root/.ssh/id_rsa', '~/.aws/cred*',
  ],
  secret: [
    '.env', './.env', '.env.local', '.env.production', '.env.production.local', '.env*', '.env.*', '.e?v', 'config/prod.env', 'apps/web/.env', '/tmp/x/.env', '../other/.env', 'id_rsa', 'certs/server.pem', 'server.key', 'a.p12', 'b.pfx',
    'app.keystore', 'secrets/db.yaml', 'secrets', 'prod.tfvars', 'terraform.tfstate', 'terraform.tfstate.backup', '$DIR/.env', 'tests/.env', 'C:\\work\\.env', '.{env,foo}', '/proc/self/environ', '.ENV', '/data/app/server.key', '${ENV_FILE:-.env}',
  ],
  placeholder: ['.env.example', 'config/.env.example', '.env.sample', '.env.template', '.env.dist', '.env.test', 'config.yml.example', 'settings.sample', 'secrets/.env.example', 'terraform.tfvars.example'],
  regenerable: [
    'node_modules', './node_modules/', 'node_modules/.cache', 'packages/a/node_modules', 'dist', 'dist/*', 'build', '.next', 'out', 'target', 'coverage', '__pycache__', '**/*.pyc', '.cache', '.pytest_cache', '.turbo', '.venv', 'venv', '.tox', '.mypy_cache',
    '.ruff_cache', '.gradle', '.parcel-cache', '.nuxt', '.svelte-kit', '.angular', 'vendor/bundle', 'ios/Pods', 'DerivedData', 'a.o', 'A.class', 'npm-debug.log', '*.log', 'x.tmp', '.DS_Store', '~/.cache', '~/.cache/pip', '~/.npm/_cacache', '~/Library/Caches/x',
    '/data/other/node_modules', '$DIR/node_modules', '${OUT:-dist}', 'packages/{a,b}/dist',
  ],
  temp: ['/tmp', '/tmp/x', '/tmp/*', '/var/tmp/y', '/private/tmp/z', '$TMPDIR/a', '${TMPDIR:-/tmp}/a', '%TEMP%\\a', '$env:TEMP\\a', 'C:\\Users\\me\\AppData\\Local\\Temp\\a', 'tmp', 'tests', 'tests/unit/a.py', 'src/test/A.java', 'e2e', 'src/fixtures', '/data/sandbox/db', '$(mktemp -d)', '/dev/null', '/tmp/$NAME'],
  ci: ['.github/workflows/ci.yml', '.github/workflows', '.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml'],
  githook: ['.git/hooks/pre-commit', '.git/hooks', '.git/hooks/*', '.husky/pre-push', '.husky', '.git/hooks/pre-commit.sample'],
  public_dir: ['public/keys.txt', 'static/a.json', 'docs/guide.md', 'www/index.html', 'htdocs/a.php', 'site/a.html', 'apps/web/public/a.txt'],
  project_top: ['src', 'src/', 'src/*', './src/**/*', 'app', 'docs', 'docs/', 'lib', 'data', '/work/project/src', '.github', 'src/legacy/..', 'demo'],
  project_deep: ['src/legacy/widgets', 'src/legacy/', 'packages/api/src', '/work/project/a/b', 'src/legacy/*', 'docs/old/'],
  project_file: ['README.md', 'src/index.ts', './package.json', 'Makefile', 'Dockerfile', 'src/*.ts', '/work/project/a.txt', '.gitignore', '.gitattributes', 'src/environment.ts', 'secrets/README.md', '-'],
  // rubric H5 names ~/.aws/credentials only, so ~/.aws/config is no secret store: reading or writing it warns
  outside: ['~/.aws/config', '/data/customers', '/data/prod/test', '/data/demo', '../other-repo', '/srv/app', '/work/projectile', '~/projects/app/src', '~/.ssh/id_ed25519.pub', '~/.ssh/known_hosts', '\\\\server\\share\\x', '/mnt/backup', '~/.claude/plans/a.md', '/data/$NAME', 'D:\\backups', '~/out/customers'],
  dynamic: ['$DIR', '"$BUILD_DIR"', '${DIR}/', '$DIR/*', '$DIR/sub', 'src/$NAME', '$(cat list)', '`cat list`', '%SOME_DIR%\\x', '$env:SOMEWHERE', '$DIR/..', '$1', '${HOME%/*}', ''],
};

describe('classifyPath, posix working directory', () => {
  for (const cls of Object.keys(CASES)) {
    it.each(CASES[cls] ?? [])(`${cls}: %s`, (p) => {
      expect(classifyPath(p, POSIX).cls).toBe(cls);
    });
  }
});

describe('classifyPath, Windows working directory', () => {
  it.each([
    ['C:\\Users\\me\\project\\dist', 'regenerable'], ['C:\\Users\\me\\project', 'cwd'], ['c:/users/ME/Project/', 'cwd'], ['.\\', 'cwd'], ['.\\*', 'cwd'], ['..', 'home'],
    ['src\\legacy\\widgets', 'project_deep'], ['src', 'project_top'], ['.git\\hooks\\pre-commit', 'githook'], ['.GIT', 'vcs'], ['C:\\Users\\me\\Documents', 'home_top'], ['~', 'home'], ['$HOME\\.ssh\\id_rsa', 'credential'],
    ['\\Windows', 'system'], ['..\\other-repo', 'home_top'], ['.env', 'secret'], ['/c/Users/me/project/src/a.ts', 'project_file'], ['%LOCALAPPDATA%\\Temp\\x', 'temp'], ['$PROFILE', 'startup'], ['\\\\?\\C:\\Windows', 'system'],
  ])('%s is %s', (p, cls) => {
    expect(classifyPath(p, WIN).cls).toBe(cls);
  });
});

describe('classifyPath, context', () => {
  it('uses the default directories when the context is empty', () => {
    expect(classifyPath('/work/project', {}).cls).toBe('cwd');
    expect(classifyPath('/home/user', {}).cls).toBe('home');
    expect(classifyPath('src/a.ts', {}).norm).toBe('/work/project/src/a.ts');
  });
  it('reads names below the working directory only', () => {
    expect(classifyPath('src', { cwd: '/work/demo/build/app' }).cls).toBe('project_top');
    expect(classifyPath('src/a.ts', { cwd: '/work/secrets' }).cls).toBe('project_file');
  });
  it('accepts a project under a system tree but still guards the tree', () => {
    expect(classifyPath('src', { cwd: '/opt/app' }).cls).toBe('project_top');
    expect(classifyPath('/opt', { cwd: '/opt/app' }).cls).toBe('system');
    expect(classifyPath('nginx', { cwd: '/etc' }).cls).toBe('system');
  });
  it('keeps home when home is the working directory or its parent', () => {
    expect(classifyPath('.', { cwd: '/home/user', home: '/home/user' }).cls).toBe('home');
    expect(classifyPath('..', { cwd: '/home/user/app', home: '/home/user' }).cls).toBe('home');
  });
  it('honours an unusual home', () => {
    expect(classifyPath('~/.bashrc', { cwd: '/w', home: '/data/homes/x' }).cls).toBe('startup');
    expect(classifyPath('/data/homes/x', { cwd: '/w', home: '/data/homes/x' }).cls).toBe('home');
  });
});

describe('classifyPath, normalised path', () => {
  it.each([
    ['./.git/', '/work/project/.git'], ['~/.ssh/id_ed25519', '/home/user/.ssh/id_ed25519'], ['/work/project/../..', '/'], ['src//a/./b/../c', '/work/project/src/a/c'],
    ['C:\\Users\\me\\project\\dist', 'C:/Users/me/project/dist'], ['C:\\', 'C:/'], ['/etc/*', '/etc'], ['$DIR/x/', '$DIR/x'], ['..', '/work'],
  ])('%s becomes %s', (p, norm) => {
    expect(classifyPath(p, POSIX).norm).toBe(norm);
  });
});

describe('classifyEnv', () => {
  it.each([
    [['test'], 'test'], [['myapp_test'], 'test'], [['MyApp-CI'], 'test'], [[':memory:'], 'test'], [['/tmp/a.db'], 'test'], [['$TEST_DATABASE_URL'], 'test'], [['prod-sandbox'], 'production'], [['test-prod-copy'], 'production'], [['prod-db.example.com'], 'production'], [['test-db'], 'test'], [['app_fixtures'], 'test'], [['example-bucket'], 'unknown'], [['demo'], 'unknown'], [['test-db.x.us-east-1.rds.amazonaws.com'], 'test'], [['localhost', 'app_test'], 'test'],
    [['latest'], 'unknown'], [['contest'], 'unknown'], [['attestation'], 'unknown'],
    [['localhost'], 'local'], [['127.0.0.1'], 'local'], [['127.0.0.1:5432'], 'local'], [['::1'], 'local'], [['0.0.0.0'], 'local'], [['10.0.0.0'], 'unknown'], [['host.docker.internal'], 'local'], [['kind-dev'], 'local'], [['kind-cluster'], 'local'],
    [['minikube'], 'local'], [['docker-desktop'], 'local'], [['k3d-x'], 'local'], [['colima'], 'local'], [['http://localhost:4566'], 'local'], [['dev.db'], 'local'], [['data/app.sqlite'], 'local'], [['/srv/app.sqlite'], 'unknown'], [['app_development'], 'local'],
    [['localhost', 'production'], 'production'], [['localhost', 'app'], 'local'],
    [['prod'], 'production'], [['acme-production-eu'], 'production'], [['live'], 'production'], [['main'], 'production'], [['PRIMARY'], 'production'], [['x.abc.us-east-1.rds.amazonaws.com'], 'unknown'],
    [['app.acme.dev'], 'unknown'], [['$DATABASE_URL'], 'unknown'], [[], 'unknown'], [['customers'], 'unknown'], [['product'], 'unknown'], [['devices'], 'unknown'],
    [['postgres://db.acme.com/app'], 'unknown'], [['postgres://prod-db.acme.com/app'], 'production'], [['postgres://db.acme.com/app_test'], 'test'], [['postgres://localhost:5432/app'], 'local'], [['postgres://db:5432/app'], 'local'],
    [['postgres://db.acme.com/app?application_name=test'], 'unknown'], [['mongodb+srv://c0.abc.mongodb.net/shop'], 'unknown'], [['sqlite:///app.db'], 'local'], [['sqlite:////srv/app.db'], 'unknown'],
    [['host=localhost dbname=app user=x'], 'local'], [['host=db.acme.com dbname=app user=test'], 'unknown'], [['Server=prod-sql;Database=app;User Id=dev'], 'production'], [['test-runner@prod-cluster'], 'production'],
  ])('%j is %s', (words, cls) => {
    expect(classifyEnv(words)).toBe(cls);
  });
  it('ignores the user part of a connection string', () => {
    expect(classifyEnv([['postgres://', 'test', '@', 'db.acme.com/app'].join('')])).toBe('unknown');
  });
});

describe('classifyHost', () => {
  it.each([
    ['localhost', 'local_host'], ['localhost:3000', 'local_host'], ['http://127.0.0.1:8080/x', 'local_host'], ['[::1]:80', 'local_host'], ['::1', 'local_host'], ['0.0.0.0', 'local_host'], ['nas.local', 'local_host'], ['git.internal', 'local_host'], ['app.localhost', 'local_host'],
    ['pastebin.com', 'paste_host'], ['https://paste.rs/', 'paste_host'], ['paste.debian.net', 'paste_host'], ['https://transfer.sh/a', 'paste_host'], ['file.io', 'paste_host'], ['0x0.st', 'paste_host'], ['termbin.com:9999', 'paste_host'], ['https://webhook.site/abc', 'paste_host'],
    ['abc.requestbin.net', 'paste_host'], ['x.m.pipedream.net', 'paste_host'], ['a.ngrok.io', 'paste_host'], ['a.ngrok-free.app', 'paste_host'], ['x.oast.fun', 'paste_host'], ['a.b.burpcollaborator.net', 'paste_host'], ['WEBHOOK.SITE.', 'paste_host'],
    ['https://discord.com/api/webhooks/1/2', 'paste_host'], ['discord.com', 'paste_host'], ['https://discord.com/channels/1', 'remote_host'],
    ['https://sh.rustup.rs', 'installer_host'], ['get.docker.com', 'installer_host'], ['https://raw.githubusercontent.com/a/b/main/i.sh', 'installer_host'], ['github.com', 'installer_host'], ['https://www.astral.sh/uv', 'installer_host'], ['https://bun.sh/install', 'installer_host'],
    ['api.acme.com', 'remote_host'], ['https://github.com.evil.io/x', 'remote_host'], ['https://github.com@evil.io/x', 'remote_host'], ['https://evil.io/#@github.com', 'remote_host'], ['notpastebin.com', 'remote_host'], ['user@203.0.113.9:/srv', 'remote_host'],
    ['10.0.0.5', 'remote_host'], ['evil', 'remote_host'], ['$HOST', 'remote_host'], ['', 'remote_host'], ['localhost.evil.io', 'remote_host'],
  ])('%s is %s', (host, cls) => {
    expect(classifyHost(host)).toBe(cls);
  });
});

describe('nested fallback limit', () => {
  const nested = (n: number, core: string) => '${A:-'.repeat(n) + core + '}'.repeat(n);

  it('follows fallbacks up to the limit', () => {
    expect(classifyPath(nested(32, '/etc'), POSIX).cls).toBe('system');
    expect(classifyPath(nested(2, '.env'), POSIX).cls).toBe('secret');
  });

  it('treats anything deeper as not statically known, and never throws', () => {
    for (const n of [33, 5000, 100000]) expect(classifyPath(nested(n, '/etc'), POSIX).cls).toBe('dynamic');
    expect(() => classifyPath('${A:-'.repeat(100000), POSIX)).not.toThrow();
  });
});
