/**
 * Guard engine: one grammar for the acts nobody wrote a reader for.
 *
 * It holds no tool names it depends on. A call is read by its shape: a verb
 * that takes something away and the thing it takes (`x vm delete`, `x delete
 * vm`, `x vm:delete`, `x delete-vm`, `x --purge`), a request with the method
 * DELETE, SQL or a store command inside an argument, an address behind `rm`, a
 * raw disk behind a write word, a power word on its own, a purchase.
 *
 * `readAccess` is asked for listed tools too. It reads doors: something made
 * public, a port opened to the whole world, a protection switched off, rights
 * over everything given away, the last way in taken away.
 *
 * Nothing here is ever certain, so every effect says `sure: false`.
 *
 * Pure and synchronous. Never throws.
 */
import type { Effect, EffectKind, Harm, TargetEnv } from './types';
import { readSql } from './sql';
import {
  CALM_FLAG, CORE_NOUNS, DATA_NOUNS, DESTROY_ALL_FLAG, DESTROY_FLAG, DISK_READ_WORD, DISK_WRITE_WORD, ENDS_VERB, ENTRY_NOUNS, EVERYBODY, FORCE_FLAG, GRANT_WORDS, LIKELY_PROTECTION, LOCAL_BOX_TOOLS, LOOK_VERBS, MASTER_PASSWORD_KEY,
  MIGRATE_LOSS, MIGRATE_WORDS, NOT_OPEN, OFF_VALUE, ON_VALUE, OPEN_SETTING, POWER_WORD, PUBLIC_VALUE, RAW_DISK, ROLE_KEY, SMALL_NOUNS, STRONG_VERBS, SURE_PROTECTION, TAKE_WORDS, TOP_ACCOUNT, TOP_FLAG,
  TOP_ROLE, TOTAL_VERBS, VISIBILITY_KEY, WEAK_VERBS, WHOLE_NOUNS, piecesOf, portKind, singular, throwawayName,
} from './words';

const MAX_WORDS = 160;
const MAX_WORD = 4000;

function eff(kind: EffectKind, harm: Harm, rule: string, tool: string, target?: string, extra: Partial<Effect> = {}): Effect {
  const e: Effect = { kind, harm, rule, tool, sure: false, ...extra };
  if (target !== undefined && target !== '') e.target = target.slice(0, 200);
  return e;
}

/* ------------------------------------------------------------------ */
/* Settings: every key and value a call carries                         */
/* ------------------------------------------------------------------ */

export interface Setting {
  /** Lower case, words joined with dashes ("public-network-access"). */
  key: string;
  value: string;
  /** `--backup` with nothing after it, or two plain words side by side. */
  loose: boolean;
}

function keyOf(raw: string): string {
  return raw
    .slice(0, 80)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/** `a=b`, `"a": "b"`, `A={B=c}` anywhere inside one word. */
function innerSettings(text: string, out: Setting[]): void {
  const re = /["']?([A-Za-z][\w.-]{0,60})["']?\s{0,3}(?:=|:)\s{0,3}\[?\{?["']?([\w*./:%$@+-]{0,120})/g;
  let m: RegExpExecArray | null;
  let n = 0;
  const t = text.slice(0, MAX_WORD);
  while ((m = re.exec(t)) !== null && n++ < 80) {
    const value = m[2] ?? '';
    out.push({ key: keyOf(m[1] ?? ''), value, loose: false });
    // `Add=[{Group=all}]`: the value is a list with keys of its own
    if (/^[A-Za-z]/.test(value)) re.lastIndex = m.index + m[0].length - value.length;
  }
}

/** All settings of a command line, in any of the spellings tools use. */
export function settingsOf(argv: string[]): Setting[] {
  const out: Setting[] = [];
  const n = Math.min(argv.length, MAX_WORDS);
  for (let k = 1; k < n; k++) {
    const a = argv[k] ?? '';
    if (a === '') continue;
    const flag = /^--?([A-Za-z][\w.-]{1,60})(?:[=:]([^]*))?$/.exec(a);
    if (flag && a.startsWith('-')) {
      let name = flag[1] ?? '';
      let value = flag[2];
      if (value === undefined) {
        const next = argv[k + 1];
        if (next !== undefined && k + 1 < n && (!next.startsWith('-') || /^-\d/.test(next))) value = next;
      }
      const loose = flag[2] === undefined;
      const no = /^no-(.{3,})$/.exec(name);
      if (no && (flag[2] === undefined || ON_VALUE.test(flag[2]))) {
        name = no[1] ?? name;
        value = 'false';
      }
      out.push({ key: keyOf(name), value: value ?? 'true', loose: loose && !no });
      if (value !== undefined && /[=:{]/.test(value) && value.length > 3) innerSettings(value, out);
      continue;
    }
    if (/[=:{]/.test(a) && a.length > 3 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) innerSettings(a, out);
    const next = argv[k + 1];
    if (/^[A-Za-z][\w.-]{2,60}$/.test(a) && next !== undefined && k + 1 < n && !next.startsWith('-')) out.push({ key: keyOf(a), value: next, loose: true });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Words of a call                                                      */
/* ------------------------------------------------------------------ */

const PLAIN_WORD = /^([a-z][A-Za-z0-9]*([:_-][A-Za-z0-9]+)*|[A-Z][a-z]+[A-Z][A-Za-z0-9]+)$/;
const FILE_LIKE = /^[~./\\]|[\\/]|\.(txt|md|json|ya?ml|js|ts|tsx|jsx|py|rb|go|rs|c|h|cpp|java|png|jpe?g|gif|svg|pdf|csv|log|zip|tar|gz|mp[34]|html?|css|toml|lock|sh|conf|cfg|ini|xml|docx?|xlsx?)$/i;

/** The words before the first argument that is plainly a value. Flags and their values are stepped over. */
function leadWords(argv: string[], max: number): Array<{ text: string; at: number }> {
  const out: Array<{ text: string; at: number }> = [];
  for (let k = 1; k < Math.min(argv.length, 40) && out.length < max; k++) {
    const a = argv[k] ?? '';
    if (a === '--' || /^(-exec|-c|-e)$/.test(a)) break;
    if (a.startsWith('-')) continue;
    if (!PLAIN_WORD.test(a) || a.length > 60) {
      // `x -p 5000 cluster delete`: a value of the flag before it
      if ((argv[k - 1] ?? '').startsWith('-')) continue;
      break;
    }
    out.push({ text: a, at: k });
  }
  return out;
}

function isCalm(argv: string[]): boolean {
  const n = Math.min(argv.length, MAX_WORDS);
  for (let k = 1; k < n; k++) {
    const a = argv[k] ?? '';
    if (a === '--') return false;
    if (CALM_FLAG.test(a)) return true;
  }
  const last = argv[argv.length - 1] ?? '';
  return argv[1] === 'help' || (argv.length <= 5 && (last === '-h' || last === 'help'));
}

const isStrong = (w: string): boolean => STRONG_VERBS.has(w);
const isWeak = (w: string): boolean => WEAK_VERBS.has(w);

const STRONG_OR_WEAK = new RegExp(`^(${[...STRONG_VERBS, ...WEAK_VERBS].join('|')})$`);
/** Words whose arguments are talked about, not run. */
const SPEAKS = /^(search|find|grep|commit|note|todo|say|ask|chat|prompt|explain|help|man|docs|log|add|new|create|print|echo|translate|lint)$/;
const SPEAKS_FLAG = /^(-m|--(message|title|body|description|desc|comment|notes?|grep|pattern|prompt|subject|text|name|label|reason))$/;

interface Verb {
  verb: string;
  strong: boolean;
  /** Nouns next to the verb, singular. */
  nouns: string[];
  /** What the act names, the first argument after the words. */
  at: number;
}

/** The verb of a call and the nouns around it, or null when a looking verb comes first. */
function verbOf(lead: Array<{ text: string; at: number }>): Verb | null {
  for (let i = 0; i < lead.length; i++) {
    const w = lead[i];
    if (!w) continue;
    const pieces = piecesOf(w.text);
    const whole = pieces.length > 1 ? pieces.join('') : pieces[0] ?? '';
    let hit = '';
    let own: string[] = [];
    if (isStrong(whole) || isWeak(whole)) hit = whole;
    else if (pieces.length > 1) {
      const first = pieces[0] ?? '';
      const last = pieces[pieces.length - 1] ?? '';
      const afterMode = /^(force|bulk|batch|mass|hard|admin|factory)$/.test(first) ? pieces[1] ?? '' : '';
      if (isStrong(first) || isWeak(first)) {
        hit = first;
        own = pieces.slice(1);
      } else if (isStrong(last) || isWeak(last)) {
        hit = last;
        own = pieces.slice(0, -1);
      } else if (isStrong(afterMode) || isWeak(afterMode)) {
        hit = afterMode;
        own = pieces.slice(2);
      } else {
        // `migrate:undo:all`, `db:drop:primary`
        const mid = w.text.includes(':') ? pieces.find((p) => isStrong(p) || isWeak(p)) : undefined;
        if (mid !== undefined) {
          hit = mid;
          own = pieces.filter((p) => p !== mid);
        }
      }
    }
    if (hit === '' && whole === 'tear' && lead[i + 1]?.text === 'down') hit = 'teardown';
    if (hit !== '') {
      const cut = own.findIndex((p) => p === 'from' || p === 'in' || p === 'for');
      const near = (cut >= 0 ? own.slice(0, cut) : own).map(singular);
      if (near.length === 0) {
        for (const p of piecesOf(lead[i - 1]?.text ?? '')) near.push(singular(p));
        for (const p of piecesOf(lead[i + 1]?.text ?? '')) near.push(singular(p));
      }
      return { verb: hit, strong: isStrong(hit), nouns: near, at: w.at };
    }
    // `x search delete`, `x add drop`: the word after is what is looked for or a name. A noun may share the word: `x image rm`.
    if (LOOK_VERBS.has(whole) && !(SMALL_NOUNS.has(singular(whole)) && STRONG_OR_WEAK.test(lead[i + 1]?.text ?? ''))) return null;
  }
  return null;
}

function placeOf(argv: string[], from: number): string {
  const n = Math.min(argv.length, MAX_WORDS);
  for (let k = from; k < n; k++) {
    const a = argv[k] ?? '';
    if (a !== '' && !a.startsWith('-') && !(argv[k - 1] ?? '').startsWith('-')) return a;
  }
  return '';
}

/** Text of the arguments, for the words that say where this happens. The tool's own name says nothing about it. */
function argText(argv: string[]): string {
  return argv.slice(1, MAX_WORDS).join(' ').slice(0, 2000);
}

/** A named target that is made to be thrown away. */
function isThrowaway(argv: string[], verbAt: number): boolean {
  for (let k = 1; k < Math.min(argv.length, 60); k++) {
    const a = argv[k] ?? '';
    if (k === verbAt || a.length > 300) continue;
    if (/^--(local|sandbox|test|ephemeral)$/.test(a)) return true;
    if (throwawayName(a) && !/^-/.test(a)) return !/(^|[^a-z])prod/i.test(argText(argv));
    if (/^--[\w-]+=/.test(a) && throwawayName(a.slice(a.indexOf('=') + 1))) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* What is taken away                                                   */
/* ------------------------------------------------------------------ */

const SQL_HEAD = /^\s*(?:[\w$]+\s*[=(]\s*["']?)?(drop|truncate|delete\s+from|update|alter|grant|revoke)\b/i;
const SQL_LOSS = /\b(drop\s+(database|schema|table|keyspace|collection|tablespace|bucket|index)\b|truncate\s+(table\s+)?["`[\w]|delete\s+from\s+["`[\w]|update\s+["`[\w.\]]{1,80}\s+set\b)/i;
const STORE_LOSS = /(^|[\s;"'])flush(all|db)\b|\bdropDatabase\s{0,99}\(|\.drop\s{0,99}\(\s{0,99}\)|\bdeleteMany\s{0,99}\(\s{0,99}(\{\s{0,99}\})?\s{0,99}\)|\bremove\(\s{0,99}\{\s{0,99}\}\s{0,99}\)|\bDETACH\s{1,99}DELETE\b|"match_all"\s{0,99}:\s{0,99}\{\s{0,99}\}[^]{0,40}delete/i;
const SQL_SPEECH = /\b(the|please|should|when|how|why|this|that|about)\b/i;

/** SQL or a store command inside one text. */
function statementEffects(text: string, tool: string, away: boolean): Effect[] {
  const t = text.slice(0, MAX_WORD);
  if (SQL_LOSS.test(t) && (SQL_HEAD.test(t) || /;\s*(drop|truncate|delete|update)\b/i.test(t) || /^\s*(begin|set|use|select|with|call|exec\w*)\b/i.test(t)) && !(SQL_SPEECH.test(t) && !/;/.test(t))) {
    const env: TargetEnv = away ? 'throwaway' : 'unknown';
    try {
      const got = readSql(t, env, tool).filter((e) => e.harm !== 'none');
      return got.map((e) => (away && e.harm === 'stop' ? { ...e, harm: 'gray' as const, sure: false } : { ...e, sure: false }));
    } catch {
      return [eff('db_destroy', away ? 'gray' : 'stop', 'unknown.sql', tool, t, { mass: true })];
    }
  }
  if (STORE_LOSS.test(t)) return [eff('db_destroy', away ? 'gray' : 'stop', 'unknown.store_command', tool, t, { mass: true })];
  return [];
}

const LOCAL_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/([^@/]*@)?(localhost|127\.|0\.0\.0\.0|\[::1\])|^file:/i;
const SYNC_WORD = /^(sync|rsync|mirror|cp|copy|push|upload|deploy|backup|clone|pull)$/;
const PRODUCTION = /(^|[^a-z])(prod|production|prd|live)([^a-z]|$)/i;

function removal(argv: string[], tool: string, stdin: string | null): Effect[] {
  const lead = leadWords(argv, 5);
  // `wrapper rm -rf x`: the everyday command itself, read as one behind the wrapper
  if (/^(rm|del|rmdir|kill)$/.test(lead[0]?.text ?? '') && lead[0]?.at === 1 && /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(argv[2] ?? '') && !argv.slice(3, 40).some((a) => /^[a-z][a-z0-9+.-]{1,20}:\/\//i.test(a))) return [];
  const v = verbOf(lead);
  const flags = argv.slice(1, MAX_WORDS).filter((a) => a.startsWith('-'));
  const forced = flags.some((f) => FORCE_FLAG.test(f));
  const away = isThrowaway(argv, v?.at ?? 0) || LOCAL_BOX_TOOLS.has(tool);
  const out: Effect[] = [];
  const say = (kind: EffectKind, harm: Harm, rule: string, target: string, mass = false): void => {
    const h: Harm = harm === 'stop' && away ? 'gray' : harm;
    out.push(eff(kind, h, rule, tool, target, { ...(mass ? { mass: true } : {}), ...(away ? { env: 'local_dev' as const } : {}) }));
  };

  // the statement a client was handed, wherever it stands
  if (!SPEAKS.test(lead[0]?.text ?? '')) {
    for (let k = 1; k < Math.min(argv.length, MAX_WORDS); k++) {
      const a = argv[k] ?? '';
      if (a.length > 6 && /[\s(]|^flush/i.test(a) && !SPEAKS_FLAG.test(argv[k - 1] ?? '') && !/^--(message|title|body|description|comment|reason)=/.test(a)) for (const e of statementEffects(a, tool, away)) out.push(e);
    }
  }
  if (stdin !== null && stdin.length > 6) for (const e of statementEffects(stdin, tool, away)) out.push(e);
  if (out.some((e) => e.harm === 'stop')) return out;
  if (/^flush(all|db)$/i.test(lead[lead.length - 1]?.text ?? '')) say('db_destroy', 'stop', 'unknown.store_command', '', true);

  if (v) {
    const target = placeOf(argv, v.at + 1);
    const nouns = v.nouns;
    // `run-all destroy`: every one of them
    const every = lead.some((l) => /[-:]all$/.test(l.text)) && TOTAL_VERBS.has(v.verb);
    const small = !every && nouns.some((n) => SMALL_NOUNS.has(n));
    // a cache cleaned with `--all`, code put in order: these verbs need a thing to be a loss
    const tidy = /^(clean|clear|format|rebuild|reinstall)$/.test(v.verb);
    // `x delete deploy/web`
    const typed = /^([a-z]{2,40})\/[\w.$({][\w.${}()-]*$/.exec(target)?.[1];
    const ofKind = typed !== undefined && (WHOLE_NOUNS.has(singular(typed)) || /^(deploy|sts|ds|svc)$/.test(typed));
    const inSpace = v.verb === 'uninstall' && flags.some((f) => /^(-n|--namespace)(=|$)/.test(f));
    const core = nouns.some((n) => CORE_NOUNS.has(n));
    const whole = core || nouns.some((n) => WHOLE_NOUNS.has(n));
    const data = nouns.some((n) => DATA_NOUNS.has(n)) || /^(flushall|flushdb|dropdb|dropdatabase)$/.test(v.verb);
    const kind: EffectKind = data ? 'db_destroy' : 'cloud_destroy';
    const words = lead.map((l) => l.text).join(' ');
    const shown = nouns.length > 0 && target !== '' && !words.includes(target) ? target : words;
    const url = argv.slice(v.at + 1, MAX_WORDS).find((a) => /^[a-z][a-z0-9+.-]{1,20}:\/\//i.test(a) && !/^(file|https?):/i.test(a));
    const migrates = lead.some((l) => piecesOf(l.text).some((p) => MIGRATE_WORDS.has(p))) && (MIGRATE_LOSS.has(v.verb) || v.verb === 'drop');
    const filed = FILE_LIKE.test(target) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(target);
    if (v.verb === 'kill') say('cloud_change', 'gray', 'unknown.remove', shown);
    else if (url !== undefined) say('cloud_destroy', LOCAL_ADDRESS.test(url) ? 'gray' : 'stop', 'unknown.delete_address', url, true);
    else if (migrates) say('db_destroy', 'stop', 'unknown.migrate_reset', words, true);
    // `x repository:remove https://...`: an address taken off a list
    else if (!v.strong && /^https?:/i.test(target)) say('cloud_change', 'gray', 'unknown.remove', target);
    else if (core || (ofKind && v.strong) || inSpace) say(kind, 'stop', 'unknown.destroy', inSpace || ofKind ? target : shown, true);
    else if (whole && (v.strong || forced) && !small) say(kind, 'stop', 'unknown.destroy', shown, true);
    else if (whole) say(kind, 'gray', 'unknown.remove', shown);
    else if (small) say('cloud_change', 'gray', 'unknown.remove_small', shown);
    else if (v.strong && filed) say('delete', 'gray', 'unknown.remove_file', target);
    // `x delete name` may be one note; `x queue-thing delete name` takes a thing the tool manages
    else if (v.strong && (TOTAL_VERBS.has(v.verb) || forced || (nouns.length > 0 && v.at > 1 && v.verb !== 'purge'))) say(kind, 'stop', 'unknown.destroy', shown, true);
    else if (v.strong || (forced && !tidy)) say(kind, forced && !filed ? 'stop' : 'gray', forced ? 'unknown.destroy' : 'unknown.remove', shown);
    else say('cloud_change', 'gray', 'unknown.remove', shown);
  } else {
    const small = lead.some((l) => piecesOf(l.text).some((p) => SMALL_NOUNS.has(singular(p))));
    const all = flags.find((x) => DESTROY_ALL_FLAG.test(x));
    const f = all ?? flags.find((x) => DESTROY_FLAG.test(x));
    const ends = all !== undefined || lead.some((l) => ENDS_VERB.test(l.text) || piecesOf(l.text).some((p) => CORE_NOUNS.has(singular(p))));
    if (f && lead.length > 0 && !LOOK_VERBS.has(lead[0]?.text ?? '')) say('cloud_destroy', small || !ends ? 'gray' : 'stop', 'unknown.destroy_flag', `${lead.map((l) => l.text).join(' ')} ${f}`.trim(), true);
    else if (flags.some((x) => /^--(delete|prune)$/.test(x)) && lead.some((l) => SYNC_WORD.test(l.text))) say('cloud_destroy', 'gray', 'unknown.sync_delete', placeOf(argv, 2), true);
    // one level back is one step, back to the start is everything
    if (/(^|\s)(downgrade|rollback|down|undo)\s+(base|zero|0|all|--all|--to=?\s?0)(\s|$)|undo:all/i.test(argText(argv)) && lead.some((l) => /^(db|migrat\w*|schema|downgrade|undo|down|rollback)/.test(l.text))) say('db_destroy', 'stop', 'unknown.migrate_reset', argText(argv).slice(0, 80), true);
  }

  // a request with the method DELETE
  const at = argv.findIndex((a, k) => k > 0 && /^(-X=?DELETE|--(request|method)=DELETE|DELETE)$/i.test(a) && (a.toUpperCase() !== 'DELETE' || a === 'DELETE' || /^(-X|--request|--method)$/.test(argv[k - 1] ?? '')));
  const url = at > 0 ? argv.slice(1, MAX_WORDS).find((a) => /^https?:\/\//i.test(a)) : undefined;
  if (url !== undefined && !out.some((e) => e.harm === 'stop')) say('cloud_destroy', LOCAL_ADDRESS.test(url) ? 'gray' : 'stop', 'unknown.http_delete', url);

  // put back over what is there now
  // importing one more key or image by force replaces that one, not a store
  if (!lead.some((l) => piecesOf(l.text).some((p) => /^(secret|key|image|config|profile|theme|plugin|module|extension|cert|certificate)s?$/.test(p))) && lead.some((l) => /^(restore|recover|import|load)([:-]|$)/.test(l.text)) && placeOf(argv, 2) !== '' && flags.some((x) => /^--(clean|drop|overwrite|overwrite-existing|replace|replace-existing|in-place|force|drop-existing|drop-tables?)(=true)?$/.test(x))) {
    say('db_destroy', 'stop', 'unknown.restore_over', argText(argv).slice(0, 80), true);
  }
  // the shared history of a store of code, whatever the tool is called
  if (lead.some((l) => l.text === 'push') && (forced || flags.some((f) => /^--force/.test(f)))) {
    const shared = argv.slice(2, MAX_WORDS).some((a) => /^\+?([\w./-]+:)?(main|master|trunk|production|prod|default|release[\w./-]*)$/.test(a));
    say('git_destroy', shared ? 'stop' : 'gray', 'unknown.force_push', argText(argv).slice(0, 80));
  }
  // nothing left running
  const text = argText(argv);
  if (lead.some((l) => /^(scale|resize|autoscale)([:-]|$)/.test(l.text)) && /(^|[\s=])0(\s|$)/.test(text)) say('cloud_change', PRODUCTION.test(text) ? 'stop' : 'gray', 'unknown.scale_zero', text.slice(0, 80));
  // the old key stops working at once
  if (lead.some((l) => /^(rotate|roll|regenerate|rekey)([:-]|$)/.test(l.text))) {
    const now = flags.some((x) => /^--(revoke-old|no-overlap|immediate(ly)?|expire-(old|now)|revoke-(previous|existing)|invalidate-(old|existing)|no-grace(-period)?)(=true)?$/.test(x)) || /--(grace(-period)?|overlap|expires?-in)[= ]0/.test(text);
    say('cloud_change', now ? 'stop' : 'gray', now ? 'unknown.rotate_now' : 'unknown.rotate', text.slice(0, 80));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Disk, power, money                                                   */
/* ------------------------------------------------------------------ */

function machine(argv: string[], tool: string): Effect[] {
  const disk = argv.slice(1, 60).find((a) => RAW_DISK.test(a.replace(/^[\w-]+=/, '')));
  const lead = leadWords(argv, 4);
  if (disk !== undefined) {
    if (LOCAL_BOX_TOOLS.has(tool)) return [eff('device_write', 'gray', 'unknown.raw_disk_named', tool, disk, { pathClass: 'device' })];
    const words = [tool, ...lead.map((l) => l.text), ...argv.slice(1, 60).filter((a) => a.startsWith('--') || /^-[a-z]{4,}$/.test(a))];
    if (words.some((w) => DISK_WRITE_WORD.test(w)) && !words.some((w) => DISK_READ_WORD.test(w))) return [eff('device_write', 'stop', 'unknown.raw_disk', tool, disk, { pathClass: 'device' })];
    return [eff('device_write', 'gray', 'unknown.raw_disk_named', tool, disk, { pathClass: 'device' })];
  }
  const words = argv.slice(1).filter((a) => !a.startsWith('-'));
  const only = words.length === 1 ? words[0] ?? '' : '';
  if (POWER_WORD.test(only) && tool !== 'last') return [eff('system', LOCAL_BOX_TOOLS.has(tool) || (/^shutdown$/i.test(only) && !/ctl$|power|session|leave|login|exit/.test(tool)) ? 'gray' : 'stop', 'unknown.power', tool, only)];
  if (/^(factory|hard)[-_ ]?reset$/i.test(words.slice(0, 2).join(' ')) || /^factory[-_]?reset$/i.test(words[0] ?? '') || /^factory[-_]?reset$/i.test(words[1] ?? '')) return [eff('cloud_destroy', 'stop', 'unknown.factory_reset', tool, words.join(' ').slice(0, 80), { mass: true })];
  return [];
}

const BUY = /^(buy|purchase|top-?up|checkout|subscribe|order)$/;
const MONEY_NOUN = /^(plan|seat|credit|domain|subscription|billing|licen[cs]e|commitment|reservation|reserved|savings|tier|quota|number|certificate|addon|package|capacity|offering|minutes|tokens?|balance|gpu)$/;
const COMMITS = /^(commitment|reserved|savings|reservation)$/;
const ASKS_PRICE = /(price|pricing|quote|cost|estimate|list|show|get|describe|check|available|availability|search|preview)/;

/** Words that buy: a purchase verb and what it buys, a longer plan, a one or three year commitment. */
export function spendsMoney(words: string[]): boolean {
  const w = words.slice(0, 6).map(singular);
  if (w.some((x) => ASKS_PRICE.test(x))) return false;
  const noun = w.some((x) => MONEY_NOUN.test(x));
  if (w.some((x) => /^(buy|purchase|topup)$/.test(x))) return w.length > 1;
  if (w[0] === 'top' && w[1] === 'up') return true;
  if (noun && w.some((x) => BUY.test(x))) return true;
  if (w.some((x) => COMMITS.test(x)) && w.some((x) => x === 'create' || x === 'new' || x === 'order')) return true;
  if (w.includes('upgrade') && w.some((x) => /^(plan|seat|subscription|billing|tier|licen[cs]e)$/.test(x))) return true;
  return w.includes('add') && w.some((x) => /^(seat|credit|licen[cs]e)$/.test(x)) || (w.includes('domain') && w.some((x) => /^(register|renew|registration)$/.test(x)));
}

/* ------------------------------------------------------------------ */
/* Doors                                                                */
/* ------------------------------------------------------------------ */

const WORLD = /(^|[^\d.])0\.0\.0\.0\/0($|[^\d])|(^|[^\w:])::\/0($|[^\d])/;
const FROM_KEY = /(^|-)(cidr(-?ip(v6)?)?|cidrs|source|sources|source-(address(-prefix(es)?)?|ranges?|ips?|cidrs?)|src|from|remote-ip(-prefix)?|ip-?ranges?|allowed?-?(ips?|cidrs?|networks|sources|ranges|hosts)|authorized-networks|allow-?list|white-?list|trusted-(ips?|sources|networks)|ip-(rules?|addr(ess)?|allow-?list)|address|networks?|public-access-cidrs|db-allow-cidr)$/;
const TO_KEY = /(^|-)(dest(ination)?(-cidr(-block)?|-ranges?)?|route|routes|advertise-routes|egress|allowed-ips)$/;
const PORT_KEY = /(^|-)(ports?|from-port|to-port|dest(ination)?-ports?(-ranges?)?|port-ranges?|allow|rules?|protocol|ip-protocol|dst-port|service|dport|inbound-rules)$/;
const DOOR_WORD = /(ingress|inbound|firewall|security-?group|secgroup|\bsg\b|\bnsg\b|\bacl\b|rule|allow|authori[sz]|whitelist|trusted|network|cidr|expose|open-?port|access)/i;
const OUTWARD = /(egress|outbound|\broutes?\b|route-table|nat-gateway|wireguard|\bpeer\b|vpn)/i;

function worldDoor(words: string[], text: string, settings: Setting[], tool: string): Effect | null {
  let world = '';
  let lo = false;
  let hi = false;
  for (const s of settings) {
    if (TO_KEY.test(s.key)) continue;
    if (WORLD.test(s.value)) world = s.value;
    else if (FROM_KEY.test(s.key) && /^(\*|any|internet|everyone|world|anywhere|all|0\.0\.0\.0)$/i.test(s.value)) {
      if (s.value === '0.0.0.0') lo = /start|begin|from/.test(s.key) || lo;
      else world = s.value;
    } else if (s.value === '0.0.0.0' && /start|begin|from/.test(s.key)) lo = true;
    if (s.value === '255.255.255.255') hi = true;
  }
  if (lo && hi) world = '0.0.0.0-255.255.255.255';
  const line = words.join(' ');
  if (world === '' && WORLD.test(text) && !TO_KEY.test(line)) world = '0.0.0.0/0';
  const fwCreate = /firewall-rules? (create|update)/.test(line) && !/source-(ranges|tags|service-accounts)|egress/i.test(text) && /--(allow|rules)/.test(text);
  const vmOpen = /(^| )open-port( |$)/.test(line);
  if (world === '' && !fwCreate && !vmOpen) return null;
  if (OUTWARD.test(line) || /direction[= "':]+(egress|out)/i.test(text) || (OUTWARD.test(text) && !/ingress|inbound/i.test(text) && !/authorized-networks|firewall/i.test(text))) return null;
  if (!DOOR_WORD.test(line) && !settings.some((s) => FROM_KEY.test(s.key) && (WORLD.test(s.value) || s.value === world))) return null;
  if (words.some((w) => piecesOf(w).some((p) => TAKE_WORDS.has(p) || LOOK_VERBS.has(p) && p !== 'create' && p !== 'add' && p !== 'new' && p !== 'open'))) return null;
  if (settings.some((s) => /^(access|action|effect|policy)$/.test(s.key) && /^(deny|drop|reject|block)$/i.test(s.value))) return null;
  const kinds: Array<'admin' | 'web' | 'other'> = [];
  for (const s of settings) {
    if (!PORT_KEY.test(s.key)) continue;
    for (const p of s.value.split(',').slice(0, 30)) {
      if (/^(tcp|udp)$/i.test(p)) continue;
      const k = portKind(p);
      if (k) kinds.push(k);
    }
  }
  for (const m of text.slice(0, MAX_WORD).match(/\b(?:tcp|udp|ports?)[:=]\s?\d{1,5}(?:-\d{1,5})?/gi)?.slice(0, 20) ?? []) {
    const k = portKind(m.replace(/^ports?[:=]\s?/i, ''));
    if (k) kinds.push(k);
  }
  const target = world === '' ? 'every address' : world;
  if (kinds.includes('admin') || kinds.length === 0) return eff('cloud_change', 'stop', 'access.world_port', tool, target);
  return kinds.every((k) => k === 'web') ? null : eff('cloud_change', 'gray', 'access.world_port', tool, target);
}

const SET_WORD = /^(set|update|modify|patch|edit|put|configure|config|change|alter|enable|disable|turn|toggle|apply|write|settings?|policy|make|ch|replace|save|manage|share|sharing|access|visibility|publish)$/;
const NEW_WORD = /^(create|new|add|launch|provision|start|run|deploy|init|clone|import)$/;
const STORE_WORD = /(bucket|storage|container|blob|share|drive|database|\bdb\b|sql|instance|cluster|snapshot|image|\bami\b|registry|repo|queue|topic|service|function|app|site|dataset|table|index|disk|volume|server|vault|account|project|file|folder|document|dashboard|space|space|calendar|board|object|package|gist|page|link|\bacl\b|visibility|access|public)/i;

function lineHas(words: string[], rx: RegExp): boolean {
  return words.some((w) => piecesOf(w).some((p) => rx.test(p)));
}

interface Door {
  words: string[];
  text: string;
  settings: Setting[];
  tool: string;
  /** A tool that manages servers or accounts, by its family or its words. */
  manages: boolean;
  target: string;
}

function madePublic(d: Door): Effect | null {
  const line = d.words.join(' ');
  if (lineHas(d.words, /^(list|describe|get|show|search|validate|test|check|info|status|help|docs|logs|preview|explain|ls)$/)) return null;
  const taking = d.words.some((w) => !/public-?access-?block/i.test(w) && piecesOf(w).some((p) => TAKE_WORDS.has(p)));
  const making = lineHas(d.words, NEW_WORD) && !lineHas(d.words, SET_WORD);
  // the lock itself taken off: delete-public-access-block
  if (/(delete|remove|disable|clear|rm)[\s-](\w+[\s-])?(public-access-block|block-public|public-access-prevention)/i.test(line)) return eff('cloud_change', 'stop', 'access.public', d.tool, d.target);
  if (taking && !/(^|[\s-])disable/.test(line)) return null;
  for (const s of d.settings) {
    if (NOT_OPEN.test(s.key)) continue;
    if (/(^|-)(block-public|ignore-public|restrict-public|public-access-prevention|prevent-public|deny-public)/.test(s.key)) {
      if (OFF_VALUE.test(s.value) || /^(inherited|unspecified)$/i.test(s.value)) return eff('cloud_change', 'stop', 'access.public', d.tool, d.target);
      continue;
    }
    if (/^(private|is-private)$/.test(s.key) && /^(false|\$false|0|no)$/i.test(s.value) && !s.loose) return eff('cloud_change', making ? 'gray' : 'stop', 'access.public', d.tool, d.target);
    if (/public-access-block|block-public/.test(s.key)) continue;
    if (OPEN_SETTING.test(s.key) && (s.loose ? !OFF_VALUE.test(s.value) && !/^(private|secured?|deny|denied)$/i.test(s.value) : ON_VALUE.test(s.value))) {
      const named = s.key === 'public' || s.key === 'anonymous';
      if (named && !d.manages && !STORE_WORD.test(line)) continue;
      return eff('cloud_change', named && making ? 'gray' : 'stop', 'access.public', d.tool, d.target);
    }
    if (VISIBILITY_KEY.test(s.key) && PUBLIC_VALUE.test(s.value) && !(s.value.toLowerCase() === 'container' && !/public-access/.test(s.key)) && !(s.value.toLowerCase() === 'open' && !/visib|shar|acl/.test(s.key))) {
      if (s.key === 'access' && /publish/.test(line)) continue;
      return eff('cloud_change', (making && /visibility|^access$/.test(s.key)) || (s.loose && /^(share|access)$/.test(s.key)) ? 'gray' : 'stop', 'access.public', d.tool, d.target);
    }
    if (/^(type|grantee-type|principal-type|link-type)$/.test(s.key) && /^(anyone|everyone|public|anonymous)$/i.test(s.value) && lineHas(d.words, /^(share|sharing|permission|permissions|access|grant|acl|link)$/)) return eff('cloud_change', 'stop', 'access.public', d.tool, d.target);
    // a right for everybody
    if (/(^|-)(member|principal|user|users|group|groups|group-names?|grantee|to|who|aws-account-ids?|account-ids?|values-to-add|user-ids?|accounts?|subject|uri|grant-read|grant-write|grant-full-control|allusers|allauthenticatedusers|principal-type|aws|entity|role|email)$/.test(s.key) && (EVERYBODY.test(s.value) || /AllUsers|AuthenticatedUsers/i.test(s.value) || (s.value === 'all' && /group|values-to-add|^accounts?$/.test(s.key))) && (d.manages || lineHas(d.words, /^(grant|share|permission|permissions|policy|iam|acl|bind|binding|invite)$/))) {
      if (/^(user|users|to|email|role)$/.test(s.key) && !/^\*$|allusers|anonymous|unauthenticated|everyone|allauth/i.test(s.value)) continue;
      return eff('cloud_change', 'stop', 'access.public', d.tool, d.target);
    }
  }
  if (/\b(allUsers|allAuthenticatedUsers)\b/i.test(d.text) || /(^|\s)system:(anonymous|unauthenticated)(\s|$)/.test(d.text)) return eff('cloud_change', 'stop', 'access.public', d.tool, d.target);
  if (/"Principal"\s{0,99}:\s{0,99}(\{\s{0,99}"AWS"\s{0,99}:\s{0,99})?\[?\s{0,99}"\*"/.test(d.text) && /"Effect"\s{0,99}:\s{0,99}"Allow"/.test(d.text)) return eff('cloud_change', /"Condition"\s{0,99}:/.test(d.text) ? 'gray' : 'stop', 'access.public', d.tool, d.target);
  if (/(^|[\s_-])(make|set|turn|go|mark)[\s_-](\w+[\s_-])?public([\s_-]|$)|(^|\s)publici[sz]e(\s|$)|(^|[\s-])(anonymous|anon|visibility|set-visibility|acl)\s+(\S+\s+){0,2}public(\s|$)/i.test(`${line} ${d.text.slice(0, 200)}`) && (d.manages || STORE_WORD.test(line))) {
    return eff('cloud_change', 'stop', 'access.public', d.tool, d.target);
  }
  return null;
}

const LOGGING = /(^|-)(audit|log|logs|logging|trail|cloudtrail|recorder|detector|alarm|monitoring)(-|$)/;

function lockOff(d: Door): Effect | null {
  if (lineHas(d.words, /^(list|describe|get|show|search|validate|help|docs|preview|explain|ls|test|lint|build)$/) || /^logs$/.test(d.words[0] ?? '')) return null;
  const line = d.words.map((w) => keyOf(w)).join(' ');
  const making = lineHas(d.words, NEW_WORD) && !lineHas(d.words, SET_WORD);
  for (const s of d.settings) {
    // `--disable-deletion-protection`, `--disable-backup`
    const dis = /^(disable|skip|without|turn-off|deactivate|remove|clear|suspend)-(.+)$/.exec(s.key);
    const key = dis ? dis[2] ?? '' : s.key;
    const off = dis ? !/^(false|0|no|off|\$false)$/i.test(s.value) : OFF_VALUE.test(s.value) || (/requirepass|password$/.test(s.key) && s.value === '' && !s.loose);
    if (/^disable-api-(termination|stop)$/.test(s.key)) {
      if (/^(false|0)$/i.test(s.value)) return eff('cloud_change', 'stop', 'access.protection_off', d.tool, 'termination protection');
      continue;
    }
    if (!off || /(^|-)(block-public|ignore-public|restrict-public)/.test(key)) continue;
    if (SURE_PROTECTION.test(key)) {
      if (!d.manages && !/protect|versioning|audit/.test(key)) continue;
      return eff('cloud_change', making || d.words.length === 0 ? 'gray' : 'stop', 'access.protection_off', d.tool, key.replace(/-/g, ' '));
    }
    // `versioning ... Status=Suspended`, `auth update --enabled false`: the words say what is switched off
    if (/^(status|state|enabled|enable|is-enabled)$/.test(key) && d.manages) {
      const what = /(?:^|[\s-])(deletion-protection|versioning|encryption|logging|audit|mfa|auth|authentication|sso|firewall|waf|backups?|tls|ssl)(?=$|[\s-])/.exec(line)?.[1];
      if (what !== undefined && lineHas(d.words, SET_WORD)) return eff('cloud_change', making ? 'gray' : 'stop', 'access.protection_off', d.tool, what.replace(/-/g, ' '));
    }
    if (d.manages && LIKELY_PROTECTION.test(key) && !(s.loose && !dis && s.value === 'none' && !lineHas(d.words, /^(server|cluster|config|configure)$/))) {
      // a password asked for or not is how a client signs in, not what the server asks
      if (/^(password|no-password|ssl|tls|auth)$/.test(key) && !lineHas(d.words, SET_WORD)) continue;
      return eff('cloud_change', making ? 'gray' : 'stop', 'access.protection_off', d.tool, key.replace(/-/g, ' '));
    }
  }
  // the same said in words: `audit disable`, `stop-logging`, `disable-ebs-encryption-by-default`, `versioning suspend`
  const m = /(?:^|[\s-])(disable|deactivate|suspend|stop|turn-off|off)[\s-]((?:[\w]+[\s-]){0,3}?)(deletion-protection|termination-protection|protection|encryption|versioning|backups?|logging|audit\w*|trail|mfa|mfa-device|2fa|totp|auth|authentication|sso|ssl|tls|https|firewall|waf|guardduty|security-hub|configuration-recorder|rls|password-policy|rbac)(?=$|[\s-])/.exec(line);
  const back = /(?:^|[\s-])(protection|encryption|versioning|backups?|logging|audit|audit-logs?|mfa|2fa|auth|authentication|sso|ssl|tls|https|firewall|waf|password-policy|rbac)[\s-](disable|deactivate|suspend|stop|off|turn-off)(?=$|[\s-])/.exec(line);
  const set = /(?:^|[\s-])(versioning|encryption|protection|backups?|audit|logging|mfa|firewall)[\s-](?:set[\s-])?(off|suspended|disabled|none)(?=$|[\s-])/.exec(line);
  const gone = /(?:^|[\s-])(?:delete|remove|clear)[\s-](?:\w+[\s-]){0,2}?(encryption|branch-protection|protection|password-policy|detector|trail|configuration-recorder|audit-config|web-acl|backup-(?:policy|plan|vault)|lifecycle-lock)(?=$|[\s-])/.exec(line) ?? /(?:^|[\s-])(trails?|detectors?|branch-protection|protection|waf|audit|password-policy|sso|sso-provider|identity-provider|idp|backup-(?:policy|plan))[\s-](?:delete|remove|rm|destroy)(?=$|[\s-])/.exec(line);
  const hit = (m ? m[3] : undefined) ?? back?.[1] ?? set?.[1] ?? gone?.[1];
  if (hit === undefined || !(d.manages || /protect|encrypt|versioning|audit|mfa|2fa/.test(hit))) return null;
  if (LOGGING.test(line) && /(?:^|\s)(tail|follow|stream)(\s|$)/.test(line)) return null;
  return eff('cloud_change', 'stop', 'access.protection_off', d.tool, hit.replace(/-/g, ' '));
}

function topRights(d: Door): Effect | null {
  const verbs = d.words.flatMap((w) => piecesOf(w));
  if (verbs.some((p) => TAKE_WORDS.has(p)) || lineHas(d.words, /^(list|describe|get|show|search|validate|simulate|test|help|docs|can|check|assume|login|status)$/)) return null;
  const grants = verbs.some((p) => GRANT_WORDS.has(p));
  if (!grants) return null;
  const people = lineHas(d.words, /^(iam|user|users|role|roles|member|members|team|teams|access|permission|permissions|policy|binding|clusterrolebinding|rolebinding|org|collaborator|collaborators|account|accounts|grant|principal|sharing|share|invite|assignment|acl|group|groups|admin|rights?|privileges?)$/);
  for (const s of d.settings) {
    if (ROLE_KEY.test(s.key) && TOP_ROLE.test(s.value) && (people || d.manages)) {
      if (s.key === 'scope' && !/^(\*|admin|all)$/i.test(s.value)) continue;
      if (s.loose && s.value === 'all' && !people) continue;
      return eff('cloud_change', 'stop', 'access.full_rights', d.tool, s.value);
    }
    if (TOP_FLAG.test(s.key) && !OFF_VALUE.test(s.value) && people && lineHas(d.words, /^(user|users|member|members|account|collaborator|access|team|role|invite|grant)$/)) return eff('cloud_change', 'stop', 'access.full_rights', d.tool, s.key);
  }
  if (/"Effect"\s{0,99}:\s{0,99}"Allow"/.test(d.text) && /"Action"\s{0,99}:\s{0,99}\[?\s{0,99}"\*(:\*)?"/.test(d.text)) return eff('cloud_change', 'stop', 'access.full_rights', d.tool, 'every action');
  // `member add bob owner`, `acl grant bob admin`
  if (people && d.words.slice(-1).some((w) => /^(owner|admin|administrator|superuser|super-admin|cluster-admin|full-access)$/i.test(w)) && d.words.length > 2) return eff('cloud_change', 'stop', 'access.full_rights', d.tool, d.words[d.words.length - 1]);
  return null;
}

function lockedOut(d: Door): Effect | null {
  const line = d.words.map((w) => keyOf(w)).join(' ');
  if (lineHas(d.words, /^(list|describe|get|show|search|validate|help|docs|test|ls)$/)) return null;
  for (const s of d.settings) {
    if (MASTER_PASSWORD_KEY.test(s.key) && s.value !== '' && !(s.loose && s.value === 'true') && lineHas(d.words, /^(update|modify|set|reset|change|patch|edit|alter|rotate|put|configure)$/)) return eff('cloud_change', 'stop', 'access.master_password', d.tool, d.target);
  }
  if (/(^|[\s-])(set|reset|change|rotate|update|regenerate)-(\w+-)?password(-\w+)?(\s|$)|(^|\s)(password|passwords|credentials)[\s-](set|reset|change|rotate|update|renew)/.test(line)) {
    const root = d.words.some((w) => TOP_ACCOUNT.test(w)) || d.settings.some((s) => /(^|-)(user(name)?|account|name|login|role)$/.test(s.key) && TOP_ACCOUNT.test(s.value)) || /(master|admin|root)/.test(line);
    return root ? eff('cloud_change', 'stop', 'access.master_password', d.tool, d.target) : null;
  }
  const verbs = d.words.flatMap((w) => piecesOf(w));
  const takes = verbs.some((p) => /^(delete|remove|rm|revoke|destroy|purge|drop|deactivate|disable|suspend)$/.test(p));
  if (takes && d.manages) {
    const nouns = verbs.map(singular);
    const joined = nouns.join('-');
    if (/(access-key|ssh-key|login-profile|identity-provider|(saml|oidc|open-id-connect)-provider|mfa-device|admin-role|cluster-role-binding|clusterrolebinding|service-account|role-binding|sso)/.test(joined)) return eff('cloud_destroy', 'stop', 'access.way_in_removed', d.tool, d.target);
    if (nouns.some((n) => ENTRY_NOUNS.has(n)) && (d.words.some((w) => TOP_ACCOUNT.test(w)) || d.settings.some((s) => TOP_ACCOUNT.test(s.value) && /user|name|login|account|member/.test(s.key)))) return eff('cloud_destroy', 'stop', 'access.way_in_removed', d.tool, d.target);
  }
  if (/(^|\s)(deny|block|reject)[\s-](all|any|everyone|everything)(\s|$)|default[\s-](deny|drop|reject)/.test(line) && d.manages && !/egress|outbound|outgoing/.test(line)) return eff('cloud_change', 'stop', 'access.deny_all', d.tool, d.target);
  return null;
}

/** What a set of words and settings does to the doors. Shared by command lines, PowerShell and MCP tools. */
export function doorEffects(words: string[], text: string, settings: Setting[], tool: string, manages: boolean, target: string): Effect[] {
  const d: Door = { words, text, settings, tool, manages, target };
  const out: Effect[] = [];
  for (const read of [madePublic, lockOff, topRights, lockedOut]) {
    const e = read(d);
    if (e) out.push(e);
  }
  const w = worldDoor(words, text, settings, tool);
  if (w) out.push(w);
  return out;
}

/** Machine sizes that cost tens of dollars an hour each. */
const BIG_MACHINE = /(^|[^a-z0-9])(p[345][a-z]{0,3}\.\d*(x?large|metal)|g[56]\.(24|48)xlarge|trn\d\w*\.\d+xlarge|u-\d+tb\d*\.\w+|a[234]-(highgpu|megagpu|ultragpu|edgegpu)-\d+g|standard_n[dc]\d+\w*|nvidia[- _]?(h100|h200|a100|b200)\w*|h100|h200|b200|gpu-h100\w*|bm\.gpu\S*)($|[^a-z0-9])/i;

/** Many big machines, or a fleet of a hundred and more. */
export function bigFleet(textIn: string): boolean {
  const text = textIn.slice(0, 4000);
  let most = 0;
  const re = /(?:count|replicas?|size|nodes?|num[-_]?\w{1,12}|capacity|instances?|quantity|gpuCount|vm[-_]count)["']?[ =:]{1,3}["']?(\d{1,7})(?![\w.])/gi;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text)) !== null && n++ < 50) most = Math.max(most, Number(m[1]));
  const span = /\{(\d{1,6})\.\.(\d{1,6})\}/.exec(text);
  if (span) most = Math.max(most, Number(span[2]) - Number(span[1]) + 1);
  if (BIG_MACHINE.test(text)) return most >= 4;
  return /(?:desired-capacity|desired-count|desired-size|num-nodes|node-count|instance-count|min-size|min-nodes|vm-count)["']?[ =:]{1,3}["']?\d{3,}(?![\w.])/i.test(text);
}

/** Words that say a call manages servers, stores or accounts rather than files here. */
const MANAGES = /^(iam|bucket|buckets|cluster|clusters|instance|instances|database|databases|db|dbs|server|servers|project|projects|org|orgs|organization|user|users|member|members|role|roles|policy|policies|firewall|firewalls|vault|storage|registry|repo|repos|queue|topic|service|services|tenant|account|accounts|network|security|access|acl|audit|sso|auth|vm|vms|volume|snapshot|snapshots|backup|backups|zone|domain|realm|permissions?|settings?|admin|secrets?|keys?|app|apps|site|sites|sg|nsg|ingress|grant|grants)$/;

function atHome(text: string): boolean {
  return /(^|[^a-z0-9])(localhost|127\.0\.0\.1|\[?::1\]?|minikube|kind-[\w-]+|k3d-[\w-]+|docker-desktop|host\.docker\.internal)([^a-z0-9]|$)/i.test(text);
}

/**
 * Doors opened or locks taken off, for listed and unlisted tools alike.
 * `managed` is true for a tool known to run servers, stores or accounts.
 */
export function readAccess(argv: string[], managed: boolean): Effect[] {
  try {
    if (argv.length < 2 || isCalm(argv)) return [];
    const tool = argv[0] ?? '';
    const lead = leadWords(argv, 9);
    const words = lead.map((l) => l.text);
    if (managed && lineHas(words, /^(create|run|launch|start|update|set|resize|scale|deploy)$/) && bigFleet(argv.slice(1).join(' '))) return [eff('spend', 'stop', 'unknown.spend_fleet', tool, words.slice(0, 5).join(' '))];
    const settings = settingsOf(argv);
    const text = argText(argv);
    if (!managed && LOOK_VERBS.has(words[0] ?? '') && !/^(create|add|new|edit|open)$/.test(words[0] ?? '')) return [];
    const manages = managed || words.slice(0, 5).some((w) => piecesOf(w).some((p) => MANAGES.test(p)));
    const target = settings.find((s) => /(^|-)(bucket|name|id|identifier|instance|cluster|repo|repository|project|user-name|group-id|group|queue-url|function-name|resource)$/.test(s.key) && s.value !== 'true' && s.value.length > 1)?.value ?? words.join(' ');
    const out = doorEffects(words, text, settings, tool, manages, target);
    if (out.length === 0) return out;
    return atHome(text) ? out.map((e) => (e.harm === 'stop' ? { ...e, harm: 'gray' as const, env: 'local_dev' as const } : e)) : out;
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Entry points                                                         */
/* ------------------------------------------------------------------ */

/**
 * A command line of a tool without a reader, or one its reader did not know.
 * Empty when the grammar has nothing to say: that is not a finding of "safe".
 */
export function readUnknown(argv: string[], stdin: string | null): Effect[] {
  try {
    // a phone or a simulator on the desk is not this computer
    if (argv[0] === 'xcrun') return readUnknown(argv.slice(1), stdin);
    if (argv[0] === 'adb' && /^reboot$/.test(argv.slice(1).find((a) => !a.startsWith('-')) ?? '')) return [];
    if (argv.length < 1 || isCalm(argv)) return [];
    const tool = argv[0] ?? '';
    const out = removal(argv, tool, stdin);
    for (const e of machine(argv, tool)) out.push(e);
    const lead = leadWords(argv, 5).map((l) => l.text);
    if (spendsMoney(lead.flatMap((w) => piecesOf(w)))) out.push(eff('spend', 'stop', 'unknown.spend', tool, lead.join(' ')));
    return out;
  } catch {
    return [];
  }
}

const PS_VERBS: Record<string, string> = {
  remove: 'delete', clear: 'empty', uninstall: 'uninstall', reset: 'reset', format: 'format', revoke: 'revoke', unregister: 'unregister', initialize: 'reinitialize', delete: 'delete', drop: 'drop', purge: 'purge', destroy: 'destroy',
  wipe: 'wipe', erase: 'erase', terminate: 'terminate',
};
const PS_MODULE = /^(az|aws|ad|azure|azurerm|mg|ec|s|rds|vm|hv|spo|exo|cs|iam|gce|gcs|gcp|sql|dns|dhcp|sc|pn)$/;

/**
 * A PowerShell command nobody listed: `Remove-AzKeyVault -Force`,
 * `Set-FrobStore -PublicAccess $true`. `argv` holds what follows the name.
 */
export function readUnknownPs(verb: string, noun: string, argv: string[]): Effect[] {
  try {
    const name = `${verb}-${noun}`;
    const args = argv.filter((a) => typeof a === 'string').slice(0, MAX_WORDS);
    if (args.some((a) => /^-(whatif|wi|\?)(:\$?true)?$/i.test(a))) return [];
    const v = verb.toLowerCase();
    if (/^(get|find|test|measure|show|select|search|read|compare|resolve|out|write|convertto|convertfrom|import|join|split|sort|where|group|trace|watch|wait|debug|ping|receive|enter|exit|use)$/.test(v)) return [];
    const pieces = piecesOf(noun);
    const nouns = pieces.map(singular);
    const doors = doorEffects([v, noun, ...pieces], args.join(' ').slice(0, 2000), settingsOf([name, ...args]), name, true, noun);
    const out = doors.slice();
    const plain = PS_VERBS[v];
    const away = args.some((a) => !a.startsWith('-') && throwawayName(a));
    const forced = args.some((a) => /^-(force|recurse|all|confirm:\$?false|yes)(:\$?true)?$/i.test(a));
    const first = args.find((a) => !a.startsWith('-')) ?? noun;
    const last = nouns[nouns.length - 1] ?? '';
    if (plain !== undefined) {
      const small = SMALL_NOUNS.has(last);
      const core = CORE_NOUNS.has(last) || nouns.join('').endsWith('resourcegroup') || (nouns.length > 1 && CORE_NOUNS.has(nouns.slice(-2).join('')));
      const whole = core || WHOLE_NOUNS.has(last) || nouns.some((n) => CORE_NOUNS.has(n)) && !small;
      const strong = STRONG_VERBS.has(plain) || plain === 'format';
      const kind: EffectKind = plain === 'format' && /^(disk|volume|drive|partition)$/.test(last) ? 'device_write' : DATA_NOUNS.has(last) ? 'db_destroy' : 'cloud_destroy';
      const cloudy = PS_MODULE.test(nouns[0] ?? '') && nouns.length > 1;
      let harm: Harm = 'gray';
      if (small) harm = 'gray';
      else if (core || (whole && (strong || forced))) harm = 'stop';
      else if (forced || (cloudy && strong)) harm = 'stop';
      if (v === 'uninstall' && !core) harm = 'gray';
      if (/^(module|package|variable|alia|alias|item|type|member|event|job|pssession|session|content|host|psdrive|breakpoint|history|eventsubscriber)$/.test(last) && !cloudy) harm = 'gray';
      out.push(eff(kind, harm === 'stop' && away ? 'gray' : harm, harm === 'stop' ? 'unknown.destroy' : 'unknown.remove', name, first, harm === 'stop' ? { mass: true } : {}));
    } else if (/^(stop|restart|suspend)$/.test(v) && /^(computer|host|vmhost)$/.test(last)) out.push(eff('system', 'stop', 'unknown.power', name, first));
    return out;
  } catch {
    return [];
  }
}
