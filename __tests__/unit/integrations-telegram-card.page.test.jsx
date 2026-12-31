import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// Telegram approvals read environment variables only (remoteApprovals.ts). The
// card used to offer a token field, a switch and Save, none of which did anything.

vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ isAdmin: true }) }));
vi.mock('@/components/PageLayout', () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));

const { default: IntegrationsPage } = await import('@/integrations/page');

let settings;
let calls;
beforeEach(() => {
  settings = [];
  calls = [];
  global.fetch = vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'DELETE') settings = settings.filter((s) => !String(url).endsWith(`key=${s.key}`));
    return { ok: true, json: async () => ({ settings, health: {}, connections: [] }) };
  });
});
afterEach(() => vi.restoreAllMocks());

const card = () => document.querySelector('[data-entity-id="telegram"]');
async function openTelegram() {
  render(<IntegrationsPage />);
  await screen.findByText('Telegram', { selector: 'div' });
  fireEvent.click(within(card()).getByText('Telegram'));
  return within(screen.getByRole('dialog'));
}

describe('Telegram card on the Integrations page', () => {
  it('says where Telegram is set up and offers nothing to save', async () => {
    const dialog = await openTelegram();
    expect(dialog.getByText(/environment variables on the DashClaw server/)).toBeTruthy();
    for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ADMIN_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_APPROVER_ORG_ID']) {
      expect(dialog.getByText(key)).toBeTruthy();
    }
    expect(dialog.getByRole('link', { name: /setup guide/i }).getAttribute('href')).toBe('/self-host#approve-from-anywhere');
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.queryByRole('textbox')).toBeNull();
    expect(dialog.queryByText('Save settings')).toBeNull();
    expect(dialog.queryByText('Test connection')).toBeNull();
    expect(dialog.queryByText(/Remove/)).toBeNull();
  });

  it('leads to the section that shows whether Telegram is ready', async () => {
    const dialog = await openTelegram();
    const link = dialog.getByRole('link', { name: 'Go to Approval channels' });
    expect(document.querySelector(link.getAttribute('href'))).toBeTruthy();
    fireEvent.click(link);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['nothing saved', []],
    ['a token saved earlier', [{ key: 'TELEGRAM_BOT_TOKEN', value: '••••', hasValue: true }]],
    ['an unreadable token', [{ key: 'TELEGRAM_BOT_TOKEN', value: null, hasValue: true, unreadable: true }]],
  ])('never claims to know whether Telegram is connected: %s', async (_name, saved) => {
    settings = saved;
    render(<IntegrationsPage />);
    await screen.findByText('Telegram', { selector: 'div' });
    expect(within(card()).getByText('Managed on the server')).toBeTruthy();
    expect(screen.queryByText("Some saved settings can't be read")).toBeNull();
    const all = Number(screen.getByText('Available').nextSibling.textContent);
    expect(Number(screen.getByText('Not configured').nextSibling.textContent)).toBe(all - 1);
    expect(screen.getByText('Connected').nextSibling.textContent).toBe('0');
  });

  it('removes a value saved earlier only after the admin confirms', async () => {
    settings = [{ key: 'TELEGRAM_BOT_TOKEN', value: '••••', hasValue: true }];
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const dialog = await openTelegram();
    const remove = dialog.getByRole('button', { name: 'Remove saved TELEGRAM_BOT_TOKEN' });

    fireEvent.click(remove);
    expect(confirm.mock.calls[0][0]).toMatch(/capability/);
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);

    confirm.mockReturnValue(true);
    fireEvent.click(remove);
    await waitFor(() => expect(dialog.queryByRole('button', { name: /Remove saved/ })).toBeNull());
    expect(calls).toContain('DELETE /api/settings?key=TELEGRAM_BOT_TOKEN');
  });
});
