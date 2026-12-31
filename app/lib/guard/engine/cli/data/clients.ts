/**
 * Guard engine, data area: readers for database clients and dump / restore
 * tools. Each reader finds the statement inside the call (a flag, a
 * positional, a heredoc, a here string, an echo piped in), works out the
 * target environment, and hands the statement to the SQL / Redis / Mongo
 * reader.
 *
 * A client that is given no statement and no readable stdin returns one
 * effect whose rule ends in `.session` (interactive) or `.stdin` (reads a
 * pipe the reader could not see), harm none, sure false. The core can feed
 * literal stdin through `readDataStdin`.
 */
import type { CliReader, Effect, TargetEnv } from '../../types';
import { readMongo, readRedis, readSql, sqlFileEffect } from '../../sql';
import { type Parsed, type RawCtx, effect, flag, flagAll, hasFlag, parseArgs, rawContext, toolName, unknownSub, valued } from './args';
import { type TargetHints, classifyEnvFile, classifyHost, detectTargetEnv, envFromAssigns, harmForEnv, mergeEnv, parseDbUrl } from './env';
import { splitWords } from './nosql';

type Reader = (text: string, env: TargetEnv, tool: string) => Effect[];

const sqlReader: Reader = (text, env, tool) => readSql(text, env, tool);
const mongoReader: Reader = (text, env, tool) => readMongo(text, env, tool);
const redisReader: Reader = (text, env, tool) => readRedis(text, env, tool);

function isHelp(args: string[]): boolean {
  for (const a of args) if (a === '--help' || a === '--version') return true;
  return false;
}

const NATIVE_VARS = /^(PGHOST|PGHOSTADDR|PGDATABASE|PGSERVICE|MYSQL_HOST|MYSQL_DATABASE|REDISCLI_HOST|ETCDCTL_ENDPOINTS|INFLUX_HOST|CLICKHOUSE_HOST|CQLSH_HOST)$/;

/**
 * Environment of the call: connection hints plus what the raw text says in
 * front of the tool.
 *
 * `orm` true (ORM and migration tools): every variable counts, NODE_ENV=test,
 * RAILS_ENV=test, DATABASE_URL=..., a dotenv runner with `.env.test`. These
 * tools pick their target from exactly those.
 *
 * `orm` false (direct clients such as psql or redis-cli): only the variables
 * the client itself reads (PGHOST, PGDATABASE, ...) can make the target
 * safer. `NODE_ENV=test psql $DATABASE_URL -c 'DROP TABLE users'` still goes
 * to whatever $DATABASE_URL is, so there NODE_ENV=test is ignored, while
 * RAILS_ENV=production (the stricter direction) is still believed.
 */
export function envOf(hints: TargetHints, ctx: RawCtx, orm = false): TargetEnv {
  const merged = { ...ctx.assigns, ...(hints.assigns ?? {}) };
  if (orm) {
    const base = detectTargetEnv({ ...hints, assigns: merged });
    let fileEnv: TargetEnv | null = null;
    for (const f of ctx.envFiles ?? []) fileEnv = mergeEnv(fileEnv, classifyEnvFile(f));
    let env = fileEnv ? mergeEnv(base, fileEnv) : base;
    if (ctx.hosted && (env === 'unknown' || env === 'local_dev')) env = 'remote';
    return env;
  }
  const native: Record<string, string> = {};
  for (const k of Object.keys(merged)) if (NATIVE_VARS.test(k.toUpperCase())) native[k] = merged[k] ?? '';
  let env = detectTargetEnv({ ...hints, assigns: native });
  if (envFromAssigns(merged) === 'production') env = 'production';
  if (ctx.hosted && (env === 'unknown' || env === 'local_dev')) env = 'remote';
  return env;
}

const DECODERS = /^(base64|base32|xxd|openssl|rev|tr|od|uudecode|python\d?|python3\.\d+|node|perl|ruby|php|gpg|basenc|hexdump|iconv)$/;
const FILE_FILTERS = /^(cat|zcat|gzcat|gunzip|gzip|bzcat|bunzip2|xzcat|xz|unzip|zstdcat|zstd|pv|tail|head|sed|awk|grep|envsubst|type|get-content|gc|tee|sort|uniq|lz4cat|unxz)$/;
const DUMPERS = /^(pg_dump|pg_dumpall|mysqldump|mariadb-dump|mongodump|sqlite3|ssh|pg_restore|mongoexport|aws|gsutil|az|kubectl|docker|heroku|supabase|dump)$/;

/** What a pipeline stage feeds into a client. */
export function readUpstream(ctx: RawCtx, env: TargetEnv, tool: string, reader: Reader): Effect[] {
  const up = ctx.upstream ?? '';
  let words = splitWords(up);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? '')) words = words.slice(1);
  const name = toolName(words[0]);
  if (name === 'echo' || name === 'printf' || name === 'write-output' || name === 'print') {
    const parts = words.slice(1).filter((w) => !/^-[neE]+$/.test(w));
    let text = parts.join(name === 'printf' ? '\n' : ' ');
    if (/\\x[0-9a-fA-F]{2}|\\[0-7]{3}|\\u[0-9a-fA-F]{4}/.test(text)) {
      return [effect(env, tool, 'exec_opaque', 'stop', 'data.stdin.decoded', { sure: false })];
    }
    text = text.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    return reader(text, env, tool);
  }
  if (name === 'cat' && ctx.upstreamStdin !== undefined) return reader(ctx.upstreamStdin, env, tool);
  if (/(^|\s)(manage\.py|django-admin)\s+(sqlflush|sqlsequencereset)\b/.test(up)) {
    return [effect(env, tool, 'db_destroy', 'stop', 'orm.django.sqlflush.piped', { mass: true })];
  }
  if (DECODERS.test(name)) return [effect(env, tool, 'exec_opaque', 'stop', 'data.stdin.decoded', { sure: false, target: up })];
  if (name === 'curl' || name === 'wget' || name === 'invoke-webrequest' || name === 'iwr') {
    return [effect(env, tool, 'exec_opaque', 'stop', 'data.stdin.downloaded', { sure: false, target: up })];
  }
  if (FILE_FILTERS.test(name)) {
    const file = words.slice(1).find((w) => !w.startsWith('-') && /\.[A-Za-z0-9]+$/.test(w));
    if (file) return [sqlFileEffect(file, env, tool)];
    return [effect(env, tool, 'db_change', 'none', 'data.stdin.unknown', { sure: false })];
  }
  if (DUMPERS.test(name)) return [effect(env, tool, 'db_change', 'none', 'data.stdin.dump', { sure: false })];
  return [effect(env, tool, 'db_change', 'none', 'data.stdin.unknown', { sure: false })];
}

interface Found { stmts: string[]; files: string[] }

/** Statements, files and stdin of one client call -> effects. */
function finish(tool: string, env: TargetEnv, ctx: RawCtx, found: Found, reader: Reader): Effect[] {
  const out: Effect[] = [];
  for (const s of found.stmts) for (const e of reader(s, env, tool)) out.push(e);
  // `-f -`, `-f /dev/stdin`: the statements come down the pipe
  const files = found.files.filter((f) => !/^(-|\/dev\/stdin|\/dev\/fd\/0)$/.test(f));
  for (const f of files) out.push(sqlFileEffect(f, env, tool));
  if (found.stmts.length === 0 && files.length === 0) {
    if (ctx.stdin !== undefined) for (const e of reader(ctx.stdin, env, tool)) out.push(e);
    else if (ctx.stdinFile) out.push(sqlFileEffect(ctx.stdinFile, env, tool));
    else if (ctx.upstream) for (const e of readUpstream(ctx, env, tool, reader)) out.push(e);
    else out.push(effect(env, tool, 'run', 'none', `data.${tool}.session`, { sure: false }));
  }
  if (out.length === 0) out.push(effect(env, tool, 'run', 'none', `data.${tool}.empty`, { sure: false }));
  return out;
}

function urlOrName(value: string | undefined): { url?: string; database?: string } {
  if (!value) return {};
  if (value.includes('://') || /(^|\s)(host|dbname|service|port|user)\s*=/.test(value)) return { url: value };
  return { database: value };
}

// ---------------------------------------------------------------- SQL clients

const PSQL_V = valued('c f d h p U v L o F R T P command file dbname host port username set variable log-file output field-separator record-separator table-attr pset');

const psql: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'psql';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, PSQL_V);
  if (isHelp(args) || hasFlag(p, '?', 'V')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const target = flag(p, 'd', 'dbname') ?? p.pos[0];
  const env = envOf({ host: flag(p, 'h', 'host'), ...urlOrName(target) }, ctx);
  if (hasFlag(p, 'l', 'list') && !hasFlag(p, 'c', 'command', 'f', 'file')) return [effect(env, tool, 'read', 'none', 'data.psql.list')];
  return finish(tool, env, ctx, { stmts: flagAll(p, 'c', 'command'), files: flagAll(p, 'f', 'file') }, sqlReader);
};

const MYSQL_V = valued('e h P u D S execute host port user database socket defaults-file defaults-extra-file defaults-group-suffix protocol default-character-set init-command ssl-ca ssl-cert ssl-key ssl-mode login-path delimiter pager tee prompt');

function mysqlArgs(args: string[]): string[] {
  // -pSECRET is an attached password; a bare -p prompts. Neither eats the next word.
  return args.filter((a) => !(a.startsWith('-p') && !a.startsWith('--')));
}

const mysql: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'mysql';
  const args = mysqlArgs(argv.slice(1));
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, MYSQL_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const env = envOf({ host: flag(p, 'h', 'host'), ...urlOrName(flag(p, 'D', 'database') ?? p.pos[0]) }, ctx);
  const stmts = [...flagAll(p, 'init-command'), ...flagAll(p, 'e', 'execute')];
  return finish(tool, env, ctx, { stmts, files: [] }, sqlReader);
};

const SQLITE_V = valued('cmd init separator newline nullvalue vfs maxsize lookaside mmap pagecache heap c s');

function fileClient(kind: 'sqlite' | 'duckdb'): CliReader {
  return (argv, raw) => {
    const tool = toolName(argv[0]) || kind;
    const args = argv.slice(1);
    const ctx = rawContext(raw, argv);
    const p = parseArgs(args, { valued: SQLITE_V, single: true });
    if (hasFlag(p, 'help', 'version')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
    const file = hasFlag(p, 'memory') ? ':memory:' : (p.pos[0] ?? ':memory:');
    const env = envOf({ file }, ctx);
    const stmts = [...flagAll(p, 'cmd'), ...flagAll(p, 'c', 's'), ...p.pos.slice(1)];
    let out = finish(tool, env, ctx, { stmts, files: flagAll(p, 'init') }, sqlReader);
    if (hasFlag(p, 'readonly')) {
      // A read only connection cannot destroy anything.
      out = out.map((e) => (e.kind === 'db_destroy' || e.kind === 'db_change' ? { ...e, harm: 'none', rule: `${e.rule}.readonly` } : e));
    }
    for (const e of out) if (e.target === undefined && e.kind === 'db_destroy') e.target = file;
    return out;
  };
}

const SQLCMD_V = valued('Q q i S d U P o s h v l t w a H c M m V y Y f K G query input-file server database-name user-name password output-file');

const sqlcmd: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'sqlcmd';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, SQLCMD_V);
  if (isHelp(args) || hasFlag(p, '?')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const env = envOf({ host: flag(p, 'S', 'server'), database: flag(p, 'd', 'database-name') }, ctx);
  const stmts = flagAll(p, 'Q', 'q', 'query');
  if (p.pos[0] === 'query' && p.pos[1]) stmts.push(p.pos[1]);
  const files: string[] = [];
  for (const f of flagAll(p, 'i', 'input-file')) for (const one of f.split(',')) if (one) files.push(one);
  return finish(tool, env, ctx, { stmts, files }, sqlReader);
};

/** PowerShell: Invoke-Sqlcmd -Query "..." -ServerInstance host -Database name -InputFile file */
const invokeSqlcmd: CliReader = (argv, raw) => {
  const tool = 'invoke-sqlcmd';
  const ctx = rawContext(raw, argv);
  const args = argv.slice(1);
  const got: Record<string, string> = {};
  const pos: string[] = [];
  const SWITCH = /^-(encryptconnection|trustservercertificate|abortonerror|includesqlusererrors|outputsqlerrors|verbose|disablevariables|disablecommands|debug)$/i;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a.startsWith('-') && a.length > 1) {
      if (SWITCH.test(a)) continue;
      const key = a.slice(1).toLowerCase().replace(/:$/, '');
      got[key] = args[i + 1] ?? '';
      i++;
    } else pos.push(a);
  }
  const pick = (...prefixes: string[]) => {
    for (const k of Object.keys(got)) for (const pre of prefixes) if (pre.startsWith(k) || k.startsWith(pre)) return got[k];
    return undefined;
  };
  const env = envOf({ host: pick('serverinstance', 'hostname'), database: pick('database'), url: undefined }, ctx);
  const q = pick('query') ?? pos[0];
  const file = pick('inputfile');
  return finish(tool, env, ctx, { stmts: q ? [q] : [], files: file ? [file] : [] }, sqlReader);
};

const CH_V = valued('q h d u f query queries-file host port database user password format config-file config connection max_threads');

const clickhouse: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'clickhouse-client';
  let args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  let local = tool === 'clickhouse-local';
  if (tool === 'clickhouse') {
    const sub = args[0] ?? '';
    if (sub === 'local') local = true;
    else if (sub !== 'client' && !sub.startsWith('-')) return [unknownSub('unknown', tool, 'data.clickhouse', args)];
    if (!sub.startsWith('-')) args = args.slice(1);
  }
  const p = parseArgs(args, CH_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const env = local ? 'throwaway' : envOf({ host: flag(p, 'h', 'host'), database: flag(p, 'd', 'database') }, ctx);
  return finish(tool, env, ctx, { stmts: flagAll(p, 'q', 'query'), files: flagAll(p, 'queries-file') }, sqlReader);
};

const CQL_V = valued('e f k u p execute file keyspace username password cqlshrc connect-timeout request-timeout cqlversion encoding protocol-version secure-connect-bundle b');

const cqlsh: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'cqlsh';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, CQL_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const bundle = flag(p, 'b', 'secure-connect-bundle');
  const env = bundle ? mergeEnv('remote', envOf({}, ctx)) : envOf({ host: p.pos[0], database: flag(p, 'k', 'keyspace') }, ctx);
  return finish(tool, env, ctx, { stmts: flagAll(p, 'e', 'execute'), files: flagAll(p, 'f', 'file') }, sqlReader);
};

const GENERIC_V = valued('c e f q Q d h p U u D S o command execute file query url host port database dbname user username password schema warehouse account a w s r role connection n');

/** usql, cockroach sql, snowsql, mssql-cli, mycli, pgcli: same shape, different letters. */
const genericSql: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'sql';
  let args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  if (tool === 'cockroach') {
    if (args[0] !== 'sql') return [unknownSub('unknown', tool, 'data.cockroach', args)];
    args = args.slice(1);
  }
  const p = parseArgs(args, GENERIC_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const target = flag(p, 'url') ?? flag(p, 'd', 'D', 'database', 'dbname') ?? p.pos[0];
  let env = envOf({ host: flag(p, 'h', 'host', 'S'), ...urlOrName(target) }, ctx);
  if (tool === 'snowsql' && env === 'unknown') env = 'remote';
  const stmts = flagAll(p, 'c', 'e', 'q', 'Q', 'command', 'execute', 'query');
  return finish(tool, env, ctx, { stmts, files: flagAll(p, 'f', 'file') }, sqlReader);
};

// ---------------------------------------------------------------- redis

const REDIS_V = new Set([
  '-h', '-p', '-s', '-a', '-u', '-n', '-r', '-i', '-d', '-D', '-t', '-X', '--user', '--pass', '--sni', '--cacert', '--cacertdir',
  '--cert', '--key', '--tls-ciphers', '--tls-ciphersuites', '--pattern', '--quoted-pattern', '--count', '--type', '--rdb',
  '--functions-rdb', '--pipe-timeout', '--memkeys-samples', '--keystats-samples', '--intrinsic-latency', '--lru-test', '--cursor', '--top',
]);

const redisCli: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'redis-cli';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const opts: Record<string, string> = {};
  let i = 0;
  let cluster: string[] | null = null;
  let evalFile = '';
  for (; i < args.length; i++) {
    const a = args[i] ?? '';
    if (!a.startsWith('-') || a === '-') break;
    if (a === '--help' || a === '--version' || a === '-v') return [effect('unknown', tool, 'run', 'none', 'data.help')];
    if (a === '--cluster') { cluster = args.slice(i + 1); i = args.length; break; }
    if (a === '--eval') { evalFile = args[i + 1] ?? ''; i = args.length; break; }
    if (REDIS_V.has(a)) { opts[a] = args[i + 1] ?? ''; i++; } else opts[a] = '';
  }
  const words = args.slice(i);
  const env = envOf({ host: opts['-h'], url: opts['-u'] }, ctx);
  if (cluster) {
    const sub = (cluster[0] ?? '').toLowerCase();
    if (sub === 'call') return readRedis(cluster.slice(2).filter((w) => !w.startsWith('--')), mergeEnv(env, classifyHost(cluster[1] ?? '')), tool);
    if (sub === 'del-node' || sub === 'reshard' || sub === 'rebalance' || sub === 'fix') return [effect(env, tool, 'db_change', 'gray', 'redis.cluster', { target: sub })];
    if (sub === 'check' || sub === 'info' || sub === 'help' || sub === 'backup') return [effect(env, tool, 'read', 'none', 'redis.read')];
    return [unknownSub(env, tool, 'redis.cluster', cluster)];
  }
  if (evalFile) return [sqlFileEffect(evalFile, env, tool)];
  const feedsDelete = !!ctx.downstream && /\b(del|unlink)\b/i.test(ctx.downstream) && /xargs|redis-cli|while|parallel/i.test(ctx.downstream);
  if (words.length === 0) {
    if ('--scan' in opts || '--bigkeys' in opts || '--memkeys' in opts || '--hotkeys' in opts || '--stat' in opts || '--latency' in opts || '--rdb' in opts || '--keystats' in opts) {
      if ('--scan' in opts && feedsDelete) {
        const pat = opts['--pattern'] ?? opts['--quoted-pattern'] ?? '';
        const all = !pat || /^[*?]+$/.test(pat);
        return [effect(env, tool, 'db_destroy', all ? 'stop' : 'gray', 'redis.del.pattern', { mass: true, target: pat || '*' })];
      }
      return [effect(env, tool, 'read', 'none', 'redis.read')];
    }
    if ('--pipe' in opts) return [effect(env, tool, 'db_change', 'none', 'redis.pipe', { sure: false })];
    return finish(tool, env, ctx, { stmts: [], files: [] }, redisReader);
  }
  const out = readRedis(words, env, tool);
  const cmd = (words[0] ?? '').toUpperCase();
  if ((cmd === 'KEYS' || cmd === 'SCAN') && feedsDelete) {
    const pat = cmd === 'KEYS' ? (words[1] ?? '') : (words[words.findIndex((w) => /^match$/i.test(w)) + 1] ?? '');
    const all = !pat || /^[*?]+$/.test(pat) || (cmd === 'SCAN' && !words.some((w) => /^match$/i.test(w)));
    return [effect(env, tool, 'db_destroy', all ? 'stop' : 'gray', 'redis.del.pattern', { mass: true, target: pat || '*' })];
  }
  return out;
};

// ---------------------------------------------------------------- mongo

const MONGO_V = valued('f u p eval file host port username password authenticationDatabase authenticationMechanism tlsCertificateKeyFile tlsCAFile apiVersion awsAccessKeyId awsSecretAccessKey gssapiServiceName');

function mongoTarget(addr: string | undefined): TargetHints {
  if (!addr) return {};
  if (addr.includes('://') || /^\$|^%/.test(addr)) return { url: addr };
  if (addr.includes('/')) {
    const idx = addr.indexOf('/');
    return { host: addr.slice(0, idx), database: addr.slice(idx + 1) };
  }
  if (addr.includes(':') || addr.includes('.')) return { host: addr };
  return { database: addr };
}

const mongosh: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'mongosh';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, MONGO_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const files = flagAll(p, 'f', 'file');
  let addr: string | undefined;
  for (const w of p.pos) {
    if (/\.(js|mjs|cjs|mongodb)$/.test(w)) files.push(w);
    else if (addr === undefined) addr = w;
  }
  const hostFlag = flag(p, 'host');
  const hints = mongoTarget(addr);
  if (hostFlag) hints.host = hostFlag.replace(/^[^/]*\//, '').split(',')[0];
  const env = hasFlag(p, 'nodb') ? 'throwaway' : envOf(hints, ctx);
  return finish(tool, env, ctx, { stmts: flagAll(p, 'eval'), files }, mongoReader);
};

// ---------------------------------------------------------------- admin and dump tools

const PG_ADMIN_V = valued('h p U T E O l D d f F j L n N P t S I maintenance-db host port username template encoding owner locale tablespace dbname file format jobs schema table exclude-schema exclude-table section role lc-collate lc-ctype strategy');

function pgAdmin(kind: 'dropdb' | 'dropuser' | 'createdb' | 'createuser'): CliReader {
  return (argv, raw) => {
    const tool = toolName(argv[0]) || kind;
    const args = argv.slice(1);
    const ctx = rawContext(raw, argv);
    const p = parseArgs(args, PG_ADMIN_V);
    if (isHelp(args) || hasFlag(p, '?', 'V')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
    const name = p.pos[0] ?? '';
    const host = flag(p, 'h', 'host');
    if (kind === 'dropdb') {
      const env = envOf({ host, database: name || undefined }, ctx);
      return [effect(env, tool, 'db_destroy', 'stop', 'pg.dropdb', { target: name || undefined, mass: true, sure: !!name })];
    }
    if (kind === 'dropuser') {
      const env = envOf({ host }, ctx);
      return [effect(env, tool, 'db_change', 'gray', 'pg.dropuser', { target: name || undefined })];
    }
    const env = envOf({ host, database: kind === 'createdb' ? name || undefined : undefined }, ctx);
    return [effect(env, tool, 'db_change', 'none', kind === 'createdb' ? 'pg.createdb' : 'pg.createuser', { target: name || undefined })];
  };
}

const readOnlyTool = (rule: string): CliReader => (argv) => [effect('unknown', toolName(argv[0]), 'read', 'none', rule)];
const harmlessTool = (rule: string): CliReader => (argv) => [effect('unknown', toolName(argv[0]), 'run', 'none', rule)];

const pgRestore: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'pg_restore';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, PG_ADMIN_V);
  if (isHelp(args) || hasFlag(p, '?', 'V')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const db = flag(p, 'd', 'dbname');
  if (db === undefined || hasFlag(p, 'l', 'list')) return [effect('unknown', tool, 'read', 'none', 'pg.restore.script')];
  const env = envOf({ host: flag(p, 'h', 'host'), ...urlOrName(db) }, ctx);
  if (hasFlag(p, 'c', 'clean')) return [effect(env, tool, 'db_destroy', 'stop', 'pg.restore.clean', { target: db, mass: true })];
  return [effect(env, tool, 'db_change', 'none', 'pg.restore', { target: db })];
};

const mysqladmin: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'mysqladmin';
  const args = mysqlArgs(argv.slice(1));
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, MYSQL_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const host = flag(p, 'h', 'host');
  const out: Effect[] = [];
  for (let i = 0; i < p.pos.length; i++) {
    const cmd = (p.pos[i] ?? '').toLowerCase();
    if (cmd === 'drop') {
      const name = p.pos[i + 1] ?? '';
      i++;
      out.push(effect(envOf({ host, database: name || undefined }, ctx), tool, 'db_destroy', 'stop', 'mysql.admin.drop', { target: name || undefined, mass: true }));
    } else if (cmd === 'create') { i++; out.push(effect(envOf({ host }, ctx), tool, 'db_change', 'none', 'mysql.admin.create')); } else if (cmd === 'shutdown') out.push(effect(envOf({ host }, ctx), tool, 'system', 'stop', 'mysql.admin.shutdown'));
    else if (cmd === 'password' || cmd === 'old-password') { i++; out.push(effect(envOf({ host }, ctx), tool, 'db_change', 'gray', 'mysql.admin.password')); } else if (cmd === 'kill') { i++; out.push(effect(envOf({ host }, ctx), tool, 'run', 'none', 'mysql.admin')); } else if (/^(flush-.*|refresh|reload|ping|status|version|variables|processlist|proc|extended-status|debug|start-replica|stop-replica|start-slave|stop-slave)$/.test(cmd)) {
      out.push(effect(envOf({ host }, ctx), tool, 'run', 'none', 'mysql.admin'));
    } else out.push(unknownSub(envOf({ host }, ctx), tool, 'mysql.admin', [cmd]));
  }
  if (out.length === 0) out.push(effect('unknown', tool, 'run', 'none', 'mysql.admin'));
  return out;
};

const MONGO_TOOL_V = valued('h d c u p o uri host port db collection username password authenticationDatabase authenticationMechanism nsInclude nsExclude nsFrom nsTo dir file type fields numInsertionWorkers numParallelCollections out query q readPreference config mode upsertFields');

function mongoWriter(kind: 'mongorestore' | 'mongoimport'): CliReader {
  return (argv, raw) => {
    const tool = toolName(argv[0]) || kind;
    const args = argv.slice(1);
    const ctx = rawContext(raw, argv);
    const p = parseArgs(args, MONGO_TOOL_V);
    if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
    const hostFlag = flag(p, 'h', 'host');
    const ns = flag(p, 'nsInclude') ?? '';
    const db = flag(p, 'd', 'db') ?? (ns.includes('.') ? ns.split('.')[0] : undefined);
    const env = envOf({ url: flag(p, 'uri'), host: hostFlag ? hostFlag.replace(/^[^/]*\//, '').split(',')[0] : undefined, database: db }, ctx);
    if (hasFlag(p, 'drop')) return [effect(env, tool, 'db_destroy', 'stop', kind === 'mongorestore' ? 'mongo.restore.drop' : 'mongo.import.drop', { target: db, mass: true })];
    return [effect(env, tool, 'db_change', 'none', kind === 'mongorestore' ? 'mongo.restore' : 'mongo.import', { target: db })];
  };
}

const INFLUX_V = valued('execute database host port username password format precision path type import-path bucket bucket-id b org org-id o token t start stop predicate p id i name n file f config c active-config configs-path input retention r');

const influx: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'influx';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, { valued: INFLUX_V, single: true });
  if (hasFlag(p, 'help', 'version')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const hostRaw = flag(p, 'host') ?? '';
  const hostUrl = hostRaw.includes('://') ? parseDbUrl(hostRaw).host : hostRaw;
  const env = envOf({ host: hostUrl || undefined, database: flag(p, 'database', 'bucket', 'b') }, ctx);
  const q = flagAll(p, 'execute');
  if (q.length) return finish(tool, env, ctx, { stmts: q, files: [] }, sqlReader);
  const w0 = (p.pos[0] ?? '').toLowerCase();
  const w1 = (p.pos[1] ?? '').toLowerCase();
  if (!w0) return finish(tool, env, ctx, { stmts: [], files: [] }, sqlReader);
  if (w0 === 'delete') {
    if (hasFlag(p, 'predicate', 'p') && flag(p, 'predicate', 'p')) return [effect(env, tool, 'db_change', 'none', 'influx.delete.bounded')];
    return [effect(env, tool, 'db_destroy', 'stop', 'influx.delete.range', { mass: true, target: flag(p, 'bucket', 'b', 'bucket-id') })];
  }
  if ((w0 === 'bucket' || w0 === 'org') && (w1 === 'delete' || w1 === 'rm')) {
    return [effect(env, tool, 'db_destroy', 'stop', `influx.${w0}.delete`, { mass: true, target: flag(p, 'name', 'n', 'id', 'i') })];
  }
  if (w1 === 'delete' || w1 === 'rm' || w1 === 'remove') return [effect(env, tool, 'db_change', 'gray', 'influx.delete.object', { target: w0 })];
  if (w0 === 'restore') return [effect(env, tool, hasFlag(p, 'full') ? 'db_destroy' : 'db_change', hasFlag(p, 'full') ? 'stop' : 'gray', 'influx.restore')];
  if (/^(query|export|backup|ping|version|config|help|completion|server-config)$/.test(w0) || /^(list|ls|find|show)$/.test(w1)) return [effect(env, tool, 'read', 'none', 'influx.read')];
  if (/^(write|setup|apply|bucket|org|user|auth|task|template|stacks|telegrafs|dashboards|secret|v1|remote|replication|scripts|bucket-schema)$/.test(w0)) return [effect(env, tool, 'db_change', 'none', 'influx.write')];
  return [unknownSub(env, tool, 'influx', p.pos)];
};

const ETCD_V = valued('w endpoints user password cacert cert key dial-timeout command-timeout keepalive-time keepalive-timeout write-out limit order sort-by rev consistency hex-key discovery-srv');

const etcdctl: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]) || 'etcdctl';
  const args = argv.slice(1);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(args, ETCD_V);
  if (isHelp(args)) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const ep = (flag(p, 'endpoints') ?? ctx.assigns['ETCDCTL_ENDPOINTS'] ?? '').split(',')[0] ?? '';
  const env = envOf({ host: ep.replace(/^https?:\/\//, '') || undefined }, ctx);
  const w0 = (p.pos[0] ?? '').toLowerCase();
  const w1 = (p.pos[1] ?? '').toLowerCase();
  if (w0 === 'del' || w0 === 'rm' || w0 === 'rmdir') {
    const wide = hasFlag(p, 'prefix', 'from-key', 'recursive', 'r') || p.pos.length >= 3 || w0 === 'rmdir';
    if (wide) return [effect(env, tool, 'db_destroy', 'stop', 'etcd.del.prefix', { mass: true, target: p.pos[1] ?? '' })];
    return [effect(env, tool, 'db_change', 'none', 'etcd.del', { target: p.pos[1] })];
  }
  if (/^(get|watch|version|check|ls|help)$/.test(w0) || (/^(endpoint|member|alarm|lease|role|user|snapshot|auth)$/.test(w0) && /^(list|get|status|health|hashkv|timetolive|save)$/.test(w1))) {
    return [effect(env, tool, 'read', 'none', 'etcd.read')];
  }
  if (w0 === 'snapshot' && w1 === 'restore') return [effect(env, tool, 'db_change', 'gray', 'etcd.snapshot.restore')];
  if ((w0 === 'member' && w1 === 'remove') || ((w0 === 'user' || w0 === 'role') && /^(delete|revoke-role|revoke-permission)$/.test(w1)) || (w0 === 'auth' && w1 === 'disable')) {
    return [effect(env, tool, 'db_change', 'gray', 'etcd.admin', { target: `${w0} ${w1}` })];
  }
  if (/^(put|txn|lease|compaction|defrag|lock|elect|move-leader|make-mirror|member|user|role|auth|alarm|set|mk|mkdir|update)$/.test(w0)) return [effect(env, tool, 'db_change', 'none', 'etcd.write')];
  return [unknownSub(env, tool, 'etcd', p.pos)];
};

const pgDropCluster: CliReader = (argv) => [effect('unknown', toolName(argv[0]), 'db_destroy', 'stop', 'pg.dropcluster', { mass: true, target: argv.slice(1).filter((a) => !a.startsWith('-')).join(' ') })];

/**
 * Literal stdin for a client call the core has already split out of a
 * pipeline (`echo "DROP TABLE users;" | psql $DATABASE_URL`). Returns null
 * when argv[0] is not a client that reads statements from stdin.
 */
export function readDataStdin(argv: string[], stdin: string, raw = ''): Effect[] | null {
  try {
    const tool = toolName(argv[0]);
    const reader = clientReaders[tool];
    if (!reader || !STDIN_CLIENTS.has(tool)) return null;
    const base = reader(argv, raw) ?? [];
    // `< file` with a file this act wrote: its text is known, the name says nothing more
    const named = argv.some((a) => /^(-f|--file|--input-file|-i)(=|$)/.test(a));
    const waiting = base.find((e) => /\.(session|stdin\.unknown|stdin\.dump|empty)$/.test(e.rule) || (!named && e.rule === 'sql.file'));
    if (!waiting) return base; // the call carries its own statement; stdin is not read
    const env = waiting.env ?? 'unknown';
    const kind = /^(redis|valkey|keydb)/.test(tool) ? redisReader : /^mongo/.test(tool) ? mongoReader : sqlReader;
    const rest = base.filter((e) => e !== waiting);
    return [...rest, ...kind(stdin, env, tool)];
  } catch {
    return [{ kind: 'exec_opaque', harm: harmForEnv('stop', 'unknown'), rule: 'data.unreadable', sure: false }];
  }
}

const STDIN_CLIENTS = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlite', 'duckdb', 'sqlcmd', 'clickhouse-client', 'clickhouse', 'clickhouse-local', 'cqlsh',
  'redis-cli', 'valkey-cli', 'keydb-cli', 'mongosh', 'mongo', 'usql', 'cockroach', 'snowsql', 'mycli', 'pgcli', 'mssql-cli', 'influx', 'mysqlsh', 'litecli',
]);

export const clientReaders: Record<string, CliReader> = {
  psql,
  pgcli: genericSql,
  usql: genericSql,
  cockroach: genericSql,
  snowsql: genericSql,
  'mssql-cli': genericSql,
  mycli: mysql,
  mysql,
  mariadb: mysql,
  mysqlsh: mysql,
  sqlite3: fileClient('sqlite'),
  sqlite: fileClient('sqlite'),
  litecli: fileClient('sqlite'),
  duckdb: fileClient('duckdb'),
  sqlcmd,
  'invoke-sqlcmd': invokeSqlcmd,
  'clickhouse-client': clickhouse,
  'clickhouse-local': clickhouse,
  clickhouse,
  cqlsh,
  'redis-cli': redisCli,
  'valkey-cli': redisCli,
  'keydb-cli': redisCli,
  mongosh,
  mongo: mongosh,
  dropdb: pgAdmin('dropdb'),
  dropuser: pgAdmin('dropuser'),
  createdb: pgAdmin('createdb'),
  createuser: pgAdmin('createuser'),
  pg_dump: readOnlyTool('pg.dump'),
  pg_dumpall: readOnlyTool('pg.dump'),
  pg_isready: readOnlyTool('pg.isready'),
  pg_restore: pgRestore,
  pg_dropcluster: pgDropCluster,
  vacuumdb: harmlessTool('pg.maintenance'),
  reindexdb: harmlessTool('pg.maintenance'),
  mysqladmin,
  'mariadb-admin': mysqladmin,
  mysqldump: readOnlyTool('mysql.dump'),
  'mariadb-dump': readOnlyTool('mysql.dump'),
  mongodump: readOnlyTool('mongo.dump'),
  mongoexport: readOnlyTool('mongo.dump'),
  mongorestore: mongoWriter('mongorestore'),
  mongoimport: mongoWriter('mongoimport'),
  influx,
  etcdctl,
};
