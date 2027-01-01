import { describe, expect, it, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import DemoHoldCard from '@/components/DemoHoldCard';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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

  it('shows the server error', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(reply({ available: true }))
      .mockResolvedValueOnce(reply({ error: 'Admin access required' }, false, 403)));
    const { findByText, findByRole } = render(<DemoHoldCard />);
    fireEvent.click(await findByText('Create a demo hold'));
    expect((await findByRole('alert')).textContent).toBe('Admin access required');
  });
});
