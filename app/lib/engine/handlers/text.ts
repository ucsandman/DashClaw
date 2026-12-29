/**
 * Tools that read, write or transform text.
 * port: hooks/dashclaw_engine/handlers/text.py
 */
import {
  addOnce, anyDyn, emit, fx, joinShow, joinText, mergeFlow, mkFlow, optHas, optValue, own, passFlow, sayT, showTarget, textFlow,
} from '../util';
import type { Arg, Flow, Handler, Inv, Opt, Walk } from '../util';
import { CRED_VAR_RE, knownFlow, LETTERS_RE, pathClass, sayV, secretSource, writeFile, writeVerdict } from './common';
import { decodeBase64, decodeHex, printfText, textTool, unescapeText } from './decode';

const ECHO_FLAG_RE = /^-[neE]+$/;
const KEYS_ONLY_SED_RE = /^s(.)=\.\*\$?\1/;

/** Read files for a command that prints them. Returns the merged flow. */
export function readFiles(w: Walk, inv: Inv, files: Arg[], verb: string): Flow | null {
  let flow: Flow | null = null;
  if (files.length === 0) return inv.stdin;
  for (const p of files) {
    if (p.text === '-') {
      flow = mergeFlow(flow, inv.stdin);
      continue;
    }
    if (p.flow !== null && (p.flow.text !== null || p.flow.secret !== '' || p.flow.net !== '')) {
      // cat <(...)
      flow = mergeFlow(flow, p.flow);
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
    emit(w, fx('read', 'fs.read', inv.tool, p.show, cls, 0, '', verb + ' ' + showTarget(p.show)));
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
  const pos = inPlace && inv.pos.length > 0 && (inv.pos[0] as Arg).text === '' ? inv.pos.slice(1) : inv.pos;
  const files = scripted ? pos : pos.slice(1);
  const script = optValue(inv.opts, ['-e', '--expression']);
  const scriptText = script !== null ? script.text : pos.length > 0 && !scripted ? (pos[0] as Arg).text : '';
  if (inPlace) {
    if (files.length === 0) emit(w, fx('change', 'fs.edit', 'sed', '', '', 0, '', 'edits files in place'));
    for (const p of files) {
      const cls = pathClass(w, p);
      const v = writeVerdict(cls);
      const e = emit(w, fx('change', 'fs.edit', 'sed', p.show, cls, v.level, v.rule, v.level > 0 ? sayV(v, 'edits', p.show) : sayT('edits {target} in place', p.show)));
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
    const cred = (flow === null || flow.secret === '') && CRED_VAR_RE.test(joinShow(args));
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
