import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTelegramMessage } from '../../app/lib/telegramApprovals';
import { buildRemoteApprovalPreview } from '../../app/lib/remoteApprovals';

beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example'));
afterEach(() => vi.unstubAllEnvs());

it.each([100, 1900, 5000])('requires full review without forwarding a %d character goal', (length) => {
  const source = 'x'.repeat(length);
  const action = {
    action_id: 'act_1', agent_id: 'claude-code', action_type: 'review',
    declared_goal: 'Bash: ' + source, risk_score: 20, status: 'pending_approval',
  };
  const guard = { decision: 'require_approval', context: { act: { kind: 'shell', command: source, incomplete: true } } };
  const preview = buildRemoteApprovalPreview(action, guard, true);
  const { text, reply_markup } = buildTelegramMessage(action, preview);
  expect(text).toContain('Full review required in DashClaw');
  expect(text).toContain('Shell command');
  expect(text).not.toContain(source);
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(reply_markup.inline_keyboard).toEqual([[{
    text: 'Review in DashClaw', url: 'https://dashclaw.example/approvals#approval-act_1',
  }]]);
});
