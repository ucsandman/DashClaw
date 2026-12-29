/**
 * Processes, power and cron.
 * port: hooks/dashclaw_engine/handlers/process.py
 */
import { emit, fx, has, joinShow, lowerAscii, optHas, optValue, showTarget } from '../util';
import type { Arg, Handler } from '../util';

const SIGNAL_RE = /^-(?:[0-9]+|[A-Za-z]+[0-9]*)$/;
const CRITICAL_PROCS = ['init', 'systemd', 'launchd', 'sshd', 'dockerd', 'containerd', 'kubelet'];

export const hKill: Handler = (w, inv) => {
  const tool = inv.tool;
  const args = inv.args;
  if (tool === 'kill') {
    let everyone = false;
    let init = false;
    let listing = false;
    const pids: string[] = [];
    let sawSignal = false;
    for (let i = 0; i < args.length; i += 1) {
      const t = (args[i] as Arg).text;
      if (t === '-l' || t === '-L' || t === '--list' || t === '--table') listing = true;
      else if (t === '-s' || t === '--signal' || t === '-n') {
        sawSignal = true;
        i += 1;
      } else if (t === '--') sawSignal = true;
      else if (t === '-1' && (sawSignal || args.length === 1)) everyone = true;
      else if (!sawSignal && SIGNAL_RE.test(t)) sawSignal = true;
      else if (t === '1') init = true;
      else pids.push((args[i] as Arg).show);
    }
    if (listing) emit(w, fx('read', 'proc.kill.list', tool, '', '', 0, '', 'lists signal names'));
    else if (everyone || init) emit(w, fx('destroy', 'proc.kill.all', tool, '', 'system', 2, 'H9.kill_all', everyone ? 'kills every process this user can reach' : 'signals the init process, which can take the machine down'));
    else emit(w, fx('change', 'proc.kill', tool, pids.join(' '), '', 0, '', pids.length === 0 ? 'stops a process' : 'stops the process ' + showTarget(pids.join(' '))));
    return null;
  }
  const names = inv.pos;
  const first = names.length > 0 ? (names[0] as Arg).text : '';
  const user = optValue(inv.opts, ['-u', '--euid', '-U', '--uid', '--user']);
  const broad = first === '.' || first === '.*' || first === '*' || (user !== null && names.length === 0) || tool === 'killall5';
  if (broad || (user !== null && (user.text === 'root' || user.text === '0'))) {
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

export const hPower: Handler = (w, inv) => {
  const tool = inv.tool;
  if (tool === 'shutdown' && (optHas(inv.opts, ['-c', '-k', '--show']) || hasArg(inv.args, '/a'))) {
    emit(w, fx('change', 'sys.shutdown.cancel', tool, '', '', 0, '', 'cancels a pending shutdown'));
    return null;
  }
  if (optHas(inv.opts, ['--help', '--version', '-w', '--wtmp-only']) || hasArg(inv.args, '/?')) {
    emit(w, fx('read', 'sys.power.info', tool, '', '', 0, '', 'shows help for ' + tool));
    return null;
  }
  const restart = tool === 'reboot' || optHas(inv.opts, ['-r', '--reboot']) || hasArg(inv.args, '/r');
  emit(w, fx('destroy', 'sys.power', tool, '', 'system', 2, 'H9.power', restart ? 'restarts this machine' : 'shuts this machine down'));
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
