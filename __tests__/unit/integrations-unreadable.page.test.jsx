import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// A saved credential the server can no longer decrypt used to show as
// "Connected". The page must say so and let an admin fix it with clicks.

const role = { isAdmin: true };
vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => role }));
vi.mock('@/components/PageLayout', () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));

const { default: IntegrationsPage } = await import('@/integrations/page');

const NEW_URL = 'https://discord.com/api/webhooks/1/new';
let row;
let fetchFn;
const calls = (method, path) => fetchFn.mock.calls.filter(([u, o]) => (o?.method || 'GET') === method && String(u).startsWith(path));
const saved = (key) => calls('POST', '/api/settings').map(([, o]) => JSON.parse(o.body)).find((b) => b.key === key);

beforeEach(() => {
  role.isAdmin = true;
  row = { key: 'DISCORD_WEBHOOK_URL', value: null, hasValue: true, unreadable: true };
  fetchFn = vi.fn(async (url, options = {}) => {
    const u = String(url);
    if (u.startsWith('/api/settings') && options.method === 'DELETE') row = null;
    if (u === '/api/settings' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      if (body.key === 'DISCORD_WEBHOOK_URL') row = { key: body.key, value: '••••••••', hasValue: true, unreadable: false };
    }
    if (u.startsWith('/api/settings?category')) return { ok: true, json: async () => ({ settings: row ? [row] : [] }) };
    return { ok: true, json: async () => ({ health: {}, connections: [] }) };
  });
  global.fetch = fetchFn;
});
afterEach(() => vi.restoreAllMocks());

describe('Integrations page with an unreadable setting', () => {
  it('does not call it connected, and saving the value again clears the warning', async () => {
    render(<IntegrationsPage />);
    const fix = await screen.findByRole('button', { name: 'Fix Discord' });
    expect(screen.getByText('Save again')).toBeTruthy();

    fireEvent.click(fix);
    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByLabelText(/Webhook URL/);
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: NEW_URL } });
    fireEvent.click(within(dialog).getByText('Save settings'));

    await waitFor(() => expect(screen.queryByText("Some saved settings can't be read")).toBeNull());
    expect(saved('DISCORD_WEBHOOK_URL').value).toBe(NEW_URL);
    expect(calls('POST', '/api/integrations/health/refresh')).toHaveLength(1);
  });

  it('saving only a toggle leaves the unreadable value alone', async () => {
    render(<IntegrationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fix Discord' }));
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByText('Save settings'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(saved('DASHCLAW_ALERTS_DISCORD')).toBeTruthy();
    expect(saved('DISCORD_WEBHOOK_URL')).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Fix Discord' })).toBeTruthy();
  });

  it('can remove the saved value', async () => {
    render(<IntegrationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fix Discord' }));
    fireEvent.click(screen.getByText('Remove saved value'));
    await waitFor(() => expect(screen.queryByText('Remove saved value')).toBeNull());
    expect(calls('DELETE', '/api/settings?key=DISCORD_WEBHOOK_URL')).toHaveLength(1);
  });

  it('tells a member to ask an admin', async () => {
    role.isAdmin = false;
    render(<IntegrationsPage />);
    expect(await screen.findByText(/Ask an admin/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fix Discord' })).toBeNull();
  });
});
