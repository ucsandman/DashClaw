/**
 * Wrappers such as sudo, and package runners such as npx.
 * port: hooks/dashclaw_engine/handlers/wrap.py
 */
import { COMMON_NAMES, addOnce, emit, fx, has, joinShow, joinText, mkArg, mkFlow, optHas, showTarget, subArg, toolName } from '../util';
import type { Arg, Flow, Handler } from '../util';
import { ENV_SOURCE, fromHost, remoteCode } from './common';

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const VERSION_AT_RE = /^(@?[^@]+)@[^/]*$/;
const URL_RE = /^(?:git[+])?[Hh][Tt][Tt][Pp][Ss]?:\/\//;
const CODE_HOST_RE = /^(?:git[+])?https:\/\/(?:www[.])?(?:github[.]com|gitlab[.]com|bitbucket[.]org|codeload[.]github[.]com|registry[.]npmjs[.]org)\//;
const ELEVATORS = ['sudo', 'doas'];
const ARGV_ONLY = ['sudo', 'doas', 'command', 'exec', 'busybox', 'env', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'stdbuf', 'caffeinate', 'rtk'];

export const hWrap: Handler = (w, inv) => {
  const tool = inv.tool;
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  const ex = inv.entry.exec;
  let skip = ex !== undefined && ex.fromPos !== undefined ? ex.fromPos : 0;
  const args = inv.args;
  let i = 0;
  let shellText: Arg | null = null;
  let lookupOnly = false;
  let rootShell = false;
  const wasEnv = w.env;
  const env: Record<string, Arg> = {};
  for (const k of Object.keys(wasEnv)) env[k] = wasEnv[k] as Arg;
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = a.text;
    if (t === '--') {
      i += 1;
      break;
    }
    if (t.length > 1 && t.charAt(0) === '-' && a.flow === null) {
      if (tool === 'command' && (t === '-v' || t === '-V')) lookupOnly = true;
      if ((tool === 'sudo' || tool === 'doas') && (t === '-i' || t === '-s' || t === '--login' || t === '--shell')) rootShell = true;
      if (tool === 'sudo' && (t === '-l' || t === '-v' || t === '-k' || t === '-K' || t === '--list' || t === '--validate' || t === '-V' || t === '--version')) lookupOnly = true;
      if ((tool === 'env' && (t === '-S' || t === '--split-string')) || (tool === 'flock' && (t === '-c' || t === '--command'))) {
        shellText = i + 1 < args.length ? (args[i + 1] as Arg) : null;
        i += 2;
        continue;
      }
      if (tool === 'env' && t.startsWith('-S') && t.length > 2) {
        shellText = subArg(a, t.slice(2));
        i += 1;
        continue;
      }
      i += t.indexOf('=') < 0 && has(valueFlags, t) ? 2 : 1;
      continue;
    }
    if (ASSIGN_RE.test(t) && (tool === 'env' || tool === 'sudo' || tool === 'doas')) {
      const eq = t.indexOf('=');
      env[t.slice(0, eq)] = subArg(a, t.slice(eq + 1));
      i += 1;
      continue;
    }
    if (skip > 0) {
      skip -= 1;
      i += 1;
      continue;
    }
    break;
  }
  let rest = args.slice(i);
  if (tool === 'rtk' && rest.length > 1 && (rest[0] as Arg).text === 'proxy') rest = rest.slice(1);
  const elevated = has(ELEVATORS, tool);
  if (elevated) addOnce(w.flags, 'privilege');
  if (lookupOnly) {
    emit(w, fx('read', tool + '.check', tool, joinShow(rest), '', 0, '', tool === 'command' ? 'checks whether a command exists' : 'checks sudo rights'));
    return null;
  }
  if (shellText !== null) {
    w.env = env;
    const flow = w.api.runText(w, shellText.text + (rest.length > 0 ? ' ' + joinText(rest) : ''), 'posix', inv.stdin, inv.out);
    w.env = wasEnv;
    return flow;
  }
  if (rest.length === 0) {
    if (tool === 'env') {
      const e = emit(w, fx('read', 'env.print', 'env', '', 'secret', 0, '', 'reads every environment variable'));
      const f = mkFlow();
      f.secret = ENV_SOURCE;
      f.secretKind = 'env';
      f.fx = e;
      return f;
    }
    if (elevated && rootShell) {
      emit(w, fx('exec', tool + '.shell', tool, '', 'system', 1, 'G.root_shell', 'opens a shell as administrator'));
      return null;
    }
    const say = inv.entry.say === undefined || inv.entry.say === '' ? 'runs ' + tool + ' with no command' : inv.entry.say;
    emit(w, fx('exec', tool + '.bare', tool, '', '', 0, '', say));
    return null;
  }
  const wasSudo = w.sudo;
  if (elevated) w.sudo = true;
  w.env = env;
  let flow: Flow | null;
  const first = rest[0] as Arg;
  const oneLine = rest.length === 1 && !first.dyn && !has(ARGV_ONLY, tool) && (first.text.indexOf(' ') >= 0 || first.text.indexOf('|') >= 0 || first.text.indexOf(';') >= 0);
  if (oneLine) flow = w.api.runText(w, first.text, 'posix', inv.stdin, inv.out);
  else flow = w.api.runArgs(w, rest, inv.stdin, inv.out);
  w.env = wasEnv;
  w.sudo = wasSudo;
  return flow;
};

const FETCH_WORDS = ['dlx', 'exec', 'x', 'bunx'];
// first words that name a script of the project, not a program
const SCRIPT_WORDS = ['run', 'run-script', 'test', 't', 'start', 'stop', 'restart', 'install', 'i', 'ci', 'publish', 'pack', 'build', 'lint', 'sh', 'bash', 'zsh', 'node', 'env'];

export const hRunner: Handler = (w, inv) => {
  const tool = inv.tool;
  const managed = has(['npm', 'pnpm', 'yarn', 'bun'], tool);
  const valueFlags = inv.spec.valueFlags === undefined ? [] : inv.spec.valueFlags;
  const args = inv.args;
  let i = 0;
  let fetched = !managed;
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (!fetched && has(FETCH_WORDS, t)) {
      fetched = true;
      i += 1;
      continue;
    }
    if (t === '--') {
      i += 1;
      break;
    }
    if (t.length > 1 && t.charAt(0) === '-') {
      if ((t === '-c' || t === '--call') && i + 1 < args.length) return w.api.runText(w, (args[i + 1] as Arg).text, 'posix', inv.stdin, inv.out);
      i += t.indexOf('=') < 0 && has(valueFlags, t) ? 2 : 1;
      continue;
    }
    break;
  }
  const rest = args.slice(i);
  if (rest.length === 0) {
    emit(w, fx('exec', tool + '.bare', tool, '', '', 0, '', optHas(inv.opts, ['--version', '-v', '--help', '-h']) ? 'shows help for ' + tool : 'runs ' + tool + ' with no package'));
    return null;
  }
  const first = rest[0] as Arg;
  if (URL_RE.test(first.text) && !CODE_HOST_RE.test(first.text)) {
    // npx https://host/x.tgz: not a package from the registry
    remoteCode(w, fromHost(first.text), tool);
    return null;
  }
  let name = first.text;
  const m = VERSION_AT_RE.exec(name);
  if (m !== null) name = m[1] as string;
  const eqeq = name.indexOf('==');
  if (eqeq > 0) name = name.slice(0, eqeq);
  const bracket = name.indexOf('[');
  if (bracket > 0) name = name.slice(0, bracket);
  const bare = toolName(name);
  // yarn test runs the script of that name, yarn drizzle-kit the program
  const script = !fetched && (has(SCRIPT_WORDS, bare) || has(COMMON_NAMES, bare));
  if (!script && !(first.dyn && first.text.charAt(0) === '$') && w.api.hasTool(bare)) {
    const nested: Arg[] = [mkArg(bare)];
    for (const r of rest.slice(1)) nested.push(r);
    return w.api.runArgs(w, nested, inv.stdin, inv.out);
  }
  if (!fetched) {
    emit(w, fx('exec', tool, tool, first.show, '', 0, '', 'runs the ' + inv.spec.noun + ' script ' + showTarget(first.show)));
    return null;
  }
  addOnce(w.flags, 'package');
  emit(w, fx('exec', tool + '.run', tool, first.show, '', 0, '', 'runs the package ' + showTarget(first.show) + ' with ' + tool + (rest.length > 1 ? ' and arguments' : '')));
  return null;
};
