import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// Alerts are on unless DASHCLAW_ALERTS_<CHANNEL> is exactly 'false'
// (actionAlerts.ts, notification-adapters/index.ts). The switch used to show
// "off" for a value that was never saved, while alerts were being sent.

vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ isAdmin: true }) }));
vi.mock('@/components/PageLayout', () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock('@/lib/isDemoMode', () => ({ isDemoMode: () => false }));

const { default: IntegrationsPage } = await import('@/integrations/page');
const { INTEGRATION_CONFIGS } = await import('@/lib/integrationConfigs');

const KEY = 'DASHCLAW_ALERTS_DISCORD';
let settings;
let posts;

beforeEach(() => {
  settings = [];
  posts = [];
  global.fetch = vi.fn(async (url, options = {}) => {
    if (String(url) === '/api/settings' && options.method === 'POST') posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ settings, health: {}, connections: [] }) };
  });
});
afterEach(() => vi.restoreAllMocks());

async function openDiscord() {
  render(<IntegrationsPage />);
  fireEvent.click(await screen.findByText('Discord'));
  return within(screen.getByRole('dialog'));
}
async function save(dialog) {
  fireEvent.click(dialog.getByText('Save settings'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  return posts.find((p) => p.key === KEY);
}

describe('alert switch on the Integrations page', () => {
  it.each([
    ['never saved', undefined, 'true'],
    ['saved as blank by an older version', '', 'true'],
    ['saved on', 'true', 'true'],
    ['saved off', 'false', 'false'],
  ])('%s shows what the server does', async (_name, value, checked) => {
    if (value !== undefined) settings = [{ key: KEY, value, hasValue: !!value }];
    const dialog = await openDiscord();
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe(checked);
  });

  it('turns alerts off with one click', async () => {
    const dialog = await openDiscord();
    fireEvent.click(dialog.getByRole('switch'));
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect((await save(dialog)).value).toBe('false');
  });

  it('turns alerts back on', async () => {
    settings = [{ key: KEY, value: 'false', hasValue: true }];
    const dialog = await openDiscord();
    fireEvent.click(dialog.getByRole('switch'));
    expect((await save(dialog)).value).toBe('true');
  });

  it('saves nothing for an untouched switch, so an empty card does not turn "Partial"', async () => {
    const dialog = await openDiscord();
    expect(await save(dialog)).toBeUndefined();
  });

  it('covers every switch: they are all alert switches, which default to on', () => {
    const toggles = Object.values(INTEGRATION_CONFIGS).flatMap((c) => c.fields).filter((f) => f.type === 'toggle');
    expect(toggles.length).toBeGreaterThan(0);
    for (const t of toggles) expect(t.key).toMatch(/^DASHCLAW_ALERTS_/);
  });
});
