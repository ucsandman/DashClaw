import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/link', () => ({ default: ({ href, children, ...props }) => <a href={href} {...props}>{children}</a> }));
vi.mock('@/components/PageLayout', () => ({ default: ({ children, actions }) => <main>{actions}{children}</main> }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));
vi.mock('@/hooks/useRealtime', () => ({ useRealtime: () => {} }));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ isAdmin: true, settled: true }) }));
vi.mock('@/components/ApprovalFloodBanner', () => ({ default: () => null }));
vi.mock('@/components/ApprovalPauseBanner', () => ({ default: () => null }));
vi.mock('@/components/ObserveModeBanner', () => ({ default: () => null }));

const pending = ['act_source', 'act_other'].map((action_id) => ({
  action_id,
  agent_id: 'agent_example',
  status: 'pending_approval',
  action_type: 'http',
  timestamp_start: '2026-12-02T10:00:00Z',
  risk_score: 25,
  declared_goal: 'Check health endpoint',
  approval_task: { id: 'task_example', revision: '2026-12-02 09:59:00.000101+00' },
}));

const response = (body, ok = true) => ({ ok, json: async () => body });

afterEach(() => vi.unstubAllGlobals());

describe('approval permission review', () => {
  it('shows the busiest loaded agent and links administrators to routing', async () => {
    const newcomer = { ...pending[0], action_id: 'act_newcomer', agent_id: 'agent_newcomer', agent_name: 'Newcomer' };
    const repeated = pending.map((action) => ({ ...action, agent_name: 'Health monitor' }));
    vi.stubGlobal('fetch', vi.fn(async (url) => String(url).includes('status=pending_approval')
      ? response({ actions: [newcomer, ...repeated], total: 10 })
      : response({ actions: [], policies: [] })));

    const { default: ApprovalsPage } = await import('../../app/approvals/page');
    render(<ApprovalsPage />);

    const signals = within(await screen.findByLabelText('Pending supervision signals'));
    expect(signals.getByText('Health monitor · 2 loaded requests')).toBeTruthy();
    expect(signals.queryByText(/Newcomer/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Approval routing' }).getAttribute('href')).toBe('/integrations#approval-routing');
  });

  it('previews explicit task scope and approves only the chosen request', async () => {
    let unresolved = pending;
    const fetchMock = vi.fn(async (url, options) => {
      const path = String(url);
      if (path.includes('status=pending_approval')) return response({ actions: unresolved });
      if (path === '/api/approvals/act_source/grant' && options?.method === 'POST') {
        unresolved = [pending[1]];
        return response({ approved: true, mode: 'task', release_ids: ['act_source', 'act_other'] });
      }
      if (path.startsWith('/api/approvals/act_source/grant?')) {
        const mode = new URL(path, 'https://dash.example.com').searchParams.get('mode');
        return response({
          mode,
          preview_id: `preview-${mode}`,
          scope: 'http',
          target: 'https://service.example.com/health',
          agent_id: 'agent_example',
          task_id: mode === 'task' ? 'task_example' : null,
          expires_at: '2026-12-03T10:00:00Z',
          matching_count: 2,
          nonmatching_count: 1,
          nonmatching_ids: ['act_different'],
          matched_ids: ['act_source', 'act_other'],
        });
      }
      return response({ actions: [], policies: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { default: ApprovalsPage } = await import('../../app/approvals/page');
    render(<ApprovalsPage />);
    await screen.findByText('task_example');
    const card = document.getElementById('approval-act_source');
    expect(card).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: /review permission/i }));
    const scope = within(screen.getByRole('group', { name: /review permission scope/i }));
    const confirm = scope.getByRole('button', { name: /grant permission/i });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    expect(scope.getByLabelText('Applies to').value).toBe('task');
    expect(scope.getByLabelText('Maximum duration').value).toBe('1');
    fireEvent.change(scope.getByLabelText('Applies to'), { target: { value: 'duration' } });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.change(scope.getByLabelText('Applies to'), { target: { value: 'task' } });
    expect(confirm.disabled).toBe(true);
    await scope.findByText(/until the task changes/i);
    fireEvent.click(scope.getByText(/matching requests/i));
    expect(scope.getByText('act_other').getAttribute('href')).toBe('/decisions/act_other');
    fireEvent.click(scope.getByText(/examples outside this scope/i));
    expect(scope.getByText('act_different').getAttribute('href')).toBe('/decisions/act_different');
    fireEvent.click(confirm);

    await waitFor(() => expect(document.getElementById('approval-act_source')).toBeNull());
    const writes = fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(writes.map(([url, options]) => [url, JSON.parse(options.body)])).toEqual([
      ['/api/approvals/act_source/grant', { mode: 'task', ttl_hours: 1, preview_id: 'preview-task' }],
    ]);
    expect(document.getElementById('approval-act_other')).toBeTruthy();
  });
});
