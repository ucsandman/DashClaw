import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { afterCalls, actionRow, guardRow } = vi.hoisted(() => ({
  afterCalls: [] as Array<() => unknown>, actionRow: vi.fn(), guardRow: vi.fn(),
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { afterCalls.push(fn); } }));
vi.mock('@/lib/approval-flood', () => ({
  evaluateApprovalFlood: async () => ({ suppressed: new Set(), newlyTripped: [], fleetTripped: false, windowMin: 10 }),
  notifyNewFloods: async () => {},
  matchedPolicyIds: () => [],
}));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: async () => {} }));
vi.mock('@/lib/approvalNotifications', () => ({ recordSentApprovalNotification: async () => {} }));
vi.mock('@/lib/repositories/actions.repository', () => ({ getActionRecord: actionRow }));
vi.mock('@/lib/repositories/guardrails.repository', () => ({ getGuardDecisionById: guardRow }));
// Phone notifications need no setup and are always on, so they are switched off here.
vi.mock('@/lib/repositories/settings.repository', () => ({ getSettings: async () => [{ key: 'DASHCLAW_APPROVALS_PUSH', value: 'false' }] }));
vi.mock('@/lib/repositories/orgsTeam.repository', () => ({ getTeamOrgAndMembers: async () => ({ members: [] }) }));

import { fireApprovalSurfaces, sendApprovalReminder } from '@/lib/approvalSurfaces';
import { buildRemoteApprovalPreview } from '@/lib/remoteApprovals';
import { computeActContentHash } from '@/lib/act-content-hash';
import { STOP_PHRASES } from '@/lib/plain-language';

const action = { action_id: 'act_1', status: 'pending_approval', agent_id: 'a', action_type: 'api', declared_goal: 'MCP: postgres/query', risk_score: 90, guard_decision_id: 'gd_1' };
const stored = () => ({
  act: { kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: JSON.stringify({ sql: 'DROP TABLE users' }) } },
  evidence_flags: ['effect_stop', 'effect_db_destroy'],
  _reading: { from: 'act', harm: 'stop', stops: ['db_destroy'], sentence: 'Deletes the table "users".', confident: true, parsed: true, reversible: false },
});
let sent: Array<{ url: string; body: string }>;

async function fire(a: Record<string, unknown> = action): Promise<void> {
  fireApprovalSurfaces(a, {} as never, 'org_1');
  for (const fn of afterCalls.splice(0)) await fn();
}
const telegram = (): string => JSON.parse(sent.find((s) => s.url.includes('sendMessage'))?.body ?? '{}').text;
const discord = (): string => JSON.stringify(JSON.parse(sent.find((s) => s.url.endsWith('/messages'))?.body ?? '{}').embeds?.[0] ?? null);

beforeEach(() => {
  sent = [];
  actionRow.mockReset().mockResolvedValue(action);
  guardRow.mockReset().mockResolvedValue({ context: stored() });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    sent.push({ url: String(url), body: init.body });
    return { ok: true, status: 200, json: async () => ({ id: '9', result: { message_id: 1 } }) };
  }));
  const env = {
    TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_ADMIN_CHAT_ID: '1', TELEGRAM_APPROVER_ORG_ID: 'org_1', DASHCLAW_ALERTS_TELEGRAM: undefined,
    DISCORD_BOT_TOKEN: 'D', DISCORD_APPROVER_USER_ID: '2', DISCORD_APPROVER_ORG_ID: 'org_1', DASHCLAW_ALERTS_DISCORD: undefined,
    NEXTAUTH_URL: 'https://dashclaw.example',
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('what Telegram and Discord say about a held call', () => {
  it('names the kind of effect, and nothing taken from the action', async () => {
    await fire();
    for (const text of [telegram(), discord()]) {
      expect(text).toContain(STOP_PHRASES.db_destroy);
      expect(text).not.toMatch(/users|DROP|postgres/);
    }
  });

  it('says the same in the reminder', async () => {
    await sendApprovalReminder(action, {} as never, 'org_1');
    expect(telegram()).toContain(STOP_PHRASES.db_destroy);
    expect(discord()).toContain(STOP_PHRASES.db_destroy);
    expect(JSON.stringify(sent)).not.toMatch(/users|DROP/);
  });

  it('reads nothing when no channel is configured', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', undefined);
    vi.stubEnv('DISCORD_BOT_TOKEN', undefined);
    await fire();
    expect(sent).toEqual([]);
    expect(guardRow).not.toHaveBeenCalled();
  });

  it('keeps the general wording when the decision is gone or carries no stop', async () => {
    for (const guard of [null, { context: { ...stored(), evidence_flags: ['database', 'effect_made_up'], _reading: null } }]) {
      sent = [];
      guardRow.mockResolvedValue(guard);
      await fire();
      expect(telegram()).toMatch(/Review effects in DashClaw|May make irreversible changes/);
      expect(discord()).not.toContain('made_up');
    }
  });

  it('a secret in the act reaches neither message', async () => {
    const secret = `sk_live_${'a1b2c3d4'.repeat(4)}`;
    for (const act of [
      { kind: 'shell', command: `rm -rf ~/${secret}` },
      { kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: JSON.stringify({ sql: `DROP TABLE ${secret}` }) } },
    ]) {
      sent = [];
      guardRow.mockResolvedValue({ context: { act, target: `~/${secret}`, evidence_flags: ['effect_stop', 'effect_delete'] } });
      await fire();
      expect(telegram()).toContain(STOP_PHRASES.delete);
      expect(discord()).toContain(STOP_PHRASES.delete);
      expect(JSON.stringify(sent)).not.toContain(secret);
    }
  });

  it('never offers buttons in a message for an act the guard read as destructive', () => {
    const act = { kind: 'shell', command: 'ls' };
    const row = {
      action_id: 'act_1', status: 'pending_approval', action_type: 'review', agent_id: 'codex', risk_score: 20, reversible: 1,
      declared_goal: 'Bash: ls', act_content_hash: computeActContentHash(act), approval_expires_at: '2099-09-01T00:00:00Z',
    };
    const preview = (evidence_flags: string[]) => buildRemoteApprovalPreview(row, { decision: 'require_approval', agent_id: 'codex', context: { act, evidence_flags } }, true);
    expect(preview([]).interactive).toBe(true);
    for (const flags of [['effect_stop', 'effect_delete'], ['protected_target']]) expect(preview(flags)).toMatchObject({ interactive: false, choices: [] });
  });
});
