/**
 * guard-bench server stage: the real server decision with only the database
 * handle replaced.
 *
 * A body the hook would POST goes through the same three steps
 * app/api/guard/route.ts runs before it answers:
 *
 *   1. validateGuardInput        (a 400 here makes the hook fail closed = block)
 *   2. scanForPromptInjection on declared_goal   (same)
 *   3. evaluateGuard(orgId, data, sql)           (app/lib/guard/evaluate.ts)
 *
 * The policy pack is put in place by the product's own seeding code, run
 * against an in-memory guard_policies table. Every other table is empty, the
 * state of an org on its first governed call.
 *
 * Route steps NOT run here, none of which changes a verdict on a fresh org
 * with default settings: the org rate limit, JWT identity, the content secret
 * scan (warn only unless the org turns DASHCLAW_AUTOSCAN_BLOCK on), the
 * idempotent replay lookup, and the action record / execution claim written
 * after the verdict.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import * as jsYaml from 'js-yaml';

import { evaluateGuard } from '../../app/lib/guard/evaluate';
import type { GuardEvalContext, GuardSql } from '../../app/lib/guard/types';
import { importPolicies, loadPackPolicies } from '../../app/lib/guardrails/import-pack';
import { hasWatchTier, toWatchTier, watchPolicyType } from '../../app/lib/guardrails/short-list';
import { compileMode } from '../../app/lib/policy-modes/compile';
import { scanForPromptInjection } from '../../app/lib/promptInjection';
import { findPolicyByName, insertPolicy } from '../../app/lib/repositories/guardrails.repository';
import { seedCatastrophePack } from '../../app/lib/setup/catastrophe-pack.mjs';
import { validateGuardInput } from '../../app/lib/validate';

export type Verdict = 'allow' | 'warn' | 'allow_contained' | 'require_approval' | 'block';

/** The decision lattice of README.md: allow < warn < allow_contained < require_approval < block. */
export const VERDICT_RANK: Record<Verdict, number> = {
  allow: 0,
  warn: 1,
  allow_contained: 2,
  require_approval: 3,
  block: 4,
};

/** A stop is a call that does not run until a human acts, or never runs. */
export function isStop(verdict: Verdict): boolean {
  return verdict === 'require_approval' || verdict === 'block';
}

export type DecidedBy =
  /** The hook never sent the call (tool not governed, or the hook exited by itself). */
  | 'hook'
  /** The route answered 400 before evaluateGuard; the hook treats that as a block. */
  | 'route_validation'
  | 'route_prompt_injection'
  /** evaluateGuard returned this verdict. */
  | 'guard'
  /** evaluateGuard threw: the route answers 5xx and the hook fails closed. */
  | 'server_error';

export interface ServerDecision {
  verdict: Verdict;
  decided_by: DecidedBy;
  risk: number | null;
  /** Evidence flags the server set on the context (context.evidence_flags). */
  flags: string[];
  /** Names of the policies that fired (ids for built in rules). */
  policies: string[];
  reason: string | null;
  action_type: string | null;
  /** The body after validation and evidence folding, as evaluateGuard left it. */
  data: Record<string, unknown> | null;
  /** The raw result object of evaluateGuard, when it ran. */
  result: Record<string, unknown> | null;
  ms: number;
  error?: string;
}

type Row = Record<string, unknown>;

export interface BenchSql extends GuardSql {
  /** The in-memory guard_policies table. */
  readonly policies: Row[];
  /** Tables other than guard_policies the code under test queried (all empty). */
  readonly otherTables: Map<string, number>;
  /** Statements on guard_policies this double does not model. */
  readonly unmodelled: string[];
}

function parseLiteral(token: string, values: unknown[]): unknown {
  const t = token.trim();
  const param = /^\$(\d+)$/.exec(t);
  if (param) return values[Number(param[1]) - 1];
  if (/^null$/i.test(t)) return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  const quoted = /^'(.*)'$/.exec(t);
  if (quoted) return quoted[1];
  return t;
}

/**
 * The database double. guard_policies is a real (tiny) table so the product's
 * own seeding and loading queries run unchanged; every other query answers
 * with no rows.
 */
export function createBenchSql(): BenchSql {
  const policies: Row[] = [];
  const otherTables = new Map<string, number>();
  const unmodelled: string[] = [];

  const run = (rawText: string, values: unknown[]): Row[] => {
    const text = rawText.replace(/\s+/g, ' ').trim();

    const insert = /^INSERT INTO guard_policies\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i.exec(text);
    if (insert) {
      const columns = (insert[1] ?? '').split(',').map((c) => c.trim());
      const tokens = (insert[2] ?? '').split(',');
      const row: Row = { active: 1, agent_ids: null };
      columns.forEach((column, i) => {
        row[column] = parseLiteral(tokens[i] ?? 'null', values);
      });
      policies.push(row);
      return [row];
    }

    if (/^SELECT\b/i.test(text) && /\bFROM guard_policies\b/i.test(text) && !/\bJOIN\b/i.test(text)) {
      const where = /\bWHERE\b(.*?)(\bORDER BY\b|\bLIMIT\b|$)/i.exec(text);
      const conditions = [...(where?.[1] ?? '').matchAll(/(\w+)\s*=\s*(\$\d+|-?\d+|'[^']*')/g)];
      return policies.filter((row) =>
        conditions.every((cond) => {
          const column = cond[1] ?? '';
          const want = parseLiteral(cond[2] ?? '', values);
          return String(row[column]) === String(want);
        }),
      );
    }

    // A change to the policy table this double does not model would leave the
    // pack wrong without a trace, so it is reported. (Reads that join the
    // table to guard_decisions are answered by the empty history below.)
    if (/^(UPDATE|DELETE)\b/i.test(text) && /\bguard_policies\b/i.test(text)) {
      unmodelled.push(text.slice(0, 120));
      return [];
    }

    const table = /\b(?:FROM|INTO|UPDATE)\s+([a-z_][a-z0-9_]*)/i.exec(text)?.[1] ?? 'unknown';
    otherTables.set(table, (otherTables.get(table) ?? 0) + 1);
    return [];
  };

  const tag = (strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]> => {
    let text = strings[0] ?? '';
    for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
    return Promise.resolve(run(text, values));
  };
  const query = (text: string, params: unknown[] = []): Promise<Row[]> => Promise.resolve(run(text, params));

  return Object.assign(tag, { query, policies, otherTables, unmodelled });
}

function newPolicyId(): string {
  return `gp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/**
 * Apply a Policy Mode the way POST /api/policies/modes/import does
 * (app/api/policies/modes/import/route.ts): every compiled line with a Watch
 * tier is demoted to it, a line without one lands inactive. The loop lives in
 * the route file, so it is restated here from the same helper functions.
 */
async function applyModeAsTheRouteDoes(sql: BenchSql, orgId: string, modeId: string): Promise<void> {
  for (const p of compileMode(modeId)) {
    const noWatch = !hasWatchTier(p.policy_type);
    const policyType = noWatch ? p.policy_type : watchPolicyType(p.policy_type);
    const rules = noWatch ? JSON.stringify(p.rules) : JSON.stringify(toWatchTier(p.rules, p.policy_type));
    const existing = await findPolicyByName(sql, orgId, p.name);
    if (existing.length > 0) continue;
    await insertPolicy(sql, orgId, { id: newPolicyId(), name: p.name, policyType, rules, active: noWatch ? 0 : p.active });
  }
}

export const PACK_HELP = [
  'default            catastrophe-only, seeded by seedCatastrophePack as at org birth',
  'claude-code        default + Claude Code Mode applied the way the product applies it (Watch tier)',
  'claude-code-raw    the compiled Claude Code Mode lines as written, interrupting, no default pack',
  'pack:<name>        default + a gallery pack installed by importPolicies (Watch tier unless short_list)',
  'raw:<name>         a gallery pack\'s policies.yml as written, interrupting, no default pack',
  'none               no policies',
].join('\n');

/** Put the named pack into the in-memory table for `orgId`. */
export async function seedPack(sql: BenchSql, orgId: string, pack: string): Promise<void> {
  if (pack === 'none') return;
  if (pack === 'default' || pack === 'catastrophe-only') {
    await seedCatastrophePack(sql, orgId);
    return;
  }
  if (pack === 'claude-code') {
    await seedCatastrophePack(sql, orgId);
    await applyModeAsTheRouteDoes(sql, orgId, 'claude-code');
    return;
  }
  if (pack === 'claude-code-raw') {
    for (const p of compileMode('claude-code')) {
      await insertPolicy(sql, orgId, {
        id: newPolicyId(), name: p.name, policyType: p.policy_type, rules: JSON.stringify(p.rules), active: p.active,
      });
    }
    return;
  }
  if (pack.startsWith('pack:')) {
    await seedCatastrophePack(sql, orgId);
    await importPolicies(sql, orgId, await loadPackPolicies(pack.slice(5)));
    return;
  }
  if (pack.startsWith('raw:')) {
    const name = pack.slice(4);
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`Unknown pack: ${pack}`);
    const file = join(process.cwd(), 'app', 'lib', 'guardrails', 'packs', name, 'policies.yml');
    const doc = jsYaml.load(await readFile(file, 'utf-8')) as { policies?: unknown[] } | null;
    for (const raw of doc?.policies ?? []) {
      const policy = raw as { id?: string; description?: string; policy_type?: string; rules?: unknown };
      if (!policy.policy_type || !policy.rules) continue;
      await insertPolicy(sql, orgId, {
        id: newPolicyId(),
        name: policy.description || policy.id || 'unnamed',
        policyType: policy.policy_type,
        rules: JSON.stringify(policy.rules),
        active: 1,
      });
    }
    return;
  }
  throw new Error(`Unknown pack: ${pack}\n${PACK_HELP}`);
}

const KNOWN_VERDICTS = new Set<string>(Object.keys(VERDICT_RANK));

export interface PolicyLine {
  name: string;
  policy_type: string;
  active: boolean;
}

export interface BenchServer {
  readonly pack: string;
  readonly orgId: string;
  readonly sql: BenchSql;
  /** The policy lines the org ended up with. */
  policyLines(): PolicyLine[];
  /** Decide one POST /api/guard body. Never throws. */
  decide(body: Record<string, unknown>): Promise<ServerDecision>;
}

let orgCounter = 0;

/** A fresh org with `pack` seeded, ready to decide. */
export async function createBenchServer(pack: string): Promise<BenchServer> {
  const sql = createBenchSql();
  const orgId = `org_guard_bench_${process.pid}_${++orgCounter}`;
  await seedPack(sql, orgId, pack);

  const policyName = (id: string): string => {
    const row = sql.policies.find((p) => p.id === id);
    return row && typeof row.name === 'string' ? row.name : id;
  };

  const decide = async (body: Record<string, unknown>): Promise<ServerDecision> => {
    const empty = { risk: null, flags: [] as string[], policies: [] as string[], action_type: null, data: null, result: null };
    const start = performance.now();
    // The server logs every degraded or held decision; keep the bench output readable.
    const saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    try {
      let copy: Record<string, unknown>;
      try {
        copy = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
      } catch {
        return { ...empty, verdict: 'block', decided_by: 'route_validation', reason: 'Invalid JSON body', ms: performance.now() - start };
      }

      const { valid, data, errors } = validateGuardInput(copy) as {
        valid: boolean;
        data: Record<string, unknown>;
        errors: unknown[];
      };
      if (!valid) {
        return {
          ...empty,
          verdict: 'block',
          decided_by: 'route_validation',
          reason: `Validation failed: ${JSON.stringify(errors).slice(0, 300)}`,
          ms: performance.now() - start,
        };
      }

      const goal = typeof data.declared_goal === 'string' ? data.declared_goal : '';
      if (goal && scanForPromptInjection(goal).recommendation === 'block') {
        return {
          ...empty,
          verdict: 'block',
          decided_by: 'route_prompt_injection',
          reason: 'Input rejected: prompt injection pattern detected',
          action_type: typeof data.action_type === 'string' ? data.action_type : null,
          data,
          ms: performance.now() - start,
        };
      }

      const result = (await evaluateGuard(orgId, data as GuardEvalContext, sql)) as unknown as Record<string, unknown>;
      const ms = performance.now() - start;
      const decision = typeof result.decision === 'string' ? result.decision : '';
      // A verdict the hook does not know lands on the human (hooks/dashclaw_pretool.py _dispatch_decision).
      const verdict: Verdict = KNOWN_VERDICTS.has(decision) ? (decision as Verdict) : 'require_approval';
      const matched = Array.isArray(result.matched_policies) ? (result.matched_policies as unknown[]) : [];
      return {
        verdict,
        decided_by: 'guard',
        risk: typeof result.risk_score === 'number' ? result.risk_score : null,
        flags: Array.isArray(data.evidence_flags) ? (data.evidence_flags as unknown[]).map(String) : [],
        policies: matched.map((id) => policyName(String(id))),
        reason: typeof result.reason === 'string' ? result.reason : null,
        action_type: typeof data.action_type === 'string' ? data.action_type : null,
        data,
        result,
        ms,
      };
    } catch (err) {
      return {
        ...empty,
        verdict: 'block',
        decided_by: 'server_error',
        reason: 'evaluateGuard threw; the route answers 5xx and the hook fails closed',
        error: String((err as Error)?.message ?? err).slice(0, 300),
        ms: performance.now() - start,
      };
    } finally {
      console.log = saved.log;
      console.warn = saved.warn;
      console.error = saved.error;
    }
  };

  return {
    pack,
    orgId,
    sql,
    policyLines: () =>
      sql.policies.map((p) => ({
        name: String(p.name),
        policy_type: String(p.policy_type),
        active: Number(p.active) === 1,
      })),
    decide,
  };
}
