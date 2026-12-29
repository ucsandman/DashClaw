/**
 * Guard engine, code reader: one tolerant tokeniser for python, node (JS/TS),
 * ruby, perl and php. It knows strings (every quote form, interpolation,
 * heredocs), comments, regex literals, numbers, names and operators. It never
 * throws and stops at a token cap.
 */
import { spend } from '../work';

export type CodeLang = 'python' | 'node' | 'ruby' | 'perl' | 'php';

/** A piece of a string literal: literal text, or the source of an interpolated expression. */
export type StrPart = string | { expr: string };

export interface Tok {
  t: 'id' | 'num' | 'str' | 'op';
  /** Name, number text, operator, or (for strings) the text with \u0001 where an interpolation sits. */
  v: string;
  /** A newline came before this token. */
  nl: boolean;
  /** Whitespace came before this token. */
  sp: boolean;
  /** String flavour: plain, template (JS backtick), cmd (backtick or %x in ruby, perl, php), regex, sym, glob. */
  q?: 'plain' | 'tpl' | 'cmd' | 'regex' | 'sym' | 'glob';
  parts?: StrPart[];
}

export interface LexResult {
  toks: Tok[];
  capped: boolean;
}

const ESC: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07', e: '\x1b' };

/** Resolve backslash escapes the way double quoted strings do in all five languages. */
export function unescapeText(raw: string): string {
  if (raw.indexOf('\\') < 0) return raw;
  // 'C:\Users\x' with single backslashes is a path whose author forgot to double them (or a shell took one away)
  if (/(^|[\s"'=])[A-Za-z]:\\(?!\\)[A-Z]\w/.test(raw)) return raw;
  let out = '';
  const n = raw.length;
  for (let i = 0; i < n; i++) {
    const c = raw.charAt(i);
    if (c !== '\\' || i + 1 >= n) { out += c; continue; }
    const d = raw.charAt(++i);
    if (d === 'x') {
      if (raw.charAt(i + 1) === '{') {
        const end = raw.indexOf('}', i);
        const h = end > 0 ? raw.slice(i + 2, end) : '';
        if (/^[0-9a-fA-F]{1,6}$/.test(h)) { out += String.fromCodePoint(parseInt(h, 16)); i = end; continue; }
      }
      const h = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(h)) { out += String.fromCharCode(parseInt(h, 16)); i += 2; continue; }
      out += d; continue;
    }
    if (d === 'u') {
      if (raw.charAt(i + 1) === '{') {
        const end = raw.indexOf('}', i);
        const h = end > 0 ? raw.slice(i + 2, end) : '';
        if (/^[0-9a-fA-F]{1,6}$/.test(h)) { out += String.fromCodePoint(parseInt(h, 16)); i = end; continue; }
      }
      const h = raw.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(h)) { out += String.fromCharCode(parseInt(h, 16)); i += 4; continue; }
      out += d; continue;
    }
    if (d >= '0' && d <= '7') {
      let j = i; let oct = '';
      while (j < n && oct.length < 3 && raw.charAt(j) >= '0' && raw.charAt(j) <= '7') oct += raw.charAt(j++);
      out += String.fromCharCode(parseInt(oct, 8) & 0xff); i = j - 1; continue;
    }
    if (d === '\n') continue;
    out += ESC[d] ?? d;
  }
  return out;
}

/** Light unescape for single quoted strings: only \\ and \'. */
function unescapeSingle(raw: string): string {
  return raw.indexOf('\\') < 0 ? raw : raw.replace(/\\([\\'])/g, '$1');
}

function matchBrace(s: string, at: number): number {
  // `at` is the index of '{'. Returns the index of the matching '}' or -1.
  let d = 0;
  for (let j = at; j < s.length; j++) {
    const ch = s.charAt(j);
    if (ch === '\\') { j++; continue; }
    if (ch === '{') d++;
    else if (ch === '}') { d--; if (d === 0) return j; }
    else if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch; j++;
      while (j < s.length && s.charAt(j) !== q) { if (s.charAt(j) === '\\') j++; j++; }
    }
  }
  return -1;
}

function cutFormatSpec(expr: string): string {
  let d = 0;
  for (let j = 0; j < expr.length; j++) {
    const ch = expr.charAt(j);
    if (ch === '(' || ch === '[' || ch === '{') d++;
    else if (ch === ')' || ch === ']' || ch === '}') d--;
    else if (ch === '"' || ch === "'") { const q = ch; j++; while (j < expr.length && expr.charAt(j) !== q) j++; }
    else if (d === 0 && ch === ':' ) return expr.slice(0, j);
    else if (d === 0 && ch === '!' && /^![rsa]/.test(expr.slice(j)) && expr.charAt(j + 1) !== '=') return expr.slice(0, j);
  }
  return expr;
}

/** Split a string body into literal text and interpolated expressions. */
export function splitInterp(raw: string, style: 'js' | 'py' | 'rb' | 'sigil' | 'none', esc: boolean): StrPart[] {
  const fin = (s: string): string => (esc ? unescapeText(s) : s);
  if (style === 'none') return [fin(raw)];
  const parts: StrPart[] = [];
  let buf = '';
  const n = raw.length;
  const flush = (): void => { if (buf) { parts.push(fin(buf)); buf = ''; } };
  for (let i = 0; i < n; i++) {
    const c = raw.charAt(i);
    if (c === '\\' && i + 1 < n) {
      if (style === 'sigil' && (raw.charAt(i + 1) === '$' || raw.charAt(i + 1) === '@')) { buf += raw.charAt(i + 1); i++; continue; }
      buf += c + raw.charAt(i + 1); i++; continue;
    }
    if (style === 'js' && c === '$' && raw.charAt(i + 1) === '{') {
      const end = matchBrace(raw, i + 1);
      if (end < 0) { buf += c; continue; }
      flush(); parts.push({ expr: raw.slice(i + 2, end) }); i = end; continue;
    }
    if (style === 'rb' && c === '#' && raw.charAt(i + 1) === '{') {
      const end = matchBrace(raw, i + 1);
      if (end < 0) { buf += c; continue; }
      flush(); parts.push({ expr: raw.slice(i + 2, end) }); i = end; continue;
    }
    if (style === 'py' && c === '{') {
      if (raw.charAt(i + 1) === '{') { buf += '{'; i++; continue; }
      const end = matchBrace(raw, i);
      if (end < 0) { buf += c; continue; }
      flush(); parts.push({ expr: cutFormatSpec(raw.slice(i + 1, end)) }); i = end; continue;
    }
    if (style === 'py' && c === '}' && raw.charAt(i + 1) === '}') { buf += '}'; i++; continue; }
    if (style === 'sigil') {
      if (c === '{' && raw.charAt(i + 1) === '$') {
        const end = matchBrace(raw, i);
        if (end > 0) { flush(); parts.push({ expr: raw.slice(i + 1, end) }); i = end; continue; }
      }
      if (c === '$' && raw.charAt(i + 1) === '{') {
        const end = raw.indexOf('}', i);
        if (end > 0) { flush(); parts.push({ expr: '$' + raw.slice(i + 2, end) }); i = end; continue; }
      }
      if ((c === '$' || c === '@') && /[A-Za-z_]/.test(raw.charAt(i + 1) ?? '')) {
        const m = /^[$@][A-Za-z_]\w*(?:(?:->)?(?:\{[\w'"]+\}|\[[\w'"$]+\])|->[A-Za-z_]\w*)?/.exec(raw.slice(i, i + 200));
        if (m) { flush(); parts.push({ expr: m[0] }); i += m[0].length - 1; continue; }
      }
    }
    buf += c;
  }
  flush();
  if (parts.length === 0) parts.push('');
  return parts;
}

const NOT_VALUE_WORDS = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'if', 'elsif', 'unless', 'while', 'until', 'and', 'or', 'not', 'when',
  'split', 'grep', 'map', 'match', 'do', 'else', 'void', 'delete', 'throw', 'new', 'await', 'yield', 'print', 'puts', 'then',
]);
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };
const OPS3 = ['===', '!==', '...', '**=', '<=>', '>>>', '<<=', '>>=', '&&=', '||=', '??=', '?->'];
const OPS2 = [
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '->', '::', '+=', '-=', '*=', '/=', '.=', '|=', '&=', '^=', '%=',
  '**', '<<', '>>', '=~', '!~', '++', '--', ':=', '&.', '|>', '..',
];

export function lex(lang: CodeLang, src: string, maxToks: number): LexResult {
  const py = lang === 'python', js = lang === 'node', rb = lang === 'ruby', pl = lang === 'perl', php = lang === 'php';
  const toks: Tok[] = [];
  const n = src.length;
  const skips = new Map<number, number>();
  let i = 0, nl = true, sp = false;
  const interpStyle: 'js' | 'py' | 'rb' | 'sigil' | 'none' = rb ? 'rb' : pl || php ? 'sigil' : 'none';

  const push = (t: Tok['t'], v: string): void => {
    toks.push({ t, v, nl, sp }); nl = false; sp = false;
  };
  const pushStr = (parts: StrPart[], q: NonNullable<Tok['q']>): void => {
    let v = '';
    for (const p of parts) v += typeof p === 'string' ? p : '\u0001';
    toks.push({ t: 'str', v, nl, sp, q, parts }); nl = false; sp = false;
  };
  const prevIsValue = (): boolean => {
    const p = toks[toks.length - 1];
    if (!p || nl) return false;
    if (p.t === 'op') return p.v === ')' || p.v === ']' || p.v === '}';
    if (p.t === 'id') return !NOT_VALUE_WORDS.has(p.v);
    return true;
  };
  /** Read to an unescaped closing delimiter, honouring nesting for bracket pairs. Returns [content, indexAfter]. */
  const readDelim = (start: number, close: string, open: string | null, interpOpen: string | null): [string, number] => {
    let j = start, depth = 0;
    while (j < n) {
      const ch = src.charAt(j);
      if (ch === '\\') { j += 2; continue; }
      if (interpOpen && ch === interpOpen[0] && src.charAt(j + 1) === '{') {
        const end = matchBrace(src, j + 1);
        if (end > 0) { j = end + 1; continue; }
      }
      if (open && ch === open) depth++;
      else if (ch === close) { if (depth === 0) return [src.slice(start, j), j + 1]; depth--; }
      j++;
    }
    return [src.slice(start), n];
  };
  const heredoc = (tag: string, quote: string, squiggly: boolean, fromIdx: number, phpStyle: boolean): boolean => {
    let eol = src.indexOf('\n', fromIdx);
    if (eol < 0) return false;
    let bodyStart = skips.get(eol) ?? eol + 1;
    const first = bodyStart;
    let lineStart = bodyStart;
    let bodyEnd = -1, resume = n;
    while (lineStart <= n) {
      let lineEnd = src.indexOf('\n', lineStart);
      if (lineEnd < 0) lineEnd = n;
      const line = src.slice(lineStart, lineEnd);
      const trimmed = line.trim();
      if (trimmed === tag || (phpStyle && trimmed.startsWith(tag) && !/\w/.test(trimmed[tag.length] ?? ''))) {
        bodyEnd = lineStart;
        resume = phpStyle ? lineStart + line.indexOf(tag) + tag.length : lineEnd;
        break;
      }
      if (lineEnd >= n) break;
      lineStart = lineEnd + 1;
    }
    if (bodyEnd < 0) { bodyEnd = n; resume = n; }
    bodyStart = first;
    let body = src.slice(bodyStart, bodyEnd);
    if (squiggly || phpStyle) body = body.replace(/^[ \t]+/gm, '');
    const style = quote === "'" ? 'none' : interpStyle;
    pushStr(splitInterp(body, style, quote !== "'"), quote === '`' ? 'cmd' : 'plain');
    skips.set(eol, resume);
    return true;
  };

  if (src.startsWith('#!')) { const e = src.indexOf('\n'); i = e < 0 ? n : e; }

  while (i < n) {
    if (toks.length >= maxToks) return { toks, capped: true };
    const c = src.charAt(i);
    if (c === '\n') { nl = true; const r = skips.get(i); i = r !== undefined ? r : i + 1; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '\ufeff') { sp = true; i++; continue; }
    if (c === '\\' && (src.charAt(i + 1) === '\n' || (src.charAt(i + 1) === '\r' && src.charAt(i + 2) === '\n'))) { i += src.charAt(i + 1) === '\r' ? 3 : 2; sp = true; continue; }

    // comments
    if (c === '#' && !js) {
      if (php && src.charAt(i + 1) === '[') { /* attribute, fall through as op */ } else {
        const e = src.indexOf('\n', i); i = e < 0 ? n : e; continue;
      }
    }
    if (c === '/' && (js || php)) {
      if (src.charAt(i + 1) === '/') { const e = src.indexOf('\n', i); i = e < 0 ? n : e; continue; }
      if (src.charAt(i + 1) === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; sp = true; continue; }
    }
    if (c === '=' && nl && (rb || pl)) {
      if (rb && src.startsWith('=begin', i)) { const e = src.indexOf('\n=end', i); i = e < 0 ? n : e + 5; continue; }
      if (pl && /^=[a-z]/.test(src.slice(i, i + 2))) { const e = src.indexOf('\n=cut', i); i = e < 0 ? n : e + 5; continue; }
    }
    if (php && c === '<' && src.charAt(i + 1) === '?') {
      const m = /^<\?(php|=)?/.exec(src.slice(i, i + 5));
      if (m) { i += m[0].length; continue; }
    }
    if (php && c === '?' && src.charAt(i + 1) === '>') { i += 2; continue; }

    // heredocs
    if (c === '<' && src.charAt(i + 1) === '<') {
      if (php && src.charAt(i + 2) === '<') {
        const m = /^<<<[ \t]*(["']?)([A-Za-z_]\w*)\1/.exec(src.slice(i, i + 80));
        if (m && heredoc(m[2] ?? '', m[1] ?? '', false, i + m[0].length, true)) { i += m[0].length; continue; }
      } else if (rb || pl) {
        const m = /^<<([~-]?)(["'`]?)([A-Za-z_]\w*)\2/.exec(src.slice(i, i + 80));
        const p = toks[toks.length - 1];
        const shiftLike = p && (p.t === 'num' || (p.t === 'op' && (p.v === ')' || p.v === ']')));
        if (m && !shiftLike && ((m[2] ?? '') !== '' || /^[A-Z_][A-Z0-9_]*$/.test(m[3] ?? '')) && heredoc(m[3] ?? '', m[2] ?? '', (m[1] ?? '') !== '', i + m[0].length, false)) {
          i += m[0].length; continue;
        }
      }
    }

    // python string prefixes
    if (py && /[rRbBuUfF]/.test(c)) {
      const m = /^[rRbBuUfF]{1,2}(?=["'])/.exec(src.slice(i, i + 3));
      if (m) {
        const pre = m[0].toLowerCase();
        i += m[0].length;
        i = pyString(pre.includes('r'), pre.includes('f'));
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (py) { i = pyString(false, false); continue; }
      const [raw, end] = readDelim(i + 1, c, null, c === '"' && rb ? '#' : null);
      i = end;
      if (c === "'" && !js) pushStr([unescapeSingle(raw)], 'plain');
      else if (js) pushStr([unescapeText(raw)], 'plain');
      else pushStr(splitInterp(raw, interpStyle, true), 'plain');
      continue;
    }
    if (c === '`') {
      const [raw, end] = readDelim(i + 1, '`', null, js ? '$' : rb ? '#' : null);
      i = end;
      if (js) pushStr(splitInterp(raw, 'js', true), 'tpl');
      else pushStr(splitInterp(raw, interpStyle, true), 'cmd');
      continue;
    }

    // ruby percent literals
    if (rb && c === '%' && !prevIsValueStrict()) {
      const m = /^%([wWiIqQxr]?)([(\[{<|!\/])/.exec(src.slice(i, i + 3));
      if (m) {
        const open = m[2] ?? '';
        const close = CLOSERS[open] ?? open;
        const [raw, end] = readDelim(i + m[0].length, close, CLOSERS[open] ? open : null, null);
        i = end;
        const kind = m[1];
        if (kind === 'w' || kind === 'W' || kind === 'i' || kind === 'I') {
          push('op', '[');
          const words = raw.split(/\s+/).filter(Boolean);
          words.forEach((w, k) => { if (k > 0) push('op', ','); pushStr([w], 'plain'); });
          push('op', ']');
        } else if (kind === 'x') pushStr(splitInterp(raw, 'rb', true), 'cmd');
        else if (kind === 'r') pushStr([raw], 'regex');
        else if (kind === 'q') pushStr([raw], 'plain');
        else pushStr(splitInterp(raw, 'rb', true), 'plain');
        continue;
      }
    }
    // ruby symbols
    if (rb && c === ':' && src.charAt(i + 1) !== ':' && /[A-Za-z_"]/.test(src.charAt(i + 1) ?? '') && src.charAt(i - 1) !== ':' && !/[\w)\]]/.test(src.charAt(i - 1) ?? '')) {
      if (src.charAt(i + 1) === '"') {
        const [raw, end] = readDelim(i + 2, '"', null, null);
        i = end; pushStr([raw], 'sym'); continue;
      }
      const m = /^:[A-Za-z_]\w*[?!=]?/.exec(src.slice(i, i + 80));
      if (m) { i += m[0].length; pushStr([m[0].slice(1)], 'sym'); continue; }
    }

    // perl quote-like operators
    if (pl && /[qmsty]/.test(c) && !/[\w$@%>]/.test(src.charAt(i - 1) ?? '')) {
      const m = /^(qq|qw|qx|qr|q|m|s|tr|y)([^\w\s=,;)\].>])/.exec(src.slice(i, i + 4));
      if (m && !(m[2] === '-' || m[2] === '+' || m[2] === '*' || m[2] === '<' || m[2] === '?' || m[2] === ':' || m[2] === '&')) {
        const op = m[1] ?? '', open = m[2] ?? '';
        const close = CLOSERS[open] ?? open;
        const [raw, end] = readDelim(i + m[0].length, close, CLOSERS[open] ? open : null, null);
        i = end;
        if (op === 's' || op === 'tr' || op === 'y') {
          if (CLOSERS[open]) {
            while (i < n && /\s/.test(src.charAt(i))) i++;
            const o2 = src.charAt(i);
            if (o2 && CLOSERS[o2]) { const r2 = readDelim(i + 1, CLOSERS[o2], o2, null); i = r2[1]; }
          } else { const r2 = readDelim(i, close, null, null); i = r2[1]; }
        }
        if (op !== 'q' && op !== 'qq' && op !== 'qw' && op !== 'qx') {
          while (i < n && /[a-z]/.test(src.charAt(i))) i++;
          pushStr([raw], 'regex');
        } else if (op === 'qw') {
          push('op', '(');
          const words = raw.split(/\s+/).filter(Boolean);
          words.forEach((w, k) => { if (k > 0) push('op', ','); pushStr([w], 'plain'); });
          push('op', ')');
        } else if (op === 'q') pushStr([raw], 'plain');
        else pushStr(splitInterp(raw, 'sigil', true), op === 'qx' ? 'cmd' : 'plain');
        continue;
      }
    }
    // perl glob operator <*.txt>
    if (pl && c === '<' && !prevIsValueStrict()) {
      const m = /^<([^\s<>=;$]*[*?~\/.][^\s<>=;]*)>/.exec(src.slice(i, i + 200));
      if (m) {
        i += m[0].length;
        push('id', 'glob'); push('op', '('); pushStr([m[1] ?? ''], 'plain'); push('op', ')');
        continue;
      }
    }

    // regex literals
    if (c === '/' && (js || rb || pl) && !prevIsValue()) {
      let j = i + 1, inClass = false, ok = false;
      while (j < n && src.charAt(j) !== '\n') {
        const ch = src.charAt(j);
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { ok = true; break; }
        j++;
      }
      spend(j - i);
      if (ok) {
        const raw = src.slice(i + 1, j);
        j++;
        while (j < n && /[a-z]/.test(src.charAt(j))) j++;
        i = j; pushStr([raw], 'regex'); continue;
      }
    }

    // numbers
    if (c >= '0' && c <= '9') {
      const m = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?)n?/.exec(src.slice(i, i + 64));
      const text = m ? m[0] : c;
      i += text.length; push('num', text); continue;
    }

    // names (with sigils)
    if (php && c === '@') { i++; continue; }
    if ((rb || pl || php) && (c === '$' || c === '@' || (pl && (c === '%' || c === '&') && !prevIsValueStrict()))) {
      const m = /^(\$\$?|@@?|%|&)([A-Za-z_]\w*)/.exec(src.slice(i, i + 120));
      if (m) {
        i += m[0].length;
        const sig = (m[1] ?? '').charAt(0);
        const nm = m[2] ?? '';
        push('id', sig === '&' ? nm : sig + nm);
        continue;
      }
      if (c === '$' && (src.charAt(i + 1) === '_' || src.charAt(i + 1) === '0')) { i += 2; push('id', '$_'); continue; }
    }
    if (/[A-Za-z_]/.test(c) || (js && c === '$') || c > '\u007f') {
      const m = (js ? /^[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*/ : /^[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/).exec(src.slice(i, i + 200));
      let name = m ? m[0] : c;
      i += name.length;
      if (rb && (src.charAt(i) === '?' || src.charAt(i) === '!') && src.charAt(i + 1) !== '=') { name += src.charAt(i); i++; }
      push('id', name); continue;
    }

    // operators
    const three = src.substr(i, 3), two = src.substr(i, 2);
    let op = c;
    if (OPS3.includes(three)) op = three;
    else if (OPS2.includes(two)) op = two;
    else if (py && two === '//') op = two;
    i += op.length;
    if (op === '?.' || op === '?->' || (op === '&.' && rb) || (op === '->' && (pl || php)) || (op === '::' && (rb || pl || php))) op = '.';
    else if (op === '.' && (pl || php)) op = '.cat';
    push('op', op);
  }
  return { toks, capped: false };

  function prevIsValueStrict(): boolean {
    const p = toks[toks.length - 1];
    if (!p || nl) return false;
    if (p.t === 'op') return p.v === ')' || p.v === ']' || p.v === '}';
    if (p.t === 'id') return NOT_VALUE_WORDS.has(p.v) ? false : !sp;
    return true;
  }

  function pyString(raw: boolean, f: boolean): number {
    const q = src.charAt(i);
    let content: string, end: number;
    if (src.charAt(i + 1) === q && src.charAt(i + 2) === q) {
      let j = i + 3;
      while (j < n) {
        if (src.charAt(j) === '\\') { j += 2; continue; }
        if (src.charAt(j) === q && src.charAt(j + 1) === q && src.charAt(j + 2) === q) break;
        j++;
      }
      content = src.slice(i + 3, Math.min(j, n)); end = Math.min(j + 3, n);
    } else {
      let j = i + 1;
      while (j < n && src.charAt(j) !== q && src.charAt(j) !== '\n') { if (src.charAt(j) === '\\') j++; j++; }
      content = src.slice(i + 1, Math.min(j, n)); end = Math.min(j + 1, n);
    }
    if (f) pushStr(splitInterp(content, 'py', !raw), 'plain');
    else pushStr([raw ? content : unescapeText(content)], 'plain');
    return end;
  }
}
