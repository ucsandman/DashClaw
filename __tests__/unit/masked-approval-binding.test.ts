/**
 * An approval covers the exact command a person reviewed. Clients mask secrets
 * before a command leaves the machine, so two different commands can look the
 * same to the server. These tests send commands through the real clients and
 * match them with the server's real approval lookup and reviewer preview.
 */
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeActContentHash } from '@/lib/act-content-hash.js';
import { evaluateGuard, __resetGuardCaches } from '@/lib/guard.js';
import { buildApprovalPreview } from '@/lib/plain-language/approval-preview';
import { scanSensitiveData } from '@/lib/security.js';
import { validateGuardInput } from '@/lib/validate.js';
import { DashClaw, scrubAct } from '../../sdk/dashclaw.js';
import openclawPlugin from '../../packages/openclaw-plugin/src/index';
import vectors from '../fixtures/act-masking-vectors.json';

vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

type Act = Record<string, unknown> & { command: string; fingerprint?: string };
type Sent = { path: string; method: string; body: Record<string, unknown> & { act: Act } };

const APPROVED = 'deploy --token=abc';
const REBOOT = 'deploy --token=abc;reboot';
const OTHER_VALUE = 'deploy --token=xyz';
const GOAL = 'Deploy the site';

function captureFetch(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname;
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method !== 'GET') sent.push({ path, method, body });
    const reply = body.claim_execution
      ? { claimed: true, action_id: 'act_1', attempt_id: body.attempt_id }
      : { decision: 'allow', recorded: true, action_id: 'act_1', action: { action_id: 'act_1', status: 'running' },
          execution_claim_required: true, claim_protocol: 1 };
    return { ok: true, status: 200, headers: new Headers(), json: async () => reply, text: async () => JSON.stringify(reply) };
  }));
  return sent;
}

const node = () => new DashClaw({ baseUrl: 'https://dashclaw.test', apiKey: 'test-key', agentId: 'a1' });
const shell = (command: string) => ({ kind: 'shell', command });

async function throughOpenClaw(command: string): Promise<Sent[]> {
  const sent = captureFetch();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  (openclawPlugin as unknown as { register(api: unknown): void }).register({
    pluginConfig: { dashclawUrl: 'https://dashclaw.test', dashclawApiKey: 'test-key', agentId: 'a1', autoPairing: false },
    on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, handler),
  });
  await handlers.get('before_tool_call')!(
    { toolName: 'bash', params: { command }, runId: `run_${command}`, toolCallId: `call_${command}` }, {});
  return sent.filter((request) => request.body.act);
}

/** Every request in which a client can put an act on the wire. */
const CLIENTS: Array<[string, (command: string) => Promise<Sent[]>]> = [
  ['Node SDK guard()', async (command) => {
    const sent = captureFetch();
    await node().guard({ action_type: 'deploy', declared_goal: GOAL, act: shell(command) }, { record: true });
    return sent;
  }],
  ['Node SDK createAction()', async (command) => {
    const sent = captureFetch();
    await node().createAction({ action_type: 'deploy', declared_goal: GOAL, act: shell(command) });
    return sent;
  }],
  ['Node SDK runGoverned()', async (command) => {
    const sent = captureFetch();
    await node().runGoverned(shell(command), { action_type: 'deploy', declared_goal: GOAL }, async () => 'ran');
    return sent.filter((request) => request.body.act);
  }],
  ['OpenClaw plugin', throughOpenClaw],
];

/** The act a client puts on the wire. All requests for one command must agree. */
async function actSent(send: (command: string) => Promise<Sent[]>, command: string): Promise<Act> {
  const acts = (await send(command)).map((request) => request.body.act);
  expect(acts.length).toBeGreaterThan(0);
  for (const act of acts) expect(act).toEqual(acts[0]);
  return acts[0]!;
}

let orgs = 0;
/** Ask the guard about `retry` while an approval for `approved` is on file. */
async function decide(approved: Act, retry: Act) {
  __resetGuardCaches();
  const hash = computeActContentHash(approved);
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('FROM guard_policies')) {
      return Promise.resolve([{ id: 'gp_1', name: 'Review deploys', policy_type: 'require_approval',
        rules: JSON.stringify({ action_types: ['deploy'] }), agent_ids: null }]);
    }
    if (text.includes('FROM action_records AS approval') && values.includes(hash)) {
      return Promise.resolve([{ action_id: 'act_approved', approved_by: 'user_admin', act_content_hash: hash }]);
    }
    return Promise.resolve([]);
  }) as unknown as Parameters<typeof evaluateGuard>[2];
  (sql as unknown as { query: () => Promise<unknown[]> }).query = async () => [];
  return evaluateGuard(`org_masked_${++orgs}`, {
    agent_id: 'a1', action_type: 'deploy', declared_goal: GOAL, risk_score: 40,
    client_capabilities: ['execution_claims'], act: retry,
  }, sql);
}

function reviewerSees(act: Act): string {
  const stored = JSON.parse(JSON.stringify({ act }), (_key, value) =>
    (typeof value === 'string' ? scanSensitiveData(value).redacted : value));
  return buildApprovalPreview({ action_id: 'act_1', status: 'pending_approval', action_type: 'deploy',
    declared_goal: GOAL, context: stored }).evidence.map((item) => item.text).join('\n');
}

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(CLIENTS)('an approval through %s', (_name, send) => {
  it('covers a retry of the same command', async () => {
    const result = await decide(await actSent(send, APPROVED), await actSent(send, APPROVED));
    expect(result.decision).toBe('allow');
    expect(result.matched_policies).toContain('builtin:operator_approval');
  });

  it('of "deploy --token=abc" does not cover "deploy --token=abc;reboot"', async () => {
    const result = await decide(await actSent(send, APPROVED), await actSent(send, REBOOT));
    expect(result.decision).toBe('require_approval');
  });

  it('does not cover a command that differs only inside the masked value', async () => {
    const [approved, retry] = [await actSent(send, APPROVED), await actSent(send, OTHER_VALUE)];
    expect(retry.command).toBe(approved.command);
    expect((await decide(approved, retry)).decision).toBe('require_approval');
  });

  it('shows the reviewer the reboot and hides the secret', async () => {
    const text = reviewerSees(await actSent(send, REBOOT));
    expect(text).toContain(';reboot');
    expect(text).not.toContain('abc');
    expect(text).not.toContain('fingerprint');
  });

  it('never sends the secret, in any field', async () => {
    for (const request of await send('deploy --token=Zx9Zx9Zx9')) {
      expect(JSON.stringify(request.body)).not.toContain('Zx9Zx9Zx9');
    }
  });

  it('gives the two commands different retry keys', async () => {
    const keys = async (command: string) => (await send(command))
      .map((request) => request.body.idempotency_key).filter(Boolean);
    const [first, second] = [await keys(APPROVED), await keys(OTHER_VALUE)];
    expect(first.some((key) => second.includes(key))).toBe(false);
  });

  it('sends an ordinary command as it is, without a fingerprint', async () => {
    expect(await actSent(send, 'deploy --verbose')).toEqual(shell('deploy --verbose'));
  });
});

describe('the server', () => {
  it('lets no approval cover a masked command from a client that sends no fingerprint', async () => {
    const act = { kind: 'shell', command: 'deploy --token=[REDACTED]' };
    const result = await decide(act, act);
    expect(result.decision).toBe('require_approval');
    expect(result.reasons.join(' ')).toMatch(/update the DashClaw hook, SDK or plugin/i);
  });

  it('accepts a well formed fingerprint and rejects anything else in its place', () => {
    const input = (fingerprint: unknown) => ({ action_type: 'deploy', act: { ...shell(APPROVED), fingerprint } });
    expect(validateGuardInput(input(vectors.fingerprint.value)).valid).toBe(true);
    expect(validateGuardInput(input('abc')).valid).toBe(false);
  });

  it.each([
    ['curl https://x.example.com/?token=abc;reboot', ';reboot'],
    ['deploy --token=abc;reboot', ';reboot'],
    ['token= reboot', 'reboot'],
    ['$token = Restart-Computer', 'Restart-Computer'],
    ['x=Bearer reboot', 'reboot'],
    ['deploy --token\nreboot', 'reboot'],
  ])('shows the reviewer what follows a secret in %s', (command, visible) => {
    const text = reviewerSees({ kind: 'shell', command });
    expect(text).toContain(visible);
    expect(text).not.toContain('abc');
  });

  it.each([
    'psql postgres://app:pw;reboot;x@db.example.com/main',
    `echo 'password='; reboot; echo 'done'`,
    'deploy --token="abc; $(reboot)"',
  ])('says so when a secret it hides may hold a command: %s', (command) => {
    expect(reviewerSees({ kind: 'shell', command })).toMatch(/reboot|hides a shell operator/);
  });
});

describe('client masks', () => {
  const cjs = createRequire(import.meta.url)('../../sdk/index.cjs') as { scrubAct: typeof scrubAct };
  const MASKS: Array<[string, (command: string) => string]> = [
    ['sdk/dashclaw.js', (command) => scrubAct(shell(command)).command],
    ['sdk/index.cjs', (command) => cjs.scrubAct(shell(command)).command],
  ];

  it.each(MASKS)('%s hides secrets and no command', (_name, mask) => {
    for (const { command, masked } of vectors.commands) expect(mask(command)).toBe(masked);
    for (const { text, masked } of vectors.secrets) expect(mask(text.replace('{V}', 'Zx9'.repeat(8)))).toBe(masked);
  });

  it('the OpenClaw plugin hides secrets and no command', async () => {
    for (const { command, masked } of vectors.commands) {
      expect((await actSent(throughOpenClaw, command)).command).toBe(masked);
    }
    for (const { text, masked } of vectors.secrets) {
      expect((await actSent(throughOpenClaw, text.replace('{V}', 'Zx9'.repeat(8)))).command).toBe(masked);
    }
  });

  it('the Node SDK and the OpenClaw plugin compute the shared fingerprint', async () => {
    for (const [, send] of CLIENTS) {
      expect((await actSent(send, vectors.fingerprint.act.command)).fingerprint).toBe(vectors.fingerprint.value);
    }
  });
});
