import { describe, expect, it, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import DemoHoldCard from '@/components/DemoHoldCard';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const reply = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });

describe('DemoHoldCard', () => {
  it('stays hidden unless the server says a demo hold is available', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply({ available: false }));
    vi.stubGlobal('fetch', fetchMock);
    const { queryByText } = render(<DemoHoldCard />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(queryByText('Create a demo hold')).toBeNull();
  });

  it('creates the hold with one click', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply({ available: true }))
      .mockResolvedValueOnce(reply({ action_id: 'act_1' }, true, 201));
    vi.stubGlobal('fetch', fetchMock);
    const onCreated = vi.fn();
    const { findByText } = render(<DemoHoldCard onCreated={onCreated} />);
    fireEvent.click(await findByText('Create a demo hold'));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenLastCalledWith('/api/approvals/demo', { method: 'POST' });
  });

  it('dismisses with an X, remembers it on remount, and can be reopened', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply({ available: true }));
    vi.stubGlobal('fetch', fetchMock);
    const first = render(<DemoHoldCard dismissible />);
    fireEvent.click(await first.findByRole('button', { name: 'Dismiss demo hold' }));
    expect(first.queryByRole('button', { name: 'Create a demo hold' })).toBeNull();
    expect((await first.findByRole('button', { name: 'Show demo hold' })).matches(':focus')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = render(<DemoHoldCard dismissible />);
    const reopen = await second.findByRole('button', { name: 'Show demo hold' });
    fireEvent.click(reopen);
    expect(await second.findByRole('button', { name: 'Create a demo hold' })).toBeTruthy();
    expect(second.queryByRole('button', { name: 'Show demo hold' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('hides after a successful demo hold, including after the approval queue remounts', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply({ available: true }))
      .mockResolvedValueOnce(reply({ action_id: 'act_1' }, true, 201))
      .mockResolvedValue(reply({ available: true }));
    vi.stubGlobal('fetch', fetchMock);
    const onCreated = vi.fn();
    const first = render(<DemoHoldCard dismissible onCreated={onCreated} />);
    fireEvent.click(await first.findByRole('button', { name: 'Create a demo hold' }));
    expect(await first.findByRole('button', { name: 'Show demo hold' })).toBeTruthy();
    expect(onCreated).toHaveBeenCalledTimes(1);
    first.unmount();
    const second = render(<DemoHoldCard dismissible onCreated={onCreated} />);
    expect(await second.findByRole('button', { name: 'Show demo hold' })).toBeTruthy();
    expect(second.queryByRole('button', { name: 'Create a demo hold' })).toBeNull();
    expect(fetchMock.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toHaveLength(1);
  });

  it('does not provide a reopen button when the server denies access', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply({ available: false }));
    vi.stubGlobal('fetch', fetchMock);
    const { queryByRole } = render(<DemoHoldCard dismissible />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(queryByRole('button', { name: 'Dismiss demo hold' })).toBeNull();
    expect(queryByRole('button', { name: 'Show demo hold' })).toBeNull();
  });

  it('does not hide the card or persist a dismissal when creation fails', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(reply({ available: true }))
      .mockResolvedValueOnce(reply({ error: 'Try again' }, false, 503))
      .mockResolvedValue(reply({ available: true })));
    const first = render(<DemoHoldCard dismissible />);
    fireEvent.click(await first.findByRole('button', { name: 'Create a demo hold' }));
    expect((await first.findByRole('alert')).textContent).toBe('Try again');
    expect(first.queryByRole('button', { name: 'Show demo hold' })).toBeNull();
    first.unmount();
    const second = render(<DemoHoldCard dismissible />);
    expect(await second.findByRole('button', { name: 'Create a demo hold' })).toBeTruthy();
  });

  it('keeps onboarding surfaces visible when Approvals is dismissed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ available: true })));
    const first = render(<DemoHoldCard dismissible />);
    fireEvent.click(await first.findByRole('button', { name: 'Dismiss demo hold' }));
    first.unmount();
    const setup = render(<DemoHoldCard />);
    expect(await setup.findByRole('button', { name: 'Create a demo hold' })).toBeTruthy();
    expect(setup.queryByRole('button', { name: 'Dismiss demo hold' })).toBeNull();
  });

  it('stays dismissible even when local storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ available: true })));
    const { findByRole } = render(<DemoHoldCard dismissible />);
    fireEvent.click(await findByRole('button', { name: 'Dismiss demo hold' }));
    fireEvent.click(await findByRole('button', { name: 'Show demo hold' }));
    expect(await findByRole('button', { name: 'Create a demo hold' })).toBeTruthy();
  });

  it('shows the server error', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(reply({ available: true }))
      .mockResolvedValueOnce(reply({ error: 'Admin access required' }, false, 403)));
    const { findByText, findByRole } = render(<DemoHoldCard />);
    fireEvent.click(await findByText('Create a demo hold'));
    expect((await findByRole('alert')).textContent).toBe('Admin access required');
  });
});
