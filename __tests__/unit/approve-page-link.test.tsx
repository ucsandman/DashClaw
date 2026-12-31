import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

// Which token the page hands to link mode. The link page and the queue have their own tests.
vi.mock('@/approve/LinkApproval', () => ({
  LINK_OPENED_MARKER: 'opened',
  LINK_SESSION_KEY: 'dashclaw-approve-link',
  default: ({ token, initialDecision }: { token: string; initialDecision: string | null }) => (
    <output>{JSON.stringify([token, initialDecision])}</output>
  ),
}));
vi.mock('@/hooks/useRealtime', () => ({ useRealtime: () => ({ connected: false }) }));
vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ isAdmin: false, settled: false }) }));
import ApprovePage from '@/approve/page';

const TOKEN = 'dcl1.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB';
const open = (address: string) => {
  window.history.replaceState(null, '', address);
  render(<ApprovePage />);
};

beforeEach(() => {
  window.sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ actions: [] })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the address of an approval link', () => {
  it.each([
    ['takes the token from behind the #', `/approve?link=1#${TOKEN}`, [TOKEN, null]],
    ['takes the suggested answer beside it', `/approve?link=1&d=deny#${TOKEN}`, [TOKEN, 'deny']],
    ['does not take a token from the query, which a server has seen', `/approve?link=${TOKEN}`, ['', null]],
    ['shows link mode, not the queue, for a link that lost its token', '/approve?link=1', ['', null]],
  ])('%s', async (_name, address, expected) => {
    open(address);
    expect((await screen.findByRole('status')).textContent).toBe(JSON.stringify(expected));
  });

  it('finds the token again after a refresh of a tab that opened the link', async () => {
    window.sessionStorage.setItem('dashclaw-approve-link', TOKEN);
    open('/approve?link=opened');
    expect((await screen.findByRole('status')).textContent).toBe(JSON.stringify([TOKEN, null]));
  });

  it('is the queue without a link', () => {
    window.sessionStorage.setItem('dashclaw-approve-link', TOKEN);
    open('/approve');
    expect(document.body.textContent).not.toContain('dcl1');
  });
});
