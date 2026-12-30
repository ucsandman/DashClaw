import { beforeEach, describe, expect, it, vi } from 'vitest';

// Where a person or a client reads what a preview saw: the two phone messages,
// the approval request a repeat may share, and the decision detail.
const { mockFindOpen, mockContexts, mockCreate, mockSurfaces, afterCalls } = vi.hoisted(() => ({
  mockFindOpen: vi.fn(),
  mockContexts: vi.fn(),
  mockCreate: vi.fn(),
  mockSurfaces: vi.fn(),
  afterCalls: [],
}));

vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal()), after: (cb) => { afterCalls.push(cb); } }));
vi.mock('@/lib/webhooks', () => ({ fireWebhooksForApproval: vi.fn() }));
vi.mock('@/lib/approval-flood', () => ({
  evaluateApprovalFlood: vi.fn(async () => ({ newlyTripped: [], fleetTripped: false, suppressed: new Set(), windowMin: 15 })),
  notifyNewFloods: vi.fn(), matchedPolicyIds: () => [],
}));
vi.mock('@/lib/repositories/actions.repository', () => ({
  createActionRecord: mockCreate, createBlockedActionRecord: vi.fn(), getActionIdByIdempotencyKey: vi.fn(async () => null),
  getGuardContextsByIds: mockContexts,
}));
vi.mock('@/lib/repositories/actions.repository.approvals', () => ({ findOpenApprovalRequest: mockFindOpen }));
vi.mock('@/lib/repositories/hosted-workspace.repository', () => ({ incrementTrialActionCount: vi.fn(async () => undefined) }));
vi.mock('@/lib/actionAlerts', () => ({ fireActionAlert: vi.fn(async () => undefined) }));
vi.mock('@/lib/events', () => ({ EVENTS: {}, publishOrgEvent: vi.fn(async () => undefined) }));

import { computeActContentHash } from '@/lib/act-content-hash';
import { durableIntentDigest } from '@/lib/guard/durable-approval';
import { buildRemoteApprovalPreview } from '@/lib/remoteApprovals';
import { buildTelegramMessage } from '@/lib/telegramApprovals';
import { buildEmbedPayload } from '@/lib/discordApprovals';

const effect = (findings, extra = {}) => ({ v: 1, status: 'observed', network: 'cut', exit_code: 0, timed_out: false, findings, ...extra });
const DELETES = effect([{ code: 'files_deleted_unrecoverable', count: 123, detail: { untracked: 123 } }, { code: 'db_tables_dropped', count: 3 }]);
const action = (extra = {}) => ({
  action_id: 'act_1', status: 'pending_approval', agent_id: 'claude-code', action_type: 'security',
  declared_goal: 'Bash: rm -rf ./dist', risk_score: 82, reversible: false, ...extra,
});

beforeEach(() => { vi.clearAllMocks(); afterCalls.length = 0; });

describe('Telegram and Discord', () => {
  const guard = (observed_effect, command = 'make clean') => ({
    decision: 'require_approval', matched_policies: '[]',
    context: { act: { kind: 'shell', command }, observed_effect },
  });
  const both = (observed_effect) => {
    const preview = buildRemoteApprovalPreview(action(), guard(observed_effect), true);
    return [buildTelegramMessage(action(), preview).text, JSON.stringify(buildEmbedPayload(action(), preview))];
  };

  it('say what the command did, in kinds and counts', () => {
    for (const message of both(DELETES)) {
      expect(message).toContain('Preview: Deletes 123 files that cannot be restored and drops 3 database tables');
    }
  });

  it('never carry a name the command chose', () => {
    const tricky = effect([{ code: 'secret_copied', count: 1, paths: ['[ok](https://evil.example)'], detail: { secret: '.env.production' } }]);
    for (const message of both(tricky)) {
      expect(message).toMatch(/Preview: Copies/);
      expect(message).not.toMatch(/evil|\.env/);
    }
  });

  it('are unchanged when no preview ran', () => {
    expect(both(effect([], { status: 'unavailable', reason: 'acts_elsewhere' }))).toEqual(both(undefined));
  });

  it('offer no button for a command a preview saw doing something', () => {
    const command = 'pwd';
    const act = { kind: 'shell', command };
    const row = action({
      action_type: 'review', declared_goal: 'Bash: pwd', risk_score: 5, reversible: true, act_content_hash: computeActContentHash(act),
      approval_expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    vi.stubEnv('NEXTAUTH_URL', 'https://dash.example');
    expect(buildRemoteApprovalPreview(row, guard(undefined, command), true).interactive).toBe(true);
    expect(buildRemoteApprovalPreview(row, guard(DELETES, command), true)).toMatchObject({ interactive: false, choices: [] });
    vi.unstubAllEnvs();
  });
});

describe('a durable approval that is resumed', () => {
  const digest = (observed_effect) => durableIntentDigest({ declared_goal: 'Bash: make clean', observed_effect });
  it('covers the same effect whatever the preview timings were, and no other effect', () => {
    expect(digest({ ...DELETES, run_ms: 5, overhead_ms: 60 })).toBe(digest({ ...DELETES, run_ms: 900 }));
    expect(digest(effect([{ code: 'files_deleted_unrecoverable', count: 4000 }]))).not.toBe(digest(DELETES));
    expect(digest(undefined)).not.toBe(digest(DELETES));
  });
});

describe('a repeat of an ask that is still open', () => {
  const verdict = { decision: 'require_approval', decision_id: 'gd_new', matched_policies: [], reason: 'r', risk_score: 70 };
  let recordRunningAction;

  beforeEach(async () => {
    vi.doMock('@/lib/approvalSurfaces', () => ({ fireApprovalSurfaces: mockSurfaces }));
    vi.resetModules();
    ({ recordRunningAction } = await import('@/lib/guard/route-record'));
    mockFindOpen.mockResolvedValue({ action_id: 'act_open', guard_decision_id: 'gd_open' });
    mockContexts.mockResolvedValue(new Map([['gd_open', { observed_effect: DELETES }]]));
    mockCreate.mockImplementation(async (_sql, row) => ({ action_id: row.action_id, status: 'pending_approval' }));
  });

  const repeat = (observed_effect) => recordRunningAction({}, 'org_1', {
    agent_id: 'a', action_type: 'other', declared_goal: 'Bash: make clean', act: { kind: 'shell', command: 'make clean' }, observed_effect,
  }, verdict, null, null, { reuseOpenRequest: true });

  it('shares the request when the preview saw the same thing', async () => {
    expect((await repeat({ ...DELETES, run_ms: 5 })).action_id).toBe('act_open');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each([['no preview', undefined], ['a preview that could not run', effect([], { status: 'unavailable', reason: 'acts_elsewhere' })]])(
    'shares the request with %s', async (_name, observed) => {
      expect((await repeat(observed)).action_id).toBe('act_open');
    });

  it('opens its own request, and prompts with it, when the command now does something else', async () => {
    const out = await repeat(effect([{ code: 'files_deleted_unrecoverable', count: 4000 }]));
    expect(out.action_id).not.toBe('act_open');
    expect(mockSurfaces).toHaveBeenCalledOnce();
  });

  it('opens its own request when the open one cannot be read', async () => {
    mockContexts.mockRejectedValue(new Error('db'));
    expect((await repeat(DELETES)).action_id).not.toBe('act_open');
  });
});
