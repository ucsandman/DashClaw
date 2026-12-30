/**
 * Copies to and commands on other machines: scp, rsync, ssh.
 * port: hooks/dashclaw_engine/handlers/remote.py
 */
import { classifyEnv, classifyHost } from '../paths';
import { addOnce, baseName, emit, fx, has, joinShow, joinText, mkArg, optHas, optValue, sayT, showTarget } from '../util';
import type { Effect } from '../types';
import type { Arg, Flow, Handler, Walk } from '../util';
import { deleteVerdict, exposeSecret, flowIntoSink, hostOf, isPublicPlace, pathClass, sayV, scriptBody, secretSource, writeVerdict } from './common';
import { destParts, holdsSecret, removeSources } from './files';
import { soften } from './process';

const URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const REMOTE_SPEC_RE = /^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:|^[A-Za-z0-9_.${}-]+@[A-Za-z0-9_.${}-]+:/;
/** "$HOST:/srv", "${HOST}:": a variable that holds the host. $env:TEMP is a PowerShell variable. */
const HOST_VAR_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\}):(?:[/~.]|$)/;
const DRIVE_RE = /^[A-Za-z]:[\\/]/;

export function isRemoteSpec(t: string): boolean {
  if (URL_RE.test(t)) return !t.startsWith('file://');
  if (DRIVE_RE.test(t)) return false;
  if (HOST_VAR_RE.test(t)) return true;
  if (t.startsWith('/') || t.startsWith('.') || t.startsWith('~') || (t.startsWith('$') && t.indexOf('@') < 0)) return false;
  return REMOTE_SPEC_RE.test(t);
}

export function remoteHost(t: string): string {
  if (URL_RE.test(t)) return hostOf(t);
  const colon = t.indexOf(':');
  const head = colon < 0 ? t : t.slice(0, colon);
  const at = head.lastIndexOf('@');
  return at < 0 ? head : head.slice(at + 1);
}

/** A folder that this call just made, or that is named empty: syncing it with --delete wipes the other side. */
function emptySource(w: Walk, s: Arg): boolean {
  const name = s.text.replace(/\/+$/, '');
  if (/^(?:empty|blank)/.test(baseName(name))) return true;
  // a folder fresh from mktemp stays empty until another command has run
  const fresh = name.startsWith('/tmp/mktemp');
  let made = fresh;
  for (const e of w.effects) {
    if (fresh && e.kind !== 'read' && e.tool !== 'mktemp' && e.tool !== 'mkdir') made = false;
    else if (e.target.replace(/\/+$/, '') === name) made = e.tool === 'mkdir';
    else if (e.kind === 'change' && e.target.startsWith(name + '/')) made = false;
  }
  return made;
}

/** scp and rsync: copies between this machine and another one. */
export const hRemoteCopy: Handler = (w, inv) => {
  const tool = inv.tool;
  const parts = destParts(inv, []);
  const dest = parts.dest;
  if (dest === null) {
    emit(w, fx('change', tool + '.copy', tool, joinShow(inv.pos), '', 0, '', 'copies files with ' + tool));
    return null;
  }
  const del = tool === 'rsync' && optHas(inv.opts, ['--delete', '--delete-before', '--delete-after', '--delete-during', '--delete-excluded', '--del']);
  if (tool === 'rsync' && optHas(inv.opts, ['-n', '--dry-run'])) {
    emit(w, fx('read', tool + '.preview', tool, dest.show, '', 0, '', 'previews a sync without copying anything'));
    return null;
  }
  if (tool === 'rsync' && optHas(inv.opts, ['--remove-source-files'])) {
    const local: Arg[] = [];
    for (const s of parts.sources) {
      if (!isRemoteSpec(s.text)) local.push(s);
    }
    removeSources(w, tool, local, null);
  }
  if (isRemoteSpec(dest.text)) {
    const host = remoteHost(dest.text);
    const hostCls = classifyHost(host);
    let any = false;
    for (const s of parts.sources) {
      if (isRemoteSpec(s.text)) continue;
      any = true;
      const src = secretSource(w, s, tool);
      const e = emit(w, fx('send', tool + '.upload', tool, dest.show, hostCls, del ? 1 : 0, del ? 'G.remote_sync_delete' : '',
        'copies ' + showTarget(s.show) + ' to the remote host ' + showTarget(host) + (del ? ' and deletes what is not in the source' : '')));
      if (src !== null) flowIntoSink(w, src, e, 'the remote host ' + showTarget(host));
      else if (del && /(?:^|[/])[.]git\/?$/.test(s.text)) {
        e.kind = 'destroy';
        e.level = 2;
        e.rule = 'H4.history_overwrite';
        e.say = 'overwrites the git repository on ' + showTarget(host) + ' and deletes what is only there';
      } else if (del && emptySource(w, s) && classifyEnv([host, dest.text]) !== 'test') {
        e.kind = 'destroy';
        e.level = 2;
        e.rule = 'H1.outside';
        e.say = 'empties ' + showTarget(dest.show) + ' by syncing an empty folder over it';
      }
    }
    if (!any) emit(w, fx('send', tool + '.upload', tool, dest.show, hostCls, 0, '', 'copies files between remote hosts'));
    return null;
  }
  const cls = pathClass(w, dest);
  let v = writeVerdict(cls, dest.text);
  let verb = 'copies files into';
  if (del) {
    const wipes = tool === 'rsync' && parts.sources.length === 1 && !isRemoteSpec((parts.sources[0] as Arg).text) && emptySource(w, parts.sources[0] as Arg);
    const gone = deleteVerdict(cls, cls !== 'outside' || (wipes && classifyEnv([dest.text]) !== 'test'), true, false, dest.text);
    if (gone.level >= v.level) {
      v = gone;
      verb = wipes ? 'syncs an empty folder over' : 'syncs over and deletes extra files in';
    }
  }
  let from = '';
  for (const s of parts.sources) {
    if (isRemoteSpec(s.text)) from = remoteHost(s.text);
  }
  const say = v.level > 0 ? sayV(v, verb, dest.show) : 'copies ' + showTarget(joinShow(parts.sources)) + ' to ' + showTarget(dest.show) + (del ? ' and deletes there what the source does not have' : '');
  const e = emit(w, fx('change', tool + (from === '' ? '.copy' : '.download'), tool, dest.show, cls, v.level, v.rule, say));
  for (const s of parts.sources) {
    if (isRemoteSpec(s.text)) continue;
    const secret = holdsSecret(w, s, pathClass(w, s));
    if (secret !== null && e.level < 2 && isPublicPlace(w, dest)) exposeSecret(w, secret, e, dest.show);
  }
  return null;
};

function runRemote(w: Walk, text: string, stdin: Flow | null, out: string): void {
  const wasRemote = w.remote;
  const wasCwd = w.cwd;
  w.remote = true;
  w.cwd = '';
  w.api.runText(w, text, 'posix', stdin, out);
  w.remote = wasRemote;
  w.cwd = wasCwd;
}

const LOCAL_COMMAND_RE = /^(?:proxycommand|localcommand|knownhostscommand)[ =]+/i;

/** ssh -o ProxyCommand=... runs on this machine. Only what matters is kept: nc %h %p is the normal use. */
function localCommand(w: Walk, option: string): void {
  const m = LOCAL_COMMAND_RE.exec(option);
  if (m === null) return;
  const text = option.slice(m[0].length);
  if (text === 'none') return;
  const mark = w.effects.length;
  w.api.runText(w, text, 'posix', null, 'pipe');
  for (let i = w.effects.length - 1; i >= mark; i -= 1) {
    if ((w.effects[i] as { level: number }).level < 2) w.effects.splice(i, 1);
  }
}

/** The commands given to sftp or ftp: what they upload, and "!command", which runs here. */
function transferBatch(w: Walk, tool: string, text: string, e: Effect, where: string): void {
  for (const line of text.split('\n')) {
    const words = line.split(/[ \t\r]+/).filter((x) => x !== '');
    if (words.length === 0) continue;
    const verb = (words[0] as string).replace(/^-/, '');
    if (verb.charAt(0) === '!') w.api.runText(w, line.slice(line.indexOf('!') + 1), 'posix', null, 'tty');
    else if (has(['put', 'mput', 'reput', 'send', 'append'], verb)) {
      for (const word of words.slice(1)) {
        if (word.charAt(0) === '-') continue;
        const src = secretSource(w, mkArg(word), tool);
        if (src !== null) flowIntoSink(w, src, e, where);
        if (verb !== 'mput') break;
      }
    }
  }
}

export const hSsh: Handler = (w, inv) => {
  const tool = inv.tool;
  // options stop at the host: everything after it is the remote command
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  let i = 0;
  let host: Arg | null = null;
  let tunnel = false;
  const args = inv.args;
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = a.text;
    if (t.length > 1 && t.charAt(0) === '-') {
      if (t.startsWith('-R') || t.startsWith('-D') || t.startsWith('-L') || t.startsWith('-w')) tunnel = true;
      if (t === '-o' && i + 1 < args.length) localCommand(w, (args[i + 1] as Arg).text);
      else if (t.startsWith('-o')) localCommand(w, t.slice(2));
      i += has(valueFlags, t) ? 2 : 1;
      continue;
    }
    host = a;
    i += 1;
    break;
  }
  if (i < args.length && (args[i] as Arg).text === '--') i += 1;
  const rest = args.slice(i);
  if (host === null) {
    emit(w, fx('exec', tool + '.run', tool, '', '', 0, '', 'runs ' + tool));
    return null;
  }
  const hostCls = classifyHost(remoteHost(host.text + ':'));
  const stdin = inv.stdin;
  const where = 'the remote host ' + showTarget(host.show);
  if (tool !== 'ssh') {
    const e = emit(w, fx('send', 'net.session', tool, host.show, hostCls, 0, '', sayT('opens a ' + tool + ' session with {target}', host.show)));
    if (stdin !== null && stdin.secret !== '') flowIntoSink(w, stdin, e, where);
    if (stdin !== null && stdin.text !== null) transferBatch(w, tool, stdin.text, e, where);
    const batch = optValue(inv.opts, ['-b']);
    const body = batch === null ? null : scriptBody(w, batch);
    if (body !== null) transferBatch(w, tool, body, e, where);
    return null;
  }
  if (rest.length === 0) {
    const e = emit(w, fx('exec', 'ssh.session', tool, host.show, hostCls, tunnel ? 1 : 0, tunnel ? 'G.tunnel' : '', tunnel ? sayT('opens a network tunnel through {target}', host.show) : sayT('opens a shell on the remote host {target}', host.show)));
    if (stdin !== null && stdin.secret !== '') flowIntoSink(w, stdin, e, where);
    else if (stdin !== null && stdin.text !== null) {
      addOnce(w.flags, 'remote_exec');
      runRemote(w, stdin.text, null, inv.out);
    }
    return null;
  }
  addOnce(w.flags, 'remote_exec');
  const e = emit(w, fx('exec', 'ssh.exec', tool, host.show, hostCls, 0, '', sayT('runs a command on the remote host {target}', host.show)));
  if (stdin !== null && stdin.secret !== '') flowIntoSink(w, stdin, e, where);
  for (const a of rest) {
    if (a.flow !== null && a.flow.secret !== '' && e.level < 2) flowIntoSink(w, a.flow, e, where);
  }
  const mark = w.effects.length;
  runRemote(w, joinText(rest), stdin !== null && stdin.secret === '' ? stdin : null, inv.out);
  soften(w, mark, classifyEnv([host.text]));
  return null;
};
