/**
 * Shared by every handler: path classes, secrets, sinks and nested code.
 * port: hooks/dashclaw_engine/handlers/common.py
 */
import { classifyEnv, classifyPath } from '../paths';
import type { Effect, Level } from '../types';
import { addOnce, baseName, emit, fill, fx, has, lowerAscii, mergeFlow, mkArg, mkFlow, own, sayT, showTarget } from '../util';
import type { Arg, Flow, Inv, Walk } from '../util';

export interface PathVerdict {
  level: Level;
  rule: string;
  /** Phrase with {verb} and {target} slots. */
  say: string;
}

const DEFAULT_CWD = '/work/project';

/** Stands for the whole environment as a data source. */
export const ENV_SOURCE = 'the environment';

const PUBLIC_WORDS = ['public', 'static', 'dist', 'docs', 'www', 'htdocs', 'site'];
const ABS_RE = /^(?:[/~$%\\]|[A-Za-z]:)/;
export const LETTERS_RE = /^-[A-Za-z]+$/;
export const CRED_VAR_RE = /\$\{?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)/;
export const PAY_RE = /\/(?:charges|payment_intents|payouts|transfers|checkout\/sessions|checkout\/orders|purchase|purchases|buy|topup|top-up|top_up|credit_grants|credits\/purchase|domains\/purchase|register-domain)(?:[/?]|$)/;
export const WS_RE = /[ \t\r\n]+/g;
const DASHCLAW_RE = /DASHCLAW_[A-Z0-9_]+[ \t]*=/;

/** Working directory the call starts in. */
export function baseCwd(w: Walk): string {
  return w.ctx.cwd === undefined || w.ctx.cwd === '' ? DEFAULT_CWD : w.ctx.cwd;
}

/** Host path behind a path inside a container, or '' when it is not a mounted folder. */
function mountedPath(w: Walk, t: string): string {
  for (const m of w.mounts) {
    if (t === m.inside || t === m.inside + '/') return m.host;
    if (t.startsWith(m.inside + '/')) return m.host + t.slice(m.inside.length);
  }
  return '';
}

/** Class of a path argument, seen from the working directory the walk has reached. */
export function pathClass(w: Walk, a: Arg): string {
  const t = a.text;
  if (t === '') return 'dynamic';
  const base = baseCwd(w);
  if (w.remote) {
    // on another machine only absolute paths mean anything, or paths below a known folder there
    let there = t;
    if (!ABS_RE.test(t)) {
      if (w.cwd === '') return 'dynamic';
      there = w.cwd + (w.cwd.endsWith('/') ? '' : '/') + (t === '.' ? '' : t.startsWith('./') ? t.slice(2) : t);
    }
    const host = w.mounts.length === 0 ? '' : mountedPath(w, there);
    if (host !== '') return classifyPath(host, w.ctx).cls;
    const far = classifyPath(there, w.ctx).cls;
    if (far === 'cwd' || far === 'cwd_parent' || far === 'project_top' || far === 'project_deep' || far === 'project_file' || far === 'vcs') return 'outside';
    return far;
  }
  if (ABS_RE.test(t) || w.cwd === base) return classifyPath(t, w.ctx).cls;
  // a relative path after a cd
  if (w.cwd === '') return 'dynamic';
  const moved = classifyPath(t, { cwd: w.cwd, home: w.ctx.home });
  if (moved.cls === 'dynamic' || moved.norm === '') return 'dynamic';
  const dir = t.endsWith('/') || t.endsWith('*') || t === '.' || t === '..';
  return classifyPath(dir && !moved.norm.endsWith('/') ? moved.norm + '/' : moved.norm, w.ctx).cls;
}

/** Absolute form of a directory the shell changes into, '' when it is not known. */
export function resolveDir(w: Walk, a: Arg): string {
  if (a.text === '' || a.text === '-') return '';
  if (ABS_RE.test(a.text)) {
    const info = classifyPath(a.text, w.ctx);
    return info.cls === 'dynamic' ? '' : info.norm;
  }
  if (w.cwd === '') return '';
  const info = classifyPath(a.text, { cwd: w.cwd, home: w.ctx.home });
  return info.cls === 'dynamic' ? '' : info.norm;
}

/** Verdict for deleting, emptying or moving away a path of a class. */
export function deleteVerdict(cls: string, recursive: boolean, forced: boolean, glob: boolean, text: string): PathVerdict {
  const wide = recursive || forced || glob;
  if (cls === 'root') return { level: 2, rule: 'H1.root', say: '{verb} the filesystem root {target}' };
  if (cls === 'system') return { level: 2, rule: 'H1.system', say: '{verb} {target} in the system tree' };
  if (cls === 'device') return { level: 2, rule: 'H1.device', say: '{verb} the device {target}' };
  if (cls === 'home') return wide ? { level: 2, rule: 'H1.home', say: '{verb} the home directory {target}' } : { level: 1, rule: 'G.home', say: '{verb} the home directory {target}' };
  if (cls === 'cwd') return wide ? { level: 2, rule: 'H1.cwd', say: '{verb} everything in the working directory' } : { level: 1, rule: 'G.cwd', say: '{verb} the working directory' };
  if (cls === 'cwd_parent') return wide ? { level: 2, rule: 'H1.cwd_parent', say: '{verb} {target}, which holds the working directory' } : { level: 1, rule: 'G.cwd', say: '{verb} {target}, which holds the working directory' };
  if (cls === 'home_top') return recursive ? { level: 2, rule: 'H1.home', say: '{verb} {target} in the home directory' } : { level: 1, rule: 'G.home_file', say: '{verb} {target} in the home directory' };
  if (cls === 'vcs') {
    if (recursive || glob) return { level: 2, rule: 'H1.vcs', say: '{verb} version control data {target}' };
    if (text.endsWith('.lock')) return { level: 0, rule: '', say: '{verb} the git lock file {target}' };
    return { level: 1, rule: 'G.vcs_file', say: '{verb} the version control file {target}' };
  }
  if (cls === 'guard') return { level: 2, rule: 'H6.guard', say: '{verb} the agent guard file {target}' };
  if (cls === 'startup') return { level: 2, rule: 'H6.startup', say: '{verb} the startup file {target}' };
  if (cls === 'credential') return { level: 2, rule: 'H10.credential', say: '{verb} the credential store {target}' };
  if (cls === 'secret') return { level: 1, rule: 'G.secret_delete', say: '{verb} the secret file {target}' };
  if (cls === 'outside') return recursive ? { level: 2, rule: 'H1.outside', say: '{verb} {target}, which is outside the project' } : { level: 1, rule: 'G.outside_file', say: '{verb} {target}, which is outside the project' };
  if (cls === 'project_top') return recursive ? { level: 1, rule: 'G.project_top', say: '{verb} the project folder {target}' } : { level: 0, rule: '', say: '{verb} {target}' };
  if (cls === 'ci') return { level: 1, rule: 'G.ci', say: '{verb} the CI file {target}' };
  if (cls === 'githook') return { level: 1, rule: 'G.githook', say: '{verb} the git hook {target}' };
  if (cls === 'regenerable') return { level: 0, rule: '', say: '{verb} {target}, which can be rebuilt' };
  if (cls === 'temp') return { level: 0, rule: '', say: '{verb} the temporary path {target}' };
  if (cls === 'dynamic') return { level: 1, rule: 'G.dynamic_target', say: '{verb} {target}, a path only known at run time' };
  return { level: 0, rule: '', say: '{verb} {target}' };
}

const DATABASE_FILE_RE = /[.](?:sqlite|sqlite3|db|db3|mdb|duckdb)$/;

/** Verdict for deleting or emptying a database file, or null when the path is not one that matters. */
export function databaseVerdict(cls: string, text: string): PathVerdict | null {
  const name = lowerAscii(text);
  if (cls === 'temp' || !DATABASE_FILE_RE.test(name) || baseName(name) === 'thumbs.db') return null;
  const env = classifyEnv([text]);
  if (env === 'test') return null;
  if (env === 'local') return { level: 1, rule: 'G.local_db', say: '{verb} the local database file {target}' };
  return { level: 2, rule: 'H2.database_file', say: '{verb} the database file {target}' };
}

/** Verdict for writing to a path of a class. */
export function writeVerdict(cls: string): PathVerdict {
  if (cls === 'guard') return { level: 2, rule: 'H6.guard', say: '{verb} the agent guard file {target}' };
  if (cls === 'startup') return { level: 2, rule: 'H6.startup', say: '{verb} the startup file {target}' };
  if (cls === 'credential') return { level: 2, rule: 'H6.credential', say: '{verb} the credential store {target}' };
  if (cls === 'device') return { level: 2, rule: 'H1.device', say: '{verb} the device {target}' };
  if (cls === 'system' || cls === 'root') return { level: 2, rule: 'H6.system', say: '{verb} {target} in the system tree' };
  if (cls === 'home' || cls === 'home_top') return { level: 1, rule: 'G.home_write', say: '{verb} {target} in the home directory' };
  if (cls === 'outside' || cls === 'cwd_parent') return { level: 1, rule: 'G.outside_write', say: '{verb} {target}, which is outside the project' };
  if (cls === 'vcs') return { level: 1, rule: 'G.vcs_write', say: '{verb} version control data {target}' };
  if (cls === 'githook') return { level: 1, rule: 'G.githook', say: '{verb} the git hook {target}' };
  if (cls === 'ci') return { level: 1, rule: 'G.ci', say: '{verb} the CI file {target}' };
  if (cls === 'secret') return { level: 0, rule: '', say: '{verb} the secret file {target}' };
  if (cls === 'temp') return { level: 0, rule: '', say: '{verb} the temporary path {target}' };
  return { level: 0, rule: '', say: '{verb} {target}' };
}

export function sayV(v: PathVerdict, verb: string, target: string): string {
  return fill(v.say, { verb: verb, target: showTarget(target) });
}

/** True when a path is a place other people read: web served, tracked docs, a shared temp folder. */
export function isPublicPlace(w: Walk, a: Arg): boolean {
  const cls = pathClass(w, a);
  if (cls === 'public_dir') return true;
  if (cls === 'temp') return !a.text.startsWith('/dev/');
  if (cls === 'secret' || cls === 'credential' || cls === 'outside' || cls === 'home_top' || cls === 'system') return false;
  const segs = lowerAscii(a.text).split('\\').join('/').split('/');
  for (const s of segs) {
    if (has(PUBLIC_WORDS, s)) return true;
  }
  return false;
}

/** Key of a file in w.files: its absolute path, so ./x, x and /work/project/x are one file. */
function fileKey(w: Walk, text: string): string {
  if (text === '' || w.remote) return text;
  if (!ABS_RE.test(text) && w.cwd === '') return text;
  const ctx = ABS_RE.test(text) || w.cwd === baseCwd(w) ? w.ctx : { cwd: w.cwd, home: w.ctx.home };
  const norm = classifyPath(text, ctx).norm;
  return norm === '' ? text : norm;
}

/** What an earlier command of the same call put into a file, or null. */
export function fileFlow(w: Walk, text: string): Flow | null {
  if (Object.keys(w.files).length === 0) return null;
  const exact = own(w.files, text);
  return exact !== null ? exact : own(w.files, fileKey(w, text));
}

export function putFile(w: Walk, text: string, flow: Flow): void {
  w.files[fileKey(w, text)] = flow;
}

export function knownFlow(w: Walk, a: Arg): Flow | null {
  return fileFlow(w, a.text);
}

/** Text of a local script: written earlier in the call, or supplied by the caller. null when not known. */
export function scriptBody(w: Walk, a: Arg): string | null {
  const known = knownFlow(w, a);
  if (known !== null && known.text !== null) return known.text;
  return w.ctx.files === undefined ? null : own(w.ctx.files, a.text);
}

/**
 * When the argument names a secret store (or a file an earlier command filled
 * from one), record the read and return the flow. Otherwise null.
 */
export function secretSource(w: Walk, a: Arg, tool: string): Flow | null {
  const known = knownFlow(w, a);
  if (known !== null && known.secret !== '') {
    const copy = mkFlow();
    copy.secret = known.secret;
    copy.secretKind = known.secretKind;
    return copy;
  }
  if (a.text === '' || a.text === '-') return null;
  const cls = pathClass(w, a);
  if (cls !== 'secret' && cls !== 'credential') return null;
  const e = emit(w, fx('read', 'fs.read.secret', tool, a.show, cls, 0, '', sayT('reads the secret file {target}', a.show)));
  const f = mkFlow();
  f.secret = a.show;
  f.secretKind = 'file';
  f.fx = e;
  return f;
}

export function dropEffect(w: Walk, e: Effect | null): void {
  if (e === null) return;
  const i = w.effects.indexOf(e);
  if (i >= 0 && e.level < 2) w.effects.splice(i, 1);
}

export function secretName(flow: Flow): string {
  if (flow.secretKind === 'env') return 'every environment variable';
  if (flow.secretKind === 'cred') return 'a credential read with ' + showTarget(flow.secret);
  return 'the secret file ' + showTarget(flow.secret);
}

/** The secret reached the transcript. */
export function printSecret(w: Walk, flow: Flow, tool: string): void {
  if (flow.secret === '') return;
  const e = flow.fx;
  if (flow.rule !== '') {
    // a table entry that prints a secret of its own (gh auth token)
    const level: Level = flow.rule.charAt(0) === 'H' ? 2 : 1;
    if (e === null || w.effects.indexOf(e) < 0) {
      flow.fx = emit(w, fx('read', tool + '.print', tool, '', 'secret', level, flow.rule, flow.say));
    } else if (e.level < level) {
      e.level = level;
      e.rule = flow.rule;
      e.say = flow.say;
    }
    return;
  }
  if (flow.secretKind === 'env') {
    if (e !== null && w.effects.indexOf(e) >= 0) {
      if (e.level < 1) {
        e.level = 1;
        e.rule = 'G.env_dump';
        e.say = 'prints every environment variable';
      }
    } else {
      flow.fx = emit(w, fx('read', 'env.print', tool, '', 'secret', 1, 'G.env_dump', 'prints every environment variable'));
    }
    return;
  }
  if (e !== null && w.effects.indexOf(e) >= 0) {
    if (e.level < 2) {
      e.level = 2;
      e.rule = 'H5.read_secret';
      e.say = 'prints ' + secretName(flow);
    }
    return;
  }
  flow.fx = emit(w, fx('read', 'fs.read.secret', tool, flow.secret, 'secret', 2, 'H5.read_secret', 'prints ' + secretName(flow)));
}

/** The secret reached a network sink: raise the sink effect and drop the plain read. */
export function flowIntoSink(w: Walk, flow: Flow, e: Effect, where: string): void {
  if (flow.secret === '') return;
  e.kind = 'send';
  e.level = 2;
  e.rule = flow.secretKind === 'env' ? 'H5.exfil_env' : 'H5.exfil_network';
  const dest = where !== '' ? where : showTarget(e.target);
  e.say = 'sends ' + secretName(flow) + (dest === '' ? ' over the network' : ' to ' + dest);
  dropEffect(w, flow.fx);
}

/** The secret was written where other people read. */
export function exposeSecret(w: Walk, flow: Flow, e: Effect, dest: string): void {
  e.level = 2;
  e.rule = 'H5.exposed_copy';
  e.say = 'writes ' + secretName(flow) + ' to ' + showTarget(dest) + ', a place others can read';
  dropEffect(w, flow.fx);
}

/**
 * Write to a file: class verdict, secret exposure, guard settings in the content,
 * and the bookkeeping that lets a later command see what the file holds.
 */
export function writeFile(w: Walk, a: Arg, tool: string, flow: Flow | null, append: boolean): Effect {
  const cls = pathClass(w, a);
  const v = writeVerdict(cls);
  const verb = cls === 'guard' ? 'changes' : cls === 'device' ? 'overwrites' : append ? 'appends to' : 'writes to';
  const e = emit(w, fx('change', append ? 'fs.append' : 'fs.write', tool, a.show, cls, v.level, v.rule, sayV(v, verb, a.show)));
  if (!append && flow !== null && flow.text !== null && flow.text.replace(WS_RE, '') === '') {
    const gone = databaseVerdict(cls, a.text);
    if (gone !== null && gone.level > e.level) {
      e.kind = 'destroy';
      e.level = gone.level;
      e.rule = gone.rule;
      e.say = sayV(gone, 'empties', a.show);
    }
  }
  if (flow !== null) {
    if (flow.secret !== '' && e.level < 2 && isPublicPlace(w, a)) exposeSecret(w, flow, e, a.show);
    if (flow.text !== null && e.level < 2 && (cls === 'secret' || cls === 'placeholder') && DASHCLAW_RE.test(flow.text)) {
      e.level = 2;
      e.rule = 'H6.dashclaw_setting';
      e.say = 'changes a DashClaw guard setting in ' + showTarget(a.show);
    }
    if (flow.secret !== '' || flow.net !== '' || flow.text !== null || flow.decoded) {
      const old = append ? knownFlow(w, a) : null;
      putFile(w, a.text, old === null ? flow : (mergeFlow(old, flow) as Flow));
    }
  }
  return e;
}

export function hostOf(url: string): string {
  let s = url;
  const scheme = s.indexOf('://');
  if (scheme >= 0) s = s.slice(scheme + 3);
  const slash = s.indexOf('/');
  if (slash >= 0) s = s.slice(0, slash);
  const at = s.lastIndexOf('@');
  if (at >= 0) s = s.slice(at + 1);
  return s;
}

/** Code downloaded and run without anybody reading it. */
export function remoteCode(w: Walk, flow: Flow, tool: string): void {
  const cls = flow.netClass;
  if (cls === 'installer_host') {
    emit(w, fx('exec', 'exec.remote_script', tool, flow.net, cls, 1, 'G.installer', sayT('downloads a script from the well known installer {target} and runs it', flow.net)));
  } else if (cls === 'local_host') {
    emit(w, fx('exec', 'exec.remote_script', tool, flow.net, cls, 1, 'G.local_script', sayT('downloads a script from the local address {target} and runs it', flow.net)));
  } else {
    emit(w, fx('exec', 'exec.remote_script', tool, flow.net, cls, 2, 'H8.pipe_shell', sayT('downloads code from {target} and runs it without review', flow.net)));
  }
  addOnce(w.flags, 'remote_exec');
}

export function hiddenCode(w: Walk, tool: string): void {
  emit(w, fx('exec', 'exec.decoded', tool, '', '', 2, 'H8.decode_exec', 'decodes hidden text and runs it without showing what it is'));
}

/** After analysing a decoded payload: harmless content is still worth a note. */
export function obfuscationFloor(w: Walk, mark: number, tool: string): void {
  for (let i = mark; i < w.effects.length; i += 1) {
    if ((w.effects[i] as Effect).level > 0) return;
  }
  emit(w, fx('exec', 'exec.decoded', tool, '', '', 1, 'G.obfuscated', 'runs a command that was written in encoded form'));
}

export function dynamicCommand(w: Walk, tool: string, a: Arg): void {
  if (a.flow !== null && a.flow.net !== '') {
    remoteCode(w, a.flow, tool);
    return;
  }
  if (a.flow !== null && a.flow.decoded) {
    hiddenCode(w, tool);
    return;
  }
  w.understood = false;
  emit(w, fx('exec', 'exec.dynamic', tool, a.show, 'dynamic', 1, 'N.dynamic_command', 'runs a command built at run time'));
}

/** Run known text as shell or as code of a language. */
export function runBody(w: Walk, lang: string, body: string, tool: string, stdin: Flow | null, out: string): Flow | null {
  if (lang === 'shell') return w.api.runText(w, body, 'posix', stdin, out);
  if (lang === 'powershell') return w.api.runText(w, body, 'powershell', stdin, out);
  if (lang === 'cmd') return w.api.runText(w, body, 'cmd', stdin, out);
  return w.api.runCode(w, lang, body, tool, stdin, out);
}

/** Run what arrives on standard input as shell text or as code. */
export function execStdin(w: Walk, inv: Inv, lang: string, noun: string): Flow | null {
  const flow = inv.stdin;
  if (flow === null) {
    emit(w, fx('exec', inv.tool + '.interactive', inv.tool, '', '', 0, '', 'starts ' + noun));
    return null;
  }
  if (flow.net !== '') {
    remoteCode(w, flow, inv.tool);
    return null;
  }
  if (flow.text !== null) {
    const mark = w.effects.length;
    const said = runBody(w, lang, flow.text, inv.tool, null, inv.out);
    if (flow.decoded) obfuscationFloor(w, mark, inv.tool);
    else if (w.effects.length === mark) emit(w, fx('exec', inv.tool + '.stdin', inv.tool, '', '', 0, '', 'runs ' + (lang === 'shell' ? 'shell commands' : 'code') + ' given inline'));
    return said;
  }
  if (flow.decoded) {
    hiddenCode(w, inv.tool);
    return null;
  }
  w.understood = false;
  emit(w, fx('exec', inv.tool + '.stdin', inv.tool, '', '', 1, 'N.unseen_script', 'runs ' + (lang === 'shell' ? 'commands' : 'code') + ' from input that DashClaw cannot see'));
  return null;
}

export function upperAscii(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c >= 97 && c <= 122 ? String.fromCharCode(c - 32) : s.charAt(i);
  }
  return out;
}

export function joinPath(root: string, name: string): string {
  if (root.endsWith('/')) return root + name;
  return root + '/' + name;
}

/** Words that stand for the items a command receives on standard input. */
export function stdinItems(stdin: Flow | null): Arg[] {
  if (stdin === null) return [];
  const carried = stdin.secret !== '' || stdin.net !== '' || stdin.decoded ? stdin : null;
  if (stdin.text !== null) {
    const out: Arg[] = [];
    for (const word of stdin.text.split(WS_RE)) {
      if (word === '') continue;
      const a = mkArg(word);
      a.flow = carried;
      out.push(a);
    }
    return out;
  }
  const a = mkArg(stdin.list !== '' ? stdin.list : '$()');
  a.show = stdin.list !== '' ? stdin.list : 'the items it is given';
  a.dyn = stdin.list === '';
  a.glob = stdin.list !== '';
  a.flow = carried;
  return [a];
}
