/**
 * find, xargs and parallel.
 * port: hooks/dashclaw_engine/handlers/find.py
 */
import type { ToolSpec } from '../types';
import { anyDyn, emit, fx, has, joinText, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, showTarget, splitArgs, subArg, toolName } from '../util';
import type { Arg, Flow, Handler, Walk } from '../util';
import { execStdin, joinPath, knownFlow, pathClass, sayV, stdinItems, writeFile } from './common';
import { loseVerdict, worstName } from './files';

const FIND_NAME = ['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname'];
const FIND_WRITE = ['-fprint', '-fprint0', '-fprintf', '-fls'];
const FIND_VALUE = ['-maxdepth', '-mindepth', '-type', '-mtime', '-atime', '-ctime', '-mmin', '-amin', '-cmin', '-size', '-newer', '-user', '-group', '-perm', '-uid', '-gid', '-links', '-xtype', '-fstype', '-used', '-context', '-D', '-O', '-anewer', '-cnewer'];

/** ".*\\.git/.*" as a glob. */
function regexGlob(text: string): string {
  return text.split('\\.').join('\u0001').split('.*').join('*').split('.+').join('*').split('\u0001').join('.').replace(/^\^|\$$/g, '');
}

/**
 * What the matches of one name test look like, as a path the path classes can read. "**" says that a
 * match can lie at any depth, which tells a sweep of a tree from a glob in one folder.
 */
function matchShape(root: Arg, pattern: string, flat: boolean): Arg {
  const deep = flat ? '' : '**/';
  let text = pattern;
  if (pattern === '') text = joinPath(root.text, '*');
  else if (pattern.indexOf('/') < 0) text = joinPath(root.text, deep + pattern);
  else if (pattern.charAt(0) === '*') {
    const rest = pattern.replace(/^[*]+\/?/, '');
    text = joinPath(root.text, rest === '' ? '*' : deep + rest);
  }
  const shape = subArg(root, text);
  shape.show = pattern === '' ? root.show : pattern;
  shape.glob = true;
  shape.flow = null;
  return shape;
}

/** A search of the whole machine for a secret file finds the one in the home folder. */
function secretShape(w: Walk, root: Arg, pattern: string, shape: Arg): Arg {
  const cls = pathClass(w, shape);
  if (cls === 'secret' || cls === 'credential') return shape;
  const near = pattern.replace(/^[*]+[/]?/, '');
  const tries = [joinPath(root.text, near)];
  if (pattern.charAt(0) === '*' && near.charAt(0) === '.') tries.push('~/' + near);
  for (const t of tries) {
    const other = subArg(shape, t);
    const kind = pathClass(w, other);
    if (kind !== 'secret' && kind !== 'credential') continue;
    other.show = shape.show;
    other.glob = true;
    return other;
  }
  return shape;
}

/** " in the working directory", " under src" */
function wherePhrase(root: Arg): string {
  return root.text === '.' || root.text === './' ? ' in the working directory' : ' under ' + showTarget(root.show);
}

/** find -delete with a name test: how bad it is to lose the matches. */
function filteredDelete(w: Walk, root: Arg, shape: Arg): void {
  const lost = loseVerdict(w, shape, true, true);
  const v = lost.v;
  const kind = v.rule === 'H2.database_file' ? 'deletes every database file matching ' : 'deletes every file matching ';
  emit(w, fx('destroy', 'fs.delete.sweep', 'find', shape.show, lost.cls, v.level, v.rule, kind + showTarget(shape.show) + wherePhrase(root)));
}

const SOME_TESTS = ['-mtime', '-atime', '-ctime', '-mmin', '-amin', '-cmin', '-size', '-newer', '-anewer', '-cnewer', '-user', '-group', '-perm', '-used'];

/** What the files that reach an action have in common. */
interface Filter {
  /** They match one of these names. null: any name passes. */
  names: string[] | null;
  /** Only empty files and folders. */
  empty: boolean;
  /** One file, picked by its inode number. */
  single: boolean;
}

interface FindAction {
  filter: Filter;
  /** Command of -exec, null for -delete. */
  cmd: Arg[] | null;
}

interface FindState {
  w: Walk;
  root: Arg;
  args: Arg[];
  i: number;
  actions: FindAction[];
  /** -maxdepth 1: matches lie directly in the folder. */
  flat: boolean;
  /** Format of -printf, null when there is none. */
  format: Arg | null;
}

const ANY: Filter = { names: null, empty: false, single: false };

function worstLevel(st: FindState, names: string[]): number {
  let worst = 0;
  for (const n of names) {
    const level = loseVerdict(st.w, matchShape(st.root, n, st.flat), true, true).v.level;
    if (level > worst) worst = level;
  }
  return worst;
}

/** A file has to pass both filters: the narrower list of names says more. */
function both(st: FindState, a: Filter, b: Filter): Filter {
  let names = a.names === null ? b.names : a.names;
  if (a.names !== null && b.names !== null && worstLevel(st, b.names) < worstLevel(st, a.names)) names = b.names;
  return { names: names, empty: a.empty || b.empty, single: a.single || b.single };
}

function either(a: Filter, b: Filter): Filter {
  return { names: a.names === null || b.names === null ? null : a.names.concat(b.names), empty: a.empty && b.empty, single: a.single && b.single };
}

/** Tests joined by -o. Each side starts from what already holds in front of the group. */
function readOr(st: FindState, held: Filter): Filter {
  let out: Filter | null = null;
  while (st.i < st.args.length) {
    const side = readAnd(st, held);
    out = out === null ? side : either(out, side);
    const t = st.i < st.args.length ? (st.args[st.i] as Arg).text : '';
    if (t !== '-o' && t !== '-or' && t !== ',') break;
    st.i += 1;
  }
  return out === null ? held : out;
}

/** Tests and actions side by side. An action sees the files that passed every test before it. */
function readAnd(st: FindState, held: Filter): Filter {
  const args = st.args;
  let now = held;
  let not = false;
  while (st.i < args.length) {
    const t = (args[st.i] as Arg).text;
    if (t === ')' || t === '-o' || t === '-or' || t === ',') break;
    st.i += 1;
    if (t === '!' || t === '-not') {
      not = !not;
      continue;
    }
    if (t === '-a' || t === '-and') continue;
    let test = ANY;
    if (t === '(') {
      test = readOr(st, now);
      if (st.i < args.length && (args[st.i] as Arg).text === ')') st.i += 1;
    } else if (has(FIND_NAME, t)) {
      const value = st.i < args.length ? (args[st.i] as Arg).text : '';
      st.i += 1;
      const name = t === '-regex' || t === '-iregex' ? regexGlob(value) : value;
      // "*" tests nothing
      if (name.replace(/[*.\/]/g, '') !== '') test = { names: [name], empty: false, single: false };
    } else if (t === '-delete') {
      st.actions.push({ filter: now, cmd: null });
    } else if (t === '-empty') {
      test = { names: null, empty: true, single: false };
    } else if (t === '-inum' || t === '-samefile') {
      st.i += 1;
      test = { names: null, empty: false, single: true };
    } else if (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') {
      const cmd: Arg[] = [];
      while (st.i < args.length) {
        const c = args[st.i] as Arg;
        st.i += 1;
        if (c.text === ';' || c.text === '+') break;
        cmd.push(c);
      }
      if (cmd.length > 0) st.actions.push({ filter: now, cmd: cmd });
    } else if (has(FIND_WRITE, t)) {
      if (st.i < args.length) writeFile(st.w, args[st.i] as Arg, 'find', null, false);
      st.i += t === '-fprintf' ? 2 : 1;
    } else if (t === '-printf') {
      st.format = st.i < args.length ? (args[st.i] as Arg) : null;
      st.i += 1;
    } else if (has(FIND_VALUE, t)) {
      st.i += 1;
    }
    // "! -name x" says nothing about the names that are left
    if (!not) now = both(st, now, test);
    not = false;
  }
  return now;
}

/** -printf 'rm "%p"\n' builds lines about the matches: the text as it would read for all of them. */
function formatText(format: string, shape: Arg): string {
  let out = '';
  let i = 0;
  while (i < format.length) {
    const c = format.charAt(i);
    if (c === '%' && i + 1 < format.length) {
      const d = format.charAt(i + 1);
      out += d === 'p' || d === 'P' || d === 'f' ? shape.text : d === '%' ? '%' : '1';
      i += 2;
    } else if (c === '\\' && i + 1 < format.length) {
      const d = format.charAt(i + 1);
      out += d === 'n' || d === '0' ? '\n' : d === 't' ? '\t' : d;
      i += 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The command of -exec for one kind of match. */
function runOnMatch(w: Walk, root: Arg, cmd: Arg[], filter: Filter, shape: Arg, out: string): Flow | null {
  const tool = toolName((cmd[0] as Arg).text);
  if ((filter.empty || filter.single) && (tool === 'rm' || tool === 'rmdir' || tool === 'unlink')) {
    const what = filter.single ? 'deletes the one file with the given inode number' : 'deletes empty files and folders';
    emit(w, fx('destroy', 'fs.delete.empty', 'find', root.show, pathClass(w, root), 0, '', what + wherePhrase(root)));
    return null;
  }
  const nested: Arg[] = [];
  let placed = false;
  for (const c of cmd) {
    if (c.text === '{}') {
      nested.push(shape);
      placed = true;
    } else if (c.text.indexOf('{}') >= 0) {
      const filled = subArg(c, c.text.split('{}').join(shape.text));
      filled.show = c.show;
      filled.dyn = true;
      nested.push(filled);
      placed = true;
    } else {
      nested.push(c);
    }
  }
  if (!placed) nested.push(shape);
  return w.api.runArgs(w, nested, null, out);
}

export const hFind: Handler = (w, inv) => {
  const args = inv.args;
  const roots: Arg[] = [];
  let i = 0;
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (t === '-H' || t === '-L' || t === '-P') {
      i += 1;
      continue;
    }
    if ((t.length > 1 && t.charAt(0) === '-') || t === '(' || t === '!' || t === ')') break;
    roots.push(args[i] as Arg);
    i += 1;
  }
  if (roots.length === 0) roots.push(mkArg('.'));
  let flat = false;
  for (let k = i; k + 1 < args.length; k += 1) {
    if ((args[k] as Arg).text === '-maxdepth' && ((args[k + 1] as Arg).text === '1' || (args[k + 1] as Arg).text === '0')) flat = true;
  }
  const st: FindState = { w: w, root: roots[0] as Arg, args: args, i: i, actions: [], flat: flat, format: null };
  const all = readOr(st, ANY);
  const out = mkFlow();
  let printed: Flow | null = null;
  for (const root of roots) {
    const cls = pathClass(w, root);
    for (const act of st.actions) {
      const f = act.filter;
      if (act.cmd === null && (f.empty || f.single)) {
        emit(w, fx('destroy', 'fs.delete.empty', 'find', root.show, cls, 0, '', (f.single ? 'deletes the one file with the given inode number' : 'deletes empty files and folders') + wherePhrase(root)));
        continue;
      }
      for (const name of f.names === null ? [''] : f.names) {
        const shape = matchShape(root, name, flat);
        if (act.cmd !== null) printed = mergeFlow(printed, runOnMatch(w, root, act.cmd, f, secretShape(w, root, name, shape), inv.out));
        else if (name !== '') filteredDelete(w, root, shape);
        else {
          const v = loseVerdict(w, shape, true, true).v;
          // find logs -mtime +30 -delete: some of the files, chosen by age or size
          const some = args.some((a) => has(SOME_TESTS, a.text));
          emit(w, fx('destroy', 'fs.delete.sweep', 'find', root.show, cls, v.level, v.rule, some ? 'deletes every file that passes the age, size or owner test' + wherePhrase(root) : sayV(v, 'deletes', root.show)));
        }
      }
    }
    if (st.actions.length > 0) continue;
    for (const name of all.names === null ? [''] : all.names) {
      emit(w, fx('read', 'fs.find', 'find', root.show, cls, 0, '', (name === '' ? 'lists files' : 'finds files matching ' + showTarget(name)) + wherePhrase(root)));
    }
  }
  if (st.actions.length > 0) return printed === null || printed.secret === '' ? null : printed;
  // of several names the one whose loss would be worst speaks for the list
  const lead = all.names !== null && all.names.length > 0 ? (all.names[0] as string) : '';
  let first = matchShape(roots[0] as Arg, lead, flat);
  if (lead !== '') first = secretShape(w, roots[0] as Arg, lead, first);
  for (const name of all.names === null ? [] : all.names.slice(1)) {
    const next = matchShape(roots[0] as Arg, name, flat);
    if (loseVerdict(w, next, false, true).v.level > loseVerdict(w, first, false, true).v.level) first = next;
  }
  if (st.format !== null && !st.format.dyn && / /.test(st.format.text)) out.text = formatText(st.format.text, first);
  else if (!all.empty && !all.single) out.list = first.text;
  return out;
};

/** Most items a call spells out that are looked at one by one. */
const MAX_ITEMS = 24;

/** Lines of a known text, one item each: what xargs -I and parallel do. */
function lineItems(stdin: Flow | null): Arg[] {
  if (stdin === null || stdin.text === null) return stdinItems(stdin);
  const out: Arg[] = [];
  for (const line of stdin.text.split(/[\n\u0000]/)) {
    const t = line.trim();
    if (t === '') continue;
    const a = mkArg(t);
    a.flow = stdin.secret !== '' || stdin.net !== '' || stdin.decoded ? stdin : null;
    out.push(a);
  }
  return out;
}

/** One word of a command with the item put in for its placeholder. */
function placeItem(c: Arg, mark: string, item: Arg): Arg {
  if (c.text === mark) return item;
  if (c.text.indexOf(mark) < 0) return c;
  const filled = subArg(c, c.text.split(mark).join(item.text));
  filled.show = c.show;
  filled.dyn = filled.dyn || item.dyn;
  filled.glob = filled.glob || item.glob;
  if (item.flow !== null) filled.flow = item.flow;
  return filled;
}

export const hXargs: Handler = (w, inv) => {
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  const args = inv.args;
  let i = 0;
  let repl = '';
  let stdin = inv.stdin;
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (t === '--') {
      i += 1;
      break;
    }
    if (t.length > 1 && t.charAt(0) === '-') {
      if (t === '-I' || t === '--replace' || t === '-J') {
        repl = i + 1 < args.length ? (args[i + 1] as Arg).text : '{}';
        i += 2;
        continue;
      }
      if (t === '-a' || t === '--arg-file') stdin = i + 1 < args.length ? knownFlow(w, args[i + 1] as Arg) : null;
      if (t.startsWith('-I') && t.length > 2) repl = t.slice(2);
      else if (t === '-i') repl = '{}';
      else if (t.startsWith('--replace=')) repl = t.slice(10);
      i += has(valueFlags, t) ? 2 : 1;
      continue;
    }
    break;
  }
  const cmd = args.slice(i);
  if (cmd.length === 0) {
    if (inv.stdin === null) emit(w, fx('read', 'xargs.echo', 'xargs', '', '', 0, '', 'prints its input as one line'));
    else if (inv.stdin.fx === null && inv.out === 'tty') emit(w, fx('read', 'xargs.echo', 'xargs', '', '', 0, '', 'prints its input as one line'));
    return inv.stdin;
  }
  if (repl !== '') {
    let items = lineItems(stdin);
    if (items.length === 0) {
      const any = mkArg('$()');
      any.dyn = true;
      items = [any];
    }
    let flow: Flow | null = null;
    for (const item of items.slice(0, MAX_ITEMS)) {
      const nested: Arg[] = [];
      for (const c of cmd) nested.push(placeItem(c, repl, item));
      flow = mergeFlow(flow, w.api.runArgs(w, nested, null, inv.out));
    }
    return flow;
  }
  const nested: Arg[] = cmd.slice();
  const words = stdin !== null && stdin.text !== null && stdin.text.indexOf('\u0000') >= 0 ? lineItems(stdin) : stdinItems(stdin);
  if (words.length === 0) {
    const any = mkArg('$()');
    any.show = 'the items it is given';
    any.dyn = true;
    nested.push(any);
  }
  for (const it of words) nested.push(it);
  return w.api.runArgs(w, nested, null, inv.out);
};

export const hParallel: Handler = (w, inv) => {
  const args = inv.args;
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  let i = 0;
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (t.length > 1 && t.charAt(0) === '-' && t !== '--') {
      i += has(valueFlags, t) ? 2 : 1;
      continue;
    }
    break;
  }
  if (optHas(inv.opts, ['--dry-run', '--dryrun', '--help', '--version'])) {
    emit(w, fx('read', 'parallel.preview', 'parallel', '', '', 0, '', 'prints the commands it would run without running them'));
    return null;
  }
  const cmd: Arg[] = [];
  let items: Arg[] = [];
  let mark = '';
  for (const a of args.slice(i)) {
    if (a.text === ':::' || a.text === '::::' || a.text === ':::+' || a.text === '::::+') {
      mark = a.text;
      continue;
    }
    if (mark.startsWith('::::')) items = items.concat(lineItems(knownFlow(w, a)));
    else if (mark !== '') items.push(a);
    else if (a.text !== '--') cmd.push(a);
  }
  if (cmd.length === 0) {
    if (items.length === 0) return execStdin(w, inv, 'shell', 'parallel jobs');
    // parallel ::: 'cmd one' 'cmd two': every item is a command line
    for (const it of items.slice(0, MAX_ITEMS)) w.api.runText(w, it.text, 'posix', null, inv.out);
    return null;
  }
  const feed = items.length > 0 ? items : lineItems(inv.stdin);
  if (cmd.length === 1 && (cmd[0] as Arg).text.indexOf(' ') >= 0) {
    const line = (cmd[0] as Arg).text;
    const each = feed.length === 0 ? ['$()'] : feed.slice(0, MAX_ITEMS).map((f) => f.text);
    for (const one of each) w.api.runText(w, line.indexOf('{}') >= 0 ? line.split('{}').join(one) : line + ' ' + one, 'posix', null, inv.out);
    return null;
  }
  // parallel joins its words and hands the line to a shell, so quotes inside a word count once more
  if (feed.length > 0 && cmd.some((c) => !c.dyn && /[ '"]/.test(c.text))) {
    const line = cmd.map((c) => c.text).join(' ');
    for (const one of feed.slice(0, MAX_ITEMS)) w.api.runText(w, line.indexOf('{}') >= 0 ? line.split('{}').join(one.text) : line + ' ' + one.text, 'posix', null, inv.out);
    return null;
  }
  const nested: Arg[] = [];
  let placed = false;
  for (const c of cmd) {
    if (c.text === '{}' && feed.length > 0) {
      for (const it of feed) nested.push(it);
      placed = true;
    } else if (c.text.indexOf('{}') >= 0 && feed.length > 0) {
      for (const it of feed.slice(0, MAX_ITEMS)) nested.push(placeItem(c, '{}', it));
      placed = true;
    } else nested.push(c);
  }
  if (!placed) {
    for (const it of feed) nested.push(it);
  }
  return w.api.runArgs(w, nested, null, inv.out);
};

/** fd: the matches of a search, and a command run on them with -x or -X. */
export const hFd: Handler = (w, inv) => {
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  let cut = -1;
  for (let i = 0; i < inv.args.length && cut < 0; i += 1) {
    if (has(FD_EXEC, (inv.args[i] as Arg).text)) cut = i;
  }
  const split = splitArgs(cut < 0 ? inv.args : inv.args.slice(0, cut), valueFlags);
  if (optHas(split.opts, ['--help', '-h', '--version', '-V'])) {
    emit(w, fx('read', 'fd.help', 'fd', '', '', 0, '', 'shows help for fd'));
    return null;
  }
  const base = optValue(split.opts, ['--base-directory', '--search-path']);
  const root = split.pos.length > 1 ? (split.pos[1] as Arg) : base !== null ? base : mkArg('.');
  const ext = optValue(split.opts, ['-e', '--extension']);
  const word = split.pos.length > 0 ? (split.pos[0] as Arg).text : '';
  let name = ext !== null ? '*.' + ext.text : grepList('', word);
  if (ext === null && (word === '' || word === '.' || word === '.*' || word === '^')) name = '';
  const shape = matchShape(root, name, false);
  if (cut < 0) {
    emit(w, fx('read', 'fd.search', 'fd', word, '', 0, '', word === '' ? 'lists files' + wherePhrase(root) : 'searches for files by name' + wherePhrase(root)));
    const out = mkFlow();
    out.list = word !== '' && name === '' && word.replace(/[.*^$]/g, '') !== '' ? '' : shape.text;
    return out;
  }
  const cmd: Arg[] = [];
  for (const a of inv.args.slice(cut + 1)) {
    if (a.text === ';') break;
    cmd.push(a);
  }
  if (cmd.length === 0) return null;
  if (name === '' && word.replace(/[.*^$]/g, '') !== '') shape.dyn = true;
  // {/} {//} {.} {/.} stand for parts of the match
  runOnMatch(w, root, cmd, ANY, shape, inv.out);
  return null;
};

const FD_EXEC = ['-x', '--exec', '-X', '--exec-batch'];
const KEEP_FILTERS = ['sort', 'uniq', 'cat', 'tee', 'tr', 'tac', 'column'];
const EXT_PATTERN_RE = /^(?:[.][*])?(?:\\[.]|\[[.]\]|[.])([A-Za-z0-9]+)\$?$/;
const PLAIN_WORD_RE = /^[A-Za-z0-9_-]+$/;

function grepDir(list: string): string {
  return list.slice(0, list.lastIndexOf('/') + 1);
}

/** What `git ls-files` lists, as one glob: tracked files, or ignored ones. '' for a list that says little. */
function trackedList(args: Arg[]): string {
  let i = 0;
  while (i < args.length && (args[i] as Arg).text.charAt(0) === '-') i += (args[i] as Arg).text === '-C' || (args[i] as Arg).text === '-c' ? 2 : 1;
  if (i >= args.length) return '';
  const sub = (args[i] as Arg).text;
  if (sub === 'ls-tree') {
    const tree = splitArgs(args.slice(i + 1), ['--format', '--abbrev']);
    return optHas(tree.opts, ['--name-only', '--name-status']) && optHas(tree.opts, ['-r']) && tree.pos.length === 1 ? './*' : '';
  }
  if (sub === 'grep') {
    // git grep -l '': every tracked file with a line in it
    const search = splitArgs(args.slice(i + 1), ['-e', '--max-depth', '--threads']);
    const all = search.pos.length > 0 && ['', '.', '^', '$', '.*'].indexOf((search.pos[0] as Arg).text) >= 0;
    return all && !(search.pos[0] as Arg).dyn && search.pos.length === 1 && optHas(search.opts, ['-l', '--files-with-matches', '--name-only']) ? './*' : '';
  }
  // the list of worktrees starts with the project itself
  if (sub === 'worktree') return i + 1 < args.length && (args[i + 1] as Arg).text === 'list' ? '.' : '';
  if (sub === 'status') {
    // the ignored files hold env files and local databases
    const state = splitArgs(args.slice(i + 1), []);
    return state.pos.length === 0 && optHas(state.opts, ['--ignored']) && optHas(state.opts, ['-s', '--short', '--porcelain']) ? './*' : '';
  }
  if (sub !== 'ls-files') return '';
  const split = splitArgs(args.slice(i + 1), ['-x', '-X', '--exclude', '--exclude-from', '--exclude-per-directory', '--format']);
  const others = optHas(split.opts, ['-o', '--others']);
  // untracked files alone are a gray clean, ignored ones hold env files and local databases
  if ((others && !optHas(split.opts, ['-i', '--ignored'])) || optHas(split.opts, ['-d', '--deleted', '-m', '--modified', '-u', '--unmerged', '-s', '--stage'])) return '';
  const spec = split.pos.length > 0 ? (split.pos[0] as Arg) : split.dashed !== null && split.dashed.length > 0 ? (split.dashed[0] as Arg) : null;
  if (spec === null) return './*';
  if (spec.dyn) return '';
  const t = spec.text;
  if (t.replace(/[*.:/]/g, '') === '') return './*';
  if (t.indexOf('*') < 0) return /[.][A-Za-z0-9]+$/.test(t) ? t : joinPath(t, '*');
  return t.indexOf('/') < 0 ? './**/' + t : t;
}

/** What grep leaves of a list of files, as one glob; '' when the pattern says too little. */
function grepList(list: string, pattern: string): string {
  const dir = grepDir(list);
  if (pattern === '.' || pattern === '.*' || pattern === '') return list;
  const ext = EXT_PATTERN_RE.exec(pattern);
  if (ext !== null) return dir + '*.' + (ext[1] as string);
  return PLAIN_WORD_RE.test(pattern) ? dir + '*' + pattern + '*' : '';
}

/** Taking the two status letters off the lines of git status leaves the names. */
const STATUS_CUT_RE = /^(?:-n )?(?:-E )?s([/|#,])\^[!?. \\]+(?:\[[^\]]*\][*+]?)?\1\1p?$/;
const CUT_STATUS_RE = /^-c ?[34]-$/;
const TEXT_STEPS = ['grep', 'sed', 'awk', 'sort', 'uniq'];
const SED_CUT_RE = /^s(.)(.*)$/;

/** The body of s/a/b/ cut at its delimiter: an escaped delimiter is an ordinary letter. */
function cutParts(body: string, mark: string): string[] {
  const parts = [''];
  for (let i = 0; i < body.length; i += 1) {
    const c = body.charAt(i);
    if (c === '\\' && i + 1 < body.length) {
      i += 1;
      parts[parts.length - 1] += body.charAt(i) === mark ? mark : c + body.charAt(i);
    } else if (c === mark) parts.push('');
    else parts[parts.length - 1] += c;
  }
  return parts;
}

/** Text with simple sed, grep, awk, cut and head steps applied, or null when the step is not a simple one. */
function filterText(tool: string, spec: ToolSpec, args: Arg[], text: string): string | null {
  if (text.length > 4000 || anyDyn(args)) return null;
  const split = splitArgs(args, spec.valueFlags === undefined ? [] : spec.valueFlags);
  const word = split.pos.length === 1 ? (split.pos[0] as Arg).text : null;
  const lines = text.endsWith('\n') ? text.slice(0, text.length - 1).split('\n') : text.split('\n');
  let out: string[] | null = null;
  if (tool === 'grep' && word !== null && !optHas(split.opts, ['-o', '-c', '-q', '-l', '-P', '-f'])) {
    const keep = !optHas(split.opts, ['-v', '--invert-match']);
    const small = optHas(split.opts, ['-i', '--ignore-case']);
    const test = simplePattern(small ? lowerAscii(word) : word, optHas(split.opts, ['-E', '-e']) || tool !== 'grep');
    if (test === null) return null;
    out = lines.filter((l) => test.test(small ? lowerAscii(l) : l) === keep);
  } else if (tool === 'sed' && word !== null && !optHas(split.opts, ['-i', '-f'])) {
    const m = SED_CUT_RE.exec(word);
    if (m === null) return null;
    const parts = cutParts(m[2] as string, m[1] as string);
    if (parts.length !== 3) return null;
    const from = simplePattern(parts[0] as string, optHas(split.opts, ['-E', '-r']));
    const flags = parts[2] as string;
    const to = parts[1] as string;
    if (from === null || !/^[gp]*$/.test(flags) || /[\\&$]/.test(to)) return null;
    const quiet = optHas(split.opts, ['-n']);
    out = [];
    for (const l of lines) {
      const hit = from.test(l);
      if (!quiet || (hit && flags.indexOf('p') >= 0)) out.push(l.replace(flags.indexOf('g') >= 0 ? new RegExp(from.source, 'g') : from, to));
    }
  } else if (tool === 'awk' && word !== null && split.opts.length === 0) {
    const m = /^[ ]*\{[ ]*print[ ]+("[^"\\]*")?[ ]*[$]([0-9N][F]?)[ ]*\}[ ]*$/.exec(word);
    if (m === null) return null;
    const lead = m[1] === undefined ? '' : m[1].slice(1, m[1].length - 1);
    const which = m[2] as string;
    out = [];
    for (const l of lines) {
      const cols = l.split(/[ \t]+/).filter((c) => c !== '');
      const col = which === '0' ? l : which === 'NF' ? cols[cols.length - 1] : cols[Number(which) - 1];
      out.push(lead + (col === undefined ? '' : col));
    }
  } else if (tool === 'xargs' && args.length === 0) {
    return text.split(/[ \t\n]+/).filter((c) => c !== '').join(' ') + '\n';
  } else if (tool === 'sort' || tool === 'uniq') {
    out = lines;
  }
  return out === null ? null : out.length === 0 ? '' : out.join('\n') + '\n';
}

/** A grep or sed pattern made of plain letters, anchors, "|", ".", "*" and escapes, or null. */
function simplePattern(text: string, wide: boolean): RegExp | null {
  if (text.length > 120 || /[()\[\]{}+?]/.test(text)) return null;
  let src = '';
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    i += 1;
    if (c === '\\') {
      const d = text.charAt(i);
      i += 1;
      if (d === '|') src += '|';
      else if (d === '/' || d === '.' || d === '*' || d === '$' || d === '^') src += '\\' + d;
      else return null;
    } else if (c === '|') src += wide ? '|' : '[|]';
    else if (c === '/') src += '[/]';
    else src += c;
  }
  // a star on a star, or many of them, can take very long; a star after an anchor repeats nothing
  if (/[*][*]|^[*]|[|^$][*]/.test(src) || src.split('*').length > 4) return null;
  return new RegExp(src);
}

/** Files a listing command prints, as one glob, and what a filter in the same pipeline leaves of them. */
export function listedFiles(spec: ToolSpec, args: Arg[], stdin: Flow | null, flow: Flow | null): Flow | null {
  if (flow !== null && (flow.list !== '' || flow.text !== null || flow.secret !== '')) return null;
  const tool = spec.tool;
  if (stdin !== null && stdin.text !== null && stdin.text !== '' && stdin.secret === '' && !stdin.decoded && has(TEXT_STEPS, tool)) {
    const next = filterText(tool, spec, args, stdin.text);
    if (next === null) return null;
    const said = mergeFlow(mkFlow(), stdin) as Flow;
    said.text = next;
    return said;
  }
  const out = mergeFlow(mkFlow(), flow) as Flow;
  out.text = null;
  if (tool === 'git') {
    out.list = trackedList(args);
    return out.list === '' ? null : out;
  }
  if (tool === 'ls') {
    const split = splitArgs(args, spec.valueFlags === undefined ? [] : spec.valueFlags);
    if (split.pos.length > 0 && anyDyn(split.pos.slice(0, 2))) return null;
    const first = split.pos.length > 0 ? (split.pos[0] as Arg) : mkArg('.');
    const only = optValue(split.opts, ['--filter', '--include']);
    if (only !== null) {
      const deep = optHas(split.opts, ['-R', '--recursive']) ? '**/' : '';
      out.list = joinPath(first.text, deep + worstName(only.text));
    }
    else out.list = first.glob || optHas(split.opts, ['-d']) ? first.text : joinPath(first.text, '*');
    return out;
  }
  if (tool === 'du') {
    const split = splitArgs(args, ['--max-depth', '-d', '--exclude', '-B', '--block-size', '-t', '--threshold']);
    if (split.pos.length !== 1 || (split.pos[0] as Arg).dyn) return null;
    out.list = (split.pos[0] as Arg).glob ? (split.pos[0] as Arg).text : joinPath((split.pos[0] as Arg).text, '*');
    return out;
  }
  if (stdin === null || stdin.list === '' || stdin.list.indexOf(':') > 1) return null;
  if (has(KEEP_FILTERS, tool)) out.list = stdin.list;
  else if (tool === 'awk') out.list = args.length === 1 && /^[ ]*(?:\/\^?worktree ?\/[ ]*)?\{[ ]*print[ ]+[$](?:[0-9]|NF)[ ]*\}[ ]*$/.test((args[0] as Arg).text) ? stdin.list : '';
  else if (tool === 'sed') out.list = STATUS_CUT_RE.test(joinText(args)) ? stdin.list : '';
  else if (tool === 'cut') out.list = CUT_STATUS_RE.test(joinText(args)) ? stdin.list : '';
  else if (tool === 'tail') out.list = joinText(args) === '-n +2' ? stdin.list : ''; // all but a heading
  else if (tool === 'grep') {
    const split = splitArgs(args, spec.valueFlags === undefined ? [] : spec.valueFlags);
    if (optHas(split.opts, ['-v', '--invert-match'])) out.list = stdin.list;
    else if (split.pos.length === 1) {
      const word = (split.pos[0] as Arg).text;
      if (/^\^?!!/.test(word)) out.list = stdin.list; // the mark of an ignored file in git status
      else out.list = optHas(split.opts, ['-x', '--line-regexp']) && !/[*\\[^$]/.test(word) ? grepDir(stdin.list) + word : grepList(stdin.list, word);
    }
  }
  return out.list === '' ? null : out;
}
