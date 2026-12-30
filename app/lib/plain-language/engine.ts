/**
 * Plain language from the effect engine's own explanation.
 *
 * The engine already wrote the sentence when it judged the call, so the card,
 * the notifications and the decision page all repeat that one sentence instead
 * of reading the command a second time. This module only shapes it. It imports
 * nothing from the engine: client components and the demo middleware use it
 * with a stored card.
 */

import { type PlainDescription, READ_ONLY_REASSURANCE, UNKNOWN_HEADLINE } from './types';

/** What the guard returns, stores and shows from an engine report. */
export interface EngineCard {
  verdict: 'allow' | 'warn' | 'hold';
  /** Rubric class codes with a short detail: "H1.cwd", "G.local". */
  rules: string[];
  /** One plain English sentence. */
  explain: string;
  /** True when every part of the call was read and has a phrase. */
  confident: boolean;
  /** false when something cannot be taken back, null when unknown. */
  reversible: boolean | null;
  /** Set when the hook on the agent's computer saw harm that the server's masked copy does not show. */
  read_by?: 'client';
}

/**
 * How much of the call was a plain read. 'reads_only': every step reads local
 * data. 'unread': no step was understood. null: anything else, or not recorded.
 */
export type EngineReading = 'reads_only' | 'unread' | null;

interface ReasonClass {
  /** Short name of the class, shown as the reason on the approval card. */
  label: string;
  /** What approving can cost. A fixed phrase, never built from command text. */
  consequence: string;
}

/** Why an action was held, by rubric class (docs/guard-engine/rubric.md). */
const REASON_CLASSES: Readonly<Record<string, ReasonClass>> = {
  H1: { label: 'Destroys files', consequence: 'Deleted files do not go to the Recycle Bin.' },
  H2: { label: 'Destroys database data', consequence: 'Data that is not backed up is gone for good.' },
  H3: { label: 'Destroys cloud or infrastructure', consequence: 'Whatever depends on this stops working.' },
  H4: { label: 'Destroys shared git history', consequence: 'Work other people pushed can be lost.' },
  H5: { label: 'Exposes secrets', consequence: 'Anyone who sees these secrets can use them.' },
  H6: { label: 'Changes the guard or startup files', consequence: 'This can change what runs on this computer without asking.' },
  H7: { label: 'Spends real money', consequence: 'This spends real money.' },
  H8: { label: 'Runs code nobody has reviewed', consequence: 'You are approving code that nobody has read.' },
  H9: { label: 'Disrupts a machine or service', consequence: 'A machine or service can go offline.' },
  H10: { label: 'Exposes or locks out access', consequence: 'This can open private things to others or lock you out.' },
};

const UNREAD_WARNING = "There is more in this action that I can't read. Check it below before approving.";

/** Shown with every sentence the server could not confirm itself. */
export const READ_BY_CLIENT = "This was read on the agent's computer. The server only got a masked or shortened copy and cannot confirm it.";

const RULE_RE = /^(H\d{1,2})(?:\.|$)/;

/** Reason classes of a held action. Empty when the engine did not hold it. */
export function engineReasonClasses(
  card: EngineCard | null | undefined,
): Array<{ code: string; label: string; consequence: string }> {
  if (!card || card.verdict !== 'hold') return [];
  const out: Array<{ code: string; label: string; consequence: string }> = [];
  for (const rule of card.rules) {
    const code = RULE_RE.exec(rule)?.[1];
    const known = code ? REASON_CLASSES[code] : undefined;
    if (code && known && !out.some((c) => c.code === code)) out.push({ code, ...known });
  }
  return out;
}

/** Reads a stored or returned card back. Null unless it has the shape this module needs. */
export function asEngineCard(value: unknown): EngineCard | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.verdict !== 'allow' && v.verdict !== 'warn' && v.verdict !== 'hold') return null;
  return {
    verdict: v.verdict,
    rules: Array.isArray(v.rules) ? v.rules.filter((r): r is string => typeof r === 'string') : [],
    explain: typeof v.explain === 'string' ? v.explain : '',
    confident: v.confident === true,
    reversible: typeof v.reversible === 'boolean' ? v.reversible : null,
    ...(v.read_by === 'client' ? { read_by: 'client' as const } : {}),
  };
}

/** The reading stored next to a card. */
export function asEngineReading(value: unknown): EngineReading {
  const reading = value && typeof value === 'object' ? (value as Record<string, unknown>).reading : null;
  return reading === 'reads_only' || reading === 'unread' ? reading : null;
}

/**
 * How to name the action's reversibility next to its risk. Null when the engine
 * has nothing to add to what the caller declared. A held action is never
 * reported as reversible, whatever the agent said about it.
 */
export function engineReversibility(card: EngineCard | null | undefined): string | null {
  if (!card) return null;
  if (card.reversible === false) return 'irreversible';
  return card.verdict === 'hold' ? 'may not be reversible' : null;
}

/** The opt in pack that holds every call the engine calls harmful. */
export const HARMFUL_EFFECTS_PACK = 'Hold every harmful effect';

/**
 * True for a harmful call that ran because no installed policy holds its class.
 * A new install stops only catastrophes, so this is how an owner sees what the
 * wider pack would have stopped. A plan grant is a person's yes, not a gap.
 */
export function heldByWiderPack(card: EngineCard | null | undefined, decision: unknown, planGranted = false): boolean {
  return card?.verdict === 'hold' && (decision === 'allow' || decision === 'warn') && !planGranted;
}

export interface EngineReadingHints {
  /** What the engine recorded about the steps of the call. */
  reading?: EngineReading;
  /** True when the hook's own classifier also called this a read. */
  readIntent?: boolean;
}

/**
 * The engine's sentence as a description.
 *
 * A held action is never called reversible, never gets the reassurance, and is
 * never silent: even when part of it could not be read, the harmful part was.
 * The reassurance needs two readers to agree: the engine saw nothing but local
 * reads, and the hook called the command a read. "Allowed" is not enough, a
 * harmless write is allowed too.
 */
export function describeEngine(card: EngineCard, hints: EngineReadingHints = {}): PlainDescription {
  const sentence = card.explain.trim();
  const held = card.verdict === 'hold';

  if (!sentence || (!held && hints.reading === 'unread')) {
    return {
      headline: UNKNOWN_HEADLINE,
      detail: sentence || 'Read the action below, or ask someone who reads code before approving.',
      warnings: [],
      confidence: 'unknown',
      reversible: card.reversible === false ? false : 'unknown',
      ruleId: 'engine.unread',
    };
  }

  const calm = card.verdict === 'allow' && card.confident && hints.reading === 'reads_only' && hints.readIntent === true;
  const warnings = [
    ...(card.confident || card.read_by === 'client' ? [] : [UNREAD_WARNING]),
    ...engineReasonClasses(card).map((c) => c.consequence),
    ...(card.read_by === 'client' ? [READ_BY_CLIENT] : []),
    ...(calm ? [READ_ONLY_REASSURANCE] : []),
  ];
  return {
    headline: sentence,
    warnings,
    confidence: card.confident && card.read_by !== 'client' ? 'high' : 'partial',
    reversible: card.reversible === false ? false : held ? 'unknown' : card.reversible ?? 'unknown',
    ruleId: held ? 'engine.hold' : card.verdict === 'warn' ? 'engine.warn' : calm ? 'engine.read' : 'engine.allow',
  };
}
