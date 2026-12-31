/**
 * Guard engine: the explainer.
 *
 * Turns the effect list into the one sentence a person reads on the approval
 * card. Fixed phrases only: every word comes from the tables under ./explain,
 * chosen by effect kind, rule id, path class, target environment and tool,
 * with the target slotted in. No language model, nothing invented.
 *
 * The strongest effect leads and the rest of a chain is counted. A stop is
 * always named with a stop phrase, is never reported as reversible, and says
 * so when the engine was not certain.
 *
 * Pure and synchronous. No I/O. Never throws.
 */
import type { Effect, EffectKind, Harm, PathClass, SimpleCommand } from './types';
import type { Picked, Tier } from './explain/pick';
import { isFailure, isShellWord, isUnknownTool, pick } from './explain/pick';
import { ASSIGN_SENTENCE, EMPTY_SENTENCE, REST, REST_AND, REST_JOIN, UNREAD_SENTENCE } from './explain/tables';
import { UNDOABLE_RULES } from './explain/routine';
import { count, fill, shorten } from './explain/text';
import { sweepOf } from './explain/match';

export interface Explanation {
  sentence: string;
  confident: boolean;
  reversible: boolean | null;
}

/** The explanation plus what it was built from, for tests and the ledger. */
export interface ExplanationDetail extends Explanation {
  /** The effect the sentence leads with, or null when there was nothing to read. */
  lead: { kind: EffectKind; harm: Harm; rule: string; tier: Tier; main: string; note: string | null; generic: boolean } | null;
  /** How many other steps were counted, by bucket. */
  rest: { stop: number; gray: number; unsure: number; unknown: number; routine: number; same: number };
}

/** What fits on the card. Longer sentences are shortened, never cut in the middle of a warning. */
const MAX_SENTENCE = 200;
const MAX_EFFECTS = 200;

const HARM_RANK: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };

const KIND_RANK: Record<EffectKind, number> = {
  device_write: 24, delete: 23, db_destroy: 22, cloud_destroy: 21, git_destroy: 20, secret_send: 19, guard_tamper: 18, persist: 17,
  system: 16, spend: 15, exec_opaque: 14, overwrite: 13, move: 12, perm: 11, exec_remote: 10, publish: 9, git_local: 8, cloud_change: 7,
  db_change: 6, secret_read: 5, net_send: 4, write: 3, run: 2, read: 1,
};

const PATH_RANK: Partial<Record<PathClass, number>> = {
  root: 9, home: 9, device: 9, system: 8, parent: 7, workdir: 7, git_dir: 6, home_child: 6, outside: 5, guard_config: 5, startup_file: 4,
  secret: 4, ci_config: 3, unknown: 3, project_child: 2, secret_example: 1, regenerable: 1, temp: 0,
};

/** Kinds that cannot be undone once a stop of that kind has run. */
const IRREVERSIBLE: ReadonlySet<EffectKind> = new Set<EffectKind>([
  'delete', 'overwrite', 'device_write', 'db_destroy', 'cloud_destroy', 'git_destroy', 'secret_send', 'spend',
]);

/** Small tools that only pass data along inside a pipe. They are part of the act they feed, not steps of their own. */
const PLUMBING: ReadonlySet<string> = new Set([
  'cat', 'base64', 'xxd', 'head', 'tail', 'tr', 'gzip', 'gunzip', 'openssl', 'echo', 'printf', 'jq', 'sed', 'awk', 'cut', 'rev', 'dd', 'tar',
  'od', 'hexdump', 'sort', 'uniq', 'tee', 'xargs', 'grep', 'paste', 'fold', 'zip', 'bzip2', 'xz', 'strings',
]);

/** A second effect some readers emit for the script a command runs. */
const RUNNER_TWIN = /^pkg\.(runner\.unread|script\.run)$/;
/** The phrase already says that a script is downloaded and run. */
const DOWNLOAD_RUN = /\.(remote|installer)$|download/;
const DOWNLOADERS: ReadonlySet<string> = new Set(['curl', 'wget', 'fetch', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
/** Tools that print the environment. Part of the act when the environment is what is sent. */
const ENV_TOOLS: ReadonlySet<string> = new Set(['env', 'printenv', 'set', 'export']);
const SCRIPT_TWIN = /script_file$|^dev\.run\.|^pkg\.script\./;

/** The two halves of one move or copy. */
const MOVE_TWIN = /\.(source|dest)$/;

function isEffect(e: unknown): e is Effect {
  if (!e || typeof e !== 'object') return false;
  const x = e as { kind?: unknown; harm?: unknown; rule?: unknown };
  return typeof x.kind === 'string' && Object.prototype.hasOwnProperty.call(KIND_RANK, x.kind) && typeof x.rule === 'string';
}

function harmOf(e: Effect): Harm {
  return e.harm === 'stop' || e.harm === 'gray' ? e.harm : 'none';
}

function score(e: Effect, commands: SimpleCommand[]): number {
  const harm = harmOf(e);
  const kind = KIND_RANK[e.kind] ?? 0;
  const path = typeof e.pathClass === 'string' ? PATH_RANK[e.pathClass] ?? 0 : 0;
  if (harm === 'none') {
    if (isUnknownTool(e)) return 5000 + (e.rule === 'core.unknown_tool' ? 0 : 1);
    if (isShellWord(e) || e.rule === 'wrap.interpreter.plain') return 0;
    // among routine steps of one kind, the one the engine was unsure of is the one worth saying
    return kind * 100 + (e.sure === true ? 0 : 3) + (isFailure(e) ? 6000 : 0);
  }
  return HARM_RANK[harm] * 10000 + kind * 100 + path * 10 + (e.sure === true ? 2 : 0) + (e.mass === true ? 1 : 0)
    // losing a whole folder is worse than losing the files in it that match
    - (typeof e.pathClass === 'string' && sweepOf(e, e.pathClass, commands) ? 5 : 0);
}

function clusterKey(e: Effect): string {
  const target = typeof e.target === 'string' ? e.target.trim() : '';
  return target ? `t|${e.kind}|${target}` : `r|${e.rule}|${e.tool ?? ''}`;
}

function toolOf(e: Effect): string {
  return typeof e.tool === 'string' ? e.tool.toLowerCase() : '';
}

function restTail(rest: ExplanationDetail['rest']): string {
  const parts: string[] = [];
  if (rest.same > 0) parts.push(count(rest.same, REST.same[0], REST.same[1]));
  if (rest.stop > 0) parts.push(count(rest.stop, REST.stop[0], REST.stop[1]));
  if (rest.gray > 0) parts.push(count(rest.gray, REST.gray[0], REST.gray[1]));
  if (rest.unknown > 0) parts.push(count(rest.unknown, REST.unknown[0], REST.unknown[1]));
  if (rest.unsure > 0) parts.push(count(rest.unsure, REST.unsure[0], REST.unsure[1]));
  if (rest.routine > 0) parts.push(count(rest.routine, REST.routine[0], REST.routine[1]));
  if (parts.length === 0) return '';
  const last = parts.pop() ?? '';
  return REST_JOIN + (parts.length > 0 ? parts.join(', ') + REST_AND + last : last);
}

function clamp(text: string): string {
  return text.length <= MAX_SENTENCE ? text : `${text.slice(0, MAX_SENTENCE - 1)}…`;
}

/** `npx create-app@latest` is read once as a package the guard cannot see into and once by its own reader. The reader wins. */
function scaffoldTwins(effects: Effect[]): ReadonlySet<Effect> {
  const read = new Set<string>();
  for (const e of effects) if (e.sure === true && e.rule !== 'core.unknown_tool' && toolOf(e)) read.add(toolOf(e));
  const out = new Set<Effect>();
  for (const e of effects) {
    // `python -m http.server`: the module has its own reader
    if (e.rule === 'wrap.python.module' && e.harm === 'none' && effects.some((o) => o !== e && o.sure === true && toolOf(o) === toolOf(e) && !/^(wrap|core)\./.test(o.rule))) out.add(e);
    if (e.rule !== 'core.unknown_tool') continue;
    const bare = toolOf(e).replace(/(.)@[\w.^~-]+$/, '$1');
    if (bare !== toolOf(e) && read.has(bare)) out.add(e);
  }
  return out;
}

/** Fill the phrase, count the rest and keep it short enough to read on a card. */
function compose(picked: Picked & { harm: Harm }, rest: ExplanationDetail['rest']): string {
  const build = (max: number, tail: string): string => {
    const slots = { ...picked.slots, t: shorten(picked.slots.t ?? null, max) };
    let main = fill(picked.main, slots);
    if (main.endsWith('.')) main = main.slice(0, -1);
    const note = picked.note ? fill(picked.note, slots) : '';
    return `${main}${tail}.${note ? ` ${note}` : ''}`;
  };
  const full = restTail(rest);
  let out = build(60, full);
  if (out.length > MAX_SENTENCE) out = build(40, full);
  if (out.length > MAX_SENTENCE) {
    // other stops are never folded into a plain count
    const n = (picked.harm === 'stop' ? 0 : rest.same) + rest.gray + rest.unsure + rest.unknown + rest.routine;
    const short = rest.stop > 0 || (picked.harm === 'stop' && rest.same > 0) ? restTail({ ...NO_REST, stop: rest.stop + (picked.harm === 'stop' ? rest.same : 0) }) : n > 0 ? REST_JOIN + count(n, REST.any[0], REST.any[1]) : '';
    out = build(40, short);
    if (out.length > MAX_SENTENCE) out = build(24, short);
  }
  return clamp(out);
}

const NO_REST = { same: 0, stop: 0, gray: 0, unsure: 0, unknown: 0, routine: 0 };

/** The explanation with its parts. Same result as `explain` plus the lead and the counts. */
export function explainDetail(effectsIn: Effect[], commandsIn: SimpleCommand[]): ExplanationDetail {
  const commands: SimpleCommand[] = Array.isArray(commandsIn) ? commandsIn.filter((c) => c && typeof c === 'object') : [];
  const effects: Effect[] = [];
  if (Array.isArray(effectsIn)) {
    for (const e of effectsIn) {
      if (isEffect(e)) effects.push(e);
      if (effects.length >= MAX_EFFECTS) break;
    }
  }

  if (effects.length === 0) {
    if (commands.length === 0) return { sentence: EMPTY_SENTENCE, confident: true, reversible: null, lead: null, rest: { ...NO_REST } };
    if (commands.every((c) => c.name === '' && Array.isArray(c.assigns) && c.assigns.length > 0)) {
      return { sentence: ASSIGN_SENTENCE, confident: true, reversible: null, lead: null, rest: { ...NO_REST } };
    }
    return { sentence: UNREAD_SENTENCE, confident: false, reversible: null, lead: null, rest: { ...NO_REST } };
  }

  // The strongest effect leads. Ties keep the order of the command.
  const covered = scaffoldTwins(effects);
  let lead: Effect = effects[0] as Effect;
  let best = covered.has(lead) ? -1 : score(lead, commands);
  for (const e of effects) {
    const s = covered.has(e) ? -1 : score(e, commands);
    if (s > best) {
      best = s;
      lead = e;
    }
  }
  const leadHarm = harmOf(lead);
  const picked: Picked = pick(lead, commands);

  // Count the rest: one step per distinct target or rule, minus what is part of the lead.
  const known = new Set<string>();
  for (const e of effects) if (e.rule !== 'core.unknown_tool' && toolOf(e)) known.add(toolOf(e));
  const leadKey = clusterKey(lead);
  const leadTool = toolOf(lead);
  const clusters = new Map<string, { harm: Harm; unsure: boolean; unknown: boolean }>();
  const sameKeys = new Set<string>();
  let unknownSeen = picked.tier === 'unknown' || picked.vague;
  let failureSeen = picked.tier === 'unread';
  for (const e of effects) {
    if (e === lead || covered.has(e)) continue;
    if (isFailure(e)) failureSeen = true;
    const harm = harmOf(e);
    const key = clusterKey(e);
    if (key === leadKey && HARM_RANK[harm] <= HARM_RANK[leadHarm]) continue;
    if (e.rule === 'core.unknown_tool' && known.has(toolOf(e))) continue;
    if (e.rule === 'wrap.interpreter.plain' && (leadTool === toolOf(e) || known.has(toolOf(e)))) continue;
    if (harm === 'none' && toolOf(e) === leadTool && MOVE_TWIN.test(e.rule) && MOVE_TWIN.test(lead.rule) && e.rule.replace(MOVE_TWIN, '') === lead.rule.replace(MOVE_TWIN, '')) continue;
    if (SCRIPT_TWIN.test(e.rule) && harm === 'none' && /^script\.name|destructive_name/.test(lead.rule)) continue;
    if (lead.kind === 'secret_read' && harm === 'none' && e.kind === 'read' && PLUMBING.has(toolOf(e))) continue;
    if (lead.kind === 'secret_send' || lead.kind === 'net_send') {
      if (e.kind === 'secret_read' || e.kind === 'net_send') continue;
      if (harm === 'none' && (e.kind === 'read' || e.kind === 'run') && PLUMBING.has(toolOf(e))) continue;
      if (e.rule === 'core.unknown_tool' && (toolOf(e) === leadTool || ENV_TOOLS.has(toolOf(e)))) continue;
    }
    if (e.rule === 'core.unknown_tool' && lead.kind === 'exec_opaque' && DOWNLOAD_RUN.test(lead.rule) && DOWNLOADERS.has(toolOf(e))) continue;
    if (e.rule === 'win.ps.web_get' && lead.kind === 'exec_opaque' && DOWNLOAD_RUN.test(lead.rule)) continue;
    if (e.rule === 'win.ps.env_dump' && lead.kind === 'secret_send') continue;
    // `echo text > file` and an upload read twice are one act
    if (harm === 'none' && lead.rule.startsWith('fs.redirect.') && (e.rule === 'code.plain' || (toolOf(e) === leadTool && /^dev\.(info|view)\./.test(e.rule)))) continue;
    if (harm === 'none' && lead.kind === 'secret_send' && /\.upload$/.test(e.rule)) continue;
    if (harm === 'none' && picked.tier === 'unknown' && RUNNER_TWIN.test(e.rule)) continue;
    if (harm === 'none' && isShellWord(e) && effects.length > 2 && leadHarm !== 'none') continue;
    const unknown = isUnknownTool(e);
    if (unknown) unknownSeen = true;
    // an engine failure is counted as a step that could not be read, whatever label it carries
    const counted: Harm = isFailure(e) ? 'none' : harm;
    if (e.rule === lead.rule && harm === leadHarm && e.pathClass === lead.pathClass && e.sure === lead.sure && e.mass === lead.mass && e.target !== lead.target && !unknown && !isFailure(e)) {
      sameKeys.add(key);
      continue;
    }
    const c = clusters.get(key);
    if (c) {
      if (HARM_RANK[counted] > HARM_RANK[c.harm]) c.harm = counted;
      c.unsure = c.unsure || (e.sure !== true && !unknown && !isShellWord(e));
      c.unknown = c.unknown && unknown;
    } else {
      clusters.set(key, { harm: counted, unsure: e.sure !== true && !unknown && !isShellWord(e), unknown });
    }
  }
  const rest = { ...NO_REST, same: sameKeys.size };
  for (const c of clusters.values()) {
    if (c.harm === 'stop') rest.stop++;
    else if (c.harm === 'gray') rest.gray++;
    else if (c.unknown) rest.unknown++;
    else if (c.unsure) rest.unsure++;
    else rest.routine++;
  }

  const sentence = compose({ ...picked, harm: leadHarm }, rest);

  // Whether it can be undone. Never true with a stop, never true with a delete.
  let reversible: boolean | null = null;
  const anyStop = effects.some((e) => harmOf(e) === 'stop');
  if (anyStop) {
    const forGood = picked.undo === false || effects.some((e) => harmOf(e) === 'stop' && IRREVERSIBLE.has(e.kind));
    reversible = forGood ? false : null;
  } else if (effects.some((e) => e.kind === 'delete' || harmOf(e) === 'gray')) {
    reversible = picked.undo === false ? false : null;
  } else if (effects.every((e) => e.sure === true && (e.kind === 'read' || UNDOABLE_RULES.has(e.rule) || isShellWord(e)))) {
    reversible = true;
  }

  // Confident when the sentence stands on effects the engine was sure of, or says what it could not read.
  // A tool with no reader and an engine failure are the fallback sentences: never confident.
  const confident = !unknownSeen && !failureSeen;

  return {
    sentence,
    confident,
    reversible,
    lead: { kind: lead.kind, harm: leadHarm, rule: lead.rule, tier: picked.tier, main: picked.main, note: picked.note, generic: picked.generic },
    rest,
  };
}

/** One plain English sentence from fixed phrases only. Never invented. */
export function explain(effects: Effect[], commands: SimpleCommand[]): Explanation {
  try {
    const d = explainDetail(effects, commands);
    return { sentence: d.sentence, confident: d.confident, reversible: d.reversible };
  } catch {
    return { sentence: UNREAD_SENTENCE, confident: false, reversible: null };
  }
}
