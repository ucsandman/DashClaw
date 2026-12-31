import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

const {
  mockSql,
  mockValidateActionOutcome,
  mockGetActionStatus,
  mockGetActionWithRelations,
  mockUpdateActionOutcome,
  mockSetContainmentAwaiting,
  mockStampExecutedDespite,
  mockResolveAgentIdentity,
  mockPublishOrgEvent,
  mockScanSensitiveData,
  mockScoreAndStoreActionEpisode,
  mockRecordLearningRecommendationEvents,
  mockMaybeFireCostAlert,
} = vi.hoisted(() => ({
  mockSql: Object.assign(vi.fn(async () => []), { query: vi.fn(async () => []) }),
  mockValidateActionOutcome: vi.fn(),
  mockGetActionStatus: vi.fn(),
  mockGetActionWithRelations: vi.fn(),
  mockUpdateActionOutcome: vi.fn(),
  mockSetContainmentAwaiting: vi.fn(),
  mockStampExecutedDespite: vi.fn(),
  mockResolveAgentIdentity: vi.fn(),
  mockPublishOrgEvent: vi.fn(),
  mockScanSensitiveData: vi.fn(),
  mockScoreAndStoreActionEpisode: vi.fn(),
  mockRecordLearningRecommendationEvents: vi.fn(),
  mockMaybeFireCostAlert: vi.fn(async () => ({ fired: false })),
}));

vi.mock('@/lib/db.js', () => ({ getSql: () => mockSql }));
vi.mock('@/lib/validate.js', () => ({ validateActionOutcome: mockValidateActionOutcome }));
vi.mock('@/lib/org.js', () => ({ getOrgId: () => 'org_test' }));
vi.mock('@/lib/identity-resolution.js', () => ({ resolveAgentIdentity: mockResolveAgentIdentity }));
vi.mock('@/lib/events.js', () => ({
  EVENTS: { ACTION_UPDATED: 'action.updated' },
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
vi.mock('@/lib/repositories/actions.repository.js', () => ({
  getActionStatus: mockGetActionStatus,
  getActionWithRelations: mockGetActionWithRelations,
  updateActionOutcome: mockUpdateActionOutcome,
  setContainmentAwaiting: mockSetContainmentAwaiting,
  stampExecutedDespite: mockStampExecutedDespite,
}));
vi.mock('@/lib/learningLoop.service.js', () => ({
  scoreAndStoreActionEpisode: mockScoreAndStoreActionEpisode,
  recordLearningRecommendationEvents: mockRecordLearningRecommendationEvents,
}));
vi.mock('@/lib/cost-alerts.js', () => ({ maybeFireCostAlert: mockMaybeFireCostAlert }));

import { GET, PATCH } from '@/api/actions/[actionId]/route.js';

function req(body) {
  return makeRequest('http://localhost/api/actions/act_1', {
    headers: { 'x-org-id': 'org_test' },
    body,
  });
}

const routeCtx = { params: Promise.resolve({ actionId: 'act_1' }) };

describe('/api/actions/[actionId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScanSensitiveData.mockReturnValue({ clean: true, redacted: '', findings: [] });
    mockScoreAndStoreActionEpisode.mockResolvedValue(null);
    mockRecordLearningRecommendationEvents.mockResolvedValue(undefined);
    // Default: no bearer token → self-asserted body agent_id echoed back,
    // unverified (same contract as every other action-creating route).
    mockResolveAgentIdentity.mockImplementation(async (_req, { agentId = null } = {}) => ({
      agent_id: agentId, agent_name: null, verification_status: 'unverified', verified: false, jti: null, verification: null,
    }));
  });

  describe('GET', () => {
    it('returns 200 with action data', async () => {
      mockGetActionWithRelations.mockResolvedValue({ action_id: 'act_1', status: 'completed' });
      const res = await GET(req(), routeCtx);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.action_id).toBe('act_1');
    });

    it('returns 404 when action not found', async () => {
      mockGetActionWithRelations.mockResolvedValue(null);
      const res = await GET(req(), routeCtx);
      expect(res.status).toBe(404);
    });

    it('returns 500 on DB error', async () => {
      mockGetActionWithRelations.mockRejectedValue(new Error('db down'));
      const res = await GET(req(), routeCtx);
      expect(res.status).toBe(500);
    });
  });

  describe('PATCH', () => {
    it('returns 400 on validation failure', async () => {
      mockValidateActionOutcome.mockReturnValue({ valid: false, errors: ['status required'] });
      const res = await PATCH(req({ bad: true }), routeCtx);
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.details).toContain('status required');
    });

    it('returns 400 (not a 500 crash) for a null JSON body', async () => {
      // request.json() returns null for the literal body `null`; the route must
      // not crash on the early body.close_if_running read and 500.
      const res = await PATCH(req(null), routeCtx);
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toBe('Validation failed');
      expect(mockValidateActionOutcome).not.toHaveBeenCalled();
    });

    it('returns 404 when action not found', async () => {
      mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
      mockUpdateActionOutcome.mockResolvedValue(null);
      const res = await PATCH(req({ status: 'completed' }), routeCtx);
      expect(res.status).toBe(404);
    });

    it('returns 200 and publishes SSE event on success', async () => {
      const updated = { action_id: 'act_1', status: 'completed', agent_id: 'a1' };
      mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
      mockUpdateActionOutcome.mockResolvedValue(updated);

      const res = await PATCH(req({ status: 'completed' }), routeCtx);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.action.status).toBe('completed');

      // Verify SSE event was published
      expect(mockPublishOrgEvent).toHaveBeenCalledWith('action.updated', {
        orgId: 'org_test',
        action: updated,
      });
    });

    it('redacts sensitive data in output_summary via DLP', async () => {
      mockScanSensitiveData.mockReturnValue({
        clean: false,
        redacted: '[REDACTED]',
        findings: [{ category: 'api_key', severity: 'critical' }],
      });
      mockValidateActionOutcome.mockReturnValue({
        valid: true,
        data: { status: 'completed', output_summary: 'key=sk_live_abc123' },
        errors: [],
      });
      mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });

      const res = await PATCH(req({ status: 'completed', output_summary: 'key=sk_live_abc123' }), routeCtx);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.security.clean).toBe(false);
      expect(data.security.findings_count).toBe(1);
    });

    it('continues when learning scoring fails', async () => {
      mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
      mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });
      mockScoreAndStoreActionEpisode.mockRejectedValue(new Error('scoring broke'));

      const res = await PATCH(req({ status: 'completed' }), routeCtx);
      // Should still return 200 — learning is best-effort
      expect(res.status).toBe(200);
    });

    it('returns 500 on DB error', async () => {
      mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
      mockUpdateActionOutcome.mockRejectedValue(new Error('db down'));
      const res = await PATCH(req({ status: 'completed' }), routeCtx);
      expect(res.status).toBe(500);
    });

    it('surfaces cost_alert metadata in the response when a breach fires', async () => {
      mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
      mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });
      mockMaybeFireCostAlert.mockResolvedValueOnce({
        fired: true,
        threshold: 1,
        signal: { severity: 'red' },
      });

      const res = await PATCH(req({ status: 'completed' }), routeCtx);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.cost_alert).toEqual({ threshold: 1, severity: 'red' });
    });

    it('omits cost_alert when no breach fires', async () => {
      mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
      mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });
      mockMaybeFireCostAlert.mockResolvedValueOnce({ fired: false });

      const res = await PATCH(req({ status: 'completed' }), routeCtx);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).not.toHaveProperty('cost_alert');
    });

    // Any org key can call this route for any action in the org, and the server
    // cannot tell two agents on one key apart. So the text an agent or operator
    // later reads (error_message, side_effects, artifacts_created) is part of
    // the close: it lands with the status, in the one write gated on `running`.
    // Left on the ungated path, it could be planted on a pending or denied row.
    describe('narrative fields are frozen once the action leaves running', () => {
      const NARRATIVE = { error_message: 'boom', side_effects: ['wrote a file'], artifacts_created: ['a.txt'] };
      const gatedCalls = () => mockUpdateActionOutcome.mock.calls.filter(([, , , , opts]) => opts?.gateStatus === 'running');
      const ungatedCalls = () => mockUpdateActionOutcome.mock.calls.filter(([, , , , opts]) => !opts?.gateStatus);

      beforeEach(() => {
        mockScanSensitiveData.mockImplementation((value) => ({ clean: true, redacted: value, findings: [] }));
      });

      it('writes the narrative fields with the status under the running gate, and numbers on the ungated path', async () => {
        const body = { status: 'failed', ...NARRATIVE, tokens_in: 5, cost_estimate: 0.01 };
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { ...body }, errors: [] });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'failed' });

        const res = await PATCH(req(body), routeCtx);
        expect(res.status).toBe(200);
        expect(gatedCalls()).toHaveLength(1);
        expect(gatedCalls()[0][3]).toEqual({ status: 'failed', ...NARRATIVE });
        expect(ungatedCalls()).toHaveLength(1);
        expect(ungatedCalls()[0][3]).toEqual({ tokens_in: 5, cost_estimate: 0.01 });
      });

      it.each(Object.entries(NARRATIVE))('refuses a lone %s on an action that is no longer running', async (field, value) => {
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { [field]: value }, errors: [] });
        mockUpdateActionOutcome.mockResolvedValue(null); // the running gate did not match
        mockGetActionStatus.mockResolvedValue({ status: 'cancelled' });

        const res = await PATCH(req({ [field]: value }), routeCtx);
        expect(res.status).toBe(409);
        expect(ungatedCalls()).toHaveLength(0);
        expect(gatedCalls()).toHaveLength(1);
        expect(gatedCalls()[0][3]).toEqual({ [field]: value });
        expect(mockPublishOrgEvent).not.toHaveBeenCalled();
      });

      it('drops the narrative fields but still lands late numbers on a closed action', async () => {
        const body = { error_message: 'planted', tokens_in: 7, tokens_out: 3, cost_estimate: 0.02, model: 'm', duration_ms: 12 };
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { ...body }, errors: [] });
        // Gated write misses (row is closed); the ungated numeric write succeeds.
        mockUpdateActionOutcome.mockImplementation(async (_sql, _org, _id, _data, opts) => (
          opts?.gateStatus ? null : { action_id: 'act_1', status: 'completed', error_message: null }
        ));

        const res = await PATCH(req(body), routeCtx);
        expect(res.status).toBe(200);
        expect(gatedCalls()[0][3]).toEqual({ error_message: 'planted' });
        expect(ungatedCalls()).toHaveLength(1);
        expect(ungatedCalls()[0][3]).toEqual({ tokens_in: 7, tokens_out: 3, cost_estimate: 0.02, model: 'm', duration_ms: 12 });
        expect((await res.json()).action.error_message).toBeNull();
      });

      it('applies the same split on the Stop-hook path (close_if_running)', async () => {
        const body = { close_if_running: true, status: 'completed', side_effects: ['x'], tokens_in: 1, cost_estimate: 0 };
        mockValidateActionOutcome.mockReturnValue({
          valid: true, data: { status: 'completed', side_effects: ['x'], tokens_in: 1, cost_estimate: 0 }, errors: [],
        });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });

        const res = await PATCH(req(body), routeCtx);
        expect(res.status).toBe(200);
        expect(gatedCalls()[0][3]).toEqual({ status: 'completed', side_effects: ['x'] });
        expect(ungatedCalls()[0][3]).toEqual({ tokens_in: 1, cost_estimate: 0 });
      });
    });

    // `model` stays reportable after the close, but the repository keeps a
    // model that is already stored (first value wins). A cost derived here
    // must therefore be priced from the stored model, or the record would
    // show one model beside a cost for another.
    describe('a stored model is the pricing model', () => {
      const lateUsage = (model) => ({ tokens_in: 1_000_000, tokens_out: 1_000_000, model });
      const derivedCost = () => mockUpdateActionOutcome.mock.calls.at(-1)[3].cost_estimate;
      const run = async (storedModel, requestModel) => {
        const body = lateUsage(requestModel);
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { ...body }, errors: [] });
        mockGetActionStatus.mockResolvedValue({ status: 'completed', model: storedModel });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed', model: storedModel });
        const res = await PATCH(req(body), routeCtx);
        expect(res.status).toBe(200);
      };

      afterEach(() => {
        mockGetActionStatus.mockReset();
      });

      it('prices late tokens from the stored model when the request names another', async () => {
        await run('claude-opus-4-6', 'zz-unpriced-model');
        expect(derivedCost()).toBeGreaterThan(0);
      });

      it('does not price from a request model that the stored model overrides', async () => {
        await run('zz-unpriced-model', 'claude-opus-4-6');
        expect(derivedCost()).toBe(0);
      });

      it('prices from the request model when the action has none yet', async () => {
        await run(null, 'claude-opus-4-6');
        expect(derivedCost()).toBeGreaterThan(0);
      });
    });

    // Containment Verdicts (drizzle/0064) — agent-side flip. Isolated from
    // the outcome-field path above: this is the ONLY containment_status
    // transition an agent-key PATCH may drive (operator promote/discard
    // lives at POST /api/actions/[actionId]/containment).
    describe('executed_despite witness stamp (F0, drizzle/0066)', () => {
      it('stamps a gated row and publishes the update, bypassing outcome validation', async () => {
        const stamped = { action_id: 'act_1', status: 'blocked', executed_despite: 'block' };
        mockStampExecutedDespite.mockResolvedValue(stamped);

        const res = await PATCH(req({ executed_despite: 'block' }), routeCtx);
        const data = await res.json();

        expect(res.status).toBe(200);
        expect(data.action).toEqual(stamped);
        expect(mockStampExecutedDespite).toHaveBeenCalledWith(mockSql, 'org_test', 'act_1', 'block');
        expect(mockPublishOrgEvent).toHaveBeenCalledWith('action.updated', { orgId: 'org_test', action: stamped });
        expect(mockValidateActionOutcome).not.toHaveBeenCalled();
      });

      it('accepts require_approval as a verdict', async () => {
        mockStampExecutedDespite.mockResolvedValue({ action_id: 'act_1', status: 'pending_approval', executed_despite: 'require_approval' });

        const res = await PATCH(req({ executed_despite: 'require_approval' }), routeCtx);

        expect(res.status).toBe(200);
        expect(mockStampExecutedDespite).toHaveBeenCalledWith(mockSql, 'org_test', 'act_1', 'require_approval');
      });

      it('rejects any other verdict value with 400', async () => {
        const res = await PATCH(req({ executed_despite: 'allow' }), routeCtx);

        expect(res.status).toBe(400);
        expect(mockStampExecutedDespite).not.toHaveBeenCalled();
      });

      it('returns 409 when the row is not gated or already stamped (no existence oracle)', async () => {
        mockStampExecutedDespite.mockResolvedValue(null);

        const res = await PATCH(req({ executed_despite: 'block' }), routeCtx);

        expect(res.status).toBe(409);
        expect(mockPublishOrgEvent).not.toHaveBeenCalled();
      });
    });

    describe('containment transition (drizzle/0064)', () => {
      it('flips a contained action to awaiting_promotion and stamps the ref', async () => {
        const flipped = { action_id: 'act_1', containment_status: 'awaiting_promotion', containment_ref: 'dashclaw/contained-act-1' };
        mockSetContainmentAwaiting.mockResolvedValue(flipped);

        const res = await PATCH(req({
          containment_status: 'awaiting_promotion',
          containment_ref: 'dashclaw/contained-act-1',
          agent_id: 'agent_1',
        }), routeCtx);
        const data = await res.json();

        expect(res.status).toBe(200);
        expect(data.action).toEqual(flipped);
        expect(mockSetContainmentAwaiting).toHaveBeenCalledWith(mockSql, 'org_test', 'act_1', 'agent_1', 'dashclaw/contained-act-1');
        expect(mockValidateActionOutcome).not.toHaveBeenCalled();
      });

      it('allows the status flip with no ref (ref omitted)', async () => {
        mockSetContainmentAwaiting.mockResolvedValue({ action_id: 'act_1', containment_status: 'awaiting_promotion' });

        const res = await PATCH(req({ containment_status: 'awaiting_promotion', agent_id: 'agent_1' }), routeCtx);

        expect(res.status).toBe(200);
        expect(mockSetContainmentAwaiting).toHaveBeenCalledWith(mockSql, 'org_test', 'act_1', 'agent_1', undefined);
      });

      it('rejects any containment_status value other than awaiting_promotion with 400', async () => {
        const res = await PATCH(req({ containment_status: 'promoted', agent_id: 'agent_1' }), routeCtx);

        expect(res.status).toBe(400);
        expect(mockSetContainmentAwaiting).not.toHaveBeenCalled();
      });

      it('rejects a containment_ref longer than 256 chars with 400', async () => {
        const res = await PATCH(req({ containment_status: 'awaiting_promotion', containment_ref: 'x'.repeat(257), agent_id: 'agent_1' }), routeCtx);

        expect(res.status).toBe(400);
        expect(mockSetContainmentAwaiting).not.toHaveBeenCalled();
      });

      it('never passes an empty-string ref through — would blank an existing ref via COALESCE', async () => {
        mockSetContainmentAwaiting.mockResolvedValue({ action_id: 'act_1', containment_status: 'awaiting_promotion' });

        await PATCH(req({ containment_status: 'awaiting_promotion', containment_ref: '', agent_id: 'agent_1' }), routeCtx);

        expect(mockSetContainmentAwaiting).toHaveBeenCalledWith(mockSql, 'org_test', 'act_1', 'agent_1', undefined);
      });

      it('returns 409 when the action is not in a contained state (or owned by a different agent — the WHERE gate makes the two indistinguishable)', async () => {
        mockSetContainmentAwaiting.mockResolvedValue(null);

        const res = await PATCH(req({ containment_status: 'awaiting_promotion', agent_id: 'agent_1' }), routeCtx);

        expect(res.status).toBe(409);
      });

      // IMPORTANT 5 (final fix wave, 2026-07-27): binding + ref-format checks.
      it('rejects with 403 AGENT_IDENTITY_REQUIRED when no agent_id is asserted and no token verifies', async () => {
        const res = await PATCH(req({ containment_status: 'awaiting_promotion' }), routeCtx);
        const data = await res.json();

        expect(res.status).toBe(403);
        expect(data.code).toBe('AGENT_IDENTITY_REQUIRED');
        expect(mockSetContainmentAwaiting).not.toHaveBeenCalled();
      });

      it('rejects a containment_ref that does not match the dashclaw/contained-<id> shape with 400', async () => {
        const res = await PATCH(req({
          containment_status: 'awaiting_promotion',
          containment_ref: 'refs/heads/main',
          agent_id: 'agent_1',
        }), routeCtx);

        expect(res.status).toBe(400);
        expect(mockSetContainmentAwaiting).not.toHaveBeenCalled();
      });

      it("a verified JWT's sub overrides a mismatched self-asserted body agent_id", async () => {
        mockResolveAgentIdentity.mockResolvedValueOnce({
          agent_id: 'agent_verified', agent_name: null, verification_status: 'verified', verified: true, jti: 'jti_1', verification: {},
        });
        mockSetContainmentAwaiting.mockResolvedValue({ action_id: 'act_1', containment_status: 'awaiting_promotion' });

        await PATCH(req({ containment_status: 'awaiting_promotion', agent_id: 'agent_spoofed' }), routeCtx);

        expect(mockSetContainmentAwaiting).toHaveBeenCalledWith(mockSql, 'org_test', 'act_1', 'agent_verified', undefined);
      });
    });

    describe('close_if_running (Stop hook contract)', () => {
      beforeEach(() => {
        // Override the default DLP mock which returns `redacted: ''`. For
        // these tests we want non-secret output_summary values to survive
        // the redaction pass untouched so we can assert on them.
        mockScanSensitiveData.mockImplementation((input) => ({
          clean: true,
          redacted: typeof input === 'string' ? input : '',
          findings: [],
        }));
      });

      it('splits close fields and token fields into two gated updates', async () => {
        // Stop hook sends close fields + tokens in one PATCH. Route must:
        //   1. send close fields (status, output_summary, timestamp_end)
        //      with gateStatus='running' — atomic compare-and-set so a
        //      terminal row written by PostToolUse isn't clobbered.
        //   2. send token fields (tokens_in, tokens_out, model)
        //      unconditionally so tokens always land.
        const fullData = {
          status: 'completed',
          output_summary: 'Auto-closed by Stop hook',
          timestamp_end: '2026-04-17T22:00:00Z',
          tokens_in: 100,
          tokens_out: 50,
          model: 'claude-opus-4-6',
        };
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: fullData, errors: [] });
        const closedRow = { action_id: 'act_1', status: 'completed' };
        const tokenedRow = { action_id: 'act_1', status: 'completed', tokens_in: 100 };
        mockUpdateActionOutcome
          .mockResolvedValueOnce(closedRow)   // close call (gated)
          .mockResolvedValueOnce(tokenedRow); // token call (unconditional)

        const res = await PATCH(
          req({ ...fullData, close_if_running: true }),
          routeCtx,
        );
        expect(res.status).toBe(200);

        // Two repository calls — the close one gated, the token one not.
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(2);
        const [, , , closeFields, closeOpts] = mockUpdateActionOutcome.mock.calls[0];
        expect(closeFields).toEqual({
          status: 'completed',
          output_summary: 'Auto-closed by Stop hook',
          timestamp_end: '2026-04-17T22:00:00Z',
        });
        expect(closeOpts).toEqual({ gateStatus: 'running', closeSource: 'stop_autoclose' });

        const [, , , tokenFields, tokenOpts] = mockUpdateActionOutcome.mock.calls[1];
        // tokenFields also carries a server-derived cost_estimate; we don't
        // pin the exact number here (it's covered by billing.test.js) but
        // we do pin the token + model fields and reject any leakage of the
        // close-only fields into this call.
        expect(tokenFields).toMatchObject({
          tokens_in: 100,
          tokens_out: 50,
          model: 'claude-opus-4-6',
        });
        expect(tokenFields).not.toHaveProperty('status');
        expect(tokenFields).not.toHaveProperty('output_summary');
        expect(tokenFields).not.toHaveProperty('timestamp_end');
        // No gate on the token call — tokens apply regardless of status.
        expect(tokenOpts).toBeUndefined();

        // Response returns the token result (most recent), not the close result.
        const body = await res.json();
        expect(body.action).toEqual(tokenedRow);
      });

      it('still records tokens when gate rejects close (already-terminal row)', async () => {
        // Simulates PostToolUse already having closed the action with a real
        // outcome. Close gate returns null (row status != 'running'), but
        // tokens still need to land.
        mockValidateActionOutcome.mockReturnValue({
          valid: true,
          data: {
            status: 'completed',
            output_summary: 'Auto-closed by Stop hook',
            timestamp_end: '2026-04-17T22:00:00Z',
            tokens_in: 42,
            tokens_out: 17,
          },
          errors: [],
        });
        const tokenedRow = { action_id: 'act_1', status: 'failed', tokens_in: 42 };
        mockUpdateActionOutcome
          .mockResolvedValueOnce(null)         // close gate mismatched
          .mockResolvedValueOnce(tokenedRow);  // tokens still apply

        const res = await PATCH(
          req({
            close_if_running: true,
            status: 'completed',
            output_summary: 'Auto-closed by Stop hook',
            timestamp_end: '2026-04-17T22:00:00Z',
            tokens_in: 42,
            tokens_out: 17,
          }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        // PostToolUse's real outcome ('failed') is preserved.
        expect(body.action).toEqual(tokenedRow);
      });

      it('re-fetches current row when gate rejects and there are no token fields', async () => {
        // A Stop hook with no usage to report still sends close_if_running.
        // If the gate mismatches (already terminal) AND there are no token
        // fields, the route falls back to GET so the response is accurate
        // rather than returning 404 for an action that plainly exists.
        mockValidateActionOutcome.mockReturnValue({
          valid: true,
          data: {
            status: 'completed',
            output_summary: 'Auto-closed by Stop hook',
            timestamp_end: '2026-04-17T22:00:00Z',
          },
          errors: [],
        });
        mockUpdateActionOutcome.mockResolvedValueOnce(null); // gate mismatched
        mockGetActionWithRelations.mockResolvedValue({
          action: { action_id: 'act_1', status: 'failed', error_message: 'real failure' },
        });

        const res = await PATCH(
          req({
            close_if_running: true,
            status: 'completed',
            output_summary: 'Auto-closed by Stop hook',
            timestamp_end: '2026-04-17T22:00:00Z',
          }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        // Caller sees the real terminal state, not a fabricated "completed".
        expect(body.action.status).toBe('failed');
      });

      it('persists outcome_metadata.spawned_agent_uuid via the UNGATED token call (Stop-hook path)', async () => {
        mockValidateActionOutcome.mockReturnValue({
          valid: true,
          data: { status: 'completed', timestamp_end: '2026-07-04T00:00:00Z' },
          errors: [],
        });
        mockUpdateActionOutcome
          .mockResolvedValueOnce({ action_id: 'act_1', status: 'completed' }) // gated close
          .mockResolvedValueOnce({ action_id: 'act_1', status: 'completed' }); // ungated lineage

        const res = await PATCH(
          req({
            close_if_running: true,
            status: 'completed',
            timestamp_end: '2026-07-04T00:00:00Z',
            outcome_metadata: { spawned_agent_uuid: 'uuid_spawn_1', exit_code: 0, error_type: 'x' },
          }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(2);
        // Close call stays gated; lineage rides the ungated call's options.
        expect(mockUpdateActionOutcome.mock.calls[0][4]).toEqual({ gateStatus: 'running', closeSource: 'stop_autoclose' });
        expect(mockUpdateActionOutcome.mock.calls[1][4]).toEqual({ spawnedAgentUuid: 'uuid_spawn_1' });
        // The rest of outcome_metadata stays dropped — never a repository field.
        for (const call of mockUpdateActionOutcome.mock.calls) {
          expect(call[3]).not.toHaveProperty('outcome_metadata');
          expect(call[3]).not.toHaveProperty('exit_code');
          expect(call[3]).not.toHaveProperty('error_type');
        }
      });

      it('lineage stamp still lands when the close gate rejects (already-terminal row)', async () => {
        // Sync spawn: the spawn's PostToolUse patch arrives after Stop
        // auto-closed the spawn row. The gated close returns null but the
        // ungated lineage write must still land and return the row.
        mockValidateActionOutcome.mockReturnValue({
          valid: true,
          data: { status: 'completed', timestamp_end: '2026-07-04T00:00:00Z' },
          errors: [],
        });
        const terminalRow = { action_id: 'act_1', status: 'completed' };
        mockUpdateActionOutcome
          .mockResolvedValueOnce(null)          // gate mismatched (terminal)
          .mockResolvedValueOnce(terminalRow);  // lineage write applies anyway

        const res = await PATCH(
          req({
            close_if_running: true,
            status: 'completed',
            timestamp_end: '2026-07-04T00:00:00Z',
            outcome_metadata: { spawned_agent_uuid: 'uuid_spawn_2' },
          }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(2);
        expect(mockUpdateActionOutcome.mock.calls[1][4]).toEqual({ spawnedAgentUuid: 'uuid_spawn_2' });
        const body = await res.json();
        expect(body.action).toEqual(terminalRow);
      });

      it.each([
        ['the Stop hook', { close_if_running: true }],
        ['the outcome hook', {}],
      ])('stores an unconfirmed close from %s as unknown', async (_name, extra) => {
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'unknown' });
        const res = await PATCH(req({ status: 'completed', unconfirmed: true, ...extra }), routeCtx);
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome.mock.calls[0][3]).toEqual({ status: 'unknown' });
      });

      it('leaves a failed status alone, and ignores the flag unless it is true', async () => {
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'x' });
        for (const [status, unconfirmed] of [['failed', true], ['completed', 'true']]) {
          mockUpdateActionOutcome.mockClear();
          mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status }, errors: [] });
          await PATCH(req({ status, unconfirmed }), routeCtx);
          expect(mockUpdateActionOutcome.mock.calls[0][3]).toEqual({ status });
        }
      });

      it('omits close_if_running from validated data so the flag never hits the DB', async () => {
        // The flag is a route-level contract, not a column. validateActionOutcome
        // is called with the full body, but only validated fields go to the
        // repository. This guards against accidentally persisting the flag.
        mockValidateActionOutcome.mockReturnValue({
          valid: true,
          data: { status: 'completed', timestamp_end: '2026-04-17T22:00:00Z' },
          errors: [],
        });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });

        const res = await PATCH(
          req({ close_if_running: true, status: 'completed', timestamp_end: '2026-04-17T22:00:00Z' }),
          routeCtx,
        );
        expect(res.status).toBe(200);

        // Inspect every call — none should have close_if_running in the
        // fields object passed to the repository.
        for (const call of mockUpdateActionOutcome.mock.calls) {
          const fields = call[3];
          expect(fields).not.toHaveProperty('close_if_running');
        }
      });
    });

    describe('outcome_metadata.spawned_agent_uuid (fleet attribution, normal PATCH path)', () => {
      it('persists the key via the ungated call on the normal completion path', async () => {
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
        mockUpdateActionOutcome
          .mockResolvedValueOnce({ action_id: 'act_1', status: 'completed' }) // gated close
          .mockResolvedValueOnce({ action_id: 'act_1', status: 'completed' }); // ungated lineage

        const res = await PATCH(
          req({ status: 'completed', outcome_metadata: { spawned_agent_uuid: 'uuid_norm', exit_code: 1 } }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(2);
        expect(mockUpdateActionOutcome.mock.calls[0][4]).toEqual({ gateStatus: 'running', closeSource: 'outcome' });
        expect(mockUpdateActionOutcome.mock.calls[1][4]).toEqual({ spawnedAgentUuid: 'uuid_norm' });
        for (const call of mockUpdateActionOutcome.mock.calls) {
          expect(call[3]).not.toHaveProperty('outcome_metadata');
          expect(call[3]).not.toHaveProperty('exit_code');
        }
      });

      it('ignores a non-string or oversized spawned_agent_uuid (no extra repository call)', async () => {
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });

        let res = await PATCH(
          req({ status: 'completed', outcome_metadata: { spawned_agent_uuid: 12345 } }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(1); // gated close only

        mockUpdateActionOutcome.mockClear();
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });
        res = await PATCH(
          req({ status: 'completed', outcome_metadata: { spawned_agent_uuid: 'x'.repeat(201) } }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(1);
      });

      it('ignores a non-object outcome_metadata', async () => {
        mockValidateActionOutcome.mockReturnValue({ valid: true, data: { status: 'completed' }, errors: [] });
        mockUpdateActionOutcome.mockResolvedValue({ action_id: 'act_1', status: 'completed' });
        const res = await PATCH(
          req({ status: 'completed', outcome_metadata: 'uuid_not_an_object' }),
          routeCtx,
        );
        expect(res.status).toBe(200);
        expect(mockUpdateActionOutcome).toHaveBeenCalledTimes(1);
      });
    });
  });
});
