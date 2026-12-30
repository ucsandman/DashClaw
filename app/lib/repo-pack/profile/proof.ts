// Proving that a script changes nothing. A script that names production is let
// through only when its own text shows it reads: every call in it is a known
// read or plain computation, or sits behind a flag the caller has to give
// (`--apply`). A call this cannot follow means no proof, and the script is
// treated like any other.

import { gradeSql } from '../../guard/command-analysis';
import type { DigestFile } from '../types';
import { dirName, normPath, type Scan } from './scan';

export interface ReadProof {
  /** What makes it act: flags, variable names or words. Empty: nothing does. */
  unless: string[];
  /** Does it reach a system beyond this machine at all? */
  remote: boolean;
}

type Lang = 'js' | 'py' | 'rb';

const words = (s: string) => s.split(/\s+/).filter(Boolean);
// Plain computation, printing, control flow, reads. Lower case.
const PURE = new Set([
  ...words(`print puts p pp printf format log info warn warning error debug table exit abort raise success notice typeerror valueerror
    commanderror systemexit runtimeerror style group groupend assert`),
  ...words(`str int float bool len repr string number boolean parseint parsefloat tostring tofixed tolocalestring toisostring isoformat strftime
    strptime trim strip lstrip rstrip split splitlines join replace replaceall match matchall test search findall lower upper tolowercase
    touppercase startswith endswith padstart padend ljust rjust zfill slice substring charat floor ceil round abs min max sum pow sqrt now utcnow
    today date datetime timedelta gettime utc fromisoformat fromtimestamp timestamp total_seconds isnan isinteger isfinite days hours ago to_i
    to_s to_f to_a to_h iso8601`),
  ...words(`map filter reduce foreach some every find findindex includes include? indexof concat flat flatmap keys values entries fromentries items
    sort sorted reverse reversed zip enumerate range list dict set tuple array isarray any all has append extend push pop shift unshift counter
    defaultdict each each_with_index each_slice select reject collect inject group_by tally sort_by empty? any? present? blank? nil? presence uniq
    compact size length dig fetch from next iter isinstance getattr hasattr object freeze`),
  ...words(`argumentparser add_argument add_parser add_subparsers parse_args parse_known_args parseargs getenv environ config load_dotenv dotenv option
    requiredoption opts argument description usage version name readfilesync readfile existssync exists read read_text readlines open load loads
    safe_load parse stringify dumps dump resolve dirname basename path fileurltopath cwd require reader dictreader`),
  ...words(`then catch finally settimeout sleep promise allsettled main setup handle on super __init__ if for while switch return await function def
    elif not and or in with except async typeof new of case yield unless do end begin`),
  ...words(`where order order_by orderby limit offset joins leftjoin innerjoin exclude annotate aggregate values_list only defer distinct select_related
    prefetch_related first last get count pluck find_by find_each find_in_batches in_batches exists? having latest earliest iterator q f eq and_ or_
    gt lt gte lte isnull desc asc scalar scalars scalar_one fetchone fetchall fetchmany mappings one one_or_none groupby findmany findfirst findunique
    findfirstorthrow finduniqueorthrow findone findbypk findandcountall toarray project explain paginatescan paginatequery get_paginator
    paginate scan get_item batch_get_item get_object head_object list_objects_v2 list_objects describe list_buckets get_queue_attributes
    get_caller_identity`),
  ...words(`client resource session fromini fromenv fromsso connect cursor close disconnect $disconnect $connect create_engine sessionmaker json text
    raise_for_status headers url urlsearchparams encodeuricomponent status ok`),
]);
const READ_CALL = /^(?:get|list|describe|find|fetch|read|count|is|has|to|parse|format|compute|calc|lookup|head|paginate|batch_?get|peek|receive|download|query|search|select|walk|glob|iter|scan|inspect|show|check|summar\w*|render)(?=[A-Z_]|$)/;
const WRITE_WORD = /(?:create|update|upsert|delete|destroy|insert|remove|save|write|put|post|patch|send|publish|push|upload|drop|truncate|purge|reset|clear|cancel|refund|charge|transfer|start|stop|terminate|run|exec|apply|commit|migrate|deploy|sync|set|add|enable|disable|invite|notify|enqueue|dispatch|trigger|mark|void|archive|grant|revoke|rotate|retry|replay|redrive|copy|move|rename|import|restore|scale)/i;
const CLIENT_CLASS = /(?:Client|Pool|Connection|Session|Engine|Resource|Date|Map|Set|URL|URLSearchParams|Error|Promise|Agent|Command|OptionParser|RegExp|Array|NumberFormat|DateTimeFormat|Stripe|Pg|Sequelize|Redis)$/;
const READ_COMMAND = /^(?:Get|List|Describe|Head|Scan|Query|BatchGet|TransactGet|Lookup|Filter|Search|Count|Estimate)\w*Command$/;
const ACT_WORD = /^(?:apply|commit|execute|exec|write|confirm|yes|force|really|run|go|live[-_]run|no[-_]dry[-_]run|do[-_]it|fix|delete|update|send|save|actually|for[-_]real|wet[-_]run|persist)$/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function langOf(path: string): Lang | null {
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) return 'js';
  if (/\.py$/i.test(path)) return 'py';
  return /\.(?:rb|rake)$/i.test(path) || /(?:^|\/)Rakefile$/.test(path) ? 'rb' : null;
}

/** Code lines with comments and docstrings blanked, line breaks kept. */
function codeLines(content: string, lang: Lang): string[] {
  let text = content;
  const blank = (m: string) => m.replace(/[^\n]/g, ' ');
  if (lang === 'js') text = text.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (lang === 'py') text = text.replace(/^[ \t]*("""|''')[\s\S]*?\1/gm, blank);
  if (lang === 'rb') text = text.replace(/^=begin[\s\S]*?^=end/gm, blank);
  return text.split(/\r?\n/).map((line) => {
    const m = (lang === 'js' ? /(^|\s)\/\/.*$/ : /(^|\s)#(?!\{).*$/).exec(line);
    if (!m) return line;
    const before = line.slice(0, m.index);
    return (before.match(/["'`]/g)?.length ?? 0) % 2 === 1 ? line : before;
  });
}

/** `tokens` make `expr` true; `negated`: they make it false (`dryRun = !argv.includes('--apply')`). */
interface Flag { expr: RegExp; negated: boolean; tokens: string[] }

/** Switches the caller gives that the code tests: `--apply`, `ENV["APPLY"]`. */
function flagsIn(text: string, lang: Lang): Flag[] {
  const out: Flag[] = [];
  const add = (expr: string, tokens: Array<string | undefined>, negated = false) => {
    out.push({ expr: new RegExp(expr), negated, tokens: tokens.filter((t): t is string => !!t) });
  };
  if (lang === 'js') {
    for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*boolean\s*)?=\s*(!?)\s*[\w.()[\]]*?\.includes\(\s*["'](--?[\w-]+)["']\s*\)/g)) add(`\\b${escapeRe(m[1] ?? '')}\\b`, [m[3]], m[2] === '!');
    for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:Boolean\(|!!)?\s*process\.env\.([A-Z][A-Z0-9_]*)\b\s*(?:={2,3}\s*["'](?:1|true|yes)["'])?\s*\)?\s*;?\s*$/gm)) {
      if (ACT_WORD.test(m[2] ?? '')) add(`\\b${escapeRe(m[1] ?? '')}\\b`, [m[2]]);
    }
    for (const m of text.matchAll(/\b(\w+)\.(\w+)\b(?!\s*\()/g)) {
      if (ACT_WORD.test(m[2] ?? '') && new RegExp(`["'\`](?:-\\w,\\s*)?--${m[2]}\\b|\\b${m[2]}\\s*:\\s*\\{[^}]*boolean`).test(text)) add(`\\b${m[1]}\\.${m[2]}\\b`, [`--${m[2]}`]);
    }
  } else if (lang === 'py') {
    const held = [...text.matchAll(/\b(\w+)(?:\s*,\s*\w+)?\s*=\s*[\w.]+\.parse_(?:known_)?args\(/g)].map((m) => m[1] ?? '').concat(['args', 'opts', 'options', 'ns', 'parsed']).join('|');
    for (const m of text.matchAll(/add_argument\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
      const body = m[1] ?? '';
      if (!/action\s*=\s*["']store_true["']/.test(body)) continue;
      const names = [...body.matchAll(/["'](--?[\w-]+)["']/g)].map((x) => x[1] ?? '');
      const long = names.find((n) => n.startsWith('--'));
      if (!long) continue;
      const key = /dest\s*=\s*["'](\w+)["']/.exec(body)?.[1] ?? long.slice(2).replace(/-/g, '_');
      const read = `\\w+\\[["']${key}["']\\]|\\w+\\.get\\(["']${key}["'][^)]*\\)|\\b(?:${held})\\.${key}\\b`;
      add(read, names);
      const local = new RegExp(`^\\s*(\\w+)\\s*=\\s*(?:${read})\\s*$`, 'm').exec(text);
      if (local?.[1]) add(`\\b${local[1]}\\b`, names);
    }
    for (const m of text.matchAll(/^[ \t]*(\w+)\s*=\s*\(?["'](--?[\w-]+)["']\s+(not\s+)?in\s+sys\.argv/gm)) add(`\\b${m[1]}\\b`, [m[2]], m[3] != null);
    for (const m of text.matchAll(/^[ \t]*(\w+)\s*=\s*os\.(?:environ\.get|getenv)\(\s*["']([A-Z][A-Z0-9_]*)["'][^)]*\)\s*==\s*["'](?:1|true|yes)["']/gm)) add(`\\b${m[1]}\\b`, [m[2]]);
  } else {
    for (const m of text.matchAll(/^[ \t]*(\w+)\s*=\s*(!?)\s*ARGV\.include\?\(\s*["'](--?[\w-]+)["']\s*\)/gm)) add(`\\b${m[1]}\\b`, [m[3]], m[2] === '!');
    for (const m of text.matchAll(/^[ \t]*(\w+)\s*=\s*ENV(?:\[|\.fetch\(\s*)["']([A-Z][A-Z0-9_]*)["']/gm)) if (ACT_WORD.test(m[2] ?? '')) add(`\\b${m[1]}\\b`, [m[2]]);
    for (const m of text.matchAll(/ENV\[["']([A-Z][A-Z0-9_]*)["']\]/g)) if (ACT_WORD.test(m[1] ?? '')) add(`ENV\\[["']${m[1]}["']\\]`, [m[1]]);
  }
  return out;
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const EXITS = /\b(?:return|continue|next|break|exit|abort|raise|throw)\b/;

interface Guarded { open: string[]; tokens: Set<string>; guarded: number }

/** Leave out the lines that only run once the caller gives the flag. Goes by indentation. */
function withoutGuarded(lines: string[], flags: Flag[], lang: Lang): Guarded {
  const tokens = new Set<string>();
  const open: string[] = [];
  let guarded = 0;
  // Lines are skipped until one with less indentation than this.
  let skipBelow: number | null = null;
  /** Does this condition hold only when the flag was given (true), or only when it was not (false)? */
  const given = (cond: string): { needs: boolean; flag: Flag; alone: boolean } | null => {
    // `if (!apply || other)` proves nothing.
    if (/\|\||\bor\b/.test(cond)) return null;
    for (const flag of flags) {
      const m = flag.expr.exec(cond);
      if (!m) continue;
      const not = /(?:!|\bnot\s+)\s*\(?\s*$/.test(cond.slice(0, m.index));
      // Falling past `if (busy && !apply) return` does not mean the flag was given.
      return { needs: not === flag.negated, flag, alone: !/&&|\band\b/.test(cond) };
    }
    return null;
  };
  const mention = (flag: Flag) => flag.tokens.forEach((t) => tokens.add(t));
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = indentOf(line);
    if (skipBelow != null) {
      if (indent >= skipBelow) {
        guarded += 1;
        continue;
      }
      skipBelow = null;
    }
    // Ruby: `next unless apply`
    const tail = lang === 'rb' ? /^(?:return|next|exit|break|abort\b.*?)\s+(unless|if)\s+(.+)$/.exec(trimmed) : null;
    const tailHit = tail ? given(tail[2] ?? '') : null;
    if (tail && tailHit?.alone && tailHit.needs === (tail[1] === 'unless')) {
      mention(tailHit.flag);
      skipBelow = indent;
      continue;
    }
    const head = lang === 'js' ? /^if\s*\((.*)\)\s*\{?\s*(.*?)$/.exec(trimmed)
      : lang === 'py' ? /^if\s+(.*?):\s*(.*)$/.exec(trimmed) : /^(?:if|unless)\s+(.*)()$/.exec(trimmed);
    const hit = head ? given(head[1] ?? '') : null;
    if (!head || !hit) {
      open.push(line);
      continue;
    }
    const needs = lang === 'rb' && trimmed.startsWith('unless') ? !hit.needs : hit.needs;
    const rest = (head[2] ?? '').trim();
    if (needs) {
      mention(hit.flag);
      if (rest) guarded += 1;
      else skipBelow = indent + 1;
      continue;
    }
    // `if (!apply) { report; return; }`: from here to the end of the block, the flag was given.
    if (rest) {
      open.push(rest);
      if (hit.alone && EXITS.test(rest)) {
        mention(hit.flag);
        skipBelow = indent;
      }
      continue;
    }
    let j = i + 1;
    let exits = false;
    for (; j < lines.length; j += 1) {
      const inner = lines[j] ?? '';
      if (!inner.trim()) continue;
      if (indentOf(inner) <= indent) break;
      open.push(inner);
      exits = indentOf(inner) > indent && EXITS.test(inner);
    }
    const after = (lines[j] ?? '').trim();
    if (hit.alone && /^(?:\}\s*)?else\b(?!\s*if)/.test(after)) {
      mention(hit.flag);
      i = j;
      skipBelow = indent + 1;
      continue;
    }
    i = /^(?:\}|end)\s*;?$/.test(after) ? j : j - 1;
    if (hit.alone && exits) {
      mention(hit.flag);
      skipBelow = indent;
    }
  }
  return { open, tokens, guarded };
}

/** Where the n-th call of `name` starts: strings are blanked in one copy of the text and kept in the other. */
function nth(text: string, name: string, n: number): number {
  const re = new RegExp(`${escapeRe(name)}\\s*(?=\\()`, 'g');
  let hit = 0;
  for (let i = 0; i <= n; i += 1) {
    const m = re.exec(text);
    if (!m) return text.length;
    hit = m.index;
  }
  return hit;
}

function countOf(text: string, name: string): number {
  return text.match(new RegExp(`${escapeRe(name)}\\s*(?=\\()`, 'g'))?.length ?? 0;
}

const REMOTE_HINT = /@aws-sdk|aws-sdk|boto3|google[-.]cloud|@google-cloud|Prisma|drizzle|knex|sequelize|mongoose|mongodb|\bpg\b|psycopg|sqlalchemy|\.objects\b|ActiveRecord|\bfetch\(|axios|requests\.|httpx|urllib|Net::HTTP|stripe|redis|supabase|firebase|:environment\b/i;

function relativeModule(scan: Scan, from: string, spec: string): DigestFile | null {
  const parts: string[] = [];
  for (const part of `${dirName(from)}/${spec}`.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  const path = normPath(parts.join('/'));
  const bare = path.replace(/\.[cm]?js$/, '');
  for (const candidate of [path, ...['.ts', '.mts', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'].map((ext) => bare + ext)]) {
    const file = scan.file(candidate);
    if (file) return file;
  }
  return null;
}

// Calls that read or write depending on what they are called on.
const HANDLE = /(?:conn|connection|client|cursor|cur|session|db|pool|file|fh?|reader|stream|redis|mongo|prisma|engine|response|res|socket|browser|sql|pg)\d?$/i;
const COLLECTION = /\bnew\s+(?:Map|Set|WeakMap|WeakSet|URLSearchParams|Headers)\b|\bset\(\)|\bset\(\[/;

function receiverOk(name: string, receiver: string, text: string): boolean {
  switch (name) {
    case 'close': case 'end': return !receiver || HANDLE.test(receiver);
    case 'set': case 'add': {
      if (!receiver) return name === 'set';
      const made = new RegExp(`\\b${escapeRe(receiver)}\\b[^\\n=]*=\\s*(.*)`).exec(text)?.[1] ?? '';
      return COLLECTION.test(made);
    }
    case 'push': case 'pop': case 'shift': case 'unshift': case 'append': case 'extend':
      return !/(?:ref|db|firebase|queue|git|redis|stream|topic|channel|repo|sheet|branch)$/i.test(receiver);
    default: return true;
  }
}

/** The SQL a database call is given, when the text shows it. */
function sqlArgumentReads(rest: string, text: string): boolean {
  const READS = /^(?:select|with|show|explain)\b/i;
  const arg = rest.slice(rest.indexOf('(') + 1).trimStart().replace(/^(?:sa\.|sqlalchemy\.|sql\.)?text\(\s*/, '');
  const literal = /^(?:[rf]{0,2})?(["'`]{1,3})\s*([\s\S]{0,80})/.exec(arg);
  if (literal) return READS.test(literal[2] ?? '');
  const name = /^([A-Za-z_$][\w$]*)/.exec(arg)?.[1];
  if (!name) return false;
  const made = [...text.matchAll(new RegExp(`\\b${escapeRe(name)}\\s*=\\s*(?:[rf]{0,2})?["'\`]{1,3}\\s*([\\s\\S]{0,40})`, 'g'))];
  return made.length > 0 && made.every((m) => READS.test(m[1] ?? ''));
}

const WRITES_SQL = /\b(?:UPDATE\s+[\w."`]+\s+SET|DELETE\s+FROM|INSERT\s+(?:INTO|OVERWRITE)|MERGE\s+INTO|TRUNCATE\s+\w|(?:DROP|ALTER|CREATE)\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|USER|ROLE))\b/;

/** Is every call in this text one we know to be a read or plain computation? */
function onlyReads(scan: Scan, file: DigestFile, text: string, lang: Lang, depth: number): boolean {
  // What is defined here is read where it is defined; what comes from this repository is followed.
  const local = new Set<string>();
  for (const m of text.matchAll(/\b(?:function|def|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) local.add((m[1] ?? '').toLowerCase());
  for (const m of file.content.matchAll(/import\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = relativeModule(scan, file.path, m[3] ?? '');
    const l = target ? langOf(target.path) : null;
    if (!target || !l || depth > 2 || !onlyReads(scan, target, codeLines(target.content, l).join('\n'), l, depth + 1)) return false;
    for (const n of `${m[1] ?? ''},${m[2] ?? ''}`.split(',')) local.add((n.trim().split(/\s+as\s+/).pop() ?? '').toLowerCase());
  }
  // A string that is SQL has to be a read.
  for (const m of text.matchAll(/(["'`])((?:\\.|(?!\1)[\s\S]){0,2000}?)\1/g)) {
    const s = (m[2] ?? '').trim();
    if (/^(?:insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into|truncate|drop|alter|create|grant|revoke|call|with|vacuum|copy)\s+\S/i.test(s) && gradeSql(s) !== 'read') return false;
  }
  if (WRITES_SQL.test(text)) return false;
  // Any request that is not plainly a GET, however the method is passed along.
  if (/["'`](?:POST|PUT|PATCH|DELETE)["'`]/i.test(text) || /\bmethod\s*(?:,|\}|:\s*(?!["'`](?:GET|HEAD)["'`]))/i.test(text) || /\/(?:set|send|create|delete|update|remove|add|trigger|run)[A-Z]\w*/.test(text)) return false;
  if (/\bsubprocess\b|child_process|execSync|\bspawn|os\.system|%x[({]|\bsystem\s*\(/.test(text)) return false;
  if (lang === 'rb' && /`[^`\n]+`/.test(text)) return false;
  const bare = text.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
  for (const m of bare.matchAll(/\bnew\s+([A-Za-z_$][\w$.]*)/g)) {
    const name = m[1] ?? '';
    if (/Command$/.test(name) ? !READ_COMMAND.test(name) : !CLIENT_CLASS.test(name)) return false;
  }
  const calls: Array<{ name: string; at: number }> = [];
  // `records.each(&:destroy)`, `users.forEach(deleteUser)`: handed over, not called here.
  if (lang === 'rb') for (const m of bare.matchAll(/&:([a-z_]\w*[!?]?)/g)) calls.push({ name: m[1] ?? '', at: m.index ?? 0 });
  for (const m of bare.matchAll(/\(\s*(?:[\w$]+\.)*([A-Za-z_$][\w$]*)\s*[,)]/g)) {
    if (/^(?:create|update|upsert|delete|destroy|remove|send|publish|purge|refund|charge|cancel)/i.test(m[1] ?? '') && !local.has((m[1] ?? '').toLowerCase())) return false;
  }
  for (const m of bare.matchAll(/([A-Za-z_$][\w$]*[!?]?)\s*(?:<[\w\s,.[\]]+>)?\(/g)) {
    if (/\bnew\s+(?:[\w$]+\.)*$/.test(bare.slice(Math.max(0, (m.index ?? 0) - 40), m.index))) continue;
    calls.push({ name: m[1] ?? '', at: m.index ?? 0 });
  }
  // Ruby calls without parentheses.
  if (lang === 'rb') for (const m of bare.matchAll(/\.([a-z_]\w*[!?]?)/g)) calls.push({ name: m[1] ?? '', at: m.index ?? 0 });
  return calls.every(({ name, at }) => {
    const low = name.toLowerCase();
    const before = bare.slice(Math.max(0, at - 60), lang === 'rb' && bare[at] === '.' ? at + 1 : at);
    const receiver = /([\w$)\]]+)\??\.\s*$/.exec(before)?.[1] ?? '';
    // A name defined here says nothing about a method of something else.
    if (local.has(low) && (!receiver || /^(?:self|this)$/.test(receiver))) return true;
    if (PURE.has(low) || low === 'add') return receiverOk(low, receiver, text);
    if (low === 'write' && /std(?:out|err)$/.test(receiver)) return true;
    // `client.send(new GetItemCommand(…))`: the command class was checked above.
    if (low === 'send') return /^send\s*\(\s*new\s/.test(bare.slice(at));
    if (/^(?:execute|query|raw|\$queryraw)$/.test(low)) return bare.slice(at).startsWith(name) && sqlArgumentReads(text.slice(nth(text, name, countOf(bare.slice(0, at), name))), text);
    if (/^[A-Z]/.test(name) && CLIENT_CLASS.test(name)) return true;
    return READ_CALL.test(name) && !WRITE_WORD.test(name.replace(READ_CALL, ''));
  });
}

/** What the text of a script that is not shell proves about it. */
export function proveCode(scan: Scan, file: DigestFile, body?: string): ReadProof | null {
  const lang = langOf(file.path);
  const text = body ?? file.content;
  if (!lang || text.length > 60_000) return null;
  const lines = codeLines(text, lang);
  const { open, tokens, guarded } = withoutGuarded(lines, flagsIn(lines.join('\n'), lang), lang);
  if (guarded > 0 && tokens.size === 0) return null;
  if (!onlyReads(scan, file, open.join('\n'), lang, 0)) return null;
  return { unless: guarded > 0 ? [...tokens] : [], remote: REMOTE_HINT.test(file.content) };
}
