import { describeBash, UNREAD_WARNING, type BashIntel } from './bash';
import { describeFile, type FileIntel } from './files';
import { describeGenericTool, describeMcp } from './tools';
import {
  applySafetyFloor,
  CALM_RULE_IDS,
  clampHeadline,
  IRREVERSIBLE_TEXT,
  MAX_HEADLINE,
  READ_ONLY_REASSURANCE,
  type PlainDescription,
  unknownDescription,
} from './types';

import { analyzeAct, analyzeFileWrite, analyzeShell } from '../guard/engine';
import { analyzeToolAct } from '../guard/engine/tool';
import type { Effect, EffectKind, EngineResult } from '../guard/engine/types';

export type { PlainDescription, Confidence } from './types';
export { MAX_HEADLINE } from './types';

/** The hook's declared_goal cap (hooks/dashclaw_pretool.py:511). */
const GOAL_CAP = 2000;

const FILE_LABELS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_LABELS = new Set(['Bash', 'PowerShell']);

export interface DescribeInput {
  action_type?: string | null;
  declared_goal?: string | null;
  risk_score?: number | null;
  target?: string | null;
  intel?: { bash?: BashIntel; file?: FileIntel; mcp?: { server?: string } } | null;
  /**
   * The act the guard judged, as stored on the guard decision (secret values
   * already redacted). The goal line of an MCP call carries only the tool's
   * name and that of a file write only its path, so without the act the
   * sentence cannot say what the guard saw.
   */
  act?: unknown;
  /** The guard's own server-set tags for that act (`effect_<kind>` when it found a stop). */
  evidence_flags?: unknown;
  /**
   * What the engine read when the guard decided (`_reading` on the stored
   * context, written by recordReading). With it the engine does not run again.
   */
  reading?: unknown;
}

/**
 * The longest text the engine reads while a page or a message is being built.
 * Only a decision with no stored reading gets here; the guard itself reads acts
 * of any accepted length when it decides.
 */
export const MAX_LIVE_READ = 2000;

function splitGoal(goal: string): { label: string | null; payload: string } {
  const at = goal.indexOf(': ');
  if (at <= 0) return { label: null, payload: goal };
  return { label: goal.slice(0, at), payload: goal.slice(at + 2) };
}

function route(input: DescribeInput): PlainDescription {
  const goal = (input.declared_goal || '').trim();
  if (!goal) return unknownDescription('no-goal');

  const { label, payload } = splitGoal(goal);

  // The stop hook writes prose with no label. The spec passes that prose
  // through as the sentence, because it is already plain English and it is
  // the only description of the row that exists — but passing it through is
  // NOT understanding it. Claiming 'high' and reversible:true here meant a
  // bare `rm -rf /` recorded without a label asserted "this can be undone",
  // at full confidence, about a string nothing had parsed (2026-08-11
  // pre-merge review). Nothing read it, so nothing may vouch for it.
  if (label === null) {
    return {
      headline: goal,
      warnings: [],
      confidence: 'partial',
      reversible: 'unknown',
      ruleId: 'conversation',
    };
  }

  if (SHELL_LABELS.has(label)) return describeBash(payload, input.intel?.bash);

  if (FILE_LABELS.has(label)) {
    // `target` is the authoritative path (hooks/dashclaw_pretool.py:562);
    // the goal payload is the same value but may have been truncated.
    return describeFile(label, input.target || payload, input.intel?.file);
  }

  if (label === 'MCP') return describeMcp(payload, input.intel?.mcp?.server);

  return describeGenericTool(label, payload);
}

// ── the guard engine's sentence ────────────────────────────────────────────
// The engine (app/lib/guard/engine) reads a shell command or a file write
// into effects and writes one sentence from fixed phrases. It is the thing
// that decides holds, so the card speaks with it:
//
//  - engine confident            -> its sentence is the headline;
//  - engine found a stop         -> its sentence is the headline when it has
//                                   one; when it only has its "could not
//                                   read" fallback, today's wording stays and
//                                   a fixed phrase naming the effect is put
//                                   first among the warnings (or becomes the
//                                   headline when today's wording was calm or
//                                   had nothing to say);
//  - anything else               -> today's wording, untouched.
//
// The promise is kept in both directions. Never invents: every string comes
// from the engine's fixed phrases, this module's fixed phrases, or the table
// below. Never calls a harmful act safe: on a stop the reassurance is
// removed, `reversible` can no longer be true, and the rule id leaves the
// calm set so nothing downstream reads it as routine.

/** One fixed phrase per effect kind, used only when the engine found a stop and has no sentence of its own. */
export const STOP_PHRASES: Record<EffectKind, string> = {
  delete: 'Deletes files or folders in bulk.',
  overwrite: 'Overwrites or empties files in bulk.',
  move: 'Moves a whole folder away from where it is.',
  perm: 'Changes who can read or run a whole tree of files.',
  device_write: 'Writes straight to a disk, which erases what is on it.',
  db_destroy: 'Destroys data in a database.',
  db_change: 'Changes data in a database.',
  cloud_destroy: 'Destroys something that lives in the cloud.',
  cloud_change: 'Changes something that lives in the cloud.',
  git_destroy: 'Destroys shared code history.',
  git_local: 'Throws away work in this copy of the code.',
  secret_read: 'Reads a secret.',
  secret_send: 'Sends a secret off this computer.',
  net_send: 'Sends data off this computer.',
  persist: 'Changes what runs on this computer later, without being asked.',
  guard_tamper: 'Switches off or rewires the guard that is asking you this.',
  spend: 'Spends real money.',
  system: 'Stops or shuts down this computer or a service it needs.',
  publish: 'Makes something public.',
  exec_opaque: 'Runs code that could not be read before it runs.',
  exec_remote: 'Runs code on another computer.',
  read: 'Reads information the guard treats as sensitive.',
  write: 'Writes outside the project.',
  run: 'Runs something the guard treats as dangerous.',
};

/** Shown when a stop was found and the old rule had read the act as routine. */
export const ENGINE_STOP_WARNING = 'The guard read this as something a person should see first.';

const ENGINE_FALLBACK_RE = /^i (could not|couldn't|can't|cannot) (read|tell)/i;

/** Worst first. The agent chooses the order of the steps, so that order must not decide which are named. */
const STOP_ORDER: EffectKind[] = [
  'device_write', 'db_destroy', 'cloud_destroy', 'secret_send', 'git_destroy', 'delete', 'guard_tamper', 'spend',
  'overwrite', 'move', 'exec_remote', 'exec_opaque', 'persist', 'publish', 'db_change', 'cloud_change', 'net_send', 'system',
  'perm', 'secret_read', 'git_local', 'write', 'run', 'read',
];
const STOP_RANK = new Map(STOP_ORDER.map((kind, i) => [kind, i]));

function stopPhrases(engine: EngineResult): string[] {
  const kinds = [...new Set(engine.effects.filter((e) => e?.harm === 'stop' && STOP_PHRASES[e.kind]).map((e) => e.kind))]
    .sort((a, b) => (STOP_RANK.get(a) ?? 99) - (STOP_RANK.get(b) ?? 99));
  const left = kinds.length - 3;
  return [...kinds.slice(0, 3).map((k) => STOP_PHRASES[k]), ...(left > 0 ? [`It does ${left} more thing${left > 1 ? 's' : ''} the guard would hold.`] : [])];
}

/** The engine's reading of the goal line alone: a shell command, or a path that is written. */
function readGoal(input: DescribeInput): EngineResult | null {
  const goal = (input.declared_goal || '').trim();
  if (!goal) return null;
  // The start only: describe() says so on the card for a goal at the cap.
  const { label, payload } = splitGoal(goal.slice(0, GOAL_CAP));
  if (label === null) return null;
  if (SHELL_LABELS.has(label)) {
    if (!payload.trim()) return null;
    const read = analyzeShell(payload, label === 'PowerShell' ? { shell: 'powershell' } : {});
    // A harmless start says nothing about the part that was cut off.
    return goal.length >= GOAL_CAP && read.harm !== 'stop' ? null : read;
  }
  if (FILE_LABELS.has(label)) {
    const path = (input.target || payload || '').trim();
    return path ? analyzeFileWrite(path) : null;
  }
  return null;
}

/** The engine's reading of the stored act, when the caller passed one. `known` is that reading, if it was already made. */
function readAct(act: unknown, known?: EngineResult | null): EngineResult | null {
  if (!act || typeof act !== 'object') return null;
  const kind = (act as { kind?: unknown }).kind;
  const read = known === undefined ? analyzeToolAct(act) ?? analyzeAct(act) : known;
  // The older rules know what a routine tool or web call is for ("Asks DashClaw
  // for its status"); the engine only knows it found nothing in it.
  if (read && read.harm !== 'stop' && kind !== 'shell' && kind !== 'file') return null;
  return read;
}

/**
 * The stop the guard recorded when it decided, rebuilt from its tags. Used when
 * the act cannot be read the same way again (its secrets are redacted, or it
 * was not passed): the card must still say why the act was held.
 */
function recordedStop(flags: unknown): EngineResult | null {
  if (!Array.isArray(flags) || !flags.includes('effect_stop')) return null;
  const effects: Effect[] = [];
  for (const f of flags) {
    if (typeof f !== 'string' || !f.startsWith('effect_')) continue;
    const kind = f.slice('effect_'.length);
    if (Object.prototype.hasOwnProperty.call(STOP_PHRASES, kind)) effects.push({ kind: kind as EffectKind, harm: 'stop', rule: 'recorded', sure: true });
  }
  return { parsed: true, understood: false, effects, harm: 'stop', flags: ['effect_stop'], sentence: '', confident: false, reversible: null };
}

/**
 * What the guard recorded about a stop, in fixed phrases that hold no data of
 * the action. For a reader who may not see the evidence, and for a message that
 * leaves the server.
 */
export function recordedStopPhrases(flags: unknown): string[] {
  const stop = recordedStop(flags);
  return stop ? stopPhrases(stop) : [];
}

/** Is the act longer than a page may read on the fly? Sizes are summed without copying the act. */
function actTooLong(act: unknown): boolean {
  let left = MAX_LIVE_READ;
  const walk = (v: unknown, depth: number): void => {
    if (left < 0 || depth > 6) return;
    if (typeof v === 'string') left -= v.length;
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(act, 0);
  return left < 0;
}

/** The engine's reading of what the card is about, or null. Never throws. */
function readEngine(input: DescribeInput): EngineResult | null {
  const stored = storedReading(input);
  if (stored) return stored;
  let read: EngineResult | null = null;
  try {
    // An act too long to read here says nothing about itself, so a harmless
    // goal line must not speak for it: only what the guard recorded counts.
    read = actTooLong(input.act) ? null : (readAct(input.act) ?? readGoal(input));
  } catch {
    read = null;
  }
  return read?.harm === 'stop' ? read : (recordedStop(input.evidence_flags) ?? read);
}

// ── the reading, kept with the decision ────────────────────────────────────
// Reading an act takes the engine a few milliseconds, and the approvals queue
// used to pay that for every row on every refresh. The guard now keeps what it
// read next to the decision: the sentence, whether it can be undone, and the
// few facts withEngineSentence() needs. Everything else on the card (which
// file, the older rules, the safety floor) is still worked out when it is shown.

/** The stored form. Written by the server only, always from the redacted context. */
export interface StoredReading {
  /** What was read. A reading of the goal line only speaks for that goal line. */
  from: 'act' | 'goal';
  harm: EngineResult['harm'];
  /** Kinds of the stop effects, strongest first, as in the engine's result. */
  stops: EffectKind[];
  sentence: string;
  confident: boolean;
  parsed: boolean;
  /** Absent on decisions stored before it was kept: then the older rules' caution stays. */
  understood?: boolean;
  reversible: boolean | null;
}

const MAX_STORED_SENTENCE = 2 * MAX_HEADLINE;

/**
 * Read a decision's context once, for keeping. Pass the REDACTED context: the
 * sentence can then never hold something the stored act hides. Null when the
 * engine has nothing to say. `known` is the engine's reading of exactly this act,
 * when the caller has it: the engine then does not run again. Never throws.
 */
export function recordReading(context: unknown, known?: EngineResult | null): StoredReading | null {
  if (!context || typeof context !== 'object') return null;
  try {
    const c = context as DescribeInput;
    const fromAct = readAct(c.act, known);
    const read = fromAct ?? readGoal(c);
    if (!read || typeof read.sentence !== 'string') return null;
    const stops: EffectKind[] = [];
    for (const e of read.effects) if (e?.harm === 'stop' && !stops.includes(e.kind)) stops.push(e.kind);
    return {
      from: fromAct ? 'act' : 'goal',
      harm: read.harm,
      stops,
      sentence: read.sentence.slice(0, MAX_STORED_SENTENCE),
      confident: read.confident === true,
      parsed: read.parsed === true,
      understood: read.understood === true,
      reversible: typeof read.reversible === 'boolean' ? read.reversible : null,
    };
  } catch {
    return null;
  }
}

/**
 * The stored reading that may speak for this action, for `describeAction`'s
 * `reading`. An action can name an earlier decision as its own, so a reading of
 * that decision's goal line counts only when this action has the same goal line.
 */
export function readingOf(context: unknown, declaredGoal: unknown): unknown {
  if (!context || typeof context !== 'object') return null;
  const { _reading: reading, declared_goal: goal } = context as { _reading?: Partial<StoredReading> | null; declared_goal?: unknown };
  if (!reading || typeof reading !== 'object') return null;
  return reading.from === 'act' || goal === declaredGoal ? reading : null;
}

/** The stored reading as an engine result, or null when there is none that fits this input. */
function storedReading(input: DescribeInput): EngineResult | null {
  const r = input.reading as Partial<StoredReading> | null | undefined;
  if (!r || typeof r !== 'object' || typeof r.sentence !== 'string') return null;
  if (r.harm !== 'stop' && r.harm !== 'gray' && r.harm !== 'none') return null;
  if (r.from !== 'act' && r.from !== 'goal') return null;
  const effects: Effect[] = (Array.isArray(r.stops) ? r.stops : [])
    .filter((k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(STOP_PHRASES, k))
    .map((kind) => ({ kind, harm: 'stop', rule: 'recorded', sure: true }));
  const read: EngineResult = {
    parsed: r.parsed === true,
    understood: r.understood === true,
    effects,
    harm: r.harm,
    flags: [],
    sentence: r.sentence,
    confident: r.confident === true,
    reversible: typeof r.reversible === 'boolean' && !(r.harm === 'stop' && r.reversible) ? r.reversible : null,
  };
  // The act was held for a stop the redacted copy no longer shows.
  return read.harm === 'stop' ? read : (recordedStop(input.evidence_flags) ?? read);
}

/**
 * Join today's description with the engine's reading. Pure; exported for
 * tests, which hand it engine results the live engine may not produce yet.
 */
export function withEngineSentence(desc: PlainDescription, engine: EngineResult | null): PlainDescription {
  if (!engine || typeof engine.sentence !== 'string') return desc;
  const sentence = engine.sentence.trim();
  const usable = sentence.length > 0 && !ENGINE_FALLBACK_RE.test(sentence);
  // The specifics (which file, which branch) stay shown as data under the new
  // sentence. The "nothing matched a rule I trust" detail goes with its headline.
  const detail = desc.detail !== undefined && desc.confidence !== 'unknown' ? { detail: desc.detail } : {};
  const stop = engine.harm === 'stop';
  // "There is more I can't read" is the older rules speaking for themselves. It
  // is untrue, and costs trust, when the engine read every part of the command.
  if (usable && engine.confident === true && engine.understood === true && desc.warnings.includes(UNREAD_WARNING)) {
    desc = { ...desc, warnings: desc.warnings.filter((w) => w !== UNREAD_WARNING) };
  }

  if (stop) {
    const phrases = stopPhrases(engine);
    const calm = CALM_RULE_IDS.has(desc.ruleId) || desc.warnings.includes(READ_ONLY_REASSURANCE);
    const kept = desc.warnings.filter((w) => w !== READ_ONLY_REASSURANCE);
    const reversible: boolean | 'unknown' = engine.reversible === false || desc.reversible === false ? false : 'unknown';
    if (usable) {
      return {
        headline: sentence,
        ...detail,
        warnings: kept,
        confidence: engine.confident === true ? 'high' : 'partial',
        reversible,
        ruleId: 'engine.stop',
      };
    }
    const first = phrases[0] ?? ENGINE_STOP_WARNING;
    if (calm || desc.confidence === 'unknown') {
      // Today's wording either said "relax" or said nothing. The effect is the sentence.
      return {
        headline: first,
        ...detail,
        warnings: [...phrases.slice(1), ...kept.filter((w) => !phrases.includes(w))],
        confidence: 'partial',
        reversible,
        ruleId: 'engine.stop',
      };
    }
    return {
      ...desc,
      warnings: [...phrases, ...kept.filter((w) => !phrases.includes(w))],
      confidence: desc.confidence === 'high' ? 'partial' : desc.confidence,
      reversible,
      ruleId: 'engine.stop',
    };
  }

  if (engine.confident === true && engine.parsed === true && usable) {
    // A gray effect is never announced as "reads only, changes nothing".
    const gray = engine.harm === 'gray';
    return {
      headline: sentence,
      ...detail,
      warnings: gray ? desc.warnings.filter((w) => w !== READ_ONLY_REASSURANCE) : desc.warnings,
      confidence: 'high',
      // Gray means a person may care, so "cannot be undone" from the older rules stands.
      reversible: engine.reversible === null || (gray && desc.reversible === false) ? desc.reversible : engine.reversible,
      // A calm rule keeps its id so the safety floor still withdraws a calm
      // sentence that sits next to a dangerous score.
      ruleId: !gray && CALM_RULE_IDS.has(desc.ruleId) ? desc.ruleId : 'engine',
    };
  }
  return desc;
}

/** Today's wording alone, with no engine. Kept for the rig, to compare the two. */
export function describeActionLegacy(input: DescribeInput): PlainDescription {
  return describe(input, null);
}

export function describeAction(input: DescribeInput): PlainDescription {
  return describe(input, readEngine);
}

/**
 * For a reader who may not see the evidence: the engine's sentence can name a
 * table, a file or a host, so only the recorded tags speak, in fixed phrases.
 */
export function describeRestricted(input: DescribeInput): PlainDescription {
  return describe(input, ({ evidence_flags }) => recordedStop(evidence_flags));
}

function describe(input: DescribeInput, read: ((input: DescribeInput) => EngineResult | null) | null): PlainDescription {
  let desc: PlainDescription;
  try {
    desc = route(input);
  } catch (err) {
    // A crashed sentence generator must never blank the hero surface. Worst
    // case the card degrades to exactly what it renders today.
    console.warn('[plain-language] describeAction failed:', (err as Error)?.message);
    return unknownDescription('translator-error');
  }
  if (read) {
    try {
      desc = withEngineSentence(desc, read(input));
    } catch {
      /* today's wording stands */
    }
  }

  // Silent truncation at the hook's cap means the tail is unknowable.
  // Not when the guard read the whole recorded act.
  const goal = input.declared_goal || '';
  if (goal.length >= GOAL_CAP && desc.confidence === 'high' && !(input.act && input.reading)) {
    desc = {
      ...desc,
      confidence: 'partial',
      warnings: [...desc.warnings, 'This command was too long to record in full, so I can only read the start of it.'],
    };
  }

  // clampHeadline runs last so it covers every rule and the safety floor's
  // own replacement text — nothing downstream can widen what it bounded.
  return splitPresentation(clampHeadline(applySafetyFloor(desc, input.risk_score ?? 0)));
}

/**
 * Presentation-only pass, applied after every safety rule has had its say.
 *
 * Two things travelled in `warnings` that are not warnings:
 *
 * 1. The read-rule's reassurance. "Reads only, changes nothing." rendered in
 *    the same amber, behind the same triangle, as "Work other people pushed
 *    can be lost." — so the safest action on the queue wore the alarm colour.
 *    It moves to `reassurance`. Crucially this runs AFTER describeBash's
 *    calm-eligibility filter, so a reassurance that was suppressed as
 *    unsupportable is already gone and can never be resurrected here.
 *
 * 2. The irreversibility sentence. `bash.sql.drop` and `bash.sql.delete`
 *    emit it as a warning so the fact survives when the classifier sent no
 *    reversibility at all — but when the classifier DID say `reversible:
 *    false`, the card already renders that exact sentence as its red band,
 *    and the operator read it twice in two colours. Dropped only in that
 *    case, so the no-intel path keeps its only signal.
 *
 * Neither branch can invent text: both compare against the module's own
 * fixed phrases.
 */
function splitPresentation(desc: PlainDescription): PlainDescription {
  const reassurance = desc.warnings.includes(READ_ONLY_REASSURANCE)
    ? READ_ONLY_REASSURANCE
    : undefined;

  const warnings = desc.warnings.filter(
    (w) => w !== READ_ONLY_REASSURANCE && !(desc.reversible === false && w === IRREVERSIBLE_TEXT),
  );

  if (!reassurance && warnings.length === desc.warnings.length) return desc;
  return { ...desc, warnings, ...(reassurance ? { reassurance } : {}) };
}

/**
 * The block a notification channel prepends above the exact command: the
 * sentence, then its warnings.
 *
 * Telegram and Discord both call this, so the two cards cannot drift and
 * neither can rediscover the same bug. Warnings are the point — a Telegram
 * card that said "Overwrites the shared code history on GitHub" while
 * silently dropping "Work other people pushed can be lost." withheld the one
 * line the operator needed, on the surface they actually read.
 *
 * The block is bounded so each channel can compute the room left for the
 * command underneath it by subtraction, and so a long warning list can never
 * push a message past a channel limit on its own. The headline is always
 * kept (it is already <= MAX_HEADLINE); warnings are added while they fit,
 * worst first, since that is the order the rules emit them in.
 */
const MAX_NOTIFICATION_PLAIN = MAX_HEADLINE + 500;

export function plainNotificationLines(desc: PlainDescription): string[] {
  if (desc.confidence === 'unknown') return [];
  const lines = [desc.headline];
  let used = desc.headline.length;

  // The approvals card renders irreversibility as a red band above the
  // sentence. A chat message has no band, so it has to be said in words or
  // the operator reading Telegram is told strictly less than the operator
  // reading the dashboard — and this is the one fact most worth telling.
  // Worst first. The sql rules also carry this sentence as a warning when no
  // classifier reversibility arrived, so the warning list is filtered to keep
  // it from being said twice.
  const body = [
    // The guard engine's own sentence can already end with it.
    ...(desc.reversible === false && !desc.headline.includes(IRREVERSIBLE_TEXT) ? [IRREVERSIBLE_TEXT] : []),
    ...desc.warnings.filter((w) => w !== IRREVERSIBLE_TEXT),
    // A reassurance is the least urgent thing here, so it goes last and is
    // the first casualty of the budget.
    ...(desc.reassurance ? [desc.reassurance] : []),
  ];

  for (const line of body) {
    if (used + 1 + line.length > MAX_NOTIFICATION_PLAIN) break;
    lines.push(line);
    used += 1 + line.length;
  }
  return lines;
}
