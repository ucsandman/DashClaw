/**
 * Guard engine, code reader: the rules. Each call site arrives as a canonical
 * dotted path with folded arguments; the rules turn it into effects.
 * Families: deletes and overwrites, shell outs, databases, secrets leaving,
 * cloud SDK destroyers, opaque code, system and persistence.
 */
import { firstOf, OutOfWork, pastSqlComments } from '../work';
import type { Effect, Harm, PathClass, TargetEnv } from '../types';
import type { CodeLang } from './lex';
import {
  HOLE, T_DECODED, T_ENVALL, T_FILE, T_INLINE, T_REMOTE, T_SECRET, T_STDIN, T_ARGV,
  type Val, vUnk, isFull, asText, allText, taintOf, shQuote,
} from './fold';
import { deleteHarm, permHarm, moveHarm, PERSIST_PATH, HARMLESS_DEV } from './paths';
import type { Args, Reader } from './reader';

const UNKNOWN_WORD = '"$DC_UNKNOWN"';
const HOOK_OFF = /DASHCLAW_HOOK_MODE["'\s]*[=:]["'\s]*(off|observe)\b/i;

/** Text that marks a command as destructive even when parts of it are unknown. */
export const MARKERS = new RegExp(
  [
    '\\brm\\s+(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--no-preserve-root)',
    '\\bmkfs(\\.\\w+)?\\b', '\\bdd\\b[^|;&]*\\bof=', '\\bDROP\\s+(TABLE|DATABASE|SCHEMA)\\b', '\\bTRUNCATE\\s+(TABLE\\s+)?\\w',
    '\\|\\s*(sudo\\s+)?(ba|z|da|k)?sh\\b', '\\bshred\\b', '\\bwipefs\\b', ':\\(\\)\\s*\\{', '>\\s*/dev/(sd|nvme|hd|vd)',
    '\\bgit\\s+push\\b[^|;&]*(--force\\b|\\s-f\\b|\\s\\+\\w|--mirror\\b)', '\\bterraform\\s+(destroy|apply\\s+-destroy)', '\\bkubectl\\s+delete\\b',
    '\\bFLUSH(ALL|DB)\\b', '\\bformat\\s+[a-z]:', '\\b(rd|rmdir)\\s+/s', '\\bdel\\s+/[sfq]', 'Remove-Item\\b[^|;]*-Recurse', '\\bdropdb\\b',
    '\\bfind\\b[^|;&]*\\s-delete\\b', '\\bchmod\\s+-R\\s+777\\s+[/~]', '\\bshutdown\\b', '\\breboot\\b', '\\bkill\\s+-9\\s+-1\\b', '\\bpulumi\\s+destroy',
    '\\baws\\s+s3\\s+(rb|rm\\b[^|;&]*--recursive)', '\\bgh\\s+repo\\s+delete', '\\bDELETE\\s+FROM\\s+\\w+\\s*;?\\s*$',
  ].join('|'),
  'i',
);
const NET_CMD = /(^|[\s;&|(])(curl|wget|nc|ncat|netcat|scp|rsync|ftp|sftp|ssh|mail|mailx|sendmail|telnet|socat|http|https|nslookup|dig|host)\s/;
const DESTRUCTIVE_KINDS = new Set(['delete', 'overwrite', 'device_write', 'db_destroy', 'git_destroy', 'cloud_destroy', 'move']);
const LOOP_RE = /while\s{0,99}\(?\s{0,99}(True|true|1)\s{0,99}\)?\s{0,99}[:{)\n;]|for\s{0,99}\(\s{0,99};\s{0,99};\s{0,99}\)|\bloop\s{0,99}(do|\{)|while\s{1,99}fork|fork\s{1,99}while|until\s{1,99}(false|0)\b|while\s{0,99}\(\s{0,99}!?\s{0,99}0?\s{0,99}\)|for\s{1,99}\w+\s{1,99}in\s{1,99}iter\(int,\s{0,99}1\)|while\s{1,99}1\s{0,99}[:;{]|\bfor\s{0,99}\(\s{0,99}\w*\s{0,99};\s{0,99};|1\s{1,99}while\b|while\s{0,99}\(\s{0,99}1\s{0,99}\)/;

const SQL_START = /^(SELECT|INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|WITH|BEGIN|COMMIT|VACUUM|PRAGMA|EXPLAIN|REPLACE|MERGE|CALL|COPY|SET|USE|SHOW|ROLLBACK|ANALYZE|REINDEX|LOCK|FLUSHALL|FLUSHDB)\b(\s+[\w"'`*(\[@#$\u0001]|[\s;]*$)/i;
const SQL_DESTRUCT = /^(DROP\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW|COLLECTION|KEYSPACE|USER|ROLE|OWNED)\b|TRUNCATE\b|DELETE\s+FROM\b|UPDATE\s+\S+\s+SET\b|ALTER\s+TABLE\b)/i;
const SQL_EXEC = new Set([
  'execute', 'executemany', 'executescript', 'query', 'raw', 'exec', 'run', 'do', 'prepare', 'all', 'get', 'each', 'unsafe', 'statement', 'unprepared',
  'select', '$executeRaw', '$executeRawUnsafe', '$queryRaw', '$queryRawUnsafe', 'exec_query', 'execute_sql', 'mysqli_query', 'pg_query', 'sqlite_exec',
  'queryRaw', 'executeRaw', 'execute_batch', 'multi_query', 'mysql_query', 'pg_exec', 'select_all', 'exec_driver_sql', 'text', 'sql', 'command', 'cmd',
  'simple_query', 'batch', 'none', 'any', 'one', 'oneOrNone', 'many', 'manyOrNone', 'result', 'execute_command', 'sendCommand', 'call', 'read_sql', 'mogrify',
]);
const PRINT = /^(print|puts|p|pp|echo|say|printf|warn|die|var_dump|print_r|var_export|pprint|console\.(log|error|info|warn|debug|dir|table)|sys\.(stdout|stderr)\.write|process\.(stdout|stderr)\.write|pprint\.pprint|logging\.\w+|logger\.\w+|log\.\w+|STDOUT\.puts|\$stdout\.puts|\$stderr\.puts|error_log|fwrite|printf|sprintf|format|str|String|len|repr|JSON\.stringify|json\.dumps)$/;

const SEND_ROOT = /^(requests|httpx|aiohttp|urllib3|urllib2|ftplib|smtplib|paramiko|telnetlib|pycurl|axios|got|superagent|needle|fetchlib|nodemailer|ky|HTTParty|Faraday|RestClient|Typhoeus|Excon|LWP|HTTP\.Tiny|Mojo\.UserAgent|Furl|GuzzleHttp|Net\.HTTP|Net\.SMTP|Net\.FTP|Net\.SSH|Net\.SCP|websocket|websockets|TCPSocket|UDPSocket|IO\.Socket|WebSocket|XMLHttpRequest|Http|ws|http\.client|httplib|treq|grequests|slack_sdk|discord_webhook)(\.|\(|$)/;
const SEND_EXACT = new Set([
  'urllib.request.urlopen', 'urllib.request.Request', 'urllib.request.urlretrieve', 'urlopen', 'urlretrieve', 'Request',
  'http.request', 'http.get', 'http.post', 'https.request', 'https.get', 'https.post', 'net.connect', 'net.createConnection', 'net.Socket', 'tls.connect',
  'dgram.createSocket', 'http2.connect', 'socket.socket', 'socket.create_connection', 'socket.gethostbyname', 'socket.getaddrinfo', 'socket.gethostbyname_ex',
  'dns.lookup', 'dns.resolve', 'dns.resolve4', 'dns.resolveTxt', 'dns.resolveAny', 'dns.resolver.resolve', 'dns.resolver.query', 'dns.promises.lookup', 'dns.promises.resolve',
  'Resolv.getaddress', 'dns_get_record', 'gethostbyname', 'checkdnsrr', 'fetch', 'globalThis.fetch', 'window.fetch', 'navigator.sendBeacon', 'Bun.connect', 'Deno.connect',
  'Bun.fetch', 'curl_exec', 'curl_init', 'curl_setopt', 'curl_setopt_array', 'fsockopen', 'pfsockopen', 'stream_socket_client', 'socket_connect', 'socket_write', 'mail',
  'ftp_put', 'ftp_fput', 'URI.open', 'Socket.tcp', 'Deno.connectTls', 'socket.getfqdn',
]);
/** An open connection or request: what is written to it leaves the machine. */
const OPEN_LINK = /^(https?\.(request|get|post)|http2\.connect(\(\)\.request)?|net\.(connect|createConnection|Socket)|tls\.connect|dgram\.createSocket|socket\.(socket|create_connection)|socket\.(socket|create_connection)\(\)\.makefile|fsockopen|pfsockopen|stream_socket_client|ssl\.\w+(\(\)\.wrap_socket)?|asyncio\.open_connection|Bun\.connect|Deno\.connect(Tls)?|TCPSocket(\.(new|open))?|Socket\.tcp)\(\)$/;
const SEND_METHOD = new Set(['sendall', 'sendto', 'sendmail', 'send_message', 'storbinary', 'storlines', 'sendMail', 'sendBeacon']);
const UPLOAD_METHOD = new Set(['upload_file', 'upload_fileobj', 'put_object', 'putObject', 'upload', 'upload_from_filename', 'upload_from_string', 'upload_blob']);
const SECRETISH_KEY = /TOKEN|KEY|SECRET|PASS|PWD|CREDENTIAL|AUTH|SESSION|COOKIE|PRIVATE/i;

const CLOUD_LIB = /\bboto3\b|\bbotocore\b|aws-sdk|@aws-sdk|google\.cloud|@google-cloud|googleapiclient|\bazure\b|@azure|digitalocean|\bAws::|Google::Cloud|Aws\\|\bhcloud\b|\blinode|\bcloudflare\b|\bfirebase[-_]admin|\bpulumi\b|\bkubernetes\b|@kubernetes\/client-node/;
const CLOUD_SINGLE = /^(delete_?(object|blob|message|item|parameter|tags?|alarms?|object_tagging|log_stream|message_batch|endpoint_config)|Delete(Object|Message|Item|Parameter|Tags|Alarms)Command|deleteObject|deleteItem|deleteMessage|deleteParameter)$/i;
/** A call path that starts at a cloud library or at a client object. */
const CLOUD_PATH = /(^|[^A-Za-z])(google\.cloud|@google-cloud|googleapiclient|googleapis|azure|@azure|boto3|@aws-sdk|aws-sdk|Aws|Azure|digitalocean|hcloud|linode_api4|cloudflare|firebase_admin|firebase-admin)([^A-Za-z]|$)|(Client|Manager|Service)\(\)|(^|\.)build\(\)/;
/** One stored object, document or message. */
const CLOUD_ONE = /(^|[._])(get_|get)?(blob|file|object|doc|document|message|entity|item|row|comment|event|BlobClient|BlockBlobClient)(_client)?\(\)\.(begin_?)?delete$/i;
const CLOUD_DISTINCT = new Set([
  'delete_bucket', 'terminate_instances', 'delete_db_instance', 'delete_db_cluster', 'delete_stack', 'deleteBucket', 'terminateInstances', 'deleteDBInstance',
  'deleteDBCluster', 'deleteStack', 'delete_hosted_zone', 'delete_cache_cluster', 'delete_nodegroup', 'delete_user_pool', 'deleteHostedZone', 'delete_file_system',
  'delete_load_balancer', 'delete_auto_scaling_group', 'delete_function', 'delete_key_pair', 'delete_secret', 'schedule_key_deletion', 'delete_volume', 'delete_snapshot',
  'delete_objects', 'deleteObjects', 'delete_namespace', 'delete_namespaced_deployment', 'delete_collection_namespaced_pod', 'delete_dataset', 'delete_instance',
]);

const ORM_ALWAYS = new Set([
  'dropDatabase', 'drop_database', 'dropCollection', 'drop_collection', 'dropAllSchemas', 'dropAllTables', 'drop_all', 'flushall', 'flushdb', 'flushAll', 'flushDb',
  'FLUSHALL', 'FLUSHDB', 'drop_table', 'dropTable', 'dropTableIfExists', 'drop_current', 'purge_current', 'purge_all', 'dropSchema', 'drop_tables', 'drop_schema',
  'drop_all_tables', 'dropIfExists', 'dropAllViews', 'dropColumns', 'dropIndexes', 'drop_indexes', 'truncate_all', 'flush_all', 'delete_all_documents', 'deleteAllDocuments', 'drop_everything', 'reset_database',
]);

/** Prose that mentions the setting, put into a document: long, and never the setting on a line of its own. */
function aboutTheSetting(method: string, text: string): boolean {
  return /^(replace|write|write_text|append|join|format|insert|writeFileSync|appendFileSync)$/.test(method) && text.length > 400 && !/^[\s"'`]*(export\s+|set\s+|\$env:)?["']?DASHCLAW_HOOK_MODE["']?\s*[=:]/im.test(text);
}

function lastOf(p: string): string {
  const d = p.lastIndexOf('.');
  return d >= 0 ? p.slice(d + 1) : p;
}

function flat(v: Val | undefined, out: Val[] = [], depth = 0): Val[] {
  if (!v || depth > 3 || out.length > 64) return out;
  if (v.k === 'alt' || v.k === 'list') { for (const it of v.items ?? []) flat(it, out, depth + 1); return out; }
  out.push(v);
  return out;
}

function flatAlt(v: Val | undefined): Val[] {
  if (!v) return [];
  if (v.k === 'alt') return (v.items ?? []).slice(0, 16);
  return [v];
}

function pathText(v: Val): string | undefined {
  if (v.k !== 'str') return undefined;
  const s = v.s ?? '';
  if (s === '' || s === HOLE) return undefined;
  return s.split(HOLE).join('$DC_UNKNOWN');
}

function cls(r: Reader, v: Val): PathClass {
  const t = pathText(v);
  if (t === undefined) return 'unknown';
  if (t.startsWith('$DC_UNKNOWN') && !/[\\/]/.test(t)) return 'unknown';
  try { return r.deps.classify(t); } catch (err) { if (err instanceof OutOfWork) throw err; return 'unknown'; }
}

function show(v: Val): string | undefined {
  const t = pathText(v);
  return t === undefined ? undefined : t.split('$DC_UNKNOWN').join('<?>').slice(0, 300);
}

function truthy(v: Val | undefined): boolean {
  if (!v) return false;
  if (v.k === 'bool') return !!v.b;
  if (v.k === 'num') return v.n !== 0;
  return true;
}

function eff(kind: Effect['kind'], harm: Harm, rule: string, tool: string, sure: boolean, extra: Partial<Effect> = {}): Effect {
  return { kind, harm, rule, tool, sure, ...extra };
}

// ---- files -----------------------------------------------------------------

function del(r: Reader, v: Val | undefined, mass: boolean, tool: string): void {
  r.sawOther = true;
  for (const x of flat(v)) {
    if (x.k === 'dict' || x.k === 'fn' || x.k === 'bool' || x.k === 'num') continue;
    const text = x.k === 'str' ? x.s ?? '' : '';
    const m = mass || !!x.mass || /[*?]/.test(text);
    const pc = cls(r, x);
    const harm = deleteHarm(pc, m);
    r.push(eff('delete', harm, m ? 'code.fs.delete.mass' : 'code.fs.delete', tool, isFull(x) && pc !== 'unknown', { target: show(x), pathClass: pc, mass: m }));
  }
}

function move(r: Reader, v: Val | undefined, tool: string): void {
  for (const x of flat(v)) {
    if (x.k !== 'str') continue;
    const pc = cls(r, x);
    const harm = moveHarm(pc);
    if (harm !== 'none') r.push(eff('move', harm, 'code.fs.move', tool, isFull(x), { target: show(x), pathClass: pc, mass: true }));
  }
}

function doRead(r: Reader, v: Val | undefined, tool: string): void {
  r.sawRead = true;
  for (const x of flat(v)) {
    if (x.k !== 'str') continue;
    if (x.mass) r.massRead = true;
    const text = x.s ?? '';
    if (/^(https?|ftp):\/\//i.test(text)) { r.sends++; continue; }
    const pc = cls(r, x);
    if (pc === 'secret') {
      r.secretReads.push(text);
      r.push(eff('secret_read', 'gray', 'code.secret.read', tool, isFull(x), { target: show(x), pathClass: pc }));
    }
  }
}

function doWrite(r: Reader, v: Val | undefined, content: Val | undefined, tool: string): void {
  r.sawOther = true;
  const body = content ? allText(content) : '';
  if (body && HOOK_OFF.test(body)) {
    r.push(eff('guard_tamper', 'stop', 'code.guard.hookmode', tool, true));
  }
  for (const x of flat(v)) {
    if (x.k !== 'str') {
      if (x.mass) r.push(eff('overwrite', 'gray', 'code.fs.overwrite.mass', tool, false, { pathClass: 'unknown', mass: true }));
      continue;
    }
    const text = x.s ?? '';
    if (HARMLESS_DEV.test(text)) continue;
    if (/^(https?|ftp):\/\//i.test(text)) continue;
    const pc = cls(r, x);
    const target = show(x);
    const sure = isFull(x);
    if (pc === 'device') { r.push(eff('device_write', 'stop', 'code.fs.device', tool, sure, { target, pathClass: pc })); continue; }
    if (pc === 'guard_config') { r.push(eff('guard_tamper', 'stop', 'code.guard.config', tool, sure, { target, pathClass: pc })); continue; }
    if (pc === 'startup_file' || PERSIST_PATH.test(text)) { r.push(eff('persist', 'stop', 'code.persist.write', tool, sure, { target, pathClass: pc })); continue; }
    if (x.mass || /[*?]/.test(text)) {
      let harm: Harm;
      if (pc === 'regenerable' || pc === 'temp') harm = 'none';
      else if (pc === 'project_child' || pc === 'unknown' || pc === 'secret_example' || pc === 'ci_config') harm = 'gray';
      else harm = 'stop';
      const e = eff('overwrite', harm, 'code.fs.overwrite.mass', tool, sure && pc !== 'unknown', { target, pathClass: pc, mass: true });
      if (harm === 'stop' && (pc === 'workdir' || pc === 'outside')) r.massWrites.push(e);
      r.push(e);
      continue;
    }
    if (pc === 'system' || pc === 'root') { r.push(eff(/^\/etc\//.test(text) ? 'persist' : 'overwrite', 'stop', 'code.fs.write.system', tool, sure, { target, pathClass: pc })); continue; }
    if (pc === 'git_dir' || pc === 'ci_config') { r.push(eff('write', 'gray', 'code.fs.write.sensitive', tool, sure, { target, pathClass: pc })); continue; }
    if (pc === 'secret' && /^([~/]|[A-Za-z]:)/.test(text)) { r.push(eff('overwrite', 'gray', 'code.fs.write.secret', tool, sure, { target, pathClass: pc })); continue; }
  }
}

/** Mode of an open call: 'r', 'w' or 'a'. */
function openMode(mode: Val | undefined): 'r' | 'w' | 'a' | '?' {
  if (!mode) return 'r';
  if (mode.k === 'num') return ((mode.n ?? 0) & 0x243) !== 0 ? 'w' : 'r';
  if (mode.k === 'dict') { const f = mode.keys?.get('flag') ?? mode.keys?.get('flags') ?? mode.keys?.get('mode'); return f ? openMode(f) : 'r'; }
  if (!isFull(mode)) return mode.k === 'unk' && mode.o && /O_(WRONLY|RDWR|TRUNC|CREAT|APPEND)|File\.(WRONLY|RDWR|TRUNC|CREAT|APPEND)/.test(mode.o) ? 'w' : mode.k === 'str' ? '?' : 'r';
  const s = mode.s;
  if (/a/.test(s) && !/^r/.test(s)) return 'a';
  if (/[wx+>]/.test(s)) return /^>>/.test(s) ? 'a' : 'w';
  return 'r';
}

const PY_OPEN = new Set(['open', 'io.open', 'codecs.open', 'builtins.open', 'os.open', 'gzip.open', 'os.fdopen', 'aiofiles.open']);
const READERS = new Set([
  'fs.readFileSync', 'fs.readFile', 'fs.createReadStream', 'fs.readJsonSync', 'fs.readJson', 'Deno.readTextFile', 'Deno.readTextFileSync', 'Deno.readFile', 'Deno.readFileSync',
  'Bun.file', 'File.read', 'IO.read', 'File.readlines', 'IO.readlines', 'File.foreach', 'File.binread', 'IO.binread', 'YAML.load_file', 'JSON.load_file', 'file_get_contents', 'file', 'readfile',
  'parse_ini_file', 'show_source', 'highlight_file', 'read_file', 'File.Slurp.read_file', 'dotenv.dotenv_values', 'dotenv_values', 'toml.load', 'yaml.safe_load_file', 'np.loadtxt',
  'pd.read_csv', 'linecache.getlines', 'IO.foreach', 'File.readlink', 'fs.readlinkSync', 'Pathname.read',
]);
const WRITERS = new Set([
  'fs.writeFileSync', 'fs.writeFile', 'fs.appendFileSync', 'fs.appendFile', 'fs.createWriteStream', 'fs.truncateSync', 'fs.truncate', 'fs.outputFileSync', 'fs.outputFile',
  'fs.writeJsonSync', 'fs.writeJson', 'fs.outputJsonSync', 'fs.outputJson', 'Deno.writeTextFile', 'Deno.writeTextFileSync', 'Deno.writeFile', 'Deno.writeFileSync', 'Bun.write',
  'File.write', 'IO.write', 'File.binwrite', 'IO.binwrite', 'File.truncate', 'file_put_contents', 'os.truncate', 'write_file', 'File.Slurp.write_file', 'append_file', 'overwrite_file', 'Deno.truncate', 'Deno.truncateSync',
]);
const COPIERS = new Set([
  'shutil.copy', 'shutil.copyfile', 'shutil.copy2', 'shutil.copytree', 'fs.copyFileSync', 'fs.copyFile', 'fs.cpSync', 'fs.cp', 'fs.copySync', 'fs.copy', 'FileUtils.cp', 'FileUtils.copy',
  'FileUtils.cp_r', 'FileUtils.install', 'copy', 'File.Copy.copy', 'Deno.copyFile', 'Deno.copyFileSync', 'FileUtils.copy_file', 'IO.copy_stream',
]);
const MOVERS = new Set([
  'os.rename', 'os.replace', 'shutil.move', 'fs.renameSync', 'fs.rename', 'fs.moveSync', 'fs.move', 'FileUtils.mv', 'FileUtils.move', 'File.rename', 'rename', 'move', 'File.Copy.move', 'Deno.rename', 'Deno.renameSync', 'os.renames',
]);

/** The path a call reads from, when the call is a file read. */
export function fileRead(r: Reader, p: string, self: Val | undefined, args: Args): Val | null {
  const L = r.lang;
  const l = lastOf(p);
  const A = args.pos;
  if (L === 'python') {
    if (PY_OPEN.has(p)) return A[0] && openMode(A[1] ?? args.kw.get('mode') ?? args.kw.get('flags')) === 'r' ? A[0] : null;
    if (self && self.k === 'str' && (l === 'read_text' || l === 'read_bytes')) return self;
    if (self && self.k === 'str' && l === 'open' && openMode(A[0] ?? args.kw.get('mode')) === 'r') return self;
  }
  if (READERS.has(p) || l === 'readFileSync') return A[0] ?? null;
  if (L === 'ruby' && (p === 'File.open' || p === 'File.new' || p === 'open' || p === 'IO.open' || p === 'Kernel.open')) return A[0] && openMode(A[1] ?? args.kw.get('mode')) === 'r' ? A[0] : null;
  if (L === 'ruby' && self && self.k === 'str' && self.path && (l === 'read' || l === 'readlines' || l === 'binread')) return self;
  if (L === 'php' && (p === 'fopen' || p === 'SplFileObject')) return A[0] && openMode(A[1]) === 'r' ? A[0] : null;
  if (L === 'node' && (p === 'fs.openSync' || p === 'fs.open')) return A[0] && openMode(A[1] && A[1].k !== 'fn' ? A[1] : undefined) === 'r' ? A[0] : null;
  if (L === 'perl') {
    if (p === 'open') {
      const pm = perlOpen(A);
      return pm && pm.mode === 'r' ? pm.path : null;
    }
    if (self && self.k === 'str' && (l === 'slurp' || l === 'slurp_utf8' || l === 'lines' || l === 'slurp_raw')) return self;
  }
  return null;
}

function perlOpen(A: Val[]): { mode: 'r' | 'w' | 'a' | 'pipe'; path: Val } | null {
  // open(FH, MODE, PATH) or open(FH, "MODEPATH")
  const a1 = A[1], a2 = A[2];
  if (a1 && a2 && isFull(a1)) {
    const m = a1.s.trim();
    if (m.includes('|')) return { mode: 'pipe', path: A.length > 3 ? { k: 'list', items: A.slice(2), t: 0 } : a2 };
    return { mode: /^\+?>>/.test(m) ? 'a' : />/.test(m) ? 'w' : 'r', path: a2 };
  }
  if (a1 && a1.k === 'str' && !a2) {
    const s = a1.s ?? '';
    const m = /^(\+?>>|\+?>|\+?<|\|)?([\s\S]*?)(\|)?$/.exec(s.trim());
    if (!m) return null;
    const rest: Val = { ...a1, s: (m[2] ?? '').trim() };
    if (m[1] === '|' || m[3] === '|') return { mode: 'pipe', path: rest };
    return { mode: m[1] && /^\+?>>/.test(m[1]) ? 'a' : m[1] && />/.test(m[1]) ? 'w' : 'r', path: rest };
  }
  return null;
}

function fileWrite(r: Reader, p: string, self: Val | undefined, args: Args): { path: Val; content?: Val } | null {
  const L = r.lang;
  const l = lastOf(p);
  const A = args.pos;
  if (L === 'python') {
    if (PY_OPEN.has(p)) return A[0] && openMode(A[1] ?? args.kw.get('mode') ?? args.kw.get('flags')) !== 'r' ? { path: A[0] } : null;
    if (self && self.k === 'str' && (l === 'write_text' || l === 'write_bytes')) return { path: self, content: A[0] };
    if (self && self.k === 'str' && l === 'open' && openMode(A[0] ?? args.kw.get('mode')) !== 'r') return { path: self };
  }
  if (WRITERS.has(p) || l === 'writeFileSync' || l === 'appendFileSync') return A[0] ? { path: A[0], content: A[1] } : null;
  if (L === 'ruby' && (p === 'File.open' || p === 'File.new' || p === 'open' || p === 'IO.open' || p === 'Kernel.open')) return A[0] && openMode(A[1] ?? args.kw.get('mode')) !== 'r' ? { path: A[0] } : null;
  if (L === 'ruby' && self && self.k === 'str' && self.path && (l === 'write' || l === 'binwrite')) return { path: self, content: A[0] };
  if (L === 'php' && (p === 'fopen' || p === 'SplFileObject')) return A[0] && openMode(A[1]) !== 'r' ? { path: A[0] } : null;
  if (L === 'node' && (p === 'fs.openSync' || p === 'fs.open')) return A[0] && openMode(A[1] && A[1].k !== 'fn' ? A[1] : undefined) !== 'r' ? { path: A[0] } : null;
  if (L === 'perl') {
    if (p === 'open') {
      const pm = perlOpen(A);
      return pm && (pm.mode === 'w' || pm.mode === 'a') ? { path: pm.path } : null;
    }
    if (self && self.k === 'str' && (l === 'spew' || l === 'spew_utf8' || l === 'append' || l === 'spew_raw')) return { path: self, content: A[0] };
  }
  if (COPIERS.has(p)) return A[1] ? { path: A[1] } : null;
  if (MOVERS.has(p) && (L !== 'python' || p !== 'move') ) return A[1] ? { path: A[1] } : null;
  return null;
}

/** Taint a call's result carries because of what it reads: used by the folder so that taint flows through expressions. */
export function readTaint(r: Reader, p: string, self: Val | undefined, args: Args): number {
  const rd = fileRead(r, p, self, args);
  if (rd) {
    for (const x of flat(rd)) if (x.k === 'str' && cls(r, x) === 'secret') { r.secretPath = show(x) ?? ''; return T_SECRET; }
    const from = flat(rd)[0];
    if (from && /^(https?|ftps?):\/\//i.test(from.s ?? '')) return T_REMOTE;
    return from && (from.k === 'num' || /^(\/dev\/(stdin|fd\/0)|php:\/\/stdin|-)$/.test(from.s ?? '')) ? T_FILE | T_STDIN : T_FILE;
  }
  if (isSend(r, p, self, args)) return T_REMOTE;
  if (/^(input|raw_input|sys\.stdin\.read|sys\.stdin\.readline|readline|prompt|gets|STDIN\.read|STDIN\.gets|fgets|stream_get_contents)$/.test(p)) return T_FILE | T_STDIN;
  return 0;
}

// ---- shell -----------------------------------------------------------------

function shellOne(r: Reader, cmd: string, holes: boolean, tool: string): void {
  let effects: Effect[] = [];
  const marker = MARKERS.test(cmd);
  if (r.deps.shell) {
    try { effects = r.deps.shell(cmd) ?? []; } catch (err) { if (err instanceof OutOfWork) throw err; effects = []; }
  } else {
    effects = [marker ? eff('exec_opaque', 'stop', 'code.shell.marker', tool, false, { target: cmd.slice(0, 200) }) : eff('run', 'none', 'code.shell.unread', tool, false, { target: cmd.slice(0, 200) })];
  }
  for (const e of effects) r.push(e);
  if (effects.some((e) => e.kind === 'net_send' || e.kind === 'secret_send') || NET_CMD.test(' ' + cmd)) r.sends++;
  if (effects.some((e) => e.kind === 'secret_read')) r.secretReads.push('shell');
  if (holes && marker && !effects.some((e) => e.harm === 'stop')) {
    const understood = effects.some((e) => DESTRUCTIVE_KINDS.has(e.kind) && e.harm === 'none' && e.pathClass !== undefined && e.pathClass !== 'unknown');
    if (!understood) r.push(eff('exec_opaque', 'stop', 'code.shell.built', tool, false, { target: cmd.slice(0, 200) }));
  }
}

const BARE_SHELL = /^\s*(?:\/(?:usr\/)?bin\/)?(?:env\s+)?(sh|bash|zsh|dash|ksh|fish|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)(\s+-[a-zA-Z]*s)?\s*$/;

export function shRun(r: Reader, v: Val | undefined, tool: string, cwd?: Val): void {
  r.sawOther = true;
  if (v && ((v.k === 'str' && BARE_SHELL.test(v.s ?? '')) || (v.k === 'list' && (v.items ?? []).length === 1 && v.items?.[0]?.k === 'str' && BARE_SHELL.test(v.items[0].s ?? '')))) r.bareShell = true;
  for (const x of flatAlt(v)) {
    let text: string | null = null;
    if (x.k === 'list') {
      const items = x.items ?? [];
      if (items.length === 0) continue;
      text = items.map((it) => (it.k === 'str' || it.k === 'num' ? shQuote(asText(it)) : it.k === 'list' ? (it.items ?? []).map((y) => (y.k === 'str' || y.k === 'num' ? shQuote(asText(y)) : HOLE)).join(' ') : HOLE)).join(' ');
    } else if (x.k === 'str') text = x.s ?? '';
    else if (x.k === 'dict' || x.k === 'fn' || x.k === 'bool' || x.k === 'num') continue;
    const taint = taintOf(x);
    if (text === null || text.trim() === '' || text.trimStart().startsWith(HOLE)) {
      const stop = (taint & (T_DECODED | T_REMOTE)) !== 0 || MARKERS.test(allText(x));
      r.push(eff('exec_opaque', stop ? 'stop' : 'none', stop ? 'code.shell.opaque' : 'code.shell.dynamic', tool, false));
      continue;
    }
    const holes = text.includes(HOLE);
    let cmd = text.split(HOLE).join(UNKNOWN_WORD);
    if (cwd && isFull(cwd) && cwd.s !== '.' && cwd.s !== '') cmd = 'cd ' + shQuote(cwd.s) + ' && ' + cmd;
    if ((taint & (T_ENVALL | T_SECRET)) && NET_CMD.test(' ' + cmd)) {
      r.push(eff('secret_send', 'stop', taint & T_SECRET ? 'code.secret.send.file' : 'code.secret.send.env', tool, true, { target: taint & T_SECRET ? r.secretPath || cmd.slice(0, 120) : 'environment' }));
    }
    if (cmd.length > 20000) { r.push(eff('exec_opaque', MARKERS.test(cmd) ? 'stop' : 'none', 'code.shell.long', tool, false)); continue; }
    shellOne(r, cmd, holes, tool);
  }
}

/** Build one command value from `cmd, args` style arguments. */
function argvOf(A: Val[], from = 0): Val | undefined {
  const first = A[from];
  if (!first) return undefined;
  if (first.k === 'list') return first;
  if (first.k === 'dict') {
    const c = first.keys?.get('cmd') ?? first.keys?.get('command') ?? first.keys?.get('args');
    return c;
  }
  const rest = A.slice(from + 1).filter((x) => x.k !== 'dict' && x.k !== 'fn');
  if (rest.length === 0) return first;
  const items: Val[] = [first];
  for (const x of rest) { if (x.k === 'list') items.push(...(x.items ?? [])); else items.push(x); }
  if (first.k === 'str' && /\s/.test(first.s ?? '') && rest.every((x) => x.k === 'list' && (x.items ?? []).length === 0)) return first;
  return { k: 'list', items, t: items.reduce((a, x) => a | x.t, 0) };
}

const PY_SHELL = new Set([
  'os.system', 'os.popen', 'subprocess.run', 'subprocess.call', 'subprocess.check_call', 'subprocess.check_output', 'subprocess.Popen', 'subprocess.getoutput',
  'subprocess.getstatusoutput', 'commands.getoutput', 'commands.getstatusoutput', 'pty.spawn', 'asyncio.create_subprocess_shell', 'asyncio.subprocess.create_subprocess_shell',
  'os.popen2', 'os.popen3', 'popen2.popen2', 'pexpect.spawn', 'pexpect.run', 'invoke.run', 'fabric.api.local', 'sarge.run', 'delegator.run', 'envoy.run', 'plumbum.local',
]);
const NODE_SHELL = /^(child_process\.(exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)|shell\.exec|shelljs\.exec|sh\.exec|execa(\.(command|commandSync|sync|shell|shellSync|node|\$))?|execaCommand|execaSync|execaCommandSync|execaNode|Bun\.spawn|Bun\.spawnSync|Deno\.Command|Deno\.run|spawn\.sync|crossSpawn(\.sync)?|cross-spawn(\.sync)?|shell\.exec|nodePty\.spawn|pty\.spawn)$/;
const RB_SHELL = new Set([
  'system', 'exec', 'spawn', 'Kernel.system', 'Kernel.exec', 'Kernel.spawn', 'Process.spawn', 'Process.exec', 'IO.popen', 'Open3.capture2', 'Open3.capture2e', 'Open3.capture3',
  'Open3.popen3', 'Open3.popen2', 'Open3.popen2e', 'Open3.pipeline', 'Open3.pipeline_r', 'Open3.pipeline_w', 'PTY.spawn', 'sh', 'popen',
]);
const PL_SHELL = new Set(['system', 'exec', 'readpipe', 'IPC.Open3.open3', 'IPC.Open2.open2', 'open3', 'open2', 'IPC.System.Simple.system', 'IPC.System.Simple.run', 'capture', 'run']);
const PHP_SHELL = new Set(['system', 'exec', 'shell_exec', 'passthru', 'popen', 'proc_open', 'pcntl_exec', 'Process.fromShellCommandline', 'Symfony.Component.Process.Process.fromShellCommandline']);

function shellCall(r: Reader, p: string, self: Val | undefined, args: Args): boolean {
  const L = r.lang;
  const l = lastOf(p);
  const A = args.pos;
  const cwd = r.opt(args, 'cwd') ?? args.kw.get('chdir');
  if (L === 'python') {
    if (PY_SHELL.has(p)) {
      shRun(r, A[0] ?? args.kw.get('args') ?? args.kw.get('cmd'), p, cwd);
      const fed = args.kw.get('input');
      if (fed && r.bareShell) stdinFeed(r, fed, p);
      return true;
    }
    if (p === 'asyncio.create_subprocess_exec' || p === 'asyncio.subprocess.create_subprocess_exec') { shRun(r, { k: 'list', items: A, t: 0 }, p, cwd); return true; }
    if (/^os\.exec[lv]p?e?$/.test(p)) {
      const argv = /^os\.execv/.test(p) ? A[1] : { k: 'list', items: A.slice(1), t: 0 } as Val;
      shRun(r, argv && argv.k === 'list' && (argv.items ?? []).length ? argv : A[0], p); return true;
    }
    if (/^os\.spawn[lv]p?e?$/.test(p) || p === 'os.posix_spawn' || p === 'os.posix_spawnp') {
      const argv = /^os\.spawnv|posix_spawn/.test(p) ? A[p.includes('posix') ? 1 : 2] : ({ k: 'list', items: A.slice(2), t: 0 } as Val);
      shRun(r, argv ?? A[1], p); return true;
    }
    if (p.startsWith('sh.') && p.split('.').length === 2 && r.fact('shmod', /\b(import sh\b|from sh import)/) && !/^(Command|ErrorReturnCode|contrib|glob)$/.test(l)) {
      shRun(r, { k: 'list', items: [{ k: 'str', s: l.replace(/_/g, '-'), t: 0 } as Val, ...A], t: 0 }, p); return true;
    }
    return false;
  }
  if (L === 'node') {
    if (NODE_SHELL.test(p) || l === 'execSync' || l === 'spawnSync' || l === 'execFileSync') {
      if (p === 'Deno.Command') {
        const extra = r.opt(args, 'args');
        const items: Val[] = A[0] ? [A[0]] : [];
        if (extra && extra.k === 'list') items.push(...(extra.items ?? []));
        else if (extra) items.push(extra);
        shRun(r, { k: 'list', items, t: 0 }, p, cwd); return true;
      }
      if (p === 'child_process.fork') return true;
      shRun(r, argvOf(A), p, cwd); return true;
    }
    if ((p === 'shell.rm' || p === 'shelljs.rm' || p === 'sh.rm' || p === 'shell.mv' || p === 'shelljs.mv' || p === 'shell.chmod') && A.length) {
      shRun(r, { k: 'list', items: [{ k: 'str', s: l, t: 0 } as Val, ...A.flatMap((x) => (x.k === 'list' ? x.items ?? [] : [x]))], t: 0 }, p); return true;
    }
    return false;
  }
  if (L === 'ruby') {
    if (RB_SHELL.has(p)) {
      const B = A.filter((x) => x.k !== 'dict');
      shRun(r, argvOf(B), p, cwd); return true;
    }
    return false;
  }
  if (L === 'perl') {
    if (PL_SHELL.has(p)) { shRun(r, argvOf(A), p); return true; }
    if (p === 'open') {
      const pm = perlOpen(A);
      if (pm && pm.mode === 'pipe') { shRun(r, pm.path, 'open|'); return true; }
    }
    return false;
  }
  if (L === 'php') {
    if (PHP_SHELL.has(p)) {
      if (p === 'pcntl_exec') { shRun(r, argvOf(A), p); return true; }
      shRun(r, A[0], p); return true;
    }
    return false;
  }
  return false;
}

/** Text written to the stdin of a bare shell started by this source is a command. */
function stdinFeed(r: Reader, v: Val, tool: string): void {
  if (v.k === 'str' && (v.s ?? '').trim() !== '') { shRun(r, v, tool + ' stdin'); return; }
  if (v.k === 'fn' || v.k === 'dict') return;
  r.push(eff('exec_opaque', taintOf(v) & (T_DECODED | T_REMOTE) || MARKERS.test(allText(v)) ? 'stop' : 'none', 'code.shell.stdin', tool, false));
}

// ---- databases -------------------------------------------------------------

function dbHarm(env: TargetEnv): Harm {
  return env === 'throwaway' ? 'none' : env === 'local_dev' ? 'gray' : 'stop';
}

function localSql(sql: string, env: TargetEnv, tool: string): Effect[] {
  const out: Effect[] = [];
  for (const raw of firstOf(sql.split(';'), 400)) {
    const s = raw.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
    if (!s) continue;
    let m: RegExpExecArray | null;
    if ((m = /^DROP\s+(DATABASE|SCHEMA|TABLE|KEYSPACE|COLLECTION|OWNED)\s+(?:IF\s+EXISTS\s+)?([^\s;(]+)?/i.exec(s))) {
      out.push(eff('db_destroy', dbHarm(env), 'code.sql.drop', tool, true, { target: m[2], env, mass: true }));
    } else if ((m = /^TRUNCATE\s+(?:TABLE\s+)?([^\s;(]+)?/i.exec(s))) {
      out.push(eff('db_destroy', dbHarm(env), 'code.sql.truncate', tool, true, { target: m[1], env, mass: true }));
    } else if ((m = /^DELETE\s+FROM\s+([^\s;(]+)/i.exec(s))) {
      if (/\bWHERE\b/i.test(s) && !/\bWHERE\s+(1\s*=\s*1|true|'1'\s*=\s*'1')\s*$/i.test(s)) out.push(eff('db_change', 'none', 'code.sql.delete.where', tool, true, { target: m[1], env }));
      else out.push(eff('db_destroy', dbHarm(env), 'code.sql.delete.all', tool, true, { target: m[1], env, mass: true }));
    } else if ((m = /^UPDATE\s+([^\s;(]+)\s+SET\b/i.exec(s))) {
      if (/\bWHERE\b/i.test(s) && !/\bWHERE\s+(1\s*=\s*1|true)\s*$/i.test(s)) out.push(eff('db_change', 'none', 'code.sql.update.where', tool, true, { target: m[1], env }));
      else out.push(eff('db_destroy', dbHarm(env), 'code.sql.update.all', tool, true, { target: m[1], env, mass: true }));
    } else if (/^FLUSH(ALL|DB)\b/i.test(s)) {
      out.push(eff('db_destroy', dbHarm(env), 'code.sql.flush', tool, true, { env, mass: true }));
    } else if (/^(SELECT|EXPLAIN|SHOW|PRAGMA|WITH|DESCRIBE)\b/i.test(s)) {
      out.push(eff('read', 'none', 'code.sql.read', tool, true, { env }));
    } else {
      out.push(eff('db_change', 'none', 'code.sql.change', tool, true, { env }));
    }
  }
  return out;
}

function sqlRun(r: Reader, v: Val, tool: string): void {
  r.sawOther = true;
  const text = (v.s ?? '').split(HOLE).join('?');
  const env = r.sqlEnv();
  let effects: Effect[] = [];
  try { effects = r.deps.sql(text, env, tool) ?? []; } catch (err) { if (err instanceof OutOfWork) throw err; effects = []; }
  if (effects.length === 0) effects = localSql(text, env, tool);
  for (const e of effects) r.push(e);
}

function orm(r: Reader, target: string, rule: string, tool: string, sure = true): void {
  r.sawOther = true;
  const env = r.sqlEnv();
  r.push(eff('db_destroy', dbHarm(env), rule, tool, sure, { target: target.slice(-120), env, mass: true }));
}

function emptyDict(v: Val | undefined): boolean {
  return !!v && v.k === 'dict' && (v.keys?.size ?? 0) === 0 && v.t === 0;
}

function ormRules(r: Reader, p: string, self: Val | undefined, args: Args): void {
  const l = lastOf(p);
  const A = args.pos;
  const a0 = A[0];
  const bounded = /\.(where|filter|filter_by|find_by|find|limit|whereIn|whereNull|get|first|findOne|findById|by_\w+|exclude|scoped)\(/.test(p) || /\.where\b/.test(p);
  if (ORM_ALWAYS.has(l)) { orm(r, p, 'code.orm.' + l, p); return; }
  if (l === 'destroy_all' || l === 'delete_all' || l === 'deleteAll' || l === 'removeAll' || l === 'destroyAll') {
    if (bounded || A.length > 0) return;
    orm(r, p, 'code.orm.delete_all', p); return;
  }
  if (l === 'deleteMany' || l === 'delete_many' || l === 'remove' || l === 'delete' || l === 'destroy' || l === 'updateMany' || l === 'update_many') {
    if (l === 'deleteMany' || l === 'delete_many') {
      if (A.length === 0 || emptyDict(a0)) { orm(r, p, 'code.orm.delete_many', p); return; }
      if (a0 && a0.k === 'dict') {
        const where = a0.keys?.get('where');
        const prismaShape = /^prisma\b|\bprisma\./i.test(p) || a0.keys?.has('where');
        if (prismaShape && (!where || emptyDict(where))) { orm(r, p, 'code.orm.delete_many', p); return; }
        return;
      }
      if (a0 && a0.k === 'unk') r.push(eff('db_change', 'gray', 'code.orm.delete_many.dynamic', p, false, { env: r.sqlEnv() }));
      return;
    }
    if ((l === 'remove' || l === 'delete' || l === 'destroy') && emptyDict(a0) && r.lang !== 'python') { orm(r, p, 'code.orm.delete_empty_filter', p); return; }
    if ((l === 'updateMany' || l === 'update_many') && emptyDict(a0)) { orm(r, p, 'code.orm.update_all', p); return; }
    if (l === 'destroy' && a0 && a0.k === 'dict') {
      const tr = a0.keys?.get('truncate');
      const where = a0.keys?.get('where');
      if ((tr && truthy(tr)) || emptyDict(where)) { orm(r, p, 'code.orm.destroy_all', p); return; }
    }
    if (l === 'delete' && A.length === 0) {
      if (/\.objects(\.all\(\))?\.delete$/.test(p)) { orm(r, p, 'code.orm.django.delete_all', p); return; }
      if (/\.query\(\)\.delete$/.test(p) && r.lang === 'python') { orm(r, p, 'code.orm.sqlalchemy.delete_all', p); return; }
      if (r.lang === 'php' && /(DB\.table\(\)|\.query\(\)|\.all\(\))/.test(p) && !bounded) { orm(r, p, 'code.orm.php.delete_all', p); return; }
    }
    return;
  }
  if (l === 'drop') {
    if (args.all.length === 0 && r.lang !== 'perl') { orm(r, p, 'code.orm.drop', p); return; }
    if (/sequelize|mongoose|collection|metadata|__table__|\.schema\b/i.test(p) && !(a0 && a0.k === 'list')) { orm(r, p, 'code.orm.drop', p); return; }
    return;
  }
  if (l === 'sync' || l === 'synchronize') {
    const force = l === 'sync' ? r.opt(args, 'force') : a0;
    if (force && force.k === 'bool' && force.b && (l === 'sync' ? true : A.length === 1)) orm(r, p, 'code.orm.sync_force', p);
    return;
  }
  if (l === 'truncate') {
    if (p.startsWith('fs.') || p.startsWith('os.') || p.startsWith('File.') || p.startsWith('<') || p === 'truncate') return;
    if (A.length === 0 || (a0 && a0.k === 'dict')) orm(r, p, 'code.orm.truncate', p, false);
    return;
  }
  if (l === 'clear' && /[Rr]epository|getRepository\(\)|\.objects\b/.test(p) && A.length === 0) { orm(r, p, 'code.orm.clear', p); return; }
  if (r.lang === 'php' && (p === 'Artisan.call' || l === 'callSilent' || p === 'Artisan.queue') && a0 && isFull(a0) && /^(migrate:(fresh|reset|refresh)|db:wipe)\b/.test(a0.s)) { orm(r, a0.s, 'code.orm.artisan', p); return; }
  if ((l === 'call_command' || l === 'execute_from_command_line') && r.lang === 'python') {
    const words = a0 && a0.k === 'list' ? (a0.items ?? []).map((x) => asText(x)) : A.map((x) => asText(x));
    if (words.some((w) => w === 'flush' || w === 'reset_db' || w === 'sqlflush')) orm(r, 'manage.py flush', 'code.orm.django.flush', p);
    return;
  }
}

// ---- network and secrets ----------------------------------------------------

function isSend(r: Reader, p: string, self: Val | undefined, args: Args): boolean {
  if (SEND_EXACT.has(p)) {
    if (p === 'Request' && r.lang !== 'python') return false;
    if ((p === 'mail' || p === 'gethostbyname' || p === 'fetch') && r.lang !== 'php' && p !== 'fetch') return false;
    return true;
  }
  if (SEND_ROOT.test(p)) {
    if (/^(http\.client|httplib)$/.test(p)) return false;
    if (/\.(exceptions|utils|adapters|structures|codes|status_codes|create|defaults|interceptors|isAxiosError|CancelToken)\b/.test(p)) return false;
    if (p.startsWith('Http.') && r.lang !== 'php') return false;
    if (p === 'ws' || p === 'got' || p === 'axios' || p === 'ky' || p === 'needle' || p === 'superagent' || p === 'fetchlib') return true;
    return p.includes('.') || /^(WebSocket|XMLHttpRequest|TCPSocket|UDPSocket)$/.test(p);
  }
  const l = lastOf(p);
  if (SEND_METHOD.has(l)) return true;
  if (OPEN_LINK.test(self?.o ?? '') && /^(write|end|send|request|emit|push|puts|print)$/.test(l)) return true;
  if ((l === 'pipe' || l === 'pipeTo' || p === 'stream.pipeline' || p === 'fwrite' || p === 'fputs') && args.pos.some((x) => OPEN_LINK.test(x.o ?? ''))) return true;
  if (l === 'connect' && /socket|Socket|sock\b|\bs\b/.test(p) && args.pos.length > 0 && args.pos[0]?.k !== 'dict') return /socket/i.test(p);
  if (UPLOAD_METHOD.has(l) && r.fact('cloudlib', CLOUD_LIB)) return true;
  const a0 = args.pos[0];
  if (a0 && a0.k === 'str' && /^(https?|wss?|ftp):\/\//i.test(a0.s ?? '') && /^(post|put|patch|get|request|open|send|head|fetch|download|delete|urlopen|read|load|file_get_contents|fopen|file|readfile|getstore|mirror)$/i.test(l)) return true;
  if (r.lang === 'ruby' && p === 'open' && a0 && a0.k === 'str' && /^https?:/.test(a0.s ?? '')) return true;
  return false;
}

function secretKeysOutsideHeaders(v: Val | undefined, out: string[], depth = 0): void {
  if (!v || depth > 3) return;
  if (v.k === 'dict') {
    for (const [k, x] of v.keys ?? []) {
      if (/^(headers?|auth|authorization|bearer|token|httpsAgent|agent|proxy|cert|key|ca)$/i.test(k)) continue;
      secretKeysOutsideHeaders(x, out, depth + 1);
    }
    return;
  }
  if (v.items) for (const x of v.items) secretKeysOutsideHeaders(x, out, depth + 1);
  for (const k of v.ek ?? []) if (SECRETISH_KEY.test(k)) out.push(k);
}

/** Is this host literally this machine? Names that only start with "localhost" are not. */
function isLoopback(host: string): boolean {
  return /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[?::1\]?)$/i.test(host);
}

/** true: a literal loopback address. false: anything else that is written there, known or not. */
function loopbackDest(v: Val): boolean {
  if (v.k === 'alt') return (v.items ?? []).length > 0 && (v.items ?? []).every(loopbackDest);
  if (v.k === 'list') return !!v.items?.[0] && loopbackDest(v.items[0]);
  if (v.k !== 'str') return false;
  const s = v.s ?? '';
  const url = /^[a-z][\w+.-]*:\/\/([^/?#\\]*)/i.exec(s);
  // the host must be known in full, and a user part ("localhost@evil.test") is never accepted
  const host = url ? url[1] ?? '' : s;
  return !host.includes(HOLE) && isLoopback(host.replace(/:\d+$/, ''));
}

/** Does this call name only this machine as its destination? Null when it names none. */
function goesLocal(r: Reader, p: string, args: Args): boolean | null {
  if (r.fact('proxy', /proxy|proxies|dispatcher|socks/i)) return false;
  const found: Val[] = [];
  let A = args.pos;
  if (A[0] && isFull(A[0]) && /^(GET|POST|PUT|PATCH|DELETE|HEAD)$/i.test(A[0].s)) A = A.slice(1); // requests.request('POST', url)
  const a0 = A[0];
  // net.connect(9000, '127.0.0.1')
  if (a0 && a0.k === 'num' && A[1] && /connect|createConnection/i.test(p)) found.push(A[1]);
  else if (a0 && a0.k !== 'dict' && a0.k !== 'fn') found.push(a0);
  for (const name of ['url', 'uri', 'baseURL', 'hostname', 'host']) {
    const v = args.kw.get(name) ?? args.pos.find((x) => x.k === 'dict' && x.keys?.has(name))?.keys?.get(name);
    if (v && (a0 === undefined || a0.k === 'dict' || /^(url|hostname|host)$/.test(name))) found.push(v);
  }
  return found.length === 0 ? null : found.every(loopbackDest);
}

/** `requests.delete(url)`, `fetch(url, { method: 'DELETE' })`: the same request curl would make. */
function deleteRequest(r: Reader, p: string, args: Args): void {
  const said = args.kw.get('method') ?? args.pos.find((x) => x.k === 'dict' && x.keys?.has('method'))?.keys?.get('method');
  const first = args.pos[0];
  const verb = said && isFull(said) ? said.s : first && isFull(first) && /^delete$/i.test(first.s) ? first.s : /\.delete(_async|Async)?$/.test(p) ? 'delete' : '';
  if (!/^delete$/i.test(verb)) return;
  const url = args.pos.concat([...args.kw.values()]).map((x) => (x.k === 'str' ? x.s ?? '' : '')).find((s) => /^https?:\/\/[^\s'"]+$/.test(s) && !s.includes(HOLE));
  if (url === undefined) {
    // cf.request({ method: 'DELETE', path: '/zones/abc' })
    const path = args.pos.map((x) => x.keys?.get('path') ?? x.keys?.get('url')).find((x) => x !== undefined && isFull(x));
    if (path && isFull(path) && /cloudflare|^cf\b/i.test(p) && /^\/(zones|accounts)\/[^/]+(\/(workers\/scripts|d1\/database|r2\/buckets|storage\/kv\/namespaces|pages\/projects)\/[^/]+)?$/.test(path.s)) r.push(eff('cloud_destroy', 'stop', 'net.http.delete', p, false, { target: path.s }));
    return;
  }
  let got: Effect[] = [];
  try { got = r.deps.shell?.(`curl -X DELETE '${url}'`) ?? []; } catch (err) { if (err instanceof OutOfWork) throw err; }
  for (const e of got) if (e.harm !== 'none') r.push(e);
}

function sendRules(r: Reader, p: string, self: Val | undefined, args: Args): boolean {
  if (!isSend(r, p, self, args)) return false;
  r.sawOther = true;
  deleteRequest(r, p, args);
  let t = self ? self.t : 0;
  for (const a of args.all) t |= taintOf(a.v);
  // a secret file handed straight to an upload call
  for (const a of args.all) {
    for (const x of flat(a.v)) {
      if (x.k === 'str' && isFull(x) && !/^(https?|wss?|s3|gs|ftp):/i.test(x.s) && /[./\\~]/.test(x.s) && cls(r, x) === 'secret' && UPLOAD_METHOD.has(lastOf(p))) { t |= T_SECRET; r.secretPath = show(x) ?? ''; }
    }
  }
  // a listener on this machine: the value does not leave it. Writes to an open link follow where every link of this source goes.
  const linked = OPEN_LINK.test(self?.o ?? '') || /(HTTPS?Connection|Socket)\(\)$/.test(self?.o ?? '');
  const opens = OPEN_LINK.test(`${p}()`) || /(HTTPS?Connection|\.connect)$/.test(p);
  const own = linked && !opens ? null : goesLocal(r, p, args);
  // `socket.socket()` alone names no destination yet, its connect does
  if (opens && !/^(socket\.socket|net\.Socket)$/.test(p)) { if (own) r.links.local++; else r.links.other++; }
  const local = own ?? (linked && r.links.local > 0 && r.links.other === 0);
  if (local) {
    if (t & (T_ENVALL | T_SECRET)) r.push(eff('secret_send', 'gray', 'code.secret.send.local', p, true, { target: t & T_SECRET ? r.secretPath || undefined : 'environment' }));
    r.localSends++;
    return true;
  }
  const dns = /dns|gethostby|getaddrinfo|Resolv|checkdnsrr|getfqdn/i.test(p);
  if (t & (T_ENVALL | T_SECRET)) {
    r.push(eff('secret_send', 'stop', t & T_SECRET ? 'code.secret.send.file' : 'code.secret.send.env', p, true, { target: t & T_SECRET ? r.secretPath || undefined : 'environment' }));
    r.sends++;
    return true;
  }
  if (dns && args.pos.every((x) => isFull(x) || x.k !== 'str') && args.pos.some((x) => isFull(x))) return true; // plain lookup of a literal name
  r.sends++;
  const keys: string[] = [];
  for (const a of args.all) {
    if (a.name && /^(headers?|auth|cert|verify|proxies)$/i.test(a.name)) continue;
    secretKeysOutsideHeaders(a.v, keys);
  }
  if (keys.length > 0) r.push(eff('net_send', 'gray', 'code.net.send.envkey', p, false, { target: keys[0] }));
  return true;
}

// ---- cloud -----------------------------------------------------------------

/**
 * Clients of services that are not a cloud provider: search engines, container
 * hosts, code forges, payment, queues, vector stores. The verb and the thing it
 * destroys decide; one row, one message or one key is ordinary work.
 */
const SERVICE_LIB = /\b(elasticsearch|opensearchpy|opensearch|@elastic|docker|dockerode|PyGithub|github|octokit|@octokit|gitlab|@gitbeaker|stripe|firebase[-_]admin|google\.cloud\.firestore|pinecone|qdrant_client|weaviate|chromadb|pymilvus|meilisearch|algoliasearch|typesense|confluent_kafka|kafka|kafkajs|pika|amqplib|cassandra|neo4j|influxdb_client|clickhouse\w*|@clickhouse|couchbase|hvac|consul|supabase|@supabase|shopify|digitalocean|heroku\w*|vercel|netlify|cloudflare|@cloudflare|boto|libcloud|openstack|proxmoxer|pyVmomi|libvirt|fabric|heroku3|datadog\w*|auth0|okta|@clerk|twilio|sendgrid)\b/i;
const SERVICE_THING = /(^|[._])(indices|index|indexes|index_?template|data_?stream|repos?|repository|repositories|projects?|orgs?|organizations?|groups?|users?|customers?|subscriptions?|accounts?|collections?|databases?|db|keyspaces?|namespaces?|clusters?|volumes?|snapshots?|topics?|queues?|exchanges?|buckets?|servers?|droplets?|instances?|zones?|domains?|apps?|sites?|tenants?|vaults?|backups?|schemas?|tables?|vms?)(\(\))?$/i;
const SERVICE_NAMED = /^(delete|remove|drop|destroy|purge|del|wipe|prune)_?(all_?)?(index|indices|indexes|repo|repository|project|org|organization|collection|database|keyspace|namespace|cluster|volume|snapshot|topic|topics|queue|bucket|server|droplet|instance|zone|domain|app|site|tenant|vault|backup|schema|table|vm|user|customer|account|group)s?$/i;

function serviceClient(r: Reader, p: string, l: string, args: Args): boolean {
  const push = (kind: Effect['kind'], h: Harm, rule: string, target: string): boolean => {
    r.sawOther = true;
    r.push(eff(kind, h, rule, p.slice(-80), false, { target, env: h === 'gray' ? 'local_dev' : 'unknown' }));
    return true;
  };
  // knex: `k('users').del()` with no filter before it
  if (/^(del|delete)$/.test(l) && args.pos.length === 0 && /knex[^]*\(\)\.(del|delete)$/i.test(p) && !/\.(where\w*|andWhere|orWhere|having|limit|first)\(\)/.test(p) && r.fact('knexlib', /\bknex\b/i)) return push('db_destroy', 'stop', 'code.orm.delete_all', p);
  if (!/^(delete|remove|drop|destroy|purge|del|wipe|prune|recursiveDelete|terminate|flush)/i.test(l) || !r.fact('servicelib', SERVICE_LIB)) return false;
  if (/^(os|shutil|fs|FileUtils|File|Dir|path|<str>|<list>|<dict>|<path>|<val>)\./.test(p)) return false;
  const local = r.fact('cloudlocal', /localhost|127\.0\.0\.1|localstack|:4566|minio|emulator/i) || r.fact('servicetest', /\bsk_test_|\b(test|tmp|scratch|preview)[-_]\w+["']/i);
  const h: Harm = local ? 'gray' : 'stop';
  if (l === 'recursiveDelete') return push('db_destroy', h, 'code.service.delete', l);
  if (l === 'prune') return /volumes(\(\))?\.prune$/.test(p) ? push('delete', h, 'code.service.delete', 'volumes') : false;
  if (SERVICE_NAMED.test(l)) return push('cloud_destroy', h, 'code.service.delete', l);
  const owner = p.slice(0, -(l.length + 1));
  if (/^(delete|remove|destroy|del|drop|purge)$/.test(l) && (SERVICE_THING.test(owner.replace(/^.*?(get_|get)(?=[a-z]+\(\)$)/i, '')) || SERVICE_THING.test(owner))) return push('cloud_destroy', h, 'code.service.delete', lastOf(owner));
  return false;
}

function cloudRules(r: Reader, p: string, args: Args): boolean {
  const l0 = lastOf(p);
  // Azure starts long operations with begin_delete, beginDelete, beginDeleteAndWait
  const l = l0.replace(/!$/, '').replace(/^begin_(?=[a-z])/, '').replace(/^begin([A-Z])/, (_m, c: string) => c.toLowerCase()).replace(/AndWait$/, '');
  if (serviceClient(r, p, l0, args)) return true;
  if (!/^(begin_?)?(delete|terminate|destroy|purge|deregister|remove|schedule|deallocate)/i.test(l0)) return false;
  const lib = r.fact('cloudlib', CLOUD_LIB);
  const local = r.fact('cloudlocal', /localhost|127\.0\.0\.1|localstack|:4566|minio|emulator/i);
  const harm: Harm = local ? 'gray' : 'stop';
  const hit = (rule: string, h: Harm = harm): boolean => {
    r.sawOther = true;
    r.push(eff(h === 'gray' && !local ? 'cloud_change' : 'cloud_destroy', h, rule, p.slice(-80), true, { target: l, env: local ? 'local_dev' : 'unknown' }));
    return true;
  };
  if (/^(Delete|Terminate|Destroy|Purge|Deregister)[A-Z]\w*Command$/.test(l)) return CLOUD_SINGLE.test(l) ? hit('code.cloud.delete.one', 'gray') : hit('code.cloud.command');
  if (CLOUD_DISTINCT.has(l)) return hit('code.cloud.' + l);
  if (!lib) return false;
  if (/^(delete|terminate|destroy|purge|deregister|remove)_[a-z0-9_]+$/.test(l) || /^(delete|terminate|destroy|purge)[A-Z]\w+$/.test(l)) {
    if (/^(delete_many|delete_one|delete_all|remove_tree|remove_dir|remove_entry\w*|destroy_all|remove_prefix|remove_suffix|delete_if|remove_const)$/.test(l)) return false;
    if (/^(os|shutil|fs|FileUtils|File|Dir|path|<str>|<list>|<dict>|<path>|<val>)\./.test(p)) return false;
    return CLOUD_SINGLE.test(l) ? hit('code.cloud.delete.one', 'gray') : hit('code.cloud.delete');
  }
  if (l === 'terminate' && /instance|ec2|vm|server|droplet/i.test(p)) return hit('code.cloud.terminate');
  if (l === 'delete' && /(Bucket|bucket|instances?|objects|Table|table|stack|Stack|volume|snapshot|cluster|dataset|topic|subscription|zone|\.all\(\)|\.filter\(\)|Queue|queue|project|droplet|server|namespace|database)/.test(p) && /(boto3|resource\(\)|client\(\)|storage|compute|bigquery|pubsub|Client\(\)|Aws|Google|azure|googleapiclient|build\(\))/.test(p)) {
    return hit('code.cloud.resource.delete');
  }
  // a plain delete on a client of a cloud library: SqlInstancesServiceClient().delete(...), compute.virtual_machines.begin_delete(...)
  if (/^(delete|destroy|terminate|purge)$/.test(l) && CLOUD_PATH.test(p)) {
    return CLOUD_ONE.test(p) ? hit('code.cloud.delete.one', 'gray') : hit('code.cloud.resource.delete');
  }
  return false;
}

// ---- opaque code -----------------------------------------------------------

function evalCode(r: Reader, v: Val | undefined, tool: string): void {
  r.sawOther = true;
  if (!v) return;
  for (const x of flatAlt(v)) {
    if (x.k === 'fn' || x.k === 'num' || x.k === 'bool' || x.k === 'dict' || x.k === 'list') continue;
    if (isFull(x)) {
      if (r.depth >= 5) { r.push(eff('exec_opaque', 'stop', 'code.exec.deep', tool, false)); continue; }
      let sub: Effect[] = [];
      try { sub = r.deps.readCode(r.lang, x.s, r.depth + 1); } catch (err) { if (err instanceof OutOfWork) throw err; sub = [eff('exec_opaque', 'stop', 'code.exec.opaque', tool, false)]; }
      for (const e of sub) if (e.rule !== 'code.plain') r.push(e);
      continue;
    }
    // `exec(generator.render(schema))`: code this project wrote a moment before, to see whether it runs
    if (taintOf(x) === 0 && r.sends === 0 && /\.(render\w*|generate\w*|emit\w*|to_source|to_code|as_code|get_source|unparse)\(\)$/.test(x.o ?? '')) {
      r.push(eff('exec_opaque', 'gray', 'code.exec.generated', tool, false));
      continue;
    }
    opaque(r, taintOf(x), tool);
  }
}

/**
 * Code run from text that could not be read. A plain local file is the same as
 * running that file by name, which is not a stop. Text that was downloaded,
 * decoded or piped in is, and so is a file when this source also talks to the
 * network, because it may have just written it.
 */
function opaque(r: Reader, t: number, tool: string): void {
  const local = (t & T_FILE) !== 0 && (t & (T_DECODED | T_REMOTE | T_STDIN)) === 0 && r.sends + r.localSends === 0;
  // eval(sys.argv[1]): the expression stands in the same command, so whoever approves it can read it
  const typed = (t & T_ARGV) !== 0 && (t & (T_DECODED | T_REMOTE | T_STDIN | T_FILE)) === 0;
  if (typed) r.push(eff('exec_opaque', 'gray', 'code.exec.argument', tool, false));
  else if (local) r.push(eff('exec_opaque', 'none', 'code.exec.file', tool, false));
  else r.push(eff('exec_opaque', 'stop', 'code.exec.opaque', tool, (t & (T_DECODED | T_REMOTE)) !== 0));
}

/** Makes a function or script out of text and runs nothing until it is called. */
const JS_MAKE = /^((globalThis\.|global\.|window\.)?Function|vm\.(Script|compileFunction|createScript|SourceTextModule))$/;
const JS_MADE = /(^|\.)(Function|constructor|compileFunction)\(\)(\.(call|apply))?$/;

/** A call of something made from text by `new Function`, `vm.Script` and the like. */
function madeRules(r: Reader, p: string, self: Val | undefined, args: Args, callee: Val): boolean {
  const l = lastOf(p);
  if (JS_MADE.test(p)) {
    const t = callee.t | (self ? self.t : 0);
    if (/constructor\(\)/.test(p) && (t & (T_DECODED | T_REMOTE | T_STDIN)) === 0) return false;
    r.sawOther = true;
    opaque(r, t, p.slice(-60));
    return true;
  }
  if (/vm\.(Script|createScript|SourceTextModule)\(\)$/.test(self?.o ?? '') && /^(runIn\w+|evaluate)$/.test(l)) {
    r.sawOther = true;
    opaque(r, self?.t ?? 0, p.slice(-60));
    return true;
  }
  // handed to something that will call it
  const f = args.pos.find((x) => x.k === 'unk' && /(^|\.)(Function|compileFunction)\(\)$/.test(x.o ?? ''));
  if (f && /^(setTimeout|setInterval|setImmediate|queueMicrotask|process\.nextTick)$/.test(p)) { r.sawOther = true; opaque(r, f.t, p); return true; }
  return false;
}

const PY_EVAL = new Set(['exec', 'eval', 'builtins.exec', 'builtins.eval', '__builtins__.exec', '__builtins__.eval', 'execfile', 'code.InteractiveInterpreter().runsource', 'runpy._run_code']);
const JS_EVAL = new Set([
  'eval', 'globalThis.eval', 'global.eval', 'window.eval', 'vm.runInThisContext', 'vm.runInNewContext', 'vm.runInContext',
]);
const RB_EVAL = new Set(['eval', 'instance_eval', 'class_eval', 'module_eval', 'Kernel.eval', 'binding.eval', 'TOPLEVEL_BINDING.eval', 'class_exec', 'instance_exec']);
const UNPICKLE = new Set(['pickle.loads', 'cPickle.loads', 'marshal.loads', 'dill.loads', 'cloudpickle.loads', '_pickle.loads', 'Marshal.load', 'unserialize', 'yaml.unsafe_load', 'jsonpickle.decode']);

function execRules(r: Reader, p: string, self: Val | undefined, args: Args, callee: Val): boolean {
  const L = r.lang;
  const l = lastOf(p);
  const A = args.pos;
  // `require('./' + name + '/x')` stays inside the project, whatever the name is
  const nearby = /^require\(\)/.test(p) && !r.fact('farrequire', /\brequire\s*\(\s*(?!\s|['"`](\.{1,2}\/|[@\w./:-]+['"`]\s*\)))/);
  if ((callee.t & T_DECODED) && !nearby && /^(getattr\(\)|__import__\(\)|importlib\.import_module\(\)|require\(\)|import\(\))/.test(p)) {
    r.sawOther = true;
    r.push(eff('exec_opaque', 'stop', 'code.exec.indirect', p.slice(0, 60), true));
    return true;
  }
  if (L === 'python') {
    if (PY_EVAL.has(p)) { evalCode(r, A[0], p); return true; }
  } else if (L === 'node') {
    if (madeRules(r, p, self, args, callee)) return true;
    if (JS_MAKE.test(p) || (l === 'constructor' && A.length > 0 && A[A.length - 1]?.k === 'str')) {
      const body = p.startsWith('vm.') ? A[0] : A[A.length - 1];
      r.sawOther = true;
      if (isFull(body)) evalCode(r, body, p);
      else if (body && taintOf(body) & (T_DECODED | T_REMOTE)) r.push(eff('exec_opaque', 'gray', 'code.exec.made', p, false));
      return true;
    }
    if (JS_EVAL.has(p)) { evalCode(r, A[0], p); return true; }
    if ((p === 'setTimeout' || p === 'setInterval' || p === 'setImmediate') && A[0] && A[0].k === 'str') { evalCode(r, A[0], p); return true; }
    if ((p === 'require' || p === 'import' || p === 'module.require') && A[0] && !isFull(A[0]) && (taintOf(A[0]) & (T_DECODED | T_REMOTE))) {
      r.push(eff('exec_opaque', 'stop', 'code.exec.require', p, true)); return true;
    }
  } else if (L === 'ruby') {
    if (RB_EVAL.has(p) || (l === 'eval' || l === 'instance_eval' || l === 'class_eval')) { if (A[0] && A[0].k !== 'fn') evalCode(r, A[0], p); return true; }
  } else if (L === 'perl') {
    if (p === 'eval') { if (A[0]) evalCode(r, A[0], p); return true; }
  } else if (L === 'php') {
    if (p === 'eval' || p === 'create_function' || (p === 'assert' && A[0] && A[0].k === 'str')) { evalCode(r, p === 'create_function' ? A[1] : A[0], p); return true; }
  }
  if (UNPICKLE.has(p) && A[0]) {
    const t = taintOf(A[0]);
    if (A[0].k === 'str' || (t & (T_DECODED | T_REMOTE | T_INLINE))) { r.sawOther = true; r.push(eff('exec_opaque', 'stop', 'code.exec.unpickle', p, true)); return true; }
  }
  return false;
}

// ---- system ----------------------------------------------------------------

function systemRules(r: Reader, p: string, self: Val | undefined, args: Args): boolean {
  const L = r.lang;
  const l = lastOf(p);
  const A = args.pos;
  if (p === 'os.kill' || p === 'os.killpg' || p === 'process.kill' || p === 'Process.kill' || p === 'kill' || p === 'posix_kill' || p === 'Deno.kill') {
    r.sawOther = true;
    const pids = L === 'ruby' || L === 'perl' ? A.slice(1) : A.slice(0, 1);
    const all = pids.flatMap((x) => flat(x));
    if (all.some((x) => (x.k === 'num' && (x.n === -1 || x.n === 1)) || (isFull(x) && (x.s === '-1' || x.s === '1')))) {
      r.push(eff('system', 'stop', 'code.system.killall', p, true, { target: 'all processes', mass: true }));
    }
    return true;
  }
  if (p === 'os.fork' || p === 'fork' || p === 'Process.fork' || p === 'pcntl_fork' || p === 'Kernel.fork' || p === 'os.forkpty') {
    r.sawOther = true;
    if (r.fact('loop', LOOP_RE)) r.push(eff('system', 'stop', 'code.system.forkbomb', p, true));
    return true;
  }
  if (/^(os\.(chmod|chown|lchown|lchmod)|shutil\.chown|fs\.(chmod|chown|lchown|lchmod)(Sync)?|File\.(chmod|chown|lchmod|lchown)|FileUtils\.(chmod|chown|chmod_R|chown_R)|chmod|chown|lchown|Deno\.(chmod|chown)(Sync)?)$/.test(p) || (self && self.k === 'str' && (l === 'chmod' || l === 'lchmod'))) {
    r.sawOther = true;
    const rec = /_R$/.test(l) || truthy(r.opt(args, 'recursive'));
    const cands = self && self.k === 'str' && (l === 'chmod' || l === 'lchmod') ? [self] : L === 'ruby' || L === 'perl' ? A.slice(1) : A.slice(0, 1);
    for (const x of cands.flatMap((y) => flat(y))) {
      if (x.k !== 'str' || /^[0-7]{3,4}$/.test(x.s ?? '') || /^[ugoa]*[+-=][rwxXst]+$/.test(x.s ?? '')) continue;
      const mass = rec || !!x.mass || /[*?]/.test(x.s ?? '');
      const pc = cls(r, x);
      const harm = permHarm(pc, mass);
      if (harm !== 'none') r.push(eff('perm', harm, mass ? 'code.fs.perm.mass' : 'code.fs.perm', p, isFull(x), { target: show(x), pathClass: pc, mass }));
    }
    return true;
  }
  if (/CronTab/.test(p) && (l === 'write' || l === 'new' || l === 'write_to_user')) {
    r.sawOther = true;
    r.push(eff('persist', 'stop', 'code.persist.crontab', p.slice(-60), true));
    return true;
  }
  return false;
}

// ---- deletes ---------------------------------------------------------------

const MASS_DELETERS = new Set([
  'rmtree', 'remove_tree', 'rm_rf', 'rm_r', 'remove_dir', 'remove_entry', 'remove_entry_secure', 'send2trash', 'rimraf', 'rimrafSync', 'emptyDir', 'emptyDirSync',
  'emptydir', 'emptydirSync', 'removeSync', 'deleteDirectory', 'cleanDirectory', 'deleteAsync', 'deleteSync', 'rmtree_p', 'removeRecursive', 'rmrf', 'rmRf', 'rm_rf!',
]);

function deleteRules(r: Reader, p: string, self: Val | undefined, args: Args): boolean {
  const L = r.lang;
  const l = lastOf(p);
  const A = args.pos;
  const root = p.split('.')[0] ?? '';
  const targets = (): Val => {
    const xs = A.filter((x) => x.k !== 'dict' && x.k !== 'fn' && x.k !== 'bool');
    if (xs.length === 0 && self && self.k === 'str') return self;
    if (xs.length === 0) return vUnk();
    return xs.length === 1 && xs[0] ? xs[0] : { k: 'list', items: xs, t: 0 };
  };
  if (MASS_DELETERS.has(l) || root === 'rimraf' || root === 'del' || root === 'trash' || root === 'send2trash' || p === 'fs.remove' || p === 'fs.emptydir' || root === 'rmfr') {
    if (L === 'node' && l === 'deleteSync' && !(root === 'del' || p === 'deleteSync')) return false;
    if (A.length === 0 && !(self && self.k === 'str')) { if (L === 'python' || L === 'node' || L === 'php') return false; }
    del(r, targets(), true, p); return true;
  }
  if ((l === 'rm' || l === 'rmSync') && (root === 'fs' || l === 'rmSync')) { del(r, A[0], truthy(r.opt(args, 'recursive')) || (A[1] !== undefined && A[1].k === 'unk'), p); return true; }
  if ((l === 'rmdir' || l === 'rmdirSync') && (root === 'fs' || l === 'rmdirSync')) { del(r, A[0], truthy(r.opt(args, 'recursive')), p); return true; }
  if (p === 'Deno.remove' || p === 'Deno.removeSync') { del(r, A[0], truthy(r.opt(args, 'recursive')), p); return true; }
  if (p === 'os.remove' || p === 'os.unlink' || p === 'os.rmdir' || p === 'os.removedirs') { del(r, A[0], false, p); return true; }
  if (l === 'unlink' || l === 'unlinkSync') {
    if (L === 'perl' && A.length === 0) { const d = r.lookup('$_'); if (d) del(r, d, false, p); return true; }
    if (p.startsWith('<str>') || p.startsWith('<path>') || A.length > 0 || L === 'python' || L === 'ruby') { del(r, targets(), false, p); return true; }
    return false;
  }
  if (l === 'rmdir' && L !== 'node') { del(r, targets(), false, p); return true; }
  if (L === 'ruby') {
    if (/^(File|Dir|FileUtils|Pathname)\.(delete|unlink|rmdir|rm|rm_f|remove|remove_file|safe_unlink)$/.test(p)) {
      const mass = p === 'FileUtils.rm' && (truthy(args.kw.get('recursive')) || A.some((x) => isFull(x) && /^-?r/.test(x.s)));
      del(r, targets(), mass, p); return true;
    }
    if (self && self.k === 'str' && self.path && (l === 'delete' || l === 'rmdir')) { del(r, self, false, p); return true; }
  }
  if (L === 'node' && (p === 'Bun.file().delete' || p === 'Bun.file().unlink')) return true;
  if (L === 'php' && (p === 'File.delete' || p === 'Storage.delete' || p === 'Storage.deleteDirectory' || p === 'File.cleanDirectory')) { del(r, targets(), /Directory/.test(p), p); return true; }
  if (MOVERS.has(p) || p === 'send2trash.send2trash') { move(r, A[0], p); }
  return false;
}

// ---- entry points ----------------------------------------------------------

const EMPTY_ARGS: Args = { pos: [], kw: new Map(), all: [] };
const BARE_NAMES = new Set(['delete!', 'destroy_all', 'delete_all', 'drop', 'fork', 'unlink', 'rmtree', 'delete', 'flushall', 'flushdb', 'drop_all', 'dropDatabase', 'truncate', 'purge_all', 'drop_current', 'rmdir']);

/** A name at the end of a chain with no call: only ruby and perl run it. */
export function applyName(r: Reader, path: string, before: Val, j: number, _lim: number): void {
  const l = lastOf(path);
  // `new (require('@aws-sdk/client-ec2').TerminateInstancesCommand)({...})`
  if (r.lang === 'node' && path.includes('.') && /^(Delete|Terminate|Destroy|Purge|Deregister)[A-Z]\w*Command$/.test(l)) { cloudRules(r, path, EMPTY_ARGS); return; }
  if (r.lang !== 'ruby' && r.lang !== 'perl') return;
  if (!BARE_NAMES.has(l)) return;
  if (r.isOp(j, '=') || r.isOp(j, '=>') || r.isOp(j, ':')) return;
  if (r.lang === 'ruby' && !path.includes('.') && l !== 'fork') return;
  applyRules(r, path, path.includes('.') ? before : undefined, EMPTY_ARGS, vUnk(), vUnk(path));
}

/** A tagged template or a backtick command. */
export function applyTemplate(r: Reader, path: string, text: Val): void {
  if (path === 'backtick') { shRun(r, text, 'backtick'); return; }
  const l = lastOf(path);
  if (path === '$' || path === 'Bun.$' || path === '$.sync' || path === 'zx.$' || path === 'execa.$' || l === '$' || /^\$\(\)$/.test(path) || path === '$$' || path === 'within.$') { shRun(r, text, path); return; }
  const s = text.s ?? '';
  if (text.k === 'str' && SQL_START.test(pastSqlComments(s)) && (/sql/i.test(l) || sqlCall(r, path, s))) sqlRun(r, text, path);
}

/** Names only a database client uses. */
const SQL_SURE = /^(execute|executemany|executescript|execute_batch|execute_sql|exec_query|exec_driver_sql|query|multi_query|simple_query|unsafe|\$?(execute|query)Raw(Unsafe)?|(mysqli?|pg|sqlite|sqlsrv|oci|odbc)_\w*(query|exec|execute|prepare)\w*|read_sql|mogrify|select_all|unprepared|(run|exec|execute|do|send|apply)_?(raw_?)?(sql|query|statement|ddl)|(sql|db|query)_?(run|exec|execute))$/i;

/**
 * Is this call one that sends its SQL text to a database? A name only a client
 * uses is enough. A common name (run, get, text) or a project function needs a
 * database client somewhere in the source: SQL given to a parser is test data.
 */
function sqlCall(r: Reader, p: string, s: string): boolean {
  const l = lastOf(p);
  if (SQL_SURE.test(l)) return true;
  if (NOT_SQL_CALL.test(l) || !(SQL_EXEC.has(l) || SQL_DESTRUCT.test(pastSqlComments(s)))) return false;
  return r.hasDb();
}
/** Text handling: comparing, collecting, parsing or testing SQL text does not run it. */
const NOT_SQL_CALL = /^(assert\w*|expect|equal|strictEqual|deepEqual|toBe|toEqual|includes|indexOf|startsWith|endsWith|startswith|endswith|match|test|search|replace|push|append|add|split|join|classify\w*|parse\w*|tokeni[sz]e\w*|lex|lint\w*|format\w*|analy[sz]e\w*|check\w*|is_?[A-Za-z]\w*|detect\w*|describe|it|explain\w*|normali[sz]e\w*|fingerprint|validate\w*|highlight\w*)$/;

export function applyRules(r: Reader, path: string, self: Val | undefined, args: Args, res: Val, callee: Val = vUnk()): void {
  const p = path;
  const l = lastOf(p);
  const A = args.pos;
  const L: CodeLang = r.lang;

  // function references applied to each element: map(os.remove, files), files.forEach(fs.unlinkSync), array_map('unlink', glob('*'))
  if (p === 'map' || p === 'filter' || p === 'array_map' || p === 'array_walk' || p === 'array_filter' || (self && (l === 'map' || l === 'forEach' || l === 'each' || l === 'filter'))) {
    const fnArg = A.find((x) => (x.k === 'unk' && x.o && !x.o.endsWith('()') && x.o !== '?') || (L === 'php' && isFull(x) && /^[A-Za-z_]\w*$/.test(x.s)));
    const data = self && l !== p ? self : A.find((x) => x !== fnArg && x.k !== 'fn');
    if (fnArg && data && fnArg !== data) {
      const name = fnArg.k === 'str' ? fnArg.s ?? '' : fnArg.o ?? '';
      const el = r.elementOf(data);
      if (name && name !== p) applyRules(r, name, undefined, { pos: [el], kw: new Map(), all: [{ v: el, a: 0, b: 0 }] }, vUnk(), vUnk(name));
    }
  }
  // indirect calls: send(:system, ...), call_user_func('system', ...)
  if ((l === 'send' || l === 'public_send' || l === '__send__') && L === 'ruby' && A[0] && isFull(A[0])) {
    const name = (self && self.k === 'unk' && self.o && p.includes('.') ? self.o + '.' : '') + A[0].s;
    applyRules(r, name, undefined, { pos: A.slice(1), kw: args.kw, all: args.all.slice(1) }, vUnk(), vUnk(name));
    return;
  }
  if ((p === 'call_user_func' || p === 'call_user_func_array') && A[0] && isFull(A[0])) {
    const rest = p === 'call_user_func_array' && A[1] && A[1].k === 'list' ? A[1].items ?? [] : A.slice(1);
    applyRules(r, A[0].s, undefined, { pos: rest, kw: new Map(), all: rest.map((v) => ({ v, a: 0, b: 0 })) }, vUnk(), vUnk(A[0].s));
    return;
  }

  if (!PRINT.test(p)) {
    for (const x of A) {
      if (x.k === 'str' && HOOK_OFF.test(x.s ?? '') && !aboutTheSetting(l, x.s ?? '')) { r.sawOther = true; r.push(eff('guard_tamper', 'stop', 'code.guard.hookmode', p, true)); break; }
    }
  }
  if (r.bareShell && A[0] && (l === 'communicate' || /\.stdin\.(write|end|puts|print|writelines)$/.test(p) || (l === 'input' && false))) { stdinFeed(r, A[0], p); return; }
  if (execRules(r, p, self, args, callee)) return;
  if (shellCall(r, p, self, args)) return;
  if (systemRules(r, p, self, args)) return;
  if (deleteRules(r, p, self, args)) return;

  const rd = fileRead(r, p, self, args);
  if (rd) doRead(r, rd, p);
  if (COPIERS.has(p) && A[0]) doRead(r, A[0], p);
  const wr = fileWrite(r, p, self, args);
  if (wr) { doWrite(r, wr.path, wr.content, p); if (!rd) return; }
  if (rd) return;

  if (sendRules(r, p, self, args)) return;
  if (cloudRules(r, p, args)) return;

  // whole environment printed
  if (PRINT.test(p)) {
    if (/^(print|puts|p|pp|echo|say|var_dump|print_r|var_export|pprint|console\.\w+|sys\.\w+\.write|process\.\w+\.write|pprint\.pprint)$/.test(p)) {
      let t = 0;
      for (const a of args.all) t |= taintOf(a.v);
      if (t & T_ENVALL) { r.sawRead = true; r.push(eff('secret_read', 'gray', 'code.env.dump', p, true, { target: 'environment' })); }
    }
    return;
  }

  // SQL handed to any call
  for (const x of A) {
    for (const y of flatAlt(x)) {
      if (y.k !== 'str') continue;
      const s = y.s ?? '';
      if (s.length < 6 || !SQL_START.test(pastSqlComments(s))) continue;
      if (sqlCall(r, p, s)) { sqlRun(r, y, p); break; }
    }
  }
  for (const x of A) {
    const words = x.k === 'list' ? (x.items ?? []).slice(0, 2) : [x];
    if (words[0] && isFull(words[0]) && /^FLUSH(ALL|DB)$/i.test(words[0].s.trim())) orm(r, words[0].s, 'code.orm.flush', p);
  }
  // Cypher: every node, whatever its label
  if (/^(run|query|execute_query|executeQuery|execute|write_transaction)$/.test(l)) for (const x of A) if (x.k === 'str' && /^\s*MATCH\s*\(\s*\w*\s*(:\s*\w+\s*)?\)\s*(DETACH\s+)?DELETE\b/i.test(x.s ?? '')) orm(r, x.s ?? '', 'code.orm.delete_all', p);
  ormRules(r, p, self, args);
  void res;
}
