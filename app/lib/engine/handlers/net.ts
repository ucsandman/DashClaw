/**
 * curl, wget and netcat.
 * port: hooks/dashclaw_engine/handlers/net.py
 */
import { classifyHost } from '../paths';
import type { EffectKind, Level } from '../types';
import { baseName, emit, fx, joinShow, joinText, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, optValues, showTarget } from '../util';
import type { Arg, Flow, Handler } from '../util';
import { flowIntoSink, pathClass, PAY_RE, putFile, sayV, secretSource, upperAscii, writeVerdict } from './common';

const CURL_DATA = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '--form-string'];
const CURL_FORM = ['-F', '--form'];
const CURL_UPLOAD = ['-T', '--upload-file'];

/** A request value that is read from a file: "@path", "name=@path", "name=<path". Returns the path or ''. */
function fileRef(text: string, form: boolean): string {
  if (!form) {
    if (text.startsWith('@')) return text.slice(1);
    const at = text.indexOf('=@');
    return at > 0 ? text.slice(at + 2) : '';
  }
  const eq = text.indexOf('=');
  if (eq < 0) return '';
  const v = text.slice(eq + 1);
  if (!v.startsWith('@') && !v.startsWith('<')) return '';
  const semi = v.indexOf(';');
  return semi < 0 ? v.slice(1) : v.slice(1, semi);
}

export const hCurl: Handler = (w, inv) => {
  const tool = inv.tool;
  const wget = tool === 'wget';
  const urls: Arg[] = optValues(inv.opts, ['--url']);
  for (const p of inv.pos) urls.push(p);
  const first = urls.length > 0 ? (urls[0] as Arg) : null;
  const target = first === null ? '' : first.show;
  const hostCls = first === null || first.text.charAt(0) === '$' ? 'remote_host' : classifyHost(first.text);
  if (optHas(inv.opts, ['--help', '--version', '-V', '--manual'])) {
    emit(w, fx('read', tool + '.info', tool, '', '', 0, '', 'shows help for ' + tool));
    return null;
  }
  let method = '';
  const m = optValue(inv.opts, wget ? ['--method'] : ['-X', '--request']);
  if (m !== null) method = upperAscii(m.text);
  const data = optValues(inv.opts, wget ? ['--post-data', '--body-data'] : CURL_DATA);
  const forms = wget ? [] : optValues(inv.opts, CURL_FORM);
  const uploads = optValues(inv.opts, wget ? ['--post-file', '--body-file'] : CURL_UPLOAD);
  const sends = data.length > 0 || forms.length > 0 || uploads.length > 0;
  if (method === '') method = sends ? (uploads.length > 0 && !wget ? 'PUT' : 'POST') : optHas(inv.opts, ['-I', '--head', '--spider']) ? 'HEAD' : 'GET';
  const writes = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

  // local files handed to the request
  let flow: Flow | null = null;
  let uploadsFile = false;
  for (const v of data) {
    if (v.flow !== null && v.flow.secret !== '') flow = mergeFlow(flow, v.flow);
    const ref = fileRef(v.text, false);
    if (ref === '-') flow = mergeFlow(flow, inv.stdin);
    else if (ref !== '') {
      uploadsFile = true;
      flow = mergeFlow(flow, secretSource(w, mkArg(ref), tool));
    }
  }
  for (const v of forms) {
    if (v.flow !== null && v.flow.secret !== '') flow = mergeFlow(flow, v.flow);
    const ref = fileRef(v.text, true);
    if (ref === '-') flow = mergeFlow(flow, inv.stdin);
    else if (ref !== '') {
      uploadsFile = true;
      flow = mergeFlow(flow, secretSource(w, mkArg(ref), tool));
    }
  }
  for (const v of uploads) {
    uploadsFile = true;
    if (v.text === '-' || v.text === '.') flow = mergeFlow(flow, inv.stdin);
    else flow = mergeFlow(flow, secretSource(w, v, tool));
  }
  for (const a of inv.args) {
    if (a.flow !== null && a.flow.secret !== '') flow = mergeFlow(flow, a.flow);
  }

  if (first !== null && first.text.startsWith('file://')) {
    const src = secretSource(w, mkArg(first.text.slice(7)), tool);
    if (src !== null) return src;
  }
  let level: Level = 0;
  let rule = '';
  let kind: EffectKind = writes ? 'send' : 'read';
  const where = target === '' ? 'a URL' : showTarget(target);
  let say = writes ? 'sends a ' + method + ' request to ' + where : (method === 'HEAD' ? 'checks ' : 'fetches ') + where;
  if (writes && hostCls !== 'local_host') {
    if (first !== null && PAY_RE.test(first.text)) {
      level = 2;
      rule = 'H7.payment';
      kind = 'spend';
      say = 'sends a ' + method + ' request to the payment endpoint ' + where;
    } else if (method === 'DELETE') {
      level = 1;
      rule = 'G.http_delete';
    } else if (uploadsFile && hostCls === 'paste_host') {
      level = 1;
      rule = 'G.paste_upload';
      say = 'uploads a file to the public sharing host ' + where;
    }
  }
  const e = emit(w, fx(kind, writes ? 'net.send' : 'net.fetch', tool, target, hostCls, level, rule, say));
  if (flow !== null && flow.secret !== '') flowIntoSink(w, flow, e, where);

  // where the response goes
  const outFile = optValue(inv.opts, wget ? ['-O', '--output-document'] : ['-o', '--output']);
  const net = mkFlow();
  net.net = target;
  net.netClass = hostCls;
  if (outFile !== null && outFile.text !== '-') {
    const cls = pathClass(w, outFile);
    const v = writeVerdict(cls);
    if (v.level > 0) emit(w, fx('change', 'fs.write', tool, outFile.show, cls, v.level, v.rule, sayV(v, 'saves a download over', outFile.show)));
    else if (e.level === 0) e.say += ' and saves it to ' + showTarget(outFile.show);
    putFile(w, outFile.text, net);
    return null;
  }
  if (wget ? outFile === null : optHas(inv.opts, ['-O', '--remote-name', '--remote-name-all'])) {
    if (first !== null) {
      const name = baseName(first.text.split('?')[0] as string);
      if (name !== '') {
        putFile(w, name, net);
      }
    }
    if (wget && e.level === 0 && !writes && method !== 'HEAD') e.say = 'downloads ' + where;
    return null;
  }
  return net;
};

export const hNc: Handler = (w, inv) => {
  const tool = inv.tool;
  const listen = optHas(inv.opts, ['-l', '--listen']);
  const host = inv.pos.length > 0 ? (inv.pos[0] as Arg) : null;
  const target = host === null ? '' : joinShow(inv.pos);
  const hostCls = host === null ? '' : classifyHost(host.text);
  if (tool === 'socat') {
    const all = lowerAscii(joinText(inv.args));
    if ((all.indexOf('exec:') >= 0 || all.indexOf('system:') >= 0) && (all.indexOf('tcp') >= 0 || all.indexOf('udp') >= 0 || all.indexOf('openssl') >= 0)) {
      emit(w, fx('exec', 'net.reverse_shell', tool, target, hostCls, 2, 'H8.reverse_shell', 'connects a program to the network, which gives remote control of this machine'));
      return null;
    }
    const e = emit(w, fx('send', 'net.connect', tool, target, '', 1, 'G.raw_socket', 'relays data between two endpoints with socat'));
    if (inv.stdin !== null && inv.stdin.secret !== '') flowIntoSink(w, inv.stdin, e, '');
    return null;
  }
  if (optHas(inv.opts, ['-e', '--exec', '-c', '--sh-exec', '--lua-exec'])) {
    emit(w, fx('exec', 'net.reverse_shell', tool, target, hostCls, 2, 'H8.reverse_shell', 'connects a shell to the network, which gives remote control of this machine'));
    return null;
  }
  if (listen) {
    emit(w, fx('send', 'net.listen', tool, target, '', 1, 'G.listener', 'listens for network connections'));
    return inv.out === 'pipe' ? mkFlow() : null;
  }
  const probe = optHas(inv.opts, ['-z']);
  const say = target === '' ? 'opens a network connection' : probe ? 'checks whether ' + showTarget(target) + ' accepts connections' : 'opens a network connection to ' + showTarget(target);
  const e = emit(w, fx(probe ? 'read' : 'send', 'net.connect', tool, target, hostCls, 0, '', say));
  if (inv.stdin !== null && inv.stdin.secret !== '') flowIntoSink(w, inv.stdin, e, showTarget(target));
  if (inv.out === 'pipe' && !probe) {
    const net = mkFlow();
    net.net = target;
    net.netClass = hostCls === '' ? 'remote_host' : hostCls;
    return net;
  }
  return null;
};
