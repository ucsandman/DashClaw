import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], fail: false }));
vi.mock('../../app/lib/repositories/settings.repository', () => ({
  getSettings: vi.fn(async () => {
    if (h.fail) throw new Error('db down');
    return h.rows;
  }),
}));

import { CHANNEL_CONFIG_KEYS, channelEnabled, loadChannelConfig, resolveCallbackOrgId } from '../../app/lib/approval-channels/config';
import { ANSWER_ANY_KEYS, CHANNEL_POLICY_KEYS } from '../../app/lib/approval-channels/policy-settings';
import { encrypt } from '../../app/lib/encryption';
import type { SqlTag } from '../../app/lib/types/db';

const sql = {} as SqlTag;

beforeEach(() => {
  h.rows = [];
  h.fail = false;
  for (const key of [...CHANNEL_CONFIG_KEYS, ...CHANNEL_POLICY_KEYS]) vi.stubEnv(key, '');
  vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', '');
  vi.stubEnv('DASHCLAW_APPROVAL_CHANNEL_ORG_ID', '');
  vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('loadChannelConfig', () => {
  it('saved settings win over the environment', async () => {
    vi.stubEnv('SLACK_BOT_TOKEN', 'from-env');
    vi.stubEnv('DASHCLAW_APPROVALS_SLACK', 'true');
    h.rows = [{ key: 'SLACK_BOT_TOKEN', value: 'from-settings' }, { key: 'DASHCLAW_APPROVALS_SLACK', value: 'false' }];
    const config = await loadChannelConfig(sql, 'org_default');
    expect(config.SLACK_BOT_TOKEN).toBe('from-settings');
    expect(channelEnabled(config, 'slack')).toBe(false);
  });

  it('never gives a second org the environment credentials', async () => {
    vi.stubEnv('SLACK_BOT_TOKEN', 'from-env');
    expect(await loadChannelConfig(sql, 'org_other')).toEqual({});
  });

  it('ignores settings that are not channel settings', async () => {
    h.rows = [{ key: 'STRIPE_SECRET_KEY', value: 'x' }];
    expect(await loadChannelConfig(sql, 'org_default')).toEqual({});
  });

  it('reads an encrypted value only for the org and key it was stored under', async () => {
    const value = encrypt('real-secret', 'org_default:SLACK_SIGNING_SECRET');
    h.rows = [{ key: 'SLACK_SIGNING_SECRET', value, encrypted: true }];
    expect((await loadChannelConfig(sql, 'org_default')).SLACK_SIGNING_SECRET).toBe('real-secret');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await loadChannelConfig(sql, 'org_other')).SLACK_SIGNING_SECRET).toBeUndefined();
  });

  it('keeps the Slack workspace check on when the stored id cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('SLACK_TEAM_ID', 'T_HOME');
    h.rows = [{ key: 'SLACK_TEAM_ID', value: encrypt('T_OTHER', 'org_other:SLACK_TEAM_ID'), encrypted: true }];
    const teamId = (await loadChannelConfig(sql, 'org_default')).SLACK_TEAM_ID;
    expect(teamId).toBeTruthy();
    expect(teamId).not.toMatch(/^T/);
  });

  it('does not fall back to the environment for a stored secret it cannot read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('SLACK_SIGNING_SECRET', 'the-one-that-was-rotated-away');
    h.rows = [{ key: 'SLACK_SIGNING_SECRET', value: encrypt('real-secret', 'org_other:SLACK_SIGNING_SECRET'), encrypted: true }];
    expect((await loadChannelConfig(sql, 'org_default')).SLACK_SIGNING_SECRET).toBeUndefined();
  });

  it('refuses to judge a callback when settings cannot be read, but keeps sending', async () => {
    vi.stubEnv('SLACK_BOT_TOKEN', 'from-env');
    h.fail = true;
    await expect(loadChannelConfig(sql, 'org_default', { failClosed: true })).rejects.toThrow('db down');
    expect((await loadChannelConfig(sql, 'org_default')).SLACK_BOT_TOKEN).toBe('from-env');
  });

  it('never takes who may answer what from the environment, for any org', async () => {
    for (const key of CHANNEL_POLICY_KEYS) vi.stubEnv(key, 'true');
    vi.stubEnv('SLACK_BOT_TOKEN', 'from-env');
    expect(await loadChannelConfig(sql, 'org_default')).toEqual({ SLACK_BOT_TOKEN: 'from-env' });
    expect(await loadChannelConfig(sql, 'org_other')).toEqual({});
    // Nor when the settings cannot be read and sending falls back to env.
    h.fail = true;
    expect(await loadChannelConfig(sql, 'org_default')).toEqual({ SLACK_BOT_TOKEN: 'from-env' });
  });

  it('reads who may answer what from the settings, and an env value of the same name changes nothing', async () => {
    for (const key of CHANNEL_POLICY_KEYS) vi.stubEnv(key, 'from-env');
    h.rows = CHANNEL_POLICY_KEYS.map((key) => ({ key, value: `stored ${key}` }));
    const config = await loadChannelConfig(sql, 'org_default');
    for (const key of CHANNEL_POLICY_KEYS) expect(config[key]).toBe(`stored ${key}`);
  });

  it('keeps the policy names out of the list that is copied from the environment', () => {
    expect(ANSWER_ANY_KEYS).toHaveLength(8);
    for (const key of CHANNEL_POLICY_KEYS) expect(CHANNEL_CONFIG_KEYS as readonly string[]).not.toContain(key);
  });

  describe('against the local emulator', () => {
    beforeEach(() => vi.stubEnv('DASHCLAW_CHANNEL_EMULATOR_URL', 'http://127.0.0.1:4010'));

    it('never loads a stored credential or approver', async () => {
      h.rows = CHANNEL_CONFIG_KEYS
        .filter((key) => !key.startsWith('DASHCLAW_APPROVALS_') && key !== 'TEAMS_CONVERSATION_REF')
        .map((key) => ({ key, value: 'stored' }));
      expect(await loadChannelConfig(sql, 'org_default')).toEqual({});
    });

    it('still honours the on and off switches', async () => {
      vi.stubEnv('DASHCLAW_APPROVALS_SLACK', 'true');
      h.rows = [{ key: 'DASHCLAW_APPROVALS_SLACK', value: 'false' }];
      expect(channelEnabled(await loadChannelConfig(sql, 'org_default'), 'slack')).toBe(false);
    });

    it('still reads who may answer what from the settings, and never from env', async () => {
      for (const key of CHANNEL_POLICY_KEYS) vi.stubEnv(key, 'from-env');
      h.rows = CHANNEL_POLICY_KEYS.map((key) => ({ key, value: 'stored' }));
      expect(await loadChannelConfig(sql, 'org_default')).toEqual(Object.fromEntries(CHANNEL_POLICY_KEYS.map((key) => [key, 'stored'])));
      h.rows = [];
      expect(await loadChannelConfig(sql, 'org_default')).toEqual({});
    });
  });
});

describe('resolveCallbackOrgId', () => {
  it('defaults, accepts a well formed org and refuses anything else', () => {
    expect(resolveCallbackOrgId(new URLSearchParams(''))).toBe('org_default');
    expect(resolveCallbackOrgId(new URLSearchParams('org=org_acme'))).toBe('org_acme');
    for (const bad of ['acme', 'org_', 'org_a/b', "org_a'--", `org_${'a'.repeat(65)}`]) {
      expect(resolveCallbackOrgId(new URLSearchParams({ org: bad }))).toBeNull();
    }
  });
});
