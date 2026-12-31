import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { buildApprovalPreview } from '../../app/lib/plain-language/approval-preview';
import { MASKED_COMMAND_WARNING } from '../../app/lib/plain-language/mask-secrets';
import ContainmentCard from '../../app/approvals/_components/ContainmentCard';
import LivePlansSection from '../../app/approvals/_components/LivePlansSection';
import PlanReviewCard from '../../app/approvals/_components/PlanReviewCard';

// Every page where a person answers a request shows the agent's own description
// somewhere. A secret that the recorded command has masked must not be there.

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('../../app/components/PageLayout', () => ({ default: ({ children }: any) => <div>{children}</div> }));
vi.mock('../../app/lib/isDemoMode', () => ({ isDemoMode: () => false }));
vi.mock('../../app/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('../../app/components/ApprovalFloodBanner', () => ({ default: () => null }));
const { live } = vi.hoisted(() => ({ live: { send: (_event: string, _payload: unknown) => {} } }));
vi.mock('../../app/hooks/useRealtime', () => ({ useRealtime: (listener: any) => { live.send = listener; } }));

// The default of one second is short for a whole page on a busy machine.
configure({ asyncUtilTimeout: 5000 });

const SECRET = 'abc123def';
const COMMAND = `deploy --token ${SECRET}`;
const FINGERPRINT = `hmac-sha256:${'a'.repeat(64)}`;

function request(command: string, over: Record<string, unknown> = {}) {
  const row = {
    action_id: 'act_1', agent_id: 'agent_1', agent_name: 'builder', action_type: 'deploy', risk_score: 60,
    status: 'pending_approval', declared_goal: `Bash: ${command}`, timestamp_start: '2026-12-30T00:00:00.000Z',
    systems_touched: '[]', ...over,
  };
  const act = { kind: 'shell', command, fingerprint: FINGERPRINT };
  return { ...row, approval_preview: buildApprovalPreview({ ...row, context: { act } } as any) };
}

function serve(pending: unknown[], expired: unknown[] = []) {
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    const u = String(url);
    const body = u.includes('status=pending_approval') ? { actions: pending, total: pending.length }
      : u.includes('status=expired') ? { actions: expired }
        : u.startsWith('/api/actions') ? { actions: [] }
          : u === '/api/session/effective' ? { authenticated: true, authType: 'local', role: 'admin', isAdmin: true } : {};
    return { ok: true, json: async () => body };
  }));
}

/** All text and every label, so nothing that is only read out loud is missed. */
const everything = () => document.body.innerHTML;

beforeEach(() => serve([]));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('a secret in the agent\'s description', () => {
  it('is masked on the phone page, also when no request was recorded', async () => {
    serve([
      request(COMMAND, { declared_goal: `Ship it: ${COMMAND}` }),
      { ...request(COMMAND, { action_id: 'act_2', reasoning: `I run ${COMMAND}` }), approval_preview: undefined },
    ]);
    const { default: ApprovePage } = await import('../../app/approve/page');
    render(<ApprovePage />);
    await screen.findByText(/The agent describes it as: Ship it: deploy \[REDACTED:credential\]/);
    expect(screen.getByRole('heading', { name: 'Bash: deploy [REDACTED:credential]' })).toBeTruthy();
    expect(screen.getByText('I run deploy [REDACTED:credential]')).toBeTruthy();
    expect(everything()).not.toContain(SECRET);
  });

  it('is masked in the expired list on the dashboard', async () => {
    serve([], [request(COMMAND, { status: 'expired' })]);
    const { default: ApprovalsPage } = await import('../../app/approvals/page');
    render(<ApprovalsPage />);
    await screen.findByText('Bash: deploy [REDACTED:credential]');
    expect(everything()).not.toContain(SECRET);
  });

  it('is masked in the bell, its labels and its notifications', async () => {
    const shown: Array<{ title: string; body?: string }> = [];
    class FakeNotification {
      static permission = 'granted';
      constructor(title: string, options?: { body?: string }) { shown.push({ title, body: options?.body }); }
    }
    vi.stubGlobal('Notification', FakeNotification);
    serve([request(COMMAND)]);
    const { default: NotificationCenter } = await import('../../app/components/NotificationCenter');
    render(<NotificationCenter />);
    fireEvent.click(await screen.findByRole('button', { name: /1 pending approval/ }));
    await screen.findByRole('button', { name: 'Approve Bash: deploy [REDACTED:credential]' });
    React.act(() => live.send('action.created', { action: request(COMMAND) }));
    await waitFor(() => expect(shown).toHaveLength(1));
    expect(JSON.stringify(shown)).toContain('[REDACTED:credential]');
    expect(JSON.stringify(shown) + everything()).not.toContain(SECRET);
  });

  it('is masked on the plan and containment cards', () => {
    const plan: any = {
      plan_id: 'pa_1', agent_id: 'agent_1', declared_goal: `Plan: ${COMMAND}`, status: 'pending', ttl_minutes: 60,
      created_at: '2026-12-30T00:00:00.000Z', expires_at: null,
    };
    const step: any = {
      step_id: 'ps_1', seq: 1, action_type: 'deploy', step_goal: `Step: ${COMMAND}`, preview_decision: null,
      preview_risk_score: null, act_content_hash: 'sha256:x', grant_status: 'pending', act: { kind: 'shell', command: COMMAND },
    };
    render(<PlanReviewCard plan={plan} steps={[step]} canDecide onResolved={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'view act' }));
    expect(screen.getByText(/1 redacted value hidden/)).toBeTruthy();
    render(<LivePlansSection canDecide onResolved={() => {}} plans={[{ plan: { ...plan, status: 'approved' }, steps: [], deviations: [{
      deviation_id: 'dv_1', kind: 'act_substitution', severity: 'high', status: 'open', detector: 'agent_reported', step_id: 'ps_1',
      declared: { step_goal: COMMAND }, observed: { step_goal: `deploy --token ${SECRET}2` }, agent_note: COMMAND,
    }] }]} />);
    fireEvent.click(screen.getByLabelText(/Toggle deviations/));
    // Two different secrets look the same when masked. The row still says that they differ.
    expect(screen.getAllByText('deploy [REDACTED:credential]').some((cell) => cell.className.includes('text-warning'))).toBe(true);
    render(<ContainmentCard action={{ ...request(COMMAND), containment_ref: 'dashclaw/x' } as never}
      siblingCount={0} hasLaterSibling={false} canDecide onResolvedAction={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Bash: deploy [REDACTED:credential]' })).toBeTruthy();
    expect(everything()).not.toContain(SECRET);
  });
});

describe('a secret next to the description', () => {
  it('is masked in the statement and output of a contained database command', async () => {
    const content = { kind: 'db', ref: 'dashclaw/x', statement: COMMAND, stdout_tail: `ran ${COMMAND}`, diff: '+ tier text' };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ artifacts: [{ artifact_type: 'patch', content }] }) })));
    render(<ContainmentCard action={{ ...request(COMMAND), containment_ref: 'dashclaw/contained-db-x', containment_has_evidence: true } as never}
      siblingCount={0} hasLaterSibling={false} canDecide onResolvedAction={() => {}} />);
    fireEvent.click(screen.getByText('View database evidence'));
    await screen.findByText('ran deploy [REDACTED:credential]');
    expect(screen.getByText('+ tier text')).toBeTruthy();
    expect(everything()).not.toContain(SECRET);
  });

  it('is masked in the reported systems', async () => {
    serve([request(COMMAND, { systems_touched: JSON.stringify([`https://app:${SECRET}@db.example.com`]) })]);
    const { default: ApprovalsPage } = await import('../../app/approvals/page');
    render(<ApprovalsPage />);
    await screen.findByText(/^\[REDACTED:url_userinfo\]/);
    expect(everything()).not.toContain(SECRET);
  });
});

describe('a masked value that may be what runs', () => {
  it('has a warning on the plan card, and only on its step', () => {
    const step = (seq: number, act: unknown) => ({
      step_id: `ps_${seq}`, seq, action_type: 'deploy', step_goal: `Step ${seq}`, preview_decision: null, preview_risk_score: null,
      act_content_hash: 'sha256:x', grant_status: 'pending', act,
    });
    render(<PlanReviewCard canDecide onResolved={() => {}}
      plan={{ plan_id: 'pa_1', agent_id: 'agent_1', declared_goal: 'Ship', status: 'pending', ttl_minutes: 60, created_at: '2026-12-30T00:00:00.000Z' } as any}
      steps={[step(1, { kind: 'shell', command: 'token="rm -rf /srv/data"; $token' }), step(2, { kind: 'http', input: { db_password: 'Hunt3r2xyz' } })] as any} />);
    expect(screen.getAllByText(MASKED_COMMAND_WARNING)).toHaveLength(1);
    for (const button of screen.getAllByRole('button', { name: 'view act' })) fireEvent.click(button);
    expect(everything()).toContain('[REDACTED:password_field]');
    expect(everything()).not.toMatch(/Hunt3r|rm -rf/);
  });

  const RUNS_LATER = 'token="rm -rf /srv/data"; $token';

  it.each([['the dashboard', '../../app/approvals/page'], ['the phone page', '../../app/approve/page']])('has a warning on %s', async (_where, page) => {
    serve([request(RUNS_LATER), request(COMMAND, { action_id: 'act_2' })]);
    const { default: Page } = page.includes('approvals') ? await import('../../app/approvals/page') : await import('../../app/approve/page');
    render(<Page />);
    // Only the first request has one: an ordinary secret stays quiet.
    expect(await screen.findAllByText(MASKED_COMMAND_WARNING)).toHaveLength(1);
    expect(everything()).not.toContain('rm -rf');
  });
});
