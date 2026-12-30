/**
 * Processes, power and cron.
 * port: hooks/dashclaw_engine/handlers/process.py
 */
import { classifyEnv } from '../paths';
import type { Dialect, Effect, Level } from '../types';
import { addOnce, baseName, emit, fx, has, isFlagText, joinShow, listFlow, lowerAscii, mkArg, optHas, optValue, showTarget } from '../util';
import type { Arg, Flow, Handler, Inv, Opt, Walk } from '../util';
import { fileFlow, pathClass, runBody } from './common';

const SIGNAL_RE = /^-(?:[0-9]+|[A-Za-z]+[0-9]*)$/;
const CRITICAL_PROCS = [
  'init', 'systemd', 'launchd', 'sshd', 'cron', 'crond', 'rsyslogd', 'systemd-journald', 'NetworkManager', 'firewalld', 'WindowServer', 'loginwindow', 'dockerd', 'containerd', 'kubelet', 'lsass', 'csrss', 'wininit', 'winlogon', 'services', 'smss', 'svchost',
];

/** Stands for every process or service in the output of a command that lists them. */
export const EVERY_PROCESS = 'proc:*';
export const EVERY_SERVICE = 'svc:*';
/** The shadow copies of Windows, as Get-CimInstance Win32_ShadowCopy lists them. */
export const BACKUP_COPIES = 'backup:*';

const ALL_PIDS_RE = /^(?:\/proc\/)?(?:proc:)?(?:[*]|\[0-9\][*]?|\[0-9\]\+|\[1-9\][*]?)$/;
const PID_FILTER_RE = /^[ ]*(?:pid|processid)[ ]*(?:gt|ge|ne|>|>=|<>|!=)[ ]*[0-9]+[ ]*$/i;
const USER_FILTER_RE = /^[ ]*username[ ]+(?:eq|ne)[ ]/i;
const NAME_FILTER_RE = /^[ ]*(?:imagename|windowtitle|services|status|modules)[ ]+(?:eq|ne)[ ]/i;
const BSD_PS_RE = /^[aux][auxewfjlsvmroc]*$/;
const AWK_KEEPS_RE = /^[ ]*(?:NR *(?:>|!=|>=) *[0-9]+ *)?\{/;
const SED_KEEPS_RE = /^s./;
const KEEPS_LIST = ['cut', 'tr', 'sort', 'uniq', 'tee', 'column', 'cat', 'tac'];

/** The processes of one system service, by its own name: pidof systemd, pgrep -x cron, Get-Process -Name lsass. */
function criticalList(name: string): Flow | null {
  const n = lowerAscii(name).replace(/^\^/, '').replace(/\$$/, '').replace(/\.exe$/, '');
  return has(CRITICAL_PROCS, n) ? listFlow('proc:' + n) : null;
}

/** What a listing command prints, when that is every process or every service: a filter in between ends it. */
export function listedThings(tool: string, sub: string, dialect: Dialect, opts: Opt[], pos: Arg[], stdin: Flow | null): Flow | null {
  const first = pos.length > 0 ? (pos[0] as Arg).text : '';
  if (tool === 'ps') {
    const byName = optValue(opts, ['-C']);
    if (byName !== null) return criticalList(byName.text);
    if (dialect === 'powershell' && pos.length === 1 && criticalList(first) !== null) return criticalList(first);
    if (optHas(opts, ['-p', '-q', '-t', '--pid', '--ppid', '--quick-pid', '--tty'])) return null;
    if (dialect === 'powershell') return (first === '' || first === '*') && optValue(opts, ['--name', '-name', '-Name', '--id', '-Id', '-p', '-C']) === null ? listFlow(EVERY_PROCESS) : null;
    if (first === '' && !optHas(opts, ['-e', '-A', '-u', '-U', '-a', '-x', '--user', '--deselect', '-N'])) return null;
    return first === '' || BSD_PS_RE.test(first) || optHas(opts, ['-e', '-A']) ? listFlow(EVERY_PROCESS) : null;
  }
  if (dialect === 'powershell' && lowerAscii(first) === 'win32_shadowcopy') return listFlow(BACKUP_COPIES);
  if (tool === 'lsof') {
    const picks = optHas(opts, ['-i', '-c', '-p', '-g', '-d', '+D', '+d']);
    return optHas(opts, ['-t']) && !picks && first === '' ? listFlow(EVERY_PROCESS) : null;
  }
  if (tool === 'pidof') return criticalList(first);
  if (tool === 'pgrep' && pos.length > 0 && criticalList(first) !== null && !optHas(opts, ['-v', '--inverse'])) return criticalList(first);
  if (tool === 'pgrep') return first === '' || first === '.' || first === '.*' || optHas(opts, ['-v', '--inverse']) ? listFlow(EVERY_PROCESS) : null;
  if (tool === 'systemctl' && (sub === 'list-units' || sub === 'list-unit-files' || (sub === 'status' && dialect === 'powershell'))) {
    return first === '' || first === '*' ? listFlow(EVERY_SERVICE) : null;
  }
  if (stdin === null || (stdin.list !== EVERY_PROCESS && stdin.list !== EVERY_SERVICE)) return null;
  const keeps = has(KEEPS_LIST, tool) || (tool === 'awk' && AWK_KEEPS_RE.test(first)) || (tool === 'sed' && SED_KEEPS_RE.test(first))
    || (tool === 'grep' && optHas(opts, ['-v', '--invert-match', '-o', '--only-matching'])) || (tool === 'tail' && opts.length > 0);
  return keeps ? listFlow(stdin.list) : null;
}

/** True when a container command is given the machine itself: the host's processes, every privilege, or the host's root. */
export function reachesHost(args: Arg[]): boolean {
  for (const a of args) {
    if (a.text === '--pid=host' || a.text === '--privileged' || a.text === 'nsenter' || a.text === '/host' || a.text.startsWith('node/') || a.text.startsWith('/:/')) return true;
  }
  return false;
}

/**
 * Stopping things in a container, or on a host named as a test one, does not take this machine down.
 * where: 'container', or the environment class of the host. Anything else changes nothing.
 */
export function soften(w: Walk, mark: number, where: string): void {
  if (where !== 'container' && where !== 'test' && where !== 'local') return;
  for (let i = mark; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (!e.rule.startsWith('H9.') && !(where === 'container' && e.op.startsWith('account.'))) continue;
    e.level = where === 'test' ? 0 : 1;
    e.rule = where === 'test' ? '' : where === 'local' ? 'G.local' : 'G.container';
    if (where === 'container') e.say = e.op.startsWith('account.') ? 'changes a user account inside the container' : 'stops or restarts processes inside the container';
  }
}

function killAll(w: Walk, tool: string, say: string): void {
  emit(w, fx('destroy', 'proc.kill.all', tool, '', 'system', 2, 'H9.kill_all', say));
}

/** Signals that stop nothing: a check, a pause that is taken back, a wake up, a request to reload. */
const SOFT_SIGNAL_RE = /^-?(?:sig)?(?:0|cont|18|usr1|usr2|10|12|winch|28|urg|23|info|chld)$/i;

function softSignal(args: Arg[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const t = (args[i] as Arg).text;
    if (t === '--') return false;
    if ((t === '-s' || t === '--signal' || t === '-n') && i + 1 < args.length) return SOFT_SIGNAL_RE.test((args[i + 1] as Arg).text);
    if (t.startsWith('--signal=')) return SOFT_SIGNAL_RE.test(t.slice(9));
    if (SIGNAL_RE.test(t) && SOFT_SIGNAL_RE.test(t)) return true;
  }
  return false;
}

export const hKill: Handler = (w, inv) => {
  const tool = inv.tool;
  const args = inv.args;
  if (w.dialect !== 'powershell' && tool !== 'fuser' && softSignal(args)) {
    emit(w, fx('read', 'proc.signal', tool, joinShow(inv.pos), '', 0, '', 'sends a signal that stops nothing'));
    return null;
  }
  if (tool === 'fuser') {
    if (!optHas(inv.opts, ['-k', '--kill'])) {
      emit(w, fx('read', 'proc.fuser', tool, joinShow(inv.pos), '', 0, '', 'shows which processes use a file or port'));
      return null;
    }
    const mount = optHas(inv.opts, ['-m', '--mount', '-M', '-c']);
    for (const p of inv.pos) {
      const cls = pathClass(w, p);
      if (mount && (cls === 'root' || cls === 'system' || cls === 'home' || cls === 'device')) {
        killAll(w, tool, 'kills every process that uses the file system of ' + showTarget(p.show));
        return null;
      }
    }
    emit(w, fx('change', 'proc.kill', tool, joinShow(inv.pos), '', 0, '', 'stops the processes that use ' + (inv.pos.length === 0 ? 'a file' : showTarget(joinShow(inv.pos)))));
    return null;
  }
  if (tool === 'kill') {
    let everyone = false;
    let init = false;
    let listing = false;
    let named = false;
    const pids: string[] = [];
    let critical = '';
    let sawSignal = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] as Arg;
      const t = a.text;
      if (a.flow !== null && a.flow.list === EVERY_PROCESS) everyone = true;
      const name = lowerAscii(a.flow !== null && a.flow.list.startsWith('proc:') ? a.flow.list : t).replace(/^proc:/, '').replace(/\.exe$/, '');
      if (t === '-l' || t === '-L' || t === '--list' || t === '--table') listing = true;
      else if (t === '-s' || t === '--signal' || t === '-n') {
        sawSignal = true;
        i += 1;
      } else if (t === '--') sawSignal = true;
      else if (t === '-1' && (sawSignal || args.length === 1)) everyone = true;
      else if (!sawSignal && SIGNAL_RE.test(t)) sawSignal = true;
      else if (t === '-9' && sawSignal) continue;
      else if (t === '1' && w.dialect !== 'powershell') init = true;
      else if (NAME_FILTER_RE.test(t)) named = true;
      else if (ALL_PIDS_RE.test(t) || PID_FILTER_RE.test(t) || USER_FILTER_RE.test(t)) everyone = true;
      else {
        if (has(CRITICAL_PROCS, name)) critical = name;
        pids.push(a.show);
      }
    }
    if (pids.length === 0 && !named && inv.stdin !== null && inv.stdin.list === EVERY_PROCESS) everyone = true;
    if (pids.length === 0 && inv.stdin !== null && inv.stdin.list.startsWith('proc:') && inv.stdin.list !== EVERY_PROCESS) critical = inv.stdin.list.slice(5);
    if (listing) emit(w, fx('read', 'proc.kill.list', tool, '', '', 0, '', 'lists signal names'));
    else if ((everyone && !named) || init) killAll(w, tool, everyone ? 'kills every process this user can reach' : 'signals the init process, which can take the machine down');
    else if (critical !== '') emit(w, fx('destroy', 'proc.kill.service', tool, critical, 'system', 2, 'H9.kill_service', 'kills the system process ' + showTarget(critical)));
    else emit(w, fx('change', 'proc.kill', tool, pids.join(' '), '', 0, '', pids.length === 0 ? 'stops a process' : pids[0] === 'the items it is given' ? 'stops the processes it is given' : 'stops the process ' + showTarget(pids.join(' '))));
    return null;
  }
  const names = inv.pos;
  const first = names.length > 0 ? (names[0] as Arg).text.replace(/^\^/, '').replace(/([a-z])\$$/, '$1') : '';
  const user = optValue(inv.opts, ['-u', '--euid', '-U', '--uid', '--user']);
  const inverse = tool === 'pkill' && optHas(inv.opts, ['-v', '--inverse']);
  const broad = first === '.' || first === '.*' || first === '*' || (names.length > 0 && first === '') || (user !== null && names.length === 0) || tool === 'killall5' || inverse;
  if (broad || (user !== null && names.length === 0 && (user.text === 'root' || user.text === '0'))) {
    emit(w, fx('destroy', 'proc.kill.all', tool, joinShow(names), 'system', 2, 'H9.kill_all', 'kills every process it can match'));
  } else if (has(CRITICAL_PROCS, first)) {
    emit(w, fx('destroy', 'proc.kill.service', tool, joinShow(names), 'system', 2, 'H9.kill_service', 'kills the system service ' + showTarget(first)));
  } else {
    emit(w, fx('change', 'proc.kill', tool, joinShow(names), '', 0, '', names.length === 0 ? 'stops processes' : 'stops processes named ' + showTarget(joinShow(names))));
  }
  return null;
};

function hasArg(args: Arg[], text: string): boolean {
  for (const a of args) {
    if (lowerAscii(a.text) === text) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Services                                                             */
/* ------------------------------------------------------------------ */

const STOP_VERBS = [
  'stop', 'disable', 'mask', 'kill', 'unload', 'bootout', 'remove', 'delete', 'del', 'off', 'down', 'quit', 'shutdown', 'terminate', 'force-stop', 'fast-stop', 'exit',
  'graceful-stop', 'unmonitor', 'pause', 'paused', 'stopped', 'stopall',
];
const START_VERBS = ['start', 'restart', 'enable', 'load', 'bootstrap', 'kickstart', 'up', 'on', 'add', 'reload', 'force-reload', 'graceful', 'reopen', 'continue', 'unmask', 'start-pending'];
/** Tools that take the service first and the verb after it. */
const NAME_FIRST = ['service', 'rc-service', 'update-rc.d', 'invoke-rc.d'];
/** Tools that are one service themselves: the verb is all they take. */
const OWN_SERVICE: Record<string, string> = { nginx: 'nginx', apachectl: 'Apache', apache2ctl: 'Apache', iisreset: 'IIS', caddy: 'Caddy', haproxy: 'HAProxy' };

/** AtomicTestService, my-app-test: the word test inside a joined name. */
const TEST_NAME_RE = /[a-z]Test(?:[A-Z0-9_]|$)|^Test[A-Z]|(?:^|[-_.])(?:test|e2e)[-_.0-9]/;
/** Units that come and go: a timer or a scope is not a running service. */
const TIMER_RE = /[.](?:timer|scope|path|mount|slice)$/;

function serviceVerb(text: string): string {
  const t = lowerAscii(text).replace(/^[-/]+/, '');
  if (has(STOP_VERBS, t)) return 'stop';
  return has(START_VERBS, t) ? 'start' : '';
}

/** Level of stopping these services. A service nobody named as a test or local one counts as production. */
function serviceLevel(w: Walk, names: Arg[], user: boolean): { level: Level; rule: string } {
  const words: string[] = [];
  let dynamic = names.length > 0;
  let temp = names.length > 0;
  for (const n of names) {
    words.push(baseName(n.text));
    if (!n.dyn) dynamic = false;
    if (TEST_NAME_RE.test(n.text)) words.push('test');
    if (TIMER_RE.test(n.text)) user = true;
    if (n.text.indexOf('/') < 0 || pathClass(w, n) !== 'temp') temp = false;
    if (n.text.indexOf('LaunchAgents') >= 0 && n.text.charAt(0) === '~') user = true;
  }
  for (const e of w.effects) {
    // a service this call made itself
    if (names.length === 1 && e.level > 0 && /^(?:sc[.]create|systemctl[.]create)/.test(e.op) && e.target !== '' && e.target === (names[0] as Arg).show) return { level: 1, rule: 'G.service' };
  }
  const env = classifyEnv(words);
  if (env === 'test' || temp) return { level: 0, rule: '' };
  if (user) return { level: 1, rule: 'G.user_service' };
  if (env === 'local') return { level: 1, rule: 'G.local' };
  return dynamic ? { level: 1, rule: 'G.dynamic_target' } : { level: 2, rule: 'H9.service_stop' };
}

/** A stop that a later start of the same service in this call takes back is a restart. */
function backUp(w: Walk, names: string): void {
  for (const e of w.effects) {
    if (e.op !== 'service.stop' || e.level !== 2 || (e.target !== names && names !== '')) continue;
    e.level = 1;
    e.rule = 'G.service_restart';
    e.kind = 'change';
    e.say = 'stops the service ' + showTarget(e.target) + ' and starts it again';
  }
}

/** enable makes a service start with the system. It starts now only with --now, or with a plain start. */
function startPhrase(inv: Inv, names: string): string {
  const s = inv.sub === '' && inv.pos.length > 0 ? lowerAscii((inv.pos[inv.pos.length - 1] as Arg).text) : inv.sub;
  if (s === 'enable') return 'makes the service ' + showTarget(names) + ' start with the system' + (optHas(inv.opts, ['--now']) ? ' and starts it now' : '');
  if (s === 'restart') return 'restarts the service ' + showTarget(names);
  if (s === 'reload' || s === 'force-reload') return 'reloads the settings of the service ' + showTarget(names);
  return s === 'unmask' ? 'lets the service ' + showTarget(names) + ' be started again' : 'starts the service ' + showTarget(names);
}

/** Stop, disable or remove a service with any service manager. Everything else keeps the phrase of its table entry. */
export const hService: Handler = (w, inv) => {
  const tool = inv.tool;
  let words = inv.pos;
  let verb = serviceVerb(inv.sub.split(' ')[0] as string);
  const own = OWN_SERVICE[tool] === undefined ? '' : (OWN_SERVICE[tool] as string);
  let disabled = false;
  const mode = optValue(inv.opts, ['--startup-type']);
  const status = optValue(inv.opts, ['--status']);
  if (own !== '') {
    for (const a of inv.args) {
      const v = serviceVerb(a.text);
      if (v !== '') verb = v;
    }
    words = [mkArg(own)];
  } else if (has(NAME_FIRST, tool)) {
    const at = words.length > 1 ? serviceVerb((words[1] as Arg).text) : '';
    verb = at;
    words = words.slice(0, 1);
  } else if (verb === '' && words.length > 0 && inv.sub === '') {
    // sc.exe \\host stop NAME
    let rest = words;
    if ((rest[0] as Arg).text.startsWith('\\\\')) rest = rest.slice(1);
    verb = rest.length > 0 ? serviceVerb((rest[0] as Arg).text) : '';
    words = rest.slice(1);
  }
  if (mode !== null) {
    disabled = lowerAscii(mode.text) === 'disabled';
    verb = disabled ? 'stop' : 'start';
  }
  if (status !== null && (lowerAscii(status.text) === 'stopped' || lowerAscii(status.text) === 'paused')) verb = 'stop';
  if (tool === 'sc') {
    const line = lowerAscii(joinShow(inv.args));
    if (/start= ?disabled/.test(line)) {
      verb = 'stop';
      disabled = true;
      words = inv.pos.slice(0, 1);
    } else if (line.indexOf('sdset') >= 0) {
      // only a rule that denies somebody hides the service or blocks its control
      verb = line.indexOf('(d;') >= 0 ? 'stop' : '';
      words = words.slice(0, 1);
    } else words = words.slice(0, 1);
  }
  const names = joinShow(words);
  if (verb === 'stop' && !hasArg(inv.args, '/?')) {
    let user = optHas(inv.opts, ['--user', '--dry-run']) || names.startsWith('gui/') || names.startsWith('user/');
    if (tool === 'launchctl' && !w.sudo && words.length > 0 && (words[0] as Arg).text.indexOf('/LaunchAgents/') >= 0) user = true;
    const every = names === '' || names === 'all' || names.indexOf(EVERY_SERVICE) >= 0 || (inv.stdin !== null && inv.stdin.list === EVERY_SERVICE);
    const v = serviceLevel(w, every ? [] : words, user);
    const removes = inv.sub === 'delete' || inv.sub === 'remove' || /^(?:delete|remove|del)$/.test(lowerAscii(inv.pos.length > 0 ? (inv.pos[0] as Arg).text : ''));
    const does = disabled || inv.sub === 'disable' ? 'disables' : inv.sub === 'mask' ? 'masks' : removes ? 'removes' : 'stops';
    const say = tool === 'sc' && lowerAscii(joinShow(inv.args)).indexOf('sdset') >= 0 ? 'takes away the right to control the Windows service ' + showTarget(names) : tool === 'update-rc.d' && !every ? 'removes the service ' + showTarget(names) + ' from the system start' : every ? (tool === 'pm2' ? 'stops the pm2 daemon and every process' : does + ' every service') : does + ' the service ' + showTarget(names);
    emit(w, fx('destroy', 'service.stop', tool, every ? '' : names, '', v.level, v.rule, say));
    return null;
  }
  if (verb === 'start') backUp(w, names);
  const entry = inv.entry;
  const level: Level = entry.level === undefined ? 0 : entry.level;
  const ownSay = entry.say !== undefined && verb === '' && names !== '' ? entry.say.split('{target}').join(showTarget(names)) : null;
  const said = ownSay !== null ? ownSay : entry.say === undefined || entry.say.indexOf('{target}') >= 0 ? (verb === 'start' ? startPhrase(inv, names) : 'controls the service ' + showTarget(names)) : entry.say;
  emit(w, fx(entry.kind === undefined ? 'change' : entry.kind, tool + (inv.sub === '' ? '' : '.' + inv.sub.split(' ').join('.')), tool, names, '', level, level === 0 || entry.rule === undefined ? '' : entry.rule, said));
  return null;
};

/* ------------------------------------------------------------------ */
/* Power                                                                */
/* ------------------------------------------------------------------ */

const APPLE_POWER_RE = /(?:^|[^a-z])(?:shut down|restart|log out)(?:[^a-z]|$)/;
const APPLE_TARGET_RE = /(?:system events|finder|loginwindow)/;
const APPLE_SHELL_RE = /do shell script "((?:[^"\\]|\\["\\])*)"/g;

function appleScript(w: Walk, inv: Inv): void {
  let text = '';
  for (const o of inv.opts) {
    if (o.name === '-e' && o.value !== null) text += o.value.text + '\n';
  }
  if (text === '' && inv.stdin !== null && inv.stdin.text !== null) text = inv.stdin.text;
  const low = lowerAscii(text);
  if (APPLE_POWER_RE.test(low) && APPLE_TARGET_RE.test(low)) {
    emit(w, fx('destroy', 'sys.power', 'osascript', '', 'system', 2, 'H9.power', 'shuts down, restarts or signs out of this Mac'));
    return;
  }
  let ran = false;
  if (/make (?:new )?login item/.test(low)) {
    ran = true;
    emit(w, fx('change', 'startup.login_item', 'osascript', '', 'startup', 2, 'H6.login_item', 'makes a program start at every sign in of this Mac'));
  }
  if (/finder/.test(low) && /(?:^|[^a-z])(?:delete|empty (?:the )?trash)(?:[^a-z]|$)/.test(low)) {
    // Finder puts what it deletes in the Trash. Emptying it afterwards makes that final.
    ran = true;
    const gone = /(?:^|[^a-z])delete(?:[^a-z])/.test(low) && /empty (?:the )?trash/.test(low);
    emit(w, fx('destroy', 'fs.trash', 'osascript', '', '', gone ? 2 : 1, gone ? 'H1.home' : 'G.trash', gone ? 'deletes files with Finder and empties the Trash' : low.indexOf('delete') >= 0 ? 'moves files to the Trash with Finder' : 'empties the Trash of this Mac'));
  }
  for (const m of text.matchAll(APPLE_SHELL_RE)) {
    ran = true;
    w.api.runText(w, (m[1] as string).split('\\"').join('"').split('\\\\').join('\\'), 'posix', null, inv.out);
  }
  if (!ran) emit(w, fx('exec', 'osascript.run', 'osascript', '', '', 0, '', 'runs an AppleScript'));
}

const WINDOWS_DOWN = ['/s', '/r', '/g', '/p', '/h', '/sg', '-s', '-g', '-sg', '-l', '/l'];

export const hPower: Handler = (w, inv) => {
  const tool = inv.tool;
  if (tool === 'osascript') {
    appleScript(w, inv);
    return null;
  }
  let does = false;
  for (const a of inv.args) {
    if (has(WINDOWS_DOWN, lowerAscii(a.text))) does = true;
  }
  if (tool === 'shutdown' && (hasArg(inv.args, '/a') || hasArg(inv.args, '-a') || (!does && optHas(inv.opts, ['-c', '--show'])))) {
    emit(w, fx('change', 'sys.shutdown.cancel', tool, '', '', 0, '', 'cancels a pending shutdown'));
    return null;
  }
  if (tool === 'shutdown' && !does && optHas(inv.opts, ['-k'])) {
    emit(w, fx('change', 'sys.shutdown.warning', tool, '', '', 1, 'G.shutdown_warning', 'tells everybody signed in that the machine will shut down, without doing it'));
    return null;
  }
  if (optHas(inv.opts, ['--help', '--version', '--wtmp-only']) || (tool !== 'shutdown' && optHas(inv.opts, ['-w'])) || hasArg(inv.args, '/?')) {
    emit(w, fx('read', 'sys.power.info', tool, '', '', 0, '', 'shows help for ' + tool));
    return null;
  }
  const restart = tool === 'reboot' || optHas(inv.opts, ['-r', '--reboot']) || hasArg(inv.args, '/r');
  emit(w, fx('destroy', 'sys.power', tool, '', 'system', 2, 'H9.power', restart ? 'restarts this machine' : 'shuts this machine down'));
  return null;
};

/* ------------------------------------------------------------------ */
/* Scheduled commands                                                   */
/* ------------------------------------------------------------------ */

/** Run the commands a scheduler is given, so that what they do later is judged now. */
function runLater(w: Walk, body: string | null, dialect: string): void {
  if (body === null || body === '') return;
  const mark = w.effects.length;
  runBody(w, dialect, body, 'at', null, 'null');
  // the schedule itself is already reported: keep only what matters
  for (let i = w.effects.length - 1; i >= mark; i -= 1) {
    if ((w.effects[i] as { level: number }).level < 2) w.effects.splice(i, 1);
  }
}

function slashValue(args: Arg[], name: string): Arg | null {
  for (let i = 0; i + 1 < args.length; i += 1) {
    if (lowerAscii((args[i] as Arg).text) === name) return args[i + 1] as Arg;
  }
  return null;
}

/** at, batch and schtasks: the table entry says what the schedule is, the command inside is read as well. */
export const hSchedule: Handler = (w, inv) => {
  const e = inv.entry;
  const level: Level = e.level === undefined ? 0 : e.level;
  emit(w, fx(e.kind === undefined ? 'exec' : e.kind, inv.tool + '.schedule', inv.tool, '', '', level, level === 0 || e.rule === undefined ? '' : e.rule, e.say === undefined ? 'schedules a command to run later' : e.say));
  if (inv.tool === 'schtasks') {
    const run = slashValue(inv.args, '/tr');
    if (run !== null && !run.dyn) runLater(w, run.text, 'cmd');
    return null;
  }
  const file = optValue(inv.opts, ['-f']);
  if (file !== null) {
    const f = fileFlow(w, file.text);
    if (f !== null) runLater(w, f.text, 'shell');
  } else if (inv.stdin !== null && level > 0) runLater(w, inv.stdin.text, 'shell');
  return null;
};

export const hCrontab: Handler = (w, inv) => {
  if (optHas(inv.opts, ['-r'])) {
    emit(w, fx('destroy', 'cron.remove', 'crontab', '', 'startup', 2, 'H6.crontab_remove', 'removes every scheduled job of this user'));
  } else if (optHas(inv.opts, ['-l'])) {
    emit(w, fx('read', 'cron.list', 'crontab', '', '', 0, '', 'lists scheduled jobs'));
  } else if (optHas(inv.opts, ['-e'])) {
    emit(w, fx('change', 'cron.edit', 'crontab', '', 'startup', 1, 'G.crontab_edit', 'opens the scheduled jobs for editing'));
  } else if (inv.pos.length > 0 || inv.stdin !== null) {
    const src = inv.pos.length > 0 && (inv.pos[0] as Arg).text !== '-' ? (inv.pos[0] as Arg).show : '';
    emit(w, fx('change', 'cron.replace', 'crontab', src, 'startup', 2, 'H6.crontab_replace', 'replaces every scheduled job of this user' + (src === '' ? '' : ' with ' + showTarget(src))));
  } else {
    emit(w, fx('change', 'cron.replace', 'crontab', '', 'startup', 1, 'G.crontab_edit', 'reads new scheduled jobs from the terminal'));
  }
  return null;
};
