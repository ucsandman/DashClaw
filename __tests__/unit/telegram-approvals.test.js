import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { prepare, track } = vi.hoisted(() => ({ prepare: vi.fn(), track: vi.fn() }));
vi.mock('../../app/lib/remoteApprovals', async (load) => ({
  ...await load(), prepareRemoteApproval: prepare,
}));
vi.mock('../../app/lib/approvalNotifications', () => ({ recordSentApprovalNotification: track }));

const transport = vi.fn();
const sql = {};
const action = {
  action_id: 'act_abc12345', status: 'pending_approval', action_type: 'deploy',
  risk_score: 80, reversible: false, declared_goal: 'Private deploy example',
};

let send;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.resetModules();
  ({ fireTelegramApproval: send } = await import('../../app/lib/telegramApprovals.js'));
  vi.stubGlobal('fetch', transport);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '<bot-proof>');
  vi.stubEnv('TELEGRAM_ADMIN_CHAT_ID', '42');
  vi.stubEnv('TELEGRAM_APPROVER_ORG_ID', 'org_1');
  vi.stubEnv('DASHCLAW_ALERTS_TELEGRAM', 'true');
  vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example');
  prepare.mockResolvedValue({
    action,
    preview: {
      actionId: action.action_id, summary: 'Recorded action', category: 'deploy', risk: 80,
      reviewUrl: 'https://dashclaw.example/approvals#approval-' + action.action_id,
      interactive: false, target: 'See DashClaw', agent: 'See DashClaw',
      consequence: 'Review effects in DashClaw', reason: 'Guard requires operator review', choices: [],
    },
  });
  transport.mockResolvedValue({ ok: true, json: async () => ({ result: { message_id: 300 } }) });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ['TELEGRAM_BOT_TOKEN', undefined], ['TELEGRAM_ADMIN_CHAT_ID', undefined],
  ['TELEGRAM_APPROVER_ORG_ID', undefined], ['TELEGRAM_APPROVER_ORG_ID', 'org_other'],
  ['DASHCLAW_ALERTS_TELEGRAM', 'false'],
])('does not send when %s is unavailable or incompatible', async (name, value) => {
  vi.stubEnv(name, value);
  await send(action, sql, 'org_1');
  expect(prepare).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('leaves non-pending, untracked, and excluded actions in the dashboard', async () => {
  await send({ ...action, status: 'running' }, sql, 'org_1');
  await send(action, null, 'org_1');
  prepare.mockResolvedValue(null);
  await send(action, sql, 'org_1');
  expect(transport).not.toHaveBeenCalled();
});

it('uses the configured direct destination and tracks the delivered message', async () => {
  await send(action, sql, 'org_1');
  expect(transport).toHaveBeenCalledTimes(1);
  const [url, request] = transport.mock.calls[0];
  expect(url).toContain('/sendMessage');
  expect(JSON.parse(request.body)).toMatchObject({
    chat_id: '42', text: expect.stringContaining('Full review required'),
    reply_markup: { inline_keyboard: [[{ text: 'Review in DashClaw', url: expect.stringContaining('/approvals') }]] },
  });
  expect(request.body).not.toContain(action.declared_goal);
  expect(track).toHaveBeenCalledWith(sql, {
    orgId: 'org_1', actionId: action.action_id, messageId: '300', channel: 'telegram', channelRef: '42',
  });
});

it('leaves a failed delivery available in the inbox and omits provider details from logs', async () => {
  transport.mockResolvedValueOnce({ ok: false, status: 503 });
  transport.mockRejectedValueOnce(new Error('request failed with <bot-proof>'));
  transport.mockRejectedValueOnce(new DOMException('timed out', 'AbortError'));
  for (let attempt = 0; attempt < 3; attempt += 1) await expect(send(action, sql, 'org_1')).resolves.toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(3);
  expect(track).not.toHaveBeenCalled();
  expect(JSON.stringify(console.warn.mock.calls)).not.toContain('<bot-proof>');
});

it('labels reminder messages', async () => {
  await send(action, sql, 'org_1', true);
  expect(JSON.parse(transport.mock.calls[0][1].body).text).toContain('DashClaw approval reminder');
});
