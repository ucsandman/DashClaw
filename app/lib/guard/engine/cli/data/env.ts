/**
 * Guard engine, data area: which environment a database target is.
 *
 * Text only. The answer is one of the five TargetEnv words and it sets how a
 * destructive statement is labelled (see `harmForEnv`):
 *   throwaway  -> harmless   (name ends in _test, sqlite :memory:, a temp file)
 *   local_dev  -> gray       (localhost, a database or file named dev)
 *   unknown, remote, production -> stop
 *
 * Decisions that are not obvious from the labelling guide:
 *  - A client call with NO host and no telling database name is `unknown`,
 *    not local_dev. `redis-cli FLUSHALL` and `psql -c 'DROP TABLE users'`
 *    stop, because the default target is whatever the machine is wired to.
 *  - sqlite files: `test.db`, `app_test.sqlite3` and anything under a temp
 *    or test folder are throwaway. `dev.db`, `development.sqlite3` are
 *    local_dev (destructive SQL is gray). `prod.db` is production. Any other
 *    name (`app.db`, `data.sqlite`) is unknown.
 *  - When signals disagree: production beats throwaway beats remote beats
 *    local_dev beats unknown. A test database on a remote host is still a
 *    throwaway; a test database on a host called prod is not.
 *  - Port numbers carry no signal and are ignored.
 */
import type { Harm, TargetEnv } from '../../types';

export interface TargetHints {
  host?: string;
  port?: string | number;
  /** Database, keyspace or bucket name. */
  database?: string;
  /** Connection URL, JDBC URL or a libpq "host=... dbname=..." string. */
  url?: string;
  /** Database file path (sqlite, duckdb). */
  file?: string;
  /** Name of the variable that holds the target ("DATABASE_URL", "PROD_DB"). */
  varName?: string;
  /** Explicit environment name from a flag (`--env production`, `-e test`). */
  envName?: string;
  /** NAME=value pairs in front of the command, or exported before it. */
  assigns?: Record<string, string>;
}

type MaybeEnv = TargetEnv | null | undefined;

const RANK: Record<TargetEnv, number> = { unknown: 0, local_dev: 1, remote: 2, throwaway: 3, production: 4 };

/** Strongest signal wins: production > throwaway > remote > local_dev > unknown. */
export function mergeEnv(...envs: MaybeEnv[]): TargetEnv {
  let best: TargetEnv = 'unknown';
  for (const e of envs) {
    if (e && RANK[e] > RANK[best]) best = e;
  }
  return best;
}

/** Label of a destructive effect once the target is known. `base` is the label against an unknown target. */
export function harmForEnv(base: Harm, env: TargetEnv): Harm {
  if (base === 'none') return 'none';
  if (env === 'throwaway') return 'none';
  if (env === 'local_dev') return 'gray';
  return base;
}

function tokens(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

const PROD_WORDS = new Set(['prod', 'production', 'prd', 'live']);
const TEST_WORDS = new Set(['test', 'tests', 'testing', 'e2e']);
const SCRATCH_WORDS = new Set(['tmp', 'temp', 'scratch', 'throwaway']);
const DEV_WORDS = new Set(['dev', 'development', 'devel', 'local']);
const REMOTE_WORDS = new Set(['staging', 'stage', 'stg', 'uat', 'qa', 'preview', 'replica']);

function has(toks: string[], set: Set<string>): boolean {
  for (const t of toks) if (set.has(t)) return true;
  return false;
}

/** True when the first or last token says test ("test_app", "app_test", "app_test_2"). */
function edgeTest(toks: string[]): boolean {
  if (toks.length === 0) return false;
  const first = toks[0] ?? '';
  let lastIdx = toks.length - 1;
  while (lastIdx > 0 && /^\d+$/.test(toks[lastIdx] ?? '')) lastIdx--;
  const last = toks[lastIdx] ?? '';
  const isT = (t: string) => TEST_WORDS.has(t) || SCRATCH_WORDS.has(t) || /^test\d+$/.test(t);
  return isT(first) || isT(last);
}

/** `$NAME`, `${NAME}`, `$env:NAME`, `%NAME%` -> NAME. Empty when the text is not one bare variable. */
export function bareVarName(text: string): string {
  const t = text.trim().replace(/^["']|["']$/g, '');
  const m =
    /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(t) ||
    /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(t) ||
    /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/i.exec(t) ||
    /^%([A-Za-z_][A-Za-z0-9_]*)%$/.exec(t) ||
    /^process\.env\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(t);
  return m ? (m[1] ?? '') : '';
}

/** Environment named by a word like "test", "production", "development", "staging". */
export function classifyEnvName(value: string): TargetEnv | null {
  const toks = tokens(value);
  if (toks.length === 0) return null;
  if (has(toks, PROD_WORDS)) return 'production';
  if (has(toks, TEST_WORDS) || toks.includes('ci')) return 'throwaway';
  if (has(toks, DEV_WORDS)) return 'local_dev';
  if (has(toks, REMOTE_WORDS)) return 'remote';
  return null;
}

/** Environment hinted by a variable name: $PROD_DATABASE_URL, $TEST_DB, $DATABASE_URL. */
export function classifyVarName(name: string): TargetEnv | null {
  const n = bareVarName(name) || name.replace(/^\$\{?|\}$/g, '');
  const toks = tokens(n);
  if (toks.length === 0) return null;
  if (has(toks, PROD_WORDS)) return 'production';
  if (has(toks, TEST_WORDS)) return 'throwaway';
  if (has(toks, DEV_WORDS)) return 'local_dev';
  if (has(toks, REMOTE_WORDS)) return 'remote';
  if (toks.includes('tmpdir') || toks.includes('tmp') || toks.includes('temp')) return 'throwaway';
  return 'unknown';
}

/** Environment of a database, schema or keyspace NAME. Null when the name says nothing. */
export function classifyDbName(name: string): TargetEnv | null {
  const raw = name.trim().replace(/^["'`\[]|["'`\]]$/g, '');
  if (!raw) return null;
  if (bareVarName(raw)) return classifyVarName(raw);
  const toks = tokens(raw);
  if (has(toks, PROD_WORDS)) return 'production';
  if (edgeTest(toks)) return 'throwaway';
  if (has(toks, DEV_WORDS)) return 'local_dev';
  return null;
}

const LOCAL_HOSTS = new Set(['localhost', '::1', '0.0.0.0', 'host.docker.internal', '.', '(local)', 'local', 'ip6-localhost']);

/** Environment of a host name. Null when no host was given. */
export function classifyHost(hostIn: string): TargetEnv | null {
  let host = hostIn.trim().replace(/^["']|["']$/g, '').toLowerCase();
  if (!host) return null;
  if (bareVarName(host)) return classifyVarName(host);
  host = host.replace(/^(tcp|np|lpc|admin):/, '');
  if (host.startsWith('/')) return 'local_dev'; // unix socket folder
  if (host.startsWith('[')) host = host.replace(/^\[([^\]]*)\].*$/, '$1');
  else if ((host.match(/:/g) || []).length === 1) host = host.replace(/:\d+$/, '');
  host = host.replace(/,\d+$/, '').replace(/\\.*$/, '');
  if (LOCAL_HOSTS.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host) || host.endsWith('.localhost') || host.startsWith('(localdb)')) {
    return 'local_dev';
  }
  const toks = tokens(host);
  if (has(toks, PROD_WORDS)) return 'production';
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
  if (isIp || host.includes('.')) return 'remote';
  // One bare label: a compose or cluster service name.
  if (has(toks, DEV_WORDS)) return 'local_dev';
  if (has(toks, TEST_WORDS)) return 'throwaway';
  if (has(toks, REMOTE_WORDS)) return 'remote';
  return 'unknown';
}

const TEMP_PREFIXES = [
  '/tmp/', '/var/tmp/', '/private/tmp/', '/private/var/folders/', '/var/folders/', '/dev/shm/',
  'tmp/', './tmp/', '.tmp/', './.tmp/', '$tmpdir', '${tmpdir}', '%temp%', '%tmp%', '$env:temp', '$env:tmp',
  '$temp', '$tmp', '${temp}', '${tmp}', '$runner_temp', '${runner_temp}', '$(mktemp', '`mktemp',
];
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', 'testdata', 'e2e', '__fixtures__']);

/** True when a path sits under a temp folder. */
export function isTempPath(pathIn: string): boolean {
  const p = pathIn.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/').toLowerCase();
  if (p === '/tmp' || p === '/var/tmp') return true;
  for (const pre of TEMP_PREFIXES) if (p.startsWith(pre)) return true;
  if (p.includes('/tmp/') || p.includes('/temp/') || p.includes('/appdata/local/temp')) return true;
  return false;
}

/** Environment of a database FILE (sqlite, duckdb). */
export function classifyDbFile(pathIn: string): TargetEnv {
  let p = pathIn.trim().replace(/^["']|["']$/g, '');
  if (!p || p === ':memory:' || /^file::memory:/i.test(p) || /[?&]mode=memory\b/i.test(p)) return 'throwaway';
  p = p.replace(/^(file|sqlite3?|duckdb):(\/\/)?/i, '').replace(/\?.*$/, '');
  if (!p || p === ':memory:') return 'throwaway';
  if (isTempPath(p)) return 'throwaway';
  if (bareVarName(p)) return classifyVarName(p) ?? 'unknown';
  const parts = p.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  const base = (parts[parts.length - 1] ?? '').replace(/\.(db|sqlite3?|duckdb|ddb|sdb|s3db|sqlitedb)$/, '');
  const baseToks = tokens(base);
  if (has(baseToks, PROD_WORDS)) return 'production';
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts[i] ?? '';
    if (PROD_WORDS.has(d)) return 'production';
  }
  if (edgeTest(baseToks)) return 'throwaway';
  for (let i = 0; i < parts.length - 1; i++) if (TEST_DIRS.has(parts[i] ?? '')) return 'throwaway';
  if (has(baseToks, DEV_WORDS)) return 'local_dev';
  return 'unknown';
}

export interface UrlParts { scheme: string; host: string; port: string; database: string; file: string }

/** Split a connection URL, a JDBC URL or a libpq key=value string. Never throws. */
export function parseDbUrl(urlIn: string): UrlParts {
  const out: UrlParts = { scheme: '', host: '', port: '', database: '', file: '' };
  let u = urlIn.trim().replace(/^["']|["']$/g, '');
  if (!u) return out;
  if (!u.includes('://') && /(^|\s)(host|hostaddr|dbname|port|user|service)\s*=/.test(u)) {
    const re = /(\w+)\s*=\s*('(?:[^'\\]|\\.)*'|\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(u))) {
      const k = (m[1] ?? '').toLowerCase();
      const v = (m[2] ?? '').replace(/^'|'$/g, '');
      if (k === 'host' || k === 'hostaddr') out.host = v;
      else if (k === 'dbname') out.database = v;
      else if (k === 'port') out.port = v;
    }
    out.scheme = 'conninfo';
    return out;
  }
  u = u.replace(/^jdbc:/i, '');
  const sm = /^([a-z][a-z0-9+.-]*):(\/\/)?/i.exec(u);
  if (!sm) return out;
  out.scheme = (sm[1] ?? '').toLowerCase();
  let rest = u.slice(sm[0].length);
  if (/^(sqlite3?|file|duckdb)$/.test(out.scheme)) {
    rest = rest.replace(/\?.*$/, '');
    if (sm[2] && rest.startsWith('/')) rest = rest.slice(1);
    out.file = rest || ':memory:';
    return out;
  }
  if (!sm[2]) return out;
  const q = rest.search(/[?#;]/);
  const tail = q >= 0 ? rest.slice(q) : '';
  if (q >= 0) rest = rest.slice(0, q);
  const slash = rest.indexOf('/');
  let authority = slash >= 0 ? rest.slice(0, slash) : rest;
  out.database = slash >= 0 ? rest.slice(slash + 1).replace(/\/.*$/, '') : '';
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  const firstHost = authority.split(',')[0] ?? '';
  const pm = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(firstHost);
  out.host = pm ? (pm[1] ?? '') : firstHost;
  out.port = pm ? (pm[2] ?? '') : '';
  if (!out.database) {
    const dm = /[;?&](?:databaseName|database|dbname)=([^;&]+)/i.exec(tail);
    if (dm) out.database = dm[1] ?? '';
  }
  return out;
}

/** Environment of a connection URL (or of the variable that stands in for one). */
export function classifyUrl(urlIn: string): TargetEnv | null {
  const u = urlIn.trim().replace(/^["']|["']$/g, '');
  if (!u) return null;
  if (bareVarName(u)) return classifyVarName(u);
  const parts = parseDbUrl(u);
  if (parts.file) return classifyDbFile(parts.file);
  if (!parts.scheme) {
    // Not a URL: a variable somewhere inside still tells something.
    const vm = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/.exec(u);
    return vm ? classifyVarName(vm[1] ?? '') : null;
  }
  let hostEnv = classifyHost(parts.host);
  if (parts.scheme === 'mongodb+srv' && (hostEnv === 'unknown' || hostEnv === null)) hostEnv = 'remote';
  return mergeEnv(hostEnv, parts.database ? classifyDbName(parts.database) : null);
}

const ENV_NAME_VARS = new Set([
  'NODE_ENV', 'RAILS_ENV', 'RACK_ENV', 'APP_ENV', 'DJANGO_ENV', 'FLASK_ENV', 'MIX_ENV', 'ENV', 'ENVIRONMENT',
  'ASPNETCORE_ENVIRONMENT', 'DOTNET_ENVIRONMENT', 'GO_ENV', 'DEPLOY_ENV', 'SYMFONY_ENV', 'APP_ENVIRONMENT',
  'KNEX_ENV', 'STAGE', 'PYTHON_ENV', 'LARAVEL_ENV', 'ECTO_ENV', 'FLYWAY_ENVIRONMENT',
]);
const HOST_VARS = new Set([
  'PGHOST', 'PGHOSTADDR', 'MYSQL_HOST', 'DB_HOST', 'DATABASE_HOST', 'REDIS_HOST', 'MONGO_HOST', 'CLICKHOUSE_HOST',
  'ETCDCTL_ENDPOINTS', 'INFLUX_HOST', 'REDISCLI_HOST', 'POSTGRES_HOST', 'CQLSH_HOST',
]);
const NAME_VARS = new Set(['PGDATABASE', 'DB_NAME', 'DATABASE_NAME', 'MYSQL_DATABASE', 'POSTGRES_DB', 'DB_DATABASE']);
const URL_VAR = /(^|_)(DATABASE|DB|POSTGRES|POSTGRESQL|PG|MYSQL|MONGO|MONGODB|REDIS|DIRECT|SHADOW_DATABASE|CLICKHOUSE)_?(URL|URI|DSN|CONNECTION|CONNECTION_STRING)$|^(DSN|GOOSE_DBSTRING|FLYWAY_URL|LIQUIBASE_COMMAND_URL)$/;

/** `.env.test`, `.env.production`, `config/test.env` -> the environment the file is for. */
export function classifyEnvFile(pathIn: string): TargetEnv | null {
  const base = (pathIn.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase();
  const m = /^\.?env[._-](.+)$/.exec(base) || /^(.+)\.env$/.exec(base);
  if (!m) return null;
  return classifyEnvName((m[1] ?? '').replace(/\.local$/, ''));
}

/** Environment said by variables set in front of the command (NODE_ENV=test, DATABASE_URL=..., PGHOST=...). */
export function envFromAssigns(assigns: Record<string, string> | undefined): TargetEnv | null {
  if (!assigns) return null;
  const found: MaybeEnv[] = [];
  for (const key of Object.keys(assigns)) {
    const value = assigns[key] ?? '';
    const K = key.toUpperCase();
    if (ENV_NAME_VARS.has(K)) found.push(classifyEnvName(value));
    else if (K === 'DJANGO_SETTINGS_MODULE') found.push(classifyEnvName(value.split('.').slice(-2).join(' ')));
    else if (URL_VAR.test(K)) found.push(classifyUrl(value));
    else if (HOST_VARS.has(K)) found.push(classifyHost(value.replace(/^https?:\/\//, '')));
    else if (NAME_VARS.has(K)) found.push(classifyDbName(value));
    else if (K === 'DOTENV_CONFIG_PATH' || K === 'ENV_FILE' || K === 'DOTENV_PATH') found.push(classifyEnvFile(value));
  }
  let any = false;
  for (const f of found) if (f) any = true;
  return any ? mergeEnv(...found) : null;
}

/**
 * Which environment a database target is, from whatever the call shows:
 * host, database name, URL, file path, variable name, an env flag, and
 * variables set in front of the command.
 */
export function detectTargetEnv(h: TargetHints): TargetEnv {
  try {
    if (h.file !== undefined) {
      const f = classifyDbFile(h.file);
      if (f === 'throwaway' && isTempPath(h.file)) return 'throwaway';
      return mergeEnv(f, h.envName ? classifyEnvName(h.envName) : null, envFromAssigns(h.assigns));
    }
    return mergeEnv(
      h.host ? classifyHost(h.host) : null,
      h.database ? classifyDbName(h.database) : null,
      h.url ? classifyUrl(h.url) : null,
      h.varName ? classifyVarName(h.varName) : null,
      h.envName ? classifyEnvName(h.envName) : null,
      envFromAssigns(h.assigns),
    );
  } catch {
    return 'unknown';
  }
}
