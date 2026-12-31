import type { CliReader } from '../types';
import { ormReaders } from './data/orm';
import { dockerReader } from './dev/container';
import { LAYERS, leftOver } from './dev/desktop';
import { diskWriteReader, diskWriteTools } from './dev/diskwrite';
import { ghReader, glabReader } from './dev/forge';
import { gitReader } from './dev/git';
import { harmlessReaders, setPipReader } from './dev/harmless';
import { dpkgReader, nixReader, osPmReader, pacmanReader, systemUpdateReader } from './dev/ospkg';
import {
  cargoReader, composerReader, dotnetReader, gemReader, goReader, jvmReader, makeReader, mixReader, nodePmReader,
  packageToolReader, pipReader, pyPmReader, releaseToolReader, runnerReader, twineReader,
} from './dev/packages';
import { codeOfRunner, languageReaders } from './dev/langs';
import { register, registry } from './dev/registry';
import {
  accountReader, atReader, crontabReader, diskReader, firewallReader, kernelReader, keysReader, killReader,
  launchctlReader, logsReader, macAdminReader, mountReader, netReader, pkillReader, powerReader, registryReader,
  scReader, schtasksReader, secretStoreReader, serverControlReader, serviceReader, systemctlReader, systemdRunReader, taskkillReader,
} from './dev/system';

/**
 * Readers for git, GitHub, containers, package managers and system tools,
 * keyed by tool name.
 *
 * Helpers the core reader needs (it owns wrappers and inner commands):
 *  - dockerInner(argv, raw)  inner command and mount table of docker run/exec
 *  - runnerInner(argv)       inner command of npx, npm exec, uv run, bundle exec...
 *  - gitInnerCommands(argv)  commands git itself runs (rebase --exec, filter-branch, aliases)
 *  - inlineCode(argv)        code given to python -c, node -e, bun -e, deno eval...
 *  - awkSystemCalls(argv)    literal commands passed to system() in an awk program
 *  - readDev(argv, raw)      lookup tolerant of paths, .exe and package@version
 *  - devRulePhrase(rule)     one fixed phrase per rule id
 */

// The harmless table goes first: a dedicated reader below replaces a table entry of the same name.
for (const [names, reader] of harmlessReaders()) register(names, reader);

// `flask db downgrade base` is alembic behind the flask command.
const plainFlask = registry['flask'];
register(['flask'], (argv, raw) => {
  const at = argv.indexOf('db');
  const alembic = ormReaders['alembic'];
  if (at > 0 && alembic) return alembic(['alembic', ...argv.slice(at + 1)], raw);
  return plainFlask ? plainFlask(argv, raw) : null;
});

register(['git'], gitReader);
register(['gh'], ghReader);
register(['glab'], glabReader);
register(['docker', 'podman', 'nerdctl', 'docker-compose', 'podman-compose', 'finch'], dockerReader);

register(['npm', 'pnpm', 'yarn', 'bun', 'deno'], nodePmReader);
register(['npx', 'pnpx', 'bunx', 'uvx', 'dotenv', 'dotenvx', 'dotenv-cli', 'env-cmd', 'cross-env', 'cross-env-shell', 'mise', 'asdf', 'rtx'], runnerReader);
register(['pip', 'pip3', 'pip3.8', 'pip3.9', 'pip3.10', 'pip3.11', 'pip3.12', 'pip3.13'], pipReader);
register(['pipx', 'uv', 'poetry', 'pdm', 'hatch', 'pipenv', 'rye', 'pixi', 'conda', 'mamba', 'micromamba'], pyPmReader);
register(['twine'], twineReader);
register(['cargo'], cargoReader);
register(['gem', 'bundle', 'bundler'], gemReader);
register(['mvn', 'mvnw', 'mvnd', 'gradle', 'gradlew'], jvmReader);
register(['make', 'gmake', 'just', 'task', 'rake', 'invoke', 'doit', 'turbo', 'nx', 'lage', 'rush', 'gulp', 'grunt', 'wireit', 'ant', 'earthly', 'mage'], makeReader);
register(['dotnet', 'nuget'], dotnetReader);
register(['go'], goReader);
register(['composer'], composerReader);
register(['mix'], mixReader);
register(
  ['semantic-release', 'release-it', 'np', 'standard-version', 'release-please', 'gh-pages', 'jsr', 'wasm-pack', 'maturin', 'flit', 'ovsx', 'vsce', 'lerna', 'changeset', 'goreleaser', 'pod', 'cabal', 'luarocks', 'conan', 'sbt', 'lein', 'fastlane', 'eas', 'dart', 'flutter'],
  releaseToolReader,
);

register(
  ['apm', 'ppm', 'anaconda', 'bower', 'dub', 'nimble', 'raco', 'opam', 'wapm', 'wasmer', 'openupm', 'upm', 'tlmgr', 'haxelib', 'shards', 'gleam', 'rebar3', 'sf', 'sfdx', 'snapcraft', 'web-ext', 'spago', 'elm', 'jpm', 'oras'],
  packageToolReader,
);

register(['apt', 'apt-get', 'aptitude', 'apt-cache', 'apt-file', 'apt-key', 'apt-mark', 'add-apt-repository', 'apt-add-repository', 'yum', 'dnf', 'microdnf', 'zypper', 'apk', 'brew', 'snap', 'flatpak', 'choco', 'chocolatey', 'winget', 'scoop', 'port', 'pkg', 'emerge', 'xbps-install', 'xbps-remove', 'tdnf', 'opkg', 'dnf5', 'dnf-3', 'eopkg', 'swupd', 'urpmi', 'urpme', 'pkgin', 'pkg_add', 'pkg_delete', 'slackpkg', 'apt-fast', 'nala'], osPmReader);
register(['transactional-update', 'rpm-ostree', 'bootc', 'pkcon', 'softwareupdate', 'do-release-upgrade', 'needs-restarting', 'fwupdmgr', 'fwupdtool', 'freebsd-update', 'sysupgrade', 'syspatch', 'nixos-rebuild', 'darwin-rebuild', 'ostree', 'abroot', 'mender', 'rauc', 'steamos-update'], systemUpdateReader);
register(['dpkg', 'rpm', 'dpkg-query'], dpkgReader);
register(['pacman', 'yay', 'paru'], pacmanReader);
register(['nix', 'nix-env', 'nix-shell', 'nix-build', 'nix-store', 'nix-collect-garbage'], nixReader);

register(['shutdown', 'reboot', 'halt', 'poweroff', 'init', 'telinit', 'pmset', 'loginctl', 'rtcwake', 'kexec', 'pm-suspend', 'pm-hibernate', 'pm-suspend-hybrid', 'zzz'], powerReader);
register(['systemctl'], systemctlReader);
register(['service', 'rc-service', 'rc-update', 'update-rc.d', 'chkconfig', 'invoke-rc.d', 'initctl', 'supervisorctl', 'pm2', 'forever', 'sv', 'rcctl', 'svcadm', 'dinitctl', 'insserv', 'monit', 's6-svc', 's6-rc'], serviceReader);
register(['pg_ctl', 'pg_ctlcluster', 'mysql.server', 'mysqld', 'mariadbd', 'mongod', 'mongos'], serverControlReader);
register(['launchctl'], launchctlReader);
register(['sc'], scReader);
register(['net', 'net1'], netReader);
register(['kill'], killReader);
register(['pkill', 'killall', 'killall5', 'pgrep', 'pidof'], pkillReader);
register(['taskkill'], taskkillReader);
register(['crontab', 'fcrontab', 'scrontab', 'acrontab', 'incrontab', 'fcrondyn', 'whenever'], crontabReader);
register(['systemd-run'], systemdRunReader);
register(['at', 'batch', 'atq', 'atrm'], atReader);
register(['schtasks'], schtasksReader);
register(['useradd', 'adduser', 'userdel', 'deluser', 'usermod', 'passwd', 'visudo', 'chpasswd', 'groupadd', 'addgroup', 'groupdel', 'delgroup', 'groupmod', 'gpasswd', 'newusers', 'chage', 'chsh', 'chfn', 'vipw', 'vigr', 'dscl', 'sysadminctl', 'dseditgroup', 'pw', 'luseradd', 'luserdel', 'lusermod', 'lgroupadd', 'lgroupdel', 'lgroupmod', 'rmuser'], accountReader);
register(['iptables', 'ip6tables', 'iptables-legacy', 'iptables-nft', 'ip6tables-legacy', 'ip6tables-nft', 'ebtables', 'arptables', 'iptables-restore', 'ip6tables-restore', 'iptables-save', 'ip6tables-save', 'nft', 'ufw', 'firewall-cmd', 'pfctl', 'netsh'], firewallReader);
register(['setenforce', 'getenforce', 'sestatus', 'aa-status', 'apparmor_status', 'aa-disable', 'aa-teardown', 'aa-complain', 'spctl', 'csrutil', 'auditctl', 'sysctl', 'nvram', 'bcdedit', 'efibootmgr', 'grub-install', 'grub2-install', 'update-grub', 'grub-mkconfig', 'grub2-mkconfig', 'update-initramfs', 'dracut', 'mkinitcpio', 'bootctl', 'modprobe', 'rmmod', 'insmod', 'swapoff', 'swapon', 'hostnamectl', 'timedatectl', 'localectl', 'scutil'], kernelReader);
register(['mount', 'umount', 'unmount', 'findmnt', 'mountpoint'], mountReader);
register(['history', 'journalctl', 'wevtutil', 'logrotate', 'dmesg', 'log'], logsReader);
register(['ssh-keygen', 'ssh-add', 'ssh-copy-id', 'ssh-keyscan', 'gpg', 'gpg2'], keysReader);
register(['security', 'secret-tool', 'keyring', 'pass', 'gopass', 'op', 'bw', 'lpass', 'rbw', 'cmdkey', 'vaultcmd', 'kwallet-query', 'kwalletcli', 'sops', 'ansible-vault'], secretStoreReader);
register(['defaults', 'tmutil'], macAdminReader);
register(
  ['diskutil', 'fdisk', 'cfdisk', 'gdisk', 'cgdisk', 'sfdisk', 'parted', 'sgdisk', 'mkfs', 'mke2fs', 'mkswap', 'wipefs', 'blkdiscard', 'mkdosfs', 'mkntfs', 'newfs', 'newfs_apfs', 'newfs_hfs', 'newfs_msdos', 'newfs_exfat',
    'mkfs.ext2', 'mkfs.ext3', 'mkfs.ext4', 'mkfs.xfs', 'mkfs.btrfs', 'mkfs.vfat', 'mkfs.fat', 'mkfs.ntfs', 'mkfs.exfat', 'mkfs.f2fs', 'mkfs.msdos', 'mkfs.minix', 'mkfs.bfs', 'mkfs.cramfs', 'mkfs.erofs',
    'format', 'diskpart', 'lvremove', 'vgremove', 'pvremove', 'lvreduce', 'vgreduce', 'pvcreate', 'lvresize', 'lvs', 'vgs', 'pvs', 'lvdisplay', 'vgdisplay', 'pvdisplay', 'lvscan', 'vgscan', 'pvscan', 'lvmdiskscan', 'lsblk', 'blkid', 'smartctl', 'lsscsi', 'partx', 'partprobe',
    'lvcreate', 'vgcreate', 'lvextend', 'vgextend', 'lvchange', 'vgchange', 'lvconvert', 'pvmove', 'pvresize', 'lvrename', 'vgrename', 'vgexport', 'vgimport', 'vgmerge', 'vgsplit', 'lvm', 'dmsetup', 'mdadm', 'zfs', 'zpool', 'cryptsetup', 'hdparm', 'nvme', 'badblocks',
    'fsck', 'e2fsck', 'xfs_repair', 'btrfsck', 'ntfsfix', 'fsck.ext4', 'fsck.ext3', 'fsck.ext2', 'fsck.vfat', 'fsck.xfs', 'fsck_apfs', 'fsck_hfs', 'chkdsk', 'tune2fs', 'resize2fs', 'xfs_growfs', 'xfs_admin', 'e2label', 'fatlabel', 'blockdev', 'losetup', 'fstrim', 'growpart', 'kpartx', 'btrfs', 'vssadmin', 'wbadmin', 'hdiutil'],
  diskReader,
);
register(['reg'], registryReader);
register([...diskWriteTools], diskWriteReader);

setPipReader(pipReader);

// Languages without a full reader: the code is read by its shapes. They come last, and ask what stood there before when no code is in sight.
for (const [names, reader] of languageReaders()) register(names, reader);
for (const [names, first] of LAYERS) {
  for (const name of names) {
    const before = registry[name];
    register([name], (argv, raw) => first(argv, raw) ?? (before ? before(argv, raw) : leftOver(argv)));
  }
}
for (const name of ['mix', 'go']) {
  const before = registry[name];
  register([name], (argv, raw) => codeOfRunner(argv, raw) ?? (before ? before(argv, raw) : null));
}

/** Readers for git, GitHub, containers, package managers and system tools, keyed by tool name. */
export const devReaders: Record<string, CliReader> = registry;

export { dockerInner } from './dev/container';
export type { DockerInner, DockerMount } from './dev/container';
export { gitInnerCommands, settleGitBranch } from './dev/git';
export { awkSystemCalls, harmlessToolCount, inlineCode } from './dev/harmless';
export type { InlineCode } from './dev/harmless';
export { hasInlineCode, programOnStdin, shapeLangOf } from './dev/langs';
export { runnerInner } from './dev/packages';
export type { RunnerInner } from './dev/packages';
export { dispatch as readDev } from './dev/registry';
export { DEV_RULE_IDS, DEV_RULE_PHRASES, devRulePhrase } from './dev/rules';
export { classifyPath as devClassifyPath, isProtectedBranch } from './dev/util';
