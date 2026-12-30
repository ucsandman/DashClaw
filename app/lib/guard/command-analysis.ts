// Shell command analyzer.
//
// Splits a command into segments in execution order and says, for each, what
// program runs, with which verb, against what, and whether it is a read. It
// reports what the TEXT names and never guesses a target. Two consumers: the
// `repo_boundary` evaluator (repo-boundary.ts) and the repository pack
// generator (app/lib/repo-pack/), so the understanding that writes a rule is
// the understanding that enforces it.
//
// Pure, synchronous, never throws. What each tool's verbs do lives in
// command-analysis.tables.ts; this file reads the text.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import type { CommandAnalysis, CommandEffect, CommandScope, CommandSegment } from './command-analysis.types';
import { EFFECT_STRENGTH } from './command-analysis.types';
import {
  ALIASES, BOOLEAN_FLAGS, CONFIG_IS_REMOTE, COPY_TOOLS, DB_CLIENTS, DB_TOOLS, FIRM_READS, FRAMEWORK_TASKS, GENERIC_VERBS,
  HTTP_CLIENTS, INERT_FLAGS, INTERPRETERS, KAFKA_TOOL, LOCAL_FRAMEWORK_TASKS, LOCAL_PYTHON_MODULES, NOT_VERBS, NOUNISH, ORDINARY_WORDS,
  PKG_CHANGE, PKG_MANAGERS, PKG_READ, PKG_REMOTE, POWERSHELLS, PYTHON_MODULES, REDIS_DESTROY, REDIS_READ, SHELLS,
  TASK_RUNNERS, TOOLS, VERB_MODIFIERS,
} from './command-analysis.tables';
import type { ToolSpec } from './command-analysis.tables';

const MAX_LENGTH = 16_000;
const MAX_SEGMENTS = 240;
const MAX_DEPTH = 6;

const lc = (s: string) => s.toLowerCase();

// ── hosts ───────────────────────────────────────────────────────────────────

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\]|host\.docker\.internal|[a-z0-9.-]{1,200}\.localhost|[a-z0-9.-]{1,200}\.local)$/;

export function isLocalHost(host: string): boolean {
  return LOCAL_HOST.test(lc(host)) || host.startsWith('/');
}

// Schemes whose "host" part is a bucket, a registry name or a file, not a machine.
const NOT_A_HOST_SCHEME = new Set(['s3', 'gs', 'file', 'npm', 'docker', 'oci', 'arn', 'az', 'r2', 'data', 'secret', 'op', 'jdbc', 'sqlite', 'gcr', 'abfss', 'wasbs', 'hdfs']);
const URL_IN_TEXT = /([a-z][a-z0-9+.-]{0,20}):\/\/([^\s/'"`<>\\|;()?#,]{1,300})/gi;

function urlHosts(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_IN_TEXT)) {
    if (NOT_A_HOST_SCHEME.has(lc(m[1]!))) continue;
    let host = m[2]!;
    const at = host.lastIndexOf('@');
    if (at >= 0) host = host.slice(at + 1);
    if (host.startsWith('[')) host = host.slice(0, host.indexOf(']') + 1);
    else host = host.replace(/:.*$/, '');
    if (host && !host.includes('$')) out.push(lc(host));
  }
  return out;
}

// ── SQL and inline code ─────────────────────────────────────────────────────

type Graded = 'read' | 'change' | 'destroy';

const SQL_DESTROY = new Set(['drop', 'truncate', 'delete', 'purge', 'remove', 'rm']);
const SQL_CHANGE = new Set(['insert', 'update', 'create', 'alter', 'grant', 'revoke', 'merge', 'replace', 'upsert', 'refresh', 'reindex', 'vacuum', 'cluster', 'comment', 'call', 'do', 'exec', 'execute', 'lock', 'notify', 'load', 'rename', 'optimize', 'repair', 'kill', 'import', 'attach', 'detach', 'reassign', 'security', 'undrop', 'shutdown', 'backup', 'restore', 'put', 'unload', 'flush', 'msck', 'system', 'stop', 'change']);
/** Statements a transaction takes back; the rest may commit on their own. */
const SQL_ROWS = new Set(['insert', 'update', 'delete', 'merge', 'with', 'select']);
const SQL_WRITES_INSIDE = /\b(?:insert\s+into|update\s+[\w."`[\]]{1,120}\s+set|delete\s+from|drop\s+(?:table|database|schema|index|view)|truncate\s+(?!\()(?=\w|")|select\s[^;]*\sinto\s+(?!@))/i;
const SQL_CALL = /(?:^|[^\w.])((?:[a-z_]\w{0,60}\.){0,2}[a-z_]\w{0,60})\s{0,4}\(/gi;
// Functions are judged by their name: `drop_chunks(…)`, `audit.purge_old(…)`, `cron.schedule(…)`.
const CALL_IS_PURE = /^(?:truncate|jsonb?|array|list|map|object|regexp|str|string|xml|hstore|date|dateadd|start_of|set_(?:config|bit|byte|masklen))(?:_|$)/;
const CALL_DESTROYS = /(?:^|_)(?:drop|delete|purge|truncate|wipe|destroy|unlink|remove|expire)(?:_|$)/;
const CALL_CHANGES = /^(?:update|insert|create|set|refresh|enqueue|send|grant|revoke|apply|sync|import|alter|kill|terminate|cancel|pause|resume|run|execute|process|schedule|unschedule|migrate|backfill|upsert|rebuild|reindex|archive|reload|rotate|reset|start|stop|enable|disable|attach|detach|rename|compress|decompress|register|unregister|notify|publish)_|^(?:schedule|unschedule|setval|nextval|pg_notify|pg_promote|dblink_exec|lo_(?:create|import|from_bytea|put)|http_(?:post|put|patch|delete)|add_job|add_dimension|add_\w{1,40}_policy|run_job|pg_(?:terminate|cancel|reload|switch|create|logical_emit|replication_slot_advance|start|stop|backup|stat_reset|import|wal_replay|rotate)\w{0,40})$/;

function gradeCalls(stmt: string): Graded {
  let worst: Graded = 'read';
  for (const m of stmt.matchAll(SQL_CALL)) {
    const name = lc(m[1]!).split('.').pop()!;
    if (CALL_IS_PURE.test(name)) continue;
    if (CALL_DESTROYS.test(name)) return 'destroy';
    if (CALL_CHANGES.test(name)) worst = 'change';
  }
  return worst;
}

/** The statements without comments, strings and quoted bodies. The bodies (`$$ … $$`) come back on the side. */
function bareSql(sql: string): { text: string; bodies: string[] } {
  const bodies: string[] = [];
  const out: string[] = [];
  const gone = new Set<string>(); // closers known not to come any more
  const find = (what: string, from: number) => {
    if (gone.has(what)) return -1;
    const e = sql.indexOf(what, from);
    if (e < 0) gone.add(what);
    return e;
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const n = sql[i + 1];
    if (c === '-' && n === '-') { const e = find('\n', i); i = e < 0 ? sql.length : e; out.push(' '); continue; }
    if (c === '/' && n === '*') {
      // `/*!40000 DROP TABLE x */` is a comment MySQL runs.
      if (sql[i + 2] === '!') { i += 3; while (i < sql.length && /\d/.test(sql[i]!)) i += 1; out.push(' '); continue; }
      const e = find('*/', i + 2);
      i = e < 0 ? sql.length : e + 2;
      out.push(' ');
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let e = find(c, i + 1);
      while (e >= 0 && sql[e + 1] === c) e = find(c, e + 2);
      if (e < 0) { out.push(c); i += 1; continue; }
      out.push(c === "'" ? "''" : `${c}q${c}`);
      i = e + 1;
      continue;
    }
    if (c === '$') {
      const tag = /^\$(?:[A-Za-z_]\w{0,30})?\$/.exec(sql.slice(i, i + 34))?.[0];
      const e = tag ? find(tag, i + tag.length) : -1;
      if (tag && e >= 0) { bodies.push(sql.slice(i + tag.length, e)); out.push(' $body$ '); i = e + tag.length; continue; }
    }
    out.push(c);
    i += 1;
  }
  return { text: out.join('').replace(/^[ \t]{0,20}go[ \t]{0,20}$/gim, ';'), bodies };
}

/** What inline SQL does: the strongest of its statements. */
export function gradeSql(sql: string): Graded {
  return gradeStatements(sql, 0);
}

function gradeStatements(sql: string, depth: number): Graded {
  const { text, bodies } = bareSql(sql);
  let worst: Graded = 'read';
  let firm = false; // something a ROLLBACK does not take back
  const raise = (g: Graded) => { if (EFFECT_STRENGTH[g] > EFFECT_STRENGTH[worst]) worst = g; };
  const firsts: string[] = [];
  for (const part of text.split(';')) {
    const stmt = part.trim();
    if (!stmt) continue;
    // What `\gexec` runs is built from the text of the query.
    if (/\\gexec\b/.test(stmt)) raise(/\b(?:drop|truncate|delete)\b/i.test(sql) ? 'destroy' : 'change');
    if (stmt.startsWith('\\')) {
      firm = true;
      if (/^\\copy\b/i.test(stmt) && /\bfrom\b/i.test(stmt.replace(/\([^)]*\)/g, ''))) raise('change');
      else if (/^\\(?:i|ir|include|!)(?:\b|\s)/i.test(stmt)) raise('change');
      continue;
    }
    const first = lc(/^[({\s]*([A-Za-z]+)/.exec(stmt)?.[1] ?? '');
    firsts.push(first);
    const before: Graded = worst;
    if (SQL_DESTROY.has(first)) raise('destroy');
    else if (first === 'alter') raise(/\b(?:drop|truncate|delete)\b/i.test(stmt.replace(/\bdrop\s+(?:not\s+null|default|identity|expression)\b/gi, '')) ? 'destroy' : 'change');
    else if (first === 'create' && /\bor\s+replace\s+(?:transient\s+)?table\b/i.test(stmt)) raise('destroy');
    else if (first === 'copy') { if (/\bfrom\b|\bto\s+program\b/i.test(stmt.replace(/\([^)]*\)/g, ''))) raise('change'); }
    else if (first === 'do') { raise('change'); if (depth < 2) for (const body of bodies) raise(gradeBlock(body, depth + 1)); }
    else if (first === 'reset') { if (/^\W*reset\s+(?:master|replica|slave|query)\b/i.test(stmt)) raise('destroy'); }
    else if (first === 'set') { if (/^\W*set\s+(?:global|persist)\b/i.test(stmt)) raise('change'); }
    else if (first === 'pragma') { if (stmt.includes('=')) raise('change'); }
    else if (first === 'start') { if (!/^\W*start\s+transaction\b/i.test(stmt)) raise('change'); }
    else if (first === 'insert' && /^\W*insert\s+overwrite\b/i.test(stmt)) raise('destroy');
    else if (SQL_CHANGE.has(first)) raise('change');
    else if (first === 'explain' && !/\banaly[sz]e\b/i.test(stmt)) continue;
    else {
      // A read by its first word: a CTE, a function or a batch may still write.
      if (SQL_WRITES_INSIDE.test(stmt)) raise(/\b(?:delete\s+from|truncate\s+(?!\()|drop\s)/i.test(stmt) ? 'destroy' : 'change');
      raise(gradeCalls(stmt));
    }
    if (worst !== before && !SQL_ROWS.has(first)) firm = true;
  }
  // `BEGIN; UPDATE …; ROLLBACK;` is how people try a statement out.
  if (!firm && firsts.length > 2 && /^(?:begin|start)$/.test(firsts[0]!) && firsts[firsts.length - 1] === 'rollback' && !firsts.includes('commit') && !firsts.includes('end')) return 'read';
  return worst;
}

/** The body of a `DO` block: statements behind BEGIN, IF and LOOP. */
function gradeBlock(body: string, depth: number): Graded {
  return gradeStatements(body.replace(/\b(?:begin|declare|then|else|loop|perform)\b/gi, ';'), depth);
}

const SQL_NOUN = '(?:table|database|schema|index|view|role|user|function|type|policy|trigger|sequence|warehouse|keyspace|extension|publication|subscription|stage|task|stream|pipe|catalog|procedure|system|session|group|column|partition|domain|server|tablespace|materialized|retention|measurement|series|shard|collection|space)';
const SQL_SHAPE = new RegExp(`^[\\s(]*(?:select\\s+(?:[\\s\\S]*\\sfrom\\s|[\\w*'"][\\w\\s().,*'"]*;?\\s*$)|insert\\s+(?:into|overwrite)\\s|replace\\s+into\\s|update\\s+\\S+\\s+set\\s|delete\\s+from\\s|truncate\\s+(?:table\\s+)?[\\w."\`]+\\s*(?:;|$|cascade|restart)|(?:drop|alter)\\s+${SQL_NOUN}\\b|create\\s+(?:or\\s+replace\\s+)?(?:(?:unique|temp|temporary|external|transient)\\s+)?${SQL_NOUN}\\b|(?:grant|revoke)\\s+[\\w\\s,]+\\s(?:on|to|from)\\s|merge\\s+into\\s|with\\s+[\\w"]+\\s+as\\s*\\(|(?:show|describe|explain|vacuum|copy|begin)[\\s;])`, 'i');

/** Does this argument read as a SQL statement? Strict: titles and messages start with verbs too. */
const looksLikeSql = (text: string): boolean => SQL_SHAPE.test(text.slice(0, 4000));

// Calls that act, by what they are called on: ORMs, cloud SDKs, the file system.
const CODE_DESTROY = /\b(?:delete_all|destroy_all|delete_many|deleteMany|drop_table|drop_all|dropDatabase|drop_collection|truncate|rmtree|rmSync|rmdirSync|unlinkSync|rimraf|flushall|flushdb|flushAll|flushDb|remove_all|purge|unlink|rmdir)\b|\bos\.(?:remove|unlink|rmdir)\b|\bfs\.(?:rm|unlink|rmdir)\b|\bFileUtils\.rm|\bFile\.delete\b|\.(?:destroy|delete)!?(?=[\s;)'"(]|$)/;
const CODE_CHANGE = /\b(?:update_all|update_columns?|insert_all|upsert(?:_all)?|bulk_create|bulk_update|createMany|updateMany|perform_later|perform_now|perform_async|perform_in|deliver_now|deliver_later|apply_async|writeFile(?:Sync)?|appendFile(?:Sync)?|file_put_contents|put_object|send_message|get_or_create|update_or_create|find_or_create_by|set_password|copy_file|copytree|makedirs|mkdirSync|renameSync|copyFileSync)\b|\.(?:update|save|create|insert|touch|increment|decrement|toggle|enqueue|publish|write|write_text|write_bytes|commit|post|put|patch|invoke|send|send_later|delay|rename|mkdir)!?(?=\s*\(|[\s;)'"]|$)|\bopen\([^)]{0,200},\s{0,4}(?:mode\s{0,4}=\s{0,4})?['"][wax]b?\+?['"]/;
// `delete_object(`, `deleteObject(`, `wp_delete_post(`, `new DeleteObjectCommand(`: the verb is the name.
const CODE_CALL = /\b([A-Za-z_]\w{2,60})\s{0,4}\(/g;
const DELETING_NAME = /^(?:[a-z]{2,4}_)?(?:delete|drop|destroy|purge|truncate|terminate|deregister)(?:_[a-z]|[A-Z])|^(?:Delete|Terminate|Purge|Drop|Destroy|Deregister|Remove)[A-Z]\w*(?:Command|Request)$/;
const PURE_NAME = /^(?:drop_(?:duplicates|na|columns?|index|level)|createHash|createHmac|createReadStream|createElement|createRequire|createInterface|(?:create|start)_?(?:client|engine|async_engine|pool|connection|session|context|server)|send_file|run_until_complete|runInNewContext|startswith|start_time|stopPropagation|copy_context|set_trace|setTimeout|setInterval|setImmediate|set_index|add_argument|addEventListener)$/i;
const CHANGING_NAME = /^(?:create|update|put|send|publish|start|stop|invoke|copy|upload|modify|attach|enable|disable|tag|import|restore|reboot|resume|suspend|cancel|approve|register|refund|transfer|trigger|insert|upsert|set|add|run|execute)(?:_[a-z]|[A-Z])|^(?:Create|Update|Put|Send|Publish|Start|Stop|Invoke|Copy|Upload|Modify|Attach|Enable|Disable|Tag|Import|Restore|Reboot|Transact)[A-Z]\w*(?:Command|Request)$/;
/** An SDK read is still sent: `client.send(new GetObjectCommand(…))`. */
const SENT_READ = /\.send\s{0,4}\(\s{0,4}new\s{1,4}(?:Get|List|Describe|Head|Query|Scan|BatchGet)\w{1,60}\s{0,4}\(/g;
const HTTP_METHOD = /\bmethod["']?\s{0,4}[:=]\s{0,4}["'](POST|PUT|PATCH|DELETE)["']|\.request\(\s{0,4}["'](POST|PUT|PATCH|DELETE)["']/i;
const CODE_SQL = /["'`]{1,3}\s{0,20}((?:insert|update|delete|drop|truncate|alter|create|grant|merge|select|with)\b[^"`]{0,2000})/gi;
const CODE_REMOTE = /\b(?:boto3|google\.cloud|googleapiclient|azure\.|aws-sdk|@aws-sdk|firebase-admin|firebase_admin|stripe|twilio|sendgrid|requests\.|httpx\.|aiohttp|urllib|fetch\(|axios|got\(|Net::HTTP|HTTParty|Faraday|RestClient|curl_init|Guzzle|Aws::|LWP::|HTTP::Tiny|paramiko|fabric|kubernetes|openai|slack_sdk|hvac|octokit|PyGithub)|@aws-sdk/;
const CODE_DB = /\b(?:psycopg2?|pymysql|mysql\.connector|MySQLdb|mysql2?|mysqli|pg_connect|pg_query|PDO|sqlalchemy|create_engine|MongoClient|mongoose|PrismaClient|asyncpg|aiopg|pymssql|pyodbc|cx_Oracle|oracledb|clickhouse_driver|clickhouse_connect|django|ActiveRecord|redis|ioredis|knex|sequelize|createPool|createConnection|new\s{1,4}(?:Pool|Client)\b|PG\.connect|Sequel\.connect|Mysql2|DBI->connect|DATABASE_URL|createClient|Repo\.\w|wpdb|wp_\w)|require\(["'](?:pg|mysql|mysql2|mongodb|redis|knex|better-sqlite3)["']\)|from\s{1,4}["'](?:pg|postgres|mysql2|mongodb|redis)["']/;

/** What inline code does, judged by the calls it makes. */
export function gradeCode(code: string): Graded {
  let sqlGrade: Graded = 'read';
  let seen = 0;
  for (const m of code.matchAll(CODE_SQL)) {
    const g = gradeSql(m[1]!);
    if (EFFECT_STRENGTH[g] > EFFECT_STRENGTH[sqlGrade]) sqlGrade = g;
    if ((seen += 1) >= 40) break;
  }
  const text = code.replace(SENT_READ, '(');
  const method = HTTP_METHOD.exec(text);
  const verb = (method?.[1] ?? method?.[2] ?? '').toUpperCase();
  if (sqlGrade === 'destroy' || verb === 'DELETE' || CODE_DESTROY.test(text)) return 'destroy';
  let changes = sqlGrade === 'change' || verb !== '' || CODE_CHANGE.test(text);
  const client = CODE_REMOTE.test(text) || CODE_DB.test(text);
  for (const m of text.matchAll(CODE_CALL)) {
    if (PURE_NAME.test(m[1]!)) continue;
    if (DELETING_NAME.test(m[1]!)) return 'destroy';
    if (client && CHANGING_NAME.test(m[1]!)) changes = true;
  }
  return changes ? 'change' : 'read';
}

// A method of the application itself, called by name: `Exports.purge_old`, `y.sync_all()`.
const OWN_CALL = /(?:\.|::|->|\bcall\s)([a-z]\w{2,60})(?![\w?])/g;
const OWN_DESTROY = /^(?:delete|destroy|purge|drop|truncate|remove|wipe|erase|clear|reset|expire|prune|cleanup|nuke)(?=_|[A-Z]|$)/;
const OWN_CHANGE = /^(?:enable|disable|sync|synchronize|rebuild|backfill|import|migrate|rollback|seed|publish|deliver|push|refund|charge|cancel|create|update|insert|upsert|save|archive|unarchive|activate|deactivate|approve|reject|grant|revoke|rotate|reprocess|retry|requeue|enqueue|dispatch|recompute|recalculate|regenerate|reindex|refresh|notify|send|assign|promote|demote|suspend|ban|merge|fix|repair|replay|restore|trigger|launch|toggle)(?=_|[A-Z]|$)/;
/** What such a name says about itself is not an act: `retry_count`, `reset_sent_at`. */
const OWN_FACT = /_(?:count|at|on|by|ids?|url|path|name|status|state|date|time|type|key|size|total|errors?|history|logs?|stats|settings|report|queue|enabled|was)$/;

/** Code run inside an application, where its own methods do the work. */
function gradeAppCode(code: string): Graded {
  let worst = gradeCode(code);
  for (const m of code.slice(0, 8000).matchAll(OWN_CALL)) {
    const name = m[1]!;
    if (OWN_FACT.test(name) || PURE_NAME.test(name)) continue;
    if (OWN_DESTROY.test(name)) return 'destroy';
    if (OWN_CHANGE.test(name) && worst === 'read') worst = 'change';
  }
  return worst;
}

const CODE_SHELL = /\b(?:os\.system|os\.popen|subprocess\.\w{2,16}|execSync|execFileSync|spawnSync|execaSync|execaCommand|execa|execFile|spawn|exec|shell_exec|passthru|system|Popen|check_output|check_call|proc_open|os:cmd|System\.cmd|sh\.exec)\s{0,4}\(?\s{0,4}(\[[^\]]{0,800}\]|"(?:[^"\\]|\\.){1,800}"|'(?:[^'\\]|\\.){1,800}')(?:\s{0,4},\s{0,4}(\[[^\]]{0,800}\]))?/g;
const STRING = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;

/** Command lines inline code hands to a shell: `os.system("…")`, `execFileSync('kubectl', ['get'])`. */
function shellCalls(code: string): string[] {
  const out: string[] = [];
  const strings = (text: string) => [...text.matchAll(STRING)].map((m) => (m[1] ?? m[2] ?? '').replace(/\\(["'\\])/g, '$1'));
  for (const m of code.slice(0, 8000).matchAll(CODE_SHELL)) {
    const words = strings(m[1]!);
    if (m[2]) words.push(...strings(m[2]));
    const line = m[1]!.startsWith('[') || m[2] ? quoteJoin(words) : words[0] ?? '';
    if (line && !looksLikeSql(line)) out.push(line);
    if (out.length >= 5) break;
  }
  return out;
}

function codeScope(code: string, hosts: string[]): CommandScope {
  if (hosts.some((h) => !isLocalHost(h))) return 'remote';
  if (hosts.length > 0) return 'local';
  if (CODE_REMOTE.test(code)) return 'remote';
  return CODE_DB.test(code) ? 'env' : 'local';
}

// ── lexer ───────────────────────────────────────────────────────────────────

interface Tok { text: string; quoted: boolean; subs: string[] }
interface Lexed {
  raw: string;
  toks: Tok[];
  redirects: Array<{ op: string; target: string }>;
  inputs: string[];
  heredoc: string | null;
  /** Operator after the segment: '|', '&&', '||', ';', '&', '\n' or ''. */
  op: string;
  /** Subshell depth changes applied before / after the segment. */
  opens: number;
  closes: number;
}

const WS = /[ \t\r]/;

/** Index just past the `)` matching the `(` at `start`, quotes respected. */
function matchParen(s: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\') { i += 2; continue; }
    if (c === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e + 1; continue; }
    if (c === '"') {
      i += 1;
      while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
      i += 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i + 1; }
    i += 1;
  }
  return s.length;
}

const TAKES_BLOCK = /^(?:invoke-command|icm|foreach-object|foreach|%|where-object|\?|start-job|start-threadjob|measure-command|invoke-azvmruncommand)$/i;
const isCaseHead = (seg: Lexed) => seg.toks[0]?.text === 'case' && !seg.toks[0].quoted;

/** Index just past the `}` matching the `{` at `start`. */
function matchBrace(s: string, start: number): number {
  let depth = 0;
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === '{') depth += 1;
    else if (s[i] === '}') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return s.length;
}

function lex(s: string): Lexed[] {
  const out: Lexed[] = [];
  const blank = (at: number): Lexed & { start: number } => ({ raw: '', toks: [], redirects: [], inputs: [], heredoc: null, op: '', opens: 0, closes: 0, start: at });
  let seg = blank(0);
  let text = '';
  let inTok = false;
  let quoted = false;
  let subs: string[] = [];
  let parens = 0;
  let redirect: string | null = null;
  let cases = 0; // open `case … esac`
  const pending: Array<{ tag: string; strip: boolean; seg: Lexed }> = [];

  const endTok = () => {
    if (!inTok) return;
    if (redirect != null) {
      if (redirect === '<') seg.inputs.push(text);
      else if (redirect === '<<<') seg.heredoc = `${seg.heredoc ?? ''}${text}\n`;
      else if (redirect.startsWith('<<')) pending.push({ tag: text, strip: redirect === '<<-', seg });
      else if (!/^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$|^\$null$|^NUL$/i.test(text)) seg.redirects.push({ op: redirect, target: text });
      if (subs.length > 0) seg.toks.push({ text: '', quoted: true, subs });
      redirect = null;
    } else {
      seg.toks.push({ text, quoted, subs });
    }
    text = '';
    inTok = false;
    quoted = false;
    subs = [];
  };
  const endSeg = (op: string, at: number) => {
    endTok();
    redirect = null;
    if (seg.toks[0]?.text === 'esac') cases = Math.max(0, cases - 1);
    seg.raw = s.slice(seg.start, at).trim();
    seg.op = op;
    if (seg.toks.length > 0 || seg.redirects.length > 0 || seg.opens > 0 || seg.closes > 0) out.push(seg);
    seg = blank(at + op.length);
    parens = 0;
  };

  let i = 0;
  while (i < s.length && out.length < MAX_SEGMENTS) {
    const c = s[i]!;
    const n = s[i + 1];
    if (c === '\\') {
      if (n === '\n') { i += 2; continue; }
      if (n === '\r' && s[i + 2] === '\n') { i += 3; continue; }
      inTok = true;
      // A Windows path (`.\scripts\ship.ps1`) keeps its separators; anything else is an escape.
      if (n !== undefined && (/[A-Za-z0-9_]/.test(n) || (n === '.' && /[A-Za-z0-9_]$/.test(text)))) { text += '\\'; i += 1; } else { text += n ?? ''; quoted = true; i += 2; }
      continue;
    }
    if (c === "'" || (c === '$' && n === "'")) {
      const from = c === '$' ? i + 2 : i + 1;
      const e = s.indexOf("'", from);
      inTok = true;
      quoted = true;
      text += s.slice(from, e < 0 ? s.length : e);
      i = e < 0 ? s.length : e + 1;
      continue;
    }
    if (c === '"') {
      inTok = true;
      quoted = true;
      i += 1;
      while (i < s.length && s[i] !== '"') {
        const q = s[i]!;
        if (q === '\\') {
          const e = s[i + 1];
          if (e === '\n') i += 2;
          else if (e === '"' || e === '\\' || e === '$' || e === '`') { text += e; i += 2; } else { text += q; i += 1; }
        } else if (q === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
          const e = matchParen(s, i + 1);
          subs.push(s.slice(i + 2, e - 1));
          text += s.slice(i, e);
          i = e;
        } else if (q === '`') {
          const e = s.indexOf('`', i + 1);
          const stop = e < 0 ? s.length : e;
          subs.push(s.slice(i + 1, stop));
          text += s.slice(i, stop + 1);
          i = stop + 1;
        } else { text += q; i += 1; }
      }
      i += 1;
      continue;
    }
    if (c === '$' && n === '(') {
      const e = matchParen(s, i + 1);
      inTok = true;
      if (s[i + 2] !== '(') subs.push(s.slice(i + 2, e - 1));
      text += s.slice(i, e);
      i = e;
      continue;
    }
    if (c === '`') {
      const e = s.indexOf('`', i + 1);
      // PowerShell line continuation: a backtick at the end of a line.
      if (n === '\n' || (n === '\r' && s[i + 2] === '\n')) { i += n === '\n' ? 2 : 3; continue; }
      const stop = e < 0 ? s.length : e;
      inTok = true;
      subs.push(s.slice(i + 1, stop));
      text += s.slice(i, stop + 1);
      i = stop + 1;
      continue;
    }
    if (WS.test(c)) { endTok(); i += 1; continue; }
    if (c === '#' && !inTok) {
      const e = s.indexOf('\n', i);
      i = e < 0 ? s.length : e;
      continue;
    }
    if (c === '\n') {
      endSeg('\n', i);
      i += 1;
      for (const doc of pending.splice(0)) {
        const body: string[] = [];
        while (i < s.length) {
          const e = s.indexOf('\n', i);
          const line = s.slice(i, e < 0 ? s.length : e);
          i = e < 0 ? s.length : e + 1;
          if ((doc.strip ? line.trim() : line.replace(/\r$/, '')) === doc.tag) break;
          body.push(line);
        }
        doc.seg.heredoc = `${doc.seg.heredoc ?? ''}${body.join('\n')}\n`;
      }
      seg.op = '';
      (seg as Lexed & { start: number }).start = i;
      continue;
    }
    if (c === '<' || c === '>') {
      if (n === '(') {
        const e = matchParen(s, i + 1);
        inTok = true;
        subs.push(s.slice(i + 2, e - 1));
        text += s.slice(i, e);
        i = e;
        continue;
      }
      // `2>` and `1>>`: the digit is a file descriptor, not an argument.
      let fd = '';
      if (inTok && !quoted && /^\d$/.test(text)) { fd = text; text = ''; inTok = false; } else endTok();
      let op = c;
      i += 1;
      if (c === '>') {
        if (s[i] === '>') { op = '>>'; i += 1; } else if (s[i] === '|') i += 1;
        if (s[i] === '&') {
          i += 1;
          const m = /^(?:\d+|-)/.exec(s.slice(i, i + 4));
          if (m) { i += m[0].length; continue; }
        }
      } else if (s[i] === '<') {
        op = '<<';
        i += 1;
        if (s[i] === '<') { op = '<<<'; i += 1; } else if (s[i] === '-') { op = '<<-'; i += 1; }
      } else if (s[i] === '&') { i += 2; continue; }
      // `2> err.log` takes the messages, not what the command prints.
      redirect = c === '>' && fd !== '' && fd !== '1' ? `${fd}${op}` : op;
      continue;
    }
    if (c === '&') {
      if (n === '&') { endSeg('&&', i); i += 2; continue; }
      if (n === '>') { endTok(); i += 1; continue; }
      if (inTok && !quoted && /^https?:/i.test(text)) { text += c; i += 1; continue; }
      endSeg('&', i);
      i += 1;
      continue;
    }
    if (c === '|') {
      // `staging|production)`: the choices of a case label.
      if (n !== '|' && (isCaseHead(seg) || (cases > 0 && seg.toks.length === 0 && /^[^()\n;&"']{1,120}\)/.test(s.slice(i, i + 122))))) { text += c; inTok = true; i += 1; continue; }
      if (n === '|') { endSeg('||', i); i += 2; continue; }
      endSeg('|', i);
      i += n === '&' ? 2 : 1;
      continue;
    }
    if (c === ';') { endSeg(';', i); i += 1; while (s[i] === ';') i += 1; continue; }
    if (c === '(') {
      if (inTok) {
        if (n === ')') { text = ''; inTok = false; seg.toks.length = 0; i += 2; continue; } // `name()` definition
        parens += 1;
        text += c;
        i += 1;
        continue;
      }
      if (seg.toks.length === 0) { seg.opens += 1; i += 1; continue; }
      const e = matchParen(s, i);
      seg.toks.push({ text: s.slice(i, e), quoted: false, subs: [s.slice(i + 1, e - 1)] });
      i = e;
      continue;
    }
    if (c === ')') {
      // `case "$1" in live) deploy ;; "test") …`: the label is not part of the command after it.
      if (parens === 0 && (isCaseHead(seg) || (cases > 0 && seg.toks.length + (inTok ? 1 : 0) <= 1))) {
        if (isCaseHead(seg)) cases += 1;
        endTok();
        seg.toks.length = 0;
        i += 1;
        continue;
      }
      if (parens > 0) { parens -= 1; text += c; inTok = true; i += 1; continue; }
      if (inTok && seg.toks.length === 0 && !quoted) { text = ''; inTok = false; i += 1; continue; } // `prod)` case arm
      endTok();
      seg.closes += 1;
      i += 1;
      continue;
    }
    if (c === '{' && !inTok && TAKES_BLOCK.test(seg.toks[0]?.text ?? '')) {
      // PowerShell script block: one argument, whatever separators it holds.
      const e = matchBrace(s, i);
      seg.toks.push({ text: s.slice(i + 1, e - 1).trim(), quoted: true, subs: [] });
      i = e;
      continue;
    }
    inTok = true;
    text += c;
    i += 1;
  }
  endSeg('', s.length);
  return out;
}

// ── reading one segment ─────────────────────────────────────────────────────

const SYNTAX = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'time', 'coproc', 'fi', 'done', 'esac', 'in']);
const SYNTAX_HEADS = new Set(['for', 'case', 'select', 'function', 'foreach']);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/;

interface VerbTable { map: Map<string, CommandEffect>; local: Set<string>; remote: Set<string>; env: Set<string>; value: Set<string>; twins: Map<string, string>; dry: Set<string>; runs: Map<string, number>; host: string[]; depth: number }
const VERBS = new Map<string, VerbTable>();

function verbTable(program: string, spec: ToolSpec): VerbTable {
  const hit = VERBS.get(program);
  if (hit) return hit;
  const map = new Map<string, CommandEffect>();
  let depth = 1;
  const add = (effect: CommandEffect, list: string | undefined) => {
    for (const path of (list ?? '').split(',')) {
      const p = path.trim();
      if (!p) continue;
      map.set(lc(p), effect);
      depth = Math.max(depth, p.split(' ').length);
    }
  };
  add('read', spec.read);
  add('change', spec.change);
  add('deploy', spec.deploy);
  add('destroy', spec.destroy);
  const set = (list: string | undefined, sep: string) => new Set((list ?? '').split(sep).map((p) => p.trim()).filter(Boolean).map(sep === ',' ? lc : (p) => p));
  const twins = new Map<string, string>();
  for (const pair of (spec.twins ?? '').split(' ').filter(Boolean)) {
    const [short, long] = pair.split('=');
    twins.set(`-${short}`, `--${long}`);
    twins.set(`--${long}`, `-${short}`);
  }
  const runs = new Map<string, number>();
  for (const entry of (spec.runs ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(.*?)(?: (\d))?$/.exec(entry)!;
    runs.set(m[1]!, Number(m[2] ?? 0));
  }
  const made = { runs, host: (spec.host ?? '').split(' ').filter(Boolean), map, local: set(spec.local, ','), remote: set(spec.remote, ','), env: set(spec.env, ','), value: set(spec.value, ' '), twins, dry: set(spec.dry, ' '), depth };
  VERBS.set(program, made);
  return made;
}

function specOf(program: string): ToolSpec | undefined {
  return Object.hasOwn(TOOLS, program) ? TOOLS[program] : undefined;
}

interface Parsed { options: Record<string, string[]>; words: string[]; rest: string[] | null }

/** Split arguments into options and plain words. `rest` is what follows a bare `--`. */
function parseArgs(args: Tok[], value: Set<string>, twins: Map<string, string>, isVerb: (w: string) => boolean): Parsed {
  const options: Record<string, string[]> = {};
  const words: string[] = [];
  let rest: string[] | null = null;
  const put = (flag: string, v: string | null) => {
    for (const f of twins.has(flag) ? [flag, twins.get(flag)!] : [flag]) {
      const list = Object.hasOwn(options, f) ? options[f]! : (options[f] = []);
      if (v != null) list.push(v);
    }
  };
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') { rest = args.slice(i + 1).map((a) => a.text); break; }
    if (t.length < 2 || t[0] !== '-' || (args[i]!.quoted && /\s/.test(t) && !/^--?[A-Za-z][\w.-]*=/.test(t)) || /^-\d/.test(t)) { words.push(t); continue; }
    const eq = t.indexOf('=');
    if (eq > 0) { put(t.slice(0, eq), t.slice(eq + 1)); continue; }
    const next = args[i + 1];
    const nextIsValue = next !== undefined && (next.text === '-' || next.quoted || !/^-[^\d]/.test(next.text)) && next.text !== '--';
    if (value.has(t)) { if (nextIsValue) { put(t, next.text); i += 1; } else put(t, null); continue; }
    // `-nlive`: a value stuck to a one letter flag.
    if (t[1] !== '-' && t.length > 2 && value.has(t.slice(0, 2)) && !value.has(t)) { put(t.slice(0, 2), t.slice(2)); continue; }
    if (BOOLEAN_FLAGS.has(t) || !nextIsValue) { put(t, null); continue; }
    if (t[1] !== '-' && t.length > 2 && (/^-[a-z]+$/.test(t) || /^-[a-z][A-Za-z]{1,4}$/.test(t))) { put(t, null); continue; } // `-rf dir`
    if (isVerb(next.text) && words.length === 0) { put(t, null); continue; }
    if (t[1] !== '-' && t.length === 2) { put(t, null); continue; } // unknown short flag: keep the next word visible as an argument
    put(t, next.text);
    i += 1;
  }
  return { options, words, rest };
}

const own = (table: Record<string, CommandEffect>, key: string): CommandEffect | null => (Object.hasOwn(table, key) ? table[key]! : null);

/** What a word says a command does: `delete`, `pg:reset`, `batch-delete-image`, `DescribeInstances`, `user-delete`. */
function verbEffect(word: string): CommandEffect | null {
  if (word.length > 80) return null;
  const w = lc(word);
  if (NOT_VERBS.has(w)) return null;
  const whole = own(GENERIC_VERBS, w);
  if (whole) return whole;
  if (/[:/]/.test(w)) {
    // `releases:rollback`, `migrate/down`, `deploy:staging`: the last piece that is a verb.
    const pieces = word.split(/[:/]/).filter(Boolean);
    for (let i = pieces.length - 1; i >= 0; i -= 1) { const e = verbEffect(pieces[i]!); if (e) return e; }
    return null;
  }
  let pieces = w.split(/[-_]/).filter(Boolean);
  if (pieces.length < 2) {
    if (!/[a-z][A-Z]/.test(word)) return null;
    pieces = word.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ').map(lc);
  }
  while (pieces.length > 1 && VERB_MODIFIERS.has(pieces[0]!)) pieces = pieces.slice(1);
  const first = own(GENERIC_VERBS, pieces[0]!);
  if (pieces.length === 1) return first;
  if (first && (!NOUNISH.has(pieces[0]!) || FIRM_READS.has(pieces[0]!))) return first;
  // `env-set`, `service-instance-delete`: the verb comes last.
  return own(GENERIC_VERBS, pieces[pieces.length - 1]!) ?? first;
}

/** Words that turn the verb or noun before them into a question: `deploy status`, `release list`. */
const ASKS = /^(?:list|ls|status|get|show|describe|logs?|history|info|view|plan|diff|validate|inspect|preview|help|cat|tail|events)$/;

interface Path { length: number; effect: CommandEffect }

/** Find the verb path in leading words with no table to go by. With `deep`, the words are groups and the last verb counts. */
function genericPath(words: string[], deep = false): Path | null {
  let found: Path | null = null;
  for (let i = 0; i < Math.min(words.length, 6); i += 1) {
    const w = lc(words[i]!);
    if (!/^[a-z][a-z0-9:/_-]{0,60}$/.test(w)) break;
    // After a first answer only a word that is a verb on its own is another one: `deploy status-page` deploys.
    const effect: CommandEffect | null = found ? own(GENERIC_VERBS, w) : verbEffect(words[i]!);
    if (!effect || (found && NOT_VERBS.has(w))) continue;
    if (found) {
      const stronger: boolean = EFFECT_STRENGTH[effect] > EFFECT_STRENGTH[found.effect];
      const asks: boolean = ASKS.test(w) && (deep || i === found.length);
      // `run web delete` deletes and `deploy status` reads, but `deploy web status` and `deploy docs` deploy.
      if (!stronger && !asks && i !== found.length) continue;
      if (!stronger && !asks && effect === 'read') continue;
      found = { length: i + 1, effect: stronger || asks ? effect : found.effect };
    } else found = { length: i + 1, effect };
    if (!NOUNISH.has(w) && !NOUNISH.has(w.slice(Math.max(w.lastIndexOf('-'), w.lastIndexOf(':')) + 1))) break;
  }
  return found;
}

// Values written for people, by program and first verb.
const PROSE: Record<string, { verbs: Set<string> | null; flags: Set<string> }> = {
  git: { verbs: null, flags: new Set(['-m', '--message', '-F']) },
  gh: { verbs: new Set(['pr', 'issue', 'release', 'repo', 'gist', 'label']), flags: new Set(['-t', '--title', '-b', '--body', '-n', '--notes', '-d', '--description', '--desc', '-m', '--message', '-c', '--comment', '--subject']) },
  glab: { verbs: new Set(['mr', 'issue', 'release']), flags: new Set(['-t', '--title', '-d', '--description', '-m', '--message', '-n', '--notes']) },
  alembic: { verbs: null, flags: new Set(['-m', '--message']) },
  vercel: { verbs: null, flags: new Set(['-m', '--meta']) },
  firebase: { verbs: null, flags: new Set(['-m', '--message']) },
  netlify: { verbs: null, flags: new Set(['-m', '--message']) },
};

const ATOM = /[A-Za-z0-9_.-]+/g;
const VAR = /\$\{?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/g;

/** Pieces of a segment before its verdict is known. */
interface Draft extends CommandSegment { tail: string[] | null }

/** `env` is what the command exported so far. */
interface Ctx { segments: Draft[]; depth: number; env: Record<string, string> }

/** Without the slashes at the end. A loop: `/\/+$/` starts over at every slash of a long run. */
function trimSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === '/' || path[end - 1] === '\\')) end -= 1;
  return path.slice(0, end);
}

/** `users:create[bob]` is the task `users:create`. */
const taskName = (task: string): string => lc(task.includes('[') ? task.slice(0, task.indexOf('[')) : task);

function baseName(word: string): string {
  const w = trimSlashes(word).replace(/\\/g, '/');
  return lc(w.slice(w.lastIndexOf('/') + 1)).replace(/\.(?:exe|cmd|bat)$/, '');
}

const joinCwd = (from: string | null, to: string): string | null => {
  if (!to || to === '-') return null;
  if (/^(?:[\\/~$%]|[A-Za-z]:)/.test(to) || !from) return to;
  return `${trimSlashes(from)}/${to}`;
};

// Launchers that run the rest of the line unchanged. The set lists their flags that take a value.
const LAUNCHERS: Record<string, Set<string>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-U', '-r', '-t', '--user', '--group']), doas: new Set(['-u', '-C']),
  nohup: new Set(), nice: new Set(['-n']), ionice: new Set(['-c', '-n', '-p']), time: new Set(['-f', '-o']), command: new Set(), builtin: new Set(), exec: new Set(['-a']),
  stdbuf: new Set(['-i', '-o', '-e']), caffeinate: new Set(['-t', '-w']), rtk: new Set(), setsid: new Set(), chronic: new Set(), unbuffer: new Set(), 'xvfb-run': new Set(['-s', '-n']), winpty: new Set(), strace: new Set(['-e', '-o', '-p']),
  'cross-env': new Set(), 'cross-env-shell': new Set(), busybox: new Set(), noglob: new Set(), gtimeout: new Set(['-s', '-k']), timeout: new Set(['-s', '-k', '--signal', '--kill-after']), watch: new Set(['-n', '--interval']),
  sshpass: new Set(['-p', '-f', '-P', '-d']), flock: new Set(['-w', '--timeout', '--wait', '-E', '--conflict-exit-code']), envdir: new Set(), gosu: new Set(), 'su-exec': new Set(), chroot: new Set(['--userspec', '--groups']), taskset: new Set(), faketime: new Set(['-f']),
  proxychains: new Set(['-f']), proxychains4: new Set(['-f']), torsocks: new Set(), tini: new Set(), 'dumb-init': new Set(), 'systemd-run': new Set(['--unit', '-u', '-p', '--property', '--slice', '--on-calendar', '-M', '-H']), 'systemd-inhibit': new Set(['--what', '--who', '--why', '--mode']), fakeroot: new Set(), firejail: new Set(), softlimit: new Set(['-m', '-n']), ltrace: new Set(['-e', '-o', '-p']), valgrind: new Set(), setpriv: new Set(['--reuid', '--regid']), runuser: new Set(['-u', '-g']), nsenter: new Set(['-t', '--target']), unshare: new Set(),
  summon: new Set(['-f', '-p', '-D', '-e', '--environment']), 'ddtrace-run': new Set(), 'newrelic-admin': new Set(), 'aws-runas': new Set(), 'chruby-exec': new Set(), envchain: new Set(), envconsul: new Set(['-config', '-prefix', '-secret']), 'with-contenv': new Set(), catchsegv: new Set(), multitime: new Set(['-n']), prename: new Set(),
};
/** Words of a launcher that come before the command: `timeout 30 x`, `flock /tmp/lock x`. */
const LEADING_WORDS: Record<string, number> = { timeout: 1, gtimeout: 1, flock: 1, envdir: 1, gosu: 1, 'su-exec': 1, chroot: 1, taskset: 1, faketime: 1, 'newrelic-admin': 1, 'aws-runas': 1, 'chruby-exec': 1, envchain: 1 };
/** Runners with a verb: `poetry run x`, `bundle exec x`, `doppler run -- x`. */
const VERB_RUNNERS: Record<string, { verbs: string[]; value: string[]; keep?: Record<string, string> }> = {
  poetry: { verbs: ['run'], value: ['-C', '--directory', '-P'] }, uv: { verbs: ['run'], value: ['--with', '--python', '-p', '--extra', '--group', '--directory', '--project', '--package', '--env-file', '--index-url'], keep: { '--env-file': '--env-file' } },
  pipenv: { verbs: ['run'], value: [] }, pdm: { verbs: ['run'], value: ['-p'] }, rye: { verbs: ['run'], value: [] }, hatch: { verbs: ['run'], value: ['-e'] }, pipx: { verbs: ['run'], value: ['--spec', '--python'] }, pixi: { verbs: ['run', 'exec'], value: ['-e', '--environment', '--manifest-path'] },
  bundle: { verbs: ['exec'], value: ['--gemfile'] }, conda: { verbs: ['run'], value: ['-n', '-p', '--name', '--prefix'] }, mamba: { verbs: ['run'], value: ['-n', '-p'] }, mise: { verbs: ['exec', 'x'], value: ['-C'] }, asdf: { verbs: ['exec'], value: [] }, rbenv: { verbs: ['exec'], value: [] }, pyenv: { verbs: ['exec'], value: [] },
  nodenv: { verbs: ['exec'], value: [] }, volta: { verbs: ['run'], value: ['--node', '--npm', '--yarn'] }, fnm: { verbs: ['exec'], value: ['--using'] }, nvm: { verbs: ['exec', 'run'], value: [] }, rustup: { verbs: ['run'], value: [] }, flox: { verbs: ['activate'], value: ['-d', '-r'] },
  doppler: { verbs: ['run'], value: ['-c', '--config', '-p', '--project', '-t', '--token', '--command'], keep: { '-c': '--config', '--config': '--config', '-p': '--project', '--project': '--project' } },
  op: { verbs: ['run'], value: ['--env-file', '--account'], keep: { '--env-file': '--env-file' } }, infisical: { verbs: ['run'], value: ['--env', '--path', '--projectId', '--command'], keep: { '--env': '--env' } },
  dotenvx: { verbs: ['run'], value: ['-f', '--env-file', '-e', '--env'], keep: { '-f': '--env-file', '--env-file': '--env-file' } }, 'aws-vault': { verbs: ['exec'], value: ['-d', '--duration', '--region', '--mfa-token'] }, chamber: { verbs: ['exec'], value: [] }, direnv: { verbs: ['exec'], value: [] },
  'aws-okta': { verbs: ['exec'], value: [] }, saml2aws: { verbs: ['exec'], value: ['-a', '--idp-account', '--profile', '--exec-profile'], keep: { '-a': '--profile', '--exec-profile': '--profile', '--profile': '--profile' } }, 'aws-sso': { verbs: ['exec'], value: ['-p', '--profile', '-a', '--arn', '-A', '-R'], keep: { '-p': '--profile', '--profile': '--profile', '-R': '--role', '-A': '--account' } },
  sops: { verbs: ['exec-env', 'exec-file'], value: ['--input-type', '--output-type'] }, teller: { verbs: ['run'], value: ['-c', '--config'] }, foreman: { verbs: ['run'], value: ['-e', '--env', '-f', '-d'], keep: { '-e': '--env-file', '--env': '--env-file' } }, honcho: { verbs: ['run'], value: ['-e', '--env', '-f', '-d'], keep: { '-e': '--env-file', '--env': '--env-file' } }, vlt: { verbs: ['run'], value: ['--app', '--command'] }, bws: { verbs: ['run'], value: ['--project-id'] }, varlock: { verbs: ['run'], value: [] }, phase: { verbs: ['run'], value: ['--env', '--app'], keep: { '--env': '--env' } },
  berglas: { verbs: ['exec'], value: [] }, granted: { verbs: ['exec'], value: [] }, rvm: { verbs: ['do', 'exec'], value: [] }, 'otel-cli': { verbs: ['exec'], value: ['--name', '--service'] }, coverage: { verbs: ['run'], value: ['--source', '--rcfile', '-m'] }, scalene: { verbs: ['run'], value: [] },
  pnpm: { verbs: ['exec', 'dlx'], value: ['--filter', '-F', '--dir', '-C', '--package'] }, yarn: { verbs: ['exec', 'dlx'], value: ['-p', '--package', '--cwd'] }, npm: { verbs: ['exec', 'x'], value: ['-p', '--package', '-w', '--workspace', '--prefix'] }, bun: { verbs: ['x'], value: ['-p', '--package', '--cwd'] },
};
/** The word after the verb names an account, a folder or a file, not the command. */
const TAKES_NAME: Record<string, string> = { 'aws-vault': '--profile', 'aws-okta': '--profile', chamber: '--service', direnv: '--cwd', sops: '--env-file', granted: '--profile', nvm: '--toolchain', rustup: '--toolchain' };
/** Flags whose value is a whole command line. */
const COMMAND_FLAG: Record<string, string[]> = { doppler: ['--command'], infisical: ['--command'], vlt: ['--command'], 'nix-shell': ['--run', '--command'], su: ['-c', '--command'], runuser: ['-c', '--command'], sg: ['-c'], script: ['-c', '-qc', '-qec', '-qefc', '--command'], flock: ['-c', '--command'], 'cross-env-shell': [], xterm: ['-e'], 'npm': ['-c', '--call'] };
/** Tools a package manager may be asked to run by name: `yarn prisma migrate deploy`. */
const BIN_VIA_PM = new Set('prisma drizzle-kit knex sequelize sequelize-cli typeorm typeorm-ts-node-commonjs typeorm-ts-node-esm mikro-orm node-pg-migrate db-migrate kysely payload vercel netlify wrangler firebase serverless sls sst cdk cdktf tsx ts-node jest vitest eslint prettier tsc playwright cypress next vite astro nuxt remix turbo nx supabase eas expo changeset lerna rimraf webpack rollup esbuild mocha ava tap c8 nyc biome dotenv cross-env env-cmd concurrently npm-run-all run-s run-p hardhat truffle forge convex ampx amplify shopify sanity strapi contentful directus medusa gh-pages surge pm2 semantic-release release-it np lint-staged husky storybook chromatic sentry-cli percy cap react-native pod detox nodemon tsup swc babel stylelint markdownlint graphql-codegen openapi-typescript trigger inngest partykit neonctl pscale turso railway zx degit npm-check-updates ncu del-cli wait-on http-server serve'.split(' '));

const word = (text: string, quoted = false): Tok => ({ text, quoted, subs: [] });
const shellOf = (line: string): Tok[] => [word('sh'), word('-c'), word(line, true)];

function stripVersion(name: string): string {
  const at = name.lastIndexOf('@');
  return at > 0 ? name.slice(0, at) : name;
}

function canonical(raw: string): string {
  const bare = lc(stripVersion(raw));
  if (Object.hasOwn(ALIASES, bare)) return ALIASES[bare]!;
  const base = stripVersion(baseName(raw));
  return Object.hasOwn(ALIASES, base) ? ALIASES[base]! : base;
}

/** Skip leading flags; returns the index of the first word that is not one. */
function skipFlags(toks: Tok[], from: number, value: Set<string>, seen?: (flag: string, v: string) => void): number {
  let i = from;
  while (i < toks.length) {
    const t = toks[i]!.text;
    if (t === '--') return i + 1;
    if (!t.startsWith('-') || t.length < 2) return i;
    const eq = t.indexOf('=');
    const flag = eq > 0 ? t.slice(0, eq) : t;
    if (eq > 0) seen?.(flag, t.slice(eq + 1));
    else if (value.has(flag) && i + 1 < toks.length) { seen?.(flag, toks[i + 1]!.text); i += 1; }
    i += 1;
  }
  return i;
}

interface Launched { toks: Tok[]; env: Record<string, string>; carried: Record<string, string[]>; cwd: string | null }

/** Folders on the path that hold installed programs, on this machine or in the checkout. */
const TOOL_FOLDER = /^(?:[a-z]:|\/[a-z](?=\/(?:windows|program)))?\/(?:usr|bin|sbin|opt|nix|snap|run\/current-system|home\/linuxbrew|applications|library|system|windows|program ?files|programdata)\b|(?:^|\/)(?:node_modules|vendor|result|(?:v?env|virtualenv)\/(?:bin|scripts)|\.(?:venv|env|tox|nox|direnv|devbox|local|cargo|bun|deno|volta|asdf|mise|nvm|pyenv|rbenv|rvm|tools|bin|yarn|pnpm|hermit|nix-profile|krew|gem|composer|pixi|conda|sdkman|dotnet))\//i;
/** Two letters are an abbreviation of the project's, but for these. */
const SHORT_TOOLS = new Set(['gh', 'go', 'jq', 'nx', 'rg', 'tf', 'uv', 'yq', 'sh']);

/** A path to the project's own program, though a tool has the same name: `./bin/sync`, `tools\\start.cmd`. */
function isOwnProgram(path: string): boolean {
  // `\rm` only steps around an alias.
  const p = path.replace(/^\\(?=\w+$)/, '').replace(/\\/g, '/');
  const at = p.lastIndexOf('/');
  const base = baseName(p);
  if (!ORDINARY_WORDS.has(base) && (base.length > 2 || SHORT_TOOLS.has(base))) return false;
  // `start.cmd` with no folder is a file here as well.
  if (at < 0) return /\.(?:bat|cmd)$/i.test(p);
  return !p.startsWith('@') && !TOOL_FOLDER.test(p.slice(0, at + 1));
}

/** The command line a flag carries (`--command "a && b"`), or null. */
function commandFlag(toks: Tok[], flags: string[]): string | null {
  for (let i = 1; i < toks.length; i += 1) {
    const t = toks[i]!.text;
    if (t === '--') return null;
    if (flags.includes(t) && toks[i + 1]) return toks[i + 1]!.text;
    const eq = t.indexOf('=');
    if (eq > 0 && flags.includes(t.slice(0, eq))) return t.slice(eq + 1);
  }
  return null;
}

/** Peel env assignments, launchers and package runners off the front. */
function unwrap(input: Tok[]): Launched {
  let toks = input;
  const env: Record<string, string> = {};
  const carried: Record<string, string[]> = {};
  let cwd: string | null = null;
  let wrapped = false;
  const carry = (flag: string, v: string) => { (carried[flag] ??= []).push(v); };
  for (let guard = 0; guard < 12 && toks.length > 0; guard += 1) {
    const head = toks[0]!;
    const assign = !head.quoted || ASSIGNMENT.test(head.text) ? ASSIGNMENT.exec(head.text) : null;
    if (assign && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(head.text)) { env[assign[1]!] = assign[2]!; toks = toks.slice(1); continue; }
    if (head.quoted && /\s/.test(head.text)) {
      // `watch 'kubectl get pods | grep web'`: one argument is a command line of its own.
      if (wrapped && toks.length === 1) toks = shellOf(head.text);
      break;
    }
    if (isOwnProgram(head.text)) break;
    const p = baseName(head.text);
    if (p === 'env') {
      let i = skipFlags(toks, 1, new Set(['-u', '--unset', '-C', '--chdir', '-S']));
      // `env $(grep -v '^#' .env | xargs) cmd`: the substitution stands for assignments.
      while (i < toks.length && (ASSIGNMENT.test(toks[i]!.text) || /^(?:\$\(|`)/.test(toks[i]!.text))) {
        const m = ASSIGNMENT.exec(toks[i]!.text);
        if (m) env[m[1]!] = m[2]!;
        else carry('$()', toks[i]!.text);
        i += 1;
      }
      if (i >= toks.length) break;
      toks = toks.slice(i);
      wrapped = true;
      continue;
    }
    if (Object.hasOwn(COMMAND_FLAG, p)) {
      const line = commandFlag(toks, COMMAND_FLAG[p]!);
      if (line != null && !(p === 'npm' && lc(toks[1]?.text ?? '') !== 'exec')) {
        if (p === 'doppler' || p === 'infisical') for (const f of ['-c', '--config', '-p', '--project', '--env']) { const v = commandFlag(toks, [f]); if (v != null) carry(VERB_RUNNERS[p]!.keep?.[f] ?? f, v); }
        toks = shellOf(line);
        break;
      }
    }
    if (Object.hasOwn(LAUNCHERS, p)) {
      let i = skipFlags(toks, 1, LAUNCHERS[p]!);
      for (let k = LEADING_WORDS[p] ?? 0; k > 0 && i < toks.length; k -= 1) i = skipFlags(toks, i + 1, new Set());
      if (i >= toks.length) break;
      toks = toks.slice(i);
      wrapped = true;
      continue;
    }
    if (p === 'npx' || p === 'bunx' || p === 'pnpx' || p === 'uvx') {
      let inline: string | null = null;
      const i = skipFlags(toks, 1, new Set(['-p', '--package', '-c', '--call', '--from', '--with', '--python', '-w', '--workspace']), (f, v) => { if (f === '-c' || f === '--call') inline = v; });
      if (inline != null) { toks = shellOf(inline); break; }
      if (i >= toks.length) break;
      toks = toks.slice(i);
      wrapped = true;
      continue;
    }
    if (p === 'nix' && /^(?:develop|shell|run)$/.test(toks[1]?.text ?? '')) {
      const at = toks.findIndex((t) => t.text === '-c' || t.text === '--command');
      if (at < 0 || at + 1 >= toks.length) break;
      toks = toks.slice(at + 1);
      wrapped = true;
      continue;
    }
    if (p === 'python' || p === 'python3') {
      // `python -m dotenv run -- x`, `python -m poetry run x`
      const m = toks[1]?.text === '-m' ? lc(toks[2]?.text ?? '') : '';
      if (m !== 'dotenv' && !(Object.hasOwn(VERB_RUNNERS, m) && toks[3]?.text === 'run' && m !== 'coverage')) break;
      toks = toks.slice(2);
      continue;
    }
    if (p === 'dotenv' || p === 'env-cmd' || p === 'with-env' || p === 'godotenv') {
      const value = new Set(['-e', '-f', '--file', '-p', '-c', '--environments', '-r', '-v']);
      const note = (f: string, v: string) => {
        if (f === '-e' || f === '-f' || f === '--file') carry('--env-file', v);
        else if (f === '-c' || f === '--environments') carry('--environment', v);
      };
      let i = skipFlags(toks, 1, value, note);
      if (toks[i]?.text === 'run' && toks[i - 1]!.text !== '--') i = skipFlags(toks, i + 1, value, note);
      if (i >= toks.length || /^(?:list|get|set|unset)$/.test(toks[i]!.text)) break;
      toks = toks.slice(i);
      wrapped = true;
      continue;
    }
    if (Object.hasOwn(VERB_RUNNERS, p)) {
      const runner = VERB_RUNNERS[p]!;
      const value = new Set(runner.value);
      let dir: string | null = null;
      const note = (f: string, v: string) => {
        const as = runner.keep?.[f];
        if (as) carry(as, v);
        if (f === '-C' || f === '--directory' || f === '--dir' || f === '--prefix' || f === '--cwd') dir = v;
      };
      const at = skipFlags(toks, 1, value, note);
      const verb = lc(toks[at]?.text ?? '');
      if (runner.verbs.includes(verb)) {
        let i = skipFlags(toks, at + 1, value, note);
        if (Object.hasOwn(TAKES_NAME, p) && i < toks.length && toks[i - 1]!.text !== '--') {
          carry(TAKES_NAME[p]!, toks[i]!.text);
          i = skipFlags(toks, i + 1, value, note);
        }
        if (i >= toks.length) break;
        toks = toks.slice(i);
        if (dir) cwd = dir;
        wrapped = true;
        // `uv run script.py`, `poetry run python x`
        if (/\.py$/.test(toks[0]!.text)) toks = [word('python'), ...toks];
        continue;
      }
      if (PKG_MANAGERS.has(p) && BIN_VIA_PM.has(verb)) { toks = toks.slice(at); if (dir) cwd = dir; wrapped = true; continue; }
    }
    break;
  }
  return { toks, env, carried, cwd };
}

const SSH_VALUE = new Set('-i -p -l -o -F -J -L -R -D -W -b -c -m -S -E -e -B -I -O -Q -w -M'.split(' '));
const DB_VALUE = new Set('-h --host -p --port -U --username --user -d --dbname --database -c --command -f --file -v --set --variable -o --output -F -P --pset -L -D -e --execute -S --server -Q -q --query -i --input --eval -u --uri --url --socket -t --table -ServerInstance -Database -Query -InputFile --schema -n --schema-only-list -w --warehouse -r --rolename -a --accountname --connection --catalog -k --keyspace --format --secure-file -j --jobs --role --section -T -N --exclude-schema --exclude-table'.split(' '));
const MYSQL_VALUE = new Set('-h --host -P --port -u --user -D --database -e --execute -S --socket --defaults-file --defaults-extra-file --login-path --ssl-ca --ssl-mode'.split(' '));
const CURL_VALUE = new Set('-H --header -X --request -d --data --data-raw --data-binary --data-urlencode --data-ascii --json -F --form --form-string -T --upload-file -o --output -u --user -A --user-agent -b --cookie -c --cookie-jar -e --referer -w --write-out -x --proxy -m --max-time --retry --retry-delay --connect-timeout --cacert --cert --key --url --resolve -K --config --method --body-data --body-file --post-data --post-file -P -O --output-document --limit-rate -C --interface --aws-sigv4 -Method -Uri -Body -Headers -ContentType -OutFile -InFile -r --range -proto -import-path -cert -key -cacert -authority'.split(' '));
const CURL_BODY = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '-F', '--form', '--form-string', '-T', '--upload-file', '--post-data', '--post-file', '--body-data', '--body-file', '-Body', '-InFile'];
const MAKE_VALUE = new Set('-C --directory -f --file --makefile -I -j --jobs -o -W --set --justfile --working-directory -d --dir -t --taskfile -p --project --projects --target --targets --filter --configuration --scope -H --hosts --base --head --config'.split(' '));
const PKG_VALUE = new Set('--filter -F --workspace --prefix --dir -C --cwd --registry --tag --otp --access --loglevel --reporter --userconfig --config --concurrency --workspace-concurrency --scope --from --include --exclude'.split(' '));
const REDIS_VALUE = new Set('-h -p -a -n -u -r -i -s --user --pass --pattern -c --cluster-from --cluster-to --cluster-slots --cacert --cert --key'.split(' '));

const strongest = (effects: CommandEffect[]): CommandEffect | null => {
  let best: CommandEffect | null = null;
  for (const e of effects) if (best == null || EFFECT_STRENGTH[e] > EFFECT_STRENGTH[best]) best = e;
  return best;
};

const has = (seg: CommandSegment, ...flags: string[]) => flags.some((f) => Object.hasOwn(seg.options, f));
const vals = (seg: CommandSegment, ...flags: string[]) => flags.flatMap((f) => (Object.hasOwn(seg.options, f) ? seg.options[f]! : []));
const merge = (seg: CommandSegment, options: Record<string, string[]>) => { for (const [k, v] of Object.entries(options)) seg.options[k] = [...(Object.hasOwn(seg.options, k) ? seg.options[k]! : []), ...v]; };
/** One letter flags given together or apart: `-tAc`, `-t -A -c`. */
const shorts = (seg: CommandSegment) => Object.keys(seg.options).filter((f) => /^-[A-Za-z]+$/.test(f)).map((f) => f.slice(1)).join('');

function quoteJoin(words: string[]): string {
  // One word is a whole command line (`ssh host "a && b"`); several are argv.
  if (words.length === 1) return words[0]!;
  return words.map((w) => (/^[\w./:=@%+,~$*?[\]{}-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** Read `toks` as one command and append its segment (and what it runs) to `ctx`. Returns its index, or null for pure syntax. */
function readCommand(ctx: Ctx, input: Tok[], lexed: Lexed, cwd: string | null, parent: number | null): number | null {
  let toks = input;
  while (toks.length > 0 && !toks[0]!.quoted && SYNTAX.has(toks[0]!.text)) toks = toks.slice(1);
  if (toks.length === 0 && lexed.redirects.length === 0) return null;
  if (toks.length > 0 && !toks[0]!.quoted && SYNTAX_HEADS.has(toks[0]!.text)) return null;

  // PowerShell: `$env:NAME = "value"`, `$x = Get-Thing …`
  const presetEnv: Record<string, string> = {};
  const ps = /^\$(env:)?([A-Za-z_]\w*)(=.*)?$/i.exec(toks[0]?.text ?? '');
  if (ps && (ps[3] || toks[1]?.text === '=' || toks[1]?.text.startsWith('='))) {
    const inlineValue = ps[3] ? ps[3].slice(1) : toks[1]!.text.slice(1);
    const rest = ps[3] ? toks.slice(1) : toks.slice(2);
    if (ps[1]) { presetEnv[ps[2]!] = inlineValue || rest.map((t) => t.text).join(' '); toks = []; } else toks = rest;
  }

  const launched = unwrap(toks);
  toks = launched.toks;
  const seg: Draft = {
    raw: lexed.raw, program: '', subcommand: [], effect: 'unknown', scope: 'unknown', words: [], options: { ...launched.carried }, positionals: [],
    env: { ...presetEnv, ...launched.env }, cwd: launched.cwd ? joinCwd(cwd, launched.cwd) : cwd, hosts: [], atoms: [], vars: [], sql: null, pipes_to: null, output_to: null,
    redirects: lexed.redirects, inert: false, parent, tail: null,
  };
  const index = ctx.segments.length;
  ctx.segments.push(seg);
  if (lexed.inputs.length > 0) seg.options['<'] = [...lexed.inputs];

  if (toks.length === 0) {
    // Only assignments or a bare redirect.
    seg.program = Object.keys(seg.env).length > 0 ? 'export' : ':';
    seg.effect = 'change';
    seg.scope = 'local';
    finish(seg, input, lexed);
    return index;
  }

  const head = toks[0]!;
  const args = toks.slice(1);
  seg.words = toks.map((t) => t.text);
  readProgram(ctx, index, head, args, lexed);
  finish(seg, input, lexed);
  if (lexed.heredoc) feed(ctx, index, { text: lexed.heredoc });
  else if (lexed.inputs.length > 0) feed(ctx, index, { text: null });
  return index;
}

const PUBLISH_TO: Record<string, string[]> = {
  npm: ['--registry'], pnpm: ['--registry'], yarn: ['--registry'], bun: ['--registry'], lerna: ['--registry'], nuget: ['-Source', '-source', '-s'], dotnet: ['--source', '-s'], twine: ['--repository-url'],
  uv: ['--publish-url'], cargo: ['--index'], gem: ['--host'], docker: [], helm: [], oras: [], crane: [], git: [],
};

/** A publish or a push that stays here: `nuget push x -Source ./feed`, `docker push localhost:5000/x`, `git push ../mirror.git`. */
function staysHere(seg: Draft): boolean {
  if (!Object.hasOwn(PUBLISH_TO, seg.program) || !/^(?:push|publish|upload|lfs push|nuget push|image push)$/.test(seg.subcommand.join(' '))) return false;
  const flags = PUBLISH_TO[seg.program]!;
  const to = flags.length > 0 ? flags.flatMap((f) => seg.options[f] ?? []) : seg.program === 'helm' ? seg.positionals.slice(1, 2) : seg.program === 'oras' || seg.program === 'crane' ? seg.positionals.slice(-1) : seg.positionals.slice(0, 1);
  return to.length > 0 && to.every((v) => {
    if (/^(?:\.{1,2}(?:[/\\]|$)|[/~\\]|[A-Za-z]:[\\/]|file:)/.test(v)) return !/^(?:\\\\|\/\/)/.test(v);
    const host = /^(?:[a-z]+:\/\/)?(\[[^\]]{1,60}\]|[^:/\s]{1,255})(?::\d+)?\//.exec(`${v}/`)?.[1];
    return (v.includes('://') || flags.length === 0 && v.includes('/')) && host != null && isLocalHost(host);
  });
}

/** Atoms, variables, hosts and the inert test, which only need the text. */
function finish(seg: Draft, input: Tok[], lexed: Lexed): void {
  const prose = Object.hasOwn(PROSE, seg.program) ? PROSE[seg.program]! : null;
  const skip = new Set<number>();
  if (prose && (!prose.verbs || prose.verbs.has(seg.subcommand[0] ?? ''))) {
    input.forEach((t, i) => {
      const eq = t.text.indexOf('=');
      if (prose.flags.has(t.text)) skip.add(i + 1);
      else if (eq > 0 && prose.flags.has(t.text.slice(0, eq))) skip.add(i);
    });
  }
  const parts = input.filter((_, i) => !skip.has(i)).map((t) => t.text);
  for (const r of seg.redirects) parts.push(r.target);
  parts.push(...lexed.inputs);
  if (lexed.heredoc) parts.push(lexed.heredoc);
  const text = parts.join('\n');
  seg.atoms = [...new Set([...text.matchAll(ATOM)].map((m) => lc(m[0])))];
  seg.vars = [...new Set([...text.matchAll(VAR)].map((m) => m[1] ?? m[2]!))];
  seg.hosts = [...new Set([...seg.hosts, ...urlHosts(text)])];
  if (seg.scope === 'remote' && staysHere(seg)) seg.scope = 'local';
  if (!seg.inert) {
    // `helm upgrade --version 1.2.3` picks a version; a bare `--version` prints one.
    const flags = input.filter((t, i) => !t.quoted && !(t.text === '--version' && input[i + 1] && !input[i + 1]!.text.startsWith('-'))).map((t) => t.text);
    // What follows the program a launcher runs is judged there; `-h` is help only where it names no host.
    const last = flags[flags.length - 1];
    seg.inert = flags.some((f) => INERT_FLAGS.has(lc(f)) || f === '-help' || (/^--?dry-run=/.test(f) && !/=(?:none|false)$/.test(f)))
      || (flags.length > 1 && last === '-h' && !HOST_FLAG_H.has(seg.program)) || (input.length === 2 && flags[1] === 'help');
  }
}

/** Programs where a last `-h` prints sizes for people or takes a host, not help. */
const HOST_FLAG_H = new Set('ls du df free ps psql mysql mysqldump mysqladmin redis-cli mongosh pg_dump pg_restore pg_isready createdb dropdb vacuumdb sort who iostat lsblk grep rg shutdown dmesg journalctl chown chmod chgrp ln touch cp rsync systemctl'.split(' '));

function inner(ctx: Ctx, index: number, command: string, fallback: CommandEffect): void {
  const seg = ctx.segments[index]!;
  if (!command.trim() || ctx.depth >= MAX_DEPTH) { seg.effect = fallback; return; }
  analyzeInto({ ...ctx, depth: ctx.depth + 1 }, command, index, null);
  seg.effect = innerEffect(ctx, index) ?? fallback;
}

/** The strongest effect of what a segment runs. */
function innerEffect(ctx: Ctx, index: number): CommandEffect | null {
  const effects: CommandEffect[] = [];
  for (let i = index + 1; i < ctx.segments.length; i += 1) {
    const s = ctx.segments[i]!;
    if (s.parent !== index) continue;
    // Writing a file on the far side is a change there even when the program only prints.
    effects.push(s.inert ? 'read' : s.redirects.length > 0 && s.effect === 'read' ? 'change' : s.effect);
  }
  return strongest(effects);
}

/** Standard input (`< file`, a heredoc, `echo … |`) reaches the client or shell at the end of the wrappers: `kubectl exec -i db -- psql < fix.sql`. */
function feed(ctx: Ctx, index: number, source: { text: string | null }): void {
  const inside = (i: number) => { for (let p: number | null = i; p != null; p = ctx.segments[p]!.parent) if (p === index) return true; return false; };
  for (let i = ctx.segments.length - 1; i >= index; i -= 1) {
    const seg = ctx.segments[i]!;
    if (!inside(i) || seg.inert) continue;
    if (DB_CLIENTS.has(seg.program) || seg.program === 'redis-cli' || seg.program === 'mongosh' || SQL_STDIN.has(`${seg.program} ${seg.subcommand[0] ?? ''}`)) {
      if (seg.sql != null || seg.effect !== 'unknown') continue;
      if (source.text == null) seg.effect = 'change';
      else if (seg.program === 'redis-cli') seg.effect = gradeRedis(source.text);
      else if (seg.program === 'mongosh') seg.effect = gradeMongo(source.text);
      else { seg.sql = source.text; seg.effect = gradeInlineSql(source.text, seg.program); }
    } else if (i !== index && SHELLS.has(seg.program) && seg.effect === 'run' && seg.scope === 'unknown' && seg.positionals.length === 0 && source.text != null) {
      inner(ctx, i, source.text, 'run');
    } else continue;
    // The wrappers around it do what it does.
    for (let p = seg.parent; p != null && p >= index; p = ctx.segments[p]!.parent) ctx.segments[p]!.effect = innerEffect(ctx, p) ?? ctx.segments[p]!.effect;
    return;
  }
}
/** Shells of other tools that take SQL on standard input. */
const SQL_STDIN = new Set(['turso db', 'heroku pg:psql', 'fly postgres', 'wp db', 'drush sql:cli', 'drush sqlc', 'drush sql-cli', 'supabase db', 'prisma db', 'manage.py dbshell', 'pscale shell', 'platform sql', 'platform db:sql', 'ddev mysql', 'scalingo pgsql-console', 'neonctl psql']);

function plain(seg: Draft, args: Tok[], value: Set<string>, twins = new Map<string, string>()): Parsed {
  const parsed = parseArgs(args, value, twins, () => false);
  merge(seg, parsed.options);
  return parsed;
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|ps1|psm1|py|js|mjs|cjs|jsx|ts|mts|tsx|rb|php|pl|lua|r|groovy|exs)$/i;
const FRAMEWORKS = new Set(['rails', 'rake', 'artisan', 'manage.py']);
/** Console files a framework puts in the checkout: `php bin/console`, `./craft`, `node ace`. The name stands for the tool. */
const CONSOLES = new Set(['console', 'ace', 'yii', 'spark', 'craft', 'magento', 'cake', 'typo3', 'typo3cms', 'sake', 'n98-magerun2', 'n98-magerun', 'concrete', 'concrete5', 'occ']);
const SPECIAL = new Set(['ssh', 'eval', 'cmd', 'docker-compose', 'java', 'mosh', 'xargs', 'find']);
const known = (p: string) => specOf(p) !== undefined || SHELLS.has(p) || POWERSHELLS.has(p) || Object.hasOwn(INTERPRETERS, p) || TASK_RUNNERS.has(p) || PKG_MANAGERS.has(p) || DB_CLIENTS.has(p)
  || Object.hasOwn(DB_TOOLS, p) || HTTP_CLIENTS.has(p) || COPY_TOOLS.has(p) || FRAMEWORKS.has(p) || SPECIAL.has(p) || KAFKA_TOOL.test(p);

function readProgram(ctx: Ctx, index: number, head: Tok, args: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const name = head.text;
  const program = canonical(name);
  const isPath = /[\\/]/.test(name) && !name.startsWith('@');
  seg.program = program;
  const heredoc = lexed.heredoc;

  // A variable or a substitution as the program: nothing can be said about it.
  // As the folder of one it can: `$ROOT/scripts/deploy.sh`, `$(npm bin)/prisma`.
  const inFolder = /^[$`]/.test(name) && /^[\\/][\w@.\\/-]+$/.test(name.slice(Math.max(name.lastIndexOf(')'), name.lastIndexOf('`')) + 1).replace(/^\$\{?\w+\}?/, ''));
  if (/^[$`(]/.test(name) && !inFolder) { seg.positionals = args.map((a) => a.text); return; }

  if (KAFKA_TOOL.test(program)) { readKafka(seg, program.replace(/\.sh$/, ''), args); return; }

  // ── a script file, or a project's own binary ──────────────────────────────
  if (isPath && CONSOLES.has(program.replace(/\.php$/, ''))) { seg.program = program.replace(/\.php$/, ''); readFramework(ctx, index, seg.program, args, heredoc); return; }
  if (isOwnProgram(name)) { seg.program = baseName(name); runScript(seg, name, args); return; }
  if ((isPath && !known(program)) || (SCRIPT_EXT.test(program) && !known(program))) { runScript(seg, name, args); return; }

  // ── shells ────────────────────────────────────────────────────────────────
  if (SHELLS.has(program)) {
    seg.scope = 'local';
    const at = args.findIndex((a) => /^-[a-z]*c$/.test(a.text) && !a.quoted);
    if (at >= 0 && args[at + 1]) { inner(ctx, index, args[at + 1]!.text, 'run'); return; }
    if (args.some((a) => a.text === '-n')) { seg.effect = 'read'; return; }
    const i = skipFlags(args, 0, new Set(['-o', '-O', '--rcfile', '--init-file']));
    if (heredoc && (!args[i] || /^-[a-z]*s/.test(args[0]!.text))) { inner(ctx, index, heredoc, 'run'); return; }
    if (args[i] && !/^[<$]/.test(args[i]!.text)) { runScript(seg, args[i]!.text, args.slice(i + 1)); return; }
    seg.effect = 'run';
    seg.scope = 'unknown';
    return;
  }
  if (POWERSHELLS.has(program)) {
    const at = args.findIndex((a) => /^-(?:c|command)$/i.test(a.text));
    seg.scope = 'local';
    if (at >= 0 && args[at + 1]) { inner(ctx, index, quoteJoin(args.slice(at + 1).map((a) => a.text)), 'run'); return; }
    const file = args.findIndex((a) => /^-(?:f|file)$/i.test(a.text));
    const i = file >= 0 ? file + 1 : skipFlags(args, 0, new Set(['-ExecutionPolicy', '-ep', '-ex', '-Version', '-WorkingDirectory', '-InputFormat', '-OutputFormat']));
    // `powershell Remove-Item x`: a command without `-Command`.
    if (args[i] && file < 0 && !SCRIPT_EXT.test(args[i]!.text)) inner(ctx, index, quoteJoin(args.slice(i).map((a) => a.text)), 'run');
    else if (args[i]) runScript(seg, args[i]!.text, args.slice(i + 1));
    else { seg.effect = 'run'; seg.scope = 'unknown'; }
    return;
  }
  if (program === 'cmd') {
    const at = args.findIndex((a) => /^\/[ck]$/i.test(a.text));
    seg.scope = 'local';
    inner(ctx, index, at >= 0 ? quoteJoin(args.slice(at + 1).map((a) => a.text)) : '', 'run');
    return;
  }
  if (program === 'invoke-expression' || (program === 'iex' && args.length > 0 && !args[0]!.text.startsWith('-'))) { seg.scope = 'local'; inner(ctx, index, args.map((a) => a.text).filter((t) => !/^-command$/i.test(t)).join(' '), 'run'); return; }
  if (program === 'symfony' && args[0]?.text === 'console') { seg.program = 'console'; readFramework(ctx, index, 'console', args.slice(1), heredoc); return; }
  if (program === 'eval') { seg.scope = 'local'; inner(ctx, index, args.map((a) => a.text).join(' '), 'run'); return; }
  if (program === 'concurrently' || program === 'run-s' || program === 'run-p') {
    // `concurrently "npm:build" "make x"`, `run-s clean build`
    const lines = args.filter((a) => !a.text.startsWith('-')).map((a) => (program !== 'concurrently' ? `npm run ${quoteJoin([a.text, '']).replace(/ ''$/, '')}` : a.text.replace(/^(npm|pnpm|yarn|bun):/, '$1 run ')));
    seg.scope = 'local';
    seg.positionals = args.filter((a) => !a.text.startsWith('-')).map((a) => a.text);
    inner(ctx, index, lines.slice(0, 20).join(' ; '), 'run');
    return;
  }

  // ── other machines ────────────────────────────────────────────────────────
  const nested = args[0]?.text;
  if (program === 'ssh' || program === 'mosh') { readSsh(ctx, index, args, heredoc); return; }
  if ((program === 'tailscale' || program === 'tsh') && nested === 'ssh') { readSsh(ctx, index, args.slice(1), heredoc); seg.subcommand = ['ssh']; return; }
  if ((program === 'k3s' || program === 'microk8s' || program === 'k0s' || program === 'minikube') && nested === 'kubectl') {
    seg.program = 'kubectl';
    readTool(ctx, index, 'kubectl', args.slice(args[1]?.text === '--' ? 2 : 1), lexed);
    if (program === 'minikube') seg.scope = 'local';
    return;
  }
  if (COPY_TOOLS.has(program)) { readCopy(ctx, seg, args, lexed); return; }

  // ── interpreters ──────────────────────────────────────────────────────────
  // Bun runs files, scripts and its own package manager.
  const runsCode = program !== 'bun' || args.length === 0 || /^(?:-e|--eval|-p|--print)$/.test(args[0]!.text) || (SCRIPT_EXT.test(args[0]!.text) || /^\.{0,2}\//.test(args[0]!.text));
  if (Object.hasOwn(INTERPRETERS, program) && runsCode) { readInterpreter(ctx, index, program, args, lexed); return; }
  if (program === 'java') { readJava(ctx, index, args, lexed); return; }
  if (FRAMEWORKS.has(program)) { readFramework(ctx, index, program, args, heredoc); return; }
  if (program === 'tsx' || program === 'ts-node') {
    const i = skipFlags(args, 0, new Set(['-e', '--eval', '--tsconfig', '-P', '-r', '--require', '--env-file', '-O', '--project']), (f, v) => { (seg.options[f] ??= []).push(v); });
    const code = vals(seg, '-e', '--eval')[0];
    if (code) { seg.effect = gradeCode(code); seg.scope = codeScope(code, urlHosts(code)); return; }
    const file = args[i]?.text === 'watch' ? args[i + 1] : args[i];
    if (file) runScript(seg, file.text, args.slice(args.indexOf(file) + 1));
    else { seg.effect = 'run'; seg.scope = 'unknown'; }
    return;
  }

  // ── task runners and package managers ─────────────────────────────────────
  if (TASK_RUNNERS.has(program) && !specOf(program)) { readTasks(seg, program, args); return; }
  if (PKG_MANAGERS.has(program)) { readPackageManager(seg, program, args); return; }

  // ── databases ─────────────────────────────────────────────────────────────
  if (DB_CLIENTS.has(program) || Object.hasOwn(DB_TOOLS, program)) { readDatabase(seg, program, args, lexed); return; }
  if (HTTP_CLIENTS.has(program)) { readHttp(seg, program, args); return; }

  // ── runners that carry another command ───────────────────────────────────
  if (program === 'xargs') {
    const i = skipFlags(args, 0, new Set(['-I', '-n', '-P', '-L', '-d', '-s', '-a', '-E', '--max-args', '--max-procs', '--replace']));
    seg.scope = 'local';
    if (args[i]) inner(ctx, index, quoteJoin([...args.slice(i).map((a) => a.text), '']).replace(/ ''$/, ''), 'read');
    else seg.effect = 'read';
    return;
  }
  if (program === 'find' || program === 'fd') {
    seg.scope = 'local';
    const roots = args.findIndex((a) => a.text.startsWith('-') || a.text === '(' || a.text === '!');
    seg.positionals = (roots < 0 ? args : args.slice(0, roots)).map((a) => a.text);
    seg.effect = 'read';
    const at = args.findIndex((a) => (program === 'fd' ? /^(?:-x|-X|--exec|--exec-batch)$/ : /^-(?:exec|execdir|ok|okdir)$/).test(a.text));
    if (at >= 0) {
      const body = args.slice(at + 1).map((a) => a.text);
      const stop = body.findIndex((t) => t === ';' || t === '+' || t === '\\;');
      const argv = stop >= 0 ? body.slice(0, stop) : body;
      if (argv.length > 0) inner(ctx, index, argv.length === 1 ? `${argv[0]} {}` : quoteJoin(argv), 'read');
    }
    if (args.some((a) => a.text === '-delete')) seg.effect = 'destroy';
    return;
  }

  if (program === 'docker-compose') { readTool(ctx, index, 'docker', [word('compose'), ...args], lexed); return; }
  const cmdlet = specOf(program) ? null : cmdletOf(program, name);
  if (cmdlet) { readCmdlet(ctx, index, cmdlet, args); return; }
  readTool(ctx, index, program, args, lexed);
}

function runScript(seg: Draft, path: string, args: Tok[]): void {
  seg.effect = 'run';
  seg.scope = 'unknown';
  const parsed = plain(seg, args, new Set());
  seg.positionals = [path, ...parsed.words, ...(parsed.rest ?? [])];
  // `bin/shop eval 'Shop.Release.migrate()'`: an Elixir release evaluates what it is given.
  const verb = parsed.words[0];
  if ((verb === 'eval' || verb === 'rpc') && parsed.words[1]) {
    const g = gradeAppCode(parsed.words[1]);
    seg.effect = g !== 'read' ? g : /\b(?:migrate|rollback|seed|run)\w*\b/.test(parsed.words[1]) ? 'change' : 'run';
    if (seg.effect !== 'run') seg.scope = 'env';
  }
}

/** `ssh [flags] host [flags] command`. The command is read as if typed there. */
function readSsh(ctx: Ctx, index: number, args: Tok[], heredoc: string | null): void {
  const seg = ctx.segments[index]!;
  const note = (f: string, v: string) => { (seg.options[f] ??= []).push(v); };
  seg.scope = 'remote';
  let i = skipFlags(args, 0, SSH_VALUE, note);
  const target = args[i]?.text;
  if (!target) { seg.effect = 'unknown'; return; }
  seg.positionals = [target];
  seg.hosts.push(lc(target.slice(target.lastIndexOf('@') + 1).replace(/^ssh:\/\//, '').replace(/:\d+$/, '')));
  i = skipFlags(args, i + 1, SSH_VALUE, note);
  let command = quoteJoin(args.slice(i).map((a) => a.text)) || heredoc || '';
  const user = /^(?:ssh:\/\/)?([\w.-]+)@/.exec(target)?.[1];
  // `ssh git@github.com` only says who you are; `ssh dokku@host apps:destroy x` talks to dokku itself.
  if (user === 'git' && !command) { seg.effect = 'read'; return; }
  if (user === 'dokku' && command) command = `dokku ${command}`;
  inner(ctx, index, command, 'unknown');
  if (has(seg, '-O') && !command) { seg.effect = 'read'; seg.scope = 'local'; }
}

function readTasks(seg: Draft, program: string, args: Tok[]): void {
  const parsed = plain(seg, args, MAKE_VALUE);
  seg.effect = 'run';
  seg.scope = 'unknown';
  const dir = vals(seg, '-C', '--directory', '--working-directory', '--dir')[0];
  if (dir) seg.cwd = joinCwd(seg.cwd, dir);
  for (const w of [...parsed.words, ...(parsed.rest ?? [])]) {
    const m = ASSIGNMENT.exec(w);
    if (m) seg.env[m[1]!] = m[2]!;
    else seg.positionals.push(w);
  }
  if (has(seg, '-n', '--just-print', '--dry', '--list', '-l', '--summary', '-p', '--tasks', '--show', '--choose', '-T', '--list-all') && !vals(seg, '-p').length) seg.inert = true;
  const first = seg.positionals[0] ?? '';
  const settle = (effect: CommandEffect, scope: CommandScope) => { seg.effect = effect; seg.scope = scope; seg.subcommand = [first]; seg.positionals = seg.positionals.slice(1); };
  if (program === 'nx' || program === 'turbo' || program === 'moon') {
    // `nx run web:build`, `turbo run build --filter web`: the task is the word after `run`.
    if (first === 'run') seg.positionals = seg.positionals.slice(1);
    else if (first === 'affected' || first === 'run-many') {
      const targets = vals(seg, '-t', '--target', '--targets').flatMap((t) => t.split(',')).filter(Boolean);
      if (targets.length > 0) seg.positionals = [...targets, ...seg.positionals.slice(1)];
      else { seg.effect = 'read'; seg.scope = 'local'; }
    } else if (first === 'release') {
      const sub = seg.positionals[1];
      if (sub === 'publish' || (!sub && !has(seg, '--skip-publish'))) { seg.effect = 'deploy'; seg.scope = 'remote'; } else { seg.effect = 'change'; seg.scope = 'local'; }
    } else if (/^(?:graph|show|ls|list|report|format:check|print-affected|affected:(?:graph|apps|libs|test|lint|build)|daemon|query|check|prune|login|link|unlink|logout|boundaries|scan|docs|bin)$/.test(first)) { seg.effect = 'read'; seg.scope = 'local'; }
    else if (/^(?:g|generate|migrate|reset|init|add|import|sync|gen|format:write|format)$/.test(first)) { seg.effect = 'change'; seg.scope = 'local'; }
  } else if (program === 'bazel' || program === 'buck2' || program === 'buck' || program === 'pants') {
    if (/^(?:test|query|cquery|aquery|info|version|help|coverage|print_action|dump|analyze-profile|lint|check|list|dependencies|dependents|peek|targets|audit|log|roots|paths)$/.test(first)) settle('read', 'local');
    else if (/^(?:build|clean|fetch|sync|shutdown|mod|package|fmt|tailor|generate-lockfiles|export|kill)$/.test(first)) settle(first === 'clean' ? 'destroy' : 'change', 'local');
    else if (first === 'publish') settle('deploy', 'remote');
  } else if (program === 'rush') {
    if (first === 'publish') settle('deploy', 'remote');
    else if (/^(?:list|check|scan|version)$/.test(first)) settle('read', 'local');
    else if (/^(?:install|update|build|rebuild|purge|unlink|link|add|change|init|setup|remove|deploy)$/.test(first)) settle('change', 'local');
  } else if (program === 'earthly' && has(seg, '--push')) { seg.effect = 'deploy'; seg.scope = 'remote'; }
  else if (program === 'fab') for (const h of vals(seg, '-H', '--hosts').flatMap((v) => v.split(','))) if (h) seg.hosts.push(lc(h.slice(h.lastIndexOf('@') + 1).replace(/:\d+$/, '')));
}

const RCLONE_LOCAL = /^(?:\.|\/|~|[A-Za-z]:[\\/])|^[^:]*$/;

function readCopy(ctx: Ctx, seg: Draft, args: Tok[], lexed: Lexed): void {
  const p = seg.program;
  const value = p === 'rsync'
    ? new Set(['-e', '--rsh', '--exclude', '--include', '--exclude-from', '--files-from', '--rsync-path', '--filter', '--chmod', '--chown', '--bwlimit', '--port', '--password-file', '--log-file', '--out-format', '--link-dest', '--backup-dir', '--compare-dest', '--partial-dir', '--timeout'])
    : p === 'rclone' ? new Set(['--config', '--exclude', '--include', '--filter', '--filter-from', '--exclude-from', '--files-from', '--transfers', '--checkers', '--bwlimit', '--log-file', '--log-level', '--max-age', '--min-age', '--backup-dir', '--suffix', '-o', '--retries', '--tpslimit', '--max-delete'])
      : p === 'lftp' ? new Set(['-e', '-c', '-u', '-p', '-f']) : new Set(['-i', '-P', '-o', '-F', '-J', '-S', '-c', '-l', '-b', '-u', '-p', '-pw']);
  const parsed = plain(seg, args, value);
  seg.positionals = [...parsed.words, ...(parsed.rest ?? [])];
  const isRemote = (w: string) => /^[^\\/\s]+:/.test(w) && !/^[A-Za-z]:[\\/]/.test(w);
  for (const w of seg.positionals) if (isRemote(w) && !w.includes('://') && p !== 'rclone') seg.hosts.push(lc(w.slice(0, w.indexOf(':')).replace(/^.*@/, '')));
  if (p === 'rclone') {
    const verb = lc(seg.positionals[0] ?? '');
    seg.subcommand = verb ? [verb] : [];
    seg.positionals = seg.positionals.slice(1);
    const dest = seg.positionals[seg.positionals.length - 1] ?? '';
    seg.scope = 'remote';
    if (verb === 'config' || verb === 'version' || verb === 'listremotes' || verb === 'genautocomplete' || verb === 'obscure') { seg.scope = 'local'; seg.effect = verb === 'config' && !/^(?:show|file|dump|paths|redacted)$/.test(seg.positionals[0] ?? '') ? 'change' : 'read'; return; }
    if (/^(?:copy|copyto|copyurl|sync|bisync|move|moveto)$/.test(verb)) {
      const takes = verb.startsWith('move') && seg.positionals.length > 1 && !RCLONE_LOCAL.test(seg.positionals[0]!);
      if (verb !== 'bisync' && RCLONE_LOCAL.test(dest)) { seg.effect = takes ? 'destroy' : 'read'; return; }
      seg.effect = verb === 'sync' ? 'destroy' : 'change';
      return;
    }
    seg.effect = /^(?:delete|deletefile|purge|rmdir|rmdirs|cleanup|dedupe)$/.test(verb) ? 'destroy' : /^(?:mkdir|touch|rcat|settier|link|backend|rc|serve|setmeta)$/.test(verb) ? 'change' : 'read';
    if (has(seg, '-n')) seg.inert = true;
    return;
  }
  if (p === 'rsync' && Object.keys(seg.options).some((f) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(f))) seg.inert = true;
  if (p === 'sftp' || p === 'psftp' || p === 'lftp' || p === 'ftp') {
    // The commands come on standard input, from `-b file` or in `-e`.
    const host = seg.positionals.find((w) => !w.startsWith('-')) ?? '';
    if (host) seg.hosts.push(lc(host.replace(/^[a-z]+:\/\//i, '').replace(/^.*@/, '').replace(/[:/].*$/, '')));
    seg.scope = seg.hosts.length > 0 && seg.hosts.every(isLocalHost) ? 'local' : 'remote';
    const script = p === 'lftp' ? vals(seg, '-e', '-c').join('\n') || lexed.heredoc : lexed.heredoc;
    if (script == null || script === '') { seg.effect = p === 'sftp' && /:/.test(host.replace(/^.*@/, '')) && !has(seg, '-b') ? 'read' : lexed.inputs.length > 0 || has(seg, '-b') ? 'change' : 'unknown'; return; }
    const verbs = script.split(/[\n;]/).map((l) => lc(l.trim()).replace(/^[-@]/, '')).filter(Boolean);
    seg.effect = verbs.some((v) => /^(?:rm|mrm|rmdir|delete|mdelete|del)\b|--delete\b/.test(v)) ? 'destroy'
      : verbs.some((v) => /^(?:put|mput|reput|mkdir|rename|chmod|chown|ln|symlink|append|send|mv)\b|^mirror\b.*(?:\s-r|--reverse)/.test(v)) ? 'change' : 'read';
    return;
  }
  const last = seg.positionals[seg.positionals.length - 1] ?? '';
  const anyRemote = seg.positionals.some(isRemote);
  if (!anyRemote) {
    seg.scope = p === 'scp' || p === 'rsync' ? 'local' : 'remote';
    seg.effect = p === 'rsync' && has(seg, '--delete', '--delete-after', '--delete-excluded', '--del') ? 'destroy' : 'change';
  } else {
    seg.scope = seg.hosts.length > 0 && seg.hosts.every(isLocalHost) ? 'local' : 'remote';
    seg.effect = isRemote(last) ? (has(seg, '--delete', '--delete-after', '--delete-excluded', '--delete-before', '--del') ? 'destroy' : 'change') : has(seg, '--remove-source-files') ? 'destroy' : 'read';
  }
}

function readJava(ctx: Ctx, index: number, args: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const jar = args.findIndex((a) => /\.jar$/.test(a.text));
  if (args.some((a) => /^--?version$/.test(a.text))) { seg.effect = 'read'; seg.scope = 'local'; return; }
  // `java -jar flyway.jar migrate`: the tool is in the name of the file.
  const tool = jar >= 0 ? /^([a-z]{3,}(?:-(?:cli|commandline))?)/.exec(baseName(args[jar]!.text))?.[1]?.replace(/-(?:cli|commandline)$/, '') : undefined;
  if (tool && specOf(tool)) { seg.program = tool; readTool(ctx, index, tool, args.slice(jar + 1), lexed); return; }
  runScript(seg, jar >= 0 ? args[jar]!.text : 'java', jar >= 0 ? args.slice(jar + 1) : args);
}

function readInterpreter(ctx: Ctx, index: number, program: string, args: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const grade = (code: string) => {
    seg.effect = gradeCode(code);
    seg.scope = codeScope(code, urlHosts(code));
    const lines = ctx.depth < 3 ? shellCalls(code) : [];
    if (lines.length === 0) return;
    const before = seg.effect;
    inner(ctx, index, lines.join('\n'), before);
    seg.effect = strongest([before, seg.effect])!;
  };
  const flag = INTERPRETERS[program]!;
  const takesValue = new Set(['-r', '--require', '--loader', '--import', '--env-file', '--config', '-W', '-X', '-I', '--conditions', '--max-old-space-size', '--input-type']);
  if (program === 'php') { takesValue.delete('-r'); takesValue.add('-d'); takesValue.add('-c'); }
  if (program === 'ruby') takesValue.clear();
  // Only before the first plain word: later `-c` and `-e` belong to the script.
  const stop = skipFlags(args, 0, takesValue);
  const inlineFlag = (a: Tok) => a.text === flag || (program === 'node' && /^(?:-p|--eval|--print|-pe)$/.test(a.text)) || (program === 'ruby' && /^-[a-z]*e$/.test(a.text)) || (program === 'perl' && /^-[a-z]*e$/i.test(a.text)) || (program === 'python' && /^-[a-zA-Z]*c$/.test(a.text));
  const at = args.findIndex((a, i) => i <= stop && inlineFlag(a));
  if (at >= 0 && args[at + 1] && !args.slice(0, at).some((a) => a.text === '-m')) {
    grade(args[at + 1]!.text);
    seg.positionals = args.slice(at + 2).map((a) => a.text);
    if (program === 'perl' && args.some((a) => /^-[a-z]*i/.test(a.text))) { seg.effect = 'change'; seg.scope = 'local'; }
    return;
  }
  if (args.length === 1 && /^(?:-V|-v|--version)$/.test(args[0]!.text)) { seg.effect = 'read'; seg.scope = 'local'; return; }
  if (program === 'python') {
    const m = args.findIndex((a, i) => a.text === '-m' && i <= stop);
    const moduleTok = m >= 0 ? args[m + 1] : undefined;
    if (moduleTok) {
      const tool = canonical(moduleTok.text);
      if (PYTHON_MODULES.has(moduleTok.text) || known(tool) || known(tool.replace(/_/g, '-'))) {
        if (LOCAL_PYTHON_MODULES.has(moduleTok.text)) {
          seg.effect = /^(?:venv|build|virtualenv|ensurepip)$/.test(moduleTok.text) ? 'change' : 'read';
          seg.scope = 'local';
          seg.subcommand = ['-m', moduleTok.text];
          seg.positionals = args.slice(m + 2).map((a) => a.text);
          return;
        }
        readProgram(ctx, index, known(tool) ? moduleTok : word(moduleTok.text.replace(/_/g, '-')), args.slice(m + 2), lexed);
        return;
      }
      runScript(seg, moduleTok.text, args.slice(m + 2));
      return;
    }
  }
  if (program === 'php' && args[0]?.text === '-l') { seg.effect = 'read'; seg.scope = 'local'; return; }
  if (program === 'php' && args[0]?.text === '-S') { seg.effect = 'run'; seg.scope = 'local'; return; }
  let rest = args;
  if (program === 'deno') {
    const verb = args[0]?.text ?? '';
    if (/^(?:test|fmt|lint|check|info|doc|bench|types|--version)$/.test(verb)) { seg.effect = 'read'; seg.scope = 'local'; seg.subcommand = [verb]; return; }
    if (/^(?:deploy|publish)$/.test(verb)) { seg.effect = 'deploy'; seg.scope = 'remote'; seg.subcommand = [verb]; return; }
    if (verb === 'task') { seg.effect = 'run'; seg.positionals = args.slice(1).map((a) => a.text); seg.subcommand = ['task']; return; }
    if (verb === 'run') rest = args.slice(1);
    else if (verb && !SCRIPT_EXT.test(verb)) { seg.effect = 'change'; seg.scope = 'local'; seg.subcommand = [verb]; return; }
  }
  const i = skipFlags(rest, 0, takesValue, (f, v) => { (seg.options[f] ??= []).push(v); });
  if (program === 'node' && rest.some((a) => a.text === '--test' || a.text === '--check')) { seg.effect = 'read'; seg.scope = 'local'; return; }
  const file = rest[i];
  if (file && file.text !== '-') {
    const base = baseName(file.text).replace(/\.php$/, '');
    const more = rest.slice(i + 1);
    if (base === 'manage.py' || base === 'artisan') { seg.program = base; readFramework(ctx, index, base, more, lexed.heredoc); return; }
    if (CONSOLES.has(base)) { seg.program = base; readFramework(ctx, index, base, more, lexed.heredoc); return; }
    // `php vendor/bin/dep deploy`, `node node_modules/.bin/prisma migrate deploy`, `ruby bin/rails db:drop`
    if (/(?:^|[\\/])\.?bin[\\/][^\\/]+$|\.phar$/.test(file.text) && known(canonical(file.text))) { readProgram(ctx, index, file, more, lexed); return; }
    runScript(seg, file.text, more);
    return;
  }
  if (lexed.heredoc) { grade(lexed.heredoc); return; }
  seg.effect = 'run';
}

function readFramework(ctx: Ctx, index: number, program: string, args: Tok[], heredoc: string | null): void {
  const seg = ctx.segments[index]!;
  const parsed = plain(seg, args, new Set(['-c', '--command', '-e', '--environment', '--env', '--settings', '--execute', '--database', '-d', '--path', '--class', '--seeder', '--app', '--fixture', '--email', '--connection', '--em']));
  const words = [...parsed.words, ...(parsed.rest ?? [])];
  // `rake db:migrate RAILS_ENV=production`
  const plainWords: string[] = [];
  for (const w of words) {
    const m = ASSIGNMENT.exec(w);
    if (m && !/\s/.test(m[1]!)) seg.env[m[1]!] = m[2]!;
    else plainWords.push(w);
  }
  const task = plainWords[0] ?? (has(seg, '-T', '--tasks') ? '-T' : '');
  seg.subcommand = task ? [lc(task)] : [];
  seg.positionals = plainWords.slice(1);
  seg.scope = LOCAL_FRAMEWORK_TASKS.has(lc(task)) ? 'local' : 'env';
  const code = task === 'runner' || task === 'r' ? plainWords[1] ?? heredoc
    : task === 'shell' || task === 'shell_plus' ? vals(seg, '-c', '--command')[0] ?? heredoc
      : task === 'tinker' ? vals(seg, '--execute')[0] ?? heredoc
        : task === 'c' || task === 'console' ? heredoc : null;
  if (code && !SCRIPT_EXT.test(code)) { seg.effect = gradeAppCode(code); return; }
  if (code) { seg.effect = 'run'; return; }
  if (task === 'dbshell' || (task === 'db' && program === 'artisan') || task === 'dbconsole') {
    const sql = vals(seg, '-c')[0] ?? (parsed.rest?.includes('-c') ? parsed.rest[parsed.rest.indexOf('-c') + 1] : null) ?? heredoc;
    seg.sql = sql ?? null;
    seg.effect = sql ? gradeSql(sql) : (Object.hasOwn(seg.options, '<') ? 'change' : 'read');
    return;
  }
  if (/(?:^|:)(?:query:sql|run-sql|query|db:query)$/.test(lc(task)) && plainWords.slice(1).some(looksLikeSql)) {
    // `bin/console doctrine:query:sql "DELETE …"`
    seg.sql = plainWords.slice(1).find(looksLikeSql)!;
    seg.effect = gradeSql(seg.sql);
    return;
  }
  if (has(seg, '--plan', '--check', '--pretend', '--dump-sql') && !has(seg, '--force')) { seg.effect = 'read'; return; }
  if (!task || task.startsWith('-')) { seg.effect = 'read'; seg.scope = 'local'; return; }
  if (program === 'rails' || program === 'rake') {
    // `rails db:drop db:create`: every word may be a task.
    const all = plainWords.filter((w, i) => i === 0 || /^[a-z][\w]*(?::[\w]+)+(?:\[.*)?$/.test(w)).map((w) => frameworkTask(program, w));
    const worst = all.reduce((a, b) => (EFFECT_STRENGTH[b.effect] > EFFECT_STRENGTH[a.effect] ? b : a));
    seg.effect = worst.effect;
    seg.scope = worst.scope;
    return;
  }
  const verdict = frameworkTask(program, task);
  seg.effect = verdict.effect;
  seg.scope = verdict.scope;
}

const MIGRATES = /^(?:migrations?|doctrine:migrations|doctrine:schema|doctrine:database|doctrine:fixtures|setup|db|schema)(?::|$)/;

/** One task of a framework's console. */
function frameworkTask(program: string, task: string): { effect: CommandEffect; scope: CommandScope } {
  const bare = taskName(task);
  const scope: CommandScope = LOCAL_FRAMEWORK_TASKS.has(bare) ? 'local' : 'env';
  if ((program === 'rake' || program === 'rails') && /^release(?::|$)/.test(bare)) return { effect: 'deploy', scope: 'remote' };
  if (Object.hasOwn(FRAMEWORK_TASKS, bare)) return { effect: FRAMEWORK_TASKS[bare]!, scope };
  if (/^db:(?:migrate|rollback|seed|schema|structure|setup|create|prepare|forward|fixtures|encryption)/.test(bare)) return { effect: 'change', scope };
  if (/^(?:make|generate|g|new|bake|stub|vendor|assets|debug:|lint:|lang:|translation|config:dump|secrets:(?:list|generate))(?::|$)/.test(bare)) return { effect: /^(?:debug:|lint:|secrets:list)/.test(bare) ? 'read' : 'change', scope: 'local' };
  if (CONSOLES.has(program)) {
    if (/^(?:list|help|about|routes?|route:list|router:match|completion|env|namespaces)$/.test(bare) || /^(?:debug|lint):/.test(bare)) return { effect: 'read', scope: 'local' };
    if (/(?:^|:)(?:status|list|show|up-to-date|current|latest|validate|check|info|describe|history|new|mapping:info|stats|failed:show|diff)$/.test(bare)) return { effect: /:diff$/.test(bare) ? 'change' : 'read', scope: /:diff$/.test(bare) ? 'local' : 'env' };
    if (/(?:drop|purge|fresh|refresh|reset|delete|remove|flush|uninstall|truncate|wipe|clear-all|remove-all|failed:remove)$/.test(bare)) return { effect: 'destroy', scope: 'env' };
    if (/^cache:|^assets?:|^assetic|^importmap|^sass:|^tailwind:/.test(bare)) return { effect: 'change', scope: 'local' };
    if (MIGRATES.test(bare) || /(?:migrate|rollback|execute|up|down|redo|create|update|load|import|consume|retry|upgrade|install|enable|disable|run|set|sync|reindex|compile|seed|apply|deploy|publish|send|rebuild|restore|backup|activate|add|promote|unlock|lock|warmup|warm|clean|clear|flush|stop-workers)$/.test(bare)) return { effect: 'change', scope: 'env' };
  }
  // The project's own task: what it does is not in the text.
  return { effect: 'run', scope: 'env' };
}

function readPackageManager(seg: Draft, program: string, args: Tok[]): void {
  const value = new Set(PKG_VALUE);
  if (program === 'npm') value.add('-w');
  const parsed = parseArgs(args, value, new Map(), (w) => PKG_CHANGE.has(w) || PKG_READ.has(w));
  merge(seg, parsed.options);
  const dir = vals(seg, '--prefix', '--dir', '-C', '--cwd')[0];
  if (dir) seg.cwd = joinCwd(seg.cwd, dir);
  let words = parsed.words;
  if (program === 'yarn' && words[0] === 'workspace') { if (words[1]) seg.options['--workspace'] = [words[1]]; words = words.slice(2); }
  if ((words[0] === 'workspaces' && words[1] !== 'list' && words[1] !== 'focus' && words[1] !== 'info') || words[0] === 'recursive') words = words.slice(1).filter((w) => w !== 'foreach');
  // `yarn npm publish`, `bun pm ls`
  if (program === 'yarn' && words[0] === 'npm' && words[1]) words = words.slice(1).map((w, i) => (i === 0 && w === 'tag' ? 'dist-tag' : w));
  const verb = lc(words[0] ?? '');
  const extra = parsed.rest ?? [];
  if (!verb) {
    seg.scope = 'local';
    seg.effect = program === 'yarn' && !has(seg, '--version', '-v') ? 'change' : 'read';
    return;
  }
  const isRun = verb === 'run' || verb === 'run-script' || verb === 'rum' || verb === 'urn';
  const alias = program === 'npm' && (verb === 't' || verb === 'tst') ? 'test' : verb;
  const lifecycle = ['test', 'start', 'stop', 'restart'].includes(alias);
  if (program === 'bun' && (verb === 'build' || verb === 'test')) { seg.subcommand = [verb]; seg.positionals = [...words.slice(1), ...extra]; seg.scope = 'local'; seg.effect = verb === 'build' ? 'change' : 'read'; return; }
  if (isRun || lifecycle || !(PKG_CHANGE.has(verb) || PKG_READ.has(verb) || Object.hasOwn(PKG_REMOTE, verb))) {
    const name = isRun ? words[1] : lifecycle ? alias : words[0];
    if (!name) { seg.effect = 'read'; seg.scope = 'local'; seg.subcommand = ['run']; return; }
    if (program === 'bun' && (SCRIPT_EXT.test(name) || /^\.\.?\//.test(name))) { runScript(seg, name, []); seg.positionals.push(...words.slice(isRun ? 2 : 1), ...extra); return; }
    seg.effect = 'run';
    seg.scope = 'unknown';
    seg.subcommand = ['run', name];
    seg.positionals = [...words.slice(isRun ? 2 : 1), ...extra];
    // Arguments after `--` belong to the script: read their options too.
    if (extra.length > 0) merge(seg, parseArgs(extra.map((text) => word(text, /\s/.test(text))), new Set(), new Map(), () => false).options);
    return;
  }
  seg.subcommand = [verb];
  seg.positionals = words.slice(1);
  const next = lc(words[1] ?? '');
  if (Object.hasOwn(PKG_REMOTE, verb)) {
    seg.effect = PKG_REMOTE[verb]!;
    seg.scope = 'remote';
    if (verb !== 'publish' && verb !== 'unpublish' && verb !== 'deprecate' && (/^(?:ls|list|get|info|l)$/.test(next) || (verb === 'access' && next === 'ls-packages'))) seg.effect = 'read';
    else if (/^(?:rm|remove|revoke|delete|destroy)$/.test(next) && verb !== 'publish') seg.effect = 'destroy';
    return;
  }
  seg.scope = 'local';
  seg.effect = PKG_READ.has(verb) ? 'read' : 'change';
  if (/^(?:config|cache|pkg|store|env|plugin|patch|trust|workspaces)$/.test(verb) && /^(?:get|list|ls|verify|dir|status|path|)$/.test(next)) seg.effect = 'read';
  if (verb === 'audit' && (next === 'fix' || has(seg, '--fix'))) seg.effect = 'change';
  if (verb === 'pm') seg.effect = /^(?:cache|trust|untrusted|migrate|version|pack|pkg)$/.test(next) ? (next === 'untrusted' ? 'read' : 'change') : 'read';
  if (verb === 'version' && !words[1] && program !== 'yarn') seg.effect = 'read';
  if (verb === 'version' && program === 'npm' && words[1]) seg.effect = 'change';
}

const FILE_DB = new Set(['sqlite3', 'sqlite', 'litecli', 'duckdb', 'chdb']);
/** Clients where `-h` is not the host, or where the first word is. */
const HOST_IS_WORD = new Set(['cqlsh']);
const HOST_VARS = /^(?:PGHOST|PGHOSTADDR|MYSQL_HOST|REDIS_HOST|SNOWSQL_HOST|CLICKHOUSE_HOST)$/;

const hostOf = (value: string): string | null => {
  const h = lc(value.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]*@/, '').replace(/^tcp:/, '').replace(/[,;\\/].*$/, '').replace(/:\d+$/, ''));
  return h && !/[$\s'"(]/.test(h) && !h.includes('.sock') ? h : null;
};
const scopeOfHosts = (hosts: string[], none: CommandScope): CommandScope => (hosts.length === 0 ? none : hosts.every(isLocalHost) ? 'local' : 'remote');

function readDatabase(seg: Draft, program: string, args: Tok[], lexed: Lexed): void {
  const mysqlish = /^(?:mysql|mycli|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlsh|mysqlshow|mysqlslap|mysql_upgrade|mysqlpump)$/.test(program);
  const redis = program === 'redis-cli';
  const value = new Set(mysqlish ? MYSQL_VALUE : redis ? REDIS_VALUE : DB_VALUE);
  if (program === 'pg_dump' || program === 'pg_dumpall') value.delete('-c');
  if (/^(?:beeline|snow|snowsql)$/.test(program)) { value.delete('-h'); value.delete('-i'); }
  if (/^(?:clickhouse|clickhouse-client|trino|presto)$/.test(program)) value.delete('-f');
  // `-tAc "select 1"`, `-Nse "…"`: letters given together, the last one with the value.
  const toks: Tok[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!;
    const m = !redis && !t.quoted ? /^-([A-Za-z]{2,6})$/.exec(t.text) : null;
    const lastFlag = m ? `-${m[1]![m[1]!.length - 1]}` : '';
    if (mysqlish && !t.quoted && /^-p[^=\s]/.test(t.text) && !/^-p(?:ort|assword|ipe|lugin)/.test(t.text)) { toks.push(word(`-p=${t.text.slice(2)}`)); continue; }
    if (m && !value.has(t.text) && args[i + 1] && /^-[ceQqd]$/.test(lastFlag) && value.has(lastFlag) && !/^-(?:p|h|U|d|P|S|D|u)/.test(t.text)) { toks.push(word(t.text.slice(0, -1)), word(lastFlag)); } else toks.push(t);
  }
  const parsed = plain(seg, toks, value);
  let words = [...parsed.words, ...(parsed.rest ?? [])];
  if (redis) {
    seg.subcommand = words[0] ? [lc(words[0])] : [];
    seg.positionals = words.slice(1);
    const looks = has(seg, '--scan', '--stat', '--bigkeys', '--latency', '--latency-history', '--memkeys', '--hotkeys', '--rdb', '--ldb', '--intrinsic-latency');
    seg.effect = has(seg, '--cluster') ? (/^(?:check|info|help)$/.test(vals(seg, '--cluster')[0] ?? words[0] ?? '') ? 'read' : 'change')
      : words.length > 0 ? gradeRedis(words.map((w) => (/\s/.test(w) ? JSON.stringify(w) : w)).join(' ')) : looks ? 'read' : has(seg, '--eval') ? 'run' : has(seg, '--pipe') ? 'change' : 'unknown';
  } else seg.positionals = words;

  const hostFlags = ['--host', '-S', '--server', '-ServerInstance', '--uri', '--url', '--connection', ...(program === 'cypher-shell' || program === 'mongosh' ? ['-a'] : []), ...(/^(?:beeline|snow|snowsql)$/.test(program) ? [] : ['-h', '-u'].slice(0, mysqlish || program !== 'usql' ? 1 : 2))];
  for (const v of vals(seg, ...hostFlags)) { const h = v.startsWith('/') ? null : hostOf(v); if (h && (!/^--(?:uri|url|connection)$/.test(v) || v.includes('://'))) seg.hosts.push(h); }
  for (const w of [...words, ...vals(seg, '-d', '--dbname')]) for (const m of w.matchAll(/(?:^|[\s;])(?:host|hostaddr|server|data source)=([^\s;]{1,255})/gi)) { const h = hostOf(m[1]!); if (h) seg.hosts.push(h); }
  if (HOST_IS_WORD.has(program) && words[0]) { const h = hostOf(words[0]); if (h) seg.hosts.push(h); }
  // `mongosh db.acme.io:27017/shop`
  if (program === 'mongosh' && words[0] && /^[\w.-]+:\d+(?:\/|$)|^[\w-]+(?:\.[\w-]+)+\//.test(words[0])) { const h = hostOf(words[0]); if (h) seg.hosts.push(h); }
  for (const [k, v] of Object.entries(seg.env)) if (HOST_VARS.test(k)) { const h = hostOf(v); if (h) seg.hosts.push(h); }
  const hosts = [...seg.hosts, ...urlHosts([...args.map((a) => a.text.replace(/\bjdbc:/g, '')), ...Object.values(seg.env)].join('\n'))];
  if (/jdbc:[a-z0-9]+:\/\//.test(args.map((a) => a.text).join(' '))) seg.hosts.push(...hosts.filter((h) => !seg.hosts.includes(h)));
  seg.scope = FILE_DB.has(program) ? 'local' : scopeOfHosts(hosts, /^(?:snow|snowsql|databricks|athenacli)$/.test(program) ? 'remote' : 'env');
  if (program === 'duckdb' && words.some((w) => /^md:/.test(w))) seg.scope = 'remote';
  if (redis) return;

  if (program === 'mysqladmin') {
    const verb = words.map(lc);
    seg.subcommand = verb.slice(0, 1);
    seg.positionals = words.slice(1);
    seg.effect = verb.includes('drop') ? 'destroy' : verb.some((v) => /^(?:create|password|flush-|kill|shutdown|reload|refresh|start-|stop-)/.test(v)) ? 'change' : 'read';
    return;
  }
  if (program === 'pg_restore') { seg.effect = has(seg, '-l', '--list') || (has(seg, '-f', '--file') && !has(seg, '-d', '--dbname')) ? 'read' : has(seg, '-c', '--clean') ? 'destroy' : 'change'; return; }
  if (program === 'mongorestore' || program === 'mongoimport') { seg.effect = has(seg, '--drop') ? 'destroy' : 'change'; if (has(seg, '--dryRun')) seg.inert = true; return; }
  if (program === 'bcp') { const way = words.find((w) => /^(?:in|out|queryout|format)$/.test(w)); seg.effect = way === 'in' ? 'change' : 'read'; return; }
  if (Object.hasOwn(DB_TOOLS, program) && DB_TOOLS[program] !== 'unknown') { seg.effect = DB_TOOLS[program]!; return; }
  if (program === 'mongosh') {
    const code = vals(seg, '--eval')[0] ?? lexed.heredoc;
    seg.effect = code ? gradeMongo(code) : words.some((w) => /\.js$/.test(w)) || lexed.inputs.length > 0 ? 'change' : 'unknown';
    return;
  }
  // `snow sql -q "…"`, `cockroach sql -e "…"`: the client has verbs of its own.
  const spec = specOf(program);
  if (program === 'snow' || program === 'cockroach' || spec) {
    const verb = lc(words[0] ?? '');
    if (/^(?:sql|query)$/.test(verb)) { seg.subcommand = [verb]; words = words.slice(1); seg.positionals = words; } else if (verb && !looksLikeSql(words[0]!) && /^[a-z][a-z-]*$/.test(verb)) {
      const path = genericPath(words);
      if (path) {
        seg.subcommand = words.slice(0, path.length).map(lc);
        seg.positionals = words.slice(path.length);
        seg.effect = path.effect;
        if (/^(?:start|start-single-node|demo|init|connection|--version|version)$/.test(verb)) seg.scope = verb === 'init' ? seg.scope : 'local';
        return;
      }
    }
  }
  // `-c` is the connection for Snowflake's clients.
  const inline = vals(seg, ...(/^(?:snow|snowsql|sqlcmd)$/.test(program) ? [] : ['-c']), '--command', '-e', '--execute', '-Q', '-q', '--query', '-Query', '--statement');
  if (FILE_DB.has(program)) inline.push(...words.slice(1));
  else inline.push(...words.filter(looksLikeSql));
  if (lexed.heredoc) inline.push(lexed.heredoc);
  if (inline.length > 0) { seg.sql = inline.join(';\n'); seg.effect = program === 'cypher-shell' ? gradeCypher(seg.sql) : gradeInlineSql(seg.sql, program); return; }
  if (program === 'cypher-shell' && words.length > 0) { seg.effect = gradeCypher(words.join(' ')); return; }
  if (has(seg, '-l', '--list') || (has(seg, '--version', '-V') && words.length === 0)) { seg.effect = 'read'; return; }
  if (vals(seg, '-f', '--file', '-i', '--input', '-InputFile', '--queries-file').length > 0 || lexed.inputs.length > 0 || (/^(?:beeline|snow|snowsql|clickhouse-client|clickhouse|trino|presto)$/.test(program) && has(seg, '-f', '--file'))) { seg.effect = 'change'; return; }
  seg.effect = 'unknown';
}

/** The strongest of a list of Redis commands, one a line. */
function gradeRedis(text: string): CommandEffect {
  let worst: CommandEffect = 'read';
  const raise = (e: CommandEffect) => { if (EFFECT_STRENGTH[e] > EFFECT_STRENGTH[worst]) worst = e; };
  for (const line of text.split('\n')) {
    const [verb, sub = ''] = lc(line.trim()).split(/\s+/);
    if (!verb) continue;
    if (/^(?:eval|evalsha|fcall)$/.test(verb)) raise(/\b(?:flushall|flushdb|del|unlink)\b/i.test(line) ? 'destroy' : /\b(?:h?set|expire|incr|push|sadd|zadd)\b/i.test(line) ? 'change' : 'run');
    else if (REDIS_DESTROY.has(verb)) raise(verb === 'xgroup' && !/^(?:destroy|delconsumer)$/.test(sub) ? 'change' : 'destroy');
    else if (verb === 'config') raise(/^(?:set|rewrite|resetstat)$/.test(sub) ? 'change' : 'read');
    else if (verb === 'client') raise(/^(?:kill|pause|unblock|no-evict)$/.test(sub) ? 'change' : 'read');
    else if (verb === 'cluster') raise(/^(?:info|nodes|slots|shards|keyslot|countkeysinslot|getkeysinslot|links|myid|replicas|slaves|count-failure-reports|help)$/.test(sub) ? 'read' : /^(?:reset|forget|flushslots|delslots|delslotsrange)$/.test(sub) ? 'destroy' : 'change');
    else if (/^(?:slowlog|latency|memory|function|script|module|acl)$/.test(verb)) raise(/^(?:flush|delete|deluser|unload)$/.test(sub) ? 'destroy' : /^(?:reset|load|purge|restore|kill|setuser|save)$/.test(sub) ? 'change' : 'read');
    else if (!REDIS_READ.has(verb)) raise('change');
  }
  return worst;
}

function gradeInlineSql(sql: string, program: string): CommandEffect {
  if ((program === 'sqlite3' || program === 'sqlite') && /^\s*\.(?!import|restore|read)/.test(sql)) return 'read';
  if (program === 'cqlsh') return gradeSql(sql.replace(/^\s*describe\b/i, 'show'));
  return gradeSql(sql);
}

function gradeCypher(text: string): CommandEffect {
  const bare = text.replace(/'[^']*'|"[^"]*"/g, "''");
  if (/\b(?:detach\s{1,8}delete|delete|drop)\b/i.test(bare)) return 'destroy';
  return /\b(?:create|merge|set|remove|load\s{1,8}csv|grant|revoke|alter)\b/i.test(bare) ? 'change' : 'read';
}

function gradeMongo(code: string): CommandEffect {
  if (/\b(?:drop|dropDatabase|deleteMany|deleteOne|remove|dropIndex|dropIndexes|dropUser|dropRole|findOneAndDelete)\s{0,4}\(|\b(?:dropDatabase|drop|delete|dropIndexes)\s{0,4}["']?\s{0,4}:/.test(code)) return 'destroy';
  if (/\b(?:insert(?:One|Many)?|update(?:One|Many|User)?|replaceOne|bulkWrite|create(?:Index|Indexes|Collection|User|Role|View)|findOneAndUpdate|findOneAndReplace|findAndModify|renameCollection|grantRolesToUser|changeUserPassword|fsyncLock|shutdownServer|stepDown|reconfig|initiate|addShard|enableSharding|shardCollection|killOp|setFeatureCompatibilityVersion|setParameter|compact|collMod|resync)\b|\$out\b|\$merge\b|\brs\.(?:add|remove|freeze)\b/.test(code)) return 'change';
  return 'read';
}

function readHttp(seg: Draft, program: string, args: Tok[]): void {
  const parsed = plain(seg, args, CURL_VALUE);
  seg.positionals = [...parsed.words, ...(parsed.rest ?? [])];
  if (program === 'grpcurl') {
    // `grpcurl host:443 list`, `grpcurl -d '{}' host shop.Orders/CancelOrder`
    const host = hostOf(seg.positionals[0] ?? '');
    if (host) seg.hosts.push(host);
    const call = seg.positionals.slice(1).find((w) => { const at = Math.max(w.lastIndexOf('/'), w.lastIndexOf('.')); return at > 0 && /[\w.]/.test(w[at - 1]!) && /^\w+$/.test(w.slice(at + 1)); });
    const reads = !call || /^(?:list|describe)$/.test(seg.positionals[1] ?? '');
    seg.effect = reads ? 'read' : verbEffect(call.split(/[/.]/).pop()!) ?? 'change';
    seg.scope = scopeOfHosts(seg.hosts, 'remote');
    return;
  }
  let method = (vals(seg, '-X', '--request', '--method', '-Method')[0] ?? '').toUpperCase();
  for (const f of Object.keys(seg.options)) {
    const m = /^-[a-zA-Z]*X([A-Z]+)$/.exec(f);
    if (m) method = m[1]!;
  }
  if (/^(?:http|https|xh|xhs|httpie|curlie)$/.test(program)) {
    const first = seg.positionals[0] ?? '';
    if (/^[A-Z]{3,7}$/.test(first)) method = first;
    else if (!method && seg.positionals.slice(1).some((w) => /[^=:]:?=/.test(w) && !/==/.test(w))) method = 'POST';
  }
  const body = has(seg, ...CURL_BODY) || Object.keys(seg.options).some((f) => /^-[a-zA-Z]*d$/.test(f) && f.length > 2);
  if (!method) method = has(seg, '-T', '--upload-file') ? 'PUT' : body && !has(seg, '-G', '--get') ? 'POST' : 'GET';
  seg.effect = method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : method === 'DELETE' ? 'destroy' : 'change';
  // A GraphQL query travels by POST; only a mutation changes something.
  const payload = vals(seg, '-d', '--data', '--data-raw', '--data-binary', '--json', '-Body').join('\n');
  const paths = [...seg.positionals, ...vals(seg, '--url', '-Uri')];
  if (seg.effect === 'change' && payload && /["']query["']\s{0,4}:/.test(payload) && paths.some((w) => /graphql/i.test(w))) seg.effect = /["']query["']\s{0,4}:\s{0,4}["']\s{0,20}mutation\b/i.test(payload) ? 'change' : 'read';
  // Searching is a POST in some APIs.
  else if (method === 'POST' && paths.some((w) => /\/(?:_search|_count|_msearch|_analyze|_explain|_validate\/query|_mget|_field_caps|_sql|query_range)(?:[?]|$)/.test(w))) seg.effect = 'read';
  const sql = method !== 'GET' ? [payload, ...paths].map((t) => t.trim()).find(looksLikeSql) : undefined;
  if (sql) { seg.sql = sql; seg.effect = gradeSql(sql); }
  const hosts = urlHosts(args.map((a) => a.text).join('\n'));
  for (const w of paths) {
    // `curl localhost:3000/health`, `curl api.acme.com/x`
    const m = /^([a-z0-9][a-z0-9.-]*\.[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/|\?|$)/i.exec(w);
    if (m) hosts.push(lc(m[1]!));
    if (/^:\d+(?:\/|$)/.test(w)) hosts.push('localhost');
  }
  seg.hosts.push(...hosts);
  seg.scope = hosts.length > 0 && hosts.every(isLocalHost) ? 'local' : 'remote';
}

/** Kafka's own scripts take their verb as a flag. */
function readKafka(seg: Draft, program: string, args: Tok[]): void {
  seg.program = program;
  const parsed = plain(seg, args, new Set('--bootstrap-server --broker-list --zookeeper --topic --group --command-config --config-file --partitions --replication-factor --config --add-config --delete-config --entity-type --entity-name --offset-json-file --reassignment-json-file --topics-to-move-json-file --max-messages --timeout-ms --producer.config --consumer.config --property --to-offset --to-datetime --bootstrap-controller --principal --allow-principal --operation --files --num-records --record-size --throughput --election-type'.split(' ')));
  seg.positionals = [...parsed.words, ...(parsed.rest ?? [])];
  for (const v of vals(seg, '--bootstrap-server', '--broker-list', '--zookeeper', '--bootstrap-controller', '--bootstrap-servers')) for (const part of v.split(',')) { const h = hostOf(part); if (h) seg.hosts.push(h); }
  let effect: CommandEffect = 'read';
  if (program === 'zookeeper-shell') {
    const h = hostOf(seg.positionals[0] ?? '');
    if (h) seg.hosts.push(h);
    const verb = lc(seg.positionals[1] ?? '');
    effect = /^(?:delete|deleteall|rmr|delquota)$/.test(verb) ? 'destroy' : /^(?:create|set|setacl|setquota|reconfig|sync)$/.test(verb) ? 'change' : verb ? 'read' : 'unknown';
  } else if (program === 'kafka-delete-records' || (program === 'kafka-streams-application-reset' && !has(seg, '--dry-run'))) effect = 'destroy';
  else if (program === 'kafka-consumer-groups' || program === 'kafka-share-groups') effect = has(seg, '--delete', '--delete-offsets') ? 'destroy' : has(seg, '--reset-offsets') && has(seg, '--execute') ? 'change' : 'read';
  else if (program === 'kafka-reassign-partitions') effect = has(seg, '--execute', '--cancel') ? 'change' : 'read';
  else if (/producer|leader-election|mirror-maker|kafka-storage|run-class/.test(program)) effect = 'change';
  else if (program === 'kafka-acls') effect = has(seg, '--remove') ? 'destroy' : has(seg, '--add') ? 'change' : 'read';
  else if (has(seg, '--delete')) effect = 'destroy';
  else if (has(seg, '--alter', '--create', '--add', '--upgrade', '--downgrade', '--unregister') || /^(?:upgrade|downgrade|unregister|abort|disable)$/.test(seg.positionals[0] ?? '')) effect = 'change';
  seg.effect = effect;
  seg.scope = scopeOfHosts(seg.hosts, 'env');
  if (/(?:server|zookeeper-server)-(?:start|stop)$|^connect-/.test(program)) { seg.effect = 'change'; seg.scope = 'local'; }
}

// PowerShell cmdlets are `Verb-Noun` from a fixed list of verbs, so the name says what they do.
const CMDLET: Record<string, CommandEffect> = {};
for (const [effect, verbs] of [
  ['read', 'get test find search show measure compare select format resolve trace convertto convertfrom join split group sort out ping wait write read'],
  ['change', 'set new add update enable disable start stop restart suspend resume invoke copy move rename install uninstall register unregister import export push save restore send connect disconnect lock unlock approve deny grant mount dismount initialize repair expand compress convert merge switch submit complete confirm block unblock edit open close optimize checkpoint enter exit pop sync use undo backup protect unprotect grant assert receive debug limit redo request step watch build'],
  ['destroy', 'remove clear revoke reset'],
  ['deploy', 'publish deploy swap'],
] as Array<[CommandEffect, string]>) for (const v of verbs.split(' ')) CMDLET[v] = effect;
const CMDLET_LOCAL_NOUN = /^(?:item|itemproperty|content|childitem|process|service|location|variable|module|installedmodule|installedpackage|package|packageprovider|scheduledtask\w*|scheduledjob|windows\w+|eventlog|winevent|host|output|error|warning|verbose|progress|information|object|date|path|pathqualifier|job|threadjob|psdrive|psrepository|alias|command|help|member|acl|volume|disk|partition|computer|localuser|localgroup|localgroupmember|webapppool\w*|website\w*|webbinding|webapplication|iis\w*|filehash|random|guid|timespan|unique|history|clipboard|culture|uiculture|timezone|counter|hotfix|computerinfo|executionpolicy|transcript|archive|csv|json|html|xml|clixml|string|securestring|expression|nullstring|net\w+|dns\w*|smb\w+|firewall\w*|printer\w*|vm\w*|pssession|psbreakpoint|typedata|formatdata|event|eventsubscriber|psprovider|wmiobject|ciminstance|cimclass|null|gridview|file|default|list|table|wide|custom|connection|controlpanelitem|bitlocker\w*|appx\w*|mppreference|mpcomputerstatus|tpm)$/;
const CMDLET_CLOUD_NOUN = /^(?:az\w+|azurerm\w+|mg\w+|msol\w+|azuread\w+|pnp\w+|s3\w+|ec2\w+|ecs\w+|ecr\w+|lm\w+|rds\w+|cfn\w+|iam\w+|ddb\w+|sqs\w+|sns\w+|ssm\w+|sec\w*secret\w*|cw\w+|r53\w+|elb\w+|eks\w+|gcs\w+|gce\w+|gcp\w+|gke\w+|gcsql\w+|mailbox\w*|exchange\w*|transportrule|distributiongroup\w*|spo\w+|team\w*|dba\w+|sql\w+|ad(?:user|group|computer|groupmember|object|account\w*|organizationalunit|forest|domain\w*)\w*)$/;

function cmdletOf(program: string, raw = ''): { effect: CommandEffect; scope: CommandScope } | null {
  const m = /^([a-z]{3,12})-([a-z][a-z0-9]{2,60})$/.exec(program);
  if (!m || !Object.hasOwn(CMDLET, m[1]!)) return null;
  const noun = m[2]!;
  // Signing in and picking a context change this machine only.
  const pascal = /^[A-Z][a-z]+-[A-Z]/.test(raw);
  if ((/^(?:connect|disconnect|select|enter|exit)$/.test(m[1]!) && (pascal || CMDLET_CLOUD_NOUN.test(noun))) || (/(?:context|credential|defaultprofile)$/.test(noun) && !/^(?:get|test|find)$/.test(m[1]!))) return { effect: 'change', scope: 'local' };
  if (CMDLET[m[1]!] === 'deploy' && (pascal || CMDLET_LOCAL_NOUN.test(noun))) return { effect: 'deploy', scope: 'remote' };
  if (CMDLET_LOCAL_NOUN.test(noun)) return { effect: noun === 'null' ? 'read' : CMDLET[m[1]!]!, scope: 'local' };
  if (CMDLET_CLOUD_NOUN.test(noun)) return { effect: CMDLET[m[1]!]!, scope: 'remote' };
  return pascal ? { effect: CMDLET[m[1]!]!, scope: 'unknown' } : null;
}

function readCmdlet(ctx: Ctx, index: number, cmdlet: { effect: CommandEffect; scope: CommandScope }, args: Tok[]): void {
  const seg = ctx.segments[index]!;
  const parsed = plain(seg, args, new Set());
  seg.positionals = [...parsed.words, ...(parsed.rest ?? [])];
  seg.effect = cmdlet.effect;
  seg.scope = cmdlet.scope;
  cmdletTarget(ctx, index);
}

/** `-ComputerName web1`: the cmdlet acts over there. A script block runs what it holds. */
function cmdletTarget(ctx: Ctx, index: number): void {
  const seg = ctx.segments[index]!;
  const find = (re: RegExp) => Object.entries(seg.options).filter(([f]) => re.test(f)).flatMap(([, v]) => v);
  for (const v of find(/^-(?:computername|cn|hostname|cimsession|server|vmname)$/i)) for (const part of v.split(',')) { const h = hostOf(part); if (h) seg.hosts.push(h); }
  if (/^(?:invoke-command|icm|foreach-object|foreach|%|start-job|start-threadjob|measure-command)$/.test(seg.program)) {
    const block = find(/^-(?:scriptblock|process|expression)$/i)[0] ?? seg.positionals.find((w) => /[\s-]/.test(w));
    if (block) inner(ctx, index, block, 'run');
    else seg.effect = 'run';
  }
  if (seg.hosts.length > 0) seg.scope = scopeOfHosts(seg.hosts, seg.scope);
  else if (find(/^-(?:computername|cn|hostname|session)$/i).length > 0) seg.scope = 'remote';
}

// Long flags that name a server in any tool.
const HOST_OPTIONS = ['--host', '--hostname', '--server', '--endpoint', '--url', '--address', '--addr', '--bootstrap-server', '--bootstrap-servers', '--broker', '--brokers', '--broker-list', '--endpoints', '--database-url', '--db-url', '--uri', '--connect', '--dsn', '--remote-host', '--api-url', '--api-server', '--connection-string', '--redis-url', '--db-host', '--dbhost', '--ssh', '--target-host', '--to', '-address', '-database', '-url'];
const SQL_OPTIONS = ['--sql', '--statement', '--query', '--query-string', '-q', '-e', '--execute', '--command', '--querytext', '--query-text', '-Q', '--statements', '-c', '--exec', '--sql-statement', '--request'];
/** Tools whose quoted words are text and never statements to run. */
const NOT_SQL = new Set(['git', 'gh', 'glab', 'jira', 'linear', 'slack', 'mail', 'mailx', 'sendmail', 'echo', 'printf', 'grep', 'rg', 'sentry-cli']);
/** Clients whose words are groups of nouns with the verb last: `gcloud run services list`. */
const DEEP_TOOLS = new Set(['gcloud', 'az', 'oci', 'ibmcloud', 'doctl', 'openstack', 'hcloud', 'scw', 'confluent', 'exo', 'yc', 'linode-cli']);
/** The box a `deploy` of these reaches is on this machine. */
const DEPLOYS_HERE = new Set(['minikube', 'kind', 'k3d', 'ddev', 'lando', 'vagrant', 'docker', 'tilt', 'skaffold', 'devspace', 'stow', 'chezmoi', 'local-dev']);
const WINDOWS_SWITCHES = new Set(['rd', 'rmdir', 'del', 'erase', 'copy', 'xcopy', 'robocopy', 'move', 'taskkill', 'reg', 'schtasks', 'sc', 'net', 'icacls', 'attrib', 'dir', 'findstr', 'mklink', 'type', 'format', 'shutdown', 'tasklist', 'wmic', 'bcdedit', 'msbuild', 'where', 'tree']);
const SESSION_VERB = /^(?:log-?in|log-?out|sign-?in|sign-?out|completions?|autocomplete|use-context|set-context)$/;
const ABOUT_ITSELF = /^(?:version|help|self-?update|self-upgrade)$/;
const SETTINGS_NOUN = /^(?:config|configure|configuration|contexts?|profiles?|settings|alias|aliases|plugins?)$/;
const PICKS = /^(?:use|select|switch|use-context)$/;

/** Consoles whose users, options and plugins belong to the site they manage. */
const OWN_DATA = new Set(['wp', 'drush', 'directus', 'strapi', 'terminus', 'superset', 'airflow']);

/** Is this path of a remote tool about this machine's own login or settings? */
function isOwnSettings(program: string, path: string[], env: boolean): boolean {
  if (path.length === 0 || path.length > 3) return false;
  const pieces = path.flatMap((w) => w.split(':'));
  const last = pieces[pieces.length - 1]!;
  if (pieces.length > 3 || OWN_DATA.has(program)) return false;
  if (SESSION_VERB.test(last) || PICKS.test(last) || (!env && pieces.length === 1 && ABOUT_ITSELF.test(last))) return true;
  return SETTINGS_NOUN.test(pieces[0]!) && !CONFIG_IS_REMOTE.has(program);
}

/** What one goal of a build tool does: `deploy`, `:app:flywayMigrate`, `spring-boot:run`. */
function gradeGoal(table: VerbTable | null, goal: string): { effect: CommandEffect; scope: CommandScope } {
  // sbt: `+publish` is publish for every Scala version, `~test` is test again on every change, `Docker/publish` pushes the image.
  if (/^[+~]\s*\w/.test(goal)) return gradeGoal(table, goal.replace(/^[+~]\s*/, ''));
  const w = lc(goal);
  const last = goal.split(/[:/]/).filter(Boolean).pop() ?? goal;
  const listed = table?.map.get(w) ?? table?.map.get(lc(last));
  if (/^(?:bootrun|run|apprun|quarkusdev|spring-boot:run|quarkus:dev|jetty:run|tomcat7:run|micronaut:run|liberty:dev|appengine:run|cargo:run|boottestrun|run-main|runmain)$/.test(w)) return { effect: 'run', scope: 'local' };
  if (/^(?:run-?main|test:run-?main)\b/i.test(w)) return { effect: 'run', scope: 'unknown' };
  if (/^(?:tasks|projects|properties|dependenc\w*|model|help|version|javatoolchains|plugins|show\b.*|components|outgoingvariants)$/i.test(last)) return { effect: 'read', scope: 'local' };
  if (/^jib(?::build)?$/.test(lc(last === 'build' ? w : last))) return { effect: 'deploy', scope: 'remote' };
  if (listed) return { effect: listed, scope: table!.remote.has(w) || table!.remote.has(lc(last)) ? 'remote' : table!.env.has(w) || table!.env.has(lc(last)) ? 'env' : 'local' };
  const db = /^(?:flyway|liquibase|jooq|querydsl|hibernate)[:-]?/i.exec(goal.replace(/^:(?:[^:]+:)*/, ''));
  if (db && /^(?:flyway|liquibase)/i.test(db[0])) {
    const verb = goal.split(/:|(?=[A-Z])/).filter(Boolean).slice(1).join('');
    if (/^(?:clean|dropall|drop)/i.test(verb)) return { effect: 'destroy', scope: 'env' };
    return { effect: /^(?:info|validate|status|history|diff|check|updatesql|generate)/i.test(verb) ? 'read' : 'change', scope: 'env' };
  }
  if (/tolocal|mavenlocal|publishlocal|publishm2|dockerbuild|builddocker|localdocker/i.test(last)) return { effect: 'change', scope: 'local' };
  if (/^(?:test|verify|check|lint|spotless|checkstyle|pmd|jacoco|detekt|ktlint)|(?:tests?|check|lint)$/i.test(last) && !/^(?:deploy|publish)/i.test(last)) return { effect: /apply|format/i.test(last) ? 'change' : 'read', scope: 'local' };
  if (/^(?:assemble|bundle|compile|build|package|jar|war|dex|merge|process|generate|install|clean|dependenc|tasks|projects|properties|javadoc|scaladoc|dokka|classes|shadow|boot(?:jar|war|build)|scalaf(?:mt|ix)|native|dist|installdist|wrapper|idea|eclipse|format|reload|update|console|doc|initialize|site|docker(?:build|compose))/i.test(last)) return { effect: 'change', scope: 'local' };
  // `publishAllPublicationsToMavenRepository`, `uploadCrashlyticsSymbols`: the first word is the verb.
  const first = own(GENERIC_VERBS, lc(/^[a-z]+/.exec(last)?.[0] ?? ''));
  // `cutVersion` is not a question about the version.
  const e = verbEffect(last) === 'read' && first !== 'read' ? (/(?:Report|Info|Status|Tree|Insight|Versions)$/.test(last) ? 'read' : first) : verbEffect(last) ?? first ?? verbEffect(goal);
  if (e === 'deploy' || /^(?:upload|push)/i.test(last)) return { effect: 'deploy', scope: 'remote' };
  if (e === 'read') return { effect: 'read', scope: 'local' };
  if (e && e !== 'run') return { effect: e, scope: 'unknown' };
  return { effect: 'run', scope: 'unknown' };
}

/** Everything described by a table row, plus the tools whose flags change the verdict. */
function readTool(ctx: Ctx, index: number, program: string, input: Tok[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const spec = specOf(program);
  const table = spec ? verbTable(program, spec) : null;
  const value = table?.value ?? new Set<string>();
  const twins = table?.twins ?? new Map<string, string>();
  const isVerb = (w: string) => (table ? table.map.has(lc(w)) || verbEffect(w) != null : verbEffect(w) != null);

  // Local file tools have no verbs: every word is an operand.
  const simple = !!spec?.fallback && !spec.read && !spec.change && !spec.destroy && !spec.deploy && spec.scope === 'local';

  // `wp @live db reset`, `drush @prod sql:drop`: a word before the verb names the environment.
  let args = input;
  if (!simple) {
    for (let i = 0; i < Math.min(args.length, 8); i += 1) {
      const t = args[i]!;
      if (/^@[A-Za-z][\w.-]{0,80}$/.test(t.text)) {
        (seg.options['--alias'] ??= []).push(t.text);
        args = [...args.slice(0, i), ...args.slice(i + 1)];
        break;
      }
      if (!t.text.startsWith('-') && !(i > 0 && value.has(args[i - 1]!.text))) break;
    }
  }

  const parsed = parseArgs(args, value, twins, simple ? () => false : isVerb);
  merge(seg, parsed.options);
  let words = parsed.words;
  seg.tail = parsed.rest;
  if (WINDOWS_SWITCHES.has(program)) {
    for (const w of words) if (/^\/[A-Za-z?][\w:?-]{0,20}$/.test(w)) seg.options[w] ??= [];
    words = words.filter((w) => !/^\/[A-Za-z?][\w:?-]{0,20}$/.test(w));
    if (has(seg, '/?')) seg.inert = true;
  }

  if (simple) { readSimple(seg, program, spec!, args, words, parsed.rest); return; }

  if (spec?.goals) {
    const goals = words.filter((w) => !ASSIGNMENT.test(w));
    if (goals.length === 0) { seg.effect = 'read'; seg.scope = 'local'; seg.positionals = words; return; }
    const graded = goals.map((g) => ({ g, ...gradeGoal(table, g) }));
    // `mvn clean install`: cleaning first is part of building.
    const counted = graded.length > 1 ? graded.filter((x) => !/(?:^|:)clean$/i.test(x.g)) : graded;
    const worst = (counted.length > 0 ? counted : graded).reduce((x, y) => (EFFECT_STRENGTH[y.effect] > EFFECT_STRENGTH[x.effect] || (y.effect === x.effect && x.scope === 'local' && y.scope !== 'local') || (x.scope === 'local' && y.scope !== 'local' && y.effect !== 'read') ? y : x));
    seg.subcommand = [lc(worst.g)];
    seg.positionals = [...goals.filter((g) => g !== worst.g), ...(parsed.rest ?? [])];
    seg.effect = worst.effect;
    seg.scope = worst.scope;
    return;
  }

  // ── the verb ──────────────────────────────────────────────────────────────
  if (program === 'gcloud' && /^(?:alpha|beta|preview)$/.test(words[0] ?? '')) words = words.slice(1);
  if (program === 'helm' && words[0] === 'secrets' && /^(?:upgrade|install|template|diff|lint|rollback|uninstall)$/.test(words[1] ?? '')) words = words.slice(1);
  // `goose postgres "$DSN" up`, `fastlane ios beta`: what comes before the verb.
  let before: string[] = [];
  if (program === 'goose' && /^(?:postgres|pgx|mysql|sqlite3?|mssql|redshift|clickhouse|tidb|ydb|vertica|turso|duckdb|spanner)$/.test(words[0] ?? '')) { before = words.slice(0, 2); words = words.slice(2); }
  else if (program === 'fastlane' && /^(?:ios|android|mac)$/.test(words[0] ?? '')) { before = words.slice(0, 1); words = words.slice(1); }
  let length = 0;
  let effect: CommandEffect | null = null;
  const service = program === 'aws' || program === 'aliyun' || program === 'tccli' || program === 'awslocal';
  if (table) {
    for (let k = Math.min(table.depth, words.length); k >= 1 && effect == null; k -= 1) {
      const found = table.map.get(words.slice(0, k).map(lc).join(' '));
      if (found) { effect = found; length = k; }
    }
    if (service && length < 2 && words.length > 1) {
      // `aws <service> <operation>`: the operation is the verb, however the service is called.
      const e = verbEffect(words[1]!);
      if (e) { effect = e; length = 2; }
    }
    // The table may know only the family (`kubectl get`), the words more (`gcloud run services list`).
    const last = lc(words[length - 1] ?? '');
    if (effect == null) {
      const generic = genericPath(words, DEEP_TOOLS.has(program));
      if (generic) { effect = generic.effect; length = generic.length; }
    } else if (DEEP_TOOLS.has(program) && (verbEffect(last) == null || NOUNISH.has(last))) {
      const generic = genericPath(words.slice(length), true);
      if (generic) { effect = generic.effect; length += generic.length; }
    } else if (!service && spec!.scope !== 'local' && length === 1 && (verbEffect(last) == null || last === 'env')) {
      // A family from the table and a plain verb after it: `render services create`, `gsutil acl get`.
      const next = lc(words[length] ?? '');
      const e = NOT_VERBS.has(next) ? null : own(GENERIC_VERBS, next);
      if (e && (e !== 'read' || ASKS.test(next))) { effect = e; length += 1; }
    }
  } else {
    const generic = genericPath(words);
    if (generic) { effect = generic.effect; length = generic.length; }
  }
  const versionFlag = words.length === 0 && Object.keys(parsed.options).some((f) => /^--?[vV](?:ersion)?$/.test(f));
  if (versionFlag) effect = 'read';
  if (effect == null && words.length === 0 && spec?.bare) effect = spec.bare;
  if (effect == null && (!spec || (spec.scope === 'local' && !spec.fallback))) effect = effectOfFlags(seg) ?? (words.length === 0 || !/^[a-z]/i.test(words[0]!) ? effectOfName(program) : null);
  const named = effect;
  if (effect == null) effect = spec?.fallback ?? (spec?.scope === 'local' ? 'change' : 'unknown');
  if (length === 0 && service) length = Math.min(2, words.length);
  seg.subcommand = words.slice(0, length).map(lc);
  seg.positionals = [...before, ...words.slice(length), ...(parsed.rest ?? [])];
  seg.effect = effect;
  seg.scope = spec?.scope ?? 'unknown';
  if (!spec && /^create-/.test(program)) seg.scope = 'local';
  if (table) {
    const under = (set: Set<string>) => { for (let k = seg.subcommand.length; k >= 1; k -= 1) if (set.has(seg.subcommand.slice(0, k).join(' '))) return true; return false; };
    if (seg.scope !== 'local' && isOwnSettings(program, seg.subcommand, spec!.scope === 'env')) seg.scope = 'local';
    // A tool of this machine that deploys, reaches past it.
    if (spec!.scope === 'local' && !DEPLOYS_HERE.has(program) && (effect === 'deploy' || /^(?:upload|push)$/.test(seg.subcommand[seg.subcommand.length - 1] ?? '')) && !table.map.has('push')) seg.scope = 'remote';
    if (under(table.local)) seg.scope = 'local';
    if (under(table.remote)) seg.scope = 'remote';
    if (under(table.env)) seg.scope = 'env';
    if ([...table.dry].some((f) => has(seg, f))) { seg.inert = true; if (words.length === 0) seg.effect = 'read'; }
  } else if (named && PICKS.test(seg.subcommand[seg.subcommand.length - 1] ?? '')) seg.effect = 'change';
  if (seg.subcommand[0] === 'help' || (seg.subcommand[0] === 'version' && spec?.scope !== 'env')) seg.inert = true;

  readTargets(seg, table, args);
  readStatement(seg, program, words, lexed);
  if (table && carried(ctx, index, table, args, words, lexed)) return;
  adjust(ctx, index, program, args, words, lexed);
}

/** Servers named by flags, and what they say about a scope that was still open. */
function readTargets(seg: Draft, table: VerbTable | null, args: Tok[]): void {
  const base = table ? seg.scope : 'unknown';
  if (base === 'local' && table) return;
  for (const f of [...HOST_OPTIONS, ...(table?.host ?? [])]) {
    for (const v of vals(seg, f)) {
      const plainHost = /^(?:--url|-url|--uri|--dsn|--database-url|--db-url|--connection-string|-database|--redis-url|--endpoint|--connect)$/.test(f);
      for (const part of v.split(',')) {
        if (f === '--to' && !part.includes('://')) continue;
        if (plainHost && !part.includes('://') && !/^[\w-]+(?:\.[\w-]+)+(?::\d+)?$|^localhost(?::\d+)?$/.test(part)) continue;
        const h = part.includes('://') ? urlHosts(part)[0] ?? null : hostOf(part);
        if (h) seg.hosts.push(h);
      }
    }
  }
  // `--connection "Server=db.acme.io;Database=app"`
  for (const m of [...Object.values(seg.options).flat(), ...Object.values(seg.env)].join('\n').matchAll(/(?:^|[\n;"'])\s{0,4}(?:host|server|data source|hostname)\s{0,4}=\s{0,4}([^;\n"']{1,255})/gi)) { const h = hostOf(m[1]!); if (h) seg.hosts.push(h); }
  // A web address among the words is data (`wp option update siteurl https://…`), unless nothing is known of the tool's scope.
  const raw = args.map((a) => a.text).join('\n').replace(/\bjdbc:/g, '');
  const text = base === 'env' ? raw.replace(/\bhttps?:\/\//gi, ' ') : raw;
  const dsn = Object.entries(seg.env).filter(([k]) => /(?:_|^)(?:URL|DSN|HOST|URI|ENDPOINT|ADDR)$/.test(k)).flatMap(([k, v]) => (v.includes('://') ? urlHosts(v) : /HOST$|ADDR$/.test(k) ? [hostOf(v)].filter((h): h is string => h != null) : []));
  // `VAULT_ADDR=http://127.0.0.1:8200 vault …`: the tool's own variable points here.
  const ownVar = `${seg.program.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
  if (base === 'remote' && seg.hosts.length === 0) for (const [k, v] of Object.entries(seg.env)) if (k.startsWith(ownVar) && /(?:URL|HOST|URI|ENDPOINT|ADDR|ADDRESS|SERVER)$/.test(k)) { const h = v.includes('://') ? urlHosts(v)[0] : hostOf(v); if (h) seg.hosts.push(h); }
  if (base === 'env') { const hosts = [...seg.hosts, ...urlHosts(text), ...dsn]; if (/jdbc:/.test(args.map((a) => a.text).join(' '))) seg.hosts.push(...urlHosts(text)); seg.scope = scopeOfHosts(hosts, 'env'); }
  else if (base === 'unknown' && table) { seg.hosts.push(...urlHosts(text)); seg.scope = scopeOfHosts(seg.hosts, base); }
  else if (seg.hosts.length > 0 && (base === 'unknown' || seg.hosts.every(isLocalHost))) seg.scope = scopeOfHosts(seg.hosts, base);
}

/** SQL handed over by flag, as a quoted word or on standard input, whatever the tool calls it. */
function readStatement(seg: Draft, program: string, words: string[], lexed: Lexed): void {
  if (seg.scope === 'local' && !TOOL_HAS_SQL.test(seg.subcommand.join(' ')) || NOT_SQL.has(program)) return;
  const found = [...vals(seg, ...SQL_OPTIONS), ...words].filter(looksLikeSql);
  const path = seg.subcommand.join(' ');
  if (found.length === 0 && lexed.heredoc && TOOL_HAS_SQL.test(`${program} ${path}`)) found.push(lexed.heredoc);
  if (found.length > 0) {
    seg.sql = found.join(';\n');
    seg.effect = gradeSql(seg.sql);
    if (seg.effect === 'read' && /(?:^|[ :])(?:import|load|export)$/.test(path)) seg.effect = 'change';
    return;
  }
  // A file of statements: what is in it is not in the text, and people send files to change things.
  const file = [...vals(seg, '-f', '--file', '--path', '--sql-file', '--source', '<'), ...words].some((v) => /\.sql(?:\.gz)?$/i.test(v)) || lexed.inputs.length > 0;
  if (file && TOOL_HAS_SQL.test(`${program} ${path}`) && (seg.effect === 'read' || seg.effect === 'unknown' || seg.effect === 'run')) seg.effect = 'change';
}
const TOOL_HAS_SQL = /(?:^|[\s:-])(?:sql|sqlc|sqlq|query|psql|mysql|shell|execute|dbshell|sql-cli|cli|execute-sql)$/;

/** `--delete`, `--deploy`: tools whose verb is a flag. */
function effectOfFlags(seg: CommandSegment): CommandEffect | null {
  const found: CommandEffect[] = [];
  for (const f of Object.keys(seg.options).slice(0, 40)) {
    if (!/^--[a-z]/.test(f) || INERT_FLAGS.has(f) || /^--(?:build|config|no-|test|force|clean|update|output|export|import|env|status|version|log|report|query|filter|tag|post|head|print|check|format|allow|add|set|label|sort|run|exec|summary|wait|watch|profile|release|image|graph|source|connect|link|reset-|build-|mirror|monitor|order|action|block|hold|map|sub)/.test(f)) continue;
    const e = own(GENERIC_VERBS, f.slice(2)) ?? (/^--(?:delete|drop|purge|destroy|deploy|publish|apply|remove|wipe)-/.test(f) ? verbEffect(f.slice(2)) : null);
    if (e) found.push(e);
  }
  return strongest(found);
}

/** `deploy-web`, `purge_cache`: a program named after what it does. */
function effectOfName(program: string): CommandEffect | null {
  if (/^create-/.test(program)) return 'change';
  const e = verbEffect(program);
  return e === 'read' || e == null ? null : e;
}

/** A command inside a tool's own words: `cf ssh web -c "rm x"`, `nomad alloc exec 1a2b sh -c …`. */
function carried(ctx: Ctx, index: number, table: VerbTable, args: Tok[], words: string[], lexed: Lexed): boolean {
  const seg = ctx.segments[index]!;
  for (const [path, targets] of table.runs) {
    const steps = path.split(' ');
    if (!path || !steps.every((s, i) => lc(words[i] ?? '') === s)) continue;
    let command = commandFlag(args, ['--command', '--cmd', '--ssh-command', '--exec', ...['-c', '-C', '-e'].filter((f) => !table.value.has(f) || /\s/.test(commandFlag(args, [f]) ?? ''))]);
    const last = args.findIndex((a) => lc(a.text) === steps[steps.length - 1]);
    let i = skipFlags(args, last + 1, table.value);
    const named: string[] = [];
    for (let k = 0; k < targets && i < args.length && args[i - 1]?.text !== '--'; k += 1) { named.push(args[i]!.text); i = skipFlags(args, i + 1, table.value); }
    if (command == null || !/\s|^[a-z]/i.test(command)) command = seg.tail ? quoteJoin(seg.tail) : quoteJoin(args.slice(i).map((a) => a.text));
    seg.subcommand = steps;
    seg.positionals = named;
    const before = seg.effect;
    inner(ctx, index, command || (lexed.heredoc ?? ''), before === 'read' ? 'unknown' : /^(?:run|ssh|exec|shell)/.test(steps[steps.length - 1]!) ? 'unknown' : before);
    return true;
  }
  return false;
}

function readSimple(seg: Draft, program: string, spec: ToolSpec, args: Tok[], words: string[], rest: string[] | null): void {
  seg.positionals = [...words, ...(rest ?? [])];
  seg.effect = spec.fallback!;
  seg.scope = 'local';
  const letters = shorts(seg);
  const list = Object.keys(seg.options);
  switch (program) {
    case 'source': case '.': seg.effect = 'change'; return;
    case 'export': case 'set': case 'declare': case 'typeset': case 'setx':
      for (const w of seg.positionals) { const m = ASSIGNMENT.exec(w); if (m) seg.env[m[1]!] = m[2]!; }
      if (program === 'setx' && words.length >= 2) seg.env[words[0]!] = words[1]!;
      return;
    case 'sed': if (list.some((f) => /^-[a-zA-Z]*i/.test(f) || f.startsWith('--in-place'))) seg.effect = 'change'; return;
    case 'awk': case 'gawk': if (list.some((f) => f === '-i') && words.includes('inplace')) seg.effect = 'change'; return;
    case 'yq': case 'dasel': if (list.some((f) => f === '-i' || f === '--inplace' || f === '--in-place')) seg.effect = 'change'; return;
    case 'sort': if (has(seg, '-o', '--output')) seg.effect = 'change'; return;
    case 'crontab': seg.effect = has(seg, '-l') ? 'read' : has(seg, '-r') ? 'destroy' : 'change'; return;
    case 'service': { const verb = genericPath(words.slice(1)); if (verb) seg.effect = verb.effect; if (has(seg, '--status-all')) seg.effect = 'read'; return; }
    case 'loginctl': case 'monit': { const verb = genericPath(words); if (verb) seg.effect = verb.effect; return; }
    case 'tar': case 'bsdtar': {
      const mode = args[0]?.text ?? '';
      const bundle = /^-?[a-zA-Z]+$/.test(mode) ? mode : '';
      if ((/t/.test(bundle) && !/[cxruA]/.test(bundle)) || has(seg, '--list') || (/t/.test(letters) && !/[cxru]/.test(letters + bundle))) seg.effect = 'read';
      return;
    }
    case 'unzip': case 'unrar': case '7z': if (has(seg, '-l', '-t', '-Z', '-v') || words[0] === 'l' || words[0] === 't') seg.effect = 'read'; return;
    case 'gzip': case 'gunzip': case 'zstd': case 'xz': case 'bzip2': if (/[ltc]/.test(letters) || has(seg, '--list', '--test', '--stdout')) seg.effect = 'read'; return;
    case 'sysctl': seg.effect = has(seg, '-w', '-p', '--system', '--write') || words.some((w) => w.includes('=')) ? 'change' : 'read'; return;
    case 'iptables': case 'ip6tables': seg.effect = /[LS]/.test(letters) || has(seg, '--list', '--list-rules') ? 'read' : /[FXD]/.test(letters) || has(seg, '--flush', '--delete') ? 'destroy' : 'change'; return;
    case 'journalctl': seg.effect = list.some((f) => /^--(?:vacuum|rotate|flush|sync)/.test(f)) ? 'destroy' : 'read'; return;
    case 'firewall-cmd': seg.effect = list.some((f) => /^--(?:add|remove|set|reload|complete-reload|permanent|new|delete|change|panic)/.test(f)) ? 'change' : 'read'; return;
    case 'hostname': case 'date': if (words.length > 0 && !words[0]!.startsWith('+') && !has(seg, '-d', '--date', '-r')) seg.effect = program === 'date' && !has(seg, '-s', '--set') ? 'read' : 'change'; if (has(seg, '-s', '--set')) seg.effect = 'change'; return;
    case 'fdisk': case 'parted': if (has(seg, '-l', '--list')) seg.effect = 'read'; return;
    case 'mdadm': seg.effect = has(seg, '--detail', '--examine', '-D', '-E', '--query', '-Q') ? 'read' : has(seg, '--zero-superblock', '--stop') ? 'destroy' : 'change'; return;
    case 'nginx': case 'apache2ctl': case 'apachectl': case 'httpd': case 'haproxy': case 'sshd': case 'named-checkconf': seg.effect = /[tTvVS]/.test(letters) || has(seg, '-c') || words[0] === 'configtest' || words[0] === 'status' ? 'read' : 'change'; return;
    case 'ulimit': case 'umask': case 'locale': case 'alias': if (words.length === 0) seg.effect = 'read'; return;
    case 'ifconfig': if (words.length > 1) seg.effect = 'change'; return;
    case 'wmic': if (words.some((w) => /^(?:call|delete|set|create)$/i.test(w))) seg.effect = words.some((w) => /^delete$/i.test(w)) ? 'destroy' : 'change'; return;
    case 'net': seg.effect = /^(?:view|statistics|config|time|accounts)$/i.test(words[0] ?? '') || (words.length === 1 && /^(?:user|localgroup|share|start|use|session)$/i.test(words[0]!)) ? 'read' : has(seg, '/delete') ? 'destroy' : 'change'; return;
    case 'netsh': if (words.some((w) => /^show$/i.test(w))) seg.effect = 'read'; return;
    case 'openssl': if (/^(?:genrsa|genpkey|req|ca|ecparam|rand|pkcs12|dhparam|gendsa)$/.test(words[0] ?? '') && has(seg, '-out', '-keyout')) seg.effect = 'change'; return;
    case 'sops': if (has(seg, '-d', '--decrypt') && !has(seg, '-i', '--in-place') || /^(?:decrypt|filestatus)$/.test(words[0] ?? '') && !has(seg, '-i', '--in-place')) seg.effect = 'read'; return;
    case 'gpg': seg.effect = list.some((f) => /^--(?:delete)/.test(f)) ? 'destroy' : list.some((f) => /^--(?:list|verify|fingerprint|decrypt|export|armor)|^-[dkK]$/.test(f)) && !has(seg, '-o', '--output') ? 'read' : 'change'; return;
    case 'age': if (has(seg, '-d', '--decrypt') && !has(seg, '-o', '--output')) seg.effect = 'read'; return;
    case 'ssh-keygen': if (has(seg, '-l', '-y', '-F', '-L')) seg.effect = 'read'; return;
    case 'mount': case 'swapon': if (words.length === 0) seg.effect = 'read'; return;
    case 'dd': return;
    case 'wg-quick': case 'at': case 'batch': return;
    default:
      if (cmdletOf(program) || /^(?:invoke-command|icm|foreach-object|%)$/.test(program)) { const h = Object.entries(seg.options).filter(([f]) => /^-(?:computername|cn|hostname)$/i.test(f)).flatMap(([, v]) => v).flatMap((v) => v.split(',')).map(hostOf).filter((x): x is string => x != null); if (h.length > 0) { seg.hosts.push(...h); seg.scope = scopeOfHosts(h, 'local'); } }
  }
}

const DOCKER_VALUE = new Set('-e --env --env-file -u --user -w --workdir -v --volume --mount -p --publish --name --network --entrypoint --platform --add-host --memory -m --cpus --index --label -l --hostname --restart --detach-keys --gpus --link --cap-add --shm-size --pull -H --host --context --log-level -f --file --project-name --profile --project-directory'.split(' '));
const LOCAL_CONTEXT = /^(?:default|desktop-.*|orbstack|colima.*|rootless|rancher-desktop|docker-desktop|minikube|kind-.*|k3d-.*)$/;

/** The command a container or remote session runs: words after its target. */
function carriedCommand(args: Tok[], after: string, value: Set<string>, targets: number): { target: string | null; command: string } {
  const at = args.findIndex((a) => a.text === after);
  let i = skipFlags(args, at + 1, value);
  let target: string | null = null;
  for (let k = 0; k < targets && i < args.length; k += 1) {
    if (args[i - 1]?.text === '--') break;
    target = args[i]!.text;
    i = skipFlags(args, i + 1, value);
  }
  return { target, command: quoteJoin(args.slice(i).map((a) => a.text)) };
}

const asToks = (words: string[]): Tok[] => words.map((text) => word(text, /\s/.test(text)));

function adjust(ctx: Ctx, index: number, program: string, args: Tok[], words: string[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const [a, b] = seg.subcommand;
  const short = shorts(seg);

  switch (program) {
    case 'git': {
      const dir = vals(seg, '-C')[0];
      if (dir) seg.cwd = joinCwd(seg.cwd, dir);
      if (a === 'subtree' && words[1] === 'push') {
        // `git subtree push --prefix api heroku main` is a push of one folder.
        seg.subcommand = ['push'];
        seg.positionals = words.slice(2);
        seg.scope = 'remote';
        return;
      }
      if (a === 'push') {
        if (has(seg, '-n')) seg.inert = true;
        const refs = seg.positionals.slice(1);
        if (has(seg, '--force', '-f', '--force-with-lease', '--force-if-includes', '--delete', '-d', '--mirror', '--prune') || refs.some((r) => r.startsWith('+') || r.startsWith(':'))) seg.effect = 'destroy';
      } else if (a === 'branch' || a === 'tag') {
        if (has(seg, '-D', '-d', '--delete')) seg.effect = 'destroy';
        else if (seg.positionals.length === 0 || has(seg, '-l', '--list', '--contains', '--points-at', '--merged', '--no-merged', '--show-current') || (a === 'tag' && has(seg, '-n', '-v', '--verify'))) seg.effect = 'read';
      } else if (a === 'remote' && (seg.positionals.length === 0 || /^(?:show|get-url|-v)$/.test(seg.positionals[0]!))) seg.effect = 'read';
      else if (a === 'config' && (/^(?:get|list)$/.test(seg.positionals[0] ?? '') || has(seg, '--get', '--get-all', '--get-regexp', '--list', '-l') || (seg.positionals.length < 2 && !has(seg, '--unset', '--unset-all', '--add', '-e', '--edit', '--remove-section')))) seg.effect = 'read';
      else if (a === 'reset' && has(seg, '--hard')) seg.effect = 'destroy';
      else if (a === 'reset') seg.effect = 'change';
      else if (a === 'clean' && (has(seg, '-n', '--dry-run') || /n/.test(short))) seg.inert = true;
      else if ((a === 'add' || a === 'rm' || a === 'mv') && has(seg, '-n')) seg.inert = true;
      else if (a === 'reflog' && seg.subcommand.length === 1) seg.effect = 'read';
      else if (a === 'stash' && /^(?:list|show)$/.test(words[1] ?? '')) seg.effect = 'read';
      return;
    }
    case 'gh': case 'glab': {
      if (a !== 'api') return;
      const method = (vals(seg, '-X', '--method')[0] ?? '').toUpperCase();
      const fields = has(seg, '-f', '-F', '--field', '--raw-field', '--input');
      if (method === 'DELETE') seg.effect = 'destroy';
      else if (method && method !== 'GET' && method !== 'HEAD') seg.effect = 'change';
      else if (words.includes('graphql')) seg.effect = args.some((t) => /\bmutation\b/.test(t.text)) ? 'change' : 'read';
      else seg.effect = fields && !method ? 'change' : 'read';
      return;
    }
    case 'docker': readDocker(ctx, index, args, words, lexed); return;
    case 'kubectl': {
      if (words[0] === 'exec' || words[0] === 'debug') {
        const { target, command } = carriedCommand(args, words[0], new Set('-n --namespace -c --container --context --kubeconfig -f --cluster --image --target --profile --user'.split(' ')), 1);
        seg.subcommand = [words[0]];
        seg.positionals = target ? [target] : [];
        inner(ctx, index, command, words[0] === 'debug' ? 'change' : 'unknown');
        return;
      }
      if (words[0] === 'run') {
        // `kubectl run tmp --rm -it --image postgres -- psql …`
        if (seg.tail) { inner(ctx, index, quoteJoin(seg.tail), 'change'); if (EFFECT_STRENGTH[seg.effect] < EFFECT_STRENGTH.change) seg.effect = 'change'; }
        return;
      }
      if (words[0] === 'argo' && words[1] === 'rollouts') { seg.effect = genericPath(words.slice(2))?.effect ?? 'unknown'; return; }
      if (a === 'config' && (b === 'use-context' || b === 'use' || b === 'set-context')) seg.effect = 'change';
      if (words[0] === 'rollout' && !b) seg.effect = 'read';
      if (words[0] === 'cp') seg.effect = /^[\w.-]+(?:\/[\w.-]+)?:/.test(seg.positionals[seg.positionals.length - 1] ?? '') ? 'change' : 'read';
      return;
    }
    case 'terraform': case 'terragrunt': {
      const dir = vals(seg, '-chdir', '--terragrunt-working-dir', '--working-dir')[0];
      if (dir) seg.cwd = joinCwd(seg.cwd, dir);
      if (a === 'apply' && has(seg, '-destroy', '--destroy')) seg.effect = 'destroy';
      if (program === 'terragrunt' && a === 'run') {
        // `terragrunt run --all -- destroy`
        const line = [...words.slice(1), ...(seg.tail ?? [])];
        const effect = verbTable('terraform', specOf('terraform')!).map.get(lc(line[0] ?? ''));
        if (effect) { seg.effect = effect; seg.subcommand = [lc(line[0]!)]; seg.positionals = line.slice(1); }
      }
      return;
    }
    case 'aws': case 'awslocal': {
      if (a === 's3' && (b === 'cp' || b === 'mv' || b === 'sync')) {
        const dest = seg.positionals[seg.positionals.length - 1] ?? '';
        const src = seg.positionals[0] ?? '';
        if (b === 'sync' && has(seg, '--delete') && dest.startsWith('s3://')) seg.effect = 'destroy';
        else if (!dest.startsWith('s3://')) seg.effect = b === 'mv' && src.startsWith('s3://') ? 'destroy' : 'read';
        else seg.effect = 'change';
      }
      if (a === 'ecs' && words[1] === 'execute-command') inner(ctx, index, vals(seg, '--command')[0] ?? '', 'unknown');
      if (a === 'ssm' && words[1] === 'send-command') {
        // `--parameters commands="…"`: what the machines are told to run.
        const line = /commands?["']?\s{0,3}[=:]\s{0,3}\[?["']?([^\]]{1,2000})/.exec(vals(seg, '--parameters').join(' '))?.[1]?.replace(/["']\s{0,3}$/, '');
        if (line) { inner(ctx, index, line, 'change'); if (seg.effect === 'unknown') seg.effect = 'change'; }
      }
      if (vals(seg, '--endpoint-url').some((u) => urlHosts(u).every(isLocalHost) && urlHosts(u).length > 0)) seg.scope = 'local';
      if (words[1] === 'wait' || words[0] === 'help' || words[words.length - 1] === 'help') seg.effect = 'read';
      return;
    }
    case 'gsutil': case 'gcloud': {
      const copy = program === 'gsutil' ? a : a === 'storage' ? words[1] : null;
      if (copy === 'cp' || copy === 'rsync' || copy === 'mv') {
        const ops = program === 'gsutil' ? seg.positionals : words.slice(2);
        const dest = ops[ops.length - 1] ?? '';
        if (!dest.startsWith('gs://')) seg.effect = copy === 'mv' ? 'destroy' : 'read';
        else if (copy === 'rsync' && (/d/.test(short) || has(seg, '--delete-unmatched-destination-objects'))) seg.effect = 'destroy';
        else seg.effect = 'change';
      }
      if (copy === 'cat' || copy === 'ls' || copy === 'du') seg.effect = 'read';
      if (program === 'gcloud' && a === 'composer' && words[1] === 'environments' && words[2] === 'run') {
        // The words after the environment are an Airflow command.
        const verb = lc(words[5] ?? '');
        seg.effect = /^(?:list|state|show|report|next|details|info|version)/.test(verb) || /^(?:version|info|cheat-sheet)$/.test(words[4] ?? '') ? 'read' : /^(?:delete|clear)$/.test(verb) ? 'destroy' : 'change';
        seg.positionals = words.slice(3);
      }
      if (program === 'gcloud' && words.includes('ssh')) {
        const command = vals(seg, '--command')[0] ?? quoteJoin(seg.tail ?? []);
        inner(ctx, index, command, 'unknown');
      }
      if (program === 'gcloud' && words.includes('scp')) { const ops = seg.positionals; seg.effect = /:/.test(ops[ops.length - 1] ?? '') ? 'change' : 'read'; }
      return;
    }
    case 'bq':
      if (a === 'query') {
        const sql = seg.positionals.join(' ') || lexed.heredoc || '';
        seg.sql = sql || null;
        seg.effect = sql ? gradeSql(sql) : 'change';
        if (seg.effect === 'read' && has(seg, '--destination_table', '--replace', '--append_table')) seg.effect = 'change';
      } else if (a === 'extract') seg.effect = 'change';
      return;
    case 'heroku': {
      if (words[0] === 'run' || words[0] === 'run:detached' || words[0] === 'ps:exec') {
        const { command } = carriedCommand(args, words[0], new Set('-a --app -s --size -r --remote -e --env --type --exit-code -d --dyno'.split(' ')), 0);
        seg.subcommand = [words[0] === 'ps:exec' ? 'ps:exec' : 'run'];
        seg.positionals = [];
        inner(ctx, index, command, 'unknown');
        return;
      }
      if (words[0] === 'redis:cli') seg.effect = lexed.heredoc ? gradeRedis(lexed.heredoc) : 'unknown';
      if (words[0] === 'pg:psql' || words[0] === 'psql') {
        const sql = vals(seg, '-c', '--command')[0] ?? lexed.heredoc;
        seg.sql = sql ?? null;
        seg.effect = sql ? gradeSql(sql) : lexed.inputs.length > 0 || has(seg, '-f', '--file') ? 'change' : 'unknown';
      }
      return;
    }
    case 'fly': {
      const command = vals(seg, '-C', '--command')[0];
      if ((words[0] === 'ssh' && words[1] === 'console') || words[0] === 'console' || ((words[0] === 'machine' || words[0] === 'machines' || words[0] === 'm') && words[1] === 'exec')) {
        inner(ctx, index, command ?? (words[1] === 'exec' ? words.slice(3).join(' ') : ''), 'unknown');
      }
      return;
    }
    case 'kamal': {
      if (words[1] === 'exec') {
        const skip = words[0] === 'accessory' ? 3 : 2;
        const { command } = carriedCommand(args, 'exec', new Set('-d --destination -h --hosts -r --roles -c --config-file --version -e --env'.split(' ')), skip - 2);
        seg.subcommand = [words[0]!, 'exec'];
        seg.positionals = words.slice(2, skip);
        inner(ctx, index, command, 'unknown');
      }
      return;
    }
    case 'railway':
      if (a === 'variables' && has(seg, '--set', '--set-from-stdin')) seg.effect = 'change';
      if (words[0] === 'run') inner(ctx, index, carriedCommand(args, 'run', new Set('-s --service -e --environment -p --project'.split(' ')), 0).command, 'run');
      return;
    case 'eb':
      if (words[0] === 'ssh') inner(ctx, index, commandFlag(args, ['-c', '--command']) ?? '', 'unknown');
      return;
    case 'az':
      if (a === 'rest') { const method = (vals(seg, '--method', '-m')[0] ?? 'GET').toUpperCase(); seg.effect = method === 'DELETE' ? 'destroy' : method === 'GET' || method === 'HEAD' ? 'read' : 'change'; }
      return;
    case 'oci':
      if (words[0] === 'raw-request') { const method = (vals(seg, '--http-method')[0] ?? 'GET').toUpperCase(); seg.effect = method === 'DELETE' ? 'destroy' : method === 'GET' || method === 'HEAD' ? 'read' : 'change'; }
      return;
    case 'netlify':
      if (a === 'api' && words[1]) { seg.effect = verbEffect(words[1]) ?? 'change'; seg.subcommand = ['api', lc(words[1])]; seg.positionals = words.slice(2); }
      return;
    case 'salt': case 'salt-ssh': case 'salt-call': {
      // `salt <minions> <module.function> [arguments]`
      const fn = program === 'salt-call' ? words[0] : words[1];
      if (!fn) return;
      const last = fn.split('.').pop()!;
      seg.subcommand = [lc(fn)];
      seg.positionals = program === 'salt-call' ? words.slice(1) : [words[0]!, ...words.slice(2)];
      if (/^cmd\.(?:run|shell|run_all|run_stdout)$/.test(fn)) inner(ctx, index, words[program === 'salt-call' ? 1 : 2] ?? '', 'change');
      else seg.effect = /^(?:test\.|grains\.(?:items?|get|ls)|pillar\.|status\.|disk\.|network\.|sys\.doc)/.test(fn) ? 'read' : /^(?:highstate|apply|sls|single)$/.test(last) ? 'change' : verbEffect(last) ?? 'change';
      if (words.some((w) => /^test=true$/i.test(w))) seg.inert = true;
      return;
    }
    case 'nixos-rebuild': case 'darwin-rebuild': case 'home-manager': {
      const h = hostOf(vals(seg, '--target-host')[0] ?? '');
      if (h) { seg.hosts.push(h); seg.scope = 'remote'; }
      return;
    }
    case 'eas': if (a === 'build' && has(seg, '--local')) { seg.effect = 'change'; seg.scope = 'local'; } return;
    case 'xcrun':
      if (words[0] === 'altool') { seg.scope = 'remote'; seg.effect = has(seg, '--upload-app', '--upload-package') ? 'deploy' : has(seg, '--notarize-app') ? 'change' : 'read'; }
      else if (has(seg, '-f', '--find', '--show-sdk-path', '--show-sdk-version', '--show-sdk-platform-path', '--show-toolchain-path')) seg.effect = 'read';
      return;
    case 'newrelic': if (words[0] === 'nerdgraph') seg.effect = args.some((t) => /\bmutation\b/.test(t.text)) ? 'change' : 'read'; return;
    case 'prisma': if (a === 'db' && b === 'push' && has(seg, '--force-reset')) seg.effect = 'destroy'; return;
    case 'forge': case 'platformio':
      if (a === 'script') { const go = has(seg, '--broadcast', '--resume'); seg.effect = go ? 'deploy' : 'run'; seg.scope = go ? 'remote' : 'local'; } else if (vals(seg, '-t', '--target').some((t) => /upload|erase/.test(t))) seg.effect = 'deploy';
      return;
    case 'hardhat': if (words[0] === 'run') { runScript(seg, words[1] ?? 'hardhat-run', asToks([...words.slice(2), ...(seg.tail ?? [])])); seg.subcommand = ['run']; seg.scope = vals(seg, '--network').every((n) => /^(?:hardhat|localhost)$/.test(n)) ? 'local' : 'remote'; } return;
    case 'msdeploy': case 'sqlpackage': {
      const line = args.map((t) => t.text).join(' ');
      const m = /[/-](?:verb|action|a):["']?(\w+)/i.exec(line);
      seg.effect = /^(?:dump|getdependencies|getsystemdependencies|deployreport|driftreport|extract|export|script)$/i.test(m?.[1] ?? '') ? 'read' : /^delete$/i.test(m?.[1] ?? '') ? 'destroy' : 'change';
      const h = hostOf(/(?:computerName=|\/(?:TargetServerName|tsn):)["']?([^,"'\s]{1,255})/i.exec(line)?.[1] ?? '');
      if (h) { seg.hosts.push(h); seg.scope = scopeOfHosts([h], 'remote'); }
      return;
    }
    case 'kcat': seg.effect = has(seg, '-P') ? 'change' : 'read'; return;
    case 'k6': case 'artillery': case 'locust': if (/^(?:run|quick|test)$/.test(a ?? '')) { seg.effect = 'run'; } return;
    case 'influx': { const sql = vals(seg, '-execute')[0]; if (sql) { seg.sql = sql; seg.effect = gradeSql(sql); } return; }
    case 'spark-submit': {
      const master = vals(seg, '--master')[0] ?? '';
      seg.scope = /^local/.test(master) ? 'local' : /^(?:yarn|k8s:|spark:|mesos:)/.test(master) ? 'remote' : 'env';
      return;
    }
    case 'hdfs': case 'hadoop': {
      // `hdfs dfs -rm -r /x`: the verb is the first flag.
      const flag = args.find((t) => t.text.startsWith('-') && /^-[a-zA-Z]{2,}/.test(t.text))?.text.slice(1) ?? '';
      seg.subcommand = [lc(words[0] ?? ''), ...(flag ? [`-${lc(flag)}`] : [])].filter(Boolean);
      seg.positionals = words.slice(1);
      seg.effect = /^(?:rm|rmr|rmdir|expunge|truncate|format|deleteSnapshot)$/.test(flag) ? 'destroy' : /^(?:ls|lsr|cat|get|getmerge|copyToLocal|du|df|count|stat|tail|text|test|find|checksum|getfacl|getfattr|help|usage|report|list|status|printTopology|head)$/.test(flag) ? 'read' : flag || words[0] === 'distcp' || words[0] === 'jar' ? 'change' : words[0] === 'version' || words[0] === 'fsck' || words[0] === 'classpath' ? 'read' : 'unknown';
      return;
    }
    case 'schtasks': case 'icacls': case 'taskkill': if (program === 'schtasks') seg.effect = has(seg, '/delete', '/Delete') ? 'destroy' : has(seg, '/query', '/Query') ? 'read' : 'change'; return;
    case 'ansible': {
      const command = vals(seg, '-a', '--args')[0];
      const mod = (vals(seg, '-m', '--module-name')[0] ?? 'command').replace(/^(?:[a-z_]+\.){1,2}/, '');
      if (/^(?:ping|setup|debug|stat|gather_facts|service_facts|package_facts|slurp|fetch|wait_for|assert|getent|find|win_ping|postgresql_info|command_info)$/.test(mod)) seg.effect = 'read';
      else if (command && /^(?:command|shell|raw|win_shell|win_command)$/.test(mod)) inner(ctx, index, command, 'change');
      else if (command && /\bstate=(?:absent)\b/.test(command)) seg.effect = 'destroy';
      return;
    }
    case 'supabase':
      if (has(seg, '--linked', '--db-url', '--project-ref') && (a === 'db' || a === 'migration' || a === 'storage')) seg.scope = 'remote';
      if (has(seg, '--local')) seg.scope = 'local';
      if (vals(seg, '--db-url').some((u) => { const h = urlHosts(u); return h.length > 0 && h.every(isLocalHost); })) seg.scope = 'local';
      return;
    case 'wrangler': {
      if (a === 'd1' || a === 'kv' || a === 'r2' || a?.startsWith('kv:')) {
        // Only the commands that can run against the local copy do so unless told otherwise.
        const localFirst = a === 'd1' && /^(?:execute|migrations|export)$/.test(words[1] ?? '');
        if (has(seg, '--local') || (localFirst && !has(seg, '--remote', '--preview'))) seg.scope = 'local';
        if (a === 'd1' && b === 'execute') {
          const sql = vals(seg, '--command')[0];
          seg.sql = sql ?? null;
          if (sql) seg.effect = gradeSql(sql);
        }
      }
      return;
    }
    case 'vercel':
      if (seg.subcommand.length === 0 && seg.effect === 'unknown') seg.effect = 'deploy';
      return;
    case 'cargo':
      if (words[0] === 'run' || words[0] === 'r') { runScript(seg, vals(seg, '--bin', '--example', '-p', '--package')[0] ?? 'cargo-run', asToks(seg.tail ?? [])); seg.subcommand = ['run']; return; }
      if (/^(?:sqlx|shuttle|lambda|leptos|tauri|dist|make|xtask)$/.test(words[0] ?? '')) readCargoTool(ctx, index, args, words, lexed);
      return;
    case 'go':
      if (words[0] === 'run') { runScript(seg, words[1] ?? '.', asToks([...words.slice(2), ...(seg.tail ?? [])])); seg.subcommand = ['run']; }
      return;
    case 'dotnet':
      if (words[0] === 'run' || words[0] === 'watch') { runScript(seg, vals(seg, '--project')[0] ?? 'dotnet-run', asToks(seg.tail ?? [])); seg.subcommand = ['run']; }
      return;
    case 'composer': case 'mise': case 'lerna': {
      // A word the tool does not know is a script of the project.
      const runs = /^(?:run-script|run|exec|x|r)$/.test(words[0] ?? '');
      if (runs || (program === 'composer' && words.length > 0 && seg.subcommand.length === 0) || (program === 'composer' && words.length > 0 && !verbTable(program, specOf(program)!).map.has(lc(words[0]!)))) {
        const name = runs ? words[1] : words[0];
        if (program === 'composer' && words[0] === 'exec' && seg.positionals.length + (seg.tail?.length ?? 0) > 0) {
          const rest = seg.tail && words.length < 2 ? seg.tail : [...words.slice(1), ...(seg.tail ?? [])];
          inner(ctx, index, quoteJoin([...rest, '']).replace(/ ''$/, ''), 'run');
          return;
        }
        if (program === 'mise' && !runs) return;
        if (!name) { seg.effect = 'read'; seg.scope = 'local'; return; }
        seg.subcommand = ['run', name];
        seg.positionals = [...words.slice(runs ? 2 : 1), ...(seg.tail ?? [])];
        seg.effect = 'run';
        seg.scope = 'unknown';
      }
      return;
    }
    case 'mix': {
      if (words[0] === 'do') {
        // `mix do ecto.drop, ecto.create`, `mix do deps.get + compile`
        const lines = quoteJoin(args.slice(args.findIndex((t) => t.text === 'do') + 1).map((t) => t.text)).split(/\s?,\s?|\s\+\s/).filter((l) => l.trim());
        seg.subcommand = ['do'];
        inner(ctx, index, lines.slice(0, 20).map((l) => `mix ${l}`).join(' ; '), 'run');
        for (const s of ctx.segments) if (s.parent === index && s.scope !== 'local') seg.scope = s.scope;
        return;
      }
      if (words[0] === 'run' || words[0] === 'eval' || words[0] === 'rpc') {
        const code = vals(seg, '-e', '--eval')[0] ?? (words[0] !== 'run' || has(seg, '-e', '--eval') ? words[1] : undefined);
        if (code) { const g = gradeAppCode(code); seg.effect = g; seg.scope = 'env'; } else if (words[1]) { runScript(seg, words[1], asToks([...words.slice(2), ...(seg.tail ?? [])])); seg.subcommand = ['run']; }
      } else if (seg.effect === 'run' && seg.subcommand.length === 0) seg.scope = 'unknown'; // an alias from mix.exs
      return;
    }
    case 'vagrant':
      if (words[0] === 'ssh') inner(ctx, index, commandFlag(args, ['-c', '--command']) ?? quoteJoin(seg.tail ?? []), 'unknown');
      seg.scope = 'local';
      return;
    case 'wsl': case 'multipass': case 'limactl': case 'devcontainer': case 'colima': case 'orb': case 'lima': {
      seg.scope = 'local';
      const command = seg.tail ? quoteJoin(seg.tail) : program === 'wsl' || program === 'lima' ? quoteJoin(words) : quoteJoin(words.slice(2));
      if (command && (program === 'wsl' || program === 'lima' || /^(?:exec|shell|ssh)$/.test(words[0] ?? ''))) inner(ctx, index, command, 'unknown');
      return;
    }
    case 'sail': case 'lando': {
      seg.scope = 'local';
      const first = words[0] ?? '';
      // `sail artisan migrate:fresh`: the tool of that name, in the box.
      if (/^(?:artisan|composer|php|npm|npx|yarn|pnpm|node|test|pest|phpunit|mysql|psql|redis|tinker|shell|drush|wp|exec|root-shell|bash)$/.test(first)) {
        const at = args.findIndex((t) => t.text === first);
        inner(ctx, index, quoteJoin([...(first === 'exec' ? [] : [first === 'redis' ? 'redis-cli' : first]), ...args.slice(at + 1).map((t) => t.text), '']).replace(/ ''$/, ''), 'run');
      }
      return;
    }
    case 'systemctl': {
      if (has(seg, '-H', '--host')) { const h = hostOf(vals(seg, '-H', '--host')[0] ?? ''); if (h) seg.hosts.push(h); seg.scope = 'remote'; }
      return;
    }
    case 'kaniko': case 'ko': case 'pack': if (has(seg, '--publish', '--push')) { seg.scope = 'remote'; seg.effect = 'change'; } return;
    case 'restic': case 'rustic': case 'borg': case 'kopia': case 'proxmox-backup-client': case 'duplicity': case 'duplicacy': case 'borgmatic': {
      // `-r sftp:host:/srv/backup`, `ssh://…`, `/mnt/usb/repo`: the repository is the target.
      const repo = vals(seg, '-r', '--repo', '--repository')[0] ?? seg.env.RESTIC_REPOSITORY ?? seg.env.BORG_REPO ?? (program === 'borg' ? seg.positionals.find((w) => /::|^ssh:\/\/|^[\w.-]+@/.test(w)) : undefined);
      if (repo && seg.scope !== 'local') {
        const host = /^(?:sftp:|ssh:\/\/|rest:https?:\/\/)?(?:[\w.-]+@)?([\w-]+(?:\.[\w-]+)*)[:/]/.exec(repo)?.[1];
        const here = /^(?:[/~.]|[A-Za-z]:[\\/])/.test(repo);
        if (!here && host && /^(?:sftp|ssh|rest)|@/.test(repo)) seg.hosts.push(lc(host));
        seg.scope = here ? 'local' : /[$]/.test(repo) ? seg.scope : 'remote';
      }
      return;
    }
    case 'wp': case 'drush': {
      // An alias is a site somewhere else, but for the ones that say they are this one.
      if (seg.scope === 'env' && vals(seg, '--alias').some((x) => !/^@(?:self|none|loc(?:al)?\w*|docker|ddev|lando|vagrant)$/i.test(x))) seg.scope = 'remote';
      // `wp eval "wp_delete_post(12);"`, `drush php:eval '…'`
      if (/^(?:eval|php:eval|php-eval|ev|eval-file|php:script|scr|shell)$/.test(words[0] ?? '')) {
        const code = /^(?:eval-file|php:script|scr)$/.test(words[0]!) ? null : words[1] ?? lexed.heredoc;
        seg.subcommand = [lc(words[0]!)];
        seg.positionals = words.slice(1);
        seg.effect = code ? gradeAppCode(code) : words[0] === 'shell' ? 'unknown' : 'run';
      }
      return;
    }
    case 'terminus': case 'acli': {
      const m = /^(?:remote:)?(drush|wp)$/.exec(words[0] ?? '');
      if (m) { seg.subcommand = [words[0]!]; seg.positionals = words.slice(1, 2); inner(ctx, index, `${m[1]} ${quoteJoin([...(seg.tail ?? words.slice(2)), '']).replace(/ ''$/, '')}`, 'unknown'); }
      return;
    }
    case 'pm2': if (a === 'deploy' && /^(?:revert|update|setup|curr|current|prev|previous|exec|run|list)$/.test(seg.positionals[seg.positionals.length - 1] ?? '')) seg.effect = 'deploy'; return;
    case 'skopeo': case 'crane': if ((a === 'copy' || a === 'cp') && /^(?:docker-daemon|dir|oci|docker-archive|oci-archive|containers-storage):/.test(seg.positionals[1] ?? '')) { seg.effect = 'change'; seg.scope = 'local'; } return;
    case 'dvc': if (a === 'gc' && has(seg, '-c', '--cloud', '-r', '--remote')) seg.scope = 'remote'; return;
    case 'poetry': case 'conda': return;
    default: {
      // A tool nobody described that hands the rest of the line on: `acmectl exec web -- rm x`.
      const last = seg.subcommand[seg.subcommand.length - 1] ?? '';
      if (seg.tail && seg.tail.length > 0 && /^(?:exec|ssh|run|shell|console|enter|attach)$/.test(last) && seg.scope !== 'local') {
        const before = seg.effect;
        seg.positionals = seg.positionals.slice(0, Math.max(0, seg.positionals.length - seg.tail.length));
        inner(ctx, index, quoteJoin([...seg.tail, '']).replace(/ ''$/, ''), before);
        if (seg.effect === 'unknown') seg.effect = before;
      }
    }
  }
}

/** `cargo sqlx database drop`: a tool behind the package manager's name. */
function readCargoTool(ctx: Ctx, index: number, args: Tok[], words: string[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const sub = lc(words[0]!);
  if (sub === 'make' || sub === 'xtask') { seg.effect = 'run'; seg.scope = 'unknown'; seg.subcommand = ['run']; seg.positionals = [...words.slice(1), ...(seg.tail ?? [])]; return; }
  const path = genericPath(words.slice(1));
  seg.subcommand = words.slice(0, 1 + (path?.length ?? 0)).map(lc);
  seg.positionals = [...words.slice(seg.subcommand.length), ...(seg.tail ?? [])];
  seg.effect = path?.effect ?? 'run';
  if (sub === 'sqlx') {
    if (/^(?:migrate add|prepare)/.test(words.slice(1).join(' '))) seg.scope = 'local';
    else seg.scope = scopeOfHosts([...seg.hosts, ...Object.values(seg.env).flatMap(urlHosts), ...vals(seg, '-D').flatMap(urlHosts)], 'env');
    if (/^(?:migrate (?:info|check))/.test(words.slice(1).join(' '))) seg.effect = 'read';
    if (/^prepare/.test(words[1] ?? '')) seg.effect = 'change';
  } else if (sub === 'shuttle') { const tool = specOf('shuttle'); if (tool) { seg.program = 'shuttle'; readTool(ctx, index, 'shuttle', args.slice(args.findIndex((t) => t.text === words[0]) + 1), lexed); } }
  else if (sub === 'lambda') seg.scope = /^(?:deploy|invoke)$/.test(words[1] ?? '') ? 'remote' : 'local';
  else seg.scope = path?.effect === 'deploy' ? 'remote' : 'local';
}

function readDocker(ctx: Ctx, index: number, args: Tok[], words: string[], lexed: Lexed): void {
  const seg = ctx.segments[index]!;
  const a = seg.subcommand[0] ?? words[0];
  const at = words[0] === 'compose' || words[0] === 'container' ? words[1] : words[0];
  if (at === 'exec' || at === 'run') {
    const { target, command } = carriedCommand(args, at, DOCKER_VALUE, 1);
    seg.subcommand = words[0] === 'compose' ? ['compose', at] : [at];
    seg.positionals = target ? [target] : [];
    seg.scope = 'local';
    // `docker run postgres psql …` and `docker run amazon/aws-cli s3 rm …`: an image may be named after its tool.
    const image = at === 'run' && target ? canonical(target.replace(/^.*\//, '').replace(/[:@].*$/, '').replace(/^(?:aws-cli|awscli)$/, 'aws').replace(/^(?:cloud-sdk|google-cloud-cli)$/, 'gcloud').replace(/^azure-cli$/, 'az').replace(/-cli$/, '')) : '';
    const entry = vals(seg, '--entrypoint')[0];
    const line = at === 'run' && words[0] !== 'compose' && !entry && command && specOf(image) && IMAGE_IS_TOOL.test(image) && canonical(command.split(' ')[0]!) !== image && !SHELLS.has(command.split(' ')[0]!) ? `${image} ${command}` : entry && command ? `${entry} ${command}` : command;
    inner(ctx, index, line, at === 'run' ? 'run' : 'unknown');
    if (at === 'run' && seg.effect === 'unknown') seg.effect = 'run';
  }
  const verb = at === 'buildx' || at === 'image' || at === 'builder' ? words[1] : at;
  if ((has(seg, '--push') && /^(?:build|bake|up)$/.test(verb ?? '')) || vals(seg, '-o', '--output').some((o) => /type=registry|push=true/.test(o))) { seg.effect = 'deploy'; seg.scope = 'remote'; }
  if (words[0] === 'context' && (words[1] === 'use' || words[1] === 'update')) { seg.effect = 'change'; seg.scope = 'local'; return; }
  const outer = (key: string) => seg.env[key] ?? ctx.env[key];
  const host = vals(seg, '-H', '--host')[0] ?? outer('DOCKER_HOST');
  const contexts = [...vals(seg, '--context', '-c').filter((c) => c && !/[\s/]/.test(c)), ...(outer('DOCKER_CONTEXT') ? [outer('DOCKER_CONTEXT')!] : [])];
  if (host && !/^(?:unix|npipe):/.test(host)) {
    const h = hostOf(host);
    if (h) seg.hosts.push(h);
    seg.scope = h && isLocalHost(h) ? 'local' : 'remote';
  } else if (contexts.some((c) => !LOCAL_CONTEXT.test(c)) && (has(seg, '--context') || outer('DOCKER_CONTEXT') || namesContext(args, a))) seg.scope = 'remote';
}
/** `docker -c live volume rm x`: before the verb `-c` is the context, after it the CPU shares of a container. */
function namesContext(args: Tok[], verb: string | undefined): boolean {
  const at = args.findIndex((t) => /^-c(?:$|[^-])/.test(t.text));
  const until = args.findIndex((t) => t.text === verb);
  return at >= 0 && until > at;
}
/** Images whose entry point is the tool of that name. */
const IMAGE_IS_TOOL = /^(?:aws|terraform|kubectl|helm|flyway|liquibase|gcloud|az|ansible|ansible-playbook|rclone|restic|migrate|atlas|dbmate|sqitch|prisma|wrangler|vercel|packer|terragrunt|vault|skopeo|crane|goose|hasura|cypher-shell)$/;

// ── the whole command ───────────────────────────────────────────────────────

function analyzeInto(ctx: Ctx, command: string, parent: number | null, startCwd: string | null): number[] {
  const lexed = lex(command);
  let cwd = startCwd;
  const saved: Array<string | null> = [];
  const own: number[] = [];
  let pipedFrom: number | null = null;
  for (const part of lexed) {
    if (ctx.segments.length >= MAX_SEGMENTS) break;
    for (let k = 0; k < part.opens; k += 1) saved.push(cwd);
    // Substitutions run before the command that uses them.
    const feeders: number[] = [];
    if (ctx.depth < MAX_DEPTH) {
      for (const tok of part.toks) {
        for (const sub of tok.subs) {
          const made = analyzeInto({ ...ctx, depth: ctx.depth + 1 }, sub, parent, cwd);
          const last = made[made.length - 1];
          if (last !== undefined) feeders.push(last);
        }
      }
    }
    const at = readCommand(ctx, part.toks, part, cwd, parent);
    if (at != null) {
      own.push(at);
      const seg = ctx.segments[at]!;
      for (const f of feeders) if (ctx.segments[f]!.output_to == null) ctx.segments[f]!.output_to = at;
      if (pipedFrom != null) {
        const from = ctx.segments[pipedFrom]!;
        from.pipes_to = seg.program;
        from.output_to = at;
        feed(ctx, at, { text: from.program === 'echo' || from.program === 'printf' ? from.positionals.join(DB_CLIENTS.has(seg.program) && seg.program === 'redis-cli' ? '\n' : ' ') : null });
      }
      if (seg.program === 'export' || seg.program === 'set' || seg.program === 'setx') for (const [k, v] of Object.entries(seg.env)) ctx.env[k] = v;
      if ((seg.program === 'cd' || seg.program === 'pushd' || seg.program === 'set-location') && seg.positionals[0] !== undefined) cwd = joinCwd(cwd, seg.positionals[0]);
      else if (seg.program === 'cd' && seg.positionals.length === 0) cwd = '~';
      else if (seg.program === 'popd') cwd = null;
      pipedFrom = part.op === '|' ? at : null;
    } else if (part.op !== '|') pipedFrom = null;
    for (let k = 0; k < part.closes; k += 1) if (saved.length > 0) cwd = saved.pop() ?? null;
  }
  return own;
}

/** Did this segment write its output to a file, so that nothing of it is printed? */
const printsToFile = (seg: Draft): boolean => seg.redirects.some((r) => r.op.startsWith('>'));
/** `docker run -d` prints the id of the container and nothing of what runs in it. */
const isDetached = (seg: Draft): boolean => seg.program === 'docker' && Object.keys(seg.options).some((f) => f === '--detach' || /^-[a-z]*d[a-z]*$/.test(f));

/**
 * What a command prints inside a wrapper is what the wrapper prints:
 * `docker exec web cat .env | nc host 1234` sends the file. Parents come before
 * what they run, so one pass carries it through any depth.
 */
function carryOutput(segments: Draft[]): void {
  segments.forEach((seg, i) => {
    const outer = seg.parent == null ? undefined : segments[seg.parent];
    if (!outer || outer.output_to == null || outer.output_to === i || seg.output_to != null || printsToFile(seg) || isDetached(outer)) return;
    seg.output_to = outer.output_to;
    seg.pipes_to = outer.pipes_to;
  });
}

export function analyzeCommand(command: string): CommandAnalysis {
  const ctx: Ctx = { segments: [], depth: 0, env: Object.create(null) as Record<string, string> };
  const text = typeof command === 'string' ? command.slice(0, MAX_LENGTH) : '';
  if (text.trim()) {
    try {
      analyzeInto(ctx, text, null, null);
    } catch {
      // Unreadable text is an empty analysis, never an exception in the guard path.
    }
  }
  carryOutput(ctx.segments);
  return { segments: ctx.segments.map(({ tail: _tail, ...seg }) => seg) };
}
