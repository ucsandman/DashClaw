/**
 * Guard engine, Windows readers: cmd.exe.
 *
 * Lines, `&` `&&` `||` `|`, `^` escapes, `%VAR%` and `!VAR!`, `set`, `for`
 * loops with their bodies, `if`, `call`, `start`, redirects. Each simple
 * command goes to the program table in native.ts.
 */
import { firstOf, more } from '../work';
import type { Effect } from '../types';
import { hasGlob } from '../targets';
import { viaShell, OTHER_SCRIPT, baseName, downloadRun, eff, envValue, MAX_TEXT, spend, isSecretTaint, readFile, sendEffect, toolName, writeEffect, type Session, type Taint, type Val } from './common';
import { isNetTool, readProgram } from './native';

interface CmdState {
  s: Session;
  vars: Map<string, Val>;
  loop: Map<string, Val>;
  out: Effect[];
}

/** Split at any of `ops` found outside quotes and parentheses. Longer operators first. */
function splitTop(text: string, ops: string[]): Array<{ text: string; op: string }> {
  const parts: Array<{ text: string; op: string }> = [];
  let depth = 0;
  let quote = false;
  let cur = '';
  let prevOp = '';
  for (let k = 0; k < text.length; k++) {
    const c = text.charAt(k);
    if (c === '^' && !quote && k + 1 < text.length) {
      cur += c + text.charAt(k + 1);
      k++;
      continue;
    }
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth++;
    else if (!quote && c === ')' && depth > 0) depth--;
    if (!quote && depth === 0 && (c === '&' || c === '|')) {
      const op = ops.find((o) => text.startsWith(o, k));
      // `2>&1` and `>&2` are redirects, not separators
      if (op && !(op === '&' && /[<>]$/.test(cur))) {
        parts.push({ text: cur, op: prevOp });
        prevOp = op;
        cur = '';
        k += op.length - 1;
        continue;
      }
    }
    cur += c;
  }
  parts.push({ text: cur, op: prevOp });
  return parts;
}

function matchingParen(text: string, open: number): number {
  let depth = 0;
  let quote = false;
  for (let k = open; k < text.length; k++) {
    const c = text.charAt(k);
    if (c === '^' && !quote) {
      k++;
      continue;
    }
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth++;
    else if (!quote && c === ')') {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/** Words of one command: quotes removed, `^` escapes applied. */
function words(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = false;
  let any = false;
  for (let k = 0; k < text.length; k++) {
    const c = text.charAt(k);
    if (c === '"') {
      quote = !quote;
      any = true;
      continue;
    }
    if (!quote && c === '^' && k + 1 < text.length) {
      cur += text.charAt(++k);
      any = true;
      continue;
    }
    if (!quote && /\s/.test(c)) {
      if (any) out.push(cur);
      cur = '';
      any = false;
      continue;
    }
    cur += c;
    any = true;
  }
  if (any) out.push(cur);
  return out;
}

interface Expanded {
  text: string;
  many: Val | null;
  taint?: Taint;
}

function expand(text: string, st: CmdState): Expanded {
  let many: Val | null = null;
  let taint: Taint | undefined;
  const note = (v: Val): string => {
    if (v.many) many = v;
    if (v.taint) taint = v.taint;
    return v.text;
  };
  let t = text;
  // loop variables: %%i, %i, %%~nxi
  if (st.loop.size > 0) {
    t = t.replace(/%%?(?:~[fdpnxsatz$]*)?([A-Za-z0-9])/g, (m, name: string) => {
      const v = st.loop.get(name);
      if (!v) return m;
      return note(v);
    });
  }
  t = t.replace(/%~[dps]*0/g, '.\\').replace(/\.\\\\/g, '.\\');
  const lookup = (name: string): string | null => {
    const set = st.vars.get(name.toLowerCase());
    if (set) return note(set);
    return envValue(name);
  };
  const sub = (whole: string, name: string, mod: string | undefined): string => {
    const base = lookup(name);
    if (/^(temp|tmp)$/i.test(name) && !st.vars.has(name.toLowerCase())) return '%TEMP%';
    if (base === null) return whole;
    if (!mod) return base;
    const sl = /^~(-?\d+)(?:,(-?\d+))?$/.exec(mod);
    if (sl) {
      let from = Number(sl[1]);
      if (from < 0) from = Math.max(0, base.length + from);
      const len = sl[2] === undefined ? base.length : Number(sl[2]);
      return len < 0 ? base.slice(from, base.length + len) : base.substr(from, len);
    }
    const rp = /^([^=]+)=(.*)$/.exec(mod);
    if (rp) return base.split(rp[1] ?? '').join(rp[2] ?? '');
    return base;
  };
  for (let pass = 0; pass < 3; pass++) {
    const before = t;
    t = t.replace(/%([A-Za-z_][\w()]*)(?::([^%]+))?%/g, (m, n: string, mod: string | undefined) => sub(m, n, mod));
    t = t.replace(/!([A-Za-z_][\w()]*)(?::([^!]+))?!/g, (m, n: string, mod: string | undefined) => sub(m, n, mod));
    if (t === before || t.length > MAX_TEXT) break;
  }
  return { text: t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t, many, taint };
}

/** Pull redirects out of a command. */
function redirects(text: string): { rest: string; reds: Array<{ op: string; target: string }> } {
  const reds: Array<{ op: string; target: string }> = [];
  let rest = '';
  let quote = false;
  for (let k = 0; k < text.length; k++) {
    const c = text.charAt(k);
    if (c === '^' && !quote && k + 1 < text.length) {
      rest += c + text.charAt(k + 1);
      k++;
      continue;
    }
    if (c === '"') quote = !quote;
    if (!quote && (c === '>' || c === '<')) {
      // an fd number just before belongs to the redirect
      if (/(^|\s)\d$/.test(rest)) rest = rest.slice(0, -1);
      let op = c;
      if (text.charAt(k + 1) === '>') {
        op = '>>';
        k++;
      }
      if (text.charAt(k + 1) === '&') {
        k += 2;
        while (k < text.length && /\d/.test(text.charAt(k))) k++;
        k--;
        continue;
      }
      let j = k + 1;
      while (j < text.length && /\s/.test(text.charAt(j))) j++;
      let target = '';
      let q = false;
      for (; j < text.length; j++) {
        const d = text.charAt(j);
        if (d === '"') {
          q = !q;
          continue;
        }
        if (!q && (/\s/.test(d) || d === '>' || d === '<' || d === '&' || d === '|')) break;
        target += d;
      }
      reds.push({ op, target });
      k = j - 1;
      continue;
    }
    rest += c;
  }
  return { rest, reds };
}

function quotedFirst(text: string): boolean {
  return text.trimStart().startsWith('"');
}

function setItems(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|([^\s,;]+)/g;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(text)) !== null && more(guard++, 64)) out.push(m[1] ?? m[2] ?? '');
  return out;
}

function readFor(text: string, st: CmdState, stdin: Val | null): Val | null {
  let rest = text.replace(/^for\s+/i, '');
  let mode = '';
  let root = '';
  let opts = '';
  for (let guard = 0; more(guard, 6); guard++) {
    const f = /^\/([a-zA-Z])\s+/.exec(rest);
    if (!f) break;
    mode = (f[1] ?? '').toLowerCase();
    rest = rest.slice(f[0].length);
    if (mode === 'f') {
      const o = /^"([^"]*)"\s+/.exec(rest);
      if (o) {
        opts = o[1] ?? '';
        rest = rest.slice(o[0].length);
      }
    } else if (mode === 'r') {
      const o = /^("([^"]*)"|(?!%)(\S+))\s+(?=%)/.exec(rest);
      if (o) {
        root = o[2] ?? o[3] ?? '';
        rest = rest.slice(o[0].length);
      }
    }
  }
  const v = /^%%?([A-Za-z0-9])\s+in\s*/i.exec(rest);
  if (!v) {
    st.s.seen.missed = true;
    return readSeq(rest, st, stdin);
  }
  const name = v[1] ?? 'i';
  rest = rest.slice(v[0].length);
  const open = rest.indexOf('(');
  const close = open >= 0 ? matchingParen(rest, open) : -1;
  if (open !== 0 || close < 0) {
    st.s.seen.missed = true;
    return null;
  }
  st.s.seen.read++;
  const set = expand(rest.slice(1, close), st).text.trim();
  const body = rest.slice(close + 1).replace(/^\s*do\s+/i, '');
  const bound: Val[] = [];
  if (mode === 'f') {
    const usebackq = /usebackq/i.test(opts);
    const cmdText = usebackq ? /^`([\s\S]*)`$/.exec(set) : /^'([\s\S]*)'$/.exec(set);
    if (cmdText) {
      const inner = cmdText[1] ?? '';
      const got = readSeq(inner, st, null);
      const d = /^\s*dir\b(.*)$/i.exec(inner);
      if (d) {
        const w = words(d[1] ?? '');
        const path = w.find((a) => !/^\/[a-z]/i.test(a)) ?? '.';
        const isFolder = !hasGlob(path) && !/\.[A-Za-z0-9]{1,6}$/.test(path);
        bound.push({ text: isFolder ? path.replace(/[\\/]+$/, '') + '\\*' : path, dyn: false, many: true, deep: w.some((a) => /^\/s$/i.test(a)) });
      } else bound.push({ text: '', dyn: true, many: true, taint: got?.taint });
    } else if (/^"[\s\S]*"$/.test(set) && !usebackq) bound.push({ text: set.slice(1, -1), dyn: false });
    else {
      const file = set.replace(/^"|"$/g, '');
      // each line of the file is run as it stands
      if (/^\s*[(@]*\s*(call\s+|start\s+|cmd\s+\/c\s+)?"?%%?[~\w]/i.test(body)) st.s.seen.missed = true;
      const r = readFile(file, 'for', 'win.cmd.for_file');
      st.out.push(r.effect);
      bound.push({ text: '', dyn: true, taint: r.taint });
    }
  } else if (mode === 'l') bound.push({ text: '1', dyn: true });
  else {
    const items = setItems(set);
    for (const it of firstOf(items, 400)) {
      if (mode === 'r') bound.push({ text: (root || '.').replace(/[\\/]+$/, '') + '\\' + it, dyn: false, many: true, deep: true });
      else if (mode === 'd') bound.push({ text: it, dyn: false, many: true });
      else bound.push({ text: it, dyn: false, many: hasGlob(it) });
    }
    if (items.length === 0 && mode === 'r') bound.push({ text: (root || '.') + '\\*', dyn: false, many: true, deep: true });
  }
  let last: Val | null = null;
  for (const b of bound) {
    const prev = st.loop.get(name);
    st.loop.set(name, b);
    last = readSeq(body, st, null);
    if (prev) st.loop.set(name, prev);
    else st.loop.delete(name);
  }
  return last;
}

function readIf(text: string, st: CmdState, stdin: Val | null): Val | null {
  const m = /^if\s+(?:\/i\s+)?(?:not\s+)?(?:exist\s+(?:"[^"]*"|\S+)|defined\s+\S+|errorlevel\s+\S+|cmdextversion\s+\S+|(?:"[^"]*"|[^\s=]+)\s*(?:==|\s(?:equ|neq|lss|leq|gtr|geq)\s)\s*(?:"[^"]*"|[^\s(]+))\s*([\s\S]*)$/i.exec(text);
  if (!m) return readSeq(text.replace(/^if\s+/i, '').replace(/^[^(]*?(?=\()/, ''), st, stdin);
  const body = (m[1] ?? '').trim();
  if (body.startsWith('(')) {
    const close = matchingParen(body, 0);
    if (close > 0) {
      let last = readSeq(body.slice(1, close), st, stdin);
      const tail = body.slice(close + 1).trim();
      const e = /^else\s*([\s\S]*)$/i.exec(tail);
      if (e && (e[1] ?? '').trim()) last = readSeq(e[1] ?? '', st, stdin);
      else if (tail) last = readSeq(tail, st, stdin);
      return last;
    }
  }
  return readSeq(body, st, stdin);
}

/** One command with no separators left in it. */
function readStage(raw: string, st: CmdState, stdin: Val | null): Val | null {
  let text = raw.trim().replace(/^@+\s*/, '');
  if (!text) return stdin;
  if (!spend(st.s, text)) return null;
  if (/^(rem(\s|$)|::)/i.test(text) || /^:[A-Za-z_]/.test(text)) {
    st.s.seen.read++;
    return null;
  }
  if (text.startsWith('(')) {
    const close = matchingParen(text, 0);
    if (close > 0) {
      const out = readSeq(text.slice(1, close), st, stdin);
      const tail = redirects(text.slice(close + 1));
      for (const r of tail.reds) if (r.op !== '<') pushWrite(st, expand(r.target, st).text, r.op, out, 'cmd');
      return out;
    }
  }
  if (/^for\s/i.test(text)) return readFor(text, st, stdin);
  if (/^if\s/i.test(text)) return readIf(text, st, stdin);
  if (/^else\b/i.test(text)) return readSeq(text.replace(/^else\s*/i, ''), st, stdin);

  const red = redirects(text);
  const ex = expand(red.rest, st);
  text = ex.text;
  st.s.budget.c -= text.length;
  let input = stdin;
  for (const r of red.reds) {
    if (r.op !== '<') continue;
    const file = expand(r.target, st).text;
    const rf = readFile(file, 'cmd', 'win.cmd.stdin_file');
    if (rf.taint) st.out.push(rf.effect);
    input = { text: '', dyn: true, taint: rf.taint, out: true, ...(rf.taint ? {} : { file }) };
  }
  const w = words(text);
  let out: Val | null = null;
  const first = w[0] ?? '';
  const name = toolName(first);
  const args = w.slice(1);
  const lead = /^([A-Za-z]+)([./\\].*)$/.exec(first);
  // `rd/s/q folder`: the switches sit against the name
  const glued = /^(rd|rmdir|del|erase|copy|move|dir|xcopy|format|start|cd|chdir|shutdown|taskkill|robocopy)((?:\/[A-Za-z?](?::[\w-]*)?)+)$/i.exec(first);
  if (glued && !quotedFirst(red.rest)) return readStage([glued[1], ...(glued[2] ?? '').split(/(?=\/)/), text.replace(/^\s*\S+/, '')].join(' '), st, input);

  if (ex.taint && (ex.taint.kind === 'download' || ex.taint.kind === 'opaque') && (!first || /^(cmd|powershell|pwsh|call|start)$/.test(name))) st.out.push(ex.taint.kind === 'download' ? downloadRun(ex.taint.src, name || 'cmd') : eff('exec_opaque', 'stop', 'win.decoded_run', name || 'cmd'));
  if (!first) out = null;
  else if (name === 'echo' || /^echo[.(:\\/]/i.test(first)) {
    st.s.seen.read++;
    const body = text.replace(/^echo[.(:\\/]?\s?/i, '');
    out = /^(on|off)$/i.test(body.trim()) ? null : { text: body.replace(/\^(.)/g, '$1').trim(), dyn: /%[A-Za-z_]\w*%/.test(body), taint: ex.taint, lit: true };
  } else if (name === 'set') {
    st.s.seen.read++;
    const body = text.replace(/^set\s*/i, '').trim();
    if (!body) {
      st.out.push(eff('read', 'none', 'win.cmd.set_dump', 'set'));
      out = { text: '', dyn: true, taint: { kind: 'env', src: 'environment' }, out: true };
    } else {
      const p = /^\/p\s+"?([A-Za-z_]\w*)=/i.exec(body);
      const a = /^(?:\/a\s+)?"?([A-Za-z_][\w()]*)=([\s\S]*?)"?$/i.exec(body);
      if (p) st.vars.set((p[1] ?? '').toLowerCase(), { text: '', dyn: true, taint: input?.taint });
      else if (a) {
        st.vars.set((a[1] ?? '').toLowerCase(), { text: (a[2] ?? '').replace(/\^(.)/g, '$1'), dyn: false, taint: ex.taint });
        // the guard's own switches: the same as `export` elsewhere
        if (/^DASHCLAW_/i.test(a[1] ?? '')) for (const e of viaShell(st.s, 'export', [`${(a[1] ?? '').toUpperCase()}=${a[2] ?? ''}`])) if (e.harm !== 'none') st.out.push(e);
      }
    }
  } else if (name === 'call') {
    if (/^:/.test(args[0] ?? '')) st.s.seen.read++;
    else out = readStage(text.replace(/^call\s+/i, ''), st, input);
  } else if (name === 'start') {
    let rest = text.replace(/^start\s*/i, '');
    for (let guard = 0; more(guard, 8); guard++) {
      rest = rest.replace(/^"[^"]*"\s+(?=\S)/, (m0) => (/^"[^"]*\.(exe|bat|cmd|ps1|com)"/i.test(m0) ? m0 : ''));
      const f = /^\/(d\s+("[^"]*"|\S+)|[a-z]+)\s+/i.exec(rest);
      if (!f) break;
      rest = rest.slice(f[0].length);
    }
    if (rest.trim() && !/^"?[a-z]+:\/\//i.test(rest.trim()) && rest.trim() !== '.') out = readStage(rest, st, input);
    else st.s.seen.read++;
  } else if ((name === 'cd' || name === 'chdir' || name === 'pushd') && args.length > 0) {
    st.s.seen.read++;
    const target = args.filter((a) => !/^\/d$/i.test(a)).join(' ');
    if (target && !/%|!/.test(target)) st.s.cwd.v = /^([A-Za-z]:|[\\/]|~)/.test(target) || !st.s.cwd.v ? target : st.s.cwd.v + '\\' + target;
  } else if (name === 'dir') {
    const path = args.find((a) => !/^\/[a-z]/i.test(a)) ?? '.';
    st.out.push(eff('read', 'none', 'win.cmd.dir', 'dir', { target: path }));
    out = { text: path, dyn: false, many: true, deep: args.some((a) => /^\/s$/i.test(a)), out: true };
  } else if (lead && /^(del|erase|rd|rmdir|echo|dir|type|cd)$/i.test(lead[1] ?? '') && /^[.\\]/.test(lead[2] ?? '') && !/\.(exe|bat|cmd|com)$/i.test(first)) {
    // `del.` and `rd\folder`: cmd reads the name up to the punctuation
    out = readStage((lead[1] ?? '') + ' ' + (lead[2] ?? '') + ' ' + args.join(' '), st, input);
  } else {
    if (isSecretTaint(ex.taint) && isNetTool(name)) {
      const dest = args.find((a) => /^[a-z]+:\/\//i.test(a)) ?? '';
      st.out.push(sendEffect(ex.taint, dest, name, `win.${name}.arg_secret`));
    }
    const r = readProgram(first, args, st.s, ex.many ? { ...(input ?? { text: '', dyn: true }), many: true, deep: ex.many.deep } : input);
    for (const e of r.effects) st.out.push(e);
    out = r.out ?? { text: '', dyn: true, out: true };
  }

  for (const r of red.reds) {
    if (r.op === '<') continue;
    const target = expand(r.target, st).text;
    const cmdEmpty = /^(type\s+nul|break|cd\.|rem\.?|copy\s+nul|echo\.?\s*$|echo\s+off|ver\s*>|call\s*$|cls)/i.test(text.trim()) && !(out && out.text);
    pushWrite(st, target, r.op, out, name || 'cmd', cmdEmpty);
    out = null;
  }
  return out;
}

function pushWrite(st: CmdState, target: string, op: string, content: Val | null, tool: string, empty = false): void {
  if (!target) return;
  const key = baseName(target);
  if (content && !content.dyn && (/\.(bat|cmd|ps1|vbs|js)$/.test(key) || OTHER_SCRIPT.test(key))) st.s.scripts.set(key, (op === '>>' ? (st.s.scripts.get(key) ?? '') + '\n' : '') + content.text);
  if (content?.taint?.kind === 'download') st.s.downloaded.set(key, content.taint.src);
  if (content?.taint?.kind === 'opaque') st.s.decoded.add(key);
  if (content && isSecretTaint(content.taint)) st.s.tainted.set(key, content.taint);
  if (content && isSecretTaint(content.taint) && /^\\\\[^.?]/.test(target)) st.out.push(sendEffect(content.taint, target, tool, 'win.cmd.redirect_to_share'));
  const w = writeEffect(target, { mode: op === '>>' ? 'append' : 'truncate', empty, content: content && !content.dyn ? content.text : content?.text, tool, rule: `win.cmd.redirect${op === '>>' ? '_append' : ''}` });
  if (w) st.out.push(w);
}

function readSeq(text: string, st: CmdState, stdin: Val | null): Val | null {
  let last: Val | null = null;
  for (const part of splitTop(text, ['&&', '||', '&'])) {
    const stages = splitTop(part.text, ['||', '|']).filter((p) => p.op !== '||');
    let input: Val | null = stdin;
    for (let k = 0; k < stages.length; k++) {
      input = readStage(stages[k]?.text ?? '', st, k === 0 ? stdin : input);
    }
    last = input;
  }
  return last;
}

/** Join `^` continued lines and multi line parenthesised blocks. */
function logicalLines(source: string): string[] {
  const rawLines = source.replace(/\r\n?/g, '\n').replace(/\^\n/g, '').split('\n');
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (const line of rawLines) {
    // an empty line inside a block adds nothing
    if (cur && line.trim() === '') continue;
    let quote = false;
    for (let k = 0; k < line.length; k++) {
      const c = line.charAt(k);
      if (c === '^') {
        k++;
        continue;
      }
      if (c === '"') quote = !quote;
      else if (!quote && c === '(') depth++;
      else if (!quote && c === ')' && depth > 0) depth--;
    }
    const part = (cur ? ' & ' : '') + line;
    if (depth === 0) {
      out.push(cur + part);
      cur = '';
    } else {
      const bare = part.trimEnd();
      cur += bare.endsWith('(') ? bare + ' rem ' : part;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function readCmd(source: string, s: Session, stdin: Val | null = null): Effect[] {
  const st: CmdState = { s, vars: new Map(), loop: new Map(), out: [] };
  if (s.depth > 12) return [eff('exec_opaque', 'stop', 'win.too_deep', 'cmd', { sure: false })];
  if (/%0\s{0,99}\|\s{0,99}%0|^\s{0,99}:(\w+)\s{0,99}\n(?:[^\n]*\n)?\s{0,99}start\b[^\n]*\n\s{0,99}goto\s{1,99}:?\1\b/im.test(source)) st.out.push(eff('system', 'stop', 'win.cmd.fork_bomb', 'cmd'));
  for (const line of logicalLines(source)) {
    if (s.budget.n <= 0 || s.budget.c <= 0) break;
    readSeq(line, st, stdin);
  }
  if (s.depth === 0 && (s.budget.n <= 0 || s.budget.c <= 0)) st.out.push(eff('exec_opaque', 'stop', 'win.too_long', 'cmd', { sure: false }));
  return st.out;
}
