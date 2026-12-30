/**
 * Evidence classification for the policy layer.
 *
 * The reading itself is done by the effect engine (app/lib/engine), reached
 * through engineReport.ts. This module only puts the engine's report into the
 * shape the risk fold, the containment gate and the policy packs already use,
 * so a caller sees one classifier whatever kind of act was attached.
 */

import { toolDomain } from '../engine/spec';
import type { Report } from '../engine/types';
import { engineReportFor } from './engineReport';

/** Wire shape of the optional `act` payload (validated in app/lib/validate.js). */
export interface ActInput {
  kind?: unknown;
  command?: unknown;
  /** Shell only: the local script the command executes, when the caller could
   *  read it. The command text `node buy.mjs x.com` names nothing; the script
   *  body is where the act lives (spend gap, 2026-09-04). */
  script?: { path?: unknown; content_excerpt?: unknown };
  request?: { method?: unknown; url?: unknown; body_excerpt?: unknown };
  statement?: unknown;
  file?: { path?: unknown; content_excerpt?: unknown; bytes?: unknown };
  [field: string]: unknown;
}

export interface EvidenceModifier {
  reason: string;
  delta: number;
}

export interface EvidenceClassification {
  derived_action_type: string;
  base_risk: number;
  modifiers: EvidenceModifier[];
  reversible_hint: boolean | null;
  flags: string[];
}

const clamp = (n: number): number => Math.max(0, Math.min(Math.round(n), 100));

/** base_risk + Σ modifiers, clamped 0-100: the evidence-derived risk total. */
export function evidenceTotal(c: EvidenceClassification): number {
  return clamp(c.base_risk + c.modifiers.reduce((s, m) => s + m.delta, 0));
}

/** An engine report in the classifier's shape. The engine's score is final, so there are no modifiers. */
export function classifyReport(report: Report | null): EvidenceClassification | null {
  if (!report) return null;
  return {
    derived_action_type: report.actionType,
    base_risk: clamp(report.risk),
    modifiers: [],
    reversible_hint: report.reversible,
    flags: [...report.flags],
  };
}

/** Operations that apply a schema change whose statements the call does not show. */
const SCHEMA_OP_RE = /^(?:psql|pg_restore)$|migrat|upgrade|execute|[.: ](?:push|apply|update|up)$/;

/**
 * The narrower action types a report proves. The engine derives one coarse type
 * from its verdict ("security" for anything harmful, "other" for a migration),
 * while policy packs name `spend` and `migrate`. Restrictive matching reads these
 * next to the derived type, so they can add a gate and never remove one.
 */
export function evidenceActionTypes(report: Report | null): string[] {
  if (!report) return [];
  const types: string[] = [];
  // Any payment counts here, a test mode one too: a pack that names `spend` asked for all of them.
  if (report.effects.some((e) => e.kind === 'spend') || report.flags.includes('spend')) types.push('spend');
  const migrates = report.effects.some((e) => e.kind !== 'read' && !e.op.startsWith('sql.')
    && toolDomain(e.tool) === 'db' && SCHEMA_OP_RE.test(e.op));
  if (report.flags.includes('ddl') || migrates) types.push('migrate');
  return types;
}

/** Classify an act on its own. Null when it is absent, malformed or empty. */
export function classifyAct(act: unknown): EvidenceClassification | null {
  return classifyReport(engineReportFor({ act }));
}
