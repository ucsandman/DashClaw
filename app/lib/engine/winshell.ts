/**
 * PowerShell and cmd.exe parsers. Both emit the tree of types.ts, so shell.ts
 * decides for every shell with the same code. Neither parser throws; text they
 * cannot read is skipped a character at a time and `ok` is set to false, so a
 * command after a broken one is still seen.
 *
 * Conventions the analyser relies on:
 *
 * 1. Script blocks. A block that is an ARGUMENT or a VALUE (`ForEach-Object {..}`,
 *    `-ScriptBlock {..}`, `$x = {..}`) is a 'cmd' part of the word. A block that is
 *    itself the COMMAND (`& {..}`, `. {..}`, a bare `{..}`) is a Compound of kind
 *    'group'; its arguments become an assignment to `args` in a body before it.
 * 2. Values. PowerShell prints a bare expression, so `"text"` and `$x | cmd` start
 *    with the synthetic command `Write-Output`. A comparison or a condition starts
 *    with the synthetic command `test`. A synthetic word has raw ''.
 * 3. .NET and method calls are one Simple whose first word is the text of the whole
 *    expression. Arguments that hold a variable or a command follow as extra words,
 *    so nested commands and secret flows stay visible. Inside a larger word such a
 *    call is a 'cmd' part that holds this Simple.
 * 4. `(...)` is a 'cmd' part, or its literal value when it only holds one. Literal
 *    `+`, `-f`, `-join` and `[char]N` are folded.
 * 5. Variables: `$env:X` is named "env:X"; the scopes global, script, local, private
 *    and using are dropped; names ignore case, so each takes its first spelling (or
 *    the usual one: HOME, PWD, env:USERPROFILE). `$x.Prop` and `$x[0]` are a var with
 *    op ".Prop" and "[0]". `$true`, `$false`, `$null` are literals.
 * 6. `$null` and `nul` as a redirect target are "/dev/null". `*>` is '&>'.
 * 7. try/catch/finally is a 'group', switch a 'case', a C style for a 'loop'.
 * 8. cmd: `if` conditions use the synthetic `test`; `call` is dropped; the title and
 *    the options of `start` are dropped; glued switches (`rd/s/q`) are split;
 *    `for /f` over a command or a file has it as a 'cmd' part in items.
 */
import type {
  Assign, Command, Compound, ListItem, Pipeline, Redirect, Script, Simple, Word, WordPart,
} from './types';

interface State {
  s: string;
  i: number;
  ok: boolean;
  depth: number;
  /** Lower case variable name to the spelling reported. */
  names: Map<string, string>;
  /** cmd: loop variables in scope. */
  loop: string[];
  /** cmd: open parentheses. */
  group: number;
}

/** One token of a PowerShell expression: an operator, or an operand when op is ''. */
interface Tok {
  op: string;
  parts: WordPart[];
  raw: string;
}

const MAX_DEPTH = 40;
/** Longest look ahead for a type literal or a brace inside a word. Keeps the parser linear. */
const LOOK = 400;

const KNOWN_NAMES = [
  'HOME', 'PWD', 'PSScriptRoot', 'env:USERPROFILE', 'env:HOME', 'env:APPDATA', 'env:LOCALAPPDATA',
  'env:TEMP', 'env:TMP', 'env:SystemRoot', 'env:windir', 'env:SystemDrive', 'env:ProgramFiles',
  'env:ProgramData', 'env:HOMEDRIVE', 'env:HOMEPATH', 'env:PUBLIC', 'env:PATH',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SystemRoot', 'windir', 'SystemDrive',
  'ProgramFiles', 'ProgramData', 'HOMEDRIVE', 'HOMEPATH', 'PUBLIC', 'PATH', 'CD',
];

/* ------------------------------------------------------------------ */
/* Shared helpers                                                       */
/* ------------------------------------------------------------------ */

function lowerAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function newState(src: string): State {
  const names = new Map<string, string>();
  for (const n of KNOWN_NAMES) names.set(lowerAscii(n), n);
  const s = src.replace(/\r\n?/g, '\n').replace(/^\ufeff/, '');
  return { s, i: 0, ok: true, depth: 0, names, loop: [], group: 0 };
}

function subState(p: State, src: string): State {
  return { s: src, i: 0, ok: true, depth: p.depth + 1, names: p.names, loop: p.loop, group: 0 };
}

/** Character at i, '' past the end. */
function at(p: State, i: number): string {
  return p.s.charAt(i);
}

function has(p: State, text: string): boolean {
  return p.s.startsWith(text, p.i);
}

function canonName(p: State, name: string): string {
  const key = lowerAscii(name);
  const known = p.names.get(key);
  if (known !== undefined) return known;
  p.names.set(key, name);
  return name;
}

/** The only literal of a one part word, else null. */
function soleLit(parts: WordPart[]): { v: string; q: 0 | 1 | 2 } | null {
  const x = parts[0];
  return parts.length === 1 && x !== undefined && x.t === 'lit' ? { v: x.v, q: x.q } : null;
}

/** Cut the characters of `set` from the end. A loop, because a regex is quadratic here. */
function trimEnd(s: string, set: string): string {
  let n = s.length;
  while (n > 0 && set.includes(s.charAt(n - 1))) n--;
  return s.slice(0, n);
}

function lastPart(parts: WordPart[]): WordPart | null {
  return parts[parts.length - 1] ?? null;
}

/** Append literal text, joined to the previous run when the quoting is the same. */
function pushLit(parts: WordPart[], v: string, q: 0 | 1 | 2): void {
  const last = lastPart(parts);
  if (last !== null && last.t === 'lit' && last.q === q) {
    parts[parts.length - 1] = { t: 'lit', v: last.v + v, q };
  } else {
    parts.push({ t: 'lit', v, q });
  }
}

function pushAll(parts: WordPart[], more: WordPart[]): void {
  for (const m of more) parts.push(m);
}

function litWord(raw: string, v: string): Word {
  return { raw, parts: [{ t: 'lit', v, q: 0 }] };
}

function isLiteral(parts: WordPart[]): boolean {
  for (const x of parts) if (x.t !== 'lit') return false;
  return true;
}

function litText(parts: WordPart[]): string {
  let out = '';
  for (const x of parts) if (x.t === 'lit') out += x.v;
  return out;
}

function simple(words: Word[], redirects: Redirect[]): Simple {
  return { k: 'simple', assigns: [], words, redirects };
}

function compound(k: Compound['k'], bodies: Script[], name: string, items: Word[]): Compound {
  return { k, bodies, name, items, redirects: [] };
}

function scriptOf(cmds: Command[], ok: boolean): Script {
  return { items: [{ pipeline: { cmds, bang: false }, sep: '' }], ok };
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9' && c !== '';
}

function isLetter(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

function isSq(c: string): boolean {
  return c === "'" || c === '\u2018' || c === '\u2019' || c === '\u201a' || c === '\u201b';
}

function isDq(c: string): boolean {
  return c === '"' || c === '\u201c' || c === '\u201d' || c === '\u201e';
}

function isDash(c: string): boolean {
  return c === '-' || c === '\u2013' || c === '\u2014' || c === '\u2015';
}

function isBlank(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\u00a0' || c === '\f' || c === '\v';
}

function isNameChar(c: string): boolean {
  if (c === '') return false;
  if (isLetter(c) || isDigit(c) || c === '_') return true;
  return c > '\u00bf' && !isSq(c) && !isDq(c) && !isDash(c);
}

/** Run of ASCII letters at i, lower case. */
function lettersAt(p: State, i: number): string {
  let j = i;
  while (isLetter(at(p, j))) j++;
  return lowerAscii(p.s.slice(i, j));
}

/* ------------------------------------------------------------------ */
/* PowerShell: blanks, comments, terminators                            */
/* ------------------------------------------------------------------ */

/** Blanks, line continuations and comments. Stops at a newline. */
function psBlanks(p: State): void {
  while (p.i < p.s.length) {
    const c = at(p, p.i);
    if (isBlank(c)) {
      p.i++;
    } else if (c === '`' && at(p, p.i + 1) === '\n') {
      p.i += 2;
    } else if (c === '#') {
      while (p.i < p.s.length && at(p, p.i) !== '\n') p.i++;
    } else if (c === '<' && at(p, p.i + 1) === '#') {
      const end = p.s.indexOf('#>', p.i + 2);
      if (end < 0) {
        p.ok = false;
        p.i = p.s.length;
      } else {
        p.i = end + 2;
      }
    } else {
      return;
    }
  }
}

function psLines(p: State): void {
  psBlanks(p);
  while (at(p, p.i) === '\n') {
    p.i++;
    psBlanks(p);
  }
}

function psTerm(c: string): boolean {
  return c === '' || c === '\n' || c === ';' || c === '|' || c === '&' || c === ')' || c === '}';
}

/** Keyword at the cursor in lower case, '' when the text there is an ordinary word. */
function psKeyword(p: State): string {
  const w = lettersAt(p, p.i);
  if (w === '') return '';
  const n = at(p, p.i + w.length);
  if (n === '' || isBlank(n) || n === '\n' || n === '(' || n === '{' || n === ';' || n === '}' || n === ')' || n === '#' || n === '`') return w;
  return '';
}

/** Move past one of the words when it comes next, even on a later line. */
function psNext(p: State, words: string[]): string {
  const save = p.i;
  const ok = p.ok;
  psLines(p);
  const w = psKeyword(p);
  if (w !== '' && words.includes(w)) {
    p.i += w.length;
    return w;
  }
  p.i = save;
  p.ok = ok;
  return '';
}

/* ------------------------------------------------------------------ */
/* PowerShell: scripts and statements                                   */
/* ------------------------------------------------------------------ */

/** Statements up to the stop character ('' for the end of the text), which is not consumed. */
function psScript(p: State, stop: string): Script {
  const items: ListItem[] = [];
  const saved = p.ok;
  p.ok = true;
  while (true) {
    psLines(p);
    const c = at(p, p.i);
    if (c === '') {
      if (stop !== '') p.ok = false;
      break;
    }
    if (c === stop) break;
    if (c === ';') {
      p.i++;
      continue;
    }
    if (c === ')' || c === '}' || c === '|' || has(p, '&&')) {
      p.ok = false;
      for (const it of items.slice(-1)) if (it.sep === '') it.sep = ';';
      p.i++;
      continue;
    }
    const before = p.i;
    psStatement(p, items);
    if (p.i === before) {
      p.ok = false;
      p.i++;
    }
  }
  const out: Script = { items, ok: p.ok };
  p.ok = saved && p.ok;
  return out;
}

/** Nested script. The cursor is on the opening character. */
function psBlock(p: State, close: string): Script {
  p.i++;
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return { items: [], ok: false };
  }
  p.depth++;
  const out = psScript(p, close);
  p.depth--;
  if (at(p, p.i) === close) p.i++;
  return out;
}

function psStatement(p: State, items: ListItem[]): void {
  if (at(p, p.i) === ':' && isNameChar(at(p, p.i + 1))) {
    p.i++;
    while (isNameChar(at(p, p.i))) p.i++;
    psLines(p);
  }
  const pipeline = psPipeline(p);
  psBlanks(p);
  let sep: ListItem['sep'] = ';';
  if (at(p, p.i) === '\n') psContinues(p);
  const c = at(p, p.i);
  if (has(p, '&&')) {
    sep = '&&';
    p.i += 2;
  } else if (has(p, '||')) {
    sep = '||';
    p.i += 2;
  } else if (c === '&') {
    sep = '&';
    p.i++;
  } else if (c === ';' || c === '\n') {
    p.i++;
  } else if (c === '' || c === ')' || c === '}') {
    sep = '';
  }
  if (pipeline.cmds.length > 0) items.push({ pipeline, sep });
}

/** At a newline: move to a pipe or a chain operator that starts a later line. */
function psContinues(p: State): void {
  const save = p.i;
  const ok = p.ok;
  psLines(p);
  if (at(p, p.i) === '|' || has(p, '&&')) return;
  p.i = save;
  p.ok = ok;
}

function psPipeline(p: State): Pipeline {
  const cmds: Command[] = [];
  while (true) {
    for (const c of psCommand(p, cmds.length === 0)) cmds.push(c);
    psBlanks(p);
    if (at(p, p.i) === '\n') psContinues(p);
    if (at(p, p.i) !== '|' || at(p, p.i + 1) === '|') break;
    p.i++;
    psLines(p);
    if (psTerm(at(p, p.i)) && at(p, p.i) !== '&') {
      p.ok = false;
      break;
    }
  }
  return { cmds, bang: false };
}

/** One pipeline element. A parenthesised pipeline can give several commands, `param()` none. */
function psCommand(p: State, first: boolean): Command[] {
  psBlanks(p);
  let c = at(p, p.i);
  const n = at(p, p.i + 1);
  let called = false;
  if (c === '&' && n !== '&') {
    called = true;
  } else if (c === '.' && (isBlank(n) || isSq(n) || isDq(n) || n === '(' || n === '{' || n === '$')) {
    called = true;
  }
  if (called) {
    p.i++;
    psBlanks(p);
    c = at(p, p.i);
  }
  if (c === '{') return [psGroup(p)];
  if (called) return [psSimple(p)];
  if (first) {
    if (c === '[') psAttributes(p);
    const kw = psKeyword(p);
    if (kw !== '') {
      const save = p.i;
      const out = psKeywordCommand(p, kw);
      if (out !== null) return out;
      p.i = save;
    }
  }
  if (psExprStart(p)) return psExprCommand(p);
  return [psSimple(p)];
}

/** [CmdletBinding()] param(...): move past the attributes when a parameter list follows them. */
function psAttributes(p: State): void {
  const save = p.i;
  const ok = p.ok;
  while (at(p, p.i) === '[') {
    const end = psTypeEnd(p);
    if (end < 0) break;
    p.i = end;
    psLines(p);
  }
  if (psKeyword(p) === 'param') return;
  p.i = save;
  p.ok = ok;
}

/** A block run as a command, with its arguments. */
function psGroup(p: State): Command {
  const body = psBlock(p, '}');
  const rest = psSimple(p);
  const bodies: Script[] = [];
  if (rest.words.length > 0) {
    const parts: WordPart[] = [];
    let raw = '';
    for (const w of rest.words) {
      if (parts.length > 0) {
        pushLit(parts, ',', 0);
        raw += ' ';
      }
      pushAll(parts, w.parts);
      raw += w.raw;
    }
    bodies.push(scriptOf([{ k: 'simple', assigns: [{ name: canonName(p, 'args'), value: { raw, parts } }], words: [], redirects: [] }], true));
  }
  bodies.push(body);
  const out = compound('group', bodies, '', []);
  out.redirects = rest.redirects;
  return out;
}

/** Body in braces, after optional blank lines. */
function psBody(p: State): Script {
  psLines(p);
  if (at(p, p.i) === '{') return psBlock(p, '}');
  p.ok = false;
  return { items: [], ok: false };
}

/** Condition in parentheses. */
function psCond(p: State): Script {
  psLines(p);
  if (at(p, p.i) !== '(') {
    p.ok = false;
    return { items: [], ok: false };
  }
  const out = psBlock(p, ')');
  for (const it of out.items) {
    for (const cmd of it.pipeline.cmds) {
      if (cmd.k === 'simple' && cmd.words[0]?.raw === '') cmd.words[0] = litWord('', 'test');
    }
  }
  return out;
}

/** Statements that start with a keyword. null: the word is an ordinary command here. */
function psKeywordCommand(p: State, kw: string): Command[] | null {
  p.i += kw.length;
  const afterWord = p.i;
  psLines(p);
  const c = at(p, p.i);
  if (kw === 'if' || kw === 'while' || kw === 'switch' || kw === 'for' || kw === 'foreach') {
    if (kw !== 'switch' && c !== '(') return null;
    if (kw === 'if') return [psIf(p)];
    if (kw === 'while') {
      const cond = psCond(p);
      return [compound('loop', [cond, psBody(p)], '', [])];
    }
    if (kw === 'for') {
      const head = psCond(p);
      return [compound('loop', [head, psBody(p)], '', [])];
    }
    if (kw === 'foreach') return [psForeach(p)];
    return psSwitch(p);
  }
  if (kw === 'do' || kw === 'try') {
    if (c !== '{') return null;
    const bodies: Script[] = [psBody(p)];
    if (kw === 'do') {
      if (psNext(p, ['while', 'until']) !== '') bodies.push(psCond(p));
      else p.ok = false;
      return [compound('loop', bodies, '', [])];
    }
    while (true) {
      const w = psNext(p, ['catch', 'finally']);
      if (w === '') break;
      psLines(p);
      while (at(p, p.i) === '[') {
        const end = psTypeEnd(p);
        if (end < 0) break;
        p.i = end;
        psLines(p);
        if (at(p, p.i) === ',') p.i++;
        psLines(p);
      }
      bodies.push(psBody(p));
    }
    return [compound('group', bodies, '', [])];
  }
  if (kw === 'function' || kw === 'filter' || kw === 'workflow' || kw === 'configuration') {
    const start = p.i;
    while (p.i < p.s.length) {
      const x = at(p, p.i);
      if (isBlank(x) || x === '(' || x === '{' || psTerm(x)) break;
      p.i++;
    }
    const name = p.s.slice(start, p.i).replace(/^(?:[Gg]lobal|[Ss]cript|[Ll]ocal|[Pp]rivate):/, '');
    psLines(p);
    if (name === '' || (at(p, p.i) !== '(' && at(p, p.i) !== '{')) return null;
    const bodies: Script[] = [];
    if (at(p, p.i) === '(') {
      const params = psParams(p);
      if (params !== null) bodies.push(scriptOf([params], true));
    }
    bodies.push(psBody(p));
    return [compound('func', bodies, name, [])];
  }
  if (kw === 'param') {
    if (c !== '(') return null;
    const params = psParams(p);
    return params === null ? [] : [params];
  }
  if (kw === 'begin' || kw === 'process' || kw === 'end' || kw === 'clean' || kw === 'dynamicparam' || kw === 'trap'
    || kw === 'data' || kw === 'inlinescript' || kw === 'parallel' || kw === 'sequence') {
    if (kw === 'trap' && c === '[') {
      const end = psTypeEnd(p);
      if (end >= 0) p.i = end;
      psLines(p);
    }
    if (at(p, p.i) !== '{') return null;
    return [compound('group', [psBody(p)], '', [])];
  }
  if (kw === 'class' || kw === 'enum') {
    while (p.i < p.s.length && !psTerm(at(p, p.i)) && at(p, p.i) !== '{') p.i++;
    if (at(p, p.i) !== '{') return null;
    p.ok = false;
    return [compound('group', [psBody(p)], '', [])];
  }
  if (kw === 'using') {
    const w = psKeyword(p);
    if (w !== 'namespace' && w !== 'module' && w !== 'assembly') return null;
    while (p.i < p.s.length && at(p, p.i) !== '\n' && at(p, p.i) !== ';') p.i++;
    return [];
  }
  if (kw === 'return' || kw === 'throw') {
    p.i = afterWord;
    psBlanks(p);
    if (psTerm(at(p, p.i)) && at(p, p.i) !== '&') return [simple([litWord(kw, kw)], [])];
    if (p.depth >= MAX_DEPTH) return null;
    p.depth++;
    const out = psCommand(p, true);
    p.depth--;
    return out;
  }
  return null;
}

function psIf(p: State): Command {
  const bodies: Script[] = [psCond(p)];
  bodies.push(psBody(p));
  while (true) {
    const w = psNext(p, ['elseif', 'else']);
    if (w === '') break;
    if (w === 'elseif' || psNext(p, ['if']) !== '') {
      bodies.push(psCond(p));
      bodies.push(psBody(p));
      continue;
    }
    bodies.push(psBody(p));
    break;
  }
  return compound('if', bodies, '', []);
}

/** foreach ($x in list) { }. The cursor is on the parenthesis. */
function psForeach(p: State): Command {
  p.i++;
  psLines(p);
  let name = '';
  if (at(p, p.i) === '$') {
    const v = psVar(p, 0);
    if (v.t === 'var') name = v.name;
  }
  if (name === '' || psNext(p, ['in']) === '') p.ok = false;
  // The list ends at the closing parenthesis, so it is read as a block without its opener.
  const start = p.i;
  p.i--;
  const list = psBlock(p, ')');
  const raw = trimEnd(p.s.slice(start, p.i), ' \t\n)').replace(/^[ \t\n]+/, '');
  const v = psValueOf(list);
  let items: Word[] = [];
  if (v !== null) items = psElems(v.parts, raw);
  else if (list.items.length > 0) items = [{ raw, parts: [{ t: 'cmd', script: list, q: 0 }] }];
  return compound('for', [psBody(p)], name, items);
}

function psSwitch(p: State): Command[] | null {
  const items: Word[] = [];
  while (isDash(at(p, p.i))) {
    const w = psArg(p);
    psBlanks(p);
    if (lowerAscii(litText(w.parts)) === '-file' && !psTerm(at(p, p.i))) {
      items.push(psArg(p));
      psBlanks(p);
    }
  }
  if (at(p, p.i) === '(') {
    const start = p.i;
    const script = psBlock(p, ')');
    items.push(psScriptWord(script, p.s.slice(start, p.i)));
  }
  psLines(p);
  if (items.length === 0 || at(p, p.i) !== '{') return null;
  p.i++;
  const bodies: Script[] = [];
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return [compound('case', bodies, '', items)];
  }
  p.depth++;
  while (true) {
    psLines(p);
    const c = at(p, p.i);
    if (c === '' || c === '}') break;
    if (c === ';') {
      p.i++;
      continue;
    }
    const before = p.i;
    if (c === '{') {
      bodies.push(psBlock(p, '}'));
    } else {
      const parts: WordPart[] = [];
      if (isSq(c) || isDq(c) || c === '$' || c === '(' || c === '[') pushAll(parts, psPrimary(p));
      else psWordParts(p, parts);
      if (!isLiteral(parts)) bodies.push(scriptOf([simple([litWord('', 'test'), { raw: p.s.slice(before, p.i), parts }], [])], true));
    }
    psLines(p);
    if (at(p, p.i) === '{') bodies.push(psBlock(p, '}'));
    else p.ok = false;
    if (p.i === before) p.i++;
  }
  p.depth--;
  if (at(p, p.i) === '}') p.i++;
  else p.ok = false;
  return [compound('case', bodies, '', items)];
}

/** Parameter list. Defaults are assignments; null when there are none. */
function psParams(p: State): Simple | null {
  const out = simple([], []);
  p.i++;
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return null;
  }
  p.depth++;
  while (true) {
    psLines(p);
    const c = at(p, p.i);
    if (c === '' || c === ')') break;
    if (c === ',') {
      p.i++;
      continue;
    }
    if (c === '[') {
      const end = psTypeEnd(p);
      if (end >= 0) {
        p.i = end;
        continue;
      }
    }
    if (c === '$') {
      const v = psVar(p, 0);
      psLines(p);
      if (at(p, p.i) === '=') {
        p.i++;
        psLines(p);
        const start = p.i;
        const toks = psExpr(p, true);
        if (v.t === 'var') out.assigns.push({ name: v.name, value: psToksWord(toks, p.s.slice(start, p.i)) });
      } else if (v.t === 'var') out.assigns.push({ name: v.name, value: { raw: '', parts: [] } });
      continue;
    }
    p.ok = false;
    p.i++;
  }
  p.depth--;
  if (at(p, p.i) === ')') p.i++;
  else p.ok = false;
  if (out.assigns.length === 0) return null;
  // the word tells a parameter list from plain assignments
  out.words.push(litWord('param', 'param'));
  return out;
}

/* ------------------------------------------------------------------ */
/* PowerShell: command mode                                             */
/* ------------------------------------------------------------------ */

function psSimple(p: State): Simple {
  const words: Word[] = [];
  const redirects: Redirect[] = [];
  while (true) {
    psBlanks(p);
    const c = at(p, p.i);
    if (psTerm(c)) break;
    if (psRedirect(p, redirects)) continue;
    if (has(p, '--%') && (isBlank(at(p, p.i + 3)) || at(p, p.i + 3) === '')) {
      p.i += 3;
      psVerbatim(p, words);
      break;
    }
    const before = p.i;
    const w = psArg(p);
    if (p.i === before) {
      p.ok = false;
      p.i++;
      continue;
    }
    words.push(w);
  }
  return simple(words, redirects);
}

/** Text after the stop parsing token: plain words up to a pipe or the end of the line. */
function psVerbatim(p: State, words: Word[]): void {
  while (true) {
    while (isBlank(at(p, p.i))) p.i++;
    let c = at(p, p.i);
    if (c === '' || c === '\n' || c === '|') return;
    const start = p.i;
    const parts: WordPart[] = [];
    let quoted = false;
    while (true) {
      c = at(p, p.i);
      if (c === '' || c === '\n' || (!quoted && (isBlank(c) || c === '|'))) break;
      if (c === '"') {
        quoted = !quoted;
        pushLit(parts, '', 2);
        p.i++;
      } else if (c === '%') {
        const n = parts.length;
        cmdVar(p, parts, quoted ? 2 : 0);
        const last = lastPart(parts);
        if (parts.length > n && last !== null && last.t === 'var') parts[parts.length - 1] = { t: 'var', name: canonName(p, 'env:' + last.name), op: last.op, q: last.q };
      } else {
        pushLit(parts, c, quoted ? 2 : 0);
        p.i++;
      }
    }
    if (quoted) p.ok = false;
    words.push({ raw: p.s.slice(start, p.i), parts });
  }
}

/** Reads one redirection when there is one at the cursor. */
function psRedirect(p: State, redirects: Redirect[]): boolean {
  let j = p.i;
  let c = at(p, j);
  let fd: number | null = null;
  let all = false;
  if (isDigit(c) || c === '*') {
    if (c === '*') all = true;
    else fd = c.charCodeAt(0) - 48;
    j++;
    c = at(p, j);
    if (c !== '>') return false;
  }
  if (c === '<') {
    // PowerShell reserves '<'; the text is still read as an input file.
    p.ok = false;
    p.i = j + 1;
    psBlanks(p);
    redirects.push({ fd: null, op: '<', target: psArg(p), heredoc: null, heredocQuoted: false });
    return true;
  }
  if (c !== '>') return false;
  j++;
  let op = '>';
  if (at(p, j) === '>') {
    op = '>>';
    j++;
  } else if (at(p, j) === '&' && isDigit(at(p, j + 1))) {
    const d = at(p, j + 1);
    p.i = j + 2;
    redirects.push({ fd, op: '>&', target: litWord(d, d), heredoc: null, heredocQuoted: false });
    return true;
  }
  if (all) op = '&' + op;
  p.i = j;
  psBlanks(p);
  if (psTerm(at(p, p.i))) p.ok = false;
  let target = psArg(p);
  if (lowerAscii(target.raw) === '$null') target = litWord(target.raw, '/dev/null');
  redirects.push({ fd, op, target, heredoc: null, heredocQuoted: false });
  return true;
}

/** One argument. A comma list is one word. */
function psArg(p: State): Word {
  const start = p.i;
  const parts: WordPart[] = [];
  let end = p.i;
  while (true) {
    psWordParts(p, parts);
    end = p.i;
    const ok = p.ok;
    psBlanks(p);
    if (at(p, p.i) !== ',') {
      p.i = end;
      p.ok = ok;
      break;
    }
    p.i++;
    end = p.i;
    if (parts.length > 0) pushLit(parts, ',', 0);
    psLines(p);
    if (psTerm(at(p, p.i))) break;
  }
  return { raw: p.s.slice(start, end), parts };
}

/** Reads the pieces of one word in command mode and appends them. */
function psWordParts(p: State, parts: WordPart[]): void {
  let first = true;
  const c0 = at(p, p.i);
  if (c0 === '~') {
    const n = at(p, p.i + 1);
    if (n === '/' || n === '\\' || n === ',' || isBlank(n) || psTerm(n)) {
      parts.push({ t: 'tilde', v: '' });
      p.i++;
      first = false;
    }
  } else if (c0 !== '-' && isDash(c0)) {
    pushLit(parts, '-', 0);
    p.i++;
    first = false;
  }
  while (p.i < p.s.length) {
    const c = at(p, p.i);
    if (isBlank(c) || psTerm(c) || c === ',' || c === '>' || c === '<') return;
    if (c === '`') {
      if (at(p, p.i + 1) === '\n') return;
      pushLit(parts, psEscape(p), 0);
    } else if (isSq(c)) {
      psSingle(p, parts);
    } else if (isDq(c)) {
      psDouble(p, parts);
    } else if (c === '$') {
      if (at(p, p.i + 1) === '(') {
        psDollarParen(p, parts, 0);
      } else if (first) {
        const start = p.i;
        pushAll(parts, psPostfix(p, start, [psVar(p, 0)], false));
      } else {
        const v = psVar(p, 0);
        if (v.t === 'lit') pushLit(parts, v.v, 0);
        else parts.push(v);
      }
    } else if (c === '(') {
      if (!first) return;
      const start = p.i;
      pushAll(parts, psPostfix(p, start, psParen(p), false));
    } else if (c === '@' && first) {
      psAt(p, parts);
    } else if (c === '{') {
      const prev = first ? '' : at(p, p.i - 1);
      const end = at(p, p.i + 1) === '{' || prev === '@' || prev === '^' || prev === '=' ? psBraceEnd(p) : -1;
      if (end < 0) {
        if (first) parts.push({ t: 'cmd', script: psBlock(p, '}'), q: 0 });
        return;
      }
      pushLit(parts, p.s.slice(p.i, end), 0);
      p.i = end;
    } else {
      pushLit(parts, c, 0);
      p.i++;
    }
    first = false;
  }
}

/** End of a blank free `{...}` inside a word such as HEAD@{1}, or -1. */
function psBraceEnd(p: State): number {
  let depth = 0;
  let j = p.i;
  const max = p.i + LOOK;
  while (j < p.s.length && j < max) {
    const c = at(p, j);
    if (isBlank(c) || c === '\n') return -1;
    if (c === '{') depth++;
    if (c === '}') {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return -1;
}

/** Backtick escape. The cursor is on the backtick. */
function psEscape(p: State): string {
  const c = at(p, p.i + 1);
  p.i += 2;
  if (c === '') {
    p.i = p.s.length;
    p.ok = false;
    return '';
  }
  if (c === 'n') return '\n';
  if (c === 'r') return '\r';
  if (c === 't') return '\t';
  if (c === '0') return '\0';
  if (c === 'a') return '\x07';
  if (c === 'b') return '\b';
  if (c === 'f') return '\f';
  if (c === 'v') return '\v';
  if (c === 'u' && at(p, p.i) === '{') {
    let j = p.i + 1;
    let code = 0;
    while (j < p.i + 7 && /^[0-9A-Fa-f]$/.test(at(p, j))) {
      code = code * 16 + parseInt(at(p, j), 16);
      j++;
    }
    if (at(p, j) === '}' && j > p.i + 1 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
      p.i = j + 1;
      return String.fromCodePoint(code);
    }
  }
  return c;
}

function psSingle(p: State, parts: WordPart[]): void {
  p.i++;
  let v = '';
  while (true) {
    const c = at(p, p.i);
    if (c === '') {
      p.ok = false;
      break;
    }
    p.i++;
    if (isSq(c)) {
      if (!isSq(at(p, p.i))) break;
      p.i++;
    }
    v += c;
  }
  parts.push({ t: 'lit', v, q: 1 });
}

function psDouble(p: State, parts: WordPart[]): void {
  p.i++;
  psExpandable(p, parts, true);
}

/** Text with expansions, up to the closing quote (quoted) or the end of the text (here string). */
function psExpandable(p: State, parts: WordPart[], quoted: boolean): void {
  const out: WordPart[] = [];
  while (true) {
    const c = at(p, p.i);
    if (c === '') {
      if (quoted) p.ok = false;
      break;
    }
    if (quoted && isDq(c)) {
      p.i++;
      if (!isDq(at(p, p.i))) break;
      pushLit(out, c, 2);
      p.i++;
    } else if (c === '`') {
      if (at(p, p.i + 1) === '\n') {
        pushLit(out, '\n', 2);
        p.i += 2;
      } else {
        pushLit(out, psEscape(p), 2);
      }
    } else if (c === '$' && at(p, p.i + 1) === '(') {
      psDollarParen(p, out, 2);
    } else if (c === '$') {
      const v = psVar(p, 2);
      if (v.t === 'lit') pushLit(out, v.v, 2);
      else out.push(v);
    } else {
      pushLit(out, c, 2);
      p.i++;
    }
  }
  if (out.length === 0) out.push({ t: 'lit', v: '', q: 2 });
  pushAll(parts, out);
}

/** Variable at the cursor. A dollar sign that starts nothing is a literal. */
function psVar(p: State, q: 0 | 2): WordPart {
  p.i++;
  const c = at(p, p.i);
  if (c === '{') {
    const end = p.s.indexOf('}', p.i);
    if (end < 0) {
      p.ok = false;
      p.i++;
      return { t: 'lit', v: '${', q };
    }
    const name = p.s.slice(p.i + 1, end);
    p.i = end + 1;
    return { t: 'var', name: psName(p, name), op: '', q };
  }
  if (c === '$' || c === '?' || c === '^') {
    p.i++;
    return { t: 'var', name: c, op: '', q };
  }
  if (!isNameChar(c)) return { t: 'lit', v: '$', q };
  const start = p.i;
  while (isNameChar(at(p, p.i))) p.i++;
  if (at(p, p.i) === ':' && isNameChar(at(p, p.i + 1))) {
    p.i++;
    while (isNameChar(at(p, p.i))) p.i++;
  }
  const text = p.s.slice(start, p.i);
  const low = lowerAscii(text);
  if (low === 'true' || low === 'false' || low === 'null') return { t: 'lit', v: '$' + low, q };
  return { t: 'var', name: psName(p, text), op: '', q };
}

/** Reported name of a variable: scope dropped, usual spelling. */
function psName(p: State, text: string): string {
  const k = text.indexOf(':');
  if (k > 0) {
    const scope = lowerAscii(text.slice(0, k));
    const rest = text.slice(k + 1);
    if (scope === 'env') return canonName(p, 'env:' + rest);
    if (scope === 'global' || scope === 'script' || scope === 'local' || scope === 'private' || scope === 'using' || scope === 'variable') {
      return canonName(p, rest);
    }
  }
  return canonName(p, text);
}

/** `$(...)`. A plain value inside is used directly, anything else is a command part. */
function psDollarParen(p: State, parts: WordPart[], q: 0 | 2): void {
  p.i++;
  const script = psBlock(p, ')');
  const v = psValueOf(script);
  if (v !== null) {
    let plain = true;
    for (const x of v.parts) if (x.t !== 'lit' && x.t !== 'var') plain = false;
    if (plain) {
      for (const x of v.parts) {
        if (x.t === 'lit') pushLit(parts, x.v, q);
        else if (x.t === 'var') parts.push({ t: 'var', name: x.name, op: x.op, q });
      }
      return;
    }
  }
  parts.push({ t: 'cmd', script, q });
}

/** `(...)` as a value. */
function psParen(p: State): WordPart[] {
  const script = psBlock(p, ')');
  const v = psValueOf(script);
  if (v !== null) return v.parts;
  return [{ t: 'cmd', script, q: 0 }];
}

/** The value of a script that is one bare expression, else null. */
function psValueOf(script: Script): Word | null {
  const item = script.items[0];
  if (!script.ok || script.items.length !== 1 || item === undefined) return null;
  const c = item.pipeline.cmds[0];
  if (item.pipeline.cmds.length !== 1 || c === undefined) return null;
  if (c.k !== 'simple' || c.redirects.length > 0 || c.words.length !== 2) return null;
  const head = c.words[0];
  const value = c.words[1];
  if (head === undefined || value === undefined) return null;
  if (head.raw !== '' || litText(head.parts) !== 'Write-Output') return null;
  return value;
}

function psScriptWord(script: Script, raw: string): Word {
  const v = psValueOf(script);
  if (v !== null) return { raw, parts: v.parts };
  return { raw, parts: [{ t: 'cmd', script, q: 0 }] };
}

/** Everything that starts with '@': arrays, hash tables, here strings, splatting. */
function psAt(p: State, parts: WordPart[]): void {
  const n = at(p, p.i + 1);
  if (n === '(') {
    p.i++;
    const start = p.i - 1;
    pushAll(parts, psPostfix(p, start, psParen(p), false));
    return;
  }
  if (n === '{') {
    psHash(p, parts);
    return;
  }
  if (isSq(n) || isDq(n)) {
    let j = p.i + 2;
    while (isBlank(at(p, j))) j++;
    if (at(p, j) === '\n') {
      const q = isSq(n) ? "'" : '"';
      const end = p.s.indexOf('\n' + q + '@', j);
      let body = '';
      if (end < 0) {
        p.ok = false;
        body = p.s.slice(j + 1);
        p.i = p.s.length;
      } else {
        body = end > j ? p.s.slice(j + 1, end) : '';
        p.i = end + 3;
      }
      if (q === "'") {
        parts.push({ t: 'lit', v: body, q: 1 });
      } else {
        const sub = subState(p, body);
        psExpandable(sub, parts, false);
        if (!sub.ok) p.ok = false;
      }
      return;
    }
  }
  if (isNameChar(n)) {
    const v = psVar(p, 0);
    parts.push(v);
    return;
  }
  pushLit(parts, '@', 0);
  p.i++;
}

/** `@{ key = value; ... }` as one word that keeps the parts of its values. */
function psHash(p: State, parts: WordPart[]): void {
  p.i += 2;
  pushLit(parts, '@{', 0);
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return;
  }
  p.depth++;
  let count = 0;
  while (true) {
    psLines(p);
    const c = at(p, p.i);
    if (c === '' || c === '}') break;
    if (c === ';') {
      p.i++;
      continue;
    }
    if (c === ')' || c === '|' || c === '&' || c === '=') {
      p.ok = false;
      p.i++;
      continue;
    }
    if (count > 0) pushLit(parts, ';', 0);
    count++;
    const before = p.i;
    if (isSq(c) || isDq(c) || c === '$' || c === '(' || c === '[') {
      pushAll(parts, psPrimary(p));
    } else {
      while (p.i < p.s.length && at(p, p.i) !== '=' && !isBlank(at(p, p.i)) && !psTerm(at(p, p.i))) p.i++;
      pushLit(parts, p.s.slice(before, p.i), 0);
    }
    psBlanks(p);
    if (at(p, p.i) === '=') {
      p.i++;
      pushLit(parts, '=', 0);
      psLines(p);
      pushAll(parts, psValue(p).parts);
    }
    if (p.i === before) {
      p.ok = false;
      p.i++;
    }
  }
  p.depth--;
  if (at(p, p.i) === '}') p.i++;
  else p.ok = false;
  pushLit(parts, '}', 0);
}

/* ------------------------------------------------------------------ */
/* PowerShell: expression mode                                          */
/* ------------------------------------------------------------------ */

/** True when the statement at the cursor is an expression, not a command. */
function psExprStart(p: State): boolean {
  const c = at(p, p.i);
  const n = at(p, p.i + 1);
  if (c === '$' || c === '(' || c === '@' || c === ',' || c === '!' || isSq(c) || isDq(c)) return true;
  if (c === '[') return psTypeEnd(p) >= 0;
  if (c === '+' || isDash(c)) {
    if (n === '$' || n === '(' || isDigit(n) || n === c) return true;
    const w = lettersAt(p, p.i + 1);
    return w === 'not' || w === 'bnot' || w === 'join' || w === 'split' || w === 'csplit' || w === 'isplit';
  }
  if (isDigit(c)) {
    let j = p.i;
    while (isNameChar(at(p, j)) || at(p, j) === '.') j++;
    const x = at(p, j);
    if (!(isBlank(x) || psTerm(x) || x === ',' || x === '+' || x === '-' || x === '*' || x === '/')) return false;
    return /^[0-9.]+(?:[KkMmGgTtPp][Bb])?$|^0[Xx][0-9A-Fa-f]+$/.test(p.s.slice(p.i, j));
  }
  return false;
}

/** End of the type literal at the cursor (after its bracket), or -1. */
function psTypeEnd(p: State): number {
  let depth = 0;
  let j = p.i;
  const max = p.i + LOOK;
  if (!(isLetter(at(p, j + 1)) || isBlank(at(p, j + 1)) || at(p, j + 1) === '_')) return -1;
  while (j < p.s.length && j < max) {
    const c = at(p, j);
    if (c === '[') depth++;
    if (c === ']') {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return -1;
}

/** Assignment at the cursor: the names, and the position and text of the operator. Look ahead only. */
function psAssignHead(p: State): { names: string[]; op: string; end: number } | null {
  const save = p.i;
  const names: string[] = [];
  let out: { names: string[]; op: string; end: number } | null = null;
  const ok = p.ok;
  while (true) {
    while (isBlank(at(p, p.i))) p.i++;
    if (at(p, p.i) === '[') {
      const end = psTypeEnd(p);
      if (end < 0) break;
      p.i = end;
      continue;
    }
    if (at(p, p.i) !== '$' || at(p, p.i + 1) === '(') break;
    const v = psVar(p, 0);
    let name = v.t === 'var' ? v.name : litText([v]).slice(1);
    const tail = p.i;
    while (p.i < tail + LOOK) {
      const c = at(p, p.i);
      if (c === '.' && isNameChar(at(p, p.i + 1))) {
        p.i++;
        while (isNameChar(at(p, p.i))) p.i++;
      } else if (c === '[') {
        let j = p.i;
        let depth = 0;
        while (j < p.s.length && j < tail + LOOK) {
          if (at(p, j) === '[') depth++;
          if (at(p, j) === ']') depth--;
          if (depth === 0 || at(p, j) === '\n') break;
          j++;
        }
        if (at(p, j) !== ']') break;
        p.i = j + 1;
      } else {
        break;
      }
    }
    name += p.s.slice(tail, p.i);
    names.push(name);
    while (isBlank(at(p, p.i))) p.i++;
    if (at(p, p.i) === ',') {
      p.i++;
      continue;
    }
    const c = at(p, p.i);
    const n = at(p, p.i + 1);
    if (c === '=' && n !== '=') out = { names, op: '=', end: p.i + 1 };
    else if ((c === '+' || c === '-' || c === '*' || c === '/' || c === '%') && n === '=') out = { names, op: c + '=', end: p.i + 2 };
    else if (has(p, '??=')) out = { names, op: '??=', end: p.i + 3 };
    else if ((has(p, '++') || has(p, '--')) && names.length === 1) out = { names, op: c + c, end: p.i + 2 };
    break;
  }
  p.i = save;
  p.ok = ok;
  return out;
}

/** The statement on the right of '=' as one word. */
function psValue(p: State): Word {
  const start = p.i;
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return { raw: '', parts: [] };
  }
  p.depth++;
  const saved = p.ok;
  p.ok = true;
  const c = at(p, p.i);
  let parts: WordPart[] = [];
  if (c === '{') {
    parts = psPrimary(p);
    p.ok = p.ok && saved;
  } else if (psTerm(c) && c !== '&') {
    p.ok = false;
  } else {
    const pipeline = psPipeline(p);
    const script: Script = { items: pipeline.cmds.length > 0 ? [{ pipeline, sep: '' }] : [], ok: p.ok };
    p.ok = saved && p.ok;
    parts = psScriptWord(script, '').parts;
  }
  p.depth--;
  return { raw: p.s.slice(start, p.i), parts };
}

/** A statement in expression mode: an assignment, a call, or a printed value. */
function psExprCommand(p: State): Command[] {
  const head = psAssignHead(p);
  if (head !== null) {
    const assigns: Assign[] = [];
    const start = p.i;
    p.i = head.end;
    let value: Word = { raw: p.s.slice(start, p.i), parts: [] };
    if (head.op !== '++' && head.op !== '--') {
      psLines(p);
      value = psValue(p);
    }
    for (const name of head.names) {
      let parts = value.parts;
      if (head.op !== '=' && head.op !== '??=') {
        parts = [{ t: 'var', name, op: '', q: 0 }];
        pushAll(parts, value.parts);
      }
      assigns.push({ name, value: { raw: value.raw, parts } });
    }
    return [{ k: 'simple', assigns, words: [], redirects: [] }];
  }
  const start = p.i;
  const toks = psExpr(p, false);
  const text = trimEnd(p.s.slice(start, p.i), ' \t');
  const redirects: Redirect[] = [];
  psBlanks(p);
  while (psRedirect(p, redirects)) psBlanks(p);
  const only = toks[0];
  if (toks.length === 1 && only !== undefined && only.op === '') {
    const part = only.parts[0];
    if (only.parts.length === 1 && part !== undefined && part.t === 'cmd' && part.script.items.length > 0) {
      const script = part.script;
      const item = script.items[0];
      const cmd = item === undefined ? undefined : item.pipeline.cmds[0];
      if (script.items.length === 1 && item !== undefined && cmd !== undefined && (redirects.length === 0 || item.pipeline.cmds.length === 1)) {
        for (const r of redirects) cmd.redirects.push(r);
        return item.pipeline.cmds;
      }
      const group = compound('group', [script], '', []);
      group.redirects = redirects;
      return [group];
    }
  }
  return [psToksCommand(toks, text, redirects)];
}

function psIsTransform(op: string): boolean {
  return /^-(?:[ic]?(?:replace|split)|join|f)$/.test(op);
}

/** The command that stands for an expression. */
function psToksCommand(toks: Tok[], text: string, redirects: Redirect[]): Simple {
  const only = toks[0];
  if (toks.length === 1 && only !== undefined && only.op === '') {
    return simple([litWord('', 'Write-Output'), { raw: only.raw, parts: only.parts }], redirects);
  }
  let transform = false;
  for (const t of toks) if (psIsTransform(t.op)) transform = true;
  if (transform) return simple([litWord(text, text), ...psNested(toks)], redirects);
  const words = [litWord('', 'test')];
  for (const t of toks) words.push(t.op !== '' ? litWord(t.op, t.op) : { raw: t.raw, parts: t.parts });
  return simple(words, redirects);
}

/** An expression as one word. */
function psToksWord(toks: Tok[], raw: string): Word {
  const only = toks[0];
  if (only === undefined) return { raw, parts: [] };
  if (toks.length === 1 && only.op === '') return { raw, parts: only.parts };
  return { raw, parts: [{ t: 'cmd', script: scriptOf([psToksCommand(toks, raw, [])], true), q: 0 }] };
}

/** Operands that hold a variable or a command. */
function psNested(toks: Tok[]): Word[] {
  const out: Word[] = [];
  for (const t of toks) if (t.op === '' && !isLiteral(t.parts)) out.push({ raw: t.raw, parts: t.parts });
  return out;
}

/** Reads an expression and folds what is literal. With lines true, newlines are blanks. */
function psExpr(p: State, lines: boolean): Tok[] {
  const toks: Tok[] = [];
  let operand = false;
  while (true) {
    if (lines || (toks.length > 0 && !operand)) psLines(p);
    else psBlanks(p);
    const c = at(p, p.i);
    const n = at(p, p.i + 1);
    if (psTerm(c) || c === ']' || c === '>') break;
    if ((c === '*' || isDigit(c)) && n === '>') break;
    if (c === ',') {
      if (operand) break;
      p.i++;
      continue;
    }
    if (isDash(c) && isLetter(n)) {
      const w = lettersAt(p, p.i + 1);
      p.i += 1 + w.length;
      toks.push({ op: '-' + w, parts: [], raw: '' });
      operand = false;
      continue;
    }
    if (operand || c === '!' || ((c === '+' || isDash(c)) && !isDigit(n))) {
      let op = '';
      if (has(p, '..') || has(p, '??') || has(p, '==') || has(p, '++') || has(p, '--')) op = p.s.slice(p.i, p.i + 2);
      else if (isDash(c)) op = '-';
      else if (c === '+' || c === '*' || c === '/' || c === '%' || c === '=' || c === '?' || c === ':' || c === '!') op = c;
      if (op !== '') {
        p.i += op.length;
        toks.push({ op, parts: [], raw: '' });
        operand = false;
        continue;
      }
      p.ok = false;
      if (c === '<') {
        p.i++;
        continue;
      }
    }
    const start = p.i;
    const parts = psList(p, lines);
    if (p.i === start) {
      p.ok = false;
      p.i++;
      continue;
    }
    toks.push({ op: '', parts, raw: p.s.slice(start, p.i) });
    operand = true;
  }
  return psFold(toks);
}

/** Operands joined by commas, as the parts of one word. */
function psList(p: State, lines: boolean): WordPart[] {
  const parts = psPrimary(p).slice();
  while (true) {
    const save = p.i;
    const ok = p.ok;
    if (lines) psLines(p);
    else psBlanks(p);
    if (at(p, p.i) !== ',') {
      p.i = save;
      p.ok = ok;
      return parts;
    }
    p.i++;
    pushLit(parts, ',', 0);
    psLines(p);
    const c = at(p, p.i);
    if (psTerm(c) || c === ']') return parts;
    pushAll(parts, psPrimary(p));
  }
}

/** One operand with its casts, members, indexes and calls. */
function psPrimary(p: State): WordPart[] {
  let cast = '';
  while (at(p, p.i) === '[') {
    const end = psTypeEnd(p);
    if (end < 0) break;
    const start = p.i;
    const text = p.s.slice(start, end);
    p.i = end;
    if (has(p, '::')) return psPostfix(p, start, [{ t: 'lit', v: text, q: 0 }], true);
    psBlanks(p);
    const c = at(p, p.i);
    if (!(c === '$' || c === '(' || c === '@' || c === '[' || c === '{' || c === '-' || isSq(c) || isDq(c) || isDigit(c))) {
      return [{ t: 'lit', v: text, q: 0 }];
    }
    cast = lowerAscii(text);
  }
  const start = p.i;
  const c = at(p, p.i);
  let parts: WordPart[] = [];
  if (c === '$') {
    if (at(p, p.i + 1) === '(') psDollarParen(p, parts, 0);
    else parts.push(psVar(p, 0));
  } else if (isSq(c)) {
    psSingle(p, parts);
  } else if (isDq(c)) {
    psDouble(p, parts);
  } else if (c === '(') {
    parts = psParen(p);
  } else if (c === '@') {
    psAt(p, parts);
  } else if (c === '{') {
    parts.push({ t: 'cmd', script: psBlock(p, '}'), q: 0 });
  } else if (isDigit(c) || (isDash(c) && isDigit(at(p, p.i + 1)))) {
    p.i++;
    while (isNameChar(at(p, p.i)) || (at(p, p.i) === '.' && isDigit(at(p, p.i + 1)))) p.i++;
    parts.push({ t: 'lit', v: p.s.slice(start, p.i), q: 0 });
  } else {
    while (p.i < p.s.length) {
      const x = at(p, p.i);
      if (!(isNameChar(x) || x === '\\' || x === '/' || x === ':' || x === '.' || x === '-' || x === '*' || x === '~' || x === '[')) break;
      p.i++;
    }
    parts.push({ t: 'lit', v: p.s.slice(start, p.i), q: 0 });
    return parts;
  }
  parts = psPostfix(p, start, parts, true);
  const code0 = soleLit(parts);
  if (cast === '[char]' && code0 !== null) {
    const v = code0.v;
    if (/^(?:[0-9]{1,5}|0[Xx][0-9A-Fa-f]{1,4})$/.test(v)) {
      const code = /^0[Xx]/.test(v) ? parseInt(v.slice(2), 16) : parseInt(v, 10);
      if (code < 0xd800) return [{ t: 'lit', v: String.fromCharCode(code), q: 1 }];
    }
  }
  return parts;
}

/** Members, indexes and calls after an operand that starts at `start`. */
function psPostfix(p: State, start: number, base: WordPart[], expr: boolean): WordPart[] {
  const tail = p.i;
  const nested: Word[] = [];
  let call = false;
  if (!isLiteral(base)) nested.push({ raw: p.s.slice(start, p.i), parts: base });
  while (true) {
    const c = at(p, p.i);
    const n = at(p, p.i + 1);
    if (c === '[') {
      if (p.depth >= MAX_DEPTH) {
        p.ok = false;
        break;
      }
      const before = p.i;
      p.i++;
      p.depth++;
      const words = psNested(psExpr(p, true));
      p.depth--;
      if (at(p, p.i) !== ']') {
        // Not an index: `$x[` in the middle of plain text.
        p.ok = false;
        if (p.i === before + 1) break;
        continue;
      }
      p.i++;
      for (const w of words) {
        nested.push(w);
        for (const x of w.parts) if (x.t === 'cmd') call = true;
      }
      continue;
    }
    const stat = c === ':' && n === ':';
    if (!stat && c !== '.') break;
    const m = stat ? at(p, p.i + 2) : n;
    if (!(isNameChar(m) || isSq(m) || isDq(m) || m === '$' || m === '(')) break;
    p.i += stat ? 2 : 1;
    if (stat) call = true;
    if (isNameChar(m)) {
      while (isNameChar(at(p, p.i))) p.i++;
    } else {
      const from = p.i;
      const parts: WordPart[] = [];
      if (isSq(m)) psSingle(p, parts);
      else if (isDq(m)) psDouble(p, parts);
      else if (m === '$' && at(p, p.i + 1) !== '(') parts.push(psVar(p, 0));
      else if (m === '$') psDollarParen(p, parts, 0);
      else pushAll(parts, psParen(p));
      if (!isLiteral(parts)) nested.push({ raw: p.s.slice(from, p.i), parts });
    }
    if (at(p, p.i) === '(') {
      call = true;
      psCallArgs(p, nested);
    } else if (at(p, p.i) === '{') {
      call = true;
      const from = p.i;
      const script = psBlock(p, '}');
      nested.push({ raw: p.s.slice(from, p.i), parts: [{ t: 'cmd', script, q: 0 }] });
    }
  }
  if (expr && (has(p, '++') || has(p, '--'))) p.i += 2;
  if (p.i === tail) return base;
  const b = base[0];
  if (!call && base.length === 1 && b !== undefined) {
    if (b.t === 'var') return [{ t: 'var', name: b.name, op: b.op + p.s.slice(tail, p.i), q: b.q }];
    if (b.t === 'cmd') return base;
  }
  const text = p.s.slice(start, p.i);
  return [{ t: 'cmd', script: scriptOf([simple([litWord(text, text), ...nested], [])], true), q: 0 }];
}

/** Arguments of a method call. Those that are not literal are added to nested. */
function psCallArgs(p: State, nested: Word[]): void {
  p.i++;
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return;
  }
  p.depth++;
  while (true) {
    psLines(p);
    const c = at(p, p.i);
    if (c === '') {
      p.ok = false;
      break;
    }
    if (c === ')') {
      p.i++;
      break;
    }
    const before = p.i;
    for (const w of psNested(psExpr(p, true))) {
      for (const e of psElems(w.parts, w.raw)) if (!isLiteral(e.parts)) nested.push(e);
    }
    if (at(p, p.i) === ',') {
      p.i++;
    } else if (at(p, p.i) !== ')' && at(p, p.i) !== '') {
      p.ok = false;
      p.i++;
    } else if (p.i === before) {
      p.i++;
    }
  }
  p.depth--;
}

/** Split the parts of a list at its unquoted commas. */
function psElems(parts: WordPart[], raw: string): Word[] {
  const out: Word[] = [];
  let cur: WordPart[] = [];
  let commas = false;
  for (const x of parts) {
    if (x.t === 'lit' && x.q === 0 && x.v.includes(',')) {
      commas = true;
      let begun = false;
      for (const bit of x.v.split(',')) {
        if (begun) {
          if (cur.length > 0) out.push({ raw: litText(cur), parts: cur });
          cur = [];
        }
        begun = true;
        if (bit !== '') cur.push({ t: 'lit', v: bit, q: 0 });
      }
    } else {
      cur.push(x);
    }
  }
  if (cur.length > 0) out.push({ raw: litText(cur), parts: cur });
  if (!commas) return [{ raw, parts }];
  for (const w of out) if (!isLiteral(w.parts)) w.raw = raw;
  return out;
}

function psIsNumber(parts: WordPart[]): boolean {
  const x = soleLit(parts);
  return x !== null && x.q === 0 && /^[0-9.]+$/.test(x.v);
}

/** Fold `+`, `..`, `-f` and `-join` over their operands. */
function psFold(toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  let k = 0;
  while (k < toks.length) {
    const t = toks[k];
    if (t === undefined) break;
    const before = out[out.length - 1];
    const after = toks[k + 1];
    const left = before !== undefined && before.op === '' ? before : null;
    const right = after !== undefined && after.op === '' ? after : null;
    let parts: WordPart[] | null = null;
    if (t.op !== '' && right !== null) {
      if (left !== null && t.op === '+' && !(psIsNumber(left.parts) && psIsNumber(right.parts))) {
        parts = left.parts;
        pushAll(parts, right.parts);
      } else if (left !== null && t.op === '..') {
        parts = left.parts.slice();
        pushLit(parts, '..', 0);
        for (const x of right.parts) {
          if (x.t === 'lit') pushLit(parts, x.v, x.q);
          else parts.push(x);
        }
      } else if (left !== null && t.op === '-f' && isLiteral(left.parts)) {
        parts = psFormat(litText(left.parts), psElems(right.parts, right.raw));
      } else if (t.op === '-join') {
        const src = left !== null ? left : right;
        const elems = psElems(src.parts, src.raw);
        const sep = left !== null ? right.parts : [];
        if (isLiteral(sep) && (elems.length > 1 || isLiteral(src.parts))) {
          parts = [];
          for (const e of elems) {
            if (parts.length > 0 && litText(sep) !== '') parts.push({ t: 'lit', v: litText(sep), q: 1 });
            pushAll(parts, e.parts);
          }
        }
      }
    }
    if (parts !== null && right !== null) {
      const raw = left !== null ? left.raw + ' ' + t.op + ' ' + right.raw : t.op + ' ' + right.raw;
      if (left !== null) out.pop();
      out.push({ op: '', parts, raw });
      k += 2;
      continue;
    }
    out.push(t);
    k++;
  }
  return out;
}

/** The -f operator. null when the format has an item that is not there. */
function psFormat(fmt: string, args: Word[]): WordPart[] | null {
  const out: WordPart[] = [];
  let i = 0;
  while (i < fmt.length) {
    const c = fmt.charAt(i);
    if ((c === '{' || c === '}') && fmt.charAt(i + 1) === c) {
      pushLit(out, c, 2);
      i += 2;
    } else if (c === '{') {
      const end = fmt.indexOf('}', i);
      const m = end < 0 ? null : /^[ ]*([0-9]{1,3})[^{}]*$/.exec(fmt.slice(i + 1, end));
      if (m === null) return null;
      const arg = args[parseInt(m[1] ?? '', 10)];
      if (arg === undefined) return null;
      pushAll(out, arg.parts);
      i = end + 1;
    } else {
      pushLit(out, c, 2);
      i++;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* cmd.exe                                                              */
/* ------------------------------------------------------------------ */

/** Commands whose switches may be glued to the name: rd/s/q, cmd/c. */
const CMD_GLUED = [
  'del', 'erase', 'rd', 'rmdir', 'dir', 'copy', 'xcopy', 'robocopy', 'move', 'cmd', 'cmd.exe', 'format',
  'shutdown', 'taskkill', 'start', 'type', 'md', 'mkdir', 'attrib', 'tree', 'find', 'findstr', 'sort', 'cipher',
];

/** Built in commands that also split their arguments at ',', ';' and '='. */
const CMD_DELIMS = ['del', 'erase', 'rd', 'rmdir', 'md', 'mkdir', 'copy', 'move', 'ren', 'rename', 'type'];

function cmdBlanks(p: State): void {
  while (p.i < p.s.length) {
    const c = at(p, p.i);
    if (isBlank(c)) p.i++;
    else if (c === '^' && at(p, p.i + 1) === '\n') p.i += 2;
    else return;
  }
}

function cmdLines(p: State): void {
  cmdBlanks(p);
  while (at(p, p.i) === '\n') {
    p.i++;
    cmdBlanks(p);
  }
}

function cmdTerm(p: State, c: string): boolean {
  return c === '' || c === '\n' || c === '&' || c === '|' || (c === ')' && p.group > 0);
}

/** Keyword at the cursor in lower case, '' when the text there is an ordinary word. */
function cmdKeyword(p: State): string {
  const w = lettersAt(p, p.i);
  if (w === '') return '';
  const n = at(p, p.i + w.length);
  if (n === '' || isBlank(n) || n === '\n' || n === '(' || n === '^' || n === '&' || n === '|' || n === '<' || n === '>'
    || n === ',' || n === ';' || n === '=' || n === '/' || n === ')' || n === '"') return w;
  return '';
}

/** Commands to the end of the text, of the group, or (line true) of the line. */
function cmdScript(p: State, line: boolean): Script {
  const items: ListItem[] = [];
  const saved = p.ok;
  p.ok = true;
  while (true) {
    if (line) cmdBlanks(p);
    else cmdLines(p);
    const c = at(p, p.i);
    if (c === '' || c === '\n' || (c === ')' && p.group > 0)) break;
    if (c === ')' || c === '&' || c === '|') {
      p.ok = false;
      p.i++;
      continue;
    }
    const before = p.i;
    cmdStatement(p, items);
    if (p.i === before) {
      p.ok = false;
      p.i++;
    }
  }
  const out: Script = { items, ok: p.ok };
  p.ok = saved && p.ok;
  return out;
}

/** `( ... )`. The cursor is on the parenthesis. */
function cmdBlock(p: State): Script {
  p.i++;
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return { items: [], ok: false };
  }
  p.depth++;
  p.group++;
  const out = cmdScript(p, false);
  p.group--;
  p.depth--;
  if (at(p, p.i) === ')') {
    p.i++;
  } else {
    p.ok = false;
    out.ok = false;
  }
  return out;
}

/** Body of if, else and for: a group, or the rest of the line. */
function cmdBody(p: State): Script {
  cmdBlanks(p);
  if (at(p, p.i) === '(') return cmdBlock(p);
  if (p.depth >= MAX_DEPTH) {
    p.ok = false;
    return { items: [], ok: false };
  }
  p.depth++;
  const out = cmdScript(p, true);
  p.depth--;
  if (out.items.length === 0) p.ok = false;
  return out;
}

function cmdStatement(p: State, items: ListItem[]): void {
  const pipeline: Pipeline = { cmds: [], bang: false };
  while (true) {
    const c = cmdCommand(p);
    if (c !== null) pipeline.cmds.push(c);
    cmdBlanks(p);
    if (at(p, p.i) !== '|' || at(p, p.i + 1) === '|') break;
    p.i++;
    cmdBlanks(p);
    if (cmdTerm(p, at(p, p.i))) {
      p.ok = false;
      break;
    }
  }
  let sep: ListItem['sep'] = ';';
  const c = at(p, p.i);
  if (has(p, '&&')) {
    sep = '&&';
    p.i += 2;
  } else if (has(p, '||')) {
    sep = '||';
    p.i += 2;
  } else if (c === '&') {
    // '&' only separates commands in cmd, it does not start a background job.
    p.i++;
  } else if (c === '' || (c === ')' && p.group > 0)) {
    sep = '';
  }
  if (pipeline.cmds.length > 0) items.push({ pipeline, sep });
}

function cmdSkipLine(p: State): void {
  while (p.i < p.s.length && at(p, p.i) !== '\n') p.i++;
}

function cmdCommand(p: State): Command | null {
  while (true) {
    cmdBlanks(p);
    const x = at(p, p.i);
    if (x !== '@' && x !== ',' && x !== ';' && x !== '=') break;
    p.i++;
  }
  const c = at(p, p.i);
  if (c === ':') {
    cmdSkipLine(p);
    return null;
  }
  if (c === '(') {
    const out = compound('group', [cmdBlock(p)], '', []);
    cmdRedirects(p, out.redirects);
    return out;
  }
  const kw = cmdKeyword(p);
  if (kw === 'rem') {
    cmdSkipLine(p);
    return null;
  }
  const save = p.i;
  if (kw === 'if') return cmdIf(p);
  if (kw === 'for') {
    const out = cmdFor(p);
    if (out !== null) return out;
    p.i = save;
    p.ok = false;
  }
  if (kw === 'set') return cmdSet(p);
  return cmdSimple(p);
}

function cmdRedirects(p: State, redirects: Redirect[]): void {
  cmdBlanks(p);
  while (cmdRedirect(p, redirects)) cmdBlanks(p);
}

function cmdRedirect(p: State, redirects: Redirect[]): boolean {
  let j = p.i;
  let fd: number | null = null;
  if (isDigit(at(p, j))) {
    fd = at(p, j).charCodeAt(0) - 48;
    j++;
  }
  const c = at(p, j);
  if (c !== '>' && c !== '<') return false;
  j++;
  let op = c;
  if (c === '>' && at(p, j) === '>') {
    op = '>>';
    j++;
  }
  if (at(p, j) === '&' && isDigit(at(p, j + 1))) {
    const d = at(p, j + 1);
    p.i = j + 2;
    redirects.push({ fd, op: c + '&', target: litWord(d, d), heredoc: null, heredocQuoted: false });
    return true;
  }
  p.i = j;
  cmdBlanks(p);
  if (cmdTerm(p, at(p, p.i))) p.ok = false;
  let target = cmdWord(p, '');
  if (/^[Nn][Uu][Ll]:?$/.test(target.raw)) target = litWord(target.raw, '/dev/null');
  redirects.push({ fd, op, target, heredoc: null, heredocQuoted: false });
  return true;
}

function cmdSimple(p: State): Simple {
  const words: Word[] = [];
  const redirects: Redirect[] = [];
  while (true) {
    cmdBlanks(p);
    if (cmdTerm(p, at(p, p.i))) break;
    if (cmdRedirect(p, redirects)) continue;
    const before = p.i;
    const w = cmdWord(p, words.length === 0 ? ',;=' : '');
    if (p.i === before) {
      p.i++;
      continue;
    }
    words.push(w);
  }
  return simple(cmdFix(words, 0), redirects);
}

/** One word. Characters in `stops` end it when they are not quoted. */
function cmdWord(p: State, stops: string): Word {
  const start = p.i;
  const parts: WordPart[] = [];
  while (p.i < p.s.length) {
    const c = at(p, p.i);
    if (isBlank(c) || cmdTerm(p, c) || c === '<' || c === '>') break;
    if (stops === '==' ? has(p, '==') : stops.includes(c)) break;
    if (c === '^') {
      if (at(p, p.i + 1) === '\n') {
        p.i += 2;
      } else {
        pushLit(parts, at(p, p.i + 1), 0);
        p.i = Math.min(p.i + 2, p.s.length);
      }
    } else if (c === '"') {
      cmdQuoted(p, parts);
    } else if (c === '%' || c === '!') {
      cmdVar(p, parts, 0);
    } else {
      pushLit(parts, c, 0);
      p.i++;
    }
  }
  return { raw: p.s.slice(start, p.i), parts };
}

/**
 * Double quoted text. `\"` is an escaped quote for the program that is started, but
 * closes the string for cmd. It is read as an escape unless what follows shows a
 * path that ends in a backslash ("C:\dir\" /q).
 */
function cmdQuoted(p: State, parts: WordPart[]): void {
  const out: WordPart[] = [];
  let open = false;
  p.i++;
  while (true) {
    const c = at(p, p.i);
    if (c === '' || c === '\n') {
      p.ok = false;
      break;
    }
    if (c === '"') {
      p.i++;
      break;
    }
    if (c === '\\') {
      let j = p.i;
      while (at(p, j) === '\\') j++;
      const n = j - p.i;
      const slashes = p.s.slice(p.i, j);
      if (at(p, j) === '"' && n % 2 === 1) {
        const x = at(p, j + 1);
        if (open || !(isBlank(x) || x === '' || x === '\n' || x === '&' || x === '|' || x === '<' || x === '>' || x === ')')) {
          pushLit(out, slashes.slice(1) + '"', 2);
          open = !open;
          p.i = j + 1;
          continue;
        }
      }
      pushLit(out, slashes, 2);
      p.i = j;
      continue;
    }
    if (open && (c === '&' || c === '|' || c === '<' || c === '>')) {
      // cmd sees this operator outside quotes.
      p.ok = false;
      break;
    }
    if (c === '%' || c === '!') {
      cmdVar(p, out, 2);
      continue;
    }
    pushLit(out, c, 2);
    p.i++;
  }
  if (out.length === 0) out.push({ t: 'lit', v: '', q: 2 });
  pushAll(parts, out);
}

/** `%NAME%`, `!NAME!`, `%1`, `%*`, `%i` and `%%i`. A sign that starts nothing is a literal. */
function cmdVar(p: State, parts: WordPart[], q: 0 | 2): void {
  const c = at(p, p.i);
  let j = p.i + 1;
  if (c === '%') {
    const batch = at(p, j) === '%';
    if (batch) j++;
    let mods = '';
    if (at(p, j) === '~') {
      let m = j + 1;
      while (isLetter(at(p, m))) m++;
      if (isDigit(at(p, m))) {
        parts.push({ t: 'var', name: at(p, m), op: p.s.slice(j, m), q });
        p.i = m + 1;
        return;
      }
      if (m > j + 1 && (batch || p.loop.includes(at(p, m - 1)))) {
        mods = p.s.slice(j, m - 1);
        if (mods === '~') mods = '';
        parts.push({ t: 'var', name: at(p, m - 1), op: mods, q });
        p.i = m;
        return;
      }
    }
    if (batch) {
      if (isLetter(at(p, j))) {
        parts.push({ t: 'var', name: at(p, j), op: '', q });
        p.i = j + 1;
      } else {
        pushLit(parts, '%', q);
        p.i = j;
      }
      return;
    }
    const x = at(p, j);
    if (x === '*' || (isDigit(x) && !isNameChar(at(p, j + 1)))) {
      parts.push({ t: 'var', name: x, op: '', q });
      p.i = j + 1;
      return;
    }
  }
  while (isNameChar(at(p, j)) || at(p, j) === '(' || at(p, j) === ')' || at(p, j) === '-' || at(p, j) === '.') j++;
  const name = p.s.slice(p.i + 1, j);
  if (name !== '' && at(p, j) === c) {
    parts.push({ t: 'var', name: canonName(p, name), op: '', q });
    p.i = j + 1;
    return;
  }
  if (name !== '' && at(p, j) === ':') {
    let e = j + 1;
    while (e < p.s.length && e < j + LOOK && at(p, e) !== c && at(p, e) !== '\n') e++;
    const op = p.s.slice(j, e);
    if (at(p, e) === c && (op.startsWith(':~') || op.includes('='))) {
      parts.push({ t: 'var', name: canonName(p, name), op, q });
      p.i = e + 1;
      return;
    }
  }
  if (c === '%' && at(p, p.i + 1) !== '' && p.loop.includes(at(p, p.i + 1))) {
    parts.push({ t: 'var', name: at(p, p.i + 1), op: '', q });
    p.i += 2;
    return;
  }
  pushLit(parts, c, q);
  p.i++;
}

/** Text of a word that is one unquoted run, else ''. */
function cmdPlain(w: Word): string {
  const x = soleLit(w.parts);
  return x !== null && x.q === 0 ? x.v : '';
}

/** Split glued names and switches, and drop `call` and the options of `start`. */
function cmdFix(input: Word[], nest: number): Word[] {
  let from = 0;
  let head = input[0];
  let next = input[1];
  while (head !== undefined && next !== undefined && lowerAscii(cmdPlain(head)) === 'call' && !cmdPlain(next).startsWith(':')) {
    from++;
    head = next;
    next = input[from + 1];
  }
  if (head === undefined) return [];
  const text = cmdPlain(head);
  let name = lowerAscii(text);
  let rest = input.slice(from + 1);
  const m = /^(echo|cd|chdir)([.:(+[\]\\/].*)$/.exec(name);
  if (m !== null && name !== 'echo.exe') {
    const cut = name.startsWith('echo') ? 4 : name.startsWith('chdir') ? 5 : 2;
    const tail = text.slice(cut + (cut === 4 ? 1 : 0));
    head = litWord(text.slice(0, cut), text.slice(0, cut));
    name = name.slice(0, cut);
    if (tail !== '') rest = [litWord(tail, tail), ...rest];
  } else {
    const k = text.indexOf('/');
    if (k > 0 && CMD_GLUED.includes(name.slice(0, k))) {
      head = litWord(text.slice(0, k), text.slice(0, k));
      name = name.slice(0, k);
      rest = [litWord(text.slice(k), text.slice(k)), ...rest];
    }
  }
  if (CMD_DELIMS.includes(name)) {
    const out: Word[] = [];
    for (const w of rest) {
      const t = cmdPlain(w);
      if (t === '') {
        out.push(w);
        continue;
      }
      for (const bit of t.split(/[,;=]/)) {
        if (bit === '') continue;
        for (const b of cmdSwitches(bit)) out.push(b === t ? w : litWord(b, b));
      }
    }
    return [head, ...out];
  }
  if (name === 'start' && nest < 4) {
    let k = 0;
    for (const w of rest.slice(0, 1)) if (rest.length > 1 && w.raw.startsWith('"')) k = 1;
    while (k < rest.length) {
      let t = '';
      for (const w of rest.slice(k, k + 1)) t = lowerAscii(cmdPlain(w));
      if (!t.startsWith('/')) break;
      k++;
      if (t === '/d' || t === '/affinity' || t === '/node' || t === '/machine') k++;
    }
    return [head, ...cmdFix(rest.slice(k), nest + 1)];
  }
  return [head, ...rest];
}

/** `/s/q` and `C:\x/s/q` as separate words. */
function cmdSwitches(t: string): string[] {
  const m = /^([^/]*)((?:[/][a-zA-Z](?:[:][a-zA-Z-]*)?)+)$/.exec(t);
  if (m === null) return [t];
  const out: string[] = [];
  const path = m[1] ?? '';
  if (path !== '') out.push(path);
  for (const s of (m[2] ?? '').split('/')) if (s !== '') out.push('/' + s);
  return out;
}

function cmdIf(p: State): Command {
  p.i += 2;
  let bang = false;
  const words: Word[] = [litWord('', 'test')];
  while (true) {
    cmdBlanks(p);
    if (/^[/][Ii]$/.test(p.s.slice(p.i, p.i + 2))) {
      p.i += 2;
      continue;
    }
    if (cmdKeyword(p) !== 'not') break;
    bang = !bang;
    p.i += 3;
  }
  const kw = cmdKeyword(p);
  if (kw === 'exist' || kw === 'defined' || kw === 'errorlevel') {
    p.i += kw.length;
    cmdBlanks(p);
    const flag = kw === 'exist' ? '-e' : kw === 'defined' ? '-n' : '-ge';
    words.push(litWord('', flag));
    words.push(cmdWord(p, ''));
  } else {
    words.push(cmdWord(p, '=='));
    cmdBlanks(p);
    if (has(p, '==')) {
      p.i += 2;
      words.push(litWord('==', '='));
    } else {
      const op = cmdKeyword(p);
      if (!/^(?:equ|neq|lss|leq|gtr|geq)$/.test(op)) p.ok = false;
      else {
        p.i += op.length;
        words.push(litWord(op, op === 'equ' ? '=' : op === 'neq' ? '!=' : '-' + op));
      }
    }
    cmdBlanks(p);
    words.push(cmdWord(p, ''));
  }
  const cond: Script = { items: [{ pipeline: { cmds: [simple(words, [])], bang }, sep: '' }], ok: true };
  const bodies: Script[] = [cond, cmdBody(p)];
  const save = p.i;
  cmdLines(p);
  if (cmdKeyword(p) === 'else') {
    p.i += 4;
    bodies.push(cmdBody(p));
  } else {
    p.i = save;
  }
  const out = compound('if', bodies, '', []);
  cmdRedirects(p, out.redirects);
  return out;
}

/** The for command. null when its head cannot be read. */
function cmdFor(p: State): Command | null {
  p.i += 3;
  let mode = '';
  let root: Word | null = null;
  cmdBlanks(p);
  while (at(p, p.i) === '/') {
    mode = lowerAscii(at(p, p.i + 1));
    p.i += 2;
    cmdBlanks(p);
    if (mode === 'f' && at(p, p.i) !== '%') cmdWord(p, '');
    if (mode === 'r' && at(p, p.i) !== '%') root = cmdWord(p, '');
    // The root of /r can itself be a variable: %CD%.
    if (mode === 'r' && root === null && isNameChar(at(p, p.i + 2)) && at(p, p.i + 1) !== '%') root = cmdWord(p, '');
    cmdBlanks(p);
  }
  if (at(p, p.i) !== '%') return null;
  while (at(p, p.i) === '%') p.i++;
  const name = at(p, p.i);
  if (!isLetter(name)) return null;
  p.i++;
  cmdBlanks(p);
  if (cmdKeyword(p) !== 'in') return null;
  p.i += 2;
  cmdBlanks(p);
  if (at(p, p.i) !== '(') return null;
  p.i++;
  const items: Word[] = cmdForItems(p, mode, root);
  if (at(p, p.i) !== ')') return null;
  p.i++;
  cmdLines(p);
  if (cmdKeyword(p) !== 'do') return null;
  p.i += 2;
  const outer = p.loop;
  p.loop = [...outer, name];
  if (mode === 'f') {
    // Tokens after the first go to the letters that follow.
    for (let k = 1; k < 10; k++) {
      const x = String.fromCharCode(name.charCodeAt(0) + k);
      if (isLetter(x)) p.loop.push(x);
    }
  }
  const body = cmdBody(p);
  p.loop = outer;
  const out = compound('for', [body], name, items);
  cmdRedirects(p, out.redirects);
  return out;
}

/** The set of a for command. Leaves the cursor on the closing parenthesis. */
function cmdForItems(p: State, mode: string, root: Word | null): Word[] {
  cmdLines(p);
  const c = at(p, p.i);
  if (mode === 'f' && (c === "'" || c === '`')) {
    let j = p.i + 1;
    let end = -1;
    while (j < p.s.length) {
      if (at(p, j) === c) {
        let k = j + 1;
        while (isBlank(at(p, k)) || at(p, k) === '\n') k++;
        if (at(p, k) === ')') {
          end = j;
          break;
        }
        j = k;
        continue;
      }
      j++;
    }
    if (end < 0 || p.depth >= MAX_DEPTH) {
      p.ok = false;
      return [];
    }
    const raw = p.s.slice(p.i, end + 1);
    let text = '';
    let quoted = false;
    for (let k = p.i + 1; k < end; k++) {
      const x = at(p, k);
      if (x === '"') quoted = !quoted;
      if (x === '^' && !quoted && k + 1 < end) {
        k++;
        text += at(p, k);
      } else {
        text += x;
      }
    }
    const sub = subState(p, text);
    const script = cmdScript(sub, false);
    if (!script.ok) p.ok = false;
    p.i = end + 1;
    cmdLines(p);
    return [{ raw, parts: [{ t: 'cmd', script, q: 0 }] }];
  }
  const items: Word[] = [];
  p.group++;
  while (true) {
    cmdLines(p);
    const x = at(p, p.i);
    if (x === '' || x === ')') break;
    if (x === ',' || x === ';' || x === '=') {
      p.i++;
      continue;
    }
    const before = p.i;
    const w = cmdWord(p, ',;=');
    if (p.i === before) {
      p.ok = false;
      p.i++;
      continue;
    }
    if (mode === 'f' && !w.raw.startsWith('"')) {
      items.push({ raw: w.raw, parts: [{ t: 'cmd', script: scriptOf([simple([litWord('', 'type'), w], [])], true), q: 0 }] });
    } else if (mode === 'r') {
      const parts: WordPart[] = root === null ? [{ t: 'lit', v: '.', q: 0 }] : root.parts.slice();
      // every folder below it: a pattern matches at any depth
      pushLit(parts, w.raw.indexOf('*') >= 0 ? '\\**\\' : '\\', 0);
      pushAll(parts, w.parts);
      items.push({ raw: w.raw, parts });
    } else {
      items.push(w);
    }
  }
  p.group--;
  return items;
}

/** `set X=value`, `set "X=value"`, `set /a`, `set /p`, and `set` alone. */
function cmdSet(p: State): Simple {
  const start = p.i;
  p.i += 3;
  const head = litWord(p.s.slice(start, p.i), 'set');
  let mode = '';
  cmdBlanks(p);
  while (at(p, p.i) === '/' && isLetter(at(p, p.i + 1))) {
    mode = lowerAscii(at(p, p.i + 1));
    p.i += 2;
    cmdBlanks(p);
  }
  const from = p.i;
  const parts: WordPart[] = [];
  let quoted = false;
  if (at(p, p.i) === '"') {
    cmdQuoted(p, parts);
    while (!cmdTerm(p, at(p, p.i)) && at(p, p.i) !== '<' && at(p, p.i) !== '>') p.i++;
  } else {
    while (p.i < p.s.length) {
      const c = at(p, p.i);
      if (c === '\n' || (!quoted && (cmdTerm(p, c) || c === '<' || c === '>'))) break;
      if (c === '"') {
        quoted = !quoted;
        p.i++;
      } else if (c === '^' && !quoted) {
        if (at(p, p.i + 1) !== '\n') pushLit(parts, at(p, p.i + 1), 2);
        p.i = Math.min(p.i + 2, p.s.length);
      } else if (c === '%' || c === '!') {
        cmdVar(p, parts, 2);
      } else {
        pushLit(parts, c, 2);
        p.i++;
      }
    }
    if (quoted) p.ok = false;
  }
  const raw = trimEnd(p.s.slice(from, p.i), ' \t');
  const redirects: Redirect[] = [];
  cmdRedirects(p, redirects);
  const first = parts[0] ?? null;
  const eq = first !== null && first.t === 'lit' ? first.v.indexOf('=') : -1;
  if (first === null || first.t !== 'lit' || eq <= 0) {
    return simple(parts.length > 0 ? [head, { raw, parts }] : [head], redirects);
  }
  const name = trimEnd(first.v.slice(0, eq), '-+*/%&^|<> \t');
  let value: WordPart[] = [];
  if (first.v.length > eq + 1) value.push({ t: 'lit', v: first.v.slice(eq + 1), q: 2 });
  pushAll(value, parts.slice(1));
  const last = lastPart(value);
  if (last !== null && last.t === 'lit') value[value.length - 1] = { t: 'lit', v: trimEnd(last.v, ' \t'), q: 2 };
  if (value.length === 0) value.push({ t: 'lit', v: '', q: 2 });
  const out = simple([], redirects);
  if (mode === 'p' && redirects[0]?.op === '<') {
    // The value is read from the file, not from the prompt text.
    value = [{ t: 'cmd', script: scriptOf([simple([litWord('', 'type')], redirects)], true), q: 0 }];
    out.redirects = [];
  }
  out.assigns.push({ name: canonName(p, name), value: { raw: raw.slice(raw.indexOf('=') + 1), parts: value } });
  return out;
}

/* ------------------------------------------------------------------ */
/* Entry points                                                         */
/* ------------------------------------------------------------------ */

export function parsePowerShell(src: string): Script {
  return psScript(newState(src), '');
}

export function parseCmd(src: string): Script {
  const p = newState(src);
  return cmdScript(p, false);
}
