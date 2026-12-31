import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('next/link', () => ({ default: ({ href, children, ...p }) => <a href={href} {...p}>{children}</a> }));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('@/components/PageLayout', () => ({ default: ({ children, actions }) => <div>{actions}{children}</div> }));

const { default: SessionsPage } = await import('@/sessions/page');

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const SESSIONS = [
  { id: 'sess_1', agent_id: 'harbor', status: 'completed', workspace: 'docs', action_count: 3, created_at: ago(500), updated_at: ago(495), last_activity: ago(495) },
  { id: 'sess_2', agent_id: 'atlas', status: 'running', workspace: null, action_count: 12, created_at: ago(120), updated_at: ago(1), last_activity: ago(1) },
  { id: 'sess_3', agent_id: 'mast', status: 'failed', workspace: 'app', action_count: 0, created_at: ago(40), updated_at: ago(10), last_activity: ago(10) },
];

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/sessions');
  global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ sessions: SESSIONS }) }));
});
afterEach(cleanup);

const rows = () => screen.getAllByRole('row').map((r) => r.getAttribute('data-entity-id')).filter(Boolean);
const sort = (name) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Sort by ${name}`) }));

describe('the sessions table', () => {
  it('starts in the order of the server, and sorts by every column', async () => {
    render(<SessionsPage />);
    await screen.findByText('harbor');
    expect(rows()).toEqual(['sess_1', 'sess_2', 'sess_3']);
    const first = { Status: 'sess_1', Agent: 'sess_2', Workspace: 'sess_3', Actions: 'sess_2', 'Last activity': 'sess_2', Duration: 'sess_2' };
    for (const [name, id] of Object.entries(first)) {
      sort(name);
      expect(rows()[0], name).toBe(id);
    }
    sort('Duration');
    expect(rows()).toEqual(['sess_1', 'sess_3', 'sess_2']);
    expect(screen.getByRole('button', { name: /^Sort by Duration/ }).closest('th').getAttribute('aria-sort')).toBe('ascending');
  });

  it('filters by a column, together with the buttons above', async () => {
    render(<SessionsPage />);
    await screen.findByText('harbor');
    fireEvent.click(screen.getByRole('button', { name: 'finished' }));
    expect(rows()).toEqual(['sess_1']);
    expect(screen.getByLabelText('Status').value).toBe('finished');
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    fireEvent.change(screen.getByLabelText('At least this many actions'), { target: { value: '3' } });
    expect(rows()).toEqual(['sess_1', 'sess_2']);
    fireEvent.change(screen.getByLabelText('How long the session lasted'), { target: { value: '10m' } });
    expect(rows()).toEqual(['sess_1']);
    fireEvent.change(screen.getByLabelText('Workspace contains'), { target: { value: 'zzz' } });
    expect(screen.getByText('No session matches these filters.')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Clear filters' }));
    expect(rows()).toHaveLength(3);
  });
});
