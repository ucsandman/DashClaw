import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonTokensFor, hashLinkToken, mintLinkToken } from '../../app/lib/approval-channels/tokens.ts';

const {
  mockFetch, mockGetActionStatus, mockRecordApproval, afterCallbacks,
  tokenRows, mockConsume, mockBurn, mockRelease,
  mockExpire, mockCheckAndRecord, mockLogActivity, mockPublish, mockWebhooks, mockClear,
} = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockGetActionStatus: vi.fn(),
  mockRecordApproval: vi.fn(),
  afterCallbacks: [],
  // approval_channel_tokens, with the same conditions the SQL has.
  tokenRows: new Map(),
  mockConsume: vi.fn(),
  mockBurn: vi.fn(),
  mockRelease: vi.fn(),
  mockExpire: vi.fn(),
  mockCheckAndRecord: vi.fn(),
  mockLogActivity: vi.fn(async () => {}),
  mockPublish: vi.fn(async () => {}),
  mockWebhooks: vi.fn(async () => {}),
  mockClear: vi.fn(async () => {}),
}));

vi.stubGlobal('fetch', mockFetch);
vi.mock('../../app/lib/db.js', () => ({ getSql: () => ({}) }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal()),
  after: (work) => { afterCallbacks.push(work); },
}));
// The real shared resolver and the real replay guard run here. Only the
// repositories and the side effects they schedule are faked, so these tests
// prove what the route does to an action, not which helper it called.
vi.mock('../../app/lib/repositories/actions.repository.js', () => ({
  getActionStatus: (...a) => mockGetActionStatus(...a),
  getActionSummary: async (_sql, _org, id) => ({ action_id: id, agent_id: 'a', risk_score: 10 }),
  isApprovalOverdue: (row) => row.overdue === true,
  expireOverdueApproval: (...a) => mockExpire(...a),
  recordApproval: (...a) => mockRecordApproval(...a),
}));
vi.mock('../../app/lib/repositories/jti-replay.repository.js', () => ({
  checkAndRecord: (...a) => mockCheckAndRecord(...a),
}));
vi.mock('../../app/lib/repositories/approval-channel-tokens.repository.js', () => ({
  getChannelToken: async (_sql, id) => tokenRows.get(id) ?? null,
  consumeChannelToken: (...a) => mockConsume(...a),
  burnChannelToken: (...a) => mockBurn(...a),
  releaseChannelToken: (...a) => mockRelease(...a),
  findLiveTokenByReplyCode: vi.fn(),
}));
vi.mock('../../app/lib/audit.js', () => ({ logActivity: (...a) => mockLogActivity(...a) }));
vi.mock('../../app/lib/events.js', () => ({
  EVENTS: { ACTION_UPDATED: 'action.updated' },
  publishOrgEvent: (...a) => mockPublish(...a),
}));
vi.mock('../../app/lib/webhooks.js', () => ({ fireWebhooksForApproval: (...a) => mockWebhooks(...a) }));
vi.mock('../../app/lib/guard/calibration-feedback.js', () => ({ ingestApprovalAdjudication: vi.fn(async () => {}) }));
vi.mock('../../app/lib/approvalNotifications.js', () => ({ clearApprovalNotifications: (...a) => mockClear(...a) }));

const { POST } = await import('../../app/api/telegram/webhook/route.js');

let nextUpdateId = 1000;
// First claim of a nonce wins, like the ON CONFLICT DO NOTHING insert.
function resetReplayStore() {
  const seen = new Set();
  mockCheckAndRecord.mockImplementation(async (_sql, { issuer, jti }) => {
    const key = `${issuer}|${jti}`;
    if (seen.has(key)) return 'replayed';
    seen.add(key);
    return 'unique';
  });
}

function resetTokenStore() {
  tokenRows.clear();
  mockConsume.mockImplementation(async (_sql, { id, orgId, decision }) => {
    const row = tokenRows.get(id);
    if (!row || row.org_id !== orgId || row.consumed_decision || Date.parse(row.expires_at) <= Date.now()) return null;
    row.consumed_decision = decision;
    return row;
  });
  mockBurn.mockImplementation(async (_sql, { id, orgId, channel }) => {
    const row = tokenRows.get(id);
    if (!row || row.org_id !== orgId || row.channel !== channel || row.consumed_decision) return false;
    row.consumed_decision = 'compromised';
    return true;
  });
  mockRelease.mockImplementation(async (_sql, id) => {
    const row = tokenRows.get(id);
    if (row && ['allow', 'deny'].includes(row.consumed_decision)) row.consumed_decision = null;
  });
}

// Store a live row the way mintChannelLink does and return its real tokens.
function mint(over = {}) {
  const { rowId, token } = mintLinkToken();
  tokenRows.set(rowId, {
    id: rowId, org_id: 'org_tele', action_id: 'act_abc12345', channel: 'telegram', recipient: '42',
    token_hash: hashLinkToken(token), consumed_decision: null,
    expires_at: new Date(Date.now() + 600_000).toISOString(), ...over,
  });
  return buttonTokensFor(rowId);
}
const approveData = (over) => `ap:${mint(over).allow}`;
const denyData = (over) => `dn:${mint(over).deny}`;

async function flushAfter() {
  for (const work of afterCallbacks.splice(0)) await work();
}

// Every real update carries a fresh update_id. Pass one to model a replay.
function req(update, headers = {}) {
  const body = { update_id: nextUpdateId++, ...update };
  return rawReq(JSON.stringify(body), headers);
}

function rawReq(raw, headers = {}) {
  return new Request('http://localhost:3000/api/telegram/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw,
  });
}

process.env.NEXTAUTH_SECRET = 'test-secret-with-enough-length';
const ORIGINAL_ENV = { ...process.env };

describe('POST /api/telegram/webhook — auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('returns 401 when X-Telegram-Bot-Api-Secret-Token is missing', async () => {
    const res = await POST(req({ callback_query: { id: 'cq1' } }));
    expect(res.status).toBe(401);
    expect(mockGetActionStatus).not.toHaveBeenCalled();
  });

  it('returns 401 when the secret does not match', async () => {
    const res = await POST(req(
      { callback_query: { id: 'cq1' } },
      { 'X-Telegram-Bot-Api-Secret-Token': 'WRONG' },
    ));
    expect(res.status).toBe(401);
    expect(mockGetActionStatus).not.toHaveBeenCalled();
  });

  it('returns 401 when the secret length differs from expected', async () => {
    // Regression for timingSafeEqual — different-length buffers must not throw.
    const res = await POST(req(
      { callback_query: { id: 'cq1' } },
      { 'X-Telegram-Bot-Api-Secret-Token': 'SHORT' },
    ));
    expect(res.status).toBe(401);
  });

  it('returns 401 when callback sender is not the admin chat', async () => {
    // Collapsed 403 → 401 so the endpoint does not leak "secret correct but
    // chat_id wrong" as a distinguishable response.
    const res = await POST(req(
      { callback_query: { id: 'cq1', from: { id: 9999 }, data: approveData() } },
      { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' },
    ));
    expect(res.status).toBe(401);
    expect(mockRecordApproval).not.toHaveBeenCalled();
  });
});

describe('POST /api/telegram/webhook — callback_data validation', () => {
  const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('returns 200 and answers with toast when callback_data is malformed', async () => {
    const res = await POST(req(
      { callback_query: { id: 'cq1', from: { id: 42 }, data: 'WAT:act_abc' } },
      AUTH,
    ));
    expect(res.status).toBe(200);
    expect(mockGetActionStatus).not.toHaveBeenCalled();

    const ackCall = mockFetch.mock.calls.find(([u]) =>
      u.includes('/answerCallbackQuery'));
    expect(ackCall).toBeDefined();
    expect(JSON.parse(ackCall[1].body).text).toContain('Unknown');
  });

  it('returns 200 when callback_data is missing entirely', async () => {
    const res = await POST(req(
      { callback_query: { id: 'cq1', from: { id: 42 } } },
      AUTH,
    ));
    expect(res.status).toBe(200);
    expect(mockGetActionStatus).not.toHaveBeenCalled();

    const ackCall = mockFetch.mock.calls.find(([u]) =>
      u.includes('/answerCallbackQuery'));
    expect(ackCall).toBeDefined();
    expect(JSON.parse(ackCall[1].body).text).toContain('Unknown');
  });

  it('refuses the old action id buttons and says why', async () => {
    mockGetActionStatus.mockResolvedValue({ status: 'pending_approval' });
    const res = await POST(req(
      { callback_query: { id: 'cq1', from: { id: 42 }, data: 'ap:act_550e8400-e29b-41d4-a716-446655440000' } },
      AUTH,
    ));
    expect(res.status).toBe(200);
    expect(mockRecordApproval).not.toHaveBeenCalled();
    expect(mockGetActionStatus).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).text)
      .toBe('This button is from an older DashClaw version. Open DashClaw to answer.');
  });
});

describe('POST /api/telegram/webhook — approve', () => {
  const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' };
  const pending = {
    action_id: 'act_abc12345',
    status: 'pending_approval',
    agent_id: 'openclaw-tg',
    action_type: 'deploy',
    declared_goal: 'Push release v0.4.2',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    mockGetActionStatus.mockResolvedValue(pending);
    mockRecordApproval.mockResolvedValue({ ...pending, status: 'running' });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('calls recordApproval with allow + synthesized user id, edits message, acks callback', async () => {
    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);
    expect(mockGetActionStatus).toHaveBeenCalledWith(
      expect.anything(), 'org_tele', 'act_abc12345',
    );
    expect(mockRecordApproval).toHaveBeenCalledWith(
      expect.anything(), 'org_tele', 'act_abc12345',
      expect.objectContaining({
        decision: 'allow',
        newStatus: 'running',
        errorMessage: null,
        userId: 'telegram:42',
      }),
    );

    const editCall = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    expect(editCall).toBeDefined();
    const editBody = JSON.parse(editCall[1].body);
    // chat_id is always pulled from TELEGRAM_ADMIN_CHAT_ID (env), not the body
    expect(editBody.chat_id).toBe('42');
    expect(editBody.message_id).toBe(1001);
    expect(editBody.text).toContain('✅ Approved');
    expect(editBody.reply_markup).toEqual({ inline_keyboard: [] });

    const ackCall = mockFetch.mock.calls.find(([u]) => u.includes('/answerCallbackQuery'));
    expect(ackCall).toBeDefined();
  });

  it('acks the callback BEFORE the recordApproval DB call (prevents Telegram retries)', async () => {
    // Capture fetch call order relative to recordApproval call order.
    const ackIndexes = [];
    mockFetch.mockImplementation((url) => {
      if (url.includes('/answerCallbackQuery')) {
        ackIndexes.push(mockRecordApproval.mock.calls.length);
      }
      return Promise.resolve({ ok: true, status: 200 });
    });

    await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    // First ack must happen before recordApproval has been called.
    expect(ackIndexes[0]).toBe(0);
  });
});

describe('POST /api/telegram/webhook — deny', () => {
  const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' };
  const pending = {
    action_id: 'act_abc12345',
    status: 'pending_approval',
    agent_id: 'a', action_type: 'deploy', declared_goal: 'g',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    mockGetActionStatus.mockResolvedValue(pending);
    mockRecordApproval.mockResolvedValue({ ...pending, status: 'failed' });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('calls recordApproval with deny + "Denied via Telegram" reason', async () => {
    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: denyData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);
    expect(mockRecordApproval).toHaveBeenCalledWith(
      expect.anything(), 'org_tele', 'act_abc12345',
      expect.objectContaining({
        decision: 'deny',
        newStatus: 'failed',
        errorMessage: 'Denied via Telegram',
        userId: 'telegram:42',
      }),
    );
    const editCall = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    const editBody = JSON.parse(editCall[1].body);
    expect(editBody.chat_id).toBe('42'); // always from env
    expect(editBody.text).toContain('❌ Denied');
  });
});

describe('POST /api/telegram/webhook — idempotency and errors', () => {
  const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('does not call recordApproval when action is already resolved, and edits with "Already resolved"', async () => {
    mockGetActionStatus.mockResolvedValue({
      action_id: 'act_abc12345', status: 'completed',
      agent_id: 'a', action_type: 'deploy', declared_goal: 'g',
    });

    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);
    expect(mockRecordApproval).not.toHaveBeenCalled();

    const editCall = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    expect(JSON.parse(editCall[1].body).text).toContain('Already resolved');

    // Ack still fires (before DB work); text lives in editMessage now.
    const ackCall = mockFetch.mock.calls.find(([u]) => u.includes('/answerCallbackQuery'));
    expect(ackCall).toBeDefined();
  });

  it('reports the current status when recordApproval returns null (race)', async () => {
    // Simulates atomic status guard in recordApproval detecting that another
    // caller already resolved the action between the status read
    // and the UPDATE.
    mockGetActionStatus
      .mockResolvedValue({ action_id: 'act_abc12345', status: 'running' })
      .mockResolvedValueOnce({ action_id: 'act_abc12345', status: 'pending_approval' });
    mockRecordApproval.mockResolvedValue(null);

    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);

    const editCall = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    expect(editCall).toBeDefined();
    expect(JSON.parse(editCall[1].body).text).toBe('⚠️ Already resolved — status: running');
  });

  it('short-circuits with "Action not found" when getActionSummary returns null', async () => {
    mockGetActionStatus.mockResolvedValue(null);

    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);
    expect(mockRecordApproval).not.toHaveBeenCalled();
    const editCall = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    expect(editCall).toBeDefined();
    expect(JSON.parse(editCall[1].body).text).toContain('Action not found');
  });

  it('surfaces misconfig when TELEGRAM_APPROVER_ORG_ID is missing', async () => {
    delete process.env.TELEGRAM_APPROVER_ORG_ID;

    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);
    expect(mockGetActionStatus).not.toHaveBeenCalled();
    const editCall = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    expect(editCall).toBeDefined();
    expect(JSON.parse(editCall[1].body).text).toContain('misconfigured');
  });

  it('still acks the callback when recordApproval throws', async () => {
    mockGetActionStatus.mockResolvedValue({
      action_id: 'act_abc12345', status: 'pending_approval',
      agent_id: 'a', action_type: 'deploy', declared_goal: 'g',
    });
    mockRecordApproval.mockRejectedValue(new Error('DB down'));

    const res = await POST(req(
      {
        callback_query: {
          id: 'cq1',
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 1001 },
          data: approveData(),
        },
      },
      AUTH,
    ));

    expect(res.status).toBe(200);
    const ackCall = mockFetch.mock.calls.find(([u]) => u.includes('/answerCallbackQuery'));
    expect(ackCall).toBeDefined();

    // The person is told to answer in DashClaw. The token stays spent: the
    // secret header does not cover the body, so a token that was presented
    // once must never work again, even after a failure on our side.
    expect(mockFetch.mock.calls.some(([u]) => u.includes('/editMessageText'))).toBe(false);
    const notice = mockFetch.mock.calls.find(([u]) => u.includes('/sendMessage'));
    expect(JSON.parse(notice[1].body)).toMatchObject({ chat_id: '42', text: expect.stringContaining('Open DashClaw') });
    expect(mockRelease).not.toHaveBeenCalled();
    expect([...tokenRows.values()][0].consumed_decision).toBe('allow');
  });
});

describe('POST /api/telegram/webhook: shared resolver, replay, expiry, emulator', () => {
  const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' };
  const pending = {
    action_id: 'act_abc12345', status: 'pending_approval',
    agent_id: 'a', action_type: 'deploy', declared_goal: 'g',
  };
  const tap = (over = {}) => ({
    update_id: 77,
    callback_query: {
      id: 'cq_replay', from: { id: 42 },
      message: { chat: { id: 42 }, message_id: 1001 },
      data: approveData(),
    },
    ...over,
  });
  const editText = () => {
    const call = mockFetch.mock.calls.find(([u]) => u.includes('/editMessageText'));
    return call ? JSON.parse(call[1].body).text : null;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    // Always pending: only the replay guard can stop a second resolution.
    mockGetActionStatus.mockResolvedValue(pending);
    mockRecordApproval.mockResolvedValue({ ...pending, status: 'running' });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('publishes the realtime event and defers audit, channel clearing and webhooks', async () => {
    await POST(req(tap(), AUTH));
    expect(mockPublish).toHaveBeenCalledWith('action.updated', expect.objectContaining({ orgId: 'org_tele' }));
    expect(mockLogActivity).not.toHaveBeenCalled();
    await flushAfter();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'telegram:42', action: 'action.allowed' }), expect.anything());
    expect(mockClear).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ actionId: 'act_abc12345', decision: 'allow', resolvedVia: 'telegram' }));
    expect(mockWebhooks).toHaveBeenCalledWith('org_tele', 'approval_granted', expect.anything(), expect.anything());
  });

  it('a replayed update answers 200 and does nothing', async () => {
    await POST(req(tap(), AUTH));
    expect(mockRecordApproval).toHaveBeenCalledTimes(1);
    mockFetch.mockClear();

    const res = await POST(req(tap(), AUTH));
    expect(res.status).toBe(200);
    expect(mockRecordApproval).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers 503 and does not resolve when the replay store is unavailable', async () => {
    mockCheckAndRecord.mockResolvedValue('unavailable');
    const res = await POST(req(tap(), AUTH));
    expect(res.status).toBe(503);
    expect(mockRecordApproval).not.toHaveBeenCalled();
  });

  it('answers 503 and does not resolve when the update has no update_id', async () => {
    const res = await POST(req(tap({ update_id: undefined }), AUTH));
    expect(res.status).toBe(503);
    expect(mockRecordApproval).not.toHaveBeenCalled();
  });

  it('an unauthenticated update cannot burn a nonce', async () => {
    const res = await POST(req(tap(), { 'X-Telegram-Bot-Api-Secret-Token': 'WRONG!' }));
    expect(res.status).toBe(401);
    expect(mockCheckAndRecord).not.toHaveBeenCalled();
  });

  it('says so honestly when the approval has expired', async () => {
    mockGetActionStatus.mockResolvedValue({ ...pending, overdue: true });
    mockExpire.mockResolvedValue({ ...pending, status: 'expired' });
    await POST(req(tap(), AUTH));
    expect(mockRecordApproval).not.toHaveBeenCalled();
    expect(editText()).toContain('Expired. The agent stopped waiting, so this can no longer release anything.');
  });

  it('talks to the emulator when DASHCLAW_CHANNEL_EMULATOR_URL is loopback', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = 'http://127.0.0.1:4010';
    await POST(req(tap(), AUTH));
    expect(mockFetch.mock.calls.map(([u]) => u)).toEqual([
      'http://127.0.0.1:4010/telegram/botTBOT/answerCallbackQuery',
      'http://127.0.0.1:4010/telegram/botTBOT/editMessageText',
    ]);
  });

  it('ignores an emulator URL that is not loopback', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = 'http://evil.example:4010';
    await POST(req(tap(), AUTH));
    expect(mockFetch.mock.calls.map(([u]) => u)).toEqual([
      'https://api.telegram.org/botTBOT/answerCallbackQuery',
      'https://api.telegram.org/botTBOT/editMessageText',
    ]);
  });
});

describe('POST /api/telegram/webhook: the button carries the proof', () => {
  const AUTH = { 'X-Telegram-Bot-Api-Secret-Token': 'S3CRET' };
  const pending = {
    action_id: 'act_abc12345', status: 'pending_approval',
    agent_id: 'a', action_type: 'deploy', declared_goal: 'g',
  };
  let n = 0;
  const tap = (data, from = { id: 42 }) => ({
    callback_query: { id: `cq_${n++}`, from, message: { chat: { id: 42 }, message_id: 1001 }, data },
  });
  const texts = () => mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body).text).filter(Boolean);
  const REFUSED = 'That approval was not found or this button is no longer valid. Open DashClaw to answer.';

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    resetReplayStore();
    resetTokenStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.TELEGRAM_BOT_TOKEN = 'TBOT';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'S3CRET';
    process.env.TELEGRAM_ADMIN_CHAT_ID = '42';
    process.env.TELEGRAM_APPROVER_ORG_ID = 'org_tele';
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    mockGetActionStatus.mockResolvedValue(pending);
    mockRecordApproval.mockResolvedValue({ ...pending, status: 'running' });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it('a valid tap resolves the action its token names, once', async () => {
    const data = approveData({ action_id: 'act_from_the_row' });
    await POST(req(tap(data), AUTH));
    expect(mockRecordApproval).toHaveBeenCalledTimes(1);
    expect(mockRecordApproval.mock.calls[0][2]).toBe('act_from_the_row');

    // Same token under fresh update and callback ids: the replay key is new, the token is spent.
    mockFetch.mockClear();
    await POST(req(tap(data), AUTH));
    expect(mockRecordApproval).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual([REFUSED]);
  });

  it.each([
    ['an Approve token sent as a denial', () => `dn:${mint().allow}`],
    ['a Deny token sent as an approval', () => `ap:${mint().deny}`],
    ['a token minted for another recipient', () => approveData({ recipient: '43' })],
    ['a token minted with no recipient', () => approveData({ recipient: null })],
    ['a token from another channel', () => approveData({ channel: 'teams' })],
    ['a token from another org', () => approveData({ org_id: 'org_other' })],
    ['an expired token', () => approveData({ expires_at: new Date(Date.now() - 1000).toISOString() })],
    ['a made up token', () => `ap:${'A'.repeat(22)}.${'A'.repeat(22)}`],
  ])('%s does not resolve and leaves the message alone', async (_name, data) => {
    const res = await POST(req(tap(data()), AUTH));
    expect(res.status).toBe(200);
    expect(mockRecordApproval).not.toHaveBeenCalled();
    expect(texts()).toEqual([REFUSED]);
    expect(mockFetch.mock.calls.some(([u]) => u.includes('/editMessageText'))).toBe(false);
  });

  it('does not resolve when the token store throws', async () => {
    mockConsume.mockRejectedValue(new Error('db down'));
    const res = await POST(req(tap(approveData()), AUTH));
    expect(res.status).toBe(200);
    expect(mockRecordApproval).not.toHaveBeenCalled();
    expect(texts()[0]).toContain('Approval failed');
  });

  it.each([
    ['a wrong secret', (d) => req(tap(d), { 'X-Telegram-Bot-Api-Secret-Token': 'WRONG!' })],
    ['a missing secret', (d) => req(tap(d))],
    ['a sender who is not the admin', (d) => req(tap(d, { id: 9999 }), AUTH)],
    ['a wrong secret and a body that is not JSON', (d) => rawReq(`{"data":"${d}", oops`)],
    ['a wrong secret and a JSON escaped token', (d) => rawReq(JSON.stringify(tap(d)).replace(d, d.replace(':', '\\u003a')))],
  ])('%s burns a genuine token, so a later authentic tap fails', async (_name, build) => {
    const data = approveData();
    const res = await POST(build(data));
    expect(res.status).toBe(401);
    expect(mockBurn).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();

    await POST(req(tap(data), AUTH));
    expect(mockRecordApproval).not.toHaveBeenCalled();
  });

  it.each([
    ['a forged token', () => `ap:${'A'.repeat(22)}.${'A'.repeat(22)}`],
    ['no token', () => 'ap:act_abc12345'],
  ])('an unauthenticated request with %s never reaches the token store', async (_name, data) => {
    expect((await POST(req(tap(data())))).status).toBe(401);
    expect(mockBurn).not.toHaveBeenCalled();
  });

  it('still answers 401 when the burn fails', async () => {
    mockBurn.mockRejectedValue(new Error('db down'));
    expect((await POST(req(tap(approveData())))).status).toBe(401);
  });

  it.each([
    ['blank allowlist, no sender', '', undefined],
    ['blank allowlist, blank sender', '', { id: '' }],
    ['missing allowlist, no sender', undefined, undefined],
    ['missing allowlist, sender named undefined', undefined, { id: 'undefined' }],
    ['configured allowlist, no sender id', '42', {}],
  ])('refuses: %s', async (_name, admin, from) => {
    if (admin === undefined) delete process.env.TELEGRAM_ADMIN_CHAT_ID;
    else process.env.TELEGRAM_ADMIN_CHAT_ID = admin;
    // null, not undefined: undefined would fall back to the default sender.
    const res = await POST(req(tap(approveData({ recipient: '' }), from ?? null), AUTH));
    expect(res.status).toBe(401);
    expect(mockRecordApproval).not.toHaveBeenCalled();
  });
});
