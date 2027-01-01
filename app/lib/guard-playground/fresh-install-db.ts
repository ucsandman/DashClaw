/**
 * An in-memory stand-in for the database of a brand-new install, shaped as the
 * GuardSql client evaluateGuard reads through.
 *
 * A new org starts with exactly one populated guard table: guard_policies,
 * holding the default pack (scripts/auto-migrate.mjs seeds it at org birth).
 * Settings, history, risk templates, plans, grants and calibration state are
 * all empty. That is the whole model here: a read of guard_policies answers
 * with the pack rows, every other read answers with no rows.
 *
 * There is no connection behind this object, so nothing an anonymous
 * playground call does can reach an operator's tables. Writes are refused
 * outright and counted, so a future engine change that starts writing on the
 * simulate path fails loudly here instead of silently doing nothing.
 */

import type { GuardSql, PolicyRow } from '../guard/types';

export class PlaygroundWriteRefused extends Error {
  constructor(statement: string) {
    super(`guard playground is read-only; refused: ${statement.trim().slice(0, 80)}`);
    this.name = 'PlaygroundWriteRefused';
  }
}

export interface FreshInstallStats {
  /** Read statements answered. */
  reads: number;
  /** Reads of guard_policies, i.e. times the engine was handed the pack. */
  policyReads: number;
  /** Statements refused because they were not plain reads. */
  writesRefused: number;
}

export interface FreshInstallDb {
  sql: GuardSql;
  stats: FreshInstallStats;
}

const LEADING_NOISE_RE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/;
const READ_HEAD_RE = /^(?:select|with)\b/i;
// A data-modifying CTE starts with WITH; catch it by its verb. (DDL cannot
// start with SELECT or WITH, so the head check above already refuses it.)
const WRITE_VERB_RE = /\b(?:insert\s+into|update\s+[\w."]+\s+set|delete\s+from)\b/i;

function isPlainRead(statement: string): boolean {
  const body = statement.replace(LEADING_NOISE_RE, '');
  return READ_HEAD_RE.test(body) && !WRITE_VERB_RE.test(body);
}

export function createFreshInstallDb(policies: PolicyRow[]): FreshInstallDb {
  const stats: FreshInstallStats = { reads: 0, policyReads: 0, writesRefused: 0 };

  const answer = (statement: string): Record<string, unknown>[] => {
    if (!isPlainRead(statement)) {
      stats.writesRefused += 1;
      throw new PlaygroundWriteRefused(statement);
    }
    stats.reads += 1;
    if (/\bguard_policies\b/i.test(statement)) {
      stats.policyReads += 1;
      // Fresh copies: the engine caches and may annotate what it is handed.
      return policies.map((p) => ({ ...p }));
    }
    return [];
  };

  // Promise.resolve().then keeps a refusal a rejected promise (never a
  // synchronous throw), which is how a real client reports a failed statement.
  const tagged = (strings: TemplateStringsArray, ..._values: unknown[]) =>
    Promise.resolve().then(() => answer(strings.join('?')));
  const sql = Object.assign(tagged, {
    query: (text: string, _params?: unknown[]) => Promise.resolve().then(() => answer(text)),
  }) as GuardSql;

  return { sql, stats };
}
