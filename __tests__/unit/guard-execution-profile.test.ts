import { afterEach, describe, expect, it, vi } from 'vitest';
import { __resetGuardCaches, evaluateGuard } from '@/lib/guard.js';
import { hasWatchTier, shortListTier } from '@/lib/guardrails/short-list';
import { validatePolicy } from '@/lib/validate.js';
import type { GuardEvalContext, GuardSql, PolicyRow } from '@/lib/guard/types';
import { createSqlMock } from '../helpers.js';

vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));
vi.mock('@/lib/predictive-risk.js', () => ({
  getPredictiveRisk: vi.fn(async () => ({ statistical: null, llm: null, total_adjustment: 0 })),
}));

const URL = 'https://status.example.com/health';
const get = { kind: 'http', request: { method: 'GET', url: URL } };
const productionRequest: GuardEvalContext = { agent_id: 'prod', verification_status: 'verified', action_type: 'api', declared_goal: 'Check health', act: get };

const policy = (type: string, rules: Record<string, unknown>, agentIds?: string[]): PolicyRow => ({
  id: type, name: `Policy ${type}`, policy_type: type, rules: JSON.stringify(rules),
  agent_ids: agentIds ? JSON.stringify(agentIds) : null, created_at: new Date().toISOString(),
});

const profile = policy('execution_profile', { routine_http_urls: [URL] }, ['prod']);
const evaluate = (policies: PolicyRow[], context: GuardEvalContext = productionRequest) => {
  __resetGuardCaches();
  return evaluateGuard('org_profile', { ...context }, createSqlMock({ taggedResponses: [policies] }));
};

afterEach(() => vi.unstubAllEnvs());

describe('restrictive execution policy', () => {
  it('is opt-in, applies to targeted agents, and exempts an exact routine read', async () => {
    const context = { ...productionRequest, action_type: 'deploy', act: undefined };
    expect((await evaluate([], context)).decision).toBe('allow');
    expect((await evaluate([profile], { ...context, agent_id: 'dev' })).decision).toBe('allow');
    expect((await evaluate([profile], { ...context, agent_id: 'dev', verification_status: 'unverified' })).decision).toBe('require_approval');
    expect((await evaluate([profile], context)).decision).toBe('require_approval');
    expect((await evaluate([profile])).decision).toBe('allow');
  });

  it.each([
    { ...productionRequest, act: undefined, target: URL },
    { ...productionRequest, act: { kind: 'http', request: { method: 'POST', url: URL } } },
    { ...productionRequest, act: { kind: 'http', request: { method: 'GET', url: `${URL}?details=1` } } },
    { ...productionRequest, act: { kind: 'http', request: { ...get.request, body_excerpt: '{}' } } },
    { ...productionRequest, target: 'https://status.example.com/other' },
    { ...productionRequest, write_paths: ['out.txt'] },
    { ...productionRequest, metadata: { capability: 'spend' } },
  ])('holds requests without exact standalone HTTP read evidence (%#)', async (context) => {
    expect((await evaluate([profile], context)).decision).toBe('require_approval');
  });

  it('does not clear another policy and resists a legacy standing grant', async () => {
    const gate = policy('require_approval', { action_types: ['api'] });
    expect((await evaluate([profile, gate])).decision).toBe('require_approval');
    const grant = policy('allow_grant', { action_type: 'api', target_prefix: 'status.example.com' });
    const res = await evaluate([profile, grant], { ...productionRequest, act: undefined, target: URL });
    expect(res.decision).toBe('require_approval');
    expect(res.matched_policies).not.toContain(grant.id);
  });

  it('holds a fresh resume when reviewed policy requirements changed', async () => {
    const initial: GuardEvalContext = {
      ...productionRequest, _durable_approval_context_digest: 'verified-internal-context',
      act: { kind: 'http', request: { ...get.request, method: 'POST' } },
    };
    __resetGuardCaches();
    expect((await evaluateGuard('org_profile', initial, createSqlMock({ taggedResponses: [[profile]] }))).decision).toBe('require_approval');
    expect(initial._durable_review_scope).toBeTruthy();
    const changed = policy('execution_profile', { routine_http_urls: [] }, ['prod']);
    const resume = { ...initial, _durable_approval_action_id: 'pending-receipt', client_capabilities: ['execution_claims'] };
    const decision = await evaluate([changed], resume);
    expect(decision.decision).toBe('require_approval');
    expect(decision.reason).toContain('Approval policy requirements changed');
    expect((await evaluate([profile], resume)).reason).not.toContain('Approval policy requirements changed');
  });

  it('allows a synchronous hook approval only via the same reviewed row', async () => {
    const initial: GuardEvalContext = {
      ...productionRequest,
      act: { kind: 'http', request: { ...get.request, method: 'POST' } },
      client_capabilities: ['execution_claims'], _execution_principal_id: 'hook-credential',
    };
    const tagged = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM guard_policies')) return [profile];
      if (sql.includes('FROM action_records AS approval') && values.includes('reviewed-row')) {
        return [{ action_id: 'reviewed-row', approved_by: 'operator' }];
      }
      return [];
    });
    const sql: GuardSql = Object.assign(tagged, { query: async () => [] });
    __resetGuardCaches();
    expect((await evaluateGuard('org_profile', initial, sql)).decision).toBe('require_approval');
    expect(initial._durable_review_scope).toBeTruthy();
    const resume = { ...initial, _strict_approval_action_id: 'reviewed-row' };
    const decision = await evaluateGuard('org_profile', resume, sql);
    expect(decision).toMatchObject({ decision: 'allow', strict_execution_claim: true });
    expect(decision.matched_policies).toContain('builtin:operator_approval');
    expect((await evaluateGuard('org_profile', { ...resume, _strict_approval_action_id: 'different-row' }, sql)).decision).toBe('require_approval');
  });

  it('honors a hard deny ahead of every grant and the fail-open setting', async () => {
    vi.stubEnv('DASHCLAW_GUARD_FALLBACK', 'allow');
    const denial = policy('hard_deny', { action_types: ['api'] });
    const grant = policy('allow_grant', { action_type: 'api', target_prefix: 'status.example.com' });
    const sql = createSqlMock({ taggedResponses: [[grant, profile, denial], [{ action_id: 'existing-approval', approved_by: 'admin' }]] });
    __resetGuardCaches();
    const decision = await evaluateGuard('org_no_authority', {
      ...productionRequest, action_id: 'existing-approval', client_capabilities: ['execution_claims'],
    }, sql);
    expect(decision.decision).toBe('block');
    expect(decision.strict_execution_claim).toBe(true);
    expect(decision.reason).toBe('Hard deny matched a prohibited action type');
    expect(decision.matched_policies).toContain(denial.id);
    expect(sql.taggedCalls.some(({ text }: { text: string }) => text.includes('FROM action_records AS approval'))).toBe(false);
  });

  it('blocks filesystem hits without echoing paths and fails closed on opaque local targets', async () => {
    const denial = policy('hard_deny', { paths: ['**/private/**'] });
    const proposed = { ...productionRequest, action_type: 'apply', act: { kind: 'file', file: { path: 'public/status.txt' } } };
    const hit = await evaluate([denial], { ...proposed, write_paths: ['public/status.txt', 'tenant/private/token.txt'] });
    expect(hit).toMatchObject({ decision: 'block', reason: 'Hard deny matched a protected filesystem path' });
    expect(await evaluate([denial], proposed)).toMatchObject({ decision: 'block', reason: 'Hard deny could not rule out a protected filesystem target' });
    expect(await evaluate([denial], { ...proposed, act: { kind: 'shell', command: 'pwd' } })).toMatchObject({ decision: 'block' });
    expect(await evaluate([denial], { ...productionRequest, act: { kind: 'http', request: { ...get.request, url: 'https://' } } })).toMatchObject({ decision: 'block' });
    expect(await evaluate([denial], { ...productionRequest, act: { kind: 'http', request: { ...get.request, urls: [URL] } } })).toMatchObject({ decision: 'block' });
    expect(await evaluate([denial])).toMatchObject({ decision: 'allow' });
  });

  it('rejects demotion and shape exceptions for safety policy types', () => {
    expect(hasWatchTier('execution_profile')).toBe(false);
    expect(hasWatchTier('hard_deny')).toBe(false);
    expect(shortListTier('execution_profile', {})).toBe('HOLD');
    expect(shortListTier('hard_deny', { action_types: ['apply'] })).toBe('BLOCK');
    for (const rules of [{}, { action_types: ['apply'], action: 'warn' }, { paths: ['**/private/**'], shape_exceptions: ['apply'] }]) {
      expect(validatePolicy({ name: 'Hard deny', policy_type: 'hard_deny', rules }).valid).toBe(false);
    }
    expect(validatePolicy({ name: 'Profile', policy_type: 'execution_profile', rules: { routine_http_urls: [`${URL}?bad=1`] } }).valid).toBe(false);
  });
});
