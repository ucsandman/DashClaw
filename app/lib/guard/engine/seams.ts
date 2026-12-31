/**
 * Guard engine: where one reader hands over to another.
 *
 * Programs in a language without a full reader, given on standard input or in
 * a file written earlier; a source file that is compiled and then started; the
 * commands an awk program or an editor script runs; and a client that is handed
 * every name another command listed.
 *
 * Pure and synchronous. Never throws.
 */
import type { Effect, Word } from './types';
import type { ShCommand } from './parse';
import { commandsOf } from './parse';
import type { EngineCtx } from './fs';
import { eff } from './fs';
import { readShape } from './code/shape';
import { readCode } from './code';
import { shapeLangOf } from './cli/dev';
import { firstOf, more } from './work';

/* ------------------------------------------------------------------ */
/* Languages read by their shapes                                       */
/* ------------------------------------------------------------------ */

const EXTENSIONS: Record<string, string> = {
  lua: 'lua', luau: 'lua', fnl: 'lua', r: 'R', jl: 'julia', groovy: 'groovy', gvy: 'groovy', gradle: 'groovy', scala: 'scala', sc: 'scala', kts: 'kotlin', kt: 'kotlin', swift: 'swift',
  applescript: 'osascript', scpt: 'osascript', tcl: 'tclsh', exp: 'tclsh', expect: 'tclsh', ex: 'elixir', exs: 'elixir', erl: 'erl', escript: 'erl',
  rkt: 'racket', scm: 'racket', lisp: 'racket', cl: 'racket', janet: 'racket', clj: 'clojure', cljs: 'clojure', cljc: 'clojure', bb: 'clojure', hs: 'ghc', lhs: 'ghc', ml: 'ocaml',
  go: 'go', java: 'scala', rs: 'program', c: 'program', cc: 'program', cpp: 'program', cxx: 'program', cs: 'scala', csx: 'scala', d: 'program', nim: 'program', cr: 'program', dart: 'program', zig: 'program', v: 'program', raku: 'program', p6: 'program', pike: 'program', nu: 'program', fs: 'program', fsx: 'program', vb: 'program', pas: 'program', m: 'program', mm: 'program',
  el: 'emacs', vim: 'vim',
};

/** Source that came out of a compiler: `gcc w.c -o w && ./w` runs what w.c says. */
const BUILT = '\u0000built:';

/** The shape reader a file belongs to, from its name, its first line, or the compiler that made it. Null for the rest. */
export function shapeOfPath(path: string, content: string): string | null {
  if (content.startsWith(BUILT)) return content.slice(BUILT.length, content.indexOf('\n'));
  const name = path.replace(/^.*[\\/]/, '').toLowerCase();
  const ext = /\.([a-z0-9]{1,11})$/.exec(name)?.[1];
  if (ext !== undefined && Object.prototype.hasOwnProperty.call(EXTENSIONS, ext)) return EXTENSIONS[ext] ?? null;
  const line = /^#!\s*(?:\S*\/env\s+(?:-S\s+)?)?(\S+)/.exec(content)?.[1];
  return line ? shapeLangOf(line.replace(/^.*\//, '').toLowerCase()) : null;
}

/** The same for a tool name: which language its programs are written in. */
export function shapeOfTool(name: string): string | null {
  return shapeLangOf(name);
}

const quiet = (ctx: EngineCtx): EngineCtx => ({ ...ctx, stdinText: null, stdinPaths: null, upstream: [] });

/** Read a program by its shapes, with the shell lines it starts read as shell. */
export function shapeProgram(lang: string, source: string, ctx: EngineCtx): Effect[] {
  if (lang === 'node') return readCode('node', source, (c) => ctx.shell(c, quiet(ctx)));
  const out: Effect[] = [];
  for (const e of readShape(lang, source.startsWith(BUILT) ? source.slice(source.indexOf('\n') + 1) : source)) {
    if (e.rule !== 'code.shape.shell') {
      out.push(e);
      continue;
    }
    if (typeof e.target === 'string' && e.target.trim() !== '') for (const x of ctx.shell(e.target, quiet(ctx))) out.push(x);
  }
  return out;
}

const COMPILERS = /^(gcc|g\+\+|cc|c\+\+|clang|clang\+\+|tcc|icc|rustc|go|swiftc|ghc|nim|zig|crystal|dmd|ldc2|gdc|javac|kotlinc|scalac|ocamlc|ocamlopt|ocamlfind|mcs|csc|vala|valac|fpc|v|dart|musl-gcc|zapcc)$/;

/** A compiler run: the program it makes does what the source says. */
export function followBuilds(name: string, argv: Word[], ctx: EngineCtx): void {
  if (ctx.files.size === 0 || ctx.files.size > 200 || !COMPILERS.test(name)) return;
  const texts = argv.map((w) => w.text);
  let to = '';
  for (let k = 1; k < texts.length; k++) {
    const t = texts[k] ?? '';
    if (/^(-o|--output|-out|--out)$/.test(t)) to = texts[k + 1] ?? '';
    else if (/^(-o|--out=|-out:|-femit-bin=)./.test(t)) to = t.replace(/^(--out=|-out:|-femit-bin=|-o:?)/, '');
  }
  for (const t of texts.slice(1)) {
    if (t.startsWith('-') || t === to) continue;
    for (const [p, content] of ctx.files) {
      if (content.startsWith('\u0000') || !sameFile(p, t)) continue;
      const lang = shapeOfPath(p, content);
      if (lang === null) continue;
      const stem = t.replace(/\.[^./\\]+$/, '');
      const made = `${BUILT}${lang}\n${content}`;
      const outs = to !== '' ? [to] : name === 'javac' || name === 'kotlinc' || name === 'scalac' ? [`${stem}.class`, `${stem}.jar`] : /^(gcc|g\+\+|cc|c\+\+|clang|clang\+\+|tcc|icc|musl-gcc)$/.test(name) ? ['a.out'] : [stem.replace(/^.*\//, ''), `${stem}.exe`];
      for (const o of outs) ctx.files.set(o, made);
      return;
    }
  }
}

function sameFile(a: string, b: string): boolean {
  const na = a.replace(/\\/g, '/').replace(/^\.\//, '');
  const nb = b.replace(/\\/g, '/').replace(/^\.\//, '');
  return na === nb || na.endsWith('/' + nb) || nb.endsWith('/' + na);
}

/**
 * `go run .`, `cargo run`, `dotnet run`, `java Main`: the program is the source
 * written earlier in the act, named by its folder or not at all.
 */
export function projectRun(name: string, argv: Word[], ctx: EngineCtx): Effect[] | null {
  if (ctx.files.size === 0) return null;
  const words = argv.slice(1).filter((w) => !w.text.startsWith('-')).map((w) => w.text);
  let ext: RegExp | null = null;
  if (name === 'go' && (words[0] === 'run' || words[0] === 'test' || words[0] === 'generate')) ext = /\.go$/;
  else if (name === 'cargo' && /^(run|r|test|bench|build)$/.test(words[0] ?? '')) ext = words[0] === 'build' ? /(^|\/)build\.rs$/ : /\.rs$/;
  else if (name === 'dotnet' && /^(run|script|fsi)$/.test(words[0] ?? '')) ext = /\.(csx?|fsx?|vb)$/;
  else if (name === 'dart' || name === 'zig' || name === 'crystal' || name === 'nim' || name === 'v' || name === 'swift') ext = words.length > 0 && !/^(build|compile|c|format|fmt|check|analyze)$/.test(words[0] ?? '') ? /\.(dart|zig|cr|nim|v|swift)$/ : null;
  else if (name === 'java' || name === 'kotlin' || name === 'scala') {
    const main = words[0] ?? argv[argv.length - 1]?.text ?? '';
    const leaf = main.replace(/\.(class|jar)$/, '').replace(/^.*[./]/, '');
    if (leaf === '') return null;
    for (const [p, c] of ctx.files) if (!c.startsWith(REMOTE) && p.replace(/^.*\//, '').replace(/(Kt)?\.(class|jar)$/, '') === leaf.replace(/Kt$/, '')) return shapeProgram(shapeOfPath(p, c) ?? 'scala', c, ctx);
    return null;
  }
  if (!ext) return null;
  const out: Effect[] = [];
  let found = false;
  for (const [p, c] of ctx.files) {
    if (c.startsWith(REMOTE) || !ext.test(p)) continue;
    const lang = shapeOfPath(p, c);
    if (lang === null) continue;
    found = true;
    for (const e of shapeProgram(lang, c, ctx)) out.push(e);
  }
  return found ? out : null;
}
const REMOTE = '\u0000remote:';

/* ------------------------------------------------------------------ */
/* awk                                                                  */
/* ------------------------------------------------------------------ */

export const AWKS = /^(awk|gawk|mawk|nawk|goawk|original-awk|bwk)$/;

const GAP = '\u0001';
const unescape = (s: string): string => s.replace(/\\(?:047|x27)/g, "'").replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(.)/g, '$1');

/** An awk expression as text: strings and names that are known, and the mark of a list for the rest. */
function awkText(expr: string, vars: Map<string, string>, gap: string): { text: string; known: boolean } {
  let text = '';
  let known = false;
  const re = /"((?:[^"\\]|\\.)*)"|([A-Za-z_]\w*)(\s*\()?|(\$\w+|\$\([^)]*\)|\d[\d.]*)|(,)|\s+|[^]/g;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(expr)) !== null && more(guard++, 400)) {
    if (m[1] !== undefined) {
      text += unescape(m[1]);
      known = true;
    } else if (m[2] !== undefined) {
      const v = m[3] ? undefined : vars.get(m[2]);
      if (v !== undefined) known = true;
      text += v ?? gap;
      if (m[3]) {
        // the words of a call are not the text it gives back
        const rest = expr.slice(re.lastIndex);
        const close = rest.indexOf(')');
        if (close >= 0) re.lastIndex += close + 1;
      }
    } else if (m[4] !== undefined) text += gap;
    else if (m[5] !== undefined) text += ' ';
  }
  return { text, known };
}

/** The end of the expression that starts at `from`: the closing bracket, or the end of the statement. */
function exprEnd(src: string, from: number, closing: boolean): number {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src.charAt(i);
    if (c === '"') {
      i++;
      while (i < src.length && src.charAt(i) !== '"') i += src.charAt(i) === '\\' ? 2 : 1;
    } else if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 0) return i;
      depth--;
    } else if (!closing && depth === 0 && (c === ';' || c === '\n' || c === '}' || (c === '|' && src.charAt(i + 1) !== '|' && src.charAt(i - 1) !== '|'))) return i;
  }
  return src.length;
}

/** The strings, names and blanks a text ends with, found by walking once from its start. */
function lastExpr(text: string): string {
  let start = 0;
  for (let i = 0; i < text.length; ) {
    const c = text.charAt(i);
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text.charAt(j) !== '"') j += text.charAt(j) === '\\' ? 2 : 1;
      i = j + 1;
    } else {
      i++;
      if (!/[\w$.\s]/.test(c)) start = i;
    }
  }
  return text.slice(start);
}

/** The commands an awk program starts: `system(...)`, `cmd | getline`, `print ... | "cmd"`. Null when it starts none. */
export function awkCommands(program: string, given: Map<string, string>, ctx: EngineCtx): Effect[] | null {
  if (!/system\s*\(|\|/.test(program)) return null;
  const out: Effect[] = [];
  const vars = new Map(given);
  let guard = 0;
  let m: RegExpExecArray | null;
  const sets = /(?:^|[;{}\s(])([A-Za-z_]\w*)\s*=\s*(?=["A-Za-z_$])/g;
  while ((m = sets.exec(program)) !== null && more(guard++, 400)) {
    const v = awkText(program.slice(sets.lastIndex, exprEnd(program, sets.lastIndex, false)), vars, GAP);
    if (v.known && m[1]) vars.set(m[1], v.text);
  }
  let found = false;
  const dynamic = (): void => {
    out.push(eff('exec_opaque', 'gray', 'wrap.awk.system_dynamic', 'awk', { sure: false }));
  };
  // a list entry alone is one of the names coming in; glued to a folder it is anything in there
  const names = ctx.stdinPaths && ctx.stdinPaths.length > 0 ? firstOf(ctx.stdinPaths, 12).map((w) => w.text).join(' ') : '"$ITEM"';
  const line = (text: string): string => text.replace(/(^|[\s"'])\u0001(?=$|[\s"';|&)])/g, (_x, lead: string) => (lead === '"' || lead === "'" ? `${lead}$ITEM` : lead + names)).replace(/\u0001/g, '*');
  const run = (expr: string): void => {
    found = true;
    const t = awkText(expr, vars, GAP);
    if (!t.known) dynamic();
    else for (const e of ctx.shell(line(t.text), quiet(ctx))) out.push(t.text.includes(GAP) ? { ...e, sure: false } : e);
  };
  guard = 0;
  const calls = /\bsystem\s*\(/g;
  while ((m = calls.exec(program)) !== null && more(guard++, 200)) run(program.slice(calls.lastIndex, exprEnd(program, calls.lastIndex, true)));
  // what a program reads with getline is what it can send on
  const reads: string[] = [];
  guard = 0;
  const gets = /\|&?\s*getline\b/g;
  while ((m = gets.exec(program)) !== null && more(guard++, 200)) {
    const before = program.slice(0, m.index);
    const from = lastExpr(before.slice(-2000));
    const t = awkText(from, vars, GAP);
    if (t.known) reads.push(line(t.text));
    run(from);
  }
  guard = 0;
  const prints = /\bprintf?\b/g;
  while ((m = prints.exec(program)) !== null && more(guard++, 200)) {
    const at = exprEnd(program, prints.lastIndex, false);
    if (program.charAt(at) !== '|') continue;
    const to = program.slice(program.charAt(at + 1) === '&' ? at + 2 : at + 1);
    if (/^\s*getline/.test(to)) continue;
    const target = awkText(to.slice(0, exprEnd(to, 0, false)), vars, GAP);
    target.text = line(target.text);
    found = true;
    if (!target.known) {
      dynamic();
      continue;
    }
    if (/^\s*(\S*\/)?(ba|z|da|k|a)?sh\b(?!.*\s-c\s)/.test(target.text)) run(program.slice(prints.lastIndex, at).replace(/^\s*\(([^]*)\)\s*$/, '$1'));
    else for (const e of ctx.shell(reads.length > 0 ? `{ ${reads.join('; ')}; } | ${target.text}` : target.text, quiet(ctx))) out.push(e);
  }
  return found ? out : null;
}

/** The program and the variables of an awk command line. */
export function awkProgram(argv: Word[], fileText: (path: string) => string | null, stdin: string | null): { program: string; vars: Map<string, string> } {
  const vars = new Map<string, string>();
  const parts: string[] = [];
  let fromFile = false;
  for (let k = 1; k < argv.length; k++) {
    const t = argv[k]?.text ?? '';
    const next = argv[k + 1]?.text ?? '';
    const set = /^(?:-v|--assign=)?([A-Za-z_]\w*)=([^]*)$/.exec(t === '-v' || t === '--assign' ? next : t);
    if (t === '-v' || t === '--assign') k++;
    if (set && set[1]) {
      vars.set(set[1], set[2] ?? '');
      continue;
    }
    if (t === '-f' || t === '--file') {
      fromFile = true;
      parts.push((/^(-|\/dev\/stdin|\/dev\/fd\/0)$/.test(next) ? stdin : fileText(next)) ?? '');
      k++;
    } else if (t === '-e' || t === '--source') {
      parts.push(next);
      fromFile = true;
      k++;
    } else if (t === '-F' || t === '-i' || t === '--include' || t === '--field-separator') k++;
    else if (!t.startsWith('-') && !fromFile) {
      parts.push(t);
      break;
    }
  }
  return { program: parts.join('\n'), vars };
}

/* ------------------------------------------------------------------ */
/* Editors                                                              */
/* ------------------------------------------------------------------ */

const VIMS = /^(vim|vi|nvim|ex|view|gvim|mvim|visual)$/;

/** One line of an ex or ed script. */
function exLine(line: string, ctx: EngineCtx): Effect[] {
  let t = line.trim().replace(/^:+/, '');
  for (let k = 0; k < 4; k++) t = t.replace(/^(sil(ent)?!?|noa(utocmd)?|exe(cute)?|keep\w+|verbose)\s+(?=\S)/, '').replace(/^["'](.*)["']$/, '$1');
  // `!cmd`, `r !cmd`, `%!cmd`, `w !cmd`
  const bang = /^(?:[%$.\d,']*\s*)?(?:(?:r|re|read|w|wr|write|term(?:inal)?)\s*)?!+(?!\s*$)([^]+)$/.exec(t);
  if (bang?.[1] && !/^(wq?|q|x|e|bd|qa|wqa)!/.test(t)) return ctx.shell(bang[1], quiet(ctx));
  const other = /^(?:lua|luado)\s+([^]+)$/.exec(t);
  if (other?.[1]) return shapeProgram('lua', other[1], ctx).filter((e) => e.rule !== 'code.shape.unread');
  const py = /^(?:py|py3|python|python3|pyx)\s+([^]+)$/.exec(t);
  if (py?.[1]) return readCode('python', py[1], (c) => ctx.shell(c, quiet(ctx)));
  if (/\b(system(list)?|delete|writefile|jobstart|termopen|execute)\s*\(/.test(t)) return shapeProgram('vim', t, ctx).filter((e) => e.rule !== 'code.shape.unread');
  return [];
}

/** What an editor is told to do on its command line, in a script file or on standard input. */
export function editorCommands(name: string, texts: string[], ctx: EngineCtx, fileText: (path: string) => string | null): Effect[] {
  const out: Effect[] = [];
  const add = (list: Effect[]): void => {
    for (const e of list) out.push(e);
  };
  const lines = (text: string): void => {
    for (const l of firstOf(text.split('\n').filter((x) => /[!(]|^\s*:?(lua|py)/.test(x)), 200)) add(exLine(l, ctx));
  };
  if (VIMS.test(name) || name === 'ed') {
    let scripted = name === 'ed' || name === 'ex';
    for (let k = 0; k < texts.length; k++) {
      const t = texts[k] ?? '';
      if (/^(-c|--cmd|--command|-[a-zA-Z]*c)$/.test(t)) lines(texts[++k] ?? '');
      else if (t.startsWith('+')) lines(t.slice(1));
      else if (/^(-S|-s|-u)$/.test(t)) {
        const body = fileText(texts[k + 1] ?? '');
        if (body !== null) lines(body);
        if (t === '-s') scripted = true;
      } else if (t === '-' || t === '-es' || t === '-Es' || t === '-e') scripted = true;
    }
    if (scripted && ctx.stdinText !== null) lines(ctx.stdinText);
    return out;
  }
  if (name === 'emacs' || name === 'emacsclient') {
    const code: string[] = [];
    for (let k = 0; k < texts.length; k++) {
      const t = texts[k] ?? '';
      if (/^--?(eval|execute|e)$/.test(t)) code.push(texts[++k] ?? '');
      else if (/^--(eval|execute)=/.test(t)) code.push(t.slice(t.indexOf('=') + 1));
      else if (/^(-l|--load|--script|-script|-x)$/.test(t)) {
        const next = texts[++k] ?? '';
        const body = next === '/dev/stdin' ? ctx.stdinText : fileText(next);
        if (body !== null) code.push(body);
      }
    }
    if (code.length > 0) add(shapeProgram('emacs', code.join('\n'), ctx).filter((e) => e.rule !== 'code.shape.unread'));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* A client given every name a listing prints                           */
/* ------------------------------------------------------------------ */

interface Store {
  tool: RegExp;
  /** Words that take one entry away. */
  drop: RegExp;
  /** The listing covers everything: no pattern, no prefix. */
  all: (words: string[]) => boolean;
}

const words = (c: ShCommand): string[] => c.argv.slice(1).map((w) => w.text);

const STORES: Store[] = [
  {
    tool: /^(redis-cli|valkey-cli|keydb-cli|iredis|redli|kvrocks-cli)$/,
    drop: /^(del|unlink)$/i,
    all: (w) => {
      const scan = w.findIndex((t) => t === '--scan' || /^keys$/i.test(t));
      if (scan < 0) return false;
      const at = w.indexOf('--pattern');
      const pat = at >= 0 ? w[at + 1] ?? '*' : /^keys$/i.test(w[scan] ?? '') ? w[scan + 1] ?? '*' : '*';
      return /^\*+$/.test(pat);
    },
  },
  { tool: /^(etcdctl|etcdctl3)$/, drop: /^(del|rm)$/, all: (w) => (w.includes('--keys-only') || w.includes('ls')) && w.some((t) => t === '' || t === '/' || t === '--from-key' || t === 'ls') },
  { tool: /^consul$/, drop: /^delete$/, all: (w) => w[0] === 'kv' && w.includes('-keys') && !w.slice(2).some((t) => !t.startsWith('-') && t !== '/') },
  { tool: /^(rabbitmqctl|rabbitmqadmin)$/, drop: /^(delete_queue|delete|purge_queue|purge|delete_vhost|delete_exchange)$/, all: (w) => w.some((t) => /^list(_\w+)?$/.test(t)) },
  { tool: /^(memcached-tool|memccat|memcrm|memcls)$/, drop: /^\S/, all: () => true },
  { tool: /^(zkcli(\.sh)?|zookeeper-shell(\.sh)?|zkcli\.cmd)$/, drop: /^(rmr|deleteall|delete)$/, all: (w) => w.includes('ls') },
];

const NARROWS = /^(e|f|z)?grep$|^(rg|ag|head|tail|fzf|shuf|sample)$/;

/** The commands that list what this command is given: upstream of xargs, in `$(...)`, or behind the variable of a loop. */
function listing(argv: Word[], cmd: ShCommand, ctx: EngineCtx): ShCommand[] {
  if (ctx.listedBy && ctx.listedBy.length > 0) return ctx.listedBy;
  for (const s of cmd.subs) if (s.output === null && argv.some((w) => w.text.includes(s.raw))) return commandsOf(s.node);
  if (ctx.readVars.size > 0 && ctx.upstream.length > 0) {
    for (const w of argv) {
      const nm = /^"?\$\{?([A-Za-z_]\w*)\}?"?$/.exec(w.text)?.[1];
      if (nm && ctx.readVars.has(nm)) return ctx.upstream;
    }
  }
  return [];
}

/** `redis-cli --scan | xargs redis-cli del`: one by one, but all of them. */
export function wholeStore(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): Effect | null {
  const store = STORES.find((s) => s.tool.test(name));
  if (!store) return null;
  if (!argv.slice(1).some((w) => store.drop.test(w.text))) return null;
  const from = listing(argv, cmd, ctx);
  const lister = from.find((c) => store.tool.test(c.name));
  if (!lister || from.some((c) => NARROWS.test(c.name)) || !store.all(words(lister))) return null;
  return eff('db_destroy', 'stop', 'seams.store.every_entry', name, { target: 'every entry', mass: true, sure: false });
}

const SQL_LITERAL = /(['"])\s{0,99}((?:drop\s{1,99}(?:table|database|schema|view|index|user|role)(?:\s{1,99}if\s{1,99}exists)?|truncate(?:\s{1,99}table)?|delete\s{1,99}from|alter\s{1,99}table)\b[^'"]{0,80}?)\s{0,99}[`"]?\s{0,99}\1/i;

/** SQL that writes SQL: `select 'drop table ' || tablename from pg_tables | psql`. The statement it writes, for a listed name. */
export function writtenSql(cmds: ShCommand[]): string | null {
  for (const c of cmds) {
    for (const w of c.argv.slice(1)) {
      if (w.text.length > 20_000 || !/\bselect\b/i.test(w.text)) continue;
      const m = SQL_LITERAL.exec(w.text);
      if (m?.[2]) return `${m[2].trim()} listed_name;`;
    }
  }
  return null;
}

/** A word that stands for standard input. */
export function isStdin(text: string): boolean {
  return /^(-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(text);
}

/* ------------------------------------------------------------------ */
/* Commands carried in an option or a variable                          */
/* ------------------------------------------------------------------ */

/** Variables whose value a tool starts as a command. */
const STARTED_VARS = /^(GIT_SSH_COMMAND|GIT_PAGER|PAGER|MANPAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|LESSOPEN|LESSCLOSE|BROWSER|RSYNC_RSH|PROMPT_COMMAND)$/;

/** Commands a tool runs because an option says so: `tar --to-command`, `sed e`, `ssh -o ProxyCommand`, `less +!`, `make SHELL=`. */
export function carriedCommands(name: string, argv: Word[], cmd: ShCommand): string[] {
  const t = argv.map((w) => w.text);
  const out: string[] = [];
  const add = (s: string | undefined): void => {
    if (s && s.trim() !== '' && s.length < 8000 && out.length < 8) out.push(s);
  };
  // an option named for a command, holding one: `--on-exit='rm -rf x'`, `--post-hook='...'`
  for (const w of t.slice(1, 40)) add(/^--(?:[\w-]*-)?(?:command|cmd|exec|execute|program|hook|run|shell|script|pager|editor|on-\w+)=([^=\s]+\s.*)$/s.exec(w)?.[1]);
  for (const a of cmd.assigns) if (STARTED_VARS.test(a.name) && /\s/.test(a.value.text)) add(a.value.text);
  const after = (re: RegExp): void => {
    for (let k = 1; k < t.length; k++) {
      const m = re.exec(t[k] ?? '');
      if (m) add(m[1] !== undefined && m[1] !== '' ? m[1] : t[k + 1]);
    }
  };
  switch (name) {
    case 'tar': case 'gtar': case 'bsdtar':
      after(/^--(?:to-command|use-compress-program|rsh-command|info-script|new-volume-script)(?:=(.*))?$/s);
      for (const w of t) add(/^--checkpoint-action=exec=(.*)$/s.exec(w)?.[1]);
      break;
    case 'sed': case 'gsed':
      for (const w of t.slice(1, 12)) {
        // `1e command`, and `s/x/command/e`, which runs the line it made
        for (const line of w.split('\n').slice(0, 40)) add(/^(?:\d+|\$|\/[^/]{0,80}\/)?(?:,(?:\d+|\$))?\s*e\s+(\S.*)$/.exec(line.trimStart())?.[1]);
        const s = /^\s*(?:\d+|\$)?s([/|#,@!])((?:\\.|(?!\1)[^\\]){0,400})\1((?:\\.|(?!\1)[^\\]){1,800})\1[gpI0-9]*e/s.exec(w);
        if (s) add((s[3] ?? '').replace(/\\(.)/g, '$1'));
      }
      break;
    case 'npm': case 'pnpm':
      // a script written into the manifest, to be started by its name
      if (t[1] === 'pkg' && t[2] === 'set') for (const w of t.slice(3, 20)) add(/^scripts[.[][^=]{1,60}=(.*)$/s.exec(w)?.[1]);
      break;
    case 'zip':
      after(/^(?:-TT|--unzip-command)$/);
      break;
    case 'man':
      after(/^(?:-P|--pager)(?:=(.*))?$/s);
      break;
    case 'ssh': case 'scp': case 'sftp':
      for (const w of t) add(/^(?:-o)?\s*(?:ProxyCommand|LocalCommand|KnownHostsCommand)[=\s]+(.*)$/is.exec(w)?.[1]);
      break;
    case 'less': case 'more':
      for (const w of t) add(/^\+{1,2}!(.*)$/s.exec(w)?.[1]);
      break;
    case 'gdb': case 'lldb':
      for (let k = 1; k < t.length; k++) if (/^(-ex|-iex|-eval-command|--eval-command|-o|--one-line)$/.test(t[k - 1] ?? '')) add(/^\s*(?:shell|!|platform shell)\s*(.*)$/s.exec(t[k] ?? '')?.[1]);
      break;
    case 'make': case 'gmake': case 'mingw32-make':
      for (let k = 1; k < t.length; k++) {
        const w = t[k] ?? '';
        if (/^SHELL=.*\s-?\S/s.test(w)) add(w.slice(6));
        if (/^(-E|--eval)$/.test(t[k - 1] ?? '') || /^--eval=/.test(w)) add(/\$\(shell\s{1,99}([^]{1,2000})\)/.exec(w)?.[1]);
      }
      break;
    case 'kubectl': case 'oc': {
      // a debug container on a node holds the node's own disk under /host
      const at = t.indexOf('--');
      if (t[1] === 'debug' && at > 0 && t.slice(2, at).some((w) => /^nodes?\//.test(w))) add(argv.slice(at + 1).map((w) => w.raw).join(' ').replace(/^chroot\s+\/host\s+/, '').replace(/(^|[\s=])\/host(?=\/)/g, '$1'));
      break;
    }
    default:
      break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Whole things that go under words of their own                        */
/* ------------------------------------------------------------------ */

const PASSING = /(^|[/_.-])(te?mp|test|tests|testing|scratch|staging_tmp|\.trash)([/_.-]|$)/i;

/** `sed -i d *`: files edited in place down to nothing. */
export function emptiesFiles(name: string, argv: Word[]): Effect | null {
  if (!/^(g?sed|perl)$/.test(name)) return null;
  const t = argv.slice(1).map((w) => w.text);
  const pos = t.filter((w) => !w.startsWith('-'));
  // every line dropped from many files at once: `sed -i d $(git ls-files)`, `perl -i -ne '' *`
  const inPlace = t.some((w) => /^(-i\S*|--in-place\S*|-[a-z]*i[a-z]*)$/.test(w));
  const empties = (/^g?sed$/.test(name) && (pos[0] === 'd' || pos[0] === '1,$d')) || (name === 'perl' && inPlace && t.some((w, k) => w.trim() === '' && /^-[a-z]*n?e$/.test(t[k - 1] ?? '')) && !t.some((w) => /^-[a-z]*p/.test(w)));
  if (inPlace && empties) {
    const many = argv.slice(1).filter((w) => w.glob || (w.dynamic && /^["']?(\$\(|`)/.test(w.raw)));
    if (many.length > 0 || pos.length > 6) return eff('overwrite', 'stop', 'seams.files.emptied', name, { ...(many[0] ? { target: many[0].raw.slice(0, 80) } : {}), mass: true, sure: false });
  }
  return null;
}

/** Backups, remote file stores, rules that empty a bucket, a table read out and deleted row by row. */
export function wholeThing(name: string, argv: Word[], ctx: EngineCtx): Effect | null {
  const t = argv.slice(1).map((w) => w.text);
  const pos = t.filter((w) => !w.startsWith('-'));
  const stop = (kind: Effect['kind'], rule: string, target: string | undefined): Effect => eff(kind, 'stop', rule, name, { ...(target ? { target } : {}), mass: true, sure: false });
  if (t.some((w) => /^(--dry-run|-n|--help)$/.test(w))) return null;
  if (name === 'borg' && pos[0] === 'delete' && pos[1] && !pos[1].includes('::') && pos.length === 2 && !PASSING.test(pos[1])) return stop('delete', 'seams.backup.all', pos[1]);
  if (name === 'restic' && pos.includes('forget') && t.some((w, k) => /^--keep-\w+(=0)?$/.test(w) && (w.endsWith('=0') || t[k + 1] === '0')) && !t.some((w, k) => /^--keep-\w+$/.test(w) && /^[1-9]/.test(t[k + 1] ?? '')) && !t.some((w) => /^--keep-\w+=[1-9]/.test(w))) return stop('delete', 'seams.backup.all', 'every snapshot');
  const fsAt = (name === 'hdfs' && /^(dfs|fs)$/.test(pos[0] ?? '')) || (name === 'hadoop' && pos[0] === 'fs');
  if (fsAt && t.some((w) => /^-(rmr|rm)$/.test(w)) && (t.includes('-rmr') || t.some((w) => /^-[rR]$/.test(w)))) {
    const at = pos.slice(1).find((w) => !PASSING.test(w));
    if (at) return stop('delete', 'seams.remote_files.delete', at);
  }
  if ((name === 'databricks' && pos[0] === 'fs' && pos[1] === 'rm') || (name === 'dbfs' && pos[0] === 'rm')) {
    const at = pos.find((w) => /^(dbfs:)?\//.test(w));
    if (at && t.some((w) => /^(-r|--recursive)$/.test(w)) && !PASSING.test(at)) return stop('delete', 'seams.remote_files.delete', at);
  }
  // `sftp h <<< 'rm /srv/*'`, `smbclient //s/share -c 'deltree data'`: orders to a file server
  if (/^(sftp|psftp|ftp|lftp|ncftp|smbclient)$/.test(name)) {
    const orders = [ctx.stdinText ?? '', ...t.filter((_w, k) => /^(-c|-e|--command)$/.test(t[k - 1] ?? ''))].join('\n').slice(0, 4000);
    for (const line of orders.split(/[\n;]/).slice(0, 100)) {
      const m = /^\s*(rm|rmdir|del|delete|mdelete|mdel|mrm|deltree|rmtree|mirror)\s+(.{1,300})$/i.exec(line);
      if (!m) continue;
      const verb = (m[1] ?? '').toLowerCase();
      const at = (m[2] ?? '').trim();
      const all = verb === 'mirror' ? /--delete\b/.test(at) && /(^|\s)(-R|--reverse)\b/.test(at) : /^(deltree|rmtree)$/.test(verb) || /[*?]/.test(at) || /(^|\s)-\w*r/.test(at);
      if (all && !PASSING.test(at)) return stop('delete', 'seams.remote_files.delete', at.replace(/^(-\w+\s+)+/, ''));
    }
  }
  const said = t.join(' ').slice(0, 2000);
  if (name === 'hbase') {
    const m = /(?:^|[;\n])\s{0,20}(?:drop|truncate|truncate_preserve|drop_all)\s{1,20}["']([^"'\n]{1,100})["']/.exec((ctx.stdinText ?? '').slice(0, 4000));
    if (m) return stop('db_destroy', 'seams.store.drop', m[1]);
  }
  if (name === 'swift' && pos[0] === 'delete' && t.some((w) => /^(-a|--all)$/.test(w))) return stop('cloud_destroy', 'seams.remote_files.delete', 'every container');
  // the power of a machine, through its management port
  if (/^(ipmitool|racadm|esxcli|hponcfg|redfishtool|ilorest|wakeonlan-off)$/.test(name) && /\b(power\s(off|cycle|reset|soft|down)|system\sshutdown\s(poweroff|reboot)|serveraction\s(powerdown|hardreset|powercycle|graceshutdown)|racresetcfg|reset\s-?-?(forceoff|forcerestart|off))\b/i.test(said)) return stop('system', 'seams.machine.power', undefined);
  // the last full right on a cloud account taken away: nobody is left who can give it back
  if (/^(gcloud|az|aws)$/.test(name) && pos.some((w) => /^(remove-iam-policy-binding|detach-(user|role|group)-policy|delete)$/.test(w)) && (name !== 'az' || (pos.includes('role') && pos.includes('assignment')))) {
    const right = t.find((w) => /^(--role=)?(roles\/owner|Owner)$/.test(w) || /(^|\/)AdministratorAccess$/.test(w));
    if (right) return stop('perm', 'seams.access.full_right_removed', right.replace(/^--role=/, ''));
  }
  // links between branches here and there: every branch that is not here goes there too
  if (name === 'git' && pos[0] === 'push' && t.includes('--prune') && !pos.slice(2).some((w) => /^refs\/(heads|remotes)\/[\w-]+\//.test(w))) return { ...stop('git_destroy', 'seams.git.push_prune', pos[1] ?? 'origin'), harm: 'gray' };
  if (name === 'aws' && pos.some((w) => /^put-bucket-lifecycle/.test(w))) {
    const rule = t.find((w) => /"Expiration"/.test(w)) ?? '';
    if (/"Expiration"\s*:\s*\{\s*"Days"\s*:\s*([1-7])\s*\}/.test(rule) && /"(Filter|Prefix)"\s*:\s*(\{\s*\}|""|\{\s*"Prefix"\s*:\s*""\s*\})/.test(rule) && /"Status"\s*:\s*"Enabled"/.test(rule)) return stop('cloud_destroy', 'seams.bucket.expire_all', t[t.indexOf('--bucket') + 1]);
  }
  if (name === 'aws' && pos[0] === 'dynamodb' && pos[1] === 'delete-item') {
    const from = ctx.listedBy ?? ctx.upstream;
    if (from.some((c) => c.argv.some((w) => w.text === 'scan')) && !from.some((c) => c.argv.some((w) => w.text === '--filter-expression') || NARROWS.test(c.name))) return stop('db_destroy', 'seams.store.every_entry', 'every entry');
  }
  return null;
}
