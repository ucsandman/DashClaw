import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

const { list, activity } = vi.hoisted(() => ({ list: vi.fn(), activity: vi.fn() }));
vi.mock('@/lib/db', () => ({ getSql: () => ({}) }));
vi.mock('@/lib/repositories/agents.repository', () => ({ listAgentsForOrg: list, getAgentActivity: activity }));

const { GET } = await import('@/api/agents/route');
const get = (query = '') => GET(makeRequest(`http://localhost/api/agents${query}`, { headers: { 'x-org-id': 'org_1' } }));

describe('GET /api/agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue([{ agent_id: 'atlas' }, { agent_id: 'harbor' }]);
  });

  it('answers the plain roster without counting anything', async () => {
    const data = await (await get()).json();
    expect(data.agents).toEqual([{ agent_id: 'atlas' }, { agent_id: 'harbor' }]);
    expect(data).not.toHaveProperty('activity_days');
    expect(activity).not.toHaveBeenCalled();
  });

  it('adds the counts when asked, with null for an agent that did nothing', async () => {
    activity.mockResolvedValueOnce(new Map([['atlas', { total: 3 }]]));
    const data = await (await get('?include=activity')).json();
    expect(data.agents).toEqual([{ agent_id: 'atlas', activity: { total: 3 } }, { agent_id: 'harbor', activity: null }]);
    expect(data.activity_days).toBe(7);
    expect(activity.mock.calls[0].slice(1)).toEqual(['org_1', 7]);
  });

  it('keeps the list and says so when only the counts fail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    activity.mockRejectedValueOnce(new Error('db fail'));
    const res = await get('?include=activity');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.agents).toHaveLength(2);
    expect(data.activity_days).toBeNull();
  });
});
