import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireTelegramApproval } from '../../app/lib/telegramApprovals';
import { fireDiscordApproval } from '../../app/lib/discordApprovals';

// The env var is read per call, so one loaded module follows a change to it.
const action = {
  action_id: 'act_abc12345', status: 'pending_approval', agent_id: 'a',
  action_type: 'deploy', risk_score: 80, reversible: false, declared_goal: 'Deploy',
};
const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => ({ id: 'dm_1' }) }));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'TBOT');
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '42');
  vi.stubEnv('DASHCLAW_ALERTS_TELEGRAM', '');
  vi.stubEnv('DISCORD_BOT_TOKEN', 'DBOT');
  vi.stubEnv('DASHCLAW_ALERTS_DISCORD', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('approval senders follow DASHCLAW_CHANNEL_EMULATOR_URL', () => {
  it.each([
    ['', 'https://api.telegram.org', 'https://discord.com/api/v10'],
    ['http://127.0.0.1:4010', 'http://127.0.0.1:4010/telegram', 'http://127.0.0.1:4010/discord/api/v10'],
    ['http://evil.example:4010', 'https://api.telegram.org', 'https://discord.com/api/v10'],
  ])('%s', async (emulator, telegram, discord) => {
    vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', emulator);
    // A distinct approver per case keeps the per-process DM channel cache out of the way.
    vi.stubEnv('DISCORD_APPROVER_USER_ID', `approver_${emulator || 'none'}`);
    await fireTelegramApproval(action);
    await fireDiscordApproval(action);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      `${telegram}/botTBOT/sendMessage`,
      `${discord}/users/@me/channels`,
      `${discord}/channels/dm_1/messages`,
    ]);
  });
});

describe('the env configured chat only ever sees its own org', () => {
  const sent = () => fetchMock.mock.calls.map((c) => String(c[0]));

  it('skips an approval that belongs to another org', async () => {
    vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_owner');
    vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_owner');
    vi.stubEnv('DISCORD_APPROVER_USER_ID', 'approver_scope_1');
    await fireTelegramApproval(action, undefined, 'org_other');
    await fireDiscordApproval(action, undefined, 'org_other');
    expect(sent()).toEqual([]);
  });

  it('sends for the configured org, and when no org is configured or known', async () => {
    vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_owner');
    vi.stubEnv('DISCORD_APPROVER_ORG_ID', 'org_owner');
    vi.stubEnv('DISCORD_APPROVER_USER_ID', 'approver_scope_2');
    await fireTelegramApproval(action, undefined, 'org_owner');
    await fireDiscordApproval(action, undefined, 'org_owner');
    expect(sent().filter((u) => u.endsWith('/sendMessage') || u.endsWith('/messages'))).toHaveLength(2);

    fetchMock.mockClear();
    vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', '');
    vi.stubEnv('DISCORD_APPROVER_ORG_ID', '');
    await fireTelegramApproval(action, undefined, 'org_other');
    await fireDiscordApproval(action, undefined, 'org_other');
    await fireTelegramApproval(action);
    expect(sent().filter((u) => u.endsWith('/sendMessage'))).toHaveLength(2);
    expect(sent().filter((u) => u.endsWith('/messages'))).toHaveLength(1);
  });
});
