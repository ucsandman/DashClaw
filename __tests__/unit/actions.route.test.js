import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

const {
  mockSql,
  mockValidateActionRecord,
  mockListActions,
  mockCreateActionRecord,
  mockCreateBlockedActionRecord,
  mockHasAgentAction,
  mockInsertActionEmbedding,
  mockDeleteActionsByIds,
  mockDeleteActionsByFilter,
  mockListActionIdsByFilter,
  mockMaybeSweepLostOutcomes,
  mockGetActionByIdempotencyKey,
  mockFindOpenApprovalRequest,
  mockEvaluateGuard,
  mockVerifyAgentSignature,
  mockPublishOrgEvent,
  mockScanSensitiveData,
  mockEstimateCost,
  mockResolveAgentIdentity,
  mockGuardDecisionExists,
  mockFindInheritedConfidence,
  mockAfter,
  mockLogActivityStrict,
  mockDeleteSyntheticAgentTraces,
  mockDeleteAgentTracesByIds,
} = vi.hoisted(() => ({
  mockSql: Object.assign(vi.fn(async () => []), { query: vi.fn(async () => []) }),
  mockValidateActionRecord: vi.fn(),
  mockListActions: vi.fn(),
  mockCreateActionRecord: vi.fn(),
  mockCreateBlockedActionRecord: vi.fn(),
  mockHasAgentAction: vi.fn(),
  mockInsertActionEmbedding: vi.fn(),
  mockDeleteActionsByIds: vi.fn(),
  mockDeleteActionsByFilter: vi.fn(async () => []),
  mockListActionIdsByFilter: vi.fn(async () => []),
  mockMaybeSweepLostOutcomes: vi.fn(async () => []),
  mockGetActionByIdempotencyKey: vi.fn(),
  mockFindOpenApprovalRequest: vi.fn(async () => null),
  mockEvaluateGuard: vi.fn(),
  mockVerifyAgentSignature: vi.fn(),
  mockPublishOrgEvent: vi.fn(),
  mockScanSensitiveData: vi.fn(),
  mockEstimateCost: vi.fn(),
  mockResolveAgentIdentity: vi.fn(),
  mockGuardDecisionExists: vi.fn(),
  mockFindInheritedConfidence: vi.fn(async () => null),
  mockAfter: vi.fn(),
  mockLogActivityStrict: vi.fn(async () => undefined),
  mockDeleteSyntheticAgentTraces: vi.fn(async () => ({ presence: 0, goals: 0, decisions: 0 })),
  mockDeleteAgentTracesByIds: vi.fn(async () => ({ presence: 0, goals: 0, decisions: 0 })),
}));

// next/server's `after()` throws "outside a request scope" in unit tests.
// Mock it via mockAfter (default: invoke immediately) so individual tests can
// capture the deferred callbacks instead.
vi.mock('next/server', async () => {
  const actual = await vi.importActual('next/server');
  return { ...actual, after: (cb) => mockAfter(cb) };
});

vi.mock('@/lib/db.js', () => ({ getSql: () => mockSql }));
vi.mock('@/lib/validate.js', () => ({
  validateActionRecord: mockValidateActionRecord,
  boundedIdField: (v) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null),
  // Mirrors app/lib/validate.js enforcementModeField: normalize or null.
  enforcementModeField: (v) => (typeof v === 'string' && ['enforce', 'observe', 'warn', 'off'].includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : null),
}));
vi.mock('@/lib/repositories/actions.repository.js', () => ({
  listActions: mockListActions,
  createActionRecord: mockCreateActionRecord,
  createBlockedActionRecord: mockCreateBlockedActionRecord,
  deleteActionsByIds: mockDeleteActionsByIds,
  deleteActionsByFilter: mockDeleteActionsByFilter,
  listActionIdsByFilter: mockListActionIdsByFilter,
  maybeSweepLostOutcomes: mockMaybeSweepLostOutcomes,
  hasAgentAction: mockHasAgentAction,
  insertActionEmbedding: mockInsertActionEmbedding,
  getActionByIdempotencyKey: mockGetActionByIdempotencyKey,
}));
vi.mock('@/lib/repositories/actions.repository.approvals', () => ({
  findOpenApprovalRequest: mockFindOpenApprovalRequest,
}));
vi.mock('@/lib/repositories/agents.repository.js', () => ({
  deleteSyntheticAgentTraces: mockDeleteSyntheticAgentTraces,
  deleteAgentTracesByIds: mockDeleteAgentTracesByIds,
}));
vi.mock('@/lib/guard.js', () => ({ evaluateGuard: mockEvaluateGuard }));
vi.mock('@/lib/identity.js', () => ({ verifyAgentSignature: mockVerifyAgentSignature }));
vi.mock('@/lib/identity-resolution.js', () => ({ resolveAgentIdentity: mockResolveAgentIdentity }));
vi.mock('@/lib/events.js', () => ({
  EVENTS: { ACTION_CREATED: 'action.created', ACTION_UPDATED: 'action.updated' },
  publishOrgEvent: mockPublishOrgEvent,
}));
vi.mock('@/lib/security.js', () => ({
  scanSensitiveData: mockScanSensitiveData,
  redactAny: function redactAny(value, findings) {
    if (typeof value === 'string') {
      const scan = mockScanSensitiveData(value);
      if (!scan.clean) findings.push(...scan.findings);
      return scan.redacted;
    }
    if (Array.isArray(value)) return value.map((v) => redactAny(v, findings));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = redactAny(v, findings);
      return out;
    }
    return value;
  },
}));
vi.mock('@/lib/billing.js', () => ({ estimateCost: mockEstimateCost }));
vi.mock('@/lib/repositories/guard.repository.js', () => ({
  guardDecisionExists: mockGuardDecisionExists,
  findInheritedConfidence: mockFindInheritedConfidence,
}));
vi.mock('@/lib/audit.js', () => ({ logActivityStrict: mockLogActivityStrict }));

import { GET, POST, DELETE } from '@/api/actions/route.js';

const defaultGuardDecision = {
  decision: 'allow',
  decision_id: 'act_gd_1111111111111111',
  reasons: [],
  warnings: [],
  matched_policies: [],
};
const defaultAction = { action_id: 'act_test', agent_id: 'agent_1', action_type: 'build', declared_goal: 'Test' };

beforeEach(() => {
  vi.clearAllMocks();
  mockAfter.mockImplementation((cb) => { try { cb(); } catch { /* see next/server mock note */ } });
  process.env.DATABASE_URL = 'postgres://unit-test';
  process.env.NODE_ENV = 'test';
  delete process.env.ENFORCE_AGENT_SIGNATURES;
  delete process.env.DASHCLAW_CLOSED_ENROLLMENT;

  mockSql.mockImplementation(async () => []);
  mockSql.query.mockImplementation(async () => []);
  mockEvaluateGuard.mockResolvedValue(defaultGuardDecision);
  mockHasAgentAction.mockResolvedValue(true);
  mockScanSensitiveData.mockReturnValue({ clean: true, redacted: undefined, findings: [] });
  mockPublishOrgEvent.mockResolvedValue(undefined);
  mockEstimateCost.mockReturnValue(0);
  // Default: no bearer token → self-asserted identity echoed back, unverified.
  mockResolveAgentIdentity.mockImplementation(async (_req, { agentId = null, agentName = null } = {}) => ({
    agent_id: agentId, agent_name: agentName, verification_status: 'unverified', verified: false, jti: null, verification: null,
  }));
});

describe('/api/actions GET', () => {
  it('returns actions with pagination defaults', async () => {
    mockListActions.mockResolvedValue({ actions: [defaultAction], total: 1, stats: {} });

    const res = await GET(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.actions).toHaveLength(1);
    expect(data.total).toBe(1);
  });

  it('passes filters to listActions', async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0, stats: {} });

    await GET(makeRequest('http://localhost/api/actions?agent_id=a1&status=running&action_type=build&risk_min=50', {
      headers: { 'x-org-id': 'org_1' },
    }));

    expect(mockListActions).toHaveBeenCalledWith(
      mockSql,
      'org_1',
      expect.objectContaining({
        agent_id: 'a1',
        status: 'running',
        action_type: 'build',
        risk_min: '50',
      })
    );
  });

  it('forwards containment_status to listActions', async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0, stats: {} });

    await GET(makeRequest('http://localhost/api/actions?containment_status=awaiting_promotion', {
      headers: { 'x-org-id': 'org_1' },
    }));

    expect(mockListActions).toHaveBeenCalledWith(
      mockSql,
      'org_1',
      expect.objectContaining({
        containment_status: 'awaiting_promotion',
      })
    );
  });

  it('forwards an unrecognized containment_status value unchanged (route does not validate filter enums — matches existing status/action_type behavior)', async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0, stats: {} });

    const res = await GET(makeRequest('http://localhost/api/actions?containment_status=not_a_real_value', {
      headers: { 'x-org-id': 'org_1' },
    }));

    expect(res.status).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      mockSql,
      'org_1',
      expect.objectContaining({
        containment_status: 'not_a_real_value',
      })
    );
  });

  // Containment lists carry batched evidence state (one query for the whole
  // list instead of /approvals firing one artifact fetch per card on mount).
  it('enriches containment-filtered lists with containment_has_evidence / containment_evidence_ref', async () => {
    mockListActions.mockResolvedValue({
      actions: [
        { action_id: 'act_1', containment_ref: 'dashclaw/contained-s1' },
        { action_id: 'act_2', containment_ref: 'dashclaw/contained-s2' },
      ],
      total: 2,
      stats: {},
    });
    // The only .query in this path is getLatestPatchRefs' DISTINCT ON batch.
    mockSql.query.mockResolvedValueOnce([
      { source_action_id: 'act_1', content_json: '{"ref":"dashclaw/contained-s1"}' },
    ]);

    const res = await GET(makeRequest('http://localhost/api/actions?containment_status=awaiting_promotion', {
      headers: { 'x-org-id': 'org_1' },
    }));
    const data = await res.json();

    expect(mockSql.query).toHaveBeenCalledTimes(1);
    expect(mockSql.query.mock.calls[0][0]).toContain('DISTINCT ON (source_action_id)');
    expect(mockSql.query.mock.calls[0][1]).toEqual(['org_1', ['act_1', 'act_2']]);
    expect(data.actions[0].containment_has_evidence).toBe(true);
    expect(data.actions[0].containment_evidence_ref).toBe('dashclaw/contained-s1');
    // No patch artifact at all for act_2.
    expect(data.actions[1].containment_has_evidence).toBe(false);
    expect(data.actions[1].containment_evidence_ref).toBeNull();
  });

  it('does not run the evidence enrichment for unfiltered or invalid-filter lists', async () => {
    mockListActions.mockResolvedValue({ actions: [defaultAction], total: 1, stats: {} });
    const res1 = await GET(makeRequest('http://localhost/api/actions', { headers: { 'x-org-id': 'org_1' } }));
    const data1 = await res1.json();
    expect(data1.actions[0].containment_has_evidence).toBeUndefined();

    mockListActions.mockResolvedValue({ actions: [defaultAction], total: 1, stats: {} });
    await GET(makeRequest('http://localhost/api/actions?containment_status=not_a_real_value', {
      headers: { 'x-org-id': 'org_1' },
    }));
    expect(mockSql.query).not.toHaveBeenCalled();
  });

  it('a failed enrichment degrades to the un-enriched list, never a 500', async () => {
    mockListActions.mockResolvedValue({
      actions: [{ action_id: 'act_1', containment_ref: 'dashclaw/contained-s1' }],
      total: 1,
      stats: {},
    });
    mockSql.query.mockRejectedValueOnce(new Error('artifacts table on fire'));

    const res = await GET(makeRequest('http://localhost/api/actions?containment_status=awaiting_promotion', {
      headers: { 'x-org-id': 'org_1' },
    }));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.actions).toHaveLength(1);
    expect(data.actions[0].containment_has_evidence).toBeUndefined();
  });

  it('caps limit at 200', async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0, stats: {} });

    await GET(makeRequest('http://localhost/api/actions?limit=9999', {
      headers: { 'x-org-id': 'org_1' },
    }));

    const call = mockListActions.mock.calls[0][2];
    expect(call.limit).toBe(200);
  });

  it('malformed limit/offset fall back to defaults instead of passing NaN to SQL', async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0, stats: {} });

    await GET(makeRequest('http://localhost/api/actions?limit=abc&offset=-5', {
      headers: { 'x-org-id': 'org_1' },
    }));

    const call = mockListActions.mock.calls[0][2];
    expect(call.limit).toBe(50);
    expect(call.offset).toBe(0);
  });

  it('returns 500 on repository error', async () => {
    mockListActions.mockRejectedValue(new Error('db down'));

    const res = await GET(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
    }));

    expect(res.status).toBe(500);
  });
});

describe('/api/actions POST', () => {
  const validBody = {
    agent_id: 'agent_1',
    action_type: 'build',
    declared_goal: 'Build the project',
  };

  beforeEach(() => {
    mockValidateActionRecord.mockReturnValue({ valid: true, data: { ...validBody }, errors: [] });
    mockCreateActionRecord.mockResolvedValue({ ...validBody, action_id: 'act_new' });
    mockScanSensitiveData.mockImplementation((val) => ({ clean: true, redacted: val, findings: [] }));
    mockGuardDecisionExists.mockResolvedValue(true);
    mockFindInheritedConfidence.mockResolvedValue(null);
  });

  describe('confidence inheritance from a prior guard decision', () => {
    it('a record stating no confidence inherits the matching guard decision\'s stated confidence', async () => {
      mockFindInheritedConfidence.mockResolvedValue({ confidence: 80, decisionId: 'act_gd_0123456789abcdef' });
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: validBody,
      }));
      expect(res.status).toBe(201);
      expect(mockFindInheritedConfidence).toHaveBeenCalledWith(mockSql, 'org_1', {
        agentId: 'agent_1', actionType: 'build', declaredGoal: 'Build the project',
      });
      // The inherited value is on the persisted record AND on the guard context
      // evaluated for it, so the decision row this POST writes carries it too.
      expect(mockCreateActionRecord.mock.calls[0][1].data.confidence).toBe(80);
      expect(mockEvaluateGuard.mock.calls[0][1].confidence).toBe(80);
      // Confidence is inherited, but execution authority links to this POST's
      // fresh server evaluation rather than the historical prediction row.
      expect(mockCreateActionRecord.mock.calls[0][1].data.guard_decision_id).toBe('act_gd_1111111111111111');
      // Lookup precedes this route's own evaluateGuard (else it would match itself).
      expect(mockFindInheritedConfidence.mock.invocationCallOrder[0]).toBeLessThan(mockEvaluateGuard.mock.invocationCallOrder[0]);
    });

    it('a validated client guard_decision_id is replaced by this request\'s fresh evaluation', async () => {
      const body = { ...validBody, guard_decision_id: 'act_gd_fedcba9876543210' };
      mockValidateActionRecord.mockReturnValue({ valid: true, data: { ...body }, errors: [] });
      mockFindInheritedConfidence.mockResolvedValue({ confidence: 80, decisionId: 'act_gd_0123456789abcdef' });
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body,
      }));
      expect(res.status).toBe(201);
      expect(mockCreateActionRecord.mock.calls[0][1].data.confidence).toBe(80);
      expect(mockGuardDecisionExists).toHaveBeenCalledWith(mockSql, 'org_1', 'act_gd_fedcba9876543210');
      expect(mockCreateActionRecord.mock.calls[0][1].data.guard_decision_id).toBe('act_gd_1111111111111111');
    });

    it('an explicitly stated confidence, including 50, is never overridden and skips the lookup', async () => {
      mockValidateActionRecord.mockReturnValue({ valid: true, data: { ...validBody, confidence: 50 }, errors: [] });
      mockFindInheritedConfidence.mockResolvedValue({ confidence: 80, decisionId: 'act_gd_0123456789abcdef' });
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, confidence: 50 },
      }));
      expect(res.status).toBe(201);
      expect(mockFindInheritedConfidence).not.toHaveBeenCalled();
      expect(mockCreateActionRecord.mock.calls[0][1].data.confidence).toBe(50);
    });

    it('no matching decision leaves the record unstated (column default applies)', async () => {
      mockFindInheritedConfidence.mockResolvedValue(null);
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: validBody,
      }));
      expect(res.status).toBe(201);
      expect(mockCreateActionRecord.mock.calls[0][1].data.confidence).toBeUndefined();
    });
  });

  describe('guard_decision_id stamp validation (2026-07-01 security review)', () => {
    it('rejects a malformed guard_decision_id with 400 without hitting the DB', async () => {
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody, guard_decision_id: 'act_gd_NOT-HEX' },
        errors: [],
      });
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, guard_decision_id: 'act_gd_NOT-HEX' },
      }));
      expect(res.status).toBe(400);
      expect(mockGuardDecisionExists).not.toHaveBeenCalled();
      expect(mockCreateActionRecord).not.toHaveBeenCalled();
    });

    it('rejects a well-formed id that does not resolve in this org with 400', async () => {
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody, guard_decision_id: 'act_gd_0123456789abcdef' },
        errors: [],
      });
      mockGuardDecisionExists.mockResolvedValue(false);
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, guard_decision_id: 'act_gd_0123456789abcdef' },
      }));
      expect(res.status).toBe(400);
      expect(mockGuardDecisionExists).toHaveBeenCalledWith(mockSql, 'org_1', 'act_gd_0123456789abcdef');
      expect(mockCreateActionRecord).not.toHaveBeenCalled();
    });

    it('validates a same-org id but persists only this request\'s fresh evaluation', async () => {
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody, guard_decision_id: 'act_gd_0123456789abcdef' },
        errors: [],
      });
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, guard_decision_id: 'act_gd_0123456789abcdef' },
      }));
      expect(res.status).toBe(201);
      expect(mockGuardDecisionExists).toHaveBeenCalledWith(mockSql, 'org_1', 'act_gd_0123456789abcdef');
      expect(mockCreateActionRecord).toHaveBeenCalledWith(
        mockSql,
        expect.objectContaining({
          data: expect.objectContaining({ guard_decision_id: 'act_gd_1111111111111111' }),
        }),
      );
    });
  });

  describe('reserved action_type (grant-laundering fix, 2026-07-27)', () => {
    it('rejects a client-supplied action_type of containment_promote with 400 RESERVED_ACTION_TYPE, without touching guard/DB', async () => {
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody, action_type: 'containment_promote' },
        errors: [],
      });
      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, action_type: 'containment_promote' },
      }));
      const data = await res.json();
      expect(res.status).toBe(400);
      expect(data.code).toBe('RESERVED_ACTION_TYPE');
      expect(mockEvaluateGuard).not.toHaveBeenCalled();
      expect(mockCreateActionRecord).not.toHaveBeenCalled();
    });

    it.each([
      [{ action_id: 'demo' }, 'RESERVED_ACTION_ID'],
      [{ agent_id: 'dashclaw-demo' }, 'RESERVED_AGENT_ID'],
      [{ action_type: 'demo.first_hold' }, 'RESERVED_ACTION_TYPE'],
    ])('rejects the built-in demo name %o', async (fields, code) => {
      const body = { ...validBody, ...fields };
      mockValidateActionRecord.mockReturnValue({ valid: true, data: body, errors: [] });
      const res = await POST(makeRequest('http://localhost/api/actions', { headers: { 'x-org-id': 'org_1' }, body }));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(code);
      expect(mockCreateActionRecord).not.toHaveBeenCalled();
    });
  });

  it('returns 201 for a valid action with allow decision', async () => {
    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.action_id).toBeDefined();
    expect(data.decision.decision).toBe('allow');
  });

  it('uses the JWKS-verified identity over the body agent_id and stores verified=true (R3)', async () => {
    mockValidateActionRecord.mockReturnValue({
      valid: true,
      data: { ...validBody, agent_id: 'attacker_chosen' },
      errors: [],
    });
    mockResolveAgentIdentity.mockResolvedValue({
      agent_id: 'verified_sub', agent_name: 'V', verification_status: 'verified', verified: true, jti: 'j1', verification: {},
    });

    await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1', authorization: 'Bearer tok' },
      body: { ...validBody, agent_id: 'attacker_chosen' },
    }));

    expect(mockCreateActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({
        verified: true,
        data: expect.objectContaining({ agent_id: 'verified_sub' }),
      }),
    );
  });

  it('persists the authoritative guard risk_score, not the client-asserted value (R1)', async () => {
    // Agent self-reports risk 5; server-authoritative guard score is 88.
    mockValidateActionRecord.mockReturnValue({
      valid: true,
      data: { ...validBody, risk_score: 5 },
      errors: [],
    });
    mockEvaluateGuard.mockResolvedValue({ ...defaultGuardDecision, risk_score: 88 });

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: { ...validBody, risk_score: 5 },
    }));

    expect(res.status).toBe(201);
    expect(mockCreateActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({ riskScore: 88 }),
    );
  });

  it('stores the guard authoritative score (consistent with guard_decisions), not the raw client value (R1)', async () => {
    // The engine already folds the client's report into its score
    // (effectiveRiskScore = max(server, client)); the route must persist exactly
    // what the guard decided on so action_records == guard_decisions. Here the
    // guard's authoritative score is 88 — that is stored, not the client's 95.
    mockValidateActionRecord.mockReturnValue({
      valid: true,
      data: { ...validBody, risk_score: 95 },
      errors: [],
    });
    mockEvaluateGuard.mockResolvedValue({ ...defaultGuardDecision, risk_score: 88 });

    await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: { ...validBody, risk_score: 95 },
    }));

    expect(mockCreateActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({ riskScore: 88 }),
    );
  });

  it('passes the authoritative risk to the blocked action record (R1)', async () => {
    mockEvaluateGuard.mockResolvedValue({
      decision: 'block', reasons: ['Policy violation'], warnings: [], matched_policies: ['gp_1'], risk_score: 91,
    });
    mockValidateActionRecord.mockReturnValue({ valid: true, data: { ...validBody, risk_score: 0 }, errors: [] });
    mockCreateBlockedActionRecord.mockResolvedValue({ action_id: 'act_blocked', status: 'blocked' });

    await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: { ...validBody, risk_score: 0 },
    }));

    expect(mockCreateBlockedActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({ riskScore: 91 }),
    );
  });

  // Enforcement visibility (F0, drizzle/0066): the hook's posture rides the
  // body outside the schema whitelist (like harness_session_id) and must
  // reach BOTH create paths — an observe-mode blocked row is exactly the row
  // the ledger needs to render as "logged, not enforced".
  it('threads enforcement_mode into the created record; garbage normalizes to null', async () => {
    await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: { ...validBody, enforcement_mode: 'observe' },
    }));
    expect(mockCreateActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({ data: expect.objectContaining({ enforcement_mode: 'observe' }) }),
    );

    mockCreateActionRecord.mockClear();
    await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: { ...validBody, enforcement_mode: 'definitely-not-a-mode' },
    }));
    expect(mockCreateActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({ data: expect.objectContaining({ enforcement_mode: null }) }),
    );
  });

  it('threads enforcement_mode into the blocked action record (observe-mode hook block path)', async () => {
    mockEvaluateGuard.mockResolvedValue({
      decision: 'block', reasons: ['Policy violation'], warnings: [], matched_policies: ['gp_1'], risk_score: 100,
    });
    mockCreateBlockedActionRecord.mockResolvedValue({ action_id: 'act_blocked', status: 'blocked' });

    await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: { ...validBody, enforcement_mode: 'observe' },
    }));

    expect(mockCreateBlockedActionRecord).toHaveBeenCalledWith(
      mockSql,
      expect.objectContaining({ data: expect.objectContaining({ enforcement_mode: 'observe' }) }),
    );
  });

  it('returns 400 on validation failure', async () => {
    mockValidateActionRecord.mockReturnValue({
      valid: false,
      data: {},
      errors: ['agent_id is required', 'action_type is required'],
    });

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: {},
    }));

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.details).toContain('agent_id is required');
  });


  it('returns 403 when guard blocks the action and creates blocked action record', async () => {
    mockEvaluateGuard.mockResolvedValue({
      decision: 'block',
      reasons: ['Policy violation'],
      warnings: [],
      matched_policies: ['gp_1'],
    });
    mockCreateBlockedActionRecord.mockResolvedValue({ ...validBody, action_id: 'act_blocked', status: 'blocked' });

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.decision.decision).toBe('block');
    expect(data.action).toBeDefined();
    expect(data.action.status).toBe('blocked');
    expect(mockCreateBlockedActionRecord).toHaveBeenCalled();
  });

  it('returns 202 when guard requires approval', async () => {
    mockEvaluateGuard.mockResolvedValue({
      decision: 'require_approval',
      reasons: ['High risk action'],
      warnings: [],
      matched_policies: ['gp_2'],
    });
    mockCreateActionRecord.mockResolvedValue({ ...validBody, action_id: 'act_new', status: 'pending_approval' });

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(202);
  });

  // One open request per ask: a client that asked /api/guard first (which
  // opened the request) and then records here must get that request back,
  // not a second pending row and a second operator prompt.
  describe('an approval request is already open for the same ask', () => {
    const needsApproval = {
      decision: 'require_approval',
      decision_id: 'act_gd_2222222222222222',
      reasons: ['High risk action'],
      warnings: [],
      matched_policies: ['gp_2'],
    };
    const openRequest = { ...validBody, action_id: 'act_open1', status: 'pending_approval' };

    it('returns the open request instead of creating a second one', async () => {
      mockEvaluateGuard.mockResolvedValue(needsApproval);
      mockFindOpenApprovalRequest.mockResolvedValueOnce(openRequest);

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1', 'x-user-id': 'key_1' },
        body: validBody,
      }));
      const data = await res.json();

      expect(res.status).toBe(202);
      expect(data.action_id).toBe('act_open1');
      expect(data.action).toEqual(openRequest);
      expect(data.decision.decision).toBe('require_approval');
      expect(data.open_request_reused).toBe(true);
      expect(mockCreateActionRecord).not.toHaveBeenCalled();
      expect(mockFindOpenApprovalRequest).toHaveBeenCalledWith(mockSql, 'org_1', {
        agentId: 'agent_1',
        actionType: 'build',
        declaredGoal: 'Build the project',
        actContentHash: null,
        createdBy: 'key_1',
      });
    });

    it('opens a new request for a masked act that does not say which command it stands for', async () => {
      const body = { ...validBody, act: { kind: 'shell', command: 'deploy --token=[REDACTED]' } };
      mockValidateActionRecord.mockReturnValue({ valid: true, data: body, errors: [] });
      mockEvaluateGuard.mockResolvedValue(needsApproval);
      mockCreateActionRecord.mockResolvedValue({ ...body, action_id: 'act_new', status: 'pending_approval' });

      const res = await POST(makeRequest('http://localhost/api/actions', { headers: { 'x-org-id': 'org_1' }, body }));

      expect(await res.json()).not.toHaveProperty('open_request_reused');
      expect(mockFindOpenApprovalRequest).not.toHaveBeenCalled();
    });

    it('creates the request when none is open', async () => {
      mockEvaluateGuard.mockResolvedValue(needsApproval);
      mockCreateActionRecord.mockResolvedValue({ ...validBody, action_id: 'act_new', status: 'pending_approval' });

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: validBody,
      }));
      const data = await res.json();

      expect(res.status).toBe(202);
      expect(data).not.toHaveProperty('open_request_reused');
      expect(mockCreateActionRecord).toHaveBeenCalledTimes(1);
    });

    it('does not look for an open request when the verdict is allow', async () => {
      mockFindOpenApprovalRequest.mockResolvedValueOnce(openRequest);

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: validBody,
      }));

      expect(res.status).toBe(201);
      expect(mockFindOpenApprovalRequest).not.toHaveBeenCalled();
      expect(mockCreateActionRecord).toHaveBeenCalledTimes(1);
      mockFindOpenApprovalRequest.mockReset();
      mockFindOpenApprovalRequest.mockImplementation(async () => null);
    });

    it('keeps a caller-chosen action id on its own row', async () => {
      mockEvaluateGuard.mockResolvedValue(needsApproval);
      mockValidateActionRecord.mockReturnValue({ valid: true, data: { ...validBody, action_id: 'act_client_chosen' }, errors: [] });
      mockCreateActionRecord.mockResolvedValue({ ...validBody, action_id: 'act_client_chosen', status: 'pending_approval' });

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, action_id: 'act_client_chosen' },
      }));
      const data = await res.json();

      expect(res.status).toBe(202);
      expect(data.action_id).toBe('act_client_chosen');
      expect(mockFindOpenApprovalRequest).not.toHaveBeenCalled();
      expect(mockCreateActionRecord).toHaveBeenCalledTimes(1);
    });
  });

  it('returns 403 when closed enrollment blocks unknown agent', async () => {
    process.env.DASHCLAW_CLOSED_ENROLLMENT = 'true';
    mockHasAgentAction.mockResolvedValue(false);

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.code).toBe('AGENT_NOT_REGISTERED');
  });


  it('returns 401 when signature enforcement is opted in but signature is missing', async () => {
    process.env.ENFORCE_AGENT_SIGNATURES = 'true';

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.code).toBe('SIGNATURE_REQUIRED');

    delete process.env.ENFORCE_AGENT_SIGNATURES;
  });

  it('includes DLP findings in security metadata', async () => {
    const findings = [{ category: 'api_key', severity: 'critical', field: 'declared_goal' }];
    mockScanSensitiveData.mockReturnValue({ clean: false, redacted: '[REDACTED]', findings });

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.security.clean).toBe(false);
    expect(data.security.critical_count).toBe(1);
  });


  it('schedules meter background work via after(), not as an un-awaited promise (Vercel free tier)', async () => {
    // Capture after() callbacks instead of invoking them, so we can prove the
    // background meter work runs in the after() phase, not during the request.
    const deferred = [];
    mockAfter.mockImplementation((cb) => { deferred.push(cb); });

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(201);
    // The meter/quota work must be deferred to the after() phase so it is not
    // dropped when the lambda freezes at response time on Vercel.
    expect(mockAfter).toHaveBeenCalled();

    // Run the deferred callbacks: the meter work executes there. (Other after()
    // callbacks — alerts, digest tick — may reject against the bare mocks;
    // tolerate that.)
    await Promise.all(deferred.map((cb) => Promise.resolve().then(cb).catch(() => { /* unrelated after() work */ })));
  });

  it('returns 409 on duplicate action_id', async () => {
    mockCreateActionRecord.mockRejectedValue(new Error('unique constraint violated'));

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(409);
  });

  it('returns 500 on unexpected error', async () => {
    mockCreateActionRecord.mockRejectedValue(new Error('database unavailable'));

    const res = await POST(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1' },
      body: validBody,
    }));

    expect(res.status).toBe(500);
  });

  // --- Durable execution finality — Phase 6 idempotency ---

  describe('idempotency_key short-circuit', () => {
    it('returns the existing row when idempotency_key already exists for this org', async () => {
      const existingRow = {
        action_id: 'act_prev',
        agent_id: 'agent_1',
        action_type: 'build',
        declared_goal: 'Build the project',
        idempotency_key: 'k1',
      };
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody, idempotency_key: 'k1' },
        errors: [],
      });
      mockGetActionByIdempotencyKey.mockResolvedValue(existingRow);

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, idempotency_key: 'k1' },
      }));

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.idempotent_replay).toBe(true);
      expect(data.action.action_id).toBe('act_prev');
      // Top-level alias must match the fresh-create response shape — clients
      // reading response.action_id broke only on the replay path without it.
      expect(data.action_id).toBe('act_prev');

      // Critical: nothing downstream runs on a replay — no guard,
      // no create, no signature verification.
      expect(mockEvaluateGuard).not.toHaveBeenCalled();
      expect(mockCreateActionRecord).not.toHaveBeenCalled();
    });

    it('hands no approval to another masked command that came with the same key', async () => {
      const body = { ...validBody, idempotency_key: 'k1', act: { kind: 'shell', command: 'deploy --token=[REDACTED]' } };
      mockValidateActionRecord.mockReturnValue({ valid: true, data: { ...body }, errors: [] });
      mockGetActionByIdempotencyKey.mockResolvedValue({ action_id: 'act_prev', status: 'running', approved_by: 'user_admin' });

      const res = await POST(makeRequest('http://localhost/api/actions', { headers: { 'x-org-id': 'org_1' }, body }));

      expect(await res.json()).not.toHaveProperty('idempotent_replay');
      expect(mockCreateActionRecord).toHaveBeenCalledTimes(1);
      expect(mockCreateActionRecord.mock.calls[0][1].data.idempotency_key).toBeUndefined();
    });

    it('proceeds normally when idempotency_key is supplied but no prior row exists', async () => {
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody, idempotency_key: 'k_new' },
        errors: [],
      });
      mockGetActionByIdempotencyKey.mockResolvedValue(null);

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: { ...validBody, idempotency_key: 'k_new' },
      }));

      expect(res.status).toBe(201);
      expect(mockCreateActionRecord).toHaveBeenCalledTimes(1);
    });

    it('does not call the idempotency lookup when no key is supplied', async () => {
      mockValidateActionRecord.mockReturnValue({
        valid: true,
        data: { ...validBody },
        errors: [],
      });

      const res = await POST(makeRequest('http://localhost/api/actions', {
        headers: { 'x-org-id': 'org_1' },
        body: validBody,
      }));

      expect(res.status).toBe(201);
      expect(mockGetActionByIdempotencyKey).not.toHaveBeenCalled();
    });
  });
});

describe('/api/actions DELETE', () => {
  it('returns 403 for non-admins', async () => {
    const res = await DELETE(makeRequest('http://localhost/api/actions?action_id=act_1', {
      headers: { 'x-org-id': 'org_1', 'x-org-role': 'member' },
    }));

    expect(res.status).toBe(403);
  });

  it('deletes a single action by action_id', async () => {
    mockDeleteActionsByIds.mockResolvedValue([{ action_id: 'act_1' }]);

    const res = await DELETE(makeRequest('http://localhost/api/actions?action_id=act_1', {
      headers: { 'x-org-id': 'org_1', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deleted).toBe(1);
  });

  it('returns 400 on bulk delete with no filters', async () => {
    const res = await DELETE(makeRequest('http://localhost/api/actions', {
      headers: { 'x-org-id': 'org_1', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(400);
  });

  it('performs bulk delete with before filter', async () => {
    mockListActionIdsByFilter.mockResolvedValue(['act_1', 'act_2']);
    mockDeleteActionsByFilter.mockResolvedValue([{ action_id: 'act_1' }, { action_id: 'act_2' }]);

    const res = await DELETE(makeRequest('http://localhost/api/actions?before=2026-01-01', {
      headers: { 'x-org-id': 'org_1', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deleted).toBe(2);
    // Write-ahead erasure audit: the target set is resolved before deleting.
    expect(mockListActionIdsByFilter).toHaveBeenCalled();
    // The route passes the same filter to the audit read and the delete —
    // the repository's shared WHERE builder keeps them in lockstep.
    expect(mockDeleteActionsByFilter).toHaveBeenCalledWith(expect.anything(), 'org_1', { before: '2026-01-01', agentId: null, status: null });
  });

  it('fails closed: nothing is deleted when the erasure audit row cannot be written', async () => {
    mockLogActivityStrict.mockRejectedValueOnce(new Error('audit insert failed'));

    const res = await DELETE(makeRequest('http://localhost/api/actions?action_id=act_1', {
      headers: { 'x-org-id': 'org_1', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(500);
    expect(mockDeleteActionsByIds).not.toHaveBeenCalled();
  });

  it('returns 500 on error', async () => {
    mockDeleteActionsByIds.mockRejectedValue(new Error('db error'));

    const res = await DELETE(makeRequest('http://localhost/api/actions?action_id=act_1', {
      headers: { 'x-org-id': 'org_1', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(500);
  });

  it('synthetic=true deletes via chunked ids, audits write-ahead, and reports trace counts', async () => {
    mockListActionIdsByFilter.mockResolvedValue(['a1', 'a2', 'a3']);
    mockDeleteActionsByIds.mockImplementation(async (_sql, _orgId, ids) => ids.map((id) => ({ action_id: id })));
    mockDeleteSyntheticAgentTraces.mockResolvedValue({ presence: 5, goals: 2, decisions: 1 });

    const res = await DELETE(makeRequest('http://localhost/api/actions?synthetic=true', {
      headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 3, traces: { presence: 5, goals: 2, decisions: 1 } });
    expect(mockListActionIdsByFilter).toHaveBeenCalledWith(
      expect.anything(), 'org_default', expect.objectContaining({ synthetic: true }),
    );
    expect(mockDeleteSyntheticAgentTraces).toHaveBeenCalledWith(expect.anything(), 'org_default', {});
    expect(mockDeleteAgentTracesByIds).not.toHaveBeenCalled();
    // audit called BEFORE delete
    expect(mockLogActivityStrict.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteActionsByIds.mock.invocationCallOrder[0]);
  });

  it('synthetic=true with zero matching actions still purges roster traces', async () => {
    mockListActionIdsByFilter.mockResolvedValue([]);
    mockDeleteSyntheticAgentTraces.mockResolvedValue({ presence: 4, goals: 0, decisions: 0 });

    const res = await DELETE(makeRequest('http://localhost/api/actions?synthetic=true', {
      headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 0, traces: { presence: 4, goals: 0, decisions: 0 } });
    expect(mockDeleteActionsByIds).not.toHaveBeenCalled();
    expect(mockDeleteSyntheticAgentTraces).toHaveBeenCalledWith(expect.anything(), 'org_default', {});
    // trace-only cleanup still gets an audit row when something was actually deleted
    expect(mockLogActivityStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ filter: expect.objectContaining({ traces: 4 }) }),
      }),
      expect.anything(),
    );
  });

  it('synthetic=true with zero matching actions AND zero traces skips the audit write', async () => {
    mockListActionIdsByFilter.mockResolvedValue([]);
    mockDeleteSyntheticAgentTraces.mockResolvedValue({ presence: 0, goals: 0, decisions: 0 });

    const res = await DELETE(makeRequest('http://localhost/api/actions?synthetic=true', {
      headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 0, traces: { presence: 0, goals: 0, decisions: 0 } });
    expect(mockLogActivityStrict).not.toHaveBeenCalled();
  });

  it('agent_ids deletes only the named agents and their traces by id', async () => {
    mockListActionIdsByFilter.mockResolvedValue(['a1']);
    mockDeleteActionsByIds.mockImplementation(async (_sql, _orgId, ids) => ids.map((id) => ({ action_id: id })));
    mockDeleteAgentTracesByIds.mockResolvedValue({ presence: 1, goals: 0, decisions: 0 });

    const res = await DELETE(makeRequest('http://localhost/api/actions?agent_ids=smoke-a,smoke-b', {
      headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(200);
    expect(mockListActionIdsByFilter).toHaveBeenCalledWith(
      expect.anything(), 'org_default', expect.objectContaining({ agentIds: ['smoke-a', 'smoke-b'] }),
    );
    expect(mockDeleteAgentTracesByIds).toHaveBeenCalledWith(expect.anything(), 'org_default', ['smoke-a', 'smoke-b']);
    expect(mockDeleteSyntheticAgentTraces).not.toHaveBeenCalled();
    const data = await res.json();
    expect(data.traces).toEqual({ presence: 1, goals: 0, decisions: 0 });
  });

  it('agent_ids empty after trim -> 400', async () => {
    const res = await DELETE(makeRequest('http://localhost/api/actions?agent_ids=%2C%2C', {
      headers: { 'x-org-id': 'org_default', 'x-org-role': 'admin' },
    }));

    expect(res.status).toBe(400);
  });

  it('synthetic=true is admin-gated', async () => {
    const res = await DELETE(makeRequest('http://localhost/api/actions?synthetic=true', {
      headers: { 'x-org-id': 'org_default', 'x-org-role': 'member' },
    }));

    expect(res.status).toBe(403);
  });
});
