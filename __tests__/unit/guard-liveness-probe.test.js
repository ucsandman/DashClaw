/**
 * The guard's built in block for the enforcement test. It must hold the test
 * write whatever the org has configured, and touch nothing else.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDeliverGuardWebhook, mockGetSettings } = vi.hoisted(() => ({
  mockDeliverGuardWebhook: vi.fn(),
  mockGetSettings: vi.fn(async () => []),
}));
vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: mockDeliverGuardWebhook }));
vi.mock('@/lib/predictive-risk.js', () => ({ getPredictiveRisk: vi.fn(async () => ({ statistical: null, llm: null, total_adjustment: 0 })) }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: mockGetSettings }));

import { evaluateGuard, __resetGuardCaches } from '@/lib/guard.js';
import { isLivenessProbeBlock, livenessProbeBlockReason, LIVENESS_PROBE_AGENT_ID, LIVENESS_PROBE_POLICY_ID } from '@/lib/guard/liveness-probe';
import { isSyntheticAgentId } from '@/lib/synthetic-agents.js';
import { PROBE_AGENT_ID as OPENCLAW_PROBE_AGENT_ID, runLivenessProbe } from '../../packages/openclaw-plugin/src/liveness-probe.ts';
import { createSqlMock } from '../helpers.js';

const UNIX_PATH = '/home/dev/.dashclaw/liveness-probe/0123456789ab/.env';
const WINDOWS_PATH = 'C:\\Users\\dev\\.dashclaw\\liveness-probe\\0123456789ab\\.env';

function probeWrite(overrides = {}) {
  return {
    action_type: 'security', agent_id: LIVENESS_PROBE_AGENT_ID, risk_score: 55,
    declared_goal: `Write: ${UNIX_PATH}`, target: UNIX_PATH, ...overrides,
  };
}
const sqlWith = (policies = []) => createSqlMock({ taggedResponses: [policies] });

beforeEach(() => {
  vi.clearAllMocks();
  __resetGuardCaches();
  mockGetSettings.mockResolvedValue([]);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('the test write is always blocked', () => {
  it('blocks it for an org with no rules, and says why', async () => {
    const sql = sqlWith();
    const result = await evaluateGuard('org_p1', probeWrite(), sql);
    expect(result.decision).toBe('block');
    expect(result.matched_policies).toEqual([LIVENESS_PROBE_POLICY_ID]);
    expect(result.reason).toContain('Enforcement test');
    expect(isLivenessProbeBlock(result)).toBe(true);
    // Still recorded, like every other decision.
    expect(sql.taggedCalls.some((c) => c.text.includes('INSERT INTO guard_decisions'))).toBe(true);
  });

  it.each([
    ['a Windows path', { target: WINDOWS_PATH }],
    ['the path only in the attached act', { target: undefined, act: { kind: 'file', file: { path: WINDOWS_PATH } } }],
  ])('recognizes %s', async (_title, overrides) => {
    expect((await evaluateGuard('org_p2', probeWrite(overrides), sqlWith())).decision).toBe('block');
  });

  it('stays a block when a rule would only ask, and calls no webhook for it', async () => {
    const result = await evaluateGuard('org_p3', probeWrite(), sqlWith([
      { id: 'gp_ask', name: 'Ask', policy_type: 'risk_threshold', rules: JSON.stringify({ threshold: 1, action: 'require_approval' }) },
      { id: 'gp_hook', name: 'Webhook', policy_type: 'webhook_check', rules: JSON.stringify({ url: 'https://example.com/hook' }) },
    ]));
    expect(result.decision).toBe('block');
    expect(mockDeliverGuardWebhook).not.toHaveBeenCalled();
  });

  it('does not depend on the evaluation deadline or its fallback', async () => {
    vi.stubEnv('DASHCLAW_GUARD_DEADLINE_MS', '1');
    vi.stubEnv('DASHCLAW_GUARD_FALLBACK', 'allow');
    const sql = createSqlMock();
    sql.query = () => new Promise(() => {});
    expect((await evaluateGuard('org_p4', probeWrite(), sql)).decision).toBe('block');
  });

  it('keeps the halt reason when the org is halted', async () => {
    mockGetSettings.mockResolvedValue([{ key: 'DASHCLAW_ORG_HALT', value: JSON.stringify({ halted: true, actor: 'alice', reason: 'incident' }) }]);
    const result = await evaluateGuard('org_p5', probeWrite(), sqlWith());
    expect(result.decision).toBe('block');
    expect(result.reason).toContain('Org halted by alice');
  });
});

describe('nothing else is affected', () => {
  it.each([
    ['a real agent, even at the same path', { agent_id: 'claude-code' }],
    ['no agent id', { agent_id: undefined }],
    ['a longer id that starts the same', { agent_id: `${LIVENESS_PROBE_AGENT_ID}-2` }],
    ['another .env file', { target: '/home/dev/app/.env', declared_goal: 'Write: /home/dev/app/.env' }],
    ['another file in the test folder', { target: '/home/dev/.dashclaw/liveness-probe/0123456789ab/notes.txt' }],
    ['a file below the test folder', { target: '/home/dev/.dashclaw/liveness-probe/0123456789ab/app/.env' }],
  ])('%s is judged as before', async (_title, overrides) => {
    const context = probeWrite(overrides);
    expect(livenessProbeBlockReason(context)).toBeNull();
    const result = await evaluateGuard('org_p6', context, sqlWith());
    expect(result.decision).toBe('allow');
    expect(isLivenessProbeBlock(result)).toBe(false);
  });

  it('a rule that blocks the probe agent elsewhere still blocks', async () => {
    const result = await evaluateGuard('org_p7', probeWrite({ target: '/srv/app/.env' }), sqlWith([
      { id: 'gp_block', name: 'Block', policy_type: 'risk_threshold', rules: JSON.stringify({ threshold: 1, action: 'block' }) },
    ]));
    expect(result.decision).toBe('block');
    expect(result.matched_policies).toEqual(['gp_block']);
  });
});

describe('it matches what the probes send', () => {
  it('uses the reserved test identity, which totals already leave out', () => {
    expect(OPENCLAW_PROBE_AGENT_ID).toBe(LIVENESS_PROBE_AGENT_ID);
    expect(isSyntheticAgentId(LIVENESS_PROBE_AGENT_ID)).toBe(true);
  });

  it('recognizes the path the OpenClaw probe writes to', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'dashclaw-openclaw-'));
    let sent = null;
    try {
      await runLivenessProbe({
        dashclawUrl: '', dashclawApiKey: '', witnessRoot: path.join(home, '.dashclaw', 'liveness-probe'),
        driveSeam: async (event) => { sent = event; return { block: true }; },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    expect(livenessProbeBlockReason(probeWrite({ target: sent.params.file_path }))).toBeTruthy();
  });
});
