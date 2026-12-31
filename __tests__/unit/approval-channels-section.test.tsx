import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

import ApprovalChannelsSection, { channelState } from '../../app/integrations/ApprovalChannelsSection';
import { INTEGRATION_CONFIGS } from '../../app/lib/integrationConfigs';
import { parseApproverLinks } from '../../app/lib/approval-channels/policy-settings';
import { CHANNEL_ADAPTERS } from '../../app/lib/approval-channels/registry';

const BASE = 'https://dash.example.com';

const ADMINS = [{ id: 'usr_ann', label: 'Ann Lee' }, { id: 'usr_bo', label: 'Bo Diaz' }];

/** Set up, answering safe requests only, with its one approver linked to an admin. */
function channel(id: string, label: string, over: Record<string, unknown> = {}) {
  return {
    answersAny: false,
    approvers: [{
      id: `${id}:approver-1`, adminId: 'usr_ann' as string | null,
      ...(id === 'telegram' || id === 'discord' ? { linkedOnServer: true } : {}),
    }],
    id, label, enabled: true, canSend: true, canReceive: true, missing: [] as string[],
    callbackUrl: null as string | null, notes: `${label} notes.`, ...over,
  };
}

/** One channel in every status, so a single render shows them all. */
function statusFixture(test: unknown = null) {
  return {
    channels: [
      channel('slack', 'Slack', { callbackUrl: `${BASE}/api/approval-channels/slack` }),
      channel('teams', 'Microsoft Teams', {
        canSend: false, missing: ['TEAMS_CONVERSATION_REF'], callbackUrl: `${BASE}/api/approval-channels/teams?org=org_acme`,
      }),
      channel('email', 'Email'),
      channel('sms', 'SMS', { enabled: false, callbackUrl: `${BASE}/api/approval-channels/sms` }),
      channel('pagerduty', 'PagerDuty', {
        canReceive: false,
        missing: ['PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS'],
        callbackUrl: `${BASE}/api/approval-channels/pagerduty`,
        notes: 'Opens an incident. It is answered by an incident note such as "approve K7FMQ3". Acknowledge and Resolve never answer an approval.',
      }),
      channel('push', 'Phone notification', { subscribedDevices: 0, approvers: [] }),
      channel('telegram', 'Telegram', { callbackUrl: `${BASE}/api/telegram/webhook` }),
      channel('discord', 'Discord', {
        canSend: false, canReceive: false, missing: ['DISCORD_BOT_TOKEN', 'SOME_FUTURE_KEY'],
        callbackUrl: `${BASE}/api/discord/interactions`,
      }),
    ],
    admins: ADMINS,
    test,
    emulator: false,
  };
}

type Call = { url: string; method: string; body: any };
let calls: Call[];
/** GET responses, served in order. The last one repeats. */
let statusResponses: Array<() => Response>;
let postResponse: () => Response | Promise<Response>;
let settingsResponse: () => Response;
let writeText: ReturnType<typeof vi.fn>;

const ok = (body: unknown, status = 200) => () => Response.json(body, { status });

beforeEach(() => {
  calls = [];
  statusResponses = [ok(statusFixture())];
  postResponse = ok({ ok: true, action_id: 'act_test', attempted: ['slack', 'email'] }, 202);
  settingsResponse = ok({ success: true });
  writeText = vi.fn(async () => {});
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/approval-channels' && method === 'GET') {
      const next = statusResponses.length > 1 ? statusResponses.shift()! : statusResponses[0]!;
      return next();
    }
    if (url === '/api/approval-channels' && method === 'POST') return postResponse();
    if (url === '/api/settings' && method === 'POST') return settingsResponse();
    if (url === '/api/push/subscriptions' && method === 'DELETE') return Response.json({ ok: true });
    return Response.json({ error: 'unexpected request' }, { status: 500 });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window.navigator as any).clipboard;
});

const row = (id: string) => document.querySelector(`[data-channel="${id}"]`) as HTMLElement;
const details = (id: string) => document.getElementById(`approval-channel-${id}-details`) as HTMLElement;

async function renderLoaded(props: Partial<React.ComponentProps<typeof ApprovalChannelsSection>> = {}) {
  const view = render(<ApprovalChannelsSection isAdmin pollMs={5} maxPolls={4} {...props} />);
  await waitFor(() => expect(row('slack')).toBeTruthy());
  return view;
}

/** Open a channel's details with its disclosure button. */
function open(id: string) {
  const toggle = within(row(id)).getAllByRole('button')[0]!;
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
}

describe('channelState', () => {
  it('maps readiness to the four plain statuses', () => {
    expect(channelState(channel('slack', 'Slack'), ADMINS)).toBe('ready');
    expect(channelState(channel('slack', 'Slack', { canReceive: false }))).toBe('sends_only');
    expect(channelState(channel('slack', 'Slack', { canSend: false }))).toBe('needs_setup');
    expect(channelState(channel('slack', 'Slack', { enabled: false }))).toBe('off');
    // Receiving without being able to deliver is still not usable.
    expect(channelState(channel('teams', 'Teams', { canSend: false, canReceive: true }))).toBe('needs_setup');
    // Phone notifications with nobody subscribed deliver nothing.
    expect(channelState(channel('push', 'Phone', { subscribedDevices: 0 }))).toBe('needs_setup');
    expect(channelState(channel('push', 'Phone', { subscribedDevices: 2 }))).toBe('ready');
  });

  it('is not ready when only safe requests are answered and nobody is linked to a current admin', () => {
    const unlinked = { approvers: [{ id: 'slack:U1', adminId: null }] };
    expect(channelState(channel('slack', 'Slack', unlinked), ADMINS)).toBe('sends_only');
    expect(channelState(channel('slack', 'Slack', { approvers: [] }), ADMINS)).toBe('sends_only');
    expect(channelState(channel('slack', 'Slack', { approvers: [{ id: 'slack:U1', adminId: 'usr_left' }] }), ADMINS)).toBe('sends_only');
    // A channel that answers any request takes the whole approver list, linked or not.
    expect(channelState(channel('slack', 'Slack', { ...unlinked, answersAny: true }), ADMINS)).toBe('ready');
  });
});

describe('ApprovalChannelsSection', () => {
  it('renders one row per channel with its status in words', async () => {
    await renderLoaded();
    const states = Array.from(document.querySelectorAll('[data-channel]')).map((el) => [
      el.getAttribute('data-channel'), el.getAttribute('data-state'),
    ]);
    expect(states).toEqual([
      ['slack', 'ready'], ['teams', 'needs_setup'], ['email', 'ready'], ['sms', 'off'],
      ['pagerduty', 'sends_only'], ['push', 'needs_setup'], ['telegram', 'ready'], ['discord', 'needs_setup'],
    ]);
    expect(within(row('slack')).getByText('Ready')).toBeTruthy();
    expect(within(row('teams')).getByText('Needs setup')).toBeTruthy();
    expect(within(row('sms')).getByText('Off')).toBeTruthy();
    expect(within(row('pagerduty')).getByText('Sends only')).toBeTruthy();
    expect(row('pagerduty').textContent).toContain('an answer cannot come back yet');
    expect(row('teams').textContent).toContain('1 item still needed.');
    expect(row('push').textContent).toContain('No phone has notifications turned on yet.');
    expect(row('sms').textContent).toContain('Turned off. Nothing is sent here.');
    expect(screen.getByRole('heading', { name: 'Approval channels' })).toBeTruthy();
  });

  it('opens the one channel that sends but cannot take an answer, and keeps the rest closed', async () => {
    await renderLoaded();
    expect(details('pagerduty').hasAttribute('hidden')).toBe(false);
    expect(details('pagerduty').textContent).toContain('Acknowledge and Resolve never answer an approval.');
    for (const id of ['slack', 'teams', 'email', 'sms', 'push', 'telegram', 'discord']) {
      expect(details(id).hasAttribute('hidden')).toBe(true);
    }
    const toggle = within(row('slack')).getAllByRole('button')[0]!;
    expect(toggle.getAttribute('aria-controls')).toBe('approval-channel-slack-details');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(details('slack').hasAttribute('hidden')).toBe(false);
    fireEvent.click(toggle);
    expect(details('slack').hasAttribute('hidden')).toBe(true);
  });

  it('opens and closes every row at once', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Show all details' }));
    for (const id of ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push', 'telegram', 'discord']) {
      expect(details(id).hasAttribute('hidden')).toBe(false);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Hide all details' }));
    for (const id of ['slack', 'pagerduty', 'discord']) expect(details(id).hasAttribute('hidden')).toBe(true);
  });

  it('says what is missing in human words, with the setting name beside it', async () => {
    await renderLoaded();
    open('teams');
    expect(details('teams').textContent).toContain('An approver still has to add the DashClaw bot to their personal Teams chat');
    // Not a field anyone fills in, so no setting name is shown for it.
    expect(details('teams').textContent).not.toContain('TEAMS_CONVERSATION_REF');
    expect(details('pagerduty').textContent).toContain('PagerDuty user ids of the people allowed to answer');
    expect(details('pagerduty').textContent).toContain('PAGERDUTY_APPROVER_USER_IDS');
    open('discord');
    // A name this page has no words for is shown as it is, never dropped.
    expect(details('discord').textContent).toContain('SOME_FUTURE_KEY');
    open('push');
    expect(within(details('push')).getByRole('link', { name: 'the phone approval page' }).getAttribute('href')).toBe('/approve');
  });

  it('copies the callback URL and names the provider screen it goes on', async () => {
    await renderLoaded();
    expect(screen.queryByRole('button', { name: 'Copy Slack callback URL' })).toBeNull();
    open('slack');
    expect(details('slack').textContent).toContain(`${BASE}/api/approval-channels/slack`);
    expect(details('slack').textContent).toContain('Interactivity and Shortcuts, in the Request URL field');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Slack callback URL' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${BASE}/api/approval-channels/slack`));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy Slack callback URL' }).textContent).toBe('Copied'));

    open('teams');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Microsoft Teams callback URL' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`${BASE}/api/approval-channels/teams?org=org_acme`));
    expect(details('teams').textContent).toContain('Azure Bot, under Configuration, in the Messaging endpoint field');
    expect(details('pagerduty').textContent).toContain('Generic Webhooks (v3)');
    expect(details('pagerduty').textContent).toContain('incident.annotated');
    open('sms');
    expect(details('sms').textContent).toContain('"A message comes in", as a Webhook with HTTP POST');
    // Email has no provider callback, so there is nothing to copy.
    open('email');
    expect(within(details('email')).queryByText('Callback URL')).toBeNull();
  });

  it('says so when the browser refuses to copy', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    await renderLoaded();
    open('slack');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Slack callback URL' }));
    await waitFor(() => expect(details('slack').textContent).toContain('Could not copy. Select the URL and copy it by hand.'));
  });

  it('turns a channel on through the settings API and reads status again', async () => {
    await renderLoaded();
    const toggle = screen.getByRole('switch', { name: 'Send approvals to SMS' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    statusResponses = [ok({
      ...statusFixture(),
      channels: statusFixture().channels.map((c) => (c.id === 'sms' ? { ...c, enabled: true } : c)),
    })];
    fireEvent.click(toggle);
    await waitFor(() => expect(calls.some((c) => c.url === '/api/settings')).toBe(true));
    expect(calls.find((c) => c.url === '/api/settings')).toEqual({
      url: '/api/settings', method: 'POST',
      body: { key: 'DASHCLAW_APPROVALS_SMS', value: 'true', category: 'integration' },
    });
    await waitFor(() => expect(row('sms').getAttribute('data-state')).toBe('ready'));
    expect(screen.getByRole('switch', { name: 'Send approvals to SMS' }).getAttribute('aria-checked')).toBe('true');
    expect(calls.filter((c) => c.method === 'GET').length).toBe(2);
  });

  it('turns a channel off with the value the channel code reads as off', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('switch', { name: 'Send approvals to Slack' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/settings')).toBe(true));
    expect(calls.find((c) => c.url === '/api/settings')!.body).toEqual({
      key: 'DASHCLAW_APPROVALS_SLACK', value: 'false', category: 'integration',
    });
  });

  it('never claims a channel is off while the server still reports it on', async () => {
    await renderLoaded();
    // Saved without an error, but the next status read says nothing changed.
    fireEvent.click(screen.getByRole('switch', { name: 'Send approvals to Slack' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Slack is still on. The server did not apply the change.');
    expect(screen.getByRole('switch', { name: 'Send approvals to Slack' }).getAttribute('aria-checked')).toBe('true');
    expect(document.body.textContent).not.toContain('Slack approvals turned off');
  });

  it('puts the switch back and says why when the setting is not saved', async () => {
    settingsResponse = ok({ error: 'Admin access required to modify settings' }, 403);
    await renderLoaded();
    fireEvent.click(screen.getByRole('switch', { name: 'Send approvals to Email' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Admin access required to modify settings');
    expect(screen.getByRole('switch', { name: 'Send approvals to Email' }).getAttribute('aria-checked')).toBe('true');
    expect(row('email').getAttribute('data-state')).toBe('ready');
  });

  it('has a switch for the six setting driven channels and none for Telegram or Discord', async () => {
    await renderLoaded();
    expect(screen.getAllByRole('switch').map((el) => el.getAttribute('aria-label'))).toEqual([
      'Send approvals to Slack', 'Send approvals to Microsoft Teams', 'Send approvals to Email',
      'Send approvals to SMS', 'Send approvals to PagerDuty', 'Send approvals to Phone notification',
    ]);
    expect(within(row('telegram')).queryByRole('switch')).toBeNull();
    expect(row('telegram').textContent).toContain('Set on the server');
    open('telegram');
    expect(details('telegram').textContent).toContain('DASHCLAW_ALERTS_TELEGRAM');
  });

  it('sends a test approval, then reports where it was delivered and how it was answered', async () => {
    // Slow enough that each state is on screen long enough to be read.
    await renderLoaded({ pollMs: 200 });
    const pending = { action_id: 'act_test', state: 'pending', created_at: null, expires_at: null, answered_by: null };
    statusResponses = [
      ok(statusFixture({ ...pending, delivered: ['slack'] })),
      ok(statusFixture({ ...pending, state: 'approved', answered_by: 'U0APPROVER (Slack)', delivered: ['slack'] })),
    ];
    fireEvent.click(screen.getByRole('button', { name: 'Send test approval' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url === '/api/approval-channels')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ action: 'test' });

    const result = () => screen.getAllByRole('status').map((el) => el.textContent).join(' ');
    await waitFor(() => expect(result()).toContain('Test approval created. Sending it to Slack and Email.'));
    await waitFor(() => expect(result()).toContain('Delivered to Slack.'));
    expect(result()).toContain('No delivery recorded yet for Email.');
    await waitFor(() => expect(result()).toContain('Answered: approved by U0APPROVER (Slack). Nothing was executed.'));
    // Answered: the page stops checking and stops promising a delivery to Email.
    expect(result()).toContain('No delivery was recorded for Email.');
    const reads = calls.filter((c) => c.method === 'GET').length;
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(calls.filter((c) => c.method === 'GET').length).toBe(reads);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops checking after its budget and offers to check again', async () => {
    await renderLoaded({ maxPolls: 2, pollMs: 20 });
    statusResponses = [ok(statusFixture({
      action_id: 'act_test', state: 'pending', created_at: null, expires_at: null, answered_by: null, delivered: ['slack', 'email'],
    }))];
    fireEvent.click(screen.getByRole('button', { name: 'Send test approval' }));
    const again = await screen.findByRole('button', { name: 'Check again' }, { timeout: 4000 });
    const text = screen.getAllByRole('status').map((el) => el.textContent).join(' ');
    expect(text).toContain('Delivered to Slack and Email.');
    expect(text).toContain('Still waiting for an answer. This page has stopped checking.');
    const reads = calls.filter((c) => c.method === 'GET').length;
    expect(reads).toBe(3);
    fireEvent.click(again);
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET').length).toBe(reads + 1), { timeout: 4000 });
  });

  it('shows the refusal when a previous test is still pending, with a way to answer it', async () => {
    postResponse = ok({
      error: 'A test approval is still waiting for an answer. Answer it from any channel or on the Approvals page, or let it expire, then send another.',
      code: 'TEST_APPROVAL_PENDING',
    }, 409);
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Send test approval' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('A test approval is still waiting for an answer.');
    expect(within(alert).getByRole('link', { name: 'Open Approvals' }).getAttribute('href')).toBe('/approvals');
    expect(screen.getByRole('button', { name: 'Send test approval' }).hasAttribute('disabled')).toBe(false);
    expect(calls.filter((c) => c.method === 'GET').length).toBe(1);
  });

  it('shows an error when the server cannot be reached, and nothing that looks like success', async () => {
    postResponse = () => Promise.reject(new Error('network down'));
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Send test approval' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The test approval was not sent. The server could not be reached.');
    expect(document.body.textContent).not.toContain('Test approval created');
    expect(document.body.textContent).not.toContain('Delivered to');
  });

  it('mentions a test that is already waiting when the page opens', async () => {
    statusResponses = [ok(statusFixture({
      action_id: 'act_old', state: 'pending', created_at: null, expires_at: null, answered_by: null, delivered: [],
    }))];
    await renderLoaded();
    expect(document.body.textContent).toContain('A test approval is still waiting for an answer.');
  });

  it('opens the existing credential editor for the channel', async () => {
    const onConfigure = vi.fn();
    await renderLoaded({ onConfigure });
    open('slack');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Slack credentials' }));
    expect(onConfigure).toHaveBeenCalledWith('slack');
    open('email');
    fireEvent.click(screen.getByRole('button', { name: 'Edit SendGrid credentials' }));
    expect(onConfigure).toHaveBeenLastCalledWith('sendgrid');
    open('sms');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Twilio credentials' }));
    expect(onConfigure).toHaveBeenLastCalledWith('twilio');
  });

  it('reads status again when credentials were saved', async () => {
    const { rerender } = await renderLoaded({ refreshKey: 0 });
    rerender(<ApprovalChannelsSection isAdmin pollMs={5} maxPolls={4} refreshKey={1} />);
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET').length).toBe(2));
  });

  it('tells a non admin it is admin only and asks the server for nothing', async () => {
    render(<ApprovalChannelsSection isAdmin={false} />);
    expect(document.body.textContent).toContain('Only an admin can see and change approval channels.');
    expect(screen.queryByRole('button')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toEqual([]);
  });

  it('shows nothing admin only until the role is known', async () => {
    render(<ApprovalChannelsSection isAdmin={false} roleSettled={false} />);
    expect(document.body.textContent).not.toContain('Only an admin');
    expect(calls).toEqual([]);
  });

  it('shows a load failure with a way to retry', async () => {
    statusResponses = [ok({ error: 'Admin access required for approval channels' }, 403), ok(statusFixture())];
    render(<ApprovalChannelsSection isAdmin />);
    expect((await screen.findByRole('alert')).textContent).toContain('Admin access required for approval channels');
    expect(screen.getByRole('button', { name: 'Send test approval' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(row('slack')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warns when the callback URLs point at localhost or at the emulator', async () => {
    const local = statusFixture();
    local.channels[0]!.callbackUrl = 'http://localhost:3000/api/approval-channels/slack';
    statusResponses = [ok({ ...local, emulator: true })];
    await renderLoaded();
    expect(document.body.textContent).toContain('providers cannot reach these callback URLs');
    expect(document.body.textContent).toContain('Emulator mode.');
  });

  it('shows sample data with the controls off in the demo', async () => {
    render(<ApprovalChannelsSection isAdmin={false} demo />);
    expect(row('slack')).toBeTruthy();
    expect(document.querySelectorAll('[data-channel]').length).toBe(8);
    expect(screen.getByRole('button', { name: 'Send test approval' }).hasAttribute('disabled')).toBe(true);
    for (const toggle of screen.getAllByRole('switch')) expect(toggle.hasAttribute('disabled')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toEqual([]);
  });

  it('gives every control an accessible name and keeps all of them in the tab order', async () => {
    await renderLoaded({ onConfigure: vi.fn() });
    for (const id of ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push', 'telegram', 'discord']) open(id);
    const controls = [...screen.getAllByRole('button'), ...screen.getAllByRole('switch'), ...screen.getAllByRole('link')];
    expect(controls.length).toBeGreaterThan(20);
    for (const control of controls) {
      const name = control.getAttribute('aria-label') || control.textContent || '';
      expect(name.trim().length).toBeGreaterThan(0);
      expect(['BUTTON', 'A']).toContain(control.tagName);
      expect(control.getAttribute('tabindex')).not.toBe('-1');
    }
    // Icons are decoration: the words carry the status.
    for (const icon of Array.from(document.querySelectorAll('svg'))) {
      expect(icon.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('uses plain sentences: no long dashes and no spaced hyphens', async () => {
    await renderLoaded({ onConfigure: vi.fn() });
    for (const id of ['slack', 'teams', 'email', 'sms', 'pagerduty', 'push', 'telegram', 'discord']) open(id);
    expect(document.body.textContent).not.toMatch(/\u2014|\u2013| - /);
  });
});

describe('what a channel may answer', () => {
  const settingsCalls = () => calls.filter((c) => c.url === '/api/settings');
  const option = (id: string, name: RegExp) => within(details(id)).getByRole('radio', { name }) as HTMLInputElement;

  it('starts every channel on safe requests only', async () => {
    await renderLoaded();
    open('slack');
    expect(option('slack', /Safe requests only/).checked).toBe(true);
    expect(option('slack', /Any request/).checked).toBe(false);
    expect(row('slack').textContent).toContain('Answers safe requests. The rest open in DashClaw.');
  });

  it('asks once more before a channel may answer any request, and saves nothing until then', async () => {
    await renderLoaded();
    open('slack');
    fireEvent.click(option('slack', /Any request/));
    expect(settingsCalls()).toEqual([]);
    const warning = within(details('slack')).getByRole('alert');
    expect(warning.textContent).toContain('high risk requests');

    const after = statusFixture();
    after.channels[0]!.answersAny = true;
    statusResponses = [ok(after)];
    fireEvent.click(within(warning).getByRole('button', { name: 'Let Slack answer any request' }));
    await waitFor(() => expect(row('slack').textContent).toContain('Answers any request.'));
    expect(settingsCalls().map((c) => c.body)).toEqual([
      { key: 'DASHCLAW_APPROVALS_ANY_SLACK', value: 'true', category: 'integration' },
    ]);
    expect(option('slack', /Any request/).checked).toBe(true);
    expect(within(details('slack')).queryByRole('alert')).toBeNull();
  });

  it('names who is on the list at that moment, not when the page was opened', async () => {
    await renderLoaded();
    open('pagerduty');
    // A key put somebody on the list after the page was loaded.
    const later = statusFixture();
    later.channels[4]!.approvers = [{ id: 'pagerduty:PANN', adminId: 'usr_ann' }, { id: 'pagerduty:PWHO', adminId: null }];
    statusResponses = [ok(later)];
    fireEvent.click(option('pagerduty', /Any request/));
    const warning = within(details('pagerduty')).getByRole('alert');
    await waitFor(() => expect(warning.textContent).toContain('On the list now: PANN (Ann Lee), PWHO (not linked to an admin).'));
    expect(warning.textContent).toContain('An account level PagerDuty API key can write a note in anyone\'s name');
  });

  it('can be backed out of without saving', async () => {
    await renderLoaded();
    open('email');
    fireEvent.click(option('email', /Any request/));
    fireEvent.click(within(details('email')).getByRole('button', { name: 'Keep safe requests only' }));
    expect(option('email', /Safe requests only/).checked).toBe(true);
    expect(settingsCalls()).toEqual([]);
  });

  it('goes back to safe requests in one click', async () => {
    const on = statusFixture();
    on.channels[0]!.answersAny = true;
    statusResponses = [ok(on), ok(statusFixture())];
    await renderLoaded();
    open('slack');
    fireEvent.click(option('slack', /Safe requests only/));
    await waitFor(() => expect(option('slack', /Safe requests only/).checked).toBe(true));
    expect(settingsCalls().map((c) => c.body)).toEqual([
      { key: 'DASHCLAW_APPROVALS_ANY_SLACK', value: 'false', category: 'integration' },
    ]);
  });

  it('says why when the server refuses the change, and still shows safe requests only', async () => {
    settingsResponse = ok({ error: 'Sign in to DashClaw as an admin to change what an approval channel may answer.' }, 403);
    await renderLoaded();
    open('slack');
    fireEvent.click(option('slack', /Any request/));
    fireEvent.click(within(details('slack')).getByRole('button', { name: 'Let Slack answer any request' }));
    await waitFor(() => expect(row('slack').textContent).toContain('Sign in to DashClaw as an admin'));
    expect(row('slack').textContent).toContain('Answers safe requests.');
  });

  it('links one approver to an admin and sends every other link along unchanged', async () => {
    const fixture = statusFixture();
    fixture.channels[0]!.approvers = [{ id: 'slack:U1', adminId: null }, { id: 'slack:U2', adminId: 'usr_ann' }];
    (fixture.channels[6]!.approvers as any) = [{ id: 'telegram:42', adminId: 'usr_ann', linkedOnServer: true }];
    statusResponses = [ok(fixture)];
    await renderLoaded();
    open('slack');
    fireEvent.change(within(details('slack')).getByLabelText('DashClaw admin for U1 on Slack'), { target: { value: 'usr_bo' } });
    await waitFor(() => expect(settingsCalls()).toHaveLength(1));
    const { key, value } = settingsCalls()[0]!.body;
    expect(key).toBe('APPROVAL_APPROVER_LINKS');
    const links = JSON.parse(value);
    expect(links).toMatchObject({ 'slack:U1': 'usr_bo', 'slack:U2': 'usr_ann', 'email:approver-1': 'usr_ann' });
    // Telegram is linked on the server, so it never goes into this setting.
    expect(Object.keys(links).some((id) => id.startsWith('telegram:'))).toBe(false);
    // The server refuses any shape but this one.
    expect(parseApproverLinks(value)).not.toBeNull();
  });

  it('names a linked person who is not an admin any more', async () => {
    const fixture = statusFixture();
    fixture.channels[0]!.approvers = [{ id: 'slack:U1', adminId: 'usr_left' }];
    statusResponses = [ok(fixture)];
    await renderLoaded();
    expect(row('slack').getAttribute('data-state')).toBe('sends_only');
    expect(details('slack').textContent).toContain('usr_left (not an admin any more)');
  });

  it('shows the server side link of Telegram as words, not as a control', async () => {
    const fixture = statusFixture();
    (fixture.channels[6]!.approvers as any) = [{ id: 'telegram:42', adminId: 'usr_ann', linkedOnServer: true }];
    statusResponses = [ok(fixture)];
    await renderLoaded();
    open('telegram');
    expect(details('telegram').textContent).toContain('Answers as Ann Lee.');
    expect(details('telegram').textContent).toContain('TELEGRAM_APPROVER_DASHCLAW_USER_ID');
    expect(within(details('telegram')).queryByRole('combobox')).toBeNull();
  });
});

describe('phones with notifications on', () => {
  const withPhones = (devices: Array<Record<string, string>>) => {
    const fixture = statusFixture();
    Object.assign(fixture.channels[5]!, { subscribedDevices: devices.length, devices });
    return ok(fixture);
  };
  const PHONES = [
    { id: 'psub_1', adminId: 'usr_ann', device: 'iPhone', added_at: '2026-12-01T09:00:00Z' },
    { id: 'psub_2', adminId: 'usr_gone', device: 'Android device', added_at: '2026-12-02T09:00:00Z' },
  ];

  it('lists them, and removes one with a click', async () => {
    statusResponses = [withPhones(PHONES)];
    await renderLoaded();
    open('push');
    expect(details('push').textContent).toContain('Ann Lee, added');
    expect(details('push').textContent).toContain('usr_gone, added');
    statusResponses = [withPhones(PHONES.slice(0, 1))];
    fireEvent.click(within(details('push')).getByRole('button', { name: /Remove Android device/ }));
    await waitFor(() => expect(details('push').textContent).not.toContain('Android device'));
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      { url: '/api/push/subscriptions', method: 'DELETE', body: { id: 'psub_2' } },
    ]);
    expect(row('push').textContent).toContain('1 phone subscribed');
  });

  it('shows no list when no phone has them on', async () => {
    await renderLoaded();
    open('push');
    expect(details('push').textContent).not.toContain('Devices with notifications on');
  });
});

describe('approval channel credentials on the integrations page', () => {
  // Not typed in by anyone: DashClaw writes the first itself, the second is server environment.
  const NOT_A_FIELD = new Set(['TEAMS_CONVERSATION_REF', 'NEXTAUTH_SECRET']);
  const keysOf = (integration: string) => (INTEGRATION_CONFIGS[integration]?.fields ?? []).map((f) => f.key);
  const everyKey = new Set(Object.values(INTEGRATION_CONFIGS).flatMap((config) => config.fields.map((f) => f.key)));
  const unconfigured = () => CHANNEL_ADAPTERS.map((adapter) => {
    const ready = adapter.readiness({});
    return channel(adapter.id, adapter.label, { ...ready, missing: [...ready.missing] });
  });

  it('has a credential field for every setting an adapter can report missing', () => {
    const reported = unconfigured().flatMap((c) => c.missing).filter((key) => !NOT_A_FIELD.has(key));
    expect(reported.length).toBeGreaterThan(10);
    for (const key of reported) expect(everyKey.has(key), key).toBe(true);
  });

  it('adds the new channel settings to the existing cards without repeating a key in a card', () => {
    expect(keysOf('slack')).toEqual(expect.arrayContaining([
      'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_APPROVAL_CHANNEL_ID', 'SLACK_APPROVER_USER_IDS', 'SLACK_TEAM_ID',
    ]));
    expect(keysOf('teams')).toEqual(['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID', 'TEAMS_APPROVER_AAD_IDS']);
    expect(keysOf('pagerduty')).toEqual(['PAGERDUTY_ROUTING_KEY', 'PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS']);
    expect(keysOf('twilio')).toContain('SMS_APPROVER_NUMBERS');
    for (const provider of ['resend', 'sendgrid']) {
      expect(keysOf(provider)).toEqual(expect.arrayContaining(['APPROVAL_EMAIL_TO', 'APPROVAL_EMAIL_FROM']));
    }
    for (const [name, config] of Object.entries(INTEGRATION_CONFIGS)) {
      const keys = config.fields.map((f) => f.key);
      expect(new Set(keys).size, name).toBe(keys.length);
    }
    // Secrets are password fields, so the page encrypts and masks them.
    const secret = (integration: string, key: string) =>
      INTEGRATION_CONFIGS[integration]!.fields.find((f) => f.key === key)!.type;
    expect(secret('teams', 'TEAMS_APP_PASSWORD')).toBe('password');
    expect(secret('pagerduty', 'PAGERDUTY_ROUTING_KEY')).toBe('password');
    expect(secret('pagerduty', 'PAGERDUTY_WEBHOOK_SECRET')).toBe('password');
  });

  it('has words for every missing setting, and every credential button opens a card that exists', async () => {
    statusResponses = [ok({ channels: unconfigured(), test: null })];
    const onConfigure = vi.fn();
    render(<ApprovalChannelsSection isAdmin onConfigure={onConfigure} />);
    await waitFor(() => expect(row('slack')).toBeTruthy());
    for (const c of unconfigured()) {
      open(c.id);
      const items = Array.from(details(c.id).querySelectorAll('li:not([data-approver])')).map((li) => li.textContent);
      expect(items.length, c.id).toBe(c.missing.length);
      // An item with no words would be shown as the bare setting name.
      for (const key of c.missing) expect(items, `${c.id}: ${key}`).not.toContain(key);
    }
    const buttons = screen.getAllByRole('button').filter((b) => /^Edit .* credentials$/.test(b.textContent || ''));
    expect(buttons.length).toBe(6);
    for (const button of buttons) fireEvent.click(button);
    for (const [integration] of onConfigure.mock.calls) {
      expect(Object.keys(INTEGRATION_CONFIGS), String(integration)).toContain(integration);
    }
  });
});
