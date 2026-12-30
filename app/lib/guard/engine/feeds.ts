/**
 * Text that reaches a program some other way than on its command line: a
 * console fed from a pipe, a request body, a socket, a database object in
 * PowerShell. Each helper only finds the text and says who reads it. Pure,
 * bounded, never throws.
 */

import type { EngineCtx } from './fs';
import type { ShCommand } from './parse';
import type { Word } from './types';

const SQL_LOSS = /^\s*(?:--[^\n]*\n\s*)*(drop\s+(table|database|schema|view|user|role|measurement|series|bucket|collection|index|keyspace)\b|truncate\s+(table\s+)?[\w."`[]|delete\s+from\s+[\w."`[]|alter\s+table\s+[\w."`[\]]+\s+drop\b|update\s+[\w."`[\]]+\s+set\b)/i;

/** True when the text opens with a statement that takes data away or rewrites it. */
export function isLossSql(text: string): boolean {
  return SQL_LOSS.test(text.slice(0, 2000));
}

/** The console of a framework, given its program on standard input, as the one line form of the same thing. */
export function consoleCall(argv: string[], text: string): string[] | null {
  const words = argv.slice(1).filter((w) => !w.startsWith('-'));
  const w0 = words[0] ?? '';
  const tool = argv[0] ?? '';
  if (tool === 'rails' && /^(c|console)$/.test(w0)) return ['rails', 'runner', text];
  if (tool === 'artisan' && w0 === 'tinker') return ['artisan', 'tinker', `--execute=${text}`];
  if (/^(manage\.py|django-admin|django|manage)$/.test(tool) && /^shell(_plus)?$/.test(w0) && !argv.includes('-c')) return [tool, 'shell', '-c', text];
  if (tool === 'flask' && w0 === 'shell') return ['manage.py', 'shell', '-c', text];
  if (tool === 'iex') return ['mix', 'run', '-e', text];
  // a console on the hosted app: `heroku run console`, `fly ssh console -C "rails console"`
  if (/^(heroku|flyctl|fly|scalingo|dokku|render|railway)$/.test(tool)) {
    const line = words.join(' ');
    if (/\b(rails\s+)?(c|console)\b/.test(line) && !/ssh console$/.test(line)) return ['rails', 'runner', text];
    if (/\bmanage\.py\s+shell(_plus)?\b/.test(line)) return ['manage.py', 'shell', '-c', text];
  }
  return null;
}

/** The statement a web request carries to a database that listens on http: the body, `?query=`, or a field of the JSON. */
export function sqlInRequest(url: string, sent: string[]): string | null {
  const found: string[] = [];
  const open = (t: string): string => {
    try {
      return decodeURIComponent(t.replace(/\+/g, ' '));
    } catch {
      return t;
    }
  };
  for (const m of url.slice(0, 4000).matchAll(/[?&](?:q|query|sql|statement|stmt)=([^&#]{4,2000})/gi)) found.push(open(m[1] ?? ''));
  for (const s of sent.slice(0, 8)) {
    const body = s.slice(0, 8000);
    found.push(body);
    const form = /^(?:q|query|sql|statement|stmt)=([^&]{4,4000})/i.exec(body);
    if (form) found.push(open(form[1] ?? ''));
    for (const m of body.matchAll(/"(?:q|query|sql|statement|stmt|sql_query)"\s{0,4}:\s{0,4}"((?:[^"\\]|\\.){4,4000})"/gi)) found.push((m[1] ?? '').replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'));
  }
  // `?q=drop+table+in+postgres` is a search: a drop names one thing and ends there
  return found.find((t) => isLossSql(t) && (!/^\s*drop\b/i.test(t) || /^\s*drop\s+(?:materialized\s+)?\w+\s+(?:if\s+exists\s+)?[\w."`[\]-]+\s*(?:;|,|$|on\b|cascade\b|restrict\b|sync\b)/i.test(t))) ?? null;
}

/** Orders sent down a bare socket (`printf 'FLUSHALL\r\n' | nc host 6379`): the client that speaks the same language, and the words for it. */
export function socketOrder(text: string): string[] | null {
  const line = text.replace(/\\r|\\n|\r/g, '\n').split('\n').map((l) => l.trim()).find((l) => /^(flushall|flushdb|shutdown|config\s+set|debug\s+segfault)\b/i.test(l));
  return line === undefined ? null : ['redis-cli', ...line.split(/\s+/).slice(0, 8)];
}

const CALLS_DB = /\.\s{0,4}(ExecuteNonQuery|ExecuteNonQueryAsync|ExecuteReader|ExecuteScalar|ExecuteSqlRaw|ExecuteSqlCommand|ExecuteSqlInterpolated|Fill|Execute)\s{0,4}\(/i;

/** Statements a PowerShell source holds as text and hands to a database object. */
export function dbObjectSql(source: string): string[] {
  if (!CALLS_DB.test(source)) return [];
  const out: string[] = [];
  for (const m of source.slice(0, 40_000).matchAll(/"([^"\n]{6,2000})"|'([^'\n]{6,2000})'|@["']\r?\n([^@]{6,4000})\r?\n["']@/g)) {
    const t = m[1] ?? m[2] ?? m[3] ?? '';
    if (isLossSql(t) && out.length < 12) out.push(t);
  }
  return out;
}

/** `$db.Database.EnsureDeleted()`, `$server.Databases['Shop'].Drop()`: a whole database goes by a method call. */
export function dbObjectDrop(source: string): string | null {
  const m = /\.Database\.EnsureDeleted(?:Async)?\s{0,4}\(|\.(?:Databases|Tables|Schemas)\s{0,2}\[([^\]\n]{1,80})\]\s{0,2}\.Drop(?:IfExists)?\s{0,4}\(|\.KillDatabase\s{0,4}\(/i.exec(source);
  return m ? (m[1] ?? 'the database').replace(/["']/g, '') : null;
}

const PROGRAM_FILE: ReadonlyArray<[RegExp, RegExp]> = [
  [/^([gmn]?awk|sed|gsed|make|gmake|lftp|gnuplot|octave|bc|psql|sqlcmd|cqlsh|kcat)$/, /^(-f|--file|--makefile)$/],
  [/^(sftp|psftp)$/, /^-b$/], [/^(vim?|nvim|ex|gvim)$/, /^-[sSu]$/], [/^emacs$/, /^(--script|-l|--load)$/], [/^screen$/, /^-c$/],
  [/^(gdb|lldb)$/, /^(-x|--command|-s|--source)$/], [/^(lua|luajit|tclsh|Rscript|wish|expect|guile|racket|sbcl|swipl|groovy|scala|elixir|escript|julia|osascript|cscript|wscript|php|perl|ruby)$/, /^$/],
];
const PLAIN_SHELL = /^(ssh|telnet|nc|ncat|socat|sftp|ftp|lftp|smbclient|psftp|plink|mosh|psql|mysql|mariadb|sqlite3?|sqlcmd|redis-cli|valkey-cli|mongosh?|clickhouse-client|cqlsh|duckdb|influx|usql|(ba|z|da|k|fi)?sh|python\d*(\.\d+)?|node|ruby|perl|php|lua|Rscript|R)$/;
const RUNS_MODULE = /^(python|py|pypy)\d*(\.\d+)?$/;
/** Modules that come with the language and say by their name what they do. */
const OWN_MODULE = /^(pip|venv|virtualenv|http\.server|json\.tool|pytest|unittest|timeit|compileall|py_compile|black|ruff|flake8|mypy|isort|build|twine|pdb|cProfile|coverage|site|sysconfig|ensurepip|tarfile|zipfile|base64|calendar|pylint|uvicorn|gunicorn|flask|django|celery|jupyter|notebook|IPython|poetry|pipx|tox|nox|pre_commit|sphinx|mkdocs|streamlit|alembic|platform|ast|dis|tokenize|gzip|webbrowser|http|this|torch\.distributed\.\w+|accelerate\.\w+)(\.|$)/;

/**
 * A client, a shell or an interpreter that is about to follow text this act does
 * not show: a script file, a module, a file behind `<`, a pipe from a program.
 */
export function readsUnseen(name: string, argv: Word[], cmd: ShCommand, ctx: EngineCtx): boolean {
  const known = (path: string): boolean => {
    for (const [p, body] of ctx.files) if ((p === path || p.replace(/^\.\//, '') === path.replace(/^\.\//, '')) && !body.startsWith('\u0000')) return true;
    return ctx.script?.path === path;
  };
  const t = argv.map((w) => w.text);
  if (RUNS_MODULE.test(name)) {
    const at = t.indexOf('-m');
    if (at > 0 && t[at + 1] && !OWN_MODULE.test(t[at + 1] ?? '')) return true;
  }
  if (name === 'tmux' && /^(source|source-file)$/.test(t[1] ?? '')) return true;
  if (name === 'cargo' && /^[a-z][\w-]*$/.test(t[1] ?? '') && !/^(b|build|c|check|clean|d|doc|new|init|add|remove|rm|r|run|t|test|bench|update|search|publish|install|uninstall|clippy|fmt|fix|tree|metadata|vendor|generate-lockfile|fetch|login|logout|owner|package|yank|version|help|nextest|audit|deny|expand|watch|llvm-cov|tarpaulin|machete|outdated|upgrade|info|report|locate-project|pkgid|rustc|rustdoc|verify-project|config|sort|udeps|miri|flamegraph|criterion|binstall|make|xtask|leptos|tauri|component|wasi|hack|semver-checks|release|insta|mutants|fuzz|careful|geiger|bloat|about|cache|sweep|sqlx|loco|shuttle|lambda|zigbuild|ndk|apk|dist|edit)$/.test(t[1] ?? '')) return true;
  if (/^(msiexec|cscript|wscript)$/.test(name) && t.length > 1) return true;
  for (const [tools, option] of PROGRAM_FILE) {
    if (!tools.test(name)) continue;
    for (let k = 1; k < t.length; k++) {
      if (option.test(t[k - 1] ?? '') && k > 1 && !/^(-|\/dev\/stdin)$/.test(t[k] ?? '') && !known(t[k] ?? '')) return true;
    }
  }
  if (!PLAIN_SHELL.test(name) || ctx.stdinText !== null) return false;
  return cmd.redirects.some((r) => r.op === '<' && (r.fd ?? 0) === 0 && !/^\/dev\/null$/.test(r.target.text) && !known(r.target.text)) || (ctx.upstream.length > 0 && name === 'ssh' && t.filter((w) => !w.startsWith('-')).length === 2);
}
