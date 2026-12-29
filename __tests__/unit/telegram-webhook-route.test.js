import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { resolveRemoteApproval } = vi.hoisted(() => ({ resolveRemoteApproval: vi.fn() }));
vi.mock('../../app/lib/db.js', () => ({ getSql: () => ({}) }));
vi.mock('../../app/lib/remoteApprovalCallback', async (load) => ({
  ...await load(), resolveRemoteApproval,
}));

const { POST } = await import('../../app/api/telegram/webhook/route.js');
const providerFetch = vi.fn();
const actionId = 'act_550e8400-e29b-41d4-a716-446655440000';
const callback = {
  id: 'callback', data: 'ap:' + actionId, from: { id: 42 },
  message: { message_id: 100, chat: { id: 42, type: 'private' } },
};

function request(cb, presented = '<webhook-proof>') {
  return new Request('http://localhost/api/telegram/webhook', {
    method: 'POST',
    headers: presented === null ? {} : { 'X-Telegram-Bot-Api-Secret-Token': presented },
    body: JSON.stringify({ callback_query: cb }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', providerFetch);
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', '<webhook-proof>');
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '42');
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_tele');
  vi.stubEnv('DASHCLAW_ALERTS_TELEGRAM', 'true');
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  providerFetch.mockResolvedValue({ ok: true });
  resolveRemoteApproval.mockResolvedValue('approved');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([null, '<different-key>', 'wrong'])('rejects an invalid or absent webhook proof %s', async (value) => {
  expect((await POST(request(callback, value))).status).toBe(401);
  expect(resolveRemoteApproval).not.toHaveBeenCalled();
});

it('rejects a different sender, group chat and missing organization', async () => {
  const otherUser = { ...callback, from: { id: 43 } };
  const group = { ...callback, message: { ...callback.message, chat: { id: 42, type: 'group' } } };
  const otherChat = { ...callback, message: { ...callback.message, chat: { id: 43, type: 'private' } } };
  for (const value of [otherUser, group, otherChat]) expect((await POST(request(value))).status).toBe(401);
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', undefined);
  expect((await POST(request(callback))).status).toBe(401);
  expect(resolveRemoteApproval).not.toHaveBeenCalled();
  expect(providerFetch).not.toHaveBeenCalled();
});

it.each(['WAT:act_abc', undefined, 42])('acknowledges malformed callback data %s without DB work', async (data) => {
  expect((await POST(request({ ...callback, data }))).status).toBe(200);
  expect(resolveRemoteApproval).not.toHaveBeenCalled();
  expect(JSON.parse(providerFetch.mock.calls[0][1].body).text).toBe('Unknown button');
});

it.each([
  ['ap', 'allow', actionId], ['dn', 'deny', 'act_gd_0123456789abcdef'], ['ap', 'allow', 'act_sim_abcd1234'],
])('acks and binds %s to the provider message before resolving', async (verb, decision, id) => {
  expect((await POST(request({ ...callback, data: verb + ':' + id }))).status).toBe(200);
  expect(providerFetch.mock.calls[0][0]).toContain('answerCallbackQuery');
  expect(providerFetch.mock.invocationCallOrder[0]).toBeLessThan(resolveRemoteApproval.mock.invocationCallOrder[0]);
  expect(resolveRemoteApproval).toHaveBeenCalledWith(expect.anything(), {
    actionId: id, orgId: 'org_tele', channel: 'telegram', providerUserId: '42',
    decision, channelRef: '42', messageId: '100',
  });
});

it.each(['review', 'closed', 'expired'])('removes stale buttons with an inbox link for %s', async (outcome) => {
  resolveRemoteApproval.mockResolvedValue(outcome);
  expect((await POST(request(callback))).status).toBe(200);
  const [, edit] = providerFetch.mock.calls[1];
  expect(JSON.parse(edit.body)).toMatchObject({
    chat_id: '42', message_id: 100, reply_markup: { inline_keyboard: [] },
    text: expect.stringContaining('/approvals#approval-' + actionId),
  });
});

it('leaves untracked messages and transient failures alone after ack', async () => {
  resolveRemoteApproval.mockResolvedValueOnce('untracked').mockRejectedValueOnce(new Error('service unavailable'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await POST(request(callback))).status).toBe(200);
  expect((await POST(request(callback))).status).toBe(200);
  expect(providerFetch.mock.calls.map(([url]) => url.endsWith('/answerCallbackQuery'))).toEqual([true, true]);
});
