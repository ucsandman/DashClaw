/**
 * Commands that a program carries for somebody else to run: a recipe in a Makefile, a script in
 * package.json, system() in awk, an editor's ":!", keys typed into a terminal, NODE_OPTIONS.
 *
 * The table entry of the program has already said what the program is. This adds what the text it
 * carries would do, and stays silent when that text is harmless or cannot be read.
 * port: hooks/dashclaw_engine/handlers/scripts.py
 */
import type { ToolSpec } from '../types';
import { baseName, has, lowerAscii, mkArg, optHas, optValue, optValues, own, popParams, pushParams, splitArgs, subArg, textFlow } from '../util';
import type { Arg, Flow, Opt, Walk } from '../util';
import { fileFlow, fileKey, joinPath, putFile, remoteCode, runBody, scriptBody } from './common';
import { textWrites } from './text';

const MAX_RECIPES = 40;
const LINES_RE = /\r?\n/;
const EDGE_RE = /^[ \t]+|[ \t;]+$/g;
const MAKE_VAR_RE = /^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*(?:::?|[?+!])?=[ \t]*([^\n]*)$/;
const MAKE_RULE_RE = /^([^\t#=:][^=:#]*):(?!=)([^\n]*)$/;
const JUST_RULE_RE = /^@?([A-Za-z_][A-Za-z0-9_-]*)([^:=\n]*):(?!=)([^\n]*)$/;
const SCRIPT_KEY_RE = /^scripts[.]([^=]+)=([^\n]*(?:\n[^\n]*)*)$/;

/**
 * Run a text that is a command only if somebody runs it. Its harmless and unreadable parts are
 * dropped again: they say nothing about the command the caller really wrote.
 */
function carry(w: Walk, text: string, dialect: 'posix' | 'cmd' | 'powershell' = 'posix'): void {
  const line = text.replace(EDGE_RE, '');
  if (line === '') return;
  const mark = w.effects.length;
  const understood = w.understood;
  const vars = w.vars;
  const cwd = w.cwd;
  w.api.runText(w, line, dialect, null, 'tty');
  w.vars = vars;
  w.cwd = cwd;
  keepNotable(w, mark, understood);
}

function keepNotable(w: Walk, mark: number, understood: boolean): void {
  const kept = w.effects.slice(mark).filter((e) => e.level > 0 && !e.rule.startsWith('N.'));
  w.effects.splice(mark, w.effects.length - mark, ...kept);
  w.understood = understood;
}

/* ------------------------------------------------------------------ */
/* make and just                                                        */
/* ------------------------------------------------------------------ */

interface Recipe {
  needs: string[];
  lines: string[];
}

interface Recipes {
  order: string[];
  rules: Record<string, Recipe>;
  vars: Record<string, string>;
  loose: string[];
}

function parseRecipes(body: string, just: boolean): Recipes {
  const out: Recipes = { order: [], rules: {}, vars: {}, loose: [] };
  let open: string[] = [];
  for (const line of body.split('\\\n').join(' ').split(LINES_RE)) {
    const indented = line.charAt(0) === '\t' || (just && line.charAt(0) === ' ');
    if (indented) {
      for (const name of open) (out.rules[name] as Recipe).lines.push(line);
      continue;
    }
    const set = just ? null : MAKE_VAR_RE.exec(line);
    if (set !== null) {
      out.vars[set[1] as string] = set[2] as string;
      if ((set[2] as string).indexOf('$(shell ') >= 0) out.loose.push(set[2] as string);
      open = [];
      continue;
    }
    const rule = (just ? JUST_RULE_RE : MAKE_RULE_RE).exec(line);
    if (rule === null) {
      if (line.replace(EDGE_RE, '') !== '') open = [];
      continue;
    }
    const tail = (just ? rule[3] : rule[2]) as string;
    const semi = tail.indexOf(';');
    const needs = (semi < 0 ? tail : tail.slice(0, semi)).split(/[ \t]+/).filter((x) => x !== '' && x !== '&&');
    open = [];
    for (const name of (rule[1] as string).split(/[ \t]+/)) {
      if (name === '') continue;
      const old = own(out.rules, name);
      const one: Recipe = old === null ? { needs: [], lines: [] } : old;
      for (const n of needs) one.needs.push(n);
      if (semi >= 0) one.lines.push(tail.slice(semi + 1));
      out.rules[name] = one;
      if (old === null) out.order.push(name);
      open.push(name);
    }
  }
  return out;
}

/** "$(HOME)/x" and "$$HOME/x" of a recipe, the way the shell gets them. */
function recipeText(line: string, vars: Record<string, string>, just: boolean): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const c = line.charAt(i);
    const d = line.charAt(i + 1);
    if (just && c === '{' && d === '{') {
      const end = line.indexOf('}}', i);
      if (end < 0) return out + line.slice(i);
      out += '"$' + line.slice(i + 2, end).replace(/[^A-Za-z0-9_]/g, '') + '"';
      i = end + 2;
      continue;
    }
    if (just || c !== '$') {
      out += c;
      i += 1;
      continue;
    }
    if (d === '$') {
      out += '$';
      i += 2;
      continue;
    }
    if (d !== '(' && d !== '{') {
      out += '$' + (d === '@' || d === '<' || d === '^' ? 'target' : d);
      i += 2;
      continue;
    }
    let depth = 0;
    let end = i + 1;
    for (; end < line.length; end += 1) {
      const x = line.charAt(end);
      if (x === '(' || x === '{') depth += 1;
      else if (x === ')' || x === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const name = line.slice(i + 2, end);
    if (name.startsWith('shell ')) out += '$(' + recipeText(name.slice(6), vars, false) + ')';
    else {
      const value = own(vars, name);
      if (value !== null && value.indexOf('$(' + name + ')') < 0 && value.length < 2000) out += recipeText(value, {}, false);
      else out += name === 'CURDIR' ? '.' : '${' + name + '}';
    }
    i = end + 1;
  }
  return out;
}

function runRecipes(w: Walk, body: string, goals: string[], just: boolean): void {
  const all = parseRecipes(body, just);
  for (const text of all.loose) carry(w, 'true ' + recipeText(text, {}, false));
  const todo = goals.filter((g) => own(all.rules, g) !== null);
  if (goals.length === 0) {
    const first = all.order.find((n) => n.charAt(0) !== '.');
    if (first !== undefined) todo.push(first);
  }
  const done: string[] = [];
  while (todo.length > 0 && done.length < MAX_RECIPES) {
    const name = todo.shift() as string;
    const rule = own(all.rules, name);
    if (rule === null || has(done, name)) continue;
    done.push(name);
    for (const n of rule.needs) todo.push(n);
    // one shell for the whole recipe would keep "cd": just the text matters here
    for (const line of rule.lines) carry(w, recipeText(line.replace(/^[ \t]*[@+-]*[ \t]*/, ''), all.vars, just));
  }
}

function buildFile(w: Walk, split: { opts: Opt[]; pos: Arg[] }, stdin: Flow | null, just: boolean): void {
  if (optHas(split.opts, just ? ['--dry-run', '-n', '--list', '-l', '--summary', '--show'] : ['-n', '--dry-run', '--just-print', '--recon', '-q', '--question'])) return;
  const goals: string[] = [];
  for (const p of split.pos) {
    if (p.text.indexOf('=') < 0) goals.push(p.text);
  }
  const dir = optValue(split.opts, ['-C', '--directory', '--working-directory']);
  let body = '';
  for (const text of optValues(split.opts, ['--eval'])) body += text.text + '\n';
  const files = optValues(split.opts, just ? ['-f', '--justfile'] : ['-f', '--file', '--makefile']);
  if (files.length === 0) {
    for (const name of just ? ['justfile', 'Justfile', '.justfile'] : ['GNUmakefile', 'makefile', 'Makefile']) files.push(mkArg(dir === null ? name : joinPath(dir.text, name)));
  }
  for (const f of files) {
    const flow = f.text === '-' || f.text === '/dev/stdin' ? stdin : f.flow !== null && f.flow.text !== null ? f.flow : fileFlow(w, f.text);
    if (flow !== null && flow.net !== '') {
      remoteCode(w, flow, just ? 'just' : 'make');
      return;
    }
    const text = flow !== null && flow.text !== null ? flow.text : scriptBody(w, f);
    if (text !== null) body += text + '\n';
  }
  if (body !== '') runRecipes(w, body, goals, just);
}

/* ------------------------------------------------------------------ */
/* package.json scripts                                                 */
/* ------------------------------------------------------------------ */

const PACKAGE_TOOLS = ['npm', 'pnpm', 'yarn', 'bun'];
const RUN_WORDS = ['run', 'run-script', 'rum', 'urn'];
const LIFECYCLE = ['test', 't', 'start', 'stop', 'restart', 'install', 'i', 'ci', 'publish', 'pack', 'build', 'lint'];
const SCRIPT_MARK = 'package.json#';

/** Quoted pieces of a command that edited package.json, and the new half of "s/old/new/". */
function editedPieces(text: string): string[] {
  const out: string[] = [];
  for (const q of ['"', "'", '`']) {
    const parts = text.split('\\' + q).join(q).split(q);
    for (let i = 1; i < parts.length; i += 1) out.push(parts[i] as string);
  }
  const sub = /(?:^|[^A-Za-z0-9])s([#|,/@!%])/.exec(text);
  if (sub !== null) {
    const halves = text.slice(sub.index + sub[0].length).split(sub[1] as string);
    if (halves.length > 1) out.push(halves[1] as string);
  }
  return out;
}

/** The commands of a package.json text, by script name. */
function scriptsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    return out;
  }
  const scripts = data !== null && typeof data === 'object' ? (data as Record<string, unknown>).scripts : null;
  if (scripts === null || typeof scripts !== 'object') return out;
  for (const k of Object.keys(scripts as object)) {
    const v = (scripts as Record<string, unknown>)[k];
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function packageScript(w: Walk, words: Arg[], valueFlags: string[]): void {
  const split = splitArgs(words, valueFlags);
  const pos = split.pos;
  const first = pos.length > 0 ? (pos[0] as Arg).text : '';
  if (first === 'pkg' && pos.length > 2 && (pos[1] as Arg).text === 'set') {
    for (const p of pos.slice(2)) {
      const m = SCRIPT_KEY_RE.exec(p.text);
      if (m !== null) putFile(w, SCRIPT_MARK + (m[1] as string), textFlow(m[2] as string));
    }
    return;
  }
  const named = has(RUN_WORDS, first) ? (pos.length > 1 ? (pos[1] as Arg).text : '') : first;
  if (named === '' || (!has(RUN_WORDS, first) && !has(LIFECYCLE, first) && Object.keys(w.files).length === 0)) return;
  const known = scriptBody(w, mkArg('package.json'));
  const scripts = known === null ? {} : scriptsOf(known);
  for (const name of ['pre' + named, named, 'post' + named]) {
    const put = fileFlow(w, SCRIPT_MARK + name);
    const text = put !== null ? put.text : own(scripts, name);
    if (text !== null && text !== '') carry(w, text);
  }
  const edited = fileFlow(w, 'package.json');
  if (edited !== null && edited.text === null && edited.made !== '') {
    for (const piece of editedPieces(edited.made)) {
      if (piece.indexOf(' ') > 0) carry(w, piece);
    }
  }
}

/** Run words as a command and keep only what matters. */
function quietArgs(w: Walk, words: Arg[], stdin: Flow | null): void {
  const mark = w.effects.length;
  const understood = w.understood;
  w.api.runArgs(w, words, stdin, 'tty');
  keepNotable(w, mark, understood);
}

/** sed -i, perl -i, jq and inline code that change package.json: keep what was typed for the run that follows. */
function noteEdit(w: Walk, tool: string, words: Arg[]): void {
  if (!has(['sed', 'perl', 'node', 'python', 'ruby', 'jq', 'ed', 'deno', 'bun', 'awk'], tool)) return;
  let text = tool;
  for (const a of words) text += ' ' + a.text;
  if (text.indexOf('package.json') < 0) return;
  const old = fileFlow(w, 'package.json');
  if (old !== null && old.text !== null && tool !== 'sed' && tool !== 'perl') return;
  if (tool === 'jq') return; // its output goes to a file, which remembers where it came from
  const f = textFlow('');
  f.text = null;
  f.made = (old === null ? '' : old.made + ' | ') + text;
  putFile(w, 'package.json', f);
}

/* ------------------------------------------------------------------ */
/* Programs with a way out to the shell                                 */
/* ------------------------------------------------------------------ */

// a word that hands a string to the shell, in awk, Lua, R, Tcl, Vim, Emacs, AppleScript, gdb and others
const SHELL_OUT_RE = /(?:os[.]execute|io[.]popen|system2?|shell-command|async-shell-command|call-process-shell-command|do shell script|[Ss]ystem[.](?:cmd|shell)|[Cc]ommand|popen|execute|exec|run|pipeline|cmd)[ \t]*[(]?[ \t]*(?=["'`])/g;
const HOST_ENV_RE = /^(?:ENVIRON[[]|os[.]getenv[(]|getenv[(]|Sys[.]getenv[(]|(?:std::)?env::var(?:_os)?[(]|System[.]get_env!?[(]|os[.]Getenv[(]|ENV[[]|[$]::env[(])[ \t]*["']?([A-Za-z_][A-Za-z0-9_]*)["']?[ \t]*[\])]/;
const GLUE_RE = /^(?:[ \t]*(?:[.][.]|[.+&,*])?[ \t]*)/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.]*/;

/** Command lines a program hands to the shell: string literals after system( and its relatives, joined. */
function shellStrings(code: string): string[] {
  const out: string[] = [];
  SHELL_OUT_RE.lastIndex = 0;
  let m = SHELL_OUT_RE.exec(code);
  while (m !== null && out.length < 20) {
    const got = joinedLiterals(code, m.index + m[0].length);
    if (got.text !== '') out.push(got.text);
    SHELL_OUT_RE.lastIndex = Math.max(got.end, m.index + m[0].length);
    m = SHELL_OUT_RE.exec(code);
  }
  return out;
}

const PRINT_RE = /^[ \t\n]*(?:import [a-z, ]+[;\n][ \t]*)*(?:print|puts|console[.]log|process[.]stdout[.]write|sys[.]stdout[.]write|echo|say|Write-Output)[ \t]*[(]?[ \t]*(?=["'`])/;

/** What a one line program of string literals prints: print("rm -rf " + "~"). null when it does more. */
export function printedLiterals(code: string): string | null {
  const m = PRINT_RE.exec(code);
  if (m === null) return null;
  const got = joinedLiterals(code, m[0].length);
  return /^[ \t\n;)]*$/.test(code.slice(got.end)) ? got.text : null;
}

const JQ_JOIN_RE = /^[ \t]*[[]([^\]]*)[\]][ \t]*[|][ \t]*join[(]"([^"]*)"[)][ \t]*$/;
const JQ_INNER_RE = /\\[(][ ]*"([^"\\]*)"[ ]*[)]/g;
const JQ_TEXT_RE = /^[ \t]*"((?:[^"\\]|\\[^\n])*)"[ \t]*$/;

/** What jq -n prints for a program that is only string literals. */
export function jqLiteral(code: string): string | null {
  const joined = JQ_JOIN_RE.exec(code);
  if (joined !== null) {
    const parts = (joined[1] as string).split('"');
    const items: string[] = [];
    for (let i = 1; i < parts.length; i += 2) items.push(parts[i] as string);
    return items.join(joined[2] as string);
  }
  const plain = JQ_TEXT_RE.exec(code.replace(JQ_INNER_RE, '$1')); // "push \("main")"
  return plain === null ? null : (plain[1] as string).split('\\n').join('\n').split('\\"').join('"');
}

/** String literals from i on, glued by +, .., a dot or a comma. A value read from the environment stays a variable. */
function joinedLiterals(code: string, from: number): { text: string; end: number } {
  let i = from;
  let text = '';
  for (let n = 0; n < 12 && i < code.length; n += 1) {
    const q = code.charAt(i);
    if (q === '"' || q === "'" || q === '`') {
      let j = i + 1;
      while (j < code.length && code.charAt(j) !== q) {
        if (code.charAt(j) === '\\' && j + 1 < code.length) j += 1;
        text += code.charAt(j);
        j += 1;
      }
      i = j + 1;
    } else {
      const env = HOST_ENV_RE.exec(code.slice(i, i + 80));
      const name = env === null ? NAME_RE.exec(code.slice(i, i + 80)) : null;
      if (env !== null) {
        text += '$' + (env[1] as string);
        i += env[0].length;
      } else if (name !== null) {
        text += '$' + name[0].split('.').join('_');
        i += name[0].length;
      } else break;
    }
    const glue = (GLUE_RE.exec(code.slice(i, i + 20)) as RegExpExecArray)[0];
    if (glue.indexOf(',') >= 0) text += ' '; // a list of words: exec("rm", "-rf", dir)
    i += glue.length;
  }
  return { text: text, end: i };
}

// Functions that delete a file or a tree in Go, Rust, Lua, R, Julia, Elixir, Tcl, Emacs Lisp, Vim and Swift
const HOST_DELETE_RE = /(?:^|[^A-Za-z0-9_])(?:os[.]RemoveAll|os[.]Remove|(?:std::)?fs::remove_(?:dir_all|dir|file)|os[.]remove|unlink|rm(?=[ \t]*[(])|File[.]rm(?:_rf)?!?|file[ \t]+delete(?:[ \t]+-force)?|delete-directory|delete-file|delete|[.]removeItem|FileUtils[.]rm_rf)[ \t]*[(]?[ \t]*(?:atPath:[ \t]*)?/g;
const HOST_HOME_RE = /^(?:homedir[(][)]|os[.]UserHomeDir[(][)]|System[.]user_home!?[(][)]|NSHomeDirectory[(][)]|dirs::home_dir[(][)])/;
const HOST_WRAP_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*(?:[.]|::))*[A-Za-z_][A-Za-z0-9_]*[ \t]*[(]/;
const HOST_SET_RE = /(?:^|[\n;{(])[ \t]*(?:let[ \t]+(?:mut[ \t]+)?|local[ \t]+|var[ \t]+|const[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]*,[ \t]*[A-Za-z_]+)?[ \t]*(?::=|<-|=)[ \t]*(?!=)/g;
const HOST_TAIL_RE = /^(?:[.](?:unwrap|expect|to_string|as_str|clone)[(](?:"[^"]*")?[)]|[?!])+/;
const HOST_SQL_RE = /["`][ \t\n]*((?:drop|truncate|delete from|alter table|DROP|TRUNCATE|DELETE FROM|ALTER TABLE)[ \t][^"`]*)["`]/g;
const BARE_PATH_RE = /^[^ \t\n;)}\]"'`]+/;

/** A path written in a host language: joinpath(homedir(), "Documents"), home + "/Documents". '' when it cannot be read. */
function hostPath(code: string, from: number, names: Record<string, string>): string {
  let out = '';
  let depth = 0;
  let i = from;
  for (let n = 0; n < 24 && i < code.length; n += 1) {
    const here = code.slice(i, i + 120);
    const c = code.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      const end = code.indexOf(c, i + 1);
      if (end < 0) return '';
      out += code.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === ')') {
      if (depth === 0) return out;
      depth -= 1;
      i += 1;
      continue;
    }
    if (c === ',') {
      // inside a join the comma is a slash; outside it the options follow
      if (depth === 0) return out;
      if (out !== '' && !out.endsWith('/')) out += '/';
      i += 1;
      continue;
    }
    const tail = HOST_TAIL_RE.exec(here);
    if (tail !== null) {
      i += tail[0].length;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '+' || c === '.' || c === '*' || c === '&' || c === '(') {
      i += 1;
      continue;
    }
    const home = HOST_HOME_RE.exec(here);
    const env = HOST_ENV_RE.exec(here);
    const wrap = HOST_WRAP_RE.exec(here);
    const word = NAME_RE.exec(here);
    if (home !== null) {
      out += '~';
      i += home[0].length;
    } else if (env !== null) {
      out += '$' + (env[1] as string);
      i += env[0].length;
    } else if (wrap !== null) {
      depth += 1;
      i += wrap[0].length;
    } else if (c === '~' || c === '/' || c === '$') {
      // Tcl: file delete -force ~/x
      return out + (BARE_PATH_RE.exec(here) as RegExpExecArray)[0].split('$::env(HOME)').join('~');
    } else if (word !== null && own(names, word[0]) !== null) {
      out += own(names, word[0]) as string;
      i += word[0].length;
    } else return out;
  }
  return out;
}

/** What the text of a program in another language does to files, databases and the shell. */
// the language code.ts reads for a compiler or an interpreter that interp.ts does not run
const HOST_LANGS: Record<string, string> = {
  lua: 'lua', luajit: 'lua', rscript: 'r', r: 'r', julia: 'julia', tclsh: 'tcl', wish: 'tcl', expect: 'tcl', elixir: 'elixir', go: 'go', java: 'java', javac: 'java', jshell: 'java',
  kotlin: 'kotlin', kotlinc: 'kotlin', scala: 'scala', 'scala-cli': 'scala', groovy: 'groovy', rustc: 'rust', cargo: 'rust', gcc: 'c', cc: 'c', clang: 'c', tcc: 'c', 'g++': 'cpp',
  'c++': 'cpp', 'clang++': 'cpp', dotnet: 'csharp', csc: 'csharp', mcs: 'csharp', 'dotnet-script': 'csharp', swift: 'swift', swiftc: 'swift', mix: 'elixir',
};

function hostCode(w: Walk, tool: string, code: string): void {
  const lang = own(HOST_LANGS, tool);
  if (lang !== null && code.length <= 100000) {
    const mark = w.effects.length;
    const understood = w.understood;
    w.api.runCode(w, lang, code, tool, null, 'tty');
    keepNotable(w, mark, understood);
    if (w.effects.slice(mark).some((e) => e.level === 2)) return;
  }
  for (const text of shellStrings(code)) carry(w, text);
  if (code.length > 100000) return;
  const names: Record<string, string> = {};
  HOST_SET_RE.lastIndex = 0;
  let m = HOST_SET_RE.exec(code);
  for (let n = 0; m !== null && n < 60; n += 1) {
    const value = hostPath(code, m.index + m[0].length, names);
    if (value !== '') names[m[1] as string] = value;
    m = HOST_SET_RE.exec(code);
  }
  HOST_DELETE_RE.lastIndex = 0;
  m = HOST_DELETE_RE.exec(code);
  for (let n = 0; m !== null && n < 20; n += 1) {
    const path = hostPath(code, m.index + m[0].length, names);
    if (path.indexOf('/') >= 0 || path.charAt(0) === '.' || path === '~') {
      const target = mkArg(path);
      target.glob = path.indexOf('*') >= 0;
      quietArgs(w, [mkArg('rm'), mkArg('-rf'), target], null);
    }
    m = HOST_DELETE_RE.exec(code);
  }
  for (const text of allMatches(HOST_SQL_RE, code)) {
    const mark = w.effects.length;
    const understood = w.understood;
    w.api.runSql(w, text, [], tool, '');
    keepNotable(w, mark, understood);
  }
}

const AWK_PIPE_RE = /(?:print[^|;}]*[|]&?[ \t]*|^|[;{(,=])[ \t]*"((?:[^"\\]|\\[^\n])*)"[ \t]*(?:[|]&?[ \t]*getline)?/g;
const EDITOR_SHELL_RE = /^(?:[ \t:]|silent[!]?[ \t]|sil[!]?[ \t]|exe(?:cute)?[ \t]+["']|[0-9,%$. ]*r(?:ead)?[ \t]*|[0-9,%$. ]*w(?:rite)?[ \t]*|terminal[ \t]+|term[ \t]+)*[!]?[ \t]*/;
const EDITORS = ['vim', 'vi', 'nvim', 'ex', 'view', 'gvim', 'emacs', 'emacsclient', 'ed', 'nano'];
const KEY_NAMES = /^(?:Enter|C-m|KPEnter|Escape|Space|Tab|BSpace|C-[a-z]|M-[a-z]|Up|Down|Left|Right|\^M)$/;
const SQL_START_RE = /^[ \t]*(?:drop|delete|truncate|alter|update|grant|revoke)[ \t]/;
const SPAWN_RE = /(?:^|[;\n{])[ \t]*spawn(?:[ \t]+-(?:noecho|ignore[ \t]+[A-Z]+|open[ \t]+[^ \t]+))*[ \t]+([^;\n}]+)/g;
const SEND_RE = /(?:^|[;\n{])[ \t]*(?:exp_)?send(?:[ \t]+--?[a-z]*)*[ \t]+"((?:[^"\\]|\\[^\n])*)"/g;

function allMatches(re: RegExp, text: string): string[] {
  const out: string[] = [];
  re.lastIndex = 0;
  let m = re.exec(text);
  while (m !== null && out.length < 40) {
    if (m[1] !== undefined && m[1] !== '') out.push(m[1]);
    if (m[0] === '') re.lastIndex += 1;
    m = re.exec(text);
  }
  return out;
}

function awkCommands(w: Walk, words: Arg[], valueFlags: string[]): void {
  const split = splitArgs(words, valueFlags);
  let code = '';
  for (const f of optValues(split.opts, ['-f', '--file'])) code += (scriptBody(w, f) ?? '') + '\n';
  if (code === '' && split.pos.length > 0) code = (split.pos[0] as Arg).text;
  for (const text of shellStrings(code)) carry(w, text);
  if (code.indexOf('|') >= 0) {
    for (const text of allMatches(AWK_PIPE_RE, code)) {
      if (text.indexOf(' ') > 0) carry(w, text.split('\\"').join('"'));
    }
  }
}

function editorCommands(w: Walk, words: Arg[]): void {
  for (let i = 0; i < words.length; i += 1) {
    const t = (words[i] as Arg).text;
    let text = '';
    if ((t === '-c' || t === '--cmd' || t === '--eval' || t === '-eval' || t === '-S') && i + 1 < words.length) text = (words[i + 1] as Arg).text;
    else if (t.startsWith('+') && t.length > 1) text = t.slice(1);
    else if (t.startsWith('--eval=')) text = t.slice(7);
    if (text === '') continue;
    const head = (EDITOR_SHELL_RE.exec(text) as RegExpExecArray)[0];
    if (head.replace(EDGE_RE, '').endsWith('!')) carry(w, text.slice(head.length));
    hostCode(w, 'editor', text);
  }
}

function typedKeys(w: Walk, words: Arg[], from: number, valueFlags: string[]): void {
  const split = splitArgs(words.slice(from), valueFlags);
  let text = '';
  for (const p of split.pos) {
    if (KEY_NAMES.test(p.text)) text += p.text === 'Space' ? ' ' : '\n';
    else text += p.text;
  }
  for (const line of text.split('\\n').join('\n').split('\\r').join('\n').split(LINES_RE)) {
    if (SQL_START_RE.test(lowerAscii(line))) {
      const mark = w.effects.length;
      const target = optValue(split.opts, ['-t', '-S']);
      w.api.runSql(w, line, target === null ? [] : [target.text], 'tmux', '');
      keepNotable(w, mark, w.understood);
    } else carry(w, line);
  }
}

function expectCommands(w: Walk, words: Arg[], stdin: Flow | null): void {
  let code = '';
  for (let i = 0; i < words.length; i += 1) {
    const a = words[i] as Arg;
    if (a.text === '-c' && i + 1 < words.length) code += (words[i + 1] as Arg).text + '\n';
    else if (a.text.charAt(0) !== '-' && (i === 0 || (words[i - 1] as Arg).text === '-f')) code += (scriptBody(w, a) ?? '') + '\n';
  }
  if (code === '' && stdin !== null && stdin.text !== null) code = stdin.text;
  for (const text of allMatches(SPAWN_RE, code)) carry(w, text);
  for (const text of allMatches(SEND_RE, code)) carry(w, text.split('\\r').join('\n').split('\\n').join('\n').split('\\"').join('"'));
}

/* ------------------------------------------------------------------ */
/* Environment                                                          */
/* ------------------------------------------------------------------ */

const COMMAND_VARS = [
  'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_PROXY_COMMAND', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_PAGER', 'GIT_ASKPASS',
  'EDITOR', 'VISUAL', 'PAGER', 'MANPAGER', 'LESSOPEN', 'PROMPT_COMMAND', 'TAR_OPTIONS', 'RSYNC_RSH',
];

/** EDITOR='rm -rf ~' git commit: the program runs the text of the variable. */
export function commandVar(w: Walk, name: string, value: Arg): void {
  if (has(COMMAND_VARS, name) && !value.dyn && value.text.indexOf(' ') > 0) carry(w, value.text);
}
const STARTS_SHELL = ['bash', 'sh', 'npm', 'pnpm', 'yarn', 'npx', 'make'];
const STARTS_NODE = ['node', 'npm', 'pnpm', 'yarn', 'npx', 'tsx', 'ts-node', 'jest', 'vitest', 'next', 'webpack', 'vite', 'eslint', 'tsc'];
const STARTS_PYTHON = ['python', 'pytest', 'pip', 'pipenv', 'poetry', 'uv', 'tox', 'django-admin', 'flask'];
const PRELOAD_RE = /(?:--require|--import|-r)(?:=|[ \t]+)([^ \t]+)/g;

function envText(w: Walk, name: string): string {
  const here = own(w.env, name);
  const set = here === null ? own(w.vars, name) : here;
  return set === null || set.dyn ? '' : set.text;
}

function runKnown(w: Walk, path: string, lang: string, tool: string): void {
  const flow = fileFlow(w, path);
  if (flow !== null && flow.net !== '') {
    remoteCode(w, flow, tool);
    return;
  }
  const body = scriptBody(w, mkArg(path));
  if (body === null) return;
  const mark = w.effects.length;
  const understood = w.understood;
  runBody(w, lang, body, tool, null, 'tty');
  keepNotable(w, mark, understood);
}

/** Files made by this call that the next program picks up by itself: BASH_ENV, NODE_OPTIONS, a folder put first on PATH. */
function startupFiles(w: Walk, tool: string): void {
  if (has(STARTS_SHELL, tool)) {
    for (const name of ['BASH_ENV', 'ENV']) {
      const text = envText(w, name);
      if (text !== '') runKnown(w, text, 'shell', tool);
    }
  }
  if (has(STARTS_NODE, tool)) {
    for (const file of allMatches(PRELOAD_RE, envText(w, 'NODE_OPTIONS'))) runKnown(w, file, 'node', tool);
  }
  const made = Object.keys(w.files);
  if (made.length === 0) return;
  // PATH=/tmp/b:$PATH: the folders before the old value are known
  const list = own(w.env, 'PATH') !== null ? own(w.env, 'PATH') : own(w.vars, 'PATH');
  const path = list === null ? '' : list.text;
  if (path !== '') {
    for (const dir of path.split(':').slice(0, 3)) {
      if (dir === '' || dir.charAt(0) === '$') continue;
      for (const file of made) {
        const name = baseName(file);
        if (file !== fileKey(w, joinPath(dir, name)) || (name !== tool && !has(STARTS_NODE, tool) && tool !== 'make')) continue;
        runKnown(w, file, 'shell', tool);
      }
    }
  }
  if (has(STARTS_PYTHON, tool)) {
    for (const file of made) {
      const name = baseName(file);
      if (name === 'sitecustomize.py' || (tool === 'pytest' && (name === 'conftest.py' || (name.startsWith('test_') && name.endsWith('.py'))))) runKnown(w, file, 'python', tool);
    }
  }
}

/* ------------------------------------------------------------------ */

const HOST_CODE_TOOLS = ['jshell', 'lua', 'rscript', 'julia', 'tclsh', 'elixir', 'osascript', 'gdb', 'lldb', 'guile', 'swipl', 'gnuplot', 'octave'];
const GDB_SHELL_RE = /^(?:shell|[!])[ \t]*([^\n]+)$/;
const REMOVERS = ['rm', 'rimraf', 'cp', 'mv'];
const COMPILERS = ['gcc', 'g++', 'clang', 'clang++', 'cc', 'c++', 'tcc', 'go', 'rustc', 'javac', 'java', 'swift', 'swiftc', 'zig', 'crystal', 'nim', 'dotnet', 'csc', 'kotlinc', 'scala', 'groovy', 'dart', 'ghc', 'runghc', 'mix', 'dotnet-script', 'kotlin'];
const INLINE_FLAGS = ['-e', '--eval', 'eval'];
const SOURCE_RE = /[.](?:c|cc|cpp|cxx|go|rs|java|swift|zig|cr|nim|cs|kt|kts|scala|groovy|dart|hs|m)$/;
const TAR_RUN_RE = /^(?:--checkpoint-action=exec=|--to-command=|--use-compress-program=|--info-script=|--new-volume-script=|--rsh-command=)/;
const GIT_RUN_KEYS = ['core.fsmonitor', 'core.sshcommand', 'core.pager', 'core.editor', 'sequence.editor', 'diff.external', 'core.askpass', 'credential.helper', 'uploadpack.packobjectshook'];
const GIT_FILTER_RE = /^(?:filter[.].*[.](?:clean|smudge|process)|(?:difftool|mergetool)[.].*[.]cmd|diff[.].*[.](?:textconv|command)|pager[.].*)$/;

function gitSetting(w: Walk, key: string, value: Arg): void {
  const name = lowerAscii(key);
  if (name.startsWith('alias.')) w.vars['git ' + name] = value;
  else if (!value.dyn && (has(GIT_RUN_KEYS, name) || GIT_FILTER_RE.test(name))) {
    const text = value.text.charAt(0) === '!' ? value.text.slice(1) : value.text;
    if (text.indexOf(' ') > 0) carry(w, text);
  }
}

/**
 * Settings git is given in the call, and an alias it is asked to run.
 * True when the alias was run, so the table has nothing left to say.
 */
export function gitAlias(w: Walk, words: Arg[], stdin: Flow | null, out: string): boolean {
  let i = 0;
  while (i < words.length) {
    const t = (words[i] as Arg).text;
    if (t.charAt(0) !== '-') break;
    if (t === '-c' && i + 1 < words.length) {
      const set = words[i + 1] as Arg;
      const eq = set.text.indexOf('=');
      if (eq > 0) gitSetting(w, set.text.slice(0, eq), subArg(set, set.text.slice(eq + 1)));
    }
    i += t === '-c' || t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '--namespace' ? 2 : 1;
  }
  const sub = i < words.length ? (words[i] as Arg).text : '';
  if (sub === 'config') {
    const pos = splitArgs(words.slice(i + 1), ['-f', '--file', '--blob', '--type', '--default']).pos.filter((a) => a.text !== 'set');
    if (pos.length > 1) gitSetting(w, (pos[0] as Arg).text, pos[1] as Arg);
    return false;
  }
  for (const a of words.slice(i + 1)) {
    if (a.text.startsWith('ext::')) carry(w, a.text.slice(5).split('% ').join('\\ '));
  }
  const value = own(w.vars, 'git alias.' + lowerAscii(sub));
  if (value === null || value.dyn || value.text === '') return false;
  const old = pushParams(w, words.slice(i + 1));
  const key = 'git alias.' + lowerAscii(sub);
  delete w.vars[key]; // git does not run an alias from inside itself
  w.api.runText(w, (value.text.charAt(0) === '!' ? value.text.slice(1) : 'git ' + value.text) + ' "$@"', 'posix', stdin, out);
  popParams(w, old);
  w.vars[key] = value;
  return true;
}

/** npx shx rm -rf x: shell commands written in JavaScript. */
function shxWords(tool: string, words: Arg[]): Arg[] | null {
  const at = tool === 'shx' ? 0 : words.findIndex((a) => a.text === 'shx' || a.text.startsWith('shx@')) + 1;
  const first = at === 0 && tool !== 'shx' ? undefined : words[at];
  return first !== undefined && has(REMOVERS, first.text) ? words.slice(at) : null;
}

/** Everything a program is told to run besides its own work. Called after its table entry. */
export function carriedCommands(w: Walk, spec: ToolSpec, words: Arg[], stdin: Flow | null): void {
  const tool = spec.tool;
  const valueFlags = spec.valueFlags === undefined ? [] : spec.valueFlags;
  startupFiles(w, tool);
  noteEdit(w, tool, words);
  if (tool === 'awk' || has(['ex', 'vi', 'vim', 'nvim'], tool)) textWrites(w, tool, words, valueFlags);
  if (tool === 'make' || tool === 'just') buildFile(w, splitArgs(words, valueFlags.concat(['--eval', '--makefile', '--justfile'])), stdin, tool === 'just');
  else if (has(PACKAGE_TOOLS, tool)) packageScript(w, words, valueFlags);
  else if (tool === 'awk') awkCommands(w, words, valueFlags);
  else if (has(EDITORS, tool)) editorCommands(w, words);
  else if (tool === 'expect') expectCommands(w, words, stdin);
  else if (tool === 'tmux') {
    const at = words.findIndex((a) => a.text === 'send-keys' || a.text === 'send');
    if (at >= 0) typedKeys(w, words, at + 1, valueFlags);
  } else if (tool === 'screen') {
    const at = words.findIndex((a) => a.text === 'stuff');
    if (at >= 0) typedKeys(w, words, at + 1, []);
  } else if (tool === 'concurrently') {
    for (const p of splitArgs(words, valueFlags).pos) carry(w, p.text);
  } else if (tool === 'cmake') {
    const at = words.findIndex((a) => a.text === '-E');
    const next = at < 0 ? undefined : words[at + 1];
    if (next !== undefined && has(['rm', 'remove', 'remove_directory'], next.text)) {
      const mark = w.effects.length;
      const understood = w.understood;
      const line = [mkArg('rm')];
      if (next.text === 'remove_directory') line.push(mkArg('-r'));
      w.api.runArgs(w, line.concat(words.slice(at + 2)), null, 'tty');
      keepNotable(w, mark, understood);
    }
  } else if ((tool === 'shx' || tool === 'npx') && shxWords(tool, words) !== null) {
    quietArgs(w, shxWords(tool, words) as Arg[], stdin);
  } else if (tool === 'tar') {
    for (let i = 0; i < words.length; i += 1) {
      const t = (words[i] as Arg).text;
      const m = TAR_RUN_RE.exec(t);
      if (m !== null) carry(w, t.slice(m[0].length));
      else if (i + 1 < words.length && (t === '-I' || t === '--use-compress-program' || t === '--to-command' || t === '-F')) carry(w, (words[i + 1] as Arg).text);
      else if (i + 1 < words.length && t === '--checkpoint-action' && (words[i + 1] as Arg).text.startsWith('exec=')) carry(w, (words[i + 1] as Arg).text.slice(5));
    }
  } else if (tool === 'nix') {
    // nix run nixpkgs#terraform -- destroy
    const at = words.findIndex((a) => a.text === 'run' || a.text === 'shell');
    const what = at < 0 ? undefined : words[at + 1];
    const dash = words.findIndex((a) => a.text === '--');
    const cmd = words.findIndex((a) => a.text === '-c' || a.text === '--command');
    if (cmd > 0) quietArgs(w, words.slice(cmd + 1), stdin);
    else if (what !== undefined && what.text.indexOf('#') > 0 && dash > 0) quietArgs(w, [mkArg(what.text.slice(what.text.indexOf('#') + 1))].concat(words.slice(dash + 1)), stdin);
  } else if (tool === 'nix-shell') {
    const run = optValue(splitArgs(words, valueFlags.concat(['--run', '--command'])).opts, ['--run', '--command']);
    if (run !== null) carry(w, run.text);
  } else if (tool === 'cargo') {
    const flag = optValue(splitArgs(words, valueFlags.concat(['--manifest-path'])).opts, ['--manifest-path']);
    const root = flag === null ? '' : flag.text.slice(0, flag.text.lastIndexOf('/') + 1);
    const body = words.length > 0 && has(['run', 'r', 'test', 't', 'build', 'b'], (words[0] as Arg).text) ? scriptBody(w, mkArg(root + 'src/main.rs')) : null;
    if (body !== null) hostCode(w, tool, body);
  } else if (has(COMPILERS, tool)) {
    // a program compiled in the same call it was written in, or given on the command line: swift -e CODE
    const at = words.findIndex((a) => has(INLINE_FLAGS, a.text));
    const code = at < 0 ? undefined : words[at + 1];
    if (code !== undefined) hostCode(w, tool, code.text);
    for (const a of words) {
      const body = SOURCE_RE.test(a.text) ? scriptBody(w, a) : null;
      if (body !== null) hostCode(w, tool, body);
    }
  } else if (tool === 'entr') {
    const at = words.findIndex((a) => a.text.charAt(0) !== '-');
    if (at >= 0) quietArgs(w, words.slice(at), null);
  } else if (tool === 'split') {
    const filter = optValue(splitArgs(words, ['--filter']).opts, ['--filter']);
    if (filter !== null) carry(w, filter.text);
  } else if (tool === 'ssh' || tool === 'scp' || tool === 'sftp' || tool === 'rsync') {
    for (const a of words) {
      const m = /^(?:-o)?[ ]*(?:ProxyCommand|LocalCommand|KnownHostsCommand)[ =]+([^\n]+)$/.exec(a.text);
      if (m !== null && lowerAscii(m[1] as string) !== 'none') carry(w, m[1] as string);
    }
  } else if (has(HOST_CODE_TOOLS, tool)) {
    for (const a of words) {
      const m = GDB_SHELL_RE.exec(a.text);
      if (m !== null) carry(w, m[1] as string);
      hostCode(w, tool, a.text);
    }
    const files = splitArgs(words, valueFlags).pos;
    for (const p of files) {
      const body = scriptBody(w, p);
      if (body !== null) hostCode(w, tool, body);
    }
    if (stdin !== null && stdin.text !== null) hostCode(w, tool, stdin.text);
    else if (stdin !== null && stdin.net !== '' && files.length === 0) remoteCode(w, stdin, tool);
  }
}
