/**
 * Guard engine: commands behind other commands.
 *
 * Two things live here. A table of wrappers: tools that start the command
 * given after them (`unshare rm -rf x`, `chroot /mnt rm -rf x`). And the list
 * of tools that are worth looking for behind a tool nobody knows: the guard
 * cannot list every wrapper, but `made-up-wrapper rm -rf ~` still shows what
 * it would run.
 *
 * Pure and synchronous. Never throws.
 */
import { readerFamily } from './registry';

interface Spec {
  /** The subcommand that starts a command (`perf stat`, `toolbox run`). */
  sub?: RegExp;
  /** Options that take the next word. */
  valued?: RegExp;
  /** Options that take the next two words. */
  two?: RegExp;
  /** Plain words between the options and the command (a folder, a user, a lock file). */
  skip?: number;
}

const PLAIN: Spec = {};
const ONE_WORD: Spec = { skip: 1 };

const WRAPS: Record<string, Spec> = {
  unshare: { valued: /^(-S|-G|-R|-w|--(setuid|setgid|root|wd|map-users?|map-groups?|setgroups|propagation|monotonic|boottime))$/ },
  nsenter: { valued: /^(-t|-S|-G|-W|--(target|setuid|setgid|wdns))$/ },
  chroot: { skip: 1, valued: /^(-u|-g|-G|--(userspec|groups))$/ },
  podman: { sub: /^unshare$/ },
  buildah: { sub: /^unshare$/ },
  firejail: PLAIN,
  bwrap: {
    two: /^--((ro-|dev-)?bind(-try)?|symlink|setenv|file|(ro-)?bind-data|chmod)$/,
    valued: /^--(proc|dev|tmpfs|dir|chdir|uid|gid|hostname|unsetenv|lock-file|sync-fd|remount-ro|mqueue|seccomp|add-seccomp-fd|exec-label|file-label|cap-add|cap-drop|perms|size|args|argv0|userns2?|pidns|info-fd|json-status-fd|block-fd|userns-block-fd|overlay-src)$/,
  },
  proot: { valued: /^(-[rbmwqkiRSv]|--(rootfs|bind|mount|pwd|cwd|qemu|kernel-release|change-id|verbose))$/ },
  schroot: { valued: /^(-c|-u|-d|--(chroot|user|directory))$/ },
  'systemd-nspawn': { valued: /^(-[DiMupE]|--(directory|image|machine|user|port|setenv|bind|bind-ro))$/ },
  'systemd-inhibit': PLAIN,
  chpst: { valued: /^-[uUbe/nlLmdopfcrt]$/ },
  softlimit: { valued: /^-[a-z]$/ },
  setuidgid: ONE_WORD,
  envuidgid: ONE_WORD,
  envdir: ONE_WORD,
  setlock: ONE_WORD,
  's6-setuidgid': ONE_WORD,
  's6-envuidgid': ONE_WORD,
  's6-envdir': ONE_WORD,
  's6-setlock': ONE_WORD,
  's6-softlimit': { valued: /^-[a-z]$/ },
  lockf: { skip: 1, valued: /^-t$/ },
  cpulimit: { valued: /^(-[lpePcms]|--(limit|pid|exe|path|cpu))$/ },
  cgexec: { valued: /^-g$/ },
  perf: { sub: /^(stat|record|trace|mem|sched|lock|kvm|c2c)$/, valued: /^(-[eoprCFIcDjxGtum]|--(event|output|pid|repeat|cpu|freq|interval-print|count|delay|field-separator|call-graph))$/ },
  valgrind: PLAIN,
  rlwrap: { valued: /^-[CDfHglmMOPqStWwzbk]$/ },
  direnv: { sub: /^exec$/, skip: 1 },
  distrobox: { sub: /^enter$/, skip: 1, valued: /^(-n|-a|--(name|additional-flags))$/ },
  'distrobox-enter': { skip: 1, valued: /^(-n|-a|--(name|additional-flags))$/ },
  toolbox: { sub: /^run$/, valued: /^(-c|-d|-r|--(container|distro|release|preserve-fds))$/ },
  proxychains: { valued: /^-f$/ },
  proxychains4: { valued: /^-f$/ },
  torsocks: { valued: /^(-[uPap]|--(user|pass|address|port))$/ },
  torify: PLAIN,
  tsocks: PLAIN,
  faketime: { skip: 1 },
  numactl: { valued: /^-[NmiCplP]$/ },
  prlimit: { valued: /^(-p|-o|--(pid|output))$/ },
  setarch: ONE_WORD,
  linux32: PLAIN,
  linux64: PLAIN,
  choom: { valued: /^(-n|-p|--(adjust|pid))$/ },
  setpriv: { valued: /^--(reuid|regid|groups|rgid|egid|ruid|euid|inh-caps|ambient-caps|bounding-set|securebits|pdeathsig|selinux-label|apparmor-profile)$/ },
  'dbus-run-session': { valued: /^--(config-file|dbus-daemon)$/ },
  'dbus-launch': PLAIN,
  sshpass: { valued: /^-[pfdP]$/ },
  tsp: { valued: /^-[LNDSp]$/ },
  dtach: { valued: /^-[nNcAaerz]$/ },
  rr: { sub: /^record$/, valued: /^-[no]$/ },
  heaptrack: { valued: /^-[op]$/ },
  uftrace: { sub: /^(record|live)$/, valued: /^-[dFNTAPDt]$/ },
  ccache: PLAIN,
  distcc: PLAIN,
  eatmydata: PLAIN,
  nocache: PLAIN,
  'run-one': PLAIN,
  'run-this-one': PLAIN,
  trickle: { valued: /^-[dustwlLnp]$/ },
  catatonit: PLAIN,
  kcov: { skip: 1 },
  honcho: { sub: /^run$/, valued: /^(-e|-d|-f|--(env|app-root|procfile))$/ },
  foreman: { sub: /^run$/, valued: /^(-e|-d|-f|--(env|root|procfile))$/ },
  dune: { sub: /^exec$/, valued: /^(--(root|profile|context))$/ },
  lerna: { sub: /^exec$/, valued: /^(--(scope|ignore|concurrency|since))$/ },
  nx: { sub: /^exec$/ },
  zellij: { sub: /^run$/, valued: /^(-[ncdxy]|--(name|cwd|direction|width|height))$/ },
};

/** Where the inner command of a wrapper starts, or 0 when this is not a wrapper with a command. */
export function innerAt(name: string, texts: string[]): number {
  if (!Object.prototype.hasOwnProperty.call(WRAPS, name)) return 0;
  const spec = WRAPS[name] ?? PLAIN;
  let k = 1;
  const options = (): void => {
    while (k < texts.length) {
      const t = texts[k] ?? '';
      if (t === '--' || !t.startsWith('-')) return;
      k += spec.two?.test(t) ? 3 : spec.valued?.test(t) ? 2 : 1;
    }
  };
  options();
  if (spec.sub) {
    if (!spec.sub.test(texts[k] ?? '')) return 0;
    k++;
    options();
  }
  for (let left = spec.skip ?? 0; left > 0 && texts[k] !== '--'; left--) k++;
  if (spec.skip) options();
  if (texts[k] === '--') k++;
  return k < texts.length ? k : 0;
}

/** Tools that do harm by themselves, or start something that can. */
const ACTORS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'srm', 'wipe', 'rimraf', 'del', 'rd', 'dd', 'wipefs', 'fdisk', 'sfdisk', 'sgdisk', 'parted', 'blkdiscard', 'cryptsetup', 'mkswap', 'truncate', 'find', 'mv', 'chmod', 'chown', 'chgrp', 'tee', 'cp',
  'git', 'gh', 'glab', 'docker', 'podman', 'nerdctl', 'systemctl', 'crontab', 'curl', 'wget', 'nc', 'ncat', 'socat', 'scp', 'rsync', 'sftp',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'eval', 'env', 'sudo', 'doas', 'su', 'xargs', 'nohup', 'setsid', 'timeout', 'ssh', 'busybox',
  'python', 'python2', 'python3', 'node', 'perl', 'ruby', 'php', 'powershell', 'pwsh', 'cmd', 'npx', 'npm', 'pnpm', 'yarn', 'bunx',
  'lvremove', 'vgremove', 'pvremove', 'zpool', 'zfs', 'userdel', 'iptables', 'nft', 'kill', 'pkill', 'killall',
]);

/**
 * The tool a script calls through a variable or a folder it fills in:
 * `$KUBECTL`, `${AWS_CLI}`, `"$BIN"/terraform`. A guess from the name, or null.
 */
export function toolInVariable(word: string): string | null {
  if (word.length > 200) return null;
  const t = word.replace(/["']/g, '');
  const after = /^\$.*\/([\w.-]+)$/.exec(t)?.[1];
  const inside = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(t)?.[1];
  const name = (after ?? inside ?? '').toLowerCase().replace(/^(my|the|local)_/, '').replace(/_(cmd|command|bin|binary|path|cli|exe|tool)$/, '');
  if (name === '' || name === 'cmd' || name === 'command' || name === 'shell' || name === 'env' || name === 'eval') return null;
  return isActor(name) ? name : null;
}

export function isActor(tool: string): boolean {
  if (tool.startsWith('$')) return toolInVariable(tool) !== null;
  if (ACTORS.has(tool) || /^mkfs(\.\w+)?$/.test(tool)) return true;
  if (Object.prototype.hasOwnProperty.call(WRAPS, tool)) return true;
  const family = readerFamily(tool);
  return family === 'data' || family === 'cloud';
}

/** Tools whose words are text or names to look at, never a command to start. */
const ONLY_TEXT = new Set([
  'echo', 'printf', 'print', 'say', 'espeak', 'cowsay', 'figlet', 'toilet', 'banner', 'notify-send', 'logger', 'wall', 'write', 'lolcat',
  'man', 'info', 'help', 'tldr', 'cheat', 'apropos', 'whatis', 'which', 'whereis', 'whence', 'where', 'type', 'hash', 'command', 'howdoi', 'explainshell', 'dpkg', 'rpm',
  'grep', 'egrep', 'fgrep', 'zgrep', 'rgrep', 'pgrep', 'rg', 'ripgrep', 'ag', 'ack', 'ugrep', 'sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'jq', 'yq', 'tr', 'cut', 'sort', 'uniq', 'diff', 'comm',
  'cat', 'bat', 'batcat', 'less', 'more', 'head', 'tail', 'ls', 'll', 'eza', 'exa', 'tree', 'stat', 'file', 'wc', 'du', 'df', 'locate', 'plocate', 'touch', 'mkdir', 'ln', 'md5sum', 'sha256sum',
  'test', '[', '[[', 'read', 'set', 'alias', 'unalias', 'export', 'declare', 'local', 'readonly', 'typeset', 'unset', 'let', 'expr', 'seq', 'true', 'false', ':', 'cd', 'pushd', 'basename', 'dirname', 'realpath', 'readlink',
  'git', 'gh', 'glab', 'hg', 'svn', 'shellcheck', 'shfmt', 'code', 'cursor', 'vim', 'vi', 'nvim', 'nano', 'emacs', 'claude', 'codex', 'gemini', 'llm', 'aider', 'opencode',
]);

export function onlyText(tool: string): boolean {
  return ONLY_TEXT.has(tool);
}

/** An option or subcommand after which a tool starts what it is given. */
export const STARTS_RE = /^(--|([a-z]+[_-]){0,3}(run|exec|execute|retry|ssh|eval|invoke|try|sudo)([_-](cmds?|commands?|it|or[_-]\w+|with[_-]\w+|on[_-]\w+|remote|as[_-]\w+|until\w*|step|quiet(ly)?|safe(ly)?))?|-c|-x|-e|-r|exec|run|x|shell|--(exec|execute|cmd|command|run|shell|cmd\.run)|-exec|cmd\.run|cmd\.shell)$/;
