/**
 * Approval channel core: POST /api/approval-channels/[channel], the single
 * inbound pipeline.
 *
 * The REAL route, config, replay guard, targets, tokens, link and resolver run
 * here. The channel adapters are stubs (the registry module is mocked) so each
 * branch of the pipeline can be driven on purpose, and SQL is an in-memory
 * store with the same atomic rules the queries have.
 *
 * Every repository call and every adapter call is appended to one journal
 * (h.calls), which is how the ORDER of the pipeline is asserted: nothing is
 * claimed or resolved before verifyCallback has returned a decision, and the
 * nonce is claimed before the target.
 *
 * The fixture request is a risky deploy, which a strict channel never answers,
 * so the round trip tests run with "answer any request" switched on. The last
 * two sections run with nothing switched on, which is how a new org starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CallbackContext,
  CallbackRequest,
  ChannelHttpResponse,
  ChannelReadiness,
  DecisionTarget,
  ResolveOutcome,
  VerifiedCallback,
} from '@/lib/approval-channels/types';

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
  type Verify = (req: unknown, ctx: unknown) => Promise<unknown>;

  const tokens = new Map<string, TokenRow>();
  const actions = new Map<string, ActionRow>();
  const settings = new Map<string, Record<string, string>>();
  const nonces = new Map<string, number>();
  const calls: string[] = [];
  const approvals: Array<{ orgId: string; actionId: string; decision: string; userId: string; newStatus: string }> = [];
  const fail: { [name: string]: number } = {};
  const afterQueue: Array<() => unknown> = [];
  const verify = new Map<string, Verify>();
  const readiness = new Map<string, { canSend: boolean; canReceive: boolean; missing: string[] }>();
  const withoutVerify = new Set<string>();
  const seen: Array<{ channel: string; req: unknown; ctx: unknown }> = [];
  const replay = { mode: 'store' as 'store' | 'unavailable' | 'throw' };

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
      if (tokens.has(input.id)) return false;
      for (const row of tokens.values()) {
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
    async listLiveTokensForRecipient() { return []; },
    async supersedeTokensForAction(_sql: unknown, orgId: string, actionId: string) {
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
      calls.push('expireOverdueApproval');
      const row = actions.get(`${orgId}|${actionId}`);
      if (!row || row.status !== 'pending_approval' || !overdue(row)) return null;
      row.status = 'expired';
      return copy(row);
    },
    async recordApproval(_sql: unknown, orgId: string, actionId: string, data: {
      newStatus: string; decision: string; userId: string; separationId?: string;
    }) {
      maybeFail('recordApproval');
      const row = actions.get(`${orgId}|${actionId}`);
      if (!row || row.status !== 'pending_approval' || overdue(row)) return null;
      if (data.userId !== 'operator' && row.created_by === (data.separationId ?? data.userId)) return null;
      row.status = data.newStatus;
      approvals.push({ orgId, actionId, decision: data.decision, userId: data.userId, newStatus: data.newStatus });
      return copy(row);
    },
  };

  // What the channel gate reads besides the action and the settings.
  const guards = new Map<string, Record<string, unknown>>();
  const members = new Map<string, Array<{ id: string; name: string; email: string; role: string }>>();
  const guardRepo = {
    async getGuardDecisionById(_sql: unknown, orgId: string, id: string) {
      maybeFail('getGuardDecisionById');
      return guards.get(`${orgId}|${id}`) ?? null;
    },
  };
  const teamRepo = {
    async getTeamOrgAndMembers(_sql: unknown, orgId: string) {
      maybeFail('getTeamOrgAndMembers');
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

  const replayRepo = {
    async checkAndRecord(_sql: unknown, input: { jti: string; issuer: string; expiresAt: number }) {
      calls.push('checkAndRecord');
      if (replay.mode === 'throw') throw new Error('replay store exploded');
      if (replay.mode === 'unavailable') return 'unavailable';
      const key = `${input.issuer}|${input.jti}`;
      if (nonces.has(key)) return 'replayed';
      nonces.set(key, input.expiresAt);
      return 'unique';
    },
    async forgetRecorded(_sql: unknown, input: { jti: string; issuer: string }) {
      nonces.delete(`${input.issuer}|${input.jti}`);
    },
  };

  const list = (value: string | undefined) => (value ?? '').split(/[\s,]+/).filter(Boolean);
  const stub = (id: string, listKey?: string) => {
    const adapter: Record<string, unknown> = {
      id,
      label: `Stub ${id}`,
      readiness: (_config: unknown) => {
        calls.push(`readiness:${id}`);
        return readiness.get(id) ?? { canSend: true, canReceive: true, missing: [] };
      },
      send: async () => [],
    };
    if (listKey) {
      adapter.acceptsRecipient = (config: Record<string, string | undefined>, recipient: string | null) => (
        Boolean(recipient) && list(config[listKey]).includes(String(recipient))
      );
    }
    Object.defineProperty(adapter, 'verifyCallback', {
      enumerable: true,
      get() {
        if (withoutVerify.has(id)) return undefined;
        return async (req: unknown, ctx: unknown) => {
          calls.push(`verify:start:${id}`);
          seen.push({ channel: id, req, ctx });
          // A real verifier awaits (JWKS, timing safe compares): yield so anything racing ahead would show.
          await new Promise((resolve) => setImmediate(resolve));
          const impl = verify.get(id);
          if (!impl) throw new Error(`no verify stub for ${id}`);
          try {
            const result = (await impl(req, ctx)) as { kind?: string };
            calls.push(`verify:end:${id}:${String(result?.kind)}`);
            return result;
          } catch (err) {
            calls.push(`verify:threw:${id}`);
            throw err;
          }
        };
      },
    });
    return adapter;
  };
  const adapters = [
    stub('slack'), stub('teams'), stub('email', 'APPROVAL_EMAIL_TO'), stub('sms', 'SMS_APPROVER_NUMBERS'),
    stub('pagerduty'), stub('push'),
  ];
  Object.assign(adapters.find((a) => a.id === 'teams')!, { buttonTokens: true });

  return {
    tokens, actions, settings, guards, members, nonces, calls, approvals, fail, afterQueue, verify, readiness, withoutVerify, seen, replay,
    tokenRepo, actionRepo, guardRepo, teamRepo, settingsRepo, replayRepo, adapters,
    clear: vi.fn(async (..._args: unknown[]) => {}),
    logActivity: vi.fn(async (..._args: unknown[]) => {}),
    getSql: vi.fn(),
  };
});

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return { ...actual, after: (work: () => unknown) => { h.afterQueue.push(work); } };
});
vi.mock('@/lib/db', () => ({ getSql: h.getSql }));
vi.mock('@/lib/approval-channels/registry', () => ({
  CHANNEL_ADAPTERS: h.adapters,
  getChannelAdapter: (id: string) => h.adapters.find((a) => a.id === id) ?? null,
}));
vi.mock('@/lib/repositories/approval-channel-tokens.repository', () => h.tokenRepo);
vi.mock('@/lib/repositories/actions.repository', () => h.actionRepo);
// A message DashClaw sent is named after the approval it was sent for.
vi.mock('@/lib/repositories/approval-notifications.repository', () => ({
  isDeliveredApprovalMessage: vi.fn(async (_sql: unknown, press: { orgId: string; actionId: string; messageId: string }) => (
    press.messageId === `sent|${press.orgId}|${press.actionId}`
  )),
}));
vi.mock('@/lib/repositories/guardrails.repository', () => h.guardRepo);
vi.mock('@/lib/repositories/orgsTeam.repository', () => h.teamRepo);
vi.mock('@/lib/repositories/settings.repository', () => h.settingsRepo);
vi.mock('@/lib/repositories/jti-replay.repository', () => h.replayRepo);
vi.mock('@/lib/audit', () => ({ logActivityStrict: h.logActivity }));
vi.mock('@/lib/events', () => ({ EVENTS: { ACTION_UPDATED: 'action.updated' }, publishOrgEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: vi.fn(async () => {}) }));
vi.mock('@/lib/guard/calibration-feedback', () => ({ ingestApprovalAdjudication: vi.fn(async () => {}) }));
vi.mock('@/lib/approvalNotifications', () => ({ clearApprovalNotifications: h.clear }));

import { POST } from '@/api/approval-channels/[channel]/route';
import { buttonTokensFor, hashLinkToken, linkIntentProof, mintLinkToken } from '@/lib/approval-channels/tokens';
import { storedActorId } from '@/lib/approval-channels/message';
import { answerAnyKey } from '@/lib/approval-channels/policy-settings';
import { computeActContentHash } from '@/lib/act-content-hash';
import type { SqlTag } from '@/lib/types/db';

const SECRET = 'core-route-test-secret-0123456789';
const BASE = 'https://dash.example.com';
const ORG = 'org_alpha';
const OTHER_ORG = 'org_beta';
const ACTION = 'act_deploy_0001';
const ANN = 'ann@example.com';
const PHONE = '+15551230199';
const AAD = '33333333-3333-3333-3333-333333333333';
const CODE = 'K7FMQ3';
const UNAUTHORIZED = '{"error":"Unauthorized"}';
const CALLBACK_CHANNELS = ['slack', 'teams', 'sms', 'pagerduty'] as const;
type Channel = (typeof CALLBACK_CHANNELS)[number];
const ENV_KEYS = [
  'NEXTAUTH_SECRET', 'NEXTAUTH_URL', 'VERCEL_URL', 'DASHCLAW_CHANNEL_EMULATOR_URL', 'DASHCLAW_APPROVAL_CHANNEL_ORG_ID',
] as const;
const savedEnv: Record<string, string | undefined> = {};

/** Every repository is faked, so any SQL that reaches the driver is a bug in the test or the code. */
const sql = Object.assign(
  () => { throw new Error('unexpected direct SQL'); },
  { query: () => { throw new Error('unexpected direct SQL'); } },
) as unknown as SqlTag;

/** Calls that read or change who may answer what. None of these may happen before a verified decision. */
const NONCE = 'checkAndRecord';
const TOKEN_CALLS = ['findLiveTokenByReplyCode', 'getChannelToken', 'consumeChannelToken', 'releaseChannelToken'];
const ACTION_CALLS = ['getActionStatus', 'getActionRecord', 'recordApproval', 'expireOverdueApproval'];
const STATEFUL = [NONCE, ...TOKEN_CALLS, ...ACTION_CALLS];

interface Issued {
  rowId: string;
  token: string;
  buttons: { allow: string; deny: string };
}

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
  return { rowId: minted.rowId, token: minted.token, buttons };
}

function addAction(over: Partial<{
  action_id: string; org_id: string; status: string; reversible: number | boolean | null;
  approval_expires_at: string | null; created_by: string | null;
}> = {}) {
  const row = {
    action_id: ACTION,
    org_id: ORG,
    status: 'pending_approval',
    agent_id: 'deploy-bot' as string | null,
    action_type: 'deploy' as string | null,
    declared_goal: 'Ship the billing service to production' as string | null,
    risk_score: 72 as number | null,
    reversible: 1 as number | boolean | null,
    approval_expires_at: new Date(Date.now() + 10 * 60_000).toISOString() as string | null,
    created_at: new Date(Date.now() - 60_000).toISOString() as string | null,
    created_by: 'key_agent' as string | null,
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
/** "Answer any request", the way an admin switches it on in Integrations. */
const ANSWER_ANY = Object.fromEntries(
  (['slack', 'teams', 'email', 'sms', 'pagerduty'] as const).map((channel) => [answerAnyKey(channel), 'true']),
);

const responded: ResolveOutcome[] = [];

/** A press on the card that was sent for an approval. */
const pressOn = (actionId: string, orgId = ORG, messageId = `sent|${orgId}|${actionId}`) => ({ actionId, message: { id: messageId, channelRef: 'C0APPROVALS' } });

/** A verified decision the way an adapter returns one. respond() echoes the outcome so the test can read it back. */
function decisionFor(over: Partial<{
  decision: 'allow' | 'deny'; target: DecisionTarget; actor: string; nonce: string; ttlSeconds: number; reasoning: string | null;
  respond: (outcome: ResolveOutcome, ctx: CallbackContext) => Promise<ChannelHttpResponse>;
}> = {}): VerifiedCallback {
  return {
    kind: 'decision',
    decision: over.decision ?? 'allow',
    target: over.target ?? pressOn(ACTION),
    actor: over.actor ?? 'slack:U1',
    replay: { nonce: over.nonce ?? 'nonce-1', ttlSeconds: over.ttlSeconds ?? 900 },
    reasoning: over.reasoning,
    respond: over.respond ?? (async (outcome) => {
      h.calls.push(`respond:${outcome.status}`);
      responded.push(outcome);
      return { status: 200, headers: { 'Content-Type': 'application/json', 'X-Stub': 'yes' }, body: JSON.stringify({ outcome: outcome.status }) };
    }),
  };
}

function onVerify(channel: string, impl: (req: CallbackRequest, ctx: CallbackContext) => Promise<VerifiedCallback> | VerifiedCallback) {
  h.verify.set(channel, async (req, ctx) => impl(req as CallbackRequest, ctx as CallbackContext));
}

async function post(channel: string, body = '{}', query = `?org=${ORG}`, headers: Record<string, string> = {}) {
  const request = new Request(`http://internal.invalid:3000/api/approval-channels/${channel}${query}`, {
    method: 'POST', body, headers,
  });
  return POST(request, { params: Promise.resolve({ channel }) });
}

async function flushAfter() {
  for (const work of h.afterQueue.splice(0)) await work();
}

/** A genuine, live way to answer ACTION on each channel: the target the adapter would name and a body that carries it. */
async function scenario(channel: Channel, over: { actionId?: string; orgId?: string; code?: string } = {}) {
  const actionId = over.actionId ?? ACTION;
  const orgId = over.orgId ?? ORG;
  const code = over.code ?? CODE;
  if (channel === 'slack') {
    return { target: pressOn(actionId, orgId) as DecisionTarget, actor: 'slack:U1', body: JSON.stringify({ action_id: actionId }), rowId: null as string | null, buttons: null };
  }
  if (channel === 'teams') {
    const card = await issue({ orgId, actionId, channel: 'teams', recipient: AAD });
    return {
      target: { buttonToken: card.buttons.allow, recipient: AAD } as DecisionTarget,
      actor: `teams:${AAD}`,
      body: JSON.stringify({ type: 'invoke', from: { aadObjectId: AAD }, value: { v: 1, d: 'allow', t: card.buttons.allow } }),
      rowId: card.rowId,
      buttons: card.buttons,
    };
  }
  if (channel === 'sms') {
    const sent = await issue({ orgId, actionId, channel: 'sms', recipient: PHONE, replyCode: code });
    return {
      target: { replyCode: code, recipient: PHONE } as DecisionTarget,
      actor: `sms:${PHONE}`,
      body: `From=${encodeURIComponent(PHONE)}&Body=YES+${code}&MessageSid=SM1`,
      rowId: sent.rowId,
      buttons: null,
    };
  }
  const note = await issue({ orgId, actionId, channel: 'pagerduty', recipient: null, replyCode: code });
  return {
    target: { replyCode: code } as DecisionTarget,
    actor: 'pagerduty:PUSER1',
    body: JSON.stringify({ event: { id: 'evt-1', event_type: 'incident.annotated', data: { content: `YES ${code}` } } }),
    rowId: note.rowId,
    buttons: null,
  };
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NEXTAUTH_SECRET = SECRET;
  process.env.NEXTAUTH_URL = `${BASE}/`;
  h.tokens.clear();
  h.actions.clear();
  h.settings.clear();
  h.guards.clear();
  h.members.clear();
  h.nonces.clear();
  h.calls.length = 0;
  h.approvals.length = 0;
  h.afterQueue.length = 0;
  h.verify.clear();
  h.readiness.clear();
  h.withoutVerify.clear();
  h.seen.length = 0;
  h.replay.mode = 'store';
  responded.length = 0;
  for (const key of Object.keys(h.fail)) delete h.fail[key];
  h.clear.mockClear();
  h.logActivity.mockClear();
  h.getSql.mockReset();
  h.getSql.mockReturnValue(sql);
  for (const orgId of [ORG, OTHER_ORG]) {
    configure(orgId, { APPROVAL_EMAIL_TO: ANN, SMS_APPROVER_NUMBERS: PHONE, ...ANSWER_ANY });
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('POST /api/approval-channels/[channel]: before any adapter runs', () => {
  it.each(['email', 'push', 'telegram', 'discord', 'Slack', 'SLACK', 'slack ', 'link/', 'links', '', 'unknown',
    '__proto__', 'constructor', 'toString', 'hasOwnProperty', '../link'])(
    'answers 404 for the unknown channel %j without reading the body',
    async (channel) => {
      const text = vi.fn(async () => '{}');
      const request = { url: `http://internal.invalid/api/approval-channels/${channel}`, headers: new Headers(), text } as unknown as Request;
      const res = await POST(request, { params: Promise.resolve({ channel }) });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not found' });
      expect(text).not.toHaveBeenCalled();
      expect(h.getSql).not.toHaveBeenCalled();
      expect(h.calls).toEqual([]);
    },
  );

  it.each([...CALLBACK_CHANNELS, 'link'])('answers 413 for a body over 256 KiB on %s and does nothing else', async (channel) => {
    onVerify(channel, async () => decisionFor());
    addAction();
    const res = await post(channel, 'x'.repeat(256 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Payload too large' });
    expect(h.calls).toEqual([]);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('measures the limit in bytes, not characters', async () => {
    onVerify('slack', async () => decisionFor());
    // 100,000 three byte characters: 100k characters, 300 kB.
    const res = await post('slack', '\u20ac'.repeat(100_000));
    expect(res.status).toBe(413);
    expect(h.calls).toEqual([]);
  });

  it('accepts a body of exactly 256 KiB', async () => {
    onVerify('slack', async () => ({ kind: 'reject', reason: 'test' }));
    const res = await post('slack', 'x'.repeat(256 * 1024));
    expect(res.status).toBe(401);
    expect(h.calls).toContain('verify:start:slack');
  });

  it.each(CALLBACK_CHANNELS.flatMap((channel) => [
    [channel, '?org=alpha'],
    [channel, '?org=ORG_alpha'],
    [channel, '?org=org_'],
    [channel, '?org=org_a%20b'],
    [channel, '?org=org_alpha%0a'],
    [channel, '?org=org_alpha%27--'],
    [channel, '?org=..%2Forg_alpha'],
    [channel, `?org=org_${'a'.repeat(65)}`],
    [channel, '?org=*'],
  ] as const))('%s: answers 401 for the org selector %s and never reaches settings or the adapter', async (channel, query) => {
    onVerify(channel, async () => decisionFor());
    addAction();
    const res = await post(channel, '{}', query);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
    expect(h.calls).toEqual([]);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('takes the first org selector when two are given, and both must be well formed to matter', async () => {
    onVerify('slack', async (_req, ctx) => {
      expect(ctx.orgId).toBe(OTHER_ORG);
      return { kind: 'reject', reason: 'test' };
    });
    const res = await post('slack', '{}', `?org=${OTHER_ORG}&org=${ORG}`);
    expect(res.status).toBe(401);
    expect(h.seen).toHaveLength(1);
  });

  it.each([
    ['no org parameter', ''],
    ['an empty org parameter', '?org='],
  ])('with %s the callback is for the default org', async (_name, query) => {
    configure('org_default', { SLACK_TEAM_ID: 'T-default' });
    onVerify('slack', async () => ({ kind: 'reject', reason: 'test' }));
    await post('slack', '{}', query);
    const ctx = h.seen[0]?.ctx as CallbackContext;
    expect(ctx.orgId).toBe('org_default');
    expect(ctx.config.SLACK_TEAM_ID).toBe('T-default');
  });

  it('honours DASHCLAW_APPROVAL_CHANNEL_ORG_ID as the default org', async () => {
    process.env.DASHCLAW_APPROVAL_CHANNEL_ORG_ID = 'org_home';
    onVerify('slack', async () => ({ kind: 'reject', reason: 'test' }));
    await post('slack', '{}', '');
    expect((h.seen[0]?.ctx as CallbackContext).orgId).toBe('org_home');
  });
});

describe.each(CALLBACK_CHANNELS)('POST /api/approval-channels/%s: authentication gate', (channel) => {
  it('answers 401 when the channel is switched off, without calling the adapter', async () => {
    const s = await scenario(channel);
    addAction();
    configure(ORG, { [`DASHCLAW_APPROVALS_${channel.toUpperCase()}`]: 'false' });
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
    expect(h.calls.some((c) => c.startsWith('verify:'))).toBe(false);
    for (const name of [NONCE, ...ACTION_CALLS, 'consumeChannelToken']) expect(h.calls).not.toContain(name);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('answers 401 when the channel is not ready to receive, without calling the adapter', async () => {
    const s = await scenario(channel);
    addAction();
    h.readiness.set(channel, { canSend: true, canReceive: false, missing: ['SOME_APPROVER_LIST'] });
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
    expect(h.calls.some((c) => c.startsWith('verify:'))).toBe(false);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('answers 401 when the adapter has no verifier', async () => {
    addAction();
    h.withoutVerify.add(channel);
    const res = await post(channel, '{}');
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('answers 401 when the org has nothing configured for the channel', async () => {
    addAction({ org_id: 'org_empty' });
    h.readiness.set(channel, { canSend: false, canReceive: false, missing: ['EVERYTHING'] });
    const res = await post(channel, '{}', '?org=org_empty');
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
  });

  it('answers 503, not a silent env fallback, when the stored settings cannot be read', async () => {
    const s = await scenario(channel);
    addAction();
    h.fail.getSettings = 1;
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Temporarily unavailable' });
    expect(h.calls.some((c) => c.startsWith('verify:'))).toBe(false);
    for (const name of [NONCE, ...ACTION_CALLS, 'consumeChannelToken']) expect(h.calls).not.toContain(name);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('answers 401 when verifyCallback throws, and resolves nothing', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => { throw new Error('signature library exploded: secret=hunter2'); });
    const res = await post(channel, s.body);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toBe(UNAUTHORIZED);
    expect(text).not.toContain('hunter2');
    for (const name of [NONCE, ...ACTION_CALLS, 'consumeChannelToken']) expect(h.calls).not.toContain(name);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.afterQueue).toHaveLength(0);
  });

  it('answers 401 with the uniform body on reject, and keeps the reason to the server log', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => ({ kind: 'reject', reason: 'bad signature for approver U-SECRET-REASON' }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toBe(UNAUTHORIZED);
    expect(text).not.toContain('SECRET-REASON');
    for (const name of [NONCE, ...ACTION_CALLS, 'consumeChannelToken']) expect(h.calls).not.toContain(name);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(responded).toEqual([]);
  });

  it('every 401 looks the same: a caller cannot tell a wrong signature from an unconfigured channel', async () => {
    addAction();
    const shapes: string[] = [];
    const record = async (res: Response) => {
      shapes.push(JSON.stringify([res.status, await res.text(), res.headers.get('content-type')]));
    };

    onVerify(channel, async () => ({ kind: 'reject', reason: 'wrong signature' }));
    await record(await post(channel));
    onVerify(channel, async () => ({ kind: 'reject', reason: 'sender is not an approver' }));
    await record(await post(channel));
    onVerify(channel, async () => { throw new Error('boom'); });
    await record(await post(channel));
    await record(await post(channel, '{}', '?org=not-an-org'));
    h.readiness.set(channel, { canSend: false, canReceive: false, missing: ['X'] });
    await record(await post(channel));
    h.readiness.clear();
    configure(ORG, { [`DASHCLAW_APPROVALS_${channel.toUpperCase()}`]: 'false' });
    await record(await post(channel));
    h.withoutVerify.add(channel);
    await record(await post(channel));

    expect(shapes).toHaveLength(7);
    expect(new Set(shapes).size).toBe(1);
  });

  it('hands the adapter the exact raw body, the public URL with its query, the headers and this org\'s config', async () => {
    configure(ORG, { SLACK_SIGNING_SECRET: 'alpha-secret' });
    configure(OTHER_ORG, { SLACK_SIGNING_SECRET: 'beta-secret' });
    onVerify(channel, async () => ({ kind: 'reject', reason: 'test' }));
    const raw = '{ "a" :1,\n  "unicode":"\u00e9\u20ac", "b":[ 1,2 ] }  ';
    await post(channel, raw, `?org=${ORG}&extra=a%20b`, { 'X-Provider-Signature': 'v0=abc' });
    expect(h.seen).toHaveLength(1);
    const req = h.seen[0]?.req as CallbackRequest;
    const ctx = h.seen[0]?.ctx as CallbackContext;
    expect(req.rawBody).toBe(raw);
    expect(req.url).toBe(`${BASE}/api/approval-channels/${channel}?org=${ORG}&extra=a%20b`);
    expect(req.headers.get('x-provider-signature')).toBe('v0=abc');
    expect(req.query.get('extra')).toBe('a b');
    expect(ctx.orgId).toBe(ORG);
    expect(ctx.publicBaseUrl).toBe(BASE);
    expect(ctx.config.SLACK_SIGNING_SECRET).toBe('alpha-secret');
    expect(ctx.sql).toBe(sql);
  });

  it('env configuration never reaches a non default org', async () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', 'operator-env-secret');
    vi.stubEnv('TWILIO_AUTH_TOKEN', 'operator-env-token');
    vi.stubEnv('PAGERDUTY_WEBHOOK_SECRET', 'operator-env-pd');
    vi.stubEnv('TEAMS_APP_PASSWORD', 'operator-env-teams');
    onVerify(channel, async () => ({ kind: 'reject', reason: 'test' }));
    await post(channel, '{}', `?org=${OTHER_ORG}`);
    const config = (h.seen[0]?.ctx as CallbackContext).config;
    expect(JSON.stringify(config)).not.toContain('operator-env');
  });
});

describe.each(CALLBACK_CHANNELS)('POST /api/approval-channels/%s: ack', (channel) => {
  it('runs the effect and returns the adapter\'s response, touching no approval', async () => {
    const s = await scenario(channel);
    addAction();
    const effect = vi.fn(async (ctx: CallbackContext) => { h.calls.push(`effect:${ctx.orgId}`); });
    onVerify(channel, async () => ({
      kind: 'ack',
      response: { status: 202, headers: { 'Content-Type': 'text/xml', 'X-Ack': '1' }, body: '<Response/>' },
      effect,
    }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('<Response/>');
    expect(res.headers.get('content-type')).toBe('text/xml');
    expect(res.headers.get('x-ack')).toBe('1');
    expect(effect).toHaveBeenCalledTimes(1);
    expect(effect.mock.calls[0]?.[0]).toMatchObject({ orgId: ORG, publicBaseUrl: BASE });
    for (const name of STATEFUL) expect(h.calls).not.toContain(name);
    expect(h.calls).not.toContain('burnChannelToken');
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    if (s.rowId) expect(stored(s.rowId).consumed_at).toBeNull();
  });

  it('an ack with no effect and no body still answers with the adapter\'s status', async () => {
    onVerify(channel, async () => ({ kind: 'ack', response: { status: 200 } }));
    const res = await post(channel);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    for (const name of STATEFUL) expect(h.calls).not.toContain(name);
  });
});

describe.each(CALLBACK_CHANNELS)('POST /api/approval-channels/%s: decisions', (channel) => {
  it('a verified decision with a fresh nonce resolves the approval, as the verified actor, in the callback\'s org', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'resolved' });
    expect(res.headers.get('x-stub')).toBe('yes');
    expect(statusOf(ORG, ACTION)).toBe('running');
    expect(h.approvals).toEqual([{ orgId: ORG, actionId: ACTION, decision: 'allow', userId: storedActorId(s.actor), newStatus: 'running' }]);
    expect(responded).toHaveLength(1);
    expect(responded[0]).toMatchObject({ status: 'resolved', decision: 'allow' });
    if (s.rowId) expect(stored(s.rowId).consumed_decision).toBe('allow');

    await flushAfter();
    expect(h.clear).toHaveBeenCalledWith(sql, expect.objectContaining({
      orgId: ORG, actionId: ACTION, decision: 'allow', resolvedBy: s.actor, resolvedVia: channel,
    }));
    expect(h.logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG, actorId: s.actor, action: 'action.allowed', resourceId: ACTION,
        details: expect.objectContaining({ decision: 'allow', channel, channel_actor: s.actor.slice(s.actor.indexOf(':') + 1) }),
      }),
      sql,
    );
  });

  it('the message the answer was pressed on reaches the clean up, so a reminder copy is told apart', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => ({ ...decisionFor({ target: s.target, actor: s.actor }), messageId: 'msg-2' } as VerifiedCallback));
    await post(channel, s.body);
    await flushAfter();
    expect(h.clear).toHaveBeenCalledWith(sql, expect.objectContaining({ answeredMessageId: 'msg-2' }));
  });

  it('a verified deny resolves to failed', async () => {
    const s = await scenario(channel);
    addAction();
    const target = channel === 'teams' && s.buttons ? { buttonToken: s.buttons.deny, recipient: AAD } : s.target;
    onVerify(channel, async () => decisionFor({ decision: 'deny', target, actor: s.actor, reasoning: 'Not today' }));
    const res = await post(channel, s.body);
    expect(await res.json()).toEqual({ outcome: 'resolved' });
    expect(statusOf(ORG, ACTION)).toBe('failed');
    expect(h.approvals[0]).toMatchObject({ decision: 'deny', userId: storedActorId(s.actor), newStatus: 'failed' });
  });

  it('ORDER: nothing is claimed or resolved before verifyCallback returned, and the nonce is claimed before the target', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    await post(channel, s.body);

    const calls = [...h.calls];
    const verifyStart = calls.indexOf(`verify:start:${channel}`);
    const verifyEnd = calls.indexOf(`verify:end:${channel}:decision`);
    expect(verifyStart).toBeGreaterThanOrEqual(0);
    expect(verifyEnd).toBeGreaterThan(verifyStart);
    // The verifier is asked exactly once.
    expect(calls.filter((c) => c.startsWith('verify:start'))).toHaveLength(1);

    for (const name of STATEFUL) {
      const first = calls.indexOf(name);
      if (first !== -1) expect(first, `${name} ran before the verifier returned`).toBeGreaterThan(verifyEnd);
    }

    const nonceAt = calls.indexOf(NONCE);
    const tokenAt = calls.findIndex((c) => TOKEN_CALLS.includes(c));
    const readAt = calls.indexOf('getActionStatus');
    const gateAt = calls.indexOf('getActionRecord');
    const recordAt = calls.indexOf('recordApproval');
    const respondAt = calls.indexOf('respond:resolved');
    expect(nonceAt).toBeGreaterThan(verifyEnd);
    expect(calls.filter((c) => c === NONCE)).toHaveLength(1);
    if (channel !== 'slack') {
      expect(tokenAt).toBeGreaterThan(nonceAt);
      expect(calls.indexOf('consumeChannelToken')).toBeGreaterThan(nonceAt);
      expect(readAt).toBeGreaterThan(calls.indexOf('consumeChannelToken'));
    }
    expect(readAt).toBeGreaterThan(nonceAt);
    expect(gateAt).toBeGreaterThan(readAt);
    expect(recordAt).toBeGreaterThan(gateAt);
    expect(respondAt).toBeGreaterThan(recordAt);
  });

  it('the same nonce again answers duplicate and resolves nothing, even for a different pending approval', async () => {
    const first = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: first.target, actor: first.actor, nonce: 'provider-event-77' }));
    expect(await (await post(channel, first.body)).json()).toEqual({ outcome: 'resolved' });
    expect(h.approvals).toHaveLength(1);

    // A second approval is waiting, with its own genuine target. Only the replay guard stands in the way.
    addAction({ action_id: 'act_second' });
    const second = await scenario(channel, { actionId: 'act_second', code: 'C3D4GH' });
    onVerify(channel, async () => decisionFor({ target: second.target, actor: second.actor, nonce: 'provider-event-77' }));
    h.calls.length = 0;
    const res = await post(channel, second.body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'duplicate' });
    expect(responded[1]).toEqual({ status: 'duplicate' });
    expect(h.approvals).toHaveLength(1);
    expect(statusOf(ORG, 'act_second')).toBe('pending_approval');
    for (const name of [...TOKEN_CALLS, ...ACTION_CALLS]) expect(h.calls).not.toContain(name);
    if (second.rowId) expect(stored(second.rowId).consumed_at).toBeNull();
  });

  it('an exact replay of a delivered callback changes nothing', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'sig-abc' }));
    await post(channel, s.body);
    for (let i = 0; i < 5; i += 1) {
      expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'duplicate' });
    }
    expect(h.approvals).toHaveLength(1);
    expect(statusOf(ORG, ACTION)).toBe('running');
  });

  it('the nonce is scoped to the org and the channel: the same value elsewhere is not a replay', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'shared-nonce' }));
    await post(channel, s.body);

    addAction({ org_id: OTHER_ORG, action_id: 'act_beta' });
    const other = await scenario(channel, { orgId: OTHER_ORG, actionId: 'act_beta' });
    onVerify(channel, async () => decisionFor({ target: other.target, actor: other.actor, nonce: 'shared-nonce' }));
    expect(await (await post(channel, other.body, `?org=${OTHER_ORG}`)).json()).toEqual({ outcome: 'resolved' });
    expect(statusOf(OTHER_ORG, 'act_beta')).toBe('running');
  });

  it.each([
    ['the replay store answers unavailable', () => { h.replay.mode = 'unavailable'; }, 'some-nonce'],
    ['the replay store throws', () => { h.replay.mode = 'throw'; }, 'some-nonce'],
    ['the decision carries an empty nonce', () => {}, ''],
  ])('answers 503 and resolves nothing when %s', async (_name, arrange, nonce) => {
    const s = await scenario(channel);
    addAction();
    arrange();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor, nonce }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Temporarily unavailable' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
    expect(responded).toEqual([]);
    for (const name of [...ACTION_CALLS, 'consumeChannelToken', 'findLiveTokenByReplyCode']) expect(h.calls).not.toContain(name);
    expect(h.afterQueue).toHaveLength(0);
  });

  it('a decision that names no replay nonce at all never resolves', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => {
      const broken = decisionFor({ target: s.target, actor: s.actor }) as unknown as Record<string, unknown>;
      delete broken.replay;
      return broken as unknown as VerifiedCallback;
    });
    const res = await post(channel, s.body);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('an invalid target resolves nothing and the adapter is told invalid_target', async () => {
    await scenario(channel);
    addAction();
    const bad: Record<Channel, DecisionTarget> = {
      slack: pressOn('not-an-action-id'),
      teams: { buttonToken: `${'A'.repeat(22)}.${'B'.repeat(22)}`, recipient: AAD },
      sms: { replyCode: 'XXXXXX', recipient: PHONE },
      pagerduty: { replyCode: 'XXXXXX' },
    };
    onVerify(channel, async () => decisionFor({ target: bad[channel] }));
    const res = await post(channel);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'invalid_target' });
    expect(responded).toEqual([{ status: 'invalid_target' }]);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
    for (const name of ACTION_CALLS) expect(h.calls).not.toContain(name);
  });

  it('an unknown action is not_found, and an answered one is already_resolved', async () => {
    const s = await scenario(channel);
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'n-missing' }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'not_found' });

    addAction({ action_id: 'act_done', status: 'failed' });
    const done = await scenario(channel, { actionId: 'act_done', code: 'C3D4GH' });
    onVerify(channel, async () => decisionFor({ target: done.target, actor: done.actor, nonce: 'n-done' }));
    expect(await (await post(channel, done.body)).json()).toEqual({ outcome: 'already_resolved' });
    expect(responded[1]).toEqual({ status: 'already_resolved', current: 'failed' });
    expect(statusOf(ORG, 'act_done')).toBe('failed');
    expect(h.approvals).toEqual([]);
  });

  it('an overdue approval is expired, never approved', async () => {
    const s = await scenario(channel);
    addAction({ approval_expires_at: new Date(Date.now() - 1000).toISOString() });
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'expired' });
    expect(statusOf(ORG, ACTION)).toBe('expired');
    expect(h.approvals).toEqual([]);
  });

  it('a callback verified for one org can never resolve another org\'s approval', async () => {
    // The approval (and any token for it) lives in org_alpha. The callback arrives for org_beta.
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    const res = await post(channel, s.body, `?org=${OTHER_ORG}`);
    const outcome = (await res.json()) as { outcome: string };
    expect(['invalid_target', 'not_found']).toContain(outcome.outcome);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
    if (s.rowId) expect(stored(s.rowId).consumed_at).toBeNull();
  });

  it('a decision with no actor is an error, not an anonymous approval', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: '' }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('a decision word that is not exactly "allow" can never approve', async () => {
    for (const word of ['ALLOW', 'approve', 'yes', '', 'true']) {
      const actionId = `act_word_${word || 'empty'}`;
      addAction({ action_id: actionId });
      const s = await scenario(channel, { actionId, code: 'C3D4GH' });
      onVerify(channel, async () => decisionFor({
        decision: word as unknown as 'allow', target: s.target, actor: s.actor, nonce: `n-${word}`,
      }));
      await post(channel, s.body);
      expect(statusOf(ORG, actionId)).not.toBe('running');
      h.tokens.clear();
    }
    expect(h.approvals.filter((a) => a.newStatus === 'running')).toEqual([]);
  });

  it('an unexpected failure answers a plain 500 and leaks nothing', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({
      target: s.target,
      actor: s.actor,
      respond: async () => { throw new Error('provider API said: token xoxb-SECRET'); },
    }));
    const res = await post(channel, s.body);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toBe('{"error":"Internal error"}');
    expect(text).not.toContain('SECRET');
  });
});

describe('POST /api/approval-channels/[channel]: a failed resolve', () => {
  it.each(['sms', 'pagerduty'] as const)('%s: gives the typed code back, so the person can send it again', async (channel) => {
    const s = await scenario(channel);
    addAction();
    h.fail.recordApproval = 1;
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'first' }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'error' });
    expect(responded[0]).toEqual({ status: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.calls).toContain('releaseChannelToken');
    expect(stored(String(s.rowId))).toMatchObject({ consumed_at: null, consumed_decision: null });

    // A new message (a new nonce) with the same code now lands.
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'second' }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'resolved' });
    expect(h.approvals).toHaveLength(1);
  });

  it('release happens only after the resolve failed, never before it was tried', async () => {
    const s = await scenario('sms');
    addAction();
    h.fail.recordApproval = 1;
    onVerify('sms', async () => decisionFor({ target: s.target, actor: s.actor }));
    await post('sms', s.body);
    const calls = [...h.calls];
    expect(calls.indexOf('releaseChannelToken')).toBeGreaterThan(calls.indexOf('recordApproval'));
    expect(calls.indexOf('recordApproval')).toBeGreaterThan(calls.indexOf('consumeChannelToken'));
    expect(calls.filter((c) => c === 'releaseChannelToken')).toHaveLength(1);
  });

  it.each(['sms', 'pagerduty', 'teams'] as const)('%s: nothing is given back when the resolve did not fail', async (channel) => {
    const s = await scenario(channel);
    addAction({ status: 'running' });
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'already_resolved' });
    expect(h.calls).not.toContain('releaseChannelToken');
    expect(stored(String(s.rowId)).consumed_decision).toBe('allow');
  });

  it('teams: a button token is NEVER given back, the card is dead after a failed resolve', async () => {
    const s = await scenario('teams');
    addAction();
    h.fail.recordApproval = 1;
    onVerify('teams', async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'first' }));
    expect(await (await post('teams', s.body)).json()).toEqual({ outcome: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(String(s.rowId)).consumed_at).not.toBeNull();

    // The same body with a fresh activity id (the bearer does not cover the body) must not work.
    onVerify('teams', async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'second' }));
    expect(await (await post('teams', s.body)).json()).toEqual({ outcome: 'invalid_target' });
    // Nor does the other button of the same card.
    const deny = { buttonToken: String(s.buttons?.deny), recipient: AAD };
    onVerify('teams', async () => decisionFor({ decision: 'deny', target: deny, actor: s.actor, nonce: 'third' }));
    expect(await (await post('teams', s.body)).json()).toEqual({ outcome: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('slack: an error outcome reaches the adapter and nothing was approved', async () => {
    addAction();
    h.fail.recordApproval = 1;
    onVerify('slack', async () => decisionFor());
    expect(await (await post('slack')).json()).toEqual({ outcome: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });
});

describe('POST /api/approval-channels/teams: button tokens are burned on every failure path', () => {
  const burned = (rowId: string | null) => stored(String(rowId)).consumed_decision === 'compromised';

  it('reject: the adapter\'s burn list is honoured', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    addAction();
    // The token is NOT in the raw body here: only the adapter names it.
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer', burn: [card.buttons.deny] }));
    const res = await post('teams', '{"type":"invoke"}');
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
    expect(burned(card.rowId)).toBe(true);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('reject: a genuine token in the raw body is burned even when the adapter lists nothing', async () => {
    const s = await scenario('teams');
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer' }));
    expect((await post('teams', s.body)).status).toBe(401);
    expect(burned(s.rowId)).toBe(true);
  });

  it('a burned card can no longer approve, even on a later fully authentic request', async () => {
    const s = await scenario('teams');
    addAction();
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer' }));
    await post('teams', s.body);
    onVerify('teams', async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post('teams', s.body)).json()).toEqual({ outcome: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it.each([
    ['the channel is switched off', () => { configure(ORG, { DASHCLAW_APPROVALS_TEAMS: 'false' }); }, 401],
    ['the channel is not ready to receive', () => { h.readiness.set('teams', { canSend: true, canReceive: false, missing: ['X'] }); }, 401],
    ['the stored settings cannot be read', () => { h.fail.getSettings = 1; }, 503],
    ['verifyCallback throws', () => { onVerify('teams', async () => { throw new Error('jwks down'); }); }, 401],
    ['the replay store is unavailable', () => { h.replay.mode = 'unavailable'; }, 503],
    ['the replay store throws', () => { h.replay.mode = 'throw'; }, 503],
    ['claiming the target throws', () => { h.fail.getChannelToken = 1; }, 500],
  ])('burns the token when %s', async (_name, arrange, status) => {
    const s = await scenario('teams');
    addAction();
    onVerify('teams', async () => decisionFor({ target: s.target, actor: s.actor }));
    arrange();
    const res = await post('teams', s.body);
    expect(res.status).toBe(status);
    expect(burned(s.rowId)).toBe(true);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);

    // Everything is healthy again: the same body must not approve.
    h.readiness.clear();
    h.replay.mode = 'store';
    configure(ORG, { DASHCLAW_APPROVALS_TEAMS: 'true' });
    onVerify('teams', async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'later' }));
    expect(await (await post('teams', s.body)).json()).toEqual({ outcome: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('burns the token when an ack effect throws (500)', async () => {
    const s = await scenario('teams');
    onVerify('teams', async () => ({ kind: 'ack', response: { status: 200 }, effect: async () => { throw new Error('install failed'); } }));
    const res = await post('teams', s.body);
    expect(res.status).toBe(500);
    expect(burned(s.rowId)).toBe(true);
  });

  it('finds the token wherever it sits in the body, either button', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer' }));
    const bodies = [
      `prefix${card.buttons.deny}suffix`,
      JSON.stringify({ deep: [{ er: { value: `t=${card.buttons.allow}&x=1` } }] }),
    ];
    for (const body of bodies) {
      stored(card.rowId).consumed_at = null;
      stored(card.rowId).consumed_decision = null;
      await post('teams', body);
      expect(burned(card.rowId)).toBe(true);
    }
  });

  it('does not burn on success, on an ack or on a duplicate', async () => {
    const s = await scenario('teams');
    addAction();
    onVerify('teams', async () => ({ kind: 'ack', response: { status: 200 } }));
    await post('teams', s.body);
    expect(stored(String(s.rowId)).consumed_at).toBeNull();

    onVerify('teams', async () => decisionFor({ target: s.target, actor: s.actor, nonce: 'once' }));
    await post('teams', s.body);
    expect(stored(String(s.rowId)).consumed_decision).toBe('allow');
    await post('teams', s.body);
    expect(stored(String(s.rowId)).consumed_decision).toBe('allow');
    expect(h.calls).not.toContain('burnChannelToken');
  });

  it('forged look alikes in a rejected body burn nothing and cost no token lookups', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const id = card.rowId.slice(4);
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer', burn: [`${id}.${'A'.repeat(22)}`, 'junk', 42 as unknown as string] }));
    const body = JSON.stringify({ a: `${id}.${'B'.repeat(22)}`, b: `${id}.${card.token.split('.')[2]}`, c: card.token });
    expect((await post('teams', body)).status).toBe(401);
    expect(stored(card.rowId).consumed_at).toBeNull();
    expect(h.calls).not.toContain('burnChannelToken');
  });

  it('only burns tokens of the org and channel the callback is for', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer', burn: [card.buttons.allow] }));
    onVerify('slack', async () => ({ kind: 'reject', reason: 'bad signature', burn: [card.buttons.allow] }));
    await post('teams', card.buttons.allow, `?org=${OTHER_ORG}`);
    await post('slack', card.buttons.allow);
    expect(stored(card.rowId).consumed_at).toBeNull();
    await post('teams', card.buttons.allow);
    expect(burned(card.rowId)).toBe(true);
  });

  it('a burn that fails does not turn the 401 into something else', async () => {
    const s = await scenario('teams');
    h.fail.burnChannelToken = 1;
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer' }));
    const res = await post('teams', s.body);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(UNAUTHORIZED);
  });

  // The adapter's own list goes first, so decoys in the body cannot crowd it out.
  it('reject: the adapter\'s burn list is honoured even when the body holds eight token shaped strings', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const decoys = Array.from({ length: 8 }, (_, i) => `${String(i).padStart(22, 'A')}.${'B'.repeat(22)}`);
    onVerify('teams', async () => ({ kind: 'reject', reason: 'bad bearer', burn: [card.buttons.allow] }));
    await post('teams', JSON.stringify({ decoys }));
    expect(burned(card.rowId)).toBe(true);
  });

  // On paths where the adapter is never asked, decoys must not hide a genuine token.
  it('verify threw: a genuine token after eight token shaped strings in the body is still burned', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const decoys = Array.from({ length: 8 }, (_, i) => `${String(i).padStart(22, 'A')}.${'B'.repeat(22)}`);
    onVerify('teams', async () => { throw new Error('jwks down'); });
    await post('teams', JSON.stringify({ decoys, value: { t: card.buttons.allow } }));
    expect(burned(card.rowId)).toBe(true);
  });

  // The scan reads raw bytes and parsed JSON, so an escaped dot cannot hide a token.
  it('verify threw: a genuine token written with a JSON escape is still burned', async () => {
    const card = await issue({ channel: 'teams', recipient: AAD });
    const body = `{"value":{"t":"${card.buttons.allow.replace('.', '\\u002e')}"}}`;
    expect((JSON.parse(body) as { value: { t: string } }).value.t).toBe(card.buttons.allow);
    onVerify('teams', async () => { throw new Error('jwks down'); });
    await post('teams', body);
    expect(burned(card.rowId)).toBe(true);
  });
});

describe('POST /api/approval-channels/slack: which message was pressed', () => {
  it.each([
    ['another message of the same bot', 'sent|org_alpha|act_something_else'],
    ['a message in another org', `sent|${OTHER_ORG}|${ACTION}`],
    ['no message at all', ''],
  ])('a verified press on %s records nothing', async (_name, messageId) => {
    addAction();
    onVerify('slack', async () => decisionFor({ target: pressOn(ACTION, ORG, messageId) }));
    expect(await (await post('slack')).json()).toEqual({ outcome: 'invalid_target' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });
});

describe('POST /api/approval-channels/[channel]: a provider that delivers again after an error', () => {
  it('a failure before the code is claimed does not use the delivery up either', async () => {
    const adapter = h.adapters.find((a) => a.id === 'pagerduty') as { retriesOnError?: boolean };
    adapter.retriesOnError = true;
    try {
      const s = await scenario('pagerduty');
      addAction();
      onVerify('pagerduty', async () => decisionFor({ target: s.target, actor: s.actor }));
      h.fail.findLiveTokenByReplyCode = 1;
      expect((await post('pagerduty', s.body)).status).toBe(500);
      expect(await (await post('pagerduty', s.body)).json()).toEqual({ outcome: 'resolved' });
      // From here on it is an ordinary replay.
      expect(await (await post('pagerduty', s.body)).json()).toEqual({ outcome: 'duplicate' });
      expect(h.approvals).toHaveLength(1);
    } finally {
      adapter.retriesOnError = undefined;
    }
  });

  it.each([[true, 'resolved'], [undefined, 'duplicate']])('retriesOnError %j: the second delivery is %s', async (retriesOnError, second) => {
    const adapter = h.adapters.find((a) => a.id === 'pagerduty') as { retriesOnError?: boolean };
    adapter.retriesOnError = retriesOnError;
    try {
      const s = await scenario('pagerduty');
      addAction();
      onVerify('pagerduty', async () => decisionFor({ target: s.target, actor: s.actor }));
      h.fail.recordApproval = 1;
      expect(await (await post('pagerduty', s.body)).json()).toEqual({ outcome: 'error' });
      expect(statusOf(ORG, ACTION)).toBe('pending_approval');
      expect(await (await post('pagerduty', s.body)).json()).toEqual({ outcome: second });
      expect(h.approvals).toHaveLength(second === 'resolved' ? 1 : 0);
    } finally {
      adapter.retriesOnError = undefined;
    }
  });
});

describe('POST /api/approval-channels/[channel]: the adapter\'s answer', () => {
  it('passes status, headers and body through unchanged', async () => {
    addAction();
    onVerify('sms', async () => decisionFor({
      target: pressOn(ACTION),
      respond: async () => ({ status: 200, headers: { 'Content-Type': 'text/xml' }, body: '<Response><Message>ok</Message></Response>' }),
    }));
    const res = await post('sms');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/xml');
    expect(await res.text()).toBe('<Response><Message>ok</Message></Response>');
  });

  // BUG (route.ts toResponse: `new NextResponse(res.body ?? '', ...)`): a
  // response with a null body status (204, 205, 304) cannot be built with a
  // body, even an empty string, so an adapter that answers 204 turns a landed
  // decision into a 500. No adapter answers 204 today.
  it('an adapter may answer 204 with no body', async () => {
    onVerify('slack', async () => ({ kind: 'ack', response: { status: 204 } }));
    const res = await post('slack');
    expect(res.status).toBe(204);
  });
});

describe('POST /api/approval-channels/link', () => {
  const linkBody = (token: string, intent: 'preview' | 'allow' | 'deny', extra: Record<string, unknown> = {}) => JSON.stringify({
    id: token.split('.')[1], intent, proof: linkIntentProof(token, intent), ...extra,
  });
  const postLink = (body: string, query = '') => post('link', body, query);

  it('preview answers 200 with the approval and never resolves, however often it is opened', async () => {
    addAction();
    const link = await issue();
    for (let i = 0; i < 10; i += 1) {
      const res = await postLink(linkBody(link.token, 'preview'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { state: string; action: { action_id: string } };
      expect(body.state).toBe('pending');
      expect(body.action.action_id).toBe(ACTION);
    }
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect(h.approvals).toEqual([]);
    for (const name of ['consumeChannelToken', 'recordApproval', NONCE]) expect(h.calls).not.toContain(name);
  });

  it('allow resolves once: 200, then 409', async () => {
    addAction();
    const link = await issue();
    const first = await postLink(linkBody(link.token, 'allow'));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ outcome: { status: 'resolved', decision: 'allow' } });
    expect(statusOf(ORG, ACTION)).toBe('running');
    expect(h.approvals).toEqual([{ orgId: ORG, actionId: ACTION, decision: 'allow', userId: storedActorId(`email:${ANN}`), newStatus: 'running' }]);

    const second = await postLink(linkBody(link.token, 'allow'));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ outcome: { status: 'already_resolved', current: 'running' } });
    const third = await postLink(linkBody(link.token, 'deny'));
    expect(third.status).toBe(409);
    expect(h.approvals).toHaveLength(1);
    expect(statusOf(ORG, ACTION)).toBe('running');
  });

  it('deny resolves once: 200, then 409', async () => {
    addAction();
    const link = await issue({ channel: 'sms', recipient: PHONE });
    const first = await postLink(linkBody(link.token, 'deny', { reasoning: 'No' }));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ outcome: { status: 'resolved', decision: 'deny' } });
    expect(statusOf(ORG, ACTION)).toBe('failed');
    expect((await postLink(linkBody(link.token, 'allow'))).status).toBe(409);
    expect(statusOf(ORG, ACTION)).toBe('failed');
  });

  it('the resolved answer never carries the action row', async () => {
    addAction();
    const link = await issue();
    const text = await (await postLink(linkBody(link.token, 'allow'))).text();
    expect(text).not.toContain('declared_goal');
    expect(text).not.toContain(ORG);
    expect(text).not.toContain('key_agent');
    expect(text).not.toContain(ANN);
  });

  it.each([
    ['not JSON', 'not json'],
    ['an empty body', ''],
    ['truncated JSON', '{"id":"abc"'],
    ['a form body', 'id=abc&intent=allow'],
  ])('answers 400 for %s', async (_name, body) => {
    addAction();
    const res = await postLink(body);
    expect(res.status).toBe(400);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.calls).toEqual([]);
  });

  it.each([
    'approve', 'ALLOW', 'Allow', 'resolve', 'yes', '', 'allow ', 'preview,allow',
  ])('answers 400 for the unknown intent %j, even with a genuine id and proof', async (intent) => {
    addAction();
    const link = await issue();
    const body = JSON.stringify({ id: link.token.split('.')[1], intent, proof: linkIntentProof(link.token, 'allow') });
    const res = await postLink(body);
    expect(res.status).toBe(400);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it.each([
    ['null', 'null'],
    ['a string', '"allow"'],
    ['a number', '7'],
    ['an array', '["allow"]'],
    ['no intent', '{"id":"x","proof":"y"}'],
    ['an intent that is an array', '{"intent":["allow"],"id":"x","proof":"y"}'],
    ['an intent that is an object', '{"intent":{"0":"allow"},"id":"x","proof":"y"}'],
  ])('answers 400 for a JSON body that is %s', async (_name, body) => {
    const res = await postLink(body);
    expect(res.status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it('answers 400 for the old { token, intent } body: the token itself is never accepted', async () => {
    addAction();
    const link = await issue();
    for (const intent of ['preview', 'allow', 'deny']) {
      const res = await postLink(JSON.stringify({ token: link.token, intent }));
      expect(res.status).toBe(400);
    }
    // Nor with the token in either new field.
    const id = link.token.split('.')[1];
    for (const body of [{ id: link.token, proof: link.token, intent: 'allow' }, { id, proof: link.token, intent: 'allow' }, { id, token: link.token, intent: 'allow' }]) {
      const res = await postLink(JSON.stringify(body));
      expect([400, 404]).toContain(res.status);
    }
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect(h.approvals).toEqual([]);
  });

  it.each([
    ['an id that is a number', { id: 7 }],
    ['an id that is an array', { id: ['x'] }],
    ['a proof that is an object', { proof: { length: 43 } }],
    ['a missing proof', { proof: undefined }],
    ['a null id', { id: null }],
  ])('answers 400 for %s', async (_name, over) => {
    addAction();
    const link = await issue();
    const body = JSON.stringify({ id: link.token.split('.')[1], intent: 'allow', proof: linkIntentProof(link.token, 'allow'), ...over });
    const res = await postLink(body);
    expect(res.status).toBe(400);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('a proof for preview does not work for allow or deny (404), and the link stays usable', async () => {
    addAction();
    const link = await issue();
    const id = link.token.split('.')[1];
    const preview = linkIntentProof(link.token, 'preview');
    for (const intent of ['allow', 'deny']) {
      const res = await postLink(JSON.stringify({ id, intent, proof: preview }));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ outcome: { status: 'invalid_target' } });
    }
    const crossed = await postLink(JSON.stringify({ id, intent: 'allow', proof: linkIntentProof(link.token, 'deny') }));
    expect(crossed.status).toBe(404);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect((await postLink(linkBody(link.token, 'allow'))).status).toBe(200);
  });

  it('answers 404 for a forged proof, an unknown id, a wrong mac and another secret\'s row', async () => {
    addAction();
    const link = await issue();
    const id = link.token.split('.')[1] as string;
    const unknown = mintLinkToken();
    if (!unknown) throw new Error('minting is disabled');
    process.env.NEXTAUTH_SECRET = 'another-instance-secret-0000000000';
    const foreign = await issue({ recipient: ANN });
    const foreignBodies = (['preview', 'allow'] as const).map((intent) => linkBody(foreign.token, intent));
    process.env.NEXTAUTH_SECRET = SECRET;

    const bodies = [
      JSON.stringify({ id, intent: 'allow', proof: 'A'.repeat(43) }),
      JSON.stringify({ id, intent: 'allow', proof: linkIntentProof(`dcl1.${id}.${'A'.repeat(22)}`, 'allow') }),
      JSON.stringify({ id, intent: 'preview', proof: linkIntentProof(`dcl1.${id}.${'A'.repeat(22)}`, 'preview') }),
      linkBody(unknown.token, 'allow'),
      linkBody(unknown.token, 'preview'),
      ...foreignBodies,
    ];
    for (const body of bodies) expect((await postLink(body)).status).toBe(404);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('answers 404 for a genuine token of a channel whose links are not redeemable', async () => {
    addAction();
    for (const channel of ['teams', 'pagerduty', 'slack', 'push']) {
      const link = await issue({ channel, recipient: ANN });
      expect((await postLink(linkBody(link.token, 'preview'))).status).toBe(404);
      expect((await postLink(linkBody(link.token, 'allow'))).status).toBe(404);
      expect(stored(link.rowId).consumed_at).toBeNull();
    }
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('answers 404 once the channel is off or the recipient is no longer an approver', async () => {
    addAction();
    const link = await issue();
    configure(ORG, { DASHCLAW_APPROVALS_EMAIL: 'false' });
    expect((await postLink(linkBody(link.token, 'allow'))).status).toBe(404);
    configure(ORG, { DASHCLAW_APPROVALS_EMAIL: 'true', APPROVAL_EMAIL_TO: 'someone-else@example.com' });
    expect((await postLink(linkBody(link.token, 'allow'))).status).toBe(404);
    expect((await postLink(linkBody(link.token, 'preview'))).status).toBe(404);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
  });

  it('answers 410 for an expired approval and for an expired link', async () => {
    addAction({ approval_expires_at: new Date(Date.now() - 1000).toISOString() });
    const overdue = await issue();
    const res = await postLink(linkBody(overdue.token, 'allow'));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ outcome: { status: 'expired' } });

    addAction({ action_id: 'act_waiting', approval_expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    const stale = await issue({ actionId: 'act_waiting', ttlMs: -1000 });
    expect((await postLink(linkBody(stale.token, 'allow'))).status).toBe(410);
    expect(statusOf(ORG, 'act_waiting')).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('preview answers 200 for resolved and expired states, 404 only for invalid', async () => {
    addAction({ status: 'failed' });
    const link = await issue();
    const resolved = await postLink(linkBody(link.token, 'preview'));
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({ state: 'resolved', current: 'failed' });

    addAction({ action_id: 'act_old', status: 'expired' });
    const old = await issue({ actionId: 'act_old' });
    const expired = await postLink(linkBody(old.token, 'preview'));
    expect(expired.status).toBe(200);
    expect(await expired.json()).toMatchObject({ state: 'expired' });

    const invalid = await postLink(JSON.stringify({ id: 'A'.repeat(22), intent: 'preview', proof: 'B'.repeat(43) }));
    expect(invalid.status).toBe(404);
    expect(await invalid.json()).toEqual({ state: 'invalid' });
  });

  it('answers 500 and gives the link back when the resolve fails', async () => {
    addAction();
    const link = await issue();
    h.fail.recordApproval = 1;
    const res = await postLink(linkBody(link.token, 'allow'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ outcome: { status: 'error' } });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(stored(link.rowId).consumed_at).toBeNull();
    expect((await postLink(linkBody(link.token, 'allow'))).status).toBe(200);
  });

  it('answers a plain 500 when the store throws, and resolves nothing', async () => {
    addAction();
    const link = await issue();
    h.fail.getChannelToken = 1;
    const res = await postLink(linkBody(link.token, 'allow'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
  });

  it('the org on the URL means nothing: the stored row decides whose approval this is', async () => {
    addAction();
    addAction({ org_id: OTHER_ORG });
    const link = await issue();
    const res = await postLink(linkBody(link.token, 'allow'), `?org=${OTHER_ORG}`);
    expect(res.status).toBe(200);
    expect(statusOf(ORG, ACTION)).toBe('running');
    expect(statusOf(OTHER_ORG, ACTION)).toBe('pending_approval');
    expect((await postLink(linkBody(link.token, 'preview'), '?org=not-an-org')).status).toBe(200);
  });

  it('never asks a channel adapter to verify and never touches the callback replay log', async () => {
    addAction();
    const link = await issue();
    await postLink(linkBody(link.token, 'preview'));
    await postLink(linkBody(link.token, 'allow'));
    expect(h.calls.some((c) => c.startsWith('verify:'))).toBe(false);
    expect(h.calls).not.toContain(NONCE);
  });

  it('ignores a note that is not a string', async () => {
    addAction();
    const link = await issue();
    const res = await postLink(linkBody(link.token, 'deny', { reasoning: { toString: 'x' } }));
    expect(res.status).toBe(200);
    expect(statusOf(ORG, ACTION)).toBe('failed');
  });

  it('two racing answers on one link: exactly one lands', async () => {
    addAction();
    const link = await issue();
    const results = await Promise.all([
      postLink(linkBody(link.token, 'allow')),
      postLink(linkBody(link.token, 'deny')),
      postLink(linkBody(link.token, 'allow')),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(h.approvals).toHaveLength(1);
  });
});

/** A request a strict channel may answer: a bound, read only shell command an API key asked for. */
function addEligible(over: Record<string, unknown> = {}) {
  const act = { kind: 'shell', command: 'pwd' };
  const row = addAction();
  Object.assign(row, {
    agent_id: 'codex',
    action_type: 'review',
    declared_goal: 'Bash: pwd',
    risk_score: 20,
    systems_touched: '["shell"]',
    side_effects: '[]',
    artifacts_created: '[]',
    act_content_hash: computeActContentHash(act),
    guard_decision_id: 'gd_1',
    ...over,
  });
  h.guards.set(`${ORG}|gd_1`, { id: 'gd_1', decision: 'require_approval', agent_id: 'codex', context: { act } });
}

const strict = (values: Record<string, string> = {}) => {
  h.settings.set(ORG, { APPROVAL_EMAIL_TO: ANN, SMS_APPROVER_NUMBERS: PHONE, ...values });
};
/** An admin linked this channel identity to the DashClaw admin usr_ann. */
const link = (actor: string) => {
  h.members.set(ORG, [{ id: 'usr_ann', name: 'Ann', email: ANN, role: 'admin' }]);
  return { APPROVAL_APPROVER_LINKS: JSON.stringify({ [actor]: 'usr_ann' }) };
};

describe.each(CALLBACK_CHANNELS)('POST /api/approval-channels/%s: strict, the default', (channel) => {
  it('an authentic answer to a risky request records nothing and says so', async () => {
    const s = await scenario(channel);
    addAction();
    strict(link(s.actor));
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    const res = await post(channel, s.body);
    expect(await res.json()).toEqual({ outcome: 'review_required' });
    expect(responded).toEqual([{ status: 'review_required' }]);
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
    expect(h.calls).not.toContain('recordApproval');
    expect(h.afterQueue).toHaveLength(0);
  });

  it('a linked admin answers an eligible request, recorded as that admin and audited with the channel identity', async () => {
    const s = await scenario(channel);
    addEligible();
    strict(link(s.actor));
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'resolved' });
    expect(h.approvals).toEqual([{ orgId: ORG, actionId: ACTION, decision: 'allow', userId: 'usr_ann', newStatus: 'running' }]);
    await flushAfter();
    expect(h.logActivity).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'usr_ann', details: expect.objectContaining({ channel, channel_actor: s.actor.slice(s.actor.indexOf(':') + 1) }),
    }), sql);
  });

  it('the same eligible request is not answered by someone who is linked to nobody', async () => {
    const s = await scenario(channel);
    addEligible();
    strict();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'review_required' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('switching "answer any request" off again stops a message that is already out', async () => {
    const s = await scenario(channel);
    addAction();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    configure(ORG, { [answerAnyKey(channel)]: 'false' });
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'review_required' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('a refusal gives a typed code back for somebody who may answer, and keeps a button spent', async () => {
    const s = await scenario(channel);
    addEligible();
    strict();
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'review_required' });
    const typed = 'replyCode' in s.target;
    expect(h.calls.filter((c) => c === 'releaseChannelToken')).toHaveLength(typed ? 1 : 0);
  });

  it.each(['getActionRecord', 'getGuardDecisionById', 'getTeamOrgAndMembers'])('resolves nothing when %s fails', async (name) => {
    const s = await scenario(channel);
    addEligible();
    strict(link(s.actor));
    h.fail[name] = 1;
    onVerify(channel, async () => decisionFor({ target: s.target, actor: s.actor }));
    expect(await (await post(channel, s.body)).json()).toEqual({ outcome: 'error' });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });
});

describe('POST /api/approval-channels/link: strict, the default', () => {
  const body = (token: string, intent: 'preview' | 'allow' | 'deny') => JSON.stringify({
    id: token.split('.')[1], intent, proof: linkIntentProof(token, intent),
  });

  it.each(['allow', 'deny'] as const)('answers 403 for %s on a request that needs the full review', async (intent) => {
    addAction();
    strict(link(`email:${ANN}`));
    const minted = await issue();
    const res = await post('link', body(minted.token, intent), '');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ outcome: { status: 'review_required' } });
    expect(statusOf(ORG, ACTION)).toBe('pending_approval');
    expect(h.approvals).toEqual([]);
  });

  it('a preview answers 200, says it needs review and carries nothing the agent wrote', async () => {
    addAction();
    strict(link(`email:${ANN}`));
    const minted = await issue();
    const res = await post('link', body(minted.token, 'preview'), '');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ state: 'review', action: { declared_goal: '', agent_id: 'See DashClaw' } });
    expect(text).not.toContain('billing');
    expect(text).not.toContain('deploy-bot');
  });

  it('a linked admin answers an eligible request once: 200, then 409', async () => {
    addEligible();
    strict(link(`email:${ANN}`));
    const minted = await issue();
    expect((await post('link', body(minted.token, 'allow'), '')).status).toBe(200);
    expect(h.approvals).toEqual([{ orgId: ORG, actionId: ACTION, decision: 'allow', userId: 'usr_ann', newStatus: 'running' }]);
    expect((await post('link', body(minted.token, 'allow'), '')).status).toBe(409);
  });
});
