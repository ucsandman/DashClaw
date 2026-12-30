import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockRecord, mockListOpen, mockMarkCleared } = vi.hoisted(() => ({
  mockRecord: vi.fn(async () => {}),
  mockListOpen: vi.fn(),
  mockMarkCleared: vi.fn(async () => {}),
}));

vi.mock('@/lib/repositories/approval-notifications.repository.js', () => ({
  recordApprovalNotification: mockRecord,
  listOpenApprovalNotifications: mockListOpen,
  markApprovalNotificationsCleared: mockMarkCleared,
}));

vi.mock('@/lib/repositories/actions.repository.js', () => ({
  getActionStatus: vi.fn(async () => ({ status: 'pending_approval' })),
}));

import { recordSentApprovalNotification, clearApprovalNotifications } from '@/lib/approvalNotifications.js';

const sql = {};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DISCORD_BOT_TOKEN = 'disc-token';
  process.env.TELEGRAM_BOT_TOKEN = 'tg-token';
  global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.TELEGRAM_BOT_TOKEN;
});

describe('recordSentApprovalNotification', () => {
  it('inserts a notification row', async () => {
    await recordSentApprovalNotification(sql, {
      orgId: 'o1', actionId: 'act_1', channel: 'discord', messageId: 'm1', channelRef: 'c1',
    });
    expect(mockRecord).toHaveBeenCalledWith(sql, expect.objectContaining({ orgId: 'o1', channel: 'discord', messageId: 'm1' }));
  });

  it('never throws if the repo insert fails', async () => {
    mockRecord.mockRejectedValueOnce(new Error('insert failed'));
    await expect(
      recordSentApprovalNotification(sql, { orgId: 'o1', actionId: 'a', channel: 'telegram', messageId: 'm' }),
    ).resolves.toBeUndefined();
  });
});

describe('clearApprovalNotifications', () => {
  const twoChannels = () => [
    { id: '1', org_id: 'o1', action_id: 'act_1', channel: 'discord', message_id: 'dm', channel_ref: 'dc', created_at: '', cleared_at: null },
    { id: '2', org_id: 'o1', action_id: 'act_1', channel: 'telegram', message_id: '42', channel_ref: 'tc', created_at: '', cleared_at: null },
  ];

  it('edits BOTH channels + marks cleared when resolved via dashboard', async () => {
    mockListOpen.mockResolvedValue(twoChannels());
    await clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'act_1', decision: 'allow', resolvedBy: 'usr_1', resolvedVia: 'dashboard' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const urls = global.fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('discord.com') && u.includes('/messages/dm'))).toBe(true);
    expect(urls.some((u) => u.includes('api.telegram.org') && u.includes('editMessageText'))).toBe(true);
    expect(mockMarkCleared).toHaveBeenCalledWith(sql, 'o1', 'act_1', ['1', '2']);
  });

  it('clears both the originating provider and the other channel', async () => {
    mockListOpen.mockResolvedValue(twoChannels());
    await clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'act_1', decision: 'deny', resolvedBy: 'telegram:5', resolvedVia: 'telegram' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(String(global.fetch.mock.calls[0][0])).toContain('discord.com');
    expect(mockMarkCleared).toHaveBeenCalled();
  });

  it.each([
    ['allow', 'Approved in DashClaw.'],
    ['deny', 'Denied in DashClaw.'],
    ['resolved', 'This approval is closed. View the outcome in DashClaw.'],
  ])('removes the buttons and names nobody after %s', async (decision, text) => {
    mockListOpen.mockResolvedValue(twoChannels());
    await clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'act_1', decision, resolvedBy: 'sms:+15551230000' });
    const [discord, telegram] = global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(discord).toEqual({ content: text, embeds: [], components: [], allowed_mentions: { parse: [] } });
    expect(telegram).toEqual({ chat_id: 'tc', message_id: 42, text, reply_markup: { inline_keyboard: [] } });
  });

  it.each([
    ['refuse', { ok: false, status: 500 }, []],
    ['answer 400 for another reason', { ok: false, status: 400, json: async () => ({ description: 'Bad Request: chat not found' }) }, []],
    ['say the text is already there', { ok: false, status: 400, json: async () => ({ description: 'Bad Request: message is not modified: ...' }) }, ['2']],
    ['say the message is gone', { ok: false, status: 404, json: async () => ({ description: 'Bad Request: message to edit not found' }) }, ['1']],
  ])('keeps a message open until its edit is done: when both %s', async (_name, response, cleared) => {
    mockListOpen.mockResolvedValue(twoChannels());
    global.fetch.mockResolvedValue(response);
    await clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'act_1', decision: 'allow', resolvedBy: 'usr_1' });
    if (cleared.length === 0) expect(mockMarkCleared).not.toHaveBeenCalled();
    else expect(mockMarkCleared).toHaveBeenCalledWith(sql, 'o1', 'act_1', cleared);
  });

  it('is a no-op when nothing is open', async () => {
    mockListOpen.mockResolvedValue([]);
    await clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'act_1', decision: 'allow', resolvedBy: 'x' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockMarkCleared).not.toHaveBeenCalled();
  });

  it('never throws if listing fails', async () => {
    mockListOpen.mockRejectedValueOnce(new Error('db down'));
    await expect(
      clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'a', decision: 'allow', resolvedBy: 'x' }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['http://127.0.0.1:4010', 'http://127.0.0.1:4010/discord/api/v10', 'http://127.0.0.1:4010/telegram'],
    ['http://evil.example:4010', 'https://discord.com/api/v10', 'https://api.telegram.org'],
  ])('with emulator URL %s edits go to %s and %s', async (emulator, discord, telegram) => {
    vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', emulator);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockListOpen.mockResolvedValue(twoChannels());
      await clearApprovalNotifications(sql, { orgId: 'o1', actionId: 'act_1', decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry' });
      expect(global.fetch.mock.calls.map((c) => c[0])).toEqual([
        `${discord}/channels/dc/messages/dm`,
        `${telegram}/bottg-token/editMessageText`,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
