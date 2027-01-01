/**
 * The pages between the home page and a first held command. They used to send
 * a newcomer in a circle: the home page promised one command and no account,
 * Get Started never showed it, and /connect sent people back to Get Started.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const track = vi.hoisted(() => vi.fn());
vi.mock('@vercel/analytics', () => ({ track }));
vi.mock('@/components/PublicNavbar', () => ({ default: () => null }));
vi.mock('@/components/PublicFooter', () => ({ default: () => null }));
vi.mock('@/self-host/SetupTabs', () => ({ default: () => <div data-testid="cloud-steps" /> }));

import SelfHostPage from '@/self-host/page';
import ConnectPage from '@/connect/page';
import FirstGovernedActionCard from '@/connect/FirstGovernedActionCard';
import HostedTrialCTA from '@/components/HostedTrialCTA';
import InlineCopyCommand from '@/components/InlineCopyCommand';
import { trackMarketingEvent } from '@/lib/marketingTrack';

const TRIAL_URL = 'https://hosted.dashclaw.io/connect';

beforeEach(() => {
  track.mockReset();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) }));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Get Started', () => {
  it('shows the one command before the cloud steps', () => {
    render(<SelfHostPage />);
    const command = screen.getByText('npx dashclaw up');
    const cloud = screen.getByTestId('cloud-steps');
    expect(command.compareDocumentPosition(cloud) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/You need Node.js 20.9 or newer, and no account/)).toBeTruthy();
  });
});

describe('/connect without a server', () => {
  it('offers the trial and the one command when the build points at a trial', async () => {
    vi.stubEnv('NEXT_PUBLIC_HOSTED_TRIAL_URL', TRIAL_URL);
    const { container } = render(await ConnectPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole('link', { name: /Start a free trial/ }).getAttribute('href')).toBe(TRIAL_URL);
    expect(screen.getByRole('link', { name: /Run it myself/ }).getAttribute('href')).toBe('/self-host');
    expect(container.textContent).toContain('Start a free trial, or run npx dashclaw up on your computer.');
  });

  it('never offers a trial that the instance does not have', async () => {
    vi.stubEnv('NEXT_PUBLIC_HOSTED_TRIAL_URL', '');
    const { container } = render(await ConnectPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByText(/free trial/i)).toBeNull();
    expect(container.textContent).toContain('Run npx dashclaw up on your computer.');
  });
});

describe('the first action card', () => {
  it('shows the request that its main button sends', () => {
    const { container } = render(<FirstGovernedActionCard />);
    expect(container.querySelector('pre')?.textContent).toContain('git push --force origin main');
    fireEvent.change(screen.getByLabelText(/Declared goal/i), { target: { value: 'My own goal' } });
    expect(container.querySelector('pre')?.textContent).toContain('My own goal');
  });
});

describe('click counting', () => {
  it('counts a copied command and where it was copied', () => {
    render(<InlineCopyCommand command="npx dashclaw up" placement="get_started" />);
    fireEvent.click(screen.getByRole('button'));
    expect(track).toHaveBeenCalledWith('marketing_install_copied', { command: 'npx dashclaw up', placement: 'get_started' });
  });

  it('counts a trial click and where it was clicked', () => {
    vi.stubEnv('NEXT_PUBLIC_HOSTED_TRIAL_URL', TRIAL_URL);
    render(<HostedTrialCTA placement="home_hero" />);
    fireEvent.click(screen.getByRole('link'));
    expect(track).toHaveBeenCalledWith('marketing_trial_clicked', { placement: 'home_hero' });
  });

  it('does not count visits twice, and a failing counter never breaks the click', () => {
    trackMarketingEvent('marketing_self_host_visited');
    expect(track).not.toHaveBeenCalled();
    track.mockImplementation(() => { throw new Error('blocked'); });
    expect(() => trackMarketingEvent('marketing_trial_clicked', { placement: 'connect', nested: { a: 1 } })).not.toThrow();
    expect(track).toHaveBeenCalledWith('marketing_trial_clicked', { placement: 'connect' });
  });
});
