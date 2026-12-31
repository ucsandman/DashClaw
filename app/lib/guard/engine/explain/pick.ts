/**
 * Guard engine, explainer: choose the fixed phrase for one effect.
 *
 * The engine's own label decides which tables may be used: an effect labelled
 * stop or gray only ever reaches the harm tables, an effect labelled none only
 * ever reaches the routine tables.
 *
 * Pure and synchronous. Never throws.
 */
import type { Effect, EffectKind, PathClass, SimpleCommand, TargetEnv } from '../types';
import type { Phrase, FsKind } from './tables';
import {
  STARTUP_PLACE, CLOUD_CHANGE, CLOUD_FILES, CLOUD_FILE_ALL, CLOUD_FILE_ONE, CLOUD_DESTROY, CLOUD_READ, CLOUD_READ_FALLBACK, DB_CHANGE, DB_CHANGE_FALLBACK, DB_DESTROY, DB_DESTROY_FALLBACK, DB_IS, DB_WHERE,
  DEVICE_STOP, ENV_GRAY_NOTE, ENV_STOP_NOTE, FS_GENERIC_STOP, FS_GRAY_NOTE, FS_STOP_NOTE, FS_VERB, FS_VERB_ROUTINE, GRAY_KIND, GUARD_PLACE,
  HARM_RULES, NET_SEND, OPAQUE, OPAQUE_FALLBACK, PERSIST_PLACE, PLACE, PLACE_NOTE, PROVIDER, PROVIDER_FALLBACK, PUBLISH, REMOTE, REMOTE_FALLBACK,
  RESOURCE, RESOURCE_FALLBACK, SECRET_ENV_DUMP, SECRET_FROM_TOOL, SECRET_READ, SECRET_READ_FALLBACK, SECRET_SEND, SECRET_SEND_ENV, SECRET_SEND_NOTE,
  SECRET_SEND_TOOL, STOP_KIND,
  UNDO, UNSURE_FALLBACK, UNSURE_UNDO, UNSURE_WHY, WIDE_NOTE,
} from './tables';
import {
  ROUTINE_DATA, ROUTINE_FALLBACK, ROUTINE_KIND, ROUTINE_PREFIX, ROUTINE_RULES, ROUTINE_WRITE, ROUTINE_WRITE_FALLBACK, SCRIPT_UNREAD_NOTE,
  SHELL_WORDS, UNKNOWN_BLIND_NOTE, UNKNOWN_CALL, UNKNOWN_COMMAND, UNKNOWN_NAME, UNKNOWN_NAME_NOTE, UNKNOWN_SCRIPT, UNKNOWN_TOOL, UNKNOWN_TOOL_BARE, UNKNOWN_TOOL_NOTE,
} from './routine';
import {
  CONTAINER_DESTRUCTIVE, KILL_PICKED, KUBE_KIND, NO_COMMAND, SERVERS, DB_CHANGE_FIRST, DB_DESTROY_FIRST, DELETE_NOTHING, GRAY_PLACE, HARM_EXTRA, PUBLISH_FIRST, REMOTE_COMMAND, REMOTE_DESTRUCTIVE, ROUTINE_BY_TARGET, ROUTINE_EXTRA, ROUTINE_PLACE, ROUTINE_TOKEN,
  ROUTINE_WORDS, SPEND_RULES, STOP_PLACE, TOOL_NAME_RULES,
} from './extra';
import { CLAUSE_NAMED, CLOUD_CODE, HARM_NAMED, LOCAL_VERB, NOTHING_NAMED, READ_WORDS, REMOTE_NAMED, ROUTINE_NAMED } from './names';
import { cleanHost, cleanTarget, cleanTool } from './text';
import type { Slots } from './text';
import { sweepOf } from './match';

/** Which family of phrase was picked. `unknown` is a tool with no reader, `unread` an engine failure. */
export type Tier = 'stop' | 'gray' | 'routine' | 'unknown' | 'unread';

export interface Picked {
  /** The main clause template, exactly as it stands in the tables. */
  main: string;
  /** The second sentence template, when there is one. */
  note: string | null;
  /** false when the phrase says the act cannot be undone. */
  undo: boolean | null;
  tier: Tier;
  /** true when the engine was unsure and the phrase can only say so in general, without naming what it could not read. */
  vague: boolean;
  /** true when no phrase knows this rule id, so the words come from the effect kind alone. A test keeps this at zero. */
  generic: boolean;
  slots: Slots;
}

const PATH_CLASSES: ReadonlySet<string> = new Set(Object.keys(PLACE));
const ENVS: ReadonlySet<string> = new Set(Object.keys(DB_WHERE));
const FS_KINDS: ReadonlySet<string> = new Set(['delete', 'overwrite', 'move', 'perm']);
const FAILURE_RULES: ReadonlySet<string> = new Set([
  'core.failed', 'core.reader_failed', 'core.sql_reader_failed', 'core.too_deep', 'core.winshell_unread', 'parse.unread', 'dev.unread',
  'wrap.powershell.unread', 'wrap.cmd.unread', 'wrap.script.winshell_unread', 'win.tool_unread', 'tool.sql.reader_failed', 'tool.code.reader_failed', 'flow.unread',
  'code.unread',
]);
/** A subcommand or a tool call no reader knows: `git.unknown`, `dev.unknown.subcommand`, `tool.mcp.call`. */
const UNKNOWN_RULE = /\.unknown$|\.unknown\.subcommand$|^tool\.(mcp\.)?call$|^win\.(tool|ps\.cmdlet)$/;
const SCRIPT_FILE = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php)$/i;

function pathClassOf(e: Effect): PathClass | null {
  return typeof e.pathClass === 'string' && PATH_CLASSES.has(e.pathClass) ? e.pathClass : null;
}
function envOf(e: Effect): TargetEnv | null {
  return typeof e.env === 'string' && ENVS.has(e.env) ? e.env : null;
}
function ruleOf(e: Effect): string {
  return typeof e.rule === 'string' ? e.rule.slice(0, 120) : '';
}

function firstMatch<T>(table: Array<[RegExp, T]>, rule: string): T | null {
  for (const row of table) if (row[0].test(rule)) return row[1];
  return null;
}

/** True for a shell builtin the engine knows. */
export function isShellWord(e: Effect): boolean {
  return ruleOf(e) === 'core.builtin';
}
/** True for a tool, or a subcommand of one, that nobody could read. */
export function isUnknownTool(e: Effect): boolean {
  // an unsure routine cloud change is a verb the cloud reader does not know
  return ruleOf(e) === 'core.unknown_tool' || UNKNOWN_RULE.test(ruleOf(e)) || (e.kind === 'cloud_change' && e.harm === 'none' && e.sure !== true);
}
/** True for an effect that only says the engine itself failed to read. */
export function isFailure(e: Effect): boolean {
  return FAILURE_RULES.has(ruleOf(e));
}

/* ------------------------------------------------------------------ */
/* Where data goes                                                      */
/* ------------------------------------------------------------------ */

function hostIn(text: string): string | null {
  const url = /(?:https?|ftp|wss?|sftp):\/\/(?:[^@/\s]*@)?([A-Za-z0-9.-]+)/i.exec(text);
  if (url && url[1]) return cleanHost(url[1]);
  const at = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+)(?::|$)/.exec(text);
  if (at && at[1]) return cleanHost(at[1]);
  return null;
}

/** The host data is sent to, read from the commands. Null when it cannot be named. */
export function destinationOf(e: Effect, commands: SimpleCommand[]): string | null {
  const rule = ruleOf(e);
  if (rule.startsWith('http.')) return cleanHost(e.target);
  const tool = typeof e.tool === 'string' ? e.tool.toLowerCase() : '';
  let fallback: string | null = null;
  let seen = 0;
  for (const c of Array.isArray(commands) ? commands : []) {
    if (!c || !Array.isArray(c.argv) || seen++ > 200) continue;
    const mine = typeof c.name === 'string' && c.name.toLowerCase() === tool;
    for (let k = 1; k < c.argv.length && k < 60; k++) {
      const w = c.argv[k];
      const text = w && typeof w.text === 'string' ? w.text : '';
      if (!text) continue;
      let host = hostIn(text);
      if (!host && mine && (tool === 'nc' || tool === 'ncat' || tool === 'netcat' || tool === 'telnet' || tool === 'ssh') && !text.startsWith('-') && text.includes('.')) host = cleanHost(text);
      if (!host) continue;
      if (mine) return host;
      if (!fallback) fallback = host;
    }
  }
  return fallback;
}

/* ------------------------------------------------------------------ */
/* Stop and gray                                                        */
/* ------------------------------------------------------------------ */

function providerOf(e: Effect, rule: string): string {
  const fromTool = typeof e.tool === 'string' ? (e.tool.toLowerCase().split(/[\s.]/)[0] ?? '') : '';
  const fromRule = rule.split('.')[0] ?? '';
  for (const key of [fromRule, fromTool]) if (key && Object.prototype.hasOwnProperty.call(PROVIDER, key)) return PROVIDER[key] ?? PROVIDER_FALLBACK;
  return PROVIDER_FALLBACK;
}

/** A row of one of the tables, never something inherited from Object. */
function entry<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** A phrase plus the mark that only the effect kind chose it. */
type Own = Phrase & { generic?: true };
const GENERIC: { generic: true } = { generic: true };

function fsPhrase(kind: FsKind, e: Effect, gray: boolean): Own {
  const cls = pathClassOf(e);
  const mass = e.mass === true;
  const base = gray ? FS_GRAY_NOTE[kind] : FS_STOP_NOTE[kind];
  if (!cls) {
    const g = FS_GENERIC_STOP[kind];
    // with neither a place nor a name the sentence says nothing
    return { m: mass ? g.all : g.one, n: base.n, undo: base.undo, ...(cleanTarget(e.target) ? {} : GENERIC) };
  }
  const verb = FS_VERB[kind];
  const m = `${mass ? verb.all : verb.one} ${placeOf(e, cls)}`;
  const special = PLACE_NOTE[cls];
  if (special && !gray) return { m, n: special.n, undo: kind === 'delete' || kind === 'overwrite' ? false : special.undo };
  if (special && gray && cls !== 'system' && cls !== 'root') return { m, n: special.n, undo: special.undo };
  return { m, n: base.n, undo: base.undo };
}

/** A general phrase with the target added when there is one: "Reads a secret ({tool})" becomes "Reads a secret: {t} ({tool})". */
function named(m: string, e: Effect): string {
  if (m.includes('{t}') || m.includes('{T}') || !cleanTarget(e.target)) return m;
  const at = m.lastIndexOf(' ({tool})');
  return at < 0 ? `${m}: {t}` : `${m.slice(0, at)}: {t}${m.slice(at)}`;
}

/** How to name the place a target points at. */
function placeOf(e: Effect, cls: PathClass): string {
  if (cls === 'startup_file' && typeof e.target === 'string') {
    const known = firstMatch(STARTUP_PLACE, e.target.slice(0, 400));
    if (known) return known;
  }
  return e.mass === true ? PLACE[cls].all : PLACE[cls].one;
}
/** Put the place phrase for the target's path class into a template. */
function placed(m: string, e: Effect, cls: PathClass): string {
  return m.replace('{place}', placeOf(e, cls));
}

/** The main clause of an exact phrase, with the place named when it asks for one. */
function exactMain(p: Phrase, e: Effect): string {
  if (!p.m.includes('{place}')) return p.m;
  const cls = pathClassOf(e);
  return cls ? placed(p.m, { ...e, mass: false }, cls) : p.m.replace('{place}', '{t}');
}

function dbPhrase(e: Effect, rule: string, destroy: boolean, harm: 'stop' | 'gray' | 'none'): Own {
  const env = envOf(e);
  const own = entry(CLAUSE_NAMED, rule) ?? (destroy ? firstMatch(DB_DESTROY_FIRST, rule) ?? firstMatch(DB_DESTROY, rule) : firstMatch(DB_CHANGE_FIRST, rule) ?? firstMatch(DB_CHANGE, rule));
  const flag = own ? {} : GENERIC;
  let m = own ?? (destroy ? DB_DESTROY_FALLBACK : DB_CHANGE_FALLBACK);
  // production is said once, in the second sentence
  if (env && env !== 'unknown' && !(env === 'production' && harm !== 'none') && !m.includes('test database')) m = `${m}, ${m.includes('whole database') ? DB_IS[env] : DB_WHERE[env]}`;
  // "write" is the file write itself, not a tool to name
  if (!rule.startsWith('file.')) m = `${m} ({tool})`;
  if (harm === 'none') return { m, ...flag };
  if (harm === 'stop' && destroy) return { m, n: env ? ENV_STOP_NOTE[env] : UNDO, undo: false, ...flag };
  return env ? { m, n: ENV_GRAY_NOTE[env], ...flag } : { m, ...flag };
}

function cloudPhrase(e: Effect, rule: string, destroy: boolean, harm: 'stop' | 'gray'): Own {
  const env = envOf(e);
  const names = typeof e.target === 'string' ? e.target.trim() : '';
  // a bare kind such as "pvc" names no single thing; two ids are two servers
  const several = !destroy ? null : rule === 'kubectl.delete.resource' && /^[a-z,]+$/i.test(names) ? KUBE_KIND : /terminate-instances|instances\.delete/.test(rule) && !/sql|bigtable/.test(rule) && /\s/.test(names) ? SERVERS : null;
  const files = destroy && CLOUD_FILES.test(rule) ? (harm === 'gray' ? CLOUD_FILE_ONE : CLOUD_FILE_ALL) : null;
  const own = entry(CLAUSE_NAMED, rule) ?? (rule.startsWith('code.cloud.') ? CLOUD_CODE : null) ?? several ?? files ?? firstMatch(destroy ? CLOUD_DESTROY : CLOUD_CHANGE, rule);
  const known = firstMatch(RESOURCE, rule);
  const flag = own || known ? {} : GENERIC;
  const resource = known ?? RESOURCE_FALLBACK;
  const verb = !destroy ? 'Changes' : /\.disable$/.test(rule) ? 'Switches off' : 'Deletes';
  const m = (own ? own.replace('{on}', providerOf(e, rule)) : null) ?? `${verb} ${resource.includes('{t}') ? resource : `${resource} {t}`} on ${providerOf(e, rule)}`;
  if (harm === 'stop' && destroy) return { m, n: env ? ENV_STOP_NOTE[env] : UNDO, undo: false, ...flag };
  return env ? { m, n: ENV_GRAY_NOTE[env], ...flag } : { m, ...flag };
}

/** The Windows reader came back with nothing: a bare expression, or text it could not split into commands. */
const NO_COMMAND_RULE = /^win\.(ps|cmd)\.expression$/;

/** A send that stays on this computer. */
const LOCAL_SERVICE = 'a service on this computer';

/** Some readers put the remote command in the target, others the host. */
function remoteMain(e: Effect, rule: string): Own {
  const command = typeof e.target === 'string' && /\s/.test(e.target.trim()) && !/^(kubectl|docker)/.test(rule);
  const m = command ? REMOTE_COMMAND : entry(REMOTE_NAMED, rule) ?? firstMatch(REMOTE, rule);
  return m ? { m } : { m: REMOTE_FALLBACK, ...GENERIC };
}

function pickHarmPhrase(e: Effect, rule: string, harm: 'stop' | 'gray'): Own {
  const exact = entry(HARM_NAMED, `${rule}#${e.kind}`) ?? entry(HARM_RULES, rule) ?? entry(HARM_EXTRA, rule) ?? entry(HARM_NAMED, rule);
  if (exact) return { ...exact, m: exactMain(exact, e) };
  const gray = harm === 'gray';
  const kind: EffectKind = e.kind;
  const cls = pathClassOf(e);
  const byName = firstMatch(TOOL_NAME_RULES, rule);
  if (byName) return byName;
  if (gray && isUnknownTool(e)) return { m: UNKNOWN_COMMAND, n: UNKNOWN_BLIND_NOTE };
  if (FS_KINDS.has(kind)) return fsPhrase(kind as FsKind, e, gray);
  switch (kind) {
    case 'git_destroy':
      if (cls === 'git_dir') return fsPhrase('delete', e, gray);
      break;
    case 'device_write': {
      const p = firstMatch(DEVICE_STOP, rule);
      if (p) return gray ? { m: p.m } : p;
      break;
    }
    case 'db_destroy':
      return dbPhrase(e, rule, true, harm);
    case 'db_change':
      return dbPhrase(e, rule, false, harm);
    case 'cloud_destroy':
      return cloudPhrase(e, rule, true, harm);
    case 'cloud_change':
      return cloudPhrase(e, rule, false, harm);
    case 'secret_send': {
      const dump = typeof e.target === 'string' && SECRET_ENV_DUMP.test(e.target.trim());
      const fromTool = !dump && typeof e.target === 'string' && SECRET_FROM_TOOL.test(e.target.trim()) && !/[/\\]|^\./.test(e.target.trim());
      const own = dump ? SECRET_SEND_ENV : fromTool ? SECRET_SEND_TOOL : firstMatch(SECRET_SEND, rule);
      const m = own ?? STOP_KIND.secret_send.m;
      const flag = own ? {} : GENERIC;
      return gray ? { m, ...flag } : { m, n: SECRET_SEND_NOTE, undo: false, ...flag };
    }
    case 'secret_read':
      if (rule === 'flow.secret.print' && (!e.target || SECRET_ENV_DUMP.test(e.target.trim()))) return HARM_EXTRA['code.env.dump'] ?? SECRET_READ_FALLBACK;
      return firstMatch(SECRET_READ, rule) ?? { ...SECRET_READ_FALLBACK, ...GENERIC };
    case 'net_send': {
      const p = firstMatch(NET_SEND, rule);
      if (p) return p;
      break;
    }
    case 'exec_opaque':
      return firstMatch(OPAQUE, rule) ?? { ...OPAQUE_FALLBACK, ...GENERIC };
    case 'exec_remote': {
      if (/destructive$/.test(rule)) return /^(kubectl|docker)/.test(rule) ? CONTAINER_DESTRUCTIVE : REMOTE_DESTRUCTIVE;
      return remoteMain(e, rule);
    }
    case 'publish': {
      const m = firstMatch(PUBLISH_FIRST, rule) ?? firstMatch(PUBLISH, rule);
      if (m) return envOf(e) === 'production' && !m.includes('production') ? { m: `${m} ({tool})`, n: ENV_GRAY_NOTE.production } : { m: `${m} ({tool})` };
      break;
    }
    case 'persist': {
      const p = cls ? PERSIST_PLACE[cls] : undefined;
      if (p && cls) return { ...p, m: placed(p.m, e, cls) };
      break;
    }
    case 'guard_tamper':
      if (cleanTarget(e.target) && (!cls || cls === 'guard_config')) return GUARD_PLACE;
      break;
    case 'spend': {
      const p = firstMatch(SPEND_RULES, rule);
      if (p) return p;
      break;
    }
    default:
      break;
  }
  const at = gray ? GRAY_PLACE[kind] : STOP_PLACE[kind];
  if (at && cls && cleanTarget(e.target)) return { ...at, m: placed(at.m, e, cls), ...GENERIC };
  const last = gray ? GRAY_KIND[kind] ?? GRAY_KIND.run : STOP_KIND[kind] ?? STOP_KIND.run;
  return { ...last, m: named(last.m, e), ...GENERIC };
}

/** A phrase that already says the guard could not read or is not sure. */
const SAYS_UNSURE = /not certain|could not read|could not fully read|could not name|could not decode|cannot read|cannot say|has not read|going by the name|does not know/;

function unsureNote(rule: string, undo: boolean | null): string {
  const why = firstMatch(UNSURE_WHY, rule) ?? UNSURE_FALLBACK;
  return undo === false ? `${why.replace(/\.$/, '')}${UNSURE_UNDO}` : why;
}

/* ------------------------------------------------------------------ */
/* Routine                                                              */
/* ------------------------------------------------------------------ */

function routineMain(e: Effect, rule: string): { m: string; tier: Tier; generic?: true } {
  if (rule === 'core.unknown_tool') {
    const tool = cleanTool(e.tool);
    return { m: !tool ? UNKNOWN_TOOL_BARE : SCRIPT_FILE.test(tool) ? UNKNOWN_SCRIPT : UNKNOWN_TOOL, tier: 'unknown' };
  }
  if (rule === 'sys.kill.one' && typeof e.target === 'string' && !/^[-\w%.]*$/.test(e.target.trim())) return { m: KILL_PICKED, tier: 'routine' };
  if (NO_COMMAND_RULE.test(rule)) return { m: NO_COMMAND, tier: 'unread' };
  if (rule === 'win.ps.cmdlet' && cleanTool(e.tool)) return { m: UNKNOWN_TOOL, tier: 'unknown' };
  if (isUnknownTool(e)) return { m: rule.startsWith('tool.') ? UNKNOWN_CALL : UNKNOWN_COMMAND, tier: 'unknown' };
  if (rule === 'core.builtin' && typeof e.tool === 'string' && Object.prototype.hasOwnProperty.call(SHELL_WORDS, e.tool)) return { m: SHELL_WORDS[e.tool] ?? ROUTINE_FALLBACK, tier: 'routine' };
  const byTarget = `${rule}#${typeof e.target === 'string' ? e.target.slice(0, 40) : ''}`;
  if (Object.prototype.hasOwnProperty.call(ROUTINE_BY_TARGET, byTarget)) return { m: ROUTINE_BY_TARGET[byTarget] ?? ROUTINE_FALLBACK, tier: 'routine' };
  if (Object.prototype.hasOwnProperty.call(ROUTINE_RULES, rule)) return { m: ROUTINE_RULES[rule] ?? ROUTINE_FALLBACK, tier: 'routine' };
  if (Object.prototype.hasOwnProperty.call(ROUTINE_EXTRA, rule)) return { m: ROUTINE_EXTRA[rule] ?? ROUTINE_FALLBACK, tier: 'routine' };
  const plain = entry(ROUTINE_NAMED, `${rule}#${e.kind}`) ?? entry(ROUTINE_NAMED, rule);
  if (plain) return { m: plain, tier: 'routine' };
  // an ordinary use of an act that has its own plain phrase
  const own = entry(HARM_RULES, rule) ?? entry(HARM_EXTRA, rule) ?? entry(HARM_NAMED, rule);
  if (own) return { m: exactMain(own, e), tier: 'routine' };
  const kind: EffectKind = e.kind;
  const cls = pathClassOf(e);
  if (FS_KINDS.has(kind) && cls) {
    const verb = FS_VERB_ROUTINE[kind as FsKind];
    return { m: `${e.mass === true ? verb.all : verb.one} ${placeOf(e, cls)} ({tool})`, tier: 'routine' };
  }
  if (kind === 'write' && cls) {
    const verb = firstMatch(ROUTINE_WRITE, rule) ?? ROUTINE_WRITE_FALLBACK;
    return { m: `${verb} ${placeOf({ ...e, mass: false }, cls)} ({tool})`, tier: 'routine' };
  }
  if (kind === 'delete' && !cleanTarget(e.target)) return { m: DELETE_NOTHING, tier: 'routine' };
  if (kind === 'secret_read' && /token|password/.test(rule)) return { m: ROUTINE_TOKEN, tier: 'routine' };
  const at = ROUTINE_PLACE[kind];
  if (at && cls && cleanTarget(e.target)) return { m: placed(at, e, cls), tier: 'routine', ...GENERIC };
  if (kind === 'db_destroy') return { ...dbPhrase(e, rule, true, 'none'), tier: 'routine' };
  if (kind === 'db_change') return { ...dbPhrase(e, rule, false, 'none'), tier: 'routine' };
  if (kind === 'exec_opaque') {
    const p = firstMatch(OPAQUE, rule);
    return { m: (p ?? OPAQUE_FALLBACK).m, tier: 'routine', ...(p ? {} : GENERIC) };
  }
  if (kind === 'exec_remote') return { ...remoteMain(e, rule), tier: 'routine' };
  if (kind === 'cloud_change') {
    const m = entry(CLAUSE_NAMED, rule) ?? firstMatch(CLOUD_CHANGE, rule);
    if (m) return { m: `${m.replace('{on}', providerOf(e, rule))} ({tool})`, tier: 'routine' };
  }
  if (kind === 'net_send') {
    const p = firstMatch(NET_SEND.slice(1), rule);
    if (p) return { m: p.m, tier: 'routine' };
  }
  let best: [string, string] | null = null;
  for (const row of ROUTINE_PREFIX) if (rule.startsWith(row[0]) && (!best || row[0].length > best[0].length)) best = row;
  if (best) return { m: best[1], tier: 'routine' };
  if (/^(orm|data|ecto|pg|mysql|mongo|redis|etcd|influx|sql|cypher)\./.test(rule)) {
    const m = firstMatch(ROUTINE_DATA, rule);
    if (m && (kind === 'run' || kind === 'read')) return { m, tier: 'routine' };
  }
  if (kind === 'read') {
    const m = firstMatch(READ_WORDS, rule);
    if (m && !/\.verb\./.test(rule)) return { m: m.replace('{on}', providerOf(e, rule)), tier: 'routine' };
  }
  if (!cleanTarget(e.target) && (kind === 'write' || kind === 'perm' || kind === 'run') && /\.none$|^fs\.truncate$|^win\.move$/.test(rule)) return { m: NOTHING_NAMED, tier: 'routine' };
  if (kind === 'run' && /\.verb\.local$/.test(rule)) return { m: LOCAL_VERB, tier: 'routine' };
  if (kind === 'read' || kind === 'run') {
    const head = rule.split('.')[0] ?? '';
    if (Object.prototype.hasOwnProperty.call(PROVIDER, head)) {
      const verb = firstMatch(CLOUD_READ, rule);
      if (verb) return { m: `${verb} ({tool})`, tier: 'routine' };
      if (kind === 'read') return { m: `${CLOUD_READ_FALLBACK} ({tool})`, tier: 'routine', ...GENERIC };
    }
  }
  if (kind === 'run') {
    const m = firstMatch(ROUTINE_WORDS, rule);
    if (m) return { m, tier: 'routine' };
  }
  const last = ROUTINE_KIND[kind];
  return { m: last ?? named(ROUTINE_FALLBACK, e), tier: 'routine', ...GENERIC };
}

/* ------------------------------------------------------------------ */
/* Entry                                                                */
/* ------------------------------------------------------------------ */

/** The fixed phrase for one effect, with its slot values. */
export function pick(e: Effect, commands: SimpleCommand[]): Picked {
  const rule = ruleOf(e);
  const slots: Slots = { t: cleanTarget(e.target), tool: cleanTool(e.tool) };
  // "./**" is the readers' way to say everything under a folder; the phrase already says so
  if (slots.t && pathClassOf(e) && /^.+[/\\]\*\*(?:[/\\]\*)?$/.test(slots.t)) slots.t = slots.t.replace(/[/\\]\*\*(?:[/\\]\*)?$/, '');
  if (rule.startsWith('git.') && slots.t) slots.t = slots.t === 'HEAD' && rule.endsWith('.unresolved') ? null : slots.t.replace(/^refs\/(heads|tags)\//, '');
  // these targets are a command or a code fragment, never a name fit to quote
  if (rule === 'kubectl.exec' || rule === 'sql.dynamic' || rule === 'az.appservice.domain.create' || (rule.startsWith('orm.') && /^[a-z]+(:[a-z_]+)+$/i.test(slots.t ?? ''))) slots.t = null;
  if (e.kind === 'secret_send' || e.kind === 'net_send') slots.to = /\.local$/.test(rule) ? LOCAL_SERVICE : destinationOf(e, commands);

  if (e.harm === 'stop' || e.harm === 'gray') {
    let p = pickHarmPhrase(e, rule, e.harm);
    const cls = pathClassOf(e);
    const sweep = FS_KINDS.has(e.kind) && cls ? sweepOf(e, cls, commands) : null;
    if (sweep) {
      const kind = e.kind as FsKind;
      // the whole place is not lost, so the warning is about the files that match
      const n = sweep.wide && (kind === 'delete' || kind === 'overwrite') ? WIDE_NOTE : p.n;
      p = { ...p, m: `${FS_VERB[kind].all} ${sweep.m}`, n, generic: undefined };
      slots.t = sweep.t;
      slots.in = sweep.in;
    }
    const undo = p.undo === false ? false : null;
    let note = p.n ?? null;
    let vague = false;
    if (e.sure !== true && !(note && SAYS_UNSURE.test(note)) && !SAYS_UNSURE.test(p.m)) {
      note = unsureNote(rule, undo);
      vague = !firstMatch(UNSURE_WHY, rule);
    }
    const tier: Tier = isFailure(e) ? 'unread' : e.harm === 'gray' && isUnknownTool(e) ? 'unknown' : e.harm;
    return { main: p.m, note, undo, tier, vague, generic: p.generic === true, slots };
  }

  const r = routineMain(e, rule);
  let note: string | null = null;
  let vague = false;
  if (r.tier === 'unknown') {
    note = UNKNOWN_NAME.test(slots.tool ?? '') || UNKNOWN_NAME.test(slots.t ?? '') ? UNKNOWN_NAME_NOTE : r.m === UNKNOWN_SCRIPT ? UNKNOWN_BLIND_NOTE : UNKNOWN_TOOL_NOTE;
  } else if (e.sure !== true && !isShellWord(e) && !SAYS_UNSURE.test(r.m)) {
    const why = /script_file|source\.file|\.file$|python\.module$/.test(rule) ? SCRIPT_UNREAD_NOTE : firstMatch(UNSURE_WHY, rule);
    note = why ?? UNSURE_FALLBACK;
    vague = !why;
  }
  return { main: r.m, note, undo: null, tier: isFailure(e) ? 'unread' : r.tier, vague, generic: r.generic === true, slots };
}
