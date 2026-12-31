/**
 * Approval channel core: claimTarget, lookupLinkToken, burnButtonTokens,
 * previewLink and resolveLink.
 *
 * The REAL tokens.ts, targets.ts, link.ts, config.ts and resolve.ts run here,
 * with the real email and SMS adapters deciding who is still an approver.
 * Only SQL is replaced: the token repository, the action rows and the org
 * settings are an in-memory store with the same atomic rules the queries have
 * (spend only when unspent and unexpired, burn, release, supersede, one live
 * reply code per org and channel, and an approval that can only be recorded
 * while it is pending).
 *
 * The fixture request is a risky deploy, which a strict channel never answers,
 * so "answer any request" is on for email and SMS here. The last section runs
 * with nothing switched on, which is how a new org starts.
 */
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  interface TokenRow {
    id: string; org_id: string; action_id: string; channel: string; recipient: string | null;
    token_hash: string | null; reply_code: string | null; expires_at: string;
    consumed_at: string | null; consumed_decision: string | null; created_at: string;
  }
  interface ActionRow {
    action_id: string; org_id: string; status: string; agent_id: string | null; action_type: string | null;
    declared_goal: string | null; risk_score: number | null; reversible: number | boolean | null;
    approval_expires_at: string | null; created_at: string | null; created_by: string | null;
  }
  const tokens = new Map<string, TokenRow>();
  const actions = new Map<string, ActionRow>();
  const settings = new Map<string, Record<string, string>>();
  const calls: string[] = [];
  const approvals: Array<{ orgId: string; actionId: string; decision: string; userId: string; reasoning: unknown }> = [];
  const fail: { [name: string]: number } = {};

  const iso = () => new Date().toISOString();
  const unexpired = (row: TokenRow) => new Date(row.expires_at).getTime() > Date.now();
  const copy = <T>(row: T | undefined): T | null => (row ? { ...row } : null);
  const maybeFail = (name: string) => {
    calls.push(name);
    if ((fail[name] ?? 0) > 0) {
      fail[name] = (fail[name] ?? 0) - 1;
      throw new Error(`${name} unavailable`);
    }
  };
  const overdue = (row: { approval_expires_at?: unknown }) => {
    const at = row.approval_expires_at ? new Date(String(row.approval_expires_at)).getTime() : NaN;
    return Number.isFinite(at) ? at < Date.now() : false;
  };

  const tokenRepo = {
    async insertChannelToken(_sql: unknown, input: {
      id: string; orgId: string; actionId: string; channel: string; recipient?: string | null;
      tokenHash?: string | null; replyCode?: string | null; expiresAt: string;
    }) {
      maybeFail('insertChannelToken');
      if (tokens.has(input.id)) return false;
      for (const row of tokens.values()) {
        if (input.tokenHash && row.token_hash === input.tokenHash) return false;
        // uq_approval_channel_tokens_live_code: one unspent code per org and channel.
        if (input.replyCode && row.consumed_at === null && row.org_id === input.orgId
          && row.channel === input.channel && row.reply_code === input.replyCode) return false;
      }
      tokens.set(input.id, {
        id: input.id, org_id: input.orgId, action_id: input.actionId, channel: input.channel,
        recipient: input.recipient ?? null, token_hash: input.tokenHash ?? null, reply_code: input.replyCode ?? null,
        expires_at: input.expiresAt, consumed_at: null, consumed_decision: null, created_at: iso(),
      });
      return true;
    },
    async getChannelToken(_sql: unknown, id: string) {
      maybeFail('getChannelToken');
      return copy(tokens.get(id));
    },
    async consumeChannelToken(_sql: unknown, input: { id: string; orgId: string; decision: string }) {
      maybeFail('consumeChannelToken');
      const row = tokens.get(input.id);
      if (!row || row.org_id !== input.orgId || row.consumed_at !== null || !unexpired(row)) return null;
      row.consumed_at = iso();
      row.consumed_decision = input.decision;
      return copy(row);
    },
    async burnChannelToken(_sql: unknown, input: { id: string; orgId: string; channel: string }) {
      maybeFail('burnChannelToken');
      const row = tokens.get(input.id);
      if (!row || row.org_id !== input.orgId || row.channel !== input.channel || row.consumed_at !== null) return false;
      row.consumed_at = iso();
      row.consumed_decision = 'compromised';
      return true;
    },
    async releaseChannelToken(_sql: unknown, id: string, orgId: string) {
      maybeFail('releaseChannelToken');
      const row = tokens.get(id);
      if (!row || row.org_id !== orgId) return;
      if (row.consumed_decision !== 'allow' && row.consumed_decision !== 'deny') return;
      row.consumed_at = null;
      row.consumed_decision = null;
    },
    async findLiveTokenByReplyCode(_sql: unknown, input: { orgId: string; channel: string; replyCode: string }) {
      maybeFail('findLiveTokenByReplyCode');
      for (const row of tokens.values()) {
        if (row.org_id === input.orgId && row.channel === input.channel && row.reply_code === input.replyCode
          && row.consumed_at === null && unexpired(row)) return copy(row);
      }
      return null;
    },
    async listLiveTokensForRecipient(_sql: unknown, input: { orgId: string; channel: string; recipient: string }) {
      return [...tokens.values()]
        .filter((row) => row.org_id === input.orgId && row.channel === input.channel && row.recipient === input.recipient
          && row.consumed_at === null && unexpired(row))
        .map((row) => ({ ...row }));
    },
    async supersedeTokensForAction(_sql: unknown, orgId: string, actionId: string) {
      maybeFail('supersedeTokensForAction');
      for (const row of tokens.values()) {
        if (row.org_id === orgId && row.action_id === actionId && row.consumed_at === null) {
          row.consumed_at = iso();
          row.consumed_decision = 'superseded';
        }
      }
    },
    async getLinkedActionView(_sql: unknown, orgId: string, actionId: string) {
      maybeFail('getLinkedActionView');
      return copy(actions.get(`${orgId}|${actionId}`));
    },
    async pruneExpiredChannelTokens() {},
  };

  const actionRepo = {
    isApprovalOverdue: overdue,
    async getActionStatus(_sql: unknown, orgId: string, actionId: string) {
      maybeFail('getActionStatus');
      return copy(actions.get(`${orgId}|${actionId}`));
    },
    async getActionRecord(_sql: unknown, orgId: string, actionId: string) {
      maybeFail('getActionRecord');
      return copy(actions.get(`${orgId}|${actionId}`));
    },
    async getActionSummary(_sql: unknown, orgId: string, actionId: string) {
      return copy(actions.get(`${orgId}|${actionId}`));
    },
    async expireOverdueApproval(_sql: unknown, orgId: string, actionId: string) {
      const row = actions.get(`${orgId}|${actionId}`);
      if (!row || row.status !== 'pending_approval' || !overdue(row)) return null;
      row.status = 'expired';
      return copy(row);
    },
    async recordApproval(_sql: unknown, orgId: string, actionId: string, data: {
      newStatus: string; decision: string; userId: string; separationId?: string; safeReasoning?: string;
    }) {
      maybeFail('recordApproval');
      const row = actions.get(`${orgId}|${actionId}`);
      if (!row || row.status !== 'pending_approval' || overdue(row)) return null;
      if (data.userId !== 'operator' && row.created_by === (data.separationId ?? data.userId)) return null;
      row.status = data.newStatus;
      approvals.push({ orgId, actionId, decision: data.decision, userId: data.userId, reasoning: data.safeReasoning });
      return copy(row);
    },
  };

  // What the channel gate reads besides the action and the settings.
  const guards = new Map<string, Record<string, unknown>>();
  const members = new Map<string, Array<{ id: string; name: string; email: string; role: string }>>();
  const guardRepo = {
    async getGuardDecisionById(_sql: unknown, orgId: string, id: string) {
      return guards.get(`${orgId}|${id}`) ?? null;
    },
  };
  const teamRepo = {
    async getTeamOrgAndMembers(_sql: unknown, orgId: string) {
      return { org: { id: orgId }, members: members.get(orgId) ?? [] };
    },
  };

  const settingsRepo = {
    async getSettings(_sql: unknown, orgId: string) {
      maybeFail('getSettings');
      return Object.entries(settings.get(orgId) ?? {}).map(([key, value]) => ({ key, value, encrypted: false }));
    },
    async upsertSetting() {},
  };

  return {
    delivered: vi.fn(async (..._args: unknown[]) => true),
    tokens, actions, settings, guards, members, calls, approvals, fail, tokenRepo, actionRepo, guardRepo, teamRepo, settingsRepo,
    clear: vi.fn(async (..._args: unknown[]) => {}),
    logActivity: vi.fn(async (..._args: unknown[]) => {}),
  };
});

vi.mock('@/lib/repositories/approval-channel-tokens.repository', () => h.tokenRepo);
vi.mock('@/lib/repositories/approval-notifications.repository', () => ({ isDeliveredApprovalMessage: h.delivered }));
vi.mock('@/lib/repositories/actions.repository', () => h.actionRepo);
vi.mock('@/lib/repositories/guardrails.repository', () => h.guardRepo);
vi.mock('@/lib/repositories/orgsTeam.repository', () => h.teamRepo);
vi.mock('@/lib/repositories/settings.repository', () => h.settingsRepo);
vi.mock('@/lib/audit', () => ({ logActivityStrict: h.logActivity }));
vi.mock('@/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: vi.fn(async () => {}) }));
vi.mock('@/lib/guard/calibration-feedback', () => ({ ingestApprovalAdjudication: vi.fn(async () => {}) }));
vi.mock('@/lib/approvalNotifications', () => ({ clearApprovalNotifications: h.clear }));
// The real email and SMS adapters answer "is this recipient still an
// approver". Every other channel is a stub that says yes to everyone, to prove
// it is the redeemable list (not the adapter) that keeps a Teams, Slack or
// PagerDuty token from ever working as a link.
vi.mock('@/lib/approval-channels/registry', async () => {
  const { emailAdapter } = await vi.importActual<typeof import('@/lib/approval-channels/email')>('@/lib/approval-channels/email');
  const { smsAdapter } = await vi.importActual<typeof import('@/lib/approval-channels/sms')>('@/lib/approval-channels/sms');
  const yes = (id: string) => ({
    id,
    label: id,
    readiness: () => ({ canSend: true, canReceive: true, missing: [] }),
    send: async () => [],
    acceptsRecipient: () => true,
  });
  const adapters = [emailAdapter, smsAdapter, yes('slack'), yes('teams'), yes('pagerduty'), yes('push')];
  return {
    CHANNEL_ADAPTERS: adapters,
    getChannelAdapter: (id: string) => adapters.find((a) => a.id === id) ?? null,
  };
});

import { LINK_REDEEMABLE_CHANNELS, previewLink, resolveLink } from '@/lib/approval-channels/link';
import { burnButtonTokens, claimTarget, lookupLinkToken } from '@/lib/approval-channels/targets';
import {
  buttonTokensFor,
  hashLinkToken,
  linkIntentProof,
  mintLinkToken,
  type LinkIntent,
} from '@/lib/approval-channels/tokens';
import { storedActorId } from '@/lib/approval-channels/message';
import { answerAnyKey } from '@/lib/approval-channels/policy-settings';
import { computeActContentHash } from '@/lib/act-content-hash';
import type { SqlTag } from '@/lib/types/db';

const SECRET = 'core-targets-test-secret-0123456789';
const OTHER_SECRET = 'a-different-instance-secret-000000';
const ORG = 'org_alpha';
const OTHER_ORG = 'org_beta';
const ACTION = 'act_deploy_0001';
const ANN = 'ann@example.com';
const BO = 'bo@example.com';
const PHONE = '+15551230199';
const OTHER_PHONE = '+15559870000';
const CODE = 'K7FMQ3';
const NOW = new Date('2026-12-29T12:00:00.000Z').getTime();
const ENV_KEYS = ['NEXTAUTH_SECRET', 'NEXTAUTH_URL', 'DASHCLAW_CHANNEL_EMULATOR_URL', 'DASHCLAW_APPROVAL_CHANNEL_ORG_ID'] as const;
const savedEnv: Record<string, string | undefined> = {};

/** Every repository is faked, so any SQL that reaches the driver is a bug in the test or the code. */
const sql = Object.assign(
  () => { throw new Error('unexpected direct SQL'); },
  { query: () => { throw new Error('unexpected direct SQL'); } },
) as unknown as SqlTag;

interface Issued {
  rowId: string;
  token: string;
  buttons: { allow: string; deny: string };
  replyCode: string | null;
}

/** What mintChannelLink stores for one recipient, without loading every adapter. */
async function issue(over: {
  orgId?: string; actionId?: string; channel?: string; recipient?: string | null; replyCode?: string | null; ttlMs?: number;
} = {}): Promise<Issued> {
  const minted = mintLinkToken();
  if (!minted) throw new Error('minting is disabled');
  const buttons = buttonTokensFor(minted.rowId);
  if (!buttons) throw new Error('button tokens are disabled');
  const inserted = await h.tokenRepo.insertChannelToken(sql, {
    id: minted.rowId,
    orgId: over.orgId ?? ORG,
    actionId: over.actionId ?? ACTION,
    channel: over.channel ?? 'email',
    recipient: over.recipient === undefined ? ANN : over.recipient,
    tokenHash: hashLinkToken(minted.token),
    replyCode: over.replyCode ?? null,
    expiresAt: new Date(Date.now() + (over.ttlMs ?? 10 * 60_000)).toISOString(),
  });
  if (!inserted) throw new Error('fixture token collided');
  return { rowId: minted.rowId, token: minted.token, buttons, replyCode: over.replyCode ?? null };
}

/** What the /approve page sends for a link: the row id and a proof for one intent. Never the token. */
function cred(token: string, intent: LinkIntent) {
  return { id: token.split('.')[1] as string, proof: linkIntentProof(token, intent) };
}

function addAction(over: Partial<{
  action_id: string; org_id: string; status: string; agent_id: string | null; action_type: string | null;
  declared_goal: string | null; risk_score: number | null; reversible: number | boolean | null;
  approval_expires_at: string | null; created_by: string | null;
}> = {}) {
  const row = {
    action_id: ACTION,
    org_id: ORG,
    status: 'pending_approval',
    agent_id: 'deploy-bot',
    action_type: 'deploy',
    declared_goal: 'Ship the billing service to production',
    risk_score: 72,
    reversible: 1 as number | boolean | null,
    approval_expires_at: new Date(Date.now() + 10 * 60_000).toISOString() as string | null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    created_by: 'key_agent',
    ...over,
  };
  h.actions.set(`${row.org_id}|${row.action_id}`, row);
  return row;
}

const stored = (rowId: string) => {
  const row = h.tokens.get(rowId);
  if (!row) throw new Error(`no stored row ${rowId}`);
  return row;
};
const statusOf = (orgId: string, actionId: string) => h.actions.get(`${orgId}|${actionId}`)?.status;
const configure = (orgId: string, values: Record<string, string>) => {
  h.settings.set(orgId, { ...(h.settings.get(orgId) ?? {}), ...values });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NEXTAUTH_SECRET = SECRET;
  process.env.NEXTAUTH_URL = 'https://dash.example.com';
  h.tokens.clear();
  h.actions.clear();
  h.settings.clear();
  h.guards.clear();
  h.members.clear();
  h.calls.length = 0;
  h.approvals.length = 0;
  for (const key of Object.keys(h.fail)) delete h.fail[key];
  h.clear.mockClear();
  h.logActivity.mockClear();
  // Both orgs keep the same two approvers on email and one phone on SMS.
  for (const orgId of [ORG, OTHER_ORG]) {
    configure(orgId, {
      APPROVAL_EMAIL_TO: `${ANN}, ${BO}`, SMS_APPROVER_NUMBERS: PHONE,
      [answerAnyKey('email')]: 'true', [answerAnyKey('sms')]: 'true',
    });
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('lookupLinkToken', () => {
  it('returns the stored row for a genuine token', async () => {
    const link = await issue();
    const row = await lookupLinkToken(sql, link.token);
    expect(row).toMatchObject({ id: link.rowId, org_id: ORG, action_id: ACTION, channel: 'email', recipient: ANN });
  });

  it('refuses garbage without reading the database', async () => {
    const garbage: unknown[] = ['', 'nope', 'dcl1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA', null, undefined, 7, {}, ['x']];
    for (const value of garbage) expect(await lookupLinkToken(sql, value)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('refuses a genuine token whose row is missing', async () => {
    const link = await issue();
    h.tokens.delete(link.rowId);
    expect(await lookupLinkToken(sql, link.token)).toBeNull();
  });

  it('refuses when the stored hash is for a different token or is absent', async () => {
    const link = await issue();
    stored(link.rowId).token_hash = hashLinkToken('some other token');
    expect(await lookupLinkToken(sql, link.token)).toBeNull();
    stored(link.rowId).token_hash = null;
    expect(await lookupLinkToken(sql, link.token)).toBeNull();
    stored(link.rowId).token_hash = '';
    expect(await lookupLinkToken(sql, link.token)).toBeNull();
  });

  it('refuses a token minted under another secret even when its row exists', async () => {
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const foreign = await issue();
    process.env.NEXTAUTH_SECRET = SECRET;
    h.calls.length = 0;
    expect(await lookupLinkToken(sql, foreign.token)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it('still returns a spent or expired row so the page can say what happened', async () => {
    const link = await issue({ ttlMs: 1000 });
    await h.tokenRepo.consumeChannelToken(sql, { id: link.rowId, orgId: ORG, decision: 'allow' });
    expect((await lookupLinkToken(sql, link.token))?.consumed_decision).toBe('allow');
    vi.setSystemTime(NOW + 5000);
    expect((await lookupLinkToken(sql, link.token))?.id).toBe(link.rowId);
  });

  it('a button token is not a link token', async () => {
    const link = await issue();
    expect(await lookupLinkToken(sql, link.buttons.allow)).toBeNull();
    expect(await lookupLinkToken(sql, `dcl1.${link.buttons.allow}`)).toBeNull();
  });
});

describe('claimTarget: presses on a message', () => {
  const MESSAGE = { id: '1700000000.000100', channelRef: 'C0APPROVALS' };
  const press = (actionId: string, message = MESSAGE) => ({ actionId, message });
  beforeEach(() => { h.delivered.mockReset().mockResolvedValue(true); });

  it('counts only on the message that was sent for that action', async () => {
    h.delivered.mockResolvedValue(false);
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'slack', target: press(ACTION), decision: 'allow' });
    expect(claimed).toEqual({ ok: false });
    expect(h.delivered).toHaveBeenCalledWith(sql, {
      orgId: ORG, channel: 'slack', actionId: ACTION, messageId: MESSAGE.id, channelRef: MESSAGE.channelRef,
    });
  });

  it('looks once more, for a press that beats the row', async () => {
    h.delivered.mockResolvedValueOnce(false);
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'slack', target: press(ACTION), decision: 'allow' });
    expect(claimed).toMatchObject({ ok: true, actionId: ACTION });
    expect(h.delivered).toHaveBeenCalledTimes(2);
  });

  it('accepts a well formed action id and spends nothing', async () => {
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'slack', target: press(ACTION), decision: 'allow' });
    expect(claimed).toMatchObject({ ok: true, actionId: ACTION, row: null });
    if (claimed.ok) await expect(claimed.release()).resolves.toBeUndefined();
    expect(h.calls).toEqual([]);
  });

  it('accepts the longest allowed id and both separators', async () => {
    for (const actionId of [`act_${'a'.repeat(80)}`, 'act_A-b_9', 'act_0']) {
      const claimed = await claimTarget(sql, { orgId: ORG, channel: 'slack', target: press(actionId), decision: 'deny' });
      expect(claimed.ok).toBe(true);
    }
  });

  it.each([
    ['empty', ''],
    ['no prefix', 'deploy_0001'],
    ['prefix only', 'act_'],
    ['upper case prefix', 'ACT_deploy'],
    ['81 characters after the prefix', `act_${'a'.repeat(81)}`],
    ['a space', 'act_a b'],
    ['a trailing newline', 'act_abc\n'],
    ['a leading space', ' act_abc'],
    ['a quote', "act_a'--"],
    ['a semicolon', 'act_a;DROP'],
    ['a slash', 'act_a/../b'],
    ['a percent escape', 'act_a%00'],
    ['a NUL byte', 'act_a\u0000'],
    ['a non ASCII letter', 'act_d\u00e9ploy'],
    ['a dot', 'act_a.b'],
    ['a reply code', CODE],
  ])('refuses an action id with %s', async (_name, actionId) => {
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'slack', target: press(actionId), decision: 'allow' });
    expect(claimed).toEqual({ ok: false });
  });

  // RegExp.test() coerces its argument, so the type is checked as well as the shape.
  it('refuses an action id that is not a string', async () => {
    const target = press(['act_deploy_0001'] as unknown as string);
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'slack', target, decision: 'allow' });
    expect(claimed).toEqual({ ok: false });
  });
});

describe('claimTarget: reply codes', () => {
  it('works once', async () => {
    const link = await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    const input = { orgId: ORG, channel: 'sms', target: { replyCode: CODE, recipient: PHONE }, decision: 'allow' as const };
    const first = await claimTarget(sql, input);
    expect(first).toMatchObject({ ok: true, actionId: ACTION });
    expect(stored(link.rowId).consumed_decision).toBe('allow');
    expect(await claimTarget(sql, input)).toEqual({ ok: false });
    expect(await claimTarget(sql, { ...input, decision: 'deny' })).toEqual({ ok: false });
  });

  it('works only for its org', async () => {
    const link = await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    const claimed = await claimTarget(sql, {
      orgId: OTHER_ORG, channel: 'sms', target: { replyCode: CODE, recipient: PHONE }, decision: 'allow',
    });
    expect(claimed).toEqual({ ok: false });
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it('works only on its channel', async () => {
    const link = await issue({ channel: 'pagerduty', recipient: null, replyCode: CODE });
    for (const channel of ['sms', 'slack', 'teams', 'email', 'link']) {
      expect(await claimTarget(sql, { orgId: ORG, channel, target: { replyCode: CODE }, decision: 'allow' })).toEqual({ ok: false });
    }
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect((await claimTarget(sql, { orgId: ORG, channel: 'pagerduty', target: { replyCode: CODE }, decision: 'allow' })).ok).toBe(true);
  });

  it('refuses a code answered from another approver\'s number and leaves it live', async () => {
    const link = await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    const stolen = await claimTarget(sql, {
      orgId: ORG, channel: 'sms', target: { replyCode: CODE, recipient: OTHER_PHONE }, decision: 'allow',
    });
    expect(stolen).toEqual({ ok: false });
    expect(stored(link.rowId).consumed_at).toBeNull();
    const own = await claimTarget(sql, {
      orgId: ORG, channel: 'sms', target: { replyCode: CODE, recipient: PHONE }, decision: 'deny',
    });
    expect(own).toMatchObject({ ok: true, actionId: ACTION });
    expect(stored(link.rowId).consumed_decision).toBe('deny');
  });

  it('a code with no bound recipient (a PagerDuty note) is answerable by any verified approver', async () => {
    await issue({ channel: 'pagerduty', recipient: null, replyCode: 'C3D4GH' });
    const claimed = await claimTarget(sql, {
      orgId: ORG, channel: 'pagerduty', target: { replyCode: 'C3D4GH', recipient: 'PUSER1' }, decision: 'allow',
    });
    expect(claimed.ok).toBe(true);
  });

  it('refuses an unknown code, a wrong case code and a code after its expiry', async () => {
    const link = await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE, ttlMs: 60_000 });
    const claim = (replyCode: string) => claimTarget(sql, {
      orgId: ORG, channel: 'sms', target: { replyCode, recipient: PHONE }, decision: 'allow',
    });
    expect(await claim('XXXXXX')).toEqual({ ok: false });
    expect(await claim(CODE.toLowerCase())).toEqual({ ok: false });
    expect(await claim(CODE.slice(0, 4))).toEqual({ ok: false });
    expect(await claim('')).toEqual({ ok: false });
    vi.setSystemTime(NOW + 60_001);
    expect(await claim(CODE)).toEqual({ ok: false });
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it('refuses a code after the approval was answered elsewhere (superseded)', async () => {
    await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    await h.tokenRepo.supersedeTokensForAction(sql, ORG, ACTION);
    const claimed = await claimTarget(sql, {
      orgId: ORG, channel: 'sms', target: { replyCode: CODE, recipient: PHONE }, decision: 'allow',
    });
    expect(claimed).toEqual({ ok: false });
  });

  it('the same code in two orgs resolves each org\'s own action', async () => {
    await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE, actionId: 'act_alpha' });
    await issue({ orgId: OTHER_ORG, channel: 'sms', recipient: PHONE, replyCode: CODE, actionId: 'act_beta' });
    const target = { replyCode: CODE, recipient: PHONE };
    expect(await claimTarget(sql, { orgId: OTHER_ORG, channel: 'sms', target, decision: 'allow' })).toMatchObject({ actionId: 'act_beta' });
    expect(await claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'allow' })).toMatchObject({ actionId: 'act_alpha' });
  });

  it('a spent code can be issued again and then names the new approval only', async () => {
    await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE, actionId: 'act_first' });
    const target = { replyCode: CODE, recipient: PHONE };
    expect(await claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'allow' })).toMatchObject({ actionId: 'act_first' });
    await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE, actionId: 'act_second' });
    expect(await claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'deny' })).toMatchObject({ actionId: 'act_second' });
    expect(await claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'deny' })).toEqual({ ok: false });
  });

  it('two concurrent answers to one code: exactly one wins', async () => {
    await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    const target = { replyCode: CODE, recipient: PHONE };
    const results = await Promise.all([
      claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'allow' }),
      claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'deny' }),
      claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'allow' }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  // A code sent to one phone needs a callback that names that phone.
  it('a code bound to one recipient is refused when the callback names no sender', async () => {
    const link = await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    for (const target of [{ replyCode: CODE }, { replyCode: CODE, recipient: null }, { replyCode: CODE, recipient: '' }]) {
      const claimed = await claimTarget(sql, { orgId: ORG, channel: 'sms', target, decision: 'allow' });
      expect(claimed).toEqual({ ok: false });
    }
    expect(stored(link.rowId).consumed_at).toBeNull();
  });
});

describe('claimTarget: link token targets', () => {
  const claim = (token: string, over: Partial<{ orgId: string; channel: string; decision: 'allow' | 'deny' }> = {}) => claimTarget(sql, {
    orgId: over.orgId ?? ORG, channel: over.channel ?? 'email', target: { linkToken: token }, decision: over.decision ?? 'allow',
  });

  it('works once', async () => {
    const link = await issue();
    const first = await claim(link.token);
    expect(first).toMatchObject({ ok: true, actionId: ACTION });
    if (first.ok) expect(first.row).toMatchObject({ id: link.rowId, consumed_decision: 'allow' });
    expect(await claim(link.token)).toEqual({ ok: false });
    expect(await claim(link.token, { decision: 'deny' })).toEqual({ ok: false });
  });

  it('does not work at or after its expiry', async () => {
    const link = await issue({ ttlMs: 60_000 });
    vi.setSystemTime(NOW + 60_000);
    expect(await claim(link.token)).toEqual({ ok: false });
    vi.setSystemTime(NOW + 3_600_000);
    expect(await claim(link.token)).toEqual({ ok: false });
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it('works one millisecond before its expiry', async () => {
    const link = await issue({ ttlMs: 60_000 });
    vi.setSystemTime(NOW + 59_999);
    expect((await claim(link.token)).ok).toBe(true);
  });

  it('does not work after supersede', async () => {
    const link = await issue();
    await h.tokenRepo.supersedeTokensForAction(sql, ORG, ACTION);
    expect(stored(link.rowId).consumed_decision).toBe('superseded');
    expect(await claim(link.token)).toEqual({ ok: false });
  });

  it('refuses another org or another channel and leaves the token live', async () => {
    const link = await issue();
    expect(await claim(link.token, { orgId: OTHER_ORG })).toEqual({ ok: false });
    expect(await claim(link.token, { channel: 'sms' })).toEqual({ ok: false });
    expect(await claim(link.token, { channel: 'link' })).toEqual({ ok: false });
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect((await claim(link.token)).ok).toBe(true);
  });

  it('refuses a forged or tampered token', async () => {
    const link = await issue();
    const flipped = `${link.token.slice(0, 49)}${link.token[49] === 'A' ? 'Q' : 'A'}`;
    expect(await claim(flipped)).toEqual({ ok: false });
    expect(await claim(`dcl1.${link.rowId.slice(4)}.${'A'.repeat(22)}`)).toEqual({ ok: false });
    expect(await claim('')).toEqual({ ok: false });
    expect(stored(link.rowId).consumed_at).toBeNull();
  });
});

describe('claimTarget: button token targets', () => {
  const AAD = '33333333-3333-3333-3333-333333333333';
  const OTHER_AAD = '44444444-4444-4444-4444-444444444444';
  const claim = (
    token: string,
    decision: 'allow' | 'deny',
    over: Partial<{ orgId: string; channel: string; recipient: string }> = {},
  ) => claimTarget(sql, {
    orgId: over.orgId ?? ORG,
    channel: over.channel ?? 'teams',
    target: { buttonToken: token, recipient: over.recipient ?? AAD },
    decision,
  });

  it('works once, with the matching decision, for the recipient it was minted for', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const first = await claim(card.buttons.allow, 'allow');
    expect(first).toMatchObject({ ok: true, actionId: ACTION });
    expect(stored(card.rowId).consumed_decision).toBe('allow');
    expect(await claim(card.buttons.allow, 'allow')).toEqual({ ok: false });
  });

  it('the deny token works for deny', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    expect(await claim(card.buttons.deny, 'deny')).toMatchObject({ ok: true, actionId: ACTION });
    expect(stored(card.rowId).consumed_decision).toBe('deny');
  });

  it('refuses the Approve token presented as a Deny and the reverse, without spending it', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    expect(await claim(card.buttons.allow, 'deny')).toEqual({ ok: false });
    expect(await claim(card.buttons.deny, 'allow')).toEqual({ ok: false });
    expect(stored(card.rowId).consumed_at).toBeNull();
  });

  it('refuses another recipient, without spending it', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    expect(await claim(card.buttons.allow, 'allow', { recipient: OTHER_AAD })).toEqual({ ok: false });
    expect(await claim(card.buttons.allow, 'allow', { recipient: AAD.replace(/3/g, 'x') })).toEqual({ ok: false });
    expect(await claim(card.buttons.allow, 'allow', { recipient: ` ${AAD}` })).toEqual({ ok: false });
    expect(stored(card.rowId).consumed_at).toBeNull();
    expect((await claim(card.buttons.allow, 'allow')).ok).toBe(true);
  });

  it('refuses when the callback names no recipient', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    for (const recipient of ['', null, undefined]) {
      const target = { buttonToken: card.buttons.allow, recipient } as unknown as { buttonToken: string; recipient: string };
      expect(await claimTarget(sql, { orgId: ORG, channel: 'teams', target, decision: 'allow' })).toEqual({ ok: false });
    }
    expect(stored(card.rowId).consumed_at).toBeNull();
  });

  it('refuses when the stored row has no recipient, whoever asks', async () => {
    const card = await issue({ channel: 'teams', recipient: null });
    expect(await claim(card.buttons.allow, 'allow')).toEqual({ ok: false });
    const blank = { buttonToken: card.buttons.allow, recipient: '' };
    expect(await claimTarget(sql, { orgId: ORG, channel: 'teams', target: blank, decision: 'allow' })).toEqual({ ok: false });
    stored(card.rowId).recipient = '';
    expect(await claimTarget(sql, { orgId: ORG, channel: 'teams', target: blank, decision: 'allow' })).toEqual({ ok: false });
    expect(stored(card.rowId).consumed_at).toBeNull();
  });

  it('refuses another channel or another org, without spending it', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    for (const channel of ['slack', 'sms', 'pagerduty', 'email', 'telegram', 'link']) {
      expect(await claim(card.buttons.allow, 'allow', { channel })).toEqual({ ok: false });
    }
    expect(await claim(card.buttons.allow, 'allow', { orgId: OTHER_ORG })).toEqual({ ok: false });
    expect(stored(card.rowId).consumed_at).toBeNull();
  });

  it('refuses after expiry and after supersede', async () => {
    const expiring = await issue({ channel: 'teams', recipient: AAD, ttlMs: 30_000 });
    const superseded = await issue({ channel: 'teams', recipient: AAD, actionId: 'act_other' });
    vi.setSystemTime(NOW + 30_000);
    expect(await claim(expiring.buttons.allow, 'allow')).toEqual({ ok: false });
    await h.tokenRepo.supersedeTokensForAction(sql, ORG, 'act_other');
    expect(await claim(superseded.buttons.deny, 'deny')).toEqual({ ok: false });
  });

  it('refuses a forged proof and a link mac in the proof slot', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const id = card.rowId.slice(4);
    expect(await claim(`${id}.${'A'.repeat(22)}`, 'allow')).toEqual({ ok: false });
    expect(await claim(`${id}.${card.token.split('.')[2]}`, 'allow')).toEqual({ ok: false });
    expect(await claim(card.token, 'allow')).toEqual({ ok: false });
    expect(await claim('', 'deny')).toEqual({ ok: false });
    expect(stored(card.rowId).consumed_at).toBeNull();
  });

  it('one row, one answer: a spent button also spends the other button, the link and the code', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD, replyCode: CODE });
    expect((await claim(card.buttons.deny, 'deny')).ok).toBe(true);
    expect(await claim(card.buttons.allow, 'allow')).toEqual({ ok: false });
    expect(await claimTarget(sql, { orgId: ORG, channel: 'teams', target: { linkToken: card.token }, decision: 'allow' })).toEqual({ ok: false });
    expect(await claimTarget(sql, { orgId: ORG, channel: 'teams', target: { replyCode: CODE, recipient: AAD }, decision: 'allow' })).toEqual({ ok: false });
  });

  it('two concurrent taps of Approve and Deny: exactly one wins', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const results = await Promise.all([
      claim(card.buttons.allow, 'allow'),
      claim(card.buttons.deny, 'deny'),
      claim(card.buttons.allow, 'allow'),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });
});

describe('claimTarget: release', () => {
  it('gives a spent link token back so the person can try again after a failed resolve', async () => {
    const link = await issue();
    const input = { orgId: ORG, channel: 'email', target: { linkToken: link.token }, decision: 'allow' as const };
    const first = await claimTarget(sql, input);
    expect(first.ok).toBe(true);
    expect(await claimTarget(sql, input)).toEqual({ ok: false });
    if (first.ok) await first.release();
    expect(stored(link.rowId)).toMatchObject({ consumed_at: null, consumed_decision: null });
    expect((await claimTarget(sql, { ...input, decision: 'deny' })).ok).toBe(true);
  });

  it('gives a spent reply code back the same way', async () => {
    const link = await issue({ channel: 'sms', recipient: PHONE, replyCode: CODE });
    const input = { orgId: ORG, channel: 'sms', target: { replyCode: CODE, recipient: PHONE }, decision: 'allow' as const };
    const first = await claimTarget(sql, input);
    if (!first.ok) throw new Error('fixture claim failed');
    await first.release();
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect((await claimTarget(sql, input)).ok).toBe(true);
  });

  it('nothing is released unless release() is called', async () => {
    const link = await issue();
    const input = { orgId: ORG, channel: 'email', target: { linkToken: link.token }, decision: 'allow' as const };
    await claimTarget(sql, input);
    expect(h.calls).not.toContain('releaseChannelToken');
    expect(await claimTarget(sql, input)).toEqual({ ok: false });
  });

  it('a stale release() cannot bring back a superseded token', async () => {
    const link = await issue();
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'email', target: { linkToken: link.token }, decision: 'deny' });
    if (!claimed.ok) throw new Error('fixture claim failed');
    await claimed.release();
    await h.tokenRepo.supersedeTokensForAction(sql, ORG, ACTION);
    await claimed.release();
    expect(stored(link.rowId).consumed_decision).toBe('superseded');
  });

  it('a stale release() cannot bring back a burned token', async () => {
    const card = await issue({ channel: 'teams', recipient: 'aad-1', replyCode: CODE });
    const claimed = await claimTarget(sql, {
      orgId: ORG, channel: 'teams', target: { replyCode: CODE, recipient: 'aad-1' }, decision: 'allow',
    });
    if (!claimed.ok) throw new Error('fixture claim failed');
    await claimed.release();
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [card.buttons.allow] })).toBe(1);
    await claimed.release();
    expect(stored(card.rowId).consumed_decision).toBe('compromised');
  });

  it('release() never throws when the repository does', async () => {
    const link = await issue();
    const claimed = await claimTarget(sql, { orgId: ORG, channel: 'email', target: { linkToken: link.token }, decision: 'allow' });
    if (!claimed.ok) throw new Error('fixture claim failed');
    h.fail.releaseChannelToken = 1;
    await expect(claimed.release()).resolves.toBeUndefined();
    // The failed release left it spent: fail closed.
    expect(stored(link.rowId).consumed_decision).toBe('allow');
  });
});

describe('burnButtonTokens', () => {
  const AAD = 'aad-approver-1';

  it('burns a genuine live token, whichever button it is', async () => {
    const a = await issue({ channel: 'teams', recipient: AAD, actionId: 'act_a' });
    const b = await issue({ channel: 'teams', recipient: AAD, actionId: 'act_b' });
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [a.buttons.allow] })).toBe(1);
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [b.buttons.deny] })).toBe(1);
    expect(stored(a.rowId).consumed_decision).toBe('compromised');
    expect(stored(b.rowId).consumed_decision).toBe('compromised');
  });

  it('a burned token can no longer be claimed by any of its forms', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD, replyCode: CODE });
    await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [card.buttons.deny] });
    const base = { orgId: ORG, channel: 'teams' };
    expect(await claimTarget(sql, { ...base, target: { buttonToken: card.buttons.allow, recipient: AAD }, decision: 'allow' })).toEqual({ ok: false });
    expect(await claimTarget(sql, { ...base, target: { buttonToken: card.buttons.deny, recipient: AAD }, decision: 'deny' })).toEqual({ ok: false });
    expect(await claimTarget(sql, { ...base, target: { linkToken: card.token }, decision: 'allow' })).toEqual({ ok: false });
    expect(await claimTarget(sql, { ...base, target: { replyCode: CODE, recipient: AAD }, decision: 'allow' })).toEqual({ ok: false });
  });

  it('ignores forged tokens: an outsider cannot disable anyone\'s buttons', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const id = card.rowId.slice(4);
    const forged: unknown[] = [
      `${id}.${'A'.repeat(22)}`, `${id}.${card.token.split('.')[2]}`, card.token, card.rowId, id, '', 'x'.repeat(45),
    ];
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: forged })).toBe(0);
    expect(h.calls).not.toContain('burnChannelToken');
    expect(stored(card.rowId).consumed_at).toBeNull();
    expect((await claimTarget(sql, {
      orgId: ORG, channel: 'teams', target: { buttonToken: card.buttons.allow, recipient: AAD }, decision: 'allow',
    })).ok).toBe(true);
  });

  it('ignores a genuine token of another channel or another org', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'slack', tokens: [card.buttons.allow] })).toBe(0);
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'sms', tokens: [card.buttons.deny] })).toBe(0);
    expect(await burnButtonTokens(sql, { orgId: OTHER_ORG, channel: 'teams', tokens: [card.buttons.allow] })).toBe(0);
    expect(stored(card.rowId).consumed_at).toBeNull();
  });

  it('ignores a token minted under another NEXTAUTH_SECRET', async () => {
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const foreign = await issue({ channel: 'teams', recipient: AAD });
    process.env.NEXTAUTH_SECRET = SECRET;
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [foreign.buttons.allow] })).toBe(0);
    expect(stored(foreign.rowId).consumed_at).toBeNull();
  });

  it('counts a row once when both of its buttons are presented', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    expect(await burnButtonTokens(sql, {
      orgId: ORG, channel: 'teams', tokens: [card.buttons.allow, card.buttons.deny, card.buttons.allow],
    })).toBe(1);
    expect(h.calls.filter((c) => c === 'burnChannelToken')).toHaveLength(1);
  });

  it('does not count a token that was already spent, and leaves its record alone', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    await claimTarget(sql, { orgId: ORG, channel: 'teams', target: { buttonToken: card.buttons.allow, recipient: AAD }, decision: 'allow' });
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [card.buttons.allow] })).toBe(0);
    expect(stored(card.rowId).consumed_decision).toBe('allow');
  });

  it('never throws: bad values, an empty list and a failing repository all return a count', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const junk: unknown[] = [null, undefined, 0, {}, [], [card.buttons.allow], Symbol.iterator, () => 'x'];
    await expect(burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: junk })).resolves.toBe(0);
    await expect(burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [] })).resolves.toBe(0);
    h.fail.burnChannelToken = 1;
    await expect(burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [card.buttons.allow] })).resolves.toBe(0);
    // The repository is back: the token is still there to burn.
    await expect(burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [card.buttons.allow] })).resolves.toBe(1);
  });

  it('one failing burn does not stop the next token being burned', async () => {
    const a = await issue({ channel: 'teams', recipient: AAD, actionId: 'act_a' });
    const b = await issue({ channel: 'teams', recipient: AAD, actionId: 'act_b' });
    h.fail.burnChannelToken = 1;
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [a.buttons.allow, b.buttons.allow] })).toBe(1);
    expect(stored(b.rowId).consumed_decision).toBe('compromised');
  });

  it('a flood of forged tokens costs no database work', async () => {
    const forged = Array.from({ length: 5000 }, (_, i) => `${String(i).padStart(22, 'A')}.${'B'.repeat(22)}`);
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: forged })).toBe(0);
    expect(h.calls).toEqual([]);
  });

  // Forged look alikes in front of a genuine token must not keep it alive.
  it('burns a genuine token that comes after eight forged look alikes', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const decoys = Array.from({ length: 8 }, (_, i) => `${String(i).padStart(22, 'A')}.${'B'.repeat(22)}`);
    expect(await burnButtonTokens(sql, { orgId: ORG, channel: 'teams', tokens: [...decoys, card.buttons.allow] })).toBe(1);
    expect(stored(card.rowId).consumed_decision).toBe('compromised');
  });
});

describe('previewLink', () => {
  it('redeemable channels are exactly email and sms', () => {
    expect([...LINK_REDEEMABLE_CHANNELS].sort()).toEqual(['email', 'sms']);
  });

  it('is invalid for garbage and reads nothing', async () => {
    const link = await issue();
    const good = cred(link.token, 'preview');
    const garbage: unknown[] = [
      {}, { id: '', proof: '' }, { id: good.id }, { proof: good.proof }, { id: null, proof: null },
      { id: 7, proof: 7 }, { id: [good.id], proof: [good.proof] }, { id: good.id, proof: 'x'.repeat(43) },
      { id: 'A'.repeat(22), proof: good.proof }, { id: good.id, proof: `${good.proof}=` },
      null, undefined, 'dcl1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA',
    ];
    h.calls.length = 0;
    for (const value of garbage) {
      expect(await previewLink(sql, value as { id: unknown; proof: unknown })).toEqual({ state: 'invalid' });
    }
    expect(h.calls).toEqual([]);
  });

  it('never accepts the token itself in place of the proof', async () => {
    addAction();
    const link = await issue();
    const id = link.token.split('.')[1] as string;
    const attempts = [
      { id: link.token, proof: link.token },
      { id, proof: link.token },
      { id, proof: link.token.split('.')[2] },
      { id, proof: hashLinkToken(link.token) },
      { id: link.rowId, proof: linkIntentProof(link.token, 'preview') },
      { id, proof: link.buttons.allow },
    ];
    for (const attempt of attempts) expect(await previewLink(sql, attempt)).toEqual({ state: 'invalid' });
  });

  it('a proof made for allow or deny does not open the preview', async () => {
    addAction();
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'allow'))).toEqual({ state: 'invalid' });
    expect(await previewLink(sql, cred(link.token, 'deny'))).toEqual({ state: 'invalid' });
    expect((await previewLink(sql, cred(link.token, 'preview'))).state).toBe('pending');
  });

  it('is invalid for an id that was never minted and for a row that is gone', async () => {
    addAction();
    const link = await issue();
    const other = mintLinkToken();
    if (!other) throw new Error('minting is disabled');
    // A genuine token of this instance whose row was never stored.
    expect(await previewLink(sql, cred(other.token, 'preview'))).toEqual({ state: 'invalid' });
    h.tokens.delete(link.rowId);
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
    expect(h.calls).not.toContain('getLinkedActionView');
  });

  it('is invalid for a proof computed from a token with a wrong mac', async () => {
    addAction();
    const link = await issue();
    const id = link.token.split('.')[1] as string;
    for (const forged of [`dcl1.${id}.${'A'.repeat(22)}`, `dcl1.${id}.${id}`, id, link.rowId]) {
      expect(await previewLink(sql, { id, proof: linkIntentProof(forged, 'preview') })).toEqual({ state: 'invalid' });
    }
  });

  it('is invalid for a row minted under another NEXTAUTH_SECRET', async () => {
    addAction();
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const foreign = await issue();
    const foreignCred = cred(foreign.token, 'preview');
    expect((await previewLink(sql, foreignCred)).state).toBe('pending');
    process.env.NEXTAUTH_SECRET = SECRET;
    h.calls.length = 0;
    expect(await previewLink(sql, foreignCred)).toEqual({ state: 'invalid' });
    expect(h.calls).toEqual([]);

    // Even the token this instance WOULD mint for that id fails: the stored
    // hash is of the token the other secret made.
    const id = foreign.token.split('.')[1] as string;
    const key = Buffer.from(crypto.hkdfSync('sha256', SECRET, Buffer.alloc(0), 'dashclaw/approval-link/v1', 32));
    const mac = crypto.createHmac('sha256', key).update(`dcl1.${id}`).digest().subarray(0, 16).toString('base64url');
    const local = `dcl1.${id}.${mac}`;
    expect(await lookupLinkToken(sql, local)).toBeNull();
    expect(await previewLink(sql, cred(local, 'preview'))).toEqual({ state: 'invalid' });
    expect(await resolveLink(sql, { credential: cred(local, 'allow'), decision: 'allow' })).toEqual({ status: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('is invalid when the stored hash is for a different token', async () => {
    addAction();
    const link = await issue();
    stored(link.rowId).token_hash = hashLinkToken('some other token');
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
    stored(link.rowId).token_hash = null;
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
  });

  it.each(['teams', 'pagerduty', 'slack', 'telegram', 'push', 'discord', 'link', 'EMAIL', 'email ', ''])(
    'is invalid for a genuine token minted for channel %j, and reveals nothing about the action',
    async (channel) => {
      addAction();
      const link = await issue({ channel, recipient: ANN });
      expect(await lookupLinkToken(sql, link.token)).not.toBeNull();
      h.calls.length = 0;
      expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
      expect(h.calls).not.toContain('getLinkedActionView');
    },
  );

  it.each([
    ['email', ANN],
    ['sms', PHONE],
  ])('shows a pending approval for a %s link', async (channel, recipient) => {
    addAction();
    const link = await issue({ channel, recipient });
    const preview = await previewLink(sql, cred(link.token, 'preview'));
    expect(preview).toMatchObject({
      state: 'pending',
      channel,
      expires_at: stored(link.rowId).expires_at,
      action: {
        action_id: ACTION,
        agent_id: 'deploy-bot',
        action_type: 'deploy',
        declared_goal: 'Ship the billing service to production',
        risk_score: 72,
        reversible_label: 'reversibility not confirmed',
      },
    });
    if (preview.state !== 'invalid') {
      expect(typeof preview.action.summary).toBe('string');
      expect(preview.action.summary.length).toBeGreaterThan(0);
      expect(Array.isArray(preview.action.plain_lines)).toBe(true);
    }
  });

  it('never spends the token, however often a scanner opens it', async () => {
    addAction();
    const link = await issue();
    for (let i = 0; i < 25; i += 1) expect((await previewLink(sql, cred(link.token, 'preview'))).state).toBe('pending');
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect(h.calls).not.toContain('consumeChannelToken');
    expect(h.approvals).toEqual([]);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('does not hand the link holder the org id, the recipient, the token or its hash', async () => {
    addAction();
    const link = await issue();
    const text = JSON.stringify(await previewLink(sql, cred(link.token, 'preview')));
    expect(text).not.toContain(ORG);
    expect(text).not.toContain(ANN);
    expect(text).not.toContain(hashLinkToken(link.token));
    expect(text).not.toContain(link.token);
    expect(text).not.toContain(link.token.split('.')[2]);
    expect(text).not.toContain(link.rowId);
    expect(text).not.toContain('key_agent');
  });

  it('is invalid once the channel is switched off', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { DASHCLAW_APPROVALS_EMAIL: 'false' });
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
    expect(h.calls).not.toContain('getLinkedActionView');
  });

  it('is invalid once the recipient is taken off the approver list', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { APPROVAL_EMAIL_TO: BO });
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
  });

  it('is invalid when the stored settings cannot be read', async () => {
    addAction();
    const link = await issue();
    h.fail.getSettings = 1;
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
    expect((await previewLink(sql, cred(link.token, 'preview'))).state).toBe('pending');
  });

  it.each([
    ['running', 'running'],
    ['failed', 'failed'],
    ['completed', 'completed'],
    ['cancelled', 'cancelled'],
  ])('says resolved with the current status when the action is %s', async (status, current) => {
    addAction({ status });
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({ state: 'resolved', channel: 'email', current });
  });

  it('says expired when the action expired', async () => {
    addAction({ status: 'expired' });
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({ state: 'expired', channel: 'email' });
  });

  it('says expired when the approval is overdue but not yet flipped', async () => {
    addAction({ approval_expires_at: new Date(NOW - 1000).toISOString() });
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({ state: 'expired' });
  });

  it('says expired when the token itself ran out', async () => {
    addAction({ approval_expires_at: new Date(NOW + 3_600_000).toISOString() });
    const link = await issue({ ttlMs: 60_000 });
    vi.setSystemTime(NOW + 60_000);
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({ state: 'expired' });
  });

  it('says expired, not pending, when the stored expiry is unreadable', async () => {
    addAction();
    const link = await issue();
    stored(link.rowId).expires_at = 'not a date';
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({ state: 'expired' });
  });

  it('says to look in DashClaw for a token that was spent or superseded while the action still reads pending', async () => {
    addAction();
    const spent = await issue();
    await h.tokenRepo.consumeChannelToken(sql, { id: spent.rowId, orgId: ORG, decision: 'allow' });
    expect(await previewLink(sql, cred(spent.token, 'preview'))).toMatchObject({ state: 'review' });

    const superseded = await issue({ recipient: BO });
    await h.tokenRepo.supersedeTokensForAction(sql, ORG, ACTION);
    expect((await previewLink(sql, cred(superseded.token, 'preview'))).state).toBe('review');
  });

  it('is invalid when the action is gone or belongs to another org', async () => {
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
    addAction({ org_id: OTHER_ORG });
    expect(await previewLink(sql, cred(link.token, 'preview'))).toEqual({ state: 'invalid' });
  });

  it.each([
    [0, 'irreversible'],
    [false, 'irreversible'],
    // The agent says so. Nothing DashClaw recorded shows it.
    [1, 'reversibility not confirmed'],
    [true, 'reversibility not confirmed'],
  ] as const)('labels reversible=%j as %s', async (reversible, label) => {
    addAction({ reversible });
    const link = await issue();
    const preview = await previewLink(sql, cred(link.token, 'preview'));
    expect(preview.state).toBe('pending');
    if (preview.state !== 'invalid') expect(preview.action.reversible_label).toBe(label);
  });

  it('survives an action with nothing filled in', async () => {
    addAction({ agent_id: null, action_type: null, declared_goal: null, risk_score: null, reversible: null });
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({
      state: 'pending',
      action: { agent_id: 'unknown', action_type: 'unknown', risk_score: 0, reversible_label: 'reversibility not confirmed' },
    });
  });
});

describe('resolveLink', () => {
  const resolve = (token: string, decision: 'allow' | 'deny', extra: { reasoning?: string | null } = {}) => resolveLink(sql, {
    credential: cred(token, decision), decision, ...extra,
  });

  it('resolves once, as the approver the link was sent to, in the row\'s org', async () => {
    addAction();
    const link = await issue();
    const outcome = await resolve(link.token, 'allow');
    expect(outcome).toMatchObject({ status: 'resolved', decision: 'allow' });
    expect(statusOf(ORG, ACTION)).toBe('running');
    expect(h.approvals).toEqual([
      { orgId: ORG, actionId: ACTION, decision: 'allow', userId: storedActorId(`email:${ANN}`), reasoning: undefined },
    ]);
    expect(stored(link.rowId).consumed_decision).toBe('allow');
    expect(h.clear).toHaveBeenCalledWith(sql, expect.objectContaining({
      orgId: ORG, actionId: ACTION, decision: 'allow', resolvedBy: `email:${ANN}`, resolvedVia: 'email',
    }));
  });

  it('a second use reports already_resolved and changes nothing', async () => {
    addAction();
    const link = await issue();
    await resolve(link.token, 'allow');
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'already_resolved', current: 'running' });
    expect(await resolve(link.token, 'deny')).toEqual({ status: 'already_resolved', current: 'running' });
    expect(h.approvals).toHaveLength(1);
    expect(statusOf(ORG, ACTION)).toBe('running');
  });

  it('deny resolves to failed with a reason and an attributable actor', async () => {
    addAction();
    const link = await issue({ channel: 'sms', recipient: PHONE });
    const outcome = await resolve(link.token, 'deny', { reasoning: 'Not during the freeze' });
    expect(outcome).toMatchObject({ status: 'resolved', decision: 'deny' });
    expect(statusOf(ORG, ACTION)).toBe('failed');
    expect(h.approvals[0]).toMatchObject({ decision: 'deny', userId: storedActorId(`sms:${PHONE}`), reasoning: 'Not during the freeze' });
  });

  it('a preview proof cannot answer: the request a scanner or a proxy saw is not an approval', async () => {
    addAction();
    const link = await issue();
    const seen = cred(link.token, 'preview');
    expect(await resolveLink(sql, { credential: seen, decision: 'allow' })).toEqual({ status: 'invalid_target' });
    expect(await resolveLink(sql, { credential: seen, decision: 'deny' })).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect(h.calls).not.toContain('consumeChannelToken');
  });

  it('an allow proof cannot deny and a deny proof cannot allow', async () => {
    addAction();
    const link = await issue();
    expect(await resolveLink(sql, { credential: cred(link.token, 'deny'), decision: 'allow' })).toEqual({ status: 'invalid_target' });
    expect(await resolveLink(sql, { credential: cred(link.token, 'allow'), decision: 'deny' })).toEqual({ status: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it('strips control characters from the note and bounds its length', async () => {
    addAction();
    const link = await issue();
    await resolve(link.token, 'deny', { reasoning: `bad\u0000\u0007\u001b[31m idea ${'x'.repeat(5000)}` });
    const note = String(h.approvals[0]?.reasoning);
    // eslint-disable-next-line no-control-regex
    expect(note).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(note.length).toBeLessThanOrEqual(2000);
    expect(note.startsWith('bad[31m idea')).toBe(true);
  });

  it('reports expired for an overdue approval and flips it', async () => {
    addAction({ approval_expires_at: new Date(NOW - 1).toISOString() });
    const link = await issue();
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'expired' });
    expect(statusOf(ORG, ACTION)).toBe('expired');
    expect(h.approvals).toEqual([]);
  });

  it('reports expired for a link past its own expiry while the approval still waits', async () => {
    addAction({ approval_expires_at: new Date(NOW + 3_600_000).toISOString() });
    const link = await issue({ ttlMs: 60_000 });
    vi.setSystemTime(NOW + 60_000);
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'expired' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('reports expired for an action already marked expired', async () => {
    addAction({ status: 'expired' });
    const link = await issue();
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'expired' });
    expect(h.approvals).toEqual([]);
  });

  it.each(['teams', 'pagerduty', 'slack', 'telegram', 'push', 'discord'])(
    'a genuine %s token is invalid_target as a link and is left untouched',
    async (channel) => {
      addAction();
      const link = await issue({ channel, recipient: ANN });
      expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
      expect(await resolve(link.token, 'deny')).toEqual({ status: 'invalid_target' });
      expect(h.approvals).toEqual([]);
      expect(statusOf(ORG, ACTION)).toBe('pending_approval');
      expect(stored(link.rowId).consumed_at).toBeNull();
      expect(h.calls).not.toContain('consumeChannelToken');
    },
  );

  it('is invalid_target for garbage, the token itself, a forged mac and a button token', async () => {
    addAction();
    const link = await issue();
    const id = link.token.split('.')[1] as string;
    const bad: unknown[] = [
      {}, null, undefined, { id, proof: '' }, { id: '', proof: linkIntentProof(link.token, 'allow') },
      { id: link.token, proof: link.token }, { id, proof: link.token }, { id, proof: link.buttons.allow },
      { id, proof: linkIntentProof(`dcl1.${id}.${'A'.repeat(22)}`, 'allow') },
      { id, proof: linkIntentProof(link.buttons.allow, 'allow') },
      { id: [id], proof: [linkIntentProof(link.token, 'allow')] },
    ];
    for (const credential of bad) {
      const outcome = await resolveLink(sql, { credential: credential as { id: unknown; proof: unknown }, decision: 'allow' });
      expect(outcome).toEqual({ status: 'invalid_target' });
    }
    expect(h.approvals).toEqual([]);
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it('is invalid_target for an id that was never minted', async () => {
    addAction();
    await issue();
    const unknown = mintLinkToken();
    if (!unknown) throw new Error('minting is disabled');
    expect(await resolve(unknown.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
  });

  it('is invalid_target for a row minted under another NEXTAUTH_SECRET', async () => {
    addAction();
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const foreign = await issue();
    const allow = cred(foreign.token, 'allow');
    process.env.NEXTAUTH_SECRET = SECRET;
    expect(await resolveLink(sql, { credential: allow, decision: 'allow' })).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
    expect(stored(foreign.rowId).consumed_at).toBeNull();
  });

  it('is invalid_target once the channel is switched off, and works again when it is back on', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { DASHCLAW_APPROVALS_EMAIL: 'false' });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
    expect(stored(link.rowId).consumed_at).toBeNull();
    configure(ORG, { DASHCLAW_APPROVALS_EMAIL: 'true' });
    expect((await resolve(link.token, 'allow')).status).toBe('resolved');
  });

  it('switching off another channel does not affect this one', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { DASHCLAW_APPROVALS_SMS: 'false', DASHCLAW_APPROVALS_SLACK: 'false' });
    expect((await resolve(link.token, 'allow')).status).toBe('resolved');
  });

  it('is invalid_target once the recipient is taken off the email list', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { APPROVAL_EMAIL_TO: BO });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(await resolve(link.token, 'deny')).toEqual({ status: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect(h.calls).not.toContain('consumeChannelToken');
  });

  it('is invalid_target once the approver list is emptied', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { APPROVAL_EMAIL_TO: '' });
    h.settings.set(ORG, { SMS_APPROVER_NUMBERS: PHONE, [answerAnyKey('email')]: 'true' });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
  });

  it('is invalid_target once the phone is taken off the SMS approver list', async () => {
    addAction();
    const link = await issue({ channel: 'sms', recipient: PHONE });
    configure(ORG, { SMS_APPROVER_NUMBERS: OTHER_PHONE });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    configure(ORG, { SMS_APPROVER_NUMBERS: `${OTHER_PHONE}, +1 (555) 123-0199` });
    expect((await resolve(link.token, 'allow')).status).toBe('resolved');
  });

  it('an email link is judged against the email list, never the SMS list, and the reverse', async () => {
    addAction();
    const emailLink = await issue({ channel: 'email', recipient: PHONE });
    const smsLink = await issue({ channel: 'sms', recipient: ANN });
    expect(await resolve(emailLink.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(await resolve(smsLink.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
  });

  it('is invalid_target for a link that names no recipient at all', async () => {
    addAction();
    const link = await issue({ recipient: null });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
  });

  it('another org\'s approver list does not vouch for this org\'s link', async () => {
    addAction();
    const link = await issue({ recipient: 'cy@example.com' });
    configure(OTHER_ORG, { APPROVAL_EMAIL_TO: 'cy@example.com' });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('is invalid_target, not a silent fallback, when the stored settings cannot be read', async () => {
    addAction();
    const link = await issue();
    h.fail.getSettings = 1;
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
    expect(stored(link.rowId).consumed_at).toBeNull();
    // Settings are back: the same link still works.
    expect((await resolve(link.token, 'allow')).status).toBe('resolved');
  });

  it('env configured approvers never vouch for a link of another org', async () => {
    addAction();
    const link = await issue({ recipient: 'env-approver@example.com' });
    vi.stubEnv('APPROVAL_EMAIL_TO', 'env-approver@example.com');
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(h.approvals).toEqual([]);
  });

  it('is invalid_target for a burned token while the approval is still pending', async () => {
    addAction();
    const link = await issue();
    await h.tokenRepo.burnChannelToken(sql, { id: link.rowId, orgId: ORG, channel: 'email' });
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('a link dies the moment the approval is answered somewhere else', async () => {
    addAction();
    const link = await issue();
    // The dashboard resolves it: status flips and the tokens are superseded.
    const row = h.actions.get(`${ORG}|${ACTION}`);
    if (row) row.status = 'failed';
    await h.tokenRepo.supersedeTokensForAction(sql, ORG, ACTION);
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'already_resolved', current: 'failed' });
    expect(h.approvals).toEqual([]);
  });

  it('resolves only in the org the token row names, never a same named action elsewhere', async () => {
    addAction({ org_id: OTHER_ORG });
    const link = await issue();
    const outcome = await resolve(link.token, 'allow');
    expect(outcome.status).not.toBe('resolved');
    expect(statusOf(OTHER_ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('two people racing on one link: exactly one decision lands', async () => {
    addAction();
    const link = await issue();
    const outcomes = await Promise.all([
      resolve(link.token, 'allow'),
      resolve(link.token, 'deny'),
      resolve(link.token, 'allow'),
    ]);
    expect(outcomes.filter((o) => o.status === 'resolved')).toHaveLength(1);
    expect(h.approvals).toHaveLength(1);
  });

  it('two links for one approval: the second answer cannot overturn the first', async () => {
    addAction();
    const ann = await issue({ recipient: ANN });
    const bo = await issue({ recipient: BO });
    expect((await resolve(ann.token, 'deny')).status).toBe('resolved');
    expect(await resolve(bo.token, 'allow')).toEqual({ status: 'already_resolved', current: 'failed' });
    expect(statusOf(ORG, ACTION)).toBe('failed');
    expect(h.approvals).toHaveLength(1);
  });

  it('the principal that asked cannot approve its own request through a link', async () => {
    addAction({ created_by: `email:${ANN}` });
    const link = await issue();
    const outcome = await resolve(link.token, 'allow');
    expect(outcome.status).not.toBe('resolved');
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('gives the link back after a failed resolve, so a transient error does not burn it', async () => {
    addAction();
    const link = await issue();
    h.fail.recordApproval = 1;
    expect(await resolve(link.token, 'allow')).toEqual({ status: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.calls).toContain('releaseChannelToken');
    expect(stored(link.rowId)).toMatchObject({ consumed_at: null, consumed_decision: null });
    expect((await resolve(link.token, 'allow')).status).toBe('resolved');
    expect(h.approvals).toHaveLength(1);
  });

  it('does not give the link back for any outcome other than error', async () => {
    addAction({ status: 'running' });
    const link = await issue();
    expect((await resolve(link.token, 'allow')).status).toBe('already_resolved');
    expect(h.calls).not.toContain('releaseChannelToken');
    expect(stored(link.rowId).consumed_decision).toBe('allow');
  });

  it('hands deferred work to the caller instead of running it inline', async () => {
    addAction();
    const link = await issue();
    const deferred: Array<() => Promise<unknown>> = [];
    const outcome = await resolveLink(sql, {
      credential: cred(link.token, 'allow'), decision: 'allow', defer: (work) => { deferred.push(work); },
    });
    expect(outcome.status).toBe('resolved');
    expect(deferred.length).toBeGreaterThan(0);
    expect(h.clear).not.toHaveBeenCalled();
    await Promise.all(deferred.map((work) => work()));
    expect(h.clear).toHaveBeenCalledTimes(1);
    expect(h.logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG, actorId: `email:${ANN}`, action: 'action.allowed', resourceId: ACTION,
        details: expect.objectContaining({ channel: 'email', channel_actor: ANN }),
      }),
      sql,
    );
  });
});

describe('a link on a strict channel, the default', () => {
  const strict = (values: Record<string, string> = {}) => {
    h.settings.set(ORG, { APPROVAL_EMAIL_TO: `${ANN}, ${BO}`, SMS_APPROVER_NUMBERS: PHONE, ...values });
  };
  const linked = (role = 'admin') => {
    h.members.set(ORG, [{ id: 'usr_ann', name: 'Ann', email: ANN, role }]);
    return { APPROVAL_APPROVER_LINKS: JSON.stringify({ [`email:${ANN}`]: 'usr_ann' }) };
  };
  /** A bound, read only shell command: the only kind of request a strict channel answers. */
  const eligible = () => {
    const act = { kind: 'shell', command: 'ls -l' };
    Object.assign(addAction({ agent_id: 'codex', action_type: 'review', declared_goal: 'Bash: ls -l', risk_score: 12 }), {
      systems_touched: '["shell"]', side_effects: '[]', artifacts_created: '[]',
      act_content_hash: computeActContentHash(act), guard_decision_id: 'gd_1',
    });
    h.guards.set(`${ORG}|gd_1`, { id: 'gd_1', decision: 'require_approval', agent_id: 'codex', context: { act } });
  };
  const answer = (token: string, decision: 'allow' | 'deny') => resolveLink(sql, { credential: cred(token, decision), decision });

  it('previews an eligible request as pending for the linked admin, in fixed words', async () => {
    eligible();
    strict(linked());
    const link = await issue();
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({
      state: 'pending',
      action: { agent_id: 'codex', summary: 'List names and metadata in the current directory', declared_goal: '' },
    });
  });

  it.each([
    ['the request is not eligible', () => { addAction(); strict(linked()); }],
    ['the reader is not linked', () => { eligible(); strict(); }],
    ['the linked person is no longer an admin', () => { eligible(); strict(linked('member')); }],
    ['the routing rules moved the request away', () => {
      eligible();
      strict({ ...linked(), REMOTE_APPROVAL_ROUTING: JSON.stringify([{ destination: 'slack' }]) });
    }],
  ])('needs the full review when %s, and answering records nothing', async (_name, arrange) => {
    arrange();
    const link = await issue();
    const preview = await previewLink(sql, cred(link.token, 'preview'));
    expect(preview.state).toBe('review');
    expect(JSON.stringify(preview)).not.toMatch(/deploy-bot|billing|key_agent/);
    expect(await answer(link.token, 'allow')).toEqual({ status: 'review_required' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
    expect(h.calls).not.toContain('recordApproval');
  });

  it('a refusal uses the link up, and the page never calls a waiting request answered', async () => {
    eligible();
    strict();
    const link = await issue();
    expect(await answer(link.token, 'allow')).toEqual({ status: 'review_required' });
    expect((await previewLink(sql, cred(link.token, 'preview'))).state).toBe('review');
    // A setting that changes later does not bring a refused answer back.
    strict(linked());
    expect(await answer(link.token, 'allow')).toEqual({ status: 'invalid_target' });
    expect((await previewLink(sql, cred(link.token, 'preview'))).state).toBe('review');
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
    // The answer they give in DashClaw is what the page reports from then on.
    addAction({ status: 'running' });
    expect(await previewLink(sql, cred(link.token, 'preview'))).toMatchObject({ state: 'resolved', current: 'running' });
  });

  it('the page follows the switch as it is now, not as it was when the message went out', async () => {
    addAction();
    const link = await issue();
    expect(JSON.stringify(await previewLink(sql, cred(link.token, 'preview')))).toContain('billing service');
    configure(ORG, { [answerAnyKey('email')]: 'false' });
    const now = await previewLink(sql, cred(link.token, 'preview'));
    expect(now.state).toBe('review');
    expect(JSON.stringify(now)).not.toContain('billing service');
  });

  it('an answered request stays bounded on the page too', async () => {
    addAction({ status: 'running' });
    strict(linked());
    const link = await issue();
    const preview = await previewLink(sql, cred(link.token, 'preview'));
    expect(preview).toMatchObject({ state: 'resolved', current: 'running' });
    expect(JSON.stringify(preview)).not.toMatch(/deploy-bot|billing/);
  });

  it('answers as the linked admin, and only through their own link', async () => {
    eligible();
    strict(linked());
    const bo = await issue({ recipient: BO });
    const ann = await issue();
    expect(await answer(bo.token, 'allow')).toEqual({ status: 'review_required' });
    expect((await answer(ann.token, 'deny')).status).toBe('resolved');
    expect(h.approvals).toEqual([expect.objectContaining({ decision: 'deny', userId: 'usr_ann' })]);
  });

  it('shows nothing and decides nothing when the policy cannot be read', async () => {
    eligible();
    strict(linked());
    const link = await issue();
    h.fail.getActionRecord = 2;
    await expect(previewLink(sql, cred(link.token, 'preview'))).rejects.toThrow('getActionRecord unavailable');
    expect(await answer(link.token, 'allow')).toEqual({ status: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    // The link was given back, so the same person can try again.
    expect((await answer(link.token, 'allow')).status).toBe('resolved');
  });
});
