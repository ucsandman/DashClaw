/**
 * Decoders and text tools whose output can be worked out.
 * port: hooks/dashclaw_engine/handlers/decode.py
 */
import { anyDyn, has, mergeFlow, mkFlow, optHas, passFlow } from '../util';
import type { Arg, Flow, Opt } from '../util';
import { WS_RE } from './common';

const HEX_RE = /^[0-9A-Fa-f]*$/;
const LAST_NL_RE = /\n$/;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function printable(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 9 || (c > 13 && c < 32) || c === 127) return false;
  }
  return true;
}

/** base64 to a byte string, binary allowed. null when the text is not base64. port: base64.b64decode(...).decode('latin-1') */
export function decodeBase64raw(text: string): string | null {
  const s = text.replace(WS_RE, '').split('-').join('+').split('_').join('/');
  let out = '';
  let acc = 0;
  let bits = 0;
  let seen = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charAt(i);
    if (c === '=') break;
    const v = B64.indexOf(c);
    if (v < 0) return null;
    seen += 1;
    acc = (acc * 64 + v) % 16777216;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode(Math.floor(acc / Math.pow(2, bits)) % 256);
    }
  }
  return seen === 0 ? null : out;
}

/** Decode base64 text. null when it is not base64 or does not decode to text. */
export function decodeBase64(text: string): string | null {
  const out = decodeBase64raw(text);
  if (out === null || out === '' || !printable(out)) return null;
  return out;
}

export function decodeHex(text: string): string | null {
  const s = text.replace(WS_RE, '').split('\\x').join('');
  if (s === '' || s.length % 2 !== 0 || !HEX_RE.test(s)) return null;
  let out = '';
  for (let i = 0; i < s.length; i += 2) out += String.fromCharCode(parseInt(s.slice(i, i + 2), 16));
  return printable(out) ? out : null;
}

/** UTF-16LE bytes (as a byte string) to text. */
export function utf16le(bytes: string): string {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.charCodeAt(i) + bytes.charCodeAt(i + 1) * 256);
  return out;
}

/** Backslash escapes of echo -e and printf. */
export function unescapeText(s: string): string {
  if (s.indexOf('\\') < 0) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s.charAt(i);
    if (c !== '\\' || i + 1 >= s.length) {
      out += c;
      i += 1;
      continue;
    }
    const d = s.charAt(i + 1);
    i += 2;
    if (d === 'n') out += '\n';
    else if (d === 't') out += '\t';
    else if (d === 'r') out += '\r';
    else if (d === '\\') out += '\\';
    else if (d === 'e' || d === 'E') out += String.fromCharCode(27);
    else if (d === 'a') out += String.fromCharCode(7);
    else if (d === 'x') {
      let hex = '';
      while (hex.length < 2 && i < s.length && HEX_RE.test(s.charAt(i))) {
        hex += s.charAt(i);
        i += 1;
      }
      out += hex === '' ? '\\x' : String.fromCharCode(parseInt(hex, 16));
    } else if (d >= '0' && d <= '7') {
      let oct = d === '0' ? '' : d;
      while (oct.length < 3 && i < s.length && s.charAt(i) >= '0' && s.charAt(i) <= '7') {
        oct += s.charAt(i);
        i += 1;
      }
      out += String.fromCharCode((oct === '' ? 0 : parseInt(oct, 8)) % 256);
    } else if (d === 'c') {
      break;
    } else {
      out += '\\' + d;
    }
  }
  return out;
}

/** Characters of a tr set: escapes, ranges and the two letter classes. null when it uses more than that. */
function trSet(text: string): string[] | null {
  let s = unescapeText(text).split('[:lower:]').join('a-z').split('[:upper:]').join('A-Z').split('[:digit:]').join('0-9').split('[:space:]').join(' \t\n\r');
  if (s.indexOf('[:') >= 0 || s.indexOf('[=') >= 0) return null;
  if (s.length > 1 && s.charAt(0) === '[' && s.endsWith(']')) s = s.slice(1, s.length - 1);
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 1) {
    if (i + 2 < s.length && s.charAt(i + 1) === '-') {
      const from = s.charCodeAt(i);
      const to = s.charCodeAt(i + 2);
      for (let c = from; c <= to && out.length < 512; c += 1) out.push(String.fromCharCode(c));
      i += 2;
    } else out.push(s.charAt(i));
  }
  return out;
}

function trText(opts: Opt[], pos: Arg[], text: string): string | null {
  if (pos.length === 0 || optHas(opts, ['-c', '-C', '--complement', '-s', '--squeeze-repeats', '-t'])) return null;
  const from = trSet((pos[0] as Arg).text);
  const del = optHas(opts, ['-d', '--delete']);
  const to = del ? [] : pos.length > 1 ? trSet((pos[1] as Arg).text) : null;
  if (from === null || to === null || (!del && to.length === 0)) return null;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    const at = from.lastIndexOf(c);
    if (at < 0) out += c;
    else if (!del) out += to[at < to.length ? at : to.length - 1] as string;
  }
  return out;
}

function reverseText(s: string): string {
  let out = '';
  for (let i = s.length - 1; i >= 0; i -= 1) out += s.charAt(i);
  return out;
}

const SAME_TEXT = ['sort', 'uniq', 'column', 'fmt', 'pr', 'expand', 'unexpand', 'iconv', 'dos2unix'];

/**
 * Output of a text tool on its input. Text the call spells out is transformed when
 * the tool is simple enough. When it is not, the flow is marked as decoded: whoever
 * runs it next runs something the call does not show.
 */
export function textTool(tool: string, opts: Opt[], pos: Arg[], stdin: Flow | null): Flow | null {
  if (stdin === null) return null;
  if (stdin.text === null || stdin.text === '') return passFlow(stdin);
  const text = stdin.text;
  let next: string | null = null;
  if (has(SAME_TEXT, tool)) next = text;
  else if (tool === 'tr') next = trText(opts, pos, text);
  else if (tool === 'rev') next = text.split('\n').map(reverseText).join('\n');
  else if (tool === 'tac') next = text.replace(LAST_NL_RE, '').split('\n').reverse().join('\n') + '\n';
  const f = mergeFlow(mkFlow(), stdin) as Flow;
  f.text = next;
  f.decoded = stdin.decoded || next !== text;
  return f;
}

const AWK_PRINT_RE = /^[ ]*(?:BEGIN[ ]*)?\{[ ]*printf?[ (]*"((?:[^"\\]|\\[^\n])*)"[ );]*\}[ ]*$/;

/** What an awk program prints when all it does is print one string. */
export function awkText(program: string): Flow | null {
  const m = AWK_PRINT_RE.exec(program);
  if (m === null) return null;
  const f = mkFlow();
  f.text = unescapeText((m[1] as string).split('\\"').join('"'));
  return f;
}

export function printfText(args: Arg[]): string | null {
  if (args.length === 0 || anyDyn(args)) return null;
  const fmt = unescapeText((args[0] as Arg).text);
  let out = '';
  let k = 1;
  let i = 0;
  while (i < fmt.length) {
    const c = fmt.charAt(i);
    if (c !== '%') {
      out += c;
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < fmt.length && '-+ #0123456789.'.indexOf(fmt.charAt(j)) >= 0) j += 1;
    const conv = fmt.charAt(j);
    i = j + 1;
    if (conv === '%') {
      out += '%';
    } else if (conv === 'b') {
      out += k < args.length ? unescapeText((args[k] as Arg).text) : '';
      k += 1;
    } else if (conv === '') {
      out += '%';
    } else {
      out += k < args.length ? (args[k] as Arg).text : '';
      k += 1;
    }
  }
  return out;
}
