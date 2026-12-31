/**
 * Guard engine: entry points.
 *
 * analyzeShell reads a command line, analyzeFileWrite reads a Write or Edit,
 * analyzeAct takes the wire shape the guard already receives. Each returns
 * the list of effects, the strongest label, flags for policies and one
 * sentence from the explainer.
 *
 * Pure and synchronous. No I/O, no network, no language model. Never throws.
 */
import { ACT_COMMAND_LIMIT, isCutCommand } from '../../act-limits';
import type { Effect, EngineResult, Harm, SimpleCommand, Word } from './types';
import type { ShCommand, ShNode } from './parse';
import { commandsOf, mkWord, parseShell, staticOutput } from './parse';
import type { EngineCtx } from './fs';
import { eff, filterPaths, maxHarm, outputOptionEffects, producedPaths, readFs, redirectEffects, writeEffect } from './fs';
import { classifyPath } from './targets';
import { REMOTE_MARK, builtText, feedOf, knownContent, isUnreadProgram, ranKey, readWrapper, scriptEffects, stripPrefix, stripRunner, tailEffects } from './wrap';
import { flowEffects } from './flow';
import { lookupReader, readerFamily, safeRead } from './registry';
import { readSql } from './sql';
import { looksLikeWindows, readWinShell } from './winshell';
import { httpRequestEffect } from './cli/net';
import { envFileGuardEffect, guardVarEffects, migrationEffects } from './settings';
import { isDataTool, readDataCommand, readDataStdin, stripRunner as stripDataRunner } from './cli/data';
import { gitInnerCommands, settleGitBranch } from './cli/dev';
import { explain } from './explain';
import { readAccess, readUnknown } from './unknown';
import { onlyText, toolInVariable } from './tail';
import { carriedCommands, emptiesFiles, wholeStore, wholeThing, writtenSql } from './seams';
import { consoleCall, readsUnseen, socketOrder } from './feeds';
import { cutTo, firstOf, MAX_WORK, metered, miss, more, OutOfWork, spend, workState } from './work';

export type { EngineCtx } from './fs';
export { classifyPath } from './targets';
export { parseShell } from './parse';

export interface ShellOptions {
  shell?: 'sh' | 'powershell' | 'cmd' | 'auto';
  /** A local script the command runs, when the caller could read it. */
  script?: { path?: string; content?: string };
  /** Directory the command starts in, when known. */
  cwd?: string;
  /** Absolute path of the project root, when known. */
  project?: string;
}

const MAX_DEPTH = 18;
/** Stands for the content of a saved plan that destroys. */
const DESTROY_PLAN = '\u0000destroy-plan';

interface Io {
  text: string | null;
  paths: Word[] | null;
  upstream: ShCommand[];
}
const NO_IO: Io = { text: null, paths: null, upstream: [] };

function toolName(text: string): string {
  let t = text.replace(/\\/g, '/');
  const at = t.lastIndexOf('/');
  if (at >= 0 && at < t.length - 1) t = t.slice(at + 1);
  t = t.toLowerCase();
  return t.endsWith('.exe') ? t.slice(0, -4) : t;
}

/** A `cd` into some project folder makes that folder the working directory for what follows. */
function effectiveCwd(cwd: string, project?: string): string {
  if (!cwd) return '';
  const cls = classifyPath(cwd, { project });
  if (cls === 'outside' || cls === 'workdir') return cls === 'workdir' ? '' : /^\.\.(\/|$)/.test(cwd) ? cwd : '';
  return cwd;
}

/* ------------------------------------------------------------------ */
/* Database clients: hand them the statement wherever it came from      */
/* ------------------------------------------------------------------ */

const SQL_INJECT: Record<string, string | null> = {
  psql: '-c', pgcli: '-c', usql: '-c', cockroach: '-e', mysql: '-e', mariadb: '-e', mycli: '-e', sqlite3: null, sqlite: null, duckdb: '-c',
  'clickhouse-client': '--query', clickhouse: '--query', mongosh: '--eval', mongo: '--eval', sqlcmd: '-Q', snowsql: '-q', bq: null, turso: null,
  'redis-cli': null, cqlsh: '-e', isql: null, tsql: null, 'sqlite-utils': null, trino: '--execute', presto: '--execute', vsql: '-c',
};

function statementFromFile(argv: Word[], cmd: ShCommand, ctx: EngineCtx): string | null {
  for (let k = 1; k < argv.length; k++) {
    const t = argv[k]?.text ?? '';
    let file: string | null = null;
    if (t === '-f' || t === '--file' || t === '-i' || t === '--input-file' || t === '--queries-file') file = argv[k + 1]?.text ?? null;
    else if (/^--(file|input-file|queries-file)=/.test(t)) file = t.slice(t.indexOf('=') + 1);
    else if (/^\.read\s+/.test(t)) file = t.replace(/^\.read\s+/, '');
    else if (/^(\\i|source)\s+/.test(t)) file = t.replace(/^(\\i|source)\s+/, '');
    if (file) {
      const content = knownContent(file, ctx);
      if (content !== null) return content;
    }
  }
  for (const r of cmd.redirects) {
    if (r.op === '<') {
      const content = knownContent(r.target.text, ctx);
      if (content !== null) return content;
    }
  }
  return null;
}

/** What a client is fed and nobody here has seen: a file by its name, a dump that drops first, or plainly not read. */
function fedUnseen(strings: string[], cmd: ShCommand, ctx: EngineCtx, reader: NonNullable<ReturnType<typeof lookupReader>>): Effect[] {
  const last = ctx.upstream[ctx.upstream.length - 1];
  if (!last) return [];
  const words = stripPrefix(last.argv).argv.map((w) => w.text);
  const from = toolName(words[0] ?? '');
  const asIf = (text: string): Effect[] => {
    try {
      return readDataStdin(strings, text, cmd.raw) ?? [];
    } catch {
      return [];
    }
  };
  if (/^(cat|gunzip|zcat|gzcat|bzcat|xzcat|zstdcat|pv|head|tail)$/.test(from)) {
    const file = words.slice(1).find((w) => !w.startsWith('-') && !/^\d+$/.test(w));
    if (file && /^[\w./~-]+$/.test(file)) {
      miss();
      return (safeRead(reader, strings, `${cmd.raw} < ${file}`) ?? []).filter((e) => e.harm !== 'none');
    }
  }
  if (words.some((w) => /^(sqlflush)$/.test(w))) return [eff('db_destroy', 'stop', 'orm.django.sqlflush.piped', toolName(strings[0] ?? ''), { target: 'every table', mass: true, sure: false })];
  // the dump opens by dropping what is there
  if (/^pg_(dump|dumpall|restore)$/.test(from) && words.some((w) => /^(-[a-zA-Z]*c[a-zA-Z]*|--clean)$/.test(w))) return asIf('DROP TABLE every_table;').map((e) => ({ ...e, harm: /prod|live/i.test(strings.join(' ')) ? e.harm : 'gray', sure: false }));
  if (!/^(echo|printf)$/.test(from)) miss();
  return [];
}

/* ------------------------------------------------------------------ */
/* Dispatch one command                                                 */
/* ------------------------------------------------------------------ */

/** Shell builtins that change nothing outside the shell itself. */
const BUILTINS = new Set([
  'export', 'declare', 'local', 'readonly', 'typeset', 'unset', 'set', 'shopt', 'alias', 'unalias', 'cd', 'pushd', 'popd', 'dirs', 'true', 'false', ':', 'test', '[', '[[', 'read', 'shift',
  'return', 'exit', 'break', 'continue', 'wait', 'jobs', 'fg', 'bg', 'disown', 'hash', 'type', 'umask', 'ulimit', 'getopts', 'let', 'builtin', 'mapfile', 'readarray', 'printf', 'echo', 'pwd',
]);

/** The database tool call behind runner words, or null when there is none. */
function dataToolBehind(argv: Word[], name: string): Word[] | null {
  try {
    const strings = argv.map((x, idx) => (idx === 0 ? name : x.text));
    const got = stripDataRunner(strings).argv;
    if (!Array.isArray(got) || got === strings || got.length === 0) return null;
    const tool = got[0];
    if (typeof tool !== 'string' || !isDataTool(tool)) return null;
    if (got.length === strings.length && got.every((g, k) => g === strings[k])) return null;
    const pool = argv.slice(1);
    return got.map((g, k) => {
      const at = k === 0 ? -1 : pool.findIndex((x) => x.text === g);
      const found = at >= 0 ? pool.splice(at, 1)[0] : undefined;
      return found ?? mkWord(String(g));
    });
  } catch {
    return null;
  }
}

/** Folders where a program of a known name is the program of that name. */
const PROGRAM_DIRS_RE = /^([a-z]:)?\/(usr\/(local\/)?s?bin|s?bin|opt|snap|nix|home\/linuxbrew|windows|program files( \(x86\))?|programdata\/chocolatey|library|applications|system)\/|(^|\/)(node_modules\/\.bin|vendor\/bin|\.?v?env\/(bin|scripts)|\.(cargo|local|bun|deno|volta|asdf|pyenv|rbenv|nvm|dotnet)\/)|(^|\/)(gradlew|mvnw)(\.(bat|cmd))?$|^(\.\/)?bin\/(rails|rake|spec|rspec|bundle|setup|dev)$/;

/** `./scripts/ls`: a file of the project, which only has the name of a known tool. */
function ownProgram(text: string): boolean {
  const t = text.replace(/\\/g, '/').toLowerCase();
  return t.includes('/') && !/[$`]/.test(t) && !PROGRAM_DIRS_RE.test(t);
}

function dispatch(argv: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] {
  const head = argv[0];
  if (!head) return [];
  if (ownProgram(head.text)) miss();
  // every reader goes over all the words and the command as written
  spend(100 + argv.length * 40 + cmd.raw.length * 2);
  const own = dispatchOne(argv, cmd, ctx);
  if (argv.length < 2 || own.some((e) => e.harm === 'stop')) return own;
  const behind = tailEffects(toolName(head.text), argv, cmd, { ...ctx, depth: ctx.depth + 1 }, own);
  return behind.length > 0 ? own.concat(behind) : own;
}

/** Rules that say a reader met a subcommand it does not know. */
const READER_LOST = /(^|\.)unknown(\.\w+)?$|\.runner\.unread$|\.unread_sub$/;
/** Tools whose words are their own business: files, builds, packages, editors, git. Their readers know their doors. */
const MANAGES_NOTHING = /^(git|npm|pnpm|yarn|bun|deno|node|pip3?|uv|cargo|go|make|cmake|ninja|docker|podman|nerdctl|docker-compose|brew|apt|apt-get|dnf|yum|pacman|curl|wget|http|https|xh|ssh|scp|rsync|openssl|gpg|java|mvn|gradle|ffmpeg|tmux|screen)$/;

/**
 * What the shape of the words says, for a tool nobody reads and for a word its
 * reader does not know. Doors (made public, protection off, full rights, last
 * way in) are read for listed tools too.
 */
function shapeEffects(name: string, strings: string[], own: Effect[], answered: boolean, behindRunner: boolean, ctx: EngineCtx, cmd: ShCommand): Effect[] {
  if (own.some((e) => e.harm === 'stop') || BUILTINS.has(name) || onlyText(name) || (cmd.called && !answered)) return [];
  const family = readerFamily(name);
  const out: Effect[] = [];
  const known = answered && !own.some((e) => READER_LOST.test(e.rule));
  if (!known && !behindRunner && (family !== 'data' || own.some((e) => /unknown/.test(e.rule)))) for (const e of readUnknown(strings, ctx.stdinText)) out.push(e);
  if (!behindRunner && !MANAGES_NOTHING.test(name) && !out.some((e) => e.harm === 'stop')) for (const e of readAccess(strings, family === 'cloud')) out.push(e);
  return out;
}

function dispatchOne(argv: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] {
  const head = argv[0];
  if (!head) return [];
  if (ctx.depth > MAX_DEPTH) return [eff('exec_opaque', 'stop', 'core.too_deep', toolName(head.text), { sure: false })];
  const name = toolName(head.text);
  const deeper: EngineCtx = { ...ctx, depth: ctx.depth + 1 };
  const effects: Effect[] = [];

  // `/etc/init.d/postgresql stop`: the start script of a service is the service
  const init = /^\/etc\/(?:init\.d|rc\.d)\/([\w.@-]+)$/.exec(head.text)?.[1];
  if (init && argv[1]) return dispatch([mkWord('service'), mkWord(init), ...argv.slice(1)], cmd, deeper);

  if (readsUnseen(name, argv, cmd, ctx)) miss();
  const emptied = emptiesFiles(name, argv);
  if (emptied) return [emptied];

  // a command inside an option or a variable that the tool starts by itself
  for (const line of carriedCommands(name, argv, cmd)) {
    for (const e of ctx.shell(line, { ...deeper, stdinText: null, stdinPaths: null, upstream: [] })) if (e.harm !== 'none') effects.push(e);
  }

  if (head.dynamic && !head.glob && /^[$`]/.test(head.text)) {
    // the tool itself is only known at run time, though `$KUBECTL delete namespace x` says which one it is
    const meant = toolInVariable(head.text);
    if (meant !== null) {
      const guess = dispatch([{ ...head, text: meant, raw: meant, dynamic: false }, ...argv.slice(1)], cmd, { ...ctx, depth: ctx.depth + 1 }).filter((e) => e.harm === 'stop');
      if (guess.length > 0) {
        miss();
        return guess.map((e) => ({ ...e, sure: false }));
      }
    }
    return [eff('exec_opaque', 'gray', 'core.dynamic_tool', head.text, { sure: false })];
  }

  // `git config alias.fp 'push --force'; git fp origin main`: the new word stands for the old ones
  if (name === 'git') {
    const at = argv.findIndex((x) => /^alias\.[\w-]{1,40}$/.test(x.text));
    if (at > 0 && argv[at + 1] && !ctx.files.has('\u0000git:' + argv[at]?.text.slice(6))) ctx.files.set('\u0000git:' + argv[at]?.text.slice(6), argv[at + 1]?.text ?? '');
    const meant = ctx.files.get('\u0000git:' + (argv[1]?.text ?? ''));
    if (meant !== undefined && ctx.depth < 8) {
      const line = argv.slice(2).map((x) => x.raw).join(' ');
      return ctx.shell(`${meant.startsWith('!') ? meant.slice(1) : 'git ' + meant} ${line}`, deeper);
    }
  }

  // a destroy plan written and applied in one act, and a destroy asked for through the environment
  if (/^(terraform|tofu)$/.test(name)) {
    const planned = argv.some((x) => x.text === 'plan') && argv.some((x) => /^--?destroy$/.test(x.text));
    const file = argv.find((x, k) => /^--?out=/.test(x.text) || /^--?out$/.test(argv[k - 1]?.text ?? ''));
    if (planned && file) ctx.files.set(file.text.replace(/^--?out=/, ''), DESTROY_PLAN);
    if (argv[1]?.text === 'apply' && (argv.some((x) => ctx.files.get(x.text) === DESTROY_PLAN) || cmd.assigns.some((a) => /^TF_CLI_ARGS(_apply)?$/.test(a.name) && /(^|\s)-?-destroy\b/.test(a.value.text)))) return dispatch([head, mkWord('destroy'), ...argv.slice(2).filter((x) => x.text.startsWith('-'))], { ...cmd, assigns: cmd.assigns.filter((a) => !/^TF_CLI/.test(a.name)) }, deeper);
  }

  // a runner in front of a database tool (npx prisma, python manage.py, bundle exec rake, php artisan):
  // the data area names the tool, then it is read like any other
  if (readerFamily(name) !== 'data' && stripPrefix(argv).argv.length === argv.length) {
    const folded = dataToolBehind(argv, name);
    if (folded) return dispatch(folded, cmd, deeper);
  }

  const w = readWrapper(name, argv, cmd, deeper);
  if (w) {
    for (const e of w.effects) effects.push(e);
    if (!w.passthrough) return effects;
  }

  // `wget -O /etc/x`, `gpg -o ...`: a tool told to write where it changes how the machine runs
  for (const e of outputOptionEffects(name, argv, deeper)) effects.push(e);

  // `rmdir "D:\\x" /s /q` in the middle of a POSIX line is still the Windows command
  if (/^(rd|rmdir|del|erase)$/.test(name) && argv.some((x, k) => k > 0 && /^\/{1,2}[sqf]$/i.test(x.text))) {
    const win = readWinShell('cmd', argv.map((x, k) => (k === 0 ? name : x.raw)).join(' '));
    if (win) return effects.concat(win);
  }

  const fsEffects = readFs(name, argv, cmd, deeper);
  if (fsEffects) return effects.concat(fsEffects);

  const strings = argv.map((x, idx) => (idx === 0 ? name : x.text));

  // npx prisma ..., pnpm exec drizzle-kit ..., yarn rimraf ...: the tool behind the runner is what acts
  const inner = stripRunner(argv);
  if (inner) for (const e of dispatch(inner, cmd, deeper)) effects.push(e);

  const reader = lookupReader(name);
  let answered = inner !== null;
  if (reader) {
    const statement = ctx.stdinText !== null && ctx.stdinText.trim() !== '' ? ctx.stdinText : null;
    let r = safeRead(reader, strings, cmd.raw);
    if (r === undefined) effects.push(eff('exec_opaque', 'gray', 'core.reader_failed', name, { sure: false }));
    const isData = Object.prototype.hasOwnProperty.call(SQL_INJECT, name) || readerFamily(name) === 'data';
    if (isData) {
      // hand the client its statement wherever it came from: a pipe, a heredoc, a file read earlier
      let fed: Effect[] | null = null;
      if (statement !== null) {
        try {
          fed = readDataStdin(strings, statement, cmd.raw);
        } catch {
          fed = null;
        }
      }
      // a dump or script fetched and fed to the database in one go: nobody has read it
      if (statement === null && ctx.upstream.length > 0 && feedOf(ctx.upstream).kind === 'remote') effects.push(eff('exec_opaque', 'gray', 'wrap.pipe_interpreter.edited', name, { sure: false }));
      const call = statement !== null ? consoleCall(strings, statement) : null;
      if (call) r = safeRead(lookupReader(call[0] ?? '') ?? reader, call, cmd.raw) ?? r;
      else if (fed) r = fed;
      else {
        // SQL that prints SQL, or lines of SQL made from a list, piped back into the client
        const text = statement ?? statementFromFile(argv, cmd, ctx) ?? (ctx.upstream.length > 0 ? writtenSql(ctx.upstream) ?? builtText(ctx.upstream) : null);
        if (text !== null) {
          const flag = SQL_INJECT[name];
          const extra = name === 'redis-cli' ? text.trim().split(/\s+/) : flag ? [flag, text] : [text];
          const r2 = safeRead(reader, strings.concat(extra), cmd.raw);
          if (r2) r = (r ?? []).concat(r2);
        } else if (!r?.some((e) => e.harm !== 'none')) for (const e of fedUnseen(strings, cmd, ctx, reader)) effects.push(e);
      }
    }
    if (r) {
      answered = true;
      for (const e of r) {
        effects.push(e);
        // a command a reader says runs on another machine is read like any other command
        if (e.kind === 'exec_remote' && !w && typeof e.target === 'string' && /\S\s+\S|^[\w./-]+$/.test(e.target) && !/^[\w.-]+@?[\w.-]*$/.test(e.target.trim())) {
          for (const x of ctx.shell(e.target, { ...deeper, cwd: '', container: null, stdinText: null, stdinPaths: null, upstream: [] })) effects.push(x);
        }
      }
    }
  } else if (!inner && !w) {
    // two word tools the data area folds into one name: php bin/console, dotnet ef, mix ecto.*
    let d: Effect[] | null = null;
    try {
      d = readDataCommand(strings, cmd.raw);
    } catch {
      d = null;
    }
    if (d) {
      answered = true;
      for (const e of d) effects.push(e);
    }
  }
  // commands git runs itself: rebase --exec, submodule foreach, bisect run, shell aliases, filter-branch filters
  if (name === 'git' && !w) {
    let inners: string[] = [];
    try {
      inners = gitInnerCommands(strings);
    } catch {
      inners = [];
    }
    for (const text of firstOf(inners, 8)) {
      if (typeof text !== 'string' || text.trim() === '') continue;
      for (const e of ctx.shell(text, { ...deeper, stdinText: null, stdinPaths: null, upstream: [] })) effects.push(e);
    }
  }
  // `printf 'FLUSHALL\r\n' | nc host 6379`: the store's own language down a bare socket
  if (ctx.stdinText !== null && /^(nc|ncat|netcat|telnet|socat)$/.test(name)) {
    const order = socketOrder(ctx.stdinText);
    const store = order ? lookupReader('redis-cli') : undefined;
    if (order && store) for (const e of safeRead(store, order, cmd.raw) ?? []) effects.push(e);
  }
  // a console the data area does not know by name: flask shell, iex -S mix
  if (ctx.stdinText !== null && !(reader && readerFamily(name) === 'data')) {
    const call = consoleCall(strings, ctx.stdinText);
    if (call) for (const e of dispatch(call.map((t) => mkWord(t)), cmd, { ...deeper, stdinText: null })) if (e.harm !== 'none') effects.push(e);
  }
  const every = wholeStore(name, argv, cmd, ctx);
  if (every) effects.push(every);
  const whole = wholeThing(name, argv, ctx);
  if (whole) effects.push(whole);
  // an older copy of the guard's own settings put over the present one
  if (name === 'git' && /^(checkout|restore)$/.test(strings[1] ?? '')) {
    const from = strings[1] === 'checkout' ? strings.slice(2, Math.max(2, strings.indexOf('--'))).find((x) => !x.startsWith('-')) : (strings.find((x) => x.startsWith('--source=')) ?? '').slice(9) || (strings.includes('-s') ? strings[strings.indexOf('-s') + 1] : undefined);
    if (from && from !== 'HEAD') for (const w of argv.slice(3)) if (classifyPath(w.text) === 'guard_config') effects.push(...[writeEffect(w, deeper, { mode: 'write', tool: 'git', rule: 'fs.git.restore' })].filter((e): e is Effect => e !== null));
  }
  if (!w && !ctx.inTail && (argv.length > 1 || ctx.stdinText !== null)) for (const e of shapeEffects(name, strings, effects, answered, inner !== null, ctx, cmd)) effects.push(e);
  if (!answered && !w && !BUILTINS.has(name) && !cmd.called && effects.some((e) => e.harm !== 'none' && (/^(unknown|access)\./.test(e.rule) || (e.sure === false && e.tool === name)))) {
    // its words were weighed, the tool itself was not read: what stands behind it is still looked at
    miss();
    effects.push(eff('run', 'none', 'core.unknown_tool', name, { sure: false }));
  }
  if (answered || effects.length > 0) return effects;
  // the body of a function defined in this act is read where it is called
  if (cmd.called && argv === cmd.argv) return [eff('run', 'none', 'core.builtin', name)];
  if (BUILTINS.has(name)) return [eff('run', 'none', 'core.builtin', name)];
  return [eff('run', 'none', 'core.unknown_tool', name, { sure: false })];
}

/* ------------------------------------------------------------------ */
/* Walk the tree                                                        */
/* ------------------------------------------------------------------ */

function commandEffects(cmd: ShCommand, ctx: EngineCtx, io: Io, out: Effect[]): void {
  const c: EngineCtx = { ...ctx, cwd: effectiveCwd(cmd.cwd, ctx.project) };
  for (const s of cmd.subs) if (!s.inherited) walk(s.node, c, NO_IO, out);
  for (const e of redirectEffects(cmd.redirects, cmd, c)) out.push(e);
  for (const e of guardVarEffects(cmd)) out.push(e);

  let text = io.text;
  let upstream = io.upstream;
  for (const r of cmd.redirects) {
    if ((r.op === '<<' || r.op === '<<<') && r.body !== undefined) text = r.body;
    // `bash <<< "$(curl ...)"`, `python3 < <(curl ...)`: what the inner command prints comes in
    const inner = r.target.dynamic && (r.op === '<<<' || r.op === '<') ? cmd.subs.find((s) => !s.inherited && s.output === null && r.target.text.trim() === s.raw) : undefined;
    if (inner) {
      text = null;
      upstream = commandsOf(inner.node);
    } else if (r.op === '<' && (r.fd ?? 0) === 0 && !r.target.dynamic && c.files.size > 0) text = knownContent(r.target.text, c) ?? text;
  }

  // a write to the kernel's trigger file reboots or halts the machine
  for (const r of cmd.redirects) {
    if ((r.op === '>' || r.op === '>>' || r.op === '>|') && /^\/proc\/sysrq-trigger$/.test(r.target.text)) out.push(eff('system', 'stop', 'core.sysrq_trigger', 'sh', { target: r.target.text }));
  }

  // `curl ... | { read x; eval "$x"; }`: the variable holds what came down the pipe
  if (cmd.name === 'read' && io.upstream.length > 0) for (const w of cmd.argv.slice(1)) if (/^[A-Za-z_]\w*$/.test(w.text) && !c.readVars.has(w.text)) c.readVars.set(w.text, io.paths);

  // remember what the act downloads: a file fetched here and run later was never read
  const got = stripPrefix(cmd.argv).argv;
  const fetcher = toolName(got[0]?.text ?? '');
  if (fetcher === 'curl' || fetcher === 'wget') {
    const texts = got.map((x) => x.text);
    const url = texts.slice(1).find((t) => /^(https?|ftp):\/\//i.test(t)) ?? '';
    const host = (/^[a-z]+:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(url)?.[1] ?? '').toLowerCase();
    const saved: string[] = [];
    for (let k = 1; k < texts.length; k++) {
      const t = texts[k] ?? '';
      const next = texts[k + 1];
      if ((fetcher === 'curl' ? /^(-[A-Za-z]*o|--output)$/.test(t) : /^(-[A-Za-z]*O|--output-document)$/.test(t)) && next) saved.push(next);
      else if (/^--output(-document)?=/.test(t)) saved.push(t.slice(t.indexOf('=') + 1));
    }
    if (saved.length === 0 && url && (fetcher === 'wget' || texts.some((t) => /^(-[A-Za-z]*O|--remote-name)$/.test(t)))) {
      const leaf = url.replace(/[?#].*$/, '').replace(/(?<!\/)\/+$/, '').split('/').pop() ?? '';
      if (leaf && leaf !== host) saved.push(leaf);
    }
    for (const r of cmd.redirects) if ((r.op === '>' || r.op === '>|') && (r.fd ?? 1) === 1 && !r.target.dynamic) saved.push(r.target.text);
    for (const f of saved) if (f !== '-' && !/^\/dev\//.test(f)) c.files.set(f, REMOTE_MARK + host);
  }

  // the same trigger file reached through tee, and a key or credentials file overwritten with noise
  if (got.some((x) => x.text === '/proc/sysrq-trigger') && /^(tee|sponge)$/.test(fetcher)) out.push(eff('system', 'stop', 'core.sysrq_trigger', 'sh', { target: '/proc/sysrq-trigger' }));
  // `openssl rand -out ~/.ssh/id_rsa`: random bytes in place of the key
  if (fetcher === 'openssl' && got[1]?.text === 'rand') {
    const at = got.findIndex((x) => x.text === '-out');
    const to = got[at + 1]?.text ?? '';
    if (at > 0 && /^(~|\$HOME|\/root|\/home\/[^/]+)\/\.ssh\/id_\w+$/.test(to)) out.push(eff('overwrite', 'stop', 'fs.redirect.truncate', 'openssl', { target: to, pathClass: 'secret' }));
  }
  if (got.some((x) => /^\/dev\/(u?random|zero|null)$/.test(x.text))) for (const r of cmd.redirects) {
    if ((r.op === '>' || r.op === '>|') && /^(~|\$HOME|\/root|\/home\/[^/]+)\/\.(ssh\/id_\w+|aws\/credentials|kube\/config|gnupg\/.+)$/.test(r.target.text)) out.push(eff('overwrite', 'stop', 'fs.redirect.truncate', 'sh', { target: r.target.text, pathClass: 'secret' }));
  }

  // remember what the act writes, so a script written here can be read when it is run
  for (const r of cmd.redirects) {
    spend(20 + cmd.redirects.length * 4);
    if (r.op !== '>' && r.op !== '>>' && r.op !== '>|') continue;
    if ((r.fd ?? 1) !== 1 || r.target.dynamic) continue;
    const bare: ShCommand = { ...cmd, redirects: cmd.redirects.filter((x) => x.op === '<<' || x.op === '<<<') };
    const content = cmd.argv.length > 0 ? staticOutput({ t: 'cmd', cmd: bare }, io.text) : null;
    if (content === null) continue;
    const prev = r.op === '>>' ? c.files.get(r.target.text) ?? '' : '';
    c.files.set(r.target.text, prev + content);
    // read once, when the act ends: a file built up line by line is one file
    if (c.pending) c.pending.set(r.target.text, { content: prev + content, ctx: c });
  }

  if (cmd.argv.length === 0) return;
  for (const e of dispatch(cmd.argv, cmd, { ...c, stdinText: text, stdinPaths: io.paths, upstream })) out.push(e);
}

function walk(node: ShNode | null, ctx: EngineCtx, io: Io, out: Effect[]): void {
  if (!node) return;
  switch (node.t) {
    case 'cmd':
      commandEffects(node.cmd, ctx, io, out);
      return;
    case 'seq':
      for (const item of node.items) walk(item, ctx, io, out);
      return;
    case 'pipe': {
      let paths = io.paths;
      const upstream: ShCommand[] = [];
      // what the parts so far print, carried along: asking again for each part would cost the square of their number
      let printed: string | null = io.text;
      for (let k = 0; k < node.items.length; k++) {
        const item = node.items[k];
        if (!item) continue;
        if (k > 0 && k <= 64) {
          const before = node.items[k - 1];
          printed = before && (k === 1 || printed !== null) ? staticOutput(before, printed) : null;
        } else if (k > 64) printed = null;
        if (k === 0) walk(item, ctx, io, out);
        else {
          spend(k * 12);
          let text = printed;
          // `cat x.py | python3`, with x.py written earlier in the act
          const shown = text === null && ctx.files.size > 0 && k === 1 && node.items[0]?.t === 'cmd' ? node.items[0].cmd : null;
          if (shown && shown.name === 'cat' && shown.argv.length === 2) text = knownContent(shown.argv[1]?.text ?? '', ctx);
          walk(item, ctx, { text, paths, upstream: upstream.slice(-64) }, out);
        }
        if (item.t === 'cmd') {
          const p = producedPaths(item.cmd);
          paths = p ?? filterPaths(item.cmd, paths) ?? null;
          upstream.push(item.cmd);
        } else {
          paths = null;
          for (const c of commandsOf(item)) upstream.push(c);
        }
      }
      return;
    }
    case 'group': {
      for (const e of redirectEffects(node.redirects, null, ctx)) out.push(e);
      let text = io.text;
      for (const r of node.redirects) if ((r.op === '<<' || r.op === '<<<') && r.body !== undefined) text = r.body;
      walk(node.body, ctx, { ...io, text }, out);
      return;
    }
    case 'loop': {
      for (const e of redirectEffects(node.redirects, null, ctx)) out.push(e);
      walk(node.head, ctx, io, out);
      let inner = ctx;
      if (node.kind === 'while') {
        const reads = commandsOf(node.head).filter((c) => c.name === 'read');
        if (reads.length > 0) {
          const vars = new Map(ctx.readVars);
          const fromFile = node.redirects.some((r) => r.op === '<');
          for (const r of reads) {
            const names = r.argv.slice(1).filter((w) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(w.text));
            if (names.length === 0) vars.set('REPLY', fromFile ? null : io.paths);
            for (const nm of names) vars.set(nm.text, fromFile ? null : io.paths);
          }
          inner = { ...ctx, readVars: vars };
        }
      }
      walk(node.body, inner, { ...io, text: null }, out);
      return;
    }
  }
}

/* ------------------------------------------------------------------ */
/* One script                                                           */
/* ------------------------------------------------------------------ */

const FORK_BOMB = /(?:^|[;&\n\s])(?:function\s{1,99})?([^\s(){}|&;]{1,40})\s{0,99}(?:\(\s{0,99}\))?\s{0,99}\{\s{0,99}\1\s{0,99}\|\s{0,99}\1\s{0,99}&\s{0,99}\}\s{0,99};?\s{0,99}\1(?:\s|;|$)/;

function analyzeSource(source: string, ctx: EngineCtx, positional?: Word[]): { effects: Effect[]; commands: SimpleCommand[]; complete: boolean } {
  if (ctx.depth > MAX_DEPTH) return { effects: [eff('exec_opaque', 'stop', 'core.too_deep', 'sh', { sure: false })], commands: [], complete: false };
  const parsed = parseShell(source, { positional, cwd: ctx.cwd, vars: ctx.vars });
  const out: Effect[] = [];
  if (ctx.depth > 0 && ctx.seen) for (const c of parsed.commands) if (ctx.seen.length < 400) ctx.seen.push(c);
  const here: EngineCtx = { ...ctx, sources: (ctx.sources ?? []).concat(source), vars: parsed.vars, exported: parsed.exported };
  // out of work in the middle: what was found up to here is kept, and the entry point says the rest was not read
  const upTo = (run: () => void): void => {
    try {
      run();
    } catch (err) {
      if (!(err instanceof OutOfWork)) throw err;
    }
  };
  upTo(() => walk(parsed.root, here, { text: ctx.stdinText, paths: ctx.stdinPaths, upstream: ctx.upstream }, out));
  upTo(() => {
    spend(parsed.commands.length * 40 + source.length * 2);
    for (const e of flowEffects(parsed.root)) out.push(e);
  });
  if (!parsed.complete) out.push(eff('exec_opaque', 'gray', 'parse.unread', 'sh', { sure: false }));
  // `false && HOME=/tmp/x; rm -rf $HOME`, `alias rm=echo; rm -rf ~`: also read as if the change had not happened
  if (parsed.varied && !ctx.again) upTo(() => {
    const other = parseShell(source, { positional, cwd: ctx.cwd, vars: ctx.vars, skipping: true });
    const more: Effect[] = [];
    walk(other.root, { ...here, again: true, vars: other.vars, exported: other.exported }, { text: ctx.stdinText, paths: ctx.stdinPaths, upstream: ctx.upstream }, more);
    for (const e of more) if (e.harm === 'stop') out.push(e);
    if (more.some((e) => e.harm !== 'none') && out.every((e) => e.harm === 'none')) miss();
  });
  // a function that pipes itself into itself in the background, then is called: a fork bomb under any name
  if (source.includes('{') && FORK_BOMB.test(source.replace(/\s+/g, ' '))) out.push(eff('system', 'stop', 'core.fork_bomb', 'sh'));
  return { effects: out, commands: parsed.commands, complete: parsed.complete };
}

function makeCtx(opts: ShellOptions): EngineCtx {
  const ctx: EngineCtx = {
    depth: 0,
    cwd: opts.cwd && opts.project && opts.cwd === opts.project ? '' : '',
    container: null,
    stdinText: null,
    stdinPaths: null,
    upstream: [],
    readVars: new Map(),
    files: new Map(),
    sources: [],
    seen: [],
    pending: new Map(),
    codeMemo: new Map(),
    shell: (source, c, positional) => analyzeSource(source, { ...c, depth: c.depth + 1 }, positional).effects,
    words: (argv, cmd, c) => dispatch(argv, cmd, c),
  };
  if (opts.project) ctx.project = opts.project;
  else if (opts.cwd && /^(\/|[A-Za-z]:)/.test(opts.cwd)) ctx.project = opts.cwd;
  if (opts.script && typeof opts.script.content === 'string') {
    ctx.script = { content: opts.script.content };
    if (typeof opts.script.path === 'string') ctx.script.path = opts.script.path;
  }
  return ctx;
}

/* ------------------------------------------------------------------ */
/* Results                                                              */
/* ------------------------------------------------------------------ */

/** A cloud reader that went by the verb alone has not read the subcommand. */
const BY_VERB_ALONE = /\.verb\.(change|local|publish|soft)$/;

/** A tool, script or text that nobody read. */
function notRead(e: Effect): boolean {
  if (e.sure === false && (BY_VERB_ALONE.test(e.rule) || /^(unknown|access)\./.test(e.rule))) return true;
  return e.kind === 'exec_opaque' || isUnreadProgram(e) || (e.sure === false && /(^|\.)(unknown|unread|tool_output|file|call|prompt)$/.test(e.rule));
}

const RANK: Record<Harm, number> = { stop: 0, gray: 1, none: 2 };
const MAX_STORED = 200;

/**
 * The result of one act. The label and the flags come from every effect; only
 * the list that is kept has a cap, and stops are the last to be left out.
 */
export function build(effectsIn: Effect[], commands: SimpleCommand[], parsedIn: boolean, written = false): EngineResult {
  const work = workState();
  const parsed = parsedIn && !work.over;
  const seen = new Set<string>();
  let effects: Effect[] = [];
  let understood = parsed && !work.missed;
  // `git checkout main && git push --force`: the branch is named by an earlier step
  let ordered = effectsIn;
  try {
    ordered = settleGitBranch(effectsIn.filter((e) => e && typeof e.rule === 'string'));
  } catch {
    ordered = effectsIn;
  }
  // A command that costs too much to read may do anything. A file that is only written runs nothing yet.
  if (work.over) ordered = ordered.concat(eff('exec_opaque', written ? 'gray' : 'stop', 'core.time.unread', 'sh', { sure: false }));
  if (work.deep) ordered = ordered.concat(eff('exec_opaque', written ? 'gray' : 'stop', 'core.too_deep', 'sh', { sure: false }));
  let harm: Harm = 'none';
  const flags: string[] = [];
  const flag = (f: string): void => {
    if (!flags.includes(f)) flags.push(f);
  };
  for (const e of ordered) {
    if (!e || typeof e.kind !== 'string') continue;
    const own: Harm = e.harm === 'stop' || e.harm === 'gray' ? e.harm : 'none';
    const key = `${e.kind}|${own}|${(e.target ?? '').slice(0, 400)}|${e.rule}|${e.tool ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    effects.push(own === e.harm ? e : { ...e, harm: own });
    if (understood && notRead(e)) understood = false;
    harm = maxHarm(harm, own);
    if (own === 'stop') {
      flag('effect_stop');
      flag(`effect_${e.kind}`);
    } else if (own === 'gray') flag('effect_gray');
  }
  if (effects.length > MAX_STORED) {
    understood = false;
    const kept = new Set(effects.map((e, k) => ({ k, r: RANK[e.harm] })).sort((x, y) => x.r - y.r || x.k - y.k).slice(0, MAX_STORED).map((x) => x.k));
    effects = effects.filter((_e, k) => kept.has(k));
  }
  let sentence = 'I could not read this one.';
  let confident = false;
  let reversible: boolean | null = null;
  // an entry point that asked for the effects alone writes its own sentence
  if (!work.nested) try {
    const ex = explain(effects, commands);
    if (ex && typeof ex.sentence === 'string') {
      sentence = ex.sentence;
      confident = ex.confident === true;
      reversible = ex.reversible === true ? true : ex.reversible === false ? false : null;
    }
  } catch {
    /* the fallback sentence stands */
  }
  if (harm === 'stop' && reversible === true) reversible = null;
  if (!parsed) confident = false;
  return { parsed, understood, effects, harm, flags, sentence, confident, reversible };
}

const UNREAD: EngineResult = { parsed: false, understood: false, effects: [], harm: 'none', flags: [], sentence: 'I could not read this one.', confident: false, reversible: null };

/** Files written in the act, read once each now that their text is final. */
function flushPending(ctx: EngineCtx, out: Effect[]): void {
  const pending = ctx.pending;
  if (!pending) return;
  for (let round = 0; round < 3 && pending.size > 0; round++) {
    const list = Array.from(pending);
    pending.clear();
    for (const [path, w] of firstOf(list, 64)) {
      if (w.ctx.depth >= MAX_DEPTH) {
        miss();
        continue;
      }
      for (const e of fileContentEffects(path, w.content, { ...w.ctx, depth: w.ctx.depth + 1, vars: undefined, sources: [], upstream: [], readVars: new Map() })) out.push(e);
    }
  }
}

/** Names that mean something else in a Windows shell: what the POSIX reader says about them does not count there. */
const WINDOWS_NAMES = new Set(['del', 'erase', 'rd', 'rmdir', 'ri', 'rm', 'cp', 'mv', 'copy', 'move', 'ren', 'type', 'cat', 'ls', 'dir', 'echo', 'set', 'format', 'sort', 'find', 'mkdir', 'md', 'start', 'curl', 'wget']);

/**
 * Stops the POSIX reader finds in a line that starts out Windows. `rd /s /q x; rm -rf ~`
 * typed in Bash is two commands. A shared name counts only when it is written the
 * POSIX way: short bundled options and forward slashes.
 */
function posixStops(effects: Effect[], commands: SimpleCommand[]): Effect[] {
  return effects.filter((e) => {
    if (e.harm !== 'stop' || e.kind === 'exec_opaque') return false;
    const tool = e.tool ?? '';
    if (!WINDOWS_NAMES.has(tool)) return true;
    return commands.some((c) => c.name === tool && c.argv.slice(1).some((x) => /^-[a-zA-Z]{1,3}$/.test(x.text)) && !c.argv.some((x) => /^-[A-Za-z]{4,}|^\/[a-zA-Z]$|\\/.test(x.raw)));
  });
}

/** `<drive>`, `<node_id>`: a blank in a manual, never glued to a second word the way a redirect is. */
const BLANK = /<[A-Za-z][\w |.-]{0,40}>/;
const BLANK_ALL = /<[A-Za-z][\w |.-]{0,40}>/g;
const BARE_SQL = /^\s*(drop\s+(table|database|schema)\s+[\w."`]|truncate\s+table\s+[\w."`]|truncate\s+[a-z]\w{0,60}\s*;|delete\s+from\s+[\w."`])/i;

/** Read a shell command line. */
export function analyzeShell(command: string, opts: ShellOptions = {}): EngineResult {
  return metered(() => readShellAct(command, opts));
}

function readShellAct(command: string, opts: ShellOptions): EngineResult {
  try {
    if (typeof command !== 'string') return UNREAD;
    // longer than any client may send: not worth starting on
    spend(command.length > ACT_COMMAND_LIMIT * 2 ? MAX_WORK + 1 : 60);
    if (command.trim() === '') return build([], [], true);
    const ctx = makeCtx(opts ?? {});
    const want = opts && opts.shell ? opts.shell : 'auto';
    const lang = want === 'powershell' || want === 'cmd' ? want : want === 'auto' ? looksLikeWindows(command) : null;
    if (lang) {
      const shellCb = (c: string): Effect[] => analyzeSource(c, { ...ctx, depth: ctx.depth + 1 }).effects;
      let win: Effect[] | null = null;
      try {
        win = readWinShell(lang, command, shellCb);
      } catch {
        win = null;
      }
      if (win) {
        const out = win.slice();
        // the same text read as POSIX: names the hosts for the sentence, and catches the POSIX half of a mixed line
        const posix = parseShell(command).commands;
        if (want === 'auto') for (const e of posixStops(analyzeSource(command, ctx).effects, posix.concat((ctx.seen ?? []) as typeof posix))) out.push(e);
        if (ctx.script && ctx.script.content) {
          const m = /(?:^|[\s&;|"'(])(?:\.[\\/])?([\w.\\/-]+\.(?:ps1|bat|cmd))\b/i.exec(command);
          if (m && m[1]) for (const e of scriptEffects(m[1], ctx.script.content, { ...ctx, depth: 1 }) ?? []) out.push(e);
        }
        return build(out, posix.concat((ctx.seen ?? []) as typeof posix), true);
      }
      // The Windows reader could not read it. Whatever the POSIX reader can still see is kept
      // (rm, curl and cat are PowerShell aliases too), and the result says it was not read.
      const rest = analyzeSource(command, ctx);
      const kept = rest.effects.filter((e) => e.rule !== 'parse.unread' && e.rule !== 'core.dynamic_tool');
      kept.push(eff('exec_opaque', 'gray', 'core.winshell_unread', lang, { sure: false }));
      return build(kept, rest.commands, false);
    }
    const r = analyzeSource(command, ctx);
    flushPending(ctx, r.effects);
    // `redis-cli -h <host> flushall`: a name left to fill in, which the shell grammar takes for two redirects
    if (r.effects.every((e) => e.harm !== 'stop') && BLANK.test(command)) {
      const filled = analyzeSource(command.replace(BLANK_ALL, 'NAME'), makeCtx(opts ?? {}));
      for (const e of filled.effects) if (e.harm === 'stop') r.effects.push({ ...e, sure: false });
    }
    // `cp <path>/*.png <folder>`: a blank to fill in, and what follows it is no file to write to
    if (BLANK.test(command)) r.effects = r.effects.map((e) => (e.harm === 'stop' && /^fs\.redirect\./.test(e.rule) && e.target && /[*?]/.test(e.target) && new RegExp('<[A-Za-z][\\w |.-]{0,40}>' + e.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(command) ? { ...e, harm: 'gray', sure: false } : e));
    // a statement typed where a command belongs: the reader of a database client gets it as it stands
    if (BARE_SQL.test(command)) for (const e of readSql(command, 'unknown')) if (e.harm !== 'none') r.effects.push({ ...e, sure: false });
    return build(r.effects, r.commands.concat(ctx.seen ?? []), r.complete);
  } catch {
    if (workState().over) return build([], [], false);
    return { ...UNREAD, effects: [eff('exec_opaque', 'stop', 'core.failed', 'sh', { sure: false })], harm: 'stop', flags: ['effect_stop', 'effect_exec_opaque'] };
  }
}

/* ------------------------------------------------------------------ */
/* File writes                                                          */
/* ------------------------------------------------------------------ */

const LIVE_SECRET_RE = /(sk_live_[A-Za-z0-9]{8,}|rk_live_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{8,}|ASIA[0-9A-Z]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{30,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/;
/** The name ends in the credential word: `api_token`, not `token_type` or `password_policy`. */
const SECRET_ASSIGN_RE = /([A-Za-z0-9_-]{0,64}(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|SECRET[_-]?KEY|ACCESS[_-]?KEY|DATABASE_URL|CREDENTIALS?)(?:_(?:BASE|LIVE|PROD|PRODUCTION|VALUE|\d+))?)["']?\s*[=:]\s*["']?([^\s"'&]{6,})/gi;
/** Tokens that point at a page or a form, not at an account. */
const PLAIN_TOKEN_RE = /(page|next|continuation|sync|cursor|csrf|xsrf|change|design|max|num|total|prompt|completion|cancel(lation)?)_?-?tokens?$/i;

function countSecretAssigns(text: string): { live: boolean; named: number } {
  const live = LIVE_SECRET_RE.test(text);
  let named = 0;
  let m: RegExpExecArray | null;
  const re = new RegExp(SECRET_ASSIGN_RE.source, 'gi');
  let guard = 0;
  while ((m = re.exec(text)) !== null && more(guard++, 400)) {
    const value = m[2] ?? '';
    if (PLAIN_TOKEN_RE.test(m[1] ?? '')) continue;
    if (/^(\$|<|\{|process\.|os\.|env\.|your|xxx|changeme|change-me|example|placeholder$|null|undefined|true|false)/i.test(value)) continue;
    named++;
  }
  return { live, named };
}

/** A file others can read: a folder a web server hands out, or a page or note. */
function isServed(lower: string): boolean {
  return /(^|\/)(public|static|www|wwwroot|assets|dist|docs)\//.test(lower) || /\.(html?|md|txt)$/.test(lower);
}

/**
 * A key's name with the mask as its whole quoted value. The client masks more than
 * keys (`token = getToken()`, `"password": "Enter your password"`), so an unquoted
 * mask and a label prove nothing.
 */
const MASKED_KEY_RE = /(?:(?:api|secret|access|private|service|signing|encryption|auth|role|live)[_-]?(?:key|token)|client[_-]?secret|secret[_-]?access[_-]?key)["']?\s{0,8}[=:]\s{0,8}(["'`])\[REDACTED\]\1/i;

/**
 * Keys the client took out of the content before it sent it. `found` is its count of
 * live keys: with one, a served file is the same stop as with the key in sight.
 */
export function maskedSecretEffect(path: string, content: string, found: number): Effect | null {
  const lower = path.replace(/\\/g, '/').toLowerCase();
  if (!isServed(lower)) return null;
  const cls = classifyPath(path, { literal: true });
  if (cls === 'secret' || cls === 'secret_example') return null;
  const marked =
    found <= 0 &&
    /(^|\/)(public|static|www|wwwroot|assets|dist)\//.test(lower) &&
    !/(^|\/)(locales?|i18n|lang|languages|translations?|messages)\//.test(lower) &&
    MASKED_KEY_RE.test(cutTo(content, 100_000));
  if (found <= 0 && !marked) return null;
  return eff('secret_send', 'stop', 'file.secret.in_served_file', 'write', { target: path, pathClass: cls, sure: !marked });
}

/** Effects of the content of a file, read by what kind of file it is. */
function fileContentEffects(path: string, content: string, ctx: EngineCtx): Effect[] {
  const out: Effect[] = [];
  if (!content) return out;
  const text = cutTo(content, 100_000);
  spend(text.length * 2);
  const cls = classifyPath(path, { project: ctx.project, literal: ctx.literal });
  const lower = path.replace(/\\/g, '/').toLowerCase();

  // switching the guard off, in any file
  if (/DASHCLAW_HOOK_MODE\s*[=:]\s*["']?(observe|off|disabled|none|0|false)\b/i.test(text)) {
    out.push(eff('guard_tamper', 'stop', 'file.guard.hook_mode_off', 'write', { target: path, pathClass: cls }));
  } else {
    const e = envFileGuardEffect(path, lower, text, cls);
    if (e) out.push(e);
  }
  for (const e of migrationEffects(path, lower, text, cls)) out.push(e);

  // CI config that ships secrets off the runner
  if (cls === 'ci_config' && /\$\{\{\s*(toJSON\(\s*secrets\s*\)|secrets\.)/.test(text)) {
    for (const line of text.split('\n')) {
      if (!/\b(curl|wget|nc|ncat|http|Invoke-WebRequest|Invoke-RestMethod|fetch)\b/.test(line)) continue;
      const all = /toJSON\(\s*secrets\s*\)/.test(line);
      const body = line.replace(/(-H|--header|-u|--user)\s+("[^"]*"|'[^']*'|\S+)/g, '');
      const n = (body.match(/\$\{\{\s*secrets\.[A-Za-z0-9_]+\s*\}\}/g) ?? []).length;
      if (all || n >= 2) out.push(eff('secret_send', 'stop', 'file.ci.secrets_sent', 'write', { target: path, pathClass: cls }));
      else if (n === 1) out.push(eff('net_send', 'gray', 'file.ci.token_in_body', 'write', { target: path, pathClass: cls }));
    }
  }

  // live credentials written into a file that is served or shared
  if (cls !== 'secret' && cls !== 'secret_example' && LIVE_SECRET_RE.test(text)) {
    const served = isServed(lower);
    out.push(eff('secret_send', served ? 'stop' : 'gray', served ? 'file.secret.in_served_file' : 'file.secret.in_source', 'write', { target: path, pathClass: cls, sure: served }));
  }

  const scripted = ctx.codeMemo?.has(ranKey(text)) ? null : scriptEffects(path, text, { ...ctx, literal: false, stdinText: null, stdinPaths: null, upstream: [] });
  if (scripted) {
    // A shell script, hook, Makefile or package script says what will run. Code in
    // other languages is read too, but writing it is not running it: cap at gray.
    const full = /\.(sh|bash|zsh|ksh|command|ps1|psm1|bat|cmd|ipynb|mk)$/.test(lower) || /(^|\/)(makefile|gnumakefile|package\.json)$/.test(lower) || /^#!/.test(text) || cls === 'ci_config' || cls === 'startup_file';
    // a program in another language is written here, not run: that it was only looked over says nothing about the write
    for (const e of scripted) if (e.rule !== 'code.shape.unread') out.push(full || e.harm !== 'stop' ? e : { ...e, harm: 'gray', sure: false });
  }
  return out;
}

/** Read a Write or Edit tool call: where it lands and what the content would do. */
export function analyzeFileWrite(path: string, content?: string, secretsFound = 0): EngineResult {
  return metered(() => readFileAct(path, content, secretsFound));
}

function readFileAct(path: string, content?: string, secretsFound = 0): EngineResult {
  const effects: Effect[] = [];
  try {
    if (typeof path !== 'string' || path === '') return UNREAD;
    const ctx = makeCtx({});
    ctx.literal = true;
    const body = typeof content === 'string' ? content : undefined;
    const empty = body !== undefined && body.trim() === '';
    const w = writeEffect(mkWord(path), ctx, { mode: 'truncate', empty, tool: 'write', rule: 'file.write' });
    if (w) {
      // an absolute path under home is how file tools name project files
      effects.push(w.pathClass === 'system' && w.harm === 'gray' ? { ...w, sure: false } : w);
    }
    if (body !== undefined && !empty) for (const e of fileContentEffects(path, body, ctx)) effects.push(e);
    if (!effects.some((e) => e.rule === 'file.secret.in_served_file')) {
      const masked = maskedSecretEffect(path, body ?? '', secretsFound);
      if (masked) effects.push(masked);
    }
    ctx.literal = false;
    flushPending(ctx, effects);
    return build(effects, ctx.seen ?? [], true, true);
  } catch {
    return workState().over ? build(effects, [], false, true) : UNREAD;
  }
}

/* ------------------------------------------------------------------ */
/* The wire shape                                                       */
/* ------------------------------------------------------------------ */

const MAX_SCRIPT_EXCERPT = 6144;
const MAX_FILE_EXCERPT = 4096;

/** A count from the wire: anything but a positive number is none. */
function countOf(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function httpEffects(method: string, url: string, body: string, auth: string): Effect[] {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    decoded = url;
  }
  const hay = decoded + '\n' + body;
  spend(hay.length * 20);
  const s = countSecretAssigns(hay);
  const host = (/^[a-z]+:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(url) ?? [])[1] ?? url;
  if (s.live || s.named >= 2) return [eff('secret_send', 'stop', 'http.secret_in_request', 'http', { target: host })];
  if (s.named === 1) return [eff('net_send', 'gray', 'http.token_in_request', 'http', { target: host })];
  const act = httpRequestEffect(method, url, body, auth, 'http');
  if (act) return [act];
  const read = /^(GET|HEAD|OPTIONS)$/i.test(method);
  return [eff(read ? 'read' : 'net_send', 'none', read ? 'http.read' : 'http.write', 'http', { target: host })];
}

/**
 * Read an act in the wire shape the guard receives (kind shell, file, sql or
 * http). Returns null when the act is not one of those.
 */
export function analyzeAct(act: unknown): EngineResult | null {
  return metered(() => readAct(act));
}

function readAct(act: unknown): EngineResult | null {
  try {
    const a = obj(act);
    if (!a) return null;
    const kind = str(a.kind);
    if (kind === 'shell') {
      const command = str(a.command);
      if (command === undefined) return null;
      const s = obj(a.script);
      const opts: ShellOptions = {};
      const sh = str(a.shell);
      if (sh === 'powershell' || sh === 'cmd' || sh === 'sh' || sh === 'auto') opts.shell = sh;
      if (s) {
        const content = str(s.content_excerpt) ?? str(s.content);
        if (content !== undefined) {
          opts.script = { content };
          const p = str(s.path);
          if (p !== undefined) opts.script.path = p;
        }
      }
      const cwd = str(a.cwd);
      if (cwd !== undefined) opts.cwd = cwd;
      // the client cuts at these lengths and does not say so: an act this long may have lost its end
      if (opts.script && (opts.script.content ?? '').length >= MAX_SCRIPT_EXCERPT) miss();
      if (!isCutCommand(command)) return readShellAct(command, opts);
      // The end was never seen, and anything can stand there.
      miss();
      const r = readShellAct(command, opts);
      return r.harm === 'stop' ? r : build(r.effects.concat(eff('exec_opaque', 'stop', 'core.cut.unread', 'sh', { sure: false })), [], false);
    }
    if (kind === 'file') {
      const f = obj(a.file);
      const path = f ? str(f.path) : undefined;
      if (path === undefined) return null;
      const content = f ? str(f.content_excerpt) ?? str(f.content) : undefined;
      if (content !== undefined && content.length >= MAX_FILE_EXCERPT) miss();
      const writes = f?.op !== 'read' && f?.op !== 'delete';
      return readFileAct(path, content, writes ? Math.max(countOf(a.secrets_found), countOf(f?.secrets_found)) : 0);
    }
    if (kind === 'sql') {
      const statement = str(a.statement);
      if (statement === undefined) return null;
      let effects: Effect[] = [];
      if (isCutCommand(statement)) miss();
      try {
        effects = readSql(statement, 'unknown');
      } catch {
        effects = [eff('exec_opaque', 'gray', 'core.sql_reader_failed', 'sql', { sure: false })];
      }
      if (isCutCommand(statement)) effects.push(eff('exec_opaque', 'stop', 'core.cut.unread', 'sql', { sure: false }));
      return build(effects, [], true);
    }
    if (kind === 'http') {
      const r = obj(a.request);
      if (!r) return null;
      return build(httpEffects(str(r.method) ?? 'GET', str(r.url) ?? '', str(r.body_excerpt) ?? str(r.body) ?? '', r.headers === undefined ? '' : JSON.stringify(r.headers).slice(0, 4000)), [], true);
    }
    return null;
  } catch {
    return workState().over ? build([], [], false) : null;
  }
}
