// __tests__/unit/approval-surfaces-flood.test.js
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockEval, mockNotify, mockTelegram, mockDiscord, mockChannels, mockGuard, mockWebhooks, afterCalls } = vi.hoisted(() => ({
  mockEval: vi.fn(),
  mockNotify: vi.fn(async () => {}),
  mockTelegram: vi.fn(async () => {}),
  mockDiscord: vi.fn(async () => {}),
  mockChannels: vi.fn(async () => {}),
  mockGuard: vi.fn(async () => null),
  mockWebhooks: vi.fn(async () => {}),
  afterCalls: [],
}));
vi.mock('next/server', () => ({ after: (fn) => { afterCalls.push(fn); } }));
vi.mock('../../app/lib/approval-flood', () => ({
  evaluateApprovalFlood: mockEval,
  notifyNewFloods: mockNotify,
  matchedPolicyIds: (gd) => (Array.isArray(gd?.matched_policies) ? gd.matched_policies : []),
}));
vi.mock('../../app/lib/telegramApprovals', () => ({ fireTelegramApproval: mockTelegram }));
vi.mock('../../app/lib/discordApprovals', () => ({ fireDiscordApproval: mockDiscord }));
// Slack, Teams, email, SMS, PagerDuty and the phone app.
vi.mock('../../app/lib/approval-channels/dispatch', () => ({ fireChannelApprovals: mockChannels }));
vi.mock('../../app/lib/remoteApprovals', () => ({ loadRemoteApprovalGuard: mockGuard }));
vi.mock('../../app/lib/webhooks', () => ({ fireWebhooksForApproval: mockWebhooks }));

import { fireApprovalSurfaces, sendApprovalReminder } from '../../app/lib/approvalSurfaces';

const action = { status: 'pending_approval', action_id: 'act_1' };

beforeEach(() => { vi.clearAllMocks(); afterCalls.length = 0; });

async function drainAfter() { for (const fn of afterCalls.splice(0)) await fn(); }

describe('fireApprovalSurfaces flood gating', () => {
  it('fires per-action prompts when not flooding', async () => {
    mockEval.mockResolvedValue({ state: {}, suppressed: new Set(), newlyTripped: [], fleetTripped: false });
    fireApprovalSurfaces(action, {}, 'org1', { matched_policies: ['gp_a'] });
    await drainAfter();
    expect(mockTelegram).toHaveBeenCalled();
    expect(mockDiscord).toHaveBeenCalled();
    expect(mockChannels).toHaveBeenCalled();
    expect(mockWebhooks).toHaveBeenCalled();
  });

  it('suppresses prompts (not webhooks) on a fleet-wide flood even when the policy did not individually trip', async () => {
    mockEval.mockResolvedValue({ state: {}, suppressed: new Set(), newlyTripped: [], fleetTripped: true, windowMin: 15 });
    fireApprovalSurfaces(action, {}, 'org1', { matched_policies: ['gp_x'] });
    await drainAfter();
    expect(mockTelegram).not.toHaveBeenCalled();
    expect(mockDiscord).not.toHaveBeenCalled();
    expect(mockChannels).not.toHaveBeenCalled();
    expect(mockWebhooks).toHaveBeenCalled();
  });

  it('passes the evaluated window to the flood notification', async () => {
    mockEval.mockResolvedValue({ state: {}, suppressed: new Set(['gp_a']), newlyTripped: [{ policy_id: 'gp_a', count: 47 }], fleetTripped: false, windowMin: 7 });
    fireApprovalSurfaces(action, {}, 'org1', { matched_policies: ['gp_a'] });
    await drainAfter();
    expect(mockNotify).toHaveBeenCalledWith({}, 'org1', [{ policy_id: 'gp_a', count: 47 }], 7);
  });

  it('suppresses prompts (not webhooks) when a matched policy is tripped', async () => {
    mockEval.mockResolvedValue({ state: {}, suppressed: new Set(['gp_a']), newlyTripped: [], fleetTripped: false });
    fireApprovalSurfaces(action, {}, 'org1', { matched_policies: ['gp_a'] });
    await drainAfter();
    expect(mockTelegram).not.toHaveBeenCalled();
    expect(mockDiscord).not.toHaveBeenCalled();
    expect(mockChannels).not.toHaveBeenCalled();
    expect(mockWebhooks).toHaveBeenCalled();
  });

  it('sends the flood notification exactly when newly tripped', async () => {
    mockEval.mockResolvedValue({ state: {}, suppressed: new Set(['gp_a']), newlyTripped: [{ policy_id: 'gp_a', count: 47 }], fleetTripped: false });
    fireApprovalSurfaces(action, {}, 'org1', { matched_policies: ['gp_a'] });
    await drainAfter();
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it('fails open to per-action prompts when the flood check throws', async () => {
    mockEval.mockRejectedValue(new Error('boom'));
    fireApprovalSurfaces(action, {}, 'org1', { matched_policies: ['gp_a'] });
    await drainAfter();
    expect(mockTelegram).toHaveBeenCalled();
  });
});

describe('sendApprovalReminder', () => {
  const calm = { state: {}, suppressed: new Set(), newlyTripped: [], fleetTripped: false };

  it('reminds on every channel, as a reminder', async () => {
    mockEval.mockResolvedValue(calm);
    await sendApprovalReminder(action, {}, 'org1');
    for (const fire of [mockTelegram, mockDiscord, mockChannels]) {
      expect(fire.mock.calls).toEqual([[action, {}, 'org1', true]]);
    }
  });

  it.each([
    ['the action was answered', { ...action, status: 'running' }, calm],
    ['the fleet is flooding', action, { ...calm, fleetTripped: true }],
    ['its policy is flooding', action, { ...calm, suppressed: new Set(['gp_a']) }],
  ])('sends no reminder when %s', async (_name, row, flood) => {
    mockEval.mockResolvedValue(flood);
    mockGuard.mockResolvedValueOnce({ matched_policies: ['gp_a'] });
    await sendApprovalReminder(row, {}, 'org1');
    for (const fire of [mockTelegram, mockDiscord, mockChannels]) expect(fire).not.toHaveBeenCalled();
  });
});
