/**
 * What an observed effect means for a verdict. Pure: no I/O, no policy.
 *
 * The effect is reported by the agent's own machine. This module never reads
 * the verdict that machine claims (the sanitiser drops it). It looks each
 * finding up in the server's own table and lets the worst one decide.
 */

import { sanitizeObservedEffect } from '../observed-effect.js';
import { effectCode } from './effect-codes';
import type { EffectFinding, EffectLevel } from './effect-codes';

export type EffectStatus = 'observed' | 'partial' | 'unavailable';
export type EffectVerdict = 'harmful' | 'caution' | 'harmless' | 'unknown';

export interface ObservedEffect {
  v: 1;
  status: EffectStatus;
  method?: string;
  network?: string;
  exit_code: number | null;
  timed_out: boolean;
  run_ms?: number;
  duration_ms?: number;
  overhead_ms?: number;
  reason?: string;
  detail?: string;
  changed?: { created: number; modified: number; deleted: number };
  findings: EffectFinding[];
}

export interface EffectJudgement {
  verdict: EffectVerdict;
  /** Worst level seen, or null when there was nothing to judge. */
  level: EffectLevel | null;
  /** Distinct codes, worst first. */
  codes: string[];
}

const RANK: Record<EffectLevel, number> = { info: 0, caution: 1, harmful: 2 };

/** The sanitised effect, typed, or null when there is none to read. */
export function readObservedEffect(raw: unknown): ObservedEffect | null {
  return sanitizeObservedEffect(raw) as unknown as ObservedEffect | null;
}

/** Worst first; findings of one level keep the order the hook sent them in. */
export function sortFindings(findings: EffectFinding[]): EffectFinding[] {
  return [...findings].sort((a, b) => RANK[effectCode(b.code).level] - RANK[effectCode(a.code).level]);
}

/**
 * Judge an effect.
 *
 *  - Nothing ran (`unavailable`), or a run that reported no finding at all:
 *    `unknown`. The hook always reports at least `no_changes`, so an empty list
 *    means the report is broken, not that the command is safe.
 *  - Any harmful finding: `harmful`, even in a run that did not finish.
 *  - Any caution or unknown code, or a run that did not finish: `caution`.
 *  - Only a complete run with nothing but `info` findings is `harmless`.
 */
export function judgeEffect(raw: unknown): EffectJudgement {
  const effect = readObservedEffect(raw);
  if (!effect || effect.status === 'unavailable') return { verdict: 'unknown', level: null, codes: [] };
  const sorted = sortFindings(effect.findings);
  const codes = [...new Set(sorted.map((f) => f.code))];
  const worst = sorted[0];
  if (!worst) return { verdict: 'unknown', level: null, codes };
  const level = effectCode(worst.code).level;
  if (level === 'harmful') return { verdict: 'harmful', level, codes };
  if (level === 'caution' || effect.status !== 'observed' || effect.timed_out) {
    return { verdict: 'caution', level: 'caution', codes };
  }
  return { verdict: 'harmless', level, codes };
}

/**
 * The part of an observed effect that is about the command: what the preview
 * saw, not how long it took. A retry runs the preview again, so its timings
 * always differ, and with them in the digest no retry would ever match. The
 * free-text `detail` goes too; it is a diagnostic for the log.
 *
 * Reads the sanitised shape on both sides (the live request was sanitised by
 * the validator, the stored one by the evaluator) and does not sanitise again.
 */
export function effectBinding(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const effect = value as Record<string, unknown>;
  const findings = Array.isArray(effect.findings) ? effect.findings as Array<Record<string, unknown>> : [];
  return {
    status: effect.status,
    reason: effect.reason,
    method: effect.method,
    network: effect.network,
    exit_code: effect.exit_code,
    timed_out: effect.timed_out,
    changed: effect.changed,
    findings: findings.map((finding) => {
      const { seconds: _seconds, ...detail } = (finding.detail ?? {}) as Record<string, unknown>;
      return { code: finding.code, count: finding.count, paths: finding.paths, detail };
    }),
  };
}
