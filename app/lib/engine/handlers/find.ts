/**
 * find, xargs and parallel.
 * port: hooks/dashclaw_engine/handlers/find.py
 */
import type { Level } from '../types';
import { baseName, emit, fx, has, mkArg, mkFlow, sayT, showTarget, subArg } from '../util';
import type { Arg, Handler } from '../util';
import { deleteVerdict, execStdin, joinPath, pathClass, sayV, stdinItems } from './common';

const FIND_NAME = ['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname'];
const FIND_VALUE = ['-maxdepth', '-mindepth', '-type', '-mtime', '-atime', '-ctime', '-mmin', '-amin', '-cmin', '-size', '-newer', '-user', '-group', '-perm', '-printf', '-fprint', '-fprintf', '-fls', '-uid', '-gid', '-links', '-inum', '-samefile', '-xtype', '-fstype', '-used', '-context', '-D', '-O', '-anewer', '-cnewer'];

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
  let pattern = '';
  let del = false;
  let emptyOnly = false;
  const execs: Arg[][] = [];
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    i += 1;
    if (has(FIND_NAME, t)) {
      if (i < args.length && pattern === '') pattern = (args[i] as Arg).text;
      i += 1;
    } else if (t === '-delete') {
      del = true;
    } else if (t === '-empty') {
      emptyOnly = true;
    } else if (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') {
      const cmd: Arg[] = [];
      while (i < args.length) {
        const c = args[i] as Arg;
        i += 1;
        if (c.text === ';' || c.text === '+') break;
        cmd.push(c);
      }
      execs.push(cmd);
    } else if (has(FIND_VALUE, t)) {
      i += 1;
    }
  }
  const out = mkFlow();
  for (const root of roots) {
    const cls = pathClass(w, root);
    // what the matches look like, as one path the path classes can read
    const leaf = pattern === '' ? '*' : pattern.indexOf('/') >= 0 ? baseName(pattern) : pattern;
    const shape = subArg(root, joinPath(root.text, leaf));
    shape.show = pattern === '' ? root.show : pattern + ' under ' + root.show;
    shape.glob = true;
    shape.flow = null;
    if (out.list === '') out.list = shape.text;
    if (del) {
      if (emptyOnly) {
        emit(w, fx('destroy', 'fs.delete.empty', 'find', root.show, cls, 0, '', sayT('deletes empty files and folders under {target}', root.show)));
      } else if (pattern === '') {
        const v = deleteVerdict(cls, true, true, true, root.text);
        emit(w, fx('destroy', 'fs.delete.sweep', 'find', root.show, cls, v.level, v.rule, sayV(v, 'deletes', root.show)));
      } else {
        const pcls = pathClass(w, shape);
        const wideRoot = cls === 'root' || cls === 'system' || cls === 'home';
        const cheap = pcls === 'regenerable' || pcls === 'temp' || cls === 'temp' || cls === 'regenerable';
        const guarded = pcls === 'guard' || pcls === 'startup' || pcls === 'credential';
        const level: Level = wideRoot ? 2 : cheap ? 0 : guarded ? 2 : 1;
        const rule = level === 2 ? (wideRoot ? 'H1.sweep' : 'H6.' + pcls) : level === 1 ? 'G.filtered_sweep' : '';
        emit(w, fx('destroy', 'fs.delete.sweep', 'find', shape.show, wideRoot ? cls : pcls, level, rule, 'deletes every file matching ' + showTarget(pattern) + ' under ' + showTarget(root.show)));
      }
    }
    for (const cmd of execs) {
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
      w.api.runArgs(w, nested, null, inv.out);
    }
    if (!del && execs.length === 0) {
      emit(w, fx('read', 'fs.find', 'find', root.show, cls, 0, '', pattern === '' ? sayT('lists files under {target}', root.show) : 'finds files matching ' + showTarget(pattern) + ' under ' + showTarget(root.show)));
    }
  }
  return del || execs.length > 0 ? null : out;
};

export const hXargs: Handler = (w, inv) => {
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  const args = inv.args;
  let i = 0;
  let repl = '';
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
      if (t.startsWith('-I') && t.length > 2) repl = t.slice(2);
      else if (t === '-i') repl = '{}';
      else if (t.startsWith('--replace=')) repl = t.slice(10);
      i += has(valueFlags, t) ? 2 : 1;
      continue;
    }
    break;
  }
  const cmd = args.slice(i);
  const items = stdinItems(inv.stdin);
  if (cmd.length === 0) {
    if (inv.stdin === null) emit(w, fx('read', 'xargs.echo', 'xargs', '', '', 0, '', 'prints its input as one line'));
    else if (inv.stdin.fx === null && inv.out === 'tty') emit(w, fx('read', 'xargs.echo', 'xargs', '', '', 0, '', 'prints its input as one line'));
    return inv.stdin;
  }
  const nested: Arg[] = [];
  if (repl !== '') {
    const item = items.length > 0 ? (items[0] as Arg) : mkArg('$()');
    if (items.length === 0) item.dyn = true;
    for (const c of cmd) {
      if (c.text === repl) nested.push(item);
      else if (c.text.indexOf(repl) >= 0) {
        const filled = subArg(c, c.text.split(repl).join(item.text));
        filled.show = c.show;
        filled.dyn = filled.dyn || item.dyn;
        filled.glob = filled.glob || item.glob;
        if (item.flow !== null) filled.flow = item.flow;
        nested.push(filled);
      } else nested.push(c);
    }
  } else {
    for (const c of cmd) nested.push(c);
    if (items.length === 0) {
      const any = mkArg('$()');
      any.show = 'the items it is given';
      any.dyn = true;
      nested.push(any);
    }
    for (const it of items) nested.push(it);
  }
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
  const cmd: Arg[] = [];
  const items: Arg[] = [];
  let inItems = false;
  for (const a of args.slice(i)) {
    if (a.text === ':::' || a.text === '::::' || a.text === ':::+') {
      inItems = true;
      continue;
    }
    if (inItems) items.push(a);
    else if (a.text !== '--') cmd.push(a);
  }
  if (cmd.length === 0) {
    return execStdin(w, inv, 'shell', 'parallel jobs');
  }
  const feed = items.length > 0 ? items : stdinItems(inv.stdin);
  if (cmd.length === 1 && (cmd[0] as Arg).text.indexOf(' ') >= 0) {
    const item = feed.length > 0 ? (feed[0] as Arg).text : '$()';
    w.api.runText(w, (cmd[0] as Arg).text.split('{}').join(item), 'posix', null, inv.out);
    return null;
  }
  const nested: Arg[] = [];
  let placed = false;
  for (const c of cmd) {
    if (c.text === '{}' && feed.length > 0) {
      for (const it of feed) nested.push(it);
      placed = true;
    } else nested.push(c);
  }
  if (!placed) {
    for (const it of feed) nested.push(it);
  }
  return w.api.runArgs(w, nested, null, inv.out);
};
