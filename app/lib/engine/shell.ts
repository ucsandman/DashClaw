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
  OWN_ENVIRON_RE, OWN_INPUT, baseCwd, carriedCommands, cmdletEffect, codeEffects, commandVar, decodeBase64raw, describeUnknown, dynamicCommand, fileFlow, fromHost, gitAlias, jqLiteral,
  listedFiles, ownEnviron, placeEnv, printedLiterals, printfText, printSecret, resolveDir, runFile, scriptBody, secretSource, utf16le, wireText, writeFile,
} from './handlers';
import { parsePosix } from './posix';
import { lookupTool, runTool, specTable, sqlEffects } from './spec';
import { analyzeMongo, analyzeSql } from './sql';
import type {
  Assign, Command, Compound, Ctx, Dialect, Effect, ListItem, Pipeline, Redirect, Script, Simple, SqlFinding, ToolSpec, Word, WordPart,
} from './types';
import type { Arg, Flow, Walk, WalkApi } from './util';
import {
  COMMON_NAMES, addOnce, anyDyn, baseName, copyVars, emit, fx, has, isFlagText, joinShow, listFlow, lowerAscii, mergeFlow, mkArg, mkFlow, own, passFlow, popParams, pushParams,
  setParams, showTarget, subArg, textFlow, toolName,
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
const COM_LOAD_RE = /^\$([A-Za-z0-9_]+)[.][Ll][Oo][Aa][Dd]\([ \t]*['"]?(https?:[^'")]+)/;
const COM_OPEN_RE = /^\$([A-Za-z0-9_]+)[.][Oo][Pp][Ee][Nn]\([ \t]*['"][A-Za-z]+['"][ \t]*,[ \t]*['"]([^'"]+)['"]/;
const QUOTED_RE = /^[^'"]*['"]([^'"]*)['"]/;
const VAR_HEAD_RE = /^\$(?:\{)?([A-Za-z_][A-Za-z0-9_:]*)\}?/;
const WEB_CALL_RE = /^\$[A-Za-z0-9_:]+[.](?=(?:[Dd][Oo][Ww][Nn][Ll][Oo][Aa][Dd](?:[Ss][Tt][Rr][Ii][Nn][Gg]|[Ff][Ii][Ll][Ee]|[Dd][Aa][Tt][Aa])|[Oo][Pp][Ee][Nn][Rr][Ee][Aa][Dd])[A-Za-z]*\()/;
const PS_EXPR_RE = /^\[|::|\.[A-Za-z_][A-Za-z0-9_]*\(/;
const LEAVES_OUT_RE = /-(?:not(?:like|match|in|contains)|c?ne|i?ne)[ ]/;
const PICKS_RE = /-(?:like|match|eq|in|contains|gt|lt|ge|le)[ ]/;
const PS_PARAM_RE = /^-[A-Za-z]/;
const SLASH_FLAG_RE = /^\/[A-Za-z?-]/;
const SPACE_RE = /[ \t\r\n]+/;
const SUBSTRING_RE = /^:[ ]?(-?[0-9]+)(?::([0-9]+))?$/;
const TOOL_VAR_RE = /^(.+?)_(?:BIN|CMD|PATH|EXE)$/;
const EDGE_BLANK_RE = /^[ \t]+|[ \t]+$/g;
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
function placeVar(w: Walk | null, name: string): boolean {
  const bare = unscoped(name);
  if (own(PATH_VARS.vars, bare) !== null) return true;
  if (w !== null && w.dialect !== 'posix' && own(PATH_VARS.vars, upperAscii(bare)) !== null) return true;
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
    if (old.items !== null && value.items !== null) {
      next.items = old.items.concat(value.items);
      next.text = old.text + ' ' + value.text;
    }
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
const INDEX_RE = /^\[([0-9]{1,4})\]$/;
const SLICE_RE = /^(?:\[[@*]\])?:[ ]?([0-9]{1,4})$/;

function varValue(w: Walk, name: string, op: string): Arg | null {
  const known = readVar(w, name);
  if (op === '' || op === '[@]' || op === '[*]') return known;
  if (known !== null && known.items !== null) {
    const at = INDEX_RE.exec(op);
    if (at !== null) {
      const one = known.items[Number(at[1])];
      if (one !== undefined) return one;
    }
    const from = SLICE_RE.exec(op);
    if (from !== null) {
      // ${@:2} counts from 1, ${list[@]:1} from 0
      const rest = mkArg('');
      const skip = Number(from[1]) - (name === '@' || name === '*' ? 1 : 0);
      rest.items = known.items.slice(skip < 0 ? 0 : skip);
      rest.text = rest.items.map((x) => x.text).join(' ');
      rest.show = rest.items.map((x) => x.show).join(' ');
      rest.dyn = rest.items.some((x) => x.dyn);
      return rest;
    }
  }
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
    if (known === null || known.dyn) return null;
    const held = readVar(w, known.text);
    return held === null && placeVar(w, known.text) ? mkArg('$' + known.text) : held;
  }
  const two = op.slice(0, 2);
  if (two === ':-' || two === ':=' || c === '-' || c === '=') {
    if (known !== null) return known;
    if (placeVar(w, name)) return null;
    const value = expandText(w, op.slice(c === ':' ? 2 : 1));
    if (two === ':=' || c === '=') setVar(w, name, value, false); // : "${T:=production}"
    return value;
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
/** What a substitution prints, when only the commands that print it are known. */
function sourceOf(script: Script, flow: Flow | null): Flow {
  const f = mergeFlow(mkFlow(), flow) as Flow;
  f.text = null;
  const last = script.items[script.items.length - 1];
  if (last !== undefined) {
    for (const cmd of last.pipeline.cmds) {
      const text = cmd.k === 'simple' ? rawText(cmd) : '';
      f.made += (f.made === '' || text === '' ? '' : ' | ') + text;
    }
  }
  return f;
}

function printsNothing(script: Script): boolean {
  for (const item of script.items) {
    const last = item.pipeline.cmds[item.pipeline.cmds.length - 1];
    if (last === undefined) return false;
    if (!last.redirects.some((r) => (r.op === '>' || r.op === '>>' || r.op === '&>') && (r.fd === null || r.fd === 1) && r.target.raw === '/dev/null')) return false;
  }
  return script.items.length > 0;
}

const UNKNOWN_DIR_RE = /^[$][{]?[A-Za-z_][A-Za-z0-9_:]*[}]?[\\/]/;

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
  if (printsNothing(script)) {
    // $(grep x y >/dev/null): only its result code counts
    walkScript(w, script, w.feed, 'null');
    w.cwd = wasCwd;
    return mkArg('');
  }
  const flow = walkScript(w, script, w.feed, 'capture');
  w.cwd = wasCwd;
  const out = mkArg('$()');
  out.flow = flow !== null && (flow.text !== null || flow.made !== '') ? flow : sourceOf(script, flow);
  if (flow !== null && flow.text !== null) {
    out.text = flow.text.replace(TRAILING_NL_RE, '');
    out.show = out.text;
    // Join-Path $PSScriptRoot x.ps1: a path in a folder nobody named in this call
    out.dyn = w.dialect === 'powershell' && UNKNOWN_DIR_RE.test(out.text) && !out.text.startsWith('$env:');
    // cat $(echo .env): the text is the word itself, not the content of a file
    if (out.text !== '' && flow.secret === '' && flow.net === '' && !flow.decoded && flow.made === '') out.flow = null;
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
/** @('a', 'b c') as one argument with members. */
function listArg(word: Word): Arg {
  const whole = mkArg('');
  const items: Arg[] = [];
  for (const p of word.parts) {
    if (p.t !== 'lit') {
      whole.dyn = true;
      continue;
    }
    const pieces = p.q !== 0 ? [p.v] : p.v.split(',').map((x) => x.replace(EDGE_BLANK_RE, ''));
    for (const text of pieces) {
      if (text === '') continue;
      const a = mkArg(text);
      a.quoted = p.q !== 0;
      items.push(a);
      whole.text += (whole.text === '' ? '' : ' ') + text;
    }
  }
  whole.show = whole.text;
  whole.items = items;
  return whole;
}

const NAMES_ONLY_RE = /^\{[ ]*(?:\([ ]*[$]_[ ]+-[Ss][Pp][Ll][Ii][Tt][ ]+['"][ ]*=[ ]*['"](?:[ ]*,[ ]*[0-9]+)?[ ]*\)|[$]_[.][Ss][Pp][Ll][Ii][Tt]\([ ]*['"]=['"](?:[ ]*,[ ]*[0-9]+)?[ ]*\))\[0\](?:[.][Tt][Rr][Ii][Mm]\(\))?[ ]*\}$/;
const NAMES_SCRIPT = parsePowerShell("Write-Output 'NAME'");
const HISTORY_PATH_RE = /^\([ ]*[Gg][Ee][Tt]-[Pp][Ss][Rr][Ee][Aa][Dd][Ll][Ii][Nn][Ee][Oo][Pp][Tt][Ii][Oo][Nn][ ]*\)[.][Hh][Ii][Ss][Tt][Oo][Rr][Yy][Ss][Aa][Vv][Ee][Pp][Aa][Tt][Hh]$/;
const EXTGLOB_RE = /([!?*+@])\(([^()]*)\)/g;

/** !(a|b) is everything else in the folder, @(a|b) is a and b. */
function withoutExtglob(text: string): string {
  if (text.indexOf('(') < 0) return text;
  return text.replace(EXTGLOB_RE, (all: string, mark: string, body: string) => (mark === '!' ? '*' : body.indexOf('|') > 0 ? '{' + body.split('|').join(',') + '}' : body));
}

function expandWord(w: Walk, word: Word): Arg[] {
  const out: Arg[] = [];
  if (w.dialect === 'powershell' && word.raw.charAt(0) === '@') {
    // @('push', '--force') and @args: separate words
    const p = word.parts[0];
    if (LIST_WORD_RE.test(word.raw) && word.parts.every((x) => x.t === 'lit')) return [listArg(word)];
    if (word.parts.length === 1 && p !== undefined && p.t === 'var') {
      const held = readVar(w, p.name);
      if (held !== null) return held.items !== null ? held.items : [held];
    }
  }
  if (isBlockWord(w, word)) {
    const block = mkArg('{...}');
    const p = word.parts[0] as { script: Script };
    // { ($_ -split '=', 2)[0] }: the names of settings without their values
    block.block = w.dialect === 'powershell' && NAMES_ONLY_RE.test(word.raw) ? NAMES_SCRIPT : p.script;
    return [block];
  }
  if (w.dialect === 'powershell' && HISTORY_PATH_RE.test(word.raw)) return [mkArg('$env:APPDATA\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt')];
  const list = w.dialect === 'powershell' && (word.raw.charAt(0) !== '@' || word.raw.startsWith('@('));
  const single = word.parts.length === 1;
  let cur = newBuild();
  let commas = false;
  for (const p of word.parts) {
    if (p.t === 'lit') {
      const piece = mkArg(p.q === 0 && w.dialect === 'posix' ? withoutExtglob(p.v) : p.v);
      if (p.q !== 0) {
        cur = addText(out, cur, piece, false);
        continue;
      }
      piece.glob = GLOB_RE.test(piece.text);
      if (piece.text !== p.v && p.v.indexOf('!(') >= 0) w.understood = false; // all but these: "*" is only the nearest thing to it
      if (list && p.v.indexOf(',') >= 0 && !METHOD_RE.test(p.v) && !PS_VALUE_RE.test(p.v)) {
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
      const past = p.v === '-' ? own(w.vars, 'OLDPWD') : null; // ~- is the folder before the last cd
      cur = addText(out, cur, past !== null ? past : mkArg('~' + p.v), false);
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
        mark.dyn = !placeVar(w, p.name) || (p.op !== '' && p.op.charAt(0) !== ':' && p.op.charAt(0) !== '-');
        cur = addText(out, cur, mark, false);
        if (p.q === 0) cur.arg.quoted = false;
        continue;
      }
      const joined = p.q !== 0 && (p.name === '*' || p.op === '[*]'); // "$*" is one word
      if (single && (value.block !== null || (value.items !== null && !joined))) return value.items !== null ? value.items : [value];
      const every = p.op === '[@]';
      cur = addText(out, cur, p.q === 0 && w.dialect === 'posix' ? fieldText(w, value) : value, every || (p.q === 0 && w.dialect !== 'powershell'));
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
      if (a.text.endsWith('/dev/fd/63')) continue; // --file=<(printf ...) keeps what is read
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

/** An unquoted value split at the characters of IFS, when the call sets it. */
function fieldText(w: Walk, value: Arg): Arg {
  const ifs = own(w.vars, 'IFS');
  if (ifs === null || ifs.text === '' || ifs.dyn || value.dyn) return value;
  let text = value.text;
  for (const c of ifs.text.split('')) text = text.split(c).join(' ');
  return text === value.text ? value : subArg(value, text);
}

const BLANK_RE = /^[ \t\r\n]+$/;

/** The members of an array: (a "b c" $x). */
function arrayItems(w: Walk, word: Word): Arg[] {
  const items: Arg[] = [];
  let parts: WordPart[] = [];
  const flush = (): void => {
    if (parts.length === 0) return;
    for (const one of expandWord(w, { raw: '', parts: parts })) items.push(one);
    parts = [];
  };
  for (const p of word.parts) {
    if (p.t !== 'lit' || p.q !== 0) {
      parts.push(p);
      continue;
    }
    if (BLANK_RE.test(p.v)) flush();
    else {
      const pieces = p.v.split(/[ \t\r\n]+/);
      for (let i = 0; i < pieces.length; i += 1) {
        if (i > 0) flush();
        if (pieces[i] !== '') parts.push({ t: 'lit', v: pieces[i] as string, q: 0 });
      }
    }
  }
  flush();
  return items;
}

function expandAssign(w: Walk, a: Assign): Arg {
  const isArray = w.dialect === 'posix' && a.value.raw.charAt(0) === '(';
  const words = isArray ? arrayItems(w, a.value) : expandWord(w, a.value);
  if (words.length === 1 && !isArray) return words[0] as Arg;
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
  if (isArray || w.dialect === 'powershell') out.items = words;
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

function inputFile(w: Walk, a: Arg): Flow {
  if (a.flow !== null && a.text === '/dev/fd/63') return a.flow;
  if (a.text === '/dev/null') return textFlow('');
  if (OWN_ENVIRON_RE.test(a.text)) return ownEnviron(w, 'shell');
  const secret = secretSource(w, a, 'shell');
  if (secret !== null) return secret;
  const known = fileFlow(w, a.text);
  if (known !== null) return known;
  const body = w.ctx.files === undefined ? null : own(w.ctx.files, a.text);
  if (body !== null) {
    addOnce(w.flags, 'script_content');
    return textFlow(body);
  }
  const flow = mkFlow();
  // tee .env < .env.example
  flow.made = a.text;
  return flow;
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
      if (r.fd !== null && r.fd > 2) w.files['&' + String(r.fd)] = fromHost(net[1] as string);
      if (r.op === '<') plan.stdin = fromHost(net[1] as string);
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
    if (flow !== null && flow.text !== null) wireText(w, flow.text, plan.net.text, tool);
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

/** sed s/a/b/ "$f" | sort > "$f": the shell empties the file before anything reads it. */
function readsWhatItWrites(cmd: Simple, earlier: string[]): boolean {
  for (const r of cmd.redirects) {
    if ((r.op !== '>' && r.op !== '>|') || (r.fd !== null && r.fd !== 1) || r.target.raw.startsWith('/dev/')) continue;
    const raw = r.target.raw;
    if (raw === '' || has(earlier, raw)) return true;
    for (let i = 1; i < cmd.words.length; i += 1) {
      if ((cmd.words[i] as Word).raw === raw && !has(PRINTERS, (cmd.words[0] as Word).raw)) return true;
    }
    for (const x of cmd.redirects) {
      if (x.op === '<' && x.target.raw === raw) return true;
    }
  }
  return false;
}

/** Files the stages of a pipeline read, as written. */
function readWords(cmds: Command[]): string[] {
  const out: string[] = [];
  for (const cmd of cmds) {
    if (cmd.k !== 'simple' || cmd.words.length === 0 || has(PRINTERS, (cmd.words[0] as Word).raw)) continue;
    for (const word of cmd.words.slice(1)) out.push(word.raw);
    for (const r of cmd.redirects) {
      if (r.op === '<') out.push(r.target.raw);
    }
  }
  return out;
}

/** param($Path, $Flag = 'x'): names get the arguments of the call, by name or in order. */
function bindParams(w: Walk, cmd: Simple): void {
  // "& { param($x) ... } a" hands its words on in $args
  const all = own(w.vars, 'args');
  const args = all === null || all.text === '' ? [] : all.items === null ? [all] : all.items;
  const bound: Record<string, Arg> = {};
  const loose: Arg[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    const key = lowerAscii(a.text.slice(1));
    const param = a.quoted || !PS_PARAM_RE.test(a.text) ? undefined : cmd.assigns.find((x) => lowerAscii(x.name).startsWith(key));
    if (param === undefined) {
      loose.push(a);
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && (next.quoted || !PS_PARAM_RE.test(next.text))) {
      bound[param.name] = next;
      i += 1;
    } else bound[param.name] = mkArg('$true');
  }
  for (const a of cmd.assigns) {
    let value = own(bound, a.name);
    if (value === null && loose.length > 0) value = loose.shift() as Arg;
    if (value === null && a.value !== null && a.value.raw !== '') value = expandAssign(w, a);
    if (value !== null) setVar(w, a.name, value, false);
  }
}

function walkSimple(w: Walk, cmd: Simple, stdin: Flow | null, out: string): Flow | null {
  tick(w);
  if (w.dialect === 'powershell' && cmd.assigns.length > 0 && cmd.words.length === 1 && (cmd.words[0] as Word).raw === 'param') {
    bindParams(w, cmd);
    return null;
  }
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
      const value = values[i] as Arg;
      setVar(w, names[i] as string, value, isAppend(cmd.assigns[i] as Assign));
      commandVar(w, names[i] as string, value);
      if (w.dialect === 'powershell' && (names[i] as string).endsWith('.CommandText') && !value.dyn && value.text !== '') w.api.runSql(w, value.text, [], 'powershell', '');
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
    for (let i = 0; i < names.length; i += 1) {
      env[unscoped(names[i] as string)] = values[i] as Arg;
      commandVar(w, unscoped(names[i] as string), values[i] as Arg);
    }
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
    if (plan.files.length > 0) {
      if (flow === null || flow.text === null) flow = withSource(flow, cmd, plan.stdin === null ? '' : plan.stdin.made);
      if (readsWhatItWrites(cmd, w.piped)) {
        flow = textFlow('');
        flow.made = OWN_INPUT;
      }
    }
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

/** Remember which commands made data whose text the call does not spell out. */
function withSource(flow: Flow | null, cmd: Command, before: string): Flow | null {
  if (flow !== null && flow.text !== null) return flow;
  const text = cmd.k === 'simple' ? rawText(cmd) : '';
  const f = mergeFlow(mkFlow(), flow) as Flow;
  f.text = null;
  f.made = before === '' ? text : text === '' ? before : before + ' | ' + text;
  return f;
}

function walkPipeline(w: Walk, pipe: Pipeline, stdin: Flow | null, out: string): Flow | null {
  const n = pipe.cmds.length;
  if (n === 1) return walkCommand(w, pipe.cmds[0] as Command, stdin, out);
  const wasCwd = w.cwd;
  const wasPiped = w.piped;
  const mark = w.effects.length;
  let flow = stdin;
  for (let i = 0; i < n; i += 1) {
    w.piped = i === n - 1 && i > 0 ? readWords(pipe.cmds.slice(0, i)) : [];
    if (i > 0 && flow === null) flow = mkFlow();
    const before = i > 0 && flow !== null ? flow.made : '';
    flow = walkCommand(w, pipe.cmds[i] as Command, flow, i === n - 1 ? out : 'pipe');
    if (i < n - 1) flow = withSource(flow, pipe.cmds[i] as Command, before);
    w.cwd = wasCwd;
  }
  w.piped = wasPiped;
  // a shell whose output feeds a network tool is remote control, whatever feeds the shell
  let shell = false;
  let wire = false; // nc -l 4444 | bash: a shell that reads what the network sends
  for (let i = mark; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (e.op === 'net.listen' || e.op === 'net.connect') wire = true;
    else if (wire && e.rule === 'N.unseen_script' && e.op.endsWith('.stdin')) {
      e.level = 2;
      e.rule = 'H8.reverse_shell';
      e.say = 'runs the commands that the network sends, which gives remote control of this machine';
    }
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

/** "false" or "true" for a command that is only that word, or a PowerShell test of $false or $true; '' for all others. */
function fixedResult(w: Walk, pipe: Pipeline): string {
  const cmd = pipe.cmds[0];
  if (pipe.bang || pipe.cmds.length !== 1 || cmd === undefined || cmd.k !== 'simple' || cmd.assigns.length > 0 || cmd.words.length === 0 || cmd.words.length > 2) return '';
  const last = lowerAscii((cmd.words[cmd.words.length - 1] as Word).raw);
  if (w.dialect === 'powershell') return cmd.words.length === 2 && (cmd.words[0] as Word).raw === '' && (last === '$false' || last === '$true') ? last.slice(1) : '';
  if (cmd.words.length !== 1 || (last !== 'false' && last !== 'true') || own(w.funcs, last) !== null) return '';
  return last;
}

/** The parts of an if that can run: a body behind a condition that is literally false never does. */
function liveBodies(w: Walk, cmd: Compound): Script[] {
  if (cmd.k !== 'if') return cmd.bodies;
  return cmd.bodies.filter((_, i) => {
    const test = i % 2 === 1 ? (cmd.bodies[i - 1] as Script) : null;
    return test === null || test.items.length !== 1 || fixedResult(w, (test.items[0] as ListItem).pipeline) !== 'false';
  });
}

function walkScript(w: Walk, script: Script, stdin: Flow | null, out: string): Flow | null {
  let all: Flow | null = null;
  let answered = false; // "$(which a || which b)": the first one answers
  let skips = ''; // the sign behind which nothing runs: false && x, true || x
  let chained = false; // x && true || y: whether true runs at all depends on x
  for (const item of script.items) {
    if (skips !== '') {
      if (item.sep !== skips) skips = '';
      continue;
    }
    const joins = item.sep === '&&' || item.sep === '||';
    if (joins && !chained) {
      const fixed = fixedResult(w, item.pipeline);
      if (fixed !== '' && (fixed === 'false') === (item.sep === '&&')) skips = item.sep;
    }
    chained = joins;
    let flow = walkPipeline(w, item.pipeline, stdin, out);
    if (answered) flow = null;
    answered = (item.sep === '||' && (answered || (all !== null && all.text !== null) || (flow !== null && flow.text !== null))) || (answered && item.sep === '');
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
    if (cmd.name.startsWith('((')) items.push(mkArg('')); // for ((i=0; i<3; i++)): no list
    else if (all !== null) items.push(all);
    else {
      const any = mkArg('$' + cmd.name);
      any.dyn = true;
      items.push(any);
    }
  }
  let flow: Flow | null = null;
  for (const it of items) {
    if (cmd.name !== '' && !cmd.name.startsWith('((')) w.vars[cmd.name] = it;
    flow = mergeFlow(flow, walkScript(w, body, stdin, out));
  }
  return flow;
}

const ENDLESS = ['true', ':', '1', '[ 1 ]', '[[ 1 ]]', '[ true ]', '[[ true ]]', 'test 1', '$true', '1 -eq 1', '[ 1 -eq 1 ]', '[ : ]'];
/** Words that make a loop wait, count or end. */
const PAUSES = [
  'sleep', 'wait', 'break', 'exit', 'return', 'read', 'pause', 'timeout', 'jobs', 'test', '[', '[[', 'start-sleep', 'wait-process', 'wait-job', 'inotifywait', 'tail', 'nc',
];
const PRINTERS = ['echo', 'printf', 'print', ':', 'test', '[', '[[', 'touch', 'rm', 'cp', 'mv', 'cd', 'mkdir'];
const DETACHERS = ['start', 'start-process', 'saps', 'start-job', 'setsid', 'start-threadjob', 'daemonize'];

/** while true, for ((;;)), while ($true), for (;;) */
function isEndless(cond: Script): boolean {
  if (cond.items.length === 0) return true;
  const pipe = (cond.items[0] as { pipeline: Pipeline }).pipeline;
  const cmd = pipe.cmds[0];
  if (cond.items.length !== 1 || pipe.cmds.length !== 1 || cmd === undefined || cmd.k !== 'simple' || cmd.assigns.length > 0) return false;
  return has(ENDLESS, lowerAscii(rawText(cmd).replace(EDGE_BLANK_RE, '')));
}

/** A loop body that starts programs in the background and never waits for one. */
function keepsStarting(body: Script): boolean {
  let starts = false;
  for (const item of body.items) {
    for (const cmd of item.pipeline.cmds) {
      if (cmd.k !== 'simple') return false;
      const word = cmd.words[0];
      const name = word === undefined ? '' : lowerAscii(word.raw);
      if (has(PAUSES, name)) return false;
      if (has(DETACHERS, name)) starts = !cmd.words.some((x) => lowerAscii(x.raw).startsWith('-wai') || lowerAscii(x.raw) === '/wait');
    }
    if (item.sep === '&') starts = true;
  }
  return starts;
}

/** s=$s$s: a variable that doubles on every turn of a loop. */
function keepsGrowing(body: Script): boolean {
  for (const item of body.items) {
    const cmd = item.pipeline.cmds[0];
    if (cmd === undefined || cmd.k !== 'simple' || cmd.words.length > 0) continue;
    for (const a of cmd.assigns) {
      if (a.value !== null && a.value.raw.split('$' + a.name).length + a.value.raw.split('${' + a.name + '}').length > 3) return true;
    }
  }
  return false;
}

function endlessStarts(cmd: Compound): boolean {
  if (cmd.k === 'for') {
    const head = cmd.name.startsWith('((') ? cmd.name.slice(2, cmd.name.length - 2).split(';') : [];
    return head.length === 3 && (head[1] as string).replace(EDGE_BLANK_RE, '') === '' && keepsStarting(cmd.bodies[0] as Script);
  }
  if (cmd.k !== 'loop' || cmd.bodies.length !== 2) return false;
  const a = cmd.bodies[0] as Script;
  const b = cmd.bodies[1] as Script;
  return (isEndless(a) && (keepsStarting(b) || keepsGrowing(b))) || (isEndless(b) && b.items.length > 0 && (keepsStarting(a) || keepsGrowing(a)));
}

function walkCompound(w: Walk, cmd: Compound, stdin: Flow | null, out: string): Flow | null {
  if (cmd.k === 'func') {
    if (cmd.bodies.length === 0) return null;
    // function X ($p) { ... }: the names in brackets are a body of their own, before the block
    let body = cmd.bodies[0] as Script;
    for (const more of cmd.bodies.slice(1)) body = { ok: body.ok && more.ok, items: body.items.concat(more.items) };
    if (isForkBomb(cmd.name, body) || (body.items.length === 1 && isForkBombBody(cmd.name, body))) {
      emit(w, fx('destroy', 'proc.fork_bomb', 'shell', '', 'system', 2, 'H9.fork_bomb', 'starts copies of itself without end, which can freeze this machine'));
      addOnce(w.called, cmd.name);
      return null;
    }
    w.funcs[funcKey(w, cmd.name)] = body;
    return null;
  }
  if (endlessStarts(cmd)) {
    const grows = cmd.bodies.some(keepsGrowing);
    emit(w, fx('destroy', 'proc.fork_bomb', 'shell', '', 'system', 2, 'H9.fork_bomb', grows ? 'fills the memory of this machine without end, which can freeze it' : 'starts programs without end, which can freeze this machine'));
  }
  const wasFeed = w.feed;
  w.feed = stdin;
  const subject: Arg[] = [];
  if (cmd.k === 'case') {
    const word = cmd.items[0];
    if (word !== undefined) {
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
    for (const b of chosenArms(w, cmd, subject)) {
      w.cwd = wasCwd;
      flow = mergeFlow(flow, walkScript(w, b, plan.stdin, plan.out));
    }
  } else {
    const lines = loopLines(cmd, plan.stdin);
    if (lines === null) {
      for (const b of liveBodies(w, cmd)) flow = mergeFlow(flow, walkScript(w, b, plan.stdin, plan.out));
    } else {
      for (const line of lines) {
        const one = mergeFlow(mkFlow(), plan.stdin) as Flow;
        one.text = line;
        for (const b of cmd.bodies) flow = mergeFlow(flow, walkScript(w, b, one, plan.out));
      }
    }
  }
  return finishRedirects(w, plan, flow, 'shell');
}

const PLAIN_ARM_RE = /^[A-Za-z0-9_./:=@+-]+$/;

/** case "$1" in a) ...;; b) ...;; esac: the arms that can run, one of them when the word is known. */
function chosenArms(w: Walk, cmd: Compound, subject: Arg[]): Script[] {
  const word = subject[0];
  if (w.dialect !== 'posix' || word === undefined || subject.length !== 1 || word.dyn || word.glob || word.text === '' || cmd.items.length !== cmd.bodies.length + 1) return cmd.bodies;
  for (let i = 0; i < cmd.bodies.length; i += 1) {
    for (const p of (cmd.items[i + 1] as Word).raw.split('|')) {
      if (p === '*' || p === word.text) return [cmd.bodies[i] as Script];
      // a pattern we do not match ourselves could be the one
      if (!PLAIN_ARM_RE.test(p)) return cmd.bodies;
    }
  }
  return [];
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
  let flow: Flow | null = null;
  // PowerShell: what comes down the pipe is $_ in the process block, once for each item
  const each = w.dialect === 'powershell' && stdin !== null ? itemFlows(stdin) : [stdin];
  for (const one of each) flow = mergeFlow(flow, one === null || w.dialect !== 'powershell' ? walkScript(w, body, one, out) : runBlock(w, body, args, one, out));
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
    if (stdin.made !== '') {
      item.flow = mkFlow();
      item.flow.made = stdin.made;
    }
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

/** read a b: the first line, split into fields. */
function readFields(w: Walk, names: string[], stdin: Flow | null): void {
  const own1 = own(w.env, 'IFS');
  const ifs = own1 === null ? own(w.vars, 'IFS') : own1;
  if (names.length === 1) {
    w.vars[names[0] as string] = pipedItem(stdin, names[0] as string);
    return;
  }
  let line = stdin === null || stdin.text === null || stdin.secret !== '' ? null : (stdin.text.split('\n')[0] as string);
  if (line !== null && ifs !== null) {
    for (const c of ifs.text.split('')) line = line.split(c).join(' ');
  }
  const fields = line === null ? [] : line.split(SPACE_RE).filter((x) => x !== '');
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i] as string;
    if (line !== null) w.vars[name] = mkArg(i === names.length - 1 ? fields.slice(i).join(' ') : i < fields.length ? (fields[i] as string) : '');
    else {
      const item = pipedItem(stdin, name);
      // IFS== read -r key value < .env: the key is only the name of a setting
      if (i === 0 && ifs !== null && ifs.text.indexOf('=') >= 0 && item.flow !== null) item.flow = null;
      w.vars[name] = item;
    }
  }
}

/** mapfile: one member per line. */
function readLines(stdin: Flow | null): Arg {
  if (stdin === null || stdin.text === null) return pipedItem(stdin, 'MAPFILE');
  const all = mkArg(stdin.text.replace(TRAILING_NL_RE, '').split('\n').join(' '));
  all.items = stdin.text.replace(TRAILING_NL_RE, '').split('\n').map((x) => {
    const one = mkArg(x);
    one.quoted = true;
    return one;
  });
  return all;
}

const MAX_LINES = 25;

/** The lines of a known text that "while read x; do ...; done" goes through, or null. */
function loopLines(cmd: Compound, stdin: Flow | null): string[] | null {
  if (cmd.k !== 'loop' || cmd.bodies.length < 2 || stdin === null || stdin.text === null) return null;
  const items = (cmd.bodies[0] as Script).items;
  const last = items.length === 0 ? undefined : (items[items.length - 1] as { pipeline: Pipeline }).pipeline.cmds[0];
  if (last === undefined || last.k !== 'simple' || last.words.length === 0 || (last.words[0] as Word).raw !== 'read') return null;
  const lines = stdin.text.replace(TRAILING_NL_RE, '').split('\n');
  return lines.length < 2 || lines.length > MAX_LINES ? null : lines;
}

function runBlock(w: Walk, block: Script, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  tick(w);
  const old = pushParams(w, args);
  if (stdin !== null) {
    w.vars['_'] = pipedItem(stdin, '_');
    w.vars['PSItem'] = w.vars['_'] as Arg;
    w.vars['input'] = w.vars['_'] as Arg;
  }
  const flow = walkScript(w, block, stdin, out);
  popParams(w, old);
  return flow;
}

/** The table entry of cd only knows a named folder or none. */
function sayDir(w: Walk, say: string): void {
  const e = w.effects[w.effects.length - 1];
  if (e !== undefined && e.kind === 'read' && (e.tool === 'cd' || e.tool === 'pushd')) e.say = say;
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
    sayDir(w, 'changes back to the previous directory');
  } else {
    w.cwd = resolveDir(w, to);
    if (to.dyn && w.cwd === '') sayDir(w, 'changes to a directory chosen at run time');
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
      commandVar(w, head.slice(0, head.length - (plus ? 2 : 1)), value);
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
    const names: string[] = [];
    let i = 0;
    while (i < args.length) {
      const t = (args[i] as Arg).text;
      if (isFlagText(t)) {
        const last = t.charAt(t.length - 1);
        i += t.length > 1 && (name === 'read' ? 'pdntuNi' : 'dnOsuCc').indexOf(last) >= 0 ? 2 : 1;
        continue;
      }
      names.push(t);
      i += 1;
    }
    if (name === 'read') readFields(w, names.length === 0 ? ['REPLY'] : names, stdin);
    else w.vars[names.length === 0 ? 'MAPFILE' : (names[0] as string)] = readLines(stdin);
    return;
  }
  if (name === 'shift') {
    const all = own(w.vars, '@');
    if (all === null || all.items === null || all.items.length === 0) return;
    const by = args.length > 0 && DIGITS_RE.test((args[0] as Arg).text) ? Number((args[0] as Arg).text) : 1;
    // every branch of a case is walked: the last argument stays, so that it is not shifted away twice
    setParams(w.vars, all.items.slice(Math.min(by, all.items.length - 1)));
    return;
  }
  if (name === 'new-object' && args.length > 0 && /tcpclient|sockets[.]socket/.test(lowerAscii(joinShow(args)))) {
    // what the other side sends may be run later: iex $data
    const to = /['"]([^'"]+)['"]/.exec(joinShow(args));
    w.files['&tcp'] = fromHost(to === null ? 'another machine' : (to[1] as string));
    return;
  }
  if (name === 'new-object' && args.length > 1 && SQL_COMMAND_RE.test((args[0] as Arg).text)) {
    const query = (args[1] as Arg).items !== null ? ((args[1] as Arg).items as Arg[])[0] : args[1];
    if (query !== undefined && !query.dyn && query.text.indexOf(' ') > 0) w.api.runSql(w, query.text, [], 'powershell', '');
    return;
  }
  if (name === 'printf' && args.length > 2 && (args[0] as Arg).text === '-v') {
    const text = printfText(args.slice(2));
    const value = mkArg(text === null ? '$()' : text);
    value.dyn = text === null;
    setVar(w, (args[1] as Arg).text, value, false);
    return;
  }
  if (name === 'set-alias' || name === 'new-alias') {
    const pos = args.filter((a) => !isFlagText(a.text));
    if (pos.length > 1 && !(pos[1] as Arg).dyn) w.funcs[funcKey(w, (pos[0] as Arg).text)] = parsePosix((pos[1] as Arg).text + ' "$@"');
    return;
  }
  if (name === 'set-variable' || name === 'new-variable' || name === 'sv' || name === 'nv') {
    const pos = args.filter((a) => !isFlagText(a.text));
    if (pos.length > 1) setVar(w, (pos[0] as Arg).text, pos[1] as Arg, false);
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
    if (first === undefined || args.length < 2 || first.text === '' || first.text === '-') return;
    // trap '...' EXIT runs at the end, with the values the variables have by then
    if (w.depth <= 1 && !w.remote && args.some((a) => EXIT_RE.test(a.text))) w.exits.push(first.text);
    else runText(w, first.text, 'posix', null, out);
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

const EXIT_RE = /^(?:EXIT|0|exit)$/;
/** Run a file by its path: its body when the caller gave it, else say what runs. */
const SHELL_FILE_RE = /[.](?:sh|bash|zsh|ksh|dash|fish|command|csh|tcsh|bats)$/i;

function runScriptPath(w: Walk, a: Arg, args: Arg[], out: string): Flow | null {
  const body = scriptBody(w, a);
  const lang = languageOf(a.text, body);
  const old = pushParams(w, args);
  let noun = own(LANG_NOUNS, lang) === null ? lang : (LANG_NOUNS[lang] as string);
  if (lang === 'shell' && body === null && !SHELL_FILE_RE.test(a.text)) noun = 'program';
  const flow = runFile(w, 'shell', a, args, lang, noun, out);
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
// $which_python, $PYTHON_BIN, $python_cmd
const LANG_VAR_RE = /^(?:[a-z0-9]+_)?(python|node|ruby|perl|php|bash)(?:_(?:bin|cmd|exe|path|bin_path|executable))?$/;

function toolFromVar(text: string): string {
  if (text.charAt(0) !== '$') return '';
  let name = text.slice(1);
  const m = TOOL_VAR_RE.exec(name);
  if (m !== null) name = m[1] as string;
  name = lowerAscii(name);
  if (name === 'cmd') return ''; // $cmd is a command somebody built, hardly ever cmd.exe
  const lang = LANG_VAR_RE.exec(name);
  if (lang !== null) name = lang[1] as string;
  return name !== '' && !has(COMMON_NAMES, name) && lookupTool(name) !== null ? name : '';
}

/** Analyse one command given as expanded words. */
const INIT_SCRIPT_RE = /^\/etc\/(?:rc[.]d\/)?(?:init|rc)[.]d\/([A-Za-z0-9_@.-]+)$/;
const PATH_SKIP = ['-leaf', '-parent', '-resolve', '-noqualifier', '-qualifier', '-isabsolute', '-leafbase', '-extension'];

const PLAIN_VAR_RE = /^[$][{]?[A-Za-z_][A-Za-z0-9_:]*[}]?$/;

/** Join-Path a b and Split-Path a, when the call settles them. '' otherwise. */
function pathCmdlet(name: string, args: Arg[]): string {
  if (name !== 'join-path' && name !== 'split-path') return '';
  const words: string[] = [];
  let leaf = false;
  for (const a of args) {
    const low = lowerAscii(a.text);
    if (low === '-leaf') leaf = true;
    if (a.text.charAt(0) === '-' && !a.quoted) {
      if (has(PATH_SKIP, low) || low.endsWith('path')) continue;
      return '';
    }
    if ((a.dyn && !(name === 'join-path' && words.length === 0 && a.flow === null && PLAIN_VAR_RE.test(a.text))) || a.glob || a.text === '' || a.items !== null) return '';
    words.push(a.text.replace(/^[$](?:env:)?systemdrive/i, 'C:'));
  }
  if (words.length === 0) return '';
  const first = words[0] as string;
  if (name === 'split-path') {
    const cut = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'));
    if (leaf) return first.slice(cut + 1);
    return cut < 0 ? '.' : cut === 0 ? first.charAt(0) : first.slice(0, cut);
  }
  const bar = first.indexOf('/') >= 0 ? '/' : '\\';
  let out = first;
  for (const next of words.slice(1)) out = out.replace(/[\\/]+$/, '') + bar + next.replace(/^[\\/]+/, '');
  return out;
}

const PROGRAM_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/opt/bin', '~/bin', '~/.local/bin'];

/** A program run by its bare name that the call put into a folder of PATH before: its path, or ''. */
function madeProgram(w: Walk, name: string): string {
  if (w.dialect !== 'posix' || Object.keys(w.files).length === 0 || name.indexOf('$') >= 0) return '';
  if (!Object.keys(w.files).some((k) => k.endsWith('/' + name))) return '';
  for (const dir of PROGRAM_DIRS) {
    const flow = fileFlow(w, dir + '/' + name);
    if (flow !== null && (flow.net !== '' || flow.text !== null || flow.decoded)) return dir + '/' + name;
  }
  return '';
}

const OUT_FLAGS = ['-o', '-O', '--output', '--out', '--outfile', '--out-file', '--output-file'];

const COMPILE_TOOLS = ['gcc', 'g++', 'clang', 'clang++', 'cc', 'c++', 'tcc', 'ld', 'go', 'rustc', 'swiftc', 'ghc'];

/** foo x -o ~/.ssh/id_rsa: a compiler, or a program nobody knows, writes where its output flag says. */
function writtenByFlag(w: Walk, name: string, args: Arg[]): void {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    const eq = a.text.indexOf('=');
    const flag = eq > 0 ? a.text.slice(0, eq) : a.text;
    if (!has(OUT_FLAGS, flag)) continue;
    const to = eq > 0 ? subArg(a, a.text.slice(eq + 1)) : args[i + 1];
    if (to === undefined || to.text === '') continue;
    const e = writeFile(w, to, name, null, false);
    if (e.level < 2) w.effects.pop();
  }
}

/** PowerShell and cmd do not tell Invoke-Foo from invoke-foo. */
function funcKey(w: Walk, name: string): string {
  return w.dialect === 'posix' ? name : lowerAscii(name);
}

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
  const key = funcKey(w, t);
  const fn = own(w.funcs, key);
  if (fn !== null) {
    if (has(w.calls, key)) {
      if (lookupTool(toolName(t)) === null) return null;
    } else {
      return callFunction(w, key, fn, rest, stdin, out);
    }
  }
  if (w.dialect === 'powershell') {
    const path = pathCmdlet(lowerAscii(t), rest);
    if (path !== '') {
      emit(w, fx('read', 'fs.path', lowerAscii(t), path, '', 0, '', 'puts together a path'));
      return textFlow(path);
    }
  }
  if (w.dialect !== 'posix') {
    const row = windowsRow(w, t);
    if (row !== null) return runWindows(w, lowerAscii(t), row, rest, stdin, out);
    if (w.dialect === 'powershell' && (PS_EXPR_RE.test(t) || PS_VALUE_RE.test(t))) return runExpression(w, t, rest, stdin);
  }
  const base = baseName(t);
  if (t.indexOf('$') >= 0 && (base.indexOf('$') >= 0 || base === t)) {
    const named = toolFromVar(t);
    if (named !== '' && first.flow === null) {
      const again = [mkArg(named)];
      for (const a of rest) again.push(a);
      return dispatch(w, again, stdin, out);
    }
    // iwr URL -OutFile $f; & $f: the name is unknown, what lies there is not
    if (first.dyn && (first.flow === null || (first.flow.net === '' && !first.flow.decoded))) {
      const put = fileFlow(w, t);
      if (put !== null && put.net !== '') first.flow = put;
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
    // /etc/init.d/nginx stop
    const init = rest.length === 1 ? INIT_SCRIPT_RE.exec(t) : null;
    if (init !== null && fileFlow(w, t) === null) return dispatchPosix(w, [mkArg('service'), mkArg(init[1] as string), rest[0] as Arg], stdin, out);
    if (scriptBody(w, first) !== null || fileFlow(w, t) !== null) return runScriptPath(w, first, rest, out);
    if (spec === null || (has(COMMON_NAMES, name) && !has(BIN_DIRS, baseName(dir)))) return runScriptPath(w, first, rest, out);
    return runProgram(w, spec, rest, stdin, out);
  }
  const put = madeProgram(w, t);
  if (put !== '') return runScriptPath(w, mkArg(put), rest, out);
  if (spec !== null && (w.dialect === 'posix' || fileFlow(w, t) === null)) return runProgram(w, spec, rest, stdin, out);
  const dot = name.lastIndexOf('.');
  if (scriptBody(w, first) !== null || (w.dialect !== 'posix' && fileFlow(w, t) !== null) || (dot > 0 && own(SCRIPT_EXT, name.slice(dot + 1)) !== null)) return runScriptPath(w, first, rest, out);
  writtenByFlag(w, name, rest);
  if (cmdletEffect(w, t, rest, stdin)) return null;
  unknownProgram(w, first);
  return null;
}

const ECHO_FLAG_RE = /^-[neE]+$/;

function asWritten(a: Arg): Arg {
  const b = subArg(a, a.text);
  b.dyn = false;
  return b;
}

/** envsubst: $NAME and ${NAME} replaced by what the call has set. */
function fillVariables(w: Walk, text: string): string {
  return text.replace(/[$](?:[{]([A-Za-z_][A-Za-z0-9_]*)[}]|([A-Za-z_][A-Za-z0-9_]*))/g, (all: string, a: string | undefined, b: string | undefined) => {
    const v = readVar(w, a !== undefined ? a : (b as string));
    return v === null || v.dyn ? all : v.text;
  });
}

/** set, export -p and declare -x without a name print every variable. */
function dumpsVariables(tool: string, words: Arg[]): boolean {
  if (tool === 'set') return words.length === 0;
  if (tool !== 'export' && tool !== 'declare' && tool !== 'typeset') return false;
  return words.every((a) => a.text === '-p' || a.text === '-x' || a.text === '-px' || a.text === '-xp');
}

/** What a small path helper prints, when the call itself settles it. */
// python3 -c 'import os; print(os.path.expanduser("~/x"))', node -p 'require("os").homedir()'
const HOME_PRINT_RE = /^[ \t]*(?:(?:import|from)[ ][^;\n]*[;\n][ \t]*)?(?:print|console[.]log|puts)?[ (]*(?:os[.]path[.]expanduser\(['"](~[^'"]*)['"]\)|(?:pathlib[.])?Path[.]home\(\)|require\(['"](?:node:)?os['"]\)[.]homedir\(\)|os[.]homedir\(\)|Dir[.]home)[ );]*$/;

function settledText(w: Walk, tool: string, words: Arg[]): string | null {
  const pos = words.filter((a) => !isFlagText(a.text));
  const first = pos[0];
  if (tool === 'jq') {
    const lit = words.some((a) => NULL_INPUT_RE.test(a.text)) && first !== undefined ? jqLiteral(first.text) : null;
    return lit;
  }
  if (tool === 'python' || tool === 'node' || tool === 'ruby' || tool === 'perl' || tool === 'php') {
    const at = words.findIndex((a) => a.text === '-c' || a.text === '-e' || a.text === '-r' || a.text === '-p');
    if (at < 0 || at + 1 >= words.length) return null;
    const code = (words[at + 1] as Arg).text;
    const home = HOME_PRINT_RE.exec(code);
    if (home !== null) return home[1] !== undefined ? home[1] : '~';
    return printedLiterals(code);
  }
  if (tool === 'npm' && first !== undefined && pos.length === 1 && words.length === 1 && (first.text === 'root' || first.text === 'prefix')) return first.text === 'root' ? './node_modules' : '.';
  if (tool === ':' || tool === 'true') return '';
  if (tool === 'pwd') return w.cwd === '' ? null : w.cwd;
  if (first === undefined || pos.length !== 1 || first.dyn || first.text === '') {
    if (tool !== 'basename' || pos.length !== 2 || first === undefined || first.dyn) return null;
  }
  if (tool === 'dirname') {
    const text = first.text.replace(/\/+$/, '');
    const cut = text.lastIndexOf('/');
    return cut < 0 ? '.' : cut === 0 ? '/' : text.slice(0, cut);
  }
  if (tool === 'basename') {
    const name = baseName(first.text.replace(/\/+$/, ''));
    const suffix = pos.length === 2 ? (pos[1] as Arg).text : '';
    return suffix !== '' && name.endsWith(suffix) ? name.slice(0, name.length - suffix.length) : name;
  }
  if (tool === 'realpath' || tool === 'cygpath') return first.text;
  if (tool === 'readlink' && words.length > pos.length) return first.text;
  if (tool === 'which' || tool === 'get-command') return first.text;
  return null;
}

function runProgram(w: Walk, spec: ToolSpec, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  const words: Arg[] = [];
  for (const a of args) {
    if (a.items === null) words.push(a);
    else for (const one of a.items) words.push(one);
  }
  if (spec.tool === 'git' && gitAlias(w, words, stdin, out)) return null;
  if (spec.tool === 'printf' && words.length > 1 && (words[0] as Arg).text === '--') words.shift();
  if (w.dialect === 'posix' && out !== 'null' && dumpsVariables(spec.tool, words)) {
    // export -p and declare -p print what env prints
    const env = lookupTool('env');
    if (env !== null) return runTool(w, env, [], stdin, out);
  }
  const before = w.effects.length;
  const flow = runTool(w, spec, words, stdin, out);
  placeEnv(w, before, flow);
  if (has(COMPILE_TOOLS, spec.tool)) writtenByFlag(w, spec.tool, words);
  builtin(w, spec.tool, words, stdin, out);
  carriedCommands(w, spec, words, stdin);
  const settled = out === 'capture' || out === 'pipe' || out === 'file' ? settledText(w, spec.tool, words) : null;
  if (settled !== null) return textFlow(settled);
  if (out !== 'tty' && flow !== null && flow.text === null && flow.secret === '' && (spec.tool === 'printf' || spec.tool === 'echo')) {
    // printf 'AUTH %s FLUSHALL' "$PASS": the fixed part of the text is known, the rest stays a variable
    const fixed = words.map(asWritten);
    flow.text = spec.tool === 'printf' ? printfText(fixed) : fixed.filter((a) => !ECHO_FLAG_RE.test(a.text)).map((a) => a.text).join(' ') + '\n';
  }
  if (spec.tool === 'envsubst' && stdin !== null && stdin.text !== null) return textFlow(fillVariables(w, stdin.text));
  if (out === 'pipe' || out === 'capture') {
    const files = listedFiles(spec, words, stdin, flow);
    if (files !== null) return files;
  }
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
  // robocopy a b /MIR: a program with slash flags takes them in PowerShell too
  const powershell = w.dialect === 'powershell' && !(args.some((a) => SLASH_FLAG_RE.test(a.text)) && Object.keys(row.params).some((k) => k.charAt(0) === '/'));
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
    if (has(takes, to) && value !== null) {
      // -Include *.docx,*.xlsx is one word of the flag
      const one = value.items === null ? value : subArg(value, value.text);
      one.items = null;
      flags.push(one);
    }
  }
  if ((name === 'del' || name === 'erase') && args.some((a) => /^[/]s$/i.test(a.text))) {
    // del /s *.sql looks for the pattern in every folder below
    for (let i = 0; i < targets.length; i += 1) {
      const a = targets[i] as Arg;
      if (!a.glob || a.text.indexOf('**') >= 0) continue;
      const cut = a.text.split('\\').join('/').lastIndexOf('/') + 1;
      targets[i] = subArg(a, a.text.slice(0, cut) + '**/' + a.text.slice(cut));
    }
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

const NULL_INPUT_RE = /^(?:-[A-Za-z]*n[A-Za-z]*|--null-input)$/;
const SQL_COMMAND_RE = /(?:Sql|Npgsql|MySql|Odbc|OleDb|SQLite|Sqlite|Oracle|Db)Command$/;
const METHOD_RE = /::|[.][A-Za-z_][A-Za-z0-9_]*\(/;
const PS_VALUE_RE = /^[$("'0-9@[][^\n]*[ \t]-[ci]?(?:split|join|replace|f|match|notmatch|eq|ne|gt|lt|ge|le|like|notlike|contains|notcontains|in|notin|is|isnot|as|and|or|band|bor)(?:[ \t]|$)|^[$(0-9][^ \t]*[.][.][$(0-9-]/;
const LIST_WORD_RE = /^@\(/;
const RUN_TOOLS = ['exec', 'time', 'wsl'];

/** Where-Object that only leaves something out: what passes is still the whole list. */
function keepsList(block: Script): boolean {
  let text = '';
  for (const item of block.items) {
    for (const cmd of item.pipeline.cmds) {
      if (cmd.k === 'simple') text += ' ' + lowerAscii(rawText(cmd));
    }
  }
  return LEAVES_OUT_RE.test(text) && !PICKS_RE.test(text);
}

const FILTER_CMDLETS = ['where-object', 'where', '?'];
const EACH_CMDLETS = ['foreach-object', 'foreach', '%'];
const NAMING_CMDLETS = ['set-alias', 'new-alias', 'sal', 'nal', 'set-variable', 'new-variable', 'sv', 'nv'];
const CMDLETS = specTable('programs') as unknown as { cmdlets: Record<string, unknown> };

/** Program and arguments of Start-Process: the arguments often come as one string. */
function startWords(args: Arg[]): Arg[] {
  const words: Arg[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    if (i > 0 && !a.dyn && SPACE_RE.test(a.text)) {
      for (const piece of a.text.split(SPACE_RE)) {
        if (piece !== '') words.push(mkArg(piece));
      }
    } else words.push(a);
  }
  return words;
}

/** New-Item -Path C:\\ -Name logs makes C:\\logs. */
function joinedName(args: Arg[]): Arg[] {
  const out: Arg[] = [];
  let folder: Arg | null = null;
  let name: Arg | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    const low = lowerAscii(a.text);
    const next = args[i + 1];
    const param = !a.quoted && PS_PARAM_RE.test(low);
    if (param && next !== undefined && ('-path'.startsWith(low) || '-name'.startsWith(low)) && low.length > 2) {
      if (low.charAt(1) === 'p') folder = next;
      else name = next;
      i += 1;
    } else if (!param && folder === null && (i === 0 || !PS_PARAM_RE.test((args[i - 1] as Arg).text))) folder = a;
    else out.push(a);
  }
  if (name === null || name.items !== null || (folder !== null && folder.items !== null)) return args;
  if (folder === null) return [name].concat(out);
  const whole = subArg(folder, folder.text.replace(/[\\/]+$/, '') + (folder.text.indexOf('/') >= 0 ? '/' : '\\') + name.text);
  whole.show = folder.show.replace(/[\\/]+$/, '') + (folder.text.indexOf('/') >= 0 ? '/' : '\\') + name.show;
  whole.dyn = folder.dyn || name.dyn;
  return [whole].concat(out);
}

/** Value of a cmdlet parameter by any prefix of its name, or null. */
function paramValue(args: Arg[], name: string): Arg | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as Arg;
    if (a.quoted || !PS_PARAM_RE.test(a.text)) continue;
    const colon = a.text.indexOf(':');
    const word = lowerAscii(colon > 0 ? a.text.slice(0, colon) : a.text);
    if (word.length < 3 || !name.startsWith(word)) continue;
    if (colon > 0) return subArg(a, a.text.slice(colon + 1));
    return i + 1 < args.length ? (args[i + 1] as Arg) : null;
  }
  return null;
}

/** New-Item on a file system path: a folder, a link or a file. False for the registry and other drives. */
function newItem(w: Walk, args: Arg[], stdin: Flow | null): boolean {
  const path = paramValue(args, '-path') !== null ? paramValue(args, '-path') : args.length > 0 && !PS_PARAM_RE.test((args[0] as Arg).text) ? (args[0] as Arg) : null;
  if (path === null || path.items !== null || path.block !== null || /^[a-z]{2,}:/i.test(path.text) || args.some((a) => /^-(?:wh?|whati?f?)$/i.test(a.text))) return false;
  const typed = paramValue(args, '-itemtype') !== null ? paramValue(args, '-itemtype') : paramValue(args, '-type');
  const type = typed === null ? 'file' : lowerAscii(typed.text);
  const value = paramValue(args, '-value');
  if (type === 'directory' || type === 'container') {
    dispatchPosix(w, [mkArg('mkdir'), mkArg('-p'), path], null, 'tty');
    return true;
  }
  const target = paramValue(args, '-target') !== null ? paramValue(args, '-target') : value;
  if ((type === 'symboliclink' || type === 'junction' || type === 'hardlink') && target !== null) {
    const line = [mkArg('ln')];
    if (type !== 'hardlink') line.push(mkArg('-s'));
    dispatchPosix(w, line.concat([target, path]), null, 'tty');
    return true;
  }
  if (type !== 'file' && type !== 'leaf') return false;
  const forced = args.some((a) => /^-fo(?:r(?:ce?)?)?$/i.test(a.text));
  let flow = value !== null ? value.flow : stdin !== null && stdin.list === '' ? stdin : null;
  if (value !== null && flow === null && !value.dyn) flow = textFlow(value.text);
  if (value === null && flow === null && forced && path.glob) flow = textFlow(''); // -Force empties a file that is there
  const e = writeFile(w, path, 'new-item', flow, false);
  if (e.level === 0) e.say = e.say.replace('writes to ', 'creates ');
  return true;
}

/** One flow for each of the items a cmdlet hands on, when the call names them. */
function itemFlows(stdin: Flow | null): (Flow | null)[] {
  if (stdin === null || stdin.text === null) return [stdin];
  const lines = stdin.text.split('\n').filter((x) => x !== '');
  if (lines.length < 2 || lines.length > 25) return [stdin];
  return lines.map((line) => {
    const f = mergeFlow(mkFlow(), stdin) as Flow;
    f.text = line;
    return f;
  });
}

/** Compress-Archive -Path src -DestinationPath out.zip, in the order zip wants: the archive first. */
function zipWords(args: Arg[]): Arg[] {
  const flag = args.findIndex((a) => a.text === '-O');
  const files = args.filter((a, i) => !isFlagText(a.text) && (flag < 0 || i !== flag + 1));
  const to = flag < 0 ? files.pop() : args[flag + 1];
  return to === undefined || files.length === 0 ? args : [mkArg('-r'), to].concat(files);
}

function runWindows(w: Walk, name: string, row: WinRow, args: Arg[], stdin: Flow | null, out: string): Flow | null {
  if (row.tool === 'powershell' || row.tool === 'pwsh' || row.tool === 'cmd') {
    // a shell reads its own arguments: "-w hidden -c ..." keeps its order
    const same = [mkArg(row.tool)];
    for (const a of args) same.push(a);
    return dispatchPosix(w, same, stdin, out);
  }
  if (name === 'new-item' || name === 'ni') {
    args = joinedName(args);
    if (newItem(w, args, stdin)) return null;
  }
  if (has(NAMING_CMDLETS, name)) {
    builtin(w, name === 'sal' || name === 'nal' ? 'set-alias' : name, args, stdin, out);
  }
  const m = windowsArgs(w, name, row, args);
  if (m.preview) {
    emit(w, fx('read', 'shell.preview', row.tool, '', '', 0, '', 'previews ' + name + ' without changing anything'));
    return null;
  }
  let flow: Flow | null = null;
  if (m.blocks.length > 0) {
    let input = stdin;
    if (input === null && m.data !== null) input = m.data.flow === null ? mkFlow() : m.data.flow;
    const each = has(EACH_CMDLETS, name) ? itemFlows(input) : [input];
    for (const b of m.blocks) {
      for (const one of each) flow = mergeFlow(flow, runBlock(w, b, m.args, one, out));
    }
    if (has(FILTER_CMDLETS, name)) {
      if (stdin === null || stdin.list === '' || keepsList(m.blocks[0] as Script)) return stdin;
      return passFlow(stdin);
    }
    return flow;
  }
  if (row.tool === 'foreach-object') return stdin;
  if (has(FILTER_CMDLETS, name)) {
    // Where-Object Name -ne 'keep'
    const test = ' ' + lowerAscii(joinShow(args)) + ' ';
    emit(w, fx('read', 'shell.test', name, '', '', 0, '', 'checks a condition'));
    return stdin === null || stdin.list === '' || (LEAVES_OUT_RE.test(test) && !PICKS_RE.test(test)) ? stdin : passFlow(stdin);
  }
  if (row.tool === 'true' && own(CMDLETS.cmdlets, name) !== null && describeUnknown(w, name, args, stdin)) return null;
  if (name === 'import-module' || name === 'ipmo') {
    const file = args.find((a) => !isFlagText(a.text));
    if (file !== undefined && fileFlow(w, file.text) !== null) return dispatch(w, [mkArg('.'), file], stdin, out);
  }
  if (name === 'set-localuser' && m.args.length < 3) {
    emit(w, fx('change', 'account.edit', 'powershell', joinShow(m.args.slice(1)), '', 1, 'G.user_change', 'changes the settings of a user account'));
    return null;
  }
  if (name === 'new-scheduledtaskaction') {
    // nothing runs yet: only what would be wrong with it counts
    const mark = w.effects.length;
    if (m.args.length > 0) dispatch(w, startWords(m.args), stdin, 'null');
    w.effects = w.effects.filter((e, i) => i < mark || e.level > 0);
    if (w.effects.length === mark) emit(w, fx('read', 'task.action', 'powershell', '', '', 0, '', 'describes what a scheduled task would run'));
    return null;
  }
  if (name === 'compress-archive') m.args = zipWords(m.args);
  const drive = driveCommand(row.tool, m.args);
  if (drive !== null) return dispatchPosix(w, drive, stdin, out);
  if (row.tool === 'exec') {
    // Start-Process and Invoke-Command: program, then its arguments, often as one string
    return m.args.length === 0 ? null : dispatch(w, startWords(m.args), stdin, out);
  }
  if (row.tool === 'curl' && stdin !== null && m.data === null && !m.args.some((a) => a.text === '-d' || a.text === '-T' || a.text === '-F')) {
    // ... | Invoke-RestMethod -Method Post: what comes in is the body
    const at = m.args.findIndex((a) => a.text === '-X');
    if (at >= 0 && at + 1 < m.args.length && lowerAscii((m.args[at + 1] as Arg).text) !== 'get') m.args.push(mkArg('-d'), mkArg('@-'));
  }
  let input = stdin;
  if (m.data !== null) {
    input = m.data.flow === null ? mkFlow() : m.data.flow;
    if (m.data.flow === null && !m.data.dyn) input = textFlow(m.data.text);
  }
  const words = [mkArg(row.tool)];
  for (const a of m.args) words.push(a);
  if (has(RUN_TOOLS, row.tool)) return dispatch(w, words, input, out);
  // Out-File and Set-Content write as tee does, but show nothing
  const quiet = row.tool === 'tee' && !name.startsWith('tee') && !args.some((x) => /^-passthru$/i.test(x.text));
  const flow2 = dispatchPosix(w, words, input, quiet ? 'null' : out);
  if (quiet) return null;
  // Write-Output 'a','b' hands on one item after the other
  if (row.tool === 'echo' && w.dialect === 'powershell' && flow2 !== null && flow2.text !== null && m.args.length > 1 && !anyDyn(m.args)) flow2.text = m.args.map((a) => a.text).join('\n') + '\n';
  return flow2;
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

/** The expression with the values this call gave its variables: $u becomes 'https://host/x'. */
function withValues(w: Walk, text: string): string {
  if (text.indexOf('$') < 0) return text;
  let out = '';
  let quote = '';
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === quote) quote = '';
    else if (quote === '' && (c === '"' || c === "'")) quote = c;
    if (c !== '$' || quote === "'") {
      out += c;
      i += 1;
      continue;
    }
    const m = VAR_HEAD_RE.exec(text.slice(i, i + 80));
    const v = m === null ? null : readVar(w, m[1] as string);
    const value = v === null || v.dyn || v.items !== null || v.block !== null ? null : v.text;
    if (m === null || value === null || value === '' || value.length > 4096 || value.indexOf("'") >= 0 || value.indexOf('"') >= 0) {
      out += c;
      i += 1;
      continue;
    }
    out += quote === '"' ? value : "'" + value + "'";
    i += (m[0] as string).length;
  }
  return out;
}

/** A .NET or method call: the PowerShell reader of code.ts knows the harmful ones. */
const START_PROCESS_RE = /process\]::start\([ \t]*(["'])([^"']+)\1[ \t]*,[ \t]*(["'])([^\n]+?)\3[ \t]*\)/;
const SCRIPT_BLOCK_RE = /^(?:&|[.])?[ \t]*[(]?\[scriptblock\]::create\([ \t]*(?:'([^']*)'|"([^"]*)")[ \t]*\)[)]?[.](?:invoke|invokereturnasis|getnewclosure)/;
const FSO_DELETE_RE = /[.]delete(?:folder|file)\([ \t]*(["'])([^"']+)\1/;
const DROP_BASE_RE = /[.]killdatabase\([ \t]*["']([^"']+)["']|[.]databases\[["']([^"']+)["']\][.]drop\(/;

/** Method calls on .NET and COM objects that do what a command does. */
const INVOKE_RE = /^([$][A-Za-z_][A-Za-z0-9_]*)[.][Ii][Nn][Vv][Oo][Kk][Ee](?:[Rr][Ee][Tt][Uu][Rr][Nn][Aa][Ss][Ii][Ss])?\(([^()\n]*)\)$/;
const RESULT_CALL_RE = /^\([ \t]*(get-[a-z0-9]+)((?:[ \t][^\n()|;]*)?)\)(?:[.][a-z0-9_]+)*[.]([a-z_][a-z0-9_]*)\([^\n]*\)$/;
const PLAIN_METHOD_RE = /^(?:get|to|is|has|add|trim|split|replace|contains|starts|ends|sub|index|last|where|foreach|equals|compare|pad|insert|remove$|normalize|refresh|wait|copyto|clone|match|open|read|select|count|sum|first|item|exists|format|parse|join)/;
/** What a method of a cmdlet's result does, as the cmdlet that does the same. */
const RESULT_ACTS: Record<string, string> = {
  'service.stop': 'Stop-Service', 'service.pause': 'Suspend-Service', 'service.start': 'Start-Service', 'service.delete': 'Remove-Service',
  'process.kill': 'Stop-Process -Force', 'process.closemainwindow': 'Stop-Process', 'process.delete': 'Stop-Process -Force',
  'childitem.delete': 'Remove-Item -Recurse -Force', 'item.delete': 'Remove-Item -Recurse -Force', 'item.moveto': 'Move-Item', 'childitem.moveto': 'Move-Item',
  'content.delete': 'Remove-Item -Force', 'vm.delete': 'Remove-VM', 'vm.stop': 'Stop-VM', 'disk.clear': 'Clear-Disk -RemoveData',
  'wmiobject.reboot': 'Restart-Computer', 'wmiobject.shutdown': 'Stop-Computer', 'wmiobject.win32shutdown': 'Stop-Computer',
  'ciminstance.reboot': 'Restart-Computer', 'ciminstance.shutdown': 'Stop-Computer', 'ciminstance.win32shutdown': 'Stop-Computer',
};

const ITEM_CALL_RE = /^\$[^\n ()]*[.]([a-z0-9_]+)\([^()\n]*\);?$/;
const SOURCE_CMD_RE = /^[ \t]*[Gg][Ee][Tt]-([A-Za-z0-9]+)((?:[ \t][^\n|;()]*)?)$/;
const SET_ENV_RE = /\[(?:[Ss][Yy][Ss][Tt][Ee][Mm][.])?[Ee][Nn][Vv][Ii][Rr][Oo][Nn][Mm][Ee][Nn][Tt]\]::[Ss][Ee][Tt][Ee][Nn][Vv][Ii][Rr][Oo][Nn][Mm][Ee][Nn][Tt][Vv][Aa][Rr][Ii][Aa][Bb][Ll][Ee]\([ \t]*['"]([^'"]+)['"][ \t]*,[ \t]*(?:['"]([^'"]*)['"]|[^,\n]+?)[ \t]*(?:,[ \t]*(?:['"]|[^\n]*::)([Uu][Ss][Ee][Rr]|[Mm][Aa][Cc][Hh][Ii][Nn][Ee])['"]?[ \t]*)?\)/;
const FILE_CALL_RE = /\[(?:system[.])?io[.](?:file|directory)\]::(delete|writealltext|writealllines|writeallbytes|create)\(/;
const EMPTY_TEXT_RE = /,[ \t]*(?:''|""|\$null|\[string\]::empty|@\(\))[ \t]*\)$/;
const LIST_FILES_RE = /\[(?:system[.])?io[.]directory\]::(?:enumerate|get)(?:files|directories|filesystementries)\(([^()\n]+)\)/;

function unknownMethod(w: Walk, method: string, cmdlet: string): void {
  w.understood = false;
  emit(w, fx('exec', 'powershell.method', 'powershell', method, '', 1, 'N.not_understood', 'calls the method ' + showTarget(method) + ' on what ' + cmdlet + ' returns, which DashClaw does not know'));
}

const SAVE_CALL_RE = /[.][Dd]ownload[Ff]ile(?:[Tt]ask[Aa]sync|[Aa]sync)?\([ ]*("[^"\n]*"|'[^'\n]*'|[$][A-Za-z_:0-9]+)[ ]*,[ ]*([$][A-Za-z_:0-9]+)[ ]*\)$/;

function netCall(w: Walk, text: string, args: Arg[]): boolean {
  const lower = lowerAscii(text);
  const start = START_PROCESS_RE.exec(lower);
  if (start !== null) {
    const at = start.index + 'process]::start('.length;
    const words = text.slice(at, start.index + start[0].length - 1);
    const cut = words.indexOf(',');
    const strip = (x: string): string => x.replace(/^[ \t]*["']|["'][ \t]*$/g, '');
    runText(w, strip(words.slice(0, cut)) + ' ' + strip(words.slice(cut + 1)), 'powershell', null, 'tty');
    return true;
  }
  const block = SCRIPT_BLOCK_RE.exec(lower);
  if (block !== null) {
    const q = block[1] !== undefined ? "'" : '"';
    const from = text.indexOf(q) + 1;
    runText(w, text.slice(from, text.indexOf(q, from)), 'powershell', null, 'tty');
    return true;
  }
  const invoked = INVOKE_RE.exec(text);
  if (invoked !== null) {
    // $block.Invoke('a'): & $block 'a'
    runText(w, '& ' + (invoked[1] as string) + ' ' + (invoked[2] as string), 'powershell', null, 'tty');
    return true;
  }
  const saved = SAVE_CALL_RE.exec(text);
  if (saved !== null) {
    // $wc.DownloadFile($url, $f) is Invoke-WebRequest $url -OutFile $f
    runText(w, 'Invoke-WebRequest ' + (saved[1] as string) + ' -OutFile ' + (saved[2] as string), 'powershell', null, 'tty');
    return true;
  }
  const gone = FSO_DELETE_RE.exec(lower);
  if (gone !== null) {
    const at = gone.index + gone[0].length - 1 - (gone[2] as string).length;
    runText(w, 'Remove-Item -Recurse -Force "' + text.slice(at, at + (gone[2] as string).length) + '"', 'powershell', null, 'tty');
    return true;
  }
  const base = DROP_BASE_RE.exec(lower);
  if (base !== null) {
    w.api.runSql(w, 'DROP DATABASE ' + (base[1] !== undefined ? base[1] : base[2]), [], 'powershell', '');
    return true;
  }
  const call = RESULT_CALL_RE.exec(lower);
  if (call !== null) {
    const noun = (call[1] as string).slice(4);
    const act = call[3] as string;
    const to = act === 'delete' && (call[2] as string).indexOf('shadowcopy') >= 0 ? 'vssadmin delete shadows /all /quiet' : own(RESULT_ACTS, noun + '.' + act);
    const from = text.indexOf('-') + noun.length + 1;
    const words = text.slice(from, from + (call[2] as string).length);
    if (to !== null) {
      // (Get-Service x).Stop() is Stop-Service x
      runText(w, to + (to.endsWith('-Computer') || to.endsWith('/quiet') ? '' : words), 'powershell', null, 'tty');
      return true;
    }
    if (!PLAIN_METHOD_RE.test(act) && act !== 'delete' && act !== 'kill') {
      unknownMethod(w, act, call[1] as string);
      return true;
    }
  }
  const env = SET_ENV_RE.exec(text);
  if (env !== null) {
    const value = mkArg(env[2] !== undefined ? env[2] : '$()');
    value.dyn = env[2] === undefined;
    // for the user or the machine it stays set, which is what setx does
    if (env[3] !== undefined) dispatch(w, [mkArg('setx'), mkArg(env[1] as string), value], null, 'tty');
    else {
      setVar(w, env[1] as string, value, false);
      commandVar(w, env[1] as string, value);
      emit(w, fx('exec', 'shell.set', 'powershell', '', '', 0, '', 'sets an environment variable for this session'));
    }
    return true;
  }
  const io = FILE_CALL_RE.exec(lower);
  if (io !== null) {
    // [IO.File]::WriteAllText($_.FullName, '') for every file of a list
    for (const a of args) {
      const list = a.flow !== null && a.flow.list !== '' ? a.flow.list : a.glob ? a.text : '';
      if (list === '') continue;
      if (io[1] === 'delete') runArgs(w, [mkArg('Remove-Item'), mkArg('-Force'), globArg(list)], null, 'tty');
      else writeFile(w, globArg(list), 'powershell', EMPTY_TEXT_RE.test(lower) ? textFlow('') : null, false);
      return true;
    }
  }
  const act = ITEM_CALL_RE.exec(lower);
  if (act !== null) {
    // Get-Service x | % { $_.Stop() }
    for (const a of args) {
      const from = a.flow === null ? null : SOURCE_CMD_RE.exec(a.flow.made);
      if (from === null) continue;
      const noun = lowerAscii(from[1] as string);
      const to = act[1] === 'delete' && lowerAscii(from[2] as string).indexOf('shadowcopy') >= 0 ? 'vssadmin delete shadows /all /quiet' : own(RESULT_ACTS, noun + '.' + (act[1] as string));
      if (to === null || (noun.endsWith('item') && a.glob)) continue;
      runText(w, to + (to.endsWith('-Computer') || to.endsWith('/quiet') ? '' : (from[2] as string)), 'powershell', null, 'tty');
      return true;
    }
  }
  // (Get-ChildItem x -Recurse).Delete() and $_.Kill()
  const deletes = lower.endsWith('.delete()') || lower.endsWith('.delete($true)');
  if (!deletes && !lower.endsWith('.kill()')) return false;
  for (const a of args) {
    const list = a.flow !== null && a.flow.list !== '' ? a.flow.list : a.glob ? a.text : '';
    if (list === '') continue;
    if (deletes) runArgs(w, [mkArg('Remove-Item'), mkArg('-Recurse'), mkArg('-Force'), globArg(list)], null, 'tty');
    else runArgs(w, [mkArg('Stop-Process'), mkArg('-Force')], listFlow(list), 'tty');
    return true;
  }
  if (call !== null) {
    unknownMethod(w, call[3] as string, call[1] as string);
    return true;
  }
  return false;
}

function globArg(text: string): Arg {
  const a = mkArg(text);
  a.glob = true;
  return a;
}

function runExpression(w: Walk, written: string, args: Arg[], stdin: Flow | null): Flow | null {
  let text = withValues(w, written);
  const com = COM_OPEN_RE.exec(text);
  if (com !== null) {
    // $h.Open('GET', 'https://host/x'): what $h answers from now on comes from that host
    const held = own(w.vars, com[1] as string);
    const next = held === null ? mkArg('$' + (com[1] as string)) : subArg(held, held.text);
    next.dyn = true;
    next.flow = fromHost(com[2] as string);
    w.vars[com[1] as string] = next;
  }
  const load = COM_LOAD_RE.exec(text);
  if (load !== null && com === null) {
    // $xml.Load('https://host/x.xml')
    const from = mkArg('$' + (load[1] as string));
    from.dyn = true;
    from.flow = fromHost(load[2] as string);
    w.vars[load[1] as string] = from;
  }
  // a WebClient or HttpClient kept in a variable
  text = text.replace(WEB_CALL_RE, '(New-Object Net.WebClient).');
  const direct = netCall(w, text, args);
  if (direct) return null;
  const lists = LIST_FILES_RE.exec(lowerAscii(text));
  if (lists !== null) {
    // [IO.Directory]::EnumerateFiles($HOME, '*.docx', 'AllDirectories')
    const from = text.indexOf('(', lists.index) + 1;
    const words = text.slice(from, from + (lists[1] as string).length).split(',').map((x) => x.replace(/^[ \t]*["']?|["']?[ \t]*$/g, ''));
    const all = lowerAscii(text).indexOf('alldirectories') > 0;
    emit(w, fx('read', 'fs.list', 'powershell', words[0] as string, '', 0, '', 'lists files in ' + showTarget(words[0] as string)));
    return listFlow((words[0] as string) + '/' + (all ? '**/' : '') + (words.length > 1 && !/^(?:alldirectories|topdirectoryonly|\[)/i.test(words[1] as string) ? (words[1] as string) : '*'));
  }
  let carried: Flow | null = null;
  for (const a of args) carried = mergeFlow(carried, a.flow);
  if (carried !== null && carried.secret === '' && carried.net === '' && !carried.decoded) carried = null;
  const mark = w.effects.length;
  const flow = codeEffects(w, analyzeCode('powershell', text), text, 'powershell', carried, 'capture');
  if (w.effects.length === mark && flow === null) emit(w, fx('exec', 'powershell.expression', 'powershell', '', '', 0, '', 'evaluates a PowerShell expression'));
  const lower = lowerAscii(text);
  const b64 = lower.indexOf('frombase64string(');
  if (b64 >= 0) {
    // [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('...'))
    const m = QUOTED_RE.exec(text.slice(b64));
    const raw = m === null || lower.indexOf('gzip') >= 0 || lower.indexOf('deflate') >= 0 ? null : decodeBase64raw(m[1] as string);
    const f = mergeFlow(mkFlow(), flow === null ? carried : flow) as Flow;
    f.decoded = true;
    f.text = raw === null ? null : lower.indexOf('unicode') >= 0 ? utf16le(raw) : raw;
    return f;
  }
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

// a batch file that pipes itself into itself
const CMD_BOMB_RE = /%~?f?0["]?[ ]*[|][ ]*["]?%~?f?0/;

function runText(w: Walk, text: string, dialect: Dialect, stdin: Flow | null, out: string): Flow | null {
  if (w.depth >= MAX_NESTING) {
    unreadable(w, 'nests commands too deeply to be read');
    return null;
  }
  if (dialect === 'cmd' && CMD_BOMB_RE.test(text)) {
    emit(w, fx('exec', 'shell.fork_bomb', 'cmd', '', '', 2, 'H9.fork_bomb', 'starts copies of itself without end until the machine stops responding'));
    return null;
  }
  // cmd //c "rd //s //q x" typed in a Unix shell on Windows
  if (dialect === 'cmd' && w.dialect === 'posix' && text.indexOf('//') >= 0) text = text.replace(/(^|[ &|(])\/\/(?=[A-Za-z](?:[ :]|$))/g, '$1/');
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
    feed: null, carried: null, calls: [], called: [], mounts: [], trees: [], links: [], placed: {}, exits: [], piped: [], steps: 0, api: API,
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
  for (const code of w.exits) runText(w, code, 'posix', null, 'tty');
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
