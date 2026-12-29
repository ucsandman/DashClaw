/**
 * Shells, interpreters, source and eval.
 * port: hooks/dashclaw_engine/handlers/interp.py
 */
import { addOnce, baseName, emit, fx, has, mergeFlow, mkArg, optHas, own, sayT, showTarget, splitArgs, toolName } from '../util';
import type { Arg, Flow, Handler, Walk } from '../util';
import {
  dynamicCommand, execStdin, hiddenCode, knownFlow, LETTERS_RE, obfuscationFloor, pathClass, remoteCode, runBody, sayV, writeVerdict,
} from './common';

export const hSource: Handler = (w, inv) => {
  const file = inv.args.length > 0 ? (inv.args[0] as Arg) : null;
  if (file === null) {
    emit(w, fx('exec', 'shell.source', 'source', '', '', 0, '', 'loads a file into the shell'));
    return null;
  }
  if (file.flow !== null && file.flow.net !== '') {
    remoteCode(w, file.flow, 'source');
    return null;
  }
  if (file.flow !== null && file.flow.text !== null) {
    const mark = w.effects.length;
    w.api.runText(w, file.flow.text, 'posix', null, inv.out);
    if (file.flow.decoded) obfuscationFloor(w, mark, 'source');
    return null;
  }
  const known = knownFlow(w, file);
  if (known !== null && known.net !== '') {
    remoteCode(w, known, 'source');
    return null;
  }
  const body = w.ctx.files === undefined ? null : own(w.ctx.files, file.text);
  if (body !== null) {
    addOnce(w.flags, 'script_content');
    const mark = w.effects.length;
    w.api.runText(w, body, 'posix', null, inv.out);
    if (w.effects.length === mark) emit(w, fx('exec', 'shell.source', 'source', file.show, '', 0, '', sayT('runs the commands in {target} in this shell', file.show)));
    return null;
  }
  const cls = pathClass(w, file);
  if (cls === 'secret' || cls === 'placeholder' || baseName(file.text).indexOf('env') >= 0) {
    emit(w, fx('read', 'shell.source.env', 'source', file.show, cls, 0, '', sayT('loads environment variables from {target}', file.show)));
    return null;
  }
  emit(w, fx('exec', 'shell.source', 'source', file.show, cls, 0, '', sayT('runs the commands in {target} in this shell', file.show)));
  return null;
};

export const hEval: Handler = (w, inv) => {
  const args = inv.args;
  if (args.length === 0) {
    emit(w, fx('exec', 'shell.eval', 'eval', '', '', 0, '', 'evaluates an empty command'));
    return null;
  }
  let decoded = false;
  for (const a of args) {
    if (a.flow !== null && a.flow.decoded) decoded = true;
    if (a.dyn && (a.flow === null || a.flow.text === null)) {
      // the text comes from a program or a variable nobody set in this call
      if (a.flow !== null && (a.flow.net !== '' || a.flow.decoded)) dynamicCommand(w, 'eval', a);
      else emit(w, fx('exec', 'shell.eval', 'eval', a.show, 'dynamic', 1, 'G.eval_output', 'evaluates the output of another command as shell code'));
      return null;
    }
  }
  const mark = w.effects.length;
  let text = '';
  for (const a of args) text += (text === '' ? '' : ' ') + (a.flow !== null && a.flow.text !== null ? a.flow.text : a.text);
  const flow = w.api.runText(w, text, w.dialect === 'cmd' ? 'posix' : w.dialect, inv.stdin, inv.out);
  if (decoded) obfuscationFloor(w, mark, 'eval');
  return flow;
};

/** Run a script file: its body when the call or the caller supplied it, else say what runs. */
export function runFile(w: Walk, tool: string, script: Arg, rest: Arg[], lang: string, noun: string, out: string): Flow | null {
  let source = script.flow;
  if (source === null || (source.net === '' && source.text === null && !source.decoded)) source = knownFlow(w, script);
  if (source !== null) {
    if (source.net !== '') {
      remoteCode(w, source, tool);
      return null;
    }
    if (source.text === null && source.decoded) {
      hiddenCode(w, tool);
      return null;
    }
  }
  let body: string | null = source !== null ? source.text : null;
  const decoded = body !== null && source !== null && source.decoded;
  if (body === null && w.ctx.files !== undefined) {
    body = own(w.ctx.files, script.text);
    if (body !== null) addOnce(w.flags, 'script_content');
  }
  if (body !== null) {
    const mark = w.effects.length;
    const flow = runBody(w, lang, body, tool, null, out);
    if (decoded) obfuscationFloor(w, mark, tool);
    else if (w.effects.length === mark) emit(w, fx('exec', tool + '.script', tool, script.show, '', 0, '', 'runs the ' + noun + ' script ' + showTarget(script.show)));
    return flow;
  }
  if (script.dyn && script.text.charAt(0) === '$') {
    dynamicCommand(w, tool, script);
    return null;
  }
  const cls = pathClass(w, script);
  emit(w, fx('exec', tool + '.script', tool, script.show, cls, 0, '', 'runs the ' + noun + ' script ' + showTarget(script.show) + (rest.length > 0 ? ' with arguments' : '')));
  return null;
}

const SHELL_VALUE = ['-o', '-O', '+o', '+O', '--rcfile', '--init-file'];

export const hShell: Handler = (w, inv) => {
  const args = inv.args;
  let i = 0;
  let cmd: Arg | null = null;
  let script: Arg | null = null;
  let wantCmd = false;
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = a.text;
    if (a.flow === null || t.charAt(0) === '-') {
      if (t === '--') {
        i += 1;
        break;
      }
      if (t === '-c' || t === '--command' || (LETTERS_RE.test(t) && t.indexOf('c') >= 0)) {
        wantCmd = true;
        i += 1;
        continue;
      }
      if (has(SHELL_VALUE, t)) {
        i += 2;
        continue;
      }
      if (t.length > 1 && (t.charAt(0) === '-' || t.charAt(0) === '+')) {
        i += 1;
        continue;
      }
    }
    break;
  }
  if (i < args.length) {
    if (wantCmd) cmd = args[i] as Arg;
    else script = args[i] as Arg;
  }
  if (optHas(inv.opts, ['--version', '--help']) && cmd === null && script === null) {
    emit(w, fx('read', inv.tool + '.info', inv.tool, '', '', 0, '', 'shows the shell version or help'));
    return null;
  }
  if (cmd !== null) {
    if (cmd.dyn && (cmd.flow === null || cmd.flow.text === null) && cmd.text.charAt(0) === '$') {
      dynamicCommand(w, inv.tool, cmd);
      return null;
    }
    const mark = w.effects.length;
    const text = cmd.flow !== null && cmd.flow.text !== null ? cmd.flow.text : cmd.text;
    const flow = w.api.runText(w, text, 'posix', inv.stdin, inv.out);
    if (cmd.flow !== null && cmd.flow.decoded) obfuscationFloor(w, mark, inv.tool);
    else if (w.effects.length === mark) emit(w, fx('exec', inv.tool + '.inline', inv.tool, '', '', 0, '', 'runs an empty shell command'));
    return flow;
  }
  if (script !== null && script.text !== '-' && script.text !== '/dev/stdin') {
    return runFile(w, inv.tool, script, args.slice(i + 1), 'shell', 'shell', inv.out);
  }
  return execStdin(w, inv, 'shell', 'an interactive shell');
};

// tool: [language, noun, code flags..., '|', flags that take a value...]
const INTERP: Record<string, string[]> = {
  python: ['python', 'Python', '-c', '|', '-W', '-X', '-Q', '--check-hash-based-pycs'],
  node: ['node', 'Node', '-e', '--eval', '-p', '--print', '|', '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--inspect-port', '--env-file', '--max-old-space-size', '--input-type', '--title'],
  deno: ['node', 'Deno', '|'],
  bun: ['node', 'Bun', '-e', '--eval', '-p', '--print', '|', '-r', '--preload', '--cwd', '--config'],
  ruby: ['ruby', 'Ruby', '-e', '|', '-r', '-I', '-C', '-E', '-K', '-W', '-x', '-F'],
  perl: ['perl', 'Perl', '-e', '-E', '|', '-I', '-M', '-m', '-F', '-x', '-C', '-0'],
  php: ['php', 'PHP', '-r', '|', '-d', '-c', '-z', '-S', '-t', '-B', '-R', '-E', '-F'],
};

const DENO_SUBS: Record<string, string> = {
  test: 'runs the Deno tests', fmt: 'formats code with Deno', lint: 'lints code with Deno', check: 'type checks code with Deno', task: 'runs a Deno task',
  install: 'installs dependencies with Deno', add: 'installs dependencies with Deno', cache: 'downloads dependencies', compile: 'compiles a Deno program', repl: 'starts Deno',
  info: 'shows module information', doc: 'shows documentation', bench: 'runs Deno benchmarks', upgrade: 'upgrades Deno', init: 'creates a Deno project', serve: 'runs a Deno server',
  publish: 'publishes a package to JSR', remove: 'removes a dependency', uninstall: 'removes a dependency', coverage: 'reports test coverage', types: 'prints Deno type definitions',
  vendor: 'copies dependencies into the project', jupyter: 'runs the Deno Jupyter kernel', completions: 'prints shell completions', lsp: 'starts the Deno language server',
};

const DENO_READS = ['test', 'check', 'lint', 'info', 'doc', 'types', 'coverage', 'completions'];

export const hInterp: Handler = (w, inv) => {
  const row = own(INTERP, inv.tool);
  const conf = row === null ? ['', inv.spec.noun, '|'] : row;
  const lang = conf[0] as string;
  const noun = conf[1] as string;
  const bar = conf.indexOf('|');
  const codeFlags = conf.slice(2, bar);
  const valueFlags = conf.slice(bar + 1);
  const args = inv.args;
  let i = 0;
  let ran = false;
  let inPlace = false;
  let script: Arg | null = null;
  let said: Flow | null = null;
  const mark = w.effects.length;
  if (inv.tool === 'deno') {
    const sub = args.length > 0 ? (args[0] as Arg).text : '';
    if (sub === 'eval') {
      const split = splitArgs(args.slice(1), ['--ext', '--config', '-c', '--import-map', '--env-file']);
      for (const p of split.pos) {
        ran = true;
        said = mergeFlow(said, w.api.runCode(w, 'node', p.text, 'deno', inv.stdin, inv.out));
      }
      if (ran && w.effects.length === mark) emit(w, fx('exec', 'deno.eval', 'deno', '', '', 0, '', 'runs inline Deno code'));
      if (ran) return said;
    }
    if (sub === 'run') i = 1;
    else {
      const say = own(DENO_SUBS, sub);
      if (say !== null) {
        const publish = sub === 'publish' && !optHas(inv.opts, ['--dry-run']);
        emit(w, fx(has(DENO_READS, sub) ? 'read' : 'exec', 'deno.' + sub, 'deno', '', '', publish ? 1 : 0, publish ? 'G.publish' : '', say));
        return null;
      }
    }
  }
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = a.text;
    if (t === '--') {
      i += 1;
      if (i < args.length) script = args[i] as Arg;
      break;
    }
    if (t === '-') {
      i += 1;
      break;
    }
    if (t.length > 1 && t.charAt(0) === '-' && a.flow === null) {
      const bundleCode = t.charAt(1) !== '-' && LETTERS_RE.test(t) && has(codeFlags, '-' + t.charAt(t.length - 1));
      if (has(codeFlags, t) || bundleCode) {
        if (lang === 'perl' && t.indexOf('i') >= 0 && t.charAt(1) !== '-') inPlace = true;
        const code = i + 1 < args.length ? (args[i + 1] as Arg) : null;
        i += 2;
        if (code !== null) {
          ran = true;
          if (code.dyn && code.text.charAt(0) === '$' && (code.flow === null || code.flow.text === null)) dynamicCommand(w, inv.tool, code);
          else {
            const before = w.effects.length;
            said = mergeFlow(said, w.api.runCode(w, lang, code.flow !== null && code.flow.text !== null ? code.flow.text : code.text, inv.tool, inv.stdin, inv.out));
            if (code.flow !== null && code.flow.decoded) obfuscationFloor(w, before, inv.tool);
          }
        }
        continue;
      }
      if (inv.tool === 'python' && (t === '-m' || (LETTERS_RE.test(t) && t.endsWith('m')))) {
        const mod = i + 1 < args.length ? (args[i + 1] as Arg) : null;
        if (mod === null) break;
        const rest = args.slice(i + 2);
        if (!(mod.dyn && mod.text.charAt(0) === '$') && w.api.hasTool(toolName(mod.text))) {
          const nested: Arg[] = [mkArg(toolName(mod.text))];
          for (const r of rest) nested.push(r);
          return w.api.runArgs(w, nested, inv.stdin, inv.out);
        }
        emit(w, fx('exec', 'python.module', inv.tool, mod.show, '', 0, '', 'runs the Python module ' + showTarget(mod.show) + (rest.length > 0 ? ' with arguments' : '')));
        return null;
      }
      if (lang === 'perl' && t.charAt(1) !== '-' && t.startsWith('-i')) inPlace = true;
      if (lang === 'perl' && LETTERS_RE.test(t) && t.indexOf('i') >= 0) inPlace = true;
      if (t.indexOf('=') < 0 && has(valueFlags, t)) i += 2;
      else i += 1;
      continue;
    }
    script = a;
    break;
  }
  if (ran) {
    if (inPlace) {
      for (const p of args.slice(i)) {
        const cls = pathClass(w, p);
        const v = writeVerdict(cls);
        emit(w, fx('change', 'fs.edit', inv.tool, p.show, cls, v.level, v.rule, v.level > 0 ? sayV(v, 'edits', p.show) : sayT('edits {target} in place', p.show)));
      }
    }
    if (w.effects.length === mark) emit(w, fx('exec', inv.tool + '.inline', inv.tool, '', '', 0, '', 'runs inline ' + noun + ' code'));
    return said;
  }
  if (script !== null) {
    const rest = args.slice(i + 1);
    const name = toolName(script.text);
    const dynamic = script.dyn && script.text.charAt(0) === '$';
    if (name !== inv.tool && !dynamic && script.flow === null && w.api.hasTool(name) && (w.ctx.files === undefined || own(w.ctx.files, script.text) === null)) {
      // python manage.py flush, ruby bin/rails db:drop, node node_modules/.bin/prisma
      const nested: Arg[] = [mkArg(name)];
      for (const r of rest) nested.push(r);
      return w.api.runArgs(w, nested, inv.stdin, inv.out);
    }
    return runFile(w, inv.tool, script, rest, lang, noun, inv.out);
  }
  if (inv.stdin !== null) return execStdin(w, inv, lang, noun);
  emit(w, fx('exec', inv.tool + '.repl', inv.tool, '', '', 0, '', optHas(inv.opts, ['--version', '-V', '-v', '--help', '-h']) ? 'shows the ' + noun + ' version or help' : 'starts ' + noun));
  return null;
};
