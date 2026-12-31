import { describe, expect, it, vi } from 'vitest';
import { ago, agentIdFromSegment, agentSuccess, fleetPath, isQuiet, pairingOf, policyReach } from '@/lib/agent-fleet';
import { getAgentActivity } from '@/lib/repositories/agents.repository';
import { getPolicyStopsForAgent } from '@/lib/repositories/guardrails.repository';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const activity = (over = {}) => ({ total: 1, completed: 0, failed: 0, blocked: 0, unknown: 0, waiting: 0, last_goal: null, ...over });

describe('agent addresses', () => {
  it('survive ids that hold a slash, a colon or a percent sign', () => {
    for (const id of ['atlas:explore', 'night shift/ops', '100% bot']) {
      const segment = fleetPath(id).split('/fleet/')[1];
      expect(segment).not.toContain('/');
      expect(agentIdFromSegment(segment)).toBe(id);
    }
  });

  it('keep an id that is already decoded and is no valid encoding', () => {
    expect(agentIdFromSegment('100% bot')).toBe('100% bot');
    expect(agentIdFromSegment(undefined)).toBe('');
  });
});

describe('ago', () => {
  it('says how long ago, and nothing for a missing or broken time', () => {
    expect(ago(new Date(NOW - 30_000).toISOString(), NOW)).toBe('just now');
    expect(ago(new Date(NOW - 5 * 60_000).toISOString(), NOW)).toBe('5m ago');
    expect(ago(daysAgo(3), NOW)).toBe('3d ago');
    expect(ago(null, NOW)).toBeNull();
    expect(ago('soon', NOW)).toBeNull();
  });
});

describe('isQuiet', () => {
  it('folds away an agent with nothing in 30 days, but never one that waits for an answer', () => {
    expect(isQuiet({ last_active: daysAgo(29) }, NOW)).toBe(false);
    expect(isQuiet({ last_active: daysAgo(31) }, NOW)).toBe(true);
    expect(isQuiet({ last_active: null }, NOW)).toBe(true);
    expect(isQuiet({ last_active: daysAgo(31), activity: activity({ waiting: 1 }) }, NOW)).toBe(false);
  });
});

describe('agentSuccess', () => {
  it('never shows 0% when nothing is known', () => {
    expect(agentSuccess(null).label).toBe('No actions');
    expect(agentSuccess(activity({ total: 3, unknown: 3 })).label).toBe('Not reported');
  });

  it('is the Decisions page number otherwise', () => {
    expect(agentSuccess(activity({ total: 9, completed: 6, unknown: 1 })).label).toBe('75%');
    expect(agentSuccess(activity({ total: 2, failed: 2 })).label).toBe('0%');
  });
});

describe('pairingOf', () => {
  it('tells an own pairing, the pairing of the parent and none apart', () => {
    const paired = new Set(['atlas']);
    expect(pairingOf('atlas', paired)).toBe('paired');
    expect(pairingOf('atlas:explore', paired)).toBe('parent');
    expect(pairingOf('atlas-two', paired)).toBe('none');
  });
});

describe('policyReach follows the guard', () => {
  const scoped = (ids: unknown, policy_type = 'require_approval') => ({ policy_type, agent_ids: JSON.stringify(ids) });

  it('covers every agent without a list, or with an empty one', () => {
    expect(policyReach({ policy_type: 'rate_limit', agent_ids: null }, 'a')).toBe('every');
    expect(policyReach(scoped([]), 'a')).toBe('every');
  });

  it('covers a named agent and the sub agents of a named agent', () => {
    expect(policyReach(scoped(['atlas']), 'atlas')).toBe('named');
    expect(policyReach(scoped(['atlas']), 'atlas:explore')).toBe('parent');
    expect(policyReach(scoped(['atlas:explore']), 'atlas')).toBeNull();
    expect(policyReach(scoped(['atlas']), 'harbor')).toBeNull();
  });

  it('covers every unverified agent for the types that the guard never scopes away', () => {
    for (const type of ['hard_deny', 'execution_profile']) {
      expect(policyReach(scoped(['atlas'], type), 'harbor')).toBe('unverified');
      expect(policyReach({ policy_type: type, agent_ids: '{broken' }, 'harbor')).toBe('unverified');
    }
    expect(policyReach({ policy_type: 'rate_limit', agent_ids: '{broken' }, 'harbor')).toBeNull();
  });
});

describe('the reads behind the pages', () => {
  it('joins the counts with the newest goal, and binds the org and the window', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ agent_id: 'a', total: 4, completed: 2, failed: 1, blocked: 1, unknown: 0, waiting: 0 }, { agent_id: 'b', total: 0, waiting: 1 }])
      .mockResolvedValueOnce([{ agent_id: 'a', last_goal: 'Run the tests' }]);
    const result = await getAgentActivity({ query } as never, 'org_1', 7);
    expect(result.get('a')).toEqual({ total: 4, completed: 2, failed: 1, blocked: 1, unknown: 0, waiting: 0, last_goal: 'Run the tests' });
    expect(result.get('b')).toMatchObject({ total: 0, waiting: 1, last_goal: null });
    expect(query.mock.calls[0]![1]).toEqual(['org_1', 7, 24]);
    expect(query.mock.calls[1]![1]).toEqual(['org_1', 7]);
    for (const [text] of query.mock.calls) expect(text).toContain('org_id = $1');
  });

  it('counts only stops, per policy, for one agent of one org', async () => {
    const query = vi.fn().mockResolvedValueOnce([{ policy_id: 'gp_1', cnt: '3' }]);
    expect(await getPolicyStopsForAgent({ query } as never, 'org_1', 'atlas', 7)).toEqual({ gp_1: 3 });
    const [text, params] = query.mock.calls[0]!;
    expect(params).toEqual(['org_1', 'atlas', 7]);
    expect(text).toContain("decision IN ('block', 'require_approval')");
  });
});
