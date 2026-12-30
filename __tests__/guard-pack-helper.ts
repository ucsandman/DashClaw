import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as jsYaml from 'js-yaml';
import { __resetGuardCaches, evaluateGuard } from '@/lib/guard.js';
import { hasWatchTier, toWatchTier, watchPolicyType } from '@/lib/guardrails/short-list';

/**
 * Runs the real evaluateGuard against a pack as an install stores it. The test
 * file mocks webhooks, llm and settings, as the other evaluateGuard suites do.
 */
export interface PackPolicy { id: string; description: string; policy_type: string; rules: Record<string, unknown> }
export interface Verdict {
  decision: string; risk_score: number; matched_policies: string[]; reasons: string[]; warnings: string[];
  engine?: {
    verdict: 'allow' | 'warn' | 'hold'; rules: string[]; explain: string; confident: boolean;
    reversible: boolean | null; read_by?: 'client';
  };
}

export function loadPack(id: string): PackPolicy[] {
  const file = join(process.cwd(), 'app/lib/guardrails/packs', id, 'policies.yml');
  return (jsYaml.load(readFileSync(file, 'utf-8')) as { policies: PackPolicy[] }).policies;
}

/** The rows an install creates: a line without `short_list` lands in Watch. */
export function installed(id: string) {
  return loadPack(id).map((p) => {
    const watch = p.rules.short_list !== true && hasWatchTier(p.policy_type);
    return {
      id: p.id,
      name: p.description,
      policy_type: watch ? watchPolicyType(p.policy_type) : p.policy_type,
      rules: JSON.stringify(watch ? toWatchTier(p.rules, p.policy_type) : p.rules),
    };
  });
}

/** Policy rows are keyed on the query text, so they never depend on query order. */
export async function guard(rows: unknown[], context: Record<string, unknown>, onQuery?: (text: string, values: unknown[]) => void): Promise<Verdict> {
  __resetGuardCaches();
  const answer = (text: string, values: unknown[]) => {
    onQuery?.(text, values);
    return /\bfrom\s+guard_policies\b/i.test(text) ? rows : [];
  };
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => answer(strings.join('?'), values),
    { query: async (text: string, values: unknown[] = []) => answer(text, values) },
  );
  const result = await evaluateGuard(
    'org_packs',
    { action_type: 'other', agent_id: 'agent', ...context } as Parameters<typeof evaluateGuard>[1],
    sql as unknown as Parameters<typeof evaluateGuard>[2],
  );
  return result as unknown as Verdict;
}

export const stops = (v: Verdict) => v.decision === 'require_approval' || v.decision === 'block';
