import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { setAgentId, nav } = vi.hoisted(() => ({ setAgentId: vi.fn(), nav: { agentId: 'atlas%3Aexplore' } }));
vi.mock('next/link', () => ({ default: ({ href, children, ...p }) => <a href={href} {...p}>{children}</a> }));
vi.mock('next/navigation', () => ({ useParams: () => ({ agentId: nav.agentId }), useRouter: () => ({ push: vi.fn() }), usePathname: () => '/fleet' }));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ setAgentId }) }));
vi.mock('@/components/PageLayout', () => ({
  default: ({ title, children, actions }) => (<div><h1>{title}</h1><div>{actions}</div><div>{children}</div></div>),
}));

const { default: FleetPage } = await import('@/fleet/page');
const { default: AgentPage } = await import('@/fleet/[agentId]/page');

const now = Date.now();
const iso = (days) => new Date(now - days * 86_400_000).toISOString();
const act = (over) => ({ total: 4, completed: 3, failed: 1, blocked: 0, unknown: 0, waiting: 0, last_goal: 'Bash: npm test', ...over });
const AGENTS = [
  { agent_id: 'harbor', agent_name: 'Harbor', last_active: iso(0.1), activity: act({ blocked: 2 }) },
  { agent_id: 'atlas:explore', agent_name: 'atlas:explore', last_active: iso(0.2), activity: act({ waiting: 1 }) },
  { agent_id: 'atlas', agent_name: 'Atlas', last_active: iso(0.3), activity: act() },
  { agent_id: 'sleepy', agent_name: 'sleepy', last_active: iso(60), activity: null },
];

let calls;
function serve(routes, role = 'admin') {
  calls = [];
  global.fetch = vi.fn(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === '/api/session/effective') return { ok: true, json: async () => ({ authenticated: true, role }) };
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!hit) return { ok: true, json: async () => ({}) };
    const body = typeof hit[1] === 'function' ? hit[1](url) : hit[1];
    return body === 500 ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, json: async () => body };
  });
}

beforeEach(() => { localStorage.clear(); window.history.replaceState(null, '', '/'); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); setAgentId.mockClear(); });

const names = () => screen.getAllByRole('listitem').map((li) => within(li).getByRole('link').getAttribute('data-entity-id'));

describe('the agent list', () => {
  it('lists agents A to Z with a sub agent under its parent, and folds the quiet ones away', async () => {
    serve({ '/api/agents': { agents: AGENTS, activity_days: 7 }, '/api/identities': { identities: [{ agent_id: 'atlas' }] } });
    render(<FleetPage />);
    await screen.findByText('From parent', { selector: 'span' });
    expect(names()).toEqual(['atlas', 'atlas:explore', 'harbor']);
    expect(screen.getByText('atlas:explore').closest('a').getAttribute('href')).toBe('/fleet/atlas%3Aexplore');

    fireEvent.click(screen.getByRole('button', { name: /Quiet agents/ }));
    expect(names()).toContain('sleepy');
  });

  it('narrows to the agents that wait for an answer', async () => {
    serve({ '/api/agents': { agents: AGENTS, activity_days: 7 } });
    render(<FleetPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Waiting on you' }));
    expect(names()).toEqual(['atlas:explore']);
  });

  const filters = () => within(screen.getByRole('group', { name: 'Column filters' }));

  it('sorts by any column, and turns the order around on a second click', async () => {
    serve({ '/api/agents': { agents: AGENTS, activity_days: 7 }, '/api/identities': { identities: [{ agent_id: 'atlas' }] } });
    render(<FleetPage />);
    await screen.findByText('From parent', { selector: 'span' });
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Blocked' }));
    expect(names()[0]).toBe('harbor');
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Last action' }));
    // A sub agent keeps its own place in every order but the one by name.
    expect(names()).toEqual(['harbor', 'atlas:explore', 'atlas']);
    fireEvent.click(screen.getByRole('button', { name: /Sort by Last action, now descending/ }));
    expect(names()).toEqual(['atlas', 'atlas:explore', 'harbor']);
    for (const label of ['Agent', 'Actions', 'Success', 'Needs you', 'Identity']) {
      expect(screen.getByRole('button', { name: new RegExp(`^Sort by ${label}`) }).disabled).toBe(false);
    }
  });

  it('filters by a column, says how many match, and clears again', async () => {
    serve({ '/api/agents': { agents: AGENTS, activity_days: 7 }, '/api/identities': { identities: [{ agent_id: 'atlas' }] } });
    render(<FleetPage />);
    await screen.findByText('From parent', { selector: 'span' });
    fireEvent.change(filters().getByLabelText('Identity'), { target: { value: 'parent' } });
    expect(names()).toEqual(['atlas:explore']);
    expect(screen.getByText(/1 of 4 agents match/)).toBeTruthy();
    fireEvent.change(filters().getByLabelText('Agent name or ID contains'), { target: { value: 'harbor' } });
    // The filters stay on screen when nothing matches, or nobody could undo them.
    expect(screen.getByText('No agent matches')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(names()).toEqual(['atlas', 'atlas:explore', 'harbor']);
  });

  it('keeps the view in the address, and opens with it again', async () => {
    const routes = { '/api/agents': { agents: AGENTS, activity_days: 7 }, '/api/identities': { identities: [{ agent_id: 'atlas' }] } };
    serve(routes);
    const { unmount } = render(<FleetPage />);
    await screen.findByText('From parent', { selector: 'span' });
    fireEvent.click(screen.getByRole('button', { name: 'Not paired' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Actions' }));
    expect(window.location.search).toBe('?identity=none&sort=-actions');
    unmount();

    serve(routes);
    render(<FleetPage />);
    await screen.findByText('Harbor');
    await waitFor(() => expect(names()).toEqual(['harbor']));
    expect(window.location.search).toBe('?identity=none&sort=-actions');
  });

  it('asks for test agents only when they are wanted', async () => {
    serve({ '/api/agents': { agents: AGENTS, activity_days: 7 } });
    render(<FleetPage />);
    const box = await screen.findByLabelText('Show test agents');
    expect(calls.some((u) => u.includes('include_synthetic'))).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(calls.some((u) => u.includes('include_synthetic=true'))).toBe(true));
  });

  it('shows no pairing to a person who may not read it', async () => {
    serve({ '/api/agents': { agents: AGENTS, activity_days: 7 } }, 'member');
    render(<FleetPage />);
    await screen.findByText('Harbor');
    expect(screen.queryByText('Not paired', { selector: 'span' })).toBeNull();
    expect(calls).not.toContain('/api/identities');
  });

  it('never calls a failed load an empty workspace', async () => {
    serve({ '/api/agents': 500 });
    render(<FleetPage />);
    await screen.findByText('The agent list did not load');
    expect(screen.queryByText('No agents yet')).toBeNull();
  });

  it('says when the counts are missing instead of showing zeros', async () => {
    serve({ '/api/agents': { agents: AGENTS.map(({ activity: _, ...a }) => a), activity_days: null } });
    render(<FleetPage />);
    await screen.findByText(/The counts did not load/);
    expect(screen.queryByText('No actions')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Blocked this week' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sort by Blocked' }).disabled).toBe(true);
  });
});

describe('the page of one agent', () => {
  const ACTION = { action_id: 'act_1', agent_id: 'atlas:explore', declared_goal: 'Bash: npm test', reasoning: 'Check the change', status: 'pending_approval', risk_score: 80, timestamp_start: iso(0.1) };
  const routes = (over = {}) => ({
    '/api/agents': { agents: AGENTS },
    '/api/actions': (url) => (url.includes('days=7')
      ? { actions: [], total: 4, stats: { total: 4, completed: 3, failed: 1, blocked: 1, unknown: 0, high_risk: 1, total_cost: 0 } }
      : { actions: [ACTION], total: 1 }),
    '/api/signals': { signals: [] },
    '/api/policies': {
      policies: [
        { id: 'gp_1', name: 'Ask before a deploy', policy_type: 'require_approval', rules: '{"action_types":["deploy"]}', active: 1, agent_ids: '["atlas"]' },
        { id: 'gp_2', name: 'Watch reads', policy_type: 'warn_action_type', rules: '{"action_types":["read"]}', active: 1, agent_ids: null },
        { id: 'gp_3', name: 'Switched off', policy_type: 'block_action_type', rules: '{"action_types":["x"]}', active: 0, agent_ids: null },
      ],
      stops: { gp_1: 2 },
    },
    '/api/identities': { identities: [{ agent_id: 'atlas', algorithm: 'RSA' }] },
    ...over,
  });

  beforeEach(() => { nav.agentId = 'atlas%3Aexplore'; });

  it('leads with what waits, and opens Approvals on this agent', async () => {
    serve(routes());
    render(<AgentPage />);
    await screen.findByText('1 action waits for your answer.');
    const link = screen.getByRole('link', { name: /Answer in Approvals/ });
    expect(link.getAttribute('href')).toBe('/approvals?agent=atlas%3Aexplore');
    fireEvent.click(link);
    expect(setAgentId).toHaveBeenCalledWith('atlas:explore');
    expect(screen.getByRole('link', { name: 'atlas' }).getAttribute('href')).toBe('/fleet/atlas');
  });

  it('shows the command, the reason and the way to the full decision', async () => {
    serve(routes());
    render(<AgentPage />);
    await screen.findByText('Awaiting approval');
    expect(screen.getByText('Check the change')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open the full decision/ }).getAttribute('href')).toBe('/decisions/act_1');
  });

  it('lists the policies that are on, with their verdict, their reach and their stops', async () => {
    serve(routes());
    render(<AgentPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Policies' }));
    await screen.findByText('Ask before a deploy');
    expect(screen.getByText('Asks you first')).toBeTruthy();
    expect(screen.getByText('2 stops in 7 days')).toBeTruthy();
    expect(screen.getByText(/Its parent agent, so this one too/)).toBeTruthy();
    // A policy that only warns can stop nothing, so it carries no stop count.
    expect(screen.queryByText('No stops in 7 days')).toBeNull();
    expect(screen.queryByText('Switched off')).toBeNull();
    expect(screen.getByText('1 more is turned off')).toBeTruthy();
  });

  it('says that a sub agent works under a paired parent', async () => {
    serve(routes());
    render(<AgentPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Identity' }));
    await screen.findByText('Its parent agent is paired');
  });

  it('says so when no agent has this id, and not when a request failed', async () => {
    nav.agentId = 'nobody';
    const empty = { '/api/actions': { actions: [], total: 0, stats: { total: 0 } } };
    serve(routes(empty));
    const { unmount } = render(<AgentPage />);
    await screen.findByText('No agent with this ID has sent anything');
    unmount();

    serve(routes({ '/api/actions': 500 }));
    render(<AgentPage />);
    await screen.findByText('What waits for you did not load.');
    expect(screen.queryByText('No agent with this ID has sent anything')).toBeNull();
  });
});
