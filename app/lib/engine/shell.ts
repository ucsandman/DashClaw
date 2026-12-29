/**
 * Effect engine: the shell walker.
 *
 * Takes the syntax tree of posix.ts or winshell.ts, expands the words the call
 * itself gives a value to, follows data through pipes, variables, substitutions
 * and files, and hands every command to its program: a table entry (spec.ts) or
 * a built in handler (handlers.ts). Nested shells, interpreters, script bodies
 * and SQL all come back through the same walker by way of WalkApi.
 *
 * Every shell uses the same walk. PowerShell cmdlets and cmd commands are first
 * renamed to their posix counterparts with engine-spec/win-aliases.json.
 */

import { analyzeCode } from './code';
import { classifyHost } from './paths';
import {
  baseCwd, codeEffects, dynamicCommand, fileFlow, printSecret, resolveDir, runFile, scriptBody, secretSource, writeFile,
} from './handlers';
import { parsePosix } from './posix';
import { lookupTool, runTool, specTable, sqlEffects } from './spec';
import { analyzeMongo, analyzeSql } from './sql';
import type {
  Assign, Command, Compound, Ctx, Dialect, Effect, Pipeline, Redirect, Script, Simple, SqlFinding, ToolSpec, Word, WordPart,
} from './types';
import type { Arg, Flow, Walk, WalkApi } from './util';
import {
  COMMON_NAMES, addOnce, baseName, copyVars, emit, fx, has, isFlagText, lowerAscii, mergeFlow, mkArg, mkFlow, own, passFlow, popParams, pushParams, showTarget,
  subArg, textFlow, toolName,
} from './util';
import { parseCmd, parsePowerShell } from './winshell';

export interface ShellResult {
  effects: Effect[];
  understood: boolean;
  /** Evidence flags no single effect carries. */
  flags: string[];
}

interface WinRow {
  tool: string;
  prepend: string[];
  params: Record<string, string>;
}

interface WinTable {
  powershell: Record<string, WinRow>;
  cmd: Record<string, WinRow>;
  drives: Record<string, Record<string, string[]>>;
}

interface VarTable {
  vars: Record<string, string>;
  anyCaseVars: string[];
}

const WIN = specTable('win-aliases') as unknown as WinTable;
const PATH_VARS = specTable('paths') as unknown as VarTable;

/** Nested shells deeper than this are not read. */
const MAX_NESTING = 6;
/** Open parentheses deeper than the parsers follow. */
const MAX_PARENS = 38;
const MAX_STEPS = 20000;
/** A variable that grows past this is no longer worth substituting. */
const MAX_VALUE = 65536;

const ASSIGN_WORD_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const BRACE_LIST_RE = /\{([^{}]*,[^{}]*)\}/;
const CMDLET_RE = /^[A-Za-z]+-[A-Za-z]+$/;
const DIGITS_RE = /^[0-9]+$/;
const DRIVE_WORD_RE = /^([A-Za-z]+:)(?:[\\/]*)(.*)$/;
const GLOB_RE = /[*?[]/;
const NET_DEVICE_RE = /^\/dev\/(?:tcp|udp)\/([^/]+)\/(.+)$/;
const PS_EXPR_RE = /^\[|::|\.[A-Za-z_][A-Za-z0-9_]*\(/;
const PS_PARAM_RE = /^-[A-Za-z]/;
const SLASH_FLAG_RE = /^\/[A-Za-z?-]/;
const SPACE_RE = /[ \t\r\n]+/;
const SUBSTRING_RE = /^:[ ]?(-?[0-9]+)(?::([0-9]+))?$/;
const TOOL_VAR_RE = /^(.+?)_(?:BIN|CMD|PATH|EXE)$/;
const TRAILING_NL_RE = /[\r\n]+$/;

const BIN_DIRS = ['bin', 'sbin', '.bin', 'scripts/bin', 'Scripts'];
const ASSIGNERS = ['export', 'declare', 'typeset', 'local', 'readonly', 'env:'];
const SCRIPT_EXT: Record<string, string> = {
  sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell', ps1: 'powershell', bat: 'cmd', cmd: 'cmd', py: 'python', js: 'node', mjs: 'node', cjs: 'node', ts: 'node',
  rb: 'ruby', pl: 'perl', php: 'php',
};
const LANG_NOUNS: Record<string, string> = { shell: 'shell', powershell: 'PowerShell', cmd: 'batch', python: 'Python', node: 'Node', ruby: 'Ruby', perl: 'Perl', php: 'PHP' };
/** Cmdlets whose positional words are property names, not files. */
const PROPERTY_CMDLETS = [
  'select-object', 'sort-object', 'where-object', 'group-object', 'measure-object', 'format-table', 'format-list', 'format-wide', 'out-string', 'select', 'sort',
  'where', 'group', 'measure', 'ft', 'fl', 'fw', '?', 'foreach-object', 'foreach', '%', 'convertto-json', 'convertfrom-json', 'convertto-csv', 'convertfrom-csv',
];

/* ------------------------------------------------------------------ */
/* Variables                                                            */
/* ------------------------------------------------------------------ */

function unscoped(name: string): string {
  return lowerAscii(name.slice(0, 4)) === 'env:' ? name.slice(4) : name;
}

/** Value given to a variable earlier in the call, or null. */
function readVar(w: Walk, name: string): Arg | null {
  const bare = unscoped(name);
  if (bare === 'PWD' && w.cwd !== baseCwd(w)) {
    if (w.cwd !== '') return mkArg(w.cwd);
    const lost = mkArg('$()');
    lost.dyn = true;
    return lost;
  }
  const v = own(w.vars, bare);
  if (v !== null) return v;
  return own(w.env, bare);
}

/** True for a variable whose place the path tables know ($HOME, $TMPDIR, %USERPROFILE%). */
function placeVar(name: string): boolean {
  const bare = unscoped(name);
  if (own(PATH_VARS.vars, bare) !== null) return true;
  return has(PATH_VARS.anyCaseVars, lowerAscii(bare));
}

function setVar(w: Walk, name: string, value: Arg, append: boolean): void {
  const bare = unscoped(name);
  const old = append ? own(w.vars, bare) : null;
  let next = value;
  if (old !== null) {
    next = subArg(value, old.text + value.text);
    next.show = old.show + value.show;
    next.dyn = old.dyn || value.dyn;
    next.flow = mergeFlow(old.flow, value.flow);
  }
  if (next.text.length > MAX_VALUE) {
    const flow = next.flow;
    next = mkArg('$' + bare);
    next.dyn = true;
    next.flow = flow;
  }
  w.vars[bare] = next;
}

/** Shell pattern match over a whole text: * and ? only. */
function wild(pat: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pat.length && pat.charAt(p) === '*') {
      star = p;
      mark = t;
      p += 1;
    } else if (p < pat.length && (pat.charAt(p) === '?' || pat.charAt(p) === text.charAt(t))) {
      p += 1;
      t += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pat.length && pat.charAt(p) === '*') p += 1;
  return p === pat.length;
}

function upperAscii(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c >= 97 && c <= 122 ? String.fromCharCode(c - 32) : s.charAt(i);
  }
  return out;
}

/** ${NAME%x}, ${NAME#x}, ${NAME/a/b}, ${NAME:1:2}, ${NAME^^}: the result, or null when it cannot be read. */
function varOperator(value: string, op: string): string | null {
  const cut = SUBSTRING_RE.exec(op);
  if (cut !== null) {
    let from = parseInt(cut[1] as string, 10);
    if (from < 0) from = value.length + from < 0 ? 0 : value.length + from;
    if (cut[2] === undefined) return value.slice(from);
    return value.slice(from, from + parseInt(cut[2], 10));
  }
  if (op === '^^') return upperAscii(value);
  if (op === ',,') return lowerAscii(value);
  const c = op.charAt(0);
  if (value.length > 4096 || op.indexOf('$') >= 0) return null;
  if (c === '%' || c === '#') {
    const longest = op.charAt(1) === c;
    const pat = op.slice(longest ? 2 : 1);
    const n = value.length;
    for (let k = 0; k <= n; k += 1) {
      const size = longest ? n - k : k;
      const piece = c === '%' ? value.slice(n - size) : value.slice(0, size);
      if (wild(pat, piece)) return c === '%' ? value.slice(0, n - size) : value.slice(size);
    }
    return value;
  }
  if (c === '/') {
    const all = op.charAt(1) === '/';
    const body = op.slice(all ? 2 : 1);
    const slash = body.indexOf('/');
    const from = slash < 0 ? body : body.slice(0, slash);
    const to = slash < 0 ? '' : body.slice(slash + 1);
    if (from === '' || GLOB_RE.test(from) || from.indexOf('\\') >= 0) return null;
    if (all) return value.split(from).join(to);
    const at = value.indexOf(from);
    return at < 0 ? value : value.slice(0, at) + to + value.slice(at + from.length);
  }
  return null;
}

/** The value of one variable part of a word, or null when the call does not say. */
function varValue(w: Walk, name: string, op: string): Arg | null {
  const known = readVar(w, name);
  if (op === '' || op === '[@]' || op === '[*]') return known;
  const c = op.charAt(0);
  if (c === '.') return known;
  if (c === '[') {
    if (known === null) return null;
    const item = subArg(known, known.text);
    item.dyn = true;
    return item;
  }
  if (c === '#' && op === '#') {
    return known === null ? null : mkArg('1');
  }
  if (c === '!') {
    return known === null || known.dyn ? null : readVar(w, known.text);
  }
  const two = op.slice(0, 2);
  if (two === ':-' || two === ':=' || c === '-' || c === '=') {
    if (known !== null) return known;
    if (placeVar(name)) return null;
    return expandText(w, op.slice(c === ':' ? 2 : 1));
  }
  if (two === ':+' || c === '+') return expandText(w, op.slice(c === ':' ? 2 : 1));
  if (two === ':?' || c === '?') return known;
  if (known === null || known.dyn) return null;
  const text = varOperator(known.text, op);
  if (text === null) return null;
  const out = subArg(known, text);
  return out;
}

/* ------------------------------------------------------------------ */
/* Words                                                                */
/* ------------------------------------------------------------------ */

interface Build {
  arg: Arg;
  /** Something was written here, so an empty value still counts as a word. */
  written: boolean;
}

function newBuild(): Build {
  const b: Build = { arg: mkArg(''), written: false };
  b.arg.quoted = true;
  return b;
}

/** Add text to the word being built, splitting it at white space when the shell would. */
function addText(out: Arg[], b: Build, piece: Arg, split: boolean): Build {
  let cur = b;
  const pieces = split && SPACE_RE.test(piece.text) && !piece.dyn ? piece.text.split(SPACE_RE) : [piece.text];
  for (let i = 0; i < pieces.length; i += 1) {
    if (i > 0) {
      if (cur.written) out.push(cur.arg);
      cur = newBuild();
    }
    const text = pieces[i] as string;
    const a = cur.arg;
    a.text += text;
    a.show += pieces.length === 1 ? piece.show : text;
    if (text !== '' || !split) cur.written = true;
    if (piece.dyn) a.dyn = true;
    if (split) a.quoted = false;
    if (piece.glob || (split && GLOB_RE.test(text) && !piece.dyn)) a.glob = piece.glob || a.glob || split;
    if (piece.flow !== null) a.flow = mergeFlow(a.flow, piece.flow);
  }
  return cur;
}

/** The words of a command made only of plain words, joined, or ''. */
function plainCommand(script: Script): string {
  const item = script.items[0];
  if (script.items.length !== 1 || item === undefined || item.pipeline.cmds.length !== 1) return '';
  const cmd = item.pipeline.cmds[0];
  if (cmd === undefined || cmd.k !== 'simple' || cmd.assigns.length > 0) return '';
  let out = '';
  for (const word of cmd.words) {
    const p = word.parts[0];
    if (word.parts.length !== 1 || p === undefined || p.t !== 'lit') return '';
    out += (out === '' ? '' : ' ') + p.v;
  }
  return out;
}

/** Output of the few read only commands whose answer follows from the call. */
function knownOutput(w: Walk, script: Script): Arg | null {
  const line = plainCommand(script);
  if (line === '') return null;
  if (line === 'pwd' || line === 'pwd -P' || line === 'Get-Location') return w.cwd === '' ? null : mkArg(w.cwd);
  if (line === 'git rev-parse --show-toplevel') return w.remote ? null : mkArg(baseCwd(w));
  if (line === 'git rev-parse --git-dir') return mkArg('.git');
  if (line === 'mktemp' || line.startsWith('mktemp ')) return mkArg('/tmp/mktemp');
  for (const head of ['which ', 'command -v ', 'type -P ', 'type -p ']) {
    if (line.startsWith(head)) {
      const name = line.slice(head.length);
      return name.indexOf(' ') < 0 && lookupTool(toolName(name)) !== null ? mkArg(name) : null;
    }
  }
  return null;
}

/** Run a command substitution and return what it stands for. */
function substitute(w: Walk, script: Script): Arg {
  if (script.items.length === 0) {
    // the mark an unknown value left in the text of a nested shell
    const mark = mkArg('$()');
    mark.dyn = true;
    mark.flow = w.carried;
    return mark;
  }
  const known = knownOutput(w, script);
  if (known !== null) return known;
  const wasCwd = w.cwd;
  const flow = walkScript(w, script, w.feed, 'capture');
  w.cwd = wasCwd;
  const out = mkArg('$()');
  out.flow = flow;
  if (flow !== null && flow.text !== null) {
    out.text = flow.text.replace(TRAILING_NL_RE, '');
    out.show = out.text;
  } else if (flow !== null && flow.list !== '') {
    out.text = flow.list;
    out.show = flow.list;
    out.glob = true;
  } else {
    out.show = '$(...)';
    out.dyn = true;
  }
  return out;
}

function isBlockWord(w: Walk, word: Word): boolean {
  const p = word.parts[0];
  return w.dialect === 'powershell' && word.parts.length === 1 && p !== undefined && p.t === 'cmd' && word.raw.charAt(0) === '{';
}

/** Expand one word into the arguments the program receives. */
function expandWord(w: Walk, word: Word): Arg[] {
  const out: Arg[] = [];
  if (isBlockWord(w, word)) {
    const block = mkArg('{...}');
    const p = word.parts[0] as { script: Script };
    block.block = p.script;
    return [block];
  }
  const list = w.dialect === 'powershell' && word.raw.charAt(0) !== '@';
  const single = word.parts.length === 1;
  let cur = newBuild();
  let commas = false;
  for (const p of word.parts) {
    if (p.t === 'lit') {
      const piece = mkArg(p.v);
      if (p.q !== 0) {
        cur = addText(out, cur, piece, false);
        continue;
      }
      piece.glob = GLOB_RE.test(p.v);
      if (list && p.v.indexOf(',') >= 0) {
        // PowerShell array: one argument with several members
        const members = p.v.split(',');
        for (let i = 0; i < members.length; i += 1) {
          if (i > 0) {
            commas = true;
            if (cur.written) out.push(cur.arg);
            cur = newBuild();
          }
          const text = (members[i] as string).split(SPACE_RE).join('');
          if (text === '') continue;
          const m = mkArg(text);
          m.glob = GLOB_RE.test(text);
          cur = addText(out, cur, m, false);
          cur.arg.quoted = false;
        }
        continue;
      }
      cur = addText(out, cur, piece, false);
      cur.arg.quoted = false;
    } else if (p.t === 'tilde') {
      cur = addText(out, cur, mkArg('~' + p.v), false);
      cur.arg.quoted = false;
    } else if (p.t === 'arith') {
      const sum = mkArg('$()');
      sum.dyn = !DIGITS_RE.test(p.v);
      sum.show = '$((' + p.v + '))';
      if (!sum.dyn) sum.text = p.v;
      cur = addText(out, cur, sum, false);
    } else if (p.t === 'var') {
      const value = varValue(w, p.name, p.op);
      if (value === null) {
        const mark = mkArg('$' + p.name);
        mark.dyn = !placeVar(p.name) || (p.op !== '' && p.op.charAt(0) !== ':' && p.op.charAt(0) !== '-');
        cur = addText(out, cur, mark, false);
        if (p.q === 0) cur.arg.quoted = false;
        continue;
      }
      if (single && (value.block !== null || value.items !== null)) return value.items !== null ? value.items : [value];
      const every = p.op === '[@]' || p.op === '[*]';
      cur = addText(out, cur, value, every || (p.q === 0 && w.dialect !== 'powershell'));
    } else if (p.t === 'cmd') {
      const value = substitute(w, p.script);
      cur = addText(out, cur, value, p.q === 0 && w.dialect !== 'powershell');
      if (p.q !== 0) cur.written = true;
    } else {
      const pipe = mkArg('/dev/fd/63');
      pipe.show = p.dir + '(...)';
      if (p.dir === '<') {
        const wasCwd = w.cwd;
        const flow = walkScript(w, p.script, null, 'pipe');
        w.cwd = wasCwd;
        pipe.flow = flow === null ? mkFlow() : flow;
      } else {
        walkScript(w, p.script, w.feed === null ? mkFlow() : w.feed, 'null');
      }
      cur = addText(out, cur, pipe, false);
      cur.arg.quoted = false;
    }
  }
  if (cur.written) out.push(cur.arg);
  for (const a of out) {
    // the flow of one part does not hold the text of the whole word
    if (a.flow !== null && !(single && out.length === 1)) {
      const f = mergeFlow(mkFlow(), a.flow) as Flow;
      f.text = a.dyn ? null : a.text;
      a.flow = f;
    }
  }
  if (commas && out.length > 1) {
    const whole = mkArg('');
    for (const a of out) {
      whole.text += (whole.text === '' ? '' : ',') + a.text;
      whole.show += (whole.show === '' ? '' : ', ') + a.show;
      whole.dyn = whole.dyn || a.dyn;
      whole.glob = whole.glob || a.glob;
      whole.flow = mergeFlow(whole.flow, a.flow);
    }
    whole.items = out;
    return [whole];
  }
  if (out.length === 1 && single && w.dialect === 'posix') return expandBraces(out[0] as Arg, word.parts[0] as WordPart);
  return out;
}

/** {a,b} lists of a plain word. */
function expandBraces(a: Arg, part: WordPart): Arg[] {
  if (part.t !== 'lit' || part.q !== 0 || a.text.indexOf('{') < 0) return [a];
  const done: Arg[] = [];
  const todo: string[] = [a.text];
  while (todo.length > 0) {
    const cur = todo.shift() as string;
    const m = BRACE_LIST_RE.exec(cur);
    if (m === null || done.length + todo.length >= 64) {
      const one = mkArg(cur);
      one.glob = GLOB_RE.test(cur);
      done.push(one);
      continue;
    }
    for (const alt of (m[1] as string).split(',')) todo.push(cur.slice(0, m.index) + alt + cur.slice(m.index + (m[0] as string).length));
  }
  return done;
}

/** Expand the variables and commands inside a text (a heredoc body, a default value). */
function expandText(w: Walk, text: string): Arg {
  if (text.indexOf('$') < 0 && text.indexOf('`') < 0) return mkArg(text);
  const script = parsePosix('"' + text.split('"').join('\\"') + '"');
  const item = script.items[0];
  const cmd = item === undefined ? undefined : item.pipeline.cmds[0];
  if (!script.ok || cmd === undefined || cmd.k !== 'simple' || cmd.words.length !== 1) {
    const raw = mkArg(text);
    raw.dyn = true;
    return raw;
  }
  const wasDialect = w.dialect;
  w.dialect = 'posix';
  const words = expandWord(w, cmd.words[0] as Word);
  w.dialect = wasDialect;
  return words.length === 1 ? (words[0] as Arg) : mkArg('');
}

function expandAssign(w: Walk, a: Assign): Arg {
  const words = expandWord(w, a.value);
  if (words.length === 1) return words[0] as Arg;
  // an array, or an unquoted value with spaces: assignments are never split
  const out = mkArg('');
  for (const one of words) {
    out.text += (out.text === '' ? '' : ' ') + one.text;
    out.show += (out.show === '' ? '' : ' ') + one.show;
    out.dyn = out.dyn || one.dyn;
    out.glob = out.glob || one.glob;
    out.flow = mergeFlow(out.flow, one.flow);
  }
  if (out.flow !== null) out.flow.text = out.dyn ? null : out.text;
  return out;
}

/* ------------------------------------------------------------------ */
/* Redirections                                                         */
/* ------------------------------------------------------------------ */

interface OutFile {
  to: Arg;
  append: boolean;
  /** 1 for standard output, 2 for errors only. */
  fd: number;
}

interface Plan {
  stdin: Flow | null;
  out: string;
  files: OutFile[];
  /** Network address of a /dev/tcp redirect, or null. */
  net: Arg | null;
}

function netFlow(host: string): Flow {
  const f = mkFlow();
  f.net = host;
  f.netClass = classifyHost(host);
  return f;
}

function inputFile(w: Walk, a: Arg): Flow {
  if (a.flow !== null && a.text === '/dev/fd/63') return a.flow;
  if (a.text === '/dev/null') return textFlow('');
  const secret = secretSource(w, a, 'shell');
  if (secret !== null) return secret;
  const known = fileFlow(w, a.text);
  if (known !== null) return known;
  const body = w.ctx.files === undefined ? null : own(w.ctx.files, a.text);
  if (body !== null) {
    addOnce(w.flags, 'script_content');
    return textFlow(body);
  }
  return mkFlow();
}

function planRedirects(w: Walk, redirects: Redirect[], stdin: Flow | null, out: string): Plan {
  const plan: Plan = { stdin: stdin, out: out, files: [], net: null };
  for (const r of redirects) {
    if (r.op === '<<' || r.op === '<<-') {
      const body = r.heredoc === null ? '' : r.heredoc;
      if (r.fd !== null && r.fd !== 0) continue;
      if (r.heredocQuoted) plan.stdin = textFlow(body);
      else {
        const a = expandText(w, body);
        const f = a.flow === null ? mkFlow() : (mergeFlow(mkFlow(), a.flow) as Flow);
        f.text = a.text;
        plan.stdin = f;
      }
      continue;
    }
    const words = expandWord(w, r.target);
    const a = words.length > 0 ? (words[0] as Arg) : mkArg('');
    if (r.op === '<<<') {
      const f = a.flow === null ? mkFlow() : (mergeFlow(mkFlow(), a.flow) as Flow);
      f.text = a.dyn ? null : a.text + '\n';
      plan.stdin = f;
      continue;
    }
    const net = NET_DEVICE_RE.exec(a.text);
    if (net !== null) {
      const to = mkArg((net[1] as string) + ':' + (net[2] as string));
      plan.net = to;
      if (r.fd !== null && r.fd > 2) w.files['&' + String(r.fd)] = netFlow(net[1] as string);
      if (r.op === '<') plan.stdin = netFlow(net[1] as string);
      else if (r.fd === null || r.fd === 1) plan.out = 'file';
      continue;
    }
    if (r.op === '<') {
      if (r.fd === null || r.fd === 0) plan.stdin = inputFile(w, a);
      continue;
    }
    if (r.op === '<&' || r.op === '>&') {
      const open = own(w.files, '&' + a.text);
      if (r.op === '<&') {
        if (open !== null) plan.stdin = open;
        continue;
      }
      if (open !== null) {
        plan.net = mkArg(open.net);
        continue;
      }
      if (DIGITS_RE.test(a.text) || a.text === '-') continue;
    }
    const both = r.op === '&>' || r.op === '&>>' || r.op === '>&';
    const fd = both || r.fd === null ? 1 : r.fd;
    if (a.text === '/dev/null') {
      if (fd === 1) plan.out = 'null';
      continue;
    }
    if (a.text === '/dev/stdout' || a.text === '/dev/stderr' || a.text === '/dev/tty' || a.text.startsWith('/dev/fd/')) continue;
    if (fd === 1) plan.out = 'file';
    plan.files.push({ to: a, append: r.op === '>>' || r.op === '&>>', fd: fd });
  }
  return plan;
}

/** Record where the output of a command went. Returns what is left for the pipe. */
function finishRedirects(w: Walk, plan: Plan, flow: Flow | null, tool: string): Flow | null {
  let left = plan.out === 'null' ? null : flow;
  if (plan.net !== null) {
    const e = emit(w, fx('send', 'net.connect', tool, plan.net.show, classifyHost(plan.net.text), 0, '', 'opens a network connection to ' + showTarget(plan.net.show)));
    if (flow !== null && flow.secret !== '') flowOut(w, flow, e, plan.net.show);
    if (plan.out === 'file') left = null;
  }
  for (const f of plan.files) {
    if (f.fd === 1) {
      writeFile(w, f.to, tool, flow, f.append);
      left = null;
      continue;
    }
    // an error log is only worth a word when it lands somewhere that matters
    const e = writeFile(w, f.to, tool, null, f.append);
    if (e.level === 0) w.effects.pop();
  }
  return left;
}

function flowOut(w: Walk, flow: Flow, e: Effect, host: string): void {
  e.kind = 'send';
  e.level = 2;
  e.rule = flow.secretKind === 'env' ? 'H5.exfil_env' : 'H5.exfil_network';
  e.say = 'sends secret data to ' + showTarget(host);
  if (flow.fx !== null && flow.fx.level < 2) {
    const i = w.effects.indexOf(flow.fx);
    if (i >= 0) w.effects.splice(i, 1);
  }
}

/* ------------------------------------------------------------------ */
/* Commands                                                             */
/* ------------------------------------------------------------------ */

function tick(w: Walk): void {
  w.steps += 1;
  if (w.steps > MAX_STEPS) throw new Error('too many commands');
}

function unreadable(w: Walk, say: string): void {
  w.understood = false;
  emit(w, fx('exec', 'exec.unreadable', 'shell', '', '', 2, 'H8.unreadable', say));
}

function isShellTool(name: string): boolean {
  const spec = lookupTool(name);
  if (spec === null) return false;
  const h = spec.fallback === undefined ? undefined : spec.fallback.handler;
  return h === 'shell' || h === 'interp' || h === 'winshell';
}

/** cmd and PowerShell commands typed into a posix shell: read them the way Windows would. */
function windowsText(cmd: Simple): Dialect | null {
  const word = cmd.words[0];
  const p = word === undefined ? undefined : word.parts[0];
  if (word === undefined || p === undefined || word.parts.length !== 1 || p.t !== 'lit' || p.v.indexOf('/') >= 0) return null;
  const name = toolName(p.v);
  if (CMDLET_RE.test(p.v) && own(WIN.powershell, lowerAscii(p.v)) !== null && lookupTool(name) === null) return 'powershell';
  if (own(WIN.cmd, name) === null) return null;
  let slash = false;
  let deep = false;
  for (const x of cmd.words.slice(1)) {
    if (SLASH_FLAG_RE.test(x.raw) && x.raw.indexOf('/', 1) < 0 && (x.raw.length === 2 || x.raw.charAt(2) === ':' || x.raw.charAt(2) === '-')) slash = true;
    if (x.raw.indexOf('\\') >= 0 || x.raw.charAt(0) === '%') deep = true;
  }
  if (lookupTool(name) === null) return slash || deep || name === 'del' || name === 'rd' || name === 'erase' ? 'cmd' : null;
  return slash && (name === 'rmdir' || name === 'rm' || name === 'move' || name === 'copy') ? 'cmd' : null;
}

function rawText(cmd: Simple): string {
  let out = '';
  for (const word of cmd.words) out += (out === '' ? '' : ' ') + word.raw;
  return out;
}

function walkSimple(w: Walk, cmd: Simple, stdin: Flow | null, out: string): Flow | null {
  tick(w);
  const wasFeed = w.feed;
  w.feed = stdin;
  const names: string[] = [];
  const values: Arg[] = [];
  for (const a of cmd.assigns) {
    names.push(a.name);
    values.push(expandAssign(w, a));
  }
  if (cmd.words.length === 0) {
    for (let i = 0; i < names.length; i += 1) {
      setVar(w, names[i] as string, values[i] as Arg, isAppend(cmd.assigns[i] as Assign));
    }
    if (cmd.redirects.length > 0) {
      const plan = planRedirects(w, cmd.redirects, stdin, out);
      w.feed = wasFeed;
      // "$(<file)" prints the file
      const echoed = plan.files.length === 0 && plan.net === null ? plan.stdin : null;
      finishRedirects(w, plan, textFlow(''), 'shell');
      return echoed;
    }
    w.feed = wasFeed;
    return null;
  }
  const win = w.dialect === 'posix' ? windowsText(cmd) : null;
  const args: Arg[] = [];
  if (win === null) {
    for (const word of cmd.words) {
      for (const a of expandWord(w, word)) args.push(a);
    }
  }
  const plan = planRedirects(w, cmd.redirects, stdin, out);
  w.feed = wasFeed;
  const wasEnv = w.env;
  if (names.length > 0) {
    const env: Record<string, Arg> = {};
    for (const k of Object.keys(wasEnv)) env[k] = wasEnv[k] as Arg;
    for (let i = 0; i < names.length; i += 1) env[unscoped(names[i] as string)] = values[i] as Arg;
    w.env = env;
  }
  let flow: Flow | null;
  let tool = 'shell';
  if (win !== null) {
    flow = runText(w, rawText(cmd), win, plan.stdin, plan.out);
  } else {
    if (args.length > 0) tool = toolName((args[0] as Arg).text);
    if (plan.net !== null && isShellTool(tool)) {
      emit(w, fx('exec', 'net.reverse_shell', tool, plan.net.show, classifyHost(plan.net.text), 2, 'H8.reverse_shell',
        'connects a shell to ' + showTarget(plan.net.show) + ', which gives remote control of this machine'));
      w.env = wasEnv;
      return null;
    }
    flow = dispatch(w, args, plan.stdin, plan.out);
  }
  w.env = wasEnv;
  return finishRedirects(w, plan, flow, tool);
}

/** NAME+=value */
function isAppend(a: Assign): boolean {
  return (a as Assign & { append?: boolean }).append === true;
}

/** Name of the first program in a pipeline stage, for messages about its output. */
function stageName(cmd: Command): string {
  if (cmd.k !== 'simple') return 'shell';
  const word = cmd.words[0];
  const p = word === undefined ? undefined : word.parts[0];
  return p !== undefined && p.t === 'lit' && p.v !== '' ? toolName(p.v) : 'shell';
}

function walkPipeline(w: Walk, pipe: Pipeline, stdin: Flow | null, out: string): Flow | null {
  const n = pipe.cmds.length;
  if (n === 1) return walkCommand(w, pipe.cmds[0] as Command, stdin, out);
  const wasCwd = w.cwd;
  const mark = w.effects.length;
  let flow = stdin;
  for (let i = 0; i < n; i += 1) {
    if (i > 0 && flow === null) flow = mkFlow();
    flow = walkCommand(w, pipe.cmds[i] as Command, flow, i === n - 1 ? out : 'pipe');
    w.cwd = wasCwd;
  }
  // a shell whose output feeds a network tool is remote control, whatever feeds the shell
  let shell = false;
  for (let i = mark; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (e.op.endsWith('.interactive') || (e.op.endsWith('.stdin') && e.rule === 'N.unseen_script') || e.rule === 'H8.pipe_shell') shell = true;
    else if (shell && e.op === 'net.connect' && e.level < 2) {
      e.kind = 'exec';
      e.level = 2;
      e.rule = 'H8.reverse_shell';
      e.say = 'connects a shell to ' + (e.target === '' ? 'the network' : showTarget(e.target)) + ', which gives remote control of this machine';
    }
  }
  return flow;
}

function walkScript(w: Walk, script: Script, stdin: Flow | null, out: string): Flow | null {
  let all: Flow | null = null;
  for (const item of script.items) {
    const flow = walkPipeline(w, item.pipeline, stdin, out);
    if (out === 'tty') {
      const last = item.pipeline.cmds[item.pipeline.cmds.length - 1];
      if (flow !== null && flow.secret !== '') printSecret(w, flow, last === undefined ? 'shell' : stageName(last));
    } else {
      all = mergeFlow(all, flow);
    }
  }
  return all;
}

/** True when a function body starts itself twice in one pipeline, the shape of a fork bomb. */
function isForkBomb(name: string, body: Script): boolean {
  for (const item of body.items) {
    let calls = 0;
    for (const cmd of item.pipeline.cmds) {
      if (cmd.k === 'simple') {
        const word = cmd.words[0];
        if (word !== undefined && word.raw === name) calls += 1;
      } else if (cmd.k === 'group' || cmd.k === 'subshell') {
        for (const b of cmd.bodies) {
          if (isForkBomb(name, b)) return true;
        }
      }
    }
    if (calls >= 2 || (calls === 1 && item.sep === '&')) return true;
  }
  return false;
}

function walkFor(w: Walk, cmd: Compound, stdin: Flow | null, out: string): Flow | null {
  const body = cmd.bodies[0];
  if (body === undefined) return null;
  const items: Arg[] = [];
  const seen: string[] = [];
  for (const word of cmd.items) {
    for (const a of expandWord(w, word)) {
      const members = a.items === null ? [a] : a.items;
      for (const one of members) {
        if (one.flow === null && has(seen, one.text)) continue;
        seen.push(one.text);
        items.push(one);
      }
    }
  }
  if (items.length === 0) {
    const all = cmd.items.length === 0 ? readVar(w, '@') : null;
    if (all !== null) items.push(all);
    else {
      const any = mkArg('$' + cmd.name);
      any.dyn = true;
      items.push(any);
    }
  }
  let flow: Flow | null = null;
  for (const it of items) {
    if (cmd.name !== '') w.vars[cmd.name] = it;
    flow = mergeFlow(flow, walkScript(w, body, stdin, out));
  }
  return flow;
}

function walkCompound(w: Walk, cmd: Compound, stdin: Flow | null, out: string): Flow | null {
  if (cmd.k === 'func') {
    const body = cmd.bodies[0];
    if (body === undefined) return null;
    if (isForkBomb(cmd.name, body) || (body.items.length === 1 && isForkBombBody(cmd.name, body))) {
      emit(w, fx('destroy', 'proc.fork_bomb', 'shell', '', 'system', 2, 'H9.fork_bomb', 'starts copies of itself without end, which can freeze this machine'));
      addOnce(w.called, cmd.name);
      return null;
    }
    w.funcs[cmd.name] = body;
    return null;
  }
  const wasFeed = w.feed;
  w.feed = stdin;
  const subject: Arg[] = [];
  if (cmd.k === 'case') {
    for (const word of cmd.items) {
      for (const a of expandWord(w, word)) subject.push(a);
    }
  }
  const plan = planRedirects(w, cmd.redirects, stdin, out);
  w.feed = wasFeed;
  let flow: Flow | null = null;
  if (cmd.k === 'for') {
    flow = walkFor(w, cmd, plan.stdin, plan.out);
  } else if (cmd.k === 'subshell') {
    const wasCwd = w.cwd;
    const wasVars = w.vars;
    w.vars = copyVars(wasVars);
    for (const b of cmd.bodies) flow = mergeFlow(flow, walkScript(w, b, plan.stdin, plan.out));
    w.cwd = wasCwd;
    w.vars = wasVars;
  } else if (cmd.k === 'case') {
    const wasCwd = w.cwd;
    for (const b of cmd.bodies) {
      w.cwd = wasCwd;
      flow = mergeFlow(flow, walkScript(w, b, plan.stdin, plan.out));
    }
  } else {
    for (const b of cmd.bodies) flow = mergeFlow(flow, walkScript(w, b, plan.stdin, plan.out));
  }
  return finishRedirects(w, plan, flow, 'shell');
}

/** f() { f | f & } : the body is one group that holds the pipeline. */
function isForkBombBody(name: string, body: Script): boolean {
  const cmd = (body.items[0] as { pipeline: Pipeline }).pipeline.cmds[0];
  if (cmd === undefined || cmd.k === 'simple') return false;
  for (const b of cmd.bodies) {
    if (isForkBomb(name, b)) return true;
  }
  return false;
}

function walkCommand(w: Walk, cmd: Command, stdin: Flow | null, out: string): Flow | null {
  if (cmd.k === 'simple') return walkSimple(w, cmd, stdin, out);
  return walkCompound(w, cmd, stdin, out);
}

/* ------------------------------------------------------------------ */
/* Dispatch                                                             */
/* ------------------------------------------------------------------ */

function callFunction(w: Walk, name: string, body: Script, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  addOnce(w.called, name);
  w.calls.push(name);
  const old = pushParams(w, args);
  const flow = walkScript(w, body, stdin, out);
  popParams(w, old);
  w.calls.pop();
  return flow;
}

/** What one piped object looks like inside a script block or a read loop. */
function pipedItem(stdin: Flow | null, name: string): Arg {
  const item = mkArg('$' + name);
  if (stdin !== null && stdin.list !== '') {
    item.text = stdin.list;
    item.show = stdin.list;
    item.glob = true;
    return item;
  }
  if (stdin !== null && stdin.text !== null) {
    const line = stdin.text.replace(TRAILING_NL_RE, '');
    if (line.indexOf('\n') < 0) {
      item.text = line;
      item.show = line;
      item.flow = stdin;
      return item;
    }
  }
  item.dyn = true;
  item.flow = passFlow(stdin);
  return item;
}

function runBlock(w: Walk, block: Script, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  tick(w);
  const old = pushParams(w, args);
  if (stdin !== null) {
    w.vars['_'] = pipedItem(stdin, '_');
    w.vars['PSItem'] = w.vars['_'] as Arg;
  }
  const flow = walkScript(w, block, stdin, out);
  popParams(w, old);
  return flow;
}

/** Where cd leads. */
function changeDir(w: Walk, args: Arg[]): void {
  const was = w.cwd;
  let to: Arg | null = null;
  for (const a of args) {
    if (a.text === '-' || !isFlagText(a.text)) {
      to = a;
      break;
    }
  }
  if (to === null) {
    w.cwd = w.remote ? '' : resolveDir(w, mkArg('~'));
  } else if (to.text === '-') {
    const old = own(w.vars, 'OLDPWD');
    w.cwd = old === null ? '' : old.text;
  } else {
    w.cwd = resolveDir(w, to);
  }
  if (was !== '') w.vars['OLDPWD'] = mkArg(was);
}

/** Shell builtins that change what the walker knows. */
function builtin(w: Walk, name: string, args: Arg[], stdin: Flow | null, out: string): void {
  if (name === 'cd' || name === 'pushd') {
    changeDir(w, args);
    return;
  }
  if (name === 'popd') {
    const old = own(w.vars, 'OLDPWD');
    w.cwd = old === null ? '' : old.text;
    return;
  }
  if (has(ASSIGNERS, name)) {
    for (const a of args) {
      const m = ASSIGN_WORD_RE.exec(a.text);
      if (m === null) continue;
      const head = m[0] as string;
      const plus = head.endsWith('+=');
      const value = subArg(a, a.text.slice(head.length));
      value.show = a.show.slice(a.show.indexOf('=') + 1);
      setVar(w, head.slice(0, head.length - (plus ? 2 : 1)), value, plus);
    }
    return;
  }
  if (name === 'unset') {
    for (const a of args) {
      if (own(w.vars, a.text) !== null) delete w.vars[a.text];
    }
    return;
  }
  if (name === 'set') {
    const at = args.findIndex((a) => a.text === '--');
    if (at >= 0) {
      const rest = args.slice(at + 1);
      pushParams(w, rest);
    }
    return;
  }
  if (name === 'read' || name === 'mapfile' || name === 'readarray') {
    let i = 0;
    while (i < args.length) {
      const t = (args[i] as Arg).text;
      if (isFlagText(t)) {
        const last = t.charAt(t.length - 1);
        i += t.length > 1 && 'pdntuNi'.indexOf(last) >= 0 ? 2 : 1;
        continue;
      }
      w.vars[t] = pipedItem(stdin, t);
      i += 1;
    }
    if (args.length === 0) w.vars['REPLY'] = pipedItem(stdin, 'REPLY');
    return;
  }
  if (name === 'alias') {
    for (const a of args) {
      const eq = a.text.indexOf('=');
      if (eq > 0 && !a.dyn) w.funcs[a.text.slice(0, eq)] = parsePosix(a.text.slice(eq + 1) + ' "$@"');
    }
    return;
  }
  if (name === 'trap') {
    const first = args.find((a) => !isFlagText(a.text));
    if (first !== undefined && args.length > 1 && first.text !== '' && first.text !== '-') runText(w, first.text, 'posix', null, out);
  }
}

function languageOf(path: string, body: string | null): string {
  const name = lowerAscii(baseName(path));
  const dot = name.lastIndexOf('.');
  const byExt = dot < 0 ? null : own(SCRIPT_EXT, name.slice(dot + 1));
  if (byExt !== null) return byExt;
  if (body !== null && body.startsWith('#!')) {
    const line = body.split('\n')[0] as string;
    if (line.indexOf('python') >= 0) return 'python';
    if (line.indexOf('node') >= 0 || line.indexOf('deno') >= 0 || line.indexOf('bun') >= 0) return 'node';
    if (line.indexOf('ruby') >= 0) return 'ruby';
    if (line.indexOf('perl') >= 0) return 'perl';
    if (line.indexOf('php') >= 0) return 'php';
    if (line.indexOf('pwsh') >= 0) return 'powershell';
  }
  return 'shell';
}

/** Run a file by its path: its body when the caller gave it, else say what runs. */
function runScriptPath(w: Walk, a: Arg, args: Arg[], out: string): Flow | null {
  const lang = languageOf(a.text, scriptBody(w, a));
  const old = pushParams(w, args);
  const flow = runFile(w, 'shell', a, args, lang, own(LANG_NOUNS, lang) === null ? lang : (LANG_NOUNS[lang] as string), out);
  popParams(w, old);
  return flow;
}

function unknownProgram(w: Walk, a: Arg): void {
  w.understood = false;
  emit(w, fx('exec', 'exec.unknown', toolName(a.text), a.show, '', 1, 'N.not_understood', 'runs `' + showTarget(a.show) + '`, which DashClaw does not know'));
}

function lastSegment(text: string): string {
  const cut = text.split('\\').join('/').lastIndexOf('/');
  return cut < 0 ? '' : text.slice(0, cut);
}

/** $KUBECTL, $PYTHON_BIN: a variable named after a program most likely holds it. */
function toolFromVar(text: string): string {
  if (text.charAt(0) !== '$') return '';
  let name = text.slice(1);
  const m = TOOL_VAR_RE.exec(name);
  if (m !== null) name = m[1] as string;
  name = lowerAscii(name);
  return name !== '' && !has(COMMON_NAMES, name) && lookupTool(name) !== null ? name : '';
}

/** Analyse one command given as expanded words. */
function dispatch(w: Walk, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  tick(w);
  const first = args[0];
  if (first === undefined) return null;
  const rest = args.slice(1);
  if (first.block !== null) return runBlock(w, first.block, rest, stdin, out);
  const t = first.text;
  if (t === '') return null;
  if (t.startsWith('((')) {
    emit(w, fx('exec', 'shell.arith', 'shell', '', '', 0, '', 'does arithmetic'));
    return null;
  }
  const fn = own(w.funcs, t);
  if (fn !== null) {
    if (has(w.calls, t)) {
      if (lookupTool(toolName(t)) === null) return null;
    } else {
      return callFunction(w, t, fn, rest, stdin, out);
    }
  }
  if (w.dialect !== 'posix') {
    const row = windowsRow(w, t);
    if (row !== null) return runWindows(w, lowerAscii(t), row, rest, stdin, out);
    if (w.dialect === 'powershell' && PS_EXPR_RE.test(t)) return runExpression(w, t, rest, stdin);
  }
  const base = baseName(t);
  if (t.indexOf('$') >= 0 && (base.indexOf('$') >= 0 || base === t)) {
    const named = toolFromVar(t);
    if (named !== '' && first.flow === null) {
      const again = [mkArg(named)];
      for (const a of rest) again.push(a);
      return dispatch(w, again, stdin, out);
    }
    dynamicCommand(w, 'shell', first);
    // "$SUDO rm -rf /": the word after an unknown prefix is still a command
    const next = rest[0];
    if (next !== undefined && !next.dyn && !next.quoted && lookupTool(toolName(next.text)) !== null) return dispatch(w, rest, stdin, out);
    return null;
  }
  const name = toolName(t);
  const spec = lookupTool(name);
  const dir = lastSegment(t);
  if (dir !== '' || t.indexOf('/') >= 0) {
    if (scriptBody(w, first) !== null || fileFlow(w, t) !== null) return runScriptPath(w, first, rest, out);
    if (spec === null || (has(COMMON_NAMES, name) && !has(BIN_DIRS, baseName(dir)))) return runScriptPath(w, first, rest, out);
    return runProgram(w, spec, rest, stdin, out);
  }
  if (spec !== null) return runProgram(w, spec, rest, stdin, out);
  const dot = name.lastIndexOf('.');
  if (scriptBody(w, first) !== null || (dot > 0 && own(SCRIPT_EXT, name.slice(dot + 1)) !== null)) return runScriptPath(w, first, rest, out);
  unknownProgram(w, first);
  return null;
}

function runProgram(w: Walk, spec: ToolSpec, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  const words: Arg[] = [];
  for (const a of args) {
    if (a.items === null) words.push(a);
    else for (const one of a.items) words.push(one);
  }
  const flow = runTool(w, spec, words, stdin, out);
  builtin(w, spec.tool, words, stdin, out);
  return flow;
}

/* ------------------------------------------------------------------ */
/* PowerShell and cmd                                                   */
/* ------------------------------------------------------------------ */

function windowsRow(w: Walk, t: string): WinRow | null {
  const name = lowerAscii(t);
  if (w.dialect === 'powershell') {
    const row = own(WIN.powershell, name);
    if (row !== null) return row;
    return name.endsWith('.exe') ? null : null;
  }
  const row = own(WIN.cmd, name);
  if (row !== null) return row;
  return own(WIN.cmd, toolName(t));
}

function paramTarget(row: WinRow, name: string, powershell: boolean): string | null {
  const exact = own(row.params, name);
  if (exact !== null) return exact;
  if (!powershell) return name.length > 2 ? own(row.params, name.slice(0, 2)) : null;
  // PowerShell takes any prefix that stands for one parameter
  let found: string | null = null;
  for (const key of Object.keys(row.params)) {
    if (!key.startsWith(name)) continue;
    const to = row.params[key] as string;
    if (found !== null && found !== to) return null;
    found = to;
  }
  return found;
}

interface WinArgs {
  /** Canonical arguments for the program. */
  args: Arg[];
  /** -WhatIf was given: nothing happens. */
  preview: boolean;
  blocks: Script[];
  /** Data handed over with -Value or -InputObject. */
  data: Arg | null;
}

function windowsArgs(w: Walk, name: string, row: WinRow, args: Arg[]): WinArgs {
  const powershell = w.dialect === 'powershell';
  const spec = lookupTool(row.tool);
  const takes = spec === null || spec.valueFlags === undefined ? [] : spec.valueFlags;
  const flags: Arg[] = [];
  const targets: Arg[] = [];
  const res: WinArgs = { args: [], preview: false, blocks: [], data: null };
  let dropTargets = powershell && has(PROPERTY_CMDLETS, name);
  if (name === 'foreach-object' || name === 'foreach' || name === '%') dropTargets = false;
  let i = 0;
  while (i < args.length) {
    const a = args[i] as Arg;
    i += 1;
    if (a.block !== null) {
      res.blocks.push(a.block);
      continue;
    }
    const isParam = !a.quoted && (powershell ? PS_PARAM_RE.test(a.text) : SLASH_FLAG_RE.test(a.text));
    if (!isParam) {
      if (dropTargets) continue;
      const members = a.items === null ? [a] : a.items;
      for (const one of members) targets.push(one);
      continue;
    }
    let param = lowerAscii(a.text);
    let inline: Arg | null = null;
    const colon = param.indexOf(':');
    if (colon > 0) {
      inline = subArg(a, a.text.slice(colon + 1));
      param = param.slice(0, colon);
    }
    const to = paramTarget(row, param, powershell);
    if (to === null) {
      flags.push(a);
      continue;
    }
    const off = inline !== null && lowerAscii(inline.text) === '$false';
    if (to === '' || off) continue;
    if (to === '--dry-run') {
      res.preview = true;
      continue;
    }
    const wantsValue = to === '@drop' || to === '@target' || to === '@value' || has(takes, to);
    let value = inline;
    if (wantsValue && value === null && i < args.length) {
      const next = args[i] as Arg;
      if (to !== '@drop' || !(!next.quoted && PS_PARAM_RE.test(next.text))) {
        value = next;
        i += 1;
      }
    }
    if (to === '@drop') continue;
    if (to === '@target') {
      if (value === null) continue;
      if (value.block !== null) res.blocks.push(value.block);
      else for (const one of value.items === null ? [value] : value.items) targets.push(one);
      continue;
    }
    if (to === '@value') {
      res.data = value;
      continue;
    }
    flags.push(mkArg(to));
    if (has(takes, to) && value !== null) flags.push(value);
  }
  for (const p of row.prepend) res.args.push(mkArg(p));
  const slashed = flags.length > 0 && (flags[0] as Arg).text.charAt(0) === '/';
  for (const a of slashed ? targets : flags) res.args.push(a);
  for (const a of slashed ? flags : targets) res.args.push(a);
  return res;
}

/** env:, hklm: and the other PowerShell drives are not folders. */
function driveCommand(tool: string, args: Arg[]): Arg[] | null {
  for (const a of args) {
    if (isFlagText(a.text)) continue;
    const m = DRIVE_WORD_RE.exec(a.text);
    if (m === null) return null;
    const row = own(WIN.drives, lowerAscii(m[1] as string));
    if (row === null) return null;
    const to = own(row, tool);
    if (to === null) return null;
    const out: Arg[] = [];
    for (const word of to) out.push(mkArg(word));
    const env = lowerAscii(m[1] as string) === 'env:';
    const place = env ? (m[2] as string) : a.text;
    if (place !== '' && place !== '*') out.push(subArg(a, place));
    return out;
  }
  return null;
}

const RUN_TOOLS = ['exec', 'time', 'wsl'];

function runWindows(w: Walk, name: string, row: WinRow, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  const m = windowsArgs(w, name, row, args);
  if (m.preview) {
    emit(w, fx('read', 'shell.preview', row.tool, '', '', 0, '', 'previews ' + name + ' without changing anything'));
    return null;
  }
  let flow: Flow | null = null;
  if (m.blocks.length > 0) {
    let input = stdin;
    if (input === null && m.data !== null) input = m.data.flow === null ? mkFlow() : m.data.flow;
    for (const b of m.blocks) flow = mergeFlow(flow, runBlock(w, b, m.args, input, out));
    if (name === 'where-object' || name === 'where' || name === '?') return stdin;
    return flow;
  }
  if (row.tool === 'foreach-object') return stdin;
  const drive = driveCommand(row.tool, m.args);
  if (drive !== null) return dispatchPosix(w, drive, stdin, out);
  if (row.tool === 'exec') {
    // Start-Process and Invoke-Command: program, then its arguments, often as one string
    const words: Arg[] = [];
    for (let i = 0; i < m.args.length; i += 1) {
      const a = m.args[i] as Arg;
      if (i > 0 && !a.dyn && SPACE_RE.test(a.text)) {
        for (const piece of a.text.split(SPACE_RE)) {
          if (piece !== '') words.push(mkArg(piece));
        }
      } else words.push(a);
    }
    return words.length === 0 ? null : dispatch(w, words, stdin, out);
  }
  let input = stdin;
  if (m.data !== null) {
    input = m.data.flow === null ? mkFlow() : m.data.flow;
    if (m.data.flow === null && !m.data.dyn) input = textFlow(m.data.text);
  }
  const words = [mkArg(row.tool)];
  for (const a of m.args) words.push(a);
  if (has(RUN_TOOLS, row.tool)) return dispatch(w, words, input, out);
  return dispatchPosix(w, words, input, out);
}

/** Run canonical words by their table entry, without a second look at the Windows aliases. */
function dispatchPosix(w: Walk, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  const first = args[0] as Arg;
  const spec = lookupTool(first.text);
  if (spec === null) {
    unknownProgram(w, first);
    return null;
  }
  return runProgram(w, spec, args.slice(1), stdin, out);
}

/** A .NET or method call: the PowerShell reader of code.ts knows the harmful ones. */
function runExpression(w: Walk, text: string, args: Arg[], stdin: Flow | null): Flow | null {
  let carried: Flow | null = null;
  for (const a of args) carried = mergeFlow(carried, a.flow);
  if (carried !== null && carried.secret === '' && carried.net === '' && !carried.decoded) carried = null;
  const mark = w.effects.length;
  const flow = codeEffects(w, analyzeCode('powershell', text), text, 'powershell', carried, 'capture');
  if (w.effects.length === mark && flow === null) emit(w, fx('exec', 'powershell.expression', 'powershell', '', '', 0, '', 'evaluates a PowerShell expression'));
  if (flow !== null) return flow;
  return passFlow(mergeFlow(carried, stdin));
}

/* ------------------------------------------------------------------ */
/* WalkApi                                                              */
/* ------------------------------------------------------------------ */

function runArgs(w: Walk, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  return dispatch(w, args, stdin, out);
}

/** Deepest run of open parentheses, the one nesting the parsers cut off. */
function parenDepth(text: string): number {
  let depth = 0;
  let max = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (c === '(' || c === '{') {
      depth += 1;
      if (depth > max) max = depth;
    } else if ((c === ')' || c === '}') && depth > 0) depth -= 1;
  }
  return max;
}

function parseText(text: string, dialect: Dialect): Script {
  if (dialect === 'powershell') return parsePowerShell(text);
  if (dialect === 'cmd') return parseCmd(text);
  return parsePosix(text);
}

function runText(w: Walk, text: string, dialect: Dialect, stdin: Flow | null, out: string): Flow | null {
  if (w.depth >= MAX_NESTING) {
    unreadable(w, 'nests commands too deeply to be read');
    return null;
  }
  const script = parseText(text, dialect);
  if (!script.ok) {
    if (parenDepth(text) > MAX_PARENS) {
      unreadable(w, 'nests commands too deeply to be read');
      return null;
    }
    w.understood = false;
  }
  const wasDialect = w.dialect;
  w.dialect = dialect;
  w.depth += 1;
  const mark = w.effects.length;
  const flow = walkScript(w, script, stdin, out);
  if (!script.ok) {
    let noted = false;
    for (let i = mark; i < w.effects.length; i += 1) {
      if ((w.effects[i] as Effect).level > 0) noted = true;
    }
    if (!noted) emit(w, fx('exec', 'shell.unparsed', 'shell', '', '', 1, 'N.unparsed', 'has shell syntax that DashClaw could not read in full'));
  }
  w.depth -= 1;
  w.dialect = wasDialect;
  return flow;
}

function runCode(w: Walk, lang: string, src: string, tool: string, stdin: Flow | null, out: string): Flow | null {
  tick(w);
  if (w.depth >= MAX_NESTING) {
    unreadable(w, 'nests commands too deeply to be read');
    return null;
  }
  w.depth += 1;
  const flow = codeEffects(w, analyzeCode(lang, src), src, tool, stdin, out);
  w.depth -= 1;
  return flow;
}

function runSql(w: Walk, text: string, envWords: string[], tool: string, dialect: string): void {
  let findings: SqlFinding[];
  if (dialect === 'mongo') findings = analyzeMongo(text);
  else findings = analyzeSql(text);
  if (findings.length === 0) {
    emit(w, fx('read', 'sql.other', tool, '', '', 0, '', 'runs a database command'));
    return;
  }
  sqlEffects(w, findings, text, envWords, tool);
}

function hasTool(name: string): boolean {
  return lookupTool(name) !== null;
}

const API: WalkApi = { runArgs: runArgs, runText: runText, runCode: runCode, runSql: runSql, hasTool: hasTool };

/* ------------------------------------------------------------------ */
/* Entry points                                                         */
/* ------------------------------------------------------------------ */

function newWalk(ctx: Ctx, dialect: Dialect): Walk {
  const w: Walk = {
    ctx: ctx, dialect: dialect, depth: 0, effects: [], understood: true, flags: [], vars: {}, funcs: {}, files: {}, cwd: '', remote: false, sudo: false, env: {},
    feed: null, carried: null, calls: [], called: [], mounts: [], steps: 0, api: API,
  };
  w.cwd = baseCwd(w);
  return w;
}

/** A function nobody called still says what the script is able to do. Only harm is worth reporting. */
function uncalledFunctions(w: Walk): void {
  for (const name of Object.keys(w.funcs)) {
    if (has(w.called, name)) continue;
    const seen = w.effects;
    const understood = w.understood;
    w.effects = [];
    callFunction(w, name, w.funcs[name] as Script, [], null, 'null');
    const found = w.effects;
    w.effects = seen;
    w.understood = understood;
    for (const e of found) {
      if (e.level === 2) w.effects.push(e);
    }
  }
}

function sameEffect(a: Effect, b: Effect): boolean {
  return a.op === b.op && a.say === b.say && a.target === b.target && a.tool === b.tool && a.kind === b.kind && a.targetClass === b.targetClass && a.level === b.level && a.rule === b.rule;
}

/** Drop repeats, such as the turns of a loop. */
export function uniqueEffects(list: Effect[]): Effect[] {
  const out: Effect[] = [];
  for (const e of list) {
    let seen = false;
    for (const o of out) {
      if (sameEffect(o, e)) {
        seen = true;
        break;
      }
    }
    if (!seen) out.push(e);
  }
  return out;
}

function finish(w: Walk): ShellResult {
  return { effects: uniqueEffects(w.effects), understood: w.understood, flags: w.flags };
}

/** Effects of shell text in a dialect. */
export function analyzeShell(text: string, dialect: Dialect, ctx: Ctx): ShellResult {
  const w = newWalk(ctx, dialect);
  runText(w, text, dialect, null, 'tty');
  uncalledFunctions(w);
  if (w.effects.length === 0 && w.understood) {
    const vars = Object.keys(w.vars).length > 0;
    const funcs = Object.keys(w.funcs).length > 0;
    emit(w, fx('exec', 'shell.noop', 'shell', '', '', 0, '', vars ? 'sets shell variables' : funcs ? 'defines a shell function' : 'does nothing'));
  }
  return finish(w);
}

/** Effects of a program in an interpreter language. */
export function analyzeSource(lang: string, src: string, ctx: Ctx): ShellResult {
  const w = newWalk(ctx, 'posix');
  if (lang === 'shell' || lang === 'powershell' || lang === 'cmd') runText(w, src, lang === 'shell' ? 'posix' : lang, null, 'tty');
  else runCode(w, lang, src, lang, null, 'tty');
  return finish(w);
}

/** Effects of SQL text aimed at the target named by envWords. */
export function analyzeQuery(text: string, envWords: string[], ctx: Ctx): ShellResult {
  const w = newWalk(ctx, 'posix');
  runSql(w, text, envWords, 'sql', 'sql');
  return finish(w);
}
