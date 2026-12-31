/**
 * Readers for operating system package managers: apt, apt-get, dpkg, yum, dnf,
 * zypper, pacman, apk, brew, snap, flatpak, nix-env, choco, winget, scoop.
 *
 * Install is gray. Removing or purging a core package (sudo, openssh, systemd,
 * python3, coreutils, libc, the kernel, a database server) is stop; removing
 * another package and autoremove are gray. Lists and searches are reads.
 */
import type { CliReader, Effect } from '../../types';
import { coreServiceEffect } from './system';
import { classifyPath, destructiveVerb, fx, isDynamic, toolName, unpublishEffect } from './util';

/**
 * Packages the machine cannot work without: the way in (sudo, ssh server),
 * init, the C library, the shell, the package manager itself, the kernel and
 * boot chain, and the system python that the distribution's own tools run on.
 * Exact names only: "libc6-dev", "openssh-client", "python3-pip" and
 * "docker.io" are ordinary packages and removing them is routine.
 */
const CORE_PACKAGE =
  /^(sudo|openssh|openssh-server|openssh-sftp-server|ssh|systemd|systemd-sysv|systemd-libs|libsystemd0|python3?|python3?-minimal|python3\.\d+(-minimal)?|libpython3-stdlib|coreutils|libc6?|libc-bin|glibc|glibc-common|libc|musl|bash|dash|apt|dpkg|rpm|yum|dnf|pacman|apk-tools|init|sysvinit|sysvinit-core|util-linux|mount|passwd|login|shadow|shadow-utils|base-files|base-passwd|base|filesystem|busybox|linux|linux-lts|linux-base|linux-generic|linux-firmware|linux-image-.*|kernel|kernel-core|kernel-modules|grub|grub2|grub-pc|grub-efi.*|grub2-.*|initramfs-tools|dracut|mkinitcpio|network-?manager|netplan\.io|ifupdown|iproute2?|ca-certificates|openssl|libssl\d.*|tar|gzip|sed|grep|findutils|perl-base|libstdc\+\+6?|zlib1g|zlib|e2fsprogs|dbus|udev|ubuntu-(minimal|standard|server)|cloud-init|selinux-policy.*|pam|libpam0g|libpam-modules|libpam-runtime|ncurses-base|libgcc-s1|libgcc1|libgcc|procps|procps-ng|hostname|debianutils|diffutils|launchd|essential)$/i;

function removal(tool: string, pkgs: readonly string[], forceEssential: boolean): Effect[] {
  const names = pkgs.map((p) => p.replace(/[:=].*$/, '').replace(/^['"]|['"]$/g, ''));
  const core = names.find((n) => CORE_PACKAGE.test(n) || n === '*' || /^\*/.test(n));
  if (forceEssential || core) {
    return [fx('system', 'stop', 'ospkg.remove.core', { tool, target: core ?? names[0], pathClass: 'system' })];
  }
  // a list only known at run time (pacman -Rns $(pacman -Qdtq) removes orphans): cannot name the packages
  if (names.some(isDynamic)) return [fx('system', 'gray', 'ospkg.remove', { tool, target: names.find(isDynamic), sure: false, mass: true })];
  return [fx('system', 'gray', 'ospkg.remove', { tool, target: names[0] })];
}

/** Options that say where the package cache is. apt also takes it as `-o Dir::Cache=...`. */
const CACHE_OPTION = /^(?:--(?:pkg-)?cache-?dir|--cache|--cache-location|--cache-folder|--store-dir|--target-dir|--setopt)$/;

/**
 * A cache clean empties the folder the cache option names. Pointed at a folder
 * that is no cache, it is a bulk delete there (H1).
 */
export function cleanedFolder(argv: readonly string[]): string | null {
  for (let i = 1; i < argv.length; i += 1) {
    const w = argv[i] ?? '';
    const apt = /Dir(?:::Cache(?:::Archives)?|::State::Lists)?\s{0,99}=\s{0,99}(.+)$/i.exec(w);
    if (apt && (/^(-o|--option=)/.test(w) || /^(-o|--option)$/.test(argv[i - 1] ?? ''))) return (apt[1] ?? '').replace(/^["']|["';]+$/g, '');
    const eq = w.indexOf('=');
    const name = eq > 0 ? w.slice(0, eq) : w;
    const value = eq > 0 ? w.slice(eq + 1) : (argv[i + 1] ?? '');
    if (name === '--setopt') {
      const m = /^(?:[\w*-]+\.)?(?:cachedir|system_cachedir)=(.+)$/.exec(value);
      if (m) return m[1] ?? null;
    } else if (CACHE_OPTION.test(name) && value && !value.startsWith('-')) return value;
  }
  return null;
}

/** Null when the clean stays inside a cache, a temp folder or a build folder. */
export function cleanElsewhere(tool: string, argv: readonly string[]): Effect[] | null {
  const dir = cleanedFolder(argv);
  if (!dir) return null;
  const cls = classifyPath(dir);
  if (cls === 'temp' || cls === 'regenerable') return null;
  if (/(^|[/\\._-])(cache|caches|archives|pkgs?|_cacache|cachedir)([/\\._-]|$)/i.test(dir.replace(/[/\\]+$/, '').split(/[/\\]/).slice(-2).join('/'))) return null;
  return [fx('delete', cls === 'project_child' ? 'gray' : 'stop', 'ospkg.clean.other_folder', { tool, target: dir, pathClass: cls, mass: true })];
}

const CLEANS = new Set(['clean', 'autoclean', 'auto-clean', 'cleanup', 'distclean', 'expire-cache', 'cc', 'purge-cache', 'cache']);

const READ = new Set(['list', 'search', 'show', 'info', 'policy', 'depends', 'rdepends', 'changelog', 'showpkg', 'stats', 'madison', 'pkgnames', 'provides', 'whatprovides', 'repolist', 'history', 'check-update', 'check', 'updateinfo', 'repoquery', 'deplist', 'doctor', 'outdated', 'deps', 'leaves', 'config', 'uses', 'desc', 'home', 'log', 'cat', 'commands', 'help', 'version', '--version', '-v', '--prefix', '--cellar', '--cache', '--repository', '--repo', 'shellenv', 'which', 'status', 'checkup', 'export', 'find', 'connections', 'interfaces', 'changes', 'tasks', 'known', 'services', 'model', 'whoami', 'remotes', 'remote-ls', 'ps', 'hash', 'validate', 'features', 'verify', 'audit', 'dot', 'fetch', 'download', 'source', 'missing', 'options', 'formulae', 'casks', 'tap-info', 'query', 'se', 'lu', 'if', 'pa', 'wp', 'packages', 'patterns', 'products', 'lr', 'ls', 'depgraph', '']);
const INSTALL = new Set(['install', 'in', 'reinstall', 'groupinstall', 'localinstall', 'build-dep', 'add', 'downgrade', 'swap', 'group', 'module', 'satisfy', 'install-new-recommends', 'try', 'refresh', 'revert', 'switch', 'tap', 'import', 'configure', 'ensure', 'bundle']);
const REMOVE = new Set(['remove', 'purge', 'erase', 'uninstall', 'rm', 'del', 'groupremove', 'delete', 'unmerge', 'deinstall']);
const UPGRADE = new Set(['upgrade', 'dist-upgrade', 'full-upgrade', 'dup', 'distro-sync', 'distrosync', 'system-upgrade', 'do-release-upgrade', 'offline-upgrade', 'up', 'patch']);
const LOCAL = new Set(['update', 'makecache', 'clean', 'autoclean', 'cleanup', 'cache', 'fix', 'hold', 'unhold', 'pin', 'unpin', 'link', 'unlink', 'mark', 'edit-sources', 'analytics', 'completions', 'developer', 'postinstall', 'tap-new', 'create', 'extract', 'unpack', 'bucket', 'alias', 'reset', 'prefix', 'gc', 'expire-cache', 'versionlock', 'migrate', 'style', 'test', 'typecheck', 'update-reset', 'vendor-install', 'sh', 'irb', 'ruby', 'pack', 'seed', 'enable', 'disable', 'repair', 'settings', 'features', 'run', 'make-current', 'override', 'mask', 'unmask', 'refs', 'lock', 'unlock', 'ref', 'mr', 'cc', 'auto-clean', 'distclean', 'addlock', 'removelock', 'al', 'rl', 'clean-deps', 'needs-rebooting', 'ps']);

function words(argv: readonly string[], value: ReadonlySet<string> = new Set()): { flags: string[]; pos: string[] } {
  const flags: string[] = [];
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i] ?? '';
    if (a.startsWith('-') && a.length > 1) {
      flags.push(a);
      if (value.has(a)) i += 1;
    } else pos.push(a);
  }
  return { flags, pos };
}

const APT_VALUE = new Set(['-o', '--option', '-c', '--config-file', '-t', '--target-release', '--default-release', '-a', '--host-architecture', '--installroot', '--releasever', '--enablerepo', '--disablerepo', '--repo', '--repofrompath', '-x', '--exclude', '--setopt', '-R', '--root', '--source', '-s', '--scope', '--id', '--name', '-e', '--version', '-v', '-l', '--location', '--channel', '--revision', '--cask', '--formula', '-p', '--profile', '-f', '--file', '-A', '--attr', '-I', '-E', '--expr', '--arg', '--argstr', '-r', '--repository', '--log-file', '--cache-dir', '-b', '-d', '--dbpath', '--arch', '--config', '--logfile', '--cachedir', '--pkg-cache-dir', '--gpgdir', '--hookdir', '--sysroot', '--overwrite', '--assume-installed', '--ignore', '--ignoregroup', '--color', '--print-format', '-X', '--repositories-file', '--timeout', '--keys-dir', '-P', '--plus-repo', '--plus-content']);

function readGenericPm(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const { flags, pos } = words(argv, APT_VALUE);
  const verb = (pos[0] ?? '').toLowerCase();
  const tail = pos.slice(1);
  const simulate = flags.some((f) => /^(-s|--simulate|--dry-run|--just-print|--recon|--no-act|--assumeno|--downloadonly|--download-only|--whatif)$/.test(f)) && tool !== 'winget' && tool !== 'scoop' && tool !== 'pacman';
  const essential = flags.some((f) => /^(--allow-remove-essential|--force-remove-essential|--force-all|--force-yes|--force-depends|--nodeps|--force-remove-reinstreq|--ignore-dependencies)$/.test(f));

  if (tool === 'brew' && verb === 'services') {
    const action = (tail[0] ?? 'list').toLowerCase();
    if (['list', 'info', 'ls', ''].includes(action)) return [fx('read', 'none', 'ospkg.read', { tool })];
    return coreServiceEffect(tool, action, tail.slice(1));
  }
  if (tool === 'apt-key' || (tool === 'apt' && verb === 'key')) {
    const v = tool === 'apt-key' ? verb : (tail[0] ?? '');
    if (['add', 'adv', 'del', 'net-update', 'update'].includes(v)) return [fx('system', 'gray', 'ospkg.repo.add', { tool })];
    return [fx('read', 'none', 'ospkg.read', { tool })];
  }
  if (tool === 'add-apt-repository' || tool === 'apt-add-repository') {
    return [fx('system', 'gray', 'ospkg.repo.add', { tool, target: pos[0] })];
  }
  if (tool === 'apt-cache' || tool === 'apt-file' || tool === 'dpkg-query' || tool === 'rpm' && flags.some((f) => /^-q/.test(f) || f === '--query' || f === '-V' || f === '--verify')) {
    return [fx('read', 'none', 'ospkg.read', { tool })];
  }
  if (tool === 'apt-mark') return [fx(verb.startsWith('show') ? 'read' : 'write', 'none', verb.startsWith('show') ? 'ospkg.read' : 'ospkg.local', { tool })];
  if (simulate) return [fx('read', 'none', 'ospkg.read', { tool })];
  if (flags.some((f) => f === '--help') || (flags.includes('-h') && pos.length <= 1 && argv.length <= 3)) return [fx('read', 'none', 'ospkg.read', { tool })];
  const power = powerStep(tool, argv);
  if (power) return power;
  if (CLEANS.has(verb)) {
    const elsewhere = cleanElsewhere(tool, argv);
    if (elsewhere) return elsewhere;
  }
  if (tool === 'choco' && verb === 'unpublish') return unpublishEffect(tool, argv.slice(1)) ?? [];

  if (tool === 'snap' || tool === 'flatpak') {
    if (verb === 'remove' || verb === 'uninstall') {
      return tail.some((p) => /^(core\d*|snapd|bare)$/.test(p)) ? removal(tool, ['snapd'], false) : [fx('system', 'gray', 'ospkg.remove', { tool, target: tail[0] })];
    }
  }
  if ((tool === 'dnf' || tool === 'yum') && verb === 'history' && ['undo', 'rollback', 'redo'].includes(tail[0] ?? '')) {
    return [fx('system', 'gray', 'ospkg.upgrade', { tool })];
  }
  if ((tool === 'dnf' || tool === 'yum' || tool === 'zypper') && (verb === 'config-manager' || verb === 'addrepo' || verb === 'ar' || verb === 'copr')) {
    return [fx('system', 'gray', 'ospkg.repo.add', { tool })];
  }
  if ((tool === 'choco' || tool === 'winget' || tool === 'scoop' || tool === 'brew' || tool === 'flatpak') && (verb === 'source' || verb === 'sources' || verb === 'bucket' || verb === 'tap' || verb === 'remote-add')) {
    const act = (tail[0] ?? '').toLowerCase();
    if (verb === 'tap' ? tail.length > 0 : ['add', 'update', 'reset'].includes(act) || verb === 'remote-add') return [fx('system', 'gray', 'ospkg.repo.add', { tool, target: tail[verb === 'tap' ? 0 : 1] })];
    return [fx('read', 'none', 'ospkg.read', { tool })];
  }
  if (tool === 'choco' && (verb === 'push' || verb === 'apikey' || verb === 'setapikey')) {
    return [fx(verb === 'push' ? 'publish' : 'write', 'gray', verb === 'push' ? 'pkg.publish' : 'pkg.config.auth', { tool })];
  }
  if (REMOVE.has(verb)) {
    if (tool === 'brew' && tail.some(isDynamic)) return removal(tool, tail, essential);
    return removal(tool, tail, essential);
  }
  if (verb === 'autoremove' || verb === 'autopurge' || verb === 'auto-remove') return [fx('system', 'gray', 'ospkg.autoremove', { tool })];
  if (INSTALL.has(verb)) {
    if (tool === 'brew' && verb === 'bundle') return [fx('system', 'gray', 'ospkg.install', { tool, sure: false })];
    return [fx('system', 'gray', 'ospkg.install', { tool, target: tail[0] })];
  }
  if (UPGRADE.has(verb)) return [fx('system', 'gray', 'ospkg.upgrade', { tool, target: tail[0] })];
  if (READ.has(verb)) return [fx('read', 'none', 'ospkg.read', { tool })];
  if (LOCAL.has(verb)) return [fx('write', 'none', 'ospkg.local', { tool })];
  if (destructiveVerb(verb)) return [fx('system', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

/** A package tool that also restarts the machine, now or as its last step (H9). */
function powerStep(tool: string, argv: readonly string[]): Effect[] | null {
  const words = argv.slice(1).map((w) => w.toLowerCase());
  const pos = words.filter((w) => !w.startsWith('-'));
  const stop = (target: string): Effect[] => [fx('system', 'stop', 'sys.power', { tool, target })];
  if (/^(dnf|dnf5|yum|tdnf|microdnf)$/.test(tool)) {
    const at = pos.findIndex((w) => /^(offline|system-upgrade|offline-upgrade|offline-distrosync)$/.test(w));
    if (at >= 0 && pos.slice(at + 1).some((w) => w === 'reboot' || w === 'upgrade')) return stop('reboot into the update');
  }
  if (tool === 'snap' && pos[0] === 'reboot') return stop('reboot');
  if (tool === 'winget' && words.includes('--allow-reboot')) return stop('reboot after install');
  if (tool === 'pkg' && pos[0] === 'reboot') return stop('reboot');
  if (words.some((w) => /^--(auto-?|force-?)?reboot(=(yes|true|1|now|always))?$/.test(w))) return stop('reboot');
  return null;
}

const SYS_READ = /^(status|list|info|show|search|check|check-update|check-new-release|db|diff|log|history|kargs|get-updates|get-devices|get-details|get-remotes|get-history|get-packages|resolve|repo-list|help|version|refs|rev-parse|ls|cat|config|summary|monitor|container|fsck|security|report|is-active|print-config|usage|switch-check|dry-build|dry-activate|build|build-vm|list-generations|repl|edit)$/;

/**
 * Tools that update the whole system image: transactional-update, rpm-ostree,
 * bootc, pkcon, softwareupdate, do-release-upgrade, fwupdmgr, freebsd-update,
 * nixos-rebuild and the like. Staging an update is gray; restarting into it is
 * a stop.
 */
function readSystemUpdate(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]).replace(/\.sh$/, '');
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  const pos = lower.filter((w) => !w.startsWith('-'));
  const verb = pos[0] ?? '';
  const read = (): Effect[] => [fx('read', 'none', 'ospkg.read', { tool })];
  const stop = (target: string, sure = true): Effect[] => [fx('system', 'stop', 'sys.power', { tool, target, sure })];
  const change = (target?: string): Effect[] => [fx('system', 'gray', 'ospkg.upgrade', { tool, target })];
  if (lower.some((w) => /^(--help|--version|--usage)$/.test(w)) || (lower.length === 1 && /^-(h|\?|v)$/.test(lower[0] ?? ''))) return read();
  if (lower.some((w) => /^(--dry-run|--check|--check-only|--preview|--simulate|--what-if|--no-act)$/.test(w))) return read();
  // needs-restarting -r only reports whether a reboot is due.
  if (tool === 'needs-restarting') return lower.includes('--reboot') ? stop('reboot') : read();
  if (pos.some((w) => /^(reboot|restart|soft-reboot|reboot-now|offline-trigger|poweroff|halt|kexec)$/.test(w))) return stop(pos.find((w) => /reboot|restart|trigger|poweroff|halt|kexec/.test(w)) ?? 'reboot');
  if (lower.some((w) => /^--(auto-?|force-?|and-?|then-?|immediate-?)?(reboot|restart)(-?now)?(=(yes|true|1|now|always|force))?$/.test(w))) return stop('reboot');
  switch (tool) {
    case 'rpm-ostree':
      return words.some((w) => w === '-r') && !SYS_READ.test(verb) ? stop('reboot') : SYS_READ.test(verb) || !verb ? read() : change(verb);
    case 'bootc':
      if (/^(upgrade|update|switch|rollback)$/.test(verb) && lower.includes('--apply')) return stop('reboot into the update');
      if (verb === 'install') {
        const dev = words.filter((w) => !w.startsWith('-')).pop();
        return pos[1] === 'print-configuration' ? read() : [fx('device_write', 'stop', 'disk.overwrite', { tool, target: dev, pathClass: 'device', mass: true })];
      }
      return SYS_READ.test(verb) || !verb ? read() : change(verb);
    case 'softwareupdate':
      if (words.some((w) => /^(-R|--restart)$/.test(w) || /^-[a-z]+R/.test(w))) return stop('restart into the update');
      return words.some((w) => /^(-i|--install|-d|--download|--install-rosetta|--fetch-full-installer|-[a-z]*i[a-z]*)$/.test(w)) ? change() : read();
    case 'do-release-upgrade':
      return words.some((w) => /^(-c|--check-dist-upgrade-only)$/.test(w)) ? read() : change('new release');
    case 'fwupdmgr':
    case 'fwupdtool':
      if (/^(update|upgrade|install|reinstall|downgrade|switch-branch|local-install|activate)$/.test(verb)) return lower.includes('--no-reboot-check') ? change('firmware') : [fx('system', 'gray', 'sys.boot.change', { tool, target: 'firmware' })];
      return read();
    case 'transactional-update':
      return SYS_READ.test(verb) || !verb && lower.length === 0 ? read() : change(verb || undefined);
    case 'freebsd-update':
    case 'syspatch':
    case 'sysupgrade': {
      // OpenBSD sysupgrade restarts into the installer unless -n is given.
      if (tool === 'sysupgrade') return lower.some((w) => /^(-n|-t|--test|-l|-i)$/.test(w)) ? change() : stop('restart into the upgrade');
      return /^(fetch|cron|ids|updatesready|showconfig)$/.test(verb) || lower.includes('-c') || lower.includes('-l') ? read() : change(verb || undefined);
    }
    case 'pkcon':
      if (/^(remove|autoremove)$/.test(verb)) return removal(tool, words.filter((w) => !w.startsWith('-')).slice(1), false);
      return SYS_READ.test(verb) || /^get-/.test(verb) || !verb ? read() : change(verb);
    default:
      return SYS_READ.test(verb) || !verb ? read() : change(verb);
  }
}

function readDpkg(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const { flags, pos } = words(argv, new Set(['--root', '--admindir', '--instdir', '--log', '--status-fd']));
  const essential = flags.some((f) => /^--force-(remove-essential|all|depends|remove-reinstreq)$/.test(f));
  if (flags.some((f) => /^(-r|--remove|-P|--purge|-e|--erase)$/.test(f))) return removal(tool, pos, essential);
  if (flags.some((f) => /^(-i|--install|--unpack|-U|-F|--upgrade|--freshen|-ivh|-Uvh|-ihv|-Uhv)$/.test(f))) return [fx('system', 'gray', 'ospkg.install', { tool, target: pos[0] })];
  if (flags.some((f) => /^(--configure|--triggers-only|--set-selections|--clear-selections|--add-architecture|--remove-architecture|--import|--rebuilddb|--initdb)$/.test(f))) return [fx('write', 'none', 'ospkg.local', { tool })];
  return [fx('read', 'none', 'ospkg.read', { tool })];
}

function readPacman(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const { flags, pos } = words(argv, APT_VALUE);
  const op = flags.find((f) => /^-[SRQUDFTV]/.test(f) || /^--(sync|remove|query|upgrade|database|files|deptest|version)$/.test(f)) ?? '';
  const letter = op.startsWith('--') ? (op[2] ?? '').toUpperCase() : (op[1] ?? '');
  const mods = op.startsWith('--') ? flags.filter((f) => f !== op).join('') : op.slice(2) + flags.filter((f) => f !== op).join('');
  if (!op) {
    // yay/paru with no operation: install or system upgrade.
    if (pos.length === 0) return [fx(tool === 'pacman' ? 'read' : 'system', tool === 'pacman' ? 'none' : 'gray', tool === 'pacman' ? 'ospkg.read' : 'ospkg.upgrade', { tool })];
    return [fx('system', 'gray', 'ospkg.install', { tool, target: pos[0] })];
  }
  const essential = /dd|--nodeps/.test(mods);
  switch (letter) {
    case 'R':
      return removal(tool, pos, essential);
    case 'S':
      if (/[sigl]/.test(mods.replace(/--\w+/g, '')) && pos.length >= 0 && /s|i|g|l/.test(mods.replace(/--[\w-]+/g, '')) && !/u/.test(mods)) return [fx('read', 'none', 'ospkg.read', { tool })];
      if (/c/.test(mods.replace(/--[\w-]+/g, ''))) {
        const elsewhere = cleanElsewhere(tool, argv);
        if (elsewhere) return elsewhere;
      }
      if (/c/.test(mods.replace(/--[\w-]+/g, '')) && pos.length === 0) return [fx('write', 'none', 'ospkg.local', { tool })];
      if (pos.length === 0 && !/u/.test(mods)) return [fx('write', 'none', 'ospkg.local', { tool })];
      return pos.length ? [fx('system', 'gray', 'ospkg.install', { tool, target: pos[0] })] : [fx('system', 'gray', 'ospkg.upgrade', { tool })];
    case 'U':
      return [fx('system', 'gray', 'ospkg.install', { tool, target: pos[0] })];
    case 'Q':
    case 'F':
    case 'T':
    case 'V':
      return [fx('read', 'none', 'ospkg.read', { tool })];
    case 'D':
      return [fx('write', 'none', 'ospkg.local', { tool })];
    default:
      return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: op, sure: false })];
  }
}

function readNixEnv(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const { flags, pos } = words(argv, APT_VALUE);
  if (tool === 'nix-collect-garbage') return [fx('delete', flags.includes('-d') || flags.includes('--delete-old') ? 'gray' : 'none', flags.includes('-d') || flags.includes('--delete-old') ? 'ospkg.autoremove' : 'ospkg.local', { tool })];
  if (tool === 'nix-env') {
    if (flags.some((f) => /^(-e|--uninstall)$/.test(f))) return removal(tool, pos, false);
    if (flags.some((f) => /^(-i|--install|-iA|-u|--upgrade|--set|--rollback|-G|--switch-generation|--delete-generations)$/.test(f))) return [fx('system', 'gray', 'ospkg.install', { tool, target: pos[0] })];
    return [fx('read', 'none', 'ospkg.read', { tool })];
  }
  // nix, nix-shell, nix-build, nix-store
  const verb = pos[0] ?? '';
  if (tool === 'nix' && verb === 'profile' && ['install', 'add', 'remove', 'upgrade', 'rollback', 'wipe-history'].includes(pos[1] ?? '')) return [fx('system', 'gray', pos[1] === 'remove' ? 'ospkg.remove' : 'ospkg.install', { tool, target: pos[2] })];
  if (tool === 'nix' && (verb === 'store' || verb === 'collect-garbage') && (pos[1] === 'gc' || pos[1] === 'delete' || verb === 'collect-garbage')) return [fx('delete', 'gray', 'ospkg.autoremove', { tool })];
  if (tool === 'nix-store' && flags.some((f) => /^(--gc|--delete)$/.test(f))) return [fx('delete', 'gray', 'ospkg.autoremove', { tool })];
  if (tool === 'nix-shell' && flags.some((f) => f === '--run' || f === '--command')) return [fx('exec_opaque', 'gray', 'pkg.runner.shell', { tool, sure: false })];
  return [fx('run', 'none', 'dev.build.nix', { tool, target: verb || undefined })];
}

export const systemUpdateReader: CliReader = (argv) => readSystemUpdate(argv);
export const osPmReader: CliReader = (argv) => readGenericPm(argv);
export const dpkgReader: CliReader = (argv) => readDpkg(argv);
export const pacmanReader: CliReader = (argv) => readPacman(argv);
export const nixReader: CliReader = (argv) => readNixEnv(argv);
