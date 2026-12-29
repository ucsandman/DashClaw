/**
 * Runs hook-built guard contexts through the real evaluateGuard and the real
 * describeAction. Not a test: scripts/guard-bench.mjs starts it with
 * GUARD_BENCH_IN, GUARD_BENCH_OUT and GUARD_BENCH_PACK set. Only the SQL handle and the
 * network side modules the unit tests already mock are stubbed.
 */
import { it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as jsYaml from 'js-yaml';

vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: vi.fn() }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { evaluateGuard } from '@/lib/guard.js';
import { validateGuardInput } from '@/lib/validate.js';
import { scanForPromptInjection } from '@/lib/promptInjection';
import { compileMode } from '@/lib/policy-modes/compile';
import { describeAction, type DescribeInput } from '@/lib/plain-language';

interface HookRow {
  id: string;
  governed: boolean;
  matched: boolean;
  context?: Record<string, unknown>;
}
interface PackPolicy {
  name?: string;
  description?: string;
  policy_type: string;
  rules: Record<string, unknown>;
}

function packRows(pack: string) {
  const policies: PackPolicy[] =
    pack === 'claude-code'
      ? (compileMode('claude-code') as unknown as PackPolicy[])
      : (
          jsYaml.load(
            readFileSync(join(process.cwd(), 'app/lib/guardrails/packs/catastrophe-only/policies.yml'), 'utf-8'),
          ) as { policies: PackPolicy[] }
        ).policies;
  return policies.map((p, i) => ({
    id: `gp_pack_${i}`,
    name: p.name ?? p.description,
    policy_type: p.policy_type,
    rules: JSON.stringify(p.rules),
  }));
}

/** SQL stub keyed on query text, so policy rows never depend on query order. */
function makeSql(rows: unknown[]) {
  let policyReads = 0;
  const answer = (text: string) => {
    if (!/\bfrom\s+guard_policies\b/i.test(text)) return [];
    policyReads += 1;
    return rows;
  };
  const sql = (strings: TemplateStringsArray) => Promise.resolve(answer(strings.join('?')));
  sql.query = async (text: string) => answer(text);
  return { sql, policyReads: () => policyReads };
}

const input = process.env.GUARD_BENCH_IN;
const output = process.env.GUARD_BENCH_OUT;
const pack = process.env.GUARD_BENCH_PACK || 'default';

it('scores the corpus on the current pipeline', { timeout: 600_000 }, async () => {
  if (!input || !output) throw new Error('GUARD_BENCH_IN and GUARD_BENCH_OUT are required');
  const cases = readFileSync(input, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as HookRow);
  const rows = packRows(pack);
  const results: string[] = [];

  for (const [i, row] of cases.entries()) {
    if (!row.governed || !row.context) {
      results.push(JSON.stringify({ id: row.id, decision: 'not_governed', matched: row.matched }));
      continue;
    }
    // Same steps as POST /api/guard: validate, scan the goal, evaluate.
    const described = describeAction(row.context as DescribeInput);
    const { valid, data, errors } = validateGuardInput(row.context);
    if (!valid) throw new Error(`${row.id}: request refused by validateGuardInput: ${JSON.stringify(errors)}`);
    const goal = String(row.context.declared_goal || '');
    const routeRejected = scanForPromptInjection(goal).recommendation === 'block';

    const stub = makeSql(rows);
    const result = (await evaluateGuard(
      `org_bench_${i}`,
      data as Parameters<typeof evaluateGuard>[1],
      stub.sql as unknown as Parameters<typeof evaluateGuard>[2],
    )) as { decision: string; reasons: string[]; warnings: string[]; risk_score?: number };
    const notes = [...(result.reasons || []), ...(result.warnings || [])];
    const degraded = notes.find((n) => /^Guard evaluation (?:failed|exceeded)/.test(n));
    if (degraded) throw new Error(`${row.id}: ${degraded}`);
    if (stub.policyReads() === 0) throw new Error(`${row.id}: the policy pack was never read`);

    results.push(
      JSON.stringify({
        id: row.id,
        decision: result.decision,
        matched: row.matched,
        reasons: result.reasons,
        risk: result.risk_score ?? null,
        ...(routeRejected ? { route_rejected: true } : {}),
        confidence: described.confidence,
        reversible: described.reversible,
      }),
    );
  }
  writeFileSync(output, results.join('\n') + '\n');
});
