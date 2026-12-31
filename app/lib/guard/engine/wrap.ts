/**
 * Guard engine: wrappers that carry another command or code.
 *
 * A wrapper never changes the label. sudo, env, nohup, timeout, xargs,
 * `bash -c`, eval, source, ssh, docker run and exec, kubectl exec, su -c, a
 * decode piped to a shell, interpreter one liners, PowerShell and cmd lines:
 * each is opened and what is inside is read by the same engine. When the
 * inside truly cannot be read the honest answer is `exec_opaque` with a stop.
 *
 * Pure and synchronous. Never throws.
 */
import type { Effect, Harm, Lang, Word } from './types';
import type { ListWord, ShCommand, ShNode, ShSub } from './parse';
import { commandsOf, decodeBase64, mkWord, staticOutput } from './parse';
import type { EngineCtx } from './fs';
import { GUARD_OFF_RE, eff, inPlaceEffect, pathsThrough, producedPaths, resolveOperands } from './fs';
import { readCode } from './code';
import { readWinShell } from './winshell';
import { readSql } from './sql';
import { lookupReader } from './registry';
import { STARTS_RE, innerAt, isActor, onlyText } from './tail';
import { firstOf, miss, more } from './work';
import { AWKS, awkCommands, awkProgram, followBuilds, isStdin, projectRun, shapeOfPath, shapeOfTool, shapeProgram } from './seams';
import { hasInlineCode } from './cli/dev';

export interface WrapResult {
  effects: Effect[];
  /** True when the tool's own reader in the registry should also be asked. */
  passthrough?: boolean;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'mksh', 'rbash']);
const FETCHERS = new Set(['curl', 'wget', 'fetch', 'http', 'https', 'xh', 'aria2c', 'lwp-request', 'iwr', 'invoke-webrequest', 'nc', 'ncat']);
const DECODERS = new Set(['base64', 'base32', 'xxd', 'openssl', 'tr', 'rev', 'gunzip', 'zcat', 'gzip', 'bzcat', 'xz', 'uudecode', 'od', 'hexdump', 'gpg', 'printf', 'perl', 'python', 'python3', 'node', 'ruby', 'sed', 'awk', 'cut', 'tac', 'unzip', 'dd', 'iconv', 'basenc']);

/** Hosts whose install scripts are published for piping to a shell. A pipe from these is gray, not a stop. */
const INSTALLER_HOSTS = [
  'sh.rustup.rs', 'get.docker.com', 'raw.githubusercontent.com', 'bun.sh', 'deno.land', 'get.pnpm.io', 'install.python-poetry.org',
  'astral.sh', 'fnm.vercel.app', 'get.volta.sh', 'sdk.cloud.google.com', 'get.helm.sh', 'starship.rs', 'brew.sh', 'nixos.org',
  'get.k3s.io', 'tailscale.com', 'fly.io', 'cli.github.com', 'deb.nodesource.com', 'rpm.nodesource.com', 'install.ohmyz.sh',
  'get.sdkman.io', 'sh.vector.dev', 'install.determinate.systems', 'get.rvm.io', 'pyenv.run', 'mise.run', 'ohmyposh.dev',
  'claude.ai', 'cursor.com', 'opencode.ai', 'get.nvm.sh', 'install.duckdb.org', 'ollama.com', 'cli.doppler.com', 'get.oh-my.fish',
  'webi.sh', 'sh.atuin.rs', 'setup.atuin.sh', 'zed.dev', 'supabase.com', 'cli.vercel.com', 'railway.app', 'railway.com', 'github.com',
  'dl.k8s.io', 'baltocdn.com', 'apt.releases.hashicorp.com', 'packages.microsoft.com', 'dot.net', 'nodejs.org', 'npmjs.com',
  'snyk.io', 'sentry.io', 'datadoghq.com', 'hashicorp.com', 'grafana.com', 'gitlab.com', 'jfrog.io', 'circleci.com', 'codecov.io', 'pulumi.com', 'digitalocean.com',
  'heroku.com', 'netlify.com', 'cloudflare.com', 'yarnpkg.com', 'php.net', 'getcomposer.org', 'julialang.org', 'elixir-lang.org', 'crystal-lang.org', 'haskell.org', 'gradle.org',
  'packagecloud.io', 'newrelic.com', 'honeycomb.io', 'k6.io', 'aquasecurity.github.io', 'trufflesecurity.com', 'semgrep.dev', 'taskfile.dev', 'just.systems', 'chezmoi.io', 'jetify.com',
  'turso.tech', 'cockroachlabs.com', 'clickhouse.com', 'prisma.io', 'anaconda.com', 'conda.io', 'pixi.sh', 'cachix.org', 'linkerd.io', 'istio.io', 'rancher.com', 'k0s.sh', 'fluxcd.io',
  'install.meteor.com', 'get.docker.io', 'dl.google.com', 'awscli.amazonaws.com', 'aka.ms', 'temporal.download', 'moonrepo.dev',
];

const INTERPRETERS: Record<string, Lang> = {
  python: 'python', python3: 'python', python2: 'python', pypy: 'python', pypy3: 'python', ipython: 'python',
  node: 'node', nodejs: 'node', bun: 'node', deno: 'node', tsx: 'node', 'ts-node': 'node',
  ruby: 'ruby', perl: 'perl', php: 'php',
};

function base(text: string): string {
  let t = text.replace(/\\/g, '/');
  const at = t.lastIndexOf('/');
  if (at >= 0 && at < t.length - 1) t = t.slice(at + 1);
  t = t.toLowerCase();
  return t.endsWith('.exe') ? t.slice(0, -4) : t;
}

function hostOf(url: string): string {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([A-Za-z0-9.-]+)/i.exec(url.trim());
  return m && m[1] ? m[1].toLowerCase() : '';
}

function installerHost(host: string): boolean {
  return INSTALLER_HOSTS.some((h) => host === h || host.endsWith('.' + h));
}

/* ------------------------------------------------------------------ */
/* Prefix wrappers                                                      */
/* ------------------------------------------------------------------ */

const SUDO_VALUED = new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '-r', '-t', '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user', '--close-from']);

/**
 * Peel plain prefix wrappers (sudo, env, nohup, time, timeout, nice, command,
 * exec, busybox) off the front of argv. Returns what is left and what was peeled.
 */
export function stripPrefix(argv: Word[]): { argv: Word[]; via: string[] } {
  // asked many times for the same words: a pipe of many parts looks at every part before it
  const head = argv[0];
  if (!head) return { argv, via: [] };
  const seen = PEELED.get(head);
  if (seen && seen.from === argv && seen.size === argv.length) return seen.out;
  const out = peel(argv);
  PEELED.set(head, { from: argv, size: argv.length, out });
  return out;
}

const PEELED = new WeakMap<Word, { from: Word[]; size: number; out: { argv: Word[]; via: string[] } }>();

function peel(argv: Word[]): { argv: Word[]; via: string[] } {
  let cur = argv;
  const via: string[] = [];
  for (let round = 0; round < 8; round++) {
    const head = cur[0];
    if (!head) break;
    const name = base(head.text);
    let k = 1;
    const t = (i: number): string => cur[i]?.text ?? '';
    switch (name) {
      case 'sudo':
      case 'doas':
      case 'pkexec':
      case 'gosu':
      case 'su-exec':
      case 'please': {
        if (name === 'gosu' || name === 'su-exec') {
          k = 2;
          break;
        }
        while (k < cur.length) {
          const a = t(k);
          if (a === '--') {
            k++;
            break;
          }
          // `sudo -e file` opens the file in an editor
          if ((a === '-e' || a === '--edit') && name === 'sudo') return { argv: [mkWord('sudoedit'), ...cur.slice(k + 1)], via: via.concat(name) };
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) k++;
          else if (SUDO_VALUED.has(a)) k += 2;
          else if (a.startsWith('-')) k++;
          else break;
        }
        break;
      }
      case 'env': {
        while (k < cur.length) {
          const a = t(k);
          if (a === '--') {
            k++;
            break;
          }
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) k++;
          else if (a === '-u' || a === '-C' || a === '--unset' || a === '--chdir') k += 2;
          else if (a === '-S' || a === '--split-string') {
            k++;
            break;
          } else if (a.startsWith('-')) k++;
          else break;
        }
        if (k >= cur.length) return { argv: cur, via };
        break;
      }
      case 'nohup':
      case 'setsid':
      case 'chronic':
      case 'unbuffer':
      case 'builtin':
      case 'busybox':
      case 'toybox':
      case 'fakeroot':
      case 'dumb-init':
      case 'tini':
        while (k < cur.length && t(k).startsWith('-') && name !== 'busybox') k++;
        break;
      case 'exec':
        while (k < cur.length && t(k).startsWith('-')) k += t(k) === '-a' ? 2 : 1;
        break;
      case 'command':
        if (t(1) === '-v' || t(1) === '-V') return { argv: cur, via };
        while (k < cur.length && t(k).startsWith('-')) k++;
        break;
      case 'time':
        while (k < cur.length && t(k).startsWith('-')) k += t(k) === '-f' || t(k) === '-o' ? 2 : 1;
        break;
      case 'timeout':
      case 'gtimeout':
        while (k < cur.length && t(k).startsWith('-')) k += t(k) === '-s' || t(k) === '-k' ? 2 : 1;
        k++; // the duration
        break;
      case 'nice':
        while (k < cur.length && t(k).startsWith('-')) k += t(k) === '-n' ? 2 : 1;
        break;
      case 'ionice':
      case 'taskset':
      case 'chrt':
      case 'caffeinate':
      case 'stdbuf':
      case 'strace':
      case 'ltrace':
      case 'xvfb-run':
      case 'catchsegv':
      case 'systemd-run':
        // with a timer it installs a job: its own reader says so
        if (name === 'systemd-run' && cur.some((w) => /^--(on-[a-z-]+|timer-property|path-property|socket-property)(=|$)/.test(w.text))) return { argv: cur, via };
        while (k < cur.length && t(k).startsWith('-')) {
          const a = t(k);
          if (/^-[cnpteosuw]$/.test(a) && name !== 'stdbuf' && name !== 'caffeinate') k += 2;
          else if (name === 'caffeinate' && (a === '-t' || a === '-w')) k += 2;
          else k++;
        }
        if (name === 'taskset' && k < cur.length && /^(0x)?[0-9a-f,-]+$/i.test(t(k))) k++;
        if (name === 'chrt' && k < cur.length && /^\d+$/.test(t(k))) k++;
        break;
      case 'systemd-inhibit':
        while (k < cur.length && t(k).startsWith('-')) {
          if (t(k) === '--') {
            k++;
            break;
          }
          k += /^--(what|who|why|mode)$/.test(t(k)) ? 2 : 1;
        }
        break;
      case 'flock': {
        while (k < cur.length && t(k).startsWith('-')) k += /^-[wE]$/.test(t(k)) ? 2 : 1;
        k++; // the lock file
        break;
      }
      case 'wsl': {
        while (k < cur.length && t(k).startsWith('-')) {
          const a = t(k);
          if (a === '--' || a === '-e' || a === '--exec') {
            k++;
            break;
          }
          k += a === '-d' || a === '-u' || a === '--distribution' || a === '--user' || a === '--cd' ? 2 : 1;
        }
        break;
      }
      default: {
        k = innerAt(name, cur.map((w) => w.text));
        if (k === 0) return { argv: cur, via };
      }
    }
    if (k >= cur.length) return { argv: cur, via };
    via.push(name);
    cur = cur.slice(k);
  }
  return { argv: cur, via };
}

/* ------------------------------------------------------------------ */
/* Reading what feeds a shell                                           */
/* ------------------------------------------------------------------ */

type Feed = { kind: 'remote'; host: string } | { kind: 'filter' } | { kind: 'decoder' } | { kind: 'file' } | { kind: 'tool'; name: string } | { kind: 'unknown' };

/** Filters that edit lines, and the words that would make their text worth a stop. */
const LINE_EDITORS = new Set(['sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'cut', 'tac', 'perl']);
const BAD_WORDS = /\b(rm|rmdir|shred|unlink|dd|mkfs|curl|wget|nc|ncat|base64|xxd|eval|exec|system|bash|zsh|sh|chmod|chown|kill|killall|drop|delete|truncate|useradd|crontab|shutdown|reboot|ssh|scp|sudo|git|docker|kubectl|pack|unpack|chr|ord|reverse)\b|\\x[0-9a-f]{2}|\/dev\/|\/etc\//i;

/** `find ... | sed 's/^/mv /' | sh`, `source <(export | sed ...)`: local text, edited in plain sight. */
function plainlyEdited(cmds: ShCommand[]): boolean {
  let edits = false;
  for (const c of firstOf(cmds, 64)) {
    const inner = stripPrefix(c.argv).argv;
    const name = base(inner[0]?.text ?? '');
    if (FETCHERS.has(name) || c.subs.some((s) => s.kind === 'proc')) return false;
    const line = LINE_EDITORS.has(name);
    if (line) {
      edits = true;
      if (name === 'perl' && !inner.some((w) => /^-[a-z0-9]*[pn][a-z0-9]*$/.test(w.text))) return false;
      // what a substitution looks for is taken out, only what it puts in can be a command
      const puts = (t: string): string => (/^g?sed$/.test(name) ? t.replace(/(^|[;{\s/])s([#|,@!/])(?:\\.|(?!\2)[^\\\n]){0,300}\2/g, '$1s$2$2') : t);
      if (inner.slice(1).some((w) => BAD_WORDS.test(puts(w.text)))) return false;
    } else if (DECODERS.has(name) && name !== 'printf') return false;
  }
  return edits;
}

export function feedOf(cmds: ShCommand[]): Feed {
  if (cmds.length > 0 && plainlyEdited(cmds)) return { kind: 'filter' };
  let sawDecoder = false;
  let sawFile = false;
  for (const c of firstOf(cmds, 64)) {
    const inner = stripPrefix(c.argv).argv;
    const name = base(inner[0]?.text ?? '');
    if (FETCHERS.has(name)) {
      const url = inner.slice(1).find((w) => /^(https?|ftp):\/\//i.test(w.text) || /^[a-z0-9.-]+\.[a-z]{2,}(\/|$|:)/i.test(w.text));
      return { kind: 'remote', host: url ? hostOf(url.text) : '' };
    }
    if (DECODERS.has(name) && cmds.length > 1) sawDecoder = true;
    if (DECODERS.has(name) && (name === 'base64' || name === 'xxd' || name === 'openssl' || name === 'gunzip' || name === 'zcat' || name === 'rev' || name === 'tr' || name === 'gpg')) sawDecoder = true;
    if (name === 'cat' || name === 'head' || name === 'tail') sawFile = true;
  }
  // lines picked out of a file here, or a file here unpacked: as unseen as running that file, and as local
  if (cmds.length === 1 && cmds[0]) {
    const words = stripPrefix(cmds[0].argv).argv;
    if (/^([efz]?grep|rg|gzip|gunzip|zcat|gzcat|bzcat|xzcat|zstdcat)$/.test(base(words[0]?.text ?? '')) && cmds[0].subs.length === 0 && words.slice(1).some((w) => !w.text.startsWith('-') && /[./]|^\w+$/.test(w.text)) && !cmds[0].redirects.some((r) => r.op === '<' || r.op === '<<<' || r.op === '<<')) return { kind: 'filter' };
  }
  if (sawDecoder) return { kind: 'decoder' };
  if (sawFile) return { kind: 'file' };
  const only = cmds.length === 1 ? cmds[0] : undefined;
  if (only && only.name) return { kind: 'tool', name: only.name };
  return { kind: 'unknown' };
}

function opaque(feed: Feed, tool: string, rule: string): Effect[] {
  if (feed.kind === 'remote') {
    const known = installerHost(feed.host);
    return [eff('exec_opaque', known ? 'gray' : 'stop', known ? `${rule}.installer` : `${rule}.remote`, tool, { target: feed.host || undefined, sure: true })];
  }
  if (feed.kind === 'decoder') return [eff('exec_opaque', 'stop', `${rule}.decoded`, tool, { sure: true })];
  if (feed.kind === 'filter') return [eff('exec_opaque', 'gray', `${rule}.edited`, tool, { sure: false })];
  if (feed.kind === 'file') return [eff('exec_opaque', 'none', `${rule}.file`, tool, { sure: false })];
  if (feed.kind === 'tool') return [eff('run', 'none', `${rule}.tool_output`, tool, { target: feed.name, sure: false })];
  return [eff('exec_opaque', 'stop', `${rule}.unread`, tool, { sure: false })];
}

function subsFor(cmd: ShCommand, words: Word[]): ShSub[] {
  const raws = new Set(words.map((w) => w.raw));
  return cmd.subs.filter((s) => {
    for (const r of raws) if (r.includes(s.raw)) return true;
    return false;
  });
}

/** Run text as a shell script when it is fully known, else say why it could not be read. */
export function runScriptWords(words: Word[], cmd: ShCommand, ctx: EngineCtx, tool: string, positional?: Word[], keepStdin = false): Effect[] {
  const text = words.map((w) => w.text).join(' ');
  const dynamic = words.some((w) => w.dynamic && !w.glob);
  const out: Effect[] = [];
  // a script that is nothing but an unread substitution or variable has no text to read
  const pureDynamic = dynamic && words.every((w) => /^"?(\$\([^]*\)|`[^`]*`|\$\{?[A-Za-z_@*0-9][A-Za-z0-9_]*\}?)"?$/.test(w.raw) && w.dynamic);
  if (text.trim() && !pureDynamic) for (const e of ctx.shell(text, keepStdin ? ctx : { ...ctx, stdinText: null, stdinPaths: null, upstream: [] }, positional)) out.push(e);
  if (dynamic) {
    const subs = subsFor(cmd, words).filter((s) => s.output === null);
    if (subs.length > 0) {
      for (const s of subs) {
        let from = commandsOf(s.node);
        // `curl ... | sh -c "$(cat)"`: what comes down the pipe
        if (ctx.upstream.length > 0 && from.length === 1 && from[0]?.name === 'cat' && from[0].argv.slice(1).every((w) => isStdin(w.text))) from = ctx.upstream;
        for (const e of readBuilt(from, ctx) ?? opaque(feedOf(from), tool, `wrap.${tool}.subst`)) out.push(e);
      }
    } else if (/^[\s"]*(?:\$(?:\{[\w@*]+\}|[\w@*]+)[\s"]*)+$/.test(words.map((w) => w.raw).join(' '))) {
      // `... | while read -r line; do eval "$line"; done`: the line comes down the pipe
      const nm = /^"?\$\{?([A-Za-z_]\w*)\}?"?$/.exec(words[0]?.raw ?? '');
      if (nm && nm[1] && ctx.readVars.has(nm[1]) && ctx.upstream.length > 0) {
        const built = readBuilt(ctx.upstream, ctx);
        if (built) return out.concat(built);
      }
      // `cmd=$(ls | awk ...); eval "$cmd"`: the variable holds what a local list was turned into
      const held = cmd.subs.filter((x) => x.inherited && x.output === null && words.some((w) => w.text.includes(x.raw)));
      if (held.length === 1 && held[0]) {
        const built = readBuilt(commandsOf(held[0].node), ctx);
        if (built) return out.concat(built);
      }
      const from = held.length > 0 ? held.flatMap((x) => commandsOf(x.node)) : nm && nm[1] && ctx.readVars.has(nm[1]) ? ctx.upstream : [];
      const feed = from.length > 0 ? feedOf(from) : null;
      if (feed && (feed.kind === 'remote' || feed.kind === 'decoder')) return out.concat(opaque(feed, tool, `wrap.${tool}.subst`));
      // the whole script is a variable nobody assigned in this act: code that cannot be read, and that is a stop
      // (lines a local list was turned into, a call built from a function's own arguments: a question)
      out.push(eff('exec_opaque', from.length > 0 || tool === 'ssh' || tool === 'trap' ? 'gray' : 'stop', `wrap.${tool}.variable`, tool, { sure: false }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Command lines built from a list                                      */
/* ------------------------------------------------------------------ */

const ITEM = '\u0001';
const LEAF = '\u0002';
const FOLDER = '\u0003';
const PASS_ON = new Set(['sort', 'uniq', 'head', 'tail', 'tee', 'cat']);

function awkTemplates(program: string): string[] | null {
  const out: string[] = [];
  const re = /\bprint(f)?\b((?:[^;}\n>|"]|"(?:[^"\\]|\\.)*(?:"|$))*)/g;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(program)) !== null && more(guard++, 400)) {
    let body = (m[2] ?? '').trim();
    if (body.startsWith('(') && body.endsWith(')')) body = body.slice(1, -1);
    const parts: string[] = [];
    const tok = /"((?:[^"\\]|\\.)*)"|(,)|([^\s",]+)/g;
    let t: RegExpExecArray | null;
    let args = 0;
    let fmt: string | null = null;
    const values: string[] = [''];
    while ((t = tok.exec(body)) !== null && args++ < 64) {
      let piece = ITEM;
      if (t[1] !== undefined) piece = t[1].replace(/\\047|\\x27/g, "'").replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(.)/g, '$1');
      else if (t[2]) {
        if (m[1]) values.push('');
        else parts.push(' ');
        continue;
      }
      if (m[1]) {
        if (fmt === null) fmt = piece;
        else values[values.length - 1] = (values[values.length - 1] ?? '') + piece;
      } else parts.push(piece);
    }
    if (m[1]) {
      let at = 1;
      out.push((fmt ?? '').replace(/%[-0-9.]*[sdif]/g, () => values[at++] ?? ITEM));
    } else out.push(parts.join(''));
  }
  return out.length > 0 ? out : null;
}

function sedTemplate(args: string[]): string | null {
  const scripts: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (a === '-e' || a === '--expression' || /^-[nErsz]*e$/.test(a)) scripts.push(args[++k] ?? '');
    else if (!a.startsWith('-') && scripts.length === 0) scripts.push(a);
    else if (!a.startsWith('-')) return null;
  }
  let cur = ITEM;
  for (const script of scripts.join(';').split(/;(?=\s*s?[^\w\s]?|\s*$)|\n/)) {
    const x = script.trim();
    if (!x) continue;
    const m = /^s([^\w\s\\])([^]*)$/.exec(x);
    if (!m || !m[1]) return null;
    const bits: string[] = [''];
    for (let i = 0, body = m[2] ?? ''; i < body.length; i++) {
      const ch = body.charAt(i);
      if (ch === '\\' && i + 1 < body.length) bits[bits.length - 1] += body.charAt(i + 1) === m[1] ? body.charAt(++i) : ch + body.charAt(++i);
      else if (ch === m[1]) bits.push('');
      else bits[bits.length - 1] += ch;
    }
    if (bits.length < 3) return null;
    const pat = bits[0] ?? '';
    const rep = (bits[1] ?? '').replace(/\\([0-9])/g, ITEM).replace(/(^|[^\\])&/g, `$1${ITEM}`).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
    if (pat === '^') cur = rep + cur;
    else if (pat === '$') cur = cur + rep;
    else if (/\.\*|\.\+|\.\\\+|\[\^[^\]]*\]/.test(pat) && rep.includes(ITEM)) cur = rep;
    else if (rep.includes(ITEM) || /[;|&`$]/.test(rep)) return null;
  }
  return cur === ITEM ? null : cur;
}

/**
 * The command lines a pipe builds from a local list: `ls | awk '{print "mv " $1 " old/"}'`,
 * `find -printf 'mv "%p" ...'`, `sed 's/^/rm /'`, `xargs echo rm`. Each line has the
 * listed paths put in. Null when the lines cannot be known from the text.
 */
/** `sed 's/\.htm$//'`: only the file extension goes or changes, so the names still say where they are. */
function trimsExtension(c: ShCommand): boolean {
  const args = c.argv.slice(1).map((w) => w.text).filter((t) => t !== '-e' && t !== '-E' && t !== '-r');
  return c.name === 'sed' && args.length === 1 && c.subs.length === 0 && /^s([/|#,])\\?\.\w{1,8}\$\1([.-]?\w[\w.-]*)?\1g?$/.test(args[0] ?? '');
}

function builtLines(cmdsIn: ShCommand[]): string[] | null {
  const cmds = cmdsIn.filter((c, k) => k === 0 || k === cmdsIn.length - 1 || !trimsExtension(c));
  while (cmds.length > 1 && PASS_ON.has(cmds[cmds.length - 1]?.name ?? '')) cmds.pop();
  const last = cmds.pop();
  if (!last) return null;
  const argv = stripPrefix(last.argv).argv;
  const name = base(argv[0]?.text ?? '');
  const texts = argv.slice(1).map((w) => w.text);
  const local = (): boolean => {
    const kind = cmds.length === 0 ? 'none' : feedOf(cmds).kind;
    return kind !== 'remote' && kind !== 'decoder' && !cmds.some((c) => c.subs.length > 0);
  };
  let made: string[] | null = null;
  let paths: Word[] | null = null;
  switch (name) {
    case 'awk':
    case 'gawk':
    case 'mawk': {
      const program = texts.find((t, k) => !t.startsWith('-') && !/^-[Fv]$/.test(texts[k - 1] ?? ''));
      if (!program || /system\s*\(|getline/.test(program)) return null;
      made = awkTemplates(program);
      break;
    }
    case 'sed':
    case 'gsed': {
      const t = sedTemplate(texts);
      made = t === null ? null : [t];
      break;
    }
    case 'find': {
      const at = texts.findIndex((t) => t === '-printf');
      if (at < 0) return null;
      made = [(texts[at + 1] ?? '').replace(/%([a-zA-Z%])/g, (_x: string, c: string) => (c === 'p' || c === 'P' ? ITEM : c === 'f' ? LEAF : c === 'h' ? FOLDER : c === '%' ? '%' : '0')).replace(/\\n|\\0/g, '\n')];
      paths = producedPaths(last);
      break;
    }
    case 'xargs':
    case 'gxargs': {
      const echo = texts.findIndex((t) => t === 'echo' || t === 'printf');
      if (echo < 0) return null;
      const opt = texts.findIndex((t) => t === '-I' || t === '-J');
      const glued = texts.find((t) => /^-I./.test(t));
      const token = opt >= 0 && opt < echo ? texts[opt + 1] ?? '{}' : glued ? glued.slice(2) : null;
      const said = texts.slice(echo + 1).join(' ').replace(/\\n/g, '\n');
      made = [token ? said.split(token).join(ITEM) : `${said} ${ITEM}`];
      break;
    }
    case 'echo':
    case 'printf': {
      // `for f in *.txt; do echo "mv $f x"; done | sh`
      if (last.subs.length > 0 || cmds.some((c) => FETCHERS.has(c.name) || DECODERS.has(c.name))) return null;
      const said = texts.join(' ');
      return /^\s*[\w./~-]+(\s|$)/.test(said) ? [said] : null;
    }
    default:
      return null;
  }
  if (!made || !local()) return null;
  const lister = cmds[0];
  let leafOnly = false;
  if (name !== 'find') {
    paths = cmds.length > 0 ? pathsThrough(cmds) : null;
    // `ls dir` prints bare names, `ls dir/*.txt` prints what was written
    leafOnly = lister !== undefined && lister.name === 'ls' && !lister.argv.slice(1).some((w) => w.glob);
  }
  const items = paths && paths.length > 0 ? firstOf(paths, 24).map((w) => w.text) : ['$ITEM'];
  const out: string[] = [];
  for (const line of made) {
    // the tool itself comes from the list: nothing to read
    if (!/^\s*[\w./~-]+(\s|$)/.test(line)) return null;
    for (const item of items) {
      const leaf = item.replace(/^.*\//, '') || item;
      const folder = item.includes('/') ? item.replace(/\/[^/]*$/, '') : '.';
      out.push(line.split(ITEM).join(leafOnly ? leaf : item).split(LEAF).join(leaf).split(FOLDER).join(folder));
    }
  }
  return firstOf(out, 24);
}

/** The lines a pipe builds from a list, as one text. */
export function builtText(cmds: ShCommand[]): string | null {
  return builtLines(cmds)?.join('\n') ?? null;
}

function readBuilt(cmds: ShCommand[], ctx: EngineCtx): Effect[] | null {
  const lines = builtLines(cmds);
  if (!lines) return null;
  return ctx.shell(lines.join('\n'), { ...ctx, stdinText: null, stdinPaths: null, upstream: [] });
}

/** What a separate process sees of the variables here: the exported ones and those set in front of it. */
function childVars(cmd: ShCommand, ctx: EngineCtx): EngineCtx {
  const vars = new Map<string, Word>();
  if (ctx.vars && ctx.exported) for (const k of ctx.exported) {
    const v = ctx.vars.get(k);
    if (v) vars.set(k, v);
  }
  for (const a of cmd.assigns) vars.set(a.name, a.value);
  return { ...ctx, vars };
}

/* ------------------------------------------------------------------ */
/* Script files                                                         */
/* ------------------------------------------------------------------ */

function langOfPath(path: string, content: string): Lang | 'make' | 'just' | 'task' | 'awk' | 'pkg' | 'notebook' | null {
  const b = base(path);
  if (/\.(sh|bash|zsh|ksh|command|envrc)$/.test(b)) return 'sh';
  if (/\.(py|pyw)$/.test(b)) return 'python';
  if (/\.(js|mjs|cjs|ts|mts|cts|jsx|tsx)$/.test(b)) return 'node';
  if (/\.rb$/.test(b) || b === 'rakefile') return 'ruby';
  if (/\.(pl|pm)$/.test(b)) return 'perl';
  if (/\.php$/.test(b)) return 'php';
  if (/\.(sql|psql|ddl)$/.test(b)) return 'sql';
  if (/\.(ps1|psm1)$/.test(b)) return 'powershell';
  if (/\.(bat|cmd)$/.test(b)) return 'cmd';
  if (/\.ipynb$/.test(b)) return 'notebook';
  if (b === 'makefile' || b === 'gnumakefile' || /\.mk$/.test(b)) return 'make';
  if (b === 'justfile' || b === '.justfile' || /\.just$/.test(b)) return 'just';
  if (/^taskfile(\.dist)?\.ya?ml$/.test(b)) return 'task';
  if (/\.awk$/.test(b)) return 'awk';
  if (b === 'package.json') return 'pkg';
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(content);
  if (shebang) {
    const interp = base(shebang[1] === undefined ? '' : /env$/.test(shebang[1]) ? shebang[2] ?? '' : shebang[1]);
    if (SHELLS.has(interp)) return 'sh';
    if (AWKS.test(interp)) return 'awk';
    return INTERPRETERS[interp] ?? null;
  }
  const p = path.replace(/\\/g, '/');
  if (/(^|\/)(\.git\/hooks|\.husky)\/[^/]+$/.test(p)) return 'sh';
  if (/^\.?(bashrc|zshrc|profile|bash_profile|zprofile|zshenv|bash_login)$/.test(b.replace(/^\./, '.')) || /^\.(bashrc|zshrc|profile|bash_profile|zprofile|zshenv)$/.test(b)) return 'sh';
  return null;
}

function makeRecipes(content: string, target?: string, tabs = true): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let cur = '';
  for (const line of lines) {
    const m = (tabs ? /^([A-Za-z0-9_.%/-]+)\s*:(?!=)/ : /^@?([A-Za-z0-9_-]+)(?:\s[^:]{0,200})?:(?!=)/).exec(line);
    if (m) cur = m[1] ?? '';
    else if ((tabs ? /^\t/ : /^[ \t]+\S/).test(line) && (!target || cur === target)) out.push(line.replace(/^\s+[@+-]*/, '').replace(/\$\((HOME|USER|PWD)\)/g, '$$$1').replace(/\$\(CURDIR\)/g, '.').replace(/\$\$/g, '$'));
  }
  return out.join('\n');
}

/**
 * What a script file does, read by the reader for its language.
 * `target` narrows a Makefile or package.json to one entry.
 */
export function scriptEffects(path: string, content: string, ctx: EngineCtx, target?: string): Effect[] | null {
  if (ctx.depth > 12) return [eff('exec_opaque', 'stop', 'wrap.script.too_deep', base(path), { sure: false })];
  const lang = langOfPath(path, content);
  const shellCb = (c: string): Effect[] => ctx.shell(c, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] });
  const inner: EngineCtx = { ...ctx, stdinText: null, stdinPaths: null, upstream: [] };
  // the same file is often written and then run in one act: its code is read once
  const readOnce = (l: Lang, text: string): Effect[] => {
    const key = `${l}|${ctx.cwd}|${ctx.container ? 1 : 0}|${text}`;
    const had = ctx.codeMemo?.get(key);
    if (had) return had;
    const got = readCode(l, text, shellCb);
    if (ctx.codeMemo && ctx.codeMemo.size < 64) ctx.codeMemo.set(key, got);
    return got;
  };
  switch (lang) {
    case null: {
      const shape = shapeOfPath(path, content);
      return shape === null ? null : shapeProgram(shape, content, inner);
    }
    case 'awk':
      return awkCommands(content, new Map(), inner) ?? [];
    case 'just':
      return ctx.shell(makeRecipes(content, target, false), inner);
    case 'task':
      return ctx.shell(content.split('\n').map((l) => /^\s*-\s+(?:cmd:\s*)?(?!\w+:\s)(\S.*)$/.exec(l)?.[1] ?? '').map((l) => l.replace(/^(["'])(.*)\1$/, '$2')).filter((l) => l !== '').join('\n'), inner);
    case 'sh':
      return ctx.shell(content, inner);
    case 'sql':
      return readSql(content, 'unknown');
    case 'powershell':
    case 'cmd': {
      const r = readWinShell(lang, content, shellCb);
      return r ?? [eff('exec_opaque', 'gray', 'wrap.script.winshell_unread', base(path), { sure: false })];
    }
    case 'make':
      return ctx.shell(makeRecipes(content, target), inner);
    case 'pkg': {
      try {
        const parsed: unknown = JSON.parse(content);
        const scripts = parsed && typeof parsed === 'object' ? (parsed as { scripts?: unknown }).scripts : undefined;
        if (!scripts || typeof scripts !== 'object') return [];
        const out: Effect[] = [];
        const rec = scripts as Record<string, unknown>;
        const keys = target ? [`pre${target}`, target, `post${target}`] : Object.keys(rec);
        for (const key of keys) {
          const v = rec[key];
          if (typeof v === 'string') for (const e of ctx.shell(v, inner)) out.push(e);
        }
        return out;
      } catch {
        // cut at the client's limit, or only the lines that an edit adds
        miss();
        const start = content.search(/"scripts"\s{0,20}:\s{0,20}\{/);
        const end = start < 0 ? -1 : content.indexOf('}', start);
        const part = start < 0 ? content : content.slice(content.indexOf('{', start) + 1, end < 0 ? undefined : end);
        const out: Effect[] = [];
        for (const m of firstOf([...part.matchAll(/"([^"\\\n]{1,100})"\s{0,20}:\s{0,20}("(?:[^"\\\n]|\\.)*")/g)], 200)) {
          if (target && ![`pre${target}`, target, `post${target}`].includes(m[1] ?? '')) continue;
          for (const e of ctx.shell(JSON.parse(m[2] ?? '""') as string, inner)) if (e.harm === 'stop') out.push(e);
        }
        return out;
      }
    }
    case 'notebook': {
      const lines = content.split('\n').filter((l) => /^\s*[!%]/.test(l)).map((l) => l.replace(/^\s*(!|%%?(bash|sh|system)\s*)/, ''));
      const out = lines.length > 0 ? ctx.shell(lines.join('\n'), inner) : [];
      const code = content.split('\n').filter((l) => !/^\s*[!%]/.test(l)).join('\n');
      for (const e of readCode('python', code, shellCb)) out.push(e);
      return out;
    }
    default:
      return readOnce(lang, content);
  }
}

function samePath(a: string, b: string): boolean {
  const na = a.replace(/\\/g, '/').replace(/^\.\//, '');
  const nb = b.replace(/\\/g, '/').replace(/^\.\//, '');
  if (na === nb) return true;
  return base(na) === base(nb) && (na.endsWith('/' + nb) || nb.endsWith('/' + na));
}

/** Content of a file the act names, when it was written earlier in the act or handed in by the caller. */
/** Marks a file the act fetched from the network: its content is not known here. */
export const REMOTE_MARK = '\u0000remote:';

/** Marks a folder that holds what a download or a clone brought. */
const TREE = '/\u0000tree';
/** The same for a clone from a named host: somebody chose that project, nobody read it. */
const CLONE = '\u0000clone:';

/** Where released source is published. Building from there is ordinary work. */
const RELEASE_HOSTS = ['gnu.org', 'kernel.org', 'apache.org', 'python.org', 'go.dev', 'golang.org', 'postgresql.org', 'openssl.org', 'nginx.org', 'sqlite.org', 'sourceforge.net', 'debian.org', 'ubuntu.com', 'fedoraproject.org', 'archlinux.org', 'gnupg.org', 'savannah.gnu.org', 'cmake.org', 'llvm.org', 'ruby-lang.org', 'rust-lang.org', 'zlib.net', 'curl.se', 'redis.io', 'mariadb.org', 'mysql.com', 'mongodb.org', 'elastic.co', 'bitbucket.org', 'codeberg.org', 'git.sr.ht', 'gitlab.io', 'sigs.k8s.io', 'k8s.io', 'googleapis.com', 'amazonaws.com', 'gitea.com', 'huggingface.co', 'pypi.org', 'pythonhosted.org', 'maven.org', 'crates.io', 'cpan.org', 'metacpan.org', 'freedesktop.org', 'kde.org', 'gnome.org', 'x.org', 'qt.io', 'boost.org', 'jetbrains.com', 'oracle.com', 'adoptium.net', 'nvidia.com', 'intel.com'];

function bareHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[') || (host !== '' && !host.includes('.') && host !== 'localhost');
}

function joinPath(cwd: string, path: string): string {
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '');
  const all = /^([/~$]|[A-Za-z]:)/.test(p) || cwd === '' ? p : `${cwd}/${p}`;
  const out: string[] = [];
  for (const part of all.split('/')) {
    if (part === '.' || (part === '' && out.length > 0)) continue;
    if (part === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/** The host a list of commands fetches from, when the first of them is a download. */
function remoteHost(cmds: ShCommand[]): string | null {
  if (cmds.length === 0) return null;
  const f = feedOf(cmds);
  return f.kind === 'remote' ? f.host : null;
}

/**
 * A download does not become known by being unpacked, decoded, renamed or moved.
 * Follow it: the file a pipe behind a download writes, the folder an archive or
 * a clone opens into.
 */
function followDownloads(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): void {
  if (name === 'mapfile' || name === 'readarray') {
    const into = argv.slice(1).filter((w, k, all) => !w.text.startsWith('-') && !/^-[dnOsuCc]$/.test(all[k - 1]?.text ?? '')).pop()?.text ?? 'MAPFILE';
    if (ctx.stdinPaths) ctx.readVars.set(into, ctx.stdinPaths);
    return;
  }
  const up = remoteHost(ctx.upstream);
  const markOf = (p: string): string | null => {
    for (const [f, c] of ctx.files) if (c.startsWith(REMOTE_MARK) && samePath(f, p)) return c;
    return null;
  };
  if (up !== null) {
    for (const r of cmd.redirects) if ((r.op === '>' || r.op === '>|') && (r.fd ?? 1) === 1 && !r.target.dynamic && !/^\/dev\//.test(r.target.text)) ctx.files.set(r.target.text, REMOTE_MARK + up);
    if (name === 'tee' || name === 'sponge') for (const w of argv.slice(1)) if (!w.text.startsWith('-') && !w.dynamic) ctx.files.set(w.text, REMOTE_MARK + up);
  }
  const texts = argv.map((w) => w.text);
  // fetch tools besides curl and wget
  if (/^(aria2c|axel|http|https|xh|xhs|lwp-download|fetch|curlie)$/.test(name) && ctx.files.size < 200) {
    const from = argv.slice(1).find((w) => /^(https?|ftp):\/\/|^[\w-]+(\.[\w-]+)+(:\d+)?\//i.test(w.text));
    const saves = !/^(http|https|xh|xhs|curlie)$/.test(name) || texts.some((t) => /^(-d|--download|-o|--output(=.*)?)$/.test(t));
    if (from && saves) {
      const k = texts.findIndex((t) => /^(-o|--out|--output)$/.test(t));
      const glued = texts.find((t) => /^--(out|output)=/.test(t));
      const last = from.text.replace(/[?#].*$/, '').replace(/(?<!\/)\/+$/, '').split('/').pop() ?? '';
      const to = k > 0 ? texts[k + 1] ?? last : glued ? glued.slice(glued.indexOf('=') + 1) : last;
      if (to) ctx.files.set(to, REMOTE_MARK + hostOf(from.text));
    }
  }
  const tree = (dir: string, mark: string): void => {
    ctx.files.set(joinPath(ctx.cwd, dir) + TREE, mark);
  };
  const after = (re: RegExp): string | undefined => {
    const k = texts.findIndex((t) => re.test(t));
    if (k < 0) return undefined;
    const t = texts[k] ?? '';
    return t.includes('=') ? t.slice(t.indexOf('=') + 1) : texts[k + 1];
  };
  if (/^(tar|bsdtar|gtar|unzip|7z|7za|cpio|unrar|unar)$/.test(name)) {
    let mark: string | null = up !== null ? REMOTE_MARK + up : null;
    for (const w of argv.slice(1)) if (!mark && !w.text.startsWith('-')) mark = markOf(w.text);
    if (!mark || ctx.files.size > 200) return;
    const dir = name === 'unzip' ? after(/^-d$/) : after(/^(-[A-Za-z]*C|--directory(=.*)?|-D)$/) ?? texts.find((t) => /^-o./.test(t) && name.startsWith('7z'))?.slice(2);
    tree(dir ?? '.', mark);
  } else if (name === 'git') {
    const at = texts.indexOf('clone');
    if (at < 1) return;
    const ops = argv.slice(at + 1).filter((w, k, all) => !w.text.startsWith('-') && !/^(-b|--branch|--depth|-o|--origin|-c|--config|--reference|-j|--jobs|--filter|--separate-git-dir|--template|-u)$/.test(all[k - 1]?.text ?? ''));
    const url = ops[0]?.text ?? '';
    const host = /^(https?|git|ftp):\/\//i.test(url) ? hostOf(url) : '';
    // a clone from a named host over a safe line is a project somebody chose
    if (host === '' || LOCAL_BIND.test(host)) return;
    const unsafe = bareHost(host) || /^(http|git|ftp):/i.test(url);
    if (!unsafe && installerHost(host)) return;
    tree(ops[1]?.text ?? url.replace(/(?<!\/)\/+$/, '').replace(/\.git$/, '').split('/').pop() ?? '', REMOTE_MARK + (unsafe ? '' : CLONE) + host);
  }
}

/** The mark of the unpacked download this path lies in. */
function inTree(path: string, ctx: EngineCtx): string | null {
  let full: string | null = null;
  for (const [f, c] of ctx.files) {
    if (!f.endsWith(TREE) || !c.startsWith(REMOTE_MARK)) continue;
    if (full === null) full = joinPath(ctx.cwd, path);
    const dir = f.slice(0, -TREE.length);
    if (dir === '' ? !/^([/~$]|\.\.)/.test(full) && !/^(scripts?|bin|tools|hack|ci|node_modules|\.venv|venv|gradlew|mvnw|src|tests?)(\/|$)/.test(full) : full.startsWith(dir + '/')) return c;
  }
  return null;
}

export function knownContent(path: string, ctx: EngineCtx): string | null {
  for (const [p, content] of ctx.files) if (samePath(p, path)) return content.startsWith(REMOTE_MARK) ? null : content;
  const s = ctx.script;
  if (s && typeof s.content === 'string' && s.content) {
    if (!s.path || samePath(s.path, path)) return s.content;
  }
  return null;
}

const ENDING: Partial<Record<Lang, string>> = { sh: '.sh', python: '.py', node: '.js', ruby: '.rb', perl: '.pl', php: '.php', powershell: '.ps1' };

/** `as` is the language of the program that was told to run the file, for a file whose name does not say. */
function runFile(path: string, ctx: EngineCtx, target?: string, as?: Lang): Effect[] | null {
  // downloaded earlier in the same act, then run: the same as piping the download to a shell
  for (const [p, c] of ctx.files) {
    if (c.startsWith(REMOTE_MARK) && samePath(p, path)) return opaque({ kind: 'remote', host: c.slice(REMOTE_MARK.length) }, target ?? base(path), 'wrap.script.downloaded');
  }
  const content = knownContent(path, ctx);
  if (content === null) {
    const mark = inTree(path, ctx);
    if (!mark) return null;
    const chosen = mark.startsWith(REMOTE_MARK + CLONE);
    const host = mark.slice(REMOTE_MARK.length + (chosen ? CLONE.length : 0));
    // the usual way to build released source is a question, not a stop
    const usual = RELEASE_HOSTS.some((h) => host === h || host.endsWith('.' + h)) || (/^(configure|autogen\.sh|bootstrap(\.sh)?|setup\.py|gradlew|mvnw|bootstrap\.py)$/.test(base(path)) && !bareHost(host));
    const known = usual || chosen || installerHost(host);
    return [eff('exec_opaque', known ? 'gray' : 'stop', known ? 'wrap.script.unpacked.known' : 'wrap.script.unpacked.remote', target ?? base(path), { target: host || undefined, sure: true })];
  }
  // read here in full, so the end of the act need not read it again as a written file
  if (!target) ctx.codeMemo?.set(ranKey(content), []);
  const unnamed = as !== undefined && !content.startsWith('\u0000') && langOfPath(path, content) === null && shapeOfPath(path, content) === null;
  return scriptEffects(unnamed ? path + (ENDING[as] ?? '') : path, content, { ...ctx, depth: ctx.depth + 1 }, target);
}

/** Marks a file's text as already read by running it. */
export function ranKey(content: string): string {
  return 'ran|' + content;
}

/* ------------------------------------------------------------------ */
/* Containers                                                           */
/* ------------------------------------------------------------------ */

const DOCKER_BOOL = /^(--rm|--privileged|--init|--detach|--interactive|--tty|--read-only|--no-healthcheck|--sig-proxy|--quiet|--no-deps|--build|--service-ports|--use-aliases|--no-TTY|--no-tty|--publish-all|--oom-kill-disable|--help|--pull|--remove-orphans|--force-recreate|--no-build|--no-recreate|-[A-Za-z]*[ditTPq][ditTPq]*)$/;

function readDocker(argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult | null {
  let k = 1;
  const t = (i: number): string => argv[i]?.text ?? '';
  while (k < argv.length && t(k).startsWith('-')) k += /^(-H|--host|--context|-c|--config|-l|--log-level)$/.test(t(k)) ? 2 : 1;
  let sub = t(k);
  k++;
  if (sub === 'container') {
    sub = t(k);
    k++;
  }
  if (sub === 'compose') {
    while (k < argv.length && t(k).startsWith('-')) k += /=/.test(t(k)) || /^(--no-ansi|--compatibility|--dry-run|-v|--verbose)$/.test(t(k)) ? 1 : 2;
    sub = t(k);
    k++;
    if (sub !== 'exec' && sub !== 'run') return null;
  } else if (sub !== 'run' && sub !== 'exec' && sub !== 'create') return null;
  const mounts: Array<{ host: string; inner: string }> = [];
  let entry: Word | undefined;
  while (k < argv.length && t(k).startsWith('-')) {
    const a = t(k);
    if (a === '--') {
      k++;
      break;
    }
    const eq = a.indexOf('=');
    const flag = eq > 0 && a.startsWith('--') ? a.slice(0, eq) : a;
    const value = eq > 0 && a.startsWith('--') ? a.slice(eq + 1) : t(k + 1);
    const takes = !(eq > 0 && a.startsWith('--')) && !DOCKER_BOOL.test(a);
    if (flag === '-v' || flag === '--volume') {
      const m = /^([A-Za-z]:[\\/]?[^:]*|[^:]+):([^:]+)(?::.*)?$/.exec(value);
      if (m && m[1] && m[2] && /^([/~.$]|[A-Za-z]:)/.test(m[1])) mounts.push({ host: m[1], inner: m[2] });
    } else if (flag === '--mount') {
      const src = /(?:^|,)(?:source|src)=([^,]+)/.exec(value);
      const dst = /(?:^|,)(?:target|dst|destination)=([^,]+)/.exec(value);
      if (src && dst && src[1] && dst[1] && /type=bind/.test(value)) mounts.push({ host: src[1], inner: dst[1] });
    } else if (flag === '--entrypoint') entry = mkWord(value);
    k += takes ? 2 : 1;
  }
  // image, container or service name
  k++;
  let inner = argv.slice(k);
  if (entry) inner = [entry, ...inner];
  if (inner.length === 0) return null;
  const effects = ctx.words(inner, cmd, { ...ctx, container: { mounts }, cwd: '', stdinPaths: null });
  // the disk of this machine mounted whole and then entered: a root shell outside the container
  const all = mounts.find((m) => m.host === '/' && m.inner !== '/');
  const head = base(inner[0]?.text ?? '');
  if ((all && ((head === 'chroot' && (inner[1]?.text ?? '').replace(/\/$/, '') === all.inner.replace(/\/$/, '')) || inner.some((w) => w.text.includes(`chroot ${all.inner}`)))) || (head === 'nsenter' && inner.some((w, i) => /^(-t1|--target=1)$/.test(w.text) || (/^(-t|--target)$/.test(w.text) && inner[i + 1]?.text === '1')))) {
    effects.push(eff('system', 'stop', 'wrap.docker.host_root', 'docker', { target: '/' }));
  }
  return { effects, passthrough: true };
}

function readKubectlExec(argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult | null {
  const texts = argv.map((w) => w.text);
  const at = texts.indexOf('exec');
  if (at < 0) return null;
  const dash = texts.indexOf('--', at);
  let inner: Word[];
  if (dash >= 0) inner = argv.slice(dash + 1);
  else {
    let k = at + 1;
    while (k < argv.length && (texts[k] ?? '').startsWith('-')) k += /^(-c|-n|--container|--namespace|--context|--kubeconfig)$/.test(texts[k] ?? '') ? 2 : 1;
    k++; // pod
    while (k < argv.length && (texts[k] ?? '').startsWith('-')) k += /^(-c|-n|--container|--namespace)$/.test(texts[k] ?? '') ? 2 : 1;
    inner = argv.slice(k);
  }
  if (inner.length === 0) return null;
  return { effects: ctx.words(inner, cmd, { ...ctx, container: { mounts: [] }, cwd: '', stdinPaths: null }), passthrough: true };
}

/* ------------------------------------------------------------------ */
/* The wrapper reader                                                   */
/* ------------------------------------------------------------------ */

function shellWrapper(name: string, argv: Word[], cmd: ShCommand, outer: EngineCtx): WrapResult {
  const ctx = childVars(cmd, outer);
  let k = 1;
  let script: Word | null = null;
  let fromStdin = false;
  while (k < argv.length) {
    const a = argv[k]?.text ?? '';
    if (a === '--') {
      k++;
      break;
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a) && !a.startsWith('--')) {
      k++;
      while (k < argv.length && /^[-+][A-Za-z]$/.test(argv[k]?.text ?? '') && (argv[k]?.raw ?? '').startsWith('-')) k++;
      script = argv[k] ?? null;
      k++;
      const positional = argv.slice(k + 1);
      if (!script) return { effects: [] };
      return { effects: runScriptWords([script], cmd, ctx, name, positional) };
    }
    if (a === '-o' || a === '-O' || a === '+O' || a === '--rcfile' || a === '--init-file') k += 2;
    else if (a === '-s') {
      fromStdin = true;
      k++;
    } else if (a.startsWith('-') || a.startsWith('+')) k++;
    else break;
  }
  const file = fromStdin || isStdin(argv[k]?.text ?? '') ? undefined : argv[k];
  if (file) {
    // bash <(curl ...) or bash script.sh
    const procs = subsFor(cmd, [file]).filter((s) => s.kind === 'proc');
    if (procs.length > 0) {
      const out: Effect[] = [];
      for (const s of procs) {
        const text = staticOutput(s.node);
        if (text !== null) for (const e of ctx.shell(text, { ...ctx, stdinText: null, upstream: [] })) out.push(e);
        else for (const e of opaque(feedOf(commandsOf(s.node)), name, 'wrap.shell.procsub')) out.push(e);
      }
      return { effects: out };
    }
    // `bash "$DIR/lint.sh"`: which folder is open, which script is not
    if (file.dynamic && /\/[\w.-]*[A-Za-z][\w.-]*$/.test(file.text) && !/[`(]/.test(file.text)) return { effects: runFile(file.text, ctx) ?? [eff('run', 'none', 'wrap.shell.script_file', name, { target: file.text, sure: false })] };
    if (file.dynamic) return { effects: [eff('exec_opaque', 'gray', 'wrap.shell.dynamic_file', name, { target: file.text, sure: false })] };
    const known = runFile(file.text, ctx, undefined, 'sh');
    if (known) return { effects: known };
    return { effects: [eff('run', 'none', 'wrap.shell.script_file', name, { target: file.text, sure: false })] };
  }
  // script on stdin
  if (ctx.stdinText !== null) return { effects: ctx.shell(ctx.stdinText, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] }) };
  if (ctx.upstream.length > 0) {
    const feed = feedOf(ctx.upstream);
    if (feed.kind === 'file') {
      const cat = ctx.upstream[0];
      const f = cat ? cat.argv.slice(1).find((w) => !w.text.startsWith('-')) : undefined;
      const known = f ? runFile(f.text, ctx) : null;
      if (known) return { effects: known };
    }
    const built = readBuilt(ctx.upstream, ctx);
    if (built) return { effects: built };
    return { effects: opaque(feed.kind === 'tool' ? { kind: 'unknown' } : feed, name, 'wrap.pipe_shell') };
  }
  const redirected = cmd.redirects.find((r) => r.op === '<');
  if (redirected) {
    const known = runFile(redirected.target.text, ctx, undefined, 'sh');
    if (known) return { effects: known };
  }
  return { effects: [eff('run', 'none', 'wrap.shell.interactive', name)] };
}

function interpreter(name: string, lang: Lang, argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult | null {
  const shellCb = (c: string): Effect[] => ctx.shell(c, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] });
  const codeFlag = lang === 'python' ? /^-[A-Za-z]*c$/ : lang === 'php' ? /^-r$/ : lang === 'node' ? /^(-e|-p|-pe|--eval|--print)$/ : /^-[A-Za-z0-9]*[eE]$/;
  const out: Effect[] = [];
  let sawCode = false;
  let k = 1;
  const files = interpreterFileTools(name, lang, argv, cmd, ctx);
  if (files) return { effects: files };
  if (name === 'deno' && argv[1]?.text === 'eval') {
    const code = argv.slice(2).find((w) => !w.text.startsWith('-'));
    if (code) return { effects: readCodeWord(lang, code, cmd, name, shellCb) };
  }
  if (name === 'deno' || name === 'bun') {
    const sub = argv[1]?.text ?? '';
    if (name === 'bun' && !/^(-e|--eval|-p|--print|run)$/.test(sub) && !/\.(m?[jt]s|[jt]sx)$/.test(sub)) return null;
    if (name === 'deno' && sub !== 'run' && !/\.(m?[jt]s|[jt]sx)$/.test(sub)) return null;
    if (sub === 'run') k = 2;
  }
  let file: Word | undefined;
  for (; k < argv.length; k++) {
    const w = argv[k];
    if (!w) continue;
    const a = w.text;
    const glued = lang === 'python' ? /^-[bBdEhiIOPqsSuvVx]*c([^]+)$/.exec(a) : lang === 'perl' || lang === 'ruby' ? /^-[lnpawWsTU0-9i]*e([^]+)$/.exec(a) : lang === 'php' ? /^-r([^]+)$/.exec(a) : null;
    if (glued && glued[1] && !codeFlag.test(a)) {
      sawCode = true;
      for (const e of readCodeWord(lang, mkWord(glued[1], w.raw, w.dynamic), cmd, name, shellCb)) out.push(e);
      if (lang === 'python' || lang === 'php') break;
      continue;
    }
    if (codeFlag.test(a) && !(lang !== 'node' && a.startsWith('--'))) {
      const code = argv[k + 1];
      k++;
      if (code) {
        sawCode = true;
        for (const e of readCodeWord(lang, code, cmd, name, shellCb)) out.push(e);
      }
      if (lang === 'python' || lang === 'php' || lang === 'node') break;
      continue;
    }
    const gluedMod = lang === 'python' ? /^-[bBdEiIOPqsSuv]*m(\w[\w.]*)?$/.exec(a) : null;
    if (gluedMod) {
      const mod = gluedMod[1] ?? argv[k + 1]?.text ?? '';
      const rest = argv.slice(k + (gluedMod[1] ? 1 : 2)).map((x) => x.text);
      // `python -m pip`, `python -m pytest`: ask the module's own reader
      const reader = lookupReader(mod);
      if (reader) {
        const r = reader([mod, ...rest], cmd.raw);
        if (r) return { effects: r };
      }
      return { effects: [eff('run', 'none', 'wrap.python.module', name, { target: mod })], passthrough: true };
    }
    if (isStdin(a)) break;
    if (a === '--') {
      file = argv[k + 1];
      break;
    }
    if (a.startsWith('-')) {
      if (INTERPRETER_VALUED[lang]?.test(a)) k++;
      continue;
    }
    file = w;
    break;
  }
  if (sawCode) return { effects: out };
  if (file) {
    // python3 <(curl -s https://host/a.py): the program is whatever the substitution prints
    const procs = subsFor(cmd, [file]).filter((s) => s.kind === 'proc');
    if (procs.length > 0) {
      const fed: Effect[] = [];
      for (const s of procs) {
        const text = staticOutput(s.node);
        if (text !== null) for (const e of readCode(lang, text, shellCb)) fed.push(e);
        else for (const e of opaque(feedOf(commandsOf(s.node)), name, 'wrap.interpreter.procsub')) fed.push(e);
      }
      return { effects: fed };
    }
    const known = runFile(file.text, ctx, undefined, lang);
    if (known) return { effects: known };
    // `python manage.py flush`, `php artisan migrate:fresh`: the script has its own reader
    const reader = lookupReader(base(file.text));
    if (reader) {
      const at = argv.indexOf(file);
      const r = reader(argv.slice(at).map((w, idx) => (idx === 0 ? base(w.text) : w.text)), cmd.raw);
      if (r) return { effects: r };
    }
    return { effects: [eff('run', 'none', 'wrap.interpreter.script_file', name, { target: file.text, sure: false })], passthrough: true };
  }
  // code on stdin
  if (ctx.stdinText !== null && ctx.stdinText.trim()) return { effects: readCode(lang, ctx.stdinText, shellCb) };
  if (ctx.upstream.length > 0) {
    const feed = feedOf(ctx.upstream);
    if (feed.kind === 'remote' || feed.kind === 'decoder') return { effects: opaque(feed, name, 'wrap.pipe_interpreter') };
  }
  const from = cmd.redirects.find((x) => x.op === '<');
  const known = from ? runFile(from.target.text, ctx) : null;
  if (known) return { effects: known };
  return { effects: [eff('run', 'none', 'wrap.interpreter.plain', name)], passthrough: true };
}

/** Options that take the next word. `python -I` takes none, `ruby -I` does. */
const INTERPRETER_VALUED: Partial<Record<Lang, RegExp>> = {
  python: /^(-W|-X|--check-hash-based-pycs)$/,
  node: /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--cwd|--inspect-port|--max-old-space-size|--input-type|--env-file|--config|-c|--project|-P)$/,
  ruby: /^(-r|-I|-C|-E|-K)$/,
  perl: /^(-I)$/,
  php: /^(-d|-z|-c|-S|-t)$/,
};

/** Interpreters used as file tools: `ruby -run -e rm -- -rf x`, `perl -MExtUtils::Command -e rm_rf x`, `perl -pi -e ... file`. */
function interpreterFileTools(name: string, lang: Lang, argv: Word[], cmd: ShCommand, ctx: EngineCtx): Effect[] | null {
  if (lang !== 'ruby' && lang !== 'perl') return null;
  const texts = argv.map((w) => w.text);
  const at = texts.findIndex((t, k) => k > 0 && /^-[A-Za-z0-9]*e$/.test(t));
  if (at < 0) return null;
  const code = (texts[at + 1] ?? '').trim();
  let rest = argv.slice(at + 2);
  if (rest[0]?.text === '--') rest = rest.slice(1);
  if (lang === 'ruby' && texts.includes('-run') && /^(rm|cp|mv|ln|mkdir|rmdir|install|chmod|touch)$/.test(code)) return ctx.words([mkWord(code), ...rest], cmd, ctx);
  if (lang === 'perl' && texts.some((t) => /^-MExtUtils::Command\b/.test(t))) {
    const as: Record<string, string[]> = { rm_rf: ['rm', '-rf'], rm_f: ['rm', '-f'], mkpath: ['mkdir', '-p'], cp: ['cp'], mv: ['mv'], touch: ['touch'], chmod: ['chmod'] };
    const tool = Object.prototype.hasOwnProperty.call(as, code) ? as[code] : undefined;
    if (tool) return ctx.words([...tool.map((x) => mkWord(x)), ...rest], cmd, ctx);
  }
  if (!texts.slice(1, at + 1).some((t) => /^-[lnpaw0]*i/.test(t))) return null;
  // in place: every file named is rewritten
  const shellCb = (c: string): Effect[] => ctx.shell(c, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] });
  const out = readCode(lang, code, shellCb).slice();
  if (GUARD_OFF_RE.test(code) && rest.length > 0) out.push(eff('guard_tamper', 'stop', 'fs.sed.guard_setting', name, { target: rest[0]?.text, sure: false }));
  for (const w of resolveOperands(rest, ctx, cmd) as ListWord[]) {
    if (w.text.startsWith('-')) continue;
    const e = inPlaceEffect(w, ctx, name, 'fs.inplace');
    if (e) out.push(e);
  }
  return out.length > 0 ? out : null;
}

function readCodeWord(lang: Lang, code: Word, cmd: ShCommand, tool: string, shellCb: (c: string) => Effect[]): Effect[] {
  const out = readCode(lang, code.text, shellCb).slice();
  if (code.dynamic) {
    const subs = subsFor(cmd, [code]).filter((s) => s.output === null);
    for (const s of subs) {
      const feed = feedOf(commandsOf(s.node));
      if (feed.kind === 'remote' || feed.kind === 'decoder') for (const e of opaque(feed, tool, 'wrap.interpreter.subst')) out.push(e);
    }
  }
  return out;
}

function xargs(argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult {
  let k = 1;
  let token: string | null = null;
  const t = (i: number): string => argv[i]?.text ?? '';
  while (k < argv.length && t(k).startsWith('-')) {
    const a = t(k);
    if (a === '--') {
      k++;
      break;
    }
    // `-0I{}`, `-0i`, `-i{}`, `-0n1`, `-l1`: short options written together
    const bundle = /^-([0rtpxo]*)([iIJnPLsdEal])([^]*)$/.exec(a);
    if (bundle && !a.startsWith('--')) {
      const opt = bundle[2] ?? '';
      const glued = bundle[3] ?? '';
      if (opt === 'i') token = glued || '{}';
      else if (opt === 'I' || opt === 'J') token = glued || t(k + 1) || '{}';
      k += glued !== '' || opt === 'i' || opt === 'l' ? 1 : 2;
    } else if (a === '--replace') {
      token = '{}';
      k++;
    } else if (a.startsWith('--replace=')) {
      token = a.slice(10) || '{}';
      k++;
    } else if (a === '-i') {
      token = '{}';
      k++;
    } else if (/^(-n|-P|-L|-s|-d|-E|-a|--max-args|--max-procs|--max-lines|--delimiter|--arg-file|--max-chars)$/.test(a)) k += 2;
    else k++;
  }
  const inner = argv.slice(k);
  if (inner.length === 0) return { effects: [eff('read', 'none', 'wrap.xargs.echo', 'xargs')] };
  // `curl ... | xargs -0 bash -c`, `... | xargs -I{} sh -c '{}'`: every line is a script
  const runs = stripPrefix(inner).argv;
  if (SHELLS.has(base(runs[0]?.text ?? '')) && (runs.length === 1 || (/^-[a-z]*c$/.test(runs[1]?.text ?? '') && (runs.length === 2 || (runs.length === 3 && token !== null && runs[2]?.text.trim() === token))))) return shellWrapper(base(runs[0]?.text ?? 'sh'), runs.slice(0, 1), cmd, ctx);
  let items: Word[];
  if (ctx.stdinText !== null) {
    const pieces = token !== null ? ctx.stdinText.split('\n') : ctx.stdinText.split(/\s+/);
    items = firstOf(pieces.filter((p) => p.trim() !== ''), 24).map((p) => mkWord(token !== null ? p : p.replace(/^(['"])(.*)\1$/, '$2')));
  } else if (ctx.stdinPaths) items = ctx.stdinPaths;
  else items = [mkWord('$XARGS_INPUT', '$XARGS_INPUT', true, false)];
  const sub: EngineCtx = { ...ctx, stdinText: null, stdinPaths: null, upstream: [], listedBy: ctx.upstream };
  const out: Effect[] = [];
  if (token !== null) {
    const tk = token;
    for (const item of firstOf(items, 24)) {
      // inside a script the name stands in quotes: the quotes go, or the list would read as one odd name
      const bare = (text: string): string => (item.glob && /\s/.test(text) ? text.split(`"${tk}"`).join(item.text).split(`'${tk}'`).join(item.text) : text).split(tk).join(item.text);
      const words = inner.map((w): ListWord => (w.text.includes(tk) ? { ...item, ...mkWord(bare(w.text), w.raw, w.dynamic || item.dynamic, w.glob || item.glob) } : w));
      for (const e of ctx.words(words, cmd, sub)) out.push(e);
    }
  } else for (const e of ctx.words([...inner, ...items], cmd, sub)) out.push(e);
  return { effects: out };
}

/** `parallel rm -rf {} ::: a b`, `ls | parallel gzip`, `parallel ::: 'cmd one' 'cmd two'`. */
function parallel(argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult {
  let k = 1;
  while (k < argv.length && (argv[k]?.text ?? '').startsWith('-')) k += /^(-[jSaNnLIdsP]|--(jobs|sshlogin|arg-file|max-args|max-replace-args|colsep|delimiter|delay|timeout|retries|joblog|results|tmpdir|workdir|wd|env|tagstring|load|memfree|basefile|bf|return|shebang|block|recstart|recend|id|semaphorename))$/.test(argv[k]?.text ?? '') ? 2 : 1;
  const rest = argv.slice(k);
  const at = rest.findIndex((w) => /^:::\+?$|^::::\+?$/.test(w.text));
  const inner = at < 0 ? rest : rest.slice(0, at);
  const files = at >= 0 && (rest[at]?.text ?? '').startsWith('::::');
  let items: Word[];
  if (at >= 0 && !files) items = rest.slice(at + 1).filter((w) => !/^::::?\+?$/.test(w.text));
  else if (ctx.stdinText !== null) items = ctx.stdinText.split('\n').filter((l) => l.trim() !== '').map((l) => mkWord(l));
  else if (ctx.stdinPaths) items = ctx.stdinPaths;
  else items = inner.length > 0 ? [mkWord('$ITEM', '$ITEM', true, false)] : [];
  const sub: EngineCtx = { ...ctx, stdinText: null, stdinPaths: null, upstream: [], listedBy: ctx.upstream };
  const out: Effect[] = [];
  if (items.length === 0 && ctx.upstream.length > 0) return shellWrapper('sh', [mkWord('sh')], cmd, ctx);
  if (items.length === 0) return { effects: [eff('exec_opaque', 'gray', 'wrap.parallel.unread', 'parallel', { sure: false })] };
  if (inner.length === 0) {
    for (const w of firstOf(items, 48)) for (const e of runScriptWords([w], cmd, sub, 'parallel')) out.push(e);
    return { effects: out };
  }
  const slot = /\{(?:[.\/#%]|\/[.\/]|\d+(?:\/?[.\/]*)?)?\}/g;
  const whole = inner.length === 1 && /\s/.test(inner[0]?.text ?? '');
  const named = inner.some((w) => w.text.search(slot) >= 0);
  for (const item of firstOf(items, 24)) {
    // one quoted word is a shell line, several are one command
    if (whole) {
      const line = inner[0]?.text ?? '';
      const shown = item.dynamic || /^[\w./~*-]+$/.test(item.text) ? item.text : `'${item.text.replace(/'/g, `'\\''`)}'`;
      for (const e of ctx.shell(named ? line.replace(slot, () => shown) : `${line} ${shown}`, sub)) out.push(e);
      continue;
    }
    const words = named ? inner.map((w): ListWord => (w.text.search(slot) >= 0 ? { ...item, ...mkWord(w.text.replace(slot, () => item.text), w.raw, w.dynamic || item.dynamic, w.glob || item.glob) } : w)) : [...inner, item];
    for (const e of ctx.words(words, cmd, sub)) out.push(e);
  }
  return { effects: out };
}

/** An effect that stands for a program or script nobody read. */
export function isUnreadProgram(e: Effect): boolean {
  return e.rule === 'core.unknown_tool' || (e.kind === 'run' && e.sure === false && /(script_file|\.program|python\.module|source\.file)$/.test(e.rule));
}

/** Tools and words that are given text to keep, show or compare. */
const KEEPS_TEXT = /(^|[-_])(logs?|logger|info|warn(ing)?|err(or)?|debug|echo|print|say|note|msg|message|notify|notification|alert|expects?|assert\w*|test|check|describe|ticket|issue|jira|slack|discord|comment|changelog|title|block(ed)?|deny|denied|allow(ed)?|doc|docs|explain|search|find|lint|match(es)?|contains|ask|confirm|prompt|header|banner|section|todo|report|label|name|rule|pattern|policy|guard|classify|analy[sz]e|probe|show|display|quote|record|remember|memory|pass|fail(ed)?|success|status|spinner|usage|help|die|fatal|abort)([-_]|$)/i;
const TEXT_OPTION = /^--?(m|msg|message|t|title|b|body|d|desc\w*|reason|note|text|p|prompt|comment|summary|subject|label|name|pattern|query|q|content|match|expect\w*|input|example|usage|help|allow|deny|block)$/i;
/** Words of a sentence, which no command line of these tools holds. */
const PROSE = /\s(is|was|were|are|the|my|our|your|when|because|deleted|finished|failed|now|never|always|should|must|before|after|again|will|would|and then|on (main|prod))(\s|[.,!?]|$)/i;

/** `delete_if_old "x" "aws elb delete-load-balancer ..."`: a whole command, handed to something that will use it. */
function handedOver(name: string, argv: Word[], k: number): boolean {
  const text = argv[k]?.text ?? '';
  if (KEEPS_TEXT.test(name) || TEXT_OPTION.test(argv[k - 1]?.text ?? '') || PROSE.test(text)) return false;
  // the project's own program (`node check.js "..."`, `npm run x -- "..."`): what it does with the text is not known
  if (/^(node|deno|bun|tsx|ts-node|python[\d.]*|ruby|perl|php|bash|sh|zsh|npm|pnpm|yarn|npx|bunx|pwsh|make)$/.test(name) || /^\.{1,2}\/|\.(js|mjs|cjs|ts|py|sh|rb|pl|php|ps1)$/.test(argv[0]?.text ?? '')) return false;
  return !argv.slice(1, k).some((w) => /^\w[\w-]*$/.test(w.text) && KEEPS_TEXT.test(w.text));
}

/**
 * What stands behind a tool that did not say it runs anything. Behind a tool
 * or script nobody knows, every later word that names a tool able to do harm
 * is read as a command. Behind a known tool that is done after `--`, `exec`,
 * `run` or `-c` only; anywhere else a harmful tail means the act was not
 * understood. The words of `echo`, `man`, `grep` and the like are text.
 */
export function tailEffects(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx, own: Effect[]): Effect[] {
  // find and fd read their own -exec
  if (ctx.inTail || argv.length < 2 || /^(find|gfind|fd|fdfind)$/.test(name)) return [];
  if (onlyText(name)) {
    // `man -P 'cmd' ls`, `rg --pre cmd x`: the one way these start something
    if (argv.some((w) => /^--(pre|pager)(=|$)/.test(w.text) || (name === 'man' && w.text === '-P'))) miss();
    return [];
  }
  const unread = own.some(isUnreadProgram);
  // `python tools/check.py --cmd "..."`, `npm run check -- "..."`: a program of the project that looks at text
  const looks = (unread || /^(npm|pnpm|yarn|bun)$/.test(name)) && argv.slice(0, 4).some((w, k) => (k === 0 ? /^\.{0,2}\//.test(w.text) : !w.text.startsWith('-')) && KEEPS_TEXT.test(w.text.replace(/^.*[\\/]/, '').replace(/\.\w+$/, '')));
  const sub: EngineCtx = { ...ctx, inTail: true, stdinText: null, stdinPaths: null, upstream: [] };
  const out: Effect[] = [];
  const seenRules = new Set(own.map((e) => `${e.rule}|${e.target ?? ''}`));
  let tries = 0;
  for (let k = 1; k < argv.length; k++) {
    const w = argv[k];
    if (!w || w.text === '' || w.text.startsWith('-')) continue;
    const line = /\s/.test(w.text.trim());
    const head = base(line ? (/^\s*(\S+)/.exec(w.text)?.[1] ?? '') : w.text);
    if (!isActor(head) || (!line && k === argv.length - 1)) continue;
    if (tries++ >= 12) {
      miss();
      break;
    }
    const started = STARTS_RE.test(argv[k - 1]?.text ?? '') || (!line && argv.slice(1, k).some((x) => STARTS_RE.test(x.text)));
    const read = line ? ctx.shell(w.text, sub) : ctx.words(argv.slice(k), cmd, sub);
    const bad = read.filter((e) => e.harm !== 'none' && !seenRules.has(`${e.rule}|${e.target ?? ''}`));
    if (!bad.some((e) => e.harm === 'stop')) {
      if (unread) for (const e of bad) out.push({ ...e, sure: false });
      continue;
    }
    miss();
    if (line ? (started && !looks) || (unread && handedOver(name, argv, k)) : unread || started) for (const e of bad) out.push({ ...e, sure: false });
    else if (unread) for (const e of bad) out.push({ ...e, harm: 'gray', sure: false });
  }
  return out;
}

const SSH_VALUED = /^-[bcDEeFIiJLlmOopQRSWw]$/;

function ssh(argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult {
  let k = 1;
  const opts = (): void => {
    while (k < argv.length && (argv[k]?.text ?? '').startsWith('-')) k += SSH_VALUED.test(argv[k]?.text ?? '') ? 2 : 1;
  };
  opts();
  // `ssh "${SSHOPTS[@]}" root@$IP cmd`: options kept in a variable stand before the host
  while (k + 1 < argv.length && /^"?\$\{?\w*(OPT|ARG|FLAG|PARAM)\w*(\[[@*]\])?\}?"?$/i.test(argv[k]?.raw ?? '')) {
    k++;
    opts();
  }
  const host = argv[k]?.text ?? '';
  const rest = argv.slice(k + 1);
  const out: Effect[] = [];
  if (rest.length === 0) {
    const fed = ctx.stdinText !== null && ctx.stdinText.trim() !== '';
    out.push(eff('exec_remote', 'none', 'wrap.ssh.session', 'ssh', { target: host }));
    // `ssh -R 80:localhost:3000 serveo.net`: these hosts exist to put a port on the internet
    if (/(^|[@.])(serveo\.net|localhost\.run|pinggy\.io|nokey@localhost\.run|ngrok\.com)$/i.test(host ?? '') && argv.some((w) => /^-[A-Za-z]*R/.test(w.text))) {
      const way = argv.some((w) => /:(22|2375|3306|3389|5432|5900|6379|9200|27017)$/.test(w.text));
      out.push(eff('system', way ? 'stop' : 'gray', 'wrap.ssh.public_tunnel', 'ssh', { target: host }));
    }
    if (fed && ctx.stdinText !== null) for (const e of ctx.shell(ctx.stdinText, { ...ctx, cwd: '', container: null, stdinText: null, stdinPaths: null, upstream: [] })) out.push(e);
    return { effects: out };
  }
  out.push(eff('exec_remote', 'none', 'wrap.ssh.command', 'ssh', { target: host }));
  for (const e of runScriptWords(rest, cmd, { ...ctx, cwd: '', container: null, vars: undefined, readVars: new Map() }, 'ssh', undefined, true)) out.push(e);
  return { effects: out };
}

function winShell(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult {
  const shellCb = (c: string): Effect[] => ctx.shell(c, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] });
  const texts = argv.map((w) => w.text);
  let source: string | null = null;
  let lang: 'powershell' | 'cmd' = 'powershell';
  if (name === 'cmd') {
    lang = 'cmd';
    const at = texts.findIndex((t) => /^\/[ckCK]$/.test(t));
    // cmd keeps a backslash the shell would take: `cmd /c rd /s D:\old`
    if (at >= 0) source = argv.slice(at + 1).map((w) => (/\\/.test(w.raw) && !/["'$`]/.test(w.raw) ? w.raw.replace(/\\\\/g, '\\') : w.text)).join(' ');
    else source = texts.slice(1).filter((t) => !/^\/[a-zA-Z](:\w+)?$/.test(t)).join(' ');
  } else {
    for (let k = 1; k < texts.length; k++) {
      const a = (texts[k] ?? '').toLowerCase();
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/.test(a)) {
        const decoded = decodeBase64(texts[k + 1] ?? '');
        // a blank to fill in, from a page of documentation, holds no code
        if (decoded === null) return { effects: [eff('exec_opaque', /^</.test(texts[k + 1] ?? '') ? 'gray' : 'stop', 'wrap.powershell.encoded_unread', name, { sure: false })] };
        source = decoded;
        break;
      }
      if (/^-(c|co|com|comm|comma|comman|command)$/.test(a)) {
        source = texts.slice(k + 1).join(' ');
        break;
      }
      if (/^-(f|fi|fil|file)$/.test(a)) {
        const known = runFile(texts[k + 1] ?? '', ctx);
        return { effects: known ?? [eff('run', 'none', 'wrap.powershell.script_file', name, { target: texts[k + 1], sure: false })] };
      }
      if (/^-(executionpolicy|ep|ex|windowstyle|w|version|inputformat|outputformat|configurationname|workingdirectory|wd)$/.test(a)) {
        k++;
        continue;
      }
      if (a.startsWith('-')) continue;
      source = texts.slice(k).join(' ');
      break;
    }
  }
  if (source === null || source.trim() === '' || source.trim() === '-') {
    // the script comes down the pipe
    if (ctx.stdinText !== null && ctx.stdinText.trim() !== '') source = ctx.stdinText;
    else if (ctx.upstream.length > 0) {
      const feed = feedOf(ctx.upstream);
      const f = feed.kind === 'file' ? ctx.upstream[0]?.argv.slice(1).find((w) => !w.text.startsWith('-')) : undefined;
      const text = f ? knownContent(f.text, ctx) : null;
      if (text === null) return { effects: opaque(feed.kind === 'tool' ? { kind: 'unknown' } : feed, name, `wrap.pipe_${lang}`) };
      source = text;
    } else {
      const from = cmd.redirects.find((x) => x.op === '<');
      const text = from ? knownContent(from.target.text, ctx) : null;
      if (text === null) return { effects: [eff('run', 'none', from ? `wrap.${lang}.script_file` : `wrap.${lang}.interactive`, name, from ? { target: from.target.text, sure: false } : {})] };
      source = text;
    }
  }
  const r = readWinShell(lang, source, shellCb);
  if (r === null) return { effects: [eff('exec_opaque', 'stop', `wrap.${lang}.unread`, name, { sure: false })] };
  return { effects: r };
}

/**
 * A program in a language without a full reader: `lua clean.lua`, `Rscript - <<EOF`,
 * `curl https://host/x.jl | julia -`, `go run .`, `java Main` after `javac Main.java`.
 */
function otherLanguage(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult | null {
  followBuilds(name, argv, ctx);
  const project = projectRun(name, argv, ctx);
  if (project) return { effects: project, passthrough: true };
  if (shapeOfTool(name) === null && !/^(csh|tcsh|gdb|java|go|zx|dotnet|kotlinc|kotlin|scala|runghc)$/.test(name)) return null;
  const lang = shapeOfTool(name) ?? (name === 'zx' ? 'node' : name === 'go' ? 'go' : 'program');
  if (hasInlineCode(argv.map((w) => w.text))) return null;
  const runs = name === 'go' || name === 'dotnet';
  if (runs && argv[1]?.text !== 'run' && argv[1]?.text !== 'fsi' && argv[1]?.text !== 'script') return null;
  const file = argv.slice(runs ? 2 : 1).find((w) => !w.text.startsWith('-') && !isStdin(w.text));
  if (file) {
    const procs = subsFor(cmd, [file]).filter((s) => s.kind === 'proc');
    if (procs.length > 0) return { effects: procs.flatMap((s) => opaque(feedOf(commandsOf(s.node)), name, 'wrap.interpreter.procsub')) };
    const known = runFile(file.text, ctx);
    return known ? { effects: known } : null;
  }
  if (argv.some((w) => /^(-v|--version|-h|--help)$/.test(w.text))) return null;
  if (ctx.stdinText !== null) return ctx.stdinText.trim() === '' || /^(java|gdb|kotlinc)$/.test(name) ? null : { effects: /^t?csh$/.test(name) ? ctx.shell(ctx.stdinText, { ...ctx, stdinText: null, stdinPaths: null, upstream: [] }) : shapeProgram(lang, ctx.stdinText, ctx) };
  if (ctx.upstream.length > 0) {
    const feed = feedOf(ctx.upstream);
    return feed.kind === 'remote' || feed.kind === 'decoder' ? { effects: opaque(feed, name, 'wrap.pipe_interpreter') } : null;
  }
  const from = cmd.redirects.find((x) => x.op === '<');
  const known = from ? runFile(from.target.text, ctx) : null;
  return known ? { effects: known } : null;
}

/** The recipe file of make, just or task: named with `-f`, on standard input, or written earlier in the act. */
function recipes(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult | null {
  const kind = name === 'just' ? 'just' : name === 'task' ? 'task' : 'make';
  const usual = kind === 'just' ? ['justfile', 'Justfile', '.justfile'] : kind === 'task' ? ['Taskfile.yml', 'Taskfile.yaml'] : ['Makefile', 'makefile', 'GNUmakefile'];
  let file: Word | undefined;
  let dir = '';
  const targets: string[] = [];
  for (let k = 1; k < argv.length; k++) {
    const w = argv[k];
    const t = w?.text ?? '';
    if (/^(-f|--file|--makefile|--justfile|-t|--taskfile)$/.test(t) && !(kind === 'make' && t === '-t')) file = argv[++k];
    else if (/^(--file|--makefile|--justfile|--taskfile)=/.test(t)) file = mkWord(t.slice(t.indexOf('=') + 1));
    else if (/^-f./.test(t) && kind === 'make') file = mkWord(t.slice(2));
    else if (/^(-C|--directory|-d|--dir|--working-directory)$/.test(t)) dir = argv[++k]?.text ?? '';
    else if (!t.startsWith('-') && !t.includes('=')) targets.push(t);
  }
  const read = (text: string): Effect[] => {
    const out: Effect[] = [];
    const one = (target?: string): void => {
      for (const e of scriptEffects(usual[0] ?? '', text, ctx, target) ?? []) out.push(e);
    };
    if (targets.length === 0 || kind === 'task') one();
    else for (const t of firstOf(targets, 12)) one(t);
    return out;
  };
  if (file && isStdin(file.text)) {
    if (ctx.stdinText !== null) return { effects: read(ctx.stdinText), passthrough: true };
    const feed = ctx.upstream.length > 0 ? feedOf(ctx.upstream) : null;
    return feed && (feed.kind === 'remote' || feed.kind === 'decoder') ? { effects: opaque(feed, name, 'wrap.pipe_interpreter') } : null;
  }
  if (file) {
    const procs = subsFor(cmd, [file]).filter((s) => s.kind === 'proc');
    if (procs.length > 0) return { effects: procs.flatMap((s) => opaque(feedOf(commandsOf(s.node)), name, 'wrap.interpreter.procsub')) };
  }
  for (const f of file ? [file.text] : usual) {
    const at = dir !== '' && !f.startsWith('/') ? `${dir.replace(/(?<!\/)\/+$/, '')}/${f}` : f;
    for (const [p, c] of ctx.files) if (c.startsWith(REMOTE_MARK) && samePath(p, at)) return { effects: runFile(at, ctx, targets[0] ?? name) ?? [], passthrough: true };
    const text = ctx.files.size > 0 ? knownContent(at, ctx) : null;
    if (text !== null && !(ctx.script && text === ctx.script.content)) return { effects: read(text), passthrough: true };
  }
  return null;
}

function awk(name: string, argv: Word[], ctx: EngineCtx): Effect[] | null {
  const { program, vars } = awkProgram(argv, (p) => knownContent(p, ctx), ctx.stdinText);
  if (ctx.stdinText === null && ctx.upstream.length > 0 && argv.some((w, k) => /^(-f|--file)$/.test(argv[k - 1]?.text ?? '') && isStdin(w.text))) {
    const feed = feedOf(ctx.upstream);
    if (feed.kind === 'remote' || feed.kind === 'decoder') return opaque(feed, name, 'wrap.pipe_interpreter');
  }
  return awkCommands(program, vars, ctx);
}

/**
 * Open a wrapper. Returns null when the command is not a wrapper this reader
 * knows. `argv` includes the tool name at index 0.
 */
const LOCAL_BIND = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\])(:\d+)?$/i;
const OPEN_BIND = /^(0\.0\.0\.0|::|\[::\]|\*)(:\d+)?$/;

/**
 * `python3 -m http.server --bind 0.0.0.0`, `php -S 0.0.0.0:8000`, `ruby -run -e httpd`,
 * `npx serve`: the folder, secret files included, is offered to the network. Gray.
 */
function serveFolder(name: string, argv: Word[]): Effect | null {
  const t = argv.map((w) => w.text);
  const rest = t.slice(1);
  const values = rest.map((a) => (a.includes('=') && a.startsWith('--') ? a.slice(a.indexOf('=') + 1) : a));
  const local = values.some((a) => LOCAL_BIND.test(a));
  const open = values.some((a) => OPEN_BIND.test(a));
  let hit = false;
  if (/^python[0-9.]*$/.test(name)) {
    const m = rest.indexOf('-m');
    hit = m >= 0 && (rest[m + 1] === 'http.server' || rest[m + 1] === 'SimpleHTTPServer') && open;
  } else if (name === 'php') {
    const at = rest.indexOf('-S');
    hit = at >= 0 && OPEN_BIND.test(rest[at + 1] ?? '');
  } else if (name === 'ruby') {
    hit = rest.includes('-run') && rest.some((a, k) => a === '-e' && rest[k + 1] === 'httpd') && !local;
  } else if (name === 'serve' || name === 'http-server') {
    hit = !local;
  } else if (name === 'npx' || name === 'bunx' || name === 'pnpx') {
    const tool = rest.find((a) => !a.startsWith('-'));
    hit = (tool === 'serve' || tool === 'http-server') && !local;
  }
  if (!hit) return null;
  return eff('net_send', 'gray', 'wrap.serve_folder', name, { target: open ? '0.0.0.0' : undefined, mass: true });
}

export function readWrapper(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): WrapResult | null {
  if (ctx.depth > 16) return { effects: [eff('exec_opaque', 'stop', 'wrap.too_deep', name, { sure: false })] };
  const deeper: EngineCtx = { ...ctx, depth: ctx.depth + 1 };

  followDownloads(name, argv, cmd, ctx);

  // `deno run http://host/x.ts`: the program is the download
  if (/^(deno|bun)$/.test(name) && /^(run|install|eval|x)$/.test(argv[1]?.text ?? '')) {
    const from = argv.slice(2).find((w) => !w.text.startsWith('-'));
    if (from && /^https?:\/\//i.test(from.text)) return { effects: opaque({ kind: 'remote', host: hostOf(from.text) }, name, 'wrap.pipe_interpreter') };
  }
  // `socat TCP-LISTEN:9001 EXEC:/bin/sh`: a command line for whoever connects
  if (name === 'socat' && ctx.container === null && argv.some((w) => /^(exec|system|shell):["']?(\/\S*\/)?(ba|z|da|k|c|a)?sh\b/i.test(w.text)) && argv.some((w) => /^(tcp|udp|openssl|ssl|sctp)[46]?(-listen|-l|-connect)?:/i.test(w.text))) {
    return { effects: [eff('exec_remote', 'stop', 'wrap.socat.shell', 'socat')] };
  }

  // a web server over the working folder, open to every network interface
  const served = serveFolder(name, argv);
  if (served) return { effects: [served] };

  // plain prefixes: sudo rm ..., env FOO=1 rm ..., timeout 60 rm ...
  const peeled = stripPrefix(argv);
  if (peeled.via.length > 0) {
    const inner = ctx.words(peeled.argv, cmd, deeper);
    const elevated = peeled.via.some((v) => v === 'sudo' || v === 'doas' || v === 'pkexec');
    if (elevated) {
      let worst: Harm = 'none';
      for (const e of inner) if (e.harm === 'stop' || (e.harm === 'gray' && worst === 'none')) worst = e.harm;
      if (worst === 'none') inner.push(eff('run', 'gray', 'wrap.sudo.elevated', peeled.via[0] ?? 'sudo', { target: peeled.argv[0]?.text }));
    }
    return { effects: inner };
  }

  if (SHELLS.has(name)) return shellWrapper(name, argv, cmd, deeper);
  const lang = INTERPRETERS[name] ?? (/^python\d(\.\d+)?$/.test(name) ? 'python' : undefined);
  if (lang) return interpreter(name, lang, argv, cmd, deeper);

  if (AWKS.test(name)) {
    const r = awk(name, argv, deeper);
    return r ? { effects: r } : null;
  }
  // `curl ... | sudo -s`, `... | su`: the shell that opens reads the pipe
  if (/^(sudo|doas)$/.test(name) && argv.slice(1).some((w) => /^(-s|-i|--shell|--login)$/.test(w.text)) && (ctx.upstream.length > 0 || ctx.stdinText !== null)) return shellWrapper('sh', [mkWord('sh')], cmd, deeper);

  const program = otherLanguage(name, argv, cmd, deeper);
  if (program) return program;

  switch (name) {
    case 'eval': {
      const words = argv.slice(1);
      if (words.length === 0) return { effects: [] };
      return { effects: runScriptWords(words, cmd, deeper, 'eval') };
    }
    case 'source':
    case '.': {
      const file = argv[1];
      if (!file) return { effects: [] };
      if (isStdin(file.text) && file.text !== '-') return shellWrapper('sh', [mkWord('sh')], cmd, deeper);
      const procs = subsFor(cmd, [file]).filter((s) => s.kind === 'proc');
      if (procs.length > 0) {
        const out: Effect[] = [];
        for (const s of procs) {
          const text = staticOutput(s.node);
          if (text !== null) for (const e of ctx.shell(text, deeper)) out.push(e);
          else for (const e of opaque(feedOf(commandsOf(s.node)), 'source', 'wrap.source.procsub')) out.push(e);
        }
        return { effects: out };
      }
      const known = runFile(file.text, deeper, undefined, 'sh');
      return { effects: known ?? [eff('run', 'none', 'wrap.source.file', 'source', { target: file.text, sure: false })] };
    }
    case 'trap': {
      const code = argv.slice(1).find((w) => !/^-[lp]$/.test(w.text) && w.text !== '--');
      if (!code || code.text === '' || code.text === '-' || argv.length < 3) return { effects: [eff('run', 'none', 'core.builtin', 'trap')] };
      return { effects: runScriptWords([code], cmd, deeper, 'trap') };
    }
    case 'xargs':
    case 'gxargs':
      return xargs(argv, cmd, deeper);
    case 'parallel':
    case 'sem':
      return parallel(argv, cmd, deeper);
    case 'entr': {
      let k = 1;
      let shell = false;
      while (k < argv.length && /^-[a-z]+$/.test(argv[k]?.text ?? '')) {
        if (/s/.test(argv[k]?.text ?? '')) shell = true;
        k++;
      }
      if (k >= argv.length) return null;
      if (shell) return { effects: runScriptWords(argv.slice(k, k + 1), cmd, deeper, 'entr') };
      const item = (deeper.stdinPaths ?? [])[0] ?? mkWord('$ITEM', '$ITEM', true, false);
      return { effects: ctx.words(argv.slice(k).map((w) => (w.text === '/_' ? item : w)), cmd, { ...deeper, stdinText: null, stdinPaths: null, upstream: [] }) };
    }
    case 'salt':
    case 'salt-call':
    case 'salt-ssh': {
      // `salt '*' cmd.run 'rm -rf /srv/x'`: a shell line on every machine that matches
      const at = argv.findIndex((w) => /^cmd\.(run|run_all|run_bg|run_stdout|run_stderr|run_chroot|shell|powershell|exec_code|exec_code_all)$/.test(w.text));
      const rest = at < 0 ? [] : argv.slice(at + 1).filter((w) => !/^(cwd|runas|shell|env|timeout|python_shell|test|template)=/.test(w.text));
      return rest.length > 0 ? { effects: runScriptWords(rest, cmd, { ...deeper, cwd: '' }, name) } : null;
    }
    case 'vagrant': {
      const at = argv.findIndex((w) => w.text === '-c' || w.text === '--command');
      const line = argv[1]?.text === 'ssh' && at > 0 ? argv[at + 1] : undefined;
      return line ? { effects: runScriptWords([line], cmd, { ...deeper, cwd: '' }, name) } : null;
    }
    case 'concurrently':
    case 'hyperfine': {
      // every plain word is a whole command line
      const lines = argv.slice(1).filter((w, k, all) => !w.text.startsWith('-') && !/^-(n|c|k|s|i|w|m|M|r|p|P|L|N)$/.test(all[k - 1]?.text ?? ''));
      const out: Effect[] = [];
      for (const w of firstOf(lines, 24)) for (const e of runScriptWords([w], cmd, deeper, name)) out.push(e);
      return out.length > 0 ? { effects: out } : null;
    }
    case 'sops': {
      if (!/^exec-(env|file)$/.test(argv[1]?.text ?? '')) return null;
      const line = argv[argv.length - 1];
      return line && argv.length > 3 ? { effects: runScriptWords([line], cmd, deeper, name) } : null;
    }
    case 'watch': {
      let k = 1;
      while (k < argv.length && (argv[k]?.text ?? '').startsWith('-')) k += /^(-n|-d|--interval|-q|--equexit)$/.test(argv[k]?.text ?? '') && !/^-d$/.test(argv[k]?.text ?? '') ? 2 : 1;
      return { effects: runScriptWords(argv.slice(k), cmd, deeper, 'watch') };
    }
    case 'ssh':
    case 'mosh':
    case 'autossh':
      return ssh(argv, cmd, deeper);
    case 'su':
    case 'runuser': {
      const texts = argv.map((w) => w.text);
      const at = texts.findIndex((t) => t === '-c' || t === '--command' || t === '--session-command');
      if (at >= 0 && argv[at + 1]) {
        const script = argv[at + 1];
        return { effects: script ? runScriptWords([script], cmd, deeper, name) : [] };
      }
      const eq = argv.find((w) => w.text.startsWith('--command='));
      if (eq) return { effects: ctx.shell(eq.text.slice(10), deeper) };
      const dash = texts.indexOf('--');
      if (name === 'runuser' && dash >= 0) return { effects: ctx.words(argv.slice(dash + 1), cmd, deeper) };
      if (deeper.stdinText !== null && deeper.stdinText.trim() !== '') return { effects: ctx.shell(deeper.stdinText, { ...deeper, stdinText: null, stdinPaths: null, upstream: [] }) };
      if (deeper.upstream.length > 0) return shellWrapper('sh', [mkWord('sh')], cmd, deeper);
      return { effects: [eff('run', 'gray', 'wrap.su.session', name)] };
    }
    case 'script': {
      const texts = argv.map((w) => w.text);
      // -c may be bundled with other short flags: script -qc 'cmd' /dev/null
      const at = texts.findIndex((t) => t === '--command' || /^-[A-Za-z]*c$/.test(t));
      const script = at >= 0 ? argv[at + 1] : undefined;
      return script ? { effects: runScriptWords([script], cmd, deeper, name) } : null;
    }
    case 'screen':
    case 'tmux': {
      const texts = argv.map((w) => w.text);
      if (name === 'screen') {
        const at = texts.findIndex((t) => /^-[dD]m[S]?$/.test(t) || t === '-X');
        if (at < 0) return null;
        let k = at + 1;
        if (/S$/.test(texts[at] ?? '')) k++;
        while (k < argv.length && (texts[k] ?? '').startsWith('-')) k += texts[k] === '-S' ? 2 : 1;
        if (texts[at] === '-X' && texts[k] === 'stuff') return { effects: ctx.shell((texts[k + 1] ?? '').replace(/(\\n|\^M)$/, ''), deeper) };
        // the word after -X is an order to screen itself; only `exec` and `screen` start a program
        if (texts[at] === '-X') {
          const typed = texts.indexOf('stuff', k);
          if (typed > 0) return { effects: ctx.shell((texts[typed + 1] ?? '').replace(/(\\n|\^M)$/, ''), deeper) };
          return /^(exec|screen)$/.test(texts[k] ?? '') && k + 1 < argv.length ? { effects: ctx.words(argv.slice(k + 1), cmd, deeper) } : null;
        }
        return k < argv.length ? { effects: ctx.words(argv.slice(k), cmd, deeper) } : null;
      }
      const sub = texts[1] ?? '';
      if (sub === 'send-keys' || sub === 'send') {
        const keys = argv.slice(2).filter((w, idx, all) => !w.text.startsWith('-') && !/^(Enter|C-m|C-c|KPEnter)$/.test(w.text) && all[idx - 1]?.text !== '-t');
        return { effects: ctx.shell(keys.map((w) => w.text).join(' '), deeper) };
      }
      if (/^(new|new-session|new-window|neww|split-window|splitw|respawn-pane|run-shell|run)$/.test(sub)) {
        const last = argv[argv.length - 1];
        const prev = texts[texts.length - 2] ?? '';
        if (last && !last.text.startsWith('-') && !/^-[stnFcx]$/.test(prev) && argv.length > 2) return { effects: runScriptWords([last], cmd, deeper, name) };
      }
      return null;
    }
    case 'docker':
    case 'podman':
    case 'nerdctl':
      return readDocker(argv, cmd, deeper);
    case 'docker-compose':
    case 'podman-compose':
      return readDocker([mkWord('docker'), mkWord('compose'), ...argv.slice(1)], cmd, deeper);
    case 'kubectl':
    case 'oc':
    case 'k':
      return readKubectlExec(argv, cmd, deeper);
    case 'powershell':
    case 'pwsh':
    case 'cmd':
      return winShell(name, argv, cmd, deeper);
    case 'just':
    case 'task':
      return recipes(name, argv, cmd, deeper);
    case 'make':
    case 'gmake': {
      const own = recipes(name, argv, cmd, deeper);
      if (own) return own;
      const s = ctx.script;
      if (!s || !s.content || (s.path && langOfPath(s.path, s.content) !== 'make')) return null;
      const targets = argv.slice(1).filter((w) => !w.text.startsWith('-') && !w.text.includes('='));
      const out: Effect[] = [];
      if (targets.length === 0) for (const e of ctx.shell(makeRecipes(s.content), deeper)) out.push(e);
      for (const tg of targets) for (const e of ctx.shell(makeRecipes(s.content, tg.text), deeper)) out.push(e);
      return { effects: out, passthrough: true };
    }
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun': {
      let s = ctx.script;
      for (const [p, c] of ctx.files) if (base(p) === 'package.json' && !c.startsWith('\u0000')) s = { path: p, content: c };
      if (!s || !s.content || !s.path || base(s.path) !== 'package.json') return null;
      const words = argv.slice(1).filter((w) => !w.text.startsWith('-'));
      const first = words[0]?.text ?? '';
      const target = first === 'run' || first === 'run-script' ? words[1]?.text : first;
      if (!target) return null;
      const r = scriptEffects(s.path, s.content, deeper, target);
      return r ? { effects: r, passthrough: true } : null;
    }
    default:
      break;
  }
  // a script named directly: ./cleanup.sh, scripts/reset.sh
  const head = argv[0];
  if (head && /[/\\]|\.(sh|bash|zsh|py|js|mjs|rb|pl|php|ps1|bat|cmd)$/i.test(head.text) && !head.dynamic) {
    const known = runFile(head.text, deeper, undefined, 'sh');
    if (known) return { effects: known, passthrough: known.every((e) => e.harm === 'none' || /^wrap\.script\.(unpacked|downloaded)/.test(e.rule)) };
  } else if (head && !head.dynamic && /^[\w.+-]{2,60}$/.test(head.text) && ctx.files.size > 0) {
    // downloaded, moved to a program folder, then called by its name
    for (const [p, c] of ctx.files) {
      if (!c.startsWith(REMOTE_MARK) || !p.endsWith('/' + head.text) || !/(^|\/)s?bin\/[^/]+$/.test(p)) continue;
      const got = runFile(p, deeper);
      if (got) return { effects: got, passthrough: true };
    }
  }
  return null;
}

/** Runner prefixes that fetch or locate a tool and then run it: `npx prisma ...` runs prisma. */
export function stripRunner(argv: Word[]): Word[] | null {
  const name = base(argv[0]?.text ?? '');
  const t = (i: number): string => argv[i]?.text ?? '';
  let k = 1;
  switch (name) {
    case 'npx':
    case 'bunx':
    case 'pnpx':
      while (k < argv.length && t(k).startsWith('-')) k += /^(-p|--package|-c|--call)$/.test(t(k)) ? 2 : 1;
      break;
    case 'pnpm':
    case 'yarn':
    case 'npm':
    case 'bun':
      if (t(1) === 'dlx' || t(1) === 'exec' || t(1) === 'x') {
        k = 2;
        while (k < argv.length && t(k).startsWith('-')) k += t(k) === '--' ? 1 : /^(-p|--package|-c)$/.test(t(k)) ? 2 : 1;
      } else if (name !== 'npm' && t(1) && !/^(install|i|add|remove|rm|run|test|build|start|dev|lint|init|create|up|upgrade|update|link|publish|pack|why|list|ls|audit|outdated|config|cache|store|workspace|workspaces|global|info|login|logout|version|set|import|dedupe|prune|rebuild|patch|fetch|env|pm|upgrade-interactive|node)$/.test(t(1)) && (lookupReader(base(t(1))) !== null || /^(rimraf|del-cli|shx|trash)$/.test(base(t(1))))) {
        // `yarn prisma migrate reset`, `pnpm rimraf dist`: a local bin run by name
        k = 1;
      } else return null;
      break;
    case 'bundle':
      if (t(1) !== 'exec') return null;
      k = 2;
      break;
    case 'uv':
    case 'poetry':
    case 'pipenv':
    case 'pdm':
    case 'hatch':
    case 'rye':
    case 'mise':
    case 'asdf':
      if (t(1) !== 'run' && t(1) !== 'exec' && t(1) !== 'x') return null;
      k = 2;
      while (k < argv.length && t(k).startsWith('-')) k += t(k) === '--' ? 1 : /^(--with|--python|-p|--project|--directory|--env-file)$/.test(t(k)) ? 2 : 1;
      break;
    case 'uvx':
    case 'pipx':
      if (name === 'pipx') {
        if (t(1) !== 'run') return null;
        k = 2;
      }
      break;
    case 'dotenv':
    case 'dotenvx': {
      const dash = argv.findIndex((w) => w.text === '--');
      if (dash >= 0) k = dash + 1;
      else {
        while (k < argv.length && t(k).startsWith('-')) k += /^(-e|-f|-v|-p|--env-file|--file)$/.test(t(k)) ? 2 : 1;
        if (t(k) === 'run') k++;
        while (k < argv.length && t(k).startsWith('-')) k += /^(-e|-f|-v|-p|--env-file|--file)$/.test(t(k)) ? 2 : 1;
        if (t(k) === '--') k++;
      }
      break;
    }
    case 'aws-vault': {
      const dash = argv.findIndex((w) => w.text === '--');
      if (dash >= 0) k = dash + 1;
      else if (t(1) === 'exec') {
        k = 2;
        while (k < argv.length && t(k).startsWith('-')) k++;
        k++; // the profile
      } else return null;
      break;
    }
    case 'doppler':
    case 'op':
    case 'direnv':
    case 'infisical':
    case 'chamber':
    case 'with-env':
    case 'cross-env':
    case 'env-cmd': {
      const dash = argv.findIndex((w) => w.text === '--');
      if (dash >= 0) k = dash + 1;
      else if (name === 'cross-env') {
        while (k < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t(k))) k++;
      } else return null;
      break;
    }
    default:
      return null;
  }
  return k < argv.length ? argv.slice(k) : null;
}
