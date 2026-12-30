/**
 * Tools that read, write or transform text.
 * port: hooks/dashclaw_engine/handlers/text.py
 */
import {
  addOnce, anyDyn, emit, fx, joinShow, joinText, mergeFlow, mkArg, mkFlow, optHas, optValue, optValues, own, passFlow, sayT, showTarget, splitArgs, textFlow,
} from '../util';
import type { Effect } from '../types';
import type { Arg, Flow, Handler, Inv, Opt, Walk } from '../util';
import { CRED_VAR_RE, editFile, ENV_SOURCE, knownFlow, LETTERS_RE, loseVerdict, OWN_ENVIRON_RE, ownEnviron, pathClass, sayV, secretSource, writeFile, writeVerdict } from './common';
import { decodeBase64, decodeHex, printfText, textTool, unescapeText } from './decode';

const ECHO_FLAG_RE = /^-[neE]+$/;
/** Connection strings carry the password of a database. */
const CRED_URL_RE = /\$\{?[A-Za-z0-9_]*(?:(?:DATABASE|REDIS|MONGO|MONGODB|POSTGRES|POSTGRESQL|MYSQL)_UR[IL]|CONNECTION_STRING|_DSN)(?:[^A-Za-z0-9_]|$)/;
const CONFIG_FILE_RE = /(?:^|[\/\\])[.][aA][wW][sS][\/\\][cC][oO][nN][fF][iI][gG]$/;
const KEYS_ONLY_SED_RE = /^s(.)(?: \*?|\[\[:space:\]\]\*)?=(?: \*?)?\.\*\$?\1/;

/** A sed script that leaves no line: d, 1,$d. With -n the empty script does it too. */
const SED_ALL_RE = /^[ \t;]*(?:1,[$])?[ \t]*d[ \t;]*$/;
const SED_NOTHING_RE = /^[ \t;]*$/;
/** An awk program that prints nothing: 0, "", {}, {next}. */
const AWK_NOTHING_RE = /^[ \t\n;]*(?:0|""|[{][ \t\n;]*(?:next[ \t\n;]*)?[}])[ \t\n;]*$/;
/** print "text" >> "file" inside an awk program. */
const AWK_WRITE_RE = /(?:^|[^A-Za-z0-9_])printf?((?:"(?:[^"\\\n]|\\[^\n])*"|[^";{}\n>])*)(>>?)[ \t]*"([^"\\\n]+)"/g;
const AWK_LITERAL_RE = /^[ \t(]*"((?:[^"\\\n]|\\[^\n])*)"[ \t)]*$/;
const STD_STREAM_RE = /^(?:\/dev\/(?:stdout|stderr|tty|null|fd\/)|\/inet)/;
const EX_ALL_RE = /(?:^|[|\n])[ \t]*:?[ \t]*(?:%|1,[$])[ \t]*d(?:el|elete)?!?[ \t]*(?:[|\n]|$)/;
const EX_SAVE_RE = /(?:^|[|\n])[ \t]*:?[ \t]*(?:x|xa|w|wa|wq|wqa|up|update)!?[ \t]*(?:[|\n]|$)/;

/** A program that edits in place and prints nothing leaves an empty file behind. */
function emptyFile(w: Walk, p: Arg, tool: string): void {
  const lost = loseVerdict(w, p, false, true);
  const wrote = writeVerdict(lost.cls, p.text);
  const v = lost.v.level >= wrote.level ? lost.v : wrote;
  emit(w, fx('destroy', 'fs.truncate', tool, p.show, lost.cls, v.level, v.rule, v.level > 0 ? sayV(v, 'empties', p.show) : sayT('empties {target}', p.show)));
}

/** What an awk program or the commands of a line editor do to files, beside printing. */
export function textWrites(w: Walk, tool: string, words: Arg[], valueFlags: string[]): void {
  const split = splitArgs(words, valueFlags);
  if (tool === 'awk') {
    const filed = optHas(split.opts, ['-f', '--file']);
    const code = filed || split.pos.length === 0 ? '' : (split.pos[0] as Arg).text;
    AWK_WRITE_RE.lastIndex = 0;
    let m = AWK_WRITE_RE.exec(code);
    for (let i = 0; m !== null && i < 20; i += 1) {
      const to = m[3] as string;
      const said = AWK_LITERAL_RE.exec(m[1] as string);
      if (!STD_STREAM_RE.test(to)) writeFile(w, mkArg(to), 'awk', said === null ? mkFlow() : textFlow(unescapeText(said[1] as string)), m[2] === '>>');
      m = AWK_WRITE_RE.exec(code);
    }
    const inPlace = optValues(split.opts, ['-i', '--include']).some((a) => a.text === 'inplace');
    if (!inPlace) return;
    for (const p of filed ? split.pos : split.pos.slice(1)) {
      if (!filed && AWK_NOTHING_RE.test(code)) emptyFile(w, p, 'awk');
      else editFile(w, p, 'awk');
    }
    return;
  }
  // ex -sc '%d|x' FILE, vim -es -c '%d' -c wq FILE
  let script = '';
  const files: Arg[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const a = words[i] as Arg;
    if (/^-[A-Za-z]*c$/.test(a.text) || a.text === '--cmd') {
      i += 1;
      script += (i < words.length ? (words[i] as Arg).text : '') + '\n';
    } else if (/^[+]./.test(a.text)) script += a.text.slice(1) + '\n';
    else if (!/^[-+]/.test(a.text)) files.push(a);
  }
  if (EX_ALL_RE.test(script) && EX_SAVE_RE.test(script)) for (const p of files) emptyFile(w, p, tool);
}


/** Read files for a command that prints them. Returns the merged flow. */
export function readFiles(w: Walk, inv: Inv, files: Arg[], verb: string): Flow | null {
  let flow: Flow | null = null;
  if (files.length === 0) return inv.stdin;
  for (const p of files) {
    if (p.text === '-') {
      flow = mergeFlow(flow, inv.stdin);
      continue;
    }
    // cat $(echo LmVudg== | base64 -d): the decoded text is the name of the file
    const named = p.flow !== null && p.flow.text !== null && p.flow.net === '' && p.flow.secret === '' && p.flow.text.replace(/[\r\n]+$/, '') === p.text;
    if (p.flow !== null && !named && (p.flow.text !== null || p.flow.secret !== '' || p.flow.net !== '')) {
      // cat <(...)
      flow = mergeFlow(flow, p.flow);
      continue;
    }
    if (OWN_ENVIRON_RE.test(p.text)) {
      flow = mergeFlow(flow, ownEnviron(w, inv.tool));
      continue;
    }
    const src = secretSource(w, p, inv.tool);
    if (src !== null) {
      flow = mergeFlow(flow, src);
      continue;
    }
    if (p.text === '/dev/null') {
      flow = mergeFlow(flow, textFlow(''));
      continue;
    }
    const cls = pathClass(w, p);
    // rubric H5 names ~/.aws/credentials only; the settings file next to it may hold keys, so it is gray
    const config = CONFIG_FILE_RE.test(p.text);
    emit(w, fx('read', 'fs.read', inv.tool, p.show, cls, config ? 1 : 0, config ? 'G.config_read' : '', verb + ' ' + (config ? 'the AWS settings file ' + showTarget(p.show) + ', which can also hold keys' : showTarget(p.show))));
    const known = knownFlow(w, p);
    if (known !== null) {
      flow = mergeFlow(flow, known);
      continue;
    }
    const body = w.ctx.files === undefined ? null : own(w.ctx.files, p.text);
    if (body !== null) {
      addOnce(w.flags, 'script_content');
      flow = mergeFlow(flow, textFlow(body));
    } else {
      flow = mergeFlow(flow, mkFlow());
    }
  }
  return flow;
}

export const hCat: Handler = (w, inv) => {
  const tool = inv.tool;
  const verb = tool === 'head' ? 'reads the start of' : tool === 'tail' ? 'reads the end of' : 'reads';
  if (inv.pos.length === 0) {
    if (inv.stdin === null) emit(w, fx('read', 'fs.read', tool, '', '', 0, '', 'reads its input'));
    else if (inv.stdin.fx === null && inv.out === 'tty') emit(w, fx('read', 'fs.read', tool, '', '', 0, '', 'prints its input'));
    if (tool === 'cat') return inv.stdin;
    return passFlow(inv.stdin);
  }
  const flow = readFiles(w, inv, inv.pos, verb);
  if (tool === 'cat' || flow === null) return flow;
  // head and tail keep where the data came from, not all of its text
  return passFlow(flow);
};

export const hTee: Handler = (w, inv) => {
  const append = optHas(inv.opts, ['-a', '--append']);
  let files = inv.pos;
  let flow = inv.stdin;
  if (w.dialect !== 'posix' && inv.pos.length > 1) {
    // Set-Content path value: the second word is the data, not a path
    files = inv.pos.slice(0, 1);
    const data = inv.pos[1] as Arg;
    flow = data.flow !== null ? data.flow : data.dyn ? mkFlow() : textFlow(data.text);
  }
  for (const p of files) writeFile(w, p, 'tee', flow, append);
  if (files.length === 0) emit(w, fx('read', 'tee.pass', 'tee', '', '', 0, '', 'passes its input through'));
  return inv.stdin;
};

function sedInPlace(opts: Opt[]): boolean {
  for (const o of opts) {
    const n = o.name;
    if (n === '--in-place' || n.startsWith('--in-place=')) return true;
    if (n.charAt(1) !== '-' && n.startsWith('-i')) return true;
    if (n.charAt(1) !== '-' && LETTERS_RE.test(n) && n.indexOf('i') >= 0) return true;
  }
  return false;
}

export const hSed: Handler = (w, inv) => {
  const inPlace = sedInPlace(inv.opts);
  const scripted = optHas(inv.opts, ['-e', '--expression', '-f', '--file']);
  // sed -i '' 's/a/b/' file: the empty word is the backup suffix on macOS
  // after -n the empty word is the script: sed -i -n '' file
  const blank = inv.args.findIndex((a) => a.text === '');
  const suffix = blank > 0 && /^-[A-Za-z]*i$|^--in-place$/.test((inv.args[blank - 1] as Arg).text);
  const pos = inPlace && suffix && inv.pos.length > 0 && (inv.pos[0] as Arg).text === '' ? inv.pos.slice(1) : inv.pos;
  const files = scripted ? pos : pos.slice(1);
  const script = optValue(inv.opts, ['-e', '--expression']);
  const scriptText = script !== null ? script.text : pos.length > 0 && !scripted ? (pos[0] as Arg).text : '';
  if (inPlace) {
    if (files.length === 0) emit(w, fx('change', 'fs.edit', 'sed', '', '', 0, '', 'edits files in place'));
    const quiet = inv.opts.some((o) => o.name === '--quiet' || o.name === '--silent' || (o.name.charAt(1) !== '-' && LETTERS_RE.test(o.name) && o.name.indexOf('n') >= 0));
    const filed = optHas(inv.opts, ['-f', '--file']);
    const nothing = !filed && (SED_ALL_RE.test(scriptText) || (quiet && SED_NOTHING_RE.test(scriptText)));
    for (const p of files) {
      if (nothing) {
        emptyFile(w, p, 'sed');
        continue;
      }
      const cls = pathClass(w, p);
      const e = editFile(w, p, 'sed');
      if (e.level < 2 && (cls === 'secret' || cls === 'placeholder') && scriptText.indexOf('DASHCLAW_') >= 0) {
        e.level = 2;
        e.rule = 'H6.dashclaw_setting';
        e.say = 'changes a DashClaw guard setting in ' + showTarget(p.show);
      }
    }
    return null;
  }
  if (KEYS_ONLY_SED_RE.test(scriptText)) {
    emit(w, fx('read', 'fs.read.keys', 'sed', joinShow(files), '', 0, '', files.length === 0 ? 'prints setting names without their values' : sayT('prints the setting names in {target} without their values', joinShow(files))));
    return null;
  }
  if (files.length === 0) {
    if (inv.stdin === null || inv.stdin.fx === null) emit(w, fx('read', 'sed.filter', 'sed', '', '', 0, '', 'filters text with sed'));
    return textTool('sed', inv.opts, pos, inv.stdin);
  }
  return passFlow(readFiles(w, inv, files, 'filters'));
};

export const hBase64: Handler = (w, inv) => {
  const tool = inv.tool;
  const decode = tool === 'xxd' ? optHas(inv.opts, ['-r', '--revert']) : optHas(inv.opts, ['-d', '-D', '--decode']);
  let flow: Flow | null;
  if (inv.pos.length > 0 && (inv.pos[0] as Arg).text !== '-') {
    flow = readFiles(w, inv, inv.pos.slice(0, 1), decode ? 'decodes' : 'encodes');
  } else {
    flow = inv.stdin;
    if (flow === null || flow.fx === null) emit(w, fx('read', tool + (decode ? '.decode' : '.encode'), tool, '', '', 0, '', decode ? 'decodes encoded text' : 'encodes data'));
  }
  const out = mkFlow();
  if (flow !== null) {
    out.secret = flow.secret;
    out.secretKind = flow.secretKind;
    out.fx = flow.fx;
    out.net = flow.net;
    out.netClass = flow.netClass;
    out.decoded = flow.decoded;
  }
  if (decode) {
    out.decoded = true;
    out.text = flow === null || flow.text === null ? null : tool === 'xxd' ? decodeHex(flow.text) : decodeBase64(flow.text);
  }
  return out;
};

export const hEcho: Handler = (w, inv) => {
  const tool = inv.tool;
  let args = inv.args;
  let text: string | null = null;
  let flow: Flow | null = null;
  for (const a of args) {
    if (a.flow !== null) flow = mergeFlow(flow, a.flow);
  }
  if (tool === 'printf') {
    text = printfText(args);
  } else {
    let newline = true;
    let escapes = false;
    while (args.length > 0 && ECHO_FLAG_RE.test((args[0] as Arg).text)) {
      const f = (args[0] as Arg).text;
      if (f.indexOf('n') >= 0) newline = false;
      if (f.indexOf('e') >= 0) escapes = true;
      args = args.slice(1);
    }
    if (!anyDyn(args)) {
      text = joinText(args);
      if (escapes) text = unescapeText(text);
      if (newline) text += '\n';
    }
  }
  if (inv.out === 'tty') {
    const cred = (flow === null || flow.secret === '') && (CRED_VAR_RE.test(joinShow(args)) || CRED_URL_RE.test(joinShow(args)));
    emit(w, fx('read', 'shell.' + tool, tool, '', '', cred ? 1 : 0, cred ? 'G.print_credential' : '', cred ? 'prints a credential variable' : 'prints text'));
  }
  const out = mkFlow();
  out.text = text;
  if (flow !== null) {
    out.secret = flow.secret;
    out.secretKind = flow.secretKind;
    out.fx = flow.fx;
    out.net = flow.net;
    out.netClass = flow.netClass;
    out.decoded = flow.decoded;
    if (args.length === 1 && flow.text !== null) out.text = flow.text;
  }
  return out;
};
