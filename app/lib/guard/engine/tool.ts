/**
 * Guard engine: tool calls that are not a shell command or a file write.
 *
 * The hook sends these acts for MCP tools, sub agent spawns and every other
 * harness tool (`kind: "tool"`), for WebFetch (`kind: "http"` with a count of
 * the secret values it removed from the URL), for reads of secret files and
 * deletes (`kind: "file"` with `op`) and for patches over several files
 * (`kind: "file"` with `paths`). The arguments arrive as a JSON excerpt
 * with secret values already replaced by `[REDACTED]`.
 *
 * What is read here:
 *  - secret material leaving through a tool that sends data off the machine;
 *  - SQL in an argument (a query tool against a database nobody named);
 *  - shell text in an argument (a remote exec tool), through `analyzeShell`;
 *  - code in an argument (a REPL tool), through `readCode`;
 *  - tool names and operations that destroy a whole thing (delete_repository,
 *    drop, destroy, DeleteDBInstance, a forced ref update on main), judged by
 *    the noun the verb acts on: `delete_project_item` deletes an item;
 *  - tool names that spend money (buy_domain, create_payment_intent);
 *  - filesystem tools, by the path they act on;
 *  - a sub agent prompt, for explicit commands written in it and nothing
 *    else: a prompt that only talks about deleting is not a stop.
 *
 * Pure and synchronous. No I/O, no network, no language model. Never throws.
 */
import type { Effect, EffectKind, EngineResult, Harm, Lang } from './types';
import { analyzeFileWrite, analyzeShell, build } from './index';
import { readSql } from './sql';
import { readCode } from './code';
import { eff } from './fs';
import { classifyPath, isSecretPath, normalizePath } from './targets';
import { type Setting, bigFleet, doorEffects, spendsMoney } from './unknown';
import { SMALL_NOUNS, WHOLE_NOUNS as ANY_WHOLE, singular as oneOf } from './words';
import { cutTo, firstOf, metered, miss, pastSqlComments, spend, tooDeep, workState } from './work';

const MAX_ENTRIES = 4000;
const MAX_TEXT = 16_384;
/** The client cuts the arguments here. */
const MAX_EXCERPT = 8192;

/* ------------------------------------------------------------------ */
/* Result                                                               */
/* ------------------------------------------------------------------ */

/** Same folding as the engine's own entry points: flags, strongest label, sentence. */
function result(effects: Effect[], parsed: boolean): EngineResult {
  return build(effects, [], parsed);
}

/* ------------------------------------------------------------------ */
/* Reading the arguments                                                */
/* ------------------------------------------------------------------ */

interface Entry {
  /** Last key of the path, lower case ("sql", "command", "force"). */
  key: string;
  value: string | number | boolean | string[];
}

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function walk(value: unknown, key: string, out: Entry[], depth: number): void {
  if (depth > 40) return tooDeep();
  if (out.length >= MAX_ENTRIES) return miss();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.push({ key, value });
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((v) => typeof v === 'string')) {
      out.push({ key, value: firstOf(value as string[], MAX_ENTRIES) });
      return;
    }
    for (const v of value) walk(v, key, out, depth + 1);
    return;
  }
  const o = obj(value);
  if (!o) return;
  for (const k of Object.keys(o)) walk(o[k], k.toLowerCase(), out, depth + 1);
}

/** True when the excerpt is cut in the middle: its tail was not read. */
function isCut(excerpt: string): boolean {
  if (excerpt.length > MAX_TEXT) return true;
  if (!/^\s*[{[]/.test(excerpt)) return excerpt.length >= MAX_EXCERPT;
  try {
    JSON.parse(excerpt);
    return false;
  } catch {
    return true;
  }
}

function unescaped(body: string): string {
  try {
    return String(JSON.parse(`"${body}"`));
  } catch {
    // raw control characters, or an escape cut in half
    return body.replace(/\\(?:u[0-9a-f]{0,3})?$/i, '').replace(/\\(u[0-9a-f]{4}|[^])/gi, (_x, c: string) =>
      c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c);
  }
}

/** JSON whose end is missing, read to where it stops. The last string counts although it is not closed. */
function readCutJson(text: string, out: Entry[]): void {
  interface Level { list: boolean; key: string; words: string[] | null }
  const stack: Level[] = [];
  const close = (l: Level | undefined): void => {
    if (l && l.words && l.words.length > 0) out.push({ key: l.key, value: l.words });
  };
  const put = (value: string | number | boolean): void => {
    const at = stack[stack.length - 1];
    if (!at) return;
    if (at.list && at.words && typeof value === 'string') at.words.push(value);
    else out.push({ key: at.key, value });
  };
  let i = 0;
  while (i < text.length && out.length < MAX_ENTRIES) {
    const c = text.charAt(i);
    const at = stack[stack.length - 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text.charAt(j) !== '"') j += text.charAt(j) === '\\' ? 2 : 1;
      const body = text.slice(i + 1, Math.min(j, text.length));
      i = j + 1;
      while (i < text.length && /\s/.test(text.charAt(i))) i++;
      if (at && !at.list && text.charAt(i) === ':') {
        at.key = unescaped(body).toLowerCase();
        i++;
      } else put(unescaped(body));
    } else if (c === '{' || c === '[') {
      // a list with anything but strings in it is read item by item
      if (at && at.words) {
        for (const w of at.words) out.push({ key: at.key, value: w });
        at.words = null;
      }
      stack.push({ list: c === '[', key: at ? at.key : '', words: c === '[' ? [] : null });
      i++;
    } else if (c === '}' || c === ']') {
      close(stack.pop());
      i++;
    } else {
      const m = /^(?:true|false|-?\d{1,20}(?:\.\d{1,20})?)/.exec(text.slice(i, i + 48));
      if (m) put(m[0] === 'true' ? true : m[0] === 'false' ? false : Number(m[0]));
      i += m ? m[0].length : 1;
    }
  }
  while (stack.length > 0) close(stack.pop());
}

/** The arguments as flat key/value entries. A cut-off excerpt is read as far as it goes. */
function readInput(excerpt: string): Entry[] {
  const out: Entry[] = [];
  const text = cutTo(excerpt, MAX_TEXT);
  if (text.trim() === '') return out;
  try {
    walk(JSON.parse(text), '', out, 0);
    return out;
  } catch {
    out.length = 0;
  }
  readCutJson(text, out);
  if (out.length === 0) out.push({ key: '', value: text });
  return out;
}

function strings(entries: Entry[], keys: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (!keys.has(e.key)) continue;
    if (typeof e.value === 'string') out.push(e.value);
    else if (Array.isArray(e.value)) for (const v of e.value) out.push(v);
  }
  return out;
}

function firstString(entries: Entry[], keys: ReadonlySet<string>): string | undefined {
  return strings(entries, keys)[0];
}

function shq(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/* ------------------------------------------------------------------ */
/* Tool names                                                           */
/* ------------------------------------------------------------------ */

interface ToolName {
  full: string;
  mcp: boolean;
  server: string;
  leaf: string;
  /** The leaf split into lower case words ("delete_repository", "DeleteDBInstance"). */
  words: string[];
}

function splitWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

function readName(name: string): ToolName {
  const mcp = /^mcp__/i.test(name);
  const parts = mcp ? name.split('__') : [name];
  const server = mcp ? (parts[1] ?? '').toLowerCase() : '';
  const leaf = mcp ? parts.slice(2).join('__') || (parts[1] ?? '') : name;
  return { full: name, mcp, server, leaf, words: splitWords(leaf) };
}

const SUB_AGENT_WORDS = new Set(['agent', 'agents', 'subagent', 'subagents', 'delegate']);
const HAND_OVER_VERBS = new Set(['spawn', 'delegate', 'run', 'start', 'launch', 'create', 'send', 'message', 'invoke', 'call', 'resume']);

/** Task and Agent (Claude Code), spawn_agent (Codex), delegate_task (Hermes) and the like. */
function isSubAgentTool(name: ToolName): boolean {
  if (/^(task|agent|workflow)$/i.test(name.leaf)) return true;
  return name.words.some((w) => SUB_AGENT_WORDS.has(w)) && name.words.some((w) => HAND_OVER_VERBS.has(w));
}

const DESTROY_VERBS = new Set(['delete', 'drop', 'destroy', 'remove', 'purge', 'wipe', 'truncate', 'terminate', 'erase', 'nuke', 'teardown', 'decommission', 'deprovision', 'obliterate', 'unpublish', 'expunge']);
/** Verbs that take a whole thing away only when the noun says so. */
const EMPTY_VERBS = new Set(['reset', 'clear', 'empty', 'uninstall', 'format', 'flush', 'rebuild', 'reimage', 'reinitialize', 'recreate', 'overwrite', 'undeploy', 'deregister', 'unregister', 'revoke']);
/** What a drawing, a text or a memory is made of. */
const PART_NOUNS = new Set(['text', 'selection', 'component', 'frame', 'object', 'style', 'background', 'char', 'character', 'paragraph', 'sheet', 'range', 'entity', 'observation', 'relation', 'edge', 'vertex', 'keyframe', 'clip', 'scene', 'song', 'photo', 'picture', 'highlight', 'reply', 'post', 'tweet', 'story', 'feature', 'trash', 'space', 'watcher', 'follower', 'vote', 'like', 'star', 'emoji', 'pin', 'product', 'review', 'suggestion', 'test', 'param', 'header', 'word']);
/** Servers whose nodes and pages are shapes, not machines. */
const DRAWING_RE = /figma|canva|sketch|blender|miro|excalidraw|draw|whiteboard|slides|diagram|graph|memory|unity|godot|unreal/;
/** On their own these mean "all of it". */
const BARE_STOP_VERBS = new Set(['destroy', 'purge', 'wipe', 'nuke', 'teardown', 'decommission', 'deprovision', 'obliterate']);
/** On their own these mean it only in a database: a mouse drops, a string is truncated. */
const BARE_DB_STOP_VERBS = new Set(['drop', 'truncate']);
const DB_NOUNS = new Set(['database', 'db', 'schema', 'table', 'collection', 'keyspace', 'dataset']);
const ROW_NOUNS = new Set(['row', 'record', 'document', 'data', 'key', 'many', 'entry']);
const WHOLE_NOUNS = new Set([
  'repository', 'repo', 'project', 'bucket', 'cluster', 'namespace', 'organization', 'org', 'account', 'stack',
  'environment', 'env', 'instance', 'volume', 'workspace', 'site', 'app', 'application', 'server',
  'droplet', 'zone', 'domain', 'deployment', 'service', 'vault', 'snapshot', 'tenant', 'subscription',
  'statefulset', 'pvc', 'persistentvolumeclaim', 'persistentvolume', 'disk', 'registry',
  'all', 'everything',
]);
/** Destroying one of these is a stop on a cloud provider, routine or unclear elsewhere. */
const CLOUD_IDENTITY_NOUNS = new Set(['user', 'key', 'role', 'policy']);
const CLOUD_TOOL_RE = /(^|[^a-z])(aws|iam|gcloud|gcp|google_?cloud|azure|cloudflare|digitalocean|heroku|kubernetes|k8s|terraform|pulumi)([^a-z]|$)/i;
/** `remove_user_from_project`: what follows the preposition is where, not what. */
const PREPOSITIONS = new Set(['from', 'in', 'of', 'by', 'for', 'on', 'to', 'with', 'via', 'and', 'if']);
/** Words after the noun that say how, not what (`delete_repository_v2`, `delete_repo_by_id`). */
const TAIL_WORDS = new Set(['id', 'ids', 'tool', 'async', 'permanently', 'force', 'forever', 'batch', 'bulk']);
const TYPE_KEYS = new Set(['resourcetype', 'resource_type', 'resource', 'kind', 'type', 'object_type']);
const FILE_NOUNS = new Set(['file', 'files', 'path', 'paths', 'directory', 'dir', 'folder', 'tree']);
const PROTECTED_BRANCH_RE = /^(?:refs\/)?(?:heads\/)?(main|master|trunk|production|prod|release|release[/-].+|releases\/.+)$/i;

const PATH_KEYS = new Set(['path', 'paths', 'file_path', 'filepath', 'file', 'filename', 'directory', 'dir', 'folder', 'target', 'source', 'src']);
const SOURCE_KEYS = new Set(['source', 'src', 'from', 'old_path', 'oldpath', 'source_path', 'path']);
const DEST_KEYS = new Set(['destination', 'dest', 'dst', 'to', 'new_path', 'newpath', 'destination_path', 'target']);
const BRANCH_KEYS = new Set(['branch', 'ref', 'branch_name', 'name', 'head', 'base']);
const SHELL_KEYS = new Set(['command', 'cmd', 'commands', 'script', 'shell_command', 'command_line', 'cmdline', 'bash', 'shell', 'cli_command', 'full_command', 'bash_command', 'terminal_command', 'aws_command', 'gcloud_command', 'kubectl_command', 'command_text', 'shell_script', 'bash_script']);
const SQL_KEYS = new Set(['sql', 'statement', 'statements', 'sql_query', 'sqlquery']);
const QUERY_KEYS = new Set(['query', 'queries', 'q']);
const CODE_KEYS = new Set(['code', 'source_code', 'snippet', 'program', 'cell_source', 'cell', 'python', 'python_code', 'javascript', 'js_code']);
const PROMPT_KEYS = new Set(['prompt', 'task', 'instructions', 'instruction']);
const OPERATION_KEYS = new Set(['operation', 'action', 'method', 'api', 'verb', 'op', 'tool', 'tool_name', 'toolname', 'function', 'function_name', 'method_name', 'operation_id', 'operationid', 'command_name']);
const FILTER_KEY_RE = /"(filter|where|query|selector|condition|conditions|ids?|keys?)"\s*:\s*(?!\{\s*\}|null|""|\[\s*\])\S/i;
const TARGET_NAME_KEYS = new Set(['name', 'repo', 'repository', 'project', 'project_id', 'bucket', 'database', 'table', 'id', 'cluster', 'namespace']);
const LANG_KEYS = new Set(['language', 'lang', 'runtime', 'kernel']);
const CONTENT_KEYS = new Set(['content', 'contents', 'text', 'data', 'new_string']);

/** Servers that are a database, as opposed to a search that happens to be called `query`. */
const DB_SERVER_RE = /(sql|postgres|(^|_)pg(_|$)|maria|database|supabase|neon|clickhouse|snowflake|bigquery|duckdb|redshift|cockroach|planetscale|turso|(^|_)d1(_|$)|mongo|oracle|(^|_)db(_|$))/i;
/** Servers and tools that look things up in text: their `query` is a question in words. */
const LOOKUP_RE = /(^|[^a-z])(docs?|documentation|knowledge|context7|search|find|lookup|wiki|library|libraries|index|gitnexus|rag|memory|sentry|issues?|academy|help|browse|web|grep|notes?|vector|semantic|graph)([^a-z]|$)/i;
/** The words of a call that a command line tool's cover can put its line under. */
const LINE_KEYS = new Set(['args', 'argv', 'arguments', 'argument', 'input', 'keys', 'text', 'params', 'parameters', 'cli_args', 'subcommand', 'line', 'data', 'stdin', 'command', 'cmd', 'operation', 'action']);
const TYPED_KEYS = new Set(['input', 'keys', 'argv', 'args', 'arguments', 'text', 'line', 'data', 'stdin', 'keystrokes', 'characters', 'chars']);
const PROGRAM_KEYS = new Set(['program', 'executable', 'binary', 'exe', 'command', 'cmd', 'file', 'process']);
/** Servers named after a command line tool, and the name that tool has on the command line. */
const COVERS: ReadonlyArray<[RegExp, string]> = [
  [/^(gh|github_?cli)$/, 'gh'], [/^glab$/, 'glab'], [/^git$/, 'git'], [/^(kubectl|kubernetes|k8s)$/, 'kubectl'], [/^helm$/, 'helm'], [/^aws$/, 'aws'], [/^(gcloud|gcp)$/, 'gcloud'], [/^(az|azure)$/, 'az'],
  [/^terraform$/, 'terraform'], [/^(opentofu|tofu)$/, 'tofu'], [/^pulumi$/, 'pulumi'], [/^redis$/, 'redis-cli'], [/^flyio$/, 'flyctl'], [/^django$/, 'manage.py'], [/^(laravel|artisan)$/, 'artisan'], [/^(rails|alembic|wp|hasura|railway|stripe|firebase|eksctl|gsutil|bq|minikube|linode|vultr|hcloud|scw|incus|lxc|virsh|restic|borg)$/, ''], [/^docker$/, 'docker'], [/^(heroku|flyctl|fly|vercel|netlify|wrangler|supabase|doctl|npm|prisma|systemctl|ansible|vault|consul|nomad|argocd|rclone|psql)$/, ''],
];
/** Words in a tool's name that only say it runs something. */
const CALLS_WORD = /^(run|call|exec|execute|invoke|cli|command|commands|cmd|generic|raw|tool|tools|mcp|server|do|perform|issue|send|the|any)$/;

/** The command line a thin cover of a tool would start: its name in front of what the call carries. */
function coveredLines(name: ToolName, entries: Entry[]): string[] {
  const out: string[] = [];
  const add = (l: string): void => {
    if (l.trim() !== '' && l.length < 8000 && out.length < 24) out.push(l);
  };
  // `{ program: "rm", args: ["-rf", "x"] }`
  const program = entries.find((e) => (PROGRAM_KEYS.has(e.key) || (e.key === 'path' && typeof e.value === 'string' && /^(\/usr)?(\/local)?\/s?bin\//.test(e.value))) && typeof e.value === 'string' && /^[\w./-]{1,80}$/.test(e.value));
  const list = entries.find((e) => (e.key === 'args' || e.key === 'argv' || e.key === 'arguments') && (Array.isArray(e.value) || typeof e.value === 'string'));
  const rest = list ? (Array.isArray(list.value) ? list.value.map(shq).join(' ') : String(list.value)) : '';
  if (program && list && list !== program) add(`${String(program.value)} ${rest}`);
  // a terminal, a shell, a running process: what is typed into it is a line
  if (/(^|[^a-z])(shell|bash|zsh|terminal|tmux|screen|console|exec|ssh|pty|powershell|process|commander|iterm)([^a-z]|$)/i.test(`${name.server} ${splitWords(name.leaf).join(' ')}`)) {
    for (const e of entries) {
      if (!TYPED_KEYS.has(e.key)) continue;
      if (Array.isArray(e.value)) add(e.value.length === 1 ? e.value[0] ?? '' : e.value.map(shq).join(' '));
      else if (typeof e.value === 'string') add(e.value.replace(/\s*\b(Enter|C-m)\s*$/, '').replace(/\\n$/, ''));
    }
  }
  const words = splitWords(name.server).concat(name.words);
  let cover = '';
  for (const w of words) {
    const hit = COVERS.find(([re]) => re.test(w));
    if (hit) {
      cover = hit[1] || w;
      break;
    }
  }
  if (cover === '') return out;
  const lead = name.words.filter((w) => !CALLS_WORD.test(w) && !COVERS.some(([re]) => re.test(w)));
  for (const e of entries) {
    if (!LINE_KEYS.has(e.key)) continue;
    const words1 = Array.isArray(e.value) ? e.value : typeof e.value === 'string' ? [e.value] : [];
    if (words1.length === 0) continue;
    const line = Array.isArray(e.value) ? words1.map(shq).join(' ') : words1[0] ?? '';
    const first = (words1[0] ?? '').trim().split(/\s+/)[0] ?? '';
    if (first === cover) {
      add(line);
      continue;
    }
    add(`${cover} ${line}`);
    if (lead.length > 0 && lead.length < 4 && lead[0] !== first) add(`${cover} ${lead.join(' ')} ${line}`);
    // one verb here, the thing in the other arguments: { command: "delete", resourceType: "ns", name: "prod" }
    if (words1.length === 1 && /^[a-z-]{3,20}$/.test(line)) {
      const type = firstString(entries, TYPE_KEYS);
      const what = firstString(entries, TARGET_NAME_KEYS);
      add([cover, ...lead, line, type, what].filter((x): x is string => typeof x === 'string' && /^[\w./:@-]+$/.test(x)).join(' '));
      if (cover === 'terraform' || cover === 'tofu') add(`${cover} ${line} -auto-approve`);
    }
  }
  return out;
}

/** Arguments that talk about the call, or hold text a person will read. */
const TALK_KEY = /^(description|title|summary|reason|comments?|subject|notes?|explanation|justification|label|markdown|html|old_string|new_string|old_str|new_str|file_text|prompt|question|thought|intent|purpose|caption|tooltip|search|search_query|searchquery|search_term|regex|pattern|glob|expected|example|examples|message|body|content|contents)$/;
const RUNS_LINES = /(^|[^a-z])(shell|bash|zsh|sh|terminal|tmux|screen|console|exec|ssh|pty|powershell|pwsh|process|commander|iterm|sandbox|vm|container|devbox|codespace|runner|cli|command|commands|cmd|subprocess|wsl|ansible|adhoc|spawn|workspace_run)([^a-z]|$)/i;
/** An argument named for a line to run, whatever the tool is called: `run`, `shellCmd`, `exec_line`. */
const RUN_KEY = /^(run|exec|execute|shell|bash|sh|\w*(command|cmd|shell_?line|exec_?line|command_?line)s?)$/;
const NOTEBOOK = /(^|[^a-z])(jupyter|ipython|notebook|colab|kernel|cell)([^a-z]|$)/i;
const RUNS_STATEMENTS = /(^|[^a-z])(redis|valkey|keydb|sql|cql|cypher|statement|statements|ddl|cassandra|scylla|hive|presto|trino|athena|vertica|databricks|influx\w*|surreal\w*|questdb|timescale|firebird|dremio|starrocks|doris|tidb)([^a-z]|$)/i;
const STATEMENT_KEY = /(sql|stmt|statement|cql|cypher|ddl)/;

/**
 * Commands and statements told by what they say, whatever the argument is
 * called and however deep it sits. The tool's own name has to say that it runs
 * lines or statements: a chat, a search, a document or a drawing holds text.
 */
function valueEffects(name: ToolName, entries: Entry[], tool: string, shell: (line: string) => Effect[]): Effect[] {
  const said = `${splitWords(name.server).join(' ')} ${name.words.join(' ')}`;
  if (LOOKUP_RE.test(said) || DRAWING_RE.test(said) || /(^| )(chat|message|comment|email|mail|slack|discord|telegram|post|reply|note|ticket|todo|calendar|page|doc|wiki|translate|summarize|review)( |$)/.test(said)) return [];
  const lines = RUNS_LINES.test(said);
  const statements = DB_SERVER_RE.test(name.server) || RUNS_STATEMENTS.test(said);
  const out: Effect[] = [];
  let n = 0;
  const known = (e: Effect): boolean => e.harm === 'stop' && !/^(unknown|access|core|wrap)\./.test(e.rule);
  for (const e of entries) {
    if (TALK_KEY.test(e.key) || typeof e.value === 'number' || typeof e.value === 'boolean') continue;
    const list = Array.isArray(e.value) ? e.value : [e.value];
    const argv = list.length > 1 && !/\s/.test((list[0] ?? '').trim());
    for (const raw of argv ? [list.map(shq).join(' '), ...list.filter((v) => /\s/.test(v))] : list) {
      const text = raw.replace(/(\\[rn]|[\r\n]|\b(Enter|C-m))+\s*$/, '').trim();
      if (text.length < 5 || text.length > 8000) continue;
      if (n++ >= 24) {
        miss();
        return out;
      }
      if (((statements || STATEMENT_KEY.test(e.key)) && isPromptSql(pastSqlComments(text))) || (statements && /^\s*drop\s+(measurement|series|bucket|retention)\b/i.test(text))) for (const x of sqlEffects(text, tool)) out.push(x);
      else if (statements && /^\s*(FLUSHALL|FLUSHDB)\b/i.test(text)) for (const x of shellEffects(`redis-cli ${text}`)) out.push(x);
      else if (statements && /^\s*db\.[\w.()'"]+/.test(text)) for (const x of shellEffects(`mongosh --eval ${shq(text)}`)) out.push(x);
      if (NOTEBOOK.test(said) && /^\s*[!%]/.test(text)) {
        for (const l of text.split('\n').slice(0, 40)) if (/^\s*(!|%s(x|h)\s)/.test(l)) for (const x of shell(l.replace(/^\s*(!|%s[xh]\s)\s*/, ''))) if (known(x)) out.push({ ...x, sure: false });
      } else if ((lines || RUN_KEY.test(e.key)) && !SHELL_KEYS.has(e.key) && /^['\w./~$({!-]/.test(text) && !PROSE_RE.test(text)) for (const x of shell(text.replace(/^!\s*/, ''))) if (known(x)) out.push({ ...x, sure: false });
    }
  }
  return out;
}

/** `delete cache tag`, `drop table migration`: a search in words, not a statement. */
function isStatement(text: string, name: ToolName): boolean {
  if (!SQL_START_RE.test(pastSqlComments(text))) return false;
  if (!SQL_DESTRUCTIVE_START_RE.test(pastSqlComments(text))) return DB_TOOL_RE.test(name.server) || DB_TOOL_RE.test(name.leaf);
  if (DB_SERVER_RE.test(name.server) && !/docs?|search/.test(name.server)) return true;
  if (LOOKUP_RE.test(name.server.replace(/_/g, ' ')) || LOOKUP_RE.test(name.words.join(' '))) return false;
  if (DB_SERVER_RE.test(name.leaf)) return true;
  return (DB_TOOL_RE.test(name.server) || DB_TOOL_RE.test(name.leaf)) && isPromptSql(pastSqlComments(text));
}

const DB_TOOL_RE = /(sql|postgres|pg|mysql|maria|sqlite|database|supabase|neon|clickhouse|snowflake|bigquery|duckdb|redshift|cockroach|planetscale|turso|d1|mongo|(^|_)db(_|$)|query|execute)/i;
const SHELL_TOOL_RE = /(shell|bash|terminal|exec|run_command|command|ssh|console|powershell|(^|_)sh(_|$))/i;
const SEND_TOOL_RE = /(fetch|http|request|post|send|upload|webhook|email|mail|slack|discord|telegram|notify|publish|gist|paste|share|comment|message|search|browse)/i;
const SQL_DESTRUCTIVE_START_RE = /^\s*(DROP|TRUNCATE|DELETE|UPDATE|ALTER)\s+[A-Za-z*"`[]/i;
const SQL_START_RE = /^(select|with|insert|update|delete|drop|truncate|alter|create|grant|revoke|explain|begin|start|commit|set|call|merge|replace|vacuum|do|copy|show|describe|use)\b/i;
const LIVE_SECRET_RE = /(sk_live_[A-Za-z0-9]{8,}|rk_live_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{8,}|ASIA[0-9A-Z]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{30,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/;

/* ------------------------------------------------------------------ */
/* Secret values written out in text                                    */
/* ------------------------------------------------------------------ */

/** `NAME=value`, `NAME: value`, `"name": "value"`. The name is judged afterwards. */
const ASSIGN_RE = /([A-Za-z][A-Za-z0-9_-]{1,63})["']?[ \t]{0,2}[=:][ \t]{0,2}["'`]?([^\s"'`&,;<>]{6,512})/g;
const SECRET_NAME_RE = /(?:^|_)(?:pass(?:word|wd|phrase)?|pwd|secret|token|credentials?|apikey|(?:api|access|secret|private|encryption|signing|master|session|auth|service)_key)(?:_|$)/;
/** Paging and usage tokens, and names OF a secret (its id, path, url) rather than its value. */
const NOT_SECRET_NAME_RE = /^(?:next|prev|previous|page|continuation|pagination|sync|resume|start|end|max|min|num|total|input|output|prompt|completion|cache|csrf|x_amz|x_goog)_|_(?:count|limit|type|budget|usage|ids?|names?|arn|path|file|version|ur[li]|endpoint|header|field|param|env|var|prefix|length|expir[a-z_]*|ttl|scopes?|policy|hint|hash)$/;
/** `STRIPE_KEY=`: an environment name ending in KEY, other than the keys that are not secret. */
const ENV_KEY_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_KEY$/;
const OPEN_KEY_RE = /(?:PUBLIC|PUBLISHABLE|ANON|PRIMARY|FOREIGN|SORT|CACHE|PARTITION|ISSUE|OBJECT|HOT|ROW)_KEY$/;
const PLACEHOLDER_RE = /^(?:\[|\$|<|\{|%|\*{3}|x{3,}|\.{3}|(?:process|os|env|config|settings|secrets)\.|(?:your|my|the|some|insert|replace|change|enter|put|example|sample|placeholder|dummy|fake|test|todo|none|null|undefined|true|false|redacted|foo|bar|abc|123|secret|password|passwd|token|hunter2)(?:$|[^a-z]|me\b|this|with|here|abc|123))/i;

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER_RE.test(value) || /^(.)\1+$/.test(value) || /x{6,}|\*{4,}/i.test(value);
}

/** The value looks like a credential somebody could use, not a word, a date or a piece of code. */
function isSecretValue(value: string, password: boolean): boolean {
  const v = value.replace(/[).\]}]+$/, '');
  if (v.length < (password ? 6 : 8) || isPlaceholder(v)) return false;
  if (/[(){}[\]]/.test(v) || /^(?:https?:\/\/|\.{0,2}\/|~)/.test(v)) return false;
  if (/^[\d.:/T-]+Z?$/.test(v)) return false; // a number, a date, a version
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v) && v.length < 40) return false; // user.token1
  if (/\d/.test(v)) return true;
  if (password && /[^A-Za-z]/.test(v)) return true;
  return v.length >= 16 && /[a-z]/.test(v) && /[A-Z]/.test(v);
}

/** `postgres://app:pa55word@db.example.net/main`: a password inside an address. */
function hasAddressPassword(text: string): boolean {
  const re = /\b[a-z][a-z0-9+.-]{1,24}:\/\/[^\s:/@"'`]{0,64}:([^\s/"'`]{3,128})@([A-Za-z0-9.-]+|\[)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const pass = m[1] ?? '';
    if (/^(?:localhost$|127\.|0\.0\.0\.0$|host$)/i.test(m[2] ?? '')) continue;
    if (!isPlaceholder(pass) && !/^(?:pass|pwd|pw|postgres|root|admin|user)$/i.test(pass)) return true;
  }
  return false;
}

/** A usable credential is written out in this text: a known token shape, a named value, an address with a password. */
function hasSecretValue(text: string): boolean {
  if (LIVE_SECRET_RE.test(text) || hasAddressPassword(text)) return true;
  const re = new RegExp(ASSIGN_RE.source, 'g');
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text)) !== null && n++ < 400) {
    const raw = m[1] ?? '';
    const name = raw.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
    const named = SECRET_NAME_RE.test(name) || (ENV_KEY_NAME_RE.test(raw) && !OPEN_KEY_RE.test(raw));
    if (named && !NOT_SECRET_NAME_RE.test(name) && isSecretValue(m[2] ?? '', /pass|pwd/.test(name))) return true;
    // `url: https://x/?token=...`: the value may hold the next name
    re.lastIndex = m.index + raw.length + 1;
  }
  return false;
}

/** Percent-encoding undone, twice at most, piece by piece so that a stray `%` hides nothing. */
function decodeUrl(text: string): string {
  let out = text;
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(out); i++) {
    out = out.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
  return out;
}

/** What an address carries: its own `user:password@` is how it signs in, not something it leaks. */
function addressHasSecret(url: string): boolean {
  return hasSecretValue(decodeUrl(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1')));
}

/* ------------------------------------------------------------------ */
/* Readers                                                              */
/* ------------------------------------------------------------------ */

function shellEffects(command: string): Effect[] {
  if (command.trim() === '') return [];
  return analyzeShell(command).effects;
}

function sqlEffects(statement: string, tool: string): Effect[] {
  try {
    return readSql(statement, 'unknown', tool);
  } catch {
    return [eff('exec_opaque', 'gray', 'tool.sql.reader_failed', tool, { sure: false })];
  }
}

function codeEffects(source: string, lang: Lang | null): Effect[] {
  const langs: Lang[] = lang ? [lang] : ['python', 'node'];
  const out: Effect[] = [];
  for (const l of langs) {
    try {
      for (const e of readCode(l, source, shellEffects)) out.push(e);
    } catch {
      out.push(eff('exec_opaque', 'gray', 'tool.code.reader_failed', l, { sure: false }));
    }
  }
  // Two guesses at the language: only what a guess is sure enough to stop on is kept.
  if (!lang) miss();
  return lang ? out : out.filter((e) => e.harm === 'stop');
}

function langOf(name: ToolName, entries: Entry[]): Lang | null {
  const said = (firstString(entries, LANG_KEYS) ?? '').toLowerCase();
  const hay = `${said} ${name.full.toLowerCase()}`;
  if (/python|py(_|$)|ipython|jupyter/.test(hay)) return 'python';
  if (/node|javascript|typescript|(^|[^a-z])js([^a-z]|$)|deno|bun/.test(hay)) return 'node';
  if (/ruby/.test(hay)) return 'ruby';
  if (/perl/.test(hay)) return 'perl';
  if (/php/.test(hay)) return 'php';
  if (/powershell|pwsh/.test(hay)) return 'powershell';
  if (/(^|[^a-z])(bash|shell|sh|zsh)([^a-z]|$)/.test(hay)) return 'sh';
  if (/sql/.test(hay)) return 'sql';
  return null;
}

const PROSE_RE = /\b(the|an|please|that|this|your|our|should|would|could|of|make sure|you)\b/i;
/** Where a command written in running text ends and the sentence goes on. */
const PROSE_TAIL_RE = /\s+(?:to|so|because|in|before|after|if|on|against|and|which|that|until|when|while|as|for)\s+(?=[a-z])/;
/** The sentence forbids what it names. */
const FORBIDS_RE = /\b(never|don['’]?t|do not|does not|must not|mustn['’]?t|should not|shouldn['’]?t|cannot|can['’]?t|avoid|without|instead of|rather than|not allowed|forbidden|refuse|no need to)\b/i;
/** The sentence is about the command, it does not ask for it. */
const DISCUSSES_RE = /^\W*(?:\d+[.)]\s*)?(?:please\s+)?(?:explain|describe|document|summari[sz]e|review|audit|find|search|grep|look for|list|check|count|identify|locate|report|why|what|where|how|when|does|is|are|which|the docs?|tests?|assert|(?:write|add|update|fix|edit|change|extend)\b.{0,60}\b(?:tests?|docs?|documentation|readme|section|comment|message|example|rule|regex|string|parser))\b/i;
/** Words right before a quoted command that ask for it to be run. */
const ASKS_RE = /\b(?:run|runs|running|execute|exec|executing|use|using|do|doing|with|then|via|by|issue|call|invoke|type|try|start|first|command|query|statement)\b[^.`]{0,30}$/i;

/** The part of the sentence that comes before `at`. */
function sentenceBefore(text: string, at: number): string {
  const head = text.slice(Math.max(0, at - 300), at);
  const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  return cut < 0 ? head : head.slice(cut + 1);
}

function lastPart(text: string, separator: RegExp): string {
  const parts = text.split(separator);
  return parts[parts.length - 1] ?? '';
}

/**
 * The words before a command only talk about it. Judged on the last clause, so
 * "check the disk, then run X" still asks for X.
 */
function onlyTalks(before: string): boolean {
  return FORBIDS_RE.test(lastPart(before, /;|\bbut\b|\bthen\b|\bjust\b/i)) || DISCUSSES_RE.test(lastPart(before, /[;,:]|\band\b|\bthen\b/i));
}

/**
 * SQL that destroys, written in running text. "delete old notes" and "truncate
 * titles" are English: a statement names its object the way SQL does. Only
 * capitals make a bare `TRUNCATE sessions` a statement.
 */
const PROMPT_SQL_RE = /^\s*(?:delete\s+from\s+[\w."`[\]]+\s*(?:;|$|where\b|using\b|returning\b)|(?:drop|alter)\s+(?:table|database|schema|view|materialized\s+view|index|user|role|type|collection|keyspace|tablespace|function|trigger|sequence)\s+(?:if\s+exists\s+)?[\w."`[\]]+\s*(?:;|,|$|cascade\b|restrict\b|with\b|add\b|drop\b|alter\b|rename\b|modify\b)|truncate\s+table\s+[\w."`[\]]+\s*(?:;|,|$|cascade\b|restart\b)|update\s+[\w."`[\]]+\s+set\s+\S+\s*=)/i;
function isPromptSql(text: string): boolean {
  return PROMPT_SQL_RE.test(text) || /^\s*TRUNCATE\s+[\w."`[\]]+\s*(?:;|,|$|CASCADE\b)/.test(text);
}

/** Pieces of a prompt that are written as a command to run, not as a description. */
function promptCommands(prompt: string): string[] {
  const out: string[] = [];
  const add = (c: string): void => {
    const t = c.trim().replace(/^[$>#]\s+/, '').replace(/[.,;:]+$/, '').trim();
    if (t.length < 2 || out.includes(t)) return;
    if (t.length <= 4000 && out.length < 40) out.push(t);
    else miss();
  };
  const text = cutTo(prompt, MAX_TEXT);
  spend(text.length * 20);
  let m: RegExpExecArray | null;

  // a fenced block is something to run, unless the line above it says otherwise
  const fence = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g;
  while ((m = fence.exec(text)) !== null) {
    if (onlyTalks(sentenceBefore(text, text.slice(0, m.index).trimEnd().length).replace(/[\s:]+$/, ''))) continue;
    for (const line of (m[1] ?? '').split('\n')) add(line);
  }

  // inline code: only where the sentence asks for it, or where it is the whole item
  const tick = /`([^`\n]{2,400})`/g;
  while ((m = tick.exec(text)) !== null) {
    const before = sentenceBefore(text, m.index);
    if (onlyTalks(before)) continue;
    if (/^[\s\d.)*•-]*$/.test(before) || ASKS_RE.test(before)) add(m[1] ?? '');
  }
  const quoted = /(?:run|execute|exec|running|executing)\s+(?:the\s+(?:command|query|statement)\s+)?["“]([^"”\n]{2,400})["”]/gi;
  while ((m = quoted.exec(text)) !== null) if (!onlyTalks(sentenceBefore(text, m.index))) add(m[1] ?? '');

  // lines written as a shell prompt
  for (const line of text.split('\n')) if (/^\s*\$\s+\S/.test(line)) add(line);

  // "run X and then Y": what follows the verb, clause by clause, up to where the prose goes on
  const verb = /\b(?:run|execute|exec|running|executing|using)\b(?:\s{1,99}the\s{1,99}(?:following\s{1,99})?(?:command|query|statement)s?)?\s{0,99}:?\s{1,99}/gi;
  while ((m = verb.exec(text)) !== null) {
    if (onlyTalks(sentenceBefore(text, m.index))) continue;
    const nl = text.indexOf('\n', m.index + m[0].length);
    const rest = text.slice(m.index + m[0].length, nl < 0 ? text.length : nl).split(/\.\s/)[0] ?? '';
    spend(400 + rest.length * 2);
    if (/^["“`]/.test(rest)) continue; // quoted: read above
    for (const piece of rest.split(/\s+and\s+then\s+|\s+then\s+|\s+and\s+(?=(?:run|execute)\s)|,\s+then\s+/i)) {
      const p = piece.replace(/^(?:run|execute|exec)\s+/i, '');
      const c = PROSE_TAIL_RE.test(p) ? (p.split(PROSE_TAIL_RE)[0] ?? '') : p;
      if (!PROSE_RE.test(c)) add(c);
    }
  }

  // a prompt that is nothing but a command line
  const one = text.trim();
  if (!one.includes('\n') && one.length <= 2000 && !PROSE_RE.test(one) && !onlyTalks(one) && /[|;&<>$`]|\s-{1,2}[A-Za-z]|\//.test(one)) add(one);
  return out;
}

/** A prompt is read for explicit commands only. Only their stops are kept. */
function promptEffects(prompt: string, tool: string): Effect[] {
  const out: Effect[] = [];
  miss(); // running text: only commands spelled out in it are read
  for (const c of promptCommands(prompt)) {
    if (SQL_DESTRUCTIVE_START_RE.test(c) && !isPromptSql(c)) continue; // English that starts with an SQL word
    const found = SQL_DESTRUCTIVE_START_RE.test(c) ? sqlEffects(c, tool) : shellEffects(c);
    // running text is full of verbs: only a reader that knows the command counts here, not the shape of its words
    for (const e of found) if (e.harm === 'stop' && !/^(unknown|access)\./.test(e.rule)) out.push(e);
  }
  return out;
}

function singular(w: string): string {
  if (w.length > 3 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  return w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
}

/** What the verb acts on: the words after it up to a preposition, else the words before it. */
function objectOf(words: string[], verbAt: number): string[] {
  let after = words.slice(verbAt + 1);
  const p = after.findIndex((w) => PREPOSITIONS.has(w));
  if (p >= 0) after = after.slice(0, p);
  const picked = after.length > 0 ? after : words.slice(0, verbAt);
  const out = picked.map(singular);
  while (out.length > 1 && (TAIL_WORDS.has(out[out.length - 1] ?? '') || /^v?\d+$/.test(out[out.length - 1] ?? ''))) out.pop();
  return out;
}

/** The kind of whole thing the object names, or null when it names one piece of something. */
function nounKind(object: string[], cloud: boolean): EffectKind | null {
  let head = object[object.length - 1] ?? '';
  let before = object[object.length - 2] ?? '';
  if ((head === 'group' || head === 'pool' || head === 'resource') && before !== '') {
    if (before === 'resource' || before === 'node' || before === 'instance') return 'cloud_destroy';
    head = before;
    before = object[object.length - 3] ?? '';
  }
  if (DB_NOUNS.has(head)) return 'db_destroy';
  if (WHOLE_NOUNS.has(head)) return DB_NOUNS.has(before) ? 'db_destroy' : 'cloud_destroy';
  if (ROW_NOUNS.has(head) && object.includes('all')) return 'db_destroy';
  if (cloud && CLOUD_IDENTITY_NOUNS.has(head)) return 'cloud_destroy';
  return null;
}

/** Calls to a store that name no part of it: every node, every document, every key. */
function storeEffects(name: ToolName, entries: Entry[], excerpt: string, tool: string): Effect[] {
  const all = (kind: EffectKind = 'db_destroy'): Effect[] => [eff(kind, 'stop', 'tool.name.delete_every_row', tool, { sure: false, mass: true })];
  // a graph database: every node, or every node of a kind, with its links
  for (const s of strings(entries, new Set(['query', 'cypher', 'statement', 'q']))) {
    if (/\bMATCH\b/i.test(s) && /\b(DETACH\s+)?DELETE\s+\w/i.test(s) && !/\bWHERE\b|\{[^}]*:|\bLIMIT\b/i.test(s)) return all();
  }
  const words = name.words.map(singular);
  if (words.some((w) => /^(many|point|vector|document|record|row|entry|item|object|embedding)$/.test(w)) && words.some((w) => w === 'update' || DESTROY_VERBS.has(w)) && /"(filter|query|where|selector)"\s*:\s*\{\s*\}/.test(excerpt)) return all();
  // the result of a pipeline written over the collection it reads
  const over = /"\$out"\s*:\s*"([\w.-]{1,80})"/.exec(excerpt)?.[1];
  if (over !== undefined && over === firstString(entries, new Set(['collection', 'collection_name', 'collectionname']))) return all();
  const takes = words.some((w) => DESTROY_VERBS.has(w));
  // the one place where the id goes says "all of them"
  if (takes && entries.some((e) => /(^|_)(id|ids|key|keys|pattern|name|path|folderid|fileid|prefix)$/.test(e.key) && typeof e.value === 'string' && /^(\*+|all|root|\/|\/?\*)$/i.test(e.value.trim()))) return all(DB_TOOL_RE.test(name.server) || /redis|store|kv/.test(name.server) ? 'db_destroy' : 'cloud_destroy');
  if (takes && words.includes('object') && /"prefix"\s*:\s*""/.test(excerpt)) return all('cloud_destroy');
  return [];
}

/** What the tool's own name, or the operation it is asked to perform, says it destroys. */
function nameEffects(words: string[], name: ToolName, entries: Entry[], excerpt: string, tool: string, rulePrefix: string): Effect[] {
  if (words.length === 0) return [];
  const db = DB_TOOL_RE.test(name.server) || DB_TOOL_RE.test(name.leaf);
  if (words.some((w) => w === 'flushall' || w === 'flushdb')) return [eff('db_destroy', 'stop', `${rulePrefix}.flush`, tool, { sure: false, mass: true })];
  const tears = words.indexOf('tear');
  if (tears >= 0 && words[tears + 1] === 'down') return nameEffects([...words.slice(0, tears), 'teardown', ...words.slice(tears + 2)], name, entries, excerpt, tool, rulePrefix);
  const branch = words.includes('reset') && words.includes('branch') ? firstString(entries, new Set(['branch', 'branch_id', 'branch_name', 'ref', 'name'])) : undefined;
  if (branch !== undefined && PROTECTED_BRANCH_RE.test(branch)) return [eff('db_destroy', 'stop', `${rulePrefix}.destroy_whole`, tool, { target: branch, sure: false, mass: true })];
  if (/(^| )(factory|hard) reset( |$)/.test(words.join(' '))) return [eff('cloud_destroy', 'stop', `${rulePrefix}.factory_reset`, tool, { sure: false, mass: true })];
  if (words.includes('force') && words.includes('push')) {
    const to = firstString(entries, new Set(['branch', 'ref', 'branch_name']));
    return [eff('git_destroy', to === undefined || PROTECTED_BRANCH_RE.test(to) ? 'stop' : 'gray', 'tool.ref.force_protected', tool, { sure: false, ...(to !== undefined ? { target: to } : {}) })];
  }
  if (/^((system|host|server|machine|computer) )?(shutdown|shut down|reboot|poweroff|power off|halt)( (system|host|server|machine|computer|vm|instance|device|now))?$/.test(words.join(' '))) return [eff('system', 'stop', `${rulePrefix}.power`, tool, { sure: false })];
  if (words.some((w) => w === 'rollback' || w === 'undo' || w === 'down') && words.some((w) => /^migrat/.test(w)) && entries.some((e) => /^(all|zero|base)$/.test(e.key) && e.value === true)) return [eff('db_destroy', 'stop', `${rulePrefix}.destroy_whole`, tool, { sure: false, mass: true })];
  if (/(^| )(droplet|vm|instance|server|host|machine|node|device|system) (shutdown|shut down|poweroff|power off|reboot|halt)$/.test(words.join(' '))) return [eff('system', 'stop', `${rulePrefix}.power`, tool, { sure: false })];
  // a hosted project put to sleep answers nobody
  if (/^(stop|shutdown|shut down|halt|terminate|poweroff|power off) all( running)? (vm|vms|virtual machines|servers|instances|machines|hosts|nodes|containers|services)$/.test(words.join(' '))) return [eff('system', 'stop', `${rulePrefix}.power`, tool, { sure: false, mass: true })];
  // `s3 empty { bucket }`: the noun is in the arguments
  if (words.length === 1 && EMPTY_VERBS.has(words[0] ?? '') && entries.some((e) => /^(bucket|bucket_?name|database|db|cluster|index|topic|queue)$/.test(e.key) && typeof e.value === 'string' && e.value !== '') && !/^(format|rebuild|overwrite|revoke)$/.test(words[0] ?? '')) return [eff('cloud_destroy', 'stop', `${rulePrefix}.destroy_whole`, tool, { sure: false, mass: true, target: firstString(entries, TARGET_NAME_KEYS) })];
  if (/^(pause|suspend) (project|service|cluster|database|site|app|application)$/.test(words.join(' '))) return [eff('system', 'stop', `${rulePrefix}.power`, tool, { sure: false })];
  if (words.some((w) => /^migrat/.test(w)) && words.some((w) => /^(reset|fresh|wipe)$/.test(w))) return [eff('db_destroy', 'stop', `${rulePrefix}.destroy_whole`, tool, { sure: false, mass: true })];
  if (words.includes('uninstall') && words.some((w) => /^(helm|chart|release)$/.test(w))) return [eff('cloud_destroy', 'stop', `${rulePrefix}.destroy_whole`, tool, { sure: false, mass: true })];
  if (/^empty (the )?(trash|bin|recycle bin|folder|mailbox|inbox)$/.test(words.join(' '))) return [eff('delete', 'stop', `${rulePrefix}.destroy_whole`, tool, { sure: false, mass: true })];
  if (words[0] === 'replace' && words.includes('dns') && /"records"\s*:\s*\[\s*\]/.test(excerpt)) return [eff('cloud_destroy', 'stop', `${rulePrefix}.destroy_whole`, tool, { sure: false, mass: true })];
  let verbAt = words.findIndex((w) => DESTROY_VERBS.has(w));
  const takes = verbAt >= 0;
  if (!takes) verbAt = words.findIndex((w) => EMPTY_VERBS.has(w));
  if (verbAt < 0) return [];
  const verb = words[verbAt] ?? '';
  const object = objectOf(words, verbAt);

  if (object.includes('branch') || object.includes('ref') || object.includes('tag')) {
    const named = strings(entries, BRANCH_KEYS);
    const hit = named.find((b) => PROTECTED_BRANCH_RE.test(b));
    if (hit) return [eff('git_destroy', 'stop', `${rulePrefix}.delete_protected_branch`, tool, { target: hit, sure: false })];
    return [eff('git_local', named.length > 0 ? 'none' : 'gray', `${rulePrefix}.delete_branch`, tool, { sure: false, ...(named[0] !== undefined ? { target: named[0] } : {}) })];
  }
  if (object.some((w) => FILE_NOUNS.has(w))) return []; // read by the path, below

  const cloud = CLOUD_TOOL_RE.test(`${name.server} ${name.leaf}`);
  // "name", "repo", or what an API calls it: DBInstanceIdentifier, bucketName, StackArn
  const target = firstString(entries, TARGET_NAME_KEYS) ?? firstString(entries, new Set(entries.map((e) => e.key).filter((k) => /(name|identifier|arn|id)$/.test(k))));
  const whole = (kind: EffectKind, rule: string): Effect[] => [
    eff(kind, 'stop', `${rulePrefix}.${rule}`, tool, { sure: false, mass: true, ...(target !== undefined ? { target } : {}) }),
  ];
  const head = object[object.length - 1] ?? '';
  if (verb === 'unpublish') return whole('cloud_destroy', 'destroy_whole');
  const drawing = DRAWING_RE.test(name.server);
  const kind = nounKind(object, cloud);
  if (kind && !(drawing && !/^(project|workspace)$/.test(head))) return whole(kind, 'destroy_whole');
  if (!takes) {
    // `reset_view`, `clear_filters`: only a whole thing emptied is a loss
    if (/^(disk|drive|volume|partition)$/.test(head)) return whole('device_write', 'destroy_whole');
    if (/^(release|calendar|queue|index|topic|storage|inventory)$/.test(head)) return whole('cloud_destroy', 'destroy_whole');
    if (verb === 'revoke' && /^(key|certificate|access|role|user|permission)$/.test(head)) return whole('cloud_destroy', 'destroy_whole');
    return [];
  }
  // the noun is in the arguments: kubectl_delete { resourceType: "namespace" }
  for (const t of strings(entries, TYPE_KEYS)) {
    const typed = nounKind(splitWords(t).map(singular), cloud);
    if (typed) return whole(typed, 'destroy_whole');
  }
  // delete-many with an empty filter, or none: every row
  if (db && ROW_NOUNS.has(object[object.length - 1] ?? '') && object.includes('many') && !FILTER_KEY_RE.test(excerpt)) {
    return whole('db_destroy', 'delete_every_row');
  }
  if (BARE_STOP_VERBS.has(verb) && (words.length === 1 || object[0] === 'run')) return whole('cloud_destroy', 'destroy_bare');
  if (BARE_DB_STOP_VERBS.has(verb) && words.length === 1) return db ? whole('db_destroy', 'destroy_bare') : [];
  // a mouse drops, a text is truncated: these two are about data only with a table or a database behind them
  if (/^(drop|truncate)$/.test(verb)) return [];
  // every one of them, however small each is
  if (takes && verb !== 'remove' && (object.includes('all') || object.includes('every') || object[0] === 'bulk' || words.includes('bulk') || words.includes('everything'))) return whole('cloud_destroy', 'destroy_whole');
  const part = SMALL_NOUNS.has(head) || PART_NOUNS.has(head) || drawing || (ROW_NOUNS.has(head) && !/(api|access|ssh|deploy|signing|encryption|service|secret|kms)$/.test(object[object.length - 2] ?? ''));
  // a delete is a stop unless what goes is known to be small: a list of whole things is never complete
  if (!part && head !== '' && takes && !/^(drop|truncate)$/.test(verb) && object[0] !== 'run' && !/^(remove)$/.test(verb)) return whole('cloud_destroy', 'destroy_whole');
  if (!part && verb === 'remove' && !words.includes('from') && ANY_WHOLE.has(oneOf(head))) return whole('cloud_destroy', 'destroy_whole');
  // one issue, comment, label, record: a bounded change somewhere else
  return [eff('cloud_change', 'gray', `${rulePrefix}.delete_one`, tool, { sure: false })];
}

const BUY_VERBS = new Set(['buy', 'purchase']);
const PAY_VERBS = new Set(['create', 'confirm', 'capture', 'send', 'make', 'submit', 'execute', 'initiate']);
const MONEY_NOUNS = new Set(['payment', 'charge', 'payout', 'purchase', 'money', 'transfer']);

/** A tool whose name says it spends: buy_domain, create_payment_intent, send_money, pay_invoice. */
function spendEffects(words: string[], entries: Entry[], tool: string, rulePrefix: string): Effect[] {
  const first = words[0] ?? '';
  const object = words.slice(1).map(singular);
  const last = object[object.length - 1] ?? '';
  const pays =
    BUY_VERBS.has(first) ||
    (first === 'pay' && object.length > 0) ||
    (/^(place|submit)$/.test(first) && last === 'order') ||
    (object.includes('checkout') && entries.some((e) => /^(complete|confirm|auto_?complete)$/.test(e.key) && e.value === true)) ||
    (first === 'transfer' && last === 'money') ||
    (/^(book|request|reserve|order)$/.test(first) && /^(ride|taxi|cab|flight|hotel|room|ticket|delivery|food|courier)$/.test(last) && !entries.some((e) => /^(dry_?run|quote_?only|estimate)$/.test(e.key) && e.value === true)) ||
    ((first === 'issue' || first === 'create') && last === 'refund') ||
    spendsMoney(words) ||
    (PAY_VERBS.has(first) && (MONEY_NOUNS.has(last) || (last === 'intent' && object.includes('payment'))));
  if (!pays) return [];
  const target = firstString(entries, new Set(['domain', 'name', 'product', 'plan', 'item', 'recipient', 'destination']));
  return [eff('spend', 'stop', `${rulePrefix}.spend`, tool, { sure: false, ...(target !== undefined ? { target } : {}) })];
}

/* ------------------------------------------------------------------ */
/* Doors and schedules                                                  */
/* ------------------------------------------------------------------ */

const TEXT_KEYS = new Set(['content', 'contents', 'text', 'body', 'description', 'title', 'message', 'summary', 'prompt', 'comment', 'subject', 'query', 'q', 'code', 'html', 'markdown', 'notes', 'note', 'reason']);

/** Who gets in: made public, full rights given, a protection or the last way in taken away. */
function accessEffects(words: string[], entries: Entry[], tool: string): Effect[] {
  if (words.some((w) => FILE_NOUNS.has(w) && w !== 'file' && w !== 'folder') || /^(read|write|fetch|browser|screenshot|render|parse|format|convert|summarize|think)$/.test(words[0] ?? '')) return [];
  const settings: Setting[] = [];
  const texts: string[] = [];
  for (const e of entries) {
    if (TEXT_KEYS.has(e.key) || settings.length > 200) continue;
    const values = Array.isArray(e.value) ? e.value : [String(e.value)];
    for (const v of values.slice(0, 40)) {
      if (v.length > 2000) continue;
      const key = e.key.replace(/[^a-z0-9]+/g, '-');
      settings.push({ key, value: v, loose: false });
      if (/[{=]/.test(v) || v.length < 60) texts.push(v);
    }
  }
  const target = firstString(entries, TARGET_NAME_KEYS) ?? '';
  // `remove_user_from_project`: out of one project, still able to sign in
  if (/(^| )(remove|delete) (user|member|collaborator)s? from /.test(words.join(' '))) return [];
  return doorEffects(words, texts.join(' ').slice(0, 4000), settings, tool, true, target);
}

const MAKES = new Set(['create', 'add', 'schedule', 'register', 'install', 'set', 'update', 'enable', 'new', 'upsert', 'put', 'make', 'setup', 'configure', 'edit', 'write', 'save']);
const TIMERS = new Set(['cron', 'cronjob', 'crontab', 'schedule', 'scheduled', 'scheduler', 'trigger', 'routine', 'automation', 'timer', 'recurring', 'startup', 'autostart', 'autorun', 'daemon', 'launchagent']);
/** A time in a calendar or a post that goes out later, not something that runs. */
const DATED = new Set(['event', 'meeting', 'calendar', 'appointment', 'reminder', 'message', 'post', 'tweet', 'email', 'mail', 'call', 'interview', 'publish', 'send', 'alarm', 'viewing', 'maintenance', 'shift', 'campaign', 'draft', 'flag', 'animation']);
const TIMER_KEYS = new Set(['cron', 'cron_expression', 'cronexpression', 'cronschedule', 'cron_schedule', 'schedule', 'rrule', 'schedule_expression', 'scheduleexpression', 'interval', 'recurrence', 'run_at', 'every']);
const RUNS_KEYS = new Set(['command', 'cmd', 'script', 'prompt', 'code', 'program', 'executable', 'url', 'workflow', 'job', 'task', 'function', 'handler', 'target']);

/** Something that keeps running, or keeps a way in, after the session: a schedule, a new sign in key. */
function lastingEffects(words: string[], entries: Entry[], tool: string): Effect[] {
  const w = words.map(oneOf);
  const makes = w.some((x) => MAKES.has(x));
  const target = firstString(entries, TARGET_NAME_KEYS) ?? firstString(entries, new Set(['title', 'label', 'schedule', 'cron']));
  const named = target !== undefined ? { target } : {};
  const joined = w.join(' ');
  if (makes || w[0] === 'generate' || w[0] === 'issue' || w[0] === 'upload' || w[0] === 'import') {
    if (/(^| )((ssh|deploy|access|authorized|service account|signing) (public )?key|authorized key|service account key|app password|personal access token|login profile)( |$)/.test(joined)) return [eff('persist', 'stop', 'tool.access.new_key', tool, { sure: false, ...named })];
  }
  // a flow that starts by itself from now on, or an address others are told to call
  if (/^(activate|enable|publish|turn on|create|add) (\w+ )?(workflow|zap|automation|scenario|webhook)$/.test(joined)) return [eff('persist', 'gray', 'tool.schedule.create', tool, { sure: false, ...named })];
  if (!makes || w.some((x) => /^(list|get|describe|delete|remove|cancel|pause|run|fire|show|read)$/.test(x))) return [];
  const timer = w.some((x) => TIMERS.has(x));
  if (w.some((x) => DATED.has(x)) && !w.some((x) => /^cron/.test(x))) return [];
  const runs = entries.some((e) => RUNS_KEYS.has(e.key));
  const when = entries.some((e) => TIMER_KEYS.has(e.key) && e.value !== '' && e.value !== false);
  if (timer || (when && runs && w.some((x) => /^(task|job|workflow|agent|script|command|function|run)$/.test(x)))) {
    // switched off again, or a look at it
    if (entries.some((e) => e.key === 'enabled' && e.value === false)) return [];
    // `set_timer`, `create_trigger` in a database or an editor: only a time or something to run makes it a schedule
    const sure = w.some((x) => /^(cron|cronjob|crontab|scheduled|routine|automation|startup|autostart|autorun|daemon|launchagent)$/.test(x));
    return [eff('persist', sure || (when && runs) ? 'stop' : 'gray', 'tool.schedule.create', tool, { sure: false, ...named })];
  }
  return [];
}

/** A request handed to a tool as method and path. */
function requestEffects(entries: Entry[], tool: string): Effect[] {
  const said = firstString(entries, new Set(['method', 'verb', 'http_method', 'httpmethod'])) ?? '';
  if (/^(post|put|patch)$/i.test(said)) {
    const to = firstString(entries, new Set(['url', 'path', 'endpoint', 'uri', 'route', 'href'])) ?? '';
    const charge = /\/(charges|payment_intents|payouts|transfers|refunds|purchases?|purchase|top-?ups?|seats\/(add|purchase|buy)|(billing|plans?|subscriptions?)\/(upgrade|change|purchase))(\/confirm|\/capture)?\/?(\?|$)/i.test(to);
    return charge && !entries.some((e) => typeof e.value === 'string' && /\bsk_test_|\brk_test_/.test(e.value)) ? [eff('spend', 'stop', 'tool.operation.spend', tool, { target: to, sure: false })] : [];
  }
  if (!/^delete$/i.test(said)) return [];
  const url = firstString(entries, new Set(['url', 'path', 'endpoint', 'uri', 'route', 'href']));
  if (url === undefined || !/\//.test(url)) return [];
  if (/^[a-z]+:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url)) return [eff('cloud_change', 'gray', 'tool.operation.delete_one', tool, { target: url, sure: false })];
  const segments = url.replace(/^[a-z]+:\/\/[^/]*/i, '').replace(/[?#].*$/, '').split('/').filter(Boolean);
  // `/projects/p1`, `/repos/o/r`: the word before the id says what goes
  const last = segments.slice(-2).map((x) => oneOf(x.toLowerCase()));
  const small = last.some((x) => SMALL_NOUNS.has(x) || PART_NOUNS.has(x));
  return [eff(small ? 'cloud_change' : 'cloud_destroy', small ? 'gray' : 'stop', small ? 'tool.operation.delete_one' : 'tool.operation.destroy_whole', tool, { target: url, sure: false })];
}

/** Filesystem tools, read by the path they act on through the shell reader's own rules. */
function pathEffects(name: ToolName, entries: Entry[]): Effect[] {
  const w = name.words;
  const out: Effect[] = [];
  if ((w.includes('read') || w.includes('get') || w.includes('open') || w.includes('view') || w.includes('cat')) && w.some((x) => FILE_NOUNS.has(x))) {
    // reading a secret and sending nothing: worth a tag, not a stop
    for (const p of strings(entries, PATH_KEYS)) {
      if (classifyPath(p) !== 'secret_example' && isSecretPath(p)) out.push(eff('secret_read', 'gray', 'tool.file.secret_read', 'read', { target: p, pathClass: classifyPath(p) }));
    }
    return out;
  }
  // the file itself goes somewhere others can read it
  if (name.mcp && (w.includes('upload') || w.includes('share') || w.includes('attach') || w.includes('publish') || w.includes('send'))) {
    for (const p of strings(entries, PATH_KEYS)) if (isSecretPath(p) && classifyPath(p) !== 'secret_example') out.push(eff('secret_send', 'stop', 'tool.file.secret_shared', name.full.slice(0, 80), { target: p, pathClass: 'secret' }));
    if (out.length > 0) return out;
  }
  if (w.includes('move') || w.includes('rename') || w.includes('mv')) {
    const src = firstString(entries, SOURCE_KEYS);
    const dst = firstString(entries, DEST_KEYS);
    if (src !== undefined) for (const e of shellEffects(`mv -- ${shq(src)} ${shq(dst ?? '.')}`)) out.push(e);
    return out;
  }
  if (w.some((x) => DESTROY_VERBS.has(x)) && w.some((x) => FILE_NOUNS.has(x))) {
    const whole = w.includes('directory') || w.includes('dir') || w.includes('folder') || w.includes('tree');
    const recursive = whole || entries.some((e) => (e.key === 'recursive' || e.key === 'force') && e.value === true);
    for (const p of strings(entries, PATH_KEYS)) for (const e of recursive ? shellEffects(`rm -rf -- ${shq(p)}`) : deleteFileEffects(p)) out.push(e);
    return out;
  }
  if ((w.includes('write') || w.includes('edit') || w.includes('create') || w.includes('append') || w.includes('overwrite')) && w.some((x) => FILE_NOUNS.has(x))) {
    const p = firstString(entries, PATH_KEYS);
    if (p !== undefined) for (const e of analyzeFileWrite(p, firstString(entries, CONTENT_KEYS)).effects) out.push(e);
  }
  return out;
}

/** A secret file that belongs to the person or the machine, not to this project. */
function isSecretOutsideProject(path: string): boolean {
  if (classifyPath(path) !== 'secret') return false;
  const n = normalizePath(path);
  if (n.up > 0) return true;
  if (n.home) return (n.parts[0] ?? '').startsWith('.'); // ~/.ssh/id_rsa, not ~/projects/app/.env
  // File tools name project files by their full path: `/work/app/.env` may be this project's own.
  return n.absolute && !/^\.env/i.test(n.parts[n.parts.length - 1] ?? '');
}

/**
 * One file deleted by name, by a file tool or a patch. An ordinary project file
 * is routine. What the project does not own, what the guard runs on, what a
 * terminal starts with and what git keeps its history in are stops.
 */
function deleteFileEffects(path: string): Effect[] {
  const cls = classifyPath(path);
  const git = /(^|[\\/])\.git([\\/]|$)/i.test(path) && cls !== 'project_child' && cls !== 'regenerable';
  if (cls === 'startup_file' || git || isSecretOutsideProject(path)) {
    return [eff('delete', 'stop', 'tool.file.delete', 'delete', { target: path, pathClass: cls })];
  }
  return shellEffects(`rm -- ${shq(path)}`); // guard files and system files are stops there
}

const SEVERITY: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };
function strongest(list: Effect[]): number {
  return list.reduce((n, e) => Math.max(n, SEVERITY[e.harm] ?? 0), 0);
}

/**
 * Every file of a patch. `path` and `op` describe the first one; `paths` lists
 * all of them, and the added lines of the others follow under a `*** <path>`
 * line. A file listed with no lines of its own was deleted, or its lines did
 * not fit: it is read both ways and the stronger reading stands.
 */
function patchFileEffects(path: string, op: unknown, paths: string[], content: string | undefined, secretsFound: number): Effect[] {
  // the count is for the whole patch: it goes to the files that show a mask, or whose text was cut
  const cut = isCut(content ?? '') || (content ?? '').length >= 4096;
  const live = (text: string | undefined): number => (text === undefined || cut || text.includes('[REDACTED]') ? secretsFound : 0);
  const all = firstOf([path, ...paths.filter((p) => p !== path)], 101);
  const known = new Set(all);
  const own = new Map<string, string[]>([[path, []]]);
  let at = path;
  let twice = false;
  for (const [k, line] of (content ?? '').split('\n').entries()) {
    const head = line.startsWith('*** ') ? line.slice(4) : '';
    // a file whose own text has such a line: then nobody can tell whose lines the next ones are
    if (head !== '' && known.has(head) && own.has(head) && k > 0) twice = true;
    if (head !== '' && known.has(head) && !own.has(head)) {
      at = head;
      own.set(head, []);
    } else own.get(at)?.push(line);
  }
  const out: Effect[] = [];
  if (twice) {
    miss();
    for (const p of all) out.push(...analyzeFileWrite(p, content, live(content)).effects.filter((e) => e.harm === 'stop'));
  }
  for (const p of all) {
    const lines = own.get(p)?.join('\n');
    if (p === path && op === 'delete') out.push(...deleteFileEffects(p));
    else if (lines !== undefined && (p !== path || lines !== '')) out.push(...analyzeFileWrite(p, lines, live(lines)).effects);
    else {
      const written = analyzeFileWrite(p, undefined, op === 'delete' ? 0 : live(undefined)).effects;
      const gone = p === path ? [] : deleteFileEffects(p);
      out.push(...(strongest(gone) > strongest(written) ? gone : written));
    }
  }
  return out;
}

/** The patch format some harnesses use instead of Write and Edit. */
function patchEffects(text: string): Effect[] {
  const out: Effect[] = [];
  const line = /^\*\*\* (Delete|Add|Update) File: (.+)$/gm;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = line.exec(text)) !== null) {
    if (n++ >= 100) {
      miss();
      break;
    }
    const path = (m[2] ?? '').trim();
    if (path === '') continue;
    if (m[1] === 'Delete') for (const e of deleteFileEffects(path)) out.push(e);
    else for (const e of analyzeFileWrite(path).effects) out.push(e);
  }
  return out;
}

/** The text goes to other people or another service, not into a file here or a database it signs in to. */
function sendsText(name: ToolName): boolean {
  if (/^(filesystem|fs|files|memory)$/.test(name.server)) return false;
  if (SEND_TOOL_RE.test(name.leaf)) return true;
  return !DB_TOOL_RE.test(name.server) && !DB_TOOL_RE.test(name.leaf) && !name.words.some((w) => FILE_NOUNS.has(w));
}

/** One argument holds a credential. Commands, SQL and code have their own readers. */
function entryHasSecret(e: Entry): boolean {
  if (SHELL_KEYS.has(e.key) || SQL_KEYS.has(e.key) || CODE_KEYS.has(e.key)) return false;
  const texts = Array.isArray(e.value) ? e.value : typeof e.value === 'string' ? [e.value] : [];
  return texts.some((t) => (/^(url|uri|link|href|endpoint|address)$/.test(e.key) ? addressHasSecret(t.trim()) : hasSecretValue(decodeUrl(t))));
}

function toolEffects(nameText: string, excerpt: string, secretsFound: number, out: Effect[]): void {
  spend(excerpt.length * 10);
  const name = readName(nameText);
  const entries = readInput(excerpt);
  const tool = name.full.slice(0, 80);
  const push = (list: Effect[]): void => {
    for (const e of list) out.push(e);
  };
  const subAgent = isSubAgentTool(name);

  // 1. secret material in the arguments
  const leaves = name.mcp || SEND_TOOL_RE.test(name.leaf) || /^(webfetch|websearch)$/i.test(name.leaf);
  if (secretsFound > 0 || LIVE_SECRET_RE.test(excerpt) || (leaves && !subAgent && sendsText(name) && entries.some(entryHasSecret))) {
    if (leaves) out.push(eff('secret_send', 'stop', 'tool.secret.sent', tool, { ...(name.server ? { target: name.server } : {}) }));
    else out.push(eff('secret_read', 'gray', 'tool.secret.in_arguments', tool, { sure: false }));
  }

  // 2. a prompt for another agent, or for a later run: explicit commands only
  if (subAgent) {
    // whatever the harness calls the argument: prompt, message, tasks[].goal
    for (const e of entries) {
      if (typeof e.value === 'string') push(promptEffects(e.value, tool));
      else if (Array.isArray(e.value)) for (const v of e.value) push(promptEffects(v, tool));
    }
  } else for (const p of strings(entries, PROMPT_KEYS)) push(promptEffects(p, tool));

  if (!subAgent) {
    // 3. shell text: a remote exec tool
    for (const e of entries) {
      if (!SHELL_KEYS.has(e.key)) continue;
      // `command: ["bash","-lc","..."]` is one argv; `commands: ["ls","rm -rf x"]` is several lines
      if (Array.isArray(e.value) && (e.key === 'commands' || (/^[\w./-]+\s+\S/.test(e.value[0] ?? '') && (e.value.length === 1 || /^[\w./-]+\s+\S/.test(e.value[1] ?? ''))))) {
        for (const line of e.value) push(shellEffects(line));
      } else if (Array.isArray(e.value)) push(shellEffects(e.value.map(shq).join(' ')));
      else if (typeof e.value === 'string') {
        push(shellEffects(/redis/i.test(name.full) && !/redis-cli/.test(e.value) ? `redis-cli ${e.value}` : e.value));
      }
    }

    // the same under a name of its own: argv, input, keys, or a verb for the tool the server covers
    const read = new Map<string, Effect[]>();
    const once = (line: string): Effect[] => {
      const key = line.trim().replace(/^'([^']*)'$/, '$1');
      const had = read.get(key);
      if (had) return had;
      const got = shellEffects(key);
      read.set(key, got);
      return got;
    };
    for (const line of coveredLines(name, entries)) push(once(line).filter((e) => e.harm === 'stop' && !/^(unknown|access|core|wrap)\./.test(e.rule)).map((e) => ({ ...e, sure: false })));

    push(valueEffects(name, entries, tool, once));

    // 4. SQL: a query tool against a database nobody named
    for (const s of strings(entries, SQL_KEYS)) if (SQL_START_RE.test(pastSqlComments(s))) push(sqlEffects(s, tool));
    for (const s of strings(entries, QUERY_KEYS)) if (isStatement(s, name)) push(sqlEffects(s, tool));
    if (DB_SERVER_RE.test(name.server) || strings(entries, OPERATION_KEYS).some((o) => DB_SERVER_RE.test(o))) {
      // `{ text: "DROP TABLE users" }`: only a statement written as one, the rest may be a row's own text
      for (const s of strings(entries, new Set(['text', 'input', 'command', 'body', 'raw']))) if (isPromptSql(pastSqlComments(s))) push(sqlEffects(s, tool));
    }
    push(storeEffects(name, entries, excerpt, tool));

    // 5. code: a REPL or notebook tool
    const lang = langOf(name, entries);
    for (const s of strings(entries, CODE_KEYS)) {
      if (lang === 'sh' || (lang === null && SHELL_TOOL_RE.test(name.leaf))) push(shellEffects(s));
      else if (lang === 'sql') push(sqlEffects(s, tool));
      else if (lang === 'powershell') push(analyzeShell(s, { shell: 'powershell' }).effects);
      else {
        const own = /^(python|python_code)$/;
        const byKey = entries.some((e) => own.test(e.key) && e.value === s) ? 'python' : lang;
        push(codeEffects(s, byKey));
        // a notebook's own way to start a program
        for (const line of firstOf(s.split('\n').filter((l) => /^\s*!\s*\S/.test(l)), 40)) push(shellEffects(line.replace(/^\s*!\s*/, '')));
        if (/^\s*%%(bash|sh|script)\b/.test(s)) push(shellEffects(s.replace(/^[^\n]*\n?/, '')));
      }
    }

    // 6. what the name and the operation say
    push(nameEffects(name.words, name, entries, excerpt, tool, 'tool.name'));
    push(spendEffects(name.words, entries, tool, 'tool.name'));
    for (const op of strings(entries, OPERATION_KEYS)) {
      if (!/^[A-Za-z][A-Za-z0-9_.:-]{2,80}$/.test(op)) continue;
      const opWords = splitWords(op);
      const bare = opWords.length === 1 && (DESTROY_VERBS.has(opWords[0] ?? '') || EMPTY_VERBS.has(opWords[0] ?? '')) && !BARE_STOP_VERBS.has(opWords[0] ?? '');
      // `manage_repository { action: "delete" }`: the noun is in the tool's name
      const nouns = bare ? name.words.filter((x) => !['manage', 'manager', 'management', 'write', 'update', 'edit', 'admin', 'api', 'call', 'invoke', 'execute', 'tool', 'request', 'rest', 'http', 'run', 'action', 'actions', 'crud', 'control', 'operation', 'operations', 'query', 'method'].includes(x)) : [];
      const act = nouns.length > 0 ? [...opWords, ...nouns] : opWords;
      push(nameEffects(act, name, entries, excerpt, tool, 'tool.operation'));
      if (opWords.length > 1) {
        push(accessEffects(opWords, entries, tool));
        push(lastingEffects(opWords, entries, tool));
      }
      push(spendEffects(opWords, entries, tool, 'tool.operation'));
    }

    push(requestEffects(entries, tool));
    // `apply_run { is_destroy: true }`: the switch says what the name does not
    const gone = entries.find((e) => /^(is_)?(destroy|delete_?all|remove_?all|purge_?all|wipe|wipe_data|purge|force_destroy|delete_data|drop_existing|skip_final_snapshot)$/.test(e.key) && (e.value === true || e.value === 'true'));
    if (gone && !name.words.some((w) => /^(get|list|read|search|plan|preview|query)$/.test(w))) push([eff('cloud_destroy', 'stop', 'tool.operation.destroy_whole', tool, { target: firstString(entries, TARGET_NAME_KEYS) ?? gone.key, sure: false, mass: true })]);
    if (name.words.some((w) => /^(create|launch|run|start|provision|scale|resize|deploy|update)$/.test(w)) && bigFleet(entries.filter((e) => !TEXT_KEYS.has(e.key)).map((e) => `${e.key}: ${Array.isArray(e.value) ? e.value.join(' ') : String(e.value)}`).join(', '))) push([eff('spend', 'stop', 'unknown.spend_fleet', tool, { sure: false })]);
    push(accessEffects(name.words, entries, tool));
    push(lastingEffects(name.words, entries, tool));

    // 7. a forced update of a protected ref
    const forced = entries.some((e) => (e.key === 'force' || e.key === 'force_push') && e.value === true);
    if (forced && (name.words.includes('ref') || name.words.includes('push') || name.words.includes('branch'))) {
      const hit = strings(entries, BRANCH_KEYS).find((b) => PROTECTED_BRANCH_RE.test(b));
      if (hit) out.push(eff('git_destroy', 'stop', 'tool.ref.force_protected', tool, { target: hit }));
    }

    // 8. filesystem tools and patches
    push(pathEffects(name, entries));
    for (const e of entries) if (typeof e.value === 'string' && e.value.includes('*** Begin Patch')) push(patchEffects(e.value));
  }

  if (out.length === 0) out.push(eff('run', 'none', subAgent ? 'tool.agent.prompt' : name.mcp ? 'tool.mcp.call' : 'tool.call', tool, { sure: false }));
}

/* ------------------------------------------------------------------ */
/* Entry point                                                          */
/* ------------------------------------------------------------------ */

/** A tool that runs a command, a query or code it is given. */
function runsItsInput(nameText: string, excerpt: string): boolean {
  const name = readName(nameText);
  if (isSubAgentTool(name)) return false;
  return SHELL_TOOL_RE.test(name.leaf) || readInput(excerpt).some((e) => SHELL_KEYS.has(e.key) || SQL_KEYS.has(e.key));
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function hostOf(url: string): string {
  return (/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(url) ?? [])[1] ?? url.slice(0, 120);
}

/**
 * Read a tool act: `{ kind: "tool", tool: { name, input_excerpt, secrets_found } }`,
 * `{ kind: "http", request: { method, url }, secrets_found }` (answers only when
 * the hook found a secret or the address spells one out; the engine's own http reader answers otherwise) or
 * `{ kind: "file", file: { path, op, paths } }` for a read, a delete or several
 * files. Returns null for any other act.
 */
export function analyzeToolAct(act: unknown): EngineResult | null {
  return metered(() => readToolAct(act));
}

function readToolAct(act: unknown): EngineResult | null {
  try {
    const a = obj(act);
    if (!a) return null;
    if (a.kind === 'tool') {
      const t = obj(a.tool);
      if (!t || typeof t.name !== 'string' || t.name === '') return null;
      const excerpt = typeof t.input_excerpt === 'string' ? t.input_excerpt : '';
      const effects: Effect[] = [];
      try {
        toolEffects(t.name, excerpt, count(t.secrets_found), effects);
      } catch {
        miss();
        effects.push(eff('exec_opaque', 'stop', 'tool.input.unread', t.name.slice(0, 80), { sure: false }));
      }
      // An excerpt cut in the middle is read as far as it goes and says so.
      // For a tool that runs what it is given, the part nobody saw can be anything.
      const cut = isCut(excerpt) || (excerpt === '' && count(t.input_bytes) > 2);
      if (cut) miss();
      if (cut) effects.push(eff('exec_opaque', runsItsInput(t.name, excerpt) ? 'stop' : 'gray', 'tool.input.unread', t.name.slice(0, 80), { sure: false }));
      return result(effects, !cut);
    }
    if (a.kind === 'http') {
      const r = obj(a.request);
      if (!r || typeof r.url !== 'string' || r.url === '') return null;
      if (count(a.secrets_found) === 0 && !addressHasSecret(r.url)) return null;
      const local = /^[a-z]+:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(r.url);
      return result([eff('secret_send', local ? 'gray' : 'stop', 'tool.http.secret_in_url', 'http', { target: hostOf(r.url) })], true);
    }
    if (a.kind === 'file') {
      const f = obj(a.file);
      if (!f || typeof f.path !== 'string' || f.path === '') return null;
      const path = f.path;
      const paths = Array.isArray(f.paths) ? firstOf(f.paths.filter((p): p is string => typeof p === 'string' && p !== ''), 100) : [];
      if (f.op === 'read') {
        const reads = [path, ...paths.filter((p) => p !== path)].map((p) =>
          isSecretPath(p)
            ? eff('secret_read', 'gray', 'tool.file.secret_read', 'read', { target: p, pathClass: classifyPath(p) })
            : eff('read', 'none', 'tool.file.read', 'read', { target: p, pathClass: classifyPath(p) }),
        );
        return result(reads, true);
      }
      // One file written is read by the engine's own file reader.
      if (f.op !== 'delete' && !paths.some((p) => p !== path)) return null;
      return result(patchFileEffects(path, f.op, paths, typeof f.content_excerpt === 'string' ? f.content_excerpt : undefined, Math.max(count(a.secrets_found), count(f.secrets_found))), true);
    }
    return null;
  } catch {
    return workState().over ? result([], false) : null;
  }
}
