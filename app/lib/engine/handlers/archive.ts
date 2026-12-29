/**
 * Archives, compression and openssl.
 * port: hooks/dashclaw_engine/handlers/archive.py
 */
import { classifyHost } from '../paths';
import { emit, fx, has, joinShow, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, passFlow, sayT, showTarget } from '../util';
import type { Arg, Flow, Handler, Opt, Walk } from '../util';
import { flowIntoSink, knownFlow, LETTERS_RE, pathClass, remoteCode, sayV, secretSource, writeFile, writeVerdict } from './common';
import { decodeBase64 } from './decode';
import { readFiles } from './text';
import { isRemoteSpec, remoteHost } from './remote';

const WORD_RE = /^[A-Za-z]+$/;
const TAR_MODES = ['c', 'x', 't', 'r', 'u'];

function tarMode(bundle: string): string {
  for (const c of TAR_MODES) {
    if (bundle.indexOf(c) >= 0) return c;
  }
  return '';
}

function unpackInto(w: Walk, tool: string, dir: Arg | null): void {
  const where = dir === null ? mkArg('.') : dir;
  const cls = pathClass(w, where);
  let v = writeVerdict(cls);
  if (cls === 'root') v = { level: 2, rule: 'H1.root', say: '{verb} the filesystem root {target}' };
  const say = v.level > 0 ? sayV(v, 'unpacks an archive over', where.show) : dir === null ? 'unpacks an archive into the working directory' : sayT('unpacks an archive into {target}', where.show);
  emit(w, fx('change', 'archive.extract', tool, where.show, cls, v.level, v.rule, say));
}

const UNPACKERS = ['gunzip', 'unxz', 'bunzip2', 'unzstd', 'uncompress', 'unlzma'];

export const hArchive: Handler = (w, inv) => {
  const tool = inv.tool;
  if (tool === 'tar' || tool === 'bsdtar' || tool === 'gtar') {
    let mode = '';
    let archive: Arg | null = optValue(inv.opts, ['-f', '--file']);
    let files = inv.pos;
    for (const o of inv.opts) {
      const n = o.name;
      if (n === '--create' || n === '--extract' || n === '--list' || n === '--get' || n === '--append' || n === '--update') {
        mode = n === '--get' ? 'x' : n === '--list' ? 't' : n === '--append' ? 'r' : n.charAt(2);
      } else if (LETTERS_RE.test(n) && mode === '') {
        mode = tarMode(n);
      }
    }
    if (mode === '' && files.length > 0 && WORD_RE.test((files[0] as Arg).text)) {
      // old style bundle without a dash: tar xzf file
      const bundle = (files[0] as Arg).text;
      mode = tarMode(bundle);
      files = files.slice(1);
      if (bundle.indexOf('f') >= 0 && archive === null && files.length > 0) {
        archive = files[0] as Arg;
        files = files.slice(1);
      }
    }
    if (mode === 'x') {
      unpackInto(w, tool, optValue(inv.opts, ['-C', '--directory']));
      const src = archive === null || archive.text === '-' ? inv.stdin : knownFlow(w, archive);
      if (src !== null && src.net !== '' && optHas(inv.opts, ['--to-command'])) remoteCode(w, src, tool);
      return null;
    }
    if (mode === 't') {
      emit(w, fx('read', 'archive.list', tool, archive === null ? '' : archive.show, '', 0, '', 'lists the content of an archive'));
      return null;
    }
    if (mode === '') {
      emit(w, fx('read', 'archive.info', tool, '', '', 0, '', 'runs tar'));
      return null;
    }
    let flow: Flow | null = null;
    for (const p of files) flow = mergeFlow(flow, secretSource(w, p, tool));
    if (archive === null || archive.text === '-') {
      if (flow === null) emit(w, fx('read', 'archive.create', tool, joinShow(files), '', 0, '', 'packs files into an archive stream'));
      return flow === null ? mkFlow() : passFlow(flow);
    }
    if (isRemoteSpec(archive.text)) {
      const host = remoteHost(archive.text);
      const e = emit(w, fx('send', 'archive.remote', tool, archive.show, classifyHost(host), 0, '', sayT('packs files into an archive on the remote host {target}', host)));
      if (flow !== null) flowIntoSink(w, flow, e, 'the remote host ' + showTarget(host));
      return null;
    }
    const e = writeFile(w, archive, tool, flow, false);
    if (e.level === 0) e.say = 'packs ' + showTarget(joinShow(files)) + ' into the archive ' + showTarget(archive.show);
    return null;
  }
  if (tool === 'zip') {
    const archive = inv.pos.length > 0 ? (inv.pos[0] as Arg) : null;
    let flow: Flow | null = null;
    for (const p of inv.pos.slice(1)) flow = mergeFlow(flow, secretSource(w, p, tool));
    if (archive === null) {
      emit(w, fx('change', 'archive.create', tool, '', '', 0, '', 'creates a zip archive'));
      return null;
    }
    const e = writeFile(w, archive, tool, flow, false);
    if (e.level === 0) e.say = 'packs files into the archive ' + showTarget(archive.show);
    return null;
  }
  if (tool === 'unzip') {
    if (optHas(inv.opts, ['-l', '-t', '-Z', '-v'])) {
      emit(w, fx('read', 'archive.list', tool, joinShow(inv.pos), '', 0, '', 'lists the content of an archive'));
      return null;
    }
    if (optHas(inv.opts, ['-p', '-c'])) return readFiles(w, inv, inv.pos.slice(0, 1), 'prints files from the archive');
    unpackInto(w, tool, optValue(inv.opts, ['-d']));
    return null;
  }
  // gzip, gunzip and friends
  const toStdout = optHas(inv.opts, ['-c', '--stdout', '--to-stdout']) || inv.pos.length === 0;
  const decode = has(UNPACKERS, tool) || optHas(inv.opts, ['-d', '--decompress', '--uncompress']);
  if (optHas(inv.opts, ['-l', '--list', '-t', '--test', '--help', '--version'])) {
    emit(w, fx('read', 'archive.list', tool, joinShow(inv.pos), '', 0, '', 'checks a compressed file'));
    return null;
  }
  if (toStdout) {
    const flow = inv.pos.length === 0 ? inv.stdin : readFiles(w, inv, inv.pos, decode ? 'unpacks' : 'compresses');
    if (inv.pos.length === 0 && (flow === null || flow.fx === null)) emit(w, fx('read', 'archive.stream', tool, '', '', 0, '', decode ? 'unpacks compressed data' : 'compresses data'));
    const out = flow === null ? mkFlow() : passFlow(flow);
    if (decode) {
      const marked = out === null ? mkFlow() : out;
      marked.decoded = true;
      return marked;
    }
    return out;
  }
  for (const p of inv.pos) {
    const cls = pathClass(w, p);
    const v = writeVerdict(cls);
    emit(w, fx('change', 'archive.inplace', tool, p.show, cls, v.level, v.rule, v.level > 0 ? sayV(v, decode ? 'unpacks' : 'compresses', p.show) : (decode ? 'unpacks ' : 'compresses ') + showTarget(p.show)));
  }
  return null;
};

const OPENSSL_HASH = ['dgst', 'sha256', 'sha1', 'md5', 'sha512', 'sha384', 'verify'];
const OPENSSL_MAKE = ['genrsa', 'genpkey', 'req', 'ecparam', 'gendsa', 'dhparam', 'rand'];
const CIPHER_PREFIXES = ['-aes', '-des', '-chacha', '-camellia', '-bf', '-rc4', '-aria', '-sm4'];

function hasCipherFlag(opts: Opt[]): boolean {
  for (const o of opts) {
    for (const p of CIPHER_PREFIXES) {
      if (o.name.startsWith(p)) return true;
    }
  }
  return false;
}

export const hOpenssl: Handler = (w, inv) => {
  const sub = inv.pos.length > 0 ? (inv.pos[0] as Arg).text : '';
  const input = optValue(inv.opts, ['-in', '-inkey', '-key', '-cert']);
  const output = optValue(inv.opts, ['-out', '-keyout']);
  let flow: Flow | null = inv.stdin;
  const hashing = has(OPENSSL_HASH, sub);
  const makes = has(OPENSSL_MAKE, sub);
  const quiet = optHas(inv.opts, ['-noout']) && !optHas(inv.opts, ['-text', '-modulus', '-pubout']);
  if (sub === 's_client' || sub === 's_server' || sub === 's_time') {
    const host = optValue(inv.opts, ['-connect']);
    const target = host === null ? '' : host.show;
    const listen = sub === 's_server';
    const e = emit(w, fx('send', 'net.connect', 'openssl', target, host === null ? '' : classifyHost(host.text), listen ? 1 : 0, listen ? 'G.listener' : '',
      listen ? 'opens a TLS listener' : target === '' ? 'opens a TLS connection' : sayT('opens a TLS connection to {target}', target)));
    if (flow !== null && flow.secret !== '') flowIntoSink(w, flow, e, showTarget(target));
    return null;
  }
  if (input !== null && !hashing && !quiet) {
    const src = secretSource(w, input, 'openssl');
    if (src !== null) flow = mergeFlow(flow, src);
  }
  const decode = (sub === 'enc' || sub === 'base64') && optHas(inv.opts, ['-d']);
  const say = sub === '' ? 'runs openssl' : decode ? 'decodes or decrypts data with openssl' : hashing ? 'computes a checksum with openssl' : 'runs the openssl command ' + showTarget(sub);
  if (output !== null) {
    const e = writeFile(w, output, 'openssl', makes ? null : flow, false);
    if (e.level === 0) e.say = say + ' and writes ' + showTarget(output.show);
    return null;
  }
  if (flow === null || flow.fx === null) emit(w, fx(makes ? 'change' : 'read', 'openssl.' + (sub === '' ? 'run' : lowerAscii(sub)), 'openssl', input === null ? '' : input.show, '', 0, '', say));
  if (hashing || quiet) return null;
  if (decode) {
    const out = mkFlow();
    if (flow !== null) {
      out.secret = flow.secret;
      out.secretKind = flow.secretKind;
      out.fx = flow.fx;
      out.net = flow.net;
      out.netClass = flow.netClass;
    }
    out.decoded = true;
    const plain = (sub === 'base64' || optHas(inv.opts, ['-base64', '-a', '-A'])) && !optHas(inv.opts, ['-k', '-K', '-pass', '-pbkdf2']) && !hasCipherFlag(inv.opts);
    out.text = flow !== null && flow.text !== null && plain ? decodeBase64(flow.text) : null;
    return out;
  }
  return passFlow(flow);
};
