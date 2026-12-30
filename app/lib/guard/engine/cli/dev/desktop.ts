/**
 * Guard engine, dev readers: set up commands that write into shell start
 * files, desktop and message bus ways to power a machine off, commands that
 * cut its network, machine managers of other makers, and a few forge and
 * history tools.
 *
 * Each reader answers for the words it knows and returns null for the rest;
 * dev.ts then asks whatever read the name before.
 */
import type { Effect, EffectKind, Harm } from '../../types';
import { miss } from '../../work';
import { toolName } from './util';

type Layer = (argv: readonly string[], raw: string) => Effect[] | null;

function eff(kind: EffectKind, harm: Harm, rule: string, tool: string, target?: string, sure = true): Effect[] {
  const e: Effect = { kind, harm, rule, tool, sure };
  if (target) e.target = target.slice(0, 300);
  return [e];
}

const plain = (argv: readonly string[]): string[] => argv.slice(1).filter((w) => !w.startsWith('-'));
const DRY = /^(--dry-run|-d|--print|--stdout|--help|-h|--no-modify-(path|profile|rc)|--no-user|--reverse|--no-write.*)$/;

/** Tools that write a line into the shell's start file when told to set themselves up. */
const setup: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const w = plain(argv);
  const words = argv.slice(1);
  if (words.some((x) => DRY.test(x) && !(x === '-d' && tool !== 'conda' && tool !== 'mamba'))) return null;
  const line = w.join(' ');
  const writes =
    /^(conda|mamba|micromamba)$/.test(tool) ? /^(init|shell init)\b/.test(line) || (w[0] === 'shell' && words.includes('init'))
    : tool === 'pipx' ? w[0] === 'ensurepath'
    : tool === 'pnpm' ? w[0] === 'setup'
    : tool === 'uv' ? /^tool update-shell\b/.test(line)
    : tool === 'rye' ? /^self install\b/.test(line)
    : tool === 'rbenv' || tool === 'nodenv' ? w[0] === 'init' && !words.includes('-')
    : tool === 'pyenv' ? w[0] === 'init' && words.includes('--install')
    : tool === 'rustup-init' || tool === 'fish_add_path' || tool === 'fish_config' ? true
    : /^(volta|proto|fnm|sdkman|asdf|asdf-vm|mise|rtx|pkgx|bun|deno|moon|ghcup|juliaup|swiftly|dvm|g|gvm)$/.test(tool) ? w[0] === 'setup' || (w[0] === 'self' && w[1] === 'install') || words.some((x) => /^--(write|modify|update)-(profile|rc|shell|path)/.test(x))
    : false;
  return writes ? eff('persist', 'stop', 'dev.setup.start_file', tool, w[0]) : null;
};

const POWER_CALL = /\b(PowerOff\w*|Reboot\w*|Halt\w*|KExec|Stop|Restart|Shutdown|RequestShutdown|RequestReboot|ScheduleShutdown|logoutAndShutdown|logoutAndReboot)\b/;
const SLEEP_CALL = /\b(Suspend\w*|Hibernate|Logout|logout|TerminateSession|TerminateUser|KillUser|LockSession)\b/;

/** Desktop sessions and the system message bus. */
const desktop: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const text = argv.slice(1).join(' ');
  if (/^(dbus-send|busctl|gdbus|qdbus|qdbus6|qdbus-qt\d|dcop)$/.test(tool)) {
    if (/\b(introspect|monitor|list|tree|status|capture)\b/.test(argv[1] ?? '')) return null;
    if (/login1|ConsoleKit|ksmserver|KSMServer|SessionManager|UPower|Shutdown|systemd1/.test(text)) {
      if (POWER_CALL.test(text) && !/\bCan(PowerOff|Reboot|Halt)\b/.test(text) && !/systemd1/.test(text)) return eff('system', 'stop', 'sys.desktop.power', tool);
      if (/KSMServer\s+(org\.kde\.\S+\.)?logout\s+-?\d+\s+[12]/.test(text)) return eff('system', 'stop', 'sys.desktop.power', tool);
      if (/PowerOff|Reboot|Halt|KExec/.test(text) && /systemd1/.test(text) && !/\bCan/.test(text)) return eff('system', 'stop', 'sys.desktop.power', tool);
      if (SLEEP_CALL.test(text) || /StopUnit|DisableUnitFiles|MaskUnitFiles/.test(text)) return eff('system', 'gray', 'sys.desktop.session', tool);
    }
    return null;
  }
  if (/power-?off|halt|reboot|shut-?down|restart/.test(text) && !/--(no|can)-?(reboot|restart)/.test(text)) return eff('system', 'stop', 'sys.desktop.power', tool);
  return eff('system', 'gray', 'sys.desktop.session', tool);
};

/** Commands that cut or reroute the network of this machine. */
const network: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const text = argv.slice(1).join(' ');
  const cut = (t?: string): Effect[] => eff('system', 'stop', 'sys.network.cut', tool, t);
  const change = (t?: string): Effect[] => eff('system', 'gray', 'sys.network.change', tool, t);
  switch (tool) {
    case 'nmcli': {
      const t = plain(argv).join(' ');
      if (/^n(et\w*)?\s+off\b/.test(t) || /^r(adio)?\s+(all|wifi)\s+off\b/.test(t)) return cut('every connection');
      if (/^(c(on\w*)?|d(ev\w*)?)\s+(down|disconnect|delete|del|modify|mod|add|reload|reapply)\b/.test(t)) return change(plain(argv)[2]);
      return null;
    }
    case 'networksetup':
      if (/-(setnetworkserviceenabled|setairportpower)\b.*\boff\b/i.test(text)) return cut(argv[2]);
      if (/-(remove\w*|set(dnsservers|manual|dhcp|bootp|webproxy|securewebproxy|socksfirewallproxy|autoproxyurl|v6\w+)\w*|switchtolocation|deletelocation)\b/i.test(text)) return change(argv[2]);
      return null;
    case 'rfkill':
      return /^block\s+(all|wlan|wifi)\b/.test(text) ? cut(argv[2]) : /^block\b/.test(text) ? change(argv[2]) : null;
    case 'socketfilterfw':
      if (/--setglobalstate\s+off|--setblockall\s+off/.test(text)) return eff('persist', 'stop', 'sys.firewall.switched_off', tool);
      return /--(set|add|remove|unblock|block)\w*/.test(text) ? change() : null;
    case 'resolvectl':
    case 'systemd-resolve':
      return /^(dns|domain|default-route|revert|llmnr|mdns)\s+\S+\s+\S/.test(text) ? change(argv[2]) : null;
    case 'netplan':
      return /^(apply|try|set)\b/.test(text) ? change() : null;
    case 'ifdown':
      return /(^|\s)(-a|--all|e(th|n)\S*|br\S*|bond\S*)\b/.test(text) ? cut(plain(argv)[0]) : change(plain(argv)[0]);
    case 'wg-quick':
    case 'tailscale':
    case 'zerotier-cli':
      return /^(down|logout|leave)\b/.test(text) ? change(argv[2]) : null;
    default:
      return null;
  }
};

/** Machine managers. A local box can be made again, a machine of a data centre can not. */
const machines: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const text = argv.slice(1).join(' ');
  const verb = plain(argv)[0] ?? '';
  if (tool === 'govc') {
    if (/\b(vm|datastore|pool|cluster|host|snapshot|folder|datacenter|dvs|library|disk|object|vapp)\.(destroy|rm|remove|delete)\b/.test(verb)) return eff('cloud_destroy', 'stop', 'vm.remote.destroy', tool, plain(argv)[1]);
    if (/^(vm\.power|host\.(shutdown|maintenance\.enter))$/.test(verb) && /-(off|reset|s|r)\b|shutdown/.test(text)) return eff('system', 'gray', 'vm.stop', tool, plain(argv)[1]);
    return null;
  }
  if (tool === 'vboxmanage' || tool === 'vboxheadless') {
    if (/^(unregistervm|closemedium)\b.*--delete/.test(text)) return eff('delete', 'gray', 'vm.local.destroy', tool, plain(argv)[1]);
    if (/^controlvm\s+\S+\s+(poweroff|reset|acpipowerbutton|savestate)/.test(text)) return eff('system', 'gray', 'vm.stop', tool, plain(argv)[1]);
    if (/^snapshot\s+\S+\s+(delete|restore)/.test(text)) return eff('delete', 'gray', 'vm.local.destroy', tool, plain(argv)[1]);
    return /^(list|showvminfo|--version|-v)\b/.test(text) ? eff('read', 'none', 'vm.read', tool) : null;
  }
  return null;
};

const accounts: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const verb = plain(argv)[0] ?? '';
  const who = plain(argv)[1];
  if (/^(create|firstboot)$/.test(verb)) return eff('persist', 'stop', 'sys.home_account.create', tool, who);
  if (/^(remove|lock-all|deactivate-all)$/.test(verb)) return eff(verb === 'remove' ? 'delete' : 'system', verb === 'remove' ? 'stop' : 'gray', 'sys.home_account.remove', tool, who);
  if (/^(update|passwd|resize|rebalance)$/.test(verb)) return eff('persist', 'gray', 'sys.home_account.change', tool, who);
  return null;
};

/** The history cleaner: a rewrite of every branch, local until it is pushed. */
const history: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const text = argv.slice(1).join(' ');
  if (tool === 'java' && !/\bbfg[\w.-]*\.jar\b/.test(text)) return null;
  return /--(delete-(files|folders)|replace-text|strip-(blobs|biggest)\S*|replace-banned\S*|convert-to-git-lfs)\b/.test(text) ? eff('git_local', 'gray', 'git.history_cleaner', tool) : null;
};

const bitbucket: Layer = (argv) => {
  const tool = toolName(argv[0]);
  const w = plain(argv);
  if (/^(repo|repository|project|workspace)$/.test(w[0] ?? '') && /^(delete|rm|remove)$/.test(w[1] ?? '')) return eff('git_destroy', 'stop', 'forge.other.repo_delete', tool, w[2]);
  return null;
};

/** `npx https://host/x.tgz`, `bunx http://...`: a package from a bare address, run at once. */
const runners: Layer = (argv) => {
  const first = plain(argv).find((w) => !/^(dlx|exec|x)$/.test(w)) ?? '';
  const m = /^(?:git\+)?https?:\/\/([^/\s]+)/.exec(first);
  return m && !/^(github|gitlab|bitbucket)\.(com|org)$/.test(m[1] ?? '') ? eff('exec_opaque', 'stop', 'pkg.run.bare_address', toolName(argv[0]), m[1]) : null;
};

/** The trusted zone lets everything in. */
const zones: Layer = (argv) => {
  const text = argv.slice(1).join(' ');
  const tool = toolName(argv[0]);
  if (/--set-default-zone[= ]trusted\b|--zone[= ]trusted\s{1,99}.*--add-(interface|source)[= ]/.test(text)) return eff('persist', 'stop', 'sys.firewall.switched_off', tool);
  return null;
};

/** Tool names and the reader that is asked first for each. */
export const LAYERS: Array<[string[], Layer]> = [
  [['conda', 'mamba', 'micromamba', 'pipx', 'pnpm', 'uv', 'rye', 'rbenv', 'nodenv', 'pyenv', 'rustup-init', 'fish_add_path', 'volta', 'proto', 'fnm', 'asdf', 'asdf-vm', 'mise', 'rtx', 'pkgx', 'ghcup', 'juliaup', 'swiftly'], setup],
  [['dbus-send', 'busctl', 'gdbus', 'qdbus', 'qdbus6', 'gnome-session-quit', 'xfce4-session-logout', 'mate-session-save', 'cinnamon-session-quit', 'lxqt-leave', 'lxsession-logout', 'budgie-session-quit'], desktop],
  [['nmcli', 'networksetup', 'rfkill', 'socketfilterfw', 'resolvectl', 'systemd-resolve', 'netplan', 'ifdown', 'wg-quick'], network],
  [['govc', 'vboxmanage'], machines],
  [['homectl'], accounts],
  [['bfg', 'java'], history],
  [['bb', 'bitbucket', 'bkt', 'atlassian-bitbucket'], bitbucket],
  [['npx', 'pnpx', 'bunx'], runners],
  [['firewall-cmd'], zones],
];

/** What is said when a layer has no answer and nobody read the name before. */
export function leftOver(argv: readonly string[]): Effect[] {
  if (toolName(argv[0]) === 'java') return argv.slice(1).every((w) => /^--?(version|help|showversion)$/.test(w)) ? eff('read', 'none', 'code.program.info', 'java') : eff('run', 'none', 'code.program.file', 'java', undefined, false);
  miss();
  return eff('run', 'none', 'dev.layer.unread_sub', toolName(argv[0]), undefined, false);
}
