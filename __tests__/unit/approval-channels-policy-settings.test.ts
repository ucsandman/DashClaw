/**
 * Where the channel policy is stored: the shapes a save accepts, and who may
 * make one. The real settings repository and the real settings route run over
 * a recording SQL tag.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  statements: [] as Array<{ text: string; values: unknown[] }>,
  audit: vi.fn(),
  config: {} as Record<string, string>,
  configFails: false,
}));

vi.mock('@/lib/db', () => ({
  getSql: () => async (strings: TemplateStringsArray, ...values: unknown[]) => {
    h.statements.push({ text: strings.join('?').replace(/\s+/g, ' ').trim(), values });
    return [];
  },
}));
vi.mock('@/lib/approval-channels/config', async (original) => ({
  ...await original<object>(),
  loadChannelConfig: async (_sql: unknown, _org: string, options?: { failClosed?: boolean }) => {
    if (h.configFails && options?.failClosed) throw new Error('settings unavailable');
    return h.config;
  },
}));
vi.mock('@/lib/audit', () => ({ logActivity: h.audit }));

import { DELETE, POST } from '@/api/settings/route';
import {
  ANSWER_ANY_KEYS, answerAnyKey, APPROVER_LINKS_KEY, CHANNEL_POLICY_KEYS, parseApproverLinks, widensChannelPolicy,
} from '@/lib/approval-channels/policy-settings';
import { getSql } from '@/lib/db';
import { REMOTE_APPROVAL_CHANNELS, REMOTE_APPROVAL_ROUTING_KEY } from '@/lib/remoteApprovalRouting';
import { upsertSetting } from '@/lib/repositories/settings.repository';

const LINKS = JSON.stringify({ 'slack:U123': 'usr_ann' });
const saved = () => h.statements.filter((s) => s.text.startsWith('INSERT INTO settings'));
const deleted = () => h.statements.filter((s) => s.text.startsWith('DELETE FROM settings'));

beforeEach(() => {
  h.statements = [];
  h.config = {};
  h.configFails = false;
  h.audit.mockClear();
  vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('names', () => {
  it('there is one switch per channel, and one name each for the links and the routes', () => {
    expect(ANSWER_ANY_KEYS).toEqual([
      'TELEGRAM', 'DISCORD', 'SLACK', 'TEAMS', 'EMAIL', 'SMS', 'PAGERDUTY', 'PUSH',
    ].map((name) => `DASHCLAW_APPROVALS_ANY_${name}`));
    expect(REMOTE_APPROVAL_CHANNELS.map(answerAnyKey)).toEqual(ANSWER_ANY_KEYS);
    expect(CHANNEL_POLICY_KEYS).toEqual([...ANSWER_ANY_KEYS, 'APPROVAL_APPROVER_LINKS', 'REMOTE_APPROVAL_ROUTING']);
  });
});

describe('parseApproverLinks', () => {
  it('accepts one admin per channel identity, from text or an object, and folds the identity to lower case', () => {
    const links = { 'slack:U0ANN': 'usr_ann', 'teams:AB-12': 'usr_ann', 'email:Ann@Example.com': 'usr_ann', 'sms:+15551230199': 'usr_bo', 'pagerduty:PANN': 'usr_bo' };
    for (const value of [links, JSON.stringify(links)]) {
      expect({ ...parseApproverLinks(value) }).toEqual({
        'slack:u0ann': 'usr_ann', 'teams:ab-12': 'usr_ann', 'email:ann@example.com': 'usr_ann', 'sms:+15551230199': 'usr_bo', 'pagerduty:pann': 'usr_bo',
      });
    }
    expect({ ...parseApproverLinks('{}') }).toEqual({});
  });

  it('answers undefined, not a function, for a name every object has', () => {
    const links = parseApproverLinks('{}')!;
    for (const name of ['constructor', 'toString', '__proto__']) expect(links[name]).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['an empty string', ''],
    ['cut off JSON', '{"slack:U1":'],
    ['a list', '["slack:U1"]'],
    ['a number', '7'],
    ['a string', '"slack:U1"'],
    ['an identity with no channel', { U123: 'usr_ann' }],
    ['a channel with no identity', { 'slack:': 'usr_ann' }],
    ['a channel written in capitals', { 'SLACK:U1': 'usr_ann' }],
    ['an unknown channel', { 'carrier:1': 'usr_ann' }],
    ['a phone, which is its own person', { 'push:usr_ann': 'usr_ann' }],
    ['Telegram, which the server links', { 'telegram:42': 'usr_ann' }],
    ['Discord, which the server links', { 'discord:42': 'usr_ann' }],
    ['an identity with a space', { 'slack:U1 U2': 'usr_ann' }],
    ['an identity with a line break', { 'slack:U1\n': 'usr_ann' }],
    ['an identity with a quote', { 'slack:U"1': 'usr_ann' }],
    ['an identity that is too long', { [`slack:${'U'.repeat(255)}`]: 'usr_ann' }],
    ['an admin that is not text', { 'slack:U1': 7 }],
    ['an admin that is a list', { 'slack:U1': ['usr_ann'] }],
    ['an empty admin', { 'slack:U1': '' }],
    ['an admin with a space', { 'slack:U1': 'usr ann' }],
    ['an admin that is too long', { 'slack:U1': 'u'.repeat(129) }],
    ['one bad entry among good ones', { 'slack:U1': 'usr_ann', 'slack:U2': null }],
    ['more than 200 entries', Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`slack:U${i}`, 'usr_ann']))],
  ])('refuses %s as a whole', (_name, value) => {
    expect(parseApproverLinks(value)).toBeNull();
    if (value && typeof value === 'object') expect(parseApproverLinks(JSON.stringify(value))).toBeNull();
  });
});

describe('widensChannelPolicy', () => {
  it.each(ANSWER_ANY_KEYS)('%s: every value but "false" widens it', (key) => {
    for (const value of ['true', 'TRUE', '1', '', 'False', ' false', null, true, false, 0]) {
      expect(widensChannelPolicy(key, value), JSON.stringify(value)).toBe(true);
    }
    expect(widensChannelPolicy(key, 'false')).toBe(false);
    // Deleting it is turning it off.
    expect(widensChannelPolicy(key, undefined)).toBe(false);
  });

  it('every change to the links widens it, an empty one included', () => {
    for (const value of [LINKS, '{}', '', 'false', null, undefined]) expect(widensChannelPolicy(APPROVER_LINKS_KEY, value)).toBe(true);
  });

  it('other settings, and names that are not text, are none of its business', () => {
    for (const key of ['DASHCLAW_APPROVALS_SLACK', 'SLACK_BOT_TOKEN', '', null, undefined, [ANSWER_ANY_KEYS[0]], {}]) {
      expect(widensChannelPolicy(key, 'true')).toBe(false);
    }
  });
});

describe('saving in the repository', () => {
  const save = (over: Record<string, unknown>) => upsertSetting(getSql() as never, 'org_1', { category: 'integration', ...over } as never);

  it.each(ANSWER_ANY_KEYS)('%s takes exactly true or false', async (key) => {
    await save({ key, value: 'true' });
    await save({ key, value: 'false' });
    expect(saved()).toHaveLength(2);
    for (const value of ['TRUE', '1', ' true', 'yes', '', null, true]) {
      await expect(save({ key, value }), JSON.stringify(value)).rejects.toThrow('Invalid value: this switch is true or false, for the whole org');
    }
    expect(saved()).toHaveLength(2);
  });

  it.each([
    [ANSWER_ANY_KEYS[0]!, 'true'],
    [APPROVER_LINKS_KEY, LINKS],
    [REMOTE_APPROVAL_ROUTING_KEY, '[{"destination":"slack"}]'],
  ])('%s is one plain value for the whole org: no agent of its own, not encrypted, not in another category', async (key, value) => {
    await expect(save({ key, value, agent_id: 'agent_1' })).rejects.toThrow('Invalid');
    await expect(save({ key, value, encrypted: true })).rejects.toThrow('Invalid');
    await expect(save({ key, value, category: 'general' })).rejects.toThrow('Invalid');
    expect(saved()).toEqual([]);
    await save({ key, value });
    expect(saved()).toHaveLength(1);
  });

  it('an empty agent id means the org, never a row that no read finds', async () => {
    await save({ key: answerAnyKey('slack'), value: 'false', agent_id: '' });
    await save({ key: 'SLACK_APPROVAL_CHANNEL_ID', value: 'C1', agent_id: 'agent_1' });
    expect(saved().map((s) => s.values[1])).toEqual([null, 'agent_1']);
    for (const agentId of [[], [''], {}, 7]) {
      await expect(save({ key: 'APPROVAL_EMAIL_TO', value: 'a@b.test', agent_id: agentId })).rejects.toThrow('Invalid agent_id');
    }
    expect(saved()).toHaveLength(2);
  });

  it.each(['', '{', '[]', '{"slack:U1":7}', '{"push:usr_ann":"usr_ann"}'])('links that read as %j are refused', async (value) => {
    await expect(save({ key: APPROVER_LINKS_KEY, value })).rejects.toThrow('Invalid approver account links');
    expect(saved()).toEqual([]);
  });

  it.each(['', '{', '{}', '[{"destination":"everywhere"}]', '[{}]'])('routing rules that read as %j are refused', async (value) => {
    await expect(save({ key: REMOTE_APPROVAL_ROUTING_KEY, value })).rejects.toThrow('Invalid remote approval routing rules');
    expect(saved()).toEqual([]);
  });

  it.each(REMOTE_APPROVAL_CHANNELS)('a routing rule may name %s', async (destination) => {
    await save({ key: REMOTE_APPROVAL_ROUTING_KEY, value: JSON.stringify([{ destination }]) });
    expect(saved()).toHaveLength(1);
  });
});

describe('/api/settings', () => {
  const headers = (kind: string | null, role = 'admin') => ({
    'x-org-id': 'org_1', 'x-org-role': role, 'x-user-id': 'usr_ann', ...(kind === null ? {} : { 'x-auth-kind': kind }),
  });
  const post = (kind: string | null, key: string, value: unknown, over: { role?: string; body?: Record<string, unknown> } = {}) => POST(new Request('https://dash.test/api/settings', {
    method: 'POST', headers: headers(kind, over.role), body: JSON.stringify({ key, value, category: 'integration', ...over.body }),
  }));
  const remove = (kind: string | null, key: string, role?: string) => DELETE(new Request(`https://dash.test/api/settings?key=${key}`, {
    method: 'DELETE', headers: headers(kind, role),
  }));
  const PEOPLE = ['session', 'local-admin', 'trial'];
  const NOT_A_PERSON = [null, '', 'api-key', 'oauth', 'operator', 'SESSION', 'sessions', 'session,api-key'];
  const refused = async (res: Response) => {
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'HUMAN_SESSION_REQUIRED' });
  };

  it.each(PEOPLE)('a signed in admin (%s) turns a switch on, and the audit says which way', async (kind) => {
    const key = answerAnyKey('slack');
    expect((await post(kind, key, 'true')).status).toBe(200);
    expect(saved()).toHaveLength(1);
    expect(saved()[0]!.values).toEqual(expect.arrayContaining(['org_1', key, 'true', 'integration', false]));
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org_1', actorId: 'usr_ann', action: 'setting.updated', resourceId: key, details: expect.objectContaining({ value: 'true' }),
    }), expect.anything());
  });

  it.each(PEOPLE)('a signed in admin (%s) saves and removes the links, and the audit does not repeat them', async (kind) => {
    expect((await post(kind, APPROVER_LINKS_KEY, LINKS)).status).toBe(200);
    expect((await remove(kind, APPROVER_LINKS_KEY)).status).toBe(200);
    expect(saved()).toHaveLength(1);
    expect(deleted()).toHaveLength(1);
    expect(JSON.stringify(h.audit.mock.calls.map(([entry]) => entry.details))).not.toContain('U123');
  });

  it.each(NOT_A_PERSON)('without a signed in person (%j) no switch is turned on', async (kind) => {
    for (const key of ANSWER_ANY_KEYS) await refused(await post(kind, key, 'true'));
    for (const value of ['TRUE', '1', '', null, true]) await refused(await post(kind, answerAnyKey('slack'), value));
    expect(saved()).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each(NOT_A_PERSON)('without a signed in person (%j) the links are neither changed nor cleared', async (kind) => {
    await refused(await post(kind, APPROVER_LINKS_KEY, LINKS));
    await refused(await post(kind, APPROVER_LINKS_KEY, '{}'));
    await refused(await remove(kind, APPROVER_LINKS_KEY));
    expect(saved()).toEqual([]);
    expect(deleted()).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('an API key may take away: turn a switch off, or clear it', async () => {
    const key = answerAnyKey('email');
    expect((await post('api-key', key, 'false')).status).toBe(200);
    expect(saved()).toHaveLength(1);
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ value: 'false' }) }), expect.anything());
    expect((await remove('api-key', key)).status).toBe(200);
    expect(deleted()).toHaveLength(1);
  });

  // On a channel that answers any request, whoever is on its approver list decides.
  const IDENTITY = [
    ['slack', 'SLACK_APPROVER_USER_IDS'], ['slack', 'SLACK_SIGNING_SECRET'], ['slack', 'SLACK_TEAM_ID'],
    ['teams', 'TEAMS_APPROVER_AAD_IDS'], ['teams', 'TEAMS_APP_ID'], ['teams', 'TEAMS_TENANT_ID'],
    ['email', 'APPROVAL_EMAIL_TO'], ['email', 'RESEND_API_KEY'], ['email', 'SENDGRID_API_KEY'],
    ['sms', 'SMS_APPROVER_NUMBERS'], ['sms', 'TWILIO_ACCOUNT_SID'], ['sms', 'TWILIO_AUTH_TOKEN'],
    ['pagerduty', 'PAGERDUTY_APPROVER_USER_IDS'], ['pagerduty', 'PAGERDUTY_WEBHOOK_SECRET'],
    ['pagerduty', 'PAGERDUTY_ROUTING_KEY'],
  ] as const;

  it.each(IDENTITY)('with the %s switch on, an API key can neither change nor clear %s', async (channel, key) => {
    h.config = { [answerAnyKey(channel)]: 'true' };
    await refused(await post('api-key', key, 'agent@evil.test'));
    await refused(await remove('api-key', key));
    expect([...saved(), ...deleted()]).toEqual([]);
    expect((await post('session', key, 'ann@example.com')).status).toBe(200);

    // Any other channel's switch does not matter, and neither does this one once it is off.
    const other = channel === 'slack' ? 'teams' : 'slack';
    h.config = { [answerAnyKey(channel)]: 'false', [answerAnyKey(other)]: 'true' };
    expect((await post('api-key', key, 'ann@example.com')).status).toBe(200);
    expect((await remove('api-key', key)).status).toBe(200);
  });

  it('with any switch on, an API key can neither change nor clear the routing rules', async () => {
    const rules = '[{"destination":"slack"}]';
    for (const channel of REMOTE_APPROVAL_CHANNELS) {
      h.config = { [answerAnyKey(channel)]: 'true' };
      await refused(await post('api-key', REMOTE_APPROVAL_ROUTING_KEY, rules));
      await refused(await remove('api-key', REMOTE_APPROVAL_ROUTING_KEY));
    }
    expect([...saved(), ...deleted()]).toEqual([]);
    h.config = {};
    expect((await post('api-key', REMOTE_APPROVAL_ROUTING_KEY, rules)).status).toBe(200);
  });

  it('with its switch on, an API key can turn a channel off but not back on', async () => {
    h.config = { [answerAnyKey('email')]: 'true' };
    expect((await post('api-key', 'DASHCLAW_APPROVALS_EMAIL', 'false')).status).toBe(200);
    await refused(await post('api-key', 'DASHCLAW_APPROVALS_EMAIL', 'true'));
    await refused(await remove('api-key', 'DASHCLAW_APPROVALS_EMAIL'));
  });

  it('when the switches cannot be read, an API key changes nothing that depends on them', async () => {
    h.configFails = true;
    expect((await post('api-key', 'APPROVAL_EMAIL_TO', 'agent@evil.test')).status).toBeGreaterThanOrEqual(400);
    expect((await remove('api-key', 'APPROVAL_EMAIL_TO')).status).toBeGreaterThanOrEqual(400);
    expect([...saved(), ...deleted()]).toEqual([]);
    // One that decides nothing about answers still saves.
    expect((await post('api-key', 'SLACK_APPROVAL_CHANNEL_ID', 'C1')).status).toBe(200);
  });

  it.each([[[]], [{}], [['']], [0], [false], [7], [true]])('an agent id of %j is refused, not taken for an agent', async (agentId) => {
    h.config = { [answerAnyKey('email')]: 'true' };
    for (const kind of ['api-key', 'session']) {
      const res = await post(kind, 'APPROVAL_EMAIL_TO', 'agent@evil.test', { body: { agent_id: agentId } });
      expect(res.status).toBe(400);
    }
    expect(saved()).toEqual([]);
  });

  it.each([[['APPROVAL_EMAIL_TO']], [{}], [null], [7]])('a key of %j is refused', async (key) => {
    expect((await post('api-key', key as never, 'agent@evil.test')).status).toBe(400);
    expect(saved()).toEqual([]);
  });

  it('a signed in member may do none of it', async () => {
    for (const [key, value] of [[answerAnyKey('slack'), 'true'], [answerAnyKey('slack'), 'false'], [APPROVER_LINKS_KEY, LINKS]] as const) {
      expect((await post('session', key, value, { role: 'member' })).status).toBe(403);
      expect((await remove('session', key, 'member')).status).toBe(403);
    }
    expect(saved()).toEqual([]);
    expect(deleted()).toEqual([]);
  });

  it('a signed in admin still cannot save a shape the gate would misread', async () => {
    const key = answerAnyKey('slack');
    expect((await post('session', key, 'TRUE')).status).toBe(400);
    expect((await post('session', key, 'true', { body: { agent_id: 'agent_1' } })).status).toBe(400);
    expect((await post('session', key, 'true', { body: { encrypted: true } })).status).toBe(400);
    expect((await post('session', APPROVER_LINKS_KEY, '{"slack:U1":7}')).status).toBe(400);
    expect(saved()).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('the values of other settings stay out of the audit trail', async () => {
    expect((await post('session', 'SLACK_APPROVAL_CHANNEL_ID', 'C0PRIVATE')).status).toBe(200);
    expect(JSON.stringify(h.audit.mock.calls[0]![0].details)).not.toContain('C0PRIVATE');
  });
});
