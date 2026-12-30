import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// "Allow, review permission" on the approval card: the button only exists below
// the risk ceiling, the panel names the blast radius before the click, and the
// confirm mints a grant then releases over the normal per-item approval route.

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/components/PageLayout', () => ({
  default: ({ title, children, actions }) => (
    <div><h1>{title}</h1><div>{actions}</div><div>{children}</div></div>
  ),
}));
vi.mock('@/components/ui/Card', () => ({
  Card: ({ children }) => <div>{children}</div>,
  CardContent: ({ children }) => <div>{children}</div>,
}));
vi.mock('@/components/ui/Badge', () => ({ Badge: ({ children }) => <span>{children}</span> }));
vi.mock('@/components/ui/EmptyState', () => ({
  EmptyState: ({ title }) => <div>{title}</div>,
}));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));
vi.mock('@/hooks/useRealtime', () => ({ useRealtime: () => {} }));
vi.mock('@/lib/AgentFilterContext', () => ({ useAgentFilter: () => ({ agentId: null }) }));
vi.mock('@/components/ApprovalFloodBanner', () => ({ default: () => null }));

const SCRATCH = 'https://service.example.com/health';

const action = (over = {}) => ({
  action_id: 'act_1',
  action_type: 'apply',
  agent_id: 'claude-code',
  status: 'pending_approval',
  risk_score: 65,
  declared_goal: 'edit the build script',
  context: JSON.stringify({ target: SCRATCH }),
  created_at: new Date().toISOString(),
  ...over,
});

/**
 * Records every call so a test can assert BOTH that the grant was minted and
 * that the release went out over the ordinary approval route — the whole point
 * of the design is that there is no second approval path.
 */
function makeFetch({ actions = [action()], policies = [], grantOk = true, grantWriteOk = true, legacyPreview = false, releaseIds, truncated = false } = {}) {
  const calls = [];
  const fn = vi.fn(async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
    if (u.includes('/grant')) {
      const matching = releaseIds ?? actions.filter((candidate) => {
        let context = {};
        try { context = JSON.parse(candidate.context || '{}'); } catch { /* no match */ }
        return candidate.risk_score < 70 && context.target === SCRATCH;
      }).map((candidate) => candidate.action_id);
      const isWrite = init?.method === 'POST';
      const params = new URL(u, 'https://dash.example.com').searchParams;
      const body = isWrite ? JSON.parse(init.body) : null;
      const mode = body?.mode ?? params.get('mode');
      const ttl = body?.ttl_hours ?? params.get('ttl_hours');
      if (!isWrite && legacyPreview) return { ok: true, json: async () => ({ target: SCRATCH, matching_count: matching.length, release_ids: matching }) };
      return (isWrite ? grantWriteOk : grantOk)
        ? { ok: true, json: async () => ({ ok: true, approved: isWrite, mode, preview_id: `preview-${mode}-${ttl}`, scope: 'http', agent_id: 'claude-code', expires_at: '2026-12-31T00:00:00Z', policy: { id: 'gp_1' }, target: SCRATCH, matching_count: matching.length, nonmatching_count: Math.max(0, actions.length - matching.length), matched_ids: matching, release_ids: matching, truncated }) }
        : { ok: false, json: async () => ({ error: 'Ceiling' }) };
    }
    if (u.startsWith('/api/approvals/')) return { ok: true, json: async () => ({ success: true }) };
    if (u.startsWith('/api/actions')) {
      return { ok: true, json: async () => ({ actions: u.includes('expired') ? [] : actions }) };
    }
    if (u.startsWith('/api/policies')) return { ok: true, json: async () => ({ policies }) };
    if (u === '/api/session/effective') {
      return { ok: true, json: async () => ({ authenticated: true, authType: 'local', role: 'admin', isAdmin: true }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  fn.calls = calls;
  return fn;
}

async function renderPage() {
  const { default: ApprovalsPage } = await import('@/approvals/page.jsx');
  render(<ApprovalsPage />);
  await waitFor(() => expect(screen.getAllByText(/edit the build script|Reads information|All clear/i).length).toBeGreaterThan(0));
}

/** The card's own Allow button shares a name with the panel's confirm, so
 *  every confirm assertion is scoped to the panel group. */
const panel = () => within(screen.getByRole('group', { name: /review permission scope/i }));
async function openPanel(index = 0) {
  fireEvent.click((await screen.findAllByRole('button', { name: /review permission/i }))[index]);
  await waitFor(() => expect(panel().getByRole('button', { name: /grant permission/i }).disabled).toBe(false));
}

describe('approval card — the risk ceiling', () => {
  beforeEach(() => { global.fetch = undefined; });
  afterEach(() => vi.restoreAllMocks());

  it('offers the button below the ceiling', async () => {
    global.fetch = makeFetch({ actions: [action({ risk_score: 65 })] });
    await renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: /review permission/i })).toBeTruthy());
  });

  it('hides the button when a rule that held the action can never be granted away', async () => {
    global.fetch = makeFetch({ actions: [action({ risk_score: 65, grantable: false })] });
    await renderPage();
    await waitFor(() => expect(screen.getByText(/needs a human every time/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /review permission/i })).toBeNull();
    // Allow and Deny are still there.
    expect(screen.getByRole('button', { name: /^allow once$/i })).toBeTruthy();
  });

  // A grant minted above the ceiling could not cover the action anyway, so the
  // button must not exist rather than fail on click.
  it('replaces the button at the ceiling with an explanation', async () => {
    global.fetch = makeFetch({ actions: [action({ risk_score: 70 })] });
    await renderPage();
    await waitFor(() => expect(screen.getByText(/needs a human every time/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /review permission/i })).toBeNull();
  });

  it('replaces the button well above the ceiling', async () => {
    global.fetch = makeFetch({ actions: [action({ risk_score: 95 })] });
    await renderPage();
    await waitFor(() => expect(screen.getByText(/needs a human every time/i)).toBeTruthy());
  });
});

describe('approval card — the scope panel', () => {
  beforeEach(() => { global.fetch = undefined; });
  afterEach(() => vi.restoreAllMocks());

  it('opens the panel and shows the exact target', async () => {
    global.fetch = makeFetch();
    await renderPage();
    await openPanel();
    expect(screen.getByText(/Permission scope/i)).toBeTruthy();
    expect(panel().getByText(new RegExp(SCRATCH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeTruthy();
    expect(panel().getByText('Exact scope')).toBeTruthy();
    expect(panel().getByText('claude-code')).toBeTruthy();
  });

  it('shows matching requests and confirms approval of only the current action', async () => {
    global.fetch = makeFetch({
      actions: [action(), action({ action_id: 'act_2' })],
    });
    await renderPage();
    await openPanel();
    expect(panel().getByRole('button', { name: /grant permission/i })).toBeTruthy();
    expect(screen.getByText(/1 other matching action stays in the queue/i)).toBeTruthy();
    expect(panel().getByText(/matching requests/i)).toBeTruthy();
    expect(panel().getByText('act_2').getAttribute('href')).toBe('/decisions/act_2');
  });

  it('labels a truncated preview as a lower bound', async () => {
    global.fetch = makeFetch({ releaseIds: ['act_1', 'act_2'], truncated: true });
    await renderPage();
    await openPanel();
    expect(panel().getByRole('button', { name: /grant permission/i })).toBeTruthy();
    expect(screen.getByText(/at least 1 other matching action stays in the queue/i)).toBeTruthy();
  });

  // A sibling above the ceiling is not covered, so it must not be counted.
  it('excludes an above-ceiling sibling from the count', async () => {
    global.fetch = makeFetch({
      actions: [action(), action({ action_id: 'act_hot', risk_score: 95 })],
    });
    await renderPage();
    await openPanel();
    expect(panel().getByRole('button', { name: /grant permission/i })).toBeTruthy();
  });

  it('excludes a sibling pointing somewhere else', async () => {
    global.fetch = makeFetch({
      actions: [action(), action({ action_id: 'act_far', context: JSON.stringify({ target: 'https://service.example.com/other' }) })],
    });
    await renderPage();
    await openPanel();
    expect(panel().getByRole('button', { name: /grant permission/i })).toBeTruthy();
  });

  it('closes on cancel without creating a permission', async () => {
    global.fetch = makeFetch();
    await renderPage();
    await openPanel();
    fireEvent.click(panel().getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByText(/Permission scope/i)).toBeNull());
    expect(global.fetch.calls.some((c) => c.url.includes('/grant') && c.method === 'POST')).toBe(false);
  });
});

describe('approval card — confirming', () => {
  beforeEach(() => { global.fetch = undefined; });
  afterEach(() => vi.restoreAllMocks());

  it('mints the grant with the chosen lease without a second action approval', async () => {
    global.fetch = makeFetch({ releaseIds: ['act_1', 'act_2'] });
    await renderPage();
    await openPanel();
    fireEvent.change(panel().getByLabelText('Duration'), { target: { value: '24' } });
    await waitFor(() => expect(panel().getByRole('button', { name: /grant permission/i }).disabled).toBe(false));
    fireEvent.click(panel().getByRole('button', { name: /grant permission/i }));

    await waitFor(() => {
      const grant = global.fetch.calls.find((c) => c.url.includes('/grant') && c.method === 'POST');
      expect(grant).toBeTruthy();
      expect(grant.body).toEqual({ mode: 'duration', ttl_hours: 24, preview_id: 'preview-duration-24' });
    });

    await waitFor(() => expect(screen.queryByRole('group', { name: /review permission scope/i })).toBeNull());
    // An unexpected sibling ID from the server must never widen the selection.
    expect(global.fetch.calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual(['/api/approvals/act_1/grant']);
  });

  it('defaults the permission to one hour', async () => {
    global.fetch = makeFetch();
    await renderPage();
    await openPanel();
    fireEvent.click(panel().getByRole('button', { name: /grant permission/i }));
    await waitFor(() => {
      const grant = global.fetch.calls.find((c) => c.url.includes('/grant') && c.method === 'POST');
      expect(grant.body.ttl_hours).toBe(1);
    });
  });

  it('allows once through the action route without creating a permission', async () => {
    global.fetch = makeFetch();
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^allow once$/i }));
    await waitFor(() => expect(global.fetch.calls.some((call) => call.method === 'POST')).toBe(true));
    expect(global.fetch.calls.filter((call) => call.method === 'POST')).toEqual([
      { url: '/api/approvals/act_1', method: 'POST', body: { decision: 'allow' } },
    ]);
  });

  it('does not approve when permission creation fails after a successful preview', async () => {
    global.fetch = makeFetch({ grantWriteOk: false });
    await renderPage();
    await openPanel();
    fireEvent.click(panel().getByRole('button', { name: /grant permission/i }));
    expect(await screen.findByText('Ceiling')).toBeTruthy();
    expect(global.fetch.calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual(['/api/approvals/act_1/grant']);
  });

  it('cannot mint a permission using a legacy unbound preview response', async () => {
    global.fetch = makeFetch({ legacyPreview: true });
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /review permission/i }));
    expect(await screen.findByText(/scope could not be verified/i)).toBeTruthy();
    const confirm = panel().getByRole('button', { name: /grant permission/i });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(global.fetch.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  // A refused grant must not silently approve the action anyway.
  it('does not release anything when the grant is refused', async () => {
    global.fetch = makeFetch({ grantOk: false });
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /review permission/i }));
    await screen.findByRole('alert');
    expect(panel().getByRole('button', { name: /grant permission/i }).disabled).toBe(true);
    expect(panel().getByRole('button', { name: /cancel/i }).disabled).toBe(false);
    expect(global.fetch.calls.some(
      (c) => c.method === 'POST' && !c.url.includes('/grant') && c.url.startsWith('/api/approvals/'),
    )).toBe(false);
  });
});

describe('active grants strip', () => {
  beforeEach(() => { global.fetch = undefined; });
  afterEach(() => vi.restoreAllMocks());

  const grant = (over = {}) => ({
    id: 'gp_1',
    name: '[Grant] apply → build.mjs',
    policy_type: 'allow_grant',
    active: 1,
    created_at: new Date().toISOString(),
    rules: JSON.stringify({
      action_type: 'apply',
      target_prefix: SCRATCH,
      expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
      max_risk: 70,
    }),
    ...over,
  });

  it('renders nothing when there are no grants', async () => {
    global.fetch = makeFetch({ policies: [] });
    await renderPage();
    expect(screen.queryByText(/active permissions/i)).toBeNull();
  });

  it('lists a live grant with its remaining time', async () => {
    global.fetch = makeFetch({ policies: [grant()] });
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Active permissions \(1\)/i)).toBeTruthy());
    expect(screen.getByText(/22h left|23h left/)).toBeTruthy();
  });

  it('ignores non-grant policies', async () => {
    global.fetch = makeFetch({ policies: [grant({ policy_type: 'require_approval' })] });
    await renderPage();
    expect(screen.queryByText(/active permissions/i)).toBeNull();
  });

  it('ignores an inactive grant', async () => {
    global.fetch = makeFetch({ policies: [grant({ active: 0 })] });
    await renderPage();
    expect(screen.queryByText(/active permissions/i)).toBeNull();
  });

  it('hides an expired grant', async () => {
    global.fetch = makeFetch({ policies: [grant({
      rules: JSON.stringify({ action_type: 'apply', target_prefix: SCRATCH, expires_at: new Date(Date.now() - 1000).toISOString() }),
    })] });
    await renderPage();
    await waitFor(() => expect(screen.queryByText(/active permissions/i)).toBeNull());
  });

  it('revokes by deactivating the policy', async () => {
    global.fetch = makeFetch({ policies: [grant()] });
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /revoke/i }));
    await waitFor(() => {
      const patch = global.fetch.calls.find((c) => c.method === 'PATCH' && c.url === '/api/policies');
      expect(patch).toBeTruthy();
      expect(patch.body).toEqual({ id: 'gp_1', active: false });
    });
  });

  // Grants accumulate and never self-trim; past a handful the full list buried
  // the pending queue the page exists for.
  it('collapses to the count once there are more than three', async () => {
    const many = Array.from({ length: 8 }, (_, i) => grant({ id: `gp_${i}`, rules: JSON.stringify({
      action_type: 'apply',
      target_prefix: `${SCRATCH}/${i}`,
      expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
    }) }));
    global.fetch = makeFetch({ policies: many });
    await renderPage();
    await waitFor(() => expect(screen.getByText(/Active permissions \(8\)/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /revoke/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Active permissions \(8\)/i }));
    expect(screen.getAllByRole('button', { name: /revoke/i })).toHaveLength(8);
  });

  it('keeps a short list open', async () => {
    global.fetch = makeFetch({ policies: [grant(), grant({ id: 'gp_2' })] });
    await renderPage();
    await waitFor(() => expect(screen.getAllByRole('button', { name: /revoke/i })).toHaveLength(2));
  });
});
