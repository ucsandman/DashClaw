// A saved setting that no longer decrypts (ENCRYPTION_KEY differs from the one
// it was saved with) must never be used as if its ciphertext were the
// credential, and must be reported by name. Real encryption, no mock.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const ORG = 'org_1';
const KEY_NOW = 'k'.repeat(32);
const KEY_BEFORE = 'b'.repeat(32);

const { rows, undiciFetch, handler } = vi.hoisted(() => ({
  rows: { current: [] as Array<Record<string, unknown>> },
  undiciFetch: vi.fn(),
  handler: vi.fn(),
}));

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: undiciFetch,
}));
vi.mock('@/lib/webhooks', () => ({
  safeUrlWithIps: vi.fn(async (url: string) => {
    new URL(url);
    return ['203.0.113.10'];
  }),
  buildPinnedDispatcher: vi.fn(() => ({})),
}));
vi.mock('@/lib/db', () => ({ getSql: () => async () => [] }));
vi.mock('@/lib/repositories/settings.repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/repositories/settings.repository')>()),
  ensureSettingsTable: vi.fn(async () => undefined),
  getSettings: vi.fn(async (_sql: unknown, _org: string, f: { key?: string } = {}) =>
    rows.current.filter((r) => !f.key || r.key === f.key)),
}));

import { encrypt } from '@/lib/encryption';
import { readSettingValue } from '@/lib/setting-value';
import { checkAllIntegrations, __resetIntegrationHealthCache } from '@/lib/integration-health';
import { deliverNativeNotifications } from '@/lib/notification-adapters';
import { fireActionAlert } from '@/lib/actionAlerts';
import { executeCompletion } from '@/lib/providers';
import { GET } from '@/api/settings/route';

const sql = (async () => []) as never;
const signals = [{ severity: 'red', label: 'Blocked', detail: 'x' }];

function saved(key: string, value: string, withKey = KEY_NOW) {
  process.env.ENCRYPTION_KEY = withKey;
  const row = { key, value: encrypt(value, `${ORG}:${key}`), encrypted: true, category: 'integration' };
  process.env.ENCRYPTION_KEY = KEY_NOW;
  return row;
}
const unreadable = (key: string) => saved(key, 'the-real-secret', KEY_BEFORE);

let errors: ReturnType<typeof vi.spyOn>;
let globalFetch: ReturnType<typeof vi.fn>;
let savedKey: string | undefined;
const logged = () => errors.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');

beforeEach(() => {
  savedKey = process.env.ENCRYPTION_KEY;
  process.env.ENCRYPTION_KEY = KEY_NOW;
  rows.current = [];
  __resetIntegrationHealthCache();
  undiciFetch.mockReset().mockResolvedValue({ ok: true, status: 204, json: async () => ({ ok: true }) });
  handler.mockReset();
  globalFetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, user: 'bot' }) }));
  vi.stubGlobal('fetch', globalFetch);
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = savedKey;
  vi.unstubAllGlobals();
  errors.mockRestore();
});

describe('readSettingValue', () => {
  it('returns the plain value of a readable row', () => {
    expect(readSettingValue(ORG, saved('SLACK_BOT_TOKEN', 'xoxb-1'))).toEqual({ value: 'xoxb-1', unreadable: false });
    expect(readSettingValue(ORG, { key: 'GITHUB_REPO', value: 'a/b' })).toEqual({ value: 'a/b', unreadable: false });
  });

  it('returns no value and names the setting when it cannot be decrypted', () => {
    const row = unreadable('DISCORD_WEBHOOK_URL');
    expect(readSettingValue(ORG, row)).toEqual({ value: null, unreadable: true });
    expect(logged()).toContain('DISCORD_WEBHOOK_URL');
    expect(logged()).not.toContain(row.value);
  });

  it('treats a saved blank as blank, not as unreadable', () => {
    expect(readSettingValue(ORG, saved('SLACK_BOT_TOKEN', ''))).toEqual({ value: '', unreadable: false });
  });

  it('reports a damaged value as unreadable', () => {
    const row = { key: 'SLACK_BOT_TOKEN', value: 'v2:broken', encrypted: true };
    expect(readSettingValue(ORG, row)).toEqual({ value: null, unreadable: true });
    expect(logged()).toContain('SLACK_BOT_TOKEN');
  });
});

describe('integration health', () => {
  it('reports the unreadable setting and contacts nobody', async () => {
    rows.current = [unreadable('SLACK_BOT_TOKEN'), unreadable('DISCORD_WEBHOOK_URL')];
    const health = await checkAllIntegrations(ORG, sql);
    expect(health.slack!.status).toBe('error');
    expect(health.slack!.message).toContain('SLACK_BOT_TOKEN');
    expect(health.discord!.message).toContain('DISCORD_WEBHOOK_URL');
    expect(health.github!.status).toBe('not_configured');
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('treats a saved blank as not configured', async () => {
    rows.current = [saved('SLACK_BOT_TOKEN', '')];
    expect((await checkAllIntegrations(ORG, sql)).slack!.status).toBe('not_configured');
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('still probes with a readable credential', async () => {
    rows.current = [saved('SLACK_BOT_TOKEN', 'xoxb-1')];
    expect((await checkAllIntegrations(ORG, sql)).slack!.status).toBe('healthy');
    expect(globalFetch.mock.calls[0]![1].headers.Authorization).toBe('Bearer xoxb-1');
  });
});

describe('native notifications', () => {
  it('sends nothing with an unreadable credential and says why', async () => {
    const results = await deliverNativeNotifications(ORG, signals, [unreadable('LINEAR_API_KEY')] as never);
    expect(results).toEqual([
      { provider: 'linear', success: false, message: expect.stringContaining('LINEAR_API_KEY') },
    ]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(undiciFetch).not.toHaveBeenCalled();
  });

  it('stays silent when the channel is switched off', async () => {
    const off = { key: 'DASHCLAW_ALERTS_DISCORD', value: 'false' };
    expect(await deliverNativeNotifications(ORG, signals, [unreadable('DISCORD_WEBHOOK_URL'), off] as never)).toEqual([]);
  });

  it('still delivers through another readable credential of the same channel', async () => {
    const settings = [unreadable('SLACK_BOT_TOKEN'), saved('SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/x')];
    const results = await deliverNativeNotifications(ORG, signals, settings as never);
    expect(results).toHaveLength(1);
    expect(results[0]!.success).toBe(true);
    expect(undiciFetch.mock.calls[0]![0]).toBe('https://hooks.slack.com/services/x');
  });
});

describe('action alerts', () => {
  it('names the unreadable webhook in the log and posts nothing', async () => {
    rows.current = [unreadable('DISCORD_WEBHOOK_URL')];
    await fireActionAlert('blocked', { agent_id: 'a', risk_score: 90 } as never, sql, ORG);
    expect(logged()).toContain('DISCORD_WEBHOOK_URL');
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe('AI provider calls', () => {
  it('does not send ciphertext as the API key', async () => {
    rows.current = [unreadable('OPENAI_API_KEY')];
    const strategy = { primary: { provider: 'openai', model: 'gpt-test' }, fallback: [] };
    await expect(executeCompletion(sql, ORG, strategy as never, [{ role: 'user', content: 'hi' }] as never))
      .rejects.toThrow(/OPENAI_API_KEY/);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe('GET /api/settings', () => {
  const get = async (headers: Record<string, string>) => {
    const res = await GET(new Request('http://localhost/api/settings', { headers: { 'x-org-id': ORG, ...headers } }));
    const { settings } = await res.json();
    return Object.fromEntries(settings.map((s: { key: string }) => [s.key, s]));
  };

  beforeEach(() => {
    rows.current = [unreadable('DISCORD_WEBHOOK_URL'), saved('SLACK_BOT_TOKEN', 'xoxb-secret-value'), saved('LINEAR_API_KEY', '')];
  });

  it.each([
    ['browser session', { 'x-org-role': 'admin' }],
    ['admin API key', { 'x-org-role': 'admin', 'x-api-key': 'k' }],
  ])('flags the unreadable row and leaks no ciphertext (%s)', async (_who, headers) => {
    const s = await get(headers);
    expect(s.DISCORD_WEBHOOK_URL).toMatchObject({ value: null, hasValue: true, unreadable: true });
    expect(s.SLACK_BOT_TOKEN).toMatchObject({ hasValue: true, unreadable: false });
    expect(s.LINEAR_API_KEY).toMatchObject({ value: '', hasValue: false, unreadable: false });
  });

  it('keeps masking readable secrets for a browser session', async () => {
    const s = await get({ 'x-org-role': 'admin' });
    expect(s.SLACK_BOT_TOKEN.value).toContain('••••••••');
    expect(JSON.stringify(s)).not.toContain('xoxb-secret-value');
  });
});
