import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockContexts, afterCalls } = vi.hoisted(() => ({
  mockContexts: vi.fn(),
  afterCalls: [] as Array<() => unknown>,
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { afterCalls.push(fn); } }));
vi.mock('@/lib/approval-flood', () => ({
  evaluateApprovalFlood: async () => ({ suppressed: new Set(), newlyTripped: [], fleetTripped: false, windowMin: 10 }),
  notifyNewFloods: async () => {},
  matchedPolicyIds: () => [],
}));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: async () => {} }));
vi.mock('@/lib/approvalNotifications', () => ({ recordSentApprovalNotification: async () => {} }));
vi.mock('@/lib/repositories/actions.repository', () => ({ getGuardContextsByIds: mockContexts }));

import { fireApprovalSurfaces } from '@/lib/approvalSurfaces';
import { buildTelegramMessage } from '@/lib/telegramApprovals';
import { buildEmbedPayload } from '@/lib/discordApprovals';

const action = { action_id: 'act_1', status: 'pending_approval', agent_id: 'a', action_type: 'api', declared_goal: 'MCP: postgres/query', risk_score: 90, guard_decision_id: 'gd_1' };
const stored = (command = 'DROP TABLE users') => ({
  act: { kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: JSON.stringify({ sql: command }) } },
  evidence_flags: ['effect_stop', 'effect_db_destroy'],
});
const env = { ...process.env };
let sent: Array<{ url: string; body: string }>;

async function fire(a: Record<string, unknown> = action): Promise<void> {
  fireApprovalSurfaces(a, {} as never, 'org_1');
  for (const fn of afterCalls.splice(0)) await fn();
}
const telegram = (): string => JSON.parse(sent.find((s) => s.url.includes('sendMessage'))?.body ?? '{}').text;
const discord = (): string | undefined => JSON.parse(sent.find((s) => s.url.endsWith('/messages'))?.body ?? '{}').embeds?.[0]?.description;

beforeEach(() => {
  sent = [];
  mockContexts.mockReset().mockImplementation(async () => new Map([['gd_1', stored()]]));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    sent.push({ url: String(url), body: init.body });
    return { ok: true, status: 200, json: async () => ({ id: 'dm_1', result: { message_id: 1 } }) };
  }));
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_ADMIN_CHAT_ID: '1', DISCORD_BOT_TOKEN: 'D', DISCORD_APPROVER_USER_ID: '2' });
  delete process.env.DASHCLAW_ALERTS_TELEGRAM;
  delete process.env.DASHCLAW_ALERTS_DISCORD;
});
afterEach(() => { process.env = { ...env }; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('what Telegram and Discord say about a held call', () => {
  it('describes a held MCP call by what it does, from one read of the stored context', async () => {
    await fire();
    expect(telegram()).toContain('Deletes the table "users"');
    expect(discord()).toContain('Deletes the table "users"');
    expect(mockContexts).toHaveBeenCalledTimes(1);
    expect(mockContexts).toHaveBeenCalledWith({}, 'org_1', ['gd_1']);
  });

  it('reads nothing when no channel is configured', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.DISCORD_BOT_TOKEN;
    await fire();
    expect(sent).toEqual([]);
    expect(mockContexts).not.toHaveBeenCalled();
  });

  it.each([
    ['the read fails', async () => { throw new Error('db down'); }, action],
    ['the decision is gone', async () => new Map(), action],
    ['the action has no decision', async () => new Map(), { ...action, guard_decision_id: null }],
  ])('sends the same text as without a context when %s', async (_why, impl, a) => {
    mockContexts.mockImplementation(impl);
    await fire(a);
    expect(telegram()).toBe(buildTelegramMessage(action).text);
    expect(discord()).toBe(buildEmbedPayload(action).embeds[0]?.description);
  });

  it('a secret in the act reaches neither message', async () => {
    const secret = `sk_live_${'a1b2c3d4'.repeat(4)}`;
    for (const act of [
      { kind: 'shell', command: `rm -rf ~/${secret}` },
      { kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: JSON.stringify({ sql: `DROP TABLE ${secret}` }) } },
    ]) {
      sent = [];
      mockContexts.mockImplementation(async () => new Map([['gd_1', { act, target: `~/${secret}`, evidence_flags: ['effect_stop', 'effect_delete'] }]]));
      await fire();
      expect(telegram()).toMatch(/Deletes/);
      expect(discord()).toMatch(/Deletes/);
      expect(JSON.stringify(sent)).not.toContain(secret);
    }
  });
});
