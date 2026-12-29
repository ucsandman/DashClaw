import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

vi.mock('next-auth/react', () => ({ signIn: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/hooks/useEffectiveRole', () => ({ useEffectiveRole: () => ({ authenticated: false, settled: true }) }));

import LoginClient from '@/login/LoginClient';

afterEach(cleanup);

describe('/login on a hosted instance', () => {
  // Someone who starts a trial on a laptop and opens the phone lands here. If
  // they sign in before claiming, they get an empty workspace that says all
  // clear while their agent waits.
  it('tells them to claim first, and only there', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ providers: [] }) });
    const hosted = render(<LoginClient hostedMode />);
    await waitFor(() => expect(hosted.container.textContent).toContain('press Claim workspace first'));
    cleanup();
    const selfHosted = render(<LoginClient />);
    await waitFor(() => expect(selfHosted.container.textContent).toContain('Sign in to DashClaw'));
    expect(selfHosted.container.textContent).not.toContain('Claim workspace');
  });
});
