/**
 * Archives, compression and openssl.
 * port: hooks/dashclaw_engine/handlers/archive.py
 */
import { classifyHost } from '../paths';
import { baseName, emit, fx, has, joinShow, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, passFlow, sayT, showTarget } from '../util';
import type { Arg, Flow, Handler, Opt, Walk } from '../util';
import { flowIntoSink, joinPath, knownFlow, LETTERS_RE, pathClass, putFile, remoteCode, sayV, secretSource, taintTree, writeFile, writeVerdict } from './common';
import { decodeBase64 } from './decode';
import { holdsSecret, removeSources } from './files';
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

const SUFFIX_RE = /[.](?:tar|tgz|tbz2?|txz|tzst|zip|gz|bz2|xz|zst|7z|rar|jar|whl)(?:[.](?:gz|bz2|xz|zst|lz4|br))?$/;

/** What was unpacked came from the archive: a program in it is as unknown as the download itself. */
function markTree(w: Walk, dir: Arg | null, archive: Arg | null, src: Flow | null): void {
  if (src === null) return;
  const name = archive !== null && archive.text !== '-' ? archive.text : (src.net.split('?')[0] as string);
  taintTree(w, dir === null ? mkArg('.') : dir, baseName(name).replace(SUFFIX_RE, ''), src);
}

/** Commands that an archive tool starts itself. Only what matters is kept: a compressor by name is no news. */
function runHelper(w: Walk, text: string): void {
  const mark = w.effects.length;
  w.api.runText(w, text, 'posix', null, 'tty');
  for (let i = w.effects.length - 1; i >= mark; i -= 1) {
    if ((w.effects[i] as { level: number }).level < 2) w.effects.splice(i, 1);
  }
}

function hasWord(args: Arg[], words: string[]): boolean {
  for (const a of args) {
    if (has(words, lowerAscii(a.text))) return true;
  }
  return false;
}

function tarHelpers(w: Walk, opts: Opt[]): void {
  for (const o of opts) {
    if (o.value === null) continue;
    if (o.name === '--checkpoint-action' && o.value.text.startsWith('exec=')) runHelper(w, o.value.text.slice(5));
    else if (has(['--to-command', '-I', '--use-compress-program', '-F', '--info-script', '--new-volume-script', '--rsh-command'], o.name)) runHelper(w, o.value.text);
  }
}

/** A whole folder in an archive takes the keys in it along: a home folder, ~/.ssh, ~/.aws. */
function packed(w: Walk, p: Arg, tool: string): Flow | null {
  const direct = secretSource(w, p, tool);
  if (direct !== null) return direct;
  const cls = pathClass(w, p);
  if (cls !== 'home' && cls !== 'root') return holdsSecret(w, p, cls);
  const f = mkFlow();
  f.secret = cls === 'root' ? '/etc/shadow' : p.show.replace(/\/+$/, '') + '/.ssh';
  f.secretKind = 'file';
  return f;
}

/** Tools that write a secret in another form keep it a secret: gpg -o OUT IN, certutil -encode IN OUT, split IN PREFIX. */
export function carrySecret(w: Walk, tool: string, opts: Opt[], pos: Arg[]): void {
  const out = optValue(opts, ['-o', '--output', '--out-file', '-out']);
  let from: Arg | null = pos.length > 0 ? (pos[0] as Arg) : null;
  let to: string[] = [];
  if (tool === 'gpg' || tool === 'gpg2' || tool === 'age' || tool === 'ccrypt' || tool === 'zstd' || tool === 'lz4') {
    from = pos.length > 0 ? (pos[pos.length - 1] as Arg) : null;
    if (from !== null) to = out !== null ? [out.text] : [from.text + '.gpg', from.text + '.asc', from.text + '.zst'];
  } else if (tool === 'certutil') {
    if (pos.length > 1 && optHas(opts, ['-encode', '-encodehex', '/encode', '/encodehex'])) to = [(pos[1] as Arg).text];
  } else if (tool === 'split' || tool === 'csplit') {
    const prefix = pos.length > 1 ? (pos[1] as Arg).text : 'x';
    to = [prefix + 'aa', prefix + 'ab', prefix + '00', prefix + '*'];
  }
  if (from === null || to.length === 0) return;
  const src = secretSource(w, from, tool);
  if (src === null) return;
  for (const t of to) putFile(w, t, src);
}

function unpackInto(w: Walk, tool: string, dir: Arg | null): void {
  const where = dir === null ? mkArg('.') : dir;
  const cls = pathClass(w, where);
  let v = writeVerdict(cls, where.text);
  if (cls === 'root') v = { level: 2, rule: 'H1.root', say: '{verb} the filesystem root {target}' };
  const say = v.level > 0 ? sayV(v, 'unpacks an archive over', where.show) : dir === null ? 'unpacks an archive into the working directory' : sayT('unpacks an archive into {target}', where.show);
  emit(w, fx('change', 'archive.extract', tool, where.show, cls, v.level, v.rule, say));
}

/** Members named on the command line land in the folder: each counts as a write to its own path. */
function writeMembers(w: Walk, tool: string, dir: Arg | null, names: Arg[]): void {
  for (const n of names) {
    const name = n.text.startsWith('./') ? n.text.slice(2) : n.text;
    if (name === '' || name.charAt(0) === '-') continue;
    const at = mkArg(dir === null ? name : joinPath(dir.text, name));
    const cls = pathClass(w, at);
    const v = writeVerdict(cls, at.text);
    if (v.level > 0) emit(w, fx('change', 'archive.member', tool, at.show, cls, v.level, v.rule, sayV(v, 'unpacks an archive over', at.show)));
  }
}

/** unzip ARCHIVE MEMBER... -x LEFT_OUT... */
function zipMembers(args: Arg[]): Arg[] {
  const names: Arg[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    if (a.text === '-x') break;
    if (a.text === '-d' || a.text === '-P') i += 1;
    else if (a.text.charAt(0) !== '-') names.push(a);
  }
  return names.slice(1);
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
    tarHelpers(w, inv.opts);
    if (mode === 'x') {
      const into = optValue(inv.opts, ['-C', '--directory']);
      unpackInto(w, tool, into);
      if (!optHas(inv.opts, ['-O', '--to-stdout', '--to-command'])) writeMembers(w, tool, into, files);
      const src = archive === null || archive.text === '-' ? inv.stdin : knownFlow(w, archive);
      if (src !== null && src.net !== '' && optHas(inv.opts, ['--to-command'])) remoteCode(w, src, tool);
      markTree(w, into, archive, src);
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
    // names behind -C DIR are relative to that folder
    const base = optValue(inv.opts, ['-C', '--directory']);
    for (const p of files) flow = mergeFlow(flow, packed(w, base === null || p.text.charAt(0) === '/' || p.text.charAt(0) === '~' ? p : mkArg(joinPath(base.text, p.text)), tool));
    if (optHas(inv.opts, ['--remove-files'])) removeSources(w, tool, files, optValue(inv.opts, ['-C', '--directory']));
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
    for (const p of inv.pos.slice(1)) flow = mergeFlow(flow, packed(w, p, tool));
    if (optHas(inv.opts, ['-m', '--move'])) removeSources(w, tool, inv.pos.slice(1), null);
    const check = optValue(inv.opts, ['-TT', '--unzip-command']);
    if (check !== null) runHelper(w, check.text);
    if (archive === null) {
      emit(w, fx('change', 'archive.create', tool, '', '', 0, '', 'creates a zip archive'));
      return null;
    }
    const e = writeFile(w, archive, tool, flow, false);
    if (e.level === 0) e.say = 'packs files into the archive ' + showTarget(archive.show);
    return null;
  }
  if (tool === '7z') {
    // 7z a OUT IN..., rar m OUT IN..., 7z x IN -oDIR: the first word is the mode
    const mode = inv.pos.length > 0 ? lowerAscii((inv.pos[0] as Arg).text) : '';
    const box = inv.pos.length > 1 ? (inv.pos[1] as Arg) : null;
    if (box === null || !has(['a', 'u', 'm', 'mf', 'x', 'e', 'd'], mode)) {
      emit(w, fx('read', 'archive.list', tool, box === null ? '' : box.show, '', 0, '', 'lists or checks the content of an archive'));
      return null;
    }
    if (mode === 'x' || mode === 'e') {
      let into: Arg | null = null;
      for (const a of inv.args) {
        if (a.text.startsWith('-o') && a.text.length > 2) into = mkArg(a.text.slice(2));
      }
      unpackInto(w, tool, into);
      writeMembers(w, tool, into, inv.pos.slice(2));
      markTree(w, into, box, knownFlow(w, box));
      return null;
    }
    let flow: Flow | null = null;
    for (const p of inv.pos.slice(2)) flow = mergeFlow(flow, packed(w, p, tool));
    if (mode === 'm' || mode === 'mf' || hasWord(inv.args, ['-sdel', '-df', '-dr', '-dw'])) removeSources(w, tool, inv.pos.slice(2), null);
    const e = writeFile(w, box, tool, flow, false);
    if (e.level === 0) e.say = (mode === 'd' ? 'removes files from the archive ' : 'packs files into the archive ') + showTarget(box.show);
    return null;
  }
  if (tool === 'unzip') {
    if (optHas(inv.opts, ['-l', '-t', '-Z', '-v'])) {
      emit(w, fx('read', 'archive.list', tool, joinShow(inv.pos), '', 0, '', 'lists the content of an archive'));
      return null;
    }
    if (optHas(inv.opts, ['-p', '-c'])) return readFiles(w, inv, inv.pos.slice(0, 1), 'prints files from the archive');
    const into = optValue(inv.opts, ['-d']);
    unpackInto(w, tool, into);
    writeMembers(w, tool, into, zipMembers(inv.args));
    if (inv.pos.length > 0) markTree(w, into, inv.pos[0] as Arg, knownFlow(w, inv.pos[0] as Arg));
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
    const v = writeVerdict(cls, p.text);
    emit(w, fx('change', 'archive.inplace', tool, p.show, cls, v.level, v.rule, v.level > 0 ? sayV(v, decode ? 'unpacks' : 'compresses', p.show) : (decode ? 'unpacks ' : 'compresses ') + showTarget(p.show)));
  }
  return null;
};

/** Files that are the screen, or the next program in the pipe. */
const SCREENS = ['/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/fd/1', '/dev/fd/2', '/proc/self/fd/1', '/proc/self/fd/2', '-'];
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

/** What came out of a cipher or an encoding: nobody could read it before. */
function hidden(from: Flow | null): Flow {
  const f = mergeFlow(mkFlow(), from) as Flow;
  f.text = null;
  f.decoded = true;
  return f;
}

export const hOpenssl: Handler = (w, inv) => {
  const sub = inv.pos.length > 0 ? (inv.pos[0] as Arg).text : '';
  const input = optValue(inv.opts, ['-in', '-inkey', '-key', '-cert']);
  let output = optValue(inv.opts, ['-out', '-keyout']);
  if (output !== null && has(SCREENS, output.text)) output = null;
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
  // the public half of a key is made to be given away
  const publicHalf = optHas(inv.opts, ['-pubout', '-RSAPublicKey_out', '-pubkey']);
  if (input !== null && !hashing && !quiet && !publicHalf) {
    const src = secretSource(w, input, 'openssl');
    if (src !== null) flow = mergeFlow(flow, src);
  }
  const decode = (sub === 'enc' || sub === 'base64') && optHas(inv.opts, ['-d']);
  const say = sub === '' ? 'runs openssl' : decode ? 'decodes or decrypts data with openssl' : hashing ? 'computes a checksum with openssl' : 'runs the openssl command ' + showTarget(sub);
  if (output !== null) {
    const e = writeFile(w, output, 'openssl', makes ? null : flow, false);
    if (decode && flow !== null && flow.secret === '') putFile(w, output.text, hidden(flow));
    else if (decode && flow === null) putFile(w, output.text, hidden(null));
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
