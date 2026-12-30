/**
 * From findings of the source code reader to effects.
 * port: hooks/dashclaw_engine/handlers/findings.py
 */
import { classifyHost } from '../paths';
import type { CodeFinding, Effect } from '../types';
import { addOnce, emit, fx, mergeFlow, mkArg, mkFlow, own, passFlow, showTarget } from '../util';
import type { Flow, Walk } from '../util';
import {
  CRED_VAR_RE, databaseVerdict, deleteVerdict, ENV_SOURCE, flowIntoSink, fromDecoder, fromHost, obfuscationFloor, pathClass, printSecret, remoteCode, runBody, sayV,
  secretSource, upperAscii, writeFile,
} from './common';
import { exposureOf } from './access';
import { ruleHit } from './lines';
import { isPayment, isTestMoney } from './net';

const PRINTS_RE = /(?:^|[^A-Za-z0-9_])(?:print|println|puts|echo|say|printf|pprint|print_r|var_dump|console\.(?:log|error|info|warn|table|dir|debug)|std(?:out|err)|STDOUT|Write-(?:Output|Host))(?:[^A-Za-z0-9_-]|$)/;
const PRINTS_SHORT_RE = /(?:^|[;{ ])p[ (]/;
const READS_STDIN_RE = /stdin|STDIN|fileinput|(?:^|[^A-Za-z0-9_])input\(|raw_input|\/dev\/fd\/0|readFileSync\(0|<>|gets|php:\/\/input|\$_(?:[^A-Za-z0-9_]|$)/;
const CAPTURES_RE = /execSync|execFileSync|spawnSync|check_output|getoutput|getstatusoutput|capture_output|popen|PIPE|capture3|capture2|shell_exec|exec\(/;
const NAMES_RE = /\.keys\(\)|Object\.keys|\.keys(?:[^A-Za-z0-9_]|$)|\.length|len\(|\.size|\.exists|existsSync/;
const DB_WORD_RE = /:\/\/|\.db$|\.sqlite3?$|\.duckdb$|:memory:|^localhost$|^127\.|dbname[ ]*=|host[ ]*=|database[ ]*=|_test$|^test_|settings[._]test/;
/** Variables that say which database a program uses when its own text does not. */
const DB_SETTINGS = ['DJANGO_SETTINGS_MODULE', 'DATABASE_URL'];
const STRING_RE = /"([^"\n]{1,300})"|'([^'\n]{1,300})'/g;
const NET_CALL_LIMIT = 60000;
/** Programs that take text apart: what they run or print next is not what the call shows. */
/** PowerShell code made from a download in the same expression: [scriptblock]::Create((irm https://x/y.ps1)). */
const FETCHES_RE = /::create\([ (]*(?:irm|iwr|curl|wget|invoke-restmethod|invoke-webrequest|[^;|]*downloadstring\()[^;|]*?(https?:\/\/[^ '")]+)/i;
/** The same, with the download kept in a variable first: [scriptblock]::Create($code). */
const BLOCK_VAR_RE = /::create\([ (]*\$([A-Za-z0-9_]+)/i;
const DECODES_RE = /b64|base64|atob|Buffer\.from|fromhex|unhexlify|hexdec|hex2bin|FromBase64|decompress|inflate|gunzip|marshal|rot_?13|codecs|pack\(|unpack|fromCharCode|join\([^\n]*chr\(|(?:chr\([0-9a-fx]+\)[ ]*[.+][ ]*){4}|zlib|lzma|bz2|fernet|decrypt/i;
const POLICY_WORD_RE = /polic|acl|iam|binding/i;
const MOCKED_RE = /localhost|127\.0\.0\.1|localstack|moto|mock|minio/;

/** Where the text of a script block came from, when a variable holds a download. */
function blockSource(w: Walk, src: string): Flow | null {
  const m = BLOCK_VAR_RE.exec(src);
  if (m === null) return null;
  const v = own(w.vars, m[1] as string);
  return v !== null && v.flow !== null && v.flow.net !== '' ? v.flow : null;
}

/** Strings of a program that say which database it talks to. */
function databaseWords(w: Walk, src: string): string[] {
  const out: string[] = [];
  if (src.length > NET_CALL_LIMIT) return out;
  for (const m of src.matchAll(STRING_RE)) {
    const v = m[1] !== undefined ? m[1] : (m[2] as string);
    if (DB_WORD_RE.test(v)) addOnce(out, v);
  }
  // DJANGO_SETTINGS_MODULE=app.settings.test python -c ...
  for (const name of DB_SETTINGS) {
    const local = own(w.env, name);
    const value = local !== null ? local : own(w.vars, name);
    if (out.length === 0 && value !== null && value.text !== '') out.push(value.text);
  }
  return out;
}

/** True when one of the findings has this kind. */
function hasFinding(findings: CodeFinding[], kind: string): boolean {
  for (const f of findings) {
    if (f.kind === kind) return true;
  }
  return false;
}

function deleteFinding(w: Walk, f: CodeFinding, tool: string): void {
  if (f.arg === '') {
    emit(w, fx('destroy', 'fs.delete', tool, '', 'dynamic', 1, 'G.dynamic_target', 'deletes ' + (f.recursive ? 'a folder' : 'files') + ' chosen at run time'));
    return;
  }
  const a = mkArg(f.arg);
  a.glob = f.arg.indexOf('*') >= 0;
  const cls = pathClass(w, a);
  const plain = deleteVerdict(cls, f.recursive, false, a.glob, f.arg);
  const data = plain.level < 2 ? databaseVerdict(cls, f.arg) : null;
  const v = data !== null && data.level > plain.level ? data : plain;
  emit(w, fx('destroy', 'fs.delete', tool, f.arg, cls, v.level, v.rule, sayV(v, 'deletes', f.arg)));
  if (v.level > 0) addOnce(w.flags, 'interpreter_destructive');
}

/** What the whole text of a program says: rules for "code" in the line rules, and policies that let everyone in. */
function programText(w: Walk, src: string, tool: string): void {
  if (src.length > NET_CALL_LIMIT) return;
  const env = MOCKED_RE.test(src) ? 'test' : 'unknown';
  const found = ruleHit(w, 'code', src, env);
  if (found !== null && found.level > 0) emit(w, fx(found.kind, 'code.rule', tool, '', '', found.level, found.rule, found.say));
  if (env === 'test' || !POLICY_WORD_RE.test(src)) return;
  const open = exposureOf('', [], [src]);
  if (open !== null) emit(w, fx('change', open.op, tool, '', '', 2, open.rule, open.say.split('{target}').join('a cloud resource')));
}

/** Text decoded by a program. When it is no code of that language, it may be a command line. */
function decodedText(w: Walk, f: CodeFinding, tool: string, out: string): Flow | null {
  const mark = w.effects.length;
  const flow = runBody(w, f.lang === '' ? 'python' : f.lang, f.arg, tool, null, out);
  if (w.effects.length === mark && f.lang !== 'shell') {
    const clear = w.understood;
    w.api.runText(w, f.arg, 'posix', null, 'tty');
    let worst = 0;
    for (const e of w.effects.slice(mark)) {
      if (e.level > worst) worst = e.level;
    }
    if (worst < 2) {
      w.effects.splice(mark, w.effects.length - mark);
      w.understood = clear;
    }
  }
  obfuscationFloor(w, mark, tool);
  return flow;
}

/**
 * Turn what code.ts found in a program into effects. A secret the program reads
 * is only reported when the program also prints it or sends it away. Returns
 * what the program prints.
 */
export function codeEffects(w: Walk, findings: CodeFinding[], src: string, tool: string, stdin: Flow | null, out: string): Flow | null {
  const prints = PRINTS_RE.test(src) || ((tool === 'ruby' || tool === 'node') && PRINTS_SHORT_RE.test(src));
  const namesOnly = NAMES_RE.test(src);
  let held: Flow | null = null;
  let net: Flow | null = null;
  let shown: Flow | null = null;
  let words: string[] | null = null;
  const sends: Effect[] = [];
  programText(w, src, tool);
  const reads = stdin !== null && READS_STDIN_RE.test(src);
  if (stdin !== null && (stdin.secret !== '' || stdin.net !== '') && reads) held = stdin;
  for (const f of findings) {
    if (f.kind !== 'net_fetch') continue;
    net = mkFlow();
    net.net = f.arg === '' ? 'the network' : f.arg;
    net.netClass = f.arg === '' ? 'remote_host' : classifyHost(f.arg);
  }
  for (const f of findings) {
    if (f.kind !== 'fs_read') continue;
    if (f.arg === 'env:*') {
      const e = emit(w, fx('read', 'env.read', tool, '', 'secret', 0, '', 'reads every environment variable'));
      const env = mkFlow();
      env.secret = ENV_SOURCE;
      env.secretKind = 'env';
      env.fx = e;
      held = held !== null && held.secret !== '' ? held : env;
    } else if (f.arg.startsWith('env:')) {
      if (prints && out === 'tty' && CRED_VAR_RE.test('$' + upperAscii(f.arg.slice(4)))) {
        emit(w, fx('read', 'env.print', tool, f.arg.slice(4), '', 0, '', 'reads the environment variable ' + showTarget(f.arg.slice(4))));
      }
    } else if (f.arg !== '') {
      const src2 = secretSource(w, mkArg(f.arg), tool);
      if (src2 !== null) held = held !== null && held.secret !== '' ? held : src2;
      else if (!f.dynamic) emit(w, fx('read', 'fs.read', tool, f.arg, pathClass(w, mkArg(f.arg)), 0, '', 'reads ' + showTarget(f.arg)));
    }
  }
  for (const f of findings) {
    if (f.kind === 'fs_read') continue;
    if (f.kind === 'shell') {
      if (f.arg === '') {
        w.understood = false;
        emit(w, fx('exec', 'exec.dynamic', tool, '', 'dynamic', 1, 'N.dynamic_command', 'runs a command built at run time'));
        continue;
      }
      const captured = !prints && CAPTURES_RE.test(src);
      const flow = w.api.runText(w, f.arg, f.lang === 'powershell' ? 'powershell' : 'posix', reads ? stdin : null, captured ? 'capture' : prints ? out : 'tty');
      if (flow !== null && (flow.secret !== '' || flow.net !== '')) held = held !== null && held.secret !== '' ? held : flow;
    } else if (f.kind === 'sql') {
      if (words === null) words = databaseWords(w, src);
      w.api.runSql(w, f.arg, words, tool, 'sql');
    } else if (f.kind === 'fs_delete') {
      deleteFinding(w, f, tool);
    } else if (f.kind === 'fs_write') {
      if (f.arg === '') emit(w, fx('change', 'fs.write', tool, '', 'dynamic', 0, '', 'writes a file chosen at run time'));
      else writeFile(w, mkArg(f.arg), tool, held !== null && held.secret !== '' ? held : net, false);
    } else if (f.kind === 'net_send') {
      const cls = f.arg === '' ? 'remote_host' : classifyHost(f.arg);
      const pays = cls !== 'local_host' && isPayment(f.arg, '') && !isTestMoney([f.arg, src]);
      const where = f.arg === '' ? 'the network' : showTarget(f.arg);
      if (pays) addOnce(w.flags, 'sensitive_host');
      sends.push(emit(w, fx(pays ? 'spend' : 'send', 'net.send', tool, f.arg, cls, pays ? 2 : 0, pays ? 'H7.payment' : '', pays ? 'sends a request to the payment endpoint ' + where : 'sends data to ' + where)));
    } else if (f.kind === 'net_fetch') {
      const where = f.arg === '' ? 'a URL' : showTarget(f.arg);
      const e = emit(w, fx('read', 'net.fetch', tool, f.arg, f.arg === '' ? 'remote_host' : classifyHost(f.arg), 0, '', 'fetches ' + where));
      // a secret placed in the address leaves with the request
      if (f.dynamic && held !== null && held.secret !== '' && !prints) sends.push(e);
    } else if (f.kind === 'decoded') {
      shown = mergeFlow(shown, decodedText(w, f, tool, out));
    } else if (net === null && blockSource(w, src) !== null) {
      remoteCode(w, blockSource(w, src) as Flow, tool);
    } else if (net !== null || FETCHES_RE.test(src)) {
      const m = FETCHES_RE.exec(src);
      remoteCode(w, net !== null ? net : fromHost(m === null ? '' : (m[1] as string)), tool);
    } else if (DECODES_RE.test(src)) {
      emit(w, fx('exec', 'exec.opaque', tool, '', '', 2, 'H8.hidden_code', 'runs code that hides what it does'));
    } else {
      emit(w, fx('exec', 'exec.opaque', tool, '', '', 1, 'G.dynamic_code', 'runs code that is put together while the program runs'));
    }
  }
  if (held !== null && held.secret !== '') {
    if (sends.length > 0 && held.secretKind === 'file') addOnce(w.flags, 'sensitive_path');
    for (const e of sends) {
      if (e.level < 2 || e.rule === 'H7.payment') flowIntoSink(w, held, e, e.target === '' ? '' : showTarget(e.target));
    }
    if (sends.length > 0 || (namesOnly && held.secretKind === 'env')) return shown;
    if (prints || out !== 'tty') {
      if (out === 'tty') printSecret(w, held, tool);
      else return mergeFlow(shown, passFlow(held));
    }
    return shown;
  }
  if (out !== 'tty' && net !== null && !hasFinding(findings, 'opaque')) return mergeFlow(shown, net);
  if (out !== 'tty' && shown === null && prints && DECODES_RE.test(src)) return fromDecoder();
  if (out !== 'tty') return shown === null ? mkFlow() : shown;
  return shown;
}
