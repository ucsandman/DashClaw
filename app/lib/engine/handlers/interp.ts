/**
 * Shells, interpreters, source and eval.
 * port: hooks/dashclaw_engine/handlers/interp.py
 */
import { addOnce, baseName, emit, fx, has, mergeFlow, mkArg, optHas, own, popParams, pushParams, sayT, showTarget, splitArgs, subArg, toolName } from '../util';
import type { Arg, Flow, Handler, Inv, Walk } from '../util';
import {
  dynamicCommand, editFile, execStdin, fromHost, heldAfterUnknown, hiddenCode, knownFlow, LETTERS_RE, obfuscationFloor, loseVerdict, pathClass, remoteCode, runBody, sayV, writeVerdict,
} from './common';

export const hSource: Handler = (w, inv) => {
  const file = inv.args.length > 0 ? (inv.args[0] as Arg) : null;
  if (file === null) {
    emit(w, fx('exec', 'shell.source', 'source', '', '', 0, '', 'loads a file into the shell'));
    return null;
  }
  if (file.text === '-' || file.text === '/dev/stdin') return execStdin(w, inv, 'shell', 'an interactive shell');
  const lang = w.dialect === 'powershell' ? 'powershell' : 'posix';
  let known = file.flow;
  if (known === null || (known.net === '' && known.text === null && !known.decoded)) known = knownFlow(w, file);
  if (known !== null && known.net !== '') {
    remoteCode(w, known, 'source');
    return null;
  }
  if (known !== null && known.text !== null) {
    const mark = w.effects.length;
    w.api.runText(w, known.text, lang, null, inv.out);
    if (known.decoded) obfuscationFloor(w, mark, 'source');
    else if (w.effects.length === mark) emit(w, fx('exec', 'shell.source', 'source', file.show, '', 0, '', sayT('runs the commands in {target} in this shell', file.show)));
    return null;
  }
  if (known !== null && known.decoded) {
    hiddenCode(w, 'source');
    return null;
  }
  const body = w.ctx.files === undefined ? null : own(w.ctx.files, file.text);
  if (body !== null) {
    addOnce(w.flags, 'script_content');
    const mark = w.effects.length;
    w.api.runText(w, body, lang, null, inv.out);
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
  // "irm URL | iex": Invoke-Expression runs what it is piped
  if (args.length === 0 && inv.stdin !== null && w.dialect === 'powershell') return execStdin(w, inv, 'powershell', 'PowerShell');
  if (args.length === 0) {
    emit(w, fx('exec', 'shell.eval', 'eval', '', '', 0, '', 'evaluates an empty command'));
    return null;
  }
  let decoded = false;
  for (const a of args) {
    if (a.flow !== null && a.flow.decoded) decoded = true;
    if (a.dyn && (a.flow === null || a.flow.text === null)) {
      // the text comes from a program or a variable nobody set in this call
      if (args.length === 1 && heldAfterUnknown(w, a, w.dialect === 'cmd' ? 'posix' : w.dialect, inv.stdin, inv.out)) return null;
      const wire = own(w.files, '&tcp');
      if (a.flow !== null && (a.flow.net !== '' || a.flow.decoded)) dynamicCommand(w, 'eval', a);
      else if (wire !== null) emit(w, fx('exec', 'net.reverse_shell', 'eval', wire.net, 'network', 2, 'H8.reverse_shell', 'runs the commands that ' + showTarget(wire.net) + ' sends, which gives remote control of this machine'));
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
/** "shell script " or "program ": a file run by its path without a script extension may be either. */
function scriptNoun(noun: string, file: string): string {
  return noun === 'program' || PROGRAM_FILE_RE.test(file) ? 'program ' : noun + ' script ';
}

export function runFile(w: Walk, tool: string, script: Arg, rest: Arg[], lang: string, noun: string, out: string): Flow | null {
  if (URL_RE.test(script.text)) {
    // deno run https://host/x.ts
    remoteCode(w, fromHost(script.text), tool);
    return null;
  }
  let source = script.flow;
  // $p = Join-Path $dir x.ps1; & $p: the known text is the name of the file, not what is in it
  if (source !== null && source.text !== null && source.net === '' && source.text.replace(/[\r\n]+$/, '') === script.text) source = null;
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
    const text = body;
    const flow = lang === 'shell' ? withParams(w, [script].concat(rest), () => runBody(w, lang, text, tool, null, out)) : runBody(w, lang, text, tool, null, out);
    if (decoded) obfuscationFloor(w, mark, tool);
    else if (w.effects.length === mark) emit(w, fx('exec', tool + '.script', tool, script.show, '', 0, '', 'runs the ' + scriptNoun(noun, script.text) + showTarget(script.show)));
    return flow;
  }
  if (script.dyn && script.text.charAt(0) === '$') {
    const file = baseName(script.text.split('\\').join('/'));
    if (file === script.text || file === '' || file.indexOf('$') >= 0 || file.indexOf('*') >= 0) dynamicCommand(w, tool, script);
    // "$DIR/x.py": the same as any other script nobody has shown us
    else emit(w, fx('exec', tool + '.script', tool, script.show, 'dynamic', 0, '', 'runs the ' + scriptNoun(noun, file) + showTarget(file) + ' from a folder chosen at run time'));
    return null;
  }
  const cls = pathClass(w, script);
  emit(w, fx('exec', tool + '.script', tool, script.show, cls, 0, '', 'runs the ' + scriptNoun(noun, script.text) + showTarget(script.show) + (rest.length > 0 ? ' with arguments' : '')));
  return null;
}

/** -i, -pi, -npi.bak: switches of perl and ruby that take no value, then i. */
const IN_PLACE_RE = /^-[acnplswW0]*i/;
const URL_RE = /^[Hh][Tt][Tt][Pp][Ss]?:\/\//;

const SHELL_VALUE = ['-o', '-O', '+o', '+O', '--rcfile', '--init-file'];

const CHECK_FLAGS: Record<string, RegExp> = { shell: /^-[efuvx]*n[efuvx]*$/, php: /^(?:-l|--syntax-check)$/, ruby: /^-w?c$/, node: /^(?:-c|--check)$/ };

/** bash -n, php -l, ruby -c, node --check: reads the code and runs none of it. */
function checksOnly(w: Walk, inv: Inv, lang: string, noun: string): boolean {
  const flag = own(CHECK_FLAGS, lang);
  const at = flag === null ? -1 : inv.args.findIndex((a) => flag.test(a.text));
  if (at < 0) return false;
  for (const a of inv.args.slice(0, at)) {
    if (a.text.charAt(0) !== '-' || a.text === '--') return false; // the words of a script come after it
  }
  const file = inv.args[at + 1];
  const known = file !== undefined && file.text.charAt(0) !== '-';
  emit(w, fx('read', inv.tool + '.check', inv.tool, known ? file.show : '', '', 0, '', 'checks the syntax of ' + (known ? showTarget(file.show) : noun + ' code') + ' without running it'));
  return true;
}

/** Run a nested shell whose $0, $1, ... are these words. */
function withParams(w: Walk, params: Arg[], run: () => Flow | null): Flow | null {
  if (params.length === 0) return run();
  const old = pushParams(w, params.slice(1));
  w.vars['0'] = params[0] as Arg;
  const flow = run();
  popParams(w, old);
  return flow;
}

export const hShell: Handler = (w, inv) => {
  const args = inv.args;
  if (checksOnly(w, inv, 'shell', 'shell')) return null;
  let i = 0;
  let cmd: Arg | null = null;
  let script: Arg | null = null;
  let wantCmd = false;
  let fromStdin = false;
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
      // "bash -s -- --yes": the script comes on standard input and the words after it are its arguments
      if (LETTERS_RE.test(t) && t.indexOf('s') >= 0) fromStdin = true;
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
    else if (!fromStdin) script = args[i] as Arg;
  }
  if (!fromStdin && optHas(inv.opts, ['--version', '--help']) && cmd === null && script === null) {
    emit(w, fx('read', inv.tool + '.info', inv.tool, '', '', 0, '', 'shows the shell version or help'));
    return null;
  }
  if (cmd !== null) {
    if (cmd.dyn && (cmd.flow === null || cmd.flow.text === null) && cmd.text.charAt(0) === '$') {
      if (heldAfterUnknown(w, cmd, 'posix', inv.stdin, inv.out)) return null;
      dynamicCommand(w, inv.tool, cmd);
      return null;
    }
    const mark = w.effects.length;
    const text = cmd.flow !== null && cmd.flow.text !== null ? cmd.flow.text : cmd.text;
    const flow = withParams(w, args.slice(i + 1), () => w.api.runText(w, text, 'posix', inv.stdin, inv.out));
    if (cmd.flow !== null && cmd.flow.decoded) obfuscationFloor(w, mark, inv.tool);
    else if (w.effects.length === mark) emit(w, fx('exec', inv.tool + '.inline', inv.tool, '', '', 0, '', 'runs an empty shell command'));
    return flow;
  }
  if (script !== null && script.text !== '-' && script.text !== '/dev/stdin') {
    return runFile(w, inv.tool, script, args.slice(i + 1), 'shell', 'shell', inv.out);
  }
  // "bash -s -- a b": the words left are the arguments of the script on standard input
  const rest = fromStdin ? args.slice(i) : [];
  return withParams(w, rest.length === 0 ? [] : [mkArg(inv.tool)].concat(rest), () => execStdin(w, inv, 'shell', 'an interactive shell'));
};

// tool: [language, noun, code flags..., '|', flags that take a value...]
const INTERP: Record<string, string[]> = {
  python: ['python', 'Python', '-c', '|', '-W', '-X', '-Q', '--check-hash-based-pycs'],
  node: ['node', 'Node', '-e', '--eval', '-p', '--print', '|', '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--inspect-port', '--env-file', '--max-old-space-size', '--input-type', '--title'],
  deno: ['node', 'Deno', '|'],
  zx: ['node', 'zx', '-e', '--eval', '|', '--shell', '--prefix', '--postfix', '--cwd', '--ext'],
  tsx: ['node', 'TypeScript', '-e', '--eval', '-p', '--print', '|', '-r', '--require', '--import', '--tsconfig', '-C', '--conditions'],
  'ts-node': ['node', 'TypeScript', '-e', '--eval', '-p', '--print', '|', '-r', '--require', '-P', '--project', '-O', '--compiler-options'],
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

/** Where the value starts in a cluster such as "-e'code'", "-ne'code'" or "-mhttp.server"; 0 when nothing is glued on. */
function gluedAt(t: string, codeFlags: string[], valueFlags: string[], python: boolean): number {
  if (t.length < 3 || t.charAt(1) === '-') return 0;
  for (let k = 1; k < t.length - 1; k += 1) {
    const c = t.charAt(k);
    if (has(codeFlags, '-' + c) || (python && c === 'm')) return k + 1;
    if (has(valueFlags, '-' + c) || !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))) return 0;
  }
  return 0;
}

const GLUED_LANGS = ['python', 'ruby', 'perl', 'php'];

const PROGRAM_FILE_RE = /[.](?:exe|com|msi|bin|run|appimage)$/i;
const PRINTS_RE = /print|say|puts|write|\$<|(?:^|[^a-z])p[ (]/;
const READS_INPUT_RE = /stdin|STDIN|(?:^|[^A-Za-z0-9_])input\(|readFileSync\(0|\/dev\/fd\/0|php:\/\/input|gets|<>/;
const SYSTEM_CALL_RE = /system|popen|subprocess|child_process|execSync|spawn|shell_exec|passthru/;

export const hInterp: Handler = (w, inv) => {
  const row = own(INTERP, inv.tool);
  const conf = row === null ? ['', inv.spec.noun, '|'] : row;
  const lang = conf[0] as string;
  const noun = conf[1] as string;
  const bar = conf.indexOf('|');
  const codeFlags = conf.slice(2, bar);
  const valueFlags = conf.slice(bar + 1);
  const args = inv.args.slice();
  if (checksOnly(w, inv, lang, noun)) return null;
  let i = 0;
  let ran = false;
  let inPlace = false;
  let empties = false;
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
      // curl x | php -- --install-dir=bin: the words are for the script on standard input
      if (i < args.length && (lang !== 'php' || inv.stdin === null)) script = args[i] as Arg;
      break;
    }
    if (t === '-') {
      i += 1;
      break;
    }
    if (t.charAt(0) === '-' && has(GLUED_LANGS, lang)) {
      const cut = gluedAt(t, codeFlags, valueFlags, lang === 'python');
      if (cut > 0) {
        args.splice(i, 1, mkArg(t.slice(0, cut)), subArg(a, t.slice(cut)));
        continue;
      }
    }
    if (t.length > 1 && t.charAt(0) === '-' && a.flow === null) {
      const bundleCode = t.charAt(1) !== '-' && LETTERS_RE.test(t) && has(codeFlags, '-' + t.charAt(t.length - 1));
      if (has(codeFlags, t) || bundleCode) {
        if ((lang === 'perl' || lang === 'ruby') && t.indexOf('i') >= 0 && t.charAt(1) !== '-') inPlace = true;
        const code = i + 1 < args.length ? (args[i + 1] as Arg) : null;
        // perl -i -ne '': nothing is printed, so every file ends up empty
        const bundles = args.slice(0, i + 1).map((x) => x.text).filter((x) => LETTERS_RE.test(x)).join('');
        if (code !== null && !code.dyn && bundles.indexOf('n') >= 0 && bundles.indexOf('p') < 0 && !PRINTS_RE.test(code.text)) empties = true;
        i += 2;
        if (code !== null) {
          ran = true;
          if (code.dyn && code.text.charAt(0) === '$' && (code.flow === null || code.flow.text === null)) dynamicCommand(w, inv.tool, code);
          else {
            const before = w.effects.length;
            said = mergeFlow(said, w.api.runCode(w, lang, code.flow !== null && code.flow.text !== null ? code.flow.text : code.text, inv.tool, inv.stdin, inv.out));
            if (code.flow !== null && code.flow.decoded) obfuscationFloor(w, before, inv.tool);
            const opaque = w.effects.slice(before).some((e) => e.rule === 'G.dynamic_code' || e.rule === 'N.dynamic_command');
            if (inv.stdin !== null && (inv.stdin.net !== '' || inv.stdin.text !== null || inv.stdin.decoded) && opaque && READS_INPUT_RE.test(code.text)) {
              // curl x | python -c "exec(sys.stdin.read())": the code is what comes in
              execStdin(w, inv, SYSTEM_CALL_RE.test(code.text) ? 'shell' : lang, noun);
            }
          }
        }
        continue;
      }
      if (inv.tool === 'python' && (t === '-m' || (LETTERS_RE.test(t) && t.endsWith('m')))) {
        const mod = i + 1 < args.length ? (args[i + 1] as Arg) : null;
        if (mod === null) break;
        const rest = args.slice(i + 2);
        // python -m git_filter_repo is git-filter-repo
        const dashed = toolName(mod.text).split('_').join('-');
        const known = w.api.hasTool(toolName(mod.text)) ? toolName(mod.text) : w.api.hasTool(dashed) ? dashed : '';
        if (!(mod.dyn && mod.text.charAt(0) === '$') && known !== '') {
          const nested: Arg[] = [mkArg(known)];
          for (const r of rest) nested.push(r);
          return w.api.runArgs(w, nested, inv.stdin, inv.out);
        }
        emit(w, fx('exec', 'python.module', inv.tool, mod.show, '', 0, '', 'runs the Python module ' + showTarget(mod.show) + (rest.length > 0 ? ' with arguments' : '')));
        return null;
      }
      if ((lang === 'perl' || lang === 'ruby') && IN_PLACE_RE.test(t)) inPlace = true;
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
        if (empties) {
          const lost = loseVerdict(w, p, false, true);
          emit(w, fx('destroy', 'fs.empty', inv.tool, p.show, lost.cls, lost.v.level, lost.v.rule, sayV(lost.v, 'empties', p.show)));
          continue;
        }
        editFile(w, p, inv.tool);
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
