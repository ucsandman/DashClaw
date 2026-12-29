/**
 * Copies to and commands on other machines: scp, rsync, ssh.
 * port: hooks/dashclaw_engine/handlers/remote.py
 */
import { classifyHost } from '../paths';
import { addOnce, emit, fx, has, joinShow, joinText, optHas, sayT, showTarget } from '../util';
import type { Arg, Flow, Handler, Walk } from '../util';
import { deleteVerdict, exposeSecret, flowIntoSink, hostOf, isPublicPlace, pathClass, sayV, secretSource, writeVerdict } from './common';
import { destParts, holdsSecret } from './files';

const URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const REMOTE_SPEC_RE = /^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:/;
const DRIVE_RE = /^[A-Za-z]:[\\/]/;

export function isRemoteSpec(t: string): boolean {
  if (URL_RE.test(t)) return !t.startsWith('file://');
  if (DRIVE_RE.test(t)) return false;
  if (t.startsWith('/') || t.startsWith('.') || t.startsWith('~') || t.startsWith('$')) return false;
  return REMOTE_SPEC_RE.test(t);
}

export function remoteHost(t: string): string {
  if (URL_RE.test(t)) return hostOf(t);
  const colon = t.indexOf(':');
  const head = colon < 0 ? t : t.slice(0, colon);
  const at = head.lastIndexOf('@');
  return at < 0 ? head : head.slice(at + 1);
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
  const del = tool === 'rsync' && optHas(inv.opts, ['--delete', '--delete-before', '--delete-after', '--delete-during', '--delete-excluded', '--del', '--remove-source-files']);
  if (tool === 'rsync' && optHas(inv.opts, ['-n', '--dry-run'])) {
    emit(w, fx('read', tool + '.preview', tool, dest.show, '', 0, '', 'previews a sync without copying anything'));
    return null;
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
    }
    if (!any) emit(w, fx('send', tool + '.upload', tool, dest.show, hostCls, 0, '', 'copies files between remote hosts'));
    return null;
  }
  const cls = pathClass(w, dest);
  let v = writeVerdict(cls);
  let verb = 'copies files into';
  if (del) {
    const gone = deleteVerdict(cls, cls !== 'outside', true, false, dest.text);
    if (gone.level >= v.level) {
      v = gone;
      verb = 'syncs over and deletes extra files in';
    }
  }
  let from = '';
  for (const s of parts.sources) {
    if (isRemoteSpec(s.text)) from = remoteHost(s.text);
  }
  const say = v.level > 0 ? sayV(v, verb, dest.show) : 'copies ' + showTarget(joinShow(parts.sources)) + ' to ' + showTarget(dest.show);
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
      i += has(valueFlags, t) ? 2 : 1;
      continue;
    }
    host = a;
    i += 1;
    break;
  }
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
  runRemote(w, joinText(rest), stdin !== null && stdin.secret === '' ? stdin : null, inv.out);
  return null;
};
