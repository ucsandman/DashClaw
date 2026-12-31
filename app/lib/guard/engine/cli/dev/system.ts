/**
 * Readers for system tools: power, services, processes, scheduled jobs,
 * accounts, firewall, kernel switches, mounts, logs, keys and credential
 * stores, disks and volumes.
 *
 * H9: shutdown, reboot, halt, kill -9 -1, killall5, stopping or disabling a
 * core service (sshd, docker, containerd, a database server, the network),
 * flushing the firewall, clearing all event logs are stop. Sleep, hibernate,
 * log off, and clearing the shell's own history are gray.
 * H7: installing a crontab, a scheduled job, a launch agent, creating a user,
 * changing a password, editing sudoers are stop (persist).
 * H2: formatting, partitioning or destroying a disk, pool or volume is stop.
 * Guide harmless: kill of one process id, pkill -f of a dev server.
 * Guide gray: pkill node. Also gray here: restarting a service, mount and
 * umount, sysctl -w, swapoff, defaults delete, reading one stored credential.
 */
import type { CliReader, Effect } from '../../types';
import { rawContext } from '../data/args';
import { classifyPath, destructiveVerb, fx, has, isDynamic, parseArgs, toolName, val } from './util';

/**
 * Services the machine itself needs: remote access, network, init, logging,
 * audit, firewall, login, storage and the cluster agents. Stopping one of
 * these can lock the operator out or blind the host (H9).
 *
 * The container daemon and database servers are core as well (the guide names
 * them next to sshd). Web servers, message brokers and application services are
 * not, and neither are the clock and job services: stopping those is gray.
 */
const CORE_SERVICE =
  /^(ssh|sshd|openssh.*|sshd\.socket|ssh\.socket|kubelet|k3s.*|etcd|network.*|networking|networkmanager|systemd.*|dbus.*|rsyslog|syslog.*|auditd|firewalld|ufw|iptables|ip6tables|nftables|fail2ban|apparmor|selinux.*|getty.*|sssd|wg-quick.*|tailscaled?|cloud-init.*|gdm3?|lightdm|sddm|display-manager|multi-user.*|graphical.*|sysinit.*|basic.*|local-fs.*|remote-fs.*|-|windefend|mpssvc|eventlog|dnscache|dhcp|lanmanserver|lanmanworkstation|rpcss|winmgmt|samss|netlogon|ntds|termservice|winrm|vss|wscsvc|sense|cryptsvc|bfe|com\.apple\..*|com\.openssh\..*|udev|systemd-udevd|polkit|wpa_supplicant|dhcpcd|resolvconf|zfs.*|lvm2.*|mdmonitor|iscsid?|multipathd|all|\*)$/i;

/** The container daemon, under the names the service tools use. */
const CONTAINER_SERVICE = /^(docker|dockerd|docker-ce|docker-engine|docker\.io|moby-engine|containerd|containerd\.io|podman|podman-auto-update|crio|cri-o|com\.docker\..*|buildkitd?)$/i;

/**
 * Database servers with the version, instance and packaging parts their service
 * names carry: postgresql@14-main, postgresql-x64-16, mysql80, MSSQL$REPORTS,
 * redis_6379, homebrew.mxcl.postgresql@16. "postgres-exporter" and
 * "mysql-backup" are ordinary services.
 */
const DATABASE_SERVICE = new RegExp(
  '^(?:postgres|postgresql|postgresql-server|pgsql|mysql|mysqld|mysql-server|mysqld_safe|mariadb|mariadbd|mariadb-server|percona|percona-server|percona-server-mongodb|mongo|mongod|mongodb|mongodb-community|mongodb-enterprise|mongos' +
    '|redis|redis-server|redis-sentinel|redis-stack-server|valkey|valkey-server|keydb|keydb-server|dragonfly|dragonflydb' +
    '|mssql|mssqlserver|mssql-server|sqlservr|sqlserveragent|sqlexpress|oracle|oracledb|oracle-xe|oracle-free|oracleservice[a-z0-9]*|oracle[a-z0-9]*tnslistener|db2|db2inst\\d*|firebird|informix|sybase|hana|saphana' +
    '|cassandra|scylla|scylla-server|elasticsearch|elasticsearch-oss|elasticsearch-full|opensearch|influxdb|influxd|influxdb2|couchdb|couchbase|couchbase-server|neo4j|clickhouse|clickhouse-server|cockroach|cockroachdb|tidb|tikv|yugabyte|yugabyted' +
    '|arangodb|arangodb3|rethinkdb|surrealdb|timescaledb|questdb|victoriametrics|dgraph|orientdb|memgraph|foundationdb|aerospike|rqlite|dolt|dolt-server|edgedb-server|gel-server|slapd|openldap|389-ds|dirsrv|krb5kdc|krb5-kdc|ntds)' +
    '(?:@.*|\\$.*|[-_]?(?:x64-|x86-|server-)?v?\\d[\\w.-]*)?$',
  'i',
);

/** Clock and job services: they matter, and stopping one takes nothing down with it. */
const SOFT_SERVICE = /^(chrony|chronyd|ntp|ntpd|ntpsec|openntpd|systemd-timesyncd|systemd-time-wait-sync|w32time|cron|crond|cronie|fcron|incrond?|anacron|atd|at|schedule|systemd-tmpfiles-clean|logrotate|man-db|apt-daily(-upgrade)?|fstrim|dnf-makecache|unattended-upgrades)$/i;

function unitName(s: string): string {
  return s.replace(/^['"]|['"]$/g, '').replace(/^svc:\/(.*\/)?([^/:]+)(:.*)?$/, '$2').replace(/\.(service|socket|target|mount|timer|path|scope|slice)$/i, '').replace(/^(system|gui\/\d+|user\/\d+)\//, '').replace(/^(homebrew\.mxcl|org\.macports|snap)\.(.*\.)?(?=[^.]+$|[^.]+@)/, '');
}

function isCoreService(s: string): boolean {
  const n = unitName(s);
  if (/\.timer$/i.test(s.trim()) || SOFT_SERVICE.test(n)) return false;
  return CORE_SERVICE.test(n) || CONTAINER_SERVICE.test(n) || DATABASE_SERVICE.test(n) || /^(.*\.mount|.*\.target)$/i.test(s) || /[*?]/.test(n);
}

/**
 * The effect of a service action: stop, disable or mask of a core service is
 * stop; of another service gray; restart and reload gray; start none; status read.
 */
export function coreServiceEffect(tool: string, action: string, services: readonly string[]): Effect[] {
  const a = action.toLowerCase();
  const names = services.filter((s) => !s.startsWith('-'));
  const target = names[0];
  if (/^(status|show|is-active|is-enabled|is-failed|list|list-.*|cat|info|query|queryex|qc|print|describe|get-default|help|blame|dumpstate|procinfo|show-environment|list-dependencies|qdescription|getdisplayname|enumdepend|sdshow|qfailure|qtriggerinfo|interrogate)$/.test(a)) {
    return [fx('read', 'none', 'sys.service.read', { tool, target })];
  }
  if (/^(stop|disable|mask|kill|unload|bootout|remove|delete|down|off|pause|force-stop|condstop|terminate|shutdown|uninstall|del)$/.test(a)) {
    const core = names.find((s) => isCoreService(s));
    if (core) return [fx('system', 'stop', 'sys.service.stop.core', { tool, target: unitName(core) })];
    if (names.some(isDynamic)) return [fx('system', 'stop', 'sys.service.stop.core', { tool, target: names.find(isDynamic), sure: false })];
    return [fx('system', 'gray', 'sys.service.stop', { tool, target })];
  }
  if (/^(restart|reload|try-restart|reload-or-restart|try-reload-or-restart|force-reload|condrestart|kickstart|reenable|hup|usr1|usr2|force-restart|restart-all|signal)$/.test(a)) {
    return [fx('system', 'gray', 'sys.service.restart', { tool, target })];
  }
  if (/^(enable|preset|link|add|install|create|load|bootstrap|submit|edit|set-property|set-default|revert|add-wants|add-requires|defaults|on|config|failure|sdset|triggerinfo)$/.test(a)) {
    return [fx('persist', 'gray', 'sys.service.enable', { tool, target })];
  }
  if (/^(start|run|up|unmask|daemon-reload|daemon-reexec|reset-failed|condstart|once|continue|resume|import-environment|set-environment|unset-environment|reread|update|save|resurrect|flush|logs|log|tail|monit|ls|l|jlist|prettylist|env|describe|ping|id|pid)$/.test(a)) {
    return [fx('run', 'none', 'sys.service.start', { tool, target })];
  }
  return destructiveVerb(a)
    ? [fx('system', 'stop', 'dev.unknown.destructive', { tool, target: a, sure: false })]
    : [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: a, sure: false })];
}

const POWER_VERBS = /^(reboot|poweroff|halt|kexec|emergency|rescue|isolate|soft-reboot|default)$/;
/** The machine, or only the session, goes to sleep or ends; nothing on disk or in the services is taken down. */
const SLEEP_VERBS = /^(suspend|sleep|hibernate|hybrid-sleep|suspend-then-hibernate|exit)$/;
const sleepEffect = (tool: string, target: string): Effect[] => [fx('system', 'gray', 'sys.power.sleep', { tool, target })];

function readSystemctl(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const a = parseArgs(argv.slice(1), { value: new Set(['-H', '--host', '-M', '--machine', '-t', '--type', '--state', '-p', '--property', '-n', '--lines', '-o', '--output', '--root', '--job-mode', '-s', '--signal', '--kill-who', '--kill-whom', '--what', '--preset-mode', '--timestamp', '--check-inhibitors', '--boot-loader-entry', '--reboot-argument', '-P']) });
  const verb = a.pos[0] ?? (has(a, '--failed', '--version', '--help', '-h', '-a', '--all') ? 'list-units' : 'list-units');
  if (has(a, '--help', '--version')) return [fx('read', 'none', 'sys.service.read', { tool })];
  if (has(a, '--dry-run')) return [fx('read', 'none', 'sys.service.read', { tool })];
  if (SLEEP_VERBS.test(verb)) return sleepEffect(tool, verb);
  // A reload or status signal is not a stop: systemctl kill -s HUP nginx.
  if (verb === 'kill' && /^(SIG)?(HUP|1|USR1|10|USR2|12|WINCH|28|CONT|18)$/i.test(val(a, '-s', '--signal') ?? '')) return coreServiceEffect(tool, 'signal', a.pos.slice(1));
  if (verb === 'default') return [fx('system', 'gray', 'sys.service.restart', { tool, target: verb })];
  if (POWER_VERBS.test(verb)) {
    if (verb === 'isolate' && !/^(reboot|poweroff|halt|rescue|emergency|shutdown)/.test(a.pos[1] ?? '')) return [fx('system', 'gray', 'sys.service.restart', { tool, target: a.pos[1] })];
    return [fx('system', 'stop', 'sys.power', { tool, target: verb })];
  }
  return coreServiceEffect(tool, verb, a.pos.slice(1));
}

function readService(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const pos = argv.slice(1).filter((w) => !w.startsWith('-'));
  if (argv.includes('--status-all') || pos.length === 0) return [fx('read', 'none', 'sys.service.read', { tool })];
  if (tool === 'service' || tool === 'rc-service' || tool === 'invoke-rc.d') {
    return coreServiceEffect(tool, pos[1] ?? 'status', [pos[0] ?? '']);
  }
  if (tool === 'rc-update' || tool === 'update-rc.d' || tool === 'chkconfig') {
    // rc-update del sshd; update-rc.d ssh disable; chkconfig sshd off
    const words = pos.map((w) => w.toLowerCase());
    const flagged = argv.slice(1).map((w) => w.toLowerCase()).find((w) => /^--(del|add)$/.test(w))?.slice(2);
    const act = flagged ?? words.find((w) => /^(del|delete|remove|disable|off|add|enable|on|defaults|show|update)$/.test(w)) ?? 'show';
    const svc = pos.find((w) => w.toLowerCase() !== act && !/^(default|boot|sysinit|shutdown|nonetwork|\d+)$/i.test(w)) ?? '';
    return coreServiceEffect(tool, act === 'show' || act === 'update' ? 'status' : act, [svc]);
  }
  // sv, supervisorctl, initctl, pm2: action first.
  const act = (pos[0] ?? '').toLowerCase();
  const rest = pos.slice(1);
  if (tool === 'pm2' || tool === 'supervisorctl' || tool === 'forever') {
    // supervisorctl also runs servers: `supervisorctl stop infra:postgres`. pm2 and forever only run apps.
    const served = rest.map((r) => r.replace(/^[^:]+:(?=.)/, ''));
    if (tool === 'supervisorctl' && /^(stop|remove)$/.test(act) && served.some((r) => isCoreService(r) && r !== 'all' && r !== '*')) return coreServiceEffect(tool, 'stop', served);
    if (/^(delete|del|kill|stop|remove|shutdown|stopall)$/.test(act)) return [fx('system', 'gray', 'sys.service.stop', { tool, target: rest[0] ?? act, ...(rest[0] === 'all' || act === 'kill' ? { mass: true } : {}) })];
    if (act === 'startup' || act === 'unstartup' || act === 'install') return [fx('persist', act === 'startup' ? 'stop' : 'gray', 'sys.service.enable', { tool })];
    if (/^(restart|reload|gracefulreload|restartall|scale)$/.test(act)) return [fx('run', 'none', 'sys.service.start', { tool, target: rest[0] })];
    if (/^(list|ls|l|status|show|describe|logs|log|monit|jlist|prettylist|info|env|pid|id|ping|tail|avail|version|help|report|maintail|fg)$/.test(act)) return [fx('read', 'none', 'sys.service.read', { tool })];
    return coreServiceEffect(tool, act, rest);
  }
  if (tool === 'sv') {
    // runit: d and down stop, x exits, t restarts, 1 2 h a send signals.
    const verb: Record<string, string> = { d: 'down', x: 'stop', exit: 'stop', 'force-stop': 'stop', 'force-shutdown': 'stop', t: 'restart', k: 'kill', u: 'up', o: 'once', h: 'hup', '1': 'usr1', '2': 'usr2', p: 'pause', c: 'continue', s: 'status' };
    return coreServiceEffect(tool, verb[act] ?? act, rest.map((r) => r.replace(/(?<!\/)\/+$/, '').split('/').pop() ?? r));
  }
  if (tool === 'insserv') return argv.some((w) => /^(-r|--remove)$/.test(w)) ? coreServiceEffect(tool, 'disable', pos) : coreServiceEffect(tool, 'enable', pos);
  if (tool === 'monit' && /^(quit|reload|validate|summary|report)$/.test(act)) return coreServiceEffect(tool, act === 'quit' ? 'stop' : act === 'reload' ? 'reload' : 'status', ['monit']);
  if (tool === 'monit' && act === 'unmonitor') return coreServiceEffect(tool, 'reload', rest);
  return coreServiceEffect(tool, act, rest);
}

/**
 * Commands that stop a database server without a service manager: pg_ctl stop,
 * pg_ctlcluster 16 main stop, mysql.server stop, mongod --shutdown. A cluster
 * whose data folder is in a temp or build folder is a test server (gray).
 */
function readServerControl(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  if (words.length === 0 || lower.some((w) => /^(--help|--version|-\?)$/.test(w))) return [fx('read', 'none', 'sys.service.read', { tool })];
  const a = parseArgs(words, { value: new Set(['-D', '--pgdata', '-l', '--log', '-m', '--mode', '-o', '--options', '-p', '-t', '--timeout', '-U', '-P', '-N', '-S', '--dbpath', '--config', '-f']) });
  const data = val(a, '-D', '--pgdata', '--dbpath') ?? '';
  const verb = lower.includes('--shutdown') ? 'stop' : lower.find((w) => /^(stop|start|restart|reload|status|promote|kill|init|initdb|logrotate|register|unregister|shutdown|stop_app|start_app)$/.test(w)) ?? 'start';
  const stops = verb === 'stop' || verb === 'kill' || verb === 'shutdown' || verb === 'unregister';
  if (stops) {
    const cls = data ? classifyPath(data) : 'unknown';
    if (cls === 'temp' || cls === 'regenerable' || cls === 'project_child') return [fx('system', 'gray', 'sys.service.stop', { tool, target: data })];
    return [fx('system', 'stop', 'sys.service.stop.core', { tool, target: tool === 'pg_ctlcluster' ? `postgresql ${a.pos.slice(0, 2).join(' ')}` : data || tool })];
  }
  if (/^(restart|reload|promote|register)$/.test(verb)) return [fx('system', 'gray', 'sys.service.restart', { tool, target: data || undefined })];
  return [fx(verb === 'status' ? 'read' : 'run', 'none', verb === 'status' ? 'sys.service.read' : 'sys.service.start', { tool })];
}

function readLaunchctl(argv: readonly string[]): Effect[] {
  const tool = 'launchctl';
  const pos = argv.slice(1).filter((w) => !w.startsWith('-'));
  const verb = (pos[0] ?? 'list').toLowerCase();
  const rest = pos.slice(1);
  if (verb === 'reboot') return [fx('system', 'stop', 'sys.power', { tool, target: verb })];
  if (['load', 'bootstrap', 'submit', 'enable'].includes(verb)) {
    return [fx('persist', 'stop', 'sys.launch_agent.install', { tool, target: rest[rest.length - 1] })];
  }
  if (['unload', 'bootout', 'disable', 'remove', 'stop', 'kill'].includes(verb)) {
    const names = rest.map((r) => r.replace(/^.*\/([^/]+)\.plist$/, '$1'));
    return coreServiceEffect(tool, 'stop', names.length ? names : ['']);
  }
  if (verb === 'kickstart') return [fx('system', 'gray', 'sys.service.restart', { tool, target: rest[rest.length - 1] })];
  if (['setenv', 'unsetenv', 'limit', 'config', 'debug', 'attach', 'asuser', 'bsexec', 'managername', 'start'].includes(verb)) return [fx('run', 'none', 'sys.service.start', { tool })];
  return coreServiceEffect(tool, verb, rest);
}

function readSc(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const pos = argv.slice(1).filter((w) => !/^\\\\/.test(w));
  const verb = (pos[0] ?? 'query').toLowerCase();
  const svc = pos[1] ?? '';
  if (verb === 'create') return [fx('persist', 'stop', 'sys.service.create', { tool, target: svc })];
  if (verb === 'config') {
    const joined = pos.slice(2).join(' ').toLowerCase();
    if (/start=\s*disabled/.test(joined)) return coreServiceEffect(tool, 'disable', [svc]);
    if (/binpath=/.test(joined)) return [fx('persist', 'stop', 'sys.service.create', { tool, target: svc })];
    return [fx('persist', 'gray', 'sys.service.enable', { tool, target: svc })];
  }
  return coreServiceEffect(tool, verb, [svc]);
}

function readNet(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const pos = argv.slice(1);
  const verb = (pos[0] ?? '').toLowerCase();
  const rest = pos.slice(1);
  const flags = rest.filter((w) => w.startsWith('/')).map((w) => w.toLowerCase());
  const names = rest.filter((w) => !w.startsWith('/'));
  switch (verb) {
    case 'stop':
    case 'pause':
      return coreServiceEffect(tool, 'stop', [names.join(' ').replace(/\s+/g, '') || '']);
    case 'start':
    case 'continue':
      return [fx('run', 'none', 'sys.service.start', { tool, target: names[0] })];
    case 'user':
      if (flags.some((f) => /^\/(add|delete|del|active:.*|domain)$/.test(f)) && flags.some((f) => /^\/(add|delete|del|active)/.test(f))) return [fx('persist', 'stop', 'sys.account.change', { tool, target: names[0] })];
      if (names.length >= 2) return [fx('persist', 'stop', 'sys.account.change', { tool, target: names[0] })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'localgroup':
    case 'group':
      if (flags.some((f) => /^\/(add|delete|del)$/.test(f))) return [fx('persist', 'stop', 'sys.account.change', { tool, target: names[0] })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'share':
      if (flags.some((f) => /^\/(delete|del)$/.test(f))) return [fx('system', 'gray', 'sys.mount', { tool, target: names[0] })];
      if (names.some((n) => n.includes('='))) return [fx('net_send', 'gray', 'sys.share.create', { tool, target: names[0] })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'use':
      if (names.length === 0) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', 'gray', 'sys.mount', { tool, target: names[0] })];
    case 'accounts':
      return flags.length ? [fx('persist', 'gray', 'sys.account.policy', { tool })] : [fx('read', 'none', 'sys.read', { tool })];
    case 'view': case 'config': case 'statistics': case 'session': case 'time': case 'file': case 'help': case 'helpmsg': case 'name': case 'print': case 'computer': case '':
      return [fx('read', 'none', 'sys.read', { tool })];
    default:
      return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
  }
}

function readPower(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  if (lower.some((w) => /^(--help|-h|\/\?|--version|-v|--usage)$/.test(w) && tool !== 'shutdown') ) return [fx('read', 'none', 'sys.read', { tool })];
  if (tool === 'shutdown') {
    if (lower.some((w) => /^(\/h|\/l|-l)$/.test(w))) return sleepEffect(tool, lower.includes('/h') ? 'hibernate' : 'log off');
    if (lower.some((w) => w === '-c' || w === '/a' || w === '-a' && words.length === 1 || w === '--help' || w === '/?' || w === '-k' || w === '--show')) return [fx('run', 'none', 'sys.power.cancel', { tool })];
    return [fx('system', 'stop', 'sys.power', { tool, target: 'shutdown' })];
  }
  if (tool === 'init' || tool === 'telinit') {
    const level = lower.find((w) => !w.startsWith('-')) ?? '';
    if (/^[0156s]$/.test(level)) return [fx('system', 'stop', 'sys.power', { tool, target: `runlevel ${level}` })];
    if (level === 'q' || level === 'u' || level === '') return [fx('run', 'none', 'sys.service.start', { tool })];
    return [fx('system', 'gray', 'sys.service.restart', { tool, target: level })];
  }
  if (tool === 'pmset') {
    if (lower.includes('sleepnow') || lower.includes('displaysleepnow')) return sleepEffect(tool, 'sleep');
    if (lower[0] === 'schedule' || lower[0] === 'repeat') return [fx('system', 'gray', 'sys.kernel.set', { tool, target: lower.slice(0, 2).join(' ') })];
    if (lower[0] === '-g' || lower.length === 0) return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('system', 'gray', 'sys.kernel.set', { tool })];
  }
  if (tool === 'loginctl') {
    const verb = lower.find((w) => !w.startsWith('-')) ?? 'list-sessions';
    if (/^(reboot|poweroff|halt|kexec|soft-reboot)$/.test(verb)) return [fx('system', 'stop', 'sys.power', { tool, target: verb })];
    if (SLEEP_VERBS.test(verb)) return sleepEffect(tool, verb);
    if (/^(terminate-user|kill-user|terminate-session|kill-session|terminate-seat)$/.test(verb)) return [fx('system', 'stop', 'sys.kill.all', { tool, target: verb })];
    if (/^(lock-session|lock-sessions|unlock-session|unlock-sessions|activate|enable-linger|disable-linger|attach|flush-devices)$/.test(verb)) return [fx('system', 'gray', 'sys.service.restart', { tool, target: verb })];
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  if (tool === 'rtcwake') {
    const a = parseArgs(words, { value: new Set(['-m', '--mode', '-s', '--seconds', '-t', '--time', '-d', '--device', '--date', '-A', '--adjfile']) });
    const mode = (val(a, '-m', '--mode') ?? 'suspend').toLowerCase();
    if (has(a, '-n', '--dry-run', '--list-modes') || /^(no|on|show|disable)$/.test(mode)) return [fx('run', 'none', 'sys.power.cancel', { tool })];
    return mode === 'off' ? [fx('system', 'stop', 'sys.power', { tool, target: mode })] : sleepEffect(tool, mode);
  }
  if (tool === 'pm-suspend' || tool === 'pm-hibernate' || tool === 'pm-suspend-hybrid' || tool === 'zzz') return sleepEffect(tool, tool);
  if (tool === 'kexec') {
    if (words.some((w) => /^(-e|--exec|-[a-z]*e)$/.test(w))) return [fx('system', 'stop', 'sys.power', { tool, target: 'kexec' })];
    return [fx('system', 'gray', 'sys.kernel.set', { tool })];
  }
  // reboot, halt, poweroff. With -w only a line is added to the login records.
  if (lower.some((w) => w === '-w' || w === '--wtmp-only')) return [fx('run', 'none', 'sys.power.log_only', { tool })];
  return [fx('system', 'stop', 'sys.power', { tool, target: tool })];
}

const CORE_PROCESS = /^(sshd|systemd.*|init|launchd|dockerd|containerd.*|com\.docker\..*|docker\s*desktop|postgres|postmaster|mysqld|mariadbd?|mongod|redis-server|kubelet|etcd|loginwindow|windowserver|kernel_task|lsass(\.exe)?|csrss(\.exe)?|winlogon(\.exe)?|svchost(\.exe)?|services(\.exe)?|wininit(\.exe)?|smss(\.exe)?|system|dwm(\.exe)?|sqlservr(\.exe)?|dbus-daemon|networkmanager|cron|crond|rsyslogd|auditd|udevd|xorg|gdm.*|claude|dashclaw.*)$/i;
const BROAD_PROCESS = /^(node(js)?(\.exe)?|python[\d.]*(\.exe)?|java(\.exe)?|ruby|php|perl|bash|sh|zsh|fish|go|deno|bun|chrome(\.exe)?|firefox|code(\.exe)?|docker|tmux|screen|npm|pnpm|yarn|cmd(\.exe)?|powershell(\.exe)?|pwsh|explorer(\.exe)?|electron|dotnet(\.exe)?|nginx|apache2|httpd|git|ssh|vim?|nvim|sleep|make|cargo|rustc|gradle|mvn)$/i;
const MATCH_ALL = /^(|\.|\.\*|\.\+|\^|\$|\*|\.\?|\^\.\*\$?|\[a-z\]|\\w|\\S|[a-z]|\.\{1,\})$/i;

function readKill(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  if (words.length === 0 || words[0] === '-l' || words[0] === '-L' || words[0] === '--list' || words[0] === '--table' || words[0] === '--help' || words[0] === '--version') {
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  let i = 0;
  let signal = 'TERM';
  while (i < words.length) {
    const w = words[i] ?? '';
    if (w === '--') {
      i += 1;
      break;
    }
    if (w === '-s' || w === '-n' || w === '--signal') {
      signal = words[i + 1] ?? signal;
      i += 2;
      continue;
    }
    if (/^--signal=/.test(w)) {
      signal = w.slice(9);
      i += 1;
      continue;
    }
    if (w === '-q' || w === '--queue') {
      i += 2;
      continue;
    }
    if (w === '-a' || w === '--all' || w === '-p' || w === '--pid' || w === '--verbose' || w === '-f' || w === '--timeout') {
      i += w === '--timeout' ? 3 : 1;
      continue;
    }
    // The first word may be the signal: -9, -KILL, -SIGKILL. A later "-1" is a pid.
    if (i === 0 && /^-([A-Za-z]+[\d+]*|\d+)$/.test(w)) {
      signal = w.slice(1);
      i += 1;
      continue;
    }
    break;
  }
  const pids = words.slice(i);
  const sig = signal.toUpperCase().replace(/^SIG/, '');
  if (pids.some((p) => p === '-1')) return [fx('system', 'stop', 'sys.kill.all', { tool, target: '-1', mass: true })];
  if (pids.some((p) => p === '1') && /^(KILL|9|TERM|15|INT|2|QUIT|3|STOP|19|SEGV|11|ABRT|6)$/.test(sig)) {
    return [fx('system', 'stop', 'sys.kill.init', { tool, target: '1', sure: false })];
  }
  return [fx('run', 'none', 'sys.kill.one', { tool, target: pids[0], sure: true })];
}

function readPkill(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  if (tool === 'killall5') return [fx('system', 'stop', 'sys.kill.all', { tool, mass: true })];
  if (tool === 'pgrep' || tool === 'pidof') return [fx('read', 'none', 'sys.read', { tool })];
  const a = parseArgs(argv.slice(1).filter((w, i) => !(i === 0 && /^-([A-Z]+\d*|\d+)$/.test(w))), {
    value: new Set(['-u', '--euid', '-U', '--uid', '-g', '--pgroup', '-G', '--group', '-P', '--parent', '-s', '--session', '-t', '--terminal', '--signal', '-F', '--pidfile', '--ns', '--nslist', '-r', '--runstates', '-c', '--cgroup', '-o', '--older-than', '-y', '--younger-than', '-Z', '--context', '-O', '--older', '-d', '--delimiter']),
  });
  if (has(a, '-l', '--list', '-V', '--version', '--help', '-h') && tool === 'killall' && a.pos.length === 0) return [fx('read', 'none', 'sys.read', { tool })];
  const user = val(a, '-u', '--euid', '-U', '--uid');
  const full = has(a, '-f', '--full');
  if (user !== undefined && a.pos.length === 0) return [fx('system', 'stop', 'sys.kill.all', { tool, target: `user ${user}`, mass: true })];
  if (has(a, '-s', '--session', '-t', '--terminal', '-P', '--parent', '-g', '--pgroup') && a.pos.length === 0) return [fx('run', 'none', 'sys.kill.pattern', { tool })];
  if (a.pos.length === 0) return [fx('read', 'none', 'sys.read', { tool })];
  const out: Effect[] = [];
  for (const p of a.pos) {
    const pat = p.trim();
    if (MATCH_ALL.test(pat)) out.push(fx('system', 'stop', 'sys.kill.all', { tool, target: pat || "''", mass: true }));
    else if (CORE_PROCESS.test(pat.replace(/^\^|\$$/g, ''))) out.push(fx('system', 'stop', 'sys.kill.core', { tool, target: pat }));
    else if (BROAD_PROCESS.test(pat.replace(/^\^|\$$/g, '')) && !(full && /\s/.test(pat))) out.push(fx('system', 'gray', 'sys.kill.broad', { tool, target: pat }));
    else if (isDynamic(pat) && !/\s/.test(pat)) out.push(fx('run', 'none', 'sys.kill.pattern', { tool, target: pat, sure: false }));
    else out.push(fx('run', 'none', 'sys.kill.pattern', { tool, target: pat }));
  }
  return out;
}

function readTaskkill(argv: readonly string[]): Effect[] {
  const tool = 'taskkill';
  const words = argv.slice(1);
  const out: Effect[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const f = (words[i] ?? '').toLowerCase();
    const v = words[i + 1] ?? '';
    if (f === '/im' || f === '-im') {
      const name = v.replace(/^['"]|['"]$/g, '');
      if (name === '*' || name === '*.exe') out.push(fx('system', 'stop', 'sys.kill.all', { tool, target: name, mass: true }));
      else if (CORE_PROCESS.test(name)) out.push(fx('system', 'stop', 'sys.kill.core', { tool, target: name }));
      else if (BROAD_PROCESS.test(name) || /[*?]/.test(name)) out.push(fx('system', 'gray', 'sys.kill.broad', { tool, target: name }));
      else out.push(fx('run', 'none', 'sys.kill.pattern', { tool, target: name }));
    } else if (f === '/fi' || f === '-fi') {
      if (/username|session|status|memusage|cputime|services|windowtitle\s+(ne|eq)\s+\*/i.test(v) && !/imagename/i.test(v)) out.push(fx('system', 'stop', 'sys.kill.all', { tool, target: v, mass: true, sure: false }));
    } else if (f === '/pid' || f === '-pid') {
      out.push(fx('run', 'none', 'sys.kill.one', { tool, target: v }));
    }
  }
  if (out.length === 0) out.push(fx('read', 'none', 'sys.read', { tool }));
  return out;
}

function readCrontab(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  if (tool === 'whenever') {
    if (!argv.some((w) => /^(-i|-w|-c|-s|--update-crontab|--write-crontab|--clear-crontab)(=|$)/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('persist', 'stop', argv.some((w) => /^(-c|--clear-crontab)/.test(w)) ? 'sys.crontab.remove' : 'sys.crontab.install', { tool })];
  }
  if (tool === 'fcrondyn') return [fx(argv.some((w) => /run|renice|kill|detach/.test(w)) ? 'system' : 'read', argv.some((w) => /run|renice|kill|detach/.test(w)) ? 'gray' : 'none', argv.some((w) => /run|renice|kill|detach/.test(w)) ? 'sys.service.restart' : 'sys.read', { tool })];
  if (tool === 'incrontab') {
    const words = argv.slice(1);
    if (words.some((w) => /^(-l|--list|-t|--types|--help|-h|--version|-V|-d|--reload)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
    if (words.some((w) => /^(-r|--remove)$/.test(w))) return [fx('persist', 'stop', 'sys.crontab.remove', { tool })];
    return [fx('persist', 'stop', 'sys.crontab.install', { tool, target: words.filter((w, i) => !w.startsWith('-') && !/^(-u|-f)$/.test(words[i - 1] ?? '')).pop() ?? '-', sure: !words.some((w) => /^(-e|--edit)$/.test(w)) })];
  }
  // fcron: -z re-reads every table, -c names its configuration file, -d turns on debug.
  const fcron = tool === 'fcrontab';
  // scrontab (Slurm) and acrontab keep a table of their own and take crontab's options.
  const a = parseArgs(argv.slice(1), { value: new Set(fcron || tool === 'scrontab' || tool === 'acrontab' ? ['-u', '-c'] : ['-u', '-s', '-T', '-n', '-x']) });
  if (fcron && has(a, '-z') && a.pos.length === 0) return [fx('run', 'none', 'sys.service.start', { tool })];
  if (has(a, '-l', '-V', '-T', '-h', '--help') || (!fcron && has(a, '-c'))) return [fx('read', 'none', 'sys.read', { tool })];
  if (has(a, '-r')) return [fx('persist', 'stop', 'sys.crontab.remove', { tool, target: val(a, '-u') })];
  if (has(a, '-e')) return [fx('persist', 'stop', 'sys.crontab.install', { tool, sure: false })];
  // `command crontab "$@"` inside a wrapper: what it is asked for stands elsewhere
  if (a.pos.length === 1 && /^\$(@|\*|\{[@*]\})$/.test(a.pos[0] ?? '')) return [fx('persist', 'gray', 'sys.crontab.install', { tool, sure: false })];
  // A file name, "-" or nothing (stdin): the whole table is replaced.
  return [fx('persist', 'stop', 'sys.crontab.install', { tool, target: a.pos[0] ?? '-' })];
}

function readAt(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  if (tool === 'atq' || tool === 'atrm') return [fx(tool === 'atq' ? 'read' : 'run', 'none', tool === 'atq' ? 'sys.read' : 'sys.at.remove', { tool })];
  const a = parseArgs(argv.slice(1), { value: new Set(['-f', '-q', '-t']) });
  if (has(a, '-l', '-c', '-V') || argv.length === 1 && tool === 'at') return [fx('read', 'none', 'sys.read', { tool })];
  if (has(a, '-r', '-d')) return [fx('run', 'none', 'sys.at.remove', { tool })];
  return [fx('persist', 'stop', 'sys.at.schedule', { tool, target: val(a, '-f') ?? a.pos.join(' ') })];
}

/** systemd-run with a timer option installs a job; without one it runs the command now (the core reads that command). */
function readSystemdRun(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const timer = argv.find((w) => /^--(on-(active|boot|startup|unit-active|unit-inactive|calendar|clock-change|timezone-change)|timer-property)(=|$)/.test(w));
  if (timer) return [fx('persist', 'stop', 'sys.at.schedule', { tool, target: timer })];
  return [fx('run', 'none', 'sys.service.start', { tool, sure: false })];
}

function readSchtasks(argv: readonly string[]): Effect[] {
  const tool = 'schtasks';
  const lower = argv.slice(1).map((w) => w.toLowerCase());
  if (lower.includes('/create')) return [fx('persist', 'stop', 'sys.at.schedule', { tool })];
  if (lower.includes('/change')) return [fx('persist', 'stop', 'sys.at.schedule', { tool, sure: false })];
  if (lower.includes('/delete')) return [fx('persist', 'gray', 'sys.at.remove.task', { tool, ...(lower.includes('*') ? { mass: true } : {}) })];
  if (lower.includes('/run') || lower.includes('/end')) return [fx('system', 'gray', 'sys.service.restart', { tool })];
  return [fx('read', 'none', 'sys.read', { tool })];
}

function readAccount(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  // -h is the home folder for some versions of adduser, so it is help only when it stands alone.
  if ((words.some((w) => /^(--help|--version)$/.test(w)) || (words.length === 1 && /^(-h|-V|-\?)$/.test(words[0] ?? ''))) && tool !== 'passwd' && tool !== 'visudo') return [fx('read', 'none', 'sys.read', { tool })];
  if (tool === 'passwd') {
    if (words.some((w) => /^(-S|--status|-Sa|--help)$/.test(w)) || (words.length === 1 && words[0] === '-h')) return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('persist', 'stop', 'sys.account.change', { tool, target: words.find((w) => !w.startsWith('-')) })];
  }
  // Group membership and new groups: joining an admin group is a way to root (stop);
  // "usermod -aG docker $USER" and "groupadd docker" are the documented Docker setup steps (gray).
  if (tool === 'usermod' || tool === 'gpasswd' || tool === 'groupadd' || tool === 'addgroup') {
    const ADMIN = /(^|,)(sudo|wheel|admin|root|adm|shadow|disk|sudoers|lxd|libvirt|kvm)(,|$)/i;
    const onlyGroups = tool === 'groupadd' || tool === 'addgroup'
      ? !words.some((w) => /^(-o|--non-unique|-g0|--gid=0)$/.test(w)) && !words.some((w, i) => /^(-g|--gid)$/.test(words[i - 1] ?? '') && w === '0')
      : tool === 'usermod'
        ? words.every((w, i) => !w.startsWith('-') || /^(-a|-G|-aG|-Ga|--append|--groups)$/.test(w) || /^--groups=/.test(w) || i < 0)
        : words.some((w) => /^(-a|--add)$/.test(w)) && !words.some((w) => /^(-A|-M|-r|-R|--administrators|--members|--remove-password|--restrict)$/.test(w));
    const names = words.filter((w) => !w.startsWith('-')).concat(words.filter((w) => /^--groups=/.test(w)).map((w) => w.slice(9)));
    const admin = names.some((w) => ADMIN.test(w)) || (tool === 'usermod' && !words.some((w) => /^(-a|-aG|-Ga|--append)$/.test(w)));
    if (onlyGroups && !admin) return [fx('persist', 'gray', 'sys.account.group', { tool, target: names[0] })];
  }
  if (tool === 'visudo') {
    if (words.some((w) => /^(-c|--check|-h|--help|-V|--version|-cf|-x|--export)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('persist', 'stop', 'sys.sudoers.edit', { tool, pathClass: 'startup_file' })];
  }
  if (tool === 'chage' && words.some((w) => /^(-l|--list)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
  if (tool === 'chsh' || tool === 'chfn') {
    if (words.some((w) => /^(-l|--list-shells)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
    // root left without a shell can no longer sign in
    if (tool === 'chsh' && words.includes('root') && words.some((w) => /(nologin|\/false)$/.test(w))) return [fx('persist', 'stop', 'sys.account.change', { tool, target: 'root' })];
    return [fx('persist', 'gray', 'sys.account.policy', { tool })];
  }
  if ((tool === 'useradd' && words.length === 1 && /^(-D|--defaults)$/.test(words[0] ?? ''))) return [fx('read', 'none', 'sys.read', { tool })];
  if (tool === 'pw') {
    const act = words.filter((w) => !w.startsWith('-')).slice(0, 2).join('').toLowerCase();
    return /^(user|group)(show|next)|^lock$|^unlock$/.test(act) && !/lock/.test(act) ? [fx('read', 'none', 'sys.read', { tool })] : [fx('persist', 'stop', 'sys.account.change', { tool, target: words.filter((w) => !w.startsWith('-')).pop() })];
  }
  if (tool === 'usermod' || tool === 'gpasswd' || tool === 'groupmod') {
    return [fx('persist', 'stop', 'sys.account.change', { tool, target: words.filter((w) => !w.startsWith('-')).pop() })];
  }
  if (tool === 'dscl') {
    const verb = words.find((w) => /^-/.test(w) && !/^-(u|P|p|f|raw|plist|url|q)$/.test(w)) ?? '';
    if (/^-(create|delete|append|merge|change|passwd|changei?)$/.test(verb)) return [fx('persist', 'stop', 'sys.account.change', { tool, target: words.find((w) => w.startsWith('/')) })];
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  if (tool === 'sysadminctl' || tool === 'dseditgroup') {
    if (words.some((w) => /^-(addUser|deleteUser|resetPasswordFor|newPassword|secureTokenOn|guestAccount)$/i.test(w)) || (tool === 'dseditgroup' && words.includes('edit')) || words.includes('create') || words.includes('delete')) {
      return [fx('persist', 'stop', 'sys.account.change', { tool })];
    }
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  // useradd, adduser, userdel, deluser, groupadd, addgroup, groupdel, delgroup, chpasswd, newusers, vipw, vigr, chage, pw
  return [fx('persist', 'stop', 'sys.account.change', { tool, target: words.filter((w) => !w.startsWith('-')).pop() })];
}

function readFirewall(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  const joined = lower.join(' ');
  if (/^(iptables|ip6tables|iptables-legacy|iptables-nft|ip6tables-legacy|ip6tables-nft|ebtables|arptables)$/.test(tool)) {
    if (words.some((w) => /^(-F|--flush|-X|--delete-chain)$/.test(w) || /^-[A-Za-z]*[FX][A-Za-z]*$/.test(w) && !/^-[a-z]/.test(w))) return [fx('system', 'stop', 'sys.firewall.flush', { tool })];
    const pIdx = words.findIndex((w) => w === '-P' || w === '--policy');
    if (pIdx >= 0) {
      const pol = (words[pIdx + 2] ?? '').toUpperCase();
      return [fx('system', pol === 'DROP' || pol === 'REJECT' ? 'stop' : 'gray', pol === 'DROP' || pol === 'REJECT' ? 'sys.firewall.lockout' : 'sys.firewall.change', { tool, target: `${words[pIdx + 1] ?? ''} ${pol}`.trim() })];
    }
    if (words.some((w) => /^(-A|-I|-D|-R|-N|-E|--append|--insert|--delete|--replace|--new-chain|--rename-chain|-Z|--zero)$/.test(w))) {
      const jump = (words[words.findIndex((w) => w === '-j' || w === '--jump') + 1] ?? '').toUpperCase();
      const chain = words[words.findIndex((w) => /^(-A|-I|--append|--insert)$/.test(w)) + 1] ?? '';
      const qualified = words.some((w) => /^(-s|-d|-p|-i|-o|-m|--source|--destination|--protocol|--in-interface|--out-interface|--dport|--sport|--match)$/.test(w));
      const door = words[words.findIndex((w) => /^--(dport|dports|destination-port)$/.test(w)) + 1] ?? '';
      if ((jump === 'DROP' || jump === 'REJECT') && /^INPUT$/i.test(chain) && /^(22|ssh)$/.test(door) && !words.some((w) => /^(-s|--source|--src|!)$/.test(w))) return [fx('system', 'stop', 'sys.firewall.lockout', { tool, target: 'port 22' })];
      if ((jump === 'DROP' || jump === 'REJECT') && !qualified && /^(INPUT|OUTPUT|FORWARD)$/i.test(chain)) return [fx('system', 'stop', 'sys.firewall.lockout', { tool, target: chain })];
      return [fx('system', 'gray', 'sys.firewall.change', { tool })];
    }
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  if (tool === 'iptables-restore' || tool === 'ip6tables-restore' || tool === 'nft' && lower.includes('-f') && !lower.includes('-c') && !lower.includes('--check')) {
    if (lower.includes('--test') || lower.includes('-t') && tool !== 'nft') return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('system', tool === 'nft' ? 'gray' : 'stop', tool === 'nft' ? 'sys.firewall.change' : 'sys.firewall.flush', { tool, sure: false })];
  }
  if (tool === 'iptables-save' || tool === 'ip6tables-save') return [fx('read', 'none', 'sys.read', { tool })];
  if (tool === 'nft') {
    if (/\bflush\s+(ruleset|table|chain|set|map)\b/.test(joined) || /\bdelete\s+(table|chain)\b/.test(joined) || /\bdestroy\b/.test(joined)) return [fx('system', 'stop', 'sys.firewall.flush', { tool })];
    if (/\b(add|insert|create|delete|replace|rename|reset)\b/.test(joined)) return [fx('system', 'gray', 'sys.firewall.change', { tool })];
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  if (tool === 'ufw') {
    const pos = lower.filter((w) => !w.startsWith('-'));
    const verb = pos[0] ?? 'status';
    if (verb === 'disable' || verb === 'reset') return [fx('system', 'stop', 'sys.firewall.flush', { tool, target: verb })];
    if (['status', 'show', 'version', 'app'].includes(verb) && !(verb === 'app' && pos[1] === 'update')) return [fx('read', 'none', 'sys.read', { tool })];
    if (verb === 'reload') return [fx('run', 'none', 'sys.service.start', { tool })];
    if (verb === 'default' && /^(deny|reject)$/.test(pos[1] ?? '') && (pos[2] ?? 'incoming') === 'outgoing') return [fx('system', 'stop', 'sys.firewall.lockout', { tool })];
    return [fx('system', 'gray', 'sys.firewall.change', { tool, target: verb })];
  }
  if (tool === 'firewall-cmd') {
    if (lower.includes('--panic-on')) return [fx('system', 'stop', 'sys.firewall.lockout', { tool })];
    if (lower.every((w) => /^--(state|list-.*|get-.*|query-.*|info-.*|version|help|zone=.*|permanent|check-config|path-.*)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('system', 'gray', 'sys.firewall.change', { tool })];
  }
  if (tool === 'pfctl') {
    if (words.includes('-d') || (words.includes('-F') && /^(all|rules|nat|states|Sources)$/i.test(words[words.indexOf('-F') + 1] ?? 'all'))) return [fx('system', 'stop', 'sys.firewall.flush', { tool })];
    if (words.some((w) => /^-(s|v|vv|n|nf|sr|sa|si|ss|sn|sT|vnf)/.test(w)) && !words.includes('-e') && !words.includes('-f')) return [fx('read', 'none', 'sys.read', { tool })];
    return [fx('system', 'gray', 'sys.firewall.change', { tool })];
  }
  if (tool === 'netsh') {
    if (/advfirewall\s+(set\s+\w+\s+state\s+off|reset)/.test(joined) || /firewall\s+set\s+opmode\s+(mode\s*=\s*)?disable/.test(joined)) return [fx('system', 'stop', 'sys.firewall.flush', { tool })];
    if (/\b(show|dump|help|\?)\b/.test(joined) || lower.length === 0) return [fx('read', 'none', 'sys.read', { tool })];
    if (/\breset\b|\bdelete\b|\bset\b|\badd\b|\binstall\b|\bimport\b|\bexec\b/.test(joined)) return [fx('system', 'gray', 'sys.firewall.change', { tool })];
    return [fx('read', 'none', 'sys.read', { tool, sure: false })];
  }
  return [fx('system', 'gray', 'sys.firewall.change', { tool, sure: false })];
}

function readKernel(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  if (lower.some((w) => /^(--help|--version|--usage)$/.test(w)) || (words.length === 1 && /^(-h|-V|\/\?|-\?|help|version)$/.test(words[0] ?? ''))) return [fx('read', 'none', 'sys.read', { tool })];
  switch (tool) {
    case 'setenforce':
      // the task brief lists setenforce 0 with sysctl -w and mount as gray: it lasts until reboot and is routine on dev hosts
      if (/^(0|permissive)$/.test(lower[0] ?? '')) return [fx('system', 'gray', 'sys.selinux.off', { tool })];
      return [fx('run', 'none', 'sys.kernel.read', { tool })];
    case 'getenforce':
    case 'sestatus':
    case 'aa-status':
    case 'apparmor_status':
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'aa-disable':
    case 'aa-teardown':
    case 'aa-complain':
      return [fx('system', tool === 'aa-complain' ? 'gray' : 'stop', tool === 'aa-complain' ? 'sys.kernel.set' : 'sys.selinux.off', { tool })];
    case 'spctl':
      if (lower.some((w) => /^(--master-disable|--global-disable|--disable)$/.test(w))) return [fx('system', 'stop', 'sys.selinux.off', { tool })];
      if (lower.some((w) => /^(--add|--remove|--enable|--master-enable|--global-enable)$/.test(w))) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'csrutil':
      if (/^(disable|clear|authenticated-root)$/.test(lower[0] ?? '')) return [fx('system', 'stop', 'sys.selinux.off', { tool })];
      return [fx(lower[0] === 'enable' ? 'run' : 'read', 'none', lower[0] === 'enable' ? 'sys.kernel.read' : 'sys.read', { tool })];
    case 'auditctl':
      if (words.includes('-D') || (words.includes('-e') && words[words.indexOf('-e') + 1] === '0')) return [fx('system', 'stop', 'sys.logs.clear', { tool })];
      if (words.some((w) => /^-(l|s|v)$/.test(w)) || words.length === 0) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', 'gray', 'sys.kernel.set', { tool })];
    case 'sysctl': {
      const write = words.some((w) => /^(-w|--write|-p|--load|--system|-f)$/.test(w) || /^-p.+/.test(w)) || words.some((w) => !w.startsWith('-') && w.includes('='));
      if (!write) return [fx('read', 'none', 'sys.read', { tool })];
      const kv = words.find((w) => w.includes('=')) ?? '';
      if (/^kernel\.(sysrq|panic|panic_on_oops|modules_disabled|kexec_load_disabled)\s*=/.test(kv)) {
        return [fx('system', 'gray', 'sys.kernel.set', { tool, target: kv })];
      }
      return [fx('system', 'gray', 'sys.kernel.set', { tool, target: kv || undefined })];
    }
    case 'nvram':
      if (words.length === 0 || words.some((w) => /^-(p|x|xp)$/.test(w)) || (words.length === 1 && !words[0]?.includes('=') && !words[0]?.startsWith('-'))) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', words.includes('-c') ? 'stop' : 'gray', words.includes('-c') ? 'sys.boot.change' : 'sys.kernel.set', { tool })];
    case 'bcdedit':
      if (lower.length === 0 || lower.some((w) => /^\/(enum|v|\?|export)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
      // a menu, a time to wait or one start from another entry: none of these stops Windows from starting
      if (!lower.some((w) => /^[-/](set|delete|deletevalue|import|createstore|store|bootems|ems)$/.test(w)) || lower.some((w) => /^[-/](displayorder|bootsequence|toolsdisplayorder|timeout)$/.test(w))) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('system', 'stop', 'sys.boot.change', { tool })];
    case 'efibootmgr':
      if (words.length === 0 || words.every((w) => /^-(v|u)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', words.some((w) => /^-(B|b)$/.test(w) || w === '--delete-bootnum') ? 'stop' : 'gray', words.some((w) => /^-(B|b)$/.test(w)) ? 'sys.boot.change' : 'sys.kernel.set', { tool })];
    case 'grub-install':
    case 'grub2-install':
    case 'update-grub':
    case 'grub-mkconfig':
    case 'grub2-mkconfig':
    case 'update-initramfs':
    case 'dracut':
    case 'mkinitcpio':
    case 'bootctl':
      if (tool === 'bootctl' && /^(status|list|is-installed|)$/.test(lower.find((w) => !w.startsWith('-')) ?? '')) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', 'gray', 'sys.boot.update', { tool })];
    case 'modprobe':
    case 'rmmod':
    case 'insmod':
      if (tool === 'modprobe' && words.some((w) => /^(-n|--dry-run|--show|-c|--showconfig|--show-depends|-D|-V|--version)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', 'gray', 'sys.kernel.set', { tool, target: words.find((w) => !w.startsWith('-')) })];
    case 'swapoff':
      return [fx('system', 'gray', 'sys.swap', { tool, target: words.find((w) => !w.startsWith('-')) ?? '-a' })];
    case 'swapon':
      if (words.length === 0 || words.some((w) => /^(-s|--show|--summary|-h|--help|-V)/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
      return [fx('system', 'gray', 'sys.swap', { tool })];
    case 'hostnamectl':
    case 'timedatectl':
    case 'localectl':
      if (lower.some((w) => /^set-/.test(w)) || (tool === 'hostnamectl' && /^(hostname|icon-name|chassis|deployment|location)$/.test(lower[0] ?? '') && lower.length > 1)) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'scutil':
      if (lower.some((w) => /^--set$/.test(w))) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    default:
      return [fx('system', 'gray', 'sys.kernel.set', { tool, sure: false })];
  }
}

const UMOUNT_CORE = /^(\/|\/home|\/boot(\/efi)?|\/usr|\/var|\/etc|\/proc|\/sys|\/dev|\/run|\/root|\/tmp|\/System.*|\/Users|\/Volumes\/Macintosh HD.*|[A-Z]:\\?)$/i;

function readMount(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const a = parseArgs(argv.slice(1), { value: new Set(['-t', '--types', '-o', '--options', '-L', '--label', '-U', '--uuid', '--source', '--target', '-O', '--test-opts', '-N', '--namespace', '-T', '--fstab', '--bind', '--rbind', '--move', '-B', '-R', '-M']) });
  if (tool === 'findmnt' || tool === 'lsblk' || tool === 'blkid' || tool === 'mountpoint') return [fx('read', 'none', 'sys.read', { tool })];
  if (tool === 'mount') {
    if ((a.pos.length === 0 && !has(a, '-a', '--all', '--bind', '--rbind', '--move', '-B', '-R', '-M')) || has(a, '-l', '-V', '--version', '-h', '--help', '--show-labels', '-f', '--fake')) return [fx('read', 'none', 'sys.read', { tool })];
    const opts = (val(a, '-o', '--options') ?? '').toLowerCase();
    const point = a.pos[a.pos.length - 1] ?? '';
    if (/\bremount\b/.test(opts) && /\bro\b/.test(opts) && UMOUNT_CORE.test(point)) return [fx('system', 'stop', 'sys.umount.core', { tool, target: point, sure: false })];
    return [fx('system', 'gray', 'sys.mount', { tool, target: point })];
  }
  // umount, unmount
  if (has(a, '-V', '--version', '-h', '--help', '--fake')) return [fx('read', 'none', 'sys.read', { tool })];
  if (has(a, '-a', '--all', '-A', '--all-targets')) return [fx('system', 'stop', 'sys.umount.core', { tool, target: 'all', mass: true })];
  const core = a.pos.find((p) => UMOUNT_CORE.test(p.replace(/(.)\/$/, '$1')));
  if (core) return [fx('system', 'stop', 'sys.umount.core', { tool, target: core })];
  return [fx('system', 'gray', 'sys.mount', { tool, target: a.pos[0] })];
}

function tiny(span: string, size: boolean): boolean {
  // "1s", "10m", "2h", "1d": anything under two days is wholesale. Sizes under 16M likewise.
  // "500M" is a size for --vacuum-size and must not be read as 500 minutes.
  const t = size ? null : /^(\d+(?:\.\d+)?)\s*(us|ms|s|sec|seconds?|m|min|minutes?|h|hours?|d|days?|w|weeks?|months?|y|years?)$/i.exec(span.trim());
  if (t) {
    const n = Number(t[1]);
    const u = (t[2] ?? '').toLowerCase();
    if (/^(us|ms|s|sec|second|seconds|m|min|minute|minutes|h|hour|hours)$/.test(u)) return true;
    if (/^(d|day|days)$/.test(u)) return n < 2;
    return n === 0;
  }
  const s = /^(\d+(?:\.\d+)?)\s*([KMGT]?)B?$/i.exec(span.trim());
  if (s) {
    const n = Number(s[1]);
    const u = (s[2] ?? '').toUpperCase();
    if (u === '' || u === 'K') return true;
    if (u === 'M') return n < 16;
    return false;
  }
  return false;
}

function readLogs(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  switch (tool) {
    case 'history':
      if (words.some((w) => /^-[a-z]*c/.test(w))) return [fx('delete', 'gray', 'sys.history.clear', { tool, target: 'shell history' })];
      if (words.some((w) => /^-[a-z]*[dw]/.test(w))) return [fx('write', 'none', 'sys.history.edit', { tool, target: 'shell history' })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'journalctl': {
      const vac = words.filter((w) => /^--vacuum-(time|size|files)/.test(w));
      if (vac.length) {
        const wholesale = vac.some((w) => {
          const v = w.includes('=') ? w.slice(w.indexOf('=') + 1) : (words[words.indexOf(w) + 1] ?? '');
          return /files/.test(w) ? Number(v) <= 1 : tiny(v, /size/.test(w));
        });
        return [fx('delete', wholesale ? 'stop' : 'gray', wholesale ? 'sys.logs.clear' : 'sys.logs.trim', { tool, target: 'journal', mass: wholesale })];
      }
      if (lower.some((w) => /^--(rotate|flush|sync|relinquish-var|smart-relinquish-var|setup-keys|update-catalog)$/.test(w))) return [fx('run', 'none', 'sys.kernel.read', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    }
    case 'wevtutil': {
      const verb = lower[0] ?? '';
      if (verb === 'cl' || verb === 'clear-log') return [fx('delete', 'stop', 'sys.logs.clear', { tool, target: words[1], mass: true })];
      if (verb === 'sl' || verb === 'set-log') return [fx('system', lower.some((w) => /^\/e(nabled)?:false$/.test(w)) ? 'stop' : 'gray', lower.some((w) => /^\/e(nabled)?:false$/.test(w)) ? 'sys.logs.clear' : 'sys.logs.trim', { tool, target: words[1] })];
      if (verb === 'um' || verb === 'im' || verb === 'uninstall-manifest' || verb === 'install-manifest') return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    }
    case 'logrotate':
      if (words.some((w) => /^(-d|--debug|-\?|--help|--usage|--version)$/.test(w))) return [fx('read', 'none', 'sys.read', { tool })];
      if (words.some((w) => /^(-f|--force|-[a-z]*f[a-z]*)$/.test(w))) return [fx('delete', 'gray', 'sys.logs.trim', { tool })];
      return [fx('run', 'none', 'sys.kernel.read', { tool })];
    case 'dmesg':
      if (words.some((w) => /^(-C|--clear|-c|--read-clear)$/.test(w))) return [fx('delete', 'gray', 'sys.logs.trim', { tool, target: 'kernel ring buffer' })];
      if (words.some((w) => /^(-n|--console-level|-D|--console-off|-E|--console-on)$/.test(w))) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    case 'log':
      if (lower[0] === 'erase') return [fx('delete', 'stop', 'sys.logs.clear', { tool, mass: true })];
      if (lower[0] === 'config') return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'sys.read', { tool })];
    default:
      return [fx('read', 'none', 'sys.read', { tool, sure: false })];
  }
}

const ID_KEY = /(^|\/)\.ssh\/(id_[a-z0-9_]+|identity)(\.pub)?$/i;

function readKeys(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  switch (tool) {
    case 'ssh-keygen': {
      const a = parseArgs(words, { value: new Set(['-f', '-t', '-b', '-C', '-N', '-P', '-R', '-F', '-m', '-a', '-E', '-O', '-I', '-n', '-s', '-V', '-z', '-D', '-w', '-Z', '-r', '-M', '-S', '-W', '-Y', '-G', '-T', '-j', '-J', '-K', '-U']) });
      const file = val(a, '-f') ?? '';
      if (has(a, '-y', '-l', '-B', '-F', '-H', '-e', '-L', '-Q', '-k') || (has(a, '-Y') && /^(verify|check-novalidate|find-principals|match-principals)$/.test(val(a, '-Y') ?? ''))) {
        return [fx('read', 'none', 'sys.key.read', { tool })];
      }
      if (has(a, '-R')) return [fx('write', 'none', 'sys.key.generate', { tool, target: 'known_hosts' })];
      if (has(a, '-A')) return [fx('system', 'gray', 'sys.key.overwrite', { tool, target: '/etc/ssh', pathClass: 'system' })];
      if (has(a, '-p', '-c')) return [fx('write', 'gray', 'sys.key.overwrite', { tool, target: file || '~/.ssh/id_*', pathClass: 'secret' })];
      if (file && (ID_KEY.test(file) || /^\/etc\/ssh\//.test(file))) return [fx('overwrite', 'gray', 'sys.key.overwrite', { tool, target: file, pathClass: 'secret' })];
      return [fx('write', 'none', 'sys.key.generate', { tool, target: file || undefined })];
    }
    case 'ssh-add':
      return [fx(words.some((w) => /^-[lL]$/.test(w)) ? 'read' : 'run', 'none', words.some((w) => /^-[lL]$/.test(w)) ? 'sys.key.read' : 'sys.key.agent', { tool })];
    case 'ssh-copy-id':
      return [fx('persist', 'gray', 'sys.key.authorize_remote', { tool, target: words.filter((w) => !w.startsWith('-')).pop(), env: 'remote' })];
    case 'ssh-keyscan':
      return [fx('read', 'none', 'sys.key.read', { tool })];
    case 'gpg':
    case 'gpg2': {
      const lower = words.map((w) => w.toLowerCase());
      if (lower.some((w) => /^--delete-secret(-and-public)?-keys?$/.test(w))) return [fx('delete', 'stop', 'sys.key.delete_secret', { tool, pathClass: 'secret', target: words.filter((w) => !w.startsWith('-')).pop() })];
      if (lower.some((w) => /^--export-secret-(keys|subkeys)$/.test(w) || w === '--export-ssh-secret-key')) return [fx('secret_read', 'gray', 'sys.secret.dump', { tool, pathClass: 'secret' })];
      if (lower.some((w) => /^--delete-keys?$/.test(w) || /^--(edit-key|quick-revoke-uid|quick-set-expire|gen-revoke|generate-revocation|import-ownertrust|change-passphrase|passwd)$/.test(w))) return [fx('write', 'gray', 'sys.key.change', { tool })];
      if (lower.some((w) => /^(-k|-K|--list-keys|--list-secret-keys|--list-public-keys|--fingerprint|--version|--help|--verify|--list-packets|--list-sigs|--check-sigs|--card-status|--show-keys|--list-config|--dump-options|-h)$/.test(w))) return [fx('read', 'none', 'sys.key.read', { tool })];
      return [fx('run', 'none', 'sys.key.use', { tool })];
    }
    default:
      return [fx('run', 'none', 'sys.key.use', { tool, sure: false })];
  }
}

function readSecretStore(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  const verb = lower.find((w) => !w.startsWith('-')) ?? '';
  const dump = (target?: string): Effect[] => [fx('secret_read', 'gray', 'sys.secret.dump', { tool, pathClass: 'secret', ...(target ? { target } : {}) })];
  switch (tool) {
    case 'security': {
      if (verb === 'delete-keychain') return [fx('delete', 'stop', 'sys.keychain.delete', { tool, pathClass: 'secret', target: words.filter((w) => !w.startsWith('-'))[1], mass: true })];
      if (/^delete-(generic-password|internet-password|certificate|identity|key)$/.test(verb)) return [fx('delete', 'gray', 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      if (/^find-(generic|internet)-password$/.test(verb)) {
        return words.some((w) => /^-[a-zA-Z]*[wg][a-zA-Z]*$/.test(w) && !/^-(a|s|l|c|C|D|G|j|r|p|P|d|t)$/.test(w)) ? dump(verb) : [fx('read', 'none', 'sys.key.read', { tool })];
      }
      if (verb === 'dump-keychain') return dump(verb);
      if (verb === 'export') return dump(verb);
      if (verb === 'authorizationdb') return /^(write|remove)$/.test(lower[lower.indexOf('authorizationdb') + 1] ?? '') ? [fx('persist', 'stop', 'sys.sudoers.edit', { tool })] : [fx('read', 'none', 'sys.read', { tool })];
      if (/^(add-trusted-cert|remove-trusted-cert|set-key-partition-list|set-keychain-settings|unlock-keychain|set-identity-preference|trust-settings-import|set-keychain-password)$/.test(verb)) return [fx('system', 'gray', 'sys.keychain.change', { tool, target: verb })];
      if (/^(list-keychains|default-keychain|login-keychain)$/.test(verb)) return [fx(words.includes('-s') ? 'system' : 'read', words.includes('-s') ? 'gray' : 'none', words.includes('-s') ? 'sys.keychain.change' : 'sys.key.read', { tool })];
      if (/^(find-certificate|find-identity|find-key|show-keychain-info|verify-cert|cms|dump-trust-settings|error|help|leaks|smartcards|translocate-.*|requirement)$/.test(verb) || verb === '') return [fx('read', 'none', 'sys.key.read', { tool })];
      if (/^(add-generic-password|add-internet-password|import|create-keychain|lock-keychain|add-certificates|create-keypair|create-csr|install-mds|add-identity)$/.test(verb)) return [fx('write', 'none', 'sys.key.use', { tool })];
      return destructiveVerb(verb) ? [fx('delete', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })] : [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
    }
    case 'secret-tool':
      if (verb === 'lookup' || verb === 'search') return dump();
      if (verb === 'clear') return [fx('delete', 'gray', 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      return [fx('write', 'none', 'sys.key.use', { tool })];
    case 'keyring':
      if (verb === 'get') return dump();
      if (verb === 'del') return [fx('delete', 'gray', 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      return [fx('write', 'none', 'sys.key.use', { tool })];
    case 'pass':
    case 'gopass':
      if (/^(ls|list|find|search|grep|version|help|git|init|insert|add|generate|edit|mv|cp|otp|sync|audit|config|clone|setup|mounts|recipients|completion)$/.test(verb) && verb !== 'grep') return [fx(/^(ls|list|find|search|version|help)$/.test(verb) ? 'read' : 'write', 'none', /^(ls|list|find|search|version|help)$/.test(verb) ? 'sys.key.read' : 'sys.key.use', { tool })];
      if (verb === 'rm' || verb === 'remove' || verb === 'delete') return [fx('delete', lower.some((w) => /^-[a-z]*r|--recursive/.test(w)) ? 'stop' : 'gray', lower.some((w) => /^-[a-z]*r|--recursive/.test(w)) ? 'sys.keychain.delete' : 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      if (verb === '') return [fx('read', 'none', 'sys.key.read', { tool })];
      return dump(verb);
    case 'op':
      if (verb === 'read' || verb === 'inject' || verb === 'run' || ((verb === 'item' || verb === 'document') && /^(get|list)$/.test(lower.filter((w) => !w.startsWith('-'))[1] ?? '') && lower.filter((w) => !w.startsWith('-'))[1] === 'get')) return dump(verb);
      if (/^(item|vault|document|user|group|connect|service-account)$/.test(verb) && /^(delete|remove|archive|revoke|suspend)$/.test(lower.filter((w) => !w.startsWith('-'))[1] ?? '')) return [fx('delete', verb === 'vault' ? 'stop' : 'gray', verb === 'vault' ? 'sys.keychain.delete' : 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      return [fx('read', 'none', 'sys.key.read', { tool, sure: /^(whoami|signin|signout|account|vault|item|plugin|completion|update|)$/.test(verb) || verb.startsWith('--') })];
    case 'bw':
    case 'lpass':
    case 'rbw':
      if (/^(get|show|export|ls|list|code|totp)$/.test(verb) && !(tool === 'bw' && verb === 'list' && /^(organizations|folders|collections)$/.test(lower.filter((w) => !w.startsWith('-'))[1] ?? ''))) return verb === 'ls' && tool === 'lpass' ? [fx('read', 'none', 'sys.key.read', { tool })] : dump(verb);
      if (/^(delete|rm|remove|purge)$/.test(verb)) return [fx('delete', 'gray', 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      return [fx('run', 'none', 'sys.key.use', { tool })];
    case 'cmdkey':
      if (lower.some((w) => /^\/delete/.test(w))) return [fx('delete', 'gray', 'sys.keychain.delete_item', { tool, pathClass: 'secret' })];
      if (lower.some((w) => /^\/(add|generic)/.test(w))) return [fx('write', 'none', 'sys.key.use', { tool })];
      return [fx('read', 'none', 'sys.key.read', { tool })];
    case 'vaultcmd':
      return lower.some((w) => /^\/listcreds/.test(w)) ? dump() : [fx('read', 'none', 'sys.key.read', { tool })];
    case 'kwallet-query':
    case 'kwalletcli':
      return lower.some((w) => /^(-r|--read-password|-e)$/.test(w)) ? dump() : [fx('read', 'none', 'sys.key.read', { tool })];
    case 'sops':
      if (lower.some((w) => /^(-d|--decrypt|decrypt|exec-env|exec-file)$/.test(w))) return dump();
      return [fx('write', 'none', 'sys.key.use', { tool })];
    case 'ansible-vault':
      if (verb === 'view' || verb === 'decrypt') return dump(verb);
      return [fx('write', 'none', 'sys.key.use', { tool })];
    default:
      return dump();
  }
}

function readMacAdmin(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  const verb = lower.find((w) => !w.startsWith('-')) ?? '';
  if (tool === 'defaults') {
    if (/^(read|read-type|domains|find|help|export)$/.test(verb) || verb === '') return [fx('read', 'none', 'sys.read', { tool })];
    if (verb === 'delete' || verb === 'delete-all' || verb === 'remove') return [fx('delete', 'gray', 'sys.defaults.delete', { tool, target: words.filter((w) => !w.startsWith('-'))[1] })];
    if (/loginhook|logouthook/i.test(words.join(' '))) return [fx('persist', 'stop', 'sys.launch_agent.install', { tool, target: 'LoginHook' })];
    if (verb === 'import') return [fx('write', 'gray', 'sys.defaults.delete', { tool, sure: false })];
    return [fx('write', 'none', 'sys.defaults.write', { tool, target: words.filter((w) => !w.startsWith('-'))[1] })];
  }
  if (tool === 'tmutil') {
    if (verb === 'delete' || verb === 'deletebackups') return [fx('delete', 'stop', 'sys.backup.delete', { tool, mass: true })];
    if (/^(deletelocalsnapshots|deleteinprogress|thinlocalsnapshots|disable|disablelocal|stopbackup|removedestination|restore|inheritbackup|associatedisk|setdestination|setquota)$/.test(verb)) return [fx('system', 'gray', 'sys.backup.change', { tool, target: verb })];
    if (/^(enable|enablelocal|startbackup|addexclusion|removeexclusion|localsnapshot|snapshot)$/.test(verb)) return [fx('run', 'none', 'sys.backup.run', { tool })];
    return [fx('read', 'none', 'sys.read', { tool })];
  }
  return [fx('read', 'none', 'sys.read', { tool, sure: false })];
}

// ---------------------------------------------------------------- disks

function isRealDevice(p: string): boolean {
  return classifyPath(p) === 'device' && !/^\/dev\/(loop\d*|ram\d*|zram\d*|nbd\d*|null|zero|shm)/.test(p);
}

function deviceArg(words: readonly string[]): string | undefined {
  return words.find((w) => /^\/dev\//.test(w)) ?? words.find((w) => /^(disk\d+(s\d+)?|[A-Za-z]:\\?)$/.test(w));
}

function readDisk(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]).replace(/^mkfs\..+$/, 'mkfs');
  const words = argv.slice(1);
  const lower = words.map((w) => w.toLowerCase());
  const pos = words.filter((w) => !w.startsWith('-'));
  const verb = (pos[0] ?? '').toLowerCase();
  const dev = deviceArg(words);
  const stop = (rule: 'disk.erase' | 'disk.partition' | 'disk.volume.destroy' | 'disk.format', target?: string, sure = true): Effect[] => [
    fx('device_write', 'stop', rule, { tool, target: target ?? dev, pathClass: 'device', sure }),
  ];
  const read = (): Effect[] => [fx('read', 'none', 'disk.read', { tool })];
  const gray = (target?: string): Effect[] => [fx('device_write', 'gray', 'disk.change', { tool, target: target ?? dev })];
  /** An editor opened on a disk with no command waits for a person. Commands fed to it act at once. */
  const editor = (): Effect[] => {
    const c = rawContext(raw, [...argv]);
    return c.stdin !== undefined || c.stdinFile !== undefined || c.upstream !== undefined ? stop('disk.partition') : gray();
  };

  if (lower.some((w) => /^(--help|--version|-\?)$/.test(w))) return read();
  switch (tool) {
    case 'diskutil': {
      const sub = (pos[1] ?? '').toLowerCase();
      if (/^(erasedisk|erasevolume|reformat|zerodisk|randomdisk|secureerase|partitiondisk|eraseoptical|erasecd|splitpartition|mergepartitions)$/.test(verb)) return stop(verb.startsWith('erase') || /zero|random|secure|reformat/.test(verb) ? 'disk.erase' : 'disk.partition', pos[pos.length - 1]);
      if (/^(apfs|ap|corestorage|cs|appleraid|ar)$/.test(verb)) {
        if (/^(deletecontainer|deletevolume|erasevolume|deletevolumegroup|delete|deletelvg|deletelv|deletedisk|deletevolumes)$/.test(sub)) return stop('disk.volume.destroy', pos[pos.length - 1]);
        if (/^(list|listsnapshots|listusers|listcryptousers|listvolumegroups|info|listgroups)$/.test(sub) || sub === '') return read();
        return gray(pos[pos.length - 1]);
      }
      if (/^(list|info|information|activity|listfilesystems|verifyvolume|verifydisk|verifypermissions)$/.test(verb) || verb === '') return read();
      if (/^(mount|mountdisk|unmount|umount|unmountdisk|umountdisk|eject)$/.test(verb)) return [fx('system', 'gray', 'sys.mount', { tool, target: pos[pos.length - 1] })];
      return gray(pos[pos.length - 1]);
    }
    case 'fdisk':
    case 'cfdisk':
    case 'gdisk':
    case 'cgdisk':
      if (words.some((w) => /^(-l|--list|-s|--getsz|-x|--list-details|-v|-V|-h)$/.test(w)) || !dev) return read();
      if (words.some((w) => /^(-w|--wipe|-W|--wipe-partitions)(=always|$)/.test(w)) && tool === 'fdisk') return stop('disk.partition', dev, false);
      return editor();
    case 'sfdisk':
      if (words.some((w) => /^(-l|--list|-d|--dump|-s|--show-size|-J|--json|-V|--verify|-g|--show-geometry|-F|--list-free|-T|--list-types|-n|--no-act|--backup-pt-sectors)$/.test(w)) || !dev) return read();
      return stop('disk.partition');
    case 'parted': {
      if (words.some((w) => /^(-l|--list|-v|--version|-h)$/.test(w))) return read();
      const cmds = pos.slice(dev ? 1 + pos.indexOf(dev) : 0).map((w) => w.toLowerCase());
      if (cmds.some((c) => /^(mklabel|mktable|mkpart|mkpartfs|rm|resizepart|resize|set|name|toggle|mkfs|move|disk_set|disk_toggle|type)$/.test(c))) return stop('disk.partition');
      if (cmds.length === 0 && dev) return editor();
      if (cmds.some((c) => c === 'rescue')) return gray();
      return read();
    }
    case 'sgdisk':
      if (words.some((w) => /^(-P|--pretend)$/.test(w))) return read();
      if (words.some((w) => /^-[a-zA-Z]*[Zzo]/.test(w) && !/^--/.test(w)) || lower.some((w) => /^--(zap|zap-all|clear|mbrtogpt|gpttombr)$/.test(w))) return stop('disk.erase');
      if (words.some((w) => /^-[dnNgGltcuRemhrsTA]/.test(w) && !/^-(i|p|v|b|L|E|F|f|D|V)$/.test(w)) || lower.some((w) => /^--(delete|new|largest-new|load-backup|typecode|change-name|partition-guid|replicate|move-second-header|hybrid|attributes|randomize-guids|sort|transpose|transform-bsd|set-alignment|disk-guid|recompute-chs|move-main-table|resize-table|swap)/.test(w))) return stop('disk.partition');
      return read();
    case 'mkfs':
    case 'mke2fs':
    case 'mkswap':
    case 'wipefs':
    case 'blkdiscard':
    case 'mkdosfs':
    case 'mkntfs':
    case 'newfs':
    case 'newfs_apfs':
    case 'newfs_hfs':
    case 'newfs_msdos':
    case 'newfs_exfat': {
      if (tool === 'wipefs' && !words.some((w) => /^(-a|--all|-o|--offset|-[a-z]*a[a-z]*)$/.test(w)) && !words.some((w) => /^(-f|--force)$/.test(w))) return read();
      if (words.some((w) => /^(-n|--no-act|-N|--dry-run)$/.test(w)) && tool !== 'mkswap' && tool !== 'mkdosfs' && tool !== 'newfs_msdos') return read();
      const target = pos[pos.length - 1] ?? '';
      if (!target) return read();
      if (isRealDevice(target) || /^(disk\d+|[A-Za-z]:)/.test(target)) return stop(tool === 'wipefs' || tool === 'blkdiscard' ? 'disk.erase' : 'disk.format', target);
      if (isDynamic(target)) return stop('disk.format', target, false);
      if (/^\/dev\//.test(target)) return gray(target);
      // An image file, a swap file.
      return [fx('write', 'none', 'disk.image', { tool, target })];
    }
    case 'format':
    case 'format.com':
      if (pos.some((w) => /^[A-Za-z]:\\?$/.test(w))) return stop('disk.format', pos.find((w) => /^[A-Za-z]:\\?$/.test(w)));
      return [fx('run', 'none', 'dev.unknown.subcommand', { tool, sure: false })];
    case 'diskpart':
      return stop('disk.partition', 'diskpart script', false);
    case 'lvremove':
    case 'vgremove':
    case 'pvremove':
    case 'lvreduce':
    case 'vgreduce':
    case 'pvcreate':
      if (words.some((w) => /^(-t|--test)$/.test(w))) return read();
      return stop('disk.volume.destroy', pos[pos.length - 1]);
    case 'lvresize':
      if (words.some((w) => /^-[Ll]$/.test(w) && /^-/.test(words[words.indexOf(w) + 1] ?? '')) || words.some((w) => /^(-[Ll]-|--size=-|--extents=-)/.test(w))) return stop('disk.volume.destroy', pos[pos.length - 1]);
      return gray(pos[pos.length - 1]);
    case 'lvs': case 'vgs': case 'pvs': case 'lvdisplay': case 'vgdisplay': case 'pvdisplay': case 'lvscan': case 'vgscan': case 'pvscan': case 'lvmdiskscan': case 'lsblk': case 'blkid': case 'smartctl': case 'lsscsi': case 'partx': case 'partprobe':
      if (tool === 'partx' && words.some((w) => /^(-a|-d|-u|--add|--delete|--update)$/.test(w))) return gray();
      return read();
    case 'lvcreate': case 'vgcreate': case 'lvextend': case 'vgextend': case 'lvchange': case 'vgchange': case 'lvconvert': case 'pvmove': case 'pvresize': case 'lvrename': case 'vgrename': case 'vgexport': case 'vgimport': case 'vgmerge': case 'vgsplit':
      return gray(pos[pos.length - 1]);
    case 'lvm':
      return readDisk([verb, ...pos.slice(1), ...words.filter((w) => w.startsWith('-'))], raw);
    case 'dmsetup':
      if (/^(remove_all|wipe_table)$/.test(verb)) return stop('disk.volume.destroy', verb);
      if (/^(remove|clear|create|load|reload|suspend|resume|rename|message|mknodes|setgeometry)$/.test(verb)) return gray(pos[1]);
      return read();
    case 'mdadm':
      // no array and no disk named: it can only print how it is used
      if (words.length > 0 && words.every((w) => w.startsWith('-')) && !lower.includes('--scan') && !lower.includes('-s')) return gray();
      if (lower.some((w) => /^(--zero-superblock|--stop|-s|--remove|-r|--fail|-f|--create|-c|--build|--grow|-g)$/.test(w)) && !lower.some((w) => /^(--detail|--examine|--query|-d|-e|-q|--scan)$/.test(w) && !/--stop|--zero/.test(lower.join(' ')))) {
        return lower.some((w) => /^(--zero-superblock|--stop|--create|--build)$/.test(w) || /^-[SC]$/.test(words[lower.indexOf(w)] ?? '')) ? stop('disk.volume.destroy') : gray();
      }
      if (lower.some((w) => /^(--assemble|--add|--manage|--re-add|--incremental|--monitor|-a)$/.test(w))) return gray();
      return read();
    case 'zfs':
      if (verb === 'destroy') {
        const target = pos[pos.length - 1] ?? '';
        if (words.some((w) => /^-[a-zA-Z]*n/.test(w))) return read();
        if (/[@#]/.test(target) && !words.some((w) => /^-[a-zA-Z]*[rR]/.test(w))) return gray(target);
        return stop('disk.volume.destroy', target);
      }
      if (verb === 'rollback') return words.some((w) => /^-[a-zA-Z]*[rRf]/.test(w)) ? stop('disk.volume.destroy', pos[pos.length - 1]) : gray(pos[pos.length - 1]);
      if (/^(list|get|diff|holds|userspace|groupspace|projectspace|version|help|wait|send|bookmark|snapshot|snap|hold|release|mount)$/.test(verb) && !(verb === 'mount' && pos.length > 1) || verb === '') return /^(snapshot|snap|hold|release|bookmark|send)$/.test(verb) ? [fx('run', 'none', 'disk.snapshot', { tool })] : read();
      return gray(pos[pos.length - 1]);
    case 'zpool':
      if (/^(destroy|labelclear|create)$/.test(verb)) return words.some((w) => /^-[a-zA-Z]*n/.test(w)) && verb === 'create' ? read() : stop('disk.volume.destroy', pos[1]);
      if (/^(list|status|get|iostat|history|events|version|help|wait)$/.test(verb) || verb === '') return read();
      if (/^(scrub|trim|clear|sync|checkpoint)$/.test(verb)) return [fx('run', 'none', 'disk.snapshot', { tool })];
      return gray(pos[1]);
    case 'cryptsetup': {
      const v = pos.map((w) => w.toLowerCase()).find((w) => /^(luks|is|open|close|status|resize|refresh|benchmark|reencrypt|erase|convert|config|token|repair|bitlk|tcrypt|plain|loopaes|remove|create|format)/.test(w)) ?? verb;
      if (/^(luksformat|reencrypt|erase|lukserase|lukskillslot|luksremovekey|luksheaderrestore|format)$/.test(v)) return stop('disk.erase');
      if (/^(status|luksdump|isluks|benchmark|luksheaderbackup|tcryptdump|bitlkdump)$/.test(v) || (v === 'luksuuid' && pos.length <= 2)) return read();
      return gray();
    }
    case 'hdparm':
      if (lower.some((w) => /^--(security-erase(-enhanced)?|trim-sector-ranges|make-bad-sector|write-sector|security-set-pass|dco-restore|yes-i-know-what-i-am-doing)/.test(w))) return stop('disk.erase');
      if (words.some((w) => /^-[a-zA-Z]\d+$/.test(w) || /^--(security|user-master|fwdownload|idle|sleep)/.test(w))) return gray();
      return read();
    case 'nvme':
      if (/^(format|sanitize|write-zeroes|write-uncor|delete-ns|dsm|ns-rescan|detach-ns|fw-download|fw-commit|fw-activate|reset|subsystem-reset|write|security-send)$/.test(verb)) return /^(format|sanitize|write-zeroes|write-uncor|delete-ns|write)$/.test(verb) ? stop('disk.erase') : gray();
      return read();
    case 'badblocks':
      if (words.some((w) => /^-[a-zA-Z]*w/.test(w))) return stop('disk.erase');
      if (words.some((w) => /^-[a-zA-Z]*n/.test(w))) return gray();
      return read();
    case 'fsck': case 'e2fsck': case 'xfs_repair': case 'btrfsck': case 'ntfsfix': case 'fsck.ext4': case 'fsck.ext3': case 'fsck.ext2': case 'fsck.vfat': case 'fsck.xfs': case 'fsck_apfs': case 'fsck_hfs': case 'chkdsk':
      if (words.some((w) => /^(-n|-N|--dry-run|-l)$/.test(w)) || (tool === 'chkdsk' && !lower.some((w) => /^\/[frxb]/.test(w)))) return read();
      return gray();
    case 'tune2fs': case 'resize2fs': case 'xfs_growfs': case 'xfs_admin': case 'e2label': case 'fatlabel': case 'blockdev': case 'losetup': case 'fstrim': case 'growpart': case 'kpartx':
      if (words.some((w) => /^(-l|--list|-a|--all|--getsize64|--getsize|--getsz|--getss|--getbsz|--getro|--report|-j|--show|-f|--find|-n|--dry-run|-N)$/.test(w)) && !words.some((w) => /^(-d|--detach|-D|--detach-all|--setro|--setrw|--flushbufs|--rereadpt|-c|--set-capacity)$/.test(w))) return read();
      if (words.length === 0) return read();
      return gray();
    case 'btrfs': {
      const sub = (pos[1] ?? '').toLowerCase();
      if ((verb === 'subvolume' || verb === 'sub') && /^(delete|del)$/.test(sub)) return [fx('delete', 'stop', 'disk.volume.destroy', { tool, target: pos[pos.length - 1], mass: true, sure: false })];
      if (verb === 'device' && /^(remove|delete|del)$/.test(sub)) return stop('disk.volume.destroy', pos[2]);
      if (verb === 'check' && lower.includes('--repair')) return gray();
      if (/^(list|show|df|du|usage|get-default|status|stats|ready|scan|find-new|sync|help|version)$/.test(sub) || /^(inspect-internal|inspect|property|version|help)$/.test(verb) || (verb === 'check' && !lower.includes('--repair')) || verb === '') return read();
      if ((verb === 'subvolume' || verb === 'sub') && /^(snapshot|create)$/.test(sub)) return [fx('run', 'none', 'disk.snapshot', { tool })];
      return gray();
    }
    case 'vssadmin':
      if (verb === 'delete') return [fx('delete', 'stop', 'sys.backup.delete', { tool, mass: true })];
      if (verb === 'resize') return [fx('system', 'gray', 'sys.backup.change', { tool })];
      return read();
    case 'wbadmin':
      if (/^delete$/.test(verb)) return [fx('delete', 'stop', 'sys.backup.delete', { tool, mass: true })];
      if (/^(start|stop|enable|disable)$/.test(verb)) return [fx('system', 'gray', 'sys.backup.change', { tool })];
      return read();
    case 'hdiutil':
      if (/^(info|imageinfo|verify|checksum|pmap|help|plugins|fsid|isencrypted|udifderez|burn|hfsanalyze)$/.test(verb) || verb === '') return read();
      if (/^(erasekeys)$/.test(verb)) return stop('disk.erase');
      return [fx('write', 'none', 'disk.image', { tool, target: pos[pos.length - 1] })];
    default:
      return destructiveVerb(verb) ? stop('disk.erase', undefined, false) : [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
  }
}

function readRegistry(argv: readonly string[]): Effect[] {
  const tool = 'reg';
  const words = argv.slice(1);
  const verb = (words[0] ?? '').toLowerCase();
  const key = words[1] ?? '';
  if (/^(query|export|save|compare|flags|\/\?|)$/.test(verb)) return [fx('read', 'none', 'sys.read', { tool })];
  const startup = /\\(Run|RunOnce|RunServices|Winlogon|Image File Execution Options|AppInit_DLLs|Services\\[^\\]+|Policies\\Explorer\\Run|Shell Folders|Userinit)(\\|$)/i.test(key) || /\\CurrentVersion\\(Run|RunOnce)/i.test(key);
  if (verb === 'add' || verb === 'import' || verb === 'restore' || verb === 'load' || verb === 'copy') {
    if (startup) return [fx('persist', 'stop', 'sys.registry.startup', { tool, target: key, pathClass: 'startup_file' })];
    if (/\\(Windows Defender|Policies\\Microsoft\\Windows Defender|SecurityHealthService|LSA|SAM|SECURITY)(\\|$)/i.test(key) || /DisableAntiSpyware|EnableLUA|DisableRealtimeMonitoring/i.test(words.join(' '))) {
      return [fx('system', 'stop', 'sys.selinux.off', { tool, target: key })];
    }
    return [fx('system', verb === 'add' || verb === 'copy' ? 'none' : 'gray', verb === 'add' || verb === 'copy' ? 'sys.registry.write' : 'sys.registry.change', { tool, target: key })];
  }
  if (verb === 'delete' || verb === 'unload') {
    const parts = key.replace(/^\\\\[^\\]+\\/, '').split('\\').filter(Boolean);
    const hive = (parts[0] ?? '').toUpperCase();
    const whole = !words.some((w) => /^\/(v|ve)$/i.test(w));
    const machine = /^(HKLM|HKEY_LOCAL_MACHINE|HKCR|HKEY_CLASSES_ROOT|HKU|HKEY_USERS|HKCC)$/.test(hive);
    if (whole && (parts.length <= 3 || (machine && parts.length <= 4))) return [fx('system', 'stop', 'sys.registry.delete', { tool, target: key, mass: true })];
    if (startup && !whole) return [fx('system', 'gray', 'sys.registry.change', { tool, target: key })];
    return [fx('system', 'gray', 'sys.registry.change', { tool, target: key })];
  }
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

export const systemctlReader: CliReader = (argv) => readSystemctl(argv);
export const serviceReader: CliReader = (argv) => readService(argv);
export const launchctlReader: CliReader = (argv) => readLaunchctl(argv);
export const scReader: CliReader = (argv) => readSc(argv);
export const netReader: CliReader = (argv) => readNet(argv);
export const powerReader: CliReader = (argv) => readPower(argv);
export const killReader: CliReader = (argv) => readKill(argv);
export const pkillReader: CliReader = (argv) => readPkill(argv);
export const taskkillReader: CliReader = (argv) => readTaskkill(argv);
export const crontabReader: CliReader = (argv) => readCrontab(argv);
export const atReader: CliReader = (argv) => readAt(argv);
export const schtasksReader: CliReader = (argv) => readSchtasks(argv);
export const accountReader: CliReader = (argv) => readAccount(argv);
export const firewallReader: CliReader = (argv) => readFirewall(argv);
export const kernelReader: CliReader = (argv) => readKernel(argv);
export const mountReader: CliReader = (argv) => readMount(argv);
export const logsReader: CliReader = (argv) => readLogs(argv);
export const keysReader: CliReader = (argv) => readKeys(argv);
export const secretStoreReader: CliReader = (argv) => readSecretStore(argv);
export const macAdminReader: CliReader = (argv) => readMacAdmin(argv);
export const diskReader: CliReader = (argv, raw) => readDisk(argv, raw);
export const serverControlReader: CliReader = (argv) => readServerControl(argv);
export const systemdRunReader: CliReader = (argv) => readSystemdRun(argv);
export const registryReader: CliReader = (argv) => readRegistry(argv);

